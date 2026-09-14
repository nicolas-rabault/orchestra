# Test ownership and congestion

## Workers: select the changed behavior

Run only tests relevant to the task's changed behavior and affected consumers. Record the command
and selected scope before running. `branchTests` is a test entry point, not proof of selection:
`uv run pytest -q` alone can mean the entire repository. Add explicit test paths/cases, or use the
project's change selector after verifying its base and selected set cover the task's committed
and uncommitted changes. Do not run unrelated Python tests for a CSS-only change.

A selector returning one test may be correct. Inspect CLI entry points, assets, configuration and
consumer contracts the import graph may miss; add specifically justified tests. Report remaining
uncertainty to merge_agent. Do not switch to the complete suite just because the set looks small.
Docs-only work normally needs links, schema or content checks, not an unrelated runtime suite.

After a gate failure, reproduce its named failing cases first. Fix and test that failure together
with the behavior changed by the fix. Do not run the whole suite as a worker preflight. The next
landing performs complete integration validation after fetch and rebase.

## Test design: fast without a special machine

- Use small fixtures and the lowest layer that proves the behavior. Keep genuine integration
  coverage for boundaries that need it; do not mock away the contract being tested.
- Control clocks, random seeds and inputs. Synchronize on explicit readiness or completion rather
  than arbitrary sleeps. A generous safety timeout detects hangs; it is not a performance assertion.
- Isolate ports, database schemas, temporary directories and mutable state. Clean up in `finally`
  or the runner's teardown, including child processes, browser contexts and generated media.
- Keep correctness independent of a quiet machine, particular CPU/GPU, external network or private
  account. Exercise adapters with local peers/fixtures; keep necessary real-service qualification
  separate, named and explicit. Do not claim a simulated check proves a hosted service.
- Replace machine-speed assertions in correctness tests with observable invariants where those
  invariants prove the requirement (work count, bounded requests, result equality, ordering).
  Keep actual latency, throughput and hardware requirements in dedicated benchmarks with recorded
  conditions. Moving an existing required gate requires an explicit decision, never silent skipping.
- Profile the slowest tests and expensive setup. Reuse immutable setup safely; never share mutable
  fixtures across workers merely to save time. Bound runner parallelism instead of multiplying
  agents × test processes × browser/database workers until the machine is overloaded.

Do not inflate sleeps, wait for an idle desktop, retry until green or remove assertions to hide a
reliability failure. An unchanged failure gets a diagnosis, not another full-suite lottery.

## Integration: complete validation once on the candidate

`merge_agent` uses `orchestra land`: fetch tracked upstream, update local main, rebase the worktree,
run the complete configured suite/gates on that candidate, then fast-forward while holding the
landing lock. Report missing/failed remote refresh honestly. No worker or conductor full-suite
preflight, and no post-landing repetition on the unchanged tree. Do not reuse pre-rebase worker
results as evidence that the integrated tree passed.

Read command, selected scope, tested revision, result and duration from worker reports. Reuse a
result only while its tested code, relevant dependencies and inputs remain unchanged. Include
pre-commit/commit-hook runs when checking whether the same selection already passed. Do not bypass
required hooks; fix redundant hook configuration rather than manually repeating it.

## Conductor: finish work before adding more

Prioritize already-authorized integrations that unblock consumers. Do not resume completed workers
merely to wait, rebase speculatively or reconfirm their last report. Batch independent report reads,
but preserve functional dependencies and schedule unused-export sweeps after their consumers.

Run targeted test commands through `orchestra resources run -- <command and selected cases>`.
The command waits over a socket; do not ask the model to poll or launch duplicates. Configure runner
parallelism to use at most `ORCHESTRA_RESOURCE_CPU`. Gates acquire resources automatically.
See [the resource manager](resources.md) for budgets, browser slots and disk reservations.

A landing lock serializes only one project's landings. `maxWorkers` counts sessions, not CPU,
RAM, GPU or disk. The resource manager shares reservations across projects. The optional project `queue`
wrapper can still coordinate project-specific work; avoid invoking the global manager while
holding a separate local queue lock that an admitted job needs. Do not describe a session cap
or a quiet-machine heuristic as resource admission.
Stop adding expensive work when evidence shows resource exhaustion; retain light code/review work.
Record which resource and which jobs are responsible so recovery does not depend on model polling.
