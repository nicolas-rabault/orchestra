import { acknowledgeEvents, pendingEvents, recoveryEvents, checkEvents } from '../register/events.mjs';
import { readState } from '../register/state.mjs';
import { inboxPath, readJsonl, unconsumed } from '../register/inbox.mjs';

export function eventsCommand({ cfg, args }) {
  const [action, ...ids] = args;
  if (action === 'ack' && ids.length) {
    const state = readState(cfg.root);
    const now = Date.now();
    const answers = unconsumed(readJsonl(inboxPath(cfg.root)).entries, state, now);
    const due = new Set(recoveryEvents(state, answers, now).map(event => event.key));
    if (pendingEvents(cfg.root).some(event => ids.includes(event.id) && due.has(event.recoveryKey)))
      throw new Error('recovery evidence is still overdue: refresh the worker or handle the answer/relay before acknowledging');
    acknowledgeEvents(cfg.root, ids);
    process.stdout.write(`acknowledged ${ids.length} event(s)\n`);
  } else if (action === 'list' && !ids.length) {
    process.stdout.write(`${JSON.stringify(pendingEvents(cfg.root))}\n`);
  } else if (action === 'check' && !ids.length) {
    process.stdout.write(`${checkEvents(cfg.root)}\n`);
  } else throw new Error('usage: orchestra events list | check | ack <id> [...]');
}
