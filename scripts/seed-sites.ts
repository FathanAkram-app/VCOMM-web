/**
 * Creates N local site databases (vcomm_s1 … vcomm_sN) filled with test data, for trying
 * federation and pairing on one machine. DEVELOPMENT ONLY: every database is dropped first.
 *
 *   npx tsx scripts/seed-sites.ts                       (5 sites)
 *   npx tsx scripts/seed-sites.ts --sites 3
 *
 * Postgres login comes from DATABASE_URL in .env (or SEED_PG_URL / PGPASSWORD), see dev-pg-url.mjs.
 *
 * Every site gets an admin, five personnel of its own, two personnel that exist on every site
 * with the same NRP (as when the same data is injected everywhere), a group and a few chats.
 * Then run the sites with scripts/run-sites.mjs and pair them on the admin page (Admin -> Federasi).
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
// @ts-expect-error plain JavaScript helper shared with run-sites.mjs
import { resolveAdminUrl } from './dev-pg-url.mjs';
import { conversationMembers, conversations, messages, users } from '../shared/schema';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = '12345678';
const NATO = ['ALFA', 'BRAVO', 'CHARLIE', 'DELTA', 'ECHO', 'FOXTROT', 'GOLF', 'HOTEL', 'INDIA'];
const RANKS = ['Serda', 'Sertu', 'Serka', 'Letda', 'Lettu'];
const FIRST_NAMES = ['Andi', 'Budi', 'Citra', 'Dimas', 'Eko', 'Fajar', 'Gita', 'Hendra', 'Irfan', 'Joko'];

/** The same NRPs on every site, like the real deployment where all servers get the same data. */
const SHARED_PERSONNEL = [
  { nrp: '1090001', callsign: 'DANSATGAS', fullName: 'Kolonel Arif Wibowo', rank: 'Kolonel', branch: 'TNI AD' },
  { nrp: '1090002', callsign: 'PASI-OPS', fullName: 'Mayor Rina Kusuma', rank: 'Mayor', branch: 'TNI AD' },
];

/** Site i: admin 10iiiii (S1 = 1011111), personnel 10i0001 … 10i0005. */
const adminNrp = (site: number) => `10${String(site).repeat(5)}`;
const personnelNrp = (site: number, index: number) => `10${site}000${index}`;

function parseArgs() {
  const index = process.argv.indexOf('--sites');
  const sites = index > 0 ? Number(process.argv[index + 1]) : 5;
  if (!Number.isInteger(sites) || sites < 1 || sites > NATO.length) {
    throw new Error(`--sites must be between 1 and ${NATO.length}`);
  }
  const adminUrl: string = resolveAdminUrl();
  return { sites, adminUrl };
}

function siteDatabaseUrl(adminUrl: string, database: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

function run(label: string, args: string[], databaseUrl: string): void {
  const result = spawnSync(process.execPath, args, {
    cwd: WEB,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf-8',
  });
  if (result.status !== 0) {
    throw new Error(`${label} failed:\n${result.stdout}\n${result.stderr}`);
  }
}

async function recreateDatabase(adminUrl: string, database: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${database}"`);
  } finally {
    await client.end();
  }
}

async function seedSite(siteNumber: number, databaseUrl: string, passwordHash: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const db = drizzle(pool);
  const nato = NATO[siteNumber - 1];
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);

  try {
    const local = Array.from({ length: 5 }, (_, i) => ({
      nrp: personnelNrp(siteNumber, i + 1),
      callsign: `${nato}-0${i + 1}`,
      fullName: `${RANKS[i]} ${FIRST_NAMES[(siteNumber + i) % FIRST_NAMES.length]} ${nato[0]}${nato.slice(1).toLowerCase()}`,
      rank: RANKS[i],
      branch: 'TNI AD',
    }));
    const admin = { nrp: adminNrp(siteNumber), callsign: `ADMIN-${nato}`, fullName: `Admin Site ${siteNumber}`, rank: 'Kapten', branch: 'TNI AD', role: 'super_admin' }; // pairing needs a super admin

    const inserted = await db
      .insert(users)
      .values([admin, ...local, ...SHARED_PERSONNEL].map((user) => ({ role: 'user', ...user, password: passwordHash })))
      .returning({ id: users.id, nrp: users.nrp, callsign: users.callsign });
    const byNrp = new Map(inserted.map((user) => [user.nrp, user]));
    const personnel = local.map((user) => byNrp.get(user.nrp)!);
    const dansatgas = byNrp.get(SHARED_PERSONNEL[0].nrp)!;

    // A group with every local personnel and the commander
    const chats: { members: number[]; name?: string; lines: [number, string][] }[] = [
      {
        name: `Regu ${nato[0]}${nato.slice(1).toLowerCase()}`,
        members: [dansatgas.id, ...personnel.map((p) => p.id)],
        lines: [
          [dansatgas.id, `Selamat pagi Regu ${nato}. Laporkan kesiapan.`],
          [personnel[0].id, `${personnel[0].callsign} siap, posisi di pos 1.`],
          [personnel[1].id, `${personnel[1].callsign} siap, perangkat komunikasi normal.`],
          [personnel[2].id, `${personnel[2].callsign} siap.`],
        ],
      },
      {
        members: [personnel[0].id, personnel[1].id],
        lines: [
          [personnel[0].id, 'Cek jaringan Starlink di pos 1, ada gangguan?'],
          [personnel[1].id, 'Aman, sinyal stabil.'],
        ],
      },
      {
        members: [dansatgas.id, personnel[0].id],
        lines: [
          [dansatgas.id, 'Kirim laporan situasi sebelum jam 12.'],
          [personnel[0].id, 'Siap, laksanakan.'],
        ],
      },
    ];

    for (const chat of chats) {
      const lastLine = chat.lines[chat.lines.length - 1];
      const [conversation] = await db
        .insert(conversations)
        .values({
          createdById: chat.members[0],
          isGroup: !!chat.name,
          name: chat.name ?? null,
          classification: 'UNCLASSIFIED',
          lastMessage: lastLine[1],
          lastMessageTime: at(1),
        })
        .returning({ id: conversations.id });

      await db.insert(conversationMembers).values(
        chat.members.map((userId, index) => ({
          conversationId: conversation.id,
          userId,
          role: chat.name && index === 0 ? 'admin' : 'member',
        })),
      );
      await db.insert(messages).values(
        chat.lines.map(([senderId, content], index) => ({
          conversationId: conversation.id,
          senderId,
          content,
          classification: 'UNCLASSIFIED',
          isRead: true,
          deliveryStatus: 'delivered',
          createdAt: at((chat.lines.length - index) * 5),
        })),
      );
    }

    return { admin, local };
  } finally {
    await pool.end();
  }
}

async function main() {
  const { sites, adminUrl } = parseArgs();
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  const summary: { site: string; database: string; admin: string; personnel: string }[] = [];

  for (let i = 1; i <= sites; i++) {
    const database = `vcomm_s${i}`;
    const databaseUrl = siteDatabaseUrl(adminUrl, database);
    process.stdout.write(`S${i}: database ${database} ... `);

    await recreateDatabase(adminUrl, database);
    run('Schema push', [path.join(WEB, 'node_modules/drizzle-kit/bin.cjs'), 'push', '--force'], databaseUrl);
    run('Branch and rank seed', [path.join(WEB, 'node_modules/tsx/dist/cli.mjs'), 'server/seed.ts'], databaseUrl);
    const { admin, local } = await seedSite(i, databaseUrl, passwordHash);

    summary.push({
      site: `S${i}`,
      database,
      admin: `${admin.nrp} (${admin.callsign})`,
      personnel: `${local[0].nrp}-${local[local.length - 1].nrp} (${local[0].callsign}..${local[local.length - 1].callsign})`,
    });
    console.log('done');
  }

  console.log(`\nAll accounts use password "${PASSWORD}". On every site: ${SHARED_PERSONNEL.map((p) => `${p.nrp} (${p.callsign})`).join(', ')}.`);
  console.table(summary);
  console.log('Next: npx vite build (once), then node scripts/run-sites.mjs');
}

main().catch((error) => {
  console.error('\nSeeding failed:', error.message ?? error);
  process.exit(1);
});
