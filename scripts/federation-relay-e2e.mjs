// End-to-end test of routing through another site: three real servers where S1 is paired with
// S2 and with S3, but S2 and S3 are not paired with each other. Everything between S2 and S3
// (directory, presence, chat, read receipts, typing, attachments, calls) has to go through S1.
//
//   E2E_DB_S1=postgresql://postgres:secret@localhost:5432/relay_s1 \
//   E2E_DB_S2=postgresql://postgres:secret@localhost:5432/relay_s2 \
//   E2E_DB_S3=postgresql://postgres:secret@localhost:5432/relay_s3 \
//   node scripts/federation-relay-e2e.mjs
//
// The databases must exist with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Ports: E2E_PORT_BASE+1..3 (default 5501-5503). Server logs: $TMPDIR/vcomm-relay-e2e/.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-relay-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 5500);
const SECRET_12 = 'relay-test-secret-s1-s2-0123456789abcdef';
const SECRET_13 = 'relay-test-secret-s1-s3-0123456789abcdef';
const SITES = {
  S1: { port: PORT_BASE + 1, db: process.env.E2E_DB_S1, peers: [['S2', SECRET_12], ['S3', SECRET_13]] },
  S2: { port: PORT_BASE + 2, db: process.env.E2E_DB_S2, peers: [['S1', SECRET_12]] },
  S3: { port: PORT_BASE + 3, db: process.env.E2E_DB_S3, peers: [['S1', SECRET_13]] },
};
for (const [site, cfg] of Object.entries(SITES)) {
  if (!cfg.db) { console.error(`Set E2E_DB_${site}`); process.exit(1); }
}
const base = (site) => `http://127.0.0.1:${SITES[site].port}`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000, step = 250) {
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
      SESSION_SECRET: `relay-session-secret-${site}`, GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true', FEDERATION_SITE_CODE: site, FEDERATION_SITE_NAME: `Site ${site}`,
      FEDERATION_PUBLIC_URL: base(site),
      FEDERATION_HEARTBEAT_MS: '1000', FEDERATION_FAILURES_BEFORE_DISCONNECT: '3',
      // Sites stay connected only through S1: no automatic direct link (federation/introduction.ts)
      FEDERATION_AUTO_INTRODUCE: 'false',
      FEDERATION_PEERS: JSON.stringify(cfg.peers.map(([code, secret]) => ({ siteCode: code, siteName: `Site ${code}`, baseUrl: base(code), secret }))),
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
async function api(site, token, method, url, body, raw = false) {
  const headers = {};
  if (token) headers['X-Session-Token'] = token;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${base(site)}${url}`, { method, headers, body: payload });
  if (raw) return res;
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}
async function account(site, nrp, callsign) {
  await api(site, null, 'POST', '/api/auth/register', { nrp, callsign, password: 'Passw0rd!', fullName: callsign, rank: 'SGT', branch: 'AD' });
  const res = await api(site, null, 'POST', '/api/auth/login', { nrp, password: 'Passw0rd!' });
  return { site, token: res.headers.get('x-session-token'), user: res.json };
}
function openWs(acc) {
  const events = [];
  const ws = new WebSocket(`ws://127.0.0.1:${SITES[acc.site].port}/ws`);
  ws.addEventListener('message', (e) => events.push(JSON.parse(e.data)));
  const opened = new Promise((resolve) => ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'auth', payload: { userId: acc.user.id, sessionToken: acc.token, source: 'foreground' } }));
    resolve();
  }));
  return {
    opened, events,
    send: (type, p) => ws.send(JSON.stringify({ type, payload: p })),
    waitFor: (pred, ms = 20000) => until(() => events.find(pred), ms, 100),
    close: () => ws.close(),
  };
}
const connect = async (acc) => { const c = openWs(acc); await c.opened; await sleep(300); return c; };
async function userOn(viewer, nrp) {
  return until(async () => {
    const res = await api(viewer.site, viewer.token, 'GET', '/api/all-users');
    return Array.isArray(res.json) ? res.json.find((u) => u.nrp === nrp) : null;
  }, 30000, 500);
}
async function siteOn(viewer, siteCode) {
  const res = await api(viewer.site, viewer.token, 'GET', '/api/federation/sites');
  return res.json?.peers?.find((p) => p.siteCode === siteCode);
}
function signedPost(site, from, secret, urlPath, bodyObj) {
  const body = JSON.stringify(bodyObj);
  const ts = Date.now();
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const sig = crypto.createHmac('sha256', secret).update([from, site, ts, 'POST', urlPath, bodyHash].join('\n')).digest('hex');
  return fetch(`${base(site)}${urlPath}`, {
    method: 'POST',
    headers: { 'x-fed-from': from, 'x-fed-to': site, 'x-fed-timestamp': String(ts), 'x-fed-signature': sig, 'content-type': 'application/json' },
    body,
  });
}

async function main() {
  console.log('Starting S1, S2, S3 (S2 and S3 only paired with S1) ...');
  for (const site of Object.keys(SITES)) check(`${site} started`, await startSite(site));

  const alfa = await account('S1', 'A100', 'ALFA');
  const bravo = await account('S2', 'B200', 'BRAVO');
  const charlie = await account('S3', 'C300', 'CHARLIE');
  check('accounts logged in', alfa.token && bravo.token && charlie.token);

  // ── Routes ──
  const s3OnS2 = await until(async () => {
    const site = await siteOn(bravo, 'S3');
    return site?.status === 'connected' ? site : null;
  }, 30000, 500);
  check('S2 reaches S3 through S1', s3OnS2?.via === 'S1' && s3OnS2?.linkStatus === null, JSON.stringify(s3OnS2));
  const s2OnS3 = await until(async () => {
    const site = await siteOn(charlie, 'S2');
    return site?.status === 'connected' ? site : null;
  }, 30000, 500);
  check('S3 reaches S2 through S1', s2OnS3?.via === 'S1', JSON.stringify(s2OnS3));

  // ── Directory and presence ──
  const wsBravo = await connect(bravo);
  const wsCharlie = await connect(charlie);
  const charlieOnS2 = await userOn(bravo, 'C300@S3');
  check('S3 personnel listed on S2 with their real name', charlieOnS2?.callsign === 'CHARLIE' && charlieOnS2?.homeSite === 'S3', JSON.stringify(charlieOnS2));
  const bravoOnS3 = await userOn(charlie, 'B200@S2');
  check('S2 personnel listed on S3 with their real name', bravoOnS3?.callsign === 'BRAVO', JSON.stringify(bravoOnS3));
  const charlieOnline = await until(async () => (await userOn(bravo, 'C300@S3'))?.status === 'online', 20000, 500);
  check('CHARLIE (S3) shows online on S2', charlieOnline);
  check('S3 shadow on S2 reports the site as connected', (await userOn(bravo, 'C300@S3'))?.siteStatus === 'connected');

  // ── Direct chat S2 ↔ S3 through S1 ──
  const dm = await api('S2', bravo.token, 'POST', '/api/direct-chats', { otherUserId: charlieOnS2.id });
  check('BRAVO creates a DM with CHARLIE', dm.status === 201, JSON.stringify(dm.json));
  const sent = await api('S2', bravo.token, 'POST', '/api/messages', { conversationId: dm.json.id, content: 'Halo S3 lewat S1' });
  check('message starts pending', sent.json?.deliveryStatus === 'pending', JSON.stringify(sent.json));
  const recv = await wsCharlie.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Halo S3 lewat S1');
  check('CHARLIE receives it on S3', !!recv);
  check('it is tagged as written on S2', recv?.payload.senderSite === 'S2' && recv?.payload.senderId === bravoOnS3.id, JSON.stringify(recv?.payload));
  check('BRAVO gets status delivered', await wsBravo.waitFor((e) => e.type === 'message_status' && e.payload.messageIds?.includes(sent.json.id) && e.payload.deliveryStatus === 'delivered'));

  const charlieDmId = recv?.payload.conversationId;
  await api('S3', charlie.token, 'POST', '/api/messages', { conversationId: charlieDmId, content: 'Diterima di S3' });
  const reply = await wsBravo.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Diterima di S3');
  check('CHARLIE replies in the same DM', reply?.payload.conversationId === dm.json.id, JSON.stringify(reply?.payload));

  await api('S3', charlie.token, 'POST', `/api/conversations/${charlieDmId}/mark-read`);
  check('read receipt travels back to S2', await wsBravo.waitFor((e) => e.type === 'message_status' && e.payload.isRead && e.payload.messageIds?.includes(sent.json.id)));

  wsCharlie.send('typing', { conversationId: charlieDmId, isTyping: true });
  const typing = await wsBravo.waitFor((e) => e.type === 'typing' && e.payload.conversationId === dm.json.id, 5000);
  check('typing indicator crosses through S1', typing?.payload.userId === charlieOnS2.id);

  // ── Attachment from S2, downloaded on S3 ──
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('VCOMM relayed attachment')], { type: 'text/plain' }), 'relay.txt');
  const up = await api('S2', bravo.token, 'POST', '/api/attachments/upload', form);
  const file = up.json?.file ?? up.json;
  await api('S2', bravo.token, 'POST', '/api/messages', {
    conversationId: dm.json.id, content: 'Lampiran lewat S1', hasAttachment: true,
    attachmentType: file.type ?? 'document', attachmentUrl: file.url, attachmentName: 'relay.txt', attachmentSize: 24,
  });
  const att = await wsCharlie.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Lampiran lewat S1');
  const proxied = att?.payload.attachmentUrl;
  check('attachment URL points at the S3 proxy for S2', proxied?.startsWith('/api/federation/files/S2/uploads/'), proxied);
  const fileRes = proxied ? await api('S3', charlie.token, 'GET', proxied, undefined, true) : null;
  check('CHARLIE downloads the file through S3 and S1', fileRes?.status === 200 && (await fileRes.text()) === 'VCOMM relayed attachment');

  // ── Group with members on all three sites ──
  const bravoOnS1 = await userOn(alfa, 'B200@S2');
  const charlieOnS1 = await userOn(alfa, 'C300@S3');
  const group = await api('S1', alfa.token, 'POST', '/api/conversations', { name: 'Tiga Site', isGroup: true, memberIds: [alfa.user.id, bravoOnS1.id, charlieOnS1.id] });
  check('ALFA creates a group with S2 and S3 members', group.status === 201);
  const groupOn = async (acc) => until(async () => {
    const res = await api(acc.site, acc.token, 'GET', '/api/conversations');
    return Array.isArray(res.json) ? res.json.find((c) => c.name === 'Tiga Site') : null;
  });
  const g2 = await groupOn(bravo);
  const g3 = await groupOn(charlie);
  check('group appears on S2 and S3', g2 && g3);
  await api('S2', bravo.token, 'POST', '/api/messages', { conversationId: g2.id, content: 'S2 di grup' });
  check('S2 group message reaches S3', await wsCharlie.waitFor((e) => e.type === 'new_message' && e.payload.content === 'S2 di grup' && e.payload.conversationId === g3.id));
  await api('S3', charlie.token, 'POST', '/api/messages', { conversationId: g3.id, content: 'S3 di grup' });
  check('S3 group message reaches S2', await wsBravo.waitFor((e) => e.type === 'new_message' && e.payload.content === 'S3 di grup' && e.payload.conversationId === g2.id));

  // ── 1:1 call S2 → S3 through S1 ──
  const callId = `call_relay_${Date.now()}`;
  wsBravo.send('initiate_call', { callId, toUserId: charlieOnS2.id, callType: 'audio', fromUserName: 'BRAVO' });
  const ring = await wsCharlie.waitFor((e) => e.type === 'incoming_call' && e.payload.callId === callId);
  check('CHARLIE rings for a call from S2', ring?.payload.fromUserId === bravoOnS3.id && ring?.payload.fromUserName === 'BRAVO', JSON.stringify(ring?.payload));
  wsCharlie.send('accept_call', { callId, toUserId: bravoOnS3.id });
  check('BRAVO sees the call accepted', await wsBravo.waitFor((e) => e.type === 'call_accepted' && e.payload.callId === callId, 10000));
  wsBravo.send('end_call', { callId, toUserId: charlieOnS2.id });
  await wsCharlie.waitFor((e) => e.type === 'call_ended' && e.payload.callId === callId, 10000);

  // ── Relay guards ──
  const unknown = await signedPost('S1', 'S2', SECRET_12, '/federation/v1/relay', { origin: 'S2', to: 'S9', ttl: 4, events: [{ id: crypto.randomUUID(), type: 'presence' }] });
  check('relay to a site with no route is refused (503)', unknown.status === 503, String(unknown.status));
  const spent = await signedPost('S1', 'S2', SECRET_12, '/federation/v1/relay', { origin: 'S2', to: 'S3', ttl: 1, events: [{ id: crypto.randomUUID(), type: 'presence' }] });
  check('relay with no hops left is refused (508)', spent.status === 508, String(spent.status));
  const back = await signedPost('S1', 'S2', SECRET_12, '/federation/v1/relay', { origin: 'S1', to: 'S3', ttl: 4, events: [{ id: crypto.randomUUID(), type: 'presence' }] });
  check('events claiming to come from the relay itself are refused', back.status === 400, String(back.status));

  // ── The site in between goes down ──
  await stopSite('S1');
  const lost = await until(async () => (await siteOn(bravo, 'S3'))?.status === 'disconnected', 20000, 500);
  check('S2 loses S3 when S1 is down', lost);
  check('CHARLIE no longer online on S2', (await userOn(bravo, 'C300@S3'))?.status === 'offline');
  const queued = await api('S2', bravo.token, 'POST', '/api/messages', { conversationId: dm.json.id, content: 'Dikirim saat S1 mati' });
  check('message stays pending while no route exists', queued.json?.deliveryStatus === 'pending');
  check('S2 shows it queued for S3', await until(async () => (await siteOn(bravo, 'S3'))?.pendingEvents > 0, 5000, 300));

  check('S1 restarted', await startSite('S1'));
  check('queued message reaches S3 once the route is back', await wsCharlie.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Dikirim saat S1 mati', 40000));
  check('BRAVO gets delivered for it', await wsBravo.waitFor((e) => e.type === 'message_status' && e.payload.messageIds?.includes(queued.json.id) && e.payload.deliveryStatus === 'delivered', 20000));
  check('S2 queue for S3 is empty again', await until(async () => !(await siteOn(bravo, 'S3'))?.pendingEvents, 10000, 300));

  wsBravo.close();
  wsCharlie.close();
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  check('test run completed without exceptions', false, error.stack);
} finally {
  for (const site of Object.keys(SITES)) await stopSite(site);
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(failed || passed !== results.length ? 1 : 0);
