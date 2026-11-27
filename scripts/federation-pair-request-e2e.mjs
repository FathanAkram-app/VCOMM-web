// End-to-end test of "Minta hubungan": a site asks another to connect, the other site's super
// admins are notified, approve, and get a 5-character code that only works for the site that asked;
// the asking site pairs with it and sees the link come up and the personnel list synced.
//
//   E2E_DB_S1=postgresql://postgres:secret@localhost:5432/req_s1 \
//   E2E_DB_S2=postgresql://postgres:secret@localhost:5432/req_s2 \
//   E2E_DB_S3=postgresql://postgres:secret@localhost:5432/req_s3 \
//   node scripts/federation-pair-request-e2e.mjs
//
// The databases must be empty with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Ports: E2E_PORT_BASE+1..+3 for the sites, +9 for a stand-in registry (default 5701..). Logs: $TMPDIR/vcomm-pair-request-e2e/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-pair-request-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 5700);
const REGISTRY_PORT = PORT_BASE + 9;
const SITES = {
  S1: { port: PORT_BASE + 1, db: process.env.E2E_DB_S1 },
  S2: { port: PORT_BASE + 2, db: process.env.E2E_DB_S2 },
  S3: { port: PORT_BASE + 3, db: process.env.E2E_DB_S3 },
};
if (Object.values(SITES).some((s) => !s.db)) {
  console.error('Set E2E_DB_S1, E2E_DB_S2 and E2E_DB_S3');
  process.exit(1);
}
const base = (site) => `http://127.0.0.1:${SITES[site].port}`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000, step = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(step);
  }
  return null;
}

// Stand-in registry: S1 and S2 listed, S3 not
const registryServer = http.createServer((req, res) => {
  if (req.url !== '/api/v1/apps/chat') { res.writeHead(404).end(); return; }
  const sites = ['S1', 'S2'].map((site) => ({ siteCode: site, siteName: `Site ${site}`, ip: '127.0.0.1', port: SITES[site].port, note: null }));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'success', data: { appKey: 'chat', sites } }));
});

const procs = {};
function startSite(site) {
  const cfg = SITES[site];
  const log = fs.openSync(path.join(LOGDIR, `${site.toLowerCase()}.log`), 'a');
  procs[site] = spawn(process.execPath, [path.join(WEB, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], {
    cwd: WEB,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      NODE_ENV: 'production', PORT: String(cfg.port), HOST: '127.0.0.1',
      DATABASE_URL: cfg.db, SESSION_SECRET: `pair-request-e2e-${site}`, GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true', FEDERATION_SITE_CODE: site, FEDERATION_SITE_NAME: `Site ${site}`,
      FEDERATION_PUBLIC_URL: base(site), FEDERATION_PEERS: '[]',
      FEDERATION_HEARTBEAT_MS: '1000', FEDERATION_FAILURES_BEFORE_DISCONNECT: '3',
      FEDERATION_REGISTRY_URL: `http://127.0.0.1:${REGISTRY_PORT}/api/v1`,
      FEDERATION_REGISTRY_SYNC_MS: '1500',
      BOOTSTRAP_SUPER_ADMIN_NRP: `ADM-${site}`,
    },
  });
  return until(async () => {
    try { return (await fetch(`${base(site)}/api/public/branches`)).status < 500; } catch { return false; }
  }, 90000, 500);
}
async function stopSite(site) {
  const proc = procs[site];
  if (!proc || proc.exitCode !== null) return;
  proc.kill();
  await until(() => proc.exitCode !== null || proc.signalCode !== null, 10000);
}

async function api(site, token, method, url, body) {
  const headers = {};
  if (token) headers['X-Session-Token'] = token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base(site)}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
async function sql(site, query, params = []) {
  const client = new pg.Client({ connectionString: SITES[site].db });
  await client.connect();
  try { return (await client.query(query, params)).rows; } finally { await client.end(); }
}
async function register(site, nrp, callsign) {
  await api(site, null, 'POST', '/api/auth/register', { nrp, callsign, password: 'Passw0rd!', fullName: callsign, rank: 'SGT', branch: 'AD' });
}
async function login(site, nrp) {
  const res = await fetch(`${base(site)}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nrp, password: 'Passw0rd!' }),
  });
  const json = await res.json().catch(() => null);
  return { site, token: res.headers.get('x-session-token'), user: json };
}
function openWs(acc) {
  const events = [];
  const ws = new WebSocket(`ws://127.0.0.1:${SITES[acc.site].port}/ws`);
  ws.addEventListener('message', (e) => events.push(JSON.parse(e.data)));
  const opened = new Promise((resolve) => ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'auth', payload: { userId: acc.user.id, sessionToken: acc.token, source: 'foreground' } }));
    resolve();
  }));
  return { opened, events, close: () => ws.close() };
}
const overview = async (admin) => (await api(admin.site, admin.token, 'GET', '/api/admin/federation')).json;
const incomingOf = async (admin, site) => (await overview(admin))?.requests?.incoming?.find((r) => r.siteCode === site);
const outgoingOf = async (admin, site) => (await overview(admin))?.requests?.outgoing?.find((r) => r.siteCode === site);
const peerOf = async (admin, site) => (await overview(admin))?.peers?.find((p) => p.siteCode === site && p.source !== 'relay');
const connectWith = (admin, baseUrl, code) => api(admin.site, admin.token, 'POST', '/api/admin/federation/peers', { baseUrl, code });

async function main() {
  await new Promise((resolve) => registryServer.listen(REGISTRY_PORT, '127.0.0.1', resolve));
  for (const site of Object.keys(SITES)) {
    await sql(site, 'TRUNCATE federation_peers, federation_outbox');
  }
  for (const site of Object.keys(SITES)) check(`${site} started`, await startSite(site));
  for (const site of Object.keys(SITES)) {
    await register(site, `ADM-${site}`, `ADMIN-${site}`);
    for (let i = 1; i <= 3; i++) await register(site, `P${i}-${site}`, `PERSONEL-${i}-${site}`);
  }
  await register('S2', 'ADMIN-BIASA', 'ADMIN-BIASA');
  await sql('S2', `UPDATE users SET role = 'admin' WHERE nrp = 'ADMIN-BIASA'`);
  for (const site of Object.keys(SITES)) { await stopSite(site); await startSite(site); }
  const admin = {};
  for (const site of Object.keys(SITES)) admin[site] = await login(site, `ADM-${site}`);
  const plainAdmin = await login('S2', 'ADMIN-BIASA');
  check('admins logged in', Object.values(admin).every((a) => a.token) && plainAdmin.token);
  await until(async () => (await overview(admin.S1))?.registry?.syncedAt);
  await until(async () => (await overview(admin.S2))?.registry?.syncedAt);

  // S2's super admin is watching
  const s2Socket = openWs(admin.S2);
  await s2Socket.opened;
  await sleep(500);

  // ── S1 asks S2 (picked from the registry list) ──
  const asked = await api('S1', admin.S1.token, 'POST', '/api/admin/federation/requests', { siteCode: 'S2' });
  check('S1 asks S2 to connect', asked.status === 201 && asked.json.status === 'waiting' && asked.json.siteCode === 'S2', JSON.stringify(asked.json));
  const notice = await until(() => s2Socket.events.find((e) => e.type === 'federation_pair_request'), 5000, 100);
  check('S2 super admin is notified', notice?.payload?.siteCode === 'S1', JSON.stringify(notice));
  check('notice says the address matches the registry', notice?.payload?.registryMatch === 'match');
  check('S2 shows 1 request waiting', (await api('S2', admin.S2.token, 'GET', '/api/admin/federation/requests/pending-count')).json?.incoming === 1);
  check('a plain admin of S2 cannot see requests (403)', (await api('S2', plainAdmin.token, 'GET', '/api/admin/federation/requests/pending-count')).status === 403);
  const firstIncoming = await incomingOf(admin.S2, 'S1');
  check('S2 lists the request as pending, without a code', firstIncoming?.status === 'pending' && firstIncoming.code === null);
  check('S1 lists its request as waiting', (await outgoingOf(admin.S1, 'S2'))?.status === 'waiting');

  // Asking again replaces the open request instead of piling up
  await api('S1', admin.S1.token, 'POST', '/api/admin/federation/requests', { siteCode: 'S2' });
  const incomingNow = (await overview(admin.S2))?.requests?.incoming?.filter((r) => r.siteCode === 'S1' && r.status === 'pending');
  check('asking again keeps one request per site', incomingNow?.length === 1);
  const request = incomingNow?.[0];

  // ── S2 approves: a 5-character code bound to S1 ──
  const approved = await api('S2', admin.S2.token, 'POST', `/api/admin/federation/requests/${request.id}/approve`);
  check('S2 approves and gets a 5-character code', approved.status === 200 && /^[A-HJ-NP-Z2-9]{5}$/.test(approved.json?.code ?? ''), JSON.stringify(approved.json));
  const code = approved.json.code;
  check('S1 sees the request approved', !!(await until(async () => (await outgoingOf(admin.S1, 'S2'))?.status === 'approved', 15000)));

  // The code only works for S1
  const stolen = await connectWith(admin.S3, base('S2'), code);
  check('the code does not work for another site (S3)', stolen.status === 401 && stolen.json.reason === 'bad_code', JSON.stringify(stolen.json));

  // Typed wrong too often: the code stops working, S2 can approve again
  for (let i = 0; i < 5; i++) await connectWith(admin.S1, base('S2'), code === 'ZZZZZ' ? 'YYYYY' : 'ZZZZZ');
  const locked = await incomingOf(admin.S2, 'S1');
  check('after 5 wrong codes the code no longer works', locked?.status === 'pending' && locked.codeLocked === true, JSON.stringify(locked));
  const lockedUse = await connectWith(admin.S1, base('S2'), code);
  check('the old code is refused', lockedUse.status === 401);

  const again = await api('S2', admin.S2.token, 'POST', `/api/admin/federation/requests/${request.id}/approve`);
  check('S2 approves again: a new code', again.status === 200 && again.json.code && again.json.code !== code);
  await until(async () => (await outgoingOf(admin.S1, 'S2'))?.status === 'approved', 15000);

  // ── S1 connects with the code, typed loosely (lower case, spaces) ──
  const typed = ` ${again.json.code.toLowerCase().split('').join(' ')} `;
  const paired = await connectWith(admin.S1, base('S2'), typed);
  check('S1 connects with the code', paired.status === 201 && paired.json.siteCode === 'S2', JSON.stringify(paired.json));
  check('S1 link to S2 comes up', !!(await until(async () => (await peerOf(admin.S1, 'S2'))?.linkStatus === 'connected')));
  check('S2 link to S1 comes up (both ways)', !!(await until(async () => (await peerOf(admin.S2, 'S1'))?.linkStatus === 'connected')));
  const synced = await until(async () => {
    const peer = await peerOf(admin.S1, 'S2');
    return peer?.directorySyncedAt ? peer : null;
  });
  check('S1 shows the personnel of S2 synced, with a count', !!synced && synced.personnelCount >= 3, JSON.stringify(synced));
  check('S2 marks the request as done', (await incomingOf(admin.S2, 'S1'))?.status === 'paired');
  check('S1 marks its request as done', (await outgoingOf(admin.S1, 'S2'))?.status === 'paired');
  check('S2 has no request waiting any more', (await api('S2', admin.S2.token, 'GET', '/api/admin/federation/requests/pending-count')).json?.incoming === 0);

  const twice = await api('S1', admin.S1.token, 'POST', '/api/admin/federation/requests', { siteCode: 'S2' });
  check('asking a site already connected is refused', twice.status === 409, JSON.stringify(twice.json));

  // ── A site outside the registry asks by address; S2 declines ──
  const fromS3 = await api('S3', admin.S3.token, 'POST', '/api/admin/federation/requests', { baseUrl: base('S2') });
  check('S3 asks S2 by address', fromS3.status === 201, JSON.stringify(fromS3.json));
  const s3Request = await until(async () => incomingOf(admin.S2, 'S3'));
  check('S2 sees S3 is not in its registry', s3Request?.registryMatch === 'not_listed');
  const declined = await api('S2', admin.S2.token, 'POST', `/api/admin/federation/requests/${s3Request.id}/decline`);
  check('S2 declines', declined.status === 200);
  check('S3 sees the request declined', !!(await until(async () => (await outgoingOf(admin.S3, 'S2'))?.status === 'declined', 15000)));

  // ── Asking a site that is not there ──
  const nowhere = await api('S1', admin.S1.token, 'POST', '/api/admin/federation/requests', { baseUrl: `http://127.0.0.1:${PORT_BASE + 8}` });
  check('asking an address with no server: unreachable', nowhere.status === 502 && nowhere.json.reason === 'unreachable', JSON.stringify(nowhere.json));

  s2Socket.close();
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  check('test run completed without exceptions', false, error.stack);
} finally {
  for (const site of Object.keys(SITES)) await stopSite(site);
  registryServer.close();
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed || passed !== results.length ? 1 : 0);
