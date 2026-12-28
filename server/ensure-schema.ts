import fs from 'fs';
import path from 'path';
import { pool } from './db';

const MIGRATION = '003_superadmin_soft_delete_presence.sql';

/**
 * Applies the additive superadmin columns before the server takes requests. Without them every
 * query on `users` fails (login included), and offline installs often skip `drizzle-kit push`.
 */
export async function ensureSchema(): Promise<void> {
  const file = path.join(process.cwd(), 'migrations', MIGRATION);
  await pool.query(fs.readFileSync(file, 'utf-8'));
}
