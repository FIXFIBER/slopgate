/* Slopgate tests. No framework: node test/run.cjs */
'use strict';

const fs = require('fs');
const path = require('path');
const { parseDiff, isTestFile } = require('../lib/diff');
const { analyze, buildQuestions } = require('../lib/analyze');
const { parseAnswers, evaluate, judgeAnswer, velocity, renderQuestions, renderVerdict } = require('../lib/gate');

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; fails.push(name + (extra ? ' — ' + extra : '')); console.log('  FAIL  ' + name + (extra ? ' — ' + extra : '')); }
}
const eq = (name, a, b) => ok(name, a === b, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`);

function diffFor(fileLines, path = 'src/app.js') {
  // fileLines: array of [type, text]; builds a minimal but valid unified diff
  let oldN = 1, newN = 1;
  const body = fileLines.map(([t, text]) => {
    if (t === '-') return '-' + text;
    if (t === '+') return '+' + text;
    return ' ' + text;
  }).join('\n');
  const added = fileLines.filter(l => l[0] === '+').length;
  const removed = fileLines.filter(l => l[0] === '-').length;
  return `diff --git a/${path} b/${path}
index 1111111..2222222 100644
--- a/${path}
+++ b/${path}
@@ -1,${fileLines.length - added + removed} +1,${fileLines.length - removed + added} @@
${body}
`;
}

// ---------------------------------------------------------------- diff parsing
console.log('\n[1] diff parsing');
{
  const files = parseDiff(fs.readFileSync(path.join(__dirname, '..', 'demo', 'risky.diff'), 'utf8'));
  eq('parses all three files', files.length, 3);
  const plus = files[0].hunks.reduce((n, h) => n + h.lines.filter(l => l.type === '+').length, 0);
  const minus = files[0].hunks.reduce((n, h) => n + h.lines.filter(l => l.type === '-').length, 0);
  eq('addition count matches the hunk contents', files[0].additions, plus);
  eq('deletion count matches the hunk contents', files[0].deletions, minus);
  ok('the fixture is a real-size change', plus > 5 && minus > 5, `${plus}/${minus}`);
  eq('reads the path', files[0].path, 'src/payments/charge.js');
  ok('reads hunk line numbers', files[0].hunks[0].newStart === 12, String(files[0].hunks[0].newStart));
  ok('hunk starts are positive integers', files.every(f => f.hunks.every(h => h.newStart > 0)));
  ok('recognises a test file', isTestFile('src/payments/refund.test.js'));
  ok('recognises a python test file', isTestFile('tests/test_api.py'));
  ok('does not mistake a normal file for a test', !isTestFile('src/contest.js'));

  const empty = parseDiff('');
  eq('empty input parses to nothing', empty.length, 0);
  const junk = parseDiff('this is not a diff\njust words');
  eq('junk parses to nothing', junk.length, 0);
  const crlf = parseDiff('diff --git a/x.js b/x.js\r\n--- a/x.js\r\n+++ b/x.js\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n');
  ok('handles CRLF diffs', crlf.length === 1 && crlf[0].path === 'x.js', JSON.stringify(crlf.map(f => f.path)));
  ok('CRLF diff still yields a line', crlf[0].hunks[0].lines.length === 2, String(crlf[0] && crlf[0].hunks[0].lines.length));
}

// ---------------------------------------------------------------- signals
console.log('\n[2] every signal fires on the thing it names');
const cases = [
  ['secret', diffFor([['-', "const k = process.env.KEY;"], ['+', "const k = 'sk_live_EXAMPLENOTREAL000000';"]])],
  ['secret', diffFor([['+', 'AWS_KEY = "AKIAIOSFODNN7EXAMPLE"']], 'config.py')],
  ['destructiveSql', diffFor([['+', 'DELETE FROM users;']], 'migrations/001.sql')],
  ['destructiveSql', diffFor([['+', 'DROP TABLE invoices;']], 'migrations/002.sql')],
  ['nullGuardRemoved', diffFor([['-', 'if (!order) { throw new Error("no order"); }'], ['+', 'const id = order.id;']])],
  ['literalTiming', diffFor([['-', 'const MAX_RETRIES = 3;'], ['+', 'const MAX_RETRIES = 5;']])],
  ['emptyCatch', diffFor([['+', 'try { go(); } catch (e) {'], ['+', '}']])],
  ['forceUnwrap', diffFor([['+', 'const user = data!.user;']], 'src/app.ts')],
  ['forceUnwrap', diffFor([['+', 'const thing = payload as any;']], 'src/app.ts')],
  ['debugLeft', diffFor([['+', 'console.log("here", x);']])],
  ['flagRemoved', diffFor([['-', 'if (flags.newCheckout) {'], ['+', 'if (true) {']])],
  ['testsRemoved', diffFor([['-', "test('refunds', () => { expect(1).toBe(1); });"], ['-', "test('or did it', () => {});"]], 'src/a.test.js')],
  ['migration', diffFor([['+', 'ALTER TABLE users ADD COLUMN age int;']], 'migrations/003_add_age.sql')]
];

for (const [signal, diff] of cases) {
  const files = parseDiff(diff);
  const a = analyze(files);
  ok(`${signal} detected`, a.risks.some(r => r.signal === signal),
     a.risks.map(r => r.signal).join(',') || 'no signals');
}

{
  const a = analyze(parseDiff(diffFor([['+', 'ALTER TABLE users ADD COLUMN age int;']], 'db/migrations/003.sql')));
  ok('a migration alone is not a low risk', a.score >= 20, String(a.score));
  const s = analyze(parseDiff(diffFor([['+', 'const k = "sk_live_EXAMPLENOTREAL000000";']])));
  ok('a live key alone is a high risk', s.score >= 45, String(s.score));
}

// ---------------------------------------------------------------- risk shape
console.log('\n[3] the risk reading');
{
  const heavy = analyze(parseDiff(fs.readFileSync(path.join(__dirname, '..', 'demo', 'risky.diff'), 'utf8')));
  eq('the demo diff is critical', heavy.label, 'critical');
  ok('score is capped at 100', heavy.score === 100, String(heavy.score));
  ok('risks are sorted heaviest first', heavy.risks[0].weight >= heavy.risks[heavy.risks.length - 1].weight);

  const clean = analyze(parseDiff('diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,2 +1,2 @@\n-old\n+new\n'));
  ok('a docs-only change scores low', clean.score < 20, String(clean.score));
  eq('a docs-only change is labelled low', clean.label, 'low');
  ok('docs changes raise no code signals', clean.risks.every(r => r.signal === 'largeDiff' || r.signal === 'noTestChanges'), clean.risks.map(r => r.signal).join(','));

  const empty = analyze([]);
  eq('empty diff scores zero', empty.score, 0);
  ok('empty diff does not throw', Array.isArray(empty.risks));
}

// ---------------------------------------------------------------- questions
console.log('\n[4] the questions a reviewer would actually ask');
{
  const files = parseDiff(fs.readFileSync(path.join(__dirname, '..', 'demo', 'risky.diff'), 'utf8'));
  const a = analyze(files);
  const qs = buildQuestions(files, a, 3);
  eq('exactly three questions', qs.length, 3);
  ok('every question is anchored to a file and a line', qs.every(q => q.file && q.text.includes(q.file.split('/').pop()) || q.text.includes(q.file)));
  ok('every question names something concrete', qs.every(q => /`[^`]+`|line \d+/.test(q.text)), qs.map(q => q.text).join(' | '));
  ok('no question is generic filler', qs.every(q => q.text.length > 60));
  eq('no duplicate question ids', new Set(qs.map(q => q.id)).size, 3);

  const again = buildQuestions(parseDiff(fs.readFileSync(path.join(__dirname, '..', 'demo', 'risky.diff'), 'utf8')), a, 3);
  eq('question ids are stable across runs', again.map(q => q.id).join(), qs.map(q => q.id).join());
  eq('the heaviest signal gets a question', qs[0].signal, 'secret');

  const dirty = [['+', 'const x = 1;'], ['+', 'const y = 2;'], ['+', 'fetch("/new")'], ['+', 'render()'], ['+', 'log()']];
  const fallback = buildQuestions(parseDiff(diffFor(dirty)), analyze(parseDiff(diffFor(dirty))), 3);
  eq('a clean diff still gets three questions', fallback.length, 3);
  ok('fallback questions ask about flow and rollback', fallback.some(q => /control flow|revert|break|tried/i.test(q.text)), fallback.map(q => q.text).join(' | '));

  const md = renderQuestions({ analysis: a, questions: qs, sha: 'abc123' });
  ok('the comment carries the answer marker', md.includes('<!-- slopgate:answers -->'));
  ok('the comment states the risk', md.includes('100/100'));
  ok('the comment says what it cannot do', /cannot tell whether a model helped/i.test(md));
}

// ---------------------------------------------------------------- answers
console.log('\n[5] can the gate be talked past?');
const files = parseDiff(fs.readFileSync(path.join(__dirname, '..', 'demo', 'risky.diff'), 'utf8'));
const analysis = analyze(files);
const questions = buildQuestions(files, analysis, 3);

const GOOD = `<!-- slopgate:answers -->
1. That sk_live_ key is the Stripe idempotency secret we copy from the payments vault at deploy time. It only unlocks charge creation for the live account, and I will rotate it in the Stripe dashboard once this is reverted out of the branch history and force-pushed.
2. The three tests I deleted covered the not_found branch and the empty-id rejection in refundOrder. Both behaviours are gone from src/payments/refund.js now, so the tests would fail by design rather than by regression.
3. customer can only be null when the caller passes a session that failed the lookup in checkout.js, and that path now throws before reaching chargeCustomer, so the guard was unreachable and I removed it deliberately.`;

const bad = {
  'too short': `<!-- slopgate:answers -->\n1. it is fine\n2. tests\n3. yes`,
  'slop phrasing': `<!-- slopgate:answers -->
1. I leveraged a robust and comprehensive approach to ensure the seamless handling of the idempotency_key value across the platform in a holistic manner.
2. The tests were removed to streamline the suite and provide a more comprehensive and robust coverage strategy going forwards for the team.
3. The customer object is always defined because we utilise a robust validation layer that ensures the value is comprehensive and seamless at all times.`,
  'restates the question': `<!-- slopgate:answers -->
1. Which specific behaviour is no longer covered and why is it safe to stop testing it, because the tests were removed from this file and so the behaviour is no longer covered at all.
2. Which specific behaviour is no longer covered and why is it safe to stop testing it, because the tests were removed from this file and so the behaviour is no longer covered at all.
3. Which specific behaviour is no longer covered and why is it safe to stop testing it, because the tests were removed from this file and so the behaviour is no longer covered at all.`,
  'no anchors named': `<!-- slopgate:answers -->
1. Because it was the right thing to do at the time and it makes the whole flow work the way we want it to work in production for everybody.
2. Because those tests were not really adding value any more and the team decided that the time was better spent on other things entirely.
3. Because the value is always there when it arrives and there is no way for it to be missing in the current setup as far as I can tell.`,
  'missing an answer': `<!-- slopgate:answers -->\n1. ${'word '.repeat(25)}`
};

{
  const parsed = parseAnswers(GOOD);
  ok('parses three numbered answers', parsed.present && parsed.answers.length === 3, JSON.stringify(parsed.answers.map(a => a.n)));
  const ev = evaluate(parsed.answers, questions, files);
  ok('a real answer passes the gate', ev.passed, JSON.stringify(ev.per.map(p => p.reasons)));
  eq('all three counted', ev.answered, 3);

  for (const [name, body] of Object.entries(bad)) {
    const p = parseAnswers(body);
    const e = evaluate(p.answers, questions, files);
    ok(`rejects: ${name}`, !e.passed, 'it passed: ' + JSON.stringify(e.per.map(x => x.ok)));
  }

  const none = parseAnswers('looks good to me');
  ok('a comment with no answer marker is not an answer', !none.present);

  const htmlOnly = parseAnswers('<!-- slopgate:answers -->\n<!-- nothing else -->');
  ok('an empty answer block does not pass', !evaluate(htmlOnly.answers, questions, files).passed);

  const swapped = `<!-- slopgate:answers -->\n1. ${'a'.repeat(200)}\n2. ${'a'.repeat(200)}\n3. ${'a'.repeat(200)}`;
  const se = evaluate(parseAnswers(swapped).answers, questions, files);
  ok('identical padding for all three fails', !se.passed);
}

// ---------------------------------------------------------------- judge unit
console.log('\n[6] the answer judge');
{
  const q = questions[0];
  const anchors = [q.file, 'charge.js', 'sk_live_EXAMPLENOTREAL000000', '20'];
  ok('long prose naming the symbol passes', judgeAnswer('The key at charge.js line 20 is the live Stripe secret and I will rotate it in the dashboard before this merges, which is why it was copied from vault.', q, anchors).ok);
  ok('an 8-word answer fails', !judgeAnswer('I fixed it and it works now.', q, anchors).ok);
  ok('a verdict word fails', !judgeAnswer('lgtm', q, anchors).ok);
  ok('filler phrasing fails', !judgeAnswer('It is important to note that the key is used by the robust payments pipeline and we will handle it soon enough.', q, anchors).ok);
  const r = judgeAnswer('blah blah blah', q, anchors);
  ok('rejections carry a reason', r.reasons.length > 0 && typeof r.reasons[0] === 'string');
}

// ---------------------------------------------------------------- velocity
console.log('\n[7] slop velocity');
{
  const prs = [];
  const base = new Date('2026-01-05T10:00:00Z');
  for (let w = 0; w < 3; w++) {
    for (let i = 0; i < 4; i++) {
      prs.push({
        number: w * 4 + i,
        score: 20 + w * 15,
        createdAt: new Date(base.getTime() + w * 7 * 864e5 + i * 36e5).toISOString(),
        answered: i % 2 === 0,
        additions: 100, deletions: 50
      });
    }
  }
  const v = velocity(prs);
  eq('counts the PRs', v.prs, 12);
  eq('groups into weeks', v.weeks.length, 3);
  ok('finds a rising trend', v.trend > 0, String(v.trend));
  ok('reports unanswered share', v.unansweredRate === 50, String(v.unansweredRate));
  ok('gives a verdict in words', typeof v.verdict === 'string' && v.verdict.length > 10);
  const empty = velocity([]);
  eq('no PRs is handled', empty.prs, 0);
}

// ---------------------------------------------------------------- rendering
console.log('\n[8] the posts');
{
  const ev = evaluate(parseAnswers(GOOD).answers, questions, files);
  const v = renderVerdict({ evaluation: ev, questions, analysis });
  ok('verdict says it is open', /answered/i.test(v) && !/not yet/i.test(v), v.slice(0, 80));

  const failEv = evaluate(parseAnswers(bad['too short']).answers, questions, files);
  const v2 = renderVerdict({ evaluation: failEv, questions, analysis });
  ok('failure verdict is blunt', /not yet/i.test(v2));
  ok('failure verdict shows what is missing', /What is missing/.test(v2));

  const md = renderQuestions({ analysis, questions, sha: 'x' });
  ok('question comment stays under GitHub\'s size limit', md.length < 60000, String(md.length));
  ok('question comment hides machine state', md.includes('<!-- slopgate:state:'));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('\nFAILURES:'); fails.forEach(f => console.log(' - ' + f)); process.exit(1); }
