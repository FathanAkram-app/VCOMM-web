// End-to-end test of unread counts: in a group every member has their own count (one member
// opening the group does not clear it for the others), own messages never count, and opening a
// chat clears it for that member only. Starts one real VCOMM server.
//
//   E2E_DB=postgresql://postgres:secret@localhost:5432/unread_e2e node scripts/chat-unread-e2e.mjs
//
// The database must be empty with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Port: E2E_PORT_BASE+1 (default 5451). Server log: $TMPDIR/vcomm-chat-unread-e2e/server.log.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-chat-unread-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT = Number(process.env.E2E_PORT_BASE ?? 5450) + 1;
const DB = process.env.E2E_DB;
if (!DB) {
  console.error('Set E2E_DB');
  process.exit(1);
}
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(step);
  }
  return null;
}

let proc = null;
async function start() {
  const log = fs.openSync(path.join(LOGDIR, 'server.log'), 'a');
  proc = spawn(process.execPath, [path.join(WEB, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], {
    cwd: WEB,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      NODE_ENV: 'production', PORT: String(PORT), HOST: '127.0.0.1',
      DATABASE_URL: DB, SESSION_SECRET: 'unread-e2e', GOTIFY_URL: 'http://127.0.0.1:9',
    },
  });
  return until(async () => {
    try { return (await fetch(`${BASE}/api/public/branches`)).status < 500; } catch { return false; }
  }, 90000, 500);
}
async function stop() {
  if (!proc || proc.exitCode !== null) return;
  proc.kill();
  await until(() => proc.exitCode !== null || proc.signalCode !== null, 10000);
}

async function api(token, method, url, body) {
  const headers = {};
  if (token) headers['X-Session-Token'] = token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
async function account(nrp, callsign) {
  await api(null, 'POST', '/api/auth/register', { nrp, callsign, password: 'Passw0rd!', fullName: callsign, rank: 'SGT', branch: 'AD' });
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nrp, password: 'Passw0rd!' }),
  });
  return { token: res.headers.get('x-session-token'), user: await res.json() };
}
const unreadOf = async (acc, conversationId) =>
  (await api(acc.token, 'GET', '/api/conversations')).json?.find((c) => c.id === conversationId)?.unreadCount;
const send = (acc, conversationId, content) => api(acc.token, 'POST', '/api/messages', { conversationId, content });
const open = (acc, conversationId) => api(acc.token, 'POST', `/api/conversations/${conversationId}/mark-read`);

async function main() {
  check('server started', await start());
  const a = await account('UA', 'ALFA');
  const b = await account('UB', 'BRAVO');
  const c = await account('UC', 'CHARLIE');
  check('accounts logged in', a.token && b.token && c.token);

  // ── Group: each member has their own count ──
  const group = (await api(a.token, 'POST', '/api/conversations', { name: 'Regu Uji', isGroup: true, memberIds: [b.user.id, c.user.id] })).json;
  check('group created', !!group?.id, JSON.stringify(group));
  for (let i = 1; i <= 3; i++) await send(a, group.id, `Pesan grup ${i}`);
  check('sender has 0 unread in the group', (await unreadOf(a, group.id)) === 0);
  check('BRAVO has 3 unread in the group', (await unreadOf(b, group.id)) === 3);
  check('CHARLIE has 3 unread in the group', (await unreadOf(c, group.id)) === 3);

  await open(b, group.id);
  check('BRAVO opens the group: 0 for BRAVO', (await unreadOf(b, group.id)) === 0);
  check('CHARLIE still has 3 (not cleared by BRAVO)', (await unreadOf(c, group.id)) === 3, String(await unreadOf(c, group.id)));

  await send(a, group.id, 'Pesan grup 4');
  check('a new message: BRAVO 1', (await unreadOf(b, group.id)) === 1);
  check('a new message: CHARLIE 4', (await unreadOf(c, group.id)) === 4);

  await send(b, group.id, 'Balasan BRAVO');
  check('BRAVO replying does not count for BRAVO', (await unreadOf(b, group.id)) === 1);
  check('BRAVO reply counts for ALFA', (await unreadOf(a, group.id)) === 1);
  check('BRAVO reply counts for CHARLIE (5)', (await unreadOf(c, group.id)) === 5);

  await open(c, group.id);
  check('CHARLIE opens the group: 0', (await unreadOf(c, group.id)) === 0);
  check('BRAVO keeps its own count (1)', (await unreadOf(b, group.id)) === 1);

  // ── Direct chat ──
  const dm = (await api(a.token, 'POST', '/api/direct-chats', { otherUserId: c.user.id })).json;
  check('direct chat created', !!dm?.id);
  await send(a, dm.id, 'Halo CHARLIE');
  await send(a, dm.id, 'Ada waktu?');
  check('CHARLIE has 2 unread in the direct chat', (await unreadOf(c, dm.id)) === 2);
  await open(c, dm.id);
  check('CHARLIE opens it: 0', (await unreadOf(c, dm.id)) === 0);
  const history = (await api(a.token, 'GET', `/api/conversations/${dm.id}/messages`)).json;
  const list = Array.isArray(history) ? history : history?.messages ?? [];
  check('ALFA sees the direct messages read (✓✓ biru stays)', list.length >= 2 && list.filter((m) => m.senderId === a.user.id).every((m) => m.isRead === true));

  // ── Order: newest message first ──
  await sleep(1100);
  await send(b, group.id, 'Paling baru di grup');
  const convs = (await api(c.token, 'GET', '/api/conversations')).json;
  const sorted = [...convs].sort((x, y) => new Date(y.lastMessageTime ?? 0) - new Date(x.lastMessageTime ?? 0));
  check('the group with the newest message comes first when sorted by time', sorted[0]?.id === group.id, JSON.stringify(sorted.map((s) => [s.id, s.lastMessageTime])));
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  check('test run completed without exceptions', false, error.stack);
} finally {
  await stop();
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed || passed !== results.length ? 1 : 0);
