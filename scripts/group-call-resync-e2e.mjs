// End-to-end test: a group call stays right on a device with an unstable link (field test at
// Ampera: a phone on the Nexxuz connector missed "X left the call" and kept showing X).
//
// Two real servers, paired. The group is created on S1 (S1 runs its call room) with three S1
// members and one S2 member. Checked:
//   - every participant gets the full list every few seconds (GROUP_CALL_SYNC_MS)
//   - a phone whose app socket dropped (only the native background socket left) gets, after it
//     reconnects, the list without the participant who left meanwhile, and who is online
//   - the same for a participant on S2 (the list comes from S1)
//   - a user without an app socket for CALL_FOREGROUND_GRACE_MS leaves the call
//   - joining again while still listed gets the call state again
//   - asking for the list of an ended call answers group_call_ended
//
//   E2E_DB_S1=postgresql://postgres:secret@localhost:5432/resync_s1 \
//   E2E_DB_S2=postgresql://postgres:secret@localhost:5432/resync_s2 \
//   node scripts/group-call-resync-e2e.mjs
//
// The databases must exist with the current schema (DATABASE_URL=... npx drizzle-kit push).
// Ports: E2E_PORT_BASE+1..2 (default 5701-5702). Server logs: $TMPDIR/vcomm-resync-e2e/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGDIR = path.join(os.tmpdir(), 'vcomm-resync-e2e');
fs.mkdirSync(LOGDIR, { recursive: true });
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 5700);
const SECRET_12 = 'resync-test-secret-s1-s2-0123456789abcdef';
const SYNC_MS = 2000;
const GRACE_MS = 3000;
const SITES = {
  S1: { port: PORT_BASE + 1, db: process.env.E2E_DB_S1, peers: [['S2', SECRET_12]] },
  S2: { port: PORT_BASE + 2, db: process.env.E2E_DB_S2, peers: [['S1', SECRET_12]] },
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
      SESSION_SECRET: `resync-session-secret-${site}`, GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true', FEDERATION_SITE_CODE: site, FEDERATION_SITE_NAME: `Site ${site}`,
      FEDERATION_PUBLIC_URL: base(site),
      FEDERATION_HEARTBEAT_MS: '1000', FEDERATION_FAILURES_BEFORE_DISCONNECT: '3',
      FEDERATION_AUTO_INTRODUCE: 'false',
      GROUP_CALL_SYNC_MS: String(SYNC_MS),
      CALL_FOREGROUND_GRACE_MS: String(GRACE_MS),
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
function openWs(acc, source = 'foreground') {
  const events = [];
  const ws = new WebSocket(`ws://127.0.0.1:${SITES[acc.site].port}/ws`);
  ws.addEventListener('message', (e) => events.push(JSON.parse(e.data)));
  const opened = new Promise((resolve) => ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'auth', payload: { userId: acc.user.id, sessionToken: acc.token, source } }));
    resolve();
  }));
  return {
    opened, events,
    send: (type, p) => ws.send(JSON.stringify({ type, payload: p })),
    waitFor: (pred, ms = 20000) => until(() => events.find(pred), ms, 100),
    // Events after a point in time (index into `events`)
    waitForAfter: (from, pred, ms = 20000) => until(() => events.slice(from).find(pred), ms, 100),
    close: () => ws.close(),
  };
}
const connect = async (acc, source) => { const c = openWs(acc, source); await c.opened; await sleep(300); return c; };
async function userOn(viewer, nrp, wantOnline = false) {
  return until(async () => {
    const res = await api(viewer.site, viewer.token, 'GET', '/api/all-users');
    const user = Array.isArray(res.json) ? res.json.find((u) => u.nrp === nrp) : null;
    return user && (!wantOnline || user.status === 'online') ? user : null;
  }, 30000, 500);
}
const sameIds = (a, b) => Array.isArray(a) && a.length === b.length && b.every((id) => a.includes(id));
const fullList = (callId) => (e) => e.type === 'group_call_participants_update' && e.payload.callId === callId && e.payload.fullSync === true;

async function main() {
  console.log('Starting S1, S2 (paired) ...');
  for (const site of Object.keys(SITES)) check(`${site} started`, await startSite(site));

  const alfa = await account('S1', 'A101', 'ALFA');
  const bravo = await account('S1', 'A102', 'BRAVO');
  const charlie = await account('S1', 'A103', 'CHARLIE');
  const delta = await account('S2', 'D201', 'DELTA');
  check('accounts logged in', alfa.token && bravo.token && charlie.token && delta.token);

  let wsAlfa = await connect(alfa);
  let wsBravo = await connect(bravo);
  // BRAVO's phone also has the native background socket (it keeps the user online)
  const bgBravo = await connect(bravo, 'background');
  const wsCharlie = await connect(charlie);
  let wsDelta = await connect(delta);
  const bgDelta = await connect(delta, 'background');

  const deltaOnS1 = await userOn(alfa, 'D201@S2', true);
  check('DELTA (S2) is online on S1', !!deltaOnS1);

  // ── Presence snapshot after auth ──
  const snapshot = await wsAlfa.waitFor((e) => e.type === 'presence_snapshot');
  check('a new socket gets presence_snapshot', Array.isArray(snapshot?.payload.online), JSON.stringify(snapshot));
  // One app socket per user: reconnecting replaces it, as after a dropped link
  wsAlfa.close();
  await sleep(300);
  wsAlfa = await connect(alfa);
  const snapshot2 = await wsAlfa.waitFor((e) => e.type === 'presence_snapshot');
  const online2 = snapshot2?.payload.online ?? [];
  check('snapshot lists the local users who are online', [bravo.user.id, charlie.user.id].every((id) => online2.includes(id)), JSON.stringify(online2));
  check('snapshot lists the remote user who is online', online2.includes(deltaOnS1.id), JSON.stringify(online2));
  check('background socket gets no snapshot', !bgBravo.events.some((e) => e.type === 'presence_snapshot'));

  // ── Group on S1: ALFA, BRAVO, CHARLIE + DELTA (S2) ──
  const group = await api('S1', alfa.token, 'POST', '/api/conversations', { name: 'Resync', isGroup: true, memberIds: [alfa.user.id, bravo.user.id, charlie.user.id, deltaOnS1.id] });
  check('group created on S1', group.status === 201, JSON.stringify(group.json));
  const gid = group.json.id;
  const gDelta = await until(async () => {
    const res = await api('S2', delta.token, 'GET', '/api/conversations');
    return Array.isArray(res.json) ? res.json.find((c) => c.name === 'Resync') : null;
  });
  check('group appears on S2', !!gDelta);
  const charlieOnS2 = await userOn(delta, 'A103@S1', true);

  const callId = `group_call_${Date.now()}_${alfa.user.id}`;
  wsAlfa.send('start_group_call', { callId, groupId: gid, groupName: 'Resync', callType: 'video', fromUserId: alfa.user.id, fromUserName: 'ALFA' });
  await wsAlfa.waitFor((e) => e.type === 'group_call_initiated' && e.payload.callId === callId);
  wsAlfa.send('join_group_call', { callId, groupId: gid });
  await sleep(300);
  for (const ws of [wsBravo, wsCharlie]) ws.send('join_group_call', { callId, groupId: gid });
  wsDelta.send('join_group_call', { callId, groupId: gDelta.id });
  const all = [alfa.user.id, bravo.user.id, charlie.user.id, deltaOnS1.id];
  const joined = await wsAlfa.waitFor((e) => e.type === 'group_call_participants_update' && e.payload.callId === callId && sameIds(e.payload.participants, all));
  check('all four are in the call', !!joined, JSON.stringify(wsAlfa.events.filter((e) => e.type === 'group_call_participants_update').slice(-1)));

  // ── Periodic full list ──
  const fromAlfa = wsAlfa.events.length;
  const periodic = await wsAlfa.waitForAfter(fromAlfa, fullList(callId), SYNC_MS * 3);
  check('participants get the full list periodically', sameIds(periodic?.payload.participants, all), JSON.stringify(periodic?.payload));
  check('the list carries names', periodic?.payload.participantData?.some((p) => p.userId === charlie.user.id && p.userName === 'CHARLIE'));
  const fromDelta = wsDelta.events.length;
  const periodicDelta = await wsDelta.waitForAfter(fromDelta, fullList(callId), SYNC_MS * 3);
  check('the remote participant gets it too, with ids of S2', periodicDelta?.payload.participants?.includes(charlieOnS2.id) && periodicDelta?.payload.participants?.includes(delta.user.id), JSON.stringify(periodicDelta?.payload));

  // ── BRAVO's app socket drops (background stays), CHARLIE leaves meanwhile ──
  wsBravo.close();
  await sleep(300);
  wsCharlie.send('leave_group_call', { callId, groupId: gid });
  const left = await wsAlfa.waitFor((e) => e.type === 'participant_left' && e.payload.callId === callId && e.payload.userId === charlie.user.id);
  check('ALFA is told CHARLIE left', !!left);
  // BRAVO comes back within the grace period
  wsBravo = await connect(bravo);
  const bravoList = await wsBravo.waitFor(fullList(callId), 5000);
  check('after reconnecting BRAVO gets the full list without CHARLIE', bravoList && !bravoList.payload.participants.includes(charlie.user.id)
    && bravoList.payload.participants.includes(bravo.user.id), JSON.stringify(bravoList?.payload));
  const bravoPresence = await wsBravo.waitFor((e) => e.type === 'presence_snapshot');
  check('and who is online', bravoPresence?.payload.online?.includes(alfa.user.id));
  await sleep(GRACE_MS + 1000);
  check('BRAVO is still in the call (came back within the grace period)', !wsAlfa.events.some((e) => e.type === 'participant_left' && e.payload.userId === bravo.user.id));

  // ── The same for DELTA on S2: the list comes from S1 ──
  wsDelta.close();
  await sleep(300);
  wsDelta = await connect(delta);
  const deltaList = await wsDelta.waitFor(fullList(callId), 5000);
  check('DELTA (S2) gets the list from S1 after reconnecting, without CHARLIE', deltaList && !deltaList.payload.participants.includes(charlieOnS2.id)
    && deltaList.payload.participants.includes(delta.user.id), JSON.stringify(deltaList?.payload));

  // ── Joining again while still listed ──
  const fromBravo = wsBravo.events.length;
  wsBravo.send('join_group_call', { callId, groupId: gid });
  const reInit = await wsBravo.waitForAfter(fromBravo, (e) => e.type === 'initiate_group_webrtc' && e.payload.callId === callId, 5000);
  check('joining again while still listed gets initiate_group_webrtc', !!reInit);

  // ── BRAVO's app socket stays away: BRAVO leaves the call after the grace period ──
  wsBravo.close();
  const gone = await wsAlfa.waitFor((e) => e.type === 'participant_left' && e.payload.callId === callId && e.payload.userId === bravo.user.id, GRACE_MS + 5000);
  check('without an app socket BRAVO leaves the call after the grace period', !!gone);
  const presenceAfter = await userOn(alfa, 'A102', false);
  check('BRAVO stays online (background socket)', presenceAfter?.status === 'online', JSON.stringify(presenceAfter));

  // ── Request after the call ended ──
  wsDelta.send('leave_group_call', { callId, groupId: gDelta.id });
  const ended = await wsAlfa.waitFor((e) => e.type === 'group_call_ended' && e.payload.callId === callId, 10000);
  check('the call ends when only ALFA is left', !!ended);
  const fromAlfa2 = wsAlfa.events.length;
  wsAlfa.send('request_group_participants', { callId, groupId: gid });
  const noOne = await wsAlfa.waitForAfter(fromAlfa2, (e) => e.type === 'group_call_ended' && e.payload.callId === callId, 5000);
  check('asking for the list of an ended call answers group_call_ended', noOne?.payload.reason === 'no_participants', JSON.stringify(noOne?.payload));
  const lateList = wsAlfa.events.slice(fromAlfa2).find(fullList(callId));
  check('no list for an ended call', !lateList);

  for (const ws of [wsAlfa, wsCharlie, wsDelta, bgBravo, bgDelta]) ws.close();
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
