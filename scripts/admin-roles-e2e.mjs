// End-to-end test of admin roles: who may change roles, disable or delete accounts, open the
// federation page, and the first super admin from BOOTSTRAP_SUPER_ADMIN_NRP. Starts one real
// VCOMM server and drives it over HTTP + WebSocket.
//
//   E2E_DB=postgresql://postgres:secret@localhost:5432/roles_e2e node scripts/admin-roles-e2e.mjs
//
// The database must be empty with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Port: E2E_PORT_BASE+1 (default 5401). Server log: $TMPDIR/vcomm-admin-roles-e2e/server.log.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-admin-roles-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT = Number(process.env.E2E_PORT_BASE ?? 5400) + 1;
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

// ─── server ───
let proc = null;
async function start(extraEnv = {}) {
  const log = fs.openSync(path.join(LOGDIR, 'server.log'), 'a');
  proc = spawn(process.execPath, [path.join(WEB, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], {
    cwd: WEB,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      NODE_ENV: 'production', PORT: String(PORT), HOST: '127.0.0.1',
      DATABASE_URL: DB, SESSION_SECRET: 'roles-e2e', GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true', FEDERATION_SITE_CODE: 'T1', FEDERATION_SITE_NAME: 'Test 1',
      FEDERATION_PUBLIC_URL: BASE, FEDERATION_PEERS: '[]',
      BOOTSTRAP_SUPER_ADMIN_NRP: '',
      ...extraEnv,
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

// ─── helpers ───
async function api(token, method, url, body) {
  const headers = {};
  if (token) headers['X-Session-Token'] = token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}
async function sql(query, params = []) {
  const client = new pg.Client({ connectionString: DB });
  await client.connect();
  try { return (await client.query(query, params)).rows; } finally { await client.end(); }
}
const register = (nrp, callsign) =>
  api(null, 'POST', '/api/auth/register', { nrp, callsign, password: 'Passw0rd!', fullName: callsign, rank: 'SGT', branch: 'AD' });
async function login(nrp) {
  const res = await api(null, 'POST', '/api/auth/login', { nrp, password: 'Passw0rd!' });
  return { token: res.headers.get('x-session-token'), user: res.json, status: res.status };
}
const roleOf = async (nrp) => (await sql('SELECT role FROM users WHERE nrp = $1', [nrp]))[0]?.role;
const setRole = (actor, target, role) => api(actor.token, 'PUT', `/api/admin/users/${target.user.id}/role`, { role });
const setStatus = (actor, target, status) => api(actor.token, 'PUT', `/api/admin/users/${target.user.id}/status`, { status });

function openWs(acc) {
  const events = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  let closeCode = null;
  ws.addEventListener('message', (e) => events.push(JSON.parse(e.data)));
  ws.addEventListener('close', (e) => { closeCode = e.code; });
  const opened = new Promise((resolve) => ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'auth', payload: { userId: acc.user.id, sessionToken: acc.token, source: 'foreground' } }));
    resolve();
  }));
  return { opened, events, get closeCode() { return closeCode; }, close: () => ws.close() };
}

async function main() {
  // ── First start: no super admin yet, BOOTSTRAP not set ──
  check('server started', await start());
  for (const [nrp, callsign] of [['SA1', 'SUPER-1'], ['ADM1', 'ADMIN-1'], ['ADM2', 'ADMIN-2'], ['U1', 'USER-1'], ['U2', 'USER-2'], ['U3', 'USER-3']]) {
    await register(nrp, callsign);
  }
  await sql(`UPDATE users SET role = 'admin' WHERE nrp IN ('ADM1', 'ADM2')`);
  check('no super admin before bootstrap', (await roleOf('SA1')) === 'user');

  // ── Bootstrap: restart with the NRP of the first super admin ──
  await stop();
  check('server restarted with BOOTSTRAP_SUPER_ADMIN_NRP', await start({ BOOTSTRAP_SUPER_ADMIN_NRP: 'SA1' }));
  check('bootstrap made SA1 super admin', await until(async () => (await roleOf('SA1')) === 'super_admin', 10000));
  const bootLog = await sql(`SELECT admin_id FROM admin_logs WHERE action = 'BOOTSTRAP_SUPER_ADMIN'`);
  check('bootstrap is in the admin log, by the server', bootLog.length === 1 && bootLog[0].admin_id === 'system');

  // A second bootstrap name does nothing once a super admin exists
  await stop();
  check('server restarted with another BOOTSTRAP name', await start({ BOOTSTRAP_SUPER_ADMIN_NRP: 'U3' }));
  await sleep(1500);
  check('bootstrap does nothing when a super admin exists', (await roleOf('U3')) === 'user');

  const sa1 = await login('SA1');
  const adm1 = await login('ADM1');
  const adm2 = await login('ADM2');
  const u1 = await login('U1');
  const u2 = await login('U2');
  const u3 = await login('U3');
  check('everyone logged in', [sa1, adm1, adm2, u1, u2, u3].every((a) => a.status === 200 && a.token));

  // ── Roles: super admin only ──
  const byAdmin = await setRole(adm1, u1, 'admin');
  check('admin cannot change roles (403)', byAdmin.status === 403, JSON.stringify(byAdmin.json));
  check('admin cannot make itself super admin (403)', (await setRole(adm1, adm1, 'super_admin')).status === 403);
  check('user cannot change roles (403)', (await setRole(u1, u2, 'admin')).status === 403);

  const promoted = await setRole(sa1, u1, 'admin');
  check('super admin makes a user admin', promoted.status === 200 && promoted.json?.role === 'admin', JSON.stringify(promoted.json));
  check('role change answer has no password', promoted.json && !('password' in promoted.json));
  check('super admin cannot change its own role (400)', (await setRole(sa1, sa1, 'user')).status === 400);
  check('unknown role is refused (400)', (await setRole(sa1, u2, 'root')).status === 400);
  const roleLog = await sql(`SELECT old_data, new_data FROM admin_logs WHERE action = 'UPDATE_USER_ROLE' ORDER BY id DESC LIMIT 1`);
  check('role change is logged with old and new role',
    roleLog[0]?.old_data?.role === 'user' && roleLog[0]?.new_data?.role === 'admin', JSON.stringify(roleLog[0]));
  check('demote back to user', (await setRole(sa1, u1, 'user')).status === 200);

  // ── Accounts of admins: super admin only ──
  check('admin cannot disable another admin (403)', (await setStatus(adm1, adm2, 'disabled')).status === 403);
  check('admin cannot disable the super admin (403)', (await setStatus(adm1, sa1, 'disabled')).status === 403);
  check('admin cannot delete another admin (403)', (await api(adm1.token, 'DELETE', `/api/admin/users/${adm2.user.id}`)).status === 403);
  check('nobody can disable themselves (400)', (await setStatus(sa1, sa1, 'disabled')).status === 400);

  // ── Disabling a user logs them out everywhere ──
  const sock = openWs(u1);
  await sock.opened; await sleep(500);
  const disabled = await setStatus(adm1, u1, 'disabled');
  check('admin disables a user', disabled.status === 200 && disabled.json?.status === 'disabled', JSON.stringify(disabled.json));
  check('disabled user gets session_terminated', !!(await until(() =>
    sock.events.find((e) => e.type === 'session_terminated' && e.payload?.reason === 'account_disabled'), 5000, 100)));
  check('disabled user socket is closed', !!(await until(() => sock.closeCode !== null, 5000, 100)));
  check('disabled user old session is gone (401)', (await api(u1.token, 'GET', '/api/auth/user')).status === 401);
  const blocked = await login('U1');
  check('disabled user cannot log in (403)', blocked.status === 403 && blocked.user?.code === 'account_disabled', JSON.stringify(blocked.user));
  check('enable again', (await setStatus(adm1, u1, 'active')).status === 200);
  check('enabled user can log in again', (await login('U1')).status === 200);

  // ── Super admin manages admins, last super admin kept ──
  check('super admin promotes ADM2 to super admin', (await setRole(sa1, adm2, 'super_admin')).status === 200);
  const adm2Again = await login('ADM2');
  check('second super admin disables the first', (await setStatus(adm2Again, sa1, 'disabled')).status === 200);
  check('disabled super admin cannot log in', (await login('SA1')).status === 403);
  check('re-enable the first super admin', (await setStatus(adm2Again, sa1, 'active')).status === 200);

  // ── Federation page: super admin only ──
  check('admin cannot open federation (403)', (await api(adm1.token, 'GET', '/api/admin/federation')).status === 403);
  const saAgain = await login('SA1');
  check('super admin opens federation', (await api(saAgain.token, 'GET', '/api/admin/federation')).status === 200);

  // ── Live connection in the user list ──
  const sock3 = openWs(u3);
  await sock3.opened; await sleep(500);
  const list = await api(adm1.token, 'GET', '/api/admin/users');
  const row = (nrp) => list.json.find((u) => u.nrp === nrp);
  check('user list has no passwords', Array.isArray(list.json) && list.json.every((u) => !('password' in u)));
  check('connected user shows online', row('U3')?.status === 'online', JSON.stringify(row('U3')));
  check('logged-in user without a socket shows offline', row('U2')?.status === 'offline', JSON.stringify(row('U2')));
  sock3.close();

  // ── Delete ──
  check('admin deletes a user', (await api(adm1.token, 'DELETE', `/api/admin/users/${u2.user.id}`)).status === 200);
  check('deleted user session is gone (401)', (await api(u2.token, 'GET', '/api/auth/user')).status === 401);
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
