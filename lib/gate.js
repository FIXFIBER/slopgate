/* The gate: parse the author's answers, judge whether they are answers at all,
   and render everything the PR sees. */
'use strict';

const MARK_Q = '<!-- slopgate:questions -->';
const MARK_A = '<!-- slopgate:answers -->';
const MARK_STATE = '<!-- slopgate:state:';

const SLOP = /\b(as an ai|as a language model|it('| i)s important to note|it is worth noting|in conclusion|to summari[sz]e|furthermore|moreover|leverage|leveraging|robust|seamless|comprehensive|delve|holistic|best practice|utilize|cutting-edge|game.chang|I hope this helps|feel free to|please note that)\b/i;

const words = (s) => (String(s || '').match(/[A-Za-z0-9_$#'’-]+/g) || []);
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

function tokenSet(s) {
  return new Set(norm(s).split(' ').filter(w => w.length > 3));
}

function overlap(a, b) {
  const A = tokenSet(a), B = tokenSet(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const w of A) if (B.has(w)) hit++;
  return hit / Math.min(A.size, B.size);
}

function parseAnswers(body) {
  const text = String(body || '');
  if (!text.includes(MARK_A)) return { present: false, answers: [] };
  const after = text.slice(text.indexOf(MARK_A) + MARK_A.length);
  const cleaned = after.replace(/<!--[\s\S]*?-->/g, '');

  // Split on "1." / "1)" / "Q1:" / "**1.**" at line starts.
  const parts = [];
  const re = /(?:^|\n)\s*(?:\*\*)?(?:Q\s*)?([1-9])(?:\*\*)?\s*[.):\-]\s*/g;
  let m, lastIndex = null, lastNum = null;
  while ((m = re.exec(cleaned)) !== null) {
    if (lastIndex !== null) {
      parts.push({ n: +lastNum, text: cleaned.slice(lastIndex, m.index).trim() });
    }
    lastNum = m[1];
    lastIndex = re.lastIndex;
  }
  if (lastIndex !== null) parts.push({ n: +lastNum, text: cleaned.slice(lastIndex).trim() });

  return {
    present: true,
    answers: parts.filter(p => p.text.length > 0).map(p => ({ n: p.n, text: p.text.replace(/^\s*[-*]\s*/gm, '').trim() }))
  };
}

function judgeAnswer(answer, question, anchors) {
  const reasons = [];
  const text = String(answer || '').trim();
  const w = words(text);

  if (w.length < 18) reasons.push(`too short (${w.length} words — write the reasoning, not the conclusion)`);
  if (/^[^.]{0,40}\.?$/.test(text) && w.length < 8) reasons.push('not a sentence');

  if (overlap(text, question.text) > 0.62) reasons.push('this restates the question instead of answering it');
  if (SLOP.test(text)) reasons.push('this contains filler phrasing ("' + (text.match(SLOP) || [''])[0].trim() + '") — say it plainly');

  const generic = /^(yes|no|n\/?a|none|done|fixed|works|it works|looks good|lgtm|tested|all good)[.!\s]*$/i;
  if (generic.test(text)) reasons.push('that is a verdict, not an explanation');

  // Substance: the answer must name something that exists in the change itself.
  // (A file, a symbol, a constant, a number — not just plausible-sounding prose.)
  const tokens = new Set((text.match(/[A-Za-z_][A-Za-z0-9_$]{3,}|\d{2,}/g) || []).map(t => t.toLowerCase()));
  const hits = (anchors || []).filter(a => a && tokens.has(String(a).toLowerCase())).length;
  const anchorSubstring = (anchors || []).some(a => a && String(a).length > 5 && norm(text).includes(norm(a)));
  if (hits < 1 && !anchorSubstring) {
    reasons.push('name the actual thing you changed — a file, a symbol, a value, a condition');
  }

  return { ok: reasons.length === 0, reasons };
}

function evaluate(answers, questions, files) {
  const tokensOf = (f, into, cap) => {
    let n = 0;
    for (const h of f.hunks || []) {
      for (const l of h.lines) {
        if (l.type === ' ') continue;
        for (const t of (l.text.match(/[A-Za-z_][A-Za-z0-9_$]{3,}|\d{2,}/g) || [])) {
          into.add(t);
          if (++n > (cap || 400)) return;
        }
      }
    }
  };

  const anchorsFor = (q) => {
    const out = new Set();
    (q.text.match(/`([^`]+)`/g) || []).forEach(x => out.add(x.replace(/`/g, '')));
    (q.text.match(/\b\d+(?:\.\d+)?\b/g) || []).forEach(x => out.add(x));
    if (q.file && q.file !== '(the diff)') {
      out.add(q.file);
      const base = q.file.split('/').pop();
      out.add(base);
      out.add(base.replace(/\.[a-z0-9]+$/i, ''));       // charge.js -> charge
    }
    // Everything named in the lines this question points at, then the whole diff.
    const own = (files || []).filter(f => f.path === q.file);
    own.forEach(f => tokensOf(f, out));
    (files || []).forEach(f => tokensOf(f, out, 200));
    return [...out].filter(x => String(x).length > 3);
  };

  const seen = new Set();
  const per = questions.map((q, i) => {
    const a = answers.find(x => x.n === i + 1) || answers[i];
    if (!a) return { n: i + 1, ok: false, reasons: ['no answer given for this question'], answer: '' };
    const judged = judgeAnswer(a.text, q, anchorsFor(q));
    if (seen.has(norm(a.text))) judged.ok = false, judged.reasons.push('the same text was used for another question');
    seen.add(norm(a.text));
    return { n: i + 1, ok: judged.ok, reasons: judged.reasons, answer: a.text.slice(0, 2000) };
  });

  return {
    passed: per.length === questions.length && per.every(p => p.ok),
    per,
    answered: per.filter(p => p.ok).length,
    total: questions.length
  };
}

/* ---------------------------------------------------------------- rendering */

const BADGE = (label, score) => {
  const color = { low: '2ea043', moderate: 'bf8700', high: 'd93f0b', critical: 'a40e26' }[label] || '6e7781';
  return `![risk: ${label} ${score}/100](https://img.shields.io/badge/merge%20risk-${label}%20${score}%2F100-${color})`;
};

function renderQuestions({ analysis, questions, sha, pr }) {
  const top = analysis.risks.slice(0, 5).map(r =>
    `- **${r.signal}** — \`${r.file}\`${r.line ? ':' + r.line : ''}${r.detail ? ' · ' + r.detail : ''}`
  ).join('\n');

  const qs = questions.map((q, i) =>
    `**${i + 1}.** ${q.text}\n   <sub>\`${q.file}${q.line ? ':' + q.line : ''}\`</sub>`
  ).join('\n\n');

  return `${MARK_Q}
${MARK_STATE}${sha} -->

## Slopgate: ${BADGE(analysis.label, analysis.score)}

${analysis.stats.files} file${analysis.stats.files === 1 ? '' : 's'} · +${analysis.stats.additions} −${analysis.stats.deletions} · ${analysis.stats.testFiles} test file${analysis.stats.testFiles === 1 ? '' : 's'} touched

**This PR will not merge until the author answers these three.** They are drawn from what actually changed — not generated commentary, and not a judgement about whether AI was used. Nobody here can know that, and pretending otherwise is the thing that got us into this mess.

${qs}

<details><summary>What raised the score (${analysis.risks.length} signal${analysis.risks.length === 1 ? '' : 's'})</summary>

${top || '_Nothing specific — this is a size and coverage reading._'}

</details>

### How to answer

Reply in **one** comment, copying this exactly:

\`\`\`
${MARK_A}
1. your answer
2. your answer
3. your answer
\`\`\`

Rules, applied by machine: 18+ words each, name the file, symbol or value you actually touched, no "it works" verdicts, no filler phrasing. An answer that just restates the question is rejected.

<sub>Slopgate checks understanding, not authorship. It cannot tell whether a model helped you. It can tell whether you can defend what you are merging — which is the part review used to do.</sub>`;
}

function renderVerdict({ evaluation, questions, analysis }) {
  const head = evaluation.passed
    ? `## Slopgate: answered\n\nAll three answers stand up. The gate is open — a human still has to approve, this only proves the author can defend the change.`
    : `## Slopgate: not yet\n\n${evaluation.answered}/${evaluation.total} answers stand up. **Not merging yet.**`;

  const rows = questions.map((q, i) => {
    const p = evaluation.per[i];
    return `<details${p && p.ok ? '' : ' open'}><summary>${p && p.ok ? 'Answered' : 'Needs work'} — question ${i + 1}</summary>\n\n` +
      `> ${q.text}\n\n` +
      (p && p.answer ? `**You wrote:** ${p.answer.slice(0, 500)}\n\n` : '') +
      (p && p.reasons.length ? `**What is missing:** ${p.reasons.map(r => '• ' + r).join(' ')}\n\n` : '') +
      `</details>`;
  }).join('\n');

  return `${MARK_STATE}verdict -->
${head}

${rows}

<sub>Risk reading: ${analysis.label} (${analysis.score}/100). Fix the answers and reply again — this re-checks every time.</sub>`;
}

/* ---------------------------------------------------------------- velocity */

function velocity(prs) {
  // prs: [{number, score, label, createdAt, answered, additions, deletions}]
  const list = (prs || []).slice().sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  if (!list.length) return { prs: 0, weeks: [], mean: 0, unansweredRate: 0, verdict: 'no data' };

  const byWeek = new Map();
  for (const p of list) {
    const d = new Date(p.createdAt);
    const monday = new Date(d);
    monday.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const key = monday.toISOString().slice(0, 10);
    if (!byWeek.has(key)) byWeek.set(key, { week: key, prs: 0, score: 0, unanswered: 0, lines: 0 });
    const w = byWeek.get(key);
    w.prs++;
    w.score += p.score || 0;
    w.lines += (p.additions || 0) + (p.deletions || 0);
    if (!p.answered) w.unanswered++;
  }

  const weeks = [...byWeek.values()].map(w => ({
    week: w.week,
    prs: w.prs,
    meanScore: Math.round(w.score / w.prs),
    unansweredPct: Math.round((w.unanswered / w.prs) * 100),
    lines: w.lines
  }));

  const mean = Math.round(list.reduce((a, p) => a + (p.score || 0), 0) / list.length);
  const unansweredRate = Math.round((list.filter(p => !p.answered).length / list.length) * 100);
  const trend = weeks.length > 1 ? weeks[weeks.length - 1].meanScore - weeks[0].meanScore : 0;

  let verdict = 'stable';
  if (trend >= 12) verdict = 'rising — the same team is shipping riskier changes than it was a few weeks ago';
  else if (trend <= -12) verdict = 'falling — the gate is doing something';
  if (unansweredRate >= 50) verdict = 'mostly unread — most PRs are merging with no answers';

  return { prs: list.length, weeks, mean, unansweredRate, trend, verdict };
}

module.exports = {
  MARK_Q, MARK_A, MARK_STATE,
  parseAnswers, judgeAnswer, evaluate, renderQuestions, renderVerdict, velocity, overlap, BADGE
};
