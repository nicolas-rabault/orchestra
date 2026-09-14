# Test congestion retrospective — 2026-09-14

## Observed evidence

Read-only inspection of the local planetCraft, duckJam and OpenSEA registers, configurations,
journals and landing attempt ledgers. Counts below describe the retained files at inspection time,
not all historical work and not a measurement of CPU time.

| Project | Recorded landing attempts | Landed | Gate refused | Rebase conflict | Other | Sum of attempt durations | Sum for non-landed attempts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| planetCraft | 32 | 16 | 8 | 2 | 6 waiting | 8.13 h | 3.66 h |
| duckJam | 174 | 84 | 52 | 29 | 8 waiting, 1 precondition | 28.27 h | 8.92 h |

Sources: each project's `.orchestra/gate/attempts.jsonl`. DuckJam's retained window runs from
September 9 08:17 UTC to September 13 23:37 UTC. Durations are `endedAt - startedAt`: the wrapper
starts its clock before acquiring the landing lock, so they include queue waiting, rebase, setup,
gates and cleanup. They must not be presented as test runtime or entirely avoidable waste. Some
refusals are real regressions; the files do not support assigning every refusal to congestion.

OpenSEA has one editorial review and no retained landing attempts. It offers no evidence for a
large-project scaling conclusion.

Specific evidence from the journals and current scripts:

- **planetCraft journal line 769, September 7 17:17 UTC:** the recorded `serverHostSeed` case took
  100.065 s under load versus 9.381 s alone (10.7x). Related persistence tests also slowed down.
  This is evidence of machine-sensitive execution, not proof that every assertion failure is noise.
- **planetCraft line 778, September 7 20:02 UTC:** a documentation-only landing cost four attempts
  and 76 minutes; suites at 1,710 s and 1,260 s are compared with a 262 s idle-machine baseline.
  Line 791 reports a 120 s timeout failing at 134 s even after earlier timeout increases.
- **planetCraft line 1531, September 13 13:44 UTC:** PF1 reports `test:branch` covering 226 files /
  2,575 tests, then a commit hook covering 224 / 2,553. These are strongly overlapping selections;
  the log alone cannot prove identical revisions or compute the exact redundant runtime.
- **duckJam lines 274–286, September 8:** the conductor first blames load 170 and amends a blanket
  launch freeze. Line 286 then identifies 228 errors with `No space left on device`, 1.5 GiB free,
  and revises the earlier load diagnosis. CPU admission alone would not fix that incident.
- **duckJam lines 2214–2221, September 13 23:28–23:30 UTC:** a full gate had already run 380 Node
  and 664 Python tests before refusing a namespace-documentation contract. The correction was
  subsequently checked with 39 targeted tests in 1.14 s. Cheap independent contract checks belong
  early in the gate sequence; full integration validation still follows the corrected candidate.
- **duckJam configuration:** `branchTests` is the bare `uv run pytest -q`. Its Node gate starts
  with `npm ci --silent`; the Python gate uses four xdist workers. Wall-clock performance cases
  remain explicit separate gates. Selection and setup cost cannot be inferred from the names.
- **planetCraft package.json and tools/queue.sh:87:** `npm test` uses `measure --local full-suite`,
  an exclusive measurement lease. The queue defaults to `$MAIN/.claude/queue`, shared by that
  project's worktrees, not by independent projects. Orchestra's own landing lock is also per-project.
- **Orchestra lib/cli/tick.mjs:** `maxWorkers` budgets sessions, explicitly not CPU; the inspected machine configuration permits 40. Gates can use
  a configurable `queue` wrapper, but there is no built-in machine-wide resource admission.

## Rules corrected in this change

The generated first-launch brief and every resume now share one test policy. A configured runner
is not an instruction to run it unfiltered. Workers select changed behavior and affected consumers;
incomplete graph selection leads to explicit targeted additions and a coverage-gap report, never
a fallback to the full suite. The old full-suite fallback in the human-look reference is removed. The hook no longer recommends
using its integration override to bypass worker selection.

Correctness tests use small isolated fixtures, controlled clocks and explicit readiness. They do
not require an idle machine, special CPU/GPU, private account or external service to pass. Real
performance and hosted/hardware qualification remain separate and explicit. This does not authorize
silently skipping an existing acceptance gate or replacing real-service evidence with a simulation.

`merge_agent` owns the complete configured suite after fetch and rebase on the integration
candidate. No worker/conductor full-suite preflight and no duplicate post-fast-forward run on the
same tree. An assertion failure goes back for targeted diagnosis; it is not retried until green.
The existing integration runner already orders these operations. Its regression test now requires
the gate itself to see the remote change, local main change and candidate together.

## Further congestion controls, in priority order

1. **Shared resource admission across projects.** Use a machine-level broker for CPU-heavy tests,
   browser/GPU jobs and disk reservations. Start with a small explicit heavy-job capacity, tune from
   duration and memory evidence, and bound each runner's own parallelism. A lease identifies the
   project, job, process and cost; release on completion, recover dead owners, and keep a durable
   outcome. Queue change notifications should wake dispatch, without repeated model polling.
   Prioritize integrations that unblock work, with fairness so new projects cannot starve others.
   Do not multiply independent per-project slot limits or use “desktop quiet” as admission.
2. **Separate correctness from measurement exclusivity.** A correctness suite may need a bounded
   heavy-work slot; it should not claim a quiet-machine measurement lease merely to avoid flakes.
   Reserve exclusive GPU/benchmark conditions for explicit measurements with real performance
   requirements. Fix timing-based correctness tests rather than changing their timeout forever.
3. **Disk headroom and bounded artifacts.** Check and reserve expected temporary space before
   launching media generation, installing dependencies or creating large worktrees. Apply retention
   to disposable outputs; preserve commits, required evidence and active processes. A fixed free-space
   threshold alone is insufficient when several jobs pass the same check before allocating.
4. **Make validation incremental and avoid duplicate setup.** Audit broad branch selectors and
   automatic hooks together; reuse results only for the same code, relevant dependencies and inputs.
   Cache dependencies/builds by lockfile, runtime and platform rather than running `npm ci` on every
   unchanged setup. Never share mutable databases or writable fixtures between independent tests.
5. **Reduce work in progress and integration collisions.** Land ready dependency-unblocking work
   before opening another broad wave. Track conflicts in shared modules/migrations/fixtures and
   sequence those tasks; “different line numbers” does not imply independent contracts. Put
   unused-export sweeps after their consumers. Do not globally freeze light coding/review whenever
   one gate runs, and do not combine unrelated approvals merely to batch tests.
6. **Cheap checks first and stage-level telemetry.** Put inexpensive schema, namespace, lint and
   contract checks before long suites. Record queue wait, dependency setup, each gate's runtime,
   tested revision, selection count, runner concurrency, peak memory and disk failure separately.
   Classify assertion failure, process death, resource failure and timeout without assuming their
   cause. Stop automatic retries of unchanged failures and fix the common cause once.

These resource-broker, cache, ordering and project-test changes are recommendations, not deployed
features of this patch. The patch changes Orchestra's executable prompts and protocol; it does not
rewrite another project's tests, bypass its gates, stop workers or alter its resource queue.

## Implementation follow-up

The global admission manager is now implemented in `lib/resources/` and integrated with all landing gates. Worker briefs prescribe the targeted-command wrapper. See `skills/orchestra/reference/resources.md` for configuration and limits; direct external commands and undeclared resource use remain outside its admission contract. This source change does not itself update installed plugin caches or project-specific runner configurations.
