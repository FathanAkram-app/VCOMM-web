import bcrypt from 'bcryptjs';
import { nrpSchema } from '@shared/schema';
import type { CMSStorage } from '../storage-cms';
import { presenceService } from './presence.service';
import {
  branchSchema,
  createUserSchema,
  rankSchema,
  type CreateUserInput,
  type UpdateUserInput,
  USER_ROLES,
} from '../validators/admin.validator';

const ADMIN_ROLES: readonly string[] = ['admin', 'super_admin'];
export const MAX_UPLOAD_MB = 100;

/** A refused admin action: the controller answers with this status and message. */
export class AdminActionError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export interface Actor {
  id: number;
  role: string | null;
  callsign: string;
}

export interface SkippedItem {
  id: number;
  name: string;
  reason: string;
}

type AdminUser = NonNullable<Awaited<ReturnType<CMSStorage['getUserForAdmin']>>>;

export class AdminService {
  constructor(
    private cms: CMSStorage,
    /** Ends every REST session of a user (server/auth.ts). */
    private revokeSessions: (userId: number) => Promise<void>,
  ) {}

  /** The admin making the request, as checked by the admin middleware. */
  actorOf(req: any): Actor {
    const actor = req.adminUser;
    if (!actor?.id) throw new AdminActionError(401, 'Sesi admin tidak dikenali, silakan login ulang');
    return { id: actor.id, role: actor.role ?? null, callsign: actor.callsign };
  }

  async log(req: any, action: string, targetTable: string, targetId: string | number, newData?: unknown) {
    await this.cms.logAdminActivity({
      adminId: String(this.actorOf(req).id), // admin_logs.admin_id is text
      action,
      targetTable,
      targetId: String(targetId),
      newData: newData as any,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });
  }

  // ─── Permission rules ───

  /**
   * The user an admin wants to change: never the admin's own account, and accounts of admins are
   * managed by a super admin only. Together these keep at least one super admin (the actor).
   */
  async manageableTarget(req: any, targetId: number): Promise<AdminUser> {
    const actor = this.actorOf(req);
    const target = Number.isInteger(targetId) ? await this.cms.getUserForAdmin(targetId) : undefined;
    if (!target) throw new AdminActionError(404, 'User tidak ditemukan');
    if (target.id === actor.id) throw new AdminActionError(400, 'Akun sendiri hanya bisa dilihat, tidak bisa diubah');
    if (ADMIN_ROLES.includes(target.role ?? '') && actor.role !== 'super_admin') {
      throw new AdminActionError(403, 'Hanya Super Admin yang boleh mengelola akun admin');
    }
    return target;
  }

  // ─── Users ───

  async listUsers(deleted: boolean) {
    const rows = await this.cms.listUsersForAdmin(deleted);
    const now = Date.now();
    return rows.map((user) => {
      const online = presenceService.isOnline(user.id);
      return {
        ...user,
        status: user.status === 'disabled' ? 'disabled' : online ? 'online' : 'offline',
        disabled: user.status === 'disabled',
        online,
        // Computed with the server clock: client clocks on a closed network may differ
        inactiveSeconds: online || !user.lastSeenAt ? null : Math.max(0, Math.floor((now - user.lastSeenAt.getTime()) / 1000)),
      };
    });
  }

  /** Creates an account; a soft-deleted account with the same NRP is restored with the new data. */
  async createUser(input: CreateUserInput, req: any): Promise<{ id: number; outcome: 'created' | 'restored' }> {
    const actor = this.actorOf(req);
    if (input.role !== 'user' && actor.role !== 'super_admin') {
      throw new AdminActionError(403, 'Hanya Super Admin yang boleh membuat akun admin');
    }

    const existing = await this.cms.findUserByNrp(input.nrp);
    if (existing && !existing.deletedAt) throw new AdminActionError(409, `NRP ${input.nrp} sudah terdaftar`);
    if (existing && ADMIN_ROLES.includes(existing.role ?? '') && actor.role !== 'super_admin') {
      throw new AdminActionError(403, 'NRP ini milik akun admin yang dihapus; minta Super Admin memulihkannya');
    }

    const values = {
      nrp: input.nrp,
      callsign: input.callsign,
      password: await bcrypt.hash(input.password, 10),
      fullName: input.fullName || null,
      rank: input.rank || null,
      branch: input.branch || null,
      role: input.role,
      status: 'offline',
    };
    const user = existing
      ? await this.cms.updateUser(existing.id, { ...values, deletedAt: null })
      : await this.cms.insertUser(values);
    const outcome = existing ? 'restored' : 'created';

    await this.log(req, existing ? 'RESTORE_USER' : 'CREATE_USER', 'users', user.id, {
      nrp: user.nrp, callsign: user.callsign, role: user.role,
    });
    return { id: user.id, outcome };
  }

  /** Changes an account's data. A new password signs the user out everywhere. */
  async editUser(id: number, input: UpdateUserInput, req: any) {
    const target = await this.manageableTarget(req, id);
    if (target.deletedAt) throw new AdminActionError(400, 'Pulihkan akun ini dulu sebelum mengubahnya');

    const role = input.role ?? target.role ?? 'user';
    if (role !== (target.role ?? 'user') && this.actorOf(req).role !== 'super_admin') {
      throw new AdminActionError(403, 'Hanya Super Admin yang boleh mengubah role');
    }
    if (input.nrp !== target.nrp) {
      nrpSchema.parse(input.nrp);
      const other = await this.cms.findUserByNrp(input.nrp);
      if (other) {
        throw new AdminActionError(409, other.deletedAt
          ? `NRP ${input.nrp} dipakai akun yang sudah dihapus`
          : `NRP ${input.nrp} sudah terdaftar`);
      }
    }

    const values = {
      nrp: input.nrp,
      callsign: input.callsign,
      fullName: input.fullName || null,
      rank: input.rank || null,
      branch: input.branch || null,
      role,
    };
    const changed: string[] = (Object.keys(values) as (keyof typeof values)[])
      .filter((key) => (target[key] || null) !== values[key]);
    const passwordChanged = input.password !== '';
    if (passwordChanged) changed.push('password');
    if (changed.length === 0) return { id: target.id, passwordChanged };

    await this.cms.updateUser(target.id, {
      ...values,
      ...(passwordChanged
        ? { password: await bcrypt.hash(input.password, 10), resetToken: null, resetTokenExpiry: null }
        : {}),
    });
    if (passwordChanged) {
      await this.signOutEverywhere(target.id, 'Password Anda diganti oleh admin. Silakan login ulang.', 'password_changed');
    }
    // The password itself is never written to the log
    await this.log(req, 'UPDATE_USER', 'users', target.id, {
      nrp: values.nrp, callsign: values.callsign, changed,
      ...(values.nrp !== target.nrp ? { previousNrp: target.nrp } : {}),
      ...(role !== target.role ? { previousRole: target.role } : {}),
    });
    return { id: target.id, passwordChanged };
  }

  async updateUserRole(id: number, role: string, req: any) {
    if (this.actorOf(req).role !== 'super_admin') {
      throw new AdminActionError(403, 'Hanya Super Admin yang boleh mengubah role');
    }
    if (!(USER_ROLES as readonly string[]).includes(role)) throw new AdminActionError(400, 'Role tidak dikenal');
    const target = await this.manageableTarget(req, id);
    const user = await this.cms.updateUser(target.id, { role });
    await this.log(req, 'UPDATE_USER_ROLE', 'users', target.id, { from: target.role, to: role });
    return user;
  }

  /** Account state only: online/offline is live presence and cannot be set. */
  async updateUserStatus(id: number, status: string, req: any) {
    if (status !== 'active' && status !== 'disabled') {
      throw new AdminActionError(400, 'Status harus active atau disabled');
    }
    const target = await this.manageableTarget(req, id);
    const disable = status === 'disabled';
    const user = await this.cms.updateUser(target.id, { status: disable ? 'disabled' : 'offline' });
    if (disable) await this.signOutEverywhere(target.id, 'Akun dinonaktifkan oleh admin');
    await this.log(req, disable ? 'DISABLE_USER' : 'ENABLE_USER', 'users', target.id, { callsign: target.callsign });
    return user;
  }

  /** Soft delete: messages and history stay; the account can no longer be used. */
  async deleteUsers(ids: number[], req: any) {
    let deleted = 0;
    const skipped: SkippedItem[] = [];
    for (const id of Array.from(new Set(ids))) {
      try {
        const target = await this.manageableTarget(req, id);
        if (target.deletedAt) continue;
        await this.cms.updateUser(target.id, { deletedAt: new Date(), status: 'offline' });
        await this.signOutEverywhere(target.id, 'Akun dihapus oleh admin');
        await this.log(req, 'DELETE_USER', 'users', target.id, { callsign: target.callsign, nrp: target.nrp });
        deleted++;
      } catch (error) {
        if (!(error instanceof AdminActionError)) throw error;
        const user = await this.cms.getUserForAdmin(id);
        skipped.push({ id, name: user?.callsign ?? `#${id}`, reason: error.message });
      }
    }
    return { deleted, skipped };
  }

  async restoreUsers(ids: number[], req: any) {
    let restored = 0;
    const skipped: SkippedItem[] = [];
    for (const id of Array.from(new Set(ids))) {
      try {
        const target = await this.manageableTarget(req, id);
        if (!target.deletedAt) continue;
        await this.cms.updateUser(target.id, { deletedAt: null, status: 'offline' });
        await this.log(req, 'RESTORE_USER', 'users', target.id, { callsign: target.callsign, nrp: target.nrp });
        restored++;
      } catch (error) {
        if (!(error instanceof AdminActionError)) throw error;
        const user = await this.cms.getUserForAdmin(id);
        skipped.push({ id, name: user?.callsign ?? `#${id}`, reason: error.message });
      }
    }
    return { restored, skipped };
  }

  private async signOutEverywhere(userId: number, message: string, reason?: string) {
    await this.revokeSessions(userId);
    presenceService.disconnect(userId, message, reason);
  }

  // ─── Ranks ───

  getRanks() {
    return this.cms.getAllRanks();
  }

  async createRank(data: unknown, req: any) {
    const input = rankSchema.parse(data);
    const existing = await this.cms.getRankByCode(input.rankCode);
    if (existing && !existing.deletedAt) throw new AdminActionError(409, `Kode pangkat ${input.rankCode} sudah ada`);
    const rank = existing
      ? (await this.cms.updateRank(existing.id, { ...input, deletedAt: null }))!
      : await this.cms.createRank(input);
    await this.log(req, existing ? 'RESTORE_RANK' : 'CREATE_RANK', 'military_ranks', rank.id, input);
    return rank;
  }

  async updateRank(id: number, data: unknown, req: any) {
    const input = rankSchema.partial().parse(data);
    const rank = await this.cms.updateRank(id, input);
    if (!rank) throw new AdminActionError(404, 'Pangkat tidak ditemukan');
    await this.log(req, 'UPDATE_RANK', 'military_ranks', id, input);
    return rank;
  }

  async deleteRanks(ids: number[], req: any) {
    const rows = await this.cms.softDeleteRanks(ids);
    for (const row of rows) await this.log(req, 'DELETE_RANK', 'military_ranks', row.id, { rankCode: row.rankCode });
    return { deleted: rows.length, skipped: [] as SkippedItem[] };
  }

  // ─── Branches ───

  getBranches() {
    return this.cms.getAllBranches();
  }

  async createBranch(data: unknown, req: any) {
    const input = branchSchema.parse(data);
    const existing = await this.cms.getBranchByCode(input.branchCode);
    if (existing && !existing.deletedAt) throw new AdminActionError(409, `Kode kesatuan ${input.branchCode} sudah ada`);
    const branch = existing
      ? (await this.cms.updateBranch(existing.id, { ...input, deletedAt: null }))!
      : await this.cms.createBranch(input);
    await this.log(req, existing ? 'RESTORE_BRANCH' : 'CREATE_BRANCH', 'military_branches', branch.id, input);
    return branch;
  }

  async updateBranch(id: number, data: unknown, req: any) {
    const input = branchSchema.partial().parse(data);
    const branch = await this.cms.updateBranch(id, input);
    if (!branch) throw new AdminActionError(404, 'Kesatuan tidak ditemukan');
    await this.log(req, 'UPDATE_BRANCH', 'military_branches', id, input);
    return branch;
  }

  async deleteBranches(ids: number[], req: any) {
    const rows = await this.cms.softDeleteBranches(ids);
    for (const row of rows) await this.log(req, 'DELETE_BRANCH', 'military_branches', row.id, { branchCode: row.branchCode });
    return { deleted: rows.length, skipped: [] as SkippedItem[] };
  }

  // ─── Config ───

  getConfigs() {
    return this.cms.getAllConfigs();
  }

  async updateConfig(id: number, value: unknown, req: any) {
    const config = await this.cms.getConfigById(id);
    if (!config) throw new AdminActionError(404, 'Konfigurasi tidak ditemukan');
    if (config.isEditable === false) throw new AdminActionError(400, 'Konfigurasi ini tidak bisa diubah');

    const text = String(value ?? '').trim();
    if (config.configType === 'boolean' && text !== 'true' && text !== 'false') {
      throw new AdminActionError(400, 'Nilai harus true atau false');
    }
    if (config.configType === 'number' && !(Number(text) > 0)) {
      throw new AdminActionError(400, 'Nilai harus angka lebih dari 0');
    }
    if (config.configKey === 'max_file_size_mb' && Number(text) > MAX_UPLOAD_MB) {
      throw new AdminActionError(400, `Maksimum ${MAX_UPLOAD_MB} MB`);
    }
    if (!text) throw new AdminActionError(400, 'Nilai tidak boleh kosong');

    const updated = await this.cms.updateConfig(id, text);
    await this.log(req, 'UPDATE_CONFIG', 'system_config', id, { key: config.configKey, value: text });
    return updated;
  }

  // ─── Dashboard, security, logs ───

  async getDashboardStats() {
    const stats = await this.cms.getDashboardStats();
    const online = presenceService.onlineIds().length;
    return { ...stats, users: { total: stats.users.total, online, offline: Math.max(0, stats.users.total - online) } };
  }

  getSystemHealth() {
    return this.cms.getSystemHealth();
  }

  async getSecurityInfo() {
    const [summary, events] = await Promise.all([this.cms.getSecuritySummary(), this.cms.getSecurityEvents()]);
    return { summary: { ...summary, onlineUsers: presenceService.onlineIds().length }, events };
  }

  getAdminLogs() {
    return this.cms.getAdminLogs();
  }

  // ─── Lapsit ───

  getLapsitReports() {
    return this.cms.getAllLapsitReports();
  }

  async deleteLapsitReport(id: number, req: any) {
    await this.cms.deleteLapsitReport(id);
    await this.log(req, 'DELETE_LAPSIT', 'lapsit_reports', id);
  }
}

export { createUserSchema };
