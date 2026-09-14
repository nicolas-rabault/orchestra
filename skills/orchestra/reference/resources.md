# Global resource admission

Every `orchestra land` gate acquires a reservation after fetch/rebase and releases it only after
its process group stops. Workers must run their selected tests through:

```sh
orchestra resources run --cpu=2 --memory-mib=1024 -- node --test --test-concurrency=2 test/changed.test.mjs
orchestra resources run --cpu=1 --browser=1 --disk-mib=512 -- npx playwright test path/to/changed.spec.ts
orchestra resources status
```

Use explicit selected files/cases. The wrapper does not make an unfiltered suite appropriate for
a worker. It waits on a socket and prints the result normally; wait on the same tool execution,
never launch copies or repeatedly ask the model to check status. Status is for diagnosis and
contains queued/running/finishing/completed jobs, resources, project, timestamps and final outcome.
No model heartbeat is needed for admission or release. The broker checks process liveness locally
once per second and sends state transitions over the existing connections.

## Machine policy

Add `resources` beside `maxWorkers` in `~/.orchestra/machine.json`:

```json
{
  "maxWorkers": 40,
  "resources": {
    "cpu": 4,
    "memoryMiB": 8192,
    "browser": 1,
    "diskMiB": 2048,
    "port": 4381
  }
}
```

`cpu` counts admitted runner slots, `memoryMiB` the sum of declared memory budgets, and `browser`
concurrent browser slots. `diskMiB` here is the free-space floor, not a disk quota: the broker
subtracts all active declared disk reservations on the same filesystem before admitting another.
Defaults: half the available CPU parallelism (minimum one), 70% of RAM (minimum 512 MiB), one
browser slot and a 2048 MiB disk floor. Machine settings are read when the broker starts. A live
broker keeps its port and budgets until it drains and stops after one idle minute; changing the
file does not create a second service or preempt current jobs.

A worker defaults to one CPU slot, 512 MiB memory, no browser and 256 MiB disk. Integration gates
default to all CPU slots, 512 MiB memory, no browser and 256 MiB disk. Declare larger memory/disk
needs or browser use in the gate's optional `resources` object:

```json
{ "name": "suite", "cmd": "npm test", "resources": { "memoryMiB": 4096, "diskMiB": 1024 } }
```

Each individual value must be a nonnegative integer. Oversized CPU/memory/browser demands fail
immediately. Insufficient disk waits for capacity, up to the queue deadline. Use `--wait=1800`
(default) to bound admission time and `--timeout=120` to bound execution after admission. Gates use
their existing execution timeout and a separate 1800-second admission limit. Exit 124 denotes a
queue or execution timeout; the durable `result.errorCode` distinguishes `QUEUE_TIMEOUT` from
`ETIMEDOUT`. A landing reports resource service loss, lost owner or queue expiration as a machine
refusal, not a failed assertion in the branch.

Integration requests have priority; after 60 seconds any request precedes new integrations.
FIFO breaks ties. A waiting large request prevents younger overlapping work from consuming the
capacity it needs. Running jobs are never preempted to improve priority. Dedicated measurements
can explicitly reserve all configured CPU slots; correctness tests must not require an idle machine.

## Execution and recovery

The broker authenticates loopback clients with a local credential; state and credential files live
under `~/.orchestra/resources/`. One broker writes atomic state snapshots. Commands execute in a
separate process group, with inherited stdout/stderr and their original argv. Commands are never
sent to the broker. Reconnection uses the same job ID and preserves a running reservation without
rerunning the command. Completed records retain the latest 200 outcomes. Missing/corrupt state is
not silently reset while reservations could exist.

Cancellation, execution timeout and a lost runner stop the process group; remaining children get
SIGTERM, then SIGKILL after five seconds. Capacity stays reserved until the group disappears.
Recovery verifies system boot and process-start identities rather than trusting a persisted PID.
Do not background work, detach it into a new session, or use these wrappers for persistent servers:
a deliberately detached process escapes the group and therefore this lifetime contract.

Nested wrappers reuse their live process-group reservation and reject explicit larger requests.
A nested timeout cancels the enclosing reservation, since all its descendants share that group.
Avoid opposing local/global lock acquisition order: acquire global resources before a local queue
lock, never hold a local lock while waiting for a global reservation another job needs.

This is admission control, not OS isolation. Runner parallelism must honor `ORCHESTRA_RESOURCE_CPU`;
`ORCHESTRA_RESOURCE_MEMORY_MIB` exposes the memory budget. Adapt runner flags/configuration because
not every runner reads these variables automatically. Browser use and disk/memory needs must be
declared. Direct shell commands outside the wrapper, detached descendants, unrelated applications
and undeclared resource use cannot be limited by this manager. No tests or thresholds are relaxed.
