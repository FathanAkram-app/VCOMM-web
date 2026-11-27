import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  conversationMembers,
  conversations,
  federationIntroduceBlock,
  federationRegistryCache,
  federationOutbox,
  federationPeers,
  messages,
  users,
  type Conversation,
  type DeliveryStatus,
  type FederationOutboxEntry,
  type FederationPeerRow,
  type Message,
} from '@shared/schema';
import { db } from '../db';
import type { DirectoryUser, FederationEvent } from './types';

/** Shadow users can never log in; this is not a valid bcrypt hash. */
const SHADOW_PASSWORD = '!federated-account';

export interface MemberSiteInfo {
  userId: number;
  role: string;
  homeSite: string | null;
  remoteUserId: number | null;
}

export interface DeliveredRow {
  id: number;
  conversationId: number | null;
  senderId: number;
  globalId: string;
  originSite: string | null;
}

export class FederationStorage {
  // ─── Users / directory ───

  /**
   * Local accounts this site publishes to its peers: every account of this server, admins and
   * super admins included, so they can be reached from other sites and their messages there show
   * their real name (not a "SITE-x-<id>" placeholder). Roles stay on this server.
   */
  async getLocalDirectory(): Promise<Omit<DirectoryUser, 'online'>[]> {
    return db
      .select({
        id: users.id,
        nrp: users.nrp,
        callsign: users.callsign,
        fullName: users.fullName,
        rank: users.rank,
        branch: users.branch,
      })
      .from(users)
      .where(isNull(users.homeSite));
  }

  /** Cheap fingerprint of the local directory: number of users and latest change. */
  async getDirectoryVersion(): Promise<string> {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int`, latest: sql<string | null>`max(${users.updatedAt})::text` })
      .from(users)
      .where(isNull(users.homeSite));
    return `${row?.count ?? 0}:${row?.latest ?? ''}`;
  }

  async isLocalUser(userId: number): Promise<boolean> {
    const [row] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.homeSite)));
    return !!row;
  }

  async findShadowUserId(site: string, remoteUserId: number): Promise<number | null> {
    const [row] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.homeSite, site), eq(users.remoteUserId, remoteUserId)));
    return row?.id ?? null;
  }

  /** Create or refresh the shadow row for a user that lives on `site`. */
  async upsertShadowUser(site: string, user: Omit<DirectoryUser, 'online'>): Promise<number> {
    const values = {
      nrp: `${user.nrp}@${site}`,
      callsign: user.callsign,
      fullName: user.fullName,
      rank: user.rank,
      branch: user.branch,
    };
    const [row] = await db
      .insert(users)
      .values({ ...values, password: SHADOW_PASSWORD, homeSite: site, remoteUserId: user.id, role: 'user' })
      .onConflictDoUpdate({
        target: [users.homeSite, users.remoteUserId],
        set: { ...values, updatedAt: new Date() },
      })
      .returning({ id: users.id });
    return row.id;
  }

  /**
   * Shadow for a user we only know by reference (e.g. a member from a third site we have not
   * synced yet). The next directory sync with that site fills in the real details.
   */
  async ensureShadowUser(site: string, remoteUserId: number): Promise<number> {
    const existing = await this.findShadowUserId(site, remoteUserId);
    if (existing) return existing;

    const [row] = await db
      .insert(users)
      .values({
        nrp: `${remoteUserId}@${site}`,
        callsign: `${site}-${remoteUserId}`,
        password: SHADOW_PASSWORD,
        homeSite: site,
        remoteUserId,
        role: 'user',
      })
      .onConflictDoNothing()
      .returning({ id: users.id });
    return row?.id ?? (await this.findShadowUserId(site, remoteUserId))!;
  }

  async getUsersSiteInfo(userIds: number[]): Promise<Map<number, { homeSite: string | null; remoteUserId: number | null }>> {
    if (userIds.length === 0) return new Map();
    const rows = await db
      .select({ id: users.id, homeSite: users.homeSite, remoteUserId: users.remoteUserId })
      .from(users)
      .where(inArray(users.id, userIds));
    return new Map(rows.map((row) => [row.id, { homeSite: row.homeSite, remoteUserId: row.remoteUserId }]));
  }

  /**
   * Users of `site` as this server knows them, for a peer that is not paired with that site
   * (directory through a relay). Placeholders for users never synced are left out: passing them on
   * would overwrite real details another route may have delivered.
   */
  async getShadowDirectory(site: string): Promise<(Omit<DirectoryUser, 'online'> & { shadowId: number })[]> {
    const rows = await db
      .select({
        shadowId: users.id,
        id: users.remoteUserId,
        nrp: users.nrp,
        callsign: users.callsign,
        fullName: users.fullName,
        rank: users.rank,
        branch: users.branch,
      })
      .from(users)
      .where(eq(users.homeSite, site));
    const suffix = `@${site}`;
    return rows.flatMap((row) => {
      if (!row.id) return [];
      const isPlaceholder = row.nrp === `${row.id}${suffix}` && row.callsign === `${site}-${row.id}`;
      if (isPlaceholder) return [];
      const nrp = row.nrp.endsWith(suffix) ? row.nrp.slice(0, -suffix.length) : row.nrp;
      return [{ ...row, id: row.id, nrp }];
    });
  }

  async getShadowUserIdsForSite(site: string): Promise<number[]> {
    const rows = await db.select({ id: users.id }).from(users).where(eq(users.homeSite, site));
    return rows.map((row) => row.id);
  }

  // ─── Conversations ───

  async getConversation(conversationId: number): Promise<Conversation | undefined> {
    const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
    return row;
  }

  async findConversationByGlobalId(globalId: string): Promise<Conversation | undefined> {
    const [row] = await db.select().from(conversations).where(eq(conversations.globalId, globalId));
    return row;
  }

  async getMembersWithSite(conversationId: number): Promise<MemberSiteInfo[]> {
    const rows = await db
      .select({
        userId: conversationMembers.userId,
        role: conversationMembers.role,
        homeSite: users.homeSite,
        remoteUserId: users.remoteUserId,
      })
      .from(conversationMembers)
      .innerJoin(users, eq(conversationMembers.userId, users.id))
      .where(eq(conversationMembers.conversationId, conversationId));
    return rows.map((row) => ({ ...row, role: row.role ?? 'member' }));
  }

  async createConversation(data: {
    globalId: string;
    homeSite: string | null;
    isGroup: boolean;
    name: string | null;
    description: string | null;
    classification: string | null;
    createdById: number;
    updatedAt: Date;
  }): Promise<Conversation> {
    const [row] = await db
      .insert(conversations)
      .values({ ...data, createdAt: new Date() })
      .onConflictDoNothing({ target: conversations.globalId })
      .returning();
    // Lost a race with a concurrent insert of the same conversation: use that one
    return row ?? (await this.findConversationByGlobalId(data.globalId))!;
  }

  async updateConversationMeta(
    conversationId: number,
    data: { name: string | null; description: string | null; classification: string | null; updatedAt: Date },
  ): Promise<void> {
    await db.update(conversations).set(data).where(eq(conversations.id, conversationId));
  }

  /** Make the member list exactly `desired` (adds, removes and role changes). */
  async setConversationMembers(conversationId: number, desired: { userId: number; role: string }[]): Promise<boolean> {
    const current = await db
      .select({ id: conversationMembers.id, userId: conversationMembers.userId, role: conversationMembers.role })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, conversationId));

    const desiredByUser = new Map(desired.map((member) => [member.userId, member.role]));
    const currentByUser = new Map(current.map((member) => [member.userId, member]));
    let changed = false;

    const removedIds = current.filter((member) => !desiredByUser.has(member.userId)).map((member) => member.id);
    if (removedIds.length > 0) {
      await db.delete(conversationMembers).where(inArray(conversationMembers.id, removedIds));
      changed = true;
    }

    for (const [userId, role] of Array.from(desiredByUser.entries())) {
      const existing = currentByUser.get(userId);
      if (!existing) {
        await db.insert(conversationMembers).values({
          conversationId, userId, role, joinedAt: new Date(),
          // Messages from before joining are not unread for the new member
          lastReadMessageId: sql`(SELECT COALESCE(MAX(m.id), 0) FROM messages m WHERE m.conversation_id = ${conversationId})`,
        });
        changed = true;
      } else if (existing.role !== role) {
        await db.update(conversationMembers).set({ role }).where(eq(conversationMembers.id, existing.id));
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Give a freshly created direct chat its deterministic cross-site id. Returns the conversation
   * that now owns that id: the fresh one, or an existing copy (the fresh one is then removed).
   */
  async assignGlobalId(conversationId: number, globalId: string): Promise<number> {
    const existing = await this.findConversationByGlobalId(globalId);
    if (existing && existing.id !== conversationId) {
      await db.delete(conversationMembers).where(eq(conversationMembers.conversationId, conversationId));
      await db.delete(conversations).where(eq(conversations.id, conversationId));
      return existing.id;
    }
    await db.update(conversations).set({ globalId }).where(eq(conversations.id, conversationId));
    return conversationId;
  }

  // ─── Messages ───

  async getMessage(messageId: number): Promise<Message | undefined> {
    const [row] = await db.select().from(messages).where(eq(messages.id, messageId));
    return row;
  }

  async findMessageByGlobalId(globalId: string): Promise<Message | undefined> {
    const [row] = await db.select().from(messages).where(eq(messages.globalId, globalId));
    return row;
  }

  async findMessagesByGlobalIds(globalIds: string[]): Promise<Message[]> {
    if (globalIds.length === 0) return [];
    return db.select().from(messages).where(inArray(messages.globalId, globalIds));
  }

  async setDeliveryStatus(messageId: number, status: DeliveryStatus): Promise<void> {
    await db.update(messages).set({ deliveryStatus: status }).where(eq(messages.id, messageId));
  }

  /** Move messages forward to `status`; never moves a message backwards (e.g. delivered -> sent). */
  async advanceDeliveryStatus(messageIds: number[], status: DeliveryStatus): Promise<number[]> {
    if (messageIds.length === 0) return [];
    const earlier: DeliveryStatus[] = status === 'delivered' ? ['pending', 'sent'] : ['pending'];
    const rows = await db
      .update(messages)
      .set({ deliveryStatus: status })
      .where(and(inArray(messages.id, messageIds), inArray(messages.deliveryStatus, earlier)))
      .returning({ id: messages.id });
    return rows.map((row) => row.id);
  }

  /**
   * A user just connected: everything sent to them that was waiting (status "sent") is now
   * delivered. Returns the affected messages so senders can be told.
   */
  async markDeliveredForRecipient(userId: number): Promise<DeliveredRow[]> {
    const memberOf = db
      .select({ id: conversationMembers.conversationId })
      .from(conversationMembers)
      .where(eq(conversationMembers.userId, userId));

    return db
      .update(messages)
      .set({ deliveryStatus: 'delivered' })
      .where(and(
        eq(messages.deliveryStatus, 'sent'),
        ne(messages.senderId, userId),
        inArray(messages.conversationId, memberOf),
      ))
      .returning({
        id: messages.id,
        conversationId: messages.conversationId,
        senderId: messages.senderId,
        globalId: messages.globalId,
        originSite: messages.originSite,
      });
  }

  /** Same rule as storage.markConversationMessagesAsRead, but reports what changed. */
  async markConversationRead(conversationId: number, readerId: number): Promise<{ id: number; senderId: number }[]> {
    // The reader's own unread count: everything up to the newest message is read for them
    await db
      .update(conversationMembers)
      .set({
        lastReadMessageId: sql`GREATEST(COALESCE(${conversationMembers.lastReadMessageId}, 0), (SELECT COALESCE(MAX(m.id), 0) FROM messages m WHERE m.conversation_id = ${conversationId}))`,
      })
      .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, readerId)));
    // The senders' read receipts (✓✓ biru)
    return db
      .update(messages)
      .set({ isRead: true })
      .where(and(
        eq(messages.conversationId, conversationId),
        ne(messages.senderId, readerId),
        eq(messages.isRead, false),
      ))
      .returning({ id: messages.id, senderId: messages.senderId });
  }

  // ─── Outbox ───

  async enqueue(peerSite: string, event: FederationEvent): Promise<void> {
    await db
      .insert(federationOutbox)
      .values({ peerSite, eventId: event.id, eventType: event.type, payload: event })
      .onConflictDoNothing({ target: federationOutbox.eventId });
  }

  async takeBatch(peerSite: string, limit: number): Promise<FederationOutboxEntry[]> {
    return db
      .select()
      .from(federationOutbox)
      .where(eq(federationOutbox.peerSite, peerSite))
      .orderBy(asc(federationOutbox.id))
      .limit(limit);
  }

  async removeFromOutbox(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await db.delete(federationOutbox).where(inArray(federationOutbox.id, ids));
  }

  async recordOutboxFailure(ids: number[], error: string): Promise<void> {
    if (ids.length === 0) return;
    await db
      .update(federationOutbox)
      .set({ attempts: sql`${federationOutbox.attempts} + 1`, lastError: error.slice(0, 500) })
      .where(inArray(federationOutbox.id, ids));
  }

  // ─── Paired peers ───

  async listPairedPeers(): Promise<FederationPeerRow[]> {
    return db.select().from(federationPeers).orderBy(asc(federationPeers.siteCode));
  }

  async savePairedPeer(peer: Omit<FederationPeerRow, 'pairedAt' | 'introducedBy'> & { introducedBy?: string | null }): Promise<void> {
    const row = { ...peer, introducedBy: peer.introducedBy ?? null };
    await db
      .insert(federationPeers)
      .values(row)
      .onConflictDoUpdate({
        target: federationPeers.siteCode,
        set: { siteName: row.siteName, baseUrl: row.baseUrl, secret: row.secret, pairedBy: row.pairedBy, introducedBy: row.introducedBy, pairedAt: new Date() },
      });
  }

  // ─── Sites not to be introduced again ───

  async listIntroduceBlocks(): Promise<string[]> {
    const rows = await db.select({ siteCode: federationIntroduceBlock.siteCode }).from(federationIntroduceBlock);
    return rows.map((row) => row.siteCode);
  }

  async blockIntroduction(siteCode: string): Promise<void> {
    await db.insert(federationIntroduceBlock).values({ siteCode }).onConflictDoNothing();
  }

  async unblockIntroduction(siteCode: string): Promise<void> {
    await db.delete(federationIntroduceBlock).where(eq(federationIntroduceBlock.siteCode, siteCode));
  }

  async deletePairedPeer(siteCode: string): Promise<boolean> {
    const rows = await db.delete(federationPeers).where(eq(federationPeers.siteCode, siteCode)).returning({ siteCode: federationPeers.siteCode });
    return rows.length > 0;
  }

  // ─── Last list read from the master IP registry ───

  async getRegistryCache(): Promise<unknown> {
    const [row] = await db
      .select({ cache: federationRegistryCache.cache })
      .from(federationRegistryCache)
      .where(eq(federationRegistryCache.id, 1));
    return row?.cache ?? null;
  }

  async saveRegistryCache(cache: unknown): Promise<void> {
    await db
      .insert(federationRegistryCache)
      .values({ id: 1, cache: cache as any, updatedAt: new Date() })
      .onConflictDoUpdate({ target: federationRegistryCache.id, set: { cache: cache as any, updatedAt: new Date() } });
  }

  async countOutbox(): Promise<Map<string, number>> {
    const rows = await db
      .select({ peerSite: federationOutbox.peerSite, count: sql<number>`count(*)::int` })
      .from(federationOutbox)
      .groupBy(federationOutbox.peerSite);
    return new Map(rows.map((row) => [row.peerSite, row.count]));
  }
}

export const federationStorage = new FederationStorage();
