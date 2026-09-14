import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request, follow } from './client.mjs';
const group = () => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim());
export async function runResource(options) {
  // Nested scripts/hooks share the reservation only when actually in its process group.
  const inherited = process.env.ORCHESTRA_RESOURCE_JOB;
  if (inherited) {
    const { job } = await request({ op: 'inspect', id: inherited });
    if (job.state !== 'running' || job.pid !== group()) throw new Error('resource reservation is not owned by this process group');
    for (const [key, value] of Object.entries(options.resources ?? {})) {
      if (!Number.isSafeInteger(value) || value < 0 || !Object.hasOwn(job.resources, key) || value > job.resources[key])
        throw new Error(`nested resource request exceeds its reservation: ${key}`);
    }
    return new Promise(resolve => {
      let timer;
      const child = spawn(options.command[0], options.command.slice(1), { stdio: 'inherit' });
      child.once('error', e => { clearTimeout(timer); resolve({ status: 127, errorCode: e.code }); });
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ status: code ?? 143, signal }); });
      if (options.timeoutSeconds) timer = setTimeout(() => {
        // A nested timeout cancels the enclosing reservation: its descendants share
        // that group, so killing only the immediate child would leak work.
        request({ op: 'finish', id: inherited, pid: job.pid, result: { status: 124, errorCode: 'ETIMEDOUT' } })
          .catch(e => process.stderr.write(`orchestra resources: ${e.message}\n`));
      }, options.timeoutSeconds * 1000);
    });
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./job.mjs', import.meta.url))],
      { detached: true, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    let stop; let known = false; let finished = false;
    const cancel = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} };
    const cleanup = () => {
      finished = true; stop?.();
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(sig, cancel);
    };
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, cancel);
    child.on('message', message => {
      if (message.error) { cleanup(); reject(new Error(message.error)); return; }
      if (known) return; known = true;
      process.stderr.write(`orchestra resources: job ${message.id}\n`);
      stop = follow({ op: 'watch', id: message.id }, ({ job }) => {
        if (job?.state !== 'completed') return;
        cleanup(); resolve({ ...job.result, jobId: job.id, queueMs: (job.startedAt ?? job.endedAt) - job.submittedAt,
          executionMs: job.startedAt ? job.endedAt - job.startedAt : 0 });
      }, e => { cancel(); cleanup(); reject(e); });
    });
    child.once('error', e => { cleanup(); reject(e); });
    child.once('exit', code => { if (!known && !finished) { cleanup(); resolve({ status: code ?? 125 }); } });
    child.send(options);
  });
}
