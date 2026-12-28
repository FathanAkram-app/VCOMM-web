import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import {
  militaryRanks,
  militaryBranches,
  systemConfig,
  adminLogs,
  users,
  messages,
  conversations,
  callHistory,
  lapsitReports,
  lapsitCategories,
  type MilitaryRank,
  type InsertMilitaryRank,
  type MilitaryBranch,
  type InsertMilitaryBranch,
  type SystemConfig,
  type InsertSystemConfig,
  type InsertAdminLog,
  type UpsertUser,
} from "@shared/schema";

/** Columns an admin may see of a user (never the password hash or reset token). */
const adminUserColumns = {
  id: users.id,
  callsign: users.callsign,
  nrp: users.nrp,
  fullName: users.fullName,
  rank: users.rank,
  branch: users.branch,
  role: users.role,
  status: users.status,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
  lastSeenAt: users.lastSeenAt,
  deletedAt: users.deletedAt,
};

const LOGIN_ACTIONS = ["LOGIN_SUCCESS", "LOGIN_FAILED"];

export const DEFAULT_CONFIGS: InsertSystemConfig[] = [
  { configKey: "menu_chat_enabled", configValue: "true", configDescription: "Tampilkan menu Chat", configType: "boolean", category: "menu" },
  { configKey: "menu_calls_enabled", configValue: "true", configDescription: "Tampilkan menu Panggilan", configType: "boolean", category: "menu" },
  { configKey: "menu_personnel_enabled", configValue: "true", configDescription: "Tampilkan menu Personil", configType: "boolean", category: "menu" },
  { configKey: "menu_settings_enabled", configValue: "true", configDescription: "Tampilkan menu Pengaturan", configType: "boolean", category: "menu" },
  { configKey: "menu_lapsit_enabled", configValue: "false", configDescription: "Tampilkan menu Lapsit (Laporan Situasi) untuk user", configType: "boolean", category: "menu" },
  { configKey: "cms_lapsit_management_enabled", configValue: "true", configDescription: "Tampilkan tab Lapsit di dashboard admin", configType: "boolean", category: "cms" },
  { configKey: "app_name", configValue: "NXZZ-VComm", configDescription: "Nama aplikasi di header", configType: "string", category: "general" },
  { configKey: "max_file_size_mb", configValue: "100", configDescription: "Ukuran maksimum file upload (MB, paling besar 100)", configType: "number", category: "feature" },
];

export class CMSStorage {
  // ─── Ranks ───
  async getAllRanks(): Promise<MilitaryRank[]> {
    return await db.select().from(militaryRanks)
      .where(isNull(militaryRanks.deletedAt))
      .orderBy(asc(militaryRanks.branch), asc(militaryRanks.level));
  }

  /** Includes soft-deleted rows: rank_code stays unique across them. */
  async getRankByCode(code: string): Promise<MilitaryRank | undefined> {
    const [rank] = await db.select().from(militaryRanks).where(eq(militaryRanks.rankCode, code));
    return rank;
  }

  async createRank(data: InsertMilitaryRank): Promise<MilitaryRank> {
    const [rank] = await db.insert(militaryRanks).values(data).returning();
    return rank;
  }

  async updateRank(id: number, data: Partial<InsertMilitaryRank>): Promise<MilitaryRank | undefined> {
    const [rank] = await db.update(militaryRanks)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(militaryRanks.id, id))
      .returning();
    return rank;
  }

  async softDeleteRanks(ids: number[]): Promise<MilitaryRank[]> {
    return await db.update(militaryRanks)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(inArray(militaryRanks.id, ids), isNull(militaryRanks.deletedAt)))
      .returning();
  }

  // ─── Branches ───
  async getAllBranches(): Promise<MilitaryBranch[]> {
    return await db.select().from(militaryBranches)
      .where(isNull(militaryBranches.deletedAt))
      .orderBy(militaryBranches.branchName);
  }

  async getBranchByCode(code: string): Promise<MilitaryBranch | undefined> {
    const [branch] = await db.select().from(militaryBranches).where(eq(militaryBranches.branchCode, code));
    return branch;
  }

  async createBranch(data: InsertMilitaryBranch): Promise<MilitaryBranch> {
    const [branch] = await db.insert(militaryBranches).values(data).returning();
    return branch;
  }

  async updateBranch(id: number, data: Partial<InsertMilitaryBranch>): Promise<MilitaryBranch | undefined> {
    const [branch] = await db.update(militaryBranches)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(militaryBranches.id, id))
      .returning();
    return branch;
  }

  async softDeleteBranches(ids: number[]): Promise<MilitaryBranch[]> {
    return await db.update(militaryBranches)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(inArray(militaryBranches.id, ids), isNull(militaryBranches.deletedAt)))
      .returning();
  }

  // ─── System configuration ───
  async getAllConfigs(): Promise<SystemConfig[]> {
    return await db.select().from(systemConfig).orderBy(systemConfig.category, systemConfig.configKey);
  }

  async getConfigById(id: number): Promise<SystemConfig | undefined> {
    const [config] = await db.select().from(systemConfig).where(eq(systemConfig.id, id));
    return config;
  }

  async getConfigByKey(key: string): Promise<SystemConfig | undefined> {
    const [config] = await db.select().from(systemConfig).where(eq(systemConfig.configKey, key));
    return config;
  }

  async updateConfig(id: number, configValue: string): Promise<SystemConfig> {
    const [config] = await db.update(systemConfig)
      .set({ configValue, updatedAt: new Date() })
      .where(eq(systemConfig.id, id))
      .returning();
    return config;
  }

  /** Adds missing keys only; values an admin already changed are kept. */
  async initializeDefaultConfigs(): Promise<void> {
    await db.insert(systemConfig).values(DEFAULT_CONFIGS).onConflictDoNothing();
  }

  // ─── Admin log ───
  async logAdminActivity(data: InsertAdminLog): Promise<void> {
    // Timestamps are read as UTC; the column default would be the database's local time
    await db.insert(adminLogs).values({ ...data, createdAt: new Date() });
  }

  /** Changes made by admins (login events are listed separately). */
  async getAdminLogs(limit = 100) {
    return await this.queryLogs(sql`${adminLogs.action} not in ('LOGIN_SUCCESS', 'LOGIN_FAILED')`, limit);
  }

  async getSecurityEvents(limit = 100) {
    return await this.queryLogs(inArray(adminLogs.action, LOGIN_ACTIONS), limit);
  }

  private async queryLogs(where: any, limit: number) {
    return await db.select({
      id: adminLogs.id,
      adminId: adminLogs.adminId,
      actorCallsign: users.callsign,
      action: adminLogs.action,
      targetTable: adminLogs.targetTable,
      targetId: adminLogs.targetId,
      newData: adminLogs.newData,
      ipAddress: adminLogs.ipAddress,
      createdAt: adminLogs.createdAt,
    })
      .from(adminLogs)
      // admin_id is text; 'system' or an unknown NRP simply joins to nothing
      .leftJoin(users, sql`${users.id}::text = ${adminLogs.adminId}`)
      .where(where)
      .orderBy(desc(adminLogs.createdAt), desc(adminLogs.id))
      .limit(limit);
  }

  async getSecuritySummary() {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [failed] = await db.select({ count: sql<number>`count(*)::int` }).from(adminLogs)
      .where(and(eq(adminLogs.action, "LOGIN_FAILED"), sql`${adminLogs.createdAt} >= ${since.toISOString()}`));
    const [disabled] = await db.select({ count: sql<number>`count(*)::int` }).from(users)
      .where(and(eq(users.status, "disabled"), isNull(users.deletedAt)));
    const [deleted] = await db.select({ count: sql<number>`count(*)::int` }).from(users)
      .where(isNotNull(users.deletedAt));
    return { failedLogins24h: failed.count, disabledAccounts: disabled.count, deletedAccounts: deleted.count };
  }

  // ─── Dashboard ───
  async getDashboardStats() {
    const count = { count: sql<number>`count(*)::int` };
    const [[totalUsers], [totalMessages], [todayMessages], [totalCalls], [todayCalls], [totalConversations]] =
      await Promise.all([
        db.select(count).from(users).where(isNull(users.deletedAt)),
        db.select(count).from(messages),
        db.select(count).from(messages).where(sql`DATE(${messages.createdAt}) = CURRENT_DATE`),
        db.select(count).from(callHistory),
        db.select(count).from(callHistory).where(sql`DATE(${callHistory.createdAt}) = CURRENT_DATE`),
        db.select(count).from(conversations),
      ]);

    return {
      users: { total: totalUsers.count },
      messages: { total: totalMessages.count, today: todayMessages.count },
      calls: { total: totalCalls.count, today: todayCalls.count },
      conversations: { total: totalConversations.count },
    };
  }

  async getSystemHealth() {
    const server = { status: "running", uptime: process.uptime(), memory: process.memoryUsage() };
    try {
      const result = await db.execute(sql`select pg_size_pretty(pg_database_size(current_database())) as size`);
      return { database: { status: "healthy", size: String((result.rows[0] as any)?.size ?? "Unknown") }, server };
    } catch (error) {
      console.error("[Health] Database check failed:", error);
      return { database: { status: "error", size: "Unknown" }, server };
    }
  }

  // ─── Users ───
  async listUsersForAdmin(deleted: boolean) {
    return await db.select(adminUserColumns).from(users)
      .where(deleted ? isNotNull(users.deletedAt) : isNull(users.deletedAt))
      .orderBy(users.createdAt, users.id);
  }

  async getUserForAdmin(id: number) {
    const [user] = await db.select(adminUserColumns).from(users).where(eq(users.id, id));
    return user;
  }

  /** Includes soft-deleted accounts: NRP stays unique across them. */
  async findUserByNrp(nrp: string) {
    const [user] = await db.select(adminUserColumns).from(users).where(eq(users.nrp, nrp));
    return user;
  }

  async insertUser(values: UpsertUser) {
    const [user] = await db.insert(users).values(values).returning(adminUserColumns);
    return user;
  }

  async updateUser(id: number, values: Partial<UpsertUser>) {
    const [user] = await db.update(users)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(users.id, id))
      .returning(adminUserColumns);
    return user;
  }

  // ─── Lapsit ───
  async getAllLapsitReports() {
    return await db.select({
      id: lapsitReports.id,
      reporterId: lapsitReports.reportedById,
      reporterName: users.callsign,
      reporterNrp: users.nrp,
      categoryName: lapsitCategories.name,
      title: lapsitReports.title,
      status: lapsitReports.status,
      priority: lapsitReports.priority,
      classification: lapsitReports.classification,
      location: lapsitReports.location,
      details: lapsitReports.content,
      attachmentUrl: lapsitReports.attachmentUrl,
      attachmentName: lapsitReports.attachmentName,
      createdAt: lapsitReports.createdAt,
    })
      .from(lapsitReports)
      .leftJoin(users, eq(lapsitReports.reportedById, users.id))
      .leftJoin(lapsitCategories, eq(lapsitReports.categoryId, lapsitCategories.id))
      .orderBy(desc(lapsitReports.createdAt));
  }

  async getLapsitCategories() {
    return await db.select().from(lapsitCategories);
  }

  async createLapsitCategory(name: string, createdById: number) {
    const [category] = await db.insert(lapsitCategories).values({ name, createdById }).returning();
    return category;
  }

  async insertLapsitReport(values: typeof lapsitReports.$inferInsert) {
    const [report] = await db.insert(lapsitReports).values({ ...values, createdAt: new Date() }).returning();
    return report;
  }

  async deleteLapsitReport(reportId: number): Promise<void> {
    await db.delete(lapsitReports).where(eq(lapsitReports.id, reportId));
  }
}

export const cmsStorage = new CMSStorage();
