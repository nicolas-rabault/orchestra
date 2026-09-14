// Runs in its own POSIX process group, including all ordinary descendants.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { follow, request } from './client.mjs';
const id = randomUUID();
let started = false; let finishing = false; let abandoning = false; let stop; let timeout;
function abortGroup(error) {
  if (abandoning) return; abandoning = true; finishing = true; stop?.(); clearTimeout(timeout);
  process.stderr.write(`orchestra resources: ${error.message}\n`);
  if (process.connected) process.send({ error: error.message });
  if (!started) { process.exit(125); return; }
  // This supervisor must survive SIGTERM even when the broker cannot restart.
  process.removeAllListeners('SIGTERM'); process.on('SIGTERM', () => {});
  process.kill(-process.pid, 'SIGTERM');
  setTimeout(() => process.kill(-process.pid, 'SIGKILL'), 5000);
}
async function finish(result) {
  if (finishing) return; finishing = true; clearTimeout(timeout); stop?.();
  try { await request({ op: 'finish', id, pid: process.pid, result }); }
  catch (e) { abortGroup(e); return; }
  process.exit(result.status ?? 125);
}
const cancelled = () => finish({ status: 143, signal: 'SIGTERM' });
process.on('SIGTERM', cancelled); process.on('SIGINT', cancelled); process.on('SIGHUP', cancelled);
process.on('disconnect', cancelled);
process.once('message', options => {
  stop = follow({ op: 'submit', id, pid: process.pid, cwd: process.cwd(), project: options.project,
    priority: options.priority, resources: options.resources, waitSeconds: options.waitSeconds }, ({ job }) => {
    if (!job) return;
    if (process.connected) process.send({ id });
    if (job.state === 'completed' || job.state === 'finishing') { process.exit(job.result?.status ?? 125); }
    if (job.state !== 'running' || started || finishing) return;
    started = true;
    const child = spawn(options.command[0], options.command.slice(1), { stdio: 'inherit', env: {
      ...process.env, ORCHESTRA_RESOURCE_JOB: id, ORCHESTRA_RESOURCE_CPU: String(job.resources.cpu),
      ORCHESTRA_RESOURCE_MEMORY_MIB: String(job.resources.memoryMiB),
    } });
    child.once('error', e => finish({ status: 127, errorCode: e.code }));
    child.once('exit', (code, signal) => finish({ status: code ?? 128 + ({ SIGTERM: 15, SIGINT: 2, SIGKILL: 9, SIGHUP: 1 }[signal] ?? 0), signal }));
    if (options.timeoutSeconds) timeout = setTimeout(() => finish({ status: 124, errorCode: 'ETIMEDOUT' }), options.timeoutSeconds * 1000);
  }, abortGroup);
});
