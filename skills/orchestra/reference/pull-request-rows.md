# Pull-request review rows

Read when this tick has a row on the standing `pr` roadmap. Nothing here applies to any other row.

## Pull-request review rows

A sixth thing this protocol conducts, and it is not a sixth KIND of row: a pull request is an
ordinary task. Spec: `docs/specs/2026-09-07-pr-review-in-orchestra-design.md`. The `pr-sweep` skill
writes the roadmap and `pr-triage` is what its workers follow.

**What one is.** A row on the standing `pr` roadmap, published `destination: local` so it reaches
neither the issue tracker nor anything the repository carries. Its ID is `PR<number>`, its branch is
`pr<number>-review`, and its register row carries **`base`** — the sha of the pull request's own
head, fetched by the sweep (`git fetch origin pull/<N>/head`). `base` is the only field on that row
no command writes.

**The launch differs in exactly one token**, and step 8's launch line names it:

```sh
git worktree add <worktrees>/<slug> -b <branch> <base>
```

`<base>` instead of the project's main branch. The `-b` form is unchanged, so `guard-claim` sees the
gesture exactly as it does for anything else — but a review roadmap is published `destination:
local`, where a claim is recorded nowhere, so the guard lets the launch through rather than demand
evidence that store cannot produce (`startVerdict`'s `unrecordable`, `lib/roadmap/policy.mjs`).
`orchestra roadmap claim` comes first exactly as it does for anything else — the guard is the
backstop, not the mechanism — and the worktree is the pull request as its author wrote it. **A row
with no `base` is not launchable**: cutting from main would give the worker your own code to review.
Say so and fetch it rather than launching anyway.

Everything else is the protocol you already run. The framing pass IS the sweep's own step 6 — the
board, then the grouped questions, with `options` on every `pending[]` item — so a review row
arrives with its forks already answered. Its one interruption, **when it has one**, is the hands-on
gate: a pull request that ships something a human looks at or uses gets the same treatment as any
other such row — the maintainer opens the server the worker started and tries the PR themselves. A
pull request that ships nothing of the sort gets no interruption at all, exactly as
`## The hands-on gate` says of everything else; its verdict and its pending review are reported at
the checkpoint like any other report. The review brief's own dev-server line is conditional for
this reason.

**The card links out to the pull request on its own, and you write nothing to make it.** The page
reads the number off the row id (`PR<number>`, the branch as fallback) and the repository out of
this checkout's `origin`, and draws `open the pull request on GitHub →` under `what to open`
(`pullRequestUrl`, `lib/monitor/model.mjs`). So **do not put the pull request in `links[]`** — a
hand-written copy collapses onto the derived button anyway, deduplicated by URL, and writing it is
work that buys nothing. `links[]` on a review row is for everything else the maintainer should be
able to open: a preview deployment the PR builds, the run that failed.

**How a row ends.** Never by anything anybody types.

| The worker's verdict | What happens | Status |
|---|---|---|
| `merge` | the maintainer clicks Merge on GitHub; GitHub reports `MERGED` | `landed`, derived by the board and the next ready pass |
| `review` | a pending review is left; the ball is with the maintainer, then the author | `review` until the PR moves |
| `decline` | a direction file is written and a decline note drafted to paste | `dropped` |
| `dismissed` | one ledger line and nothing else | `dropped` |

The ledger's word is `dismissed`, not `dismiss`: `orchestra pr log` accepts `review`, `merge`,
`decline` and `dismissed`, and refuses anything else rather than writing it.

**GitHub is the completion authority for `pr/PR<number>` rows.** `orchestra roadmap board`
and `orchestra ready` read the exact PR numbers in one bounded, read-only GitHub request.
`MERGED` derives `landed`; `CLOSED` derives `dropped`. Neither local main, commit subjects nor
absence from the open scan proves which of those happened. A stale checkout or a rewritten
squash title therefore needs no repair and no second merge-confirmation click.

The monitor refreshes that board through its normal cache (30 seconds after a successful read).
A terminal PR status overrides the register's old review status and hides its pending questions.
`orchestra ready --json` returns the reconciled rows with terminal PR questions cleared; **the
conductor applies those rows to the register**, like its other reconciliation corrections.
The command itself does not persist the register. Retain any question history in `answered[]`
when applying the correction, recording that GitHub resolved the question rather than inventing
an answer from the maintainer.

If GitHub cannot answer, the board reports a warning and preserves the current review. Do not
infer a merge from a matching title, or relaunch a review because its local ref disappeared.
An ordinary implementation row still uses the existing git derivation.

A `decline` or `dismissed` verdict still ends the local review as `dropped`. Worktree cleanup
is separate: let the existing cleanup checks prove it is safe. Never force deletion simply
because GitHub reports the PR merged; the review worktree may contain additional local work.
Keep active review worktrees until their rows are terminal.

**The one thing you never do: merge the pull request, or run `orchestra land` on a review row.** The
gate is for branches this project owns. `pr-triage`'s first hard rule is the worker's and it is
yours: the only write anywhere on GitHub is a PENDING review, private to the maintainer. No merge,
no close, no label, no assignee, no comment. Orchestra having a merge gate does not soften it.
