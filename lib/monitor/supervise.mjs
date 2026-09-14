// One cheap sweep per minute, independent of browser requests. Run checks in bounded child
// processes so an unavailable queue cannot block the monitor's answer channel.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CHECK_MS } from '../register/events.mjs';
const execute = promisify(execFile);
const BIN = fileURLToPath(new URL('../../bin/orchestra', import.meta.url));

export async function sweep(projects, { run = execute, report = message => process.stderr.write(`${message}\n`) } = {}) {
  for (const project of projects) {
    try {
      const result = await run(process.execPath, [BIN, 'events', 'check'], { cwd: project.root, timeout: 15_000, maxBuffer: 64 * 1024 });
      if (result.stdout.trim() === 'unavailable') report(`orchestra events: ${project.name}: delivery unavailable; pending events retained — check conductor.eventTransport and native heartbeat`);
    } catch (e) { report(`orchestra events: ${project.name}: ${e.message}`); }
  }
}

export function supervise(projects, { run, report, period = CHECK_MS } = {}) {
  let stopped = false;
  let timer;
  const round = async () => {
    try { await sweep(projects(), { run, report }); }
    catch (e) { (report ?? console.error)(`orchestra events: ${e.message}`); }
    // Schedule after completion: slow checks never overlap the next sweep.
    if (!stopped) { timer = setTimeout(round, period); timer.unref(); }
  };
  void round();
  return () => { stopped = true; clearTimeout(timer); };
}
