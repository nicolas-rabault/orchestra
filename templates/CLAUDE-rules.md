<!-- orchestra:claude-rules -->
## Working with orchestra

- **Work happens on a worktree, never on the main branch.** Branch a worktree from latest local
  main before touching anything; main is where work lands, never where it happens.
- **A dev agent never merges its own branch.** When a branch is ready, hand it to `merge_agent`,
  which lands it through `orchestra land <branch>` — one branch at a time, through the merge gate.
- **Run the tests your change affects while you work, and leave a run of the whole suite to the
  gate.** Select changed behavior and affected consumers explicitly, even when `branchTests` is a
  bare runner command. A suspicious selector needs targeted additions, not a full-suite fallback.
  `merge_agent` runs the full suite after fetch and rebase on the integration candidate.
- **Tests must be fast and deterministic.** Use small isolated fixtures, controlled clocks and
  explicit readiness. Correctness must not require a quiet machine, special hardware, arbitrary
  sleeps or retries until green. Keep real performance/hardware benchmarks separate and explicit;
  never weaken an assertion or silently remove an existing acceptance gate.
- **Avoid duplicate validation.** Reuse valid results for unchanged code and inputs, including
  hooks that already ran the same selection. Report command, selected scope, result and duration.
- **What is committed is in English** — code, comments, commit messages, docs: whatever is written
  to be read later. Whatever is said between a person and an agent along the way can be any
  language.
- **Offline mode only: nothing that is committed names orchestra** — not a commit message, not a
  spec, not a plan, not a comment. The work is the project's; the tool that scheduled it is not part
  of the record. The merge gate refuses a landing that breaks this, naming each offending place as
  `<file>:<line>` for an added line, `commit <sha>` for a message, or `path <p>` for a file whose
  own name says it. Online this rule does not apply: the roadmap is public GitHub issues, and
  visibility is the point there.
- **Consider `git config rerere.enabled true`** in a repository whose branches are rebased all
  day: the merge gate rebases every landing onto main, and rerere remembers how a conflict was
  resolved instead of asking the next rebase to re-fight it. A recommendation, not a rule this
  project enforces — nothing here refuses a landing because it is off.

Run targeted tests through `orchestra resources run -- <command and selected cases>`. Keep runner parallelism within `ORCHESTRA_RESOURCE_CPU`. Wait on that command; do not poll from the model or launch a duplicate. Full landing gates reserve resources automatically.
