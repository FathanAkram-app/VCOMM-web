// End-to-end federation test: starts two real VCOMM servers (S1, S2), each on its own empty
// database, and drives them over HTTP + WebSocket like the mobile app does.
//
//   E2E_DB_S1=postgresql://postgres@localhost:5432/vcomm_s1 //   E2E_DB_S2=postgresql://postgres@localhost:5432/vcomm_s2 //   node scripts/federation-e2e.mjs
//
// Both databases must exist with the current schema (DATABASE_URL=... npx drizzle-kit push).
// The client build is not needed; server logs go to $TMPDIR/vcomm-federation-e2e/.
// Ports: E2E_PORT_BASE+1 and +2 (default 5101, 5102; pick another base while run-sites.mjs runs).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-federation-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
// serveStatic() needs a client build; an empty placeholder is enough for API tests (git-ignored).
// Never when a real build exists: server/public is served before dist/public.
const PUBLIC_DIR = path.join(WEB, 'server', 'public');
const hasClientBuild = [PUBLIC_DIR, path.join(WEB, 'dist', 'public')].some((dir) => fs.existsSync(path.join(dir, 'index.html')));
if (!hasClientBuild) {
  fs.mkdirSync(PUBLIC_DIR, { recursive: true });
  fs.writeFileSync(path.join(PUBLIC_DIR, 'index.html'), '<!doctype html><title>e2e</title>');
}
const SECRET = 'test-only-shared-secret-0123456789abcdef';
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 5100);
const SITES = {
  S1: { port: PORT_BASE + 1, db: process.env.E2E_DB_S1 ?? 'postgresql://postgres@localhost:55432/vcomm_s1', peer: 'S2', peerPort: PORT_BASE + 2 },
  S2: { port: PORT_BASE + 2, db: process.env.E2E_DB_S2 ?? 'postgresql://postgres@localhost:55432/vcomm_s2', peer: 'S1', peerPort: PORT_BASE + 1 },
};
const base = (site) => `http://127.0.0.1:${SITES[site].port}`;

// ─── result bookkeeping ───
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

// ─── server processes ───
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
      SESSION_SECRET: `test-session-secret-${site}`, GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true', FEDERATION_SITE_CODE: site, FEDERATION_SITE_NAME: `Site ${site}`,
      FEDERATION_HEARTBEAT_MS: '2000', FEDERATION_FAILURES_BEFORE_DISCONNECT: '3',
      FEDERATION_PEERS: JSON.stringify([{ siteCode: cfg.peer, siteName: `Site ${cfg.peer}`, baseUrl: `http://127.0.0.1:${cfg.peerPort}`, secret: SECRET }]),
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

// ─── HTTP / WS helpers ───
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
async function account(site, nrp, callsign, extra = {}) {
  await api(site, null, 'POST', '/api/auth/register', { nrp, callsign, password: 'Passw0rd!', fullName: callsign, rank: 'SGT', branch: 'AD' });
  const res = await api(site, null, 'POST', '/api/auth/login', { nrp, password: 'Passw0rd!', ...extra });
  return { site, token: res.headers.get('x-session-token'), user: res.json, status: res.status };
}
function openWs(site, payload, { query = '' } = {}) {
  const events = [];
  const ws = new WebSocket(`ws://127.0.0.1:${SITES[site].port}/ws${query}`);
  let closeCode = null;
  ws.addEventListener('message', (e) => events.push(JSON.parse(e.data)));
  ws.addEventListener('close', (e) => { closeCode = e.code; });
  const opened = new Promise((resolve) => ws.addEventListener('open', () => { ws.send(JSON.stringify({ type: 'auth', payload })); resolve(); }));
  return {
    opened, events, ws,
    get closeCode() { return closeCode; },
    send: (type, p) => ws.send(JSON.stringify({ type, payload: p })),
    waitFor: (pred, ms = 15000) => until(() => events.find(pred), ms, 100),
    close: () => ws.close(),
  };
}
const connect = async (acc, source = 'foreground') => {
  const c = openWs(acc.site, { userId: acc.user.id, sessionToken: acc.token, source });
  await c.opened; await sleep(300); return c;
};

function signedHeaders({ secret = SECRET, from, to, ts = Date.now(), method, urlPath, body = '' }) {
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const sig = crypto.createHmac('sha256', secret).update([from, to, ts, method, urlPath, bodyHash].join('\n')).digest('hex');
  return { 'x-fed-from': from, 'x-fed-to': to, 'x-fed-timestamp': String(ts), 'x-fed-signature': sig };
}
function signedFetch(site, urlPath, { secret, from, to = site, ts } = {}) {
  return fetch(`${base(site)}${urlPath}`, { headers: signedHeaders({ secret, from, to, ts, method: 'GET', urlPath }) });
}
// Act as peer `from` and post federation events to `site`
async function peerEvents(site, from, events) {
  const urlPath = '/federation/v1/events';
  const body = JSON.stringify({ events });
  const res = await fetch(`${base(site)}${urlPath}`, {
    method: 'POST',
    headers: { ...signedHeaders({ from, to: site, method: 'POST', urlPath, body }), 'content-type': 'application/json' },
    body,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
async function historyOf(acc, callId) {
  const res = await api(acc.site, acc.token, 'GET', '/api/call-history');
  return Array.isArray(res.json) ? res.json.find((call) => call.callId === callId) : null;
}

async function shadowOf(viewerSite, viewer, nrp) {
  return until(async () => {
    const res = await api(viewerSite, viewer.token, 'GET', '/api/all-users');
    return Array.isArray(res.json) ? res.json.find((u) => u.nrp === nrp) : null;
  }, 20000, 500);
}

// ─── test ───
async function main() {
  console.log('Starting S1 and S2 ...');
  check('S1 started', await startSite('S1'));
  check('S2 started', await startSite('S2'));

  const alpha = await account('S1', 'A100', 'ALPHA', { hardwareId: 'HW-ALPHA-001', deviceName: 'Test Phone', appVersion: '2.0.0', platform: 'android' });
  const bravo = await account('S2', 'B200', 'BRAVO');
  const charlie = await account('S2', 'C300', 'CHARLIE');
  check('login returns session token', alpha.status === 200 && alpha.token && bravo.token && charlie.token);

  // ── WebSocket auth hardening ──
  const noToken = openWs('S1', { userId: alpha.user.id });
  await noToken.opened;
  check('WS auth without token rejected', await noToken.waitFor((e) => e.type === 'auth_error', 5000));
  const foreign = openWs('S1', { userId: alpha.user.id, sessionToken: bravo.token });
  await foreign.opened;
  check('WS auth with another site\'s token rejected', await foreign.waitFor((e) => e.type === 'auth_error', 5000));
  const spoof = openWs('S2', { userId: charlie.user.id, sessionToken: bravo.token });
  await spoof.opened;
  check('WS auth claiming another user rejected', await spoof.waitFor((e) => e.type === 'auth_error', 5000));
  const viaQuery = openWs('S1', { userId: alpha.user.id, source: 'background' }, { query: `?token=${alpha.token}` });
  await viaQuery.opened; await sleep(500);
  check('WS auth with ?token= (background service) accepted', !viaQuery.events.some((e) => e.type === 'auth_error') && viaQuery.closeCode === null);
  viaQuery.close();

  // ── Peer signature checks ──
  check('peer API: unsigned request rejected', (await fetch(`${base('S1')}/federation/v1/hello`)).status === 401);
  check('peer API: wrong secret rejected', (await signedFetch('S1', '/federation/v1/hello', { from: 'S2', secret: 'x'.repeat(40) })).status === 401);
  check('peer API: stale timestamp rejected', (await signedFetch('S1', '/federation/v1/hello', { from: 'S2', ts: Date.now() - 10 * 60_000 })).status === 401);
  check('peer API: unknown site rejected', (await signedFetch('S1', '/federation/v1/hello', { from: 'S9' })).status === 401);
  check('peer API: valid signature accepted', (await signedFetch('S1', '/federation/v1/hello', { from: 'S2' })).status === 200);

  // ── Layer 1: site link ──
  const sites = await until(async () => {
    const res = await api('S1', alpha.token, 'GET', '/api/federation/sites');
    return res.json?.peers?.[0]?.status === 'connected' ? res.json : null;
  }, 20000, 500);
  check('S1 sees link to S2 as connected', !!sites, JSON.stringify(sites));

  // ── Layer 2: directory + presence ──
  const wsAlpha = await connect(alpha);
  const wsBravo = await connect(bravo);
  const bravoShadow = await shadowOf('S1', alpha, 'B200@S2');
  const charlieShadow = await shadowOf('S1', alpha, 'C300@S2');
  check('S2 users appear on S1 (shadow users)', bravoShadow && charlieShadow);
  check('user list never exposes password hashes', bravoShadow && !('password' in bravoShadow));
  check('shadow carries homeSite + siteStatus', bravoShadow?.homeSite === 'S2' && bravoShadow?.siteStatus === 'connected', JSON.stringify(bravoShadow));
  const onlineSeen = await until(async () => {
    const u = await shadowOf('S1', alpha, 'B200@S2');
    return u?.status === 'online';
  }, 10000, 500);
  check('remote presence: BRAVO online on S1', onlineSeen);

  // ── Direct chat across sites ──
  const dm = await api('S1', alpha.token, 'POST', '/api/direct-chats', { otherUserId: bravoShadow.id });
  check('ALPHA creates DM with remote BRAVO', dm.status === 201, JSON.stringify(dm.json));
  const sent = await api('S1', alpha.token, 'POST', '/api/messages', { conversationId: dm.json.id, content: 'Halo dari Site 1' });
  check('message to remote user starts as pending', sent.json?.deliveryStatus === 'pending', JSON.stringify(sent.json));
  const recv = await wsBravo.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Halo dari Site 1');
  check('BRAVO receives it in real time on S2', !!recv);
  check('received message is tagged with senderSite S1', recv?.payload.senderSite === 'S1');
  const delivered1 = await wsAlpha.waitFor((e) => e.type === 'message_status' && e.payload.messageIds?.includes(sent.json.id) && e.payload.deliveryStatus === 'delivered');
  check('ALPHA gets status delivered', !!delivered1);

  const bravoConvId = recv?.payload.conversationId;
  const reply = await api('S2', bravo.token, 'POST', '/api/messages', { conversationId: bravoConvId, content: 'Siap, diterima dari Site 2' });
  check('BRAVO replies from S2', reply.status === 201);
  const alphaGotReply = await wsAlpha.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Siap, diterima dari Site 2');
  check('ALPHA receives reply in the same DM', alphaGotReply?.payload.conversationId === dm.json.id, JSON.stringify(alphaGotReply?.payload));

  await api('S2', bravo.token, 'POST', `/api/conversations/${bravoConvId}/mark-read`);
  const readEvt = await wsAlpha.waitFor((e) => e.type === 'message_status' && e.payload.isRead && e.payload.messageIds?.includes(sent.json.id));
  check('read receipt travels back to ALPHA', !!readEvt);

  const sameDm = await api('S2', bravo.token, 'POST', '/api/direct-chats', { otherUserId: (await shadowOf('S2', bravo, 'A100@S1')).id });
  check('opening the DM from S2 reuses the same conversation', sameDm.json?.id === bravoConvId, `${sameDm.json?.id} vs ${bravoConvId}`);

  wsBravo.send('typing', { conversationId: bravoConvId, isTyping: true });
  const typing = await wsAlpha.waitFor((e) => e.type === 'typing' && e.payload.conversationId === dm.json.id, 5000);
  check('typing indicator crosses sites', typing?.payload.userId === bravoShadow.id);

  // ── Attachment ──
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('VCOMM federated attachment test')], { type: 'text/plain' }), 'laporan.txt');
  const up = await api('S1', alpha.token, 'POST', '/api/attachments/upload', form);
  const file = up.json?.file ?? up.json;
  check('upload on S1', up.status === 201, JSON.stringify(up.json));
  await api('S1', alpha.token, 'POST', '/api/messages', {
    conversationId: dm.json.id, content: 'Lampiran', hasAttachment: true,
    attachmentType: file.type ?? 'document', attachmentUrl: file.url, attachmentName: 'laporan.txt', attachmentSize: 31,
  });
  const attMsg = await wsBravo.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Lampiran');
  const proxied = attMsg?.payload.attachmentUrl;
  check('attachment URL is rewritten to S2 proxy', proxied?.startsWith('/api/federation/files/S1/uploads/'), proxied);
  const fileRes = proxied ? await api('S2', bravo.token, 'GET', proxied, undefined, true) : null;
  check('BRAVO downloads the file through S2', fileRes?.status === 200 && (await fileRes.text()) === 'VCOMM federated attachment test');
  const anon = proxied ? await fetch(`${base('S2')}${proxied}`) : null;
  check('file proxy requires login', anon?.status === 401);

  // ── Group across sites ──
  const group = await api('S1', alpha.token, 'POST', '/api/conversations', { name: 'Ops Lintas Site', isGroup: true, memberIds: [bravoShadow.id, charlieShadow.id] });
  check('ALPHA creates group with S2 members', group.status === 201);
  const groupOnS2 = await until(async () => {
    const res = await api('S2', bravo.token, 'GET', '/api/conversations');
    return Array.isArray(res.json) ? res.json.find((c) => c.name === 'Ops Lintas Site') : null;
  });
  check('group appears on S2 for BRAVO', !!groupOnS2);
  const gmsg = await api('S1', alpha.token, 'POST', '/api/messages', { conversationId: group.json.id, content: 'Briefing jam 0800' });
  const gRecv = await wsBravo.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Briefing jam 0800');
  check('group message reaches S2 member', gRecv?.payload.conversationId === groupOnS2?.id);
  const g2 = await api('S2', bravo.token, 'POST', '/api/messages', { conversationId: groupOnS2.id, content: 'Copy, Site 2 siap' });
  check('S2 member posts to the group', g2.status === 201);
  check('ALPHA receives group reply', await wsAlpha.waitFor((e) => e.type === 'new_message' && e.payload.content === 'Copy, Site 2 siap' && e.payload.conversationId === group.json.id));

  // ── Delete for everyone ──
  const del = await api('S1', alpha.token, 'DELETE', `/api/messages/${gmsg.json.id}`, { deleteForEveryone: true });
  check('ALPHA deletes group message for everyone', del.status === 200);
  check('deletion reaches S2', await wsBravo.waitFor((e) => e.type === 'message_deleted' && e.payload.conversationId === groupOnS2.id));

  // ── 1:1 video call across sites ──
  const alphaOnS2 = await shadowOf('S2', bravo, 'A100@S1');
  const call1 = `call_e2e_${Date.now()}_video`;
  wsAlpha.send('initiate_call', { callId: call1, toUserId: bravoShadow.id, callType: 'video', fromUserId: alpha.user.id, fromUserName: 'ALPHA', conversationId: dm.json.id });
  wsAlpha.send('webrtc_offer', {
    callId: call1, toUserId: bravoShadow.id, offer: { type: 'offer', sdp: 'v=0 e2e-offer' }, callType: 'video',
    callerUserId: alpha.user.id, callerName: 'ALPHA', conversationId: dm.json.id,
  });
  for (const c of ['c1', 'c2', 'c3']) {
    wsAlpha.send('webrtc_ice_candidate', { callId: call1, targetUserId: bravoShadow.id, candidate: { candidate: `candidate:${c}`, sdpMLineIndex: 0, sdpMid: '0' } });
  }
  const ring = await wsBravo.waitFor((e) => e.type === 'incoming_call' && e.payload.callId === call1);
  check('BRAVO rings for a video call from S1', ring?.payload.fromUserId === alphaOnS2.id && ring?.payload.fromUserName === 'ALPHA' && ring?.payload.callType === 'video', JSON.stringify(ring?.payload));
  check('incoming call names the shared DM on S2', ring?.payload.conversationId === bravoConvId, JSON.stringify(ring?.payload));
  await wsBravo.waitFor((e) => e.type === 'webrtc_ice_candidate' && e.payload.candidate?.candidate === 'candidate:c3');
  const callOrder = wsBravo.events
    .filter((e) => e.payload?.callId === call1)
    .map((e) => (e.type === 'webrtc_ice_candidate' ? e.payload.candidate.candidate : e.type));
  check('offer and ICE candidates arrive in order', JSON.stringify(callOrder) === JSON.stringify(['incoming_call', 'webrtc_offer', 'candidate:c1', 'candidate:c2', 'candidate:c3']), JSON.stringify(callOrder));
  const offer = wsBravo.events.find((e) => e.type === 'webrtc_offer' && e.payload.callId === call1);
  check('offer carries S2 ids and the SDP', offer?.payload.callerUserId === alphaOnS2.id && offer?.payload.fromUserId === alphaOnS2.id && offer?.payload.offer?.sdp === 'v=0 e2e-offer', JSON.stringify(offer?.payload));

  wsBravo.send('accept_call', { callId: call1, toUserId: alphaOnS2.id });
  wsBravo.send('webrtc_answer', { callId: call1, toUserId: alphaOnS2.id, answer: { type: 'answer', sdp: 'v=0 e2e-answer' } });
  wsBravo.send('webrtc_ice_candidate', { callId: call1, targetUserId: alphaOnS2.id, candidate: { candidate: 'candidate:b1', sdpMLineIndex: 0, sdpMid: '0' } });
  check('ALPHA gets call_accepted', await wsAlpha.waitFor((e) => e.type === 'call_accepted' && e.payload.callId === call1));
  const answer = await wsAlpha.waitFor((e) => e.type === 'webrtc_answer' && e.payload.callId === call1);
  check('ALPHA gets the answer from BRAVO', answer?.payload.answer?.sdp === 'v=0 e2e-answer' && answer?.payload.fromUserId === bravoShadow.id, JSON.stringify(answer?.payload));
  check('ALPHA gets BRAVO\'s ICE candidate', await wsAlpha.waitFor((e) => e.type === 'webrtc_ice_candidate' && e.payload.candidate?.candidate === 'candidate:b1'));
  check('call is accepted in history on both sites', (await historyOf(alpha, call1))?.status === 'accepted' && (await historyOf(bravo, call1))?.status === 'accepted');

  // ── The web caller sends its offer and ICE BEFORE the invitation ──
  // The invitation first writes the call history, so across sites the offer used to reach the
  // other site first and was dropped as "not a call between these users" (callee: no audio).
  const callWeb = `call_e2e_${Date.now()}_web_order`;
  wsAlpha.send('webrtc_offer', {
    callId: callWeb, toUserId: bravoShadow.id, offer: { type: 'offer', sdp: 'v=0 web-order-offer' }, callType: 'audio',
    callerUserId: alpha.user.id, callerName: 'ALPHA',
  });
  for (const c of ['w1', 'w2']) {
    wsAlpha.send('webrtc_ice_candidate', { callId: callWeb, targetUserId: bravoShadow.id, candidate: { candidate: `candidate:${c}`, sdpMLineIndex: 0, sdpMid: '0' } });
  }
  wsAlpha.send('initiate_call', { callId: callWeb, toUserId: bravoShadow.id, callType: 'audio', fromUserId: alpha.user.id, fromUserName: 'ALPHA' });
  check('web order: BRAVO rings', await wsBravo.waitFor((e) => e.type === 'incoming_call' && e.payload.callId === callWeb));
  await wsBravo.waitFor((e) => e.type === 'webrtc_ice_candidate' && e.payload.candidate?.candidate === 'candidate:w2');
  const webOrder = wsBravo.events
    .filter((e) => e.payload?.callId === callWeb)
    .map((e) => (e.type === 'webrtc_ice_candidate' ? e.payload.candidate.candidate : e.type));
  check('web order: the early offer and ICE reach BRAVO after the invitation, in order', JSON.stringify(webOrder) === JSON.stringify(['incoming_call', 'webrtc_offer', 'candidate:w1', 'candidate:w2']), JSON.stringify(webOrder));
  const webOffer = wsBravo.events.find((e) => e.type === 'webrtc_offer' && e.payload.callId === callWeb);
  check('web order: the offer carries the SDP and S2 ids', webOffer?.payload.offer?.sdp === 'v=0 web-order-offer' && webOffer?.payload.fromUserId === alphaOnS2.id, JSON.stringify(webOffer?.payload));
  wsBravo.send('reject_call', { callId: callWeb, toUserId: alphaOnS2.id, reason: 'declined' });
  await wsAlpha.waitFor((e) => e.type === 'call_rejected' && e.payload.callId === callWeb);

  // ── Unanswered call: the caller's site times it out for both sides ──
  const wsCharlie = await connect(charlie);
  const call2 = `call_e2e_${Date.now()}_unanswered`;
  wsAlpha.send('initiate_call', { callId: call2, toUserId: charlieShadow.id, callType: 'audio', fromUserName: 'ALPHA' });
  check('CHARLIE rings', await wsCharlie.waitFor((e) => e.type === 'incoming_call' && e.payload.callId === call2));
  console.log('Waiting for the 30s ring timeout ...');
  const missed2 = await wsAlpha.waitFor((e) => e.type === 'call_missed' && e.payload.callId === call2, 40000);
  check('unanswered call: ALPHA gets call_missed (timeout)', missed2?.payload.reason === 'timeout', JSON.stringify(missed2?.payload));
  const calleeMissed2 = await wsCharlie.waitFor((e) => e.type === 'call_missed' && e.payload.callId === call2, 5000);
  check('unanswered call: CHARLIE on S2 gets call_missed with the caller name', calleeMissed2?.payload.fromUserName === 'ALPHA', JSON.stringify(calleeMissed2?.payload));
  check('online callee: caller is not told "offline"', !wsAlpha.events.some((e) => e.type === 'call_progress' && e.payload.callId === call2));
  check('unanswered call recorded as missed on S2', (await historyOf(charlie, call2))?.status === 'missed');
  // call1 was answered before call2 started, so its own timeout has passed by now
  check('answered call is not timed out', ![...wsAlpha.events, ...wsBravo.events].some((e) => e.type === 'call_missed' && e.payload.callId === call1));

  wsAlpha.send('end_call', { callId: call1, toUserId: bravoShadow.id });
  check('BRAVO gets call_ended when ALPHA hangs up', await wsBravo.waitFor((e) => e.type === 'call_ended' && e.payload.callId === call1));
  check('ended call recorded on both sites', (await historyOf(alpha, call1))?.status === 'ended' && (await historyOf(bravo, call1))?.status === 'ended');

  // ── Call from S2, declined on S1. The payload claims another caller; the session decides ──
  const call3 = `call_e2e_${Date.now()}_declined`;
  wsBravo.send('initiate_call', { callId: call3, toUserId: alphaOnS2.id, callType: 'audio', fromUserId: charlie.user.id, fromUserName: 'BRAVO' });
  const ring3 = await wsAlpha.waitFor((e) => e.type === 'incoming_call' && e.payload.callId === call3);
  check('ALPHA rings for a call from S2', !!ring3);
  check('caller id comes from the session, not the payload', ring3?.payload.fromUserId === bravoShadow.id, JSON.stringify(ring3?.payload));
  wsAlpha.send('reject_call', { callId: call3, toUserId: bravoShadow.id, reason: 'declined' });
  check('BRAVO gets call_rejected', await wsBravo.waitFor((e) => e.type === 'call_rejected' && e.payload.callId === call3));
  check('declined call recorded on both sites', (await historyOf(bravo, call3))?.status === 'declined' && (await historyOf(alpha, call3))?.status === 'missed');

  // ── Peers cannot forge call signals ──
  const forged = await peerEvents('S1', 'S2', [{
    id: crypto.randomUUID(), type: 'call.signal',
    payload: { from: { site: 'S1', id: alpha.user.id }, to: { site: 'S1', id: alpha.user.id }, signal: { type: 'incoming_call', callId: 'call_forged' } },
  }]);
  check('a site cannot signal for another site\'s users', forged.json?.results?.[0]?.ok === false, JSON.stringify(forged.json));
  await peerEvents('S1', 'S2', [{
    id: crypto.randomUUID(), type: 'call.signal',
    payload: { from: { site: 'S2', id: bravo.user.id }, to: { site: 'S1', id: alpha.user.id }, signal: { type: 'call_ended', callId: call2 } },
  }]);
  await sleep(1000);
  check('a signal for someone else\'s call is dropped', !wsAlpha.events.some((e) => e.type === 'call_ended' && e.payload.callId === call2));
  wsCharlie.close();

  // ── Presence offline ──
  wsBravo.close();
  check('BRAVO offline is pushed to ALPHA', await wsAlpha.waitFor((e) => e.type === 'user_status' && e.payload.userId === bravoShadow.id && e.payload.status === 'offline'));

  // A call that is still ringing when S2 goes away (BRAVO is offline: S2 sends a push)
  const call4 = `call_e2e_${Date.now()}_ringing`;
  wsAlpha.send('initiate_call', { callId: call4, toUserId: bravoShadow.id, callType: 'audio', fromUserName: 'ALPHA' });
  const progress4 = await wsAlpha.waitFor((e) => e.type === 'call_progress' && e.payload.callId === call4, 3000);
  check('calling an offline user on S2: caller is told at once', progress4?.payload.state === 'callee_offline', JSON.stringify(progress4?.payload));

  // ── Store-and-forward while S2 is down ──
  console.log('Stopping S2 ...');
  await stopSite('S2');
  const pendingMsg = await api('S1', alpha.token, 'POST', '/api/messages', { conversationId: dm.json.id, content: 'Pesan saat Site 2 mati' });
  check('message while S2 is down is pending', pendingMsg.json?.deliveryStatus === 'pending');
  check('link goes to connecting', await wsAlpha.waitFor((e) => e.type === 'site_status' && e.payload.status === 'connecting', 10000));
  check('then to disconnected after the tolerance window', await wsAlpha.waitFor((e) => e.type === 'site_status' && e.payload.status === 'disconnected', 20000));
  const shadowDown = await shadowOf('S1', alpha, 'B200@S2');
  check('S2 users shown with siteStatus disconnected', shadowDown?.siteStatus === 'disconnected' && shadowDown?.status === 'offline');
  const failed4 = await wsAlpha.waitFor((e) => e.type === 'call_failed' && e.payload.callId === call4, 5000);
  check('ringing call fails when the site disconnects', failed4?.payload.reason === 'site_unreachable', JSON.stringify(failed4?.payload));

  const call5 = `call_e2e_${Date.now()}_unreachable`;
  wsAlpha.send('initiate_call', { callId: call5, toUserId: bravoShadow.id, callType: 'video', fromUserName: 'ALPHA' });
  const failed5 = await wsAlpha.waitFor((e) => e.type === 'call_failed' && e.payload.callId === call5, 5000);
  check('calling a user of a disconnected site fails at once', failed5?.payload.reason === 'site_unreachable', JSON.stringify(failed5?.payload));
  check('failed call is kept in ALPHA\'s history', (await historyOf(alpha, call5))?.status === 'cancelled');

  console.log('Restarting S2 ...');
  check('S2 restarted', await startSite('S2'));
  check('link back to connected', await wsAlpha.waitFor((e) => e.type === 'site_status' && e.payload.status === 'connected', 30000));
  check('queued message accepted by S2 -> sent', await wsAlpha.waitFor((e) => e.type === 'message_status' && e.payload.messageIds?.includes(pendingMsg.json.id) && e.payload.deliveryStatus === 'sent', 20000));

  const bravo2 = await account('S2', 'B200', 'BRAVO'); // sessions are in memory: log in again
  const wsBravo2 = await connect(bravo2);
  check('BRAVO connects -> ALPHA sees delivered', await wsAlpha.waitFor((e) => e.type === 'message_status' && e.payload.messageIds?.includes(pendingMsg.json.id) && e.payload.deliveryStatus === 'delivered', 15000));
  const history = await api('S2', bravo2.token, 'GET', `/api/conversations/${bravoConvId}/messages`);
  check('queued message is in BRAVO\'s history', JSON.stringify(history.json).includes('Pesan saat Site 2 mati'));

  // ── Member removal propagates ──
  await api('S1', alpha.token, 'DELETE', `/api/groups/${group.json.id}/members/${charlieShadow.id}`);
  const removed = await until(async () => {
    const res = await api('S2', bravo2.token, 'GET', `/api/conversations/${groupOnS2.id}/members`);
    return Array.isArray(res.json) && !res.json.some((m) => m.userId === charlie.user.id) ? res.json : null;
  });
  check('removing a member on S1 removes them on S2', !!removed);

  wsAlpha.close(); wsBravo2.close();
}

try {
  await main();
} catch (error) {
  check('test run completed without exceptions', false, error.stack);
} finally {
  await stopSite('S1');
  await stopSite('S2');
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
