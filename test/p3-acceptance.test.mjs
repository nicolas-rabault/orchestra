// P3's acceptance (spec §15): "a branch lands in the fixture with two fake gates; the red one
// returns 11 naming itself." Driven through `bin/orchestra`, so what is asserted is what a person
// can type.
//
// WHAT IT CANNOT PROVE, said here rather than discovered later: it never observes two processes
// racing for a turn, so it does not test the lock under contention. That is `mayTake`'s own unit
// test (test/gate-state.test.mjs), where a process can be killed on paper.
import net from 'node:net';
import { once } from 'node:events';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo } from './helpers/fixture.mjs';
import { loadConfig, loadConfigOrThrow } from '../lib/config.mjs';
import { commitLedgers } from '../lib/gate/land.mjs';
import { TRACE } from '../lib/gate/state.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'orchestra');
// Detached landing fixtures model another machine and cannot inherit the suite's
// process-group lease. Give them their own HOME and broker port.
const machineHome = mkdtempSync(join(tmpdir(), 'orchestra-gate-machine-'));
const portProbe = net.createServer();
portProbe.listen(0, '127.0.0.1'); await once(portProbe, 'listening');
const resourcePort = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
mkdirSync(join(machineHome, '.orchestra'));
writeFileSync(join(machineHome, '.orchestra', 'machine.json'), JSON.stringify({ resources: { port: resourcePort, diskMiB: 0 } }));
const fixtureEnv = () => {
  const env = { ...process.env, HOME: machineHome };
  delete env.ORCHESTRA_RESOURCE_JOB;
  return env;
};
after(() => {
  try { process.kill(JSON.parse(readFileSync(join(machineHome, '.orchestra/resources/server.json'))).pid, 'SIGTERM'); } catch {}
  rmSync(machineHome, { recursive: true, force: true });
});
const repos = [];
after(() => repos.forEach((r) => r.cleanup()));

// `spawnSync`, not `execFileSync`: every assertion below is about an EXIT CODE, and execFileSync
// throws on a non-zero one, which would turn "the gate refused with 11" into a test error.
const run = (cwd, ...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: fixtureEnv() });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

function project(gates, extra = {}) {
  const r = makeRepo({ name: 'gatefix', config: { gates, ...extra } });
  repos.push(r);
  return r;
}

// A branch with a worktree and one commit — the shape a worker leaves behind. `slug` names the
// worktree directory separately from `branch`, so a test that needs two branches at once (the lock
// contention test below) does not collide both worktrees on the same default path.
function branchWith(r, { branch = 'demo/d1', slug = 'd1', file = 'src/a.js', body = 'one\n' } = {}) {
  const wt = join(r.root, '.orchestra', 'worktrees', slug);
  r.git('worktree', 'add', '-q', '-b', branch, wt, 'main');
  mkdirSync(dirname(join(wt, file)), { recursive: true });
  writeFileSync(join(wt, file), body);
  execFileSync('git', ['-C', wt, 'add', '-A'], { encoding: 'utf8' });
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'feat: the branch does a thing'],
    { encoding: 'utf8' });
  return { wt, branch };
}

// A bare repository standing in for `origin`, with `main` pushed and tracking it. The fixture is a
// `git init` with no remote at all, which is the shape in which the upstream sync must do nothing —
// so every test about the sync has to build the other shape first.
function withOrigin(r) {
  const bare = mkdtempSync(join(tmpdir(), 'orchestra-origin-'));
  execFileSync('git', ['init', '-q', '--bare', bare], { encoding: 'utf8' });
  r.git('remote', 'add', 'origin', bare);
  r.git('push', '-q', '-u', 'origin', 'main');
  return bare;
}

// A commit somebody else pushed to `main` while this checkout was busy landing. Authored on a
// throwaway branch cut from the remote's own tip, and — the part that makes the test worth anything
// — the local `refs/remotes/origin/main` is put BACK where it was afterwards, because a push moves
// it. Without that restore this checkout would already know about the commit, and the test would
// pass with no fetch in the code at all.
function pushToOrigin(r, { file = 'shared.txt', body = 'theirs\n', subject = 'feat: somebody else pushed this' } = {}) {
  const stale = r.git('rev-parse', 'origin/main').trim();
  r.git('checkout', '-q', '-b', 'theirs', 'origin/main');
  writeFileSync(join(r.root, file), body);
  r.git('add', '-A');
  r.git('commit', '-q', '-m', subject);
  r.git('push', '-q', 'origin', 'theirs:main');
  r.git('checkout', '-q', 'main');
  r.git('branch', '-q', '-D', 'theirs');
  r.git('update-ref', 'refs/remotes/origin/main', stale);
}

const log = (r, n = 5) => r.git('log', '--format=%s', `-${n}`, 'main').trim().split('\n');
const branches = (r) => r.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
  .trim().split('\n');

// A register row naming `branch`, in the shape a landing reads it — shared by every test below that
// needs `recordLandedSubjects` to match and, in online mode, `syncLandedIssue` to fire.
function seedRegisterRow(r, branch) {
  writeFileSync(join(r.root, '.orchestra', 'state.json'), `${JSON.stringify({
    version: 1, root: r.root, adopted: true,
    conductor: { session: null, language: null, inboxSeen: null },
    budgetResetAt: null,
    tasks: [{ id: 'demo/D1', branch, subjects: [], status: 'review' }],
  }, null, 2)}\n`);
}

// A `gh` on PATH that always answers `[]`, so a store's `listIssues` calls succeed with nothing to
// reconcile against — a controlled SUCCESS for `orchestra roadmap sync`'s real subprocess, the
// counterpart to the ordinary case (no fake `gh`) where that subprocess fails for a real reason
// ("no git remotes found" in a repo with none configured). Restores PATH itself, so a failure inside
// `fn` does not leak the fake binary into a later test.
function withFakeGh(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho \'[]\'\n');
  chmodSync(join(dir, 'gh'), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}:${savedPath}`;
  try { return fn(); } finally { process.env.PATH = savedPath; rmSync(dir, { recursive: true, force: true }); }
}

// A synchronous sleep for a synchronous test file — the same mechanism lib/gate/land.mjs's own
// `sleepMs` uses, reimplemented here rather than imported: it is one line, and importing production
// code into a test for a busy-wait would be an odd first dependency to add.
const sleepMs = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// `land --detach` returns as soon as the PARENT has spawned the child and re-stamped the run
// record's pid — not once the child has booted node, run its own `precheck` (which shells out to
// git), and reached `acquire()` to actually become the lock holder. A test that races the foreground
// call immediately after that return is racing a few milliseconds of the parent's own bookkeeping
// against tens of milliseconds of node-boot variance, which a loaded machine can and does lose:
// reproduced under artificial CPU oversubscription at 2 failures in 6 runs, the foreground process
// winning the lock and landing outright. Poll `.orchestra/gate/holder` — the same file `mayTake`
// reads — until it names `branch`, or fail loudly rather than silently restore the race.
function waitUntilHolder(r, branch, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const path = join(r.root, '.orchestra', 'gate', 'holder');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let text = '';
    try { text = readFileSync(path, 'utf8'); } catch { /* not written yet */ }
    if (text.split('|')[1] === branch) return;
    if (Date.now() >= deadline) {
      throw new Error(`'${branch}' never became the lock holder within ${timeoutMs}ms`
        + ` (holder file: ${JSON.stringify(text)})`);
    }
    sleepMs(intervalMs);
  }
}

test('a branch lands through two green gates, in the order they are configured', () => {
  const r = project([
    { name: 'first', cmd: 'echo FIRST-RAN' },
    { name: 'second', cmd: 'echo SECOND-RAN' },
  ]);
  const { branch, wt } = branchWith(r);

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  // The order is the project's call and the plugin never reorders it.
  assert.ok(out.indexOf('FIRST-RAN') < out.indexOf('SECOND-RAN'), out);
  assert.match(out, /landed 'demo\/d1' on main/);
  // The commit is on main, and both the worktree and the ref are gone.
  assert.ok(log(r).includes('feat: the branch does a thing'), log(r).join('|'));
  assert.deepEqual(branches(r), ['main']);
  assert.equal(r.git('worktree', 'list').includes(wt), false);
});

test('a landing removes the worktree even when the gates dirtied it', () => {
  // What a gate leaves behind — a coverage report, a formatter's rewrite — used to be read as work
  // to protect: `git worktree remove` refused it (exit 128, nothing removed) and the branch, still
  // checked out there, was refused with it. Two dead things per landing, and the note asking for a
  // hand was the only thing that ever removed them. The precondition inside the lock has already
  // proven this tree clean, so anything dirty here was written by the gates AFTER that.
  const r = project([{ name: 'suite', cmd: 'echo two > src/a.js; echo report > coverage.txt' }]);
  const { branch, wt } = branchWith(r);

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  // Gone, both of them — and the note NAMES what went with the worktree rather than swallowing it.
  assert.equal(existsSync(wt), false);
  assert.equal(r.git('worktree', 'list').includes(wt), false);
  assert.deepEqual(branches(r), ['main']);
  assert.match(out, /landed; worktree .* removed with 2 uncommitted file\(s\)/);
  assert.match(out, /coverage\.txt/);
});

test('the red gate returns 11 naming itself, and the main branch does not move', () => {
  const r = project([
    { name: 'green', cmd: 'echo fine' },
    { name: 'suite', cmd: 'echo "3 tests failed" >&2; exit 1' },
  ]);
  const { branch, wt } = branchWith(r);
  const before = r.git('rev-parse', 'main').trim();

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 11, out);
  // NAMING ITSELF is the acceptance: exit 11 folds the source's 14, and the gate's name is what
  // replaces the second number.
  assert.match(out, /gate 'suite' refused/);
  assert.match(out, /3 tests failed/);
  assert.equal(r.git('rev-parse', 'main').trim(), before);
  // Held, not lost: the branch and its worktree survive for its author.
  assert.ok(branches(r).includes(branch));
  assert.ok(r.git('worktree', 'list').includes(wt));
  // And the outcome is on disk, naming the gate, for a session that was not watching.
  const queue = JSON.parse(readFileSync(join(r.root, '.orchestra', 'gate', 'queue.json'), 'utf8'));
  assert.equal(queue.entries[0].state, 'held');
  assert.match(queue.entries[0].note, /gate "suite" refused/);
});

test('a gate whose globs cover every changed path is skipped, and says so', () => {
  const r = project([
    { name: 'visual', cmd: 'exit 1', skipWhenAllPathsMatch: ['docs/**', '**/*.md'] },
  ]);
  const { branch } = branchWith(r, { file: 'docs/notes.md', body: 'a note\n' });
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.match(out, /gate 'visual' skipped/);
});

test('one uncovered path runs the gate the others would have skipped', () => {
  const r = project([
    { name: 'visual', cmd: 'echo "the frames moved" >&2; exit 1',
      skipWhenAllPathsMatch: ['docs/**', '**/*.md'] },
  ]);
  const { branch } = branchWith(r, { file: 'src/a.js', body: 'code\n' });
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 11, out);
  assert.match(out, /gate 'visual' refused/);
});

test('a branch that does not exist is a precondition, not a queue place', () => {
  const r = project([{ name: 'green', cmd: 'true' }]);
  const { code, out } = run(r.root, 'land', 'demo/never');
  assert.equal(code, 13, out);
  assert.match(out, /no such branch 'demo\/never'/);
});

test("the gates that judge a branch are the branch's own", () => {
  // Spec §3.2: the config is committed, so a branch that changes a gate has that gate applied to
  // its own landing. Everything else — mainBranch, ledgers, queue — comes from the invoking config,
  // because a branch that could add a path to `ledgers` could make the gate commit it onto main.
  //
  // Online, deliberately: `.orchestra/config.json` is a COMMITTED path there (spec
  // docs/specs/2026-09-08-offline-leaves-no-trace-design.md §2's whole point is that offline it
  // stops being one), and `.orchestra` itself matches the offline trace guard's `TRACE` pattern —
  // this test's own change to that path would otherwise be refused by a check it has nothing to do
  // with.
  const r = project([{ name: 'from-main', cmd: 'exit 1' }], { mode: 'online' });
  const { branch, wt } = branchWith(r);
  const cfg = JSON.parse(readFileSync(join(wt, '.orchestra', 'config.json'), 'utf8'));
  cfg.gates = [{ name: 'from-branch', cmd: 'echo BRANCH-GATE' }];
  writeFileSync(join(wt, '.orchestra', 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`);
  execFileSync('git', ['-C', wt, 'commit', '-qam', 'chore: this branch brings its own gate'],
    { encoding: 'utf8' });

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.match(out, /BRANCH-GATE/);
  assert.doesNotMatch(out, /from-main/);
});

test('a landing with no gates configured still rebases, merges and cleans up', () => {
  // `gates` defaults to []. A project that has configured none is not a project whose landings are
  // refused; it is a project whose gate list is empty, and the fast-forward is still serialised.
  const r = project([]);
  const { branch } = branchWith(r);
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.match(out, /no gates configured/);
  assert.deepEqual(branches(r), ['main']);
});

test('an uncommitted tracked file in the worktree stops the landing before anything moves', () => {
  const r = project([{ name: 'green', cmd: 'true' }]);
  const { branch, wt } = branchWith(r);
  writeFileSync(join(wt, 'src', 'a.js'), 'uncommitted\n');
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 13, out);
  assert.match(out, /uncommitted changes/);
  assert.ok(branches(r).includes(branch));
});

// Fix round 1, Ruling 5: `commitLedgers` used to `git commit` with no pathspec, so anything else
// staged in the main checkout at the time — an agent's own `git add` that never got committed, say
// — was swept into a commit whose message names only the ledgers. `--only` is what makes the
// function's own claim (it commits only the paths it owns) true.
test('a dirty configured ledger is committed alone; something else staged in the main checkout is not swept in', () => {
  const r = project([{ name: 'green', cmd: 'true' }], { ledgers: ['reports/x.jsonl'] });
  // A tracked ledger the project's own tooling writes, and an unrelated tracked file with a staged
  // change nobody committed — both dirty in the main checkout before `land` runs.
  mkdirSync(join(r.root, 'reports'), { recursive: true });
  writeFileSync(join(r.root, 'reports', 'x.jsonl'), '{"a":1}\n');
  writeFileSync(join(r.root, 'unrelated.txt'), 'before\n');
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'chore: seed the ledger and an unrelated file');

  writeFileSync(join(r.root, 'reports', 'x.jsonl'), '{"a":1}\n{"a":2}\n');
  writeFileSync(join(r.root, 'unrelated.txt'), 'staged by hand, never committed\n');
  r.git('add', '-A');

  const { branch } = branchWith(r);
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.match(out, /committed 1 ledger file\(s\)/);

  const ledgerSha = r.git('log', '--format=%H', '--grep=ledger', '-1', 'main').trim();
  assert.ok(ledgerSha, `no ledger commit found in:\n${r.git('log', '--oneline', 'main')}`);
  const ledgerFiles = r.git('show', '--name-only', '--format=', ledgerSha).trim().split('\n');
  assert.deepEqual(ledgerFiles, ['reports/x.jsonl']);

  // The unrelated file is still staged, exactly as it was left — the ledger commit did not reach
  // past its own pathspec to sweep it in.
  const status = r.git('status', '--porcelain', '--', 'unrelated.txt');
  assert.match(status, /^M {2}unrelated\.txt/);
});

// Offline, nothing orchestra produces may enter a commit (spec
// docs/specs/2026-09-08-offline-leaves-no-trace-design.md §4): the repository is shared with
// developers who must not learn the tool exists, and a commit body naming "the merge gate" in the
// shared history of main is exactly that leak, even though this path only fires when a project has
// configured a `ledgers` entry by hand.
test('commitLedgers offline: the message names no tool', () => {
  const r = project([{ name: 'green', cmd: 'true' }], { ledgers: ['ledger.jsonl'] });
  writeFileSync(join(r.root, 'ledger.jsonl'), '{"a":1}\n');
  r.git('add', 'ledger.jsonl');
  r.git('commit', '-q', '-m', 'ledger');
  writeFileSync(join(r.root, 'ledger.jsonl'), '{"a":2}\n');
  assert.equal(commitLedgers(loadConfigOrThrow(r.root)), true);
  const body = r.git('log', '-1', '--format=%B');
  // Two assertions, not one, and neither is redundant with the other. `/merge gate/` pins THIS
  // task's own removal — it is the phrase that named the tool and the only thing that changed here,
  // so it is what actually fails against the old code. `TRACE` pins the branch-wide invariant
  // (spec §5's trace guard, `orchestra|merge_agent`) that every offline trace this whole effort
  // cares about must also satisfy, even though it is narrower than "names no tool" and would not by
  // itself have caught this particular leak. Losing either one loses something a later reader would
  // not get back by re-deriving it.
  assert.doesNotMatch(body, /merge gate/);
  assert.doesNotMatch(body, TRACE);
});

// The counterpart: online there is nothing to hide, and the prose that explains why the ledger
// commit exists (naming the merge gate as the only actor allowed to write main) is worth keeping —
// this task must not touch the online body at all.
test('commitLedgers online: keeps the prose that explains the gate', () => {
  const r = project([{ name: 'green', cmd: 'true' }], { mode: 'online', ledgers: ['ledger.jsonl'] });
  writeFileSync(join(r.root, 'ledger.jsonl'), '{"a":1}\n');
  r.git('add', 'ledger.jsonl');
  r.git('commit', '-q', '-m', 'ledger');
  writeFileSync(join(r.root, 'ledger.jsonl'), '{"a":2}\n');
  commitLedgers(loadConfigOrThrow(r.root));
  assert.match(r.git('log', '-1', '--format=%B'), /merge gate/);
});

// The lock `commitLedgers` was missing (task 2 of P5): a torn write between another writer's
// `git add` and its own read-modify-write of the ledger file. This is the genuine-contention test
// the brief asked for: it proves `commitLedgers` really does take `lib/tickets/lock.mjs`'s lock,
// not merely that a landing succeeds while an unrelated directory happens to exist. A version of
// `commitLedgers` that forgot to call `withQueueLock` would let this run straight through with no
// error at all, so an assertion that it throws — and that it genuinely WAITED for the deadline
// rather than refusing on sight — is what tells the two apart.
test('commitLedgers takes the ticket queue lock, and throws at ITS OWN deadline when another process holds it', () => {
  const r = project([{ name: 'green', cmd: 'true' }], { ledgers: ['reports/x.jsonl'] });
  const cfg = loadConfig(r.root);
  const lockDir = join(r.root, 'reports', '.queue.lock');
  mkdirSync(lockDir, { recursive: true });
  // This test's own process: guaranteed alive for as long as the assertion runs, so the lock
  // cannot be broken as a dead holder's — the only path that would let this call through early.
  writeFileSync(join(lockDir, 'pid'), String(process.pid));

  const start = Date.now();
  assert.throws(
    () => commitLedgers(cfg, { waitMs: 200 }),
    (e) => new RegExp(`held by pid ${process.pid}`).test(e.message),
  );
  assert.ok(Date.now() - start >= 200, 'commitLedgers must wait out its own deadline, not refuse on sight');
  rmSync(lockDir, { recursive: true, force: true });
});

// The companion path: the lock IS held elsewhere when a landing starts — by a process that has
// since died — and the landing must still succeed, because a dead holder is broken automatically
// (the same rule `lib/tickets/lock.mjs`'s own unit test proves in isolation). This is the
// end-to-end wiring: a landing that commits a ledger while its lock is held by a pid nobody can
// still `kill -0`.
test('a landing commits its ledger even though the lock is held elsewhere by a now-dead pid', () => {
  const r = project([{ name: 'green', cmd: 'true' }], { ledgers: ['reports/x.jsonl'] });
  mkdirSync(join(r.root, 'reports'), { recursive: true });
  writeFileSync(join(r.root, 'reports', 'x.jsonl'), '{"a":1}\n');
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'chore: seed the ledger');
  writeFileSync(join(r.root, 'reports', 'x.jsonl'), '{"a":1}\n{"a":2}\n');

  const lockDir = join(r.root, 'reports', '.queue.lock');
  mkdirSync(lockDir, { recursive: true });
  // A pid no process on this machine can hold: dead on arrival, so the lock is broken and taken
  // rather than waited out.
  writeFileSync(join(lockDir, 'pid'), '999999999');

  const { branch } = branchWith(r);
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.match(out, /committed 1 ledger file\(s\)/);
  const ledgerSha = r.git('log', '--format=%H', '--grep=ledger', '-1', 'main').trim();
  assert.ok(ledgerSha, `no ledger commit found in:\n${r.git('log', '--oneline', 'main')}`);
});

// Review fix round 1, finding 2. `cfg.ledgers` is empty in every project today, but task 7 of
// this plan makes `orchestra init` propose the ticket file into it — the day two configured
// ledgers land in the SAME directory (this project's own ticket file plus whatever else it keeps
// beside it) is the day `ledgerLockTargets`'s per-directory grouping stops being latent. Locking
// per PATH instead of per directory would nest the identical `withQueueLock` call inside itself —
// same pid, still alive — and wait out the full 30-second production deadline before throwing.
// This proves the grouping holds by proving a landing with two same-directory ledgers finishes
// fast: a self-deadlock cannot finish in under ten seconds when its own timeout is thirty.
test('two ledgers in the same directory take ONE lock, not two nested ones that self-deadlock', () => {
  const r = project([{ name: 'green', cmd: 'true' }], { ledgers: ['reports/x.jsonl', 'reports/y.jsonl'] });
  mkdirSync(join(r.root, 'reports'), { recursive: true });
  writeFileSync(join(r.root, 'reports', 'x.jsonl'), '{"a":1}\n');
  writeFileSync(join(r.root, 'reports', 'y.jsonl'), '{"b":1}\n');
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'chore: seed two ledgers sharing one directory');
  writeFileSync(join(r.root, 'reports', 'x.jsonl'), '{"a":1}\n{"a":2}\n');
  writeFileSync(join(r.root, 'reports', 'y.jsonl'), '{"b":1}\n{"b":2}\n');

  const { branch } = branchWith(r);
  const start = Date.now();
  const { code, out } = run(r.root, 'land', branch);
  const elapsed = Date.now() - start;
  assert.equal(code, 0, out);
  assert.match(out, /committed 2 ledger file\(s\)/);
  assert.ok(elapsed < 10_000,
    `expected one lock and a fast landing, took ${elapsed}ms — looks like a self-deadlock against the 30s production timeout`);
});

test('land --detach returns 15 at once, and await collects the real code and the gate name', () => {
  const r = project([
    { name: 'slow', cmd: 'sleep 1; echo SLOW-RAN' },
    { name: 'suite', cmd: 'echo "1 test failed" >&2; exit 1' },
  ]);
  const { branch } = branchWith(r);

  const started = run(r.root, 'land', branch, '--detach');
  assert.equal(started.code, 15, started.out);
  assert.match(started.out, /detached — pid \d+/);
  // The caller's own turn is over in milliseconds; the landing is not.
  const waited = run(r.root, 'await', branch, '--for=60');
  assert.equal(waited.code, 11, waited.out);
  assert.match(waited.out, /gate "suite" refused/);   // the queue note, in await's own report
  assert.match(waited.out, /1 test failed/);          // the tail of the log it never watched
  assert.match(waited.out, /full log: .*\.orchestra\/gate\/logs\//);
});

test('await on a branch with no record says how to start one', () => {
  const r = project([{ name: 'green', cmd: 'true' }]);
  branchWith(r);
  const { code, out } = run(r.root, 'await', 'demo/d1', '--for=1');
  assert.equal(code, 1, out);
  assert.match(out, /no detached landing on record/);
  assert.match(out, /land demo\/d1 --detach/);
});

test('a second --detach on a running landing does not start a second one', () => {
  const r = project([{ name: 'slow', cmd: 'sleep 3' }]);
  const { branch } = branchWith(r);
  assert.equal(run(r.root, 'land', branch, '--detach').code, 15);
  const again = run(r.root, 'land', branch, '--detach');
  assert.equal(again.code, 15, again.out);
  assert.match(again.out, /already landing — pid \d+/);
  run(r.root, 'await', branch, '--for=60');
});

test('a landing records its commit subjects on the register row that named the branch', () => {
  // THE WHOLE PATH, in a scratch repository, because the write is wrapped in a catch that can turn a
  // programming error into one warning line — which is exactly how the source shipped a landing that
  // exited 0 while the register was never written, for two days and every landing.
  const r = project([{ name: 'green', cmd: 'true' }]);
  const { branch } = branchWith(r);
  seedRegisterRow(r, branch);

  assert.equal(run(r.root, 'land', branch).code, 0);
  const state = JSON.parse(readFileSync(join(r.root, '.orchestra', 'state.json'), 'utf8'));
  assert.deepEqual(state.tasks[0].subjects, ['feat: the branch does a thing']);
  assert.equal(state.tasks[0].status, 'landed');
});

test('an unwritable register does not stop a landing that has already merged', () => {
  const r = project([{ name: 'green', cmd: 'true' }]);
  const { branch } = branchWith(r);
  writeFileSync(join(r.root, '.orchestra', 'state.json'), 'not json at all');
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.match(out, /landed, but the register was not updated/);
  assert.deepEqual(branches(r), ['main']);
});

test('queue-list prints a held entry with its note, and reaps an entry whose branch is gone', () => {
  const r = project([{ name: 'suite', cmd: 'exit 1' }]);
  const { branch } = branchWith(r);
  assert.equal(run(r.root, 'land', branch).code, 11);

  const held = run(r.root, 'queue-list');
  assert.equal(held.code, 0, held.out);
  assert.match(held.out, /held\s+.*demo\/d1.*gate "suite" refused/);

  // The branch goes; so does the entry — the same liveness argument the lock already makes, and the
  // reason there is no `drop` verb (spec §2's list has three).
  r.git('worktree', 'remove', '--force', join(r.root, '.orchestra', 'worktrees', 'd1'));
  r.git('branch', '-D', branch);
  const after = run(r.root, 'queue-list');
  assert.match(after.out, /merge queue: empty/);
});

// Branch review, I4: acceptance row 4 — "a second `land` on a held branch is refused by the lock,
// not by running twice" — had no assertion, on the stated theory that a single-process test cannot
// observe contention. It can: two branches, one detached landing holding the lock behind a slow
// gate, and a second FOREGROUND `land` with a short `--wait` that must time out against the lock
// itself, not against a second run of anything.
test('a second land on a held branch is refused by the LOCK, not by running twice', () => {
  const r = project([{ name: 'slow', cmd: 'sleep 5' }]);
  const { branch: holder } = branchWith(r, { branch: 'demo/d1', slug: 'd1', file: 'src/a.js' });
  const { branch: waiter } = branchWith(r, { branch: 'demo/d2', slug: 'd2', file: 'src/b.js' });

  const started = run(r.root, 'land', holder, '--detach');
  assert.equal(started.code, 15, started.out);
  // Do not race the foreground call against the detached child's own boot — see waitUntilHolder.
  waitUntilHolder(r, holder);

  const { code, out } = run(r.root, 'land', waiter, '--wait=2');
  assert.equal(code, 12, out);
  // `mayTake`'s own reason string, printed once by `acquire` — this is the LOCK speaking, not a
  // second `land` colliding with a queue record.
  assert.match(out, /waiting — landing demo\/d1/);
  assert.match(out, /still waiting after 2s — run land again/);
  // The waiter never touched the branch it could not get a turn for.
  assert.ok(branches(r).includes(waiter));

  run(r.root, 'await', holder, '--for=60');
});

// Branch review, item 2: a worktree git's OWN registry still names, but whose directory is gone —
// deleted by hand rather than through `git worktree remove` — used to reach an unguarded
// `git -C <gone path> …` a few steps later and crash with an undocumented exit 1 and a raw `fatal:
// cannot change to …`, leaving the queue entry `landing` with no live process to reap it.
test('a worktree registered but missing on disk is a precondition, not a crash', () => {
  const r = project([{ name: 'green', cmd: 'true' }]);
  const { branch, wt } = branchWith(r);
  rmSync(wt, { recursive: true, force: true });
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 13, out);
  assert.match(out, /registered but its directory is gone/);
  assert.doesNotMatch(out, /fatal: cannot change to/);
});

// Branch review, item 9: a gate killed by a signal with no `gate.timeout` configured used to blame a
// timeout that was never set — `gate "x" refused (killed after undefineds)` — because the real
// timeout case (`ETIMEDOUT`) and a plain signal death shared one branch.
test('a gate killed by a signal accuses the machine, not the branch, and names the signal', () => {
  const r = project([{ name: 'suicide', cmd: 'kill -TERM $$' }]);
  const { branch } = branchWith(r);
  const { code, out } = run(r.root, 'land', branch);
  // 17, not 11: the gate reached no verdict on this branch, so its author has nothing to fix.
  assert.equal(code, 17, out);
  assert.match(out, /is not accused/);
  // The "why" travels in the queue note (mark's third argument), not in `land`'s own printed
  // line — same place the red-gate acceptance test above reads it from.
  const queue = JSON.parse(readFileSync(join(r.root, '.orchestra', 'gate', 'queue.json'), 'utf8'));
  assert.match(queue.entries[0].note, /gate "suicide" was killed by SIGTERM — no verdict on the branch/);
  assert.doesNotMatch(queue.entries[0].note, /undefined/);
});

// The case that actually happens, and the one `r.signal` cannot see: the gate runs under a shell, so
// when the gate's OWN process dies of a signal the shell exits 128+N and reports no signal at all.
// Measured 2026-09-08 in duckJam — a SIGABRT inside onnxruntime's telemetry at teardown, twice,
// pytest dying with neither a summary nor a traceback, and the branch charged for it (`t-0cvdkrg`).
test('a gate whose own process is killed under the shell is read as killed, not as a red suite', () => {
  // The inner shell kills ITSELF (single quotes, so `$$` is the inner pid) and the outer one merely
  // reports its 134 — which is the shape a crashing pytest leaves, and the shape `r.signal` misses.
  const r = project([{ name: 'aborts', cmd: "sh -c 'kill -ABRT $$'; s=$?; exit $s" }]);
  const { branch } = branchWith(r);
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 17, out);
  const queue = JSON.parse(readFileSync(join(r.root, '.orchestra', 'gate', 'queue.json'), 'utf8'));
  assert.match(queue.entries[0].note, /gate "aborts" exited 134: its process was killed by SIGABRT/);
});

// And the ordinary red suite is untouched by all of it: an exit code nobody can read as a signal is
// still the branch's refusal, still 11.
test('a gate that simply fails is still the branch, still exit 11', () => {
  const r = project([{ name: 'red', cmd: 'exit 3' }]);
  const { branch } = branchWith(r);
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 11, out);
  const queue = JSON.parse(readFileSync(join(r.root, '.orchestra', 'gate', 'queue.json'), 'utf8'));
  assert.equal(queue.entries[0].note, 'gate "red" refused');
});

// Measured 2026-09-09 across duckJam's 108 run records: 107 read `exit: 0` while the journal
// documents at least eight refusals, one branch landing "at the fourth attempt". One file per
// BRANCH cannot answer "how many times, and why"; one line per PASSAGE can.
test('every passage is on the ledger, refusals included, and the queue listing reads it back', () => {
  const r = project([{ name: 'suite', cmd: 'test ! -f REFUSE' }]);
  const { branch, wt } = branchWith(r);
  // The gate runs in the worktree, so the switch that fails it lives there. Untracked, so it is
  // invisible to the landing's own cleanliness precondition.
  writeFileSync(join(wt, 'REFUSE'), '');
  assert.equal(run(r.root, 'land', branch).code, 11);
  assert.equal(run(r.root, 'land', branch).code, 11);
  // The queue listing names the history before the branch has landed, which is when it is useful.
  const listing = run(r.root, 'queue-list').out;
  assert.match(listing, /attempt 2; before this one: exit 11 \(gate "suite" refused\) after \d+s/);

  rmSync(join(wt, 'REFUSE'));
  assert.equal(run(r.root, 'land', branch).code, 0);

  const lines = readFileSync(join(r.root, '.orchestra', 'gate', 'attempts.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.exit), [11, 11, 0]);
  assert.deepEqual(lines.map((l) => l.branch), [branch, branch, branch]);
  assert.equal(lines[0].note, 'gate "suite" refused');
  // The successful passage has dropped its queue entry, so it records no note — there is nothing to
  // say about a landing that landed.
  assert.equal(lines[2].note, '');
  for (const l of lines) assert.ok(Date.parse(l.endedAt) >= Date.parse(l.startedAt));
});

// A landing that never runs a gate must not be able to accuse the branch of anything, and the check
// that says so is the machine's own. `MIN_FREE_BYTES` is not injectable — the free-space read is one
// `statfsSync` inside `land` — so this proves the decision and `land`'s use of `EXIT.machine` for it
// through the exit code the caller actually sees on a real (roomy) machine: nothing refused.
test('a landing on a machine with room is not refused for space', () => {
  const r = project([{ name: 'green', cmd: 'true' }]);
  const { branch } = branchWith(r);
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /free and land again/);
});

// Branch review, item 6: the positive control for the shared-channel write, mirroring "an
// unwritable register does not stop a landing" above — both best-effort writes after the
// fast-forward must never change the exit code. No fake `gh` on PATH, so the real `gh` fails for a
// real reason (a scratch repository has no remote), exercising the actual failure path rather than
// an inspection of it.
test('online: a landing whose sync could not reach gh still exits 0, and says so', () => {
  const r = project([{ name: 'green', cmd: 'true' }], { mode: 'online' });
  const { branch } = branchWith(r);
  seedRegisterRow(r, branch);

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.match(out, /landed, but the shared channel was not synced/);
  assert.deepEqual(branches(r), ['main']);
});

// Branch review, item 10: a no-op sync ("sync: nothing to do") and a real one ("sync: closed …")
// used to print the SAME generic "synced the shared channel" line — indistinguishable successes.
// The child's own report is captured (spawnSync pipes by default) and was thrown away; this proves
// it now reaches the line the parent prints.
test("online: a successful sync echoes the child's own report, not a generic message", () => {
  const r = project([{ name: 'green', cmd: 'true' }], { mode: 'online' });
  const { branch } = branchWith(r);
  seedRegisterRow(r, branch);

  const { code, out } = withFakeGh(() => run(r.root, 'land', branch));
  assert.equal(code, 0, out);
  assert.match(out,
    /synced the shared channel for 'demo\/D1' — sync: closed nothing; 0 label change\(s\); 0 programme\(s\) updated/);
});

// The trace guard (spec §5): offline, nothing orchestra produces may enter a commit, because the
// repository is shared with developers who must not learn the tool exists. `main` is the only
// branch ever pushed and `land` the only way in, so this is the last place the invariant can be
// made true rather than hoped for.
//
// The gate must run before ANY configured gate, not merely before the fast-forward: a refusal is
// free, a suite is minutes. Proven here by giving the project a gate that would leave a mark
// (`touch gate-ran`) and asserting that mark never appears.
test('land offline: a branch whose commit message names the tool is refused before any gate runs', () => {
  const r = project([{ name: 'suite', cmd: 'touch gate-ran' }]);
  const wt = join(r.root, '.orchestra', 'worktrees', 'feat');
  r.git('worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  writeFileSync(join(wt, 'a.txt'), 'a\n');
  execFileSync('git', ['-C', wt, 'add', 'a.txt']);
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'chore: land via orchestra']);

  const before = r.git('rev-parse', 'main').trim();
  const { code, out } = run(r.root, 'land', 'feat');
  assert.equal(code, 11, out);                                    // S.EXIT.refused
  assert.match(out, /offline-trace/);
  assert.match(out, /commit [0-9a-f]{7}/);
  assert.equal(existsSync(join(wt, 'gate-ran')), false);           // refused BEFORE the gate ran
  assert.equal(r.git('rev-parse', 'main').trim(), before);         // main never moved
  // Spec §5 names `mark(p, branch, 'held', …)` as part of the refusal's own contract, and it is
  // not decoration: `held` is what leaves the branch and its worktree alive for their author, and
  // the note is the only record a session that was not watching stderr can read afterwards.
  const queue = JSON.parse(readFileSync(join(r.root, '.orchestra', 'gate', 'queue.json'), 'utf8'));
  assert.equal(queue.entries[0].state, 'held');
  assert.match(queue.entries[0].note, /offline-trace/);
});

// The other of the three inputs `offlineTraces` is handed: an ADDED line in the diff, not a commit
// message. Named by file and line so the reword this refusal demands is mechanical.
test('land offline: an added line that names the tool is refused, naming file and line', () => {
  const r = project([]);
  const wt = join(r.root, '.orchestra', 'worktrees', 'feat');
  r.git('worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  writeFileSync(join(wt, 'notes.md'), 'one\ntwo\nrun orchestra land\n');
  execFileSync('git', ['-C', wt, 'add', 'notes.md']);
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'docs: notes']);

  const { code, out } = run(r.root, 'land', 'feat');
  assert.equal(code, 11, out);
  assert.match(out, /notes\.md:3/);
});

// The positive control: a branch with nothing to hide lands normally in offline mode. Without this,
// a broken guard that refused every offline landing would pass every test above.
test('land offline: a clean branch lands normally', () => {
  const r = project([]);
  const { branch } = branchWith(r, { file: 'a.txt', body: 'a\n' });
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
});

// Online mode is unchanged (spec §5, "skipped entirely when cfg.mode !== 'offline'"): online
// publishes GitHub issues, visibility is the point there, and the very branch refused above must
// land untouched.
test('land online: the same offending branch lands — online has nothing to hide', () => {
  const r = project([], { mode: 'online' });
  const wt = join(r.root, '.orchestra', 'worktrees', 'feat');
  r.git('worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  writeFileSync(join(wt, 'a.txt'), 'a\n');
  execFileSync('git', ['-C', wt, 'add', 'a.txt']);
  execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'chore: land via orchestra']);

  const { code, out } = run(r.root, 'land', 'feat');
  assert.equal(code, 0, out);
});

// The upstream sync. A landing rebases the branch onto the LOCAL main branch and fast-forwards that
// same local branch, so while orchestra runs, every landing stacks another unpushed commit on a base
// the remote left behind hours ago — and the gates keep judging a tree nobody else will ever have.
test('a landing rebases the local main branch onto its upstream before it lands the branch', () => {
  // The suite itself must see the fetched remote change, the local landing and the candidate.
  const r = project([{ name: 'suite', cmd: 'test -f shared.txt && test -f local.txt && test -f src/a.js && git merge-base --is-ancestor origin/main HEAD' }]);
  withOrigin(r);
  // A landing this checkout already made and never pushed.
  writeFileSync(join(r.root, 'local.txt'), 'ours\n');
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'feat: a landing nobody pushed');
  pushToOrigin(r);
  // Cut from main as it stands BEFORE the sync, which is the only shape a real branch ever has.
  const { branch } = branchWith(r);

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  // Newest first: the branch, replayed onto the unpushed landing, replayed onto theirs.
  assert.deepEqual(log(r, 4), [
    'feat: the branch does a thing',
    'feat: a landing nobody pushed',
    'feat: somebody else pushed this',
    'initial',
  ]);
  // And main is no longer behind the remote, which is the whole point.
  assert.equal(r.git('rev-list', '--count', 'main..origin/main').trim(), '0');
});

// A branch cut from main BEFORE main was rebased onto its upstream holds main's old commits under
// their old hashes. Rebased onto the new main as a plain `rebase main`, git keeps every one whose
// patch no longer matches its rewritten copy — an append to a file the remote edited near its end,
// which is exactly a ledger's shape — and replays it: a conflict at best, a duplicated line landed
// at worst. The branch must be rebased from where it left main's OWN history, old tips included.
function rewrittenUnderABranch(r) {
  const ledger = (lines) => `${lines.join('\n')}\n`;
  writeFileSync(join(r.root, 'ledger.jsonl'), ledger(['L0', 'L1', 'L2', 'L3', 'L4', 'L5']));
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'chore: a ledger');
  withOrigin(r);
  // Unpushed: a ledger line, then a branch cut, then a later landing's own ledger line.
  writeFileSync(join(r.root, 'ledger.jsonl'), ledger(['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'LA']));
  r.git('commit', '-q', '-am', 'chore: ledger line A');
  const cut = branchWith(r);
  writeFileSync(join(r.root, 'ledger.jsonl'), ledger(['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'LA', 'LC']));
  r.git('commit', '-q', '-am', 'chore: ledger line C');
  // The remote rewrote a line near the end (a ticket closed elsewhere): main's sync replays cleanly,
  // but every ledger commit it replays gets a new patch as well as a new hash.
  pushToOrigin(r, { file: 'ledger.jsonl', body: ledger(['L0', 'L1', 'L2', 'L3-closed', 'L4', 'L5']) });
  return cut;
}

function assertLandedOnce(r, code, out) {
  assert.equal(code, 0, out);
  assert.deepEqual(log(r, 5), [
    'feat: the branch does a thing',
    'chore: ledger line C',
    'chore: ledger line A',
    'feat: somebody else pushed this',
    'chore: a ledger',
  ]);
  assert.equal(readFileSync(join(r.root, 'ledger.jsonl'), 'utf8'), 'L0\nL1\nL2\nL3-closed\nL4\nL5\nLA\nLC\n');
}

test("a branch cut before main's upstream sync lands without replaying main's old commits", () => {
  const r = project([{ name: 'green', cmd: 'echo fine' }]);
  const { branch } = rewrittenUnderABranch(r);
  const { code, out } = run(r.root, 'land', branch);
  assertLandedOnce(r, code, out);
});

test("a branch cut before an EARLIER landing's upstream sync lands without replaying main's old commits", () => {
  const r = project([{ name: 'green', cmd: 'echo fine' }]);
  const { branch } = rewrittenUnderABranch(r);
  // Another branch lands first and takes the sync; this one finds main already synced.
  const first = branchWith(r, { branch: 'demo/d0', slug: 'd0', file: 'src/z.js' });
  const before = run(r.root, 'land', first.branch);
  assert.equal(before.code, 0, before.out);
  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.equal(log(r, 1)[0], 'feat: the branch does a thing');
  assert.equal(r.git('log', '--format=%s', 'main').split('\n').filter((s) => s === 'chore: ledger line A').length, 1);
  assert.equal(readFileSync(join(r.root, 'ledger.jsonl'), 'utf8'), 'L0\nL1\nL2\nL3-closed\nL4\nL5\nLA\nLC\n');
});

test('a conflict rebasing main onto its upstream is reported in the main checkout, not the worktree', () => {
  const r = project([{ name: 'green', cmd: 'echo fine' }]);
  withOrigin(r);
  writeFileSync(join(r.root, 'shared.txt'), 'ours\n');
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'feat: a landing nobody pushed');
  // The same path, a different body: replaying the unpushed landing onto theirs cannot succeed.
  pushToOrigin(r, { file: 'shared.txt', body: 'theirs\n' });
  const { branch, wt } = branchWith(r);
  const before = r.git('rev-parse', 'main').trim();

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 10, out);
  // The conflicted path AND the place to resolve it: exit 10's standing instruction sends the agent
  // to the worktree, and this conflict is not in the worktree.
  assert.match(out, /shared\.txt/);
  assert.ok(out.includes(r.root), out);
  // Aborted, and nothing moved: no half-finished rebase left for the next landing to trip over.
  assert.equal(r.git('rev-parse', 'main').trim(), before);
  assert.equal(existsSync(join(r.root, '.git', 'rebase-merge')), false);
  assert.equal(existsSync(join(r.root, '.git', 'rebase-apply')), false);
  // Held, not lost.
  assert.ok(branches(r).includes(branch));
  assert.ok(r.git('worktree', 'list').includes(wt));
});

test('an uncommitted change in the main checkout refuses the landing once the upstream has moved', () => {
  const r = project([{ name: 'green', cmd: 'echo fine' }]);
  withOrigin(r);
  pushToOrigin(r);
  const { branch } = branchWith(r);
  // A tracked file the branch does not touch: `clashingPaths` has always allowed this through, and
  // a rebase of main cannot. The narrowing is the cost, and it is paid only when origin moved.
  writeFileSync(join(r.root, 'README.md'), '# edited while the upstream moved\n');
  const before = r.git('rev-parse', 'main').trim();

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 13, out);
  assert.match(out, /README\.md|commit or stash/);
  assert.equal(r.git('rev-parse', 'main').trim(), before);
});

test('a remote that cannot be reached says so and lands anyway', () => {
  const r = project([{ name: 'green', cmd: 'echo fine' }]);
  // The upstream is configured and its ref is known; only the remote itself is gone. A landing is a
  // local integration and must not need a network to happen.
  rmSync(withOrigin(r), { recursive: true, force: true });
  const { branch } = branchWith(r);

  const { code, out } = run(r.root, 'land', branch);
  assert.equal(code, 0, out);
  assert.match(out, /could not fetch/);
  assert.ok(log(r).includes('feat: the branch does a thing'), log(r).join('|'));
});
