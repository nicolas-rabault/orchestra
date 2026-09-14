# Global resource manager

One authenticated loopback broker per machine owns the scheduling state in
`~/.orchestra/resources/`. A fixed machine-level port gives atomic singleton
ownership without stale filesystem locks. No project-specific bypass directory.
The broker never executes commands: a detached process-group runner requests a
lease, waits over a socket, and runs the user's argv only after a durable grant.

Budgets cover CPU slots, memory MiB, browser slots and reserved disk MiB on the
job filesystem. Defaults are conservative; machine.json resources overrides them.
Integration jobs default to all CPU slots; workers default to one. Admission is
non-preemptive: integration priority, aged workers after 60 seconds, FIFO ties.
A blocked request prevents overlapping younger requests from consuming its needed
resources, but unrelated work can progress. Measurements request exclusive CPU.

A single writer persists queued/running/finishing/completed states before sending
messages. Reconnection reuses the same job ID and never launches twice. Restart
preserves leases while process groups live. Completion/cancellation kills remaining
children in the group before releasing capacity. A bounded queue wait and execution
timeout are distinct. The service checks abandoned groups locally, without model
polling; ordinary grants and results are socket events. Completed records are
bounded to the latest 200 jobs. Unexpected service errors fail closed.

Every configured landing gate goes through the manager after fetch/rebase. Worker
briefs prescribe `orchestra resources run -- <targeted command>`; arbitrary direct
shell commands cannot be intercepted across every agent runtime. Nested wrappers
reuse a live ancestor reservation and cannot acquire a second lease. Runner limits
are exported for project scripts; admission cannot enforce hard OS CPU/RAM quotas.
No project tests, thresholds, or acceptance requirements are weakened.
