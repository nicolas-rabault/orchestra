import { runResource } from '../resources/run.mjs';
import { request } from '../resources/client.mjs';
const usage = 'usage: orchestra resources status | run [--cpu=N --memory-mib=N --browser=N --disk-mib=N --priority=worker|integration --wait=SECONDS --timeout=SECONDS] -- command [args]';
export async function resourcesCommand({ cfg, args }) {
  if (!args.length || args[0] === '--help') { process.stdout.write(`${usage}\n`); return; }
  if (args[0] === 'status' && args.length === 1) {
    process.stdout.write(`${JSON.stringify(await request({ op: 'status' }), null, 2)}\n`); return;
  }
  const split = args.indexOf('--');
  if (args[0] !== 'run' || split < 1 || !args[split + 1])
    throw new Error(usage);
  const options = { command: args.slice(split + 1), resources: {}, priority: 'worker', waitSeconds: 1800, timeoutSeconds: 0, project: cfg?.root ?? process.cwd() };
  const keys = { cpu: 'cpu', 'memory-mib': 'memoryMiB', browser: 'browser', 'disk-mib': 'diskMiB' };
  for (const arg of args.slice(1, split)) {
    const match = /^--([^=]+)=(.+)$/.exec(arg); if (!match) throw new Error(`invalid resource option: ${arg}`);
    const [, key, raw] = match;
    if (keys[key]) options.resources[keys[key]] = Number(raw);
    else if (key === 'priority' && ['worker', 'integration'].includes(raw)) options.priority = raw;
    else if (['wait', 'timeout'].includes(key) && Number.isFinite(Number(raw)) && Number(raw) > 0)
      options[key === 'wait' ? 'waitSeconds' : 'timeoutSeconds'] = Number(raw);
    else throw new Error(`invalid resource option: ${arg}`);
  }
  const result = await runResource(options);
  process.exitCode = result.status ?? 125;
}
