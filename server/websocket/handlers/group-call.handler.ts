import { WebSocket } from 'ws';
import { IStorage } from '../../storage';
import type { WebSocketMessage } from '@shared/schema';
import { AuthenticatedWebSocket, ClientsMap, GroupCallsMap, GroupDelivery } from '../utils/types';

export type GroupCallEndReason = 'no_answer' | 'all_declined' | 'everyone_left' | 'no_participants';

const GROUP_CALL_END_MESSAGES: Record<GroupCallEndReason, string> = {
  no_answer: 'Tidak ada yang menjawab',
  all_declined: 'Semua anggota menolak panggilan',
  everyone_left: 'Semua peserta sudah keluar',
  no_participants: 'Tidak ada anggota grup yang online',
};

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

// Reverse lookup: find active group call for a given conversationId
export function getActiveCallForConversation(
  activeGroupCalls: GroupCallsMap,
  callConversationMap: Map<string, number>,
  conversationId: number
): { callId: string; participants: number[] } | null {
  // Use the callConversationMap for reliable lookup
  for (const [callId, convId] of callConversationMap.entries()) {
    if (convId === conversationId && activeGroupCalls.has(callId)) {
      const participantSet = activeGroupCalls.get(callId)!;
      if (participantSet.size > 0) {
        return {
          callId,
          participants: Array.from(participantSet),
        };
      }
    }
  }
  return null;
}

export function createGroupCallHandlers(
  storage: IStorage,
  clients: ClientsMap,
  activeGroupCalls: GroupCallsMap,
  callConversationMap: Map<string, number>,
  // Group call messages go to the user's sockets, or to their site for users of another site
  deliver: GroupDelivery = async (toUserId, message) => sendToAllUserConnections(clients, toUserId, message),
  // Local user with a live socket, or remote user who is online on a connected site
  isUserReachable: (userId: number) => boolean = (userId) => (clients.get(userId)?.size ?? 0) > 0
) {
  // Users who declined a given group call — excluded from rejoin re-invitations so a member who
  // said no isn't re-rung every time someone rejoins. Cleared when the call ends.
  const declinedUsers: Map<string, Set<number>> = new Map();

  // True if a group call still has at least one participant with a live socket. Used so the
  // idle-cleanup timer never wipes a call that is still in progress.
  function callHasConnectedParticipant(callId: string): boolean {
    const participants = activeGroupCalls.get(callId);
    if (!participants || participants.size === 0) return false;
    for (const uid of participants) {
      if (isUserReachable(uid)) return true;
    }
    return false;
  }

  // Ringing rules (like WhatsApp): a call nobody has picked up ends when every invitee declined or
  // after the ring timeout; an answered call ends once only one person is left in it.
  const RING_TIMEOUT_MS = Number(process.env.GROUP_CALL_RING_TIMEOUT_MS) || 30000;
  const callInitiator: Map<string, number> = new Map();
  const invitedUsers: Map<string, Set<number>> = new Map();
  // Calls someone other than the initiator has joined
  const answeredCalls: Set<string> = new Set();
  const callTypes: Map<string, 'audio' | 'video'> = new Map();

  // Every few seconds each participant of an answered call gets the full participant list. A
  // device on an unstable link that missed a join or a leave then converges by itself, without
  // a refresh (a leave is otherwise sent only once).
  const SYNC_INTERVAL_MS = Number(process.env.GROUP_CALL_SYNC_MS) || 10000;
  // Names change rarely: the periodic list must not read every participant from the database
  const NAME_TTL_MS = 5 * 60_000;
  const names = new Map<number, { name: string; at: number }>();
  // A rejoin through start_group_call sends the WebRTC init itself; the join_group_call the app
  // sends right after must not send it a second time. Key: `${callId}:${userId}`.
  const recentRejoins = new Map<string, number>();
  const REJOIN_DEDUP_MS = 5000;

  async function participantDataOf(ids: number[]) {
    const now = Date.now();
    return Promise.all(ids.map(async (userId) => {
      const cached = names.get(userId);
      if (cached && now - cached.at < NAME_TTL_MS) return { userId, userName: cached.name };
      const u = await storage.getUser(userId);
      const name = u?.callsign || u?.fullName || `User ${userId}`;
      names.set(userId, { name, at: now });
      return { userId, userName: name };
    }));
  }

  /** The full participant list of a call this site runs. Apps replace their list with it. */
  async function participantsSnapshot(callId: string): Promise<WebSocketMessage | null> {
    const participants = Array.from(activeGroupCalls.get(callId) || []);
    if (participants.length === 0) return null;
    return {
      type: 'group_call_participants_update',
      payload: {
        callId,
        groupId: callConversationMap.get(callId),
        participants,
        participantData: await participantDataOf(participants),
        callType: callTypes.get(callId),
        fullSync: true,
        timestamp: Date.now(),
      },
    };
  }

  /** Sends the full list of a call this site runs to one user. False when the call has nobody. */
  async function sendParticipantsSnapshot(callId: string, toUserId: number): Promise<boolean> {
    const snapshot = await participantsSnapshot(callId);
    if (!snapshot) return false;
    await deliver(toUserId, snapshot, callConversationMap.get(callId) ?? null);
    return true;
  }

  /** Calls run here that the user is in. */
  function callsOf(userId: number): string[] {
    return Array.from(activeGroupCalls.entries())
      .filter(([, participants]) => participants.has(userId))
      .map(([callId]) => callId);
  }

  async function syncAllCalls() {
    const now = Date.now();
    for (const [key, at] of Array.from(recentRejoins.entries())) {
      if (now - at > REJOIN_DEDUP_MS) recentRejoins.delete(key);
    }
    for (const callId of Array.from(activeGroupCalls.keys())) {
      // While it rings only the initiator is in it: nothing to converge
      if (!answeredCalls.has(callId)) continue;
      try {
        const snapshot = await participantsSnapshot(callId);
        if (!snapshot) continue;
        const conversationId = callConversationMap.get(callId) ?? null;
        for (const userId of snapshot.payload.participants as number[]) {
          await deliver(userId, snapshot, conversationId);
        }
      } catch (error) {
        console.error(`[Group Call] Periodic participant sync of ${callId} failed:`, error);
      }
    }
  }
  const syncTimer = setInterval(() => void syncAllCalls(), SYNC_INTERVAL_MS);
  syncTimer.unref?.();

  function endGroupCallState(callId: string) {
    activeGroupCalls.delete(callId);
    callConversationMap.delete(callId);
    declinedUsers.delete(callId);
    callInitiator.delete(callId);
    invitedUsers.delete(callId);
    answeredCalls.delete(callId);
    callTypes.delete(callId);
  }

  /** End a call for everyone in the group (on every site), with the reason the apps show. */
  async function endGroupCall(callId: string, reason: GroupCallEndReason) {
    if (!activeGroupCalls.has(callId)) return;
    const conversationId = callConversationMap.get(callId) ?? null;
    endGroupCallState(callId);
    console.log(`[Group Call] Ending call ${callId}: ${reason}`);

    const status = reason === 'everyone_left' ? 'ended' : reason === 'all_declined' ? 'rejected' : 'missed';
    try {
      await storage.updateCallStatus(callId, status);
    } catch (error) {
      console.error(`[Group Call] Error updating status of call ${callId}:`, error);
    }
    if (!conversationId) return;
    try {
      const members = await storage.getConversationMembers(conversationId);
      for (const member of members) {
        await deliver(member.userId, {
          type: 'group_call_ended',
          payload: { callId, groupId: conversationId, reason, message: GROUP_CALL_END_MESSAGES[reason] }
        }, conversationId);
      }
    } catch (error) {
      console.error(`[Group Call] Error broadcasting end of call ${callId}:`, error);
    }
  }

  /** Audio or video, for a call this site runs (used by the active-call endpoint for rejoin). */
  function getCallType(callId: string): 'audio' | 'video' | undefined {
    return callTypes.get(callId);
  }
  async function handleStartGroupCall(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, groupId, groupName, callType, fromUserId, fromUserName } = data.payload;
    console.log(`[Group Call] User ${fromUserId} (${fromUserName}) starting ${callType} group call in group ${groupId} (${groupName})`);

    // Check if there's already an active group call for this group using the conversation map
    let existingCallId = null;
    for (const [activeCallId, convId] of callConversationMap.entries()) {
      if (convId === groupId && activeGroupCalls.has(activeCallId) && activeGroupCalls.get(activeCallId)!.size > 0) {
        existingCallId = activeCallId;
        break;
      }
    }

    if (existingCallId) {
      console.log(`[Group Call] Found existing group call ${existingCallId} for group ${groupId}`);
      // Join existing call instead of creating new one
      activeGroupCalls.get(existingCallId)!.add(fromUserId);
      recentRejoins.set(`${existingCallId}:${fromUserId}`, Date.now());

      // Get current participants list
      const participants = Array.from(activeGroupCalls.get(existingCallId) || []);
      console.log(`[Group Call] User ${fromUserId} joined existing call, participants:`, participants);

      try {
        // Get group members to notify
        const members = await storage.getConversationMembers(groupId);

        // Send incoming group call notifications ONLY to members NOT already in the call
        // Members already in the call would reject the notification, which would
        // incorrectly remove them from the participant set
        const existingParticipants = activeGroupCalls.get(existingCallId)!;
        const alreadyDeclined = declinedUsers.get(existingCallId) || new Set<number>();
        let invitationsSent = 0;
        for (const member of members) {
          // Skip the rejoiner, anyone already in the call, AND anyone who already declined it
          // (don't re-ring a member who said no every time someone rejoins).
          if (member.userId !== fromUserId && !existingParticipants.has(member.userId) && !alreadyDeclined.has(member.userId)) {
            if (await deliver(member.userId, {
                type: 'incoming_group_call',
                payload: {
                  callId: existingCallId,
                  groupId,
                  groupName,
                  callType,
                  fromUserId,
                  fromUserName
                }
              }, groupId)) {
              invitationsSent++;
              invitedUsers.get(existingCallId)?.add(member.userId);
              console.log(`[Group Call] Sent group call invitation to user ${member.userId}`);
            }
          }
        }
        console.log(`[Group Call] Sent ${invitationsSent} group call invitations for existing call ${existingCallId}`);

        // Resolve participant names server-side
        const participantData = await Promise.all(
          participants.map(async (pId: number) => {
            const u = await storage.getUser(pId);
            return { userId: pId, userName: u?.callsign || u?.fullName || `User ${pId}` };
          })
        );

        // Broadcast participant update to all group members (with names)
        for (const member of members) {
          await deliver(member.userId, {
            type: 'group_call_participants_update',
            payload: {
              callId: existingCallId,
              participants,
              participantData,
              newParticipant: fromUserId,
              callType: callTypes.get(existingCallId)
            }
          }, groupId);
        }

        // Send group_call_initiated to the rejoiner with the EXISTING callId
        // so the mobile app can update its local state
        await deliver(fromUserId, {
          type: 'group_call_initiated',
          payload: {
            callId: existingCallId,
            originalCallId: callId, // The callId the mobile sent (so it knows to update)
            groupId,
            totalMembers: members.length,
            onlineMembers: participants.length,
            invitationsSent,
            success: true,
            isRejoin: true,
            message: `Joined existing group call with ${participants.length} participants.`
          }
        }, groupId);

        // Send initiate_group_webrtc to the rejoiner after a delay
        // so they know which participants to create WebRTC connections with
        setTimeout(async () => {
          const participantData = await Promise.all(
            participants.map(async (pId) => {
              const user = await storage.getUser(pId);
              return {
                userId: pId,
                userName: user?.callsign || user?.fullName || `User ${pId}`,
              };
            })
          );

          await deliver(fromUserId, {
            type: 'initiate_group_webrtc',
            payload: {
              callId: existingCallId,
              participants: participantData,
              timestamp: Date.now()
            }
          }, groupId);
          console.log(`[Group Call] 🚀 Sent WebRTC initiation to rejoiner ${fromUserId} for existing call ${existingCallId}`);
        }, 500);

      } catch (error) {
        console.error(`[Group Call] Error broadcasting participant update:`, error);
      }
      return;
    }

    try {
      // Create new group call with enhanced stability
      activeGroupCalls.set(callId, new Set([fromUserId]));
      callConversationMap.set(callId, groupId);
      callInitiator.set(callId, fromUserId);
      callTypes.set(callId, callType === 'video' ? 'video' : 'audio');
      invitedUsers.set(callId, new Set());
      console.log(`[Group Call] Mapped callId ${callId} → conversationId ${groupId}`);

      // Idle-cleanup: only wipe the call after 30 minutes IF nobody with a live socket is still in
      // it. A busy 40-minute call must not have its server room state deleted out from under it
      // (which would break join/leave/rejoin and strand ghost tiles). Reschedule while still live.
      const scheduleCleanup = () => setTimeout(() => {
        if (!activeGroupCalls.has(callId)) return;
        if (callHasConnectedParticipant(callId)) {
          console.log(`[Group Call] Call ${callId} still active at cleanup check; rescheduling`);
          scheduleCleanup();
        } else {
          console.log(`[Group Call] Auto-cleaning up inactive group call ${callId}`);
          endGroupCallState(callId);
        }
      }, 30 * 60 * 1000);
      scheduleCleanup();

      // Get group members
      const members = await storage.getConversationMembers(groupId);
      console.log(`[Group Call] Found ${members.length} members in group ${groupId}`);

      // Send group call invitation to all members except the initiator
      let invitationsSent = 0;
      let onlineMembers = 0;

      console.log(`[Group Call] Checking ${members.length} members:`, members.map(m => ({ userId: m.userId, role: m.role })));
      console.log(`[Group Call] Connected clients:`, Array.from(clients.keys()));

      for (const member of members) {
        if (member.userId !== fromUserId) {
          // Members of other sites count when they are online and their site is connected
          const hasConnection = isUserReachable(member.userId);
          console.log(`[Group Call] Checking member ${member.userId}: hasConnection=${hasConnection}`);

          if (hasConnection) {
            onlineMembers++;

            const inviteMessage: WebSocketMessage = {
              type: 'incoming_group_call',
              payload: {
                callId,
                groupId,
                groupName,
                callType,
                fromUserId,
                fromUserName,
                totalMembers: members.length,
                onlineMembers: onlineMembers + 1, // +1 for initiator
                connectionTimeout: 15000 // 15 second timeout for better UX
              }
            };

            console.log(`[Group Call] 📤 Sending enhanced invite to user ${member.userId}`);
            if (await deliver(member.userId, inviteMessage, groupId)) {
              invitationsSent++;
              invitedUsers.get(callId)?.add(member.userId);
              console.log(`[Group Call] ✅ Sent enhanced group call invitation to user ${member.userId}`);
            }
          } else {
            console.log(`[Group Call] ❌ Cannot send to user ${member.userId}: no active connections`);
          }
        } else {
          console.log(`[Group Call] Skipping initiator ${member.userId}`);
        }
      }

      // Send confirmation to initiator with enhanced info
      await deliver(fromUserId, {
        type: 'group_call_initiated',
        payload: {
          callId,
          groupId,
          totalMembers: members.length,
          onlineMembers: onlineMembers + 1,
          invitationsSent,
          success: true,
          message: `Group call started. ${invitationsSent} invitations sent to online members.`
        }
      }, groupId);

      console.log(`[Group Call] Enhanced group call ${callId} initiated: ${invitationsSent} invitations sent to ${onlineMembers} online members`);

      // Log group call initiation to call history
      await storage.addCallHistory({
        callId,
        callType: `group_${callType}`,
        initiatorId: fromUserId,
        conversationId: groupId,
        participants: [fromUserId.toString()],
        status: 'incoming',
        startTime: new Date(),
        endTime: null,
        duration: null
      });

      // Add the initiator to the group call participants
      if (!activeGroupCalls.has(callId)) {
        activeGroupCalls.set(callId, new Set());
      }
      activeGroupCalls.get(callId)!.add(fromUserId);
      console.log(`[Group Call] Added initiator ${fromUserId} to call ${callId}`);

      // Nobody could be invited: tell the initiator and close the room right away
      if (invitationsSent === 0) {
        await deliver(fromUserId, {
          type: 'group_call_no_participants',
          payload: {
            callId,
            message: 'No group members are currently online to receive the call invitation. Please try again when other members are active.'
          }
        }, groupId);
        console.log(`[Group Call] ⚠️ Notified initiator ${fromUserId} that no members are online`);
        await endGroupCall(callId, 'no_participants');
        return;
      }

      // Nobody picked up in time: the call ends for the initiator and stops ringing everywhere
      setTimeout(() => {
        if (activeGroupCalls.has(callId) && !answeredCalls.has(callId)) {
          void endGroupCall(callId, 'no_answer');
        }
      }, RING_TIMEOUT_MS);
    } catch (error) {
      console.error(`[Group Call] Error getting group members for group ${groupId}:`, error);
    }
  }

  async function handleJoinGroupCall(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId: requestedCallId, groupId, fromUserId } = data.payload;
    const userId = fromUserId || ws.userId; // Use fromUserId from payload or fallback to ws.userId
    console.log(`[Group Call] User ${userId} joining group call ${requestedCallId}`);

    // Resolve the actual callId — if the requested callId doesn't exist,
    // look up by groupId in the callConversationMap (handles rejoin case
    // where mobile sends a locally-generated callId)
    let callId = requestedCallId;
    if (!activeGroupCalls.has(callId) && groupId) {
      for (const [activeCallId, convId] of callConversationMap.entries()) {
        if (convId === groupId && activeGroupCalls.has(activeCallId) && activeGroupCalls.get(activeCallId)!.size > 0) {
          console.log(`[Group Call] Resolved callId ${callId} → existing ${activeCallId} via groupId ${groupId}`);
          callId = activeCallId;
          break;
        }
      }
    }

    // If the call can't be resolved to an existing active call, do NOT resurrect it as a phantom
    // one-person call. Tell the joiner it has ended so they tear down their ringing/joining UI.
    // (Accepting a group call the initiator already cancelled used to drop the user into a silent
    // empty call with no error.)
    if (!activeGroupCalls.has(callId) || activeGroupCalls.get(callId)!.size === 0) {
      console.log(`[Group Call] join for unknown/ended call ${callId} — replying group_call_ended`);
      await deliver(userId, { type: 'group_call_ended', payload: { callId, reason: 'call_ended' } }, groupId ?? null);
      return;
    }

    // Check if user is already a participant (e.g., handleStartGroupCall already added them for rejoin)
    const alreadyInCall = activeGroupCalls.get(callId)!.has(userId);

    // Add user to the group call participants
    activeGroupCalls.get(callId)!.add(userId);
    if (userId !== callInitiator.get(callId)) answeredCalls.add(callId);

    // Get current participants list
    const participants = Array.from(activeGroupCalls.get(callId) || []);
    console.log(`[Group Call] Current participants in ${callId}:`, participants);

    // Update participants in call history
    await storage.updateGroupCallParticipants(callId, participants.map(id => id.toString()));

    if (alreadyInCall) {
      // Added a moment ago by handleStartGroupCall (rejoin), which sent the WebRTC init already
      const rejoinedAt = recentRejoins.get(`${callId}:${userId}`);
      if (rejoinedAt && Date.now() - rejoinedAt < REJOIN_DEDUP_MS) {
        recentRejoins.delete(`${callId}:${userId}`);
        console.log(`[Group Call] User ${userId} already in call ${callId} (rejoin), skipping duplicate WebRTC init`);
        return;
      }
      // Still listed here (its old socket was not reaped yet) but its app lost the call, e.g.
      // after a reconnect: it gets the list and sets up its connections again, like a new joiner
      console.log(`[Group Call] User ${userId} joins call ${callId} again while still listed: resending the call state`);
    }

    try {
      // Resolve participant names server-side
      const participantData = await Promise.all(
        participants.map(async (pId: number) => {
          const u = await storage.getUser(pId);
          return { userId: pId, userName: u?.callsign || u?.fullName || `User ${pId}` };
        })
      );

      // Send participants update ONLY to current call participants (with names)
      console.log(`[Group Call] Sending participant update to ${participants.length} call participants`);

      for (const participantId of participants) {
        const updateMessage: WebSocketMessage = {
          type: 'group_call_participants_update',
          payload: {
            callId,
            participants,
            participantData,
            newParticipant: userId,
            callType: callTypes.get(callId)
          }
        };

        if (await deliver(participantId, updateMessage, groupId ?? callConversationMap.get(callId) ?? null)) {
          console.log(`[Group Call] ✅ Participants update sent to user ${participantId}`);
        } else {
          console.log(`[Group Call] ❌ Cannot send participants update to user ${participantId}: no active connections`);
        }
      }

      // Send ONE initiate_group_webrtc ONLY to the new joiner (after 500ms delay)
      // The new joiner will create offers to all existing participants
      setTimeout(async () => {

        const webrtcMessage: WebSocketMessage = {
          type: 'initiate_group_webrtc',
          payload: {
            callId,
            participants: participantData,
            timestamp: Date.now()
          }
        };
        console.log(`[Group Call] 🚀 Sending WebRTC initiation to new joiner ${userId}`);
        await deliver(userId, webrtcMessage, groupId ?? callConversationMap.get(callId) ?? null);
      }, 500);

      console.log(`[Group Call] Broadcasted participant update for call ${callId}`);
    } catch (error) {
      console.error(`[Group Call] Error broadcasting participant update:`, error);
    }
  }

  async function handleLeaveGroupCall(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId } = data.payload;
    const userId = ws.userId;
    // Get the conversationId from the map before we potentially delete it
    const conversationIdForCall = callConversationMap.get(callId);
    console.log(`[Group Call] User ${userId} leaving group call ${callId} (conversation: ${conversationIdForCall})`);

    // Remove user from the group call participants
    if (activeGroupCalls.has(callId)) {
      activeGroupCalls.get(callId)!.delete(userId);

      // Get updated participants list
      const participants = Array.from(activeGroupCalls.get(callId) || []);
      console.log(`[Group Call] Remaining participants in ${callId}:`, participants);

      // If no participants left, remove the call entirely
      if (participants.length === 0) {
        // Cancelled before anyone picked up: missed for the others
        const wasAnswered = answeredCalls.has(callId);
        endGroupCallState(callId);
        console.log(`[Group Call] Call ${callId} has no participants, removing from active calls`);

        // Update call status to ended
        try {
          await storage.updateCallStatus(callId, wasAnswered ? 'ended' : 'missed');
        } catch (error) {
          console.error('[Group Call] Error updating call status:', error);
        }

        // Broadcast group_call_ended to all conversation members
        if (conversationIdForCall) {
          try {
            const members = await storage.getConversationMembers(conversationIdForCall);
            for (const member of members) {
              await deliver(member.userId, {
                type: 'group_call_ended',
                payload: { callId, groupId: conversationIdForCall }
              }, conversationIdForCall);
            }
            console.log(`[Group Call] Broadcasted group_call_ended for call ${callId}`);
          } catch (error) {
            console.error('[Group Call] Error broadcasting group_call_ended:', error);
          }
        }
      } else if (answeredCalls.has(callId) && participants.length === 1) {
        // Everyone else left an answered call: it ends for the last one too
        await endGroupCall(callId, 'everyone_left');
      } else {
        // Update participants in call history
        try {
          await storage.updateGroupCallParticipants(callId, participants.map(id => id.toString()));
        } catch (error) {
          console.error('[Group Call] Error updating group call participants:', error);
        }

        // Notify remaining participants that this user left
        for (const participantId of participants) {
          await deliver(participantId, {
            type: 'participant_left',
            payload: {
              callId,
              userId,
              participants
            }
          }, conversationIdForCall ?? null);
        }
        console.log(`[Group Call] Notified ${participants.length} participants that user ${userId} left`);
      }
    } else {
      console.log(`[Group Call] Call ${callId} not found in active calls`);
    }
  }

  async function handleRejectGroupCall(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, groupId, fromUserId, userName } = data.payload;
    console.log(`[Group Call] User ${fromUserId} (${userName}) rejected group call ${callId} in group ${groupId}`);

    try {
      // CRITICAL FIX: Remove rejecting user from active group calls to prevent auto-join
      console.log(`[Group Call] 🚫 Removing user ${fromUserId} from ALL active group calls for group ${groupId}`);

      // Record the decline so rejoins don't re-ring this user, and remove them from any active
      // call for this group.
      let anyStillActive = false;
      const allDeclined: string[] = [];
      for (const [activeCallId, convId] of Array.from(callConversationMap.entries())) {
        if (convId === groupId && activeGroupCalls.has(activeCallId)) {
          const declined = declinedUsers.get(activeCallId) || new Set<number>();
          declined.add(fromUserId);
          declinedUsers.set(activeCallId, declined);

          const invited = invitedUsers.get(activeCallId);
          if (!answeredCalls.has(activeCallId) && invited && invited.size > 0 &&
              Array.from(invited).every((id) => declined.has(id))) {
            allDeclined.push(activeCallId);
          }

          const participants = activeGroupCalls.get(activeCallId)!;
          if (participants.has(fromUserId)) {
            participants.delete(fromUserId);
            console.log(`[Group Call] 🗑️ Removed user ${fromUserId} from call ${activeCallId}, remaining participants:`, Array.from(participants));
          }

          // If no participants left, remove the call entirely
          if (participants.size === 0) {
            endGroupCallState(activeCallId);
            console.log(`[Group Call] 🗑️ Removed empty group call ${activeCallId}`);
          } else {
            anyStillActive = true;
          }
        }
      }

      // Only mark the call's history 'rejected' when NOBODY is on it anymore. A single invitee
      // declining an ongoing 3-person call must not flip the whole call to 'rejected' with an
      // endTime while the others keep talking.
      if (!anyStillActive) {
        await storage.updateCallStatus(callId, 'rejected');
      }

      // Get group members to notify about rejection
      const members = await storage.getConversationMembers(groupId);

      // Notify other group members that this user rejected the call
      let notificationsSent = 0;
      for (const member of members) {
        if (member.userId !== fromUserId) { // Don't send to the person who rejected
          if (await deliver(member.userId, {
            type: 'group_call_rejected',
            payload: {
              callId,
              groupId,
              rejectedByUserId: fromUserId,
              rejectedByUserName: userName
            }
          }, groupId)) {
            notificationsSent++;
            console.log(`[Group Call] Sent rejection notification to user ${member.userId}`);
          }
        }
      }
      console.log(`[Group Call] Sent ${notificationsSent} group call rejection notifications`);

      // Nobody is going to pick up: the call ends for the initiator too
      for (const declinedCallId of allDeclined) {
        await endGroupCall(declinedCallId, 'all_declined');
      }

    } catch (error) {
      console.error('[Group Call] Error handling group call rejection:', error);
    }
  }

  async function handleRequestGroupParticipants(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, groupId } = data.payload;
    // The socket's user (or, from another site, the user the federation checked), never the payload
    const requestingUserId = ws.userId;
    console.log(`[Group Call] User ${requestingUserId} requesting participants for call ${callId}`);

    let sent = false;
    try {
      sent = await sendParticipantsSnapshot(callId, requestingUserId);
    } catch (error) {
      console.error(`[Group Call] Error processing participant request:`, error);
      return;
    }
    if (!sent) {
      // The call has no participants (ended / wiped / unknown). Reply so the requester's recovery
      // poll converges instead of hanging forever rendering stale tiles.
      console.log(`[Group Call] No participants for call ${callId} — replying group_call_ended`);
      await deliver(requestingUserId, {
        type: 'group_call_ended',
        payload: { callId, reason: 'no_participants' }
      }, groupId ?? null);
    }
  }

  /**
   * A command from a user of another site, for a group call this site runs. The federation layer
   * has checked the sender and set `fromUserId` to their (shadow) id here; the handlers act as
   * that user, exactly as for a local socket.
   */
  async function receiveRemoteCommand(fromUserId: number, message: { type: string; payload: any }) {
    const actor = { userId: fromUserId } as AuthenticatedWebSocket;
    switch (message.type) {
      case 'start_group_call': return handleStartGroupCall(actor, message);
      case 'join_group_call': return handleJoinGroupCall(actor, message);
      case 'leave_group_call': return handleLeaveGroupCall(actor, message);
      case 'reject_group_call': return handleRejectGroupCall(actor, message);
      case 'request_group_participants': return handleRequestGroupParticipants(actor, message);
    }
  }

  /**
   * The link to another site went down: its users can no longer take part in the calls this site
   * runs. They are removed as if they had left (the others are told, an empty call ends).
   */
  async function dropParticipants(userIds: ReadonlySet<number>) {
    for (const [callId, participants] of Array.from(activeGroupCalls.entries())) {
      const gone = Array.from(participants).filter((id) => userIds.has(id));
      for (const userId of gone) {
        await handleLeaveGroupCall({ userId } as AuthenticatedWebSocket, { payload: { callId } });
      }
    }
  }

  return {
    callsOf,
    sendParticipantsSnapshot,
    stop: () => clearInterval(syncTimer),
    handleStartGroupCall,
    handleJoinGroupCall,
    handleLeaveGroupCall,
    handleRejectGroupCall,
    handleRequestGroupParticipants,
    receiveRemoteCommand,
    dropParticipants,
    getCallType
  };
}
