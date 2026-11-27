// Runs N local VCOMM sites in one terminal, for trying federation and pairing on one machine.
// DEVELOPMENT ONLY. Seed the databases first with scripts/seed-sites.ts and build the web client
// once (npx vite build).
//
//   node scripts/run-sites.mjs                         5 sites on ports 5101-5105
//   node scripts/run-sites.mjs --sites 3
//   node scripts/run-sites.mjs --host 192.168.1.10     address other sites and phones use
//   node scripts/run-sites.mjs --base-port 5200        sites on 5201, 5202, ...
//   node scripts/run-sites.mjs --degrade 3:slow,5:flaky   start with a bad link on S3 and S5
//   node scripts/run-sites.mjs --registry              list the sites from a stand-in master IP registry
//
// Bad link (like a congested Starlink): press a site's number while running to cycle its link
//   normal -> slow -> flaky -> down -> flap -> normal      (0 = everything normal, ? = status)
//   slow  1.5-4 s delay, a few lost      flaky  up to 2.5 s delay, 1 in 3 lost
//   down  nothing gets through           flap   25 s fine, 20 s down, repeating
// Only traffic between sites is affected; people still reach their own site.
//
// Postgres login comes from DATABASE_URL in .env (or SEED_PG_URL / PGPASSWORD), see dev-pg-url.mjs.
//
// The sites start unpaired: log in as each site's admin and pair them in Admin -> Federasi.
// With --registry a stand-in master IP registry (like master-site, GET /api/v1/apps/chat) lists
// every site: Admin -> Federasi shows them, tests a site and connects it with a pairing code. Edit
// the registry file it prints (add, remove or change a site); press r to take the registry down or
// up again.
// Ctrl+C stops every site.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveAdminUrl } from './dev-pg-url.mjs';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COLORS = [36, 33, 35, 32, 34, 31, 96, 93, 95];

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
}

const sites = Number(arg('sites', 5));
const BASE_PORT = Number(arg('base-port', 5100)); // site i listens on BASE_PORT + i
const host = arg('host', '127.0.0.1');
const useRegistry = process.argv.includes('--registry');
const REGISTRY_PORT = BASE_PORT + 90;
const adminUrl = resolveAdminUrl();

if (!Number.isInteger(sites) || sites < 1 || sites > 9) {
  console.error('--sites must be between 1 and 9');
  process.exit(1);
}
const hasClient = ['server/public', 'dist/public'].some((dir) => fs.existsSync(path.join(WEB, dir, 'index.html')));
if (!hasClient) {
  console.error('Web client not built. Run once: npx vite build');
  process.exit(1);
}

function databaseUrl(database) {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

const MODES = ['off', 'slow', 'flaky', 'down', 'flap'];
const simDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcomm-sites-sim-'));
const simFile = (i) => path.join(simDir, `S${i}.json`);
const simModes = new Map();

function setLinkMode(i, mode) {
  simModes.set(i, mode);
  fs.writeFileSync(simFile(i), JSON.stringify({ mode }));
}

function describeLinks() {
  const bad = [...simModes].filter(([, mode]) => mode !== 'off').map(([i, mode]) => `S${i}=${mode}`);
  return bad.length ? `bad links: ${bad.join(' ')}` : 'all links normal';
}

for (let i = 1; i <= sites; i++) setLinkMode(i, 'off');
for (const entry of String(arg('degrade', '')).split(',').filter(Boolean)) {
  const [site, mode = 'flaky'] = entry.split(':');
  if (!MODES.includes(mode) || !(Number(site) >= 1 && Number(site) <= sites)) {
    console.error(`--degrade ${entry}: use <site>:<${MODES.join('|')}>, e.g. 3:slow`);
    fs.rmSync(simDir, { recursive: true, force: true });
    process.exit(1);
  }
  setLinkMode(Number(site), mode);
}

// ─── Stand-in master IP registry (--registry) ───
const registryFile = path.join(simDir, 'registry.json');
let registryUp = true;
let registryServer = null;
if (useRegistry) {
  const ip = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : '127.0.0.1';
  const list = {};
  for (let i = 1; i <= sites; i++) list[`S${i}`] = { siteName: `Site ${i}`, ip, port: BASE_PORT + i, note: null };
  fs.writeFileSync(registryFile, JSON.stringify(list, null, 2));
  registryServer = http.createServer((req, res) => {
    if (!registryUp) { req.socket.destroy(); return; }
    if (req.url !== '/api/v1/apps/chat') { res.writeHead(404).end(); return; }
    let entries = {};
    try { entries = JSON.parse(fs.readFileSync(registryFile, 'utf8')); } catch { /* being edited */ }
    const sitesList = Object.entries(entries).map(([siteCode, entry]) => ({ siteCode, ...entry }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', data: { appKey: 'chat', sites: sitesList } }));
  }).listen(REGISTRY_PORT, '127.0.0.1');

}

const children = [];
for (let i = 1; i <= sites; i++) {
  const code = `S${i}`;
  const port = BASE_PORT + i;
  const child = spawn(process.execPath, [path.join(WEB, 'node_modules/tsx/dist/cli.mjs'), 'server/index.ts'], {
    cwd: WEB,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOST: '0.0.0.0',
      HTTPS_ENABLED: 'false',
      DATABASE_URL: databaseUrl(`vcomm_s${i}`),
      SESSION_SECRET: `dev-session-secret-${code}`,
      GOTIFY_URL: 'http://127.0.0.1:9',
      FEDERATION_ENABLED: 'true',
      FEDERATION_SITE_CODE: code,
      FEDERATION_SITE_NAME: `Site ${i}`,
      FEDERATION_PUBLIC_URL: `http://${host}:${port}`,
      // Peers come only from pairing: no peers file, no inline list
      FEDERATION_PEERS: '[]',
      // Dev-only link simulation, switched live from this terminal
      FEDERATION_NETWORK_SIM_FILE: simFile(i),
      // The seeded site admin (scripts/seed-sites.ts) becomes super admin if the site has none,
      // so pairing (super admin only) works on databases seeded before that rule
      BOOTSTRAP_SUPER_ADMIN_NRP: `10${String(i).repeat(5)}`,
      ...(useRegistry ? {
        FEDERATION_REGISTRY_URL: `http://127.0.0.1:${REGISTRY_PORT}/api/v1`,
        FEDERATION_REGISTRY_SYNC_MS: '10000',
      } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const prefix = `\x1b[${COLORS[(i - 1) % COLORS.length]}m[${code}]\x1b[0m`;
  for (const stream of [child.stdout, child.stderr]) {
    readline.createInterface({ input: stream }).on('line', (line) => console.log(`${prefix} ${line}`));
  }
  child.on('exit', (exitCode) => console.log(`${prefix} stopped (exit ${exitCode})`));
  children.push(child);
  console.log(`${prefix} http://${host}:${port}  database vcomm_s${i}`);
}

let stopping = false;
function stopAll() {
  if (stopping) return;
  stopping = true;
  console.log('\nStopping all sites...');
  for (const child of children) child.kill();
  registryServer?.close();
  fs.rmSync(simDir, { recursive: true, force: true });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);

console.log(`
Bad link keys: 1-${sites} = cycle that site's link, 0 = all normal, ? = status. ${describeLinks()}`);
if (useRegistry) {
  console.log(`Registry: http://127.0.0.1:${REGISTRY_PORT}/api/v1/apps/chat  file ${registryFile}  (r = registry down/up)`);
}

// Keyboard shortcuts (only in a real terminal)
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (key) => {
    if (key === '') return stopAll(); // Ctrl+C
    if (key === '?') return console.log(`[link] ${describeLinks()}`);
    if (key === 'r' && useRegistry) {
      registryUp = !registryUp;
      return console.log(`[registry] ${registryUp ? 'up' : 'down (sites keep their last list)'}`);
    }
    if (key === '0') {
      for (let i = 1; i <= sites; i++) setLinkMode(i, 'off');
      return console.log('[link] all links normal');
    }
    const site = Number(key);
    if (Number.isInteger(site) && site >= 1 && site <= sites) {
      const next = MODES[(MODES.indexOf(simModes.get(site)) + 1) % MODES.length];
      setLinkMode(site, next);
      console.log(`[link] S${site} -> ${next}.  ${describeLinks()}`);
    }
  });
}
