import { Request, Response } from 'express';
import { ZodError } from 'zod';
import { AdminActionError, AdminService } from '../services/admin.service';
import { AdminExcelService, EXCEL_RESOURCES, type ExcelResource } from '../services/admin-excel.service';
import { ExcelFormatError } from '../services/excel.service';
import { createUserSchema, idListSchema, updateUserSchema } from '../validators/admin.validator';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Runs an action and turns refusals into readable answers. */
const handle = (label: string, action: (req: any, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await action(req, res);
      if (!res.headersSent) res.json(result ?? { message: 'OK' });
    } catch (error) {
      if (error instanceof AdminActionError) {
        res.status(error.status).json({ message: error.message });
      } else if (error instanceof ZodError) {
        res.status(400).json({ message: error.errors.map((e) => e.message).join('; ') });
      } else if (error instanceof ExcelFormatError) {
        res.status(400).json({ message: error.message });
      } else {
        console.error(`[Admin] ${label} failed:`, error);
        res.status(500).json({ message: `Gagal: ${label}` });
      }
    }
  };

const idOf = (req: Request) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new AdminActionError(400, 'ID tidak valid');
  return id;
};

const resourceOf = (req: Request): ExcelResource => {
  const resource = req.params.resource as ExcelResource;
  if (!EXCEL_RESOURCES.includes(resource)) throw new AdminActionError(404, 'Data tidak dikenal');
  return resource;
};

const sendWorkbook = (res: Response, name: string, buffer: Buffer) => {
  res.setHeader('Content-Type', XLSX_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
  res.send(buffer);
};

export class AdminController {
  constructor(private admin: AdminService, private excel: AdminExcelService) {}

  // Config
  getAllConfigs = handle('memuat konfigurasi', () => this.admin.getConfigs());
  updateConfig = handle('menyimpan konfigurasi', (req) => this.admin.updateConfig(idOf(req), req.body.configValue, req));

  // Ranks
  getAllRanks = handle('memuat pangkat', () => this.admin.getRanks());
  createRank = handle('menambah pangkat', (req) => this.admin.createRank(req.body, req));
  updateRank = handle('mengubah pangkat', (req) => this.admin.updateRank(idOf(req), req.body, req));
  deleteRank = handle('menghapus pangkat', (req) => this.admin.deleteRanks([idOf(req)], req));
  bulkDeleteRanks = handle('menghapus pangkat', (req) => this.admin.deleteRanks(idListSchema.parse(req.body).ids, req));

  // Branches
  getAllBranches = handle('memuat kesatuan', () => this.admin.getBranches());
  createBranch = handle('menambah kesatuan', (req) => this.admin.createBranch(req.body, req));
  updateBranch = handle('mengubah kesatuan', (req) => this.admin.updateBranch(idOf(req), req.body, req));
  deleteBranch = handle('menghapus kesatuan', (req) => this.admin.deleteBranches([idOf(req)], req));
  bulkDeleteBranches = handle('menghapus kesatuan', (req) => this.admin.deleteBranches(idListSchema.parse(req.body).ids, req));

  // Users
  getAllUsers = handle('memuat user', (req) => this.admin.listUsers(req.query.view === 'deleted'));
  createUser = handle('menambah user', (req) => this.admin.createUser(createUserSchema.parse(req.body), req));
  editUser = handle('mengubah user', (req) => this.admin.editUser(idOf(req), updateUserSchema.parse(req.body), req));
  updateUserRole = handle('mengubah role', (req) => this.admin.updateUserRole(idOf(req), req.body.role, req));
  updateUserStatus = handle('mengubah status', (req) => this.admin.updateUserStatus(idOf(req), req.body.status, req));
  deleteUser = handle('menghapus user', async (req) => {
    const result = await this.admin.deleteUsers([idOf(req)], req);
    if (result.skipped.length > 0) throw new AdminActionError(400, result.skipped[0].reason);
    return result;
  });
  bulkDeleteUsers = handle('menghapus user', (req) => this.admin.deleteUsers(idListSchema.parse(req.body).ids, req));
  bulkRestoreUsers = handle('memulihkan user', (req) => this.admin.restoreUsers(idListSchema.parse(req.body).ids, req));

  // Dashboard, security, logs
  getDashboardStats = handle('memuat statistik', () => this.admin.getDashboardStats());
  getSystemHealth = handle('memeriksa sistem', () => this.admin.getSystemHealth());
  getSecurityInfo = handle('memuat keamanan', () => this.admin.getSecurityInfo());
  getAdminLogs = handle('memuat log', () => this.admin.getAdminLogs());

  // Lapsit
  getAllLapsitReports = handle('memuat lapsit', () => this.admin.getLapsitReports());
  deleteLapsitReport = handle('menghapus lapsit', (req) => this.admin.deleteLapsitReport(idOf(req), req));

  // Excel
  exportExcel = handle('export Excel', async (req, res) => {
    const resource = resourceOf(req);
    sendWorkbook(res, `vcomm-${resource}`, await this.excel.export(resource));
  });
  excelTemplate = handle('membuat template', async (req, res) => {
    const resource = resourceOf(req);
    sendWorkbook(res, `template-${resource}`, await this.excel.template(resource));
  });
  importExcel = handle('import Excel', (req) => {
    if (!req.file) throw new AdminActionError(400, 'Pilih file .xlsx terlebih dahulu');
    return this.excel.import(resourceOf(req), req.file.buffer, req);
  });
}
