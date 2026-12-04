#!/usr/bin/env node
/* Slopgate CLI — run the same analysis the gate runs, locally.
   node cli.js analyze --diff change.diff [--md|--json]
   node cli.js check --diff change.diff --answers answers.md
   node cli.js velocity --repo owner/name [--limit 30]
   node cli.js demo */
'use strict';

const fs = require('fs');
const path = require('path');
const { parseDiff } = require('./lib/diff');
const { analyze, buildQuestions } = require('./lib/analyze');
const { parseAnswers, evaluate, renderQuestions, renderVerdict, velocity } = require('./lib/gate');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function readInput() {
  const file = arg('diff');
  if (typeof file === 'string') return fs.readFileSync(file, 'utf8');
  if (process.stdin.isTTY) {
    console.error('No diff. Pipe one in (git diff main...HEAD | slopgate analyze) or pass --diff FILE.');
    process.exit(2);
  }
  return fs.readFileSync(0, 'utf8');
}

function run(diffText) {
  const files = parseDiff(diffText);
  if (!files.length) {
    console.error('That does not parse as a unified diff.');
    process.exit(2);
  }
  const analysis = analyze(files);
  const questions = buildQuestions(files, analysis, 3);
  return { files, analysis, questions };
}

const C = process.stdout.isTTY && !process.env.NO_COLOR
  ? { dim: '\x1b[2m', b: '\x1b[1m', r: '\x1b[0m', red: '\x1b[31m', yel: '\x1b[33m', grn: '\x1b[32m', cy: '\x1b[36m' }
  : { dim: '', b: '', r: '', red: '', yel: '', grn: '', cy: '' };

function printHuman({ analysis, questions, files }) {
  const color = analysis.label === 'critical' || analysis.label === 'high' ? C.red : analysis.label === 'moderate' ? C.yel : C.grn;
  console.log(`\n${C.b}merge risk: ${color}${analysis.label} ${analysis.score}/100${C.r} ${C.dim}(${analysis.stats.files} files, +${analysis.stats.additions} −${analysis.stats.deletions})${C.r}`);

  if (analysis.risks.length) {
    console.log(`\n${C.b}signals${C.r}`);
    for (const r of analysis.risks) {
      console.log(`  ${C.cy}${r.signal.padEnd(18)}${C.r} ${(r.file + (r.line ? ':' + r.line : '')).padEnd(44)} ${C.dim}${r.detail || ''}${C.r}`);
    }
  } else {
    console.log(`\n${C.dim}nothing specific raised — this reading is only size and coverage${C.r}`);
  }

  console.log(`\n${C.b}the three questions${C.r}`);
  questions.forEach((q, i) => {
    console.log(`\n  ${C.b}${i + 1}.${C.r} ${q.text}`);
    console.log(`     ${C.dim}${q.file}${q.line ? ':' + q.line : ''}  ·  anchor: ${q.signal}${C.r}`);
  });
  console.log(`\n${C.dim}Answer format: a comment containing "<!-- slopgate:answers -->" then 1./2./3.${C.r}\n`);
}

async function main() {
  const cmd = process.argv[2] || 'analyze';

  if (cmd === 'demo') {
    return printHuman(run(fs.readFileSync(path.join(__dirname, 'demo', 'risky.diff'), 'utf8')));
  }

  if (cmd === 'analyze') {
    const out = run(readInput());
    if (arg('json')) return console.log(JSON.stringify({
      score: out.analysis.score, label: out.analysis.label, stats: out.analysis.stats,
      risks: out.analysis.risks, questions: out.questions
    }, null, 2));
    if (arg('md')) return console.log(renderQuestions({ analysis: out.analysis, questions: out.questions, sha: 'local' }));
    printHuman(out);

    const failOver = arg('fail-over');
    if (failOver !== undefined && out.analysis.score >= Number(failOver)) process.exit(3);
    return;
  }

  if (cmd === 'check') {
    const diffText = readInput();
    const out = run(diffText);
    const ansFile = arg('answers');
    if (typeof ansFile !== 'string') {
      console.error('Pass --answers FILE (a markdown block in the format the bot posts).');
      process.exit(2);
    }
    const body = fs.readFileSync(ansFile, 'utf8');
    const parsed = parseAnswers(body);
    if (!parsed.present) {
      console.error('No "<!-- slopgate:answers -->" marker found in that file.');
      process.exit(2);
    }
    const evaluation = evaluate(parsed.answers, out.questions, out.files);
    if (arg('md')) return console.log(renderVerdict({ evaluation, questions: out.questions, analysis: out.analysis }));

    console.log(`\n${evaluation.passed ? C.grn + 'PASS' : C.red + 'FAIL'}${C.r}  ${evaluation.answered}/${evaluation.total} answers stand up\n`);
    out.questions.forEach((q, i) => {
      const p = evaluation.per[i];
      console.log(`${p && p.ok ? C.grn + 'ok  ' + C.r : C.red + 'no  ' + C.r} Q${i + 1}: ${q.text.slice(0, 90)}…`);
      if (p && !p.ok) p.reasons.forEach(r => console.log(`        ${C.dim}→ ${r}${C.r}`));
    });
    console.log('');
    process.exit(evaluation.passed ? 0 : 1);
  }

  if (cmd === 'velocity') {
    const repo = arg('repo') || process.env.GITHUB_REPOSITORY;
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (!repo || !token) {
      console.error('Need --repo owner/name and GITHUB_TOKEN (the gh CLI can supply one: export GITHUB_TOKEN=$(gh auth token)).');
      process.exit(2);
    }
    const { client } = require('./lib/github');
    const gh = client(token);
    const [owner, name] = String(repo).split('/');
    const limit = Number(arg('limit') || 30);
    const pulls = await gh.listPulls(owner, name, 'all', limit);
    const rows = [];
    for (const pr of pulls.slice(0, limit)) {
      let score = 0, label = 'low', answered = false;
      try {
        const files = parseDiff(await gh.diff(owner, name, pr.number));
        const a = analyze(files);
        score = a.score; label = a.label;
      } catch (e) { /* skip unreadable */ }
      try {
        const comments = await gh.comments(owner, name, pr.number);
        answered = comments.some(c => c.body && c.body.includes('slopgate:answers'));
      } catch (e) { /* ignore */ }
      rows.push({ number: pr.number, score, label, createdAt: pr.created_at, answered, additions: pr.additions, deletions: pr.deletions, title: pr.title });
    }
    const v = velocity(rows);
    if (arg('json')) return console.log(JSON.stringify({ velocity: v, prs: rows }, null, 2));

    console.log(`\n${C.b}slop velocity — ${repo} (last ${rows.length} PRs)${C.r}`);
    console.log(`mean risk ${v.mean}/100 · ${v.unansweredRate}% merged with no answers\n`);
    console.log(`  ${'week'.padEnd(12)} ${'PRs'.padStart(4)} ${'risk'.padStart(5)} ${'unanswered'.padStart(11)} ${'lines'.padStart(7)}`);
    for (const w of v.weeks) {
      console.log(`  ${w.week.padEnd(12)} ${String(w.prs).padStart(4)} ${String(w.meanScore).padStart(5)} ${(w.unansweredPct + '%').padStart(11)} ${String(w.lines).padStart(7)}`);
    }
    console.log(`\n  ${v.verdict}\n`);
    return;
  }

  console.error(`Unknown command "${cmd}". Use analyze | check | velocity | demo.`);
  process.exit(2);
}

main().catch(e => { console.error(e.message); process.exit(2); });
