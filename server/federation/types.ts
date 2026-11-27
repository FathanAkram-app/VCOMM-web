import { z } from 'zod';

/** Wire protocol between sites (version 1). Every inbound payload is validated with these schemas. */

export const FEDERATION_API_PREFIX = '/federation/v1';

export type LinkStatus = 'connected' | 'connecting' | 'disconnected';

const siteCode = z.string().regex(/^[A-Z0-9_-]{1,32}$/);
const id = z.number().int().positive();

/** A user identified by the site that owns the account and the user's id on that site. */
export const userRefSchema = z.object({ site: siteCode, id });
export type UserRef = z.infer<typeof userRefSchema>;

/** Directory entry a site publishes for each of its own (non-shadow) users. */
export const directoryUserSchema = z.object({
  id,
  nrp: z.string().max(64),
  callsign: z.string().max(100),
  fullName: z.string().max(200).nullable(),
  rank: z.string().max(100).nullable(),
  branch: z.string().max(100).nullable(),
  online: z.boolean(),
});
export type DirectoryUser = z.infer<typeof directoryUserSchema>;

export const conversationDescriptorSchema = z.object({
  globalId: z.string().uuid(),
  isGroup: z.boolean(),
  name: z.string().max(200).nullable(),
  description: z.string().max(2000).nullable(),
  classification: z.string().max(50).nullable(),
  ownerSite: siteCode,
  members: z.array(z.object({ user: userRefSchema, role: z.string().max(20) })).min(1).max(1000),
  updatedAt: z.string().datetime(),
});
export type ConversationDescriptor = z.infer<typeof conversationDescriptorSchema>;

export const federatedMessageSchema = z.object({
  globalId: z.string().uuid(),
  sender: userRefSchema,
  content: z.string().max(20_000),
  classification: z.string().max(50).nullable(),
  hasAttachment: z.boolean(),
  attachmentType: z.string().max(20).nullable(),
  attachmentUrl: z.string().max(500).nullable(),
  attachmentName: z.string().max(255).nullable(),
  attachmentSize: z.number().int().nonnegative().nullable(),
  attachmentThumbnailUrl: z.string().max(500).nullable(),
  replyToGlobalId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
});
export type FederatedMessage = z.infer<typeof federatedMessageSchema>;

/** Server→client 1:1 call messages that are forwarded to the other party's site. */
export const CALL_SIGNAL_TYPES = [
  'incoming_call', 'call_accepted', 'call_rejected', 'call_failed', 'call_ended', 'call_missed',
  'webrtc_ready', 'webrtc_offer', 'webrtc_answer', 'webrtc_ice_candidate',
] as const;
export type CallSignalType = typeof CALL_SIGNAL_TYPES[number];

const sessionDescription = z.object({ type: z.string().max(20), sdp: z.string().max(100_000) });

/**
 * One call message without site-local ids: the sender is the event's `from` user, the caller is
 * a reference and the conversation is its global id. The receiving site maps them back.
 */
export const callSignalSchema = z.object({
  type: z.enum(CALL_SIGNAL_TYPES),
  callId: z.string().min(1).max(200),
  callType: z.enum(['audio', 'video']).optional(),
  fromUserName: z.string().max(200).optional(),
  callerName: z.string().max(200).optional(),
  caller: userRefSchema.optional(),
  conversationGlobalId: z.string().uuid().nullable().optional(),
  offer: sessionDescription.optional(),
  answer: sessionDescription.optional(),
  candidate: z.object({
    candidate: z.string().max(4096),
    sdpMLineIndex: z.number().int().nonnegative().nullable().optional(),
    sdpMid: z.string().max(64).nullable().optional(),
  }).optional(),
  reason: z.string().max(50).optional(),
  message: z.string().max(500).optional(),
});
export type CallSignal = z.infer<typeof callSignalSchema>;

/**
 * Group calls across sites. The site that owns the group conversation (its `homeSite`) runs the
 * call room. Other sites forward their users' commands to it (group_call.command), and get the
 * room's messages for their users back (group_call.signal). WebRTC offer/answer/ICE between two
 * participants go straight from one participant's site to the other's, as a group_call.signal too.
 */
export const GROUP_CALL_COMMANDS = [
  'start_group_call', 'join_group_call', 'leave_group_call', 'reject_group_call', 'request_group_participants',
] as const;
export type GroupCallCommand = typeof GROUP_CALL_COMMANDS[number];

export const groupCallCommandSchema = z.object({
  command: z.enum(GROUP_CALL_COMMANDS),
  callId: z.string().min(1).max(200),
  from: userRefSchema,
  conversationGlobalId: z.string().uuid(),
  callType: z.enum(['audio', 'video']).optional(),
  groupName: z.string().max(200).nullable().optional(),
  fromUserName: z.string().max(200).optional(),
  userName: z.string().max(200).optional(),
});
export type GroupCallCommandPayload = z.infer<typeof groupCallCommandSchema>;

/** Server→client group call messages sent by the room (owner site) to the members. */
export const GROUP_ROOM_SIGNAL_TYPES = [
  'incoming_group_call', 'group_call_initiated', 'group_call_no_participants', 'group_call_participants_update',
  'initiate_group_webrtc', 'participant_left', 'group_call_user_left', 'group_call_ended', 'group_call_rejected',
] as const;
/** Server→client messages from one participant to another (sent by the sender's site). */
export const GROUP_PEER_SIGNAL_TYPES = [
  'group_webrtc_offer', 'group_webrtc_answer', 'group_webrtc_ice_candidate', 'group_participant_refresh',
] as const;
export const GROUP_SIGNAL_TYPES = [...GROUP_ROOM_SIGNAL_TYPES, ...GROUP_PEER_SIGNAL_TYPES] as const;
export type GroupSignalType = typeof GROUP_SIGNAL_TYPES[number];

/** Payload fields that hold a single user id; they travel as user references. */
export const GROUP_SIGNAL_USER_FIELDS = [
  'fromUserId', 'newParticipant', 'userId', 'rejectedByUserId', 'endedByUserId', 'targetUserId', 'requestingUserId',
] as const;

const groupUserFields = Object.fromEntries(
  GROUP_SIGNAL_USER_FIELDS.map((field) => [field, userRefSchema.optional()]),
) as Record<typeof GROUP_SIGNAL_USER_FIELDS[number], z.ZodOptional<typeof userRefSchema>>;

export const groupSignalSchema = z.object({
  type: z.enum(GROUP_SIGNAL_TYPES),
  callId: z.string().min(1).max(200),
  conversationGlobalId: z.string().uuid().nullable(),
  ...groupUserFields,
  participants: z.array(userRefSchema).max(200).optional(),
  /** initiate_group_webrtc sends `participants` as [{ userId, userName }]: they travel in participantData. */
  participantsAsData: z.boolean().optional(),
  participantData: z.array(z.object({
    user: userRefSchema,
    userName: z.string().max(200),
    audioEnabled: z.boolean().optional(),
    videoEnabled: z.boolean().optional(),
  })).max(200).optional(),
  callType: z.enum(['audio', 'video']).optional(),
  groupName: z.string().max(200).nullable().optional(),
  fromUserName: z.string().max(200).optional(),
  rejectedByUserName: z.string().max(200).optional(),
  userName: z.string().max(200).optional(),
  message: z.string().max(500).optional(),
  reason: z.string().max(50).optional(),
  originalCallId: z.string().max(200).optional(),
  totalMembers: z.number().int().nonnegative().optional(),
  onlineMembers: z.number().int().nonnegative().optional(),
  invitationsSent: z.number().int().nonnegative().optional(),
  connectionTimeout: z.number().int().nonnegative().optional(),
  timestamp: z.number().optional(),
  success: z.boolean().optional(),
  isRejoin: z.boolean().optional(),
  fullSync: z.boolean().optional(),
  offer: sessionDescription.optional(),
  answer: sessionDescription.optional(),
  candidate: z.object({
    candidate: z.string().max(4096),
    sdpMLineIndex: z.number().int().nonnegative().nullable().optional(),
    sdpMid: z.string().max(64).nullable().optional(),
  }).optional(),
});
export type GroupSignal = z.infer<typeof groupSignalSchema>;

const eventBase = { id: z.string().uuid() };

export const introductionOfferSchema = z.object({
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  siteName: z.string().min(1).max(100),
  publicUrl: z.string().url().max(255),
  publicKey: z.string().min(1).max(200),
});
export type IntroductionOffer = z.infer<typeof introductionOfferSchema>;

export const introductionAnswerSchema = z.object({
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  /** accepted: the answering site saved the link; the others say why it did not. */
  status: z.enum(['accepted', 'already', 'unreachable', 'blocked', 'disabled']),
  siteName: z.string().min(1).max(100).optional(),
  publicUrl: z.string().url().max(255).optional(),
  publicKey: z.string().min(1).max(200).optional(),
});
export type IntroductionAnswer = z.infer<typeof introductionAnswerSchema>;

export const federationEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...eventBase,
    type: z.literal('message.new'),
    payload: z.object({ conversation: conversationDescriptorSchema, message: federatedMessageSchema }),
  }),
  z.object({ ...eventBase, type: z.literal('message.deleted'), payload: z.object({ globalId: z.string().uuid() }) }),
  z.object({
    ...eventBase,
    type: z.literal('message.delivered'),
    payload: z.object({ globalIds: z.array(z.string().uuid()).min(1).max(500) }),
  }),
  z.object({
    ...eventBase,
    type: z.literal('conversation.read'),
    payload: z.object({ conversationGlobalId: z.string().uuid(), reader: userRefSchema }),
  }),
  z.object({ ...eventBase, type: z.literal('conversation.upsert'), payload: conversationDescriptorSchema }),
  z.object({
    ...eventBase,
    type: z.literal('presence'),
    payload: z.object({ user: userRefSchema, status: z.enum(['online', 'offline']) }),
  }),
  z.object({
    ...eventBase,
    type: z.literal('typing'),
    payload: z.object({ conversationGlobalId: z.string().uuid(), user: userRefSchema, isTyping: z.boolean() }),
  }),
  z.object({
    ...eventBase,
    type: z.literal('call.signal'),
    payload: z.object({ from: userRefSchema, to: userRefSchema, signal: callSignalSchema }),
  }),
  z.object({ ...eventBase, type: z.literal('group_call.command'), payload: groupCallCommandSchema }),
  z.object({
    ...eventBase,
    type: z.literal('group_call.signal'),
    payload: z.object({ to: userRefSchema, signal: groupSignalSchema }),
  }),
  // Introduction (introduction.ts): a site reached through another one offers a direct link...
  z.object({
    ...eventBase,
    type: z.literal('introduce.offer'),
    payload: introductionOfferSchema,
  }),
  // ...and the other site answers it
  z.object({
    ...eventBase,
    type: z.literal('introduce.answer'),
    payload: introductionAnswerSchema,
  }),
]);
export type FederationEvent = z.infer<typeof federationEventSchema>;
export type FederationEventType = FederationEvent['type'];

/** Events that are only meaningful right now; they are never queued in the outbox. */
export const EPHEMERAL_EVENT_TYPES: ReadonlySet<FederationEventType> = new Set<FederationEventType>([
  'presence', 'typing', 'call.signal', 'group_call.command', 'group_call.signal', 'introduce.offer', 'introduce.answer',
]);

export const eventBatchSchema = z.object({ events: z.array(z.unknown()).min(1).max(200) });

export interface EventResult {
  id: string;
  ok: boolean;
  /** For message.new: a recipient on the receiving site was connected and got it. */
  delivered?: boolean;
  error?: string;
}

/** A site the answering peer can reach, with the number of hops from that peer (1 = paired with it). */
export const routeEntrySchema = z.object({
  siteCode,
  siteName: z.string().min(1).max(100),
  hops: z.number().int().min(1).max(16),
  directoryVersion: z.string().max(200).nullable().optional(),
});
export type RouteEntry = z.infer<typeof routeEntrySchema>;

export interface HelloResponse {
  siteCode: string;
  siteName: string;
  serverTime: number;
  /** Changes whenever the site's user directory changes; peers re-sync when it does. */
  directoryVersion: string;
  /** Sites reachable through the answering site (absent on servers without routing). */
  routes?: RouteEntry[];
}

/**
 * Events for a site that is not paired with the sender, passed on hop by hop. `origin` is the
 * site that wrote the events; each hop forwards to the next and returns the destination's results.
 */
export const relayEnvelopeSchema = z.object({
  origin: siteCode,
  to: siteCode,
  ttl: z.number().int().min(1).max(16),
  events: z.array(z.unknown()).min(1).max(200),
});
export type RelayEnvelope = z.infer<typeof relayEnvelopeSchema>;
