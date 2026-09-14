import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admit, demand } from '../lib/resources/policy.mjs';
const limits = { cpu: 4, memoryMiB: 4096, browser: 1, diskMiB: 4096 };
const job = (id, extra = {}) => ({ id, state: 'queued', submittedAt: 0, priority: 'worker', volume: 1,
  resources: { cpu: 1, memoryMiB: 512, browser: 0, diskMiB: 256 }, ...extra });
test('weighted requests cannot oversubscribe CPU, memory or browsers', () => {
  const a = job('a', { state: 'running', resources: { cpu: 3, memoryMiB: 3500, browser: 1, diskMiB: 100 } });
  assert.deepEqual(admit([a, job('b'), job('c')], limits, { 1: 10000 }, 1), ['b']);
  assert.deepEqual(admit([a, job('b', { resources: { cpu: 1, memoryMiB: 512, browser: 1, diskMiB: 0 } })], limits, { 1: 10000 }, 1), []);
});
test('integration wins, but an aged worker cannot starve', () => {
  const a = job('a'); const b = job('b', { priority: 'integration', submittedAt: 100, resources: { ...a.resources, cpu: 4 } });
  assert.deepEqual(admit([a, b], limits, { 1: 10000 }, 100), ['b']);
  assert.deepEqual(admit([a, b], limits, { 1: 10000 }, 60100), ['a']);
});
test('disk reservations share a filesystem and block instead of overcommitting', () => {
  assert.deepEqual(admit([job('a'), job('b')], limits, { 1: 4500 }, 0), ['a']);
});
test('oversized and malformed requests fail immediately; integration reserves all CPU by default', () => {
  assert.equal(demand({}, limits, 'integration').cpu, 4);
  for (const resources of [{ cpu: 5 }, { cpu: -1 }, { memoryMiB: NaN }, { wat: 1 }])
    assert.throws(() => demand(resources, limits));
});
test('same-millisecond submissions preserve FIFO sequence rather than random job IDs', () => {
  const a = job('z', { sequence: 1, resources: { cpu: 4, memoryMiB: 512, browser: 0, diskMiB: 0 } });
  const b = job('a', { sequence: 2, resources: a.resources });
  assert.deepEqual(admit([a, b], limits, { 1: 10000 }, 0), ['z']);
});
