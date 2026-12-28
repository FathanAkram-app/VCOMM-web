import { ZodError } from 'zod';
import type { CMSStorage } from '../storage-cms';
import { AdminActionError, AdminService } from './admin.service';
import { buildWorkbook, parseWorkbook, type ExcelColumn, type ExcelRow } from './excel.service';
import { createUserSchema, lapsitImportSchema } from '../validators/admin.validator';

export const EXCEL_RESOURCES = ['users', 'ranks', 'branches', 'lapsit'] as const;
export type ExcelResource = (typeof EXCEL_RESOURCES)[number];

export interface ImportResult {
  total: number;
  created: number;
  restored: number;
  skipped: number;
  errors: Array<{ row: number; message: string }>;
}

type Outcome = 'created' | 'restored' | 'skipped';

const col = (key: string, header: string, width = 20, required = false): ExcelColumn => ({ key, header, width, required });

// Export and template share headers, so an exported file can be edited and imported again
const COLUMNS: Record<ExcelResource, ExcelColumn[]> = {
  users: [
    col('nrp', 'NRP', 18, true),
    col('callsign', 'Callsign', 18, true),
    col('password', 'Password', 18),
    col('fullName', 'Nama Lengkap', 28),
    col('rank', 'Pangkat', 20),
    col('branch', 'Kesatuan', 20),
    col('role', 'Role', 14),
  ],
  ranks: [
    col('rankCode', 'Kode', 14, true),
    col('rankName', 'Nama Pangkat', 28, true),
    col('branch', 'Kesatuan', 16, true),
    col('level', 'Level', 8, true),
    col('isOfficer', 'Perwira', 10),
  ],
  branches: [
    col('branchCode', 'Kode', 12, true),
    col('branchName', 'Nama', 18, true),
    col('branchFullName', 'Nama Lengkap', 48, true),
    col('description', 'Deskripsi', 40),
  ],
  lapsit: [
    col('reporterNrp', 'NRP Pelapor', 18, true),
    col('category', 'Kategori', 20, true),
    col('title', 'Judul', 32, true),
    col('content', 'Isi', 60, true),
    col('priority', 'Prioritas', 12),
    col('classification', 'Klasifikasi', 18),
    col('location', 'Lokasi', 24),
    col('status', 'Status', 12),
  ],
};

export class AdminExcelService {
  constructor(private cms: CMSStorage, private admin: AdminService) {}

  template(resource: ExcelResource): Promise<Buffer> {
    return buildWorkbook(resource, COLUMNS[resource], []);
  }

  async export(resource: ExcelResource): Promise<Buffer> {
    const columns = COLUMNS[resource];
    switch (resource) {
      case 'users': {
        const rows = await this.admin.listUsers(false);
        return buildWorkbook(
          resource,
          // Passwords are never exported; the column only exists in the import template
          [...columns.filter((c) => c.key !== 'password'), col('account', 'Status Akun', 14), col('presence', 'Aktif', 10), col('lastSeen', 'Terakhir Aktif', 22)],
          rows.map((u) => ({
            ...u,
            account: u.disabled ? 'Disabled' : 'Enabled',
            presence: u.online ? 'Ya' : 'Tidak',
            lastSeen: u.lastSeenAt ? u.lastSeenAt.toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '',
          })),
        );
      }
      case 'ranks': {
        const rows = await this.cms.getAllRanks();
        return buildWorkbook(resource, columns, rows.map((r) => ({ ...r, level: String(r.level), isOfficer: r.isOfficer ? 'Ya' : 'Tidak' })));
      }
      case 'branches':
        return buildWorkbook(resource, columns, await this.cms.getAllBranches());
      case 'lapsit': {
        const rows = await this.cms.getAllLapsitReports();
        return buildWorkbook(
          resource,
          [...columns, col('reporterName', 'Nama Pelapor'), col('createdAt', 'Tanggal', 22)],
          rows.map((r) => ({
            ...r,
            category: r.categoryName,
            content: r.details,
            createdAt: r.createdAt ? r.createdAt.toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '',
          })),
        );
      }
    }
  }

  /** Each row is applied on its own; bad rows are reported and do not stop the others. */
  async import(resource: ExcelResource, buffer: Buffer, req: any): Promise<ImportResult> {
    const rows = await parseWorkbook(buffer, COLUMNS[resource]);
    const handler = await this.rowHandler(resource, req);
    const result: ImportResult = { total: rows.length, created: 0, restored: 0, skipped: 0, errors: [] };

    for (const row of rows) {
      try {
        result[await handler(row)]++;
      } catch (error) {
        result.errors.push({ row: row.rowNumber, message: this.describe(error) });
      }
    }

    await this.admin.log(req, 'IMPORT_EXCEL', resource, '-', {
      total: result.total, created: result.created, restored: result.restored,
      skipped: result.skipped, errors: result.errors.length,
    });
    return result;
  }

  private describe(error: unknown): string {
    if (error instanceof ZodError) return error.errors.map((e) => e.message).join('; ');
    if (error instanceof AdminActionError) return error.message;
    console.error('[Excel import] Row failed:', error);
    return 'Gagal disimpan ke database';
  }

  private async rowHandler(resource: ExcelResource, req: any): Promise<(row: ExcelRow) => Promise<Outcome>> {
    switch (resource) {
      case 'users':
        return async ({ values }) => {
          // An account that already exists is left as it is (import never overwrites passwords)
          const existing = values.nrp ? await this.cms.findUserByNrp(values.nrp) : undefined;
          if (existing && !existing.deletedAt) return 'skipped';
          return (await this.admin.createUser(createUserSchema.parse(values), req)).outcome;
        };
      case 'ranks':
        return async ({ values }) => {
          const existing = values.rankCode ? await this.cms.getRankByCode(values.rankCode) : undefined;
          if (existing && !existing.deletedAt) return 'skipped';
          await this.admin.createRank(values, req);
          return existing ? 'restored' : 'created';
        };
      case 'branches':
        return async ({ values }) => {
          const existing = values.branchCode ? await this.cms.getBranchByCode(values.branchCode) : undefined;
          if (existing && !existing.deletedAt) return 'skipped';
          await this.admin.createBranch(values, req);
          return existing ? 'restored' : 'created';
        };
      case 'lapsit': {
        const categories = new Map(
          (await this.cms.getLapsitCategories()).map((c) => [c.name.trim().toLowerCase(), c.id]),
        );
        const key = (reporterId: number, title: string, content: string) => JSON.stringify([reporterId, title, content]);
        const seen = new Set((await this.cms.getAllLapsitReports()).map((r) => key(r.reporterId, r.title, r.details)));
        return async ({ values }) => {
          const input = lapsitImportSchema.parse(values);
          const reporter = await this.cms.findUserByNrp(input.reporterNrp);
          if (!reporter || reporter.deletedAt) throw new AdminActionError(400, `NRP pelapor ${input.reporterNrp} tidak terdaftar`);
          // Importing the same file twice must not duplicate reports
          if (seen.has(key(reporter.id, input.title, input.content))) return 'skipped';

          let categoryId = categories.get(input.category.toLowerCase());
          if (!categoryId) {
            categoryId = (await this.cms.createLapsitCategory(input.category, this.admin.actorOf(req).id)).id;
            categories.set(input.category.toLowerCase(), categoryId);
          }
          await this.cms.insertLapsitReport({
            categoryId,
            title: input.title,
            content: input.content,
            reportedById: reporter.id,
            priority: input.priority,
            classification: input.classification,
            status: input.status,
            location: input.location || null,
          });
          seen.add(key(reporter.id, input.title, input.content));
          return 'created';
        };
      }
    }
  }
}
