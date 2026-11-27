// End-to-end test of group calls across sites: three real servers, all paired with each other.
// The group is created on S1, so S1 runs its call room. CHARLIE (S3) starts the call, BRAVO (S2)
// joins: commands go to S1, the room's messages come back to S2 and S3, and offer/answer/ICE go
// straight from S2 to S3.
//
//   E2E_DB_S1=postgresql://postgres:secret@localhost:5432/gcall_s1 \
//   E2E_DB_S2=postgresql://postgres:secret@localhost:5432/gcall_s2 \
//   E2E_DB_S3=postgresql://postgres:secret@localhost:5432/gcall_s3 \
//   node scripts/federation-group-call-e2e.mjs
//
// The databases must exist with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Ports: E2E_PORT_BASE+1..3 (default 5601-5603). Server logs: $TMPDIR/vcomm-group-call-e2e/.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-group-call-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 5600);
const SECRET_12 = 'gcall-test-secret-s1-s2-0123456789abcdef';
const SECRET_13 = 'gcall-test-secret-s1-s3-0123456789abcdef';
const SECRET_23 = 'gcall-test-secret-s2-s3-0123456789abcdef';
const SITES = {
  S1: { port: PORT_BASE + 1, db: process.env.E2E_DB_S1, peers: [['S2', SECRET_12], ['S3', SECRET_13]] },
  S2: { port: PORT_BASE + 2, db: process.env.E2E_DB_S2, peers: [['S1', SECRET_12], ['S3', SECRET_23]] },
  S3: { port: PORT_BASE + 3, db: process.env.E2E_DB_S3, peers: [['S1', SECRET_13], ['S2', SECRET_23]] },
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
      SESSION_SECRET: `gcall-session-secret-${site}`, GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true', FEDERATION_SITE_CODE: site, FEDERATION_SITE_NAME: `Site ${site}`,
      FEDERATION_PUBLIC_URL: base(site),
      FEDERATION_HEARTBEAT_MS: '1000', FEDERATION_FAILURES_BEFORE_DISCONNECT: '3',
      // Sites stay connected only through S1: no automatic direct link (federation/introduction.ts)
      FEDERATION_AUTO_INTRODUCE: 'false',
      GROUP_CALL_RING_TIMEOUT_MS: process.env.GROUP_CALL_RING_TIMEOUT_MS ?? '3000',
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
async function api(site, token, method, url, body) {
  const headers = {};
  if (token) headers['X-Session-Token'] = token;
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${base(site)}${url}`, { method, headers, body: payload });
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
async function userOn(viewer, nrp, wantOnline = false) {
  return until(async () => {
    const res = await api(viewer.site, viewer.token, 'GET', '/api/all-users');
    const user = Array.isArray(res.json) ? res.json.find((u) => u.nrp === nrp) : null;
    return user && (!wantOnline || user.status === 'online') ? user : null;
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
const sameIds = (a, b) => Array.isArray(a) && a.length === b.length && b.every((id) => a.includes(id));

async function main() {
  console.log('Starting S1, S2, S3 (all paired) ...');
  for (const site of Object.keys(SITES)) check(`${site} started`, await startSite(site));

  const alfa = await account('S1', 'A100', 'ALFA');
  const bravo = await account('S2', 'B200', 'BRAVO');
  const charlie = await account('S3', 'C300', 'CHARLIE');
  check('accounts logged in', alfa.token && bravo.token && charlie.token);

  const wsAlfa = await connect(alfa);
  const wsBravo = await connect(bravo);
  const wsCharlie = await connect(charlie);

  // Everyone sees everyone online (the room counts remote members by their presence)
  const bravoOnS1 = await userOn(alfa, 'B200@S2', true);
  const charlieOnS1 = await userOn(alfa, 'C300@S3', true);
  const charlieOnS2 = await userOn(bravo, 'C300@S3', true);
  const bravoOnS3 = await userOn(charlie, 'B200@S2', true);
  const alfaOnS3 = await userOn(charlie, 'A100@S1', true);
  const alfaOnS2 = await userOn(bravo, 'A100@S1', true);
  check('remote personnel are online on every site', bravoOnS1 && charlieOnS1 && charlieOnS2 && bravoOnS3 && alfaOnS3 && alfaOnS2);

  // ── Group owned by S1 ──
  const group = await api('S1', alfa.token, 'POST', '/api/conversations', { name: 'Call Tiga Site', isGroup: true, memberIds: [alfa.user.id, bravoOnS1.id, charlieOnS1.id] });
  check('ALFA creates a group on S1 with S2 and S3 members', group.status === 201, JSON.stringify(group.json));
  const groupOn = async (acc) => until(async () => {
    const res = await api(acc.site, acc.token, 'GET', '/api/conversations');
    return Array.isArray(res.json) ? res.json.find((c) => c.name === 'Call Tiga Site') : null;
  });
  const g2 = await groupOn(bravo);
  const g3 = await groupOn(charlie);
  check('group appears on S2 and S3', g2 && g3);

  // ── CHARLIE (S3, not the owner) starts an audio group call ──
  const callId = `group_call_${Date.now()}_${charlie.user.id}`;
  wsCharlie.send('start_group_call', { callId, groupId: g3.id, groupName: 'Call Tiga Site', callType: 'audio', fromUserId: charlie.user.id, fromUserName: 'CHARLIE' });

  const initiated = await wsCharlie.waitFor((e) => e.type === 'group_call_initiated' && e.payload.callId === callId);
  check('CHARLIE gets group_call_initiated from S1', !!initiated, JSON.stringify(wsCharlie.events.slice(-3)));
  check('both remote members were invited', initiated?.payload.invitationsSent === 2, JSON.stringify(initiated?.payload));
  check('initiated carries the group id of S3', initiated?.payload.groupId === g3.id);
  check('no "no participants" for CHARLIE', !wsCharlie.events.some((e) => e.type === 'group_call_no_participants'));

  const ringAlfa = await wsAlfa.waitFor((e) => e.type === 'incoming_group_call' && e.payload.callId === callId);
  check('ALFA (S1) rings, caller is CHARLIE\'s id on S1', ringAlfa?.payload.fromUserId === charlieOnS1.id && ringAlfa?.payload.groupId === group.json.id, JSON.stringify(ringAlfa?.payload));
  const ringBravo = await wsBravo.waitFor((e) => e.type === 'incoming_group_call' && e.payload.callId === callId);
  check('BRAVO (S2) rings with ids of S2', ringBravo?.payload.fromUserId === charlieOnS2.id && ringBravo?.payload.groupId === g2.id, JSON.stringify(ringBravo?.payload));
  check('ring keeps call type and caller name', ringBravo?.payload.callType === 'audio' && ringBravo?.payload.fromUserName === 'CHARLIE');

  // ── CHARLIE and BRAVO join ──
  wsCharlie.send('join_group_call', { callId, groupId: g3.id, fromUserId: charlie.user.id });
  await sleep(500);
  wsBravo.send('join_group_call', { callId, groupId: g2.id, fromUserId: bravo.user.id });

  const init = await wsBravo.waitFor((e) => e.type === 'initiate_group_webrtc' && e.payload.callId === callId);
  const initIds = init?.payload.participants?.map((p) => p.userId);
  check('BRAVO gets initiate_group_webrtc with ids of S2', sameIds(initIds, [charlieOnS2.id, bravo.user.id]), JSON.stringify(init?.payload));
  check('participant names come along', init?.payload.participants?.some((p) => p.userId === charlieOnS2.id && p.userName === 'CHARLIE'));
  const update = await wsCharlie.waitFor((e) => e.type === 'group_call_participants_update' && e.payload.callId === callId && e.payload.participants?.includes(bravoOnS3.id));
  check('CHARLIE sees BRAVO join, with ids of S3', sameIds(update?.payload.participants, [charlie.user.id, bravoOnS3.id]), JSON.stringify(update?.payload));

  // ── Offer/answer/ICE straight between S2 and S3 ──
  wsBravo.send('group_webrtc_offer', { callId, targetUserId: charlieOnS2.id, fromUserId: bravo.user.id, offer: { type: 'offer', sdp: 'v=0 gcall-offer' } });
  const offer = await wsCharlie.waitFor((e) => e.type === 'group_webrtc_offer' && e.payload.callId === callId);
  check('CHARLIE gets BRAVO\'s offer', offer?.payload.fromUserId === bravoOnS3.id && offer?.payload.offer?.sdp === 'v=0 gcall-offer', JSON.stringify(offer?.payload));
  wsCharlie.send('group_webrtc_answer', { callId, targetUserId: bravoOnS3.id, fromUserId: charlie.user.id, answer: { type: 'answer', sdp: 'v=0 gcall-answer' } });
  const answer = await wsBravo.waitFor((e) => e.type === 'group_webrtc_answer' && e.payload.callId === callId);
  check('BRAVO gets CHARLIE\'s answer', answer?.payload.fromUserId === charlieOnS2.id && answer?.payload.answer?.sdp === 'v=0 gcall-answer');
  wsBravo.send('group_webrtc_ice_candidate', { callId, targetUserId: charlieOnS2.id, fromUserId: bravo.user.id, candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.2 3478 typ relay', sdpMLineIndex: 0, sdpMid: '0' } });
  const ice = await wsCharlie.waitFor((e) => e.type === 'group_webrtc_ice_candidate' && e.payload.callId === callId);
  check('CHARLIE gets BRAVO\'s ICE candidate', ice?.payload.candidate?.candidate?.includes('typ relay'));
  // A spoofed sender id in the payload is ignored: the server uses the socket's user
  wsBravo.send('group_webrtc_offer', { callId, targetUserId: charlieOnS2.id, fromUserId: 999999, offer: { type: 'offer', sdp: 'v=0 spoof' } });
  const spoof = await wsCharlie.waitFor((e) => e.type === 'group_webrtc_offer' && e.payload.offer?.sdp === 'v=0 spoof', 5000);
  check('sender of a signal is the socket user, not the payload', spoof?.payload.fromUserId === bravoOnS3.id, JSON.stringify(spoof?.payload));

  // ── Rejoin info on a site that does not run the call ──
  const active = await api('S3', charlie.token, 'GET', `/api/conversations/${g3.id}/active-call`);
  check('S3 reports the active call of the group', active.json?.callId === callId && sameIds(active.json?.participants, [charlie.user.id, bravoOnS3.id]), JSON.stringify(active.json));

  // ── Leaving: an answered call with one person left ends for that person too ──
  wsBravo.send('leave_group_call', { callId, groupId: g2.id, fromUserId: bravo.user.id });
  const endedCharlie = await wsCharlie.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === callId);
  check('CHARLIE, left alone, gets group_call_ended (everyone_left)', endedCharlie?.payload.reason === 'everyone_left', JSON.stringify(endedCharlie?.payload));
  check('S1 members get group_call_ended', await wsAlfa.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === callId));
  check('S2 members get group_call_ended', await wsBravo.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === callId && e.payload.groupId === g2.id));
  const after = await until(async () => (await api('S3', charlie.token, 'GET', `/api/conversations/${g3.id}/active-call`)).json === null, 5000, 300);
  check('no active call on S3 afterwards', after);

  // ── Everyone declines: the call ends for the caller too ──
  const declineId = `group_call_${Date.now()}_${charlie.user.id}_decline`;
  wsCharlie.send('start_group_call', { callId: declineId, groupId: g3.id, groupName: 'Call Tiga Site', callType: 'audio', fromUserId: charlie.user.id, fromUserName: 'CHARLIE' });
  await wsCharlie.waitFor((e) => e.type === 'group_call_initiated' && e.payload.callId === declineId);
  wsCharlie.send('join_group_call', { callId: declineId, groupId: g3.id });
  await wsAlfa.waitFor((e) => e.type === 'incoming_group_call' && e.payload.callId === declineId);
  await wsBravo.waitFor((e) => e.type === 'incoming_group_call' && e.payload.callId === declineId);
  wsAlfa.send('reject_group_call', { callId: declineId, groupId: group.json.id, userName: 'ALFA' });
  await sleep(300);
  check('one decline does not end the call yet', !wsCharlie.events.some((e) => e.type === 'group_call_ended' && e.payload.callId === declineId));
  wsBravo.send('reject_group_call', { callId: declineId, groupId: g2.id, userName: 'BRAVO' });
  const declined = await wsCharlie.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === declineId, 10000);
  check('all declined: CHARLIE\'s call ends (all_declined)', declined?.payload.reason === 'all_declined' && !!declined?.payload.message, JSON.stringify(declined?.payload));
  check('all declined: S1 and S2 are told too', await wsAlfa.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === declineId) && await wsBravo.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === declineId));
  check('all declined: no active call on S3', (await api('S3', charlie.token, 'GET', `/api/conversations/${g3.id}/active-call`)).json === null);

  // ── Nobody answers: the call ends after the ring timeout (3 s in this test) ──
  const unansweredId = `group_call_${Date.now()}_${charlie.user.id}_noanswer`;
  wsCharlie.send('start_group_call', { callId: unansweredId, groupId: g3.id, groupName: 'Call Tiga Site', callType: 'audio', fromUserId: charlie.user.id, fromUserName: 'CHARLIE' });
  check('unanswered call rings BRAVO', await wsBravo.waitFor((e) => e.type === 'incoming_group_call' && e.payload.callId === unansweredId));
  const startedAt = Date.now();
  const noAnswer = await wsCharlie.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === unansweredId, 15000);
  check('no answer: CHARLIE\'s call ends (no_answer) after the timeout', noAnswer?.payload.reason === 'no_answer' && Date.now() - startedAt >= 1500, JSON.stringify(noAnswer?.payload));
  check('no answer: BRAVO stops ringing', await wsBravo.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === unansweredId));

  // ── Rejoin: join the running call, nobody is rung again ──
  const rejoinId = `group_call_${Date.now()}_${charlie.user.id}_rejoin`;
  wsCharlie.send('start_group_call', { callId: rejoinId, groupId: g3.id, groupName: 'Call Tiga Site', callType: 'video', fromUserId: charlie.user.id, fromUserName: 'CHARLIE' });
  await wsCharlie.waitFor((e) => e.type === 'group_call_initiated' && e.payload.callId === rejoinId);
  wsCharlie.send('join_group_call', { callId: rejoinId, groupId: g3.id });
  await sleep(300);
  wsBravo.send('join_group_call', { callId: rejoinId, groupId: g2.id });
  await wsBravo.waitFor((e) => e.type === 'initiate_group_webrtc' && e.payload.callId === rejoinId);
  wsAlfa.send('join_group_call', { callId: rejoinId, groupId: group.json.id });
  await wsAlfa.waitFor((e) => e.type === 'initiate_group_webrtc' && e.payload.callId === rejoinId);
  wsBravo.send('leave_group_call', { callId: rejoinId, groupId: g2.id });
  check('BRAVO leaving a 3-person call does not end it', await wsCharlie.waitFor((e) => e.type === 'participant_left' && e.payload.callId === rejoinId));
  const activeS2 = await until(async () => {
    const res = await api('S2', bravo.token, 'GET', `/api/conversations/${g2.id}/active-call`);
    return res.json?.callId === rejoinId ? res.json : null;
  }, 5000, 300);
  check('S2 offers the running call for rejoin, with its call type', activeS2?.callType === 'video' && sameIds(activeS2?.participants, [charlieOnS2.id, alfaOnS2.id]), JSON.stringify(activeS2));
  const ringsBefore = wsAlfa.events.filter((e) => e.type === 'incoming_group_call' && e.payload.callId === rejoinId).length;
  wsBravo.send('join_group_call', { callId: rejoinId, groupId: g2.id });
  const rejoinInit = await wsBravo.waitFor((e) => e.type === 'initiate_group_webrtc' && e.payload.callId === rejoinId && e.payload.participants?.length === 3);
  check('BRAVO rejoins the same call', sameIds(rejoinInit?.payload.participants?.map((p) => p.userId), [charlieOnS2.id, alfaOnS2.id, bravo.user.id]), JSON.stringify(rejoinInit?.payload));
  await sleep(500);
  check('rejoining rings nobody again', wsAlfa.events.filter((e) => e.type === 'incoming_group_call' && e.payload.callId === rejoinId).length === ringsBefore);
  wsBravo.send('leave_group_call', { callId: rejoinId, groupId: g2.id });
  wsAlfa.send('leave_group_call', { callId: rejoinId, groupId: group.json.id });
  const rejoinEnd = await wsCharlie.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === rejoinId);
  check('rejoined call ends when only CHARLIE is left', rejoinEnd?.payload.reason === 'everyone_left', JSON.stringify(rejoinEnd?.payload));

  // ── A group with members of one site only still works as before ──
  const delta = await account('S2', 'D400', 'DELTA');
  const wsDelta = await connect(delta);
  const local = await api('S2', bravo.token, 'POST', '/api/conversations', { name: 'Lokal S2', isGroup: true, memberIds: [bravo.user.id, delta.user.id] });
  check('BRAVO creates a local group on S2', local.status === 201, JSON.stringify(local.json));
  const localCallId = `group_call_${Date.now()}_${bravo.user.id}`;
  wsBravo.send('start_group_call', { callId: localCallId, groupId: local.json.id, groupName: 'Lokal S2', callType: 'video', fromUserId: bravo.user.id, fromUserName: 'BRAVO' });
  const localInit = await wsBravo.waitFor((e) => e.type === 'group_call_initiated' && e.payload.callId === localCallId);
  check('local group call: one invitation', localInit?.payload.invitationsSent === 1, JSON.stringify(localInit?.payload));
  check('local group call: DELTA rings', await wsDelta.waitFor((e) => e.type === 'incoming_group_call' && e.payload.callId === localCallId && e.payload.fromUserId === bravo.user.id));
  wsBravo.send('join_group_call', { callId: localCallId, groupId: local.json.id });
  await sleep(300);
  wsDelta.send('join_group_call', { callId: localCallId, groupId: local.json.id });
  const localWebrtc = await wsDelta.waitFor((e) => e.type === 'initiate_group_webrtc' && e.payload.callId === localCallId);
  check('local group call: DELTA gets both participants', sameIds(localWebrtc?.payload.participants?.map((p) => p.userId), [bravo.user.id, delta.user.id]), JSON.stringify(localWebrtc?.payload));
  check('local group call is not shown on other sites', !wsCharlie.events.some((e) => e.payload?.callId === localCallId) && !wsAlfa.events.some((e) => e.payload?.callId === localCallId));
  wsDelta.send('leave_group_call', { callId: localCallId, groupId: local.json.id });
  wsBravo.send('leave_group_call', { callId: localCallId, groupId: local.json.id });
  check('local group call ends for DELTA', await wsDelta.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === localCallId));
  wsDelta.close();

  // ── Federation guards ──
  // S2 cannot act for a user of S3
  const forged = await signedPost('S1', 'S2', SECRET_12, '/federation/v1/events', {
    events: [{
      id: crypto.randomUUID(), type: 'group_call.command',
      payload: { command: 'start_group_call', callId: 'group_call_forged', from: { site: 'S3', id: charlie.user.id }, conversationGlobalId: group.json.globalId ?? crypto.randomUUID() },
    }],
  });
  const forgedBody = await forged.json().catch(() => null);
  check('a site cannot send group commands for another site\'s user', forgedBody?.results?.[0]?.ok === false, JSON.stringify(forgedBody));
  // Only the owner site may send room messages
  const fakeRoom = await signedPost('S3', 'S2', SECRET_23, '/federation/v1/events', {
    events: [{
      id: crypto.randomUUID(), type: 'group_call.signal',
      payload: { to: { site: 'S3', id: charlie.user.id }, signal: { type: 'group_call_ended', callId: 'group_call_fake', conversationGlobalId: group.json.globalId ?? crypto.randomUUID() } },
    }],
  });
  const fakeRoomBody = await fakeRoom.json().catch(() => null);
  check('a site that does not own the group cannot send room messages', fakeRoomBody?.results?.[0]?.ok === false, JSON.stringify(fakeRoomBody));

  // ── The owner site goes down ──
  await stopSite('S1');
  check('S3 loses S1', await until(async () => (await siteOn(charlie, 'S1'))?.status === 'disconnected', 20000, 500));
  const callId2 = `group_call_${Date.now()}_${charlie.user.id}`;
  wsCharlie.send('start_group_call', { callId: callId2, groupId: g3.id, groupName: 'Call Tiga Site', callType: 'video', fromUserId: charlie.user.id, fromUserName: 'CHARLIE' });
  const refused = await wsCharlie.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === callId2, 10000);
  check('starting a call while the owner site is down is refused', refused?.payload.reason === 'site_unreachable', JSON.stringify(refused?.payload));
  check('BRAVO is not rung for it', !wsBravo.events.some((e) => e.type === 'incoming_group_call' && e.payload.callId === callId2));

  wsAlfa.close();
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
