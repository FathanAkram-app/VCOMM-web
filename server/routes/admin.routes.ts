import { Router, type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { AdminController } from '../controllers/admin.controller';
import { isAuthenticated } from '../auth';

// Import files stay in memory: they are read once and never written to /uploads
const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

function acceptImport(req: Request, res: Response, next: NextFunction) {
  importUpload.single('file')(req, res, (error: unknown) => {
    if (error) return res.status(400).json({ message: 'File ditolak (maksimal 5 MB, satu file .xlsx)' });
    next();
  });
}

export function createAdminRoutes(admin: AdminController, isAdmin: any): Router {
  const router = Router();
  const guard = [isAuthenticated, isAdmin];

  // Config
  router.get('/admin/config', guard, admin.getAllConfigs);
  router.put('/admin/config/:id', guard, admin.updateConfig);

  // Ranks
  router.get('/admin/ranks', guard, admin.getAllRanks);
  router.post('/admin/ranks', guard, admin.createRank);
  router.post('/admin/ranks/bulk-delete', guard, admin.bulkDeleteRanks);
  router.put('/admin/ranks/:id', guard, admin.updateRank);
  router.delete('/admin/ranks/:id', guard, admin.deleteRank);

  // Branches
  router.get('/admin/branches', guard, admin.getAllBranches);
  router.post('/admin/branches', guard, admin.createBranch);
  router.post('/admin/branches/bulk-delete', guard, admin.bulkDeleteBranches);
  router.put('/admin/branches/:id', guard, admin.updateBranch);
  router.delete('/admin/branches/:id', guard, admin.deleteBranch);

  // Users (finer rules, such as super admin only for roles, live in AdminService)
  router.get('/admin/users', guard, admin.getAllUsers);
  router.post('/admin/users', guard, admin.createUser);
  router.post('/admin/users/bulk-delete', guard, admin.bulkDeleteUsers);
  router.post('/admin/users/bulk-restore', guard, admin.bulkRestoreUsers);
  router.put('/admin/users/:id', guard, admin.editUser);
  router.put('/admin/users/:id/role', guard, admin.updateUserRole);
  router.put('/admin/users/:id/status', guard, admin.updateUserStatus);
  router.delete('/admin/users/:id', guard, admin.deleteUser);

  // Dashboard
  router.get('/admin/dashboard/stats', guard, admin.getDashboardStats);
  router.get('/admin/dashboard/health', guard, admin.getSystemHealth);
  router.get('/admin/dashboard/security', guard, admin.getSecurityInfo);
  router.get('/admin/logs', guard, admin.getAdminLogs);

  // Lapsit
  router.get('/admin/lapsit', guard, admin.getAllLapsitReports);
  router.delete('/admin/lapsit/:id', guard, admin.deleteLapsitReport);

  // Excel: users | ranks | branches | lapsit
  router.get('/admin/excel/:resource/export', guard, admin.exportExcel);
  router.get('/admin/excel/:resource/template', guard, admin.excelTemplate);
  router.post('/admin/excel/:resource/import', guard, acceptImport, admin.importExcel);

  return router;
}
