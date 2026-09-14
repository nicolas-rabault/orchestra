import { writeFileSync } from 'node:fs';
import { runResource } from './run.mjs';
try {
  const result = await runResource(JSON.parse(process.argv[2]));
  writeFileSync(3, JSON.stringify(result)); process.exitCode = result.status ?? 125;
} catch (e) {
  process.stderr.write(`orchestra resources: ${e.message}\n`);
  writeFileSync(3, JSON.stringify({ status: 125, errorCode: 'RESOURCE_SERVICE' })); process.exitCode = 125;
}
