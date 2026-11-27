// End-to-end test of introductions ("A konek ke C lewat B"): three real VCOMM servers. An admin
// pairs S1 with S2 and S2 with S3; S1 and S3 then connect directly on their own, introduced by S2,
// and keep talking when S2 goes down. Removing the link stops the introduction until an admin
// pairs the two sites by hand. See server/federation/introduction.ts.
//
//   E2E_DB_S1=postgresql://postgres:secret@localhost:5432/intro_s1 \
//   E2E_DB_S2=postgresql://postgres:secret@localhost:5432/intro_s2 \
//   E2E_DB_S3=postgresql://postgres:secret@localhost:5432/intro_s3 \
//   node scripts/federation-introduction-e2e.mjs
//
// The databases must exist with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Ports: E2E_PORT_BASE+1..3 (default 5701-5703). Server logs: $TMPDIR/vcomm-introduction-e2e/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-introduction-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 5700);
const SITES = {
  S1: { port: PORT_BASE + 1, db: process.env.E2E_DB_S1 },
  S2: { port: PORT_BASE + 2, db: process.env.E2E_DB_S2 },
  S3: { port: PORT_BASE + 3, db: process.env.E2E_DB_S3 },
};
if (Object.values(SITES).some((site) => !site.db)) {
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
function startSite(site, extraEnv = {}) {
  const cfg = SITES[site];
  const log = fs.openSync(path.join(LOGDIR, `${site.toLowerCase()}.log`), 'a');
  procs[site] = spawn(process.execPath, [path.join(WEB, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], {
    cwd: WEB,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      NODE_ENV: 'production', PORT: String(cfg.port), HOST: '127.0.0.1',
      DATABASE_URL: cfg.db,
      SESSION_SECRET: `intro-session-secret-${site}`, GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true', FEDERATION_SITE_CODE: site, FEDERATION_SITE_NAME: `Site ${site}`,
      FEDERATION_PUBLIC_URL: base(site), FEDERATION_PEERS: '[]',
      FEDERATION_HEARTBEAT_MS: '1000', FEDERATION_FAILURES_BEFORE_DISCONNECT: '3',
      FEDERATION_AUTO_INTRODUCE: 'true',
      ...extraEnv,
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
async function login(site, nrp) {
  const res = await api(site, null, 'POST', '/api/auth/login', { nrp, password: 'Passw0rd!' });
  return { site, token: res.headers.get('x-session-token'), user: res.json };
}
async function account(site, nrp, callsign, role = 'user') {
  await api(site, null, 'POST', '/api/auth/register', { nrp, callsign, password: 'Passw0rd!', fullName: callsign, rank: 'SGT', branch: 'AD' });
  if (role !== 'user') await sql(site, 'UPDATE users SET role = $1 WHERE nrp = $2', [role, nrp]);
  return login(site, nrp);
}
const overview = (admin) => api(admin.site, admin.token, 'GET', '/api/admin/federation');
const siteOf = async (admin, siteCode) => (await overview(admin)).json?.peers?.find((p) => p.siteCode === siteCode);
async function pairSites(admin, other) {
  const { code } = (await api(other.site, other.token, 'POST', '/api/admin/federation/pairing-codes')).json;
  return api(admin.site, admin.token, 'POST', '/api/admin/federation/peers', { baseUrl: base(other.site), code });
}
/** S1 sees S3 as a direct peer (connected, not through another site). */
const directlyConnected = (admin, siteCode, ms = 30000) => until(async () => {
  const peer = await siteOf(admin, siteCode);
  return peer && peer.source === 'pairing' && peer.linkStatus === 'connected' && peer.via === null ? peer : null;
}, ms, 300);
const reachedThrough = (admin, siteCode, via, ms = 30000) => until(async () => {
  const peer = await siteOf(admin, siteCode);
  return peer && peer.source === 'relay' && peer.status === 'connected' && peer.via === via ? peer : null;
}, ms, 300);
async function messageArrives(from, toNrp, toSite, content) {
  const other = await until(async () => {
    const res = await api(from.site, from.token, 'GET', '/api/all-users');
    return Array.isArray(res.json) ? res.json.find((u) => u.nrp === toNrp) : null;
  }, 20000, 500);
  if (!other) return false;
  const dm = await api(from.site, from.token, 'POST', '/api/direct-chats', { otherUserId: other.id });
  await api(from.site, from.token, 'POST', '/api/messages', { conversationId: dm.json.id, content });
  return until(async () => (await sql(toSite, 'SELECT 1 FROM messages WHERE content = $1', [content])).length > 0, 20000, 300);
}

async function main() {
  for (const site of Object.keys(SITES)) {
    await sql(site, 'TRUNCATE federation_peers, federation_outbox, federation_introduce_block');
  }

  // ── Introductions switched off on S1 (the side that would start): sites stay connected through S2 ──
  console.log('Starting S1 (introductions off), S2 and S3 ...');
  check('S1 started', await startSite('S1', { FEDERATION_AUTO_INTRODUCE: 'false' }));
  check('S2 started', await startSite('S2'));
  check('S3 started', await startSite('S3'));
  let admin1 = await account('S1', 'ADM1', 'ADMIN-ALFA', 'super_admin');
  const admin2 = await account('S2', 'ADM2', 'ADMIN-BRAVO', 'super_admin');
  const admin3 = await account('S3', 'ADM3', 'ADMIN-CHARLIE', 'super_admin');
  let alfa = await account('S1', '101', 'ALFA-01');
  const charlie = await account('S3', '301', 'CHARLIE-01');
  check('accounts logged in', admin1.token && admin2.token && admin3.token && alfa.token && charlie.token);

  check('admin pairs S1 with S2', (await pairSites(admin1, admin2)).status === 201);
  check('admin pairs S2 with S3', (await pairSites(admin2, admin3)).status === 201);
  check('S1 reaches S3 through S2', await reachedThrough(admin1, 'S3', 'S2'));
  await sleep(5000);
  const offState = await siteOf(admin1, 'S3');
  check('with introductions off, S1 and S3 stay connected through S2', offState?.source === 'relay' && offState?.via === 'S2', JSON.stringify(offState));
  check('the admin page says introductions are off', offState?.introduction?.phase === 'disabled', JSON.stringify(offState?.introduction));
  const s3State = await siteOf(admin3, 'S1');
  check('S3 waits for S1 to start (S1 has the smaller code)', s3State?.introduction?.phase === 'other_side', JSON.stringify(s3State?.introduction));

  // ── Introductions on: S1 and S3 connect directly ──
  await stopSite('S1');
  check('S1 restarted with introductions on', await startSite('S1'));
  admin1 = await login('S1', 'ADM1');
  alfa = await login('S1', '101');
  const s3OnS1 = await directlyConnected(admin1, 'S3');
  check('S1 connects directly to S3 without an admin', !!s3OnS1, JSON.stringify(await siteOf(admin1, 'S3')));
  check('S1 shows S3 as introduced by S2', s3OnS1?.introducedBy === 'S2', JSON.stringify(s3OnS1));
  const s1OnS3 = await directlyConnected(admin3, 'S1');
  check('S3 connects directly to S1 as well', !!s1OnS3, JSON.stringify(await siteOf(admin3, 'S1')));
  check('S3 shows S1 as introduced by S2', s1OnS3?.introducedBy === 'S2');
  const [row1] = await sql('S1', 'SELECT secret, introduced_by FROM federation_peers WHERE site_code = $1', ['S3']);
  const [row3] = await sql('S3', 'SELECT secret, introduced_by FROM federation_peers WHERE site_code = $1', ['S1']);
  check('both sites derived the same secret', row1?.secret && row1.secret === row3?.secret && /^[0-9a-f]{64}$/.test(row1.secret));
  check('S2 never learned the S1-S3 secret', (await sql('S2', 'SELECT 1 FROM federation_peers WHERE secret = $1', [row1?.secret ?? ''])).length === 0);
  check('introduced_by is saved on both sides', row1?.introduced_by === 'S2' && row3?.introduced_by === 'S2');
  check('S2 keeps its own two links', (await overview(admin2)).json.peers.filter((p) => p.source === 'pairing').length === 2);

  check('a message from S1 reaches S3', await messageArrives(alfa, '301@S3', 'S3', 'Halo langsung ke S3'));

  // ── S2 goes down: S1 and S3 keep talking ──
  await stopSite('S2');
  check('S1 sees S2 disconnected', await until(async () => (await siteOf(admin1, 'S2'))?.status === 'disconnected', 20000, 300));
  const stillDirect = await siteOf(admin1, 'S3');
  check('S1-S3 link stays connected while S2 is down', stillDirect?.linkStatus === 'connected' && stillDirect?.via === null, JSON.stringify(stillDirect));
  check('a message from S1 reaches S3 while S2 is down', await messageArrives(alfa, '301@S3', 'S3', 'S2 mati, tetap sampai'));
  check('a message from S3 reaches S1 while S2 is down', await messageArrives(charlie, '101@S1', 'S1', 'Balasan dari S3'));
  check('S2 restarted', await startSite('S2'));

  // ── An admin removes the link: no new introduction ──
  const unpaired = await api('S1', admin1.token, 'DELETE', '/api/admin/federation/peers/S3');
  check('admin removes the S1-S3 link (both sides)', unpaired.status === 200 && unpaired.json.removed && unpaired.json.peerNotified, JSON.stringify(unpaired.json));
  check('S1 reaches S3 through S2 again', await reachedThrough(admin1, 'S3', 'S2'));
  await sleep(5000);
  const afterUnpair = await siteOf(admin1, 'S3');
  check('S1 and S3 are not introduced again', afterUnpair?.source === 'relay', JSON.stringify(afterUnpair));
  check('the admin page says the link was removed', afterUnpair?.introduction?.phase === 'blocked', JSON.stringify(afterUnpair?.introduction));
  check('both sides keep the block', (await sql('S1', 'SELECT 1 FROM federation_introduce_block WHERE site_code = $1', ['S3'])).length === 1
    && (await sql('S3', 'SELECT 1 FROM federation_introduce_block WHERE site_code = $1', ['S1'])).length === 1);
  check('messages still go through S2', await messageArrives(alfa, '301@S3', 'S3', 'Lewat S2 lagi'));

  // ── The block survives a restart ──
  await stopSite('S1');
  check('S1 restarted', await startSite('S1'));
  admin1 = await login('S1', 'ADM1');
  check('after a restart S1 reaches S3 through S2', await reachedThrough(admin1, 'S3', 'S2'));
  await sleep(5000);
  check('after a restart S1 and S3 are still not introduced', (await siteOf(admin1, 'S3'))?.source === 'relay');

  // ── Pairing by hand lifts the block ──
  const paired = await pairSites(admin1, admin3);
  check('admin pairs S1 with S3 by code', paired.status === 201, JSON.stringify(paired.json));
  const manual = await directlyConnected(admin1, 'S3');
  check('S1-S3 connected directly again', !!manual);
  check('a hand-made link is not marked as introduced', manual?.introducedBy === null, JSON.stringify(manual));
  check('the block is gone on both sides', (await sql('S1', 'SELECT 1 FROM federation_introduce_block')).length === 0
    && (await sql('S3', 'SELECT 1 FROM federation_introduce_block')).length === 0);
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  check('test run completed without exceptions', false, error.stack);
} finally {
  await Promise.all(Object.keys(SITES).map(stopSite));
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed || passed !== results.length ? 1 : 0);
