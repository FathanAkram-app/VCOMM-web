import { WebSocket } from 'ws';
import { IStorage } from '../../storage';
import { AuthenticatedWebSocket, ClientsMap, GroupCallsMap, GroupDelivery } from '../utils/types';

// Helper to send to all connections of a user
function sendToAllUserConnections(clients: ClientsMap, userId: number, message: any): boolean {
  const userClients = clients.get(userId);
  if (!userClients) return false;

  const messageStr = typeof message === 'string' ? message : JSON.stringify(message);
  let sent = false;
  userClients.forEach((client, source) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(messageStr);
      sent = true;
    }
  });
  return sent;
}

/**
 * Offer/answer/ICE between two participants of a group call. They go straight to the target:
 * their sockets, or their site when they belong to another one (not through the site that runs
 * the room). The sender is always the socket's user, never an id from the payload.
 */
export function createGroupWebRTCHandlers(
  storage: IStorage,
  clients: ClientsMap,
  activeGroupCalls: GroupCallsMap,
  deliver: GroupDelivery = async (toUserId, message) => sendToAllUserConnections(clients, toUserId, message),
  // Group conversation of a call (run here or by another site), to address it on the target's site
  conversationOfCall: (callId: string) => number | null = () => null
) {
  async function handleGroupWebRTCOffer(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, offer, targetUserId } = data.payload;
    const fromUserId = ws.userId;
    console.log(`[Group WebRTC] Relaying offer for call ${callId} from ${fromUserId} to ${targetUserId}`);

    await deliver(targetUserId, {
      type: 'group_webrtc_offer',
      payload: {
        callId,
        offer,
        fromUserId
      }
    }, conversationOfCall(callId));
  }

  async function handleGroupWebRTCAnswer(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, answer, targetUserId } = data.payload;
    const fromUserId = ws.userId;
    console.log(`[Group WebRTC] Relaying answer for call ${callId} from ${fromUserId} to ${targetUserId}`);

    await deliver(targetUserId, {
      type: 'group_webrtc_answer',
      payload: {
        callId,
        answer,
        fromUserId
      }
    }, conversationOfCall(callId));
  }

  async function handleGroupWebRTCIceCandidate(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, candidate, targetUserId } = data.payload;
    const fromUserId = ws.userId;
    console.log(`[Group WebRTC] Relaying ICE candidate for call ${callId} from ${fromUserId} to ${targetUserId}`);

    await deliver(targetUserId, {
      type: 'group_webrtc_ice_candidate',
      payload: {
        callId,
        candidate,
        fromUserId
      }
    }, conversationOfCall(callId));
  }

  async function handleGroupParticipantRefresh(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, targetUserId } = data.payload;
    const fromUserId = ws.userId;
    console.log(`[Group WebRTC] Relaying participant refresh request for call ${callId} from ${fromUserId} to ${targetUserId}`);

    if (await deliver(targetUserId, {
      type: 'group_participant_refresh',
      payload: {
        callId,
        fromUserId,
        targetUserId
      }
    }, conversationOfCall(callId))) {
      console.log(`[Group WebRTC] Participant refresh request sent to user ${targetUserId}`);
    } else {
      console.log(`[Group WebRTC] Cannot send refresh request to user ${targetUserId} - client not available`);
    }
  }

  return {
    handleGroupWebRTCOffer,
    handleGroupWebRTCAnswer,
    handleGroupWebRTCIceCandidate,
    handleGroupParticipantRefresh
  };
}
