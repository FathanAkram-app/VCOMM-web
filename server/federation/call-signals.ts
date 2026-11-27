import type { WebSocketMessage } from '@shared/schema';
import { CALL_SIGNAL_TYPES, callSignalSchema, type CallSignal, type CallSignalType, type UserRef } from './types';

/** Fields copied as they are; everything else in a call message is a site-local id or ignored. */
const PASSTHROUGH_FIELDS = ['callType', 'fromUserName', 'callerName', 'offer', 'answer', 'candidate', 'reason', 'message'] as const;

const SIGNAL_TYPES: ReadonlySet<string> = new Set(CALL_SIGNAL_TYPES);

export function isCallSignalType(type: string): type is CallSignalType {
  return SIGNAL_TYPES.has(type);
}

/**
 * Server→client call message → wire signal. The caller passes the references for the ids the
 * message carries (`callerUserId`, `conversationId`). Returns null for anything that is not a
 * valid call signal, so nothing a peer would reject is sent.
 */
export function toCallSignal(
  message: WebSocketMessage,
  refs: { caller?: UserRef; conversationGlobalId?: string | null } = {},
): CallSignal | null {
  if (!isCallSignalType(message.type)) return null;
  const payload = message.payload ?? {};

  const signal: Record<string, unknown> = { type: message.type, callId: payload.callId };
  for (const field of PASSTHROUGH_FIELDS) {
    if (payload[field] !== undefined && payload[field] !== null) signal[field] = payload[field];
  }
  if (refs.caller) signal.caller = refs.caller;
  if (refs.conversationGlobalId !== undefined) signal.conversationGlobalId = refs.conversationGlobalId;

  const parsed = callSignalSchema.safeParse(signal);
  return parsed.success ? parsed.data : null;
}

/** Wire signal → the call message delivered to the local user, with ids of this site. */
export function fromCallSignal(
  signal: CallSignal,
  ids: { fromUserId: number; callerUserId?: number | null; conversationId?: number | null },
): WebSocketMessage {
  const { type, caller: _caller, conversationGlobalId, ...fields } = signal;
  const payload: Record<string, unknown> = { ...fields, fromUserId: ids.fromUserId };
  if (ids.callerUserId) payload.callerUserId = ids.callerUserId;
  if (conversationGlobalId !== undefined) payload.conversationId = ids.conversationId ?? null;
  return { type: type as WebSocketMessage['type'], payload };
}
