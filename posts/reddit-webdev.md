Thread: r/webdev "I'm Being Pressured to Ship Slop!" (215 comments)
https://www.reddit.com/r/webdev/comments/1y109t9/im_being_pressured_to_ship_slop/

---

The part that scares me in this thread isn't the 100 PRs a day — it's that "we ship
regardless of quality" is now a stated company policy. That's not a review problem,
that's leadership having decided understanding is optional.

The only lever a senior engineer actually has left is to make understanding a *merge
requirement* instead of a personal virtue. Right now review is voluntary, and voluntary
work gets punished — exactly like the 59-up comment says.

So I built the thing I wanted and open-sourced it today. It does not review your code,
and it makes no attempt to detect AI — nothing honest can. It reads the diff and posts
three questions anchored to the real lines:

- `src/payments/charge.js` line 16: the check on `customer` is gone. What does the code
  below do when it's null, and what guarantees it can't be?
- `charge.js`: `MAX_RETRIES` went `3` → `5`. What was wrong at 3, and what breaks if it
  goes back?
- `refund.test.js`: three tests were deleted. Which behaviour is no longer covered, and
  why is it safe to stop testing it?

Merge stays blocked — it's a status check, so branch protection enforces it — until the
answers are posted as a PR comment. The answers are judged by machine: 18+ words, must
name a real symbol or value from the diff, "lgtm" fails, filler fails, restating the
question fails, padding all three with the same text fails. If the author can't answer,
the PR doesn't merge, and it isn't you being "the slow guy" — it's a check that says not
yet.

The one design decision I'll defend: **no LLM in the path.** Questions come out of the
diff deterministically (deleted null guard, changed retry literal, removed tests, empty
catch, credential-shaped string, dropped feature flag). An AI reviewer just adds another
wall of text nobody reads and can be satisfied by AI-written justification — precisely
the failure mode you're drowning in.

https://github.com/FIXFIBER/slopgate — MIT, GitHub Action, no server, no data leaves
GitHub. 76 tests including the adversarial ones (short answers, "leverage/robust/
seamless" filler, restated questions, identical padding).

Being straight about what it is not: it can't tell whether AI wrote your code, and
someone who actually reads the diff can pass it. That is the point — reading the diff is
the behaviour you're trying to buy back.

It's new, and only as good as its signal set. If it asks you a stupid question on a real
repo, that's the most useful thing you could tell me.
