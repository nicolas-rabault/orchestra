import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { machineDir } from '../machine.mjs';
export const resourceDir = () => join(machineDir(), 'resources');
export function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 }); renameSync(tmp, path);
}
export function settings() {
  const raw = readJson(join(machineDir(), 'machine.json'), {}).resources ?? {};
  const out = { port: 4381, cpu: Math.max(1, Math.floor(availableParallelism() / 2)),
    memoryMiB: Math.max(512, Math.floor(totalmem() / 1048576 * 0.7)), browser: 1, diskMiB: 2048, ...raw };
  for (const [key, value] of Object.entries(out)) {
    if (!['port', 'cpu', 'memoryMiB', 'browser', 'diskMiB'].includes(key) || !Number.isSafeInteger(value)
      || value < (['port', 'cpu', 'memoryMiB'].includes(key) ? 1 : 0)
      || (key === 'port' && (value < 1024 || value > 65535))) throw new Error(`invalid machine resources.${key}`);
  }
  const { port, ...limits } = out; return { port, limits };
}
export function prepare() { mkdirSync(resourceDir(), { recursive: true, mode: 0o700 }); }
export function aliveGroup(pid) {
  try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export function send(socket, value) { if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`); }
export function messages(socket, handle) {
  let buffer = '';
  socket.on('data', data => {
    buffer += data;
    if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
    for (;;) {
      const end = buffer.indexOf('\n'); if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { handle(JSON.parse(line)); } catch (e) { send(socket, { error: e.message }); }
    }
  });
}
