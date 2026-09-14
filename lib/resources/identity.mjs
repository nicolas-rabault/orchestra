import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const identityEnv = () => ({ ...process.env, TZ: 'UTC', LC_ALL: 'C' });
// A persisted PID alone is not an identity across service restarts or OS reboots.
export function bootIdentity() {
  if (process.platform === 'linux') return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (process.platform === 'darwin') return execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { env: identityEnv(), encoding: 'utf8' }).trim();
  throw new Error('resource manager requires Linux or macOS process groups');
}
function parseOwners(text) {
  const owners = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) owners.set(Number(match[1]), `${match[2]}:${match[3]}`);
  }
  return owners;
}
export function ownerIdentity(pid) {
  try {
    return parseOwners(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart='],
      { env: identityEnv(), encoding: 'utf8' })).get(pid) ?? null;
  } catch (e) { if (e.status === 1) return null; throw e; }
}
export function ownerSnapshot() {
  return parseOwners(execFileSync('/bin/ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart='],
    { env: identityEnv(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
}
