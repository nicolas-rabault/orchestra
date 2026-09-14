import test from 'node:test';
import assert from 'node:assert/strict';
import { sweep, supervise } from '../lib/monitor/supervise.mjs';

test('checks each project without a model, and isolates a failed check', async () => {
  const calls = [], errors = [];
  await sweep([{ name: 'one', root: '/one' }, { name: 'two', root: '/two' }], {
    run: async (bin, args, opts) => {
      calls.push(opts.cwd);
      assert.equal(bin, process.execPath);
      assert.deepEqual(args.slice(1), ['events', 'check']);
      assert.equal(opts.timeout, 15_000);
      if (opts.cwd === '/one') throw new Error('broken');
      return { stdout: 'unavailable\n' };
    }, report: message => errors.push(message),
  });
  assert.deepEqual(calls, ['/one', '/two']);
  assert.equal(errors.length, 2);
});
test('a slow sweep never overlaps and stopping cancels subsequent checks', async () => {
  let calls = 0, release;
  const stop = supervise(() => [{ root: '/one' }], {
    period: 5,
    run: () => { calls++; return new Promise(resolve => { release = () => resolve({ stdout: 'quiet' }); }); },
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls, 1);
  stop(); release();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls, 1);
});
