// Persist before attempting delivery. The monitor retries the same pending batch without a model.
import { readState } from './state.mjs';
import { recordEvent, flushEvents } from './events.mjs';

export function notifyConductor(root, event, options = {}) {
  let conductor;
  try { conductor = readState(root)?.conductor; } catch { return 'unavailable'; }
  if (conductor?.runtime !== 'codex') return 'watch';
  try {
    recordEvent(root, event, options);
    return flushEvents(root, options);
  } catch { return 'unavailable'; }
}
