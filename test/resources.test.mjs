import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
const BIN = resolve('bin/orchestra');
// Each temporary HOME represents another machine; it must not inherit the outer gate lease.
const fixtureEnv = { ...process.env };
delete fixtureEnv.ORCHESTRA_RESOURCE_JOB;
async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'orchestra-resources-'));
  mkdirSync(join(home, '.orchestra'));
  const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise(r => socket.close(r));
  writeFileSync(join(home, '.orchestra/machine.json'), JSON.stringify({ resources: { port, cpu: 1, memoryMiB: 1024, browser: 1, diskMiB: 0 } }));
  const children = [];
  const jobs = () => { try { return JSON.parse(readFileSync(join(home, '.orchestra/resources/state.json'))).jobs; } catch { return []; } };
  t.after(() => {
    for (const j of jobs()) { try { process.kill(-j.pid, 'SIGKILL'); } catch {} }
    for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
    try { process.kill(JSON.parse(readFileSync(join(home, '.orchestra/resources/server.json'))).pid, 'SIGTERM'); } catch {}
    rmSync(home, { recursive: true, force: true });
  });
  const run = (args, cwd = home) => {
    const child = spawn(process.execPath, [BIN, 'resources', ...args], { cwd, env: { ...fixtureEnv, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child); let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
    const ended = once(child, 'exit').then(([code]) => ({ code, out }));
    return { child, ended, output: () => out };
  };
  return { home, jobs, run };
}
async function until(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('missing expected state'); await new Promise(r => setTimeout(r, 20)); }
}
const hold = `console.log('READY'); process.stdin.resume(); setInterval(()=>{},1000)`;
test('two independent jobs serialize; cancellation releases capacity and preserves outcomes', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const projectA = join(f.home, 'project-a'); const projectB = join(f.home, 'project-b');
  mkdirSync(projectA); mkdirSync(projectB);
  const a = f.run(['run', '--', process.execPath, '-e', hold], projectA);
  await until(() => a.output().includes('READY'));
  const b = f.run(['run', '--', process.execPath, '-e', "console.log('SECOND')"], projectB);
  await until(() => f.jobs().some(j => j.state === 'queued'));
  assert.equal(b.output().includes('SECOND'), false);
  a.child.kill('SIGTERM');
  assert.equal((await b.ended).code, 0);
  await until(() => f.jobs().filter(j => j.state === 'completed').length === 2);
  assert.ok(f.jobs().every(j => Number.isFinite(j.endedAt)));
});
test('broker restart preserves a running lease and never reruns a command', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--', process.execPath, '-e', hold]);
  await until(() => a.output().includes('READY'));
  const old = JSON.parse(readFileSync(join(f.home, '.orchestra/resources/server.json'))).pid;
  process.kill(old, 'SIGKILL');
  const b = f.run(['run', '--', process.execPath, '-e', "console.log('SECOND')"]);
  await until(() => f.jobs().some(j => j.state === 'queued'));
  assert.equal(b.output().includes('SECOND'), false);
  a.child.kill('SIGTERM');
  assert.equal((await b.ended).code, 0);
  assert.equal(a.output().split('READY').length - 1, 1);
});
test('execution timeout returns a durable timed-out result', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--timeout=0.1', '--', process.execPath, '-e', hold]);
  assert.equal((await a.ended).code, 124);
  assert.equal(f.jobs()[0].result.errorCode, 'ETIMEDOUT');
});
test('nested resource wrappers reuse the live reservation without deadlocking', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--', process.execPath, BIN, 'resources', 'run', '--', process.execPath, '-e', "console.log('NESTED')"]);
  const result = await a.ended;
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /NESTED/);
  assert.equal(f.jobs().length, 1);
});
test('invalid requests fail before starting a command', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--cpu=9', '--', process.execPath, '-e', "console.log('SHOULD NOT RUN')"]);
  const result = await a.ended;
  assert.notEqual(result.code, 0);
  assert.doesNotMatch(result.out, /SHOULD NOT RUN/);
});
test('killed runner keeps its child reservation until orphan cleanup finishes', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--', process.execPath, '-e', `process.on('SIGTERM',()=>{}); ${hold}`]);
  await until(() => a.output().includes('READY'));
  const lease = f.jobs().find(j => j.state === 'running');
  process.kill(lease.pid, 'SIGKILL');
  const b = f.run(['run', '--', process.execPath, '-e', "console.log('AFTER ORPHAN')"]);
  const result = await b.ended;
  assert.equal(result.code, 0, result.out);
  assert.equal(f.jobs().find(j => j.id === lease.id).result.errorCode, 'OWNER_GONE');
});
test('queued timeout never starts the command or releases another job lease', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--', process.execPath, '-e', hold]);
  await until(() => a.output().includes('READY'));
  const b = f.run(['run', '--wait=0.1', '--', process.execPath, '-e', "console.log('FORBIDDEN')"]);
  const result = await b.ended;
  assert.equal(result.code, 124, result.out);
  assert.doesNotMatch(result.out, /FORBIDDEN/);
  assert.equal(f.jobs().filter(j => j.state === 'running').length, 1);
  a.child.kill('SIGTERM'); await a.ended;
});

test('nested timeout cancels the lease even when the test ignores SIGTERM', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--', process.execPath, BIN, 'resources', 'run', '--timeout=0.2', '--', process.execPath, '-e', `process.on('SIGTERM',()=>{}); ${hold}`]);
  assert.equal((await a.ended).code, 124);
  assert.equal(f.jobs()[0].state, 'completed');
  assert.equal(f.jobs()[0].result.errorCode, 'ETIMEDOUT');
});
test('changing configured port does not start a second writer while a broker is live', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--', process.execPath, '-e', hold]);
  await until(() => a.output().includes('READY'));
  const registryPath = join(f.home, '.orchestra/resources/server.json');
  const old = JSON.parse(readFileSync(registryPath));
  const reserve = net.createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
  const port = reserve.address().port; await new Promise(r => reserve.close(r));
  writeFileSync(join(f.home, '.orchestra/machine.json'), JSON.stringify({ resources: { port, cpu: 1, memoryMiB: 1024, browser: 1, diskMiB: 0 } }));
  const b = f.run(['run', '--', process.execPath, '-e', "console.log('SECOND')"]);
  await until(() => f.jobs().some(j => j.state === 'queued') || JSON.parse(readFileSync(registryPath)).pid !== old.pid);
  assert.equal(JSON.parse(readFileSync(registryPath)).pid, old.pid);
  assert.equal(b.output().includes('SECOND'), false);
  a.child.kill('SIGTERM'); assert.equal((await b.ended).code, 0);
});
test('recovery never signals a foreign process with a stale boot or owner identity', { timeout: 25000 }, async t => {
  const { bootIdentity } = await import('../lib/resources/identity.mjs');
  for (const boot of ['previous-system-boot', bootIdentity()]) {
    const f = await fixture(t);
    const foreign = spawn(process.execPath, ['-e', hold], { detached: true, stdio: 'ignore' });
    await once(foreign, 'spawn');
    t.after(() => { try { process.kill(-foreign.pid, 'SIGKILL'); } catch {} });
    mkdirSync(join(f.home, '.orchestra/resources'));
    writeFileSync(join(f.home, '.orchestra/resources/state.json'), JSON.stringify({ version: 1, jobs: [{
      id: '00000000-0000-0000-0000-000000000001', pid: foreign.pid, boot, owner: 'previous-process-start',
      cwd: f.home, state: 'finishing', stoppingAt: 0, resources: { cpu: 1, memoryMiB: 1, browser: 0, diskMiB: 0 }
    }] }));
    const result = await f.run(['status']).ended;
    assert.equal(result.code, 0, result.out);
    assert.doesNotThrow(() => process.kill(foreign.pid, 0));
    assert.equal(f.jobs()[0].state, 'completed');
  }
});
test('permanent broker failure still kills a signal-resistant descendant', { timeout: 45000 }, async t => {
  const f = await fixture(t);
  const a = f.run(['run', '--', process.execPath, '-e', `process.on('SIGTERM',()=>{}); console.log('CHILD '+process.pid); ${hold}`]);
  await until(() => a.output().includes('READY'));
  const descendant = Number(/CHILD (\d+)/.exec(a.output())[1]);
  const server = JSON.parse(readFileSync(join(f.home, '.orchestra/resources/server.json')));
  const lease = f.jobs()[0];
  t.after(() => { try { process.kill(-lease.pid, 'SIGKILL'); } catch {} });
  writeFileSync(join(f.home, '.orchestra/resources/state.json'), 'broken state');
  process.kill(server.pid, 'SIGKILL');
  assert.notEqual((await a.ended).code, 0);
  await until(() => { try { process.kill(descendant, 0); return false; } catch { return true; } }, 30000);
});
