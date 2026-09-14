import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRepo } from './helpers/fixture.mjs';
import { writeState, emptyState } from '../lib/register/state.mjs';
const BIN = fileURLToPath(new URL('../bin/orchestra', import.meta.url));

test('CLI recovers a lost worker signal, refuses premature ack, then retires resolved evidence', t => {
  const repo = makeRepo(); t.after(repo.cleanup);
  const state = { ...emptyState(repo.root), conductor: { runtime: 'codex' }, tasks: [{ id: 'demo/A', status: 'claimed', runtime: 'codex', session: 'worker' }] };
  writeState(repo.root, state);
  const run = (...args) => execFileSync(process.execPath, [BIN, 'events', ...args], { cwd: repo.root, encoding: 'utf8' });
  assert.equal(run('check').trim(), 'unavailable');
  const [event] = JSON.parse(run('list'));
  assert.match(event.text, /observation overdue/);
  run('check');
  assert.equal(JSON.parse(run('list')).length, 1);
  const ack = spawnSync(process.execPath, [BIN, 'events', 'ack', event.id], { cwd: repo.root, encoding: 'utf8' });
  assert.equal(ack.status, 1);
  assert.match(ack.stderr, /evidence is still overdue/);
  state.tasks[0].observation = { status: 'running', observedAt: new Date().toISOString() };
  writeState(repo.root, state);
  assert.equal(run('check').trim(), 'quiet');
  assert.deepEqual(JSON.parse(run('list')), []);
});
