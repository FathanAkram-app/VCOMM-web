import { Server } from "http";
import { Server as HttpsServer } from "https";
import { WebSocketServer, WebSocket } from "ws";
import { IncomingMessage } from "http";
import { IStorage } from "../storage";
import { getSessionIdFromCookieHeader } from "../auth";
import { WebSocketMessage } from "@shared/schema";
import {
  AuthenticatedWebSocket,
  CallDelivery,
  CallSignalRelay,
  ClientsMap,
  SessionsMap,
  GroupCallsMap,
  OneOnOneCallsMap,
  GroupCallFederationHooks,
  GroupDelivery,
  RemoteGroupCallsMap,
} from "./utils/types";
import { createBroadcastFunctions } from "./utils/broadcast";
import { createSendToUser } from "./utils/send";
import { createAuthHandler } from "./handlers/auth.handler";
import { createTypingHandler } from "./handlers/typing.handler";
import { createCallHandlers } from "./handlers/call.handler";
import { createWebRTCHandlers } from "./handlers/webrtc.handler";
import {
  createGroupCallHandlers,
  getActiveCallForConversation,
} from "./handlers/group-call.handler";
import { createGroupWebRTCHandlers } from "./handlers/group-webrtc.handler";

// A socket that misses one ping is dropped on the next tick: a dead link shows within 10-20 s
// (calls and presence on unstable links like the Nexxuz connector depend on it).
const HEARTBEAT_INTERVAL = Number(process.env.WS_HEARTBEAT_MS) || 10000;
// A call is held in the app's foreground socket. When only the native background socket is left
// (the app lost its link), the user stays "online" for notifications, but leaves the group calls
// once the foreground socket has not come back within this time.
const CALL_FOREGROUND_GRACE_MS = Number(process.env.CALL_FOREGROUND_GRACE_MS) || 20000;

const ORDERED_CALL_MESSAGES: ReadonlySet<string> = new Set([
  "initiate_call",
  "accept_call",
  "reject_call",
  "end_call",
  "webrtc_ready",
  "webrtc_offer",
  "webrtc_answer",
  "webrtc_ice_candidate",
  // Group calls: a join must reach the room before the offers that follow it
  "start_group_call",
  "join_group_call",
  "leave_group_call",
  "reject_group_call",
  "request_group_participants",
  "group_webrtc_offer",
  "group_webrtc_answer",
  "group_webrtc_ice_candidate",
  "group_participant_refresh",
]);

/** Client messages that act on a group call room; the site that owns the group runs them. */
const GROUP_CALL_COMMANDS: ReadonlySet<string> = new Set([
  "start_group_call",
  "join_group_call",
  "leave_group_call",
  "reject_group_call",
  "request_group_participants",
]);

const GROUP_PEER_MESSAGES: ReadonlySet<string> = new Set([
  "group_webrtc_offer",
  "group_webrtc_answer",
  "group_webrtc_ice_candidate",
  "group_participant_refresh",
]);

const GROUP_SITE_UNREACHABLE_MESSAGE =
  "Site pemilik grup tidak terhubung. Coba lagi nanti.";
const TERMINAL_CALL_STATUSES = ["rejected", "missed", "ended", "failed"];

// Session token carried by the upgrade request: X-Session-Token header (native background
// service), ?token= query (clients that cannot set headers), or the session cookie (web client).
function getUpgradeSessionId(req: IncomingMessage): string | null {
  const header = req.headers["x-session-token"];
  if (typeof header === "string" && header) return header;

  const queryToken = new URL(
    req.url ?? "/",
    "http://localhost",
  ).searchParams.get("token");
  if (queryToken) return queryToken;

  return getSessionIdFromCookieHeader(req.headers.cookie);
}

export interface WebSocketServerHooks {
  /** Called after a socket authenticates (foreground or background). */
  onUserConnected?: (userId: number) => void;
  /** Users of other sites who are online now (for the presence snapshot after a reconnect). */
  remoteOnlineUsers?: () => number[];
  /** Called when a user's last socket closes. */
  onUserDisconnected?: (userId: number) => void;
  /** Called after a typing indicator was relayed to the local conversation members. */
  onTyping?: (
    userId: number,
    conversationId: number,
    isTyping: boolean,
  ) => void;
  /** Forwards a 1:1 call message for a user of another site to that site. */
  relayCallSignal?: CallSignalRelay;
  /** Group calls in groups with members on other sites (federation). */
  groupCalls?: GroupCallFederationHooks;
}

export function setupWebSocketServer(
  httpServer: Server | HttpsServer,
  storage: IStorage,
  hooks: WebSocketServerHooks = {},
) {
  console.log("Setting up WebSocket server on path /ws");

  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws",
    clientTracking: true,
  });

  // Store active connections
  const clients: ClientsMap = new Map();
  const activeSessions: SessionsMap = new Map();
  const activeGroupCalls: GroupCallsMap = new Map();
  // Reverse lookup: callId → conversationId (groupId)
  const callConversationMap: Map<string, number> = new Map();
  // Active 1:1 calls: callId → { caller, callee }. Populated on initiate/accept, used to route
  // signaling to the correct peer and to notify the peer on abrupt disconnect.
  const activeOneOnOneCalls: OneOnOneCallsMap = new Map();
  // Group calls run by another site (the owner of the group), as last heard from it. Used for
  // the active-call endpoint (rejoin), to address WebRTC signals, and for cleanup on disconnect.
  const remoteGroupCalls: RemoteGroupCallsMap = new Map();

  // Create utility functions
  const { broadcastToConversation, broadcastGroupUpdate, broadcastToAll } =
    createBroadcastFunctions(storage, clients);
  const sendToUser = createSendToUser(clients);

  // 1:1 call messages go to the user's sockets, or to their site when they belong to another one
  const deliverCallSignal: CallDelivery = async (
    toUserId,
    message,
    fromUserId,
  ) => {
    const relayed = await hooks.relayCallSignal?.(
      toUserId,
      fromUserId,
      message,
    );
    if (relayed && relayed !== "local") return relayed;
    return sendToUser(toUserId, message) ? "delivered" : "offline";
  };

  // Group call messages go to the user's sockets, or to their site when they belong to another one.
  // True when someone can act on it: a local socket got it, or the remote user is online.
  const deliverGroupSignal: GroupDelivery = async (
    toUserId,
    message,
    conversationId,
  ) => {
    const relayed = await hooks.groupCalls?.relayGroupSignal(
      toUserId,
      message,
      conversationId,
    );
    if (relayed === "relayed")
      return hooks.groupCalls?.isRemoteUserOnline(toUserId) ?? false;
    if (relayed === "site_unreachable") return false;
    return sendToUser(toUserId, message);
  };

  const isUserReachable = (userId: number): boolean =>
    (clients.get(userId)?.size ?? 0) > 0 ||
    (hooks.groupCalls?.isRemoteUserOnline(userId) ?? false);

  const conversationOfCall = (callId: string): number | null =>
    callConversationMap.get(callId) ??
    remoteGroupCalls.get(callId)?.conversationId ??
    null;

  // Create message handlers
  const handleAuth = createAuthHandler(
    storage,
    clients,
    activeSessions,
    broadcastToAll,
    (userId, ws) => {
      hooks.onUserConnected?.(userId);
      void sendStateSnapshot(userId, ws);
    },
  );
  const handleTyping = createTypingHandler(
    broadcastToConversation,
    (userId, conversationId, isTyping) =>
      hooks.onTyping?.(userId, conversationId, isTyping),
  );

  const callHandlers = createCallHandlers(
    storage,
    clients,
    activeGroupCalls,
    broadcastToAll,
    callConversationMap,
    activeOneOnOneCalls,
    deliverCallSignal,
    deliverGroupSignal,
    // Hanging up a group call with end_call follows the room's rules (see group-call.handler)
    (userId, callId) =>
      groupCallHandlers.handleLeaveGroupCall(
        { userId } as AuthenticatedWebSocket,
        { payload: { callId } },
      ),
    isUserReachable,
  );
  const webrtcHandlers = createWebRTCHandlers(
    storage,
    clients,
    activeOneOnOneCalls,
    deliverCallSignal,
  );
  const groupCallHandlers = createGroupCallHandlers(
    storage,
    clients,
    activeGroupCalls,
    callConversationMap,
    deliverGroupSignal,
    isUserReachable,
  );
  const groupWebRTCHandlers = createGroupWebRTCHandlers(
    storage,
    clients,
    activeGroupCalls,
    deliverGroupSignal,
    conversationOfCall,
  );

  // ─── Group calls run by another site ───

  /**
   * A group call command from a local user, for a group owned by another site, goes to that site.
   * Returns true when it was handled that way (forwarded, or refused because the site is down).
   */
  async function routeGroupCommandToOwner(
    ws: AuthenticatedWebSocket,
    data: WebSocketMessage,
  ): Promise<boolean> {
    if (!hooks.groupCalls || !ws.userId) return false;
    const payload = data.payload ?? {};
    const callId: string =
      typeof payload.callId === "string" ? payload.callId : "";
    // A call this site runs is handled here whatever the payload says
    if (callId && callConversationMap.has(callId)) return false;

    const conversationId =
      Number(payload.groupId ?? payload.conversationId) ||
      remoteGroupCalls.get(callId)?.conversationId ||
      0;
    if (!conversationId) return false;
    const ownerSite = await hooks.groupCalls.ownerSiteOf(conversationId);
    if (!ownerSite) return false;

    // The web client hangs up a group call with end_call; for the room that is a leave
    const command: WebSocketMessage =
      data.type === "end_call"
        ? {
            type: "leave_group_call",
            payload: { ...payload, groupId: conversationId },
          }
        : data;
    if (
      command.type === "leave_group_call" ||
      command.type === "reject_group_call"
    ) {
      remoteGroupCalls.get(callId)?.participants.delete(ws.userId);
    }

    const forwarded = await hooks.groupCalls.forwardGroupCommand(
      ownerSite,
      conversationId,
      ws.userId,
      command,
    );
    if (
      !forwarded &&
      (command.type === "start_group_call" ||
        command.type === "join_group_call")
    ) {
      console.log(
        `[Group Call] ${command.type} for group ${conversationId} refused: owner site ${ownerSite} unreachable`,
      );
      sendToUser(ws.userId, {
        type: "group_call_ended",
        payload: {
          callId,
          groupId: conversationId,
          reason: "site_unreachable",
          message: GROUP_SITE_UNREACHABLE_MESSAGE,
        },
      });
    }
    return true;
  }

  /** History entry for a call run by another site, so it shows in this site's call log too. */
  async function recordRemoteGroupCall(
    callId: string,
    callType: unknown,
    initiatorId: number,
    conversationId: number | null,
    localUserId: number,
  ) {
    try {
      if (await storage.getCallByCallId(callId)) return;
      await storage.addCallHistory({
        callId,
        callType: `group_${callType === "video" ? "video" : "audio"}`,
        initiatorId,
        conversationId,
        participants: [localUserId.toString()],
        status: "incoming",
        startTime: new Date(),
        endTime: null,
        duration: null,
      });
    } catch (error) {
      console.error(
        `[Group Call] Failed to record remote call ${callId}:`,
        error,
      );
    }
  }

  /** Keep the view of a call run by another site up to date from the messages it sends here. */
  async function trackRemoteGroupCall(
    toUserId: number,
    message: WebSocketMessage,
    conversationId: number | null,
    ownerSite: string,
  ) {
    const payload = message.payload ?? (message as any);
    const callId: string | undefined =
      typeof payload?.callId === "string" ? payload.callId : undefined;
    const entryFor = (id: string) => {
      let entry = remoteGroupCalls.get(id);
      if (!entry && conversationId !== null) {
        entry = { conversationId, ownerSite, participants: new Set<number>() };
        remoteGroupCalls.set(id, entry);
      }
      if (entry && (payload?.callType === "audio" || payload?.callType === "video")) {
        entry.callType = payload.callType;
      }
      return entry;
    };

    switch (message.type) {
      case "incoming_group_call": {
        if (!callId) break;
        const entry = entryFor(callId);
        if (payload.fromUserId) entry?.participants.add(payload.fromUserId);
        await recordRemoteGroupCall(
          callId,
          payload.callType,
          payload.fromUserId ?? toUserId,
          conversationId,
          toUserId,
        );
        break;
      }
      case "group_call_initiated": {
        if (!callId) break;
        // A rejoin: the room answered with its existing call id
        if (payload.originalCallId && payload.originalCallId !== callId) {
          remoteGroupCalls.delete(payload.originalCallId);
        }
        entryFor(callId)?.participants.add(toUserId);
        await recordRemoteGroupCall(
          callId,
          payload.callType,
          toUserId,
          conversationId,
          toUserId,
        );
        break;
      }
      case "group_call_participants_update":
      case "participant_left": {
        if (!callId || !Array.isArray(payload.participants)) break;
        const entry = entryFor(callId);
        if (entry) entry.participants = new Set(payload.participants);
        break;
      }
      case "group_call_user_left": {
        for (const entry of Array.from(remoteGroupCalls.values())) {
          if (entry.conversationId === conversationId) {
            entry.participants.delete(payload.userId);
          }
        }
        break;
      }
      case "group_call_ended": {
        if (!callId) break;
        remoteGroupCalls.delete(callId);
        try {
          const call = await storage.getCallByCallId(callId);
          if (call && !TERMINAL_CALL_STATUSES.includes(call.status)) {
            // Same outcome as the owner site recorded for the call
            const status =
              payload.reason === "all_declined"
                ? "rejected"
                : payload.reason === "no_answer" ||
                    payload.reason === "no_participants"
                  ? "missed"
                  : "ended";
            await storage.updateCallStatus(callId, status);
          }
        } catch (error) {
          console.error(
            `[Group Call] Failed to close history of remote call ${callId}:`,
            error,
          );
        }
        break;
      }
    }
  }

  /** A group call message from another site (`originSite`) for a local user. */
  async function receiveRemoteGroupSignal(
    toUserId: number,
    message: WebSocketMessage,
    conversationId: number | null,
    originSite: string,
  ) {
    // Room messages come from the site that runs the call; offer/answer/ICE from a peer's site
    if (!GROUP_PEER_MESSAGES.has(message.type)) {
      await trackRemoteGroupCall(toUserId, message, conversationId, originSite);
    }
    sendToUser(toUserId, message);
  }

  /** The link to `site` went down: drop its users from the calls run here, forget its calls. */
  async function dropGroupCallsWithSite(
    site: string,
    shadowIds: ReadonlySet<number>,
  ) {
    await groupCallHandlers.dropParticipants(shadowIds);
    for (const [callId, entry] of Array.from(remoteGroupCalls.entries())) {
      if (entry.ownerSite === site) remoteGroupCalls.delete(callId);
    }
  }

  /**
   * Right after a socket authenticates (also after every reconnect): who is online now, and the
   * participants of the group calls the user is in. Events missed while the link was down (a
   * user going offline, someone leaving a call) are otherwise never sent again.
   */
  async function sendStateSnapshot(userId: number, ws: AuthenticatedWebSocket) {
    // The native background socket only handles call notifications
    if (ws.source === "background") return;
    try {
      const online = new Set<number>();
      clients.forEach((userClients, id) => {
        if (userClients.size > 0) online.add(id);
      });
      for (const id of hooks.remoteOnlineUsers?.() ?? []) online.add(id);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: "presence_snapshot",
            payload: { online: Array.from(online), timestamp: Date.now() },
          }),
        );
      }

      for (const callId of groupCallHandlers.callsOf(userId)) {
        await groupCallHandlers.sendParticipantsSnapshot(callId, userId);
      }
      // Calls run by another site: that site answers with the list
      for (const [callId, entry] of Array.from(remoteGroupCalls.entries())) {
        if (!entry.participants.has(userId)) continue;
        await hooks.groupCalls?.forwardGroupCommand(
          entry.ownerSite,
          entry.conversationId,
          userId,
          {
            type: "request_group_participants",
            payload: { callId, groupId: entry.conversationId, fromUserId: userId },
          },
        );
      }
    } catch (error) {
      console.error(`[WebSocket] State snapshot for user ${userId} failed:`, error);
    }
  }

  /**
   * The user leaves every group call: those run here (the others are told; an empty call ends)
   * and those run by another site (that site is told).
   */
  async function leaveAllGroupCalls(userId: number) {
    for (const callId of groupCallHandlers.callsOf(userId)) {
      await groupCallHandlers.handleLeaveGroupCall(
        { userId } as AuthenticatedWebSocket,
        { payload: { callId } },
      );
      console.log(
        `[WebSocket] Removed disconnected user ${userId} from group call ${callId}`,
      );
    }
    for (const [callId, entry] of Array.from(remoteGroupCalls.entries())) {
      if (!entry.participants.has(userId)) continue;
      entry.participants.delete(userId);
      await hooks.groupCalls?.forwardGroupCommand(
        entry.ownerSite,
        entry.conversationId,
        userId,
        {
          type: "leave_group_call",
          payload: { callId, groupId: entry.conversationId, fromUserId: userId },
        },
      );
      console.log(
        `[WebSocket] Told ${entry.ownerSite} that disconnected user ${userId} left group call ${callId}`,
      );
    }
  }

  const inGroupCall = (userId: number): boolean =>
    groupCallHandlers.callsOf(userId).length > 0 ||
    Array.from(remoteGroupCalls.values()).some((entry) =>
      entry.participants.has(userId),
    );

  // Users whose foreground socket closed while they were in a group call: timer to leave the calls
  const foregroundGraceTimers = new Map<number, NodeJS.Timeout>();

  function scheduleLeaveWithoutForeground(userId: number) {
    if (foregroundGraceTimers.has(userId) || !inGroupCall(userId)) return;
    const timer = setTimeout(() => {
      foregroundGraceTimers.delete(userId);
      const foreground = clients.get(userId)?.get("foreground");
      if (foreground && foreground.readyState === WebSocket.OPEN) return;
      console.log(
        `[WebSocket] User ${userId} has had no foreground socket for ${CALL_FOREGROUND_GRACE_MS} ms: leaving their group calls`,
      );
      leaveAllGroupCalls(userId).catch((error) =>
        console.error(`[WebSocket] Leaving group calls of user ${userId} failed:`, error),
      );
    }, CALL_FOREGROUND_GRACE_MS);
    timer.unref?.();
    foregroundGraceTimers.set(userId, timer);
  }

  /** Active group call of a conversation: run here, or (as last heard) by the owner site. */
  function getActiveGroupCall(conversationId: number): {
    callId: string;
    participants: number[];
    callType: "audio" | "video";
  } | null {
    const local = getActiveCallForConversation(
      activeGroupCalls,
      callConversationMap,
      conversationId,
    );
    if (local) {
      return {
        ...local,
        callType: groupCallHandlers.getCallType(local.callId) ?? "audio",
      };
    }
    for (const [callId, entry] of Array.from(remoteGroupCalls.entries())) {
      if (
        entry.conversationId === conversationId &&
        entry.participants.size > 0
      ) {
        return {
          callId,
          participants: Array.from(entry.participants),
          callType: entry.callType ?? "audio",
        };
      }
    }
    return null;
  }

  // ─── Server startup: reset all users to offline (no longer needed as status is dynamic) ───
  /*
  storage.resetAllUsersOffline().then(() => {
    console.log('[WebSocket] All users set to offline on server startup');
  }).catch((err) => {
    console.error('[WebSocket] Error resetting user statuses on startup:', err);
  });
  */

  // ─── Heartbeat: detect dead connections ───
  const heartbeatInterval = setInterval(() => {
    clients.forEach((userClients, userId) => {
      userClients.forEach((ws, source) => {
        if (ws.isAlive === false) {
          // Did not respond to last ping — connection is dead
          console.log(
            `[Heartbeat] User ${userId} (${source}) did not respond to ping, terminating`,
          );
          ws.terminate();
          return;
        }

        // Mark as not alive, wait for pong to set it back
        ws.isAlive = false;
        ws.ping();
      });
    });
  }, HEARTBEAT_INTERVAL);

  wss.on("close", () => {
    clearInterval(heartbeatInterval);
    groupCallHandlers.stop();
    foregroundGraceTimers.forEach((timer) => clearTimeout(timer));
  });

  // WebSocket connection handler
  wss.on("connection", (ws: AuthenticatedWebSocket, req) => {
    console.log("WebSocket connection received");

    // Initialize heartbeat tracking
    ws.isAlive = true;
    ws.upgradeSessionId = getUpgradeSessionId(req);

    // Reap sockets that open but never authenticate. The heartbeat loop only pings sockets in the
    // authenticated `clients` map, so an unauthenticated socket would otherwise linger forever.
    const authTimeout = setTimeout(() => {
      if (!ws.userId && ws.readyState === WebSocket.OPEN) {
        console.log(
          "[WebSocket] Terminating socket that never authenticated within grace period",
        );
        ws.close(1008, "auth_timeout");
      }
    }, 30000);
    ws.on("close", () => clearTimeout(authTimeout));

    // Respond to server-level pong (binary ping/pong frames)
    ws.on("pong", () => {
      ws.isAlive = true;
    });

    ws.on("error", (error) => console.error("WebSocket error:", error));

    // 1:1 call messages from this socket are handled in the order they were sent, so the other
    // party gets the call before its offer and the offer before its ICE candidates. Across sites
    // there is no client-side buffering to hide a race. Other messages are not held up.
    let callMessages = Promise.resolve();

    const handleMessage = async (data: WebSocketMessage) => {
      try {
        // Group calls act as the socket's user, never as an id taken from the payload
        if (
          ws.userId &&
          (GROUP_CALL_COMMANDS.has(data.type) ||
            GROUP_PEER_MESSAGES.has(data.type))
        ) {
          data.payload = { ...(data.payload ?? {}), fromUserId: ws.userId };
          if (data.type === "request_group_participants") {
            data.payload.requestingUserId = ws.userId;
          }
        }

        // Group call commands for a group owned by another site are run by that site
        if (GROUP_CALL_COMMANDS.has(data.type)) {
          if (await routeGroupCommandToOwner(ws, data)) return;
        } else if (
          data.type === "end_call" &&
          typeof data.payload?.callId === "string" &&
          data.payload.callId.includes("group_call_")
        ) {
          if (await routeGroupCommandToOwner(ws, data)) return;
        }

        // Route messages to appropriate handlers
        switch (data.type) {
          case "auth":
            await handleAuth(ws, data);
            break;

          case "typing":
            await handleTyping(ws, data);
            break;

          // 1-to-1 Call handlers
          case "initiate_call":
            await callHandlers.handleInitiateCall(ws, data);
            break;

          case "accept_call":
            await callHandlers.handleAcceptCall(ws, data);
            break;

          case "reject_call":
            await callHandlers.handleRejectCall(ws, data);
            break;

          case "end_call":
            await callHandlers.handleEndCall(ws, data);
            break;

          case "webrtc_ready":
            await callHandlers.handleWebRTCReady(ws, data);
            break;

          // WebRTC signaling (1-to-1)
          case "webrtc_offer":
            await webrtcHandlers.handleWebRTCOffer(ws, data);
            break;

          case "webrtc_answer":
            await webrtcHandlers.handleWebRTCAnswer(ws, data);
            break;

          case "webrtc_ice_candidate":
            await webrtcHandlers.handleWebRTCIceCandidate(ws, data);
            break;

          // Group Call handlers
          case "start_group_call":
            await groupCallHandlers.handleStartGroupCall(ws, data);
            break;

          case "join_group_call":
            await groupCallHandlers.handleJoinGroupCall(ws, data);
            break;

          case "leave_group_call":
            await groupCallHandlers.handleLeaveGroupCall(ws, data);
            break;

          case "reject_group_call":
            await groupCallHandlers.handleRejectGroupCall(ws, data);
            break;

          case "request_group_participants":
            await groupCallHandlers.handleRequestGroupParticipants(ws, data);
            break;

          // Group WebRTC signaling
          case "group_webrtc_offer":
            await groupWebRTCHandlers.handleGroupWebRTCOffer(ws, data);
            break;

          case "group_webrtc_answer":
            await groupWebRTCHandlers.handleGroupWebRTCAnswer(ws, data);
            break;

          case "group_webrtc_ice_candidate":
            await groupWebRTCHandlers.handleGroupWebRTCIceCandidate(ws, data);
            break;

          case "group_participant_refresh":
            await groupWebRTCHandlers.handleGroupParticipantRefresh(ws, data);
            break;

          case "ping":
            // Respond to client-level keepalive pings (JSON)
            ws.isAlive = true;
            ws.send(JSON.stringify({ type: "pong" }));
            break;

          default:
            console.log(`[WebSocket] Unknown message type: ${data.type}`);
        }
      } catch (error) {
        console.error("Error processing WebSocket message:", error);
      }
    };

    ws.on("message", (message) => {
      let data: WebSocketMessage;
      try {
        data = JSON.parse(message.toString()) as WebSocketMessage;
      } catch (error) {
        console.error("Error processing WebSocket message:", error);
        return;
      }

      if (ORDERED_CALL_MESSAGES.has(data.type)) {
        callMessages = callMessages.then(() => handleMessage(data));
      } else {
        void handleMessage(data);
      }
    });

    // Handle WebSocket close
    ws.on("close", async () => {
      if (ws.userId) {
        const source = ws.source || "foreground";
        console.log(`WebSocket closed for user ${ws.userId} (${source})`);

        // Skip cleanup if this connection was replaced by a new one (session re-auth)
        if (ws.closedByServer) {
          console.log(
            `[WebSocket] Skipping cleanup for user ${ws.userId} (${source}) - replaced by new session`,
          );
          return;
        }

        // Remove this specific connection only if it's still the same ws instance
        const userClients = clients.get(ws.userId);
        const userSessions = activeSessions.get(ws.userId);

        if (userClients) {
          // Only delete if this ws is still the registered one (not replaced)
          const currentWs = userClients.get(source);
          if (currentWs === ws) {
            userClients.delete(source);
            if (userClients.size === 0) {
              clients.delete(ws.userId);
            }
          }
        }

        if (userSessions) {
          const currentSession = userSessions.get(source);
          if (currentSession?.ws === ws) {
            userSessions.delete(source);
            if (userSessions.size === 0) {
              activeSessions.delete(ws.userId);
            }
          }
        }

        // Only mark user as offline if they have no remaining connections
        const remainingClients = clients.get(ws.userId);
        if (!remainingClients || remainingClients.size === 0) {
          try {
            // We no longer update database status
            // await storage.updateUserStatus(ws.userId, 'offline');

            // Broadcast user status change (skip the disconnecting user)
            broadcastToAll(
              {
                type: "user_status",
                payload: {
                  userId: ws.userId,
                  status: "offline",
                },
              },
              ws.userId,
            );
            console.log(
              `[WebSocket] User ${ws.userId} is now offline (no remaining connections)`,
            );
          } catch (error) {
            console.error(
              "Error broadcasting user status on disconnect:",
              error,
            );
          }
          hooks.onUserDisconnected?.(ws.userId);

          // ─── Call cleanup on abrupt disconnect (F14) ───
          // The user is fully gone (no foreground or background socket). Tear down their calls so
          // the peer isn't stuck and ghost group participants don't block future invitations.
          const goneUserId = ws.userId;
          try {
            // 1:1 calls: notify the other party the call died, then drop the call record.
            for (const [callId, info] of Array.from(
              activeOneOnOneCalls.entries(),
            )) {
              if (info.caller === goneUserId || info.callee === goneUserId) {
                const peerId =
                  info.caller === goneUserId ? info.callee : info.caller;
                await deliverCallSignal(
                  peerId,
                  {
                    type: "call_ended",
                    payload: { callId, reason: "peer_disconnected" },
                  },
                  goneUserId,
                );
                activeOneOnOneCalls.delete(callId);
                console.log(
                  `[WebSocket] Cleaned up 1:1 call ${callId} after user ${goneUserId} disconnected`,
                );
              }
            }

            // Group calls, here and on other sites: leave them (the others are told; an empty
            // call ends).
            const pending = foregroundGraceTimers.get(goneUserId);
            if (pending) {
              clearTimeout(pending);
              foregroundGraceTimers.delete(goneUserId);
            }
            await leaveAllGroupCalls(goneUserId);
          } catch (error) {
            console.error(
              "[WebSocket] Error during call cleanup on disconnect:",
              error,
            );
          }
        } else {
          console.log(
            `[WebSocket] User ${ws.userId} still has ${remainingClients.size} connection(s) active`,
          );
          // Only the background socket is left: the app lost the call's link
          if (source === "foreground" && !remainingClients.has("foreground")) {
            scheduleLeaveWithoutForeground(ws.userId);
          }
        }
      }
    });
  });

  // Return utilities that may be needed elsewhere
  return {
    wss,
    clients,
    activeGroupCalls,
    callConversationMap,
    sendToUser,
    broadcastToConversation,
    broadcastGroupUpdate,
    broadcastToAll,
    getActiveGroupCall,
    receiveRemoteCallSignal: callHandlers.receiveRemoteSignal,
    failRingingCallsWith: callHandlers.failRingingCallsWith,
    receiveRemoteGroupCommand: groupCallHandlers.receiveRemoteCommand,
    receiveRemoteGroupSignal,
    dropGroupCallsWithSite,
  };
}
