import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
const moduleURL = new URL('../lib/resources/identity.mjs', import.meta.url).href;
test('process identity stays stable across project timezone environments', () => {
  const identity = TZ => execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { ownerIdentity } from ${JSON.stringify(moduleURL)}; console.log(ownerIdentity(${process.pid}));`],
    { env: { ...process.env, TZ }, encoding: 'utf8' }).trim();
  assert.equal(identity('UTC'), identity('America/Los_Angeles'));
});
