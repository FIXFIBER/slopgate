/* The analyst. Turns a diff into (a) a risk score and (b) three questions a reviewer
   would actually ask. Deterministic: every question is anchored to a concrete line,
   literal, symbol or file in the change. No model, no guessing. */
'use strict';

const { isTestFile, isCodeFile } = require('./diff');

const W = {
  destructiveSql: 45,
  secret: 45,
  authTouched: 26,
  testsRemoved: 24,
  migration: 22,
  emptyCatch: 20,
  nullGuardRemoved: 16,
  apiSignature: 16,
  errorRemoved: 15,
  flagRemoved: 14,
  literalChange: 10,
  literalTiming: 18,
  broadCatch: 12,
  depAdded: 12,
  forceUnwrap: 12,
  largeDiff: 12,
  asyncAdded: 10,
  commentedOut: 8,
  noTestChanges: 6,
  debugLeft: 5,
  todoAdded: 4
};

const TIMING = /retry|attempt|timeout|delay|interval|ttl|expire|backoff|sleep|limit|max|min|threshold|rate|cron|batch|page|size|capacity/i;
const AUTH = /(^|\/)(auth|authz|permissions?|roles?|acl|policy)(\/|\.|$)|middleware|is_?admin|authorize|can[A-Z]|session|jwt|cookie|csrf/i;
const MIGRATION = /(^|\/)migrations?\//i;
const DEP_MANIFEST = /(^|\/)(package\.json|requirements\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile|composer\.json|pom\.xml|build\.gradle|mix\.exs)$/;

const norm = (s) => s.replace(/\b\d+(?:\.\d+)?\b/g, '#').replace(/\s+/g, ' ').trim();
const IS_COMMENT = /^\s*(\/\/|\/\*|\*|<!--|#(?![a-z]*(include|define|endif|if|else))|--\s)/i;
const isComment = (s) => IS_COMMENT.test(String(s || ''));
const numbers = (s) => (s.match(/\b\d+(?:\.\d+)?\b/g) || []);
const words = (s) => (String(s || '').match(/[A-Za-z_$][\w$]*/g) || []);

function lineAt(file, hunk, entry) {
  return {
    file: file.path,
    line: entry.newLine || entry.oldLine || hunk.newStart,
    text: entry.text
  };
}

function symbolFrom(text) {
  const m = /(?:if\s*\(\s*!?\s*([\w$]+(?:\.[\w$]+)*))|(?:([\w$]+(?:\.[\w$]+)*)\s*(?:===?|!==?)\s*(?:null|undefined|nil|None))/.exec(text);
  if (m) return (m[1] || m[2] || '').trim();
  const w = words(text).filter(x => x.length > 2 && !/^(if|else|return|const|let|var|typeof|undefined|null|true|false|function)$/.test(x));
  return w[w.length - 1] || 'this value';
}

function analyze(files, opts = {}) {
  const risks = [];
  const add = (signal, file, line, detail, extra) => {
    risks.push(Object.assign({
      signal,
      weight: (extra && extra.weight) || W[signal] || 8,
      file: file.path,
      line,
      detail: String(detail || '').slice(0, 240)
    }, extra || {}));
  };

  let totalAdded = 0;
  let totalDeleted = 0;
  const codeFiles = [];
  const testFiles = [];

  for (const file of files) {
    totalAdded += file.additions;
    totalDeleted += file.deletions;
    if (isTestFile(file.path)) testFiles.push(file);
    if (isCodeFile(file.path)) codeFiles.push(file);

    if (file.status === 'removed' && isTestFile(file.path)) {
      add('testsRemoved', file, 1, `deleted the test file ${file.path}`);
    }
    if (isTestFile(file.path) && file.deletions > file.additions && file.deletions >= 2) {
      add('testsRemoved', file, 1, `removed ${file.deletions - file.additions} more test lines than it added in ${file.path}`);
    }
    if (DEP_MANIFEST.test(file.path)) {
      const added = [];
      for (const h of file.hunks) for (const l of h.lines) if (l.type === '+' && l.text.trim()) added.push(l.text.trim());
      if (added.length) {
        add('depAdded', file, file.hunks[0] ? file.hunks[0].newStart : 1,
          `touched dependency manifest ${file.path}`, { packages: added.slice(0, 4) });
      }
    }
    if (MIGRATION.test(file.path) || /\.sql$/i.test(file.path)) {
      add('migration', file, file.hunks[0] ? file.hunks[0].newStart : 1, `changed database schema or migration ${file.path}`);
    }

    for (const hunk of file.hunks) {
      const removed = hunk.lines.filter(l => l.type === '-');
      const added = hunk.lines.filter(l => l.type === '+');

      // 1. A literal was changed where everything around it stayed identical.
      for (const r of removed) {
        const target = added.find(a => norm(a.text) === norm(r.text) && numbers(a.text).join() !== numbers(r.text).join());
        if (!target) continue;
        const before = numbers(r.text)[0];
        const after = numbers(target.text)[0];
        if (before === undefined || after === undefined || before === after) continue;
        const timing = TIMING.test(r.text) || TIMING.test(target.text);
        add(timing ? 'literalTiming' : 'literalChange', file, target.newLine || hunk.newStart,
          `${before} → ${after}`, { before, after, snippet: target.text.trim().slice(0, 120) });
      }

      // 2. A guard against nothing was dropped (or a non-null assertion added).
      for (const r of removed) {
        const isGuard = /if\s*\(\s*!?\s*[\w.$[\]]+\s*\)/.test(r.text) ||
          /(===?|!==?)\s*(null|undefined|nil|None)\b/.test(r.text) ||
          /\bis (not )?null\b|\bis (not )?None\b/.test(r.text);
        if (!isGuard) continue;
        const guarded = symbolFrom(r.text);
        const stillGuarded = added.some(a =>
          a.text.includes(guarded) && /(===?|!==?)\s*(null|undefined|nil|None)|if\s*\(/.test(a.text));
        if (stillGuarded) continue;
        add('nullGuardRemoved', file, r.oldLine || hunk.oldStart, `dropped a check on ${guarded}`, { symbol: guarded });
      }
      for (const a of added) {
        if (isComment(a.text)) continue;
        if (/\b(?:as any|@ts-ignore|@ts-expect-error|# type: ignore|eslint-disable)\b/.test(a.text)) {
          add('forceUnwrap', file, a.newLine, a.text.includes('as any') ? '`as any`' : 'a type escape hatch', { snippet: a.text.trim().slice(0, 120) });
        }
        if (/[\w$)\]]!\s*[.;,)]/.test(a.text) && /\.tsx?$/.test(file.path)) {
          add('forceUnwrap', file, a.newLine, 'a non-null assertion (`!`)', { snippet: a.text.trim().slice(0, 120) });
        }
      }

      // 3. Errors stopped being handled, or started being swallowed.
      const addedList = hunk.lines.filter(l => l.type === '+');
      for (let ai = 0; ai < addedList.length; ai++) {
        const a = addedList[ai];
        const opensCatch = /catch\s*(\([^)]*\))?\s*\{/.test(a.text);
        if (opensCatch) {          // An empty catch may close on a later added line (a diff splits them).
          const tail = addedList.slice(ai + 1, ai + 4);
          const closesAt = tail.findIndex(t => /^\s*\}\s*$/.test(t.text));
          const bodyBetween = closesAt === -1 ? null : tail.slice(0, closesAt);
          const isEmpty = bodyBetween !== null && bodyBetween.every(t => !t.text.trim());
          if (isEmpty || /\{\s*\}\s*$/.test(a.text)) {
            add('emptyCatch', file, a.newLine, 'an empty catch block', { snippet: a.text.trim().slice(0, 120) });
            continue;
          }
        }
        if (/except[^:]*:\s*pass\s*$/.test(a.text) || /catch\s*\{\s*\}/.test(a.text)) {
          add('emptyCatch', file, a.newLine, 'an empty catch block', { snippet: a.text.trim().slice(0, 120) });
        } else if (/except\s+Exception|catch\s*\(\s*(e|err|error)\s*\)\s*\{/.test(a.text)) {
          add('broadCatch', file, a.newLine, 'a catch-all handler', { snippet: a.text.trim().slice(0, 120) });
        }
      }
      const removedHandling = removed.filter(r => /\btry\b|\bcatch\b|\bthrow\b|\bexcept\b|\braise\b|\brescue\b/.test(r.text));
      if (removedHandling.length && !added.some(a => /\btry\b|\bcatch\b|\bthrow\b|\bexcept\b|\braise\b|\brescue\b/.test(a.text))) {
        add('errorRemoved', file, removedHandling[0].oldLine || hunk.oldStart, 'removed error handling');
      }

      // 4. Destructive SQL.
      for (const a of added) {
        if (isComment(a.text)) continue;
        if (/\bdrop\s+(table|database|schema|column)\b|\btruncate\b/i.test(a.text)) {
          add('destructiveSql', file, a.newLine, 'a destructive statement', { snippet: a.text.trim().slice(0, 120) });
        } else if (/delete\s+from\s+[`"\w.\[\]]+\s*(?:;|$)/i.test(a.text)) {
          add('destructiveSql', file, a.newLine, 'a DELETE with no WHERE', { snippet: a.text.trim().slice(0, 120) });
        } else if (/update\s+[`"\w.\[\]]+\s+set\s+[^;]*?(?:;|$)/i.test(a.text) && !/where\s+/i.test(a.text)) {
          add('destructiveSql', file, a.newLine, 'an UPDATE with no WHERE', { snippet: a.text.trim().slice(0, 120) });
        }
      }

      // 5. A secret pasted in. Vendor prefixes matter as much as "key = ...".
      const SECRET_PREFIX = /\bsk_live_[A-Za-z0-9]{10,}|\bsk_test_[A-Za-z0-9]{10,}|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{30,}|\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
      for (const a of added) {
        if (isComment(a.text)) continue;
        if (SECRET_PREFIX.test(a.text) ||
            /(api[_-]?key|secret|password|passwd|token|client[_-]?secret|private[_-]?key)\s*[:=]\s*['"][^'"]{8,}['"]/i.test(a.text)) {
          add('secret', file, a.newLine, 'a credential-shaped literal', { snippet: a.text.trim().slice(0, 80) });
        }
      }

      // 6. Auth / permissions surface.
      if (AUTH.test(file.path)) {
        add('authTouched', file, hunk.newStart, `touched ${file.path}`);
      } else {
        for (const l of hunk.lines) {
          if (l.type === ' ' || !l.text) continue;
          if (/(is_?admin|permission|authoriz|authenticat|role\s*[:=]|can\(|requireAuth|@login_required|hasScope)/i.test(l.text)) {
            add('authTouched', file, l.newLine || l.oldLine || hunk.newStart, 'touched an authorisation path', { snippet: l.text.trim().slice(0, 120) });
            break;
          }
        }
      }

      // 7. A feature flag was removed.
      for (const r of removed) {
        if (/if\s*\(\s*[^)]*(flag|enabled|feature|toggle)[^)]*\)/i.test(r.text) || /Feature\.enabled|is_enabled\(/.test(r.text)) {
          if (!added.some(a => /(flag|enabled|feature|toggle)/i.test(a.text))) {
            add('flagRemoved', file, r.oldLine || hunk.oldStart, 'removed a feature-flag check', { snippet: r.text.trim().slice(0, 120) });
          }
        }
      }

      // 8. Concurrency / async introduced (only when it was not already async).
      for (const a of added) {
        if (isComment(a.text)) continue;
        if (!/\bawait\b|\basync\b|Promise\.all|go func|async def|\bthreading\b|\bMutex\(|\.lock\(|BEGIN TRANSACTION|tx\.begin/.test(a.text)) continue;
        const twin = removed.find(r => norm(r.text) === norm(a.text));
        if (twin) continue;
        add('asyncAdded', file, a.newLine, 'introduced asynchronous or concurrent work', { snippet: a.text.trim().slice(0, 120) });
        break;
      }

      // 9. Debug output and dead code left in.
      const debugs = added.filter(a => !isComment(a.text) && /\bconsole\.(log|debug|trace)|\bdebugger\b|\bprint\(|pdb\.set_trace|fmt\.Print|\bSystem\.out\.println|var_dump\(|\bputs\b/.test(a.text));
      if (debugs.length) {
        add('debugLeft', file, debugs[0].newLine, `${debugs.length} debug statement${debugs.length > 1 ? 's' : ''}`, { count: debugs.length, weight: debugs.length >= 3 ? 10 : W.debugLeft });
      }
      const commented = added.filter(a => /^\s*(\/\/|#|--)\s*[A-Za-z_$][\w$.]*\s*[=(]/.test(a.text));
      if (commented.length >= 3) {
        add('commentedOut', file, commented[0].newLine, `${commented.length} lines of commented-out code`, { count: commented.length });
      }
      const todos = added.filter(a => /\b(TODO|FIXME|XXX|HACK)\b/.test(a.text));
      if (todos.length) add('todoAdded', file, todos[0].newLine, 'a new TODO/FIXME', { count: todos.length });

      // 10. Signature of an exported/public function changed.
      for (const r of removed) {
        const m = /(?:export\s+(?:async\s+)?function\s+|def\s+|function\s+|func\s+|public\s+[\w<>]+\s+)([\w$]+)\s*\(([^)]*)\)/.exec(r.text);
        if (!m) continue;
        const same = added.map(a => /(?:export\s+(?:async\s+)?function\s+|def\s+|function\s+|func\s+|public\s+[\w<>]+\s+)([\w$]+)\s*\(([^)]*)\)/.exec(a.text)).filter(Boolean)
          .find(x => x[1] === m[1]);
        if (!same) continue;
        const before = m[2].split(',').filter(s => s.trim()).length;
        const after = same[2].split(',').filter(s => s.trim()).length;
        if (before === after && m[2].trim() === same[2].trim()) continue;
        add('apiSignature', file, hunk.newStart, `changed the signature of ${m[1]}()` + (before !== after ? ` (${before} → ${after} parameters)` : ''),
          { symbol: m[1], before, after, snippet: `${m[1]}(${m[2].trim()}) → ${same[1]}(${same[2].trim()})`.slice(0, 160) });
      }
    }
  }

  const changed = totalAdded + totalDeleted;
  if (changed > 400) add('largeDiff', { path: `${files.length} files` }, 1, `${changed} changed lines across ${files.length} files`, { weight: changed > 1200 ? 20 : W.largeDiff, changed });
  if (codeFiles.length && !testFiles.length) {
    add('noTestChanges', codeFiles[0], 1, `${codeFiles.length} code file${codeFiles.length > 1 ? 's' : ''} changed and no test file touched`);
  }

  // Keep the highest-weight instance of each signal; the rest only add a little.
  const bySignal = new Map();
  for (const r of risks) {
    const prev = bySignal.get(r.signal);
    if (!prev) { bySignal.set(r.signal, r); continue; }
    prev.weight += Math.min(prev.weight * 0.25, 6);
    if (r.weight > prev.weight * 0.5 && !prev.second) prev.second = r;
  }
  const grouped = [...bySignal.values()];

  let score = 0;
  for (const r of grouped) score += r.weight;
  score = Math.max(0, Math.min(100, Math.round(score)));

  const label = score >= 70 ? 'critical' : score >= 45 ? 'high' : score >= 20 ? 'moderate' : 'low';

  return {
    score,
    label,
    risks: grouped.sort((a, b) => b.weight - a.weight),
    stats: {
      files: files.length,
      codeFiles: codeFiles.length,
      testFiles: testFiles.length,
      additions: totalAdded,
      deletions: totalDeleted,
      changed
    }
  };
}

/* ---------------------------------------------------------------- questions */

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

const TEMPLATES = {
  literalTiming: (r) => `You changed \`${r.before}\` to \`${r.after}\` in \`${r.file}\` (line ${r.line}). What happens at the old value that made it wrong, and what breaks if this needs to go back to \`${r.before}\`?`,
  literalChange: (r) => `\`${r.file}\` line ${r.line}: \`${r.before}\` became \`${r.after}\`. What is that number, where did it come from, and what does the old one do that the new one does not?`,
  nullGuardRemoved: (r) => `\`${r.file}\` line ${r.line}: the check on \`${r.symbol}\` is gone. What does the code below do when \`${r.symbol}\` is null or missing, and what guarantees it cannot be?`,
  emptyCatch: (r) => `\`${r.file}\` line ${r.line}: this error is now swallowed silently. Name the failure it hides, and say who finds out when it fires in production.`,
  broadCatch: (r) => `\`${r.file}\` line ${r.line}: you added a catch-all handler. Which specific exception are you actually expecting, and what should happen to the ones you are not?`,
  errorRemoved: (r) => `\`${r.file}\` line ${r.line}: error handling was removed. What used to be caught here, and what happens to that failure now?`,
  destructiveSql: (r) => `\`${r.file}\` line ${r.line}: \`${(r.snippet || '').trim()}\`. What is the blast radius if this runs against production, and how is it rolled back?`,
  secret: (r) => `\`${r.file}\` line ${r.line}: there is a credential-shaped literal in this diff. Where does that value come from, what does it unlock, and what is the rotation plan now that it is in the commit history?`,
  authTouched: (r) => `This change touches \`${r.file}\` (line ${r.line}), an authorisation path. Which caller loses access, which gains it, and how did you test both?`,
  flagRemoved: (r) => `\`${r.file}\` line ${r.line}: a feature-flag branch was removed. Is the flag off everywhere already, and what happens to any tenant that still has it on?`,
  testsRemoved: (r) => `\`${r.file}\`: tests were removed. Which specific behaviour is no longer covered, and why is it safe to stop testing it?`,
  migration: (r) => `\`${r.file}\` changes the schema. Walk through the deploy: what happens to the code and the data between the migration running and the new code serving traffic?`,
  depAdded: (r) => `\`${r.file}\`: what does ${(r.packages && r.packages[0]) ? '`' + r.packages[0].slice(0, 60) + '`' : 'this dependency'} give you that the code already in this repo could not?`,
  forceUnwrap: (r) => `\`${r.file}\` line ${r.line}: ${r.detail} on \`${(r.snippet || '').trim()}\`. Prove the value cannot be null here — what invariant makes that true?`,
  asyncAdded: (r) => `\`${r.file}\` line ${r.line}: this introduces async or concurrent work. What happens if it runs twice at once, and what happens if it never resolves?`,
  apiSignature: (r) => `\`${r.file}\`: \`${(r.snippet || r.symbol || 'this function')}\`. Every caller has to keep working — which ones did you check?`,
  largeDiff: (r) => `${r.detail}. Which part of this is the actual change, and what is unrelated noise that should have been a separate PR?`,
  noTestChanges: (r) => `No test file changed. Name the test you would write first, and the case it would have caught.`,
  debugLeft: (r) => `\`${r.file}\` line ${r.line}: debug output is in the diff. Is it meant to ship?`,
  commentedOut: (r) => `\`${r.file}\` line ${r.line}: commented-out code was added. What is it kept for, and when does it come back?`,
  todoAdded: (r) => `\`${r.file}\` line ${r.line}: a TODO is being merged. What is unfinished, and what happens if nobody picks it up?`
};

const FALLBACK = [
  (s) => `Walk through the main control flow this PR changes in \`${s.file}\`. What did it do before, and what runs in its place now?`,
  (s) => `Which existing behaviour could this break that no test in this repo would catch? Name the case and the file.`,
  (s) => `If this has to be reverted at 2am, what is the order of operations, and what data is left inconsistent in between?`,
  (s) => `What did you try that did not work, and why did you reject it?`
];

function buildQuestions(files, analysis, n = 3) {
  const picked = [];
  const usedSignals = new Set();
  const usedFiles = new Set();
  const pool = analysis.risks.filter(r => TEMPLATES[r.signal]).slice();

  // Greedy by weight, but repeat files and repeat signals are discounted rather than
  // banned — a 10-point signal should never outrank a 18-point one just for variety.
  while (picked.length < n && pool.length) {
    let best = -1, bestScore = -1;
    for (let i = 0; i < pool.length; i++) {
      const r = pool[i];
      let s = r.weight;
      if (usedFiles.has(r.file)) s *= 0.55;
      if (usedSignals.has(r.signal)) s *= 0.2;
      if (s > bestScore) { bestScore = s; best = i; }
    }
    if (best === -1) break;
    const r = pool.splice(best, 1)[0];
    picked.push({
      id: hash(r.signal + r.file + r.line + (r.detail || '')),
      signal: r.signal,
      weight: r.weight,
      file: r.file,
      line: r.line,
      text: TEMPLATES[r.signal](r).replace(/\s+/g, ' ')
    });
    usedSignals.add(r.signal);
    usedFiles.add(r.file);
  }

  const biggest = files.filter(f => !f.binary).sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions))[0];
  let fb = 0;
  while (picked.length < n) {
    const gen = FALLBACK[fb % FALLBACK.length];
    picked.push({
      id: hash('fallback' + fb + (biggest ? biggest.path : '') + files.length),
      signal: 'fallback',
      weight: 5,
      file: biggest ? biggest.path : '(the diff)',
      line: 0,
      text: gen({ file: biggest ? biggest.path : 'this change' })
    });
    fb++;
    if (fb > 10) break;
  }

  return picked.slice(0, n);
}

module.exports = { analyze, buildQuestions, W };
