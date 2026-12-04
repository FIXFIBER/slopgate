# Slopgate

**A merge gate that quizzes the PR author.**

Review collapsed because no one has a cheap way to test whether the person opening the PR understands it. The only options left are "review everything" (impossible at 100 PRs a day) or "review nothing" (what most teams are doing now). Slopgate adds a third: **merge is blocked until the author can answer three questions a reviewer would ask, drawn from the diff itself.**

```
merge risk: critical 100/100 (3 files, +22 −37)

  1. `src/payments/charge.js` line 20: there is a credential-shaped literal in this
     diff. Where does that value come from, what does it unlock, and what is the
     rotation plan now that it is in the commit history?
  2. `src/payments/refund.test.js`: tests were removed. Which specific behaviour is
     no longer covered, and why is it safe to stop testing it?
  3. `src/payments/charge.js` line 16: the check on `customer` is gone. What does the
     code below do when `customer` is null or missing, and what guarantees it cannot be?
```

## Why not just use an AI reviewer

Because an AI reviewer produces *another* wall of text nobody reads, and it can be satisfied by AI-generated justification. This is the opposite of that:

- **No model in the path.** Questions are derived deterministically from what changed: a literal that moved `3 → 5`, a deleted null guard, a swallowed error, a dropped test, a credential-shaped string. Every question is anchored to a file and a line. Nothing is generated prose.
- **The gate is the product.** Merge stays blocked until answers are posted as a PR comment. That is a status check, so branch protection enforces it.
- **Answer slop is rejected too.** 18+ words each, must name a real symbol/file/value from the diff, no "lgtm", no "I leveraged a robust comprehensive approach". Restating the question fails. Padding all three with identical text fails.
- **It never claims to detect AI.** It cannot know, and any tool that says otherwise is selling you a coin flip. It tests the one thing review was actually for: can the author defend this change?

## Install

1. Copy [`examples/slopgate.yml`](examples/slopgate.yml) to `.github/workflows/slopgate.yml`.
2. In **Settings → Branches**, require the status check **`slopgate`**.

That is it. No app to install, no server to run, no database, no data leaves GitHub.

```yaml
name: Slopgate
on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]
permissions:
  contents: read
  pull-requests: write
  checks: write
jobs:
  gate:
    runs-on: ubuntu-latest
    if: >
      github.event_name == 'pull_request_target' ||
      (github.event.issue.pull_request && contains(github.event.comment.body, 'slopgate:answers'))
    steps:
      - uses: FIXFIBER/slopgate@main
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
```

`pull_request_target` is used deliberately: the action **only reads the diff over the API and never checks out or executes PR code**, and it means the gate also works on pull requests from forks. There is no `actions/checkout` step anywhere in it.

## Signal set

| Signal | What it catches |
|---|---|
| `secret` | live keys, tokens, `-----BEGIN PRIVATE KEY-----`, vendor prefixes (`sk_live_`, `ghp_`, `AKIA`, `xox[baprs]-`) |
| `destructiveSql` | `DROP TABLE`, `TRUNCATE`, `DELETE`/`UPDATE` with no `WHERE` |
| `authTouched` | changes in auth, roles, permissions, sessions, middleware |
| `testsRemoved` | deleted or net-shrunk test files |
| `migration` | schema and migration changes |
| `emptyCatch` / `broadCatch` / `errorRemoved` | errors swallowed, widened, or no longer handled |
| `nullGuardRemoved` | a null check deleted while the code below assumes it |
| `literalTiming` / `literalChange` | `3 → 5` on a retry, timeout, limit, backoff, TTL |
| `forceUnwrap` | `as any`, `!`, `@ts-ignore`, `# type: ignore`, `eslint-disable` |
| `flagRemoved` | a feature-flag branch deleted |
| `apiSignature` | an exported function's parameters changed |
| `depAdded`, `asyncAdded`, `debugLeft`, `commentedOut`, `todoAdded`, `largeDiff`, `noTestChanges` | the usual residue |

Risk is a weighted sum, capped at 100, labelled `low / moderate / high / critical`.

## Local use

```bash
git diff main...HEAD | npx slopgate analyze          # what would the gate ask?
git diff main...HEAD | npx slopgate analyze --json   # machine-readable
npx slopgate check --diff change.diff --answers a.md # would these answers pass?
npx slopgate velocity --repo owner/name --limit 30   # slop velocity, for the manager
npx slopgate demo                                     # the built-in bad PR
```

`slopgate velocity` prints PRs per week, mean risk, share merged with no answers, and a verdict — so a manager can see the trend instead of feeling it:

```
week          PRs  risk  unanswered   lines
2026-01-05      4    20         50%    1800
2026-01-12      4    35         50%    1800
2026-01-19      4    50         50%    1800

rising — the same team is shipping riskier changes than it was a few weeks ago
```

## Answering a gate

The bot posts the format. One comment:

```
<!-- slopgate:answers -->
1. That key is the Stripe idempotency secret copied from the vault at deploy time...
2. The three tests covered the not_found branch and empty-id rejection...
3. customer can only be null when checkout.js fails the lookup, and that path throws first...
```

Passing means the check turns green. A human still has to approve the PR — Slopgate only proves the author can defend the change, so review can spend its time on the parts that need judgement.

## Limits, stated plainly

- It cannot tell whether a model wrote the code. Nothing can.
- It can be gamed by someone who reads the diff and writes plausible prose. **That is the win** — reading the diff is the behaviour we are buying.
- The questions are only as good as the signal set. A silent logic inversion in a clean-looking diff may not be caught; the fallback questions ("what breaks if no test would catch it", "what is the revert order") still apply.
- `pull_request_target` means the workflow runs with write permissions on `pull_request_target` events. Keep the action pinned to a tag in production, review changes to it, and never add a checkout step for PR code.

## Tests

```bash
npm test     # 76 checks: diff parsing, every signal, question quality, gate bypass attempts
```

The suite includes the adversarial cases: short answers, filler phrasing ("leverage", "robust", "seamless"), answers that restate the question, answers naming nothing from the diff, identical padding across all three, and a comment with no answer block at all.

## Licence

MIT.
