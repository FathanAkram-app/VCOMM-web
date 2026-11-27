import { WebSocket } from 'ws';
import { IStorage } from '../../storage';
import { getSessionUser } from '../../auth';
import { AuthenticatedWebSocket, ClientsMap, SessionsMap } from '../utils/types';
import { WebSocketMessage } from '@shared/schema';

// Transitional escape hatch for app builds that predate token auth. Never enable it on a
// federated site: anyone could otherwise claim any userId.
const ALLOW_LEGACY_AUTH = process.env.WS_ALLOW_LEGACY_AUTH === 'true';

/** Close code sent when the socket's session token is missing, expired or for another user. */
export const WS_CLOSE_INVALID_SESSION = 4401;

/** Close code when the session could not be checked (store unavailable); the client retries. */
const WS_CLOSE_TRY_AGAIN = 1013;

/**
 * Resolve the user a socket may authenticate as. The session token can come from the auth
 * payload (mobile foreground), or from the upgrade request (native background service / web
 * cookie). Returns null when the token is missing, unknown, or belongs to a different user.
 */
async function resolveAuthenticatedUserId(ws: AuthenticatedWebSocket, payload: any): Promise<number | null> {
  const claimedUserId = Number(payload?.userId);
  const sessionToken = typeof payload?.sessionToken === 'string' && payload.sessionToken
    ? payload.sessionToken
    : ws.upgradeSessionId;

  if (sessionToken) {
    const sessionUser = await getSessionUser(sessionToken);
    if (sessionUser && (!claimedUserId || sessionUser.id === claimedUserId)) {
      return sessionUser.id;
    }
    return null;
  }

  if (ALLOW_LEGACY_AUTH && Number.isInteger(claimedUserId) && claimedUserId > 0) {
    console.warn(`[WebSocket] ⚠️ Legacy userId-only auth accepted for user ${claimedUserId} (WS_ALLOW_LEGACY_AUTH=true)`);
    return claimedUserId;
  }
  return null;
}

export function createAuthHandler(
  storage: IStorage,
  clients: ClientsMap,
  activeSessions: SessionsMap,
  broadcastToAll: (message: WebSocketMessage, excludeUserId?: number) => void,
  /** After a socket authenticated; `ws` is the new socket (for the state snapshot it gets). */
  onUserConnected?: (userId: number, ws: AuthenticatedWebSocket) => void
) {
  return async function handleAuth(ws: AuthenticatedWebSocket, data: any) {
    let userId: number | null;
    try {
      userId = await resolveAuthenticatedUserId(ws, data.payload);
    } catch (error) {
      // Not an invalid session: closing without auth_error lets the device reconnect and keep
      // its login
      console.error('[WebSocket] Session store unavailable, asking client to retry:', error);
      if (ws.readyState === WebSocket.OPEN) ws.close(WS_CLOSE_TRY_AGAIN, 'try_again');
      return;
    }
    if (!userId) {
      console.warn('[WebSocket] Rejected auth: missing or invalid session token');
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'auth_error', payload: { reason: 'invalid_session' } }));
        ws.close(WS_CLOSE_INVALID_SESSION, 'invalid_session');
      }
      return;
    }
    const { source = 'foreground' } = data.payload ?? {};

    // Validate source
    const connectionSource = (source === 'background') ? 'background' : 'foreground';

    // Get or create the user's connections map
    let userClients = clients.get(userId);
    let userSessions = activeSessions.get(userId);

    if (!userClients) {
      userClients = new Map();
      clients.set(userId, userClients);
    }

    if (!userSessions) {
      userSessions = new Map();
      activeSessions.set(userId, userSessions);
    }

    // Check for existing session from the SAME source only
    // (allows foreground + background to coexist, but not two foregrounds)
    const existingSession = userSessions.get(connectionSource);
    if (existingSession) {
      console.log(`[SINGLE SESSION] User ${userId} already has active ${connectionSource} session, terminating previous connection`);

      // Close existing WebSocket connection from same source
      if (existingSession.ws && existingSession.ws.readyState === WebSocket.OPEN) {
        // Flag old ws so its close handler skips cleanup (new session replaces it)
        existingSession.ws.closedByServer = true;
        existingSession.ws.send(JSON.stringify({
          type: 'session_terminated',
          payload: {
            reason: 'login_elsewhere',
            message: 'Sesi Anda telah dihentikan karena Anda login dari perangkat lain'
          }
        }));
        existingSession.ws.close();
        console.log(`[SINGLE SESSION] Closed previous ${connectionSource} WebSocket connection for user ${userId}`);
      }

      // Remove from clients map
      userClients.delete(connectionSource);
      console.log(`[SINGLE SESSION] Removed previous ${connectionSource} client for user ${userId}`);
    }

    // Generate new session ID
    const sessionId = `session_${userId}_${connectionSource}_${Date.now()}`;

    console.log(`User ${userId} authenticated via WebSocket (${connectionSource}) with session ${sessionId}`);
    console.log(`[WebSocket] User ${userId} connections: [${Array.from(userClients.keys()).join(', ')}]`);

    ws.userId = userId;
    ws.source = connectionSource;
    userClients.set(connectionSource, ws);
    userSessions.set(connectionSource, {
      sessionId,
      timestamp: Date.now(),
      ws,
      source: connectionSource
    });

    console.log(`[WebSocket] User ${userId} connections after adding: [${Array.from(userClients.keys()).join(', ')}]`);
    console.log(`[WebSocket] User ${userId} ${connectionSource} WebSocket readyState: ${ws.readyState}`);
    console.log(`[SINGLE SESSION] Created new ${connectionSource} session ${sessionId} for user ${userId}`);

    // We no longer update database status
    // await storage.updateUserStatus(userId, 'online');

    // Broadcast user status change (skip sending to the user themselves)
    broadcastToAll({
      type: 'user_status',
      payload: {
        userId,
        status: 'online'
      }
    }, userId);

    // Deliver any missed call notifications from while user was offline
    try {
      const missedCalls = await storage.getRecentMissedCalls(userId, 5);
      if (missedCalls.length > 0) {
        console.log(`[Auth] Delivering ${missedCalls.length} missed call notification(s) to user ${userId}`);
        for (const call of missedCalls) {
          ws.send(JSON.stringify({
            type: 'call_missed',
            payload: {
              callId: call.callId,
              callType: call.callType,
              fromUserId: call.fromUserId,
              fromUserName: call.fromUserName,
              timestamp: call.timestamp,
              reason: 'offline',
            }
          }));
        }
      }
    } catch (error) {
      console.error(`[Auth] Error delivering missed calls for user ${userId}:`, error);
    }

    onUserConnected?.(userId, ws);
  };
}
