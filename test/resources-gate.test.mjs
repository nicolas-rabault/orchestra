import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import net from 'node:net';
import { runGate } from '../lib/resources/gate.mjs';
// Each temporary HOME represents another machine; it must not inherit the outer gate lease.
const fixtureEnv = { ...process.env };
delete fixtureEnv.ORCHESTRA_RESOURCE_JOB;
test('gate bridge preserves command failures and distinguishes execution timeout', { timeout: 15000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchestra-resource-gate-'));
  const sock = net.createServer(); sock.listen(0, '127.0.0.1'); await once(sock, 'listening');
  const port = sock.address().port; await new Promise(r => sock.close(r));
  mkdirSync(join(home, '.orchestra')); writeFileSync(join(home, '.orchestra/machine.json'), JSON.stringify({ resources: { port, diskMiB: 0 } }));
  try {
    const options = { cwd: home, env: { ...fixtureEnv, HOME: home }, project: home };
    const failed = runGate('exit 7', options);
    assert.equal(failed.status, 7);
    const timed = runGate(`${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`, { ...options, timeoutSeconds: 0.1 });
    assert.equal(timed.error.code, 'ETIMEDOUT');
    assert.equal(timed.status, 124);
    const state = JSON.parse(readFileSync(join(home, '.orchestra/resources/state.json')));
    assert.ok(state.jobs.every(j => j.priority === 'integration'));
  } finally {
    try { process.kill(JSON.parse(readFileSync(join(home, '.orchestra/resources/server.json'))).pid, 'SIGTERM'); } catch {}
    rmSync(home, { recursive: true, force: true });
  }
});
