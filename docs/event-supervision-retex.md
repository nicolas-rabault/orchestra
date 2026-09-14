# Event delivery and stalled tasks: 2026-09-13 retrospective

## Evidence inspected

Read-only inspection of the local machine registry, the three projects' `.orchestra/state.json`
and recent journal entries, plus the native automation definitions. These are observations of
local state, not proof that every task marked waiting is incorrectly blocked.

| Project | Observed state | Consequence |
| --- | --- | --- |
| OpenSEA | One completed worker in `review`, with an explicit editorial question. Last full tick September 11; later inbox checks September 13. Native hourly heartbeat and queue enabled. | Legitimate human wait. Polling this completed worker spends tokens without advancing work. |
| planetCraft | Native hourly heartbeat targets the current conductor; its conductor record has no `eventTransport`. Workers include an active turn and parked reviews. | `notify` could not use the configured queue path. Recovery depended on a model reading the hourly prompt correctly. |
| duckJam | Queue enabled; latest recorded full tick 15:31 UTC, later worker observations and user-answer handling. No duckJam native heartbeat found among the local automation files. | Partial activity is not evidence of full reconciliation. The documented recovery path was absent from the inspected native automation set. |

The existing code also documents historical Claude incidents in these projects: a beating but
idle conductor silencing scheduled ticks; finished worker reports left uncollected; and account
refusals repeatedly consuming scheduled slots. Those historical measurements are prior repository
records, not fresh reproductions of the original sessions.

## Causes reproduced in code

1. `notifyConductor` attempted `codex queue` once and retained no event or retry deadline.
   Success meant accepted by the transport, with no acknowledgement of actual processing.
2. Native recovery was a natural-language heartbeat instruction. No deterministic monitor sweep
   checked overdue worker observations independently of the browser or a conductor turn.
3. Claude's worker watch ignored `obligations.relaunch`: a claimed row without a worker could
   remain invisible to its wake mechanism.
4. Notification before a final worker response can arrive while that worker is still running.
   Sending a wake is not evidence that the final report was read.

## Correction

Events are persisted before delivery under `.orchestra/events/`. Each has an immutable ID.
`orchestra events list` returns the pending snapshot. After reading the actual report or handling
the answer, the conductor acknowledges exactly its handled IDs with `orchestra events ack`.
The CLI refuses to acknowledge recovery events while their evidence remains overdue, and retires
synthetic events automatically when their condition clears. An acknowledgement cannot erase an event that arrived after that snapshot. Deterministic recovery
keys prevent repeated file scans from creating copies of the same overdue observation.

The existing Monitor process runs `orchestra events check` for each registered project every
minute, without invoking a model. Each check runs in a bounded child process so queue failures
cannot block HTTP answers. The check reads unconsumed answers, owed relays, missing workers and
native observations overdue by fifteen minutes. It requests inspection; it never infers a native
completion, resumes a worker, approves a question or modifies roadmap status itself.

The first signal attempts delivery immediately. Further arrivals coalesce for at least one minute.
An accepted or ambiguous submission is not sent again for fifteen minutes. Definite failures back
off at one, two, four, eight, then fifteen minutes. Delivery state survives restarts. Native budget
reset information defers sends. Only a verified, enabled local Codex queue transport is used.
Unconfigured/remote transport is reported unavailable and pending signals remain durable.

A stable human wait produces no recovery event. A `review` row whose native observation still
says running remains eligible for observation recovery. Claude's existing watch now reports missing
workers that need relaunch as well as idle workers and undelivered relays.

## Cost and guarantees

Local checks use zero model tokens. A pending unchanged accepted batch causes at most one reminder
per fifteen minutes; acknowledged stable state causes none. Long-running workers whose notifications
are absent may still require a native snapshot every fifteen minutes. This is bounded recovery,
not a claim that the monitor has native subscription access.

Delivery is **at least once**, not exactly once: a timeout can follow queue acceptance. Event IDs,
explicit acknowledgements and the existing conductor lock make duplicates recognizable. Task tools
and evidence still govern whether work actually happened. A conductor must not acknowledge a worker
report event before the final response exists, or a recovery event before refreshing its evidence.

## Activation and limits

Use the updated plugin copy and restart `orchestra monitor --no-open` to enable the deterministic
sweeps. Existing native hourly heartbeats remain the fallback if the entire monitor stops; retain
one per active conductor. A heartbeat must perform a full native reconciliation and stamp
`lastFullTickAt` only after doing so. An inbox-only check is insufficient.

The queue transport must already have been verified for the conductor UUID before setting
`conductor.eventTransport: "codex-queue"`. No project state, worker, automation or installed plugin
was changed during this retrospective. Native delivery itself was not exercised against the user's
workers; tests use an injected queue and real temporary event files. Deployment remains separate
from verification of this source checkout.
