// End-to-end test of the master IP registry as the list of sites in Admin -> Federasi: three real
// VCOMM servers and a stand-in registry (GET /api/v1/apps/chat). The list shows every site,
// "Tes koneksi" tells a live site from a dead one or the wrong server, "Hubungkan" pairs with a code
// from the other site's admin (both ways), "Lepas" unpairs both sides, and the saved list is shown
// while the registry is down.
//
//   E2E_DB_S1=postgresql://postgres:secret@localhost:5432/reg_s1 \
//   E2E_DB_S2=postgresql://postgres:secret@localhost:5432/reg_s2 \
//   E2E_DB_S3=postgresql://postgres:secret@localhost:5432/reg_s3 \
//   node scripts/federation-registry-e2e.mjs
//
// The databases must be empty with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Ports: E2E_PORT_BASE+1..+3 for the sites, +9 for the registry (default 5501..). Logs: $TMPDIR/vcomm-registry-e2e/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-registry-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 5500);
const REGISTRY_PORT = PORT_BASE + 9;
const DEAD_PORT = PORT_BASE + 8; // nothing listens there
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

// ─── stand-in registry ───
let registryUp = true;
const registryServer = http.createServer((req, res) => {
  if (!registryUp) { req.socket.destroy(); return; }
  if (req.url !== '/api/v1/apps/chat') { res.writeHead(404).end(); return; }
  const sites = Object.keys(SITES).map((site) => ({ siteCode: site, siteName: `Site ${site}`, ip: '127.0.0.1', port: SITES[site].port, note: null }));
  sites.push({ siteCode: 'S9', siteName: 'Site mati', ip: '127.0.0.1', port: DEAD_PORT, note: null });
  // Registry says S4, but the server at that address is S3 (wrong site code configured)
  sites.push({ siteCode: 'S4', siteName: 'Site 4', ip: '127.0.0.1', port: SITES.S3.port, note: null });
  // Placeholder entries like the real registry has: must be skipped
  sites.push({ siteCode: 'SITE-40', siteName: 'POS Garuda', ip: '0.0.0.0', port: 5000, note: null });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'success', data: { appKey: 'chat', sites } }));
});

// ─── servers ───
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
      DATABASE_URL: cfg.db, SESSION_SECRET: `registry-e2e-${site}`, GOTIFY_URL: 'http://127.0.0.1:9',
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

// ─── helpers ───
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
async function login(site, nrp) {
  const res = await fetch(`${base(site)}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nrp, password: 'Passw0rd!' }),
  });
  return { site, token: res.headers.get('x-session-token') };
}
async function register(site, nrp, callsign) {
  await api(site, null, 'POST', '/api/auth/register', { nrp, callsign, password: 'Passw0rd!', fullName: callsign, rank: 'SGT', branch: 'AD' });
}
const overview = async (admin) => (await api(admin.site, admin.token, 'GET', '/api/admin/federation')).json;
const peerOf = async (admin, site) => (await overview(admin))?.peers?.find((p) => p.siteCode === site && p.source !== 'relay');
const testSite = (admin, site) => api(admin.site, admin.token, 'POST', `/api/admin/federation/registry/${site}/test`);

async function main() {
  await new Promise((resolve) => registryServer.listen(REGISTRY_PORT, '127.0.0.1', resolve));
  for (const site of Object.keys(SITES)) {
    await sql(site, 'TRUNCATE federation_peers, federation_outbox');
    await sql(site, 'DELETE FROM federation_registry_cache');
  }

  console.log('Starting S1, S2, S3 ...');
  for (const site of Object.keys(SITES)) check(`${site} started`, await startSite(site));

  // Super admins (BOOTSTRAP_SUPER_ADMIN_NRP applies on the next start) and a plain admin on S1
  for (const site of Object.keys(SITES)) {
    await register(site, `ADM-${site}`, `ADMIN-${site}`);
    await register(site, `P-${site}`, `PERSONEL-${site}`);
  }
  await register('S1', 'ADMIN-BIASA', 'ADMIN-BIASA');
  await sql('S1', `UPDATE users SET role = 'admin' WHERE nrp = 'ADMIN-BIASA'`);
  for (const site of Object.keys(SITES)) { await stopSite(site); await startSite(site); }
  const admin = {};
  for (const site of Object.keys(SITES)) admin[site] = await login(site, `ADM-${site}`);
  const plainAdmin = await login('S1', 'ADMIN-BIASA');
  check('super admins logged in', Object.values(admin).every((a) => a.token) && plainAdmin.token);

  // ── The list ──
  const view = await until(async () => {
    const o = await overview(admin.S1);
    return o?.registry?.syncedAt ? o : null;
  });
  const codes = view?.registry?.sites?.map((s) => s.siteCode) ?? [];
  check('registry list read', !!view, JSON.stringify(view?.registry));
  check('every listed site is shown', ['S1', 'S2', 'S3', 'S4', 'S9'].every((c) => codes.includes(c)), codes.join(','));
  check('placeholder 0.0.0.0 entry skipped', !codes.includes('SITE-40') && view?.registry?.skipped >= 1);
  check('this server is marked', view?.registry?.sites?.find((s) => s.siteCode === 'S1')?.self === true);
  check('nothing connects by itself', (view?.peers ?? []).length === 0, JSON.stringify(view?.peers));
  check('no registry key is exposed any more', view?.self && !('registryKey' in view.self));

  // ── Test ──
  const ok = await testSite(admin.S1, 'S2');
  check('test a live site: ok', ok.status === 200 && ok.json.ok === true && ok.json.siteCode === 'S2' && typeof ok.json.latencyMs === 'number', JSON.stringify(ok.json));
  const dead = await testSite(admin.S1, 'S9');
  check('test a dead address: unreachable', dead.status === 200 && dead.json.ok === false && dead.json.reason === 'unreachable', JSON.stringify(dead.json));
  const wrong = await testSite(admin.S1, 'S4');
  check('test an address that runs another site: site_mismatch', wrong.json.ok === false && wrong.json.reason === 'site_mismatch' && wrong.json.siteCode === 'S3', JSON.stringify(wrong.json));
  check('test this server itself: not listed for testing (404)', (await testSite(admin.S1, 'S1')).status === 404);
  check('test a site not in the registry: 404', (await testSite(admin.S1, 'XX')).status === 404);
  check('a plain admin cannot test (403)', (await testSite(plainAdmin, 'S2')).status === 403);

  // ── Connect with a code from the other site's admin (address from the registry) ──
  const s2Address = view.registry.sites.find((s) => s.siteCode === 'S2').baseUrl;
  const code = (await api('S2', admin.S2.token, 'POST', '/api/admin/federation/pairing-codes')).json?.code;
  const paired = await api('S1', admin.S1.token, 'POST', '/api/admin/federation/peers', { baseUrl: s2Address, code });
  check('connect S2 from the list with its code', paired.status === 201 && paired.json.siteCode === 'S2', JSON.stringify(paired.json));
  check('S1 sees S2 connected', await until(async () => (await peerOf(admin.S1, 'S2'))?.linkStatus === 'connected'));
  check('S2 sees S1 connected (both ways)', await until(async () => (await peerOf(admin.S2, 'S1'))?.linkStatus === 'connected'));
  const directory = await until(async () => {
    const users = (await api('S1', admin.S1.token, 'GET', '/api/all-users')).json;
    return Array.isArray(users) && users.find((u) => u.homeSite === 'S2' && u.callsign?.startsWith('PERSONEL-S2'));
  });
  check('personnel of S2 listed on S1', !!directory);
  const superAdmin = await until(async () => {
    const users = (await api('S1', admin.S1.token, 'GET', '/api/all-users')).json;
    return Array.isArray(users) && users.find((u) => u.homeSite === 'S2' && u.callsign === 'ADMIN-S2');
  });
  check('super admin of S2 also listed on S1 (admins can talk across sites)', !!superAdmin);

  // ── Disconnect ──
  const lepas = await api('S1', admin.S1.token, 'DELETE', '/api/admin/federation/peers/S2');
  check('lepas S2', lepas.status === 200 && lepas.json.removed === true && lepas.json.peerNotified === true, JSON.stringify(lepas.json));
  check('S1 no longer linked to S2', await until(async () => !(await peerOf(admin.S1, 'S2'))));
  check('S2 no longer linked to S1', await until(async () => !(await peerOf(admin.S2, 'S1'))));

  // ── Registry down: the saved list is shown, also after a restart ──
  registryUp = false;
  await sleep(4000);
  check('registry down: error shown, list kept', !!(await overview(admin.S1))?.registry?.lastError && (await overview(admin.S1))?.registry?.sites?.length === 5);
  await stopSite('S1');
  check('S1 restarted while the registry is down', await startSite('S1'));
  admin.S1 = await login('S1', 'ADM-S1');
  const cached = await until(async () => {
    const o = await overview(admin.S1);
    return o?.registry?.sites?.length === 5 ? o : null;
  });
  check('after restart the saved list is shown', !!cached && cached.registry.fromCache === true, JSON.stringify(cached?.registry));
  check('a site from the saved list can still be tested', (await testSite(admin.S1, 'S3')).json?.ok === true);
  registryUp = true;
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
