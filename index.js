/* Slopgate GitHub Action.
   On a PR: read the diff, score it, post three questions, fail the "slopgate" check.
   On an answer comment: judge the answers, flip the check to success if they hold up.
   It never executes code from the PR — it only reads the diff over the API. */
'use strict';

const fs = require('fs');
const { parseDiff } = require('./lib/diff');
const { analyze, buildQuestions } = require('./lib/analyze');
const { parseAnswers, evaluate, renderQuestions, renderVerdict, MARK_Q, MARK_A } = require('./lib/gate');
const { client } = require('./lib/github');

const CHECK_NAME = 'slopgate';

function env(name, def) {
  const v = process.env[name];
  return v === undefined || v === '' ? def : v;
}

function input(name, def) {
  const key = 'INPUT_' + name.toUpperCase().replace(/ /g, '_');
  return env(key, def);
}

function loadEvent() {
  const p = env('GITHUB_EVENT_PATH');
  if (!p || !fs.existsSync(p)) return {};
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return {}; }
}

function log(...args) { console.log('[slopgate]', ...args); }

async function main() {
  const token = input('token', env('GITHUB_TOKEN'));
  const repo = env('GITHUB_REPOSITORY');
  if (!token || !repo) { log('no token or repository — nothing to do'); return; }

  const [owner, name] = repo.split('/');
  const gh = client(token);
  const event = loadEvent();
  const eventName = env('GITHUB_EVENT_NAME');

  let prNumber = null;
  if (eventName === 'issue_comment') {
    if (!event.issue || !event.issue.pull_request) { log('comment is not on a pull request'); return; }
    prNumber = event.issue.number;
  } else if (event.pull_request) {
    prNumber = event.pull_request.number;
  }
  if (!prNumber) { log('not a pull request event (' + eventName + ')'); return; }

  const pr = await gh.pr(owner, name, prNumber);
  const sha = pr.head.sha;
  const minRisk = Number(input('min-risk', '1'));

  const diffText = await gh.diff(owner, name, prNumber);
  const files = parseDiff(diffText);
  const analysis = analyze(files);
  const questions = buildQuestions(files, analysis, Number(input('questions', '3')));

  log(`PR #${prNumber} · risk ${analysis.label} ${analysis.score}/100 · ${files.length} files`);

  const comments = await gh.comments(owner, name, prNumber);
  const botQuestion = comments.slice().reverse().find(c => c.body && c.body.includes(MARK_Q));
  const answerComment = comments.slice().reverse().find(c => c.body && c.body.includes(MARK_A));
  const verdictComment = comments.slice().reverse().find(c => c.body && c.body.includes('slopgate:state:verdict'));

  // The questions only count for the commit they were asked about.
  const answeredForThisSha = answerComment && botQuestion &&
    new Date(answerComment.created_at) > new Date(botQuestion.created_at);

  let passed = false;
  let evaluation = null;

  if (answeredForThisSha) {
    const parsed = parseAnswers(answerComment.body);
    evaluation = evaluate(parsed.answers, questions, files);
    passed = evaluation.passed;
    log(`answers from @${answerComment.user.login}: ${evaluation.answered}/${evaluation.total} stand up`);
  }

  // --- the questions comment (create once, update when the code changes)
  const questionBody = renderQuestions({ analysis, questions, sha, pr });
  if (!botQuestion) {
    await gh.createComment(owner, name, prNumber, questionBody);
    log('posted the questions');
  } else {
    const stale = !botQuestion.body.includes(sha);
    if (stale || botQuestion.body !== questionBody) {
      await gh.updateComment(owner, name, botQuestion.id, questionBody);
      log('refreshed the questions for the current commit');
    }
  }

  // --- the verdict comment
  if (evaluation) {
    const verdictBody = renderVerdict({ evaluation, questions, analysis });
    if (verdictComment) await gh.updateComment(owner, name, verdictComment.id, verdictBody);
    else await gh.createComment(owner, name, prNumber, verdictBody);
    log(passed ? 'gate open' : 'gate stays shut');
  }

  // --- the check run is what actually blocks the merge
  const summary = passed
    ? `All ${evaluation.total} answers stand up. The author can defend this change. A human still has to approve it.`
    : evaluation
      ? `${evaluation.answered}/${evaluation.total} answers stand up. Risk reads ${analysis.label} (${analysis.score}/100).`
      : `Waiting on the author to answer ${questions.length} questions. Risk reads ${analysis.label} (${analysis.score}/100).`;

  const detail = questions.map((q, i) => `${i + 1}. ${q.text}`).join('\n\n');
  const checkBody = {
    name: CHECK_NAME,
    head_sha: sha,
    status: 'completed',
    conclusion: passed || analysis.score < minRisk ? 'success' : 'failure',
    output: {
      title: passed ? 'Author answered' : analysis.score < minRisk ? 'Below the risk threshold' : 'Waiting on the author',
      summary,
      text: detail.length > 60000 ? detail.slice(0, 60000) + '\n…' : detail
    }
  };

  const existing = await gh.checks(owner, name, sha);
  const mine = (existing.check_runs || []).find(c => c.name === CHECK_NAME);
  if (mine) await gh.updateCheck(owner, name, mine.id, checkBody);
  else await gh.createCheck(owner, name, checkBody);

  log(`check "${CHECK_NAME}" → ${checkBody.conclusion}`);
}

main().catch(err => {
  console.error('[slopgate] ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
