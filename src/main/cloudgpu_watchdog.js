/**
 * cloudgpu_watchdog.js: deletes the rented GPU when the app cannot.
 *
 * Runs as a separate process while a cloud GPU is rented. It deletes the machine when the time
 * limit passes or when the app has been gone for 90 s, and exits once the app's state file no
 * longer names this machine (a normal stop).
 * argv: <instanceId> <deadlineMs> <appPid> <stateFile>; the key arrives in env ACRE_VAST_KEY.
 */
const fs = require('fs');
const [,, idArg, deadlineArg, pidArg, stateFile] = process.argv;
const id = Number(idArg);
const KEY = process.env.ACRE_VAST_KEY || '';
delete process.env.ACRE_VAST_KEY;
const API = process.env.ACRE_VAST_API || 'https://console.vast.ai';
const POLL = Number(process.env.ACRE_WATCHDOG_POLL_MS || 20000);
const GRACE = Number(process.env.ACRE_WATCHDOG_GRACE_MS || 90000);
let deadline = Number(deadlineArg);
let goneSince = 0;

function alive(pid) { try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function readState() { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; } }
async function destroy(why) {
  for (let i = 0; i < 8; i++) {
    try {
      const r = await fetch(`${API}/api/v0/instances/${id}/`, { method: 'DELETE', headers: { Authorization: `Bearer ${KEY}` } });
      if (r.ok || r.status === 404) break;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 10000));
  }
  try {
    const s = readState();
    if (s && s.instanceId === id) { s.phase = 'stopped'; s.lastReason = 'watchdog: ' + why; delete s.instanceId; fs.writeFileSync(stateFile, JSON.stringify(s, null, 2)); }
  } catch { /* best effort */ }
  process.exit(0);
}
async function loop() {
  for (;;) {
    const s = readState();
    if (!s || s.instanceId !== id || ['stopped', 'idle'].includes(s.phase)) process.exit(0);
    if (Number(s.deadline) > 0) deadline = Number(s.deadline); // the app can extend the limit
    if (Date.now() >= deadline) return destroy('time limit');
    if (!alive(pidArg)) { goneSince = goneSince || Date.now(); if (Date.now() - goneSince > GRACE) return destroy('app closed or crashed'); }
    else goneSince = 0;
    await new Promise((r) => setTimeout(r, POLL));
  }
}
if (!id || !KEY || !stateFile) process.exit(2);
loop();
