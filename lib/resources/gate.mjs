import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// Keep the existing synchronous landing API. fd 3 carries only the structured result;
// gate stdout/stderr still stream straight into the landing log.
export function runGate(command, { cwd, env, project, resources = {}, timeoutSeconds = 0 }) {
  const options = { command: ['/bin/sh', '-c', command], project, resources, priority: 'integration', waitSeconds: 1800, timeoutSeconds };
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./bridge.mjs', import.meta.url)), JSON.stringify(options)],
    { cwd, env, stdio: ['ignore', 'inherit', 'inherit', 'pipe'], encoding: 'utf8' });
  if (child.error) return child;
  try {
    const result = JSON.parse(child.output[3]);
    return { ...result, error: result.errorCode ? { code: result.errorCode } : undefined };
  } catch { return { status: child.status || 125, signal: child.signal, error: { code: 'RESOURCE_SERVICE' } }; }
}
