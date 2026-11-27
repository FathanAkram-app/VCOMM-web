import { WebSocket } from 'ws';
import { WebSocketMessage } from '@shared/schema';

export interface AuthenticatedWebSocket extends WebSocket {
  userId?: number;
  source?: 'foreground' | 'background';  // Distinguish connection source
  isAlive?: boolean;
  closedByServer?: boolean;  // Flag to prevent race condition on session replacement
  upgradeSessionId?: string | null;  // Session token sent with the upgrade request (header/query/cookie)
}

export interface SessionInfo {
  sessionId: string;
  timestamp: number;
  ws?: AuthenticatedWebSocket;
  source?: 'foreground' | 'background';
}

// Map userId -> Map of source -> WebSocket (allows both foreground and background connections)
export type ClientsMap = Map<number, Map<string, AuthenticatedWebSocket>>;
export type SessionsMap = Map<number, Map<string, SessionInfo>>;
export type GroupCallsMap = Map<string, Set<number>>;

// Active 1:1 calls: callId -> the two participant userIds. Used to route webrtc offer/answer/ICE to
// the other party (instead of broadcasting to everyone) and to notify the peer on abrupt disconnect.
export interface OneOnOneCallInfo {
  caller: number;
  callee: number;
}
export type OneOnOneCallsMap = Map<string, OneOnOneCallInfo>;

// Cross-site calls (federation). A user of another site is a local "shadow" user without sockets;
// call messages for them are forwarded to their site instead.
//   local            - the target is a user of this site
//   relayed          - handed to the target's site
//   site_unreachable - the target's site is not connected
export type CallRelayResult = 'local' | 'relayed' | 'site_unreachable';
export type CallSignalRelay = (toUserId: number, fromUserId: number, message: WebSocketMessage) => Promise<CallRelayResult>;

// Outcome of delivering a call message: one of the relay results, or for local users whether any
// of their sockets got it.
export type CallDeliveryResult = 'delivered' | 'offline' | Exclude<CallRelayResult, 'local'>;
export type CallDelivery = (toUserId: number, message: WebSocketMessage, fromUserId: number) => Promise<CallDeliveryResult>;

// Group calls across sites. The site that owns the group conversation runs the call room; see
// server/federation/group-call-signals.ts.
//
// Sends a group call message to a user: their sockets, or their site for remote users.
// `conversationId` is the group the call belongs to (needed to address it on the other site).
// True when a local socket got it, or it was handed to the site of a remote user who is online.
export type GroupDelivery = (toUserId: number, message: WebSocketMessage, conversationId: number | null) => Promise<boolean>;

export interface GroupCallFederationHooks {
  /** Site that owns the conversation, or null when it is this site (or federation is off). */
  ownerSiteOf(conversationId: number): Promise<string | null>;
  /** Send a local user's group call command to the owner site. False when that site is unreachable. */
  forwardGroupCommand(ownerSite: string, conversationId: number, fromUserId: number, message: WebSocketMessage): Promise<boolean>;
  /** Send a group call message to a remote (shadow) user's site; 'local' for users of this site. */
  relayGroupSignal(toUserId: number, message: WebSocketMessage, conversationId: number | null): Promise<CallRelayResult>;
  /** A remote (shadow) user is online and their site is connected. */
  isRemoteUserOnline(userId: number): boolean;
}

/** A group call run by another site, as this site last heard about it (for rejoin and cleanup). */
export interface RemoteGroupCall {
  conversationId: number;
  ownerSite: string;
  participants: Set<number>;
  callType?: 'audio' | 'video';
}
export type RemoteGroupCallsMap = Map<string, RemoteGroupCall>;
