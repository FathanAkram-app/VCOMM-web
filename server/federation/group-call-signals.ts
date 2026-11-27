import type { WebSocketMessage } from '@shared/schema';
import {
  GROUP_CALL_COMMANDS,
  GROUP_PEER_SIGNAL_TYPES,
  GROUP_SIGNAL_TYPES,
  GROUP_SIGNAL_USER_FIELDS,
  groupCallCommandSchema,
  groupSignalSchema,
  type GroupCallCommand,
  type GroupCallCommandPayload,
  type GroupSignal,
  type GroupSignalType,
  type UserRef,
} from './types';

/** Fields copied as they are (validated by groupSignalSchema). */
const PASSTHROUGH_FIELDS = [
  'callType', 'groupName', 'fromUserName', 'rejectedByUserName', 'userName', 'message', 'reason', 'originalCallId',
  'totalMembers', 'onlineMembers', 'invitationsSent', 'connectionTimeout', 'timestamp', 'success', 'isRejoin',
  'fullSync', 'offer', 'answer', 'candidate',
] as const;

const SIGNAL_TYPES: ReadonlySet<string> = new Set(GROUP_SIGNAL_TYPES);
const PEER_SIGNAL_TYPES: ReadonlySet<string> = new Set(GROUP_PEER_SIGNAL_TYPES);
const COMMANDS: ReadonlySet<string> = new Set(GROUP_CALL_COMMANDS);

export function isGroupSignalType(type: string): type is GroupSignalType {
  return SIGNAL_TYPES.has(type);
}

/** Offer/answer/ICE/refresh: sent by one participant's site, not by the room. */
export function isGroupPeerSignalType(type: string): boolean {
  return PEER_SIGNAL_TYPES.has(type);
}

export function isGroupCallCommand(type: string): type is GroupCallCommand {
  return COMMANDS.has(type);
}

/** group_call_user_left is sent without a payload wrapper ({ type, userId, roomId, callType }). */
function payloadOf(message: WebSocketMessage): Record<string, any> {
  return (message.payload ?? (message as any)) || {};
}

function asId(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Server→client group call message → wire signal, with user ids replaced by references.
 * Returns null when the message is not a valid group signal.
 */
export async function toGroupSignal(
  message: WebSocketMessage,
  conversationGlobalId: string | null,
  toRefs: (userIds: number[]) => Promise<Map<number, UserRef>>,
): Promise<GroupSignal | null> {
  if (!isGroupSignalType(message.type)) return null;
  let payload = payloadOf(message);

  // initiate_group_webrtc lists participants as [{ userId, userName }] instead of plain ids
  const participantsAsData = Array.isArray(payload.participants)
    && payload.participants.some((entry: unknown) => typeof entry === 'object' && entry !== null);
  if (participantsAsData) {
    const { participants, ...rest } = payload;
    payload = { ...rest, participantData: participants };
  }

  const ids = new Set<number>();
  for (const field of GROUP_SIGNAL_USER_FIELDS) {
    const id = asId(payload[field]);
    if (id) ids.add(id);
  }
  const participants: number[] = Array.isArray(payload.participants)
    ? payload.participants.map(asId).filter((id: number | null): id is number => id !== null)
    : [];
  participants.forEach((id) => ids.add(id));
  const participantData: any[] = Array.isArray(payload.participantData) ? payload.participantData : [];
  for (const entry of participantData) {
    const id = asId(entry?.userId);
    if (id) ids.add(id);
  }

  const refs = await toRefs(Array.from(ids));

  const signal: Record<string, unknown> = {
    type: message.type,
    callId: String(payload.callId ?? ''),
    conversationGlobalId,
  };
  for (const field of GROUP_SIGNAL_USER_FIELDS) {
    const id = asId(payload[field]);
    const ref = id ? refs.get(id) : undefined;
    if (ref) signal[field] = ref;
  }
  if (Array.isArray(payload.participants)) {
    signal.participants = participants.flatMap((id) => {
      const ref = refs.get(id);
      return ref ? [ref] : [];
    });
  }
  if (Array.isArray(payload.participantData)) {
    signal.participantData = participantData.flatMap((entry) => {
      const id = asId(entry?.userId);
      const ref = id ? refs.get(id) : undefined;
      if (!ref) return [];
      const item: Record<string, unknown> = { user: ref, userName: String(entry.userName ?? '').slice(0, 200) };
      if (typeof entry.audioEnabled === 'boolean') item.audioEnabled = entry.audioEnabled;
      if (typeof entry.videoEnabled === 'boolean') item.videoEnabled = entry.videoEnabled;
      return [item];
    });
  }
  for (const field of PASSTHROUGH_FIELDS) {
    if (payload[field] !== undefined && payload[field] !== null) signal[field] = payload[field];
  }
  if (participantsAsData) signal.participantsAsData = true;

  const parsed = groupSignalSchema.safeParse(signal);
  if (!parsed.success) {
    console.warn(`[Federation] ${message.type} for call ${payload.callId} is not a valid group signal: ${parsed.error.issues[0]?.message}`);
    return null;
  }
  return parsed.data;
}

/**
 * Wire signal → the message delivered to a local user, with ids of this site. References that
 * cannot be resolved are dropped (a participant this site knows nothing about cannot be shown).
 */
export async function fromGroupSignal(
  signal: GroupSignal,
  ids: { conversationId: number | null; resolve: (ref: UserRef) => Promise<number | null> },
): Promise<WebSocketMessage> {
  const payload: Record<string, unknown> = { callId: signal.callId };

  for (const field of GROUP_SIGNAL_USER_FIELDS) {
    const ref = signal[field];
    if (!ref) continue;
    const id = await ids.resolve(ref);
    if (id) payload[field] = id;
  }
  if (signal.participants) {
    const resolved: number[] = [];
    for (const ref of signal.participants) {
      const id = await ids.resolve(ref);
      if (id) resolved.push(id);
    }
    payload.participants = resolved;
  }
  if (signal.participantData) {
    const resolved: Record<string, unknown>[] = [];
    for (const { user, ...rest } of signal.participantData) {
      const id = await ids.resolve(user);
      if (id) resolved.push({ userId: id, ...rest });
    }
    if (signal.participantsAsData) payload.participants = resolved;
    else payload.participantData = resolved;
  }
  for (const field of PASSTHROUGH_FIELDS) {
    if (signal[field] !== undefined) payload[field] = signal[field];
  }
  if (ids.conversationId !== null) payload.groupId = ids.conversationId;

  if (signal.type === 'group_call_user_left') {
    // Same top-level shape the local server sends
    return {
      type: signal.type,
      userId: payload.userId,
      roomId: ids.conversationId,
      callType: payload.callType ?? 'audio',
    } as unknown as WebSocketMessage;
  }
  return { type: signal.type as WebSocketMessage['type'], payload };
}

/** Client group call message (already handled as coming from `from`) → wire command. */
export function toGroupCallCommand(
  message: WebSocketMessage,
  from: UserRef,
  conversationGlobalId: string,
): GroupCallCommandPayload | null {
  if (!isGroupCallCommand(message.type)) return null;
  const payload = message.payload ?? {};
  const command: Record<string, unknown> = {
    command: message.type,
    callId: String(payload.callId ?? ''),
    from,
    conversationGlobalId,
  };
  if (payload.callType === 'audio' || payload.callType === 'video') command.callType = payload.callType;
  if (typeof payload.groupName === 'string') command.groupName = payload.groupName.slice(0, 200);
  if (typeof payload.fromUserName === 'string') command.fromUserName = payload.fromUserName.slice(0, 200);
  if (typeof payload.userName === 'string') command.userName = payload.userName.slice(0, 200);

  const parsed = groupCallCommandSchema.safeParse(command);
  return parsed.success ? parsed.data : null;
}

/** Wire command → the client message the owner's handlers process, acting as `fromUserId`. */
export function fromGroupCallCommand(
  command: GroupCallCommandPayload,
  ids: { fromUserId: number; conversationId: number },
): WebSocketMessage {
  const payload: Record<string, unknown> = {
    callId: command.callId,
    groupId: ids.conversationId,
    conversationId: ids.conversationId,
    fromUserId: ids.fromUserId,
    requestingUserId: ids.fromUserId,
  };
  if (command.callType) payload.callType = command.callType;
  if (command.groupName !== undefined) payload.groupName = command.groupName;
  if (command.fromUserName) payload.fromUserName = command.fromUserName;
  if (command.userName) payload.userName = command.userName;
  return { type: command.command as WebSocketMessage['type'], payload };
}
