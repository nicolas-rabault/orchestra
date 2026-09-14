import net from 'node:net';
import { statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { bootIdentity, ownerIdentity, ownerSnapshot } from './identity.mjs';
import { admit, demand } from './policy.mjs';
import { resourceDir, readJson, writeJson, settings, prepare, aliveGroup, send, messages } from './common.mjs';

const { port, limits } = settings();
prepare();
const statePath = join(resourceDir(), 'state.json');
const subscribers = new Map();
let jobs; let nextSequence; let interval; let idleSince = Date.now();
const token = randomUUID();
const boot = bootIdentity();
const persist = () => {
  try { writeJson(statePath, { version: 1, nextSequence, jobs }); }
  catch (e) { process.stderr.write(`resource state write failed: ${e.message}\n`); process.exit(1); }
};
const inform = j => { for (const s of subscribers.get(j.id) ?? []) send(s, { job: j }); };
function subscribe(id, socket) {
  if (!subscribers.has(id)) subscribers.set(id, new Set());
  subscribers.get(id).add(socket);
  socket.once('close', () => { subscribers.get(id)?.delete(socket); if (!subscribers.get(id)?.size) subscribers.delete(id); });
}
function ownerAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function finish(j, result) {
  j.state = 'finishing'; j.result = result; j.stoppingAt = Date.now();
}
function schedule() {
  const now = Date.now(); const changed = new Set(); const disk = {};
  const owners = jobs.some(j => j.state !== 'completed') ? ownerSnapshot() : new Map();
  for (const j of jobs) {
    if (j.state === 'completed') continue;
    const owner = j.boot === boot && j.owner ? owners.get(j.pid) ?? null : null;
    const reused = j.boot !== boot || !j.owner || (owner !== null && owner !== j.owner);
    if (reused || !aliveGroup(j.pid)) {
      j.state = 'completed'; j.endedAt = now;
      j.result ??= { status: 125, errorCode: 'OWNER_GONE' }; changed.add(j);
    } else if (j.state !== 'finishing' && !ownerAlive(j.pid)) {
      finish(j, { status: 125, errorCode: 'OWNER_GONE' }); changed.add(j);
    } else if (j.state === 'queued' && now >= j.deadline) {
      finish(j, { status: 124, errorCode: 'QUEUE_TIMEOUT' }); changed.add(j);
    }
    if (j.state === 'finishing') {
      try { process.kill(-j.pid, now - j.stoppingAt >= 5000 ? 'SIGKILL' : 'SIGTERM'); } catch {}
    }
    if (j.state === 'queued' || j.state === 'running') {
      try { const fs = statfsSync(j.cwd); disk[j.volume] = fs.bavail * fs.bsize / 1048576; }
      catch { disk[j.volume] = 0; }
    }
  }
  for (const id of admit(jobs, limits, disk, now)) {
    const j = jobs.find(j => j.id === id); j.state = 'running'; j.startedAt = now; changed.add(j);
  }
  if (changed.size) {
    const completed = jobs.filter(j => j.state === 'completed');
    if (completed.length > 200) {
      const drop = new Set(completed.sort((a, b) => b.endedAt - a.endedAt).slice(200).map(j => j.id));
      jobs = jobs.filter(j => !drop.has(j.id));
    }
    persist(); for (const j of changed) inform(j);
  }
  if (jobs.some(j => j.state !== 'completed') || subscribers.size) idleSince = now;
  else if (now - idleSince > 60000) { clearInterval(interval); server.close(); }
}
// The live registry wins over a changed configured port. Do not create another
// state writer while the old service drains its existing leases.
const previous = readJson(join(resourceDir(), 'server.json'), null);
if (previous?.boot === boot && previous.owner && ownerIdentity(previous.pid) === previous.owner) process.exit(0);
const server = net.createServer(socket => {
  socket.on('error', () => {});
  messages(socket, message => {
    if (message.token !== token) { socket.destroy(); return; }
    if (message.op === 'status') { send(socket, { limits, jobs }); return; }
    let j = jobs.find(j => j.id === message.id);
    if (message.op === 'submit' && !j) {
      if (!Number.isSafeInteger(message.pid) || message.pid <= 1 || !aliveGroup(message.pid)
        || !/^[a-f0-9-]{36}$/.test(message.id)) throw new Error('invalid resource owner');
      if (!['worker', 'integration'].includes(message.priority)) throw new Error('invalid priority');
      if (!Number.isFinite(message.waitSeconds) || message.waitSeconds <= 0) throw new Error('invalid queue timeout');
      const resources = demand(message.resources, limits, message.priority);
      const now = Date.now();
      j = { id: message.id, pid: message.pid, cwd: message.cwd, project: message.project,
        boot, owner: ownerIdentity(message.pid),
        volume: statSync(message.cwd).dev, priority: message.priority, resources,
        state: 'queued', sequence: nextSequence++, submittedAt: now, deadline: now + message.waitSeconds * 1000 };
      jobs.push(j); persist();
    }
    if (!j) throw new Error('unknown resource job');
    if (message.op === 'watch' || message.op === 'submit') subscribe(j.id, socket);
    else if (message.op === 'finish') {
      if (message.pid !== j.pid) throw new Error('resource owner mismatch');
      if (j.state !== 'completed' && j.state !== 'finishing') { finish(j, message.result); persist(); }
      send(socket, { acknowledged: true });
      // The runner exits on acknowledgment. Give it a chance before cleaning up descendants.
      setTimeout(schedule, 20); return;
    } else if (message.op !== 'inspect') throw new Error('unknown resource operation');
    schedule(); send(socket, { job: j });
  });
});
server.on('error', e => { if (e.code !== 'EADDRINUSE') process.stderr.write(`${e.stack}\n`); process.exit(e.code === 'EADDRINUSE' ? 0 : 1); });
server.listen(port, '127.0.0.1', () => {
  try {
    const saved = readJson(statePath, previous ? null : { version: 1, jobs: [] });
    if (!saved) throw new Error('resource state missing; refusing to forget reservations');
    if (saved.version !== 1 || !Array.isArray(saved.jobs)) throw new Error('invalid resource state; refusing to forget reservations');
    jobs = saved.jobs;
    nextSequence = saved.nextSequence ?? Math.max(0, ...jobs.map(j => j.sequence ?? 0)) + 1;
    persist();
    writeJson(join(resourceDir(), 'server.json'), { pid: process.pid, port, token, version: 1, boot, owner: ownerIdentity(process.pid) });
    schedule(); interval = setInterval(schedule, 1000);
  } catch (e) { process.stderr.write(`${e.stack}\n`); process.exit(1); }
});
