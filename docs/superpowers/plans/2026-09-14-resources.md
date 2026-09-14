# Resource manager implementation plan

**Goal:** Bound concurrent expensive work across projects without agent polling.
**Spec:** ../specs/2026-09-14-resources-design.md
**Architecture:** Pure admission policy, one durable broker, socket client and process-group runner, CLI and landing integration. Node built-ins only; POSIX process groups.

- [x] Test weighted admission, integration priority, aging, disk refusal and invalid requests; implement policy.
- [x] Test two projects contending using explicit child readiness messages, restart while running, cancellation and orphan cleanup; implement broker and runner. Tests use a temporary HOME and allocated loopback port.
- [x] Wire machine CLI and gate runner without changing gate exit classification or starting execution timeout while queued. Test fetch/rebase gate behavior and timeout.
- [x] Document machine budgets, runner contract, status, limitations and worker instructions. Run only affected tests; review crash and duplicate-grant paths.

Validation: 18 dedicated resource tests, targeted config/brief/drive/guard tests, and 8 landing integration checks. Reviewed crash recovery, identity, single-writer startup, nested timeout and service-loss cleanup; no remaining important review findings. No full project suite or installed-cache update performed.
