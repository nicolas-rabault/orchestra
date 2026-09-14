// Durable wake signals. Queue acceptance is transport evidence, never an acknowledgement.
// Immutable per-event files let workers append while a conductor acknowledges its own snapshot.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { orchestraDir } from '../paths.mjs';
import { readState } from './state.mjs';
import { pidAlive } from './beat.mjs';
import { isAskedOf } from './pending.mjs';
import { TERMINAL } from './archive.mjs';
import { inboxPath, readJsonl, unconsumed } from './inbox.mjs';
import { relayOwed } from './drive.mjs';

export const CHECK_MS = 60_000;
export const RETRY_MS = 15 * 60_000;
const directory = root => join(orchestraDir(root), 'events');
const hash = value => createHash('sha256').update(value).digest('hex');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const atomicWrite = (path, data) => {
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, path);
};

export function recordEvent(root, text, { key = randomUUID(), recovery = false, now = Date.now() } = {}) {
  const dir = directory(root);
  mkdirSync(dir, { recursive: true });
  const id = hash(key);
  const event = { id, text, ...(recovery ? { recoveryKey: key } : {}), createdAt: new Date(now).toISOString() };
  const path = join(dir, `${id}.json`);
  // Publish a complete immutable file atomically, without replacing a duplicate key.
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(event));
  try { linkSync(tmp, path); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  finally { rmSync(tmp, { force: true }); }
  return event;
}

export function pendingEvents(root) {
  const dir = directory(root);
  let names;
  try { names = readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return names.filter(name => /^[a-f0-9]{64}\.json$/.test(name) && !existsSync(join(dir, `${name.slice(0, -5)}.ack`)))
    .map(name => read(join(dir, name)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function acknowledgeEvents(root, ids, { now = Date.now() } = {}) {
  // Validate the entire snapshot before writing any receipts; never accept paths or a wildcard.
  for (const id of ids) if (!validId(id) || !existsSync(join(directory(root), `${id}.json`))) throw new Error(`unknown event id: ${id}`);
  for (const id of ids) atomicWrite(join(directory(root), `${id}.ack`), { acknowledgedAt: new Date(now).toISOString() });
}

export function recoveryEvents(state, answers, now = Date.now()) {
  const events = answers.map(a => ({ key: `answer:${a.ts}:${a.pending ?? ''}`, text: 'monitor answer available' }));
  for (const row of state.tasks ?? []) {
    if (TERMINAL.has(row.status)) continue;
    if (relayOwed(row)) {
      // A dispatched turn gets time to finish before the recovery path requests an observation.
      const started = Date.parse(row.dispatch?.acceptedAt ?? '');
      if (Number.isFinite(started) && now - started < RETRY_MS) continue;
      events.push({ key: `relay:${row.id}:${row.relay.writtenAt}:${hash(row.relay.text)}:${row.dispatch?.acceptedAt ?? 'unsent'}`, text: `undelivered relay: ${row.id}` });
      continue;
    }
    if (row.status === 'todo') continue;
    if ((isAskedOf(row) || row.status === 'review') && row.observation?.status !== 'running') continue;
    if (!row.session) {
      events.push({ key: `missing:${row.id}:${row.retiredAt ?? ''}`, text: `worker needs inspection: ${row.id}` });
      continue;
    }
    if (row.runtime !== 'codex') continue;
    const observed = Date.parse(row.observation?.observedAt ?? '');
    if (!Number.isFinite(observed) || now - observed >= RETRY_MS) {
      events.push({ key: `observe:${row.id}:${row.session}:${row.observation?.observedAt ?? 'never'}`, text: `native worker observation overdue: ${row.id}` });
    }
  }
  return events;
}

export function flushEvents(root, { now = Date.now(), run = spawnSync } = {}) {
  const events = pendingEvents(root);
  if (!events.length) return 'quiet';
  const state = readState(root);
  const conductor = state?.conductor;
  if (conductor?.runtime !== 'codex' || conductor.eventTransport !== 'codex-queue' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(conductor.session ?? '') ||
    (conductor.hostId && conductor.hostId !== 'local')) return 'unavailable';
  if (state.budgetRuntime === 'codex' && Date.parse(state.budgetResetAt ?? '') > now) return 'pending';
  const dir = directory(root);
  const lock = join(dir, 'delivery.lock');
  try { mkdirSync(lock); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // A queue call is bounded to five seconds. Recover a crashed sender after one minute.
    let owner = null;
    try { owner = read(join(lock, 'owner.json')); } catch { /* pre-write crash */ }
    try { if (!pidAlive(owner?.pid) && now - statSync(lock).mtimeMs > CHECK_MS) rmSync(lock, { recursive: true }); } catch { /* another sender recovered it */ }
    return 'pending';
  }
  try {
    atomicWrite(join(lock, 'owner.json'), { pid: process.pid });
    const path = join(dir, 'delivery.json');
    const previous = existsSync(path) ? read(path) : null;
    const ids = events.map(e => e.id).sort();
    const same = previous?.session === conductor.session && ids.every(id => previous.ids.includes(id));
    const delay = same && ['queued', 'uncertain'].includes(previous?.result) ? RETRY_MS
      : same ? Math.min(RETRY_MS, CHECK_MS * 2 ** Math.min(Math.max(0, (previous?.failures ?? 0) - 1), 4)) : CHECK_MS;
    if (previous && now - previous.at < delay) return 'pending';
    // Save before invoking transport: a crash/timeout may have queued the wake already.
    const attempt = { ids, session: conductor.session, at: now, result: 'uncertain', failures: same ? previous.failures ?? 0 : 0 };
    atomicWrite(path, attempt);
    const message = `Orchestra event batch (${events.length} pending): ${events.slice(0, 4).map(e => e.text).join('; ')}. Project: ${root}. Read orchestra events list and orchestra inbox, acquire the conductor lock, refresh real worker/gate evidence and conduct the authorized next step. Acknowledge only the listed event IDs actually handled with orchestra events ack <id> [...]. If a worker is still running, wait for its final report before acknowledging its report event. Queue acceptance and an inbox-only check are not completion. Never emit a notification in response to this wake.`;
    let result;
    let uncertain = false;
    try {
      const r = run('codex', ['queue', '--thread', conductor.session, '--message', message], { cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
      uncertain = Boolean(r.error) || r.status === null;
      result = !r.error && r.status === 0 ? 'queued' : 'unavailable';
    } catch { result = 'unavailable'; uncertain = true; }
    // Ambiguous sends wait the full redelivery interval, like accepted sends.
    atomicWrite(path, { ...attempt, result: uncertain ? 'uncertain' : result, failures: result === 'queued' ? 0 : attempt.failures + 1 });
    return result;
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

// Snapshot pending IDs before evidence: a concurrent publisher may have newer evidence than us.
export function checkEvents(root, { now = Date.now(), readRegister = readState, run } = {}) {
  const pending = pendingEvents(root);
  const state = readRegister(root);
  if (state?.conductor?.runtime !== 'codex') return 'watch';
  const answers = unconsumed(readJsonl(inboxPath(root)).entries, state, now);
  const due = recoveryEvents(state, answers, now);
  const keys = new Set(due.map(event => event.key));
  const resolved = pending.filter(event => event.recoveryKey && !keys.has(event.recoveryKey));
  acknowledgeEvents(root, resolved.map(event => event.id), { now });
  for (const event of due) recordEvent(root, event.text, { key: event.key, recovery: true, now });
  return flushEvents(root, { now, run });
}
