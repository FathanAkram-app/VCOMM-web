// Postgres admin connection for the local multi-site scripts (seed-sites.ts, run-sites.mjs).
// DEVELOPMENT ONLY. Order: SEED_PG_URL, then the server and credentials of DATABASE_URL in .env,
// then postgres@localhost. PGPASSWORD fills in a missing password.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function envFileDatabaseUrl() {
  const file = path.join(WEB, '.env');
  if (!fs.existsSync(file)) return undefined;
  return dotenv.parse(fs.readFileSync(file)).DATABASE_URL;
}

/** Connection to the `postgres` database; exits with a hint when no password can be found. */
export function resolveAdminUrl() {
  const source = process.env.SEED_PG_URL ?? envFileDatabaseUrl() ?? 'postgresql://postgres@localhost:5432/postgres';
  const url = new URL(source);
  url.pathname = '/postgres';
  if (!url.password && process.env.PGPASSWORD) url.password = process.env.PGPASSWORD;
  if (!url.password) {
    console.error(
      'No Postgres password. Put DATABASE_URL in .env, or set one of:\n' +
        '  $env:PGPASSWORD = "<password>"\n' +
        '  $env:SEED_PG_URL = "postgresql://postgres:<password>@localhost:5432/postgres"',
    );
    process.exit(1);
  }
  return url.toString();
}
