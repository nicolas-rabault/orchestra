// The same test ownership on first launch and every resumed implementation turn.
export function workerTestPolicy(branchTests = null) {
  const entry = branchTests
    ? `Test entry point: ${branchTests}. This is a runner or selector, not a mandate to run it unfiltered.\n`
    : '';
  return entry + `Run only tests for changed behavior and affected consumers, with explicit files/cases or a verified change selector.
If selection is incomplete, add justified targeted cases and report the coverage gap; never escalate to the full suite.
The full suite belongs to the gate: merge_agent runs it on the integration candidate after fetch and rebase.
Keep tests fast and deterministic: isolated small fixtures, controlled clocks and explicit readiness; no quiet machine or special hardware required for correctness.
Run targeted commands through \`orchestra resources run -- <command and selected cases>\`; size runner concurrency to ORCHESTRA_RESOURCE_CPU. A queued command waits without model polling; do not start a duplicate.
Keep hardware/performance benchmarks separate; do not weaken assertions or retry until green.
Reuse valid results for unchanged code, avoid duplicate hook/manual runs, and report command, scope, result and duration.`;
}
