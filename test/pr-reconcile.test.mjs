import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../lib/roadmap/board.mjs';
import { reconcileTasks, computeReadySet } from '../lib/register/ready.mjs';
import { buildModel } from '../lib/monitor/model.mjs';
import { readPullStates } from '../lib/pr/state.mjs';

const review = { id: 'pr/PR91', key: 'pr/PR91', roadmap: 'pr', title: 'Review',
  branch: 'pr91-review', status: 'review', subjects: ['Old title (#91)'], deps: [],
  pending: [{ kind: 'merge', ask: 'Click Merge', options: ['Merged'] }] };
const next = { id: 'pr/PR92', key: 'pr/PR92', roadmap: 'pr', title: 'Next',
  branch: 'pr92-review', status: 'todo', subjects: [], deps: ['pr/PR91'] };
const git = { branches: ['pr91-review'], refs: new Set(['pr91-review']), mainSubjects: [] };

test('a GitHub merge releases dependents even with stale local main and a rewritten squash title', () => {
  const result = reconcileTasks([review, next], git, new Map([[91, 'MERGED'], [92, 'OPEN']]));
  assert.equal(result.tasks[0].status, 'landed');
  assert.deepEqual(result.tasks[0].pending, []);
  assert.deepEqual(computeReadySet(result.tasks, git).ready.map(t => t.id), ['pr/PR92']);
});

test('the monitor retires the merge question despite the register still saying review', () => {
  const board = reconcile({ tasks: [review, next], register: [review, next],
    git: { ...git, mainSubjects: new Set() }, pullStates: new Map([[91, 'MERGED'], [92, 'OPEN']]) });
  const model = buildModel({ board: { ...board, status: 'ok' }, register: [review, next],
    journal: { entries: [], skipped: 0 }, inbox: { entries: [], skipped: 0 }, servers: [],
    cfg: { id: 'fixture', worktrees: '.worktrees', mainBranch: 'main' } });
  const node = model.nodes.find(n => n.key === 'pr/PR91');
  assert.equal(node.status, 'landed');
  assert.deepEqual(node.pending, []);
  assert.equal(node.invoke.kind, 'none');
});

test('an open PR is not landed by an unrelated matching commit subject', () => {
  const result = reconcileTasks([review], { ...git, mainSubjects: review.subjects }, new Map([[91, 'OPEN']]));
  assert.equal(result.tasks[0].status, 'review');
});

test('a closed unmerged PR is dropped, while missing evidence preserves the review', () => {
  assert.equal(reconcileTasks([review], git, new Map([[91, 'CLOSED']])).tasks[0].status, 'dropped');
  assert.equal(reconcileTasks([review], { ...git, branches: [] }, new Map()).tasks[0].status, 'review');
});

test('PR state lookup resolves exact numbers in one bounded read, without a recent-PR limit', () => {
  const result = readPullStates('/fixture', [review, next], { run(command, args, options) {
    assert.equal(command, 'gh');
    assert.deepEqual(args.slice(0, 6), ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}']);
    assert.match(args.at(-1), /pr91:pullRequest\(number:91\)/);
    assert.match(args.at(-1), /pr92:pullRequest\(number:92\)/);
    assert.equal(options.cwd, '/fixture');
    assert.ok(options.timeout > 0 && options.timeout < 10000);
    return JSON.stringify({ data: { repository: { pr91: { state: 'MERGED' }, pr92: { state: 'OPEN' } } } });
  } });
  assert.equal(reconcileTasks([review], git, result.states).tasks[0].status, 'landed');
  assert.deepEqual(result.warnings, []);
});

test('unavailable or incomplete GitHub data warns and never requeues an existing review', () => {
  for (const run of [() => { throw new Error('timeout'); }, () => '{}',
    () => JSON.stringify({ errors: [{ message: 'unavailable' }] })]) {
    const result = readPullStates('/fixture', [review], { run });
    assert.equal(result.warnings.length, 1);
    assert.equal(reconcileTasks([review], { ...git, branches: [] }, result.states).tasks[0].status, 'review');
  }
});

test('ordinary tasks and terminal PR rows do not require GitHub', () => {
  const result = readPullStates('/fixture', [{ ...review, status: 'landed' }, { id: 'demo/D1' }], {
    run() { throw new Error('must not contact GitHub'); },
  });
  assert.deepEqual(result.warnings, []);
  assert.equal(result.states.size, 0);
});
