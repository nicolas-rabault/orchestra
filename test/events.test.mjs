import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkEvents, recordEvent, pendingEvents, acknowledgeEvents, flushEvents, recoveryEvents, CHECK_MS, RETRY_MS } from '../lib/register/events.mjs';
const NOW = Date.parse('2026-09-13T20:00:00Z');
const session = '01a08a8e-7713-71c1-803b-ce878c946267';
const conductor = { runtime: 'codex', eventTransport: 'codex-queue', session };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orchestra-events-'));
  mkdirSync(join(root, '.orchestra'));
  writeFileSync(join(root, '.orchestra/state.json'), JSON.stringify({ conductor, tasks: [] }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test('accepted wakes survive restart until explicit acknowledgement, with bounded redelivery', t => {
  const root = fixture(t);
  const e = recordEvent(root, 'report ready', { now: NOW });
  let calls = 0;
  const run = () => { calls++; return { status: 0 }; };
  assert.equal(flushEvents(root, { now: NOW, run }), 'queued');
  assert.equal(pendingEvents(root).length, 1);
  assert.equal(flushEvents(root, { now: NOW + CHECK_MS, run }), 'pending');
  assert.equal(flushEvents(root, { now: NOW + RETRY_MS, run }), 'queued');
  acknowledgeEvents(root, [e.id], { now: NOW + RETRY_MS });
  assert.equal(flushEvents(root, { now: NOW + 2 * RETRY_MS, run }), 'quiet');
  assert.equal(calls, 2);
});
test('a wave is coalesced and acknowledging a snapshot never swallows a later event', t => {
  const root = fixture(t);
  const first = recordEvent(root, 'first', { now: NOW });
  flushEvents(root, { now: NOW, run: () => ({ status: 0 }) });
  const next = recordEvent(root, 'second', { now: NOW + 1 });
  assert.equal(flushEvents(root, { now: NOW + 1, run() { assert.fail('burst'); } }), 'pending');
  acknowledgeEvents(root, [first.id]);
  assert.deepEqual(pendingEvents(root).map(e => e.id), [next.id]);
  assert.equal(flushEvents(root, { now: NOW + CHECK_MS, run: () => ({ status: 0 }) }), 'queued');
});
test('failed queue is durable and retried after a deadline, never each poll', t => {
  const root = fixture(t);
  recordEvent(root, 'answer');
  assert.equal(flushEvents(root, { now: NOW, run: () => ({ status: 1 }) }), 'unavailable');
  assert.equal(flushEvents(root, { now: NOW + 1, run() { assert.fail('retry storm'); } }), 'pending');
  assert.equal(flushEvents(root, { now: NOW + CHECK_MS, run: () => ({ status: 0 }) }), 'queued');
});
test('deterministic recovery keys survive acknowledgement and repeat reads', t => {
  const root = fixture(t);
  const row = { id: 'r/A', runtime: 'codex', session, status: 'claimed', observation: { status: 'running', observedAt: new Date(NOW - RETRY_MS).toISOString() } };
  const state = { conductor, tasks: [row] };
  const found = recoveryEvents(state, [], NOW);
  assert.equal(found.length, 1);
  const event = recordEvent(root, found[0].text, { key: found[0].key, now: NOW });
  acknowledgeEvents(root, [event.id]);
  recordEvent(root, found[0].text, { key: found[0].key, now: NOW + 1 });
  assert.equal(pendingEvents(root).length, 0);
  row.observation.observedAt = new Date(NOW).toISOString();
  assert.equal(recoveryEvents(state, [], NOW).length, 0);
});
test('human waits and finished rows stay quiet; owed relays and unseen answers override waits', () => {
  const row = { id: 'r/A', runtime: 'codex', session, status: 'review', pending: [{ ask: 'review?' }], observation: { status: 'completed', observedAt: '2026-09-11T00:00:00Z' } };
  assert.deepEqual(recoveryEvents({ conductor, tasks: [row] }, [], NOW), []);
  assert.equal(recoveryEvents({ conductor, tasks: [{ ...row, relay: { text: 'approved', writtenAt: 'x' } }] }, [], NOW).length, 1);
  assert.equal(recoveryEvents({ conductor, tasks: [] }, [{ ts: 'x', pending: 'a', answer: 'yes' }], NOW).length, 1);
  assert.deepEqual(recoveryEvents({ conductor, tasks: [{ ...row, status: 'landed' }] }, [], NOW), []);
});
test('an enabled transport and a local full identity are mandatory; budget defers without losing events', t => {
  const root = fixture(t);
  recordEvent(root, 'report');
  const run = () => assert.fail('must not queue');
  for (const c of [{ ...conductor, eventTransport: null }, { ...conductor, hostId: 'remote' }]) {
    writeFileSync(join(root, '.orchestra/state.json'), JSON.stringify({ conductor: c }));
    assert.equal(flushEvents(root, { now: NOW, run }), 'unavailable');
  }
  writeFileSync(join(root, '.orchestra/state.json'), JSON.stringify({ conductor, budgetRuntime: 'codex', budgetResetAt: new Date(NOW + RETRY_MS).toISOString() }));
  assert.equal(flushEvents(root, { now: NOW, run }), 'pending');
  assert.equal(pendingEvents(root).length, 1);
});
test('an ambiguous timeout cannot be retried on the next minute', t => {
  const root = fixture(t);
  recordEvent(root, 'report');
  assert.equal(flushEvents(root, { now: NOW, run: () => ({ status: null, error: new Error('timeout') }) }), 'unavailable');
  assert.equal(flushEvents(root, { now: NOW + CHECK_MS, run() { assert.fail('ambiguous retry'); } }), 'pending');
  assert.equal(flushEvents(root, { now: NOW + RETRY_MS, run: () => ({ status: 0 }) }), 'queued');
});
test('a review row with a running native turn must still be observed', () => {
  const row = { id: 'r/A', status: 'review', runtime: 'codex', session, observation: { status: 'running', observedAt: new Date(NOW - RETRY_MS).toISOString() } };
  assert.equal(recoveryEvents({ tasks: [row] }, [], NOW).length, 1);
});
test('acknowledgements reject invalid ids before touching valid events', t => {
  const root = fixture(t);
  const event = recordEvent(root, 'report');
  assert.throws(() => acknowledgeEvents(root, [event.id, '../state']), /unknown event/);
  assert.equal(pendingEvents(root).length, 1);
});
test('a live sender lock is never stolen just because the machine slept', t => {
  const root = fixture(t);
  recordEvent(root, 'report');
  const lock = join(root, '.orchestra/events/delivery.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
  assert.equal(flushEvents(root, { now: Date.now() + RETRY_MS, run() { assert.fail('live lock'); } }), 'pending');
  assert.equal(flushEvents(root, { now: Date.now() + RETRY_MS + 1, run() { assert.fail('stolen lock'); } }), 'pending');
});
test('relay recovery re-arms for a new dispatch even when an earlier recovery was acknowledged', () => {
  const row = { id: 'r/A', status: 'review', runtime: 'codex', session, relay: { text: 'answer', writtenAt: 'stamp' } };
  const before = recoveryEvents({ tasks: [row] }, [], NOW)[0];
  row.dispatch = { acceptedAt: new Date(NOW).toISOString() };
  assert.deepEqual(recoveryEvents({ tasks: [row] }, [], NOW), []);
  const after = recoveryEvents({ tasks: [row] }, [], NOW + RETRY_MS)[0];
  assert.notEqual(after.key, before.key);
});
test('partially acknowledging a wave does not redeliver its unchanged remainder after one minute', t => {
  const root = fixture(t);
  const first = recordEvent(root, 'first');
  recordEvent(root, 'second');
  flushEvents(root, { now: NOW, run: () => ({ status: 0 }) });
  acknowledgeEvents(root, [first.id]);
  assert.equal(flushEvents(root, { now: NOW + CHECK_MS, run() { assert.fail('no new event'); } }), 'pending');
  assert.equal(flushEvents(root, { now: NOW + RETRY_MS, run: () => ({ status: 0 }) }), 'queued');
});

test('a check never retires an event published after its pending snapshot', t => {
  const root = fixture(t);
  const row = { id: 'r/new', status: 'claimed', runtime: 'codex', session };
  const reason = recoveryEvents({ tasks: [row] }, [], NOW)[0];
  checkEvents(root, { now: NOW, run: () => ({ status: 0 }), readRegister() {
    // A competing check sees a newer register and publishes while our old read completes.
    recordEvent(root, reason.text, { key: reason.key, recovery: true, now: NOW });
    return { conductor, tasks: [] };
  } });
  assert.equal(pendingEvents(root).length, 1);
});
