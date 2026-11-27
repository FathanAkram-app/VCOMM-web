// End-to-end test of pairing two sites from the admin page ("like Termius"): starts two real
// VCOMM servers with no peers, pairs them with a one-time code, and checks every failure case.
//
//   E2E_DB_S1=postgresql://postgres:secret@localhost:5432/pair_s1 \
//   E2E_DB_S2=postgresql://postgres:secret@localhost:5432/pair_s2 \
//   node scripts/federation-pairing-e2e.mjs
//
// Both databases must exist with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Ports: E2E_PORT_BASE+1 and +2 (default 5301, 5302). Server logs: $TMPDIR/vcomm-pairing-e2e/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-pairing-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 5300);
const SITES = {
  S1: { port: PORT_BASE + 1, db: process.env.E2E_DB_S1 },
  S2: { port: PORT_BASE + 2, db: process.env.E2E_DB_S2 },
};
if (!SITES.S1.db || !SITES.S2.db) {
  console.error('Set E2E_DB_S1 and E2E_DB_S2');
  process.exit(1);
}
const base = (site) => `http://127.0.0.1:${SITES[site].port}`;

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
      DATABASE_URL: cfg.db,
      SESSION_SECRET: `pairing-session-secret-${site}`, GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true', FEDERATION_SITE_CODE: site, FEDERATION_SITE_NAME: `Site ${site}`,
      FEDERATION_PUBLIC_URL: base(site), FEDERATION_PEERS: '[]',
      FEDERATION_HEARTBEAT_MS: '1000', FEDERATION_FAILURES_BEFORE_DISCONNECT: '3',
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
  return { status: res.status, json, headers: res.headers };
}
async function sql(site, query, params = []) {
  const client = new pg.Client({ connectionString: SITES[site].db });
  await client.connect();
  try { return (await client.query(query, params)).rows; } finally { await client.end(); }
}
async function account(site, nrp, callsign, role = 'user') {
  await api(site, null, 'POST', '/api/auth/register', { nrp, callsign, password: 'Passw0rd!', fullName: callsign, rank: 'SGT', branch: 'AD' });
  if (role !== 'user') await sql(site, 'UPDATE users SET role = $1 WHERE nrp = $2', [role, nrp]);
  const res = await api(site, null, 'POST', '/api/auth/login', { nrp, password: 'Passw0rd!' });
  return { site, token: res.headers.get('x-session-token'), user: res.json };
}
const overview = (admin) => api(admin.site, admin.token, 'GET', '/api/admin/federation');
const newCode = async (admin) => (await api(admin.site, admin.token, 'POST', '/api/admin/federation/pairing-codes')).json;
const pair = (admin, baseUrl, code) => api(admin.site, admin.token, 'POST', '/api/admin/federation/peers', { baseUrl, code });
const peerOf = async (admin, siteCode) => (await overview(admin)).json?.peers?.find((p) => p.siteCode === siteCode);
const linkConnected = (admin, siteCode) => until(async () => (await peerOf(admin, siteCode))?.status === 'connected', 20000, 300);

async function main() {
  // Clean slate: no peers or personnel from an earlier run
  for (const site of Object.keys(SITES)) {
    await sql(site, 'TRUNCATE federation_peers, federation_outbox');
  }

  console.log('Starting S1 and S2 (no peers) ...');
  check('S1 started', await startSite('S1'));
  check('S2 started', await startSite('S2'));

  // Pairing decides which servers a site trusts: super admin only
  const admin1 = await account('S1', 'ADM1', 'ADMIN-ALFA', 'super_admin');
  const admin2 = await account('S2', 'ADM2', 'ADMIN-BRAVO', 'super_admin');
  const plainAdmin = await account('S2', 'ADM2B', 'ADMIN-BRAVO-2', 'admin');
  const alfa = await account('S1', '101', 'ALFA-01');
  const bravo = await account('S2', '201', 'BRAVO-01');
  check('accounts logged in', admin1.token && admin2.token && plainAdmin.token && alfa.token && bravo.token);

  // ── Access ──
  check('federation overview works for a super admin', (await overview(admin2)).status === 200);
  check('a plain admin cannot see federation', (await overview(plainAdmin)).status === 403);
  check('a plain admin cannot create pairing codes', (await api('S2', plainAdmin.token, 'POST', '/api/admin/federation/pairing-codes')).status === 403);
  check('non-admin cannot create pairing codes', (await api('S2', bravo.token, 'POST', '/api/admin/federation/pairing-codes')).status === 403);
  check('not logged in cannot create pairing codes', (await api('S2', null, 'POST', '/api/admin/federation/pairing-codes')).status === 401);

  // ── Info ──
  const info = await api('S2', null, 'GET', '/federation/v1/pair/info');
  check('pair/info names the site', info.status === 200 && info.json.siteCode === 'S2' && info.json.protocol === 'vcomm-pair-v1', JSON.stringify(info.json));

  // ── Codes ──
  const code = await newCode(admin2);
  check('pairing code is XXXX-XXXX-XXXX-XXXX', /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/.test(code?.code ?? ''), JSON.stringify(code));
  check('pairing code expires in about 10 minutes', Math.abs(new Date(code.expiresAt).getTime() - Date.now() - 10 * 60_000) < 15_000);

  // ── Failures, as the admin sees them ──
  const wrongCode = await pair(admin1, base('S2'), 'AAAA-BBBB-CCCC-DDDD');
  check('wrong code: "kode salah"', wrongCode.status === 401 && wrongCode.json.reason === 'bad_code', JSON.stringify(wrongCode.json));
  const unreachable = await pair(admin1, 'http://127.0.0.1:9', code.code);
  check('dead address: "tidak terjangkau"', unreachable.status === 502 && unreachable.json.reason === 'unreachable', JSON.stringify(unreachable.json));
  const notVcomm = await pair(admin1, `${base('S2')}/api/public`, code.code);
  check('address that is not a VCOMM site: "bukan server yang dimaksud"', notVcomm.json.reason === 'wrong_server', JSON.stringify(notVcomm.json));
  const self = await pair(admin1, base('S1'), code.code);
  check('own address: "server ini sendiri"', self.status === 409 && self.json.reason === 'same_site', JSON.stringify(self.json));
  const badUrl = await pair(admin1, 'bukan-url', code.code);
  check('invalid address rejected', badUrl.status === 400 && badUrl.json.reason === 'invalid_url', JSON.stringify(badUrl.json));
  check('failed attempts did not create peers', (await overview(admin1)).json.peers.length === 0 && (await overview(admin2)).json.peers.length === 0);

  // ── Pairing ──
  const paired = await pair(admin1, base('S2'), code.code.toLowerCase().replace(/-/g, ' '));
  check('pairing with the right code succeeds (case and separators ignored)', paired.status === 201 && paired.json.siteCode === 'S2', JSON.stringify(paired.json));
  const reused = await pair(admin1, base('S2'), code.code);
  check('a code works only once', reused.json.reason === 'bad_code', JSON.stringify(reused.json));

  check('S1 link to S2 connected', await linkConnected(admin1, 'S2'));
  check('S2 link to S1 connected', await linkConnected(admin2, 'S1'));
  const [secret1] = await sql('S1', 'SELECT secret FROM federation_peers WHERE site_code = $1', ['S2']);
  const [secret2] = await sql('S2', 'SELECT secret FROM federation_peers WHERE site_code = $1', ['S1']);
  check('both sites derived the same 256-bit secret', secret1?.secret && secret1.secret === secret2?.secret && /^[0-9a-f]{64}$/.test(secret1.secret));
  check('secret never appears in the admin API', !JSON.stringify((await overview(admin1)).json).includes(secret1?.secret));

  // ── Federation works over the paired link ──
  const bravoOnS1 = await until(async () => {
    const res = await api('S1', alfa.token, 'GET', '/api/all-users');
    return Array.isArray(res.json) ? res.json.find((u) => u.nrp === '201@S2') : null;
  }, 20000, 500);
  check('S2 personnel appear on S1 after pairing', !!bravoOnS1);
  if (bravoOnS1) {
    const dm = await api('S1', alfa.token, 'POST', '/api/direct-chats', { otherUserId: bravoOnS1.id });
    await api('S1', alfa.token, 'POST', '/api/messages', { conversationId: dm.json.id, content: 'Halo lewat pairing' });
    const arrived = await until(async () => {
      const rows = await sql('S2', 'SELECT 1 FROM messages WHERE content = $1 AND origin_site = $2', ['Halo lewat pairing', 'S1']);
      return rows.length > 0;
    }, 15000, 300);
    check('a message from S1 reaches S2 over the paired link', arrived);
  }

  // ── Survives a restart ──
  await stopSite('S1');
  check('S1 restarted', await startSite('S1'));
  const admin1Again = { ...admin1, token: (await api('S1', null, 'POST', '/api/auth/login', { nrp: 'ADM1', password: 'Passw0rd!' })).headers.get('x-session-token') };
  check('paired peer reloaded from the database after restart', await linkConnected(admin1Again, 'S2'));

  // ── Unpairing ──
  const unpaired = await api('S1', admin1Again.token, 'DELETE', '/api/admin/federation/peers/S2');
  check('unpair removes the peer and tells the other site', unpaired.status === 200 && unpaired.json.removed && unpaired.json.peerNotified, JSON.stringify(unpaired.json));
  check('S1 no longer lists S2', !(await peerOf(admin1Again, 'S2')));
  check('S2 dropped S1 as well', await until(async () => !(await peerOf(admin2, 'S1')), 5000, 200));
  check('S2 database keeps no peer (old secret is gone)', (await sql('S2', 'SELECT 1 FROM federation_peers')).length === 0);

  // ── Guessing codes is limited (last: it locks this address for a while) ──
  let limited = null;
  for (let i = 0; i < 12 && !limited; i++) {
    // 16 symbols, so S1 really asks S2 (shorter codes are rejected locally)
    const res = await pair(admin1Again, base('S2'), `ZZZZ-ZZZZ-ZZZZ-${String.fromCharCode(65 + i)}ZZZ`);
    if (res.json.reason === 'rate_limited') limited = i + 1;
  }
  check('too many wrong codes are rate limited', limited !== null && limited <= 11, `limited at attempt ${limited}`);
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  check('test run completed without exceptions', false, error.stack);
} finally {
  await stopSite('S1');
  await stopSite('S2');
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed || passed !== results.length ? 1 : 0);
