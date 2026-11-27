import type { cmsStorage } from '../storage-cms';

// The storage this service talks to (the CMS storage instance's own type, so calls are checked)
type ICmsStorage = typeof cmsStorage;

/** Whether a personnel is connected right now (WebSocket here, or presence from their site). */
export type LiveStatusProvider = (user: { id: number; homeSite: string | null }) => 'online' | 'offline';

export const USER_ROLES = ['user', 'admin', 'super_admin'] as const;
const ADMIN_ROLES: readonly string[] = ['admin', 'super_admin'];

/** A refused admin action: the controller answers with this status and (Indonesian) message. */
export class AdminActionError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

interface Actor {
  id: number;
  role: string | null;
}

type AdminUser = NonNullable<Awaited<ReturnType<ICmsStorage['getUserForAdmin']>>>;

export class AdminService {
  private liveStatus?: LiveStatusProvider;
  private revokeSessions?: (userId: number) => Promise<void>;

  constructor(private cmsStorage: ICmsStorage) {}

  setLiveStatusProvider(provider: LiveStatusProvider) {
    this.liveStatus = provider;
  }

  /** Logs a personnel out everywhere (REST sessions and WebSockets); used when disabling or deleting. */
  setSessionRevoker(revoke: (userId: number) => Promise<void>) {
    this.revokeSessions = revoke;
  }

  /** The admin making the request, as checked by the admin middleware (server/middleware). */
  private actorOf(req: any): Actor {
    const actor = req.adminUser;
    if (!actor?.id) throw new AdminActionError(401, 'Sesi admin tidak dikenali, silakan login ulang');
    return { id: actor.id, role: actor.role ?? null };
  }

  /**
   * The personnel an admin wants to change, after the rules every change shares: an account of this
   * server, not the admin's own, and accounts of admins are managed by a super admin only.
   */
  private async manageableTarget(actor: Actor, targetId: number): Promise<AdminUser> {
    const target = Number.isInteger(targetId) ? await this.cmsStorage.getUserForAdmin(targetId) : undefined;
    if (!target) throw new AdminActionError(404, 'Personil tidak ditemukan');
    if (target.homeSite) {
      throw new AdminActionError(400, `Akun ini milik site ${target.homeSite}; kelola di site asalnya`);
    }
    if (target.id === actor.id) throw new AdminActionError(400, 'Tidak bisa mengubah akun sendiri');
    if (target.role && ADMIN_ROLES.includes(target.role) && actor.role !== 'super_admin') {
      throw new AdminActionError(403, 'Hanya Super Admin yang boleh mengelola akun admin');
    }
    return target;
  }

  /** The server must keep one super admin who can log in, or nobody can manage roles again. */
  private async assertNotLastSuperAdmin(target: AdminUser): Promise<void> {
    if (target.role !== 'super_admin' || target.status === 'disabled') return;
    if ((await this.cmsStorage.countSuperAdmins()) <= 1) {
      throw new AdminActionError(400, 'Ini Super Admin terakhir di server ini; angkat Super Admin lain dulu');
    }
  }

  /**
   * First super admin of a server, without SQL: when BOOTSTRAP_SUPER_ADMIN_NRP names a local account
   * and the server has no (active) super admin yet, that account becomes one. Does nothing otherwise.
   */
  async ensureBootstrapSuperAdmin(nrp: string | undefined): Promise<void> {
    const wanted = nrp?.trim();
    if (!wanted) return;
    if ((await this.cmsStorage.countSuperAdmins()) > 0) {
      console.log('[Admin] BOOTSTRAP_SUPER_ADMIN_NRP is set but this server already has a super admin; nothing changed');
      return;
    }
    const user = await this.cmsStorage.findLocalUserByNrp(wanted);
    if (!user) {
      console.warn(`[Admin] BOOTSTRAP_SUPER_ADMIN_NRP=${wanted}: no account with that NRP on this server`);
      return;
    }
    await this.cmsStorage.updateUserRole(user.id, 'super_admin');
    if (user.status === 'disabled') await this.cmsStorage.updateUserStatus(user.id, 'offline');
    await this.cmsStorage.logAdminActivity({
      adminId: 'system',
      action: 'BOOTSTRAP_SUPER_ADMIN',
      targetTable: 'users',
      targetId: user.id.toString(),
      oldData: { role: user.role, status: user.status },
      newData: { role: 'super_admin' },
    });
    console.log(`[Admin] ${user.callsign} (NRP ${wanted}) is now the super admin of this server`);
  }

  // Config Management
  async getAllConfigs() {
    return await this.cmsStorage.getAllConfigs();
  }

  async updateConfig(id: number, configValue: string, adminId: number, req: any) {
    const config = await this.cmsStorage.updateConfig(id, { configValue });

    // Log admin activity
    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'UPDATE_CONFIG',
      targetTable: 'system_config',
      targetId: id.toString(),
      newData: { configValue },
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });

    return config;
  }

  // Ranks Management
  async getAllRanks() {
    return await this.cmsStorage.getAllRanks();
  }

  async createRank(data: any, adminId: number, req: any) {
    const rank = await this.cmsStorage.createRank(data);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'CREATE_RANK',
      targetTable: 'ranks',
      targetId: rank.id.toString(),
      newData: data,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });

    return rank;
  }

  async updateRank(id: number, data: any, adminId: number, req: any) {
    const rank = await this.cmsStorage.updateRank(id, data);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'UPDATE_RANK',
      targetTable: 'ranks',
      targetId: id.toString(),
      newData: data,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });

    return rank;
  }

  async deleteRank(id: number, adminId: number, req: any) {
    await this.cmsStorage.deleteRank(id);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'DELETE_RANK',
      targetTable: 'ranks',
      targetId: id.toString(),
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });
  }

  // Branches Management
  async getAllBranches() {
    return await this.cmsStorage.getAllBranches();
  }

  async createBranch(data: any, adminId: number, req: any) {
    const branch = await this.cmsStorage.createBranch(data);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'CREATE_BRANCH',
      targetTable: 'branches',
      targetId: branch.id.toString(),
      newData: data,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });

    return branch;
  }

  async updateBranch(id: number, data: any, adminId: number, req: any) {
    const branch = await this.cmsStorage.updateBranch(id, data);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'UPDATE_BRANCH',
      targetTable: 'branches',
      targetId: id.toString(),
      newData: data,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });

    return branch;
  }

  async deleteBranch(id: number, adminId: number, req: any) {
    await this.cmsStorage.deleteBranch(id);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'DELETE_BRANCH',
      targetTable: 'branches',
      targetId: id.toString(),
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });
  }

  // Users Management
  async getAllUsers() {
    const users = await this.cmsStorage.getAllUsersForAdmin();
    const liveStatus = this.liveStatus;
    if (!liveStatus) return users;
    // users.status only changes on login/logout (an app that is closed stays "online"), so show the
    // live connection instead. "disabled" is an account state set by an admin and is kept.
    return users.map((user) =>
      user.status === 'disabled' ? user : { ...user, status: liveStatus({ id: user.id, homeSite: user.homeSite ?? null }) },
    );
  }

  /** Super admin only (route and here): user / admin / super_admin of a personnel of this server. */
  async updateUserRole(id: number, role: string, adminId: number, req: any) {
    const actor = this.actorOf(req);
    if (actor.role !== 'super_admin') throw new AdminActionError(403, 'Hanya Super Admin yang boleh mengubah peran');
    if (!(USER_ROLES as readonly string[]).includes(role)) throw new AdminActionError(400, 'Peran tidak dikenal');

    const target = await this.manageableTarget(actor, id);
    if (target.role === role) return target;
    if (role !== 'super_admin') await this.assertNotLastSuperAdmin(target);

    const user = await this.cmsStorage.updateUserRole(id, role);
    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'UPDATE_USER_ROLE',
      targetTable: 'users',
      targetId: id.toString(),
      oldData: { role: target.role },
      newData: { role },
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });
    return user;
  }

  /**
   * Account state: "disabled" (cannot log in, logged out everywhere) or "active". Online/offline is
   * live presence and not set here; "active" (and the old "online"/"offline" values) re-enables.
   */
  async updateUserStatus(id: number, status: string, adminId: number, req: any) {
    const actor = this.actorOf(req);
    if (!['active', 'disabled', 'online', 'offline'].includes(status)) {
      throw new AdminActionError(400, 'Status akun tidak dikenal');
    }
    const disable = status === 'disabled';
    const target = await this.manageableTarget(actor, id);
    if (disable) await this.assertNotLastSuperAdmin(target);

    const user = await this.cmsStorage.updateUserStatus(id, disable ? 'disabled' : 'offline');
    if (disable) await this.revokeSessions?.(id);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: disable ? 'DISABLE_USER' : 'ENABLE_USER',
      targetTable: 'users',
      targetId: id.toString(),
      oldData: { status: target.status },
      newData: { status: disable ? 'disabled' : 'active' },
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });
    return user;
  }

  async deleteUser(id: number, adminId: number, req: any) {
    const actor = this.actorOf(req);
    const target = await this.manageableTarget(actor, id);
    await this.assertNotLastSuperAdmin(target);

    await this.revokeSessions?.(id);
    await this.cmsStorage.deleteUser(id);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'DELETE_USER',
      targetTable: 'users',
      targetId: id.toString(),
      oldData: { callsign: target.callsign, nrp: target.nrp, role: target.role },
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });
  }

  // Dashboard
  async getDashboardStats() {
    return await this.cmsStorage.getDashboardStats();
  }

  async getSystemHealth() {
    // Database status and size, server uptime and memory (the dashboard cards read these)
    return await this.cmsStorage.getSystemHealth();
  }

  async getSecurityInfo() {
    // Login and failed-attempt entries from the admin log (the page lists them)
    return await this.cmsStorage.getSecurityEvents();
  }

  // Logs
  async getAdminLogs() {
    return await this.cmsStorage.getAdminLogs();
  }

  // LAPSIT Management (Admin)
  async getAllLapsitReports() {
    return await this.cmsStorage.getAllLapsitReports();
  }

  async deleteLapsitReport(id: number, adminId: number, req: any) {
    await this.cmsStorage.deleteLapsitReport(id);

    await this.cmsStorage.logAdminActivity({
      adminId: String(adminId), // admin_logs.admin_id is text
      action: 'DELETE_LAPSIT',
      targetTable: 'lapsit_reports',
      targetId: id.toString(),
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });
  }
}
