import net from 'node:net';
import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resourceDir, readJson, prepare, messages, send } from './common.mjs';
let lastStart = 0;
function startBroker() {
  if (Date.now() - lastStart < 1000) return;
  lastStart = Date.now(); prepare();
  const fd = openSync(join(resourceDir(), 'broker.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./broker.mjs', import.meta.url))],
      { detached: true, stdio: ['ignore', fd, fd], env: process.env });
    child.on('error', () => {}); child.unref();
  } finally { closeSync(fd); }
}
// Retry only transport setup. A server refusal is an answer, not a reason to resubmit.
export async function connect(message, onMessage) {
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      const registry = readJson(join(resourceDir(), 'server.json'), null);
      if (!registry) throw new Error('resource service not started');
      return await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port: registry.port });
        let received = false;
        const timer = setTimeout(() => socket.destroy(new Error('resource service did not respond')), 1500);
        socket.on('error', e => { if (!received) reject(e); });
        socket.on('close', () => { clearTimeout(timer); if (!received) reject(new Error('resource connection closed')); });
        messages(socket, response => {
          if (!received) {
            clearTimeout(timer); received = true;
            if (response.error) { socket.destroy(); reject(Object.assign(new Error(response.error), { refused: true })); return; }
            resolve(socket);
          }
          onMessage(response, socket);
        });
        socket.on('connect', () => send(socket, { ...message, token: registry.token }));
      });
    } catch (e) {
      if (e.refused || Date.now() >= deadline) throw e;
      startBroker(); await new Promise(r => setTimeout(r, 100));
    }
  }
}
export async function request(message) {
  return new Promise((resolve, reject) => {
    connect(message, (response, socket) => { socket.end(); resolve(response); }).catch(reject);
  });
}
export function follow(message, onMessage, onError) {
  let stopped = false; let current;
  const open = async () => {
    try {
      current = await connect(message, (response, socket) => {
        if (stopped) { socket.destroy(); return; }
        onMessage(response);
      });
      if (stopped) current.destroy();
      else current.once('close', () => { if (!stopped) setTimeout(open, 100); });
    } catch (e) { if (!stopped) onError(e); }
  };
  open();
  return () => { stopped = true; current?.destroy(); };
}
