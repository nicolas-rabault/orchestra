// Pure admission: no timing assertions, subprocesses or filesystem access.
export function demand(raw, limits, priority = 'worker') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('resources must be an object');
  const result = { cpu: priority === 'integration' ? limits.cpu : 1, memoryMiB: 512, browser: 0, diskMiB: 256, ...raw };
  for (const [key, value] of Object.entries(result)) {
    if (!Object.hasOwn(limits, key) || !Number.isSafeInteger(value) || value < 0
      || (key !== 'diskMiB' && value > limits[key]))
      throw new Error(`invalid or oversized resource request: ${key}=${value}`);
  }
  return result;
}

export function admit(jobs, limits, freeDisk, now) {
  const remaining = { ...limits }; const disk = { ...freeDisk };
  const take = (j) => {
    for (const key of ['cpu', 'memoryMiB', 'browser']) remaining[key] -= j.resources[key];
    disk[j.volume] -= j.resources.diskMiB;
  };
  jobs.filter(j => ['running', 'finishing'].includes(j.state)).forEach(take);
  const rank = j => now - j.submittedAt >= 60000 ? 0 : j.priority === 'integration' ? 1 : 2;
  const queue = jobs.filter(j => j.state === 'queued')
    .sort((a, b) => rank(a) - rank(b) || a.submittedAt - b.submittedAt || (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id));
  const blocked = new Set(); const selected = [];
  for (const j of queue) {
    const needed = ['cpu', 'memoryMiB', 'browser'].filter(k => j.resources[k] > 0);
    const fits = needed.every(k => !blocked.has(k) && remaining[k] >= j.resources[k])
      && disk[j.volume] - j.resources.diskMiB >= limits.diskMiB;
    if (fits) { selected.push(j.id); take(j); }
    else needed.forEach(k => blocked.add(k));
  }
  return selected;
}
