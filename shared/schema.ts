import {
  pgTable,
  text,
  varchar,
  serial,
  integer,
  boolean,
  timestamp,
  jsonb,
  index,
  unique,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// Session storage table
export const sessions = pgTable(
  "sessions",
  {
    sid: varchar("sid").primaryKey(),
    sess: jsonb("sess").notNull(),
    expire: timestamp("expire").notNull(),
  },
  (table) => [index("IDX_session_expire").on(table.expire)],
);

// Users table
export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    callsign: text("callsign").notNull(), // Username/callsign - NOT unique, multiple users can share
    password: text("password").notNull(),
    nrp: text("nrp").notNull().unique(), // NRP/Personnel ID - UNIQUE login identifier
    fullName: varchar("full_name"), // Nama lengkap
    rank: varchar("rank"), // Pangkat
    branch: varchar("branch"), // Cabang/Unit
    role: varchar("role").default("user"), // user, admin, super_admin
    status: varchar("status").default("offline"),
    profileImageUrl: varchar("profile_image_url"),
    gotifyClientToken: varchar("gotify_client_token", { length: 255 }), // Gotify push notification token
    gotifyTokenUpdatedAt: timestamp("gotify_token_updated_at"),
    resetToken: varchar("reset_token", { length: 6 }),
    resetTokenExpiry: timestamp("reset_token_expiry"),
    // Federation: a "shadow" row mirrors a user whose account lives on another site's server.
    // homeSite is that site's code (null = local account), remoteUserId is their id over there.
    homeSite: varchar("home_site", { length: 32 }),
    remoteUserId: integer("remote_user_id"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (table) => [
    unique("users_home_site_remote_user_id_unique").on(
      table.homeSite,
      table.remoteUserId,
    ),
  ],
);

// Devices that have logged in, keyed by hardware ID (Android ID / iOS identifierForVendor)
export const userDevices = pgTable(
  "user_devices",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .references(() => users.id)
      .notNull(),
    hardwareId: varchar("hardware_id", { length: 128 }).notNull(),
    deviceName: varchar("device_name", { length: 255 }),
    appVersion: varchar("app_version", { length: 32 }),
    platform: varchar("platform", { length: 16 }),
    lastIp: varchar("last_ip", { length: 45 }),
    firstLoginAt: timestamp("first_login_at").defaultNow(),
    lastLoginAt: timestamp("last_login_at").defaultNow(),
  },
  (table) => [
    unique("user_devices_user_id_hardware_id_unique").on(
      table.userId,
      table.hardwareId,
    ),
    index("IDX_user_devices_hardware_id").on(table.hardwareId),
  ],
);

// FCM tokens table for push notifications
export const fcmTokens = pgTable("fcm_tokens", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .references(() => users.id)
    .notNull(),
  token: text("token").notNull().unique(),
  deviceId: varchar("device_id", { length: 255 }),
  platform: varchar("platform", { length: 10 }).notNull(), // 'android' or 'ios'
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Conversations table (both group chats and direct chats)
export const conversations = pgTable("conversations", {
  id: serial("id").primaryKey(),
  createdById: integer("created_by_id")
    .references(() => users.id)
    .notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  isGroup: boolean("is_group").default(false),
  name: varchar("name"),
  description: text("description"),
  classification: varchar("classification"),
  lastMessage: text("last_message"),
  lastMessageTime: timestamp("last_message_time"),
  // Federation: stable id shared by every site's copy of this conversation, and the site that
  // owns it (null = this server). The owner is the source of truth for group membership.
  globalId: uuid("global_id").defaultRandom().notNull().unique(),
  homeSite: varchar("home_site", { length: 32 }),
});

// Conversation members table
export const conversationMembers = pgTable("conversation_members", {
  id: serial("id").primaryKey(),
  conversationId: integer("conversation_id")
    .references(() => conversations.id)
    .notNull(),
  userId: integer("user_id")
    .references(() => users.id)
    .notNull(),
  role: varchar("role").default("member"), // 'admin' or 'member'
  joinedAt: timestamp("joined_at").defaultNow(),
  isHidden: boolean("is_hidden").default(false), // Hide conversation from user's list
  isMuted: boolean("is_muted").default(false), // Mute notifications for this conversation
  // Last message this member has read (messages.id, local insert order). Messages after it from
  // others are unread for this member only; null = never opened since this column was added.
  lastReadMessageId: integer("last_read_message_id"),
});

// Messages table
export const messages = pgTable("messages", {
  id: serial("id").primaryKey(),
  content: text("content").notNull(),
  senderId: integer("sender_id")
    .notNull()
    .references(() => users.id),
  conversationId: integer("conversation_id").references(() => conversations.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  classification: varchar("classification"),
  // Attachment fields
  hasAttachment: boolean("has_attachment").default(false),
  attachmentType: varchar("attachment_type"), // 'image', 'document', 'audio', 'video'
  attachmentUrl: varchar("attachment_url"),
  attachmentName: varchar("attachment_name"),
  attachmentSize: integer("attachment_size"), // in bytes
  attachmentThumbnailUrl: varchar("attachment_thumbnail_url"),
  // Reply, Forward, Delete features
  replyToId: integer("reply_to_id").references((): AnyPgColumn => messages.id),
  forwardedFromId: integer("forwarded_from_id").references(
    (): AnyPgColumn => messages.id,
  ),
  isDeleted: boolean("is_deleted").default(false),
  isRead: boolean("is_read").default(false),
  // Federation: stable id across sites, and the site the message was written on (null = here)
  globalId: uuid("global_id").defaultRandom().notNull().unique(),
  originSite: varchar("origin_site", { length: 32 }),
  // pending (waiting for a remote site) -> sent (stored, recipient not connected) -> delivered
  deliveryStatus: varchar("delivery_status", { length: 16 })
    .default("sent")
    .notNull(),
});

// Call history table
export const callHistory = pgTable("call_history", {
  id: serial("id").primaryKey(),
  callId: varchar("call_id").notNull(), // unique identifier for the call
  callType: varchar("call_type").notNull(), // 'audio', 'video', 'group_audio', 'group_video'
  initiatorId: integer("initiator_id")
    .references(() => users.id)
    .notNull(),
  conversationId: integer("conversation_id").references(() => conversations.id),
  participants: text("participants").array(), // array of user IDs who participated
  status: varchar("status").notNull(), // 'completed', 'missed', 'rejected', 'failed'
  startTime: timestamp("start_time").notNull(),
  endTime: timestamp("end_time"),
  duration: integer("duration"), // in seconds
  createdAt: timestamp("created_at").defaultNow(),
});

// Deleted messages per user table (for "delete for me" functionality)
export const deletedMessagesPerUser = pgTable(
  "deleted_messages_per_user",
  {
    id: serial("id").primaryKey(),
    messageId: integer("message_id")
      .references(() => messages.id)
      .notNull(),
    userId: integer("user_id")
      .references(() => users.id)
      .notNull(),
    deletedAt: timestamp("deleted_at").defaultNow(),
  },
  (table) => ({
    uniqueUserMessage: unique().on(table.messageId, table.userId),
  }),
);

// Lapsit Categories table
export const lapsitCategories = pgTable("lapsit_categories", {
  id: serial("id").primaryKey(),
  name: varchar("name").notNull(),
  description: text("description"),
  createdById: integer("created_by_id")
    .references(() => users.id)
    .notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Lapsit Sub Categories table
export const lapsitSubCategories = pgTable("lapsit_subcategories", {
  id: serial("id").primaryKey(),
  categoryId: integer("category_id")
    .notNull()
    .references(() => lapsitCategories.id),
  name: varchar("name").notNull(),
  description: text("description"),
  orderIndex: integer("order_index").default(0),
  createdAt: timestamp("created_at").defaultNow(),
});

// Lapsit Reports table
export const lapsitReports = pgTable("lapsit_reports", {
  id: serial("id").primaryKey(),
  categoryId: integer("category_id")
    .references(() => lapsitCategories.id)
    .notNull(),
  subCategoryId: integer("sub_category_id").references(
    () => lapsitSubCategories.id,
  ),
  title: varchar("title").notNull(),
  content: text("content").notNull(),
  reportedById: integer("reported_by_id")
    .references(() => users.id)
    .notNull(),
  status: varchar("status").default("pending"), // 'pending', 'reviewed', 'approved', 'rejected'
  classification: varchar("classification").default("UNCLASSIFIED"), // same as message classifications
  priority: varchar("priority").default("normal"), // 'low', 'normal', 'high', 'urgent'
  location: varchar("location"), // optional location info
  coordinates: varchar("coordinates"), // optional GPS coordinates
  attachmentUrl: varchar("attachment_url"), // optional file attachment
  attachmentName: varchar("attachment_name"),
  reviewedById: integer("reviewed_by_id").references(() => users.id), // who reviewed the report
  reviewedAt: timestamp("reviewed_at"),
  reviewNotes: text("review_notes"), // notes from reviewer
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Schema types
export type User = typeof users.$inferSelect;
export type UpsertUser = typeof users.$inferInsert;
export type FcmToken = typeof fcmTokens.$inferSelect;
export type InsertFcmToken = typeof fcmTokens.$inferInsert;
export type CallHistory = typeof callHistory.$inferSelect;
export type InsertCallHistory = typeof callHistory.$inferInsert;
export type LapsitCategory = typeof lapsitCategories.$inferSelect;
export type InsertLapsitCategory = typeof lapsitCategories.$inferInsert;
export type LapsitSubCategory = typeof lapsitSubCategories.$inferSelect;
export type InsertLapsitSubCategory = typeof lapsitSubCategories.$inferInsert;
export type LapsitReport = typeof lapsitReports.$inferSelect;
export type InsertLapsitReport = typeof lapsitReports.$inferInsert;

// CMS Reference Tables for Military Administration

// Military Ranks Reference Table
export const militaryRanks = pgTable("military_ranks", {
  id: serial("id").primaryKey(),
  rankCode: varchar("rank_code", { length: 10 }).notNull().unique(),
  rankName: varchar("rank_name", { length: 100 }).notNull(),
  branch: varchar("branch", { length: 50 }).notNull(), // TNI AD, TNI AU, TNI AL, POLRI
  level: integer("level").notNull(), // 1-20 for hierarchy
  isOfficer: boolean("is_officer").default(false),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Military Branches Reference Table
export const militaryBranches = pgTable("military_branches", {
  id: serial("id").primaryKey(),
  branchCode: varchar("branch_code", { length: 10 }).notNull().unique(),
  branchName: varchar("branch_name", { length: 100 }).notNull(),
  branchFullName: varchar("branch_full_name", { length: 200 }).notNull(),
  description: text("description"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Military Units Reference Table
export const militaryUnits = pgTable("military_units", {
  id: serial("id").primaryKey(),
  unitCode: varchar("unit_code", { length: 20 }).notNull().unique(),
  unitName: varchar("unit_name", { length: 200 }).notNull(),
  branchId: integer("branch_id").references(() => militaryBranches.id),
  parentUnitId: integer("parent_unit_id").references(() => militaryUnits.id),
  unitType: varchar("unit_type", { length: 50 }), // Kodam, Korem, Kodim, Koramil, dll
  location: varchar("location", { length: 200 }),
  commanderNrp: varchar("commander_nrp", { length: 20 }),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Federation events waiting to be delivered to a peer site (store-and-forward)
export const federationOutbox = pgTable(
  "federation_outbox",
  {
    id: serial("id").primaryKey(),
    peerSite: varchar("peer_site", { length: 32 }).notNull(),
    eventId: uuid("event_id").notNull().unique(),
    eventType: varchar("event_type", { length: 64 }).notNull(),
    payload: jsonb("payload").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("IDX_federation_outbox_peer_site").on(table.peerSite, table.id),
  ],
);

// Peer sites connected by an admin through pairing (see server/federation/pairing.ts).
// The secret signs every request between the two sites; it is never sent to clients.
export const federationPeers = pgTable("federation_peers", {
  siteCode: varchar("site_code", { length: 32 }).primaryKey(),
  siteName: varchar("site_name", { length: 100 }).notNull(),
  baseUrl: varchar("base_url", { length: 255 }).notNull(),
  secret: varchar("secret", { length: 128 }).notNull(),
  pairedBy: integer("paired_by"),
  pairedAt: timestamp("paired_at").defaultNow().notNull(),
  // Site that introduced this peer (server/federation/introduction.ts); null = paired by an admin
  introducedBy: varchar("introduced_by", { length: 32 }),
});

// Sites this site will not be introduced to again: an admin removed the link on one side
export const federationIntroduceBlock = pgTable("federation_introduce_block", {
  siteCode: varchar("site_code", { length: 32 }).primaryKey(),
  blockedAt: timestamp("blocked_at").defaultNow().notNull(),
});

// Last list of sites read from the master IP registry (server/federation/registry.ts), shown in
// Admin -> Federasi when the registry cannot be reached. One row (id 1).
export const federationRegistryCache = pgTable("federation_registry_cache", {
  id: integer("id").primaryKey().default(1),
  cache: jsonb("cache"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// System Configuration Table for Menu and App Settings
export const systemConfig = pgTable("system_config", {
  id: serial("id").primaryKey(),
  configKey: varchar("config_key", { length: 100 }).notNull().unique(),
  configValue: text("config_value").notNull(),
  configDescription: text("config_description"),
  configType: varchar("config_type", { length: 20 }).default("string"), // string, number, boolean, json
  category: varchar("category", { length: 50 }).default("general"), // menu, security, feature, etc
  isEditable: boolean("is_editable").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Admin Activity Logs
export const adminLogs = pgTable("admin_logs", {
  id: serial("id").primaryKey(),
  adminId: varchar("admin_id").notNull(),
  action: varchar("action", { length: 100 }).notNull(),
  targetTable: varchar("target_table", { length: 50 }),
  targetId: varchar("target_id", { length: 50 }),
  oldData: jsonb("old_data"),
  newData: jsonb("new_data"),
  ipAddress: varchar("ip_address", { length: 45 }),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Type exports for CMS tables
export type MilitaryRank = typeof militaryRanks.$inferSelect;
export type InsertMilitaryRank = typeof militaryRanks.$inferInsert;
export type MilitaryBranch = typeof militaryBranches.$inferSelect;
export type InsertMilitaryBranch = typeof militaryBranches.$inferInsert;
export type MilitaryUnit = typeof militaryUnits.$inferSelect;
export type InsertMilitaryUnit = typeof militaryUnits.$inferInsert;
export type SystemConfig = typeof systemConfig.$inferSelect;
export type InsertSystemConfig = typeof systemConfig.$inferInsert;
export type AdminLog = typeof adminLogs.$inferSelect;
export type InsertAdminLog = typeof adminLogs.$inferInsert;

// Create schema for user registration
export const registerUserSchema = createInsertSchema(users).pick({
  callsign: true,
  password: true,
  nrp: true,
  fullName: true,
  rank: true,
  branch: true,
});
export type RegisterUser = z.infer<typeof registerUserSchema>;

// Login schema - uses NRP as the unique login identifier
export const loginSchema = z.object({
  nrp: z.string().min(1, "NRP/Personnel ID is required"),
  password: z.string().min(1, "Password is required"),
  // Device identity (optional so older app builds and the web client can still log in)
  hardwareId: z.string().trim().min(1).max(128).optional(),
  deviceName: z.string().trim().max(255).optional(),
  appVersion: z.string().trim().max(32).optional(),
  platform: z.enum(["android", "ios", "web"]).optional(),
});
export type LoginCredentials = z.infer<typeof loginSchema>;

// Message types
export type Message = typeof messages.$inferSelect;
export const insertMessageSchema = createInsertSchema(messages).pick({
  content: true,
  senderId: true,
  conversationId: true,
  classification: true,
  hasAttachment: true,
  attachmentType: true,
  attachmentUrl: true,
  attachmentName: true,
  attachmentSize: true,
  attachmentThumbnailUrl: true,
  replyToId: true,
  forwardedFromId: true,
  isDeleted: true,
});
export type InsertMessage = z.infer<typeof insertMessageSchema>;

// Create schema for conversations
export type Conversation = typeof conversations.$inferSelect;
export const insertConversationSchema = createInsertSchema(conversations).pick({
  name: true,
  isGroup: true,
  description: true,
  classification: true,
});
export type InsertConversation = z.infer<typeof insertConversationSchema>;

// Conversation members types
export type ConversationMember = typeof conversationMembers.$inferSelect;
export const insertConversationMemberSchema = createInsertSchema(
  conversationMembers,
).pick({
  conversationId: true,
  userId: true,
});
export type InsertConversationMember = z.infer<
  typeof insertConversationMemberSchema
>;

export type UserDevice = typeof userDevices.$inferSelect;
export type FederationOutboxEntry = typeof federationOutbox.$inferSelect;
export type FederationPeerRow = typeof federationPeers.$inferSelect;

export const DELIVERY_STATUSES = ["pending", "sent", "delivered"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

// WebSocket message types
export type WebSocketMessage = {
  type:
    | "auth"
    | "session_terminated"
    | "pong"
    | "ping"
    | "user_status"
    | "presence_snapshot"
    | "typing"
    | "read_receipt"
    | "new_message"
    | "message_deleted"
    | "initiate_call"
    | "accept_call"
    | "reject_call"
    | "end_call"
    | "call_missed"
    | "webrtc_ready"
    | "incoming_call"
    | "call_accepted"
    | "call_rejected"
    | "call_failed"
    | "call_ended"
    | "webrtc_offer"
    | "webrtc_answer"
    | "webrtc_ice_candidate"
    | "start_group_call"
    | "join_group_call"
    | "leave_group_call"
    | "reject_group_call"
    | "incoming_group_call"
    | "group_call_participants_update"
    | "group_call_ended"
    | "request_group_participants"
    | "group_participant_refresh"
    | "group_webrtc_offer"
    | "group_webrtc_answer"
    | "group_webrtc_ice_candidate"
    | "group_call_initiated"
    | "group_call_no_participants"
    | "initiate_group_webrtc"
    | "participant_left"
    | "group_call_user_left"
    | "group_call_rejected"
    | "group_update"
    | "auth_error"
    | "message_status"
    | "site_status";
  payload: any;
};

// Military ranks for dropdown select
export const RANKS = [
  "PVT",
  "PFC",
  "SPC",
  "CPL",
  "SGT",
  "SSG",
  "SFC",
  "MSG",
  "1SG",
  "SGM",
  "CSM",
  "2LT",
  "1LT",
  "CPT",
  "MAJ",
  "LTC",
  "COL",
  "BG",
  "MG",
  "LTG",
  "GEN",
] as const;

// Military branches for dropdown select
export const BRANCHES = [
  "ARMY",
  "NAVY",
  "AIR FORCE",
  "MARINES",
  "SPECIAL FORCES",
  "INTELLIGENCE",
  "CYBER",
] as const;

// Classification levels for messages and conversations
export const CLASSIFICATION_LEVELS = [
  "UNCLASSIFIED",
  "CONFIDENTIAL",
  "SECRET",
  "TOP SECRET",
] as const;

// Lapsit report status options
export const LAPSIT_STATUS = [
  "pending",
  "reviewed",
  "approved",
  "rejected",
] as const;

// Lapsit priority levels
export const LAPSIT_PRIORITY = ["low", "normal", "high", "urgent"] as const;

// Lapsit category schemas
export const insertLapsitCategorySchema = createInsertSchema(
  lapsitCategories,
).pick({
  name: true,
  description: true,
});
export type InsertLapsitCategoryData = z.infer<
  typeof insertLapsitCategorySchema
>;

// Lapsit report schemas
export const insertLapsitReportSchema = createInsertSchema(lapsitReports).pick({
  categoryId: true,
  title: true,
  content: true,
  classification: true,
  priority: true,
  location: true,
  coordinates: true,
  attachmentUrl: true,
  attachmentName: true,
});
export type InsertLapsitReportData = z.infer<typeof insertLapsitReportSchema>;
