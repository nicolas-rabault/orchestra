// The gate's decisions, with no filesystem, no git and no clock. `lib/gate/land.mjs` gathers the
// facts and this decides — the same split `lib/register/ready.mjs` keeps from `lib/cli/tick.mjs`,
// and for the same reason: a decision that needs a repository to be tested is a decision nobody
// tests.
//
// Ported from planetCraft's `tools/merge-queue-state.mjs` at 86bf8412. What was deliberately left
// behind, and the argument for each, is in `docs/plans/2026-09-03-p3-merge-gate.md`.

// The durable record. It remembers the one thing no process can: a branch left `blocked` by a
// conflict is waiting for its agent to come back, and that outlives every pid involved.
export const EMPTY = { version: 1, entries: [] };

// `landing` is what HOLDING the lock looks like; `queued` is asking for it. `blocked` and `held`
// are the two ways a landing stops without the main branch moving. Used only inside this module —
// `setEntryState` is every caller's way in.
const STATES = ['queued', 'landing', 'blocked', 'held'];

// Unreadable means "no record", never a crash. A truncated or hand-edited file must not wedge every
// landing on this machine — the record is a convenience, the lock is what protects the main branch.
export function parseState(text) {
  try {
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.entries)) return { ...EMPTY };
    return { version: 1, entries: data.entries.filter((e) => e && typeof e.branch === 'string') };
  } catch {
    return { ...EMPTY };
  }
}

export const formatState = (state) => `${JSON.stringify(state, null, 2)}\n`;

export const findEntry = (state, branch) => state.entries.find((e) => e.branch === branch) ?? null;

// An upsert, not an append: `land` runs more than once for one branch by design — exit 10 sends the
// agent away to resolve a conflict and it comes back. `enqueuedAt` survives that round trip, which
// is what makes `queue-list` show how long a branch has really been trying to land.
export function upsertEntry(state, { branch, worktree, at }) {
  const existing = findEntry(state, branch);
  const entry = existing
    ? { ...existing, worktree, state: 'queued', note: '' }
    : { branch, worktree, enqueuedAt: at, state: 'queued', note: '' };
  return {
    state: {
      ...state,
      entries: existing
        ? state.entries.map((e) => (e.branch === branch ? entry : e))
        : [...state.entries, entry],
    },
    entry,
  };
}

export function setEntryState(state, branch, next, note = '') {
  // Throw rather than write a state no reader handles: the record is read back by `queue-list` and
  // by the next `land`, so an unknown value would surface far from here.
  if (!STATES.includes(next)) throw new Error(`orchestra gate: unknown entry state '${next}'`);
  return {
    ...state,
    entries: state.entries.map((e) => (e.branch === branch ? { ...e, state: next, note } : e)),
  };
}

export const dropEntry = (state, branch) => ({
  ...state,
  entries: state.entries.filter((e) => e.branch !== branch),
});

// An entry whose branch ref is gone is finished with, whatever it says: it landed, or somebody
// deleted the branch. This is what replaces the source's `drop` verb — spec §2's subcommand list has
// no fourth verb, and the same liveness argument the pid-held lock already makes answers it without
// one. An entry whose branch still EXISTS is never reaped: remembering a branch blocked by a
// conflict, across every process involved, is the durable record's whole job.
export const dropVanished = (state, refExists) => ({
  ...state,
  entries: state.entries.filter((e) => refExists(e.branch)),
});

// `pid|branch|epoch` per line. A pid on this host is a liveness answer that needs no timeout, and a
// lease's expiry would have to be longer than a project's slowest gate to be safe, which is far too
// long to unwedge a crashed landing.
export function parseWaiters(text) {
  return String(text)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [pid, branch, epoch] = line.split('|');
      return { pid: Number(pid), branch, epoch: Number(epoch) };
    })
    // pid 0 is why this filter is not cosmetic: `process.kill(0, 0)` targets the process GROUP and
    // always succeeds, so a malformed line read as pid 0 would be alive for ever and hold the queue
    // shut.
    .filter((x) => Number.isInteger(x.pid) && x.pid > 0 && x.branch && Number.isFinite(x.epoch));
}

export const formatWaiters = (list) =>
  list.map((x) => `${x.pid}|${x.branch}|${x.epoch}`).join('\n') + (list.length ? '\n' : '');

export const parseHolder = (text) => parseWaiters(text)[0] ?? null;
export const formatHolder = (holder) => (holder ? formatWaiters([holder]) : '');

// Liveness is INJECTED, which is what keeps this decidable in a test: a process can be killed on
// paper. The caller passes a predicate built on `process.kill(pid, 0)`.
export const reapWaiters = (list, isAlive) => list.filter((x) => isAlive(x.pid));
export const reapHolder = (holder, isAlive) => (holder && isAlive(holder.pid) ? holder : null);

// The turn is decided among LIVE waiters, never by the durable record's order. If the record gated
// it, an entry whose agent session died would sit at the head for ever and block every other branch
// — exactly the staleness a process-held lock exists to avoid.
//
// Both inputs must already be reaped; this function has no opinion about liveness.
export function mayTake({ holder, waiters, pid }) {
  if (holder) return { ok: false, reason: `landing ${holder.branch}`, ahead: 1 };
  // A total order, not just a sort by time: epochs are seconds, so two `land` calls in the same
  // second is ordinary. Without the pid tiebreak both read themselves as the head and two landings
  // run at once, which is the entire bug this queue exists to prevent.
  const queue = [...waiters].sort((a, b) => a.epoch - b.epoch || a.pid - b.pid);
  const at = queue.findIndex((x) => x.pid === pid);
  if (at === -1) return { ok: false, reason: 'not registered as a waiter', ahead: queue.length };
  if (at > 0) return { ok: false, reason: `${at} ahead`, ahead: at };
  return { ok: true, ahead: 0 };
}

// Which of the main checkout's dirty tracked files the gate owns and commits itself, before it asks
// what would clash. `ledgers` is the project's own list from `.orchestra/config.json`.
//
// An ALLOWLIST of exact paths, never a pattern: the exemption exists because these are bookkeeping
// files the gate itself may commit, and "any .jsonl" or "anything under reports/" would quietly
// extend that claim to a data file a branch is genuinely authoring. Sorted, so the line a person
// reads is the same between two runs.
export const ledgerPathsToCommit = (dirty, ledgers) =>
  dirty.filter((p) => ledgers.includes(p)).sort();

// Which uncommitted files a landing could actually harm, in the main checkout.
//
// The only thing a landing does to the main working tree is `git merge --ff-only`, and a
// fast-forward writes exactly the paths the branch changed. So a dirty tracked file OUTSIDE that set
// cannot be touched, and one INSIDE it is refused by git itself, loudly, naming the file.
//
// Refusing on ANY dirty tracked file is not merely over-cautious, it is unworkable: a checkout that
// keeps a settings file or a ledger permanently modified would have EVERY landing refused, and the
// way past that is to mask them with `skip-worktree` and hope nothing kills the process between
// setting the flag and clearing it. A forgotten skip-worktree makes git ignore every later change to
// those files, in silence.
//
// Paths, not a count: "commit or stash them" sends a reader to files they are keeping dirty on
// purpose, while the names say which two actually collide.
export const clashingPaths = (dirty, changed) => {
  const set = new Set(changed);
  return dirty.filter((p) => set.has(p)).sort();
};

// ---------------------------------------------------------------------------------
// THE OFFLINE TRACE CHECK (docs/specs/2026-09-08-offline-leaves-no-trace-design.md).
//
// Offline mode's repository is shared with developers who must not learn the tool exists, and the
// main branch is the only branch that is ever pushed. `orchestra land` is the only way into it, so
// this is where the invariant can be made true rather than hoped for — a PreToolUse hook sees only
// the text an agent typed and misses `git commit -a`, an alias, a script, or any commit made
// outside the Bash tool.
//
// Pure, like everything else here: the gate hands over three facts and this decides.
// ---------------------------------------------------------------------------------
// The tool's own IDENTIFIERS, not generic English — which is what the design accepted and what a
// plain substring match overshot. §8 accepted refusing a project whose vocabulary holds THE WORD,
// with no config key to turn it off; a substring also refuses every word CONTAINING it, so
// `src/orchestrator.ts`, `docs/orchestration/pipeline.md`, "orchestrate the workers", "a
// well-orchestrated release" and "Orchestral suite in D" were all traces. A container-orchestration,
// CI, data-pipeline or music project could then land no change that touched such a path — the
// `paths` check alone refused it, `doctor` showed a permanent problem, and by that same decision
// there was nothing to set. "Reword and land again" is not an answer to renaming a domain directory.
//
// The lookahead rejects a following LETTER rather than using `\b`, because every derivative at
// issue is an English suffix and the shapes the tool actually writes are all followed by punctuation
// or by nothing: `orchestra land`, `run orchestra`, `orchestra-<id>`, `.orchestra/config.json`.
// `merge_agent` deliberately carries no lookahead — `merge_agents` is the same identifier, said in
// the plural.
export const TRACE = /orchestra(?![A-Za-z])|merge_agent/i;

export function offlineTraces({ paths = [], commits = [], diff = '' }) {
  const found = [];
  for (const p of paths) if (TRACE.test(p)) found.push({ where: `path ${p}`, text: p });
  for (const c of commits) if (TRACE.test(c.body)) found.push({ where: `commit ${c.sha.slice(0, 7)}`, text: firstMatchingLine(c.body) });

  // Only ADDED lines, located by the new file's own line numbering — a removed line that names the
  // tool is the fix (Task 7 deletes the CLAUDE.md block), never the offence.
  //
  // A prefix test on the raw line cannot tell a `+++ b/<path>` FILE HEADER from an ADDED line
  // whose own content happens to start with `++ `: the diff's leading `+` marker plus that text
  // renders identically, and a naive `startsWith('+++ ')` fires on both — dropping the trace
  // untested against TRACE, and corrupting `file` for every later line in the hunk besides.
  // Unified diff already disambiguates the two the honest way: a `+++`/`---` header can only occur
  // BETWEEN hunks, never inside one. So `inHunk` is tracked, and a `+++` line is read as a header
  // only where a header could legally appear — inside a hunk, a line starting with `+` is always
  // added content, whatever follows it.
  let file = null;
  let line = 0;
  let inHunk = false;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('@@')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
      line = m ? Number(m[1]) : 0;
      inHunk = true;
      continue;
    }
    if (!inHunk) {                                     // file headers live only between hunks
      if (raw.startsWith('+++ ')) file = raw.slice(4).replace(/^b\//, '');
      continue;
    }
    if (raw.startsWith('\\')) continue;                // "\ No newline at end of file"
    if (raw.startsWith('-')) continue;                 // removed — consumes no line of the new file
    if (raw.startsWith('+')) {
      const text = raw.slice(1);
      if (TRACE.test(text)) found.push({ where: `${file}:${line}`, text: text.trim() });
      line += 1;
      continue;
    }
    if (raw.startsWith(' ')) { line += 1; continue; }  // context
    // Anything else ends the hunk: the next file's `diff --git`, or `split('\n')`'s own trailing
    // '' when the diff ends in a newline. That trailing '' is never a real context line — git
    // renders an EMPTY context line as a single space, never as '' — so it must fall here rather
    // than into the context branch above, or it would advance `line` past the new file's last line.
    inHunk = false;
    if (raw.startsWith('+++ ')) file = raw.slice(4).replace(/^b\//, '');
  }
  return found;
}

// Reached only where the whole body already matched, and `TRACE` can match nothing that spans a
// line: the pattern holds no `\n`, no `.` and no `s` flag. So a body that matched always has a line
// that matches, and there is no "nothing found" case left to fall back for.
const firstMatchingLine = (text) => text.split('\n').find((l) => TRACE.test(l)).trim();

// One glob into one RegExp, segment by segment. `**`, `*` and literals — spec §5's whole grammar,
// implemented here because the plugin takes no dependency.
//
// Scanned rather than chained `String.replace`: a replacement's own output contains `*` and `/`, so
// a second pass would rewrite what the first pass just produced. That is the classic silent bug in a
// hand-written glob, and it produces a matcher that is wrong only on the patterns people write.
export function globToRegExp(glob) {
  const parts = String(glob).split('/');
  let out = '';
  parts.forEach((seg, i) => {
    if (seg === '**') {
      // `**` as a whole segment matches zero or more segments, so `docs/**` matches `docs/a.md` and
      // `**/*.md` matches `a.md` at the root. Consuming the separator HERE is what makes "zero"
      // possible: a `/` written between two segments could never be optional.
      out += i === parts.length - 1 ? '(?:.*)?' : '(?:[^/]*/)*';
      return;
    }
    out += seg.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === '*' ? '[^/]*' : `\\${c}`));
    if (i < parts.length - 1) out += '/';
  });
  return new RegExp(`^${out}$`);
}

// The portable form of a project instrument's "could this branch have moved a pixel". A gate is
// skipped ONLY when every changed path matches one of its globs.
//
// DELIBERATELY WRONG IN ONE DIRECTION. An unreadable diff, an empty diff, or a path shape nobody has
// thought about runs the gate. A needless run costs minutes; a missed run lets through the defect
// the gate exists to catch — in the project this was extracted from, that stage is what found a
// scene photographing an entirely black frame, which every unit test had passed over for six days.
export function gateSkipped(gate, changed) {
  const globs = gate?.skipWhenAllPathsMatch;
  if (!Array.isArray(globs) || globs.length === 0) return false;
  if (!changed || changed.length === 0) return false;
  const res = globs.map(globToRegExp);
  return changed.every((p) => res.some((re) => re.test(p)));
}

// The last thing a landing does. The worktree and the branch are two INDEPENDENT cleanups and are
// asked as two: they used to be a single if/else-if chain, so any failure on the worktree side meant
// `branch -d` was never ATTEMPTED at all and the merged branch survived as a dead ref — observed
// twice in a row on 2026-08-19 in planetCraft, both deleted by hand afterwards. What gates deleting
// anything is the ancestry check the caller runs before this; the state of a directory is not. Every
// git call is injected for the same reason `reapWaiters` takes `isAlive`: the decision is WHICH
// CALLS HAPPEN, not just what gets printed.
//
// THE WORKTREE ALWAYS GOES, AND THE NOTE SAYS WHAT WENT WITH IT. It used to be kept whenever the
// tree was dirty: tracked-dirty was pre-empted, and an untracked non-ignored file made `git worktree
// remove` refuse on its own (exit 128 with nothing removed — measured on git 2.52.0, 2026-08-31, in
// scratch repositories, where an IGNORED directory never did). Both readings were wrong HERE, and
// the reason is where this function runs. The landing's own precondition proved this very worktree
// clean, under the lock, minutes earlier; the only writers since are the rebase and the gates. So
// what was being preserved was a coverage report or a formatter's rewrite, and the price was the
// worktree AND — still checked out in it — the branch that had just landed: two dead things per
// landing, removable only by a hand that first had to read a note. Hence --force, every time, and a
// note that NAMES every file destroyed, which is the trace the old refusal was really providing.
// `dirtyFiles` is therefore asked eagerly, unlike the thunks below: it is not a fallback, it is the
// last moment at which what is about to be destroyed can still be named.
//
// THE BRANCH: A PINNED UPSTREAM IS PROVEN PAST, NEVER FORCED PAST. When a branch was pushed,
// `branch.<name>.merge` is set and `git branch -d` tests "fully merged into its UPSTREAM", not into
// HEAD. The gate rebases, which re-hashes every commit, so git refuses a branch that IS the main
// branch. The answer is NOT -D: `provenMerged` is the caller's evidence that the branch tip is
// byte-identical to the main branch's AND an ancestor of it, and only then is the upstream unpinned
// and the SAME lowercase -d asked again. There is no force-delete in this function's interface at
// all, so it cannot escalate even by mistake.
export function cleanupAfterLanding({
  branch, worktree, dirtyFiles, removeWorktree, deleteBranch, provenMerged, unsetUpstream,
}) {
  const notes = [];
  const dirty = dirtyFiles();
  const removed = removeWorktree();
  if (removed && dirty.length) {
    notes.push(`worktree ${worktree} removed with ${dirty.length} uncommitted file(s)`
      + ` the gates left behind: ${dirty.join(', ')}`);
  }
  if (!removed) notes.push(`worktree ${worktree} kept — git refused to remove it, remove it by hand`);

  // A branch still checked out in a surviving worktree is refused for that reason and no other, so
  // name it instead of sending a reader to investigate what the line above just explained.
  if (deleteBranch()) return notes;
  if (!removed) { notes.push(`branch '${branch}' kept — still checked out in ${worktree}`); return notes; }
  // A failing --unset-upstream here means there was none to unset: the branch exists (we just asked
  // git to delete it) and it is the main branch's tip, so no upstream is the only way left for -d to
  // have refused — and that is a genuine thing to look into.
  const why = !provenMerged() ? "and it is not the main branch's tip"
    : !unsetUpstream() ? 'and it has no upstream to unpin'
      : deleteBranch() ? null
        : 'even with its upstream unpinned';
  if (why) notes.push(`git refused 'branch -d ${branch}' ${why} — kept, investigate`);
  return notes;
}

// The record of ONE detached landing: written by the parent before it forks, completed by the
// child's exit handler. It exists because a landing outlives the agent that asked for it — a gate
// that runs a whole test suite is minutes, against the 600-second ceiling of an agent's Bash call —
// so the honest shape is a process the caller can leave and come back to. Anything unparseable reads
// as "no record", for `parseState`'s reason.
export function parseRun(text) {
  try {
    const run = JSON.parse(text);
    if (!run || typeof run.branch !== 'string') return null;
    return run;
  } catch {
    return null;
  }
}

export const formatRun = (run) => `${JSON.stringify(run, null, 2)}\n`;

// Whether the CALLER (identified by `pid`, always `process.pid` in practice — injected so this stays
// decidable without a real process) is the one entitled to write this run record. Ported out of
// ./run.mjs, where it sat as a pure decision in an effects file — this module's own rule, stated at
// the top, is that every decision worth a test lives here.
//
// `ORCHESTRA_GATE_RUN_FILE` travels in the environment, and an environment is inherited by every
// descendant — including a gate that itself runs this plugin. Such a nested run would stamp its own
// exit code onto the live landing's record, so `await` would read a finished landing while the real
// one was still rebasing. A pid cannot be inherited, so it is what tells the landing apart from its
// own descendants.
export function ownsRun(run, pid) {
  // `run.pid === null` is the sliver between `detach`'s seed write and the one that stamps the
  // child's real pid — the only moment a record legitimately has no pid yet, and the only moment any
  // caller may claim it.
  return !!run && (run.pid === null || run.pid === pid);
}

// How long a null-pid seed may read as `running` with no pid to check liveness of. An ordinary
// `detach` spawn (./run.mjs) stamps a real pid within milliseconds of writing the seed; 30 s is
// three orders of margin over that, chosen so the grace never mistakes a slow-but-alive spawn for a
// dead one, while still being short enough that a human debugging a stuck landing is not left
// waiting on it.
export const PRE_FORK_GRACE_SEC = 30;

// What `await` concludes, from the run record and one pid liveness check. The two can disagree, and
// each disagreement is a different instruction to the caller — which is the whole point of separating
// them: an agent that reads "still running" waits, one that reads "vanished" starts over, and before
// this existed both looked identical (a Bash call that returned nothing).
export function runVerdict({ run, alive, nowSec }) {
  if (!run) return { state: 'unknown', exit: EXIT.usage };
  // The recorded exit wins over liveness in BOTH directions: a finished run whose pid has been
  // recycled onto another process must not read as alive, and one that recorded its code
  // microseconds before dying must not read as vanished.
  if (typeof run.exit === 'number') {
    return { state: 'finished', exit: run.exit, elapsed: (run.endedAt ?? nowSec) - run.startedAt };
  }
  // `pid: null` is the seed `detach` (./run.mjs) writes BEFORE the fork, for the instant between
  // that write and the one that stamps the child's real pid — the same sliver `ownsRun` names. No
  // liveness check answers anything about a pid that does not exist yet, so this is decided before
  // `alive` is even consulted, and decided as `running`: the seed is a landing that is starting, not
  // one that has gone missing. Measured without this case, 2026-09-04, in this plugin: a seed read
  // in that window came back `vanished` (exit 16) to BOTH its readers — `await` reported a killed
  // landing and told the caller to check `git log` "before starting over", the worst instruction at
  // that instant, and `detach`'s own guard (which reads `running` to refuse a second start) let a
  // second child through, orphaning the first.
  //
  // BUT ONLY WITHIN A GRACE. Reading a null pid as `running` UNCONDITIONALLY traded that coincidence
  // for a permanent wedge: if the parent dies between the seed write and the pid stamp — a crash
  // between two adjacent synchronous statements — the record would read `running` forever, with no
  // pid to ask liveness of, and `land --detach` would refuse to start again on that branch until a
  // human deleted the run file by hand. A spawn between those two statements is milliseconds;
  // `PRE_FORK_GRACE_SEC` gives it three orders of margin, so a null-pid record still that young
  // reads as a landing that is starting, and one older than that reads as `vanished` again — the
  // parent almost certainly died before it could stamp a pid.
  if (run.pid === null) {
    const elapsed = nowSec - run.startedAt;
    if (elapsed < PRE_FORK_GRACE_SEC) return { state: 'running', exit: EXIT.busy, elapsed };
    return { state: 'vanished', exit: EXIT.vanished, elapsed };
  }
  if (!alive) return { state: 'vanished', exit: EXIT.vanished, elapsed: nowSec - run.startedAt };
  return { state: 'running', exit: EXIT.busy, elapsed: nowSec - run.startedAt };
}

// Branches carry '/' and their records land in a flat directory. Not a hash: the whole value of these
// files is that a human debugging a stuck landing can `ls` them and recognise the branch.
export const runSlug = (branch) => branch.replace(/[^A-Za-z0-9._-]+/g, '_');

// Whether a landing must move the LOCAL main branch onto the commit the remote holds, before it
// rebases the branch onto it. Three inputs and no git: the tracking ref's name (null when the main
// branch tracks nothing), how many commits that upstream holds which the main branch does not, and
// whether the main checkout has an uncommitted change to a tracked file.
//
// `skip` is the answer that matters most, because it is the ordinary one. A project whose main
// branch tracks nothing never reaches a fetch at all, and a main branch that is not behind is left
// untouched — so a landing in a repository whose remote has not moved runs exactly the sequence it
// ran before this decision existed, dirty checkout included.
//
// `refuse` is a narrowing, and a deliberate one. A landing has always tolerated an uncommitted
// change in the main checkout as long as the branch did not touch the same paths (`clashingPaths`);
// a rebase cannot, because git needs the tree clean to replay commits into it. Rather than stash on
// somebody's behalf, or land on a base the remote has already left behind, the landing stops and
// names the fix — and only ever in the moment the upstream really moved.
export function syncMainDecision({ upstream, behind, dirty }) {
  if (!upstream || behind === 0) return 'skip';
  return dirty ? 'refuse' : 'rebase';
}

// The gate's whole interface with `merge_agent`: a number, because the agent has to branch on it.
// Each one names an actor — 10 is the only outcome that needs a judgement a script cannot make,
// which is why it is the only one that hands control back.
//
// THERE IS NO 14, AND THE HOLE IS DELIBERATE. The project this was extracted from distinguishes
// "dead code" (14) from "a test failed" (11); spec §5 folds them, because `merge_agent`'s action is
// identical in both cases — stop and report — and the REFUSING GATE'S NAME now travels in the
// outcome, which is strictly more information than a second number was. The number is left unused
// rather than recycled: a reader holding the source's brief must not meet 14 here meaning something
// else.
export const EXIT = {
  ok: 0,
  usage: 1,
  conflict: 10,
  refused: 11,
  busy: 12,
  precondition: 13,
  // A detached landing was started and is now running without us — the caller's next move is
  // `await`, not a second `land`.
  started: 15,
  // The detached process is gone and recorded no outcome. Not the same as `busy` (still going) and
  // not the same as an exit code (it finished): nobody knows how far it got.
  vanished: 16,
  // THE MACHINE REFUSED, NOT THE BRANCH. Distinct from 11 for the reason 11's own hole is not: 11
  // folds "dead code" and "a test failed" because both are the branch author's to fix and the agent
  // does the same thing with either. This is a different actor. The gate's process was killed before
  // it reached any verdict on the branch, or the machine could not run it at all — and the agent's
  // move is not "report to the author", it is "fix the machine, or land again once".
  //
  // Measured 2026-09-08 in duckJam, three shapes in one day, each costing a full gate run and a
  // wrong diagnosis before anybody understood it: four innocent branches refused on one wall-clock
  // assertion at load 170 (ticket `t-0a1q330`) with the gate itself killed at 54% "without a failed
  // test or a summary — a refusal indistinguishable from a real failure" (`t-17amowz`); 228 errors
  // charged to CD7, innocent, all `OSError [Errno 28] No space left on device` (`t-17doeah`); and a
  // SIGABRT inside onnxruntime's telemetry at teardown, twice, pytest dying with neither summary nor
  // traceback (`t-0cvdkrg`). What all three share is that the barrier produced NO VERDICT. The plugin
  // made them indistinguishable from a barrier that named failing tests; this number is the
  // distinction.
  machine: 17,
};

// ---------------------------------------------------------------------------------
// WHO REFUSED: the branch, or the machine.
// ---------------------------------------------------------------------------------

// A shell hides a signal. Every gate runs through `spawnSync(cmd, { shell: true })` — a project's
// gate is a command line, not an argv — so when the gate's own process is killed, the SHELL exits
// normally with 128+N and `spawnSync` reports `signal: null`. `land.mjs` used to read only
// `r.signal`, which is therefore null for every real case: a SIGABRT out of a native library and an
// OOM kill both arrived as a plain non-zero status and were charged to the branch.
//
// Only the signals a killed gate actually dies of are listed. 128+N is a convention, not a
// guarantee — a program may exit 137 because it chose to — so an unlisted number stays the branch's
// refusal rather than being read as a signal on the strength of arithmetic.
const KILLED_BY = { 2: 'SIGINT', 6: 'SIGABRT', 7: 'SIGBUS', 9: 'SIGKILL', 11: 'SIGSEGV', 15: 'SIGTERM' };

// What one gate's non-zero result means. Pure: `land.mjs` hands over what `spawnSync` returned.
//
// A TIMEOUT STAYS THE BRANCH'S, deliberately. It is the one ambiguous case — a loaded machine and a
// branch that hangs produce the identical kill — and the two errors do not cost the same: reading a
// hang as the machine's sends the agent to land it again, for ever, on a gate that will never
// finish. A configured timeout is also a number the project chose, which is evidence a signal is
// not.
export function gateOutcome({ name, timeout = null, status = null, signal = null, errorCode = null }) {
  if (['QUEUE_TIMEOUT', 'RESOURCE_SERVICE', 'OWNER_GONE'].includes(errorCode))
    return { actor: 'machine', exit: EXIT.machine, note: `gate "${name}" resource manager: ${errorCode} — no verdict on the branch` };
  if (errorCode === 'ETIMEDOUT')
    return { actor: 'branch', exit: EXIT.refused, note: `gate "${name}" refused (killed after ${timeout}s)` };
  if (signal)
    return { actor: 'machine', exit: EXIT.machine, note: `gate "${name}" was killed by ${signal} — no verdict on the branch` };
  const killed = Number.isInteger(status) && KILLED_BY[status - 128];
  if (killed)
    return { actor: 'machine', exit: EXIT.machine, note: `gate "${name}" exited ${status}: its process was killed by ${killed} — no verdict on the branch` };
  return { actor: 'branch', exit: EXIT.refused, note: `gate "${name}" refused` };
}

// How little free space is too little to start a landing on. One gibibyte.
//
// Not a guess about what a project's gates need — the plugin cannot know that — but the floor below
// which any test suite is in trouble on any project. Measured 2026-09-08 in duckJam: a full disk
// produced 228 `OSError [Errno 28] No space left on device` inside a pytest run, all 228 charged to
// branch CD7, which was innocent; the conductor diagnosed the branch twice before it read one of the
// error lines. A landing refused here costs the caller a `df` and a retry; a landing let through
// costs a full gate run, a wrong verdict, and a person's afternoon.
export const MIN_FREE_BYTES = 1024 * 1024 * 1024;

const gib = (n) => `${(n / (1024 ** 3)).toFixed(2)} GiB`;

// The refusal, or null to go on. `free` is null when the filesystem could not be asked at all, which
// runs the landing: a check that cannot answer must not become a check that refuses.
export const diskRefusal = (free, where) => (free === null || free >= MIN_FREE_BYTES ? null
  : `${where} has ${gib(free)} free, under the ${gib(MIN_FREE_BYTES)} a gate run needs`
    + ' — free some space and land again. The branch was not touched and is not at fault.');

// ---------------------------------------------------------------------------------
// EVERY PASSAGE, not the last one.
// ---------------------------------------------------------------------------------
//
// `runs/<branch>.json` is one file per BRANCH, rewritten by every attempt, and that is correct for
// what it is: `await` needs the record of the landing running right now, and a stale predecessor
// would be worse than none. What it cannot do is answer "how many times has this branch been
// refused, and why" — the question a retrospective asks first. Measured 2026-09-09 across duckJam's
// 108 run records: 107 read `exit: 0` while the journal documents at least eight refusals, one
// branch landing "at the fourth attempt". The ledger had overwritten its own evidence.
//
// So every finished attempt appends one line here, and nothing ever rewrites one. It is also what
// makes EXIT.machine safe to act on: "land again once" is only a rule an agent can follow if
// something can tell it whether it already did.
export const attemptLine = ({ branch, startedAt, endedAt, exit, note = '' }) =>
  JSON.stringify({ branch, startedAt: new Date(startedAt).toISOString(), endedAt: new Date(endedAt).toISOString(), exit, note });

// What the ledger says about one branch: how many attempts, and the outcome of each, oldest first.
// `entries` is whatever `lib/jsonl.mjs`'s reader returned — a malformed line is not this function's
// problem and never reaches it.
export function attemptSummary(entries, branch) {
  const mine = entries.filter((e) => e?.branch === branch);
  if (!mine.length) return null;
  const secs = (e) => Math.max(0, Math.round((Date.parse(e.endedAt) - Date.parse(e.startedAt)) / 1000));
  return {
    count: mine.length,
    refusals: mine.filter((e) => e.exit !== EXIT.ok).length,
    // Oldest first, so the line reads as a history: `11, 17, 0`.
    outcomes: mine.map((e) => ({ exit: e.exit, note: e.note ?? '', seconds: secs(e) })),
  };
}

// One line, for `queue-list` and for `await`'s report. Null when this branch has no history worth
// printing — a first attempt is not a history.
export function attemptHistoryLine(summary) {
  if (!summary || summary.count < 2) return null;
  const past = summary.outcomes.slice(0, -1);
  return `attempt ${summary.count}; before this one: `
    + past.map((o) => `exit ${o.exit}${o.note ? ` (${o.note})` : ''} after ${o.seconds}s`).join(', ');
}

// ---------------------------------------------------------------------------------
// A BRANCH NOBODY IS MOVING.
// ---------------------------------------------------------------------------------
//
// `held` and `blocked` with no live process are the durable record doing its job: a branch a gate
// refused, or one a conflict stopped, is waiting for its author and will wait as long as it takes.
// `queued` and `landing` are the opposite — both mean a process was going to move this branch — so
// either of them with no live process behind it is a landing that died and took its own memory with
// it.
//
// Measured 2026-09-08 in duckJam: the gate merged LP2 and its process died before releasing, and LP6
// sat `queued` for two hours with nothing anywhere naming it. `queue-list` would have said so — its
// "(no live process)" column has always been correct, and this is that same reading, lifted out so
// `orchestra ready` can print it on a tick without anybody having to think to go and look.
//
// NOT a reaping rule, deliberately, and the retex that found LP6 proposed one: `queue.json` carries
// no pid, so an entry whose process died is reaped by nobody. Verified against the code before
// acting on it — and it changes nothing, because `queue.json` takes no part in granting the lock.
// `acquire` decides from `holder` and `waiters` alone (`mayTake`), and both are pid-reaped on every
// pass. A phantom entry of any state cannot make a second branch wait; what it can do is sit there
// unnamed, which is the actual harm and what this fixes.
//
// `holder` and `waiters` must already be reaped; this function has no opinion about liveness.
export const stalledEntries = ({ entries, holder, waiters }) => entries.filter((e) =>
  (e.state === 'queued' || e.state === 'landing')
  && holder?.branch !== e.branch
  && !waiters.some((w) => w.branch === e.branch));
