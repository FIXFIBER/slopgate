/* Unified diff parser. No dependencies. Handles git diffs, GitHub's .diff media type,
   binary files, renames, new/deleted files. */
'use strict';

function stripPrefix(p) {
  if (!p) return p;
  return p.replace(/^[ab]\//, '').trim();
}

function parseRange(header) {
  // @@ -oldStart,oldLines +newStart,newLines @@ context
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(header);
  if (!m) return null;
  return {
    oldStart: +m[1],
    oldLines: m[2] === undefined ? 1 : +m[2],
    newStart: +m[3],
    newLines: m[4] === undefined ? 1 : +m[4],
    context: m[5] || ''
  };
}

function parseDiff(text) {
  // Normalise line endings first: a trailing \r breaks every header regex.
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop(); // trailing newline
  const files = [];
  let file = null;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;

  const startFile = (path) => {
    file = {
      path,
      oldPath: path,
      status: 'modified',
      binary: false,
      additions: 0,
      deletions: 0,
      hunks: []
    };
    hunk = null;
    files.push(file);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      startFile(m ? m[2] : '(unknown)');
      if (m && m[1] !== m[2]) { file.oldPath = m[1]; file.status = 'renamed'; }
      continue;
    }
    if (!file) {
      // A bare diff without "diff --git" (e.g. hand-written fixtures): start on +++.
      if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        // handled below when +++ arrives
      }
      if (line.startsWith('+++ ')) {
        startFile(stripPrefix(line.slice(4)));
      }
    }
    if (!file) continue;

    if (line.startsWith('new file mode')) { file.status = 'added'; continue; }
    if (line.startsWith('deleted file mode')) { file.status = 'removed'; continue; }
    if (line.startsWith('rename from ')) { file.oldPath = line.slice(12).trim(); file.status = 'renamed'; continue; }
    if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) { file.binary = true; continue; }
    if (line.startsWith('--- ') && !line.startsWith('--- /dev/null')) {
      if (file.hunks.length === 0) file.oldPath = stripPrefix(line.slice(4));
      continue;
    }
    if (line.startsWith('+++ ')) {
      if (line.startsWith('+++ /dev/null')) { file.status = 'removed'; continue; }
      if (file.hunks.length === 0) file.path = stripPrefix(line.slice(4));
      continue;
    }
    if (line.startsWith('@@')) {
      const r = parseRange(line);
      if (!r) continue;
      hunk = Object.assign({}, r, { lines: [] });
      file.hunks.push(hunk);
      oldNo = r.oldStart;
      newNo = r.newStart;
      continue;
    }
    if (!hunk) continue;

    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    const tag = line[0];
    const body = line.slice(1);
    if (tag === '+') {
      hunk.lines.push({ type: '+', text: body, newLine: newNo++ });
      file.additions++;
    } else if (tag === '-') {
      hunk.lines.push({ type: '-', text: body, oldLine: oldNo++ });
      file.deletions++;
    } else if (tag === ' ' || line === '') {
      hunk.lines.push({ type: ' ', text: body, oldLine: oldNo++, newLine: newNo++ });
    }
  }

  return files.filter(f => f.path && f.path !== '/dev/null');
}

// Text-only files where a change is even reviewable.
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|eot|mp4|mov|mp3|wasm|so|dylib|dll|exe|class|jar)$/i;
const LOCKFILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/;

function isTestFile(path) {
  return /(^|\/)(__tests__|tests?|spec)\//i.test(path) || /\.(test|spec)\.[a-z0-9]+$/i.test(path) || /_test\.(go|py|rb)$/.test(path);
}

function isDocFile(path) {
  return /\.(md|mdx|txt|rst|adoc)$/i.test(path) || /(^|\/)(docs?|documentation)\//i.test(path);
}

function isCodeFile(path) {
  if (BINARY_EXT.test(path) || LOCKFILES.test(path) || isDocFile(path)) return false;
  return /\.(js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|kts|swift|php|cs|c|cc|cpp|h|hpp|scala|sh|bash|sql|yml|yaml|json|toml|ini|ex|exs|erl|lua|dart|vue|svelte|astro)$/i.test(path);
}

module.exports = { parseDiff, isTestFile, isDocFile, isCodeFile, BINARY_EXT, LOCKFILES };
