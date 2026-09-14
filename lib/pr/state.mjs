import { execFileSync } from 'node:child_process';

// Only the standing review roadmap: ordinary implementation tasks still derive from git.
export const reviewNumber = (task) => {
  const match = /^pr\/PR([1-9]\d*)$/.exec(task.key ?? task.id ?? '');
  return match ? Number(match[1]) : null;
};

export function reviewStatus(task, states) {
  const number = reviewNumber(task);
  if (!number) return null;
  if (task.status === 'landed' || task.status === 'dropped') return task.status;
  const state = states.get(number);
  if (state === 'MERGED') return 'landed';
  if (state === 'CLOSED') return 'dropped';
  // Neither missing refs nor matching titles prove that an open/unreadable PR has ended.
  return task.status ?? 'todo';
}

export function readPullStates(root, tasks, { run = execFileSync } = {}) {
  const numbers = [...new Set(tasks.filter(t => !['landed', 'dropped'].includes(t.status))
    .map(reviewNumber).filter(Boolean))];
  const states = new Map();
  if (!numbers.length) return { states, warnings: [] };
  try {
    const fields = numbers.map(n => `pr${n}:pullRequest(number:${n}){state}`).join(' ');
    const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`;
    const raw = run('gh', ['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `query=${query}`],
      { cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
    const result = JSON.parse(raw);
    if (result.errors?.length) throw new Error(result.errors.map(e => e.message).join('; '));
    for (const n of numbers) {
      const state = result.data?.repository?.[`pr${n}`]?.state;
      if (!['OPEN', 'MERGED', 'CLOSED'].includes(state)) throw new Error(`no state for PR #${n}`);
      states.set(n, state);
    }
    return { states, warnings: [] };
  } catch (e) {
    return { states: new Map(), warnings: [`PR state unavailable: ${e.message.split('\n')[0]}`] };
  }
}
