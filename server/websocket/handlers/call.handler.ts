import { WebSocket } from 'ws';
import { IStorage } from '../../storage';
import type { WebSocketMessage } from '@shared/schema';
import { AuthenticatedWebSocket, CallDelivery, ClientsMap, GroupCallsMap, GroupDelivery, OneOnOneCallsMap } from '../utils/types';
import { notificationService } from '../../services/notification.service';

const RING_TIMEOUT_MS = 30000;
const TERMINAL_CALL_STATUSES = ['rejected', 'missed', 'ended', 'failed'];
const SITE_UNREACHABLE_MESSAGE = 'Site personil tidak terhubung. Coba lagi nanti.';
const CALLEE_OFFLINE_MESSAGE = 'Personil sedang offline. Notifikasi panggilan sudah dikirim.';
const CALLEE_STILL_OFFLINE_MESSAGE = 'Personil offline, panggilan tidak tersambung.';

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

export function createCallHandlers(
  storage: IStorage,
  clients: ClientsMap,
  activeGroupCalls: GroupCallsMap,
  broadcastToAll: (message: any) => void,
  callConversationMap?: Map<string, number>,
  activeOneOnOneCalls?: OneOnOneCallsMap,
  // Sends a 1:1 call message to the other party: their sockets, or their site for remote users
  deliver: CallDelivery = async (toUserId, message) => sendToAllUserConnections(clients, toUserId, message) ? 'delivered' : 'offline',
  // Sends a group call message to a member: their sockets, or their site for remote users
  deliverGroup?: GroupDelivery,
  // Leaves a group call through the group call room (same rules as leave_group_call)
  leaveGroupCall?: (userId: number, callId: string) => Promise<void>,
  // Whether a user has a live connection: a local socket, or online on their own site
  isUserOnline?: (userId: number) => boolean
) {
  // Group call notices go to the group's members (also those on other sites). Without the group
  // (or without federation wiring) fall back to every local socket, as before.
  async function notifyGroupMembers(conversationId: number | null | undefined, message: any) {
    if (!conversationId || !deliverGroup) {
      broadcastToAll(message);
      return;
    }
    const members = await storage.getConversationMembers(conversationId);
    for (const member of members) {
      await deliverGroup(member.userId, message, conversationId);
    }
  }

  // Track calls that have been resolved (answered/rejected/ended) to prevent
  // the 30s timeout from overriding an already-processed call (#7 Call Decline State Sync)
  const processedCalls = new Set<string>();

  // Auto-cleanup processedCalls after 60s to prevent memory leak
  function markCallProcessed(callId: string) {
    processedCalls.add(callId);
    setTimeout(() => processedCalls.delete(callId), 60000);
  }

  // Unanswered after 30s: mark missed and tell both parties. For a cross-site call only the
  // caller's site runs this; the callee's site learns the outcome from the relayed call_missed.
  function scheduleRingTimeout(
    callId: string,
    callerId: number,
    calleeId: number,
    ring: { callerName?: string; calleeOffline: boolean },
  ) {
    setTimeout(async () => {
      try {
        // Skip if call was already processed (accepted/rejected) before timeout
        if (processedCalls.has(callId)) {
          console.log(`[Call] Call ${callId} already processed, skipping timeout`);
          return;
        }

        const existingCall = await storage.getCallByCallId(callId);
        if (existingCall?.status !== 'incoming') return;

        await storage.updateCallStatus(callId, 'missed');
        activeOneOnOneCalls?.delete(callId);
        console.log(`[Call] Call ${callId} marked as missed (timeout)`);

        // Caller: why nobody picked up. Callee: whose call they missed (stops the ringing too).
        const stillOffline = ring.calleeOffline && !(isUserOnline?.(calleeId) ?? false);
        await deliver(callerId, {
          type: 'call_missed',
          payload: stillOffline
            ? { callId, reason: 'callee_offline', message: CALLEE_STILL_OFFLINE_MESSAGE }
            : { callId, reason: 'timeout' },
        }, calleeId);
        await deliver(calleeId, {
          type: 'call_missed',
          payload: { callId, reason: 'timeout', fromUserName: ring.callerName },
        }, callerId);
      } catch (error) {
        console.error('[Call] Error handling call timeout:', error);
      }
    }, RING_TIMEOUT_MS);
  }

  async function handleInitiateCall(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, toUserId, callType, fromUserName } = data.payload;
    // The caller is the owner of this socket, never a client-supplied id
    const fromUserId = ws.userId;
    console.log(`[Call] User ${fromUserId} (${fromUserName}) initiating ${callType} call to ${toUserId}`);

    // Never process an initiate with no target — it would previously fall through and the
    // untargeted offer would be broadcast to everyone. Tell the caller it failed.
    if (!toUserId) {
      console.warn(`[Call] initiate_call from ${ws.userId} has no toUserId; rejecting`);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'call_failed', payload: { callId, reason: 'invalid_target', message: 'No call target' } }));
      }
      return;
    }

    // Record the 1:1 call pair so signaling routes to the right peer and the peer is notified on
    // abrupt disconnect.
    activeOneOnOneCalls?.set(callId, { caller: fromUserId, callee: toUserId });

    // Log call history as incoming before the callee can answer
    await storage.addCallHistory({
      callId,
      callType,
      initiatorId: fromUserId,
      conversationId: data.payload.conversationId || null,
      participants: [fromUserId.toString(), toUserId.toString()],
      status: 'incoming',
      startTime: new Date(),
      endTime: null,
      duration: null
    });

    // Note: Notifications are handled via WebSocket - when user is online, they receive
    // incoming_call message. When backgrounded, the mobile app's WebSocket service
    // will show a notification.
    const delivery = await deliver(toUserId, {
      type: 'incoming_call',
      payload: { callId, callType, fromUserId, fromUserName, conversationId: data.payload.conversationId }
    }, fromUserId);

    if (delivery === 'site_unreachable') {
      // The callee's site is not connected: the call cannot ring, so it is a missed call right away
      console.log(`[Call] Site of user ${toUserId} is not connected; call ${callId} failed`);
      markCallProcessed(callId);
      activeOneOnOneCalls?.delete(callId);
      await storage.updateCallStatus(callId, 'missed');
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'call_failed', payload: { callId, reason: 'site_unreachable', message: SITE_UNREACHABLE_MESSAGE } }));
      }
      return;
    }

    // Offline: no local socket, or a user of another site who is not connected there (their site
    // pushes the call notification). Keep ringing so the device can wake up from the push, but
    // tell the caller now instead of after the whole ring time.
    const calleeOffline = delivery === 'offline' ||
      (delivery === 'relayed' && isUserOnline !== undefined && !isUserOnline(toUserId));
    if (calleeOffline && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'call_progress', payload: { callId, state: 'callee_offline', message: CALLEE_OFFLINE_MESSAGE } }));
    }

    if (delivery === 'offline') {
      // User is offline (no WebSocket connection) - wait for them to come online
      console.log(`[Call] User ${toUserId} is offline (no WebSocket), sending push and waiting for reconnect`);

      // Push a call notification so a killed/backgrounded device without a live socket can still
      // ring. (Previously nothing was pushed here, so an offline callee never learned of the call.)
      // The user may open the app from the notification and accept within the timeout.
      notificationService.notifyCall(toUserId, fromUserName, callType, callId, fromUserId)
        .catch(err => console.error('[Call] Error sending offline call push:', err));
    } else {
      console.log(`[Call] Incoming call ${callId} ${delivery} to user ${toUserId}`);
    }

    scheduleRingTimeout(callId, fromUserId, toUserId, { callerName: fromUserName, calleeOffline });
  }

  async function handleAcceptCall(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, toUserId } = data.payload;
    console.log(`[Call] User ${ws.userId} accepted call ${callId}, notifying user ${toUserId}`);

    // Mark call as processed so timeout won't fire
    markCallProcessed(callId);

    // Update call history status to accepted
    await storage.updateCallStatus(callId, 'accepted');

    const delivery = await deliver(toUserId, { type: 'call_accepted', payload: { callId } }, ws.userId);
    if (delivery === 'delivered' || delivery === 'relayed') {
      console.log(`[Call] ✅ call_accepted ${delivery} to user ${toUserId} for call ${callId}`);
    } else {
      console.log(`[Call] ❌ Target user ${toUserId} not reachable for call_accepted (${delivery})`);
    }
  }

  async function handleRejectCall(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, toUserId, reason } = data.payload;
    console.log(`[Call] User ${ws.userId} rejected call ${callId}`, reason ? `(reason: ${reason})` : '(no reason)');

    // Mark call as processed so timeout won't fire
    markCallProcessed(callId);
    activeOneOnOneCalls?.delete(callId);

    // Update call history status. An explicit decline ('declined') or busy-reject ('busy') is a
    // 'rejected' call; only a genuinely unhandled reject (no reason) falls back to 'missed'. This
    // stops an actively-declined call from being replayed as a "Missed call" toast on every
    // reconnect for 5 minutes.
    const status = (reason === 'busy' || reason === 'declined') ? 'rejected' : 'missed';
    console.log(`[Call] Updating call ${callId} status to: ${status}`);

    try {
      await storage.updateCallStatus(callId, status);
      console.log(`[Call] Successfully updated call ${callId} to ${status}`);
    } catch (error) {
      console.error(`[Call] Failed to update call ${callId} status:`, error);
    }

    // Get the user's name for a personalized message
    const rejectingUser = await storage.getUser(ws.userId);
    const userName = rejectingUser?.callsign || rejectingUser?.fullName || 'User';

    const delivery = await deliver(toUserId, {
      type: reason === 'busy' ? 'call_failed' : 'call_rejected',
      payload: {
        callId,
        reason: reason || 'declined',
        message: reason === 'busy' ? `${userName} is currently on another call` : undefined
      }
    }, ws.userId);
    console.log(`[Call] Call ${reason === 'busy' ? 'failed (busy)' : 'rejected'} notification to user ${toUserId}: ${delivery}`);
  }

  async function handleEndCall(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, toUserId, groupId } = data.payload;
    console.log(`[Call] User ${ws.userId} ended call ${callId}`);

    // Mark call as processed so timeout won't fire
    markCallProcessed(callId);
    activeOneOnOneCalls?.delete(callId);

    // CALL-WAITING / BUSY FIX:
    // For 1-on-1 calls, if this call is ALREADY in a terminal state (e.g. it was
    // just 'rejected' because the callee was busy on another call), then this
    // end_call is the CALLER's local teardown of a failed attempt — NOT a hangup
    // of a live call. Relaying call_ended now would wrongly end the callee's OTHER
    // ongoing call, because the callee's client ends whatever call it is currently
    // in regardless of callId. So we stop here and do not relay/override.
    //
    // Scenario: A & B are in a call. C calls A. A (busy) auto-rejects C's call
    // (status -> 'rejected') and the server tells C 'call_failed'. C's client then
    // runs endCall() and emits end_call(toUserId = A). Without this guard the
    // server would relay call_ended to A and drop the A<->B call.
    if (!callId.includes('group_call_')) {
      try {
        const existingCall = await storage.getCallByCallId(callId);
        if (existingCall && TERMINAL_CALL_STATUSES.includes(existingCall.status)) {
          console.log(`[Call] Ignoring end_call for ${callId} — already '${existingCall.status}'. Not relaying call_ended (prevents a busy-reject from ending an unrelated active call).`);
          return;
        }
      } catch (error) {
        console.error('[Call] Error checking existing call status in handleEndCall:', error);
      }
    }

    // Update call history status to ended — but ONLY for 1:1 calls. For group calls the whole call
    // must not be marked 'ended' when the first participant hangs up (the web client's normal group
    // hangup is end_call{isGroupCall}); the group branch below defers 'ended' until the room empties.
    if (!callId.includes('group_call_')) {
      await storage.updateCallStatus(callId, 'ended');
    }

    // Check if it's a group call
    if (callId.includes('group_call_')) {
      console.log(`[Group Call] Handling group call end for ${callId}`);

      // Try direct callId lookup first, fall back to conversationMap search
      let foundCallId = null;
      if (activeGroupCalls.has(callId) && activeGroupCalls.get(callId)!.has(ws.userId)) {
        foundCallId = callId;
      } else if (groupId && callConversationMap) {
        for (const [activeCallId, convId] of callConversationMap.entries()) {
          if (convId === groupId && activeGroupCalls.has(activeCallId) && activeGroupCalls.get(activeCallId)!.has(ws.userId)) {
            foundCallId = activeCallId;
            break;
          }
        }
      }

      if (foundCallId && leaveGroupCall) {
        // The web client hangs up a group call with end_call: same as leave_group_call
        await leaveGroupCall(ws.userId, foundCallId);
      } else if (foundCallId) {
        const callGroupId = callConversationMap?.get(foundCallId) ?? groupId ?? null;
        // Remove user from group call participants
        activeGroupCalls.get(foundCallId)!.delete(ws.userId);
        const remainingParticipants = activeGroupCalls.get(foundCallId)!.size;

        console.log(`[Group Call] User ${ws.userId} left call ${foundCallId}, ${remainingParticipants} participants remaining`);

        if (remainingParticipants === 0) {
          // No participants left, end the entire call
          activeGroupCalls.delete(foundCallId);
          callConversationMap?.delete(foundCallId);
          // Now that the room is empty, mark the call ended (deferred from the top of this handler).
          try { await storage.updateCallStatus(foundCallId, 'ended'); } catch (e) { console.error('[Group Call] Error marking ended:', e); }
          console.log(`[Group Call] Removed empty group call ${foundCallId}`);

          await notifyGroupMembers(callGroupId, {
            type: 'group_call_ended',
            payload: {
              callId: foundCallId,
              groupId: callGroupId,
              endedByUserId: ws.userId
            }
          });
          console.log(`[Group Call] Broadcasted group call end for ${foundCallId}`);
        } else {
          // Some participants still remain, just notify user left
          await notifyGroupMembers(callGroupId, {
            type: 'group_call_user_left',
            userId: ws.userId,
            roomId: callGroupId,
            callType: data.payload.callType || 'audio'
          });
          console.log(`[Group Call] Broadcasted user ${ws.userId} left group call ${foundCallId}`);
        }
      } else {
        console.log(`[Group Call] No active group call found for user ${ws.userId} in group ${groupId}`);
      }
    } else {
      // For individual calls, notify specific user (all connections, or their site)
      const delivery = await deliver(toUserId, { type: 'call_ended', payload: { callId } }, ws.userId);
      console.log(`[Call] Call ended notification to user ${toUserId}: ${delivery}`);
    }
  }

  async function handleWebRTCReady(ws: AuthenticatedWebSocket, data: any) {
    if (!ws.userId) return;

    const { callId, toUserId } = data.payload;
    console.log(`[WebRTC] User ${ws.userId} is ready for WebRTC on call ${callId}`);

    const delivery = await deliver(toUserId, { type: 'webrtc_ready', payload: { callId } }, ws.userId);
    console.log(`[WebRTC] Ready signal to user ${toUserId}: ${delivery}`);
  }

  // ─── Cross-site calls ───

  async function isCallBetween(callId: string, userA: number, userB: number): Promise<boolean> {
    const active = activeOneOnOneCalls?.get(callId);
    if (active) {
      return (active.caller === userA && active.callee === userB) || (active.caller === userB && active.callee === userA);
    }
    const record = await storage.getCallByCallId(callId);
    const participants: string[] = record?.participants ?? [];
    return participants.includes(String(userA)) && participants.includes(String(userB));
  }

  /**
   * A call message from a user of another site (`fromUserId` is their shadow id) for a local user.
   * Mirrors the call state the sender's site keeps (history, timeout guard, busy guard), then hands
   * the message to the user's sockets.
   */
  // The web caller sends its WebRTC offer (and ICE) right before the call invitation, and the
  // invitation first writes the call history, so across sites the offer reaches this site first.
  // It cannot be checked against a call that is not known yet, so it is held for a few seconds and
  // handed on once the invitation has created the call.
  const HELD_SIGNAL_TYPES = new Set(['webrtc_offer', 'webrtc_ice_candidate']);
  const HELD_SIGNAL_MS = 15000;
  const MAX_HELD_CALLS = 200;
  const MAX_HELD_PER_CALL = 100;
  const heldRemoteSignals = new Map<string, { toUserId: number; fromUserId: number; message: WebSocketMessage }[]>();

  function holdRemoteSignal(callId: string, toUserId: number, fromUserId: number, message: WebSocketMessage) {
    let held = heldRemoteSignals.get(callId);
    if (!held) {
      if (heldRemoteSignals.size >= MAX_HELD_CALLS) return;
      held = [];
      heldRemoteSignals.set(callId, held);
      setTimeout(() => heldRemoteSignals.delete(callId), HELD_SIGNAL_MS);
    }
    if (held.length < MAX_HELD_PER_CALL) held.push({ toUserId, fromUserId, message });
  }

  /** Hands on the signals held for a call, in the order they arrived, if they belong to this pair. */
  function releaseHeldSignals(callId: string, fromUserId: number, toUserId: number) {
    const held = heldRemoteSignals.get(callId);
    if (!held) return;
    heldRemoteSignals.delete(callId);
    for (const entry of held) {
      if (entry.fromUserId === fromUserId && entry.toUserId === toUserId) {
        sendToAllUserConnections(clients, toUserId, entry.message);
      }
    }
    console.log(`[Call] Delivered ${held.length} signal(s) that arrived before the invitation of call ${callId}`);
  }

  async function receiveRemoteSignal(toUserId: number, fromUserId: number, message: WebSocketMessage) {
    const { callId } = message.payload;

    if (message.type === 'incoming_call') {
      // A call id names one call: a peer must not be able to take over an existing one
      if (await storage.getCallByCallId(callId)) {
        console.warn(`[Call] Ignoring remote incoming_call ${callId}: call id already exists`);
        return;
      }
      activeOneOnOneCalls?.set(callId, { caller: fromUserId, callee: toUserId });
      await storage.addCallHistory({
        callId,
        callType: message.payload.callType,
        initiatorId: fromUserId,
        conversationId: message.payload.conversationId ?? null,
        participants: [fromUserId.toString(), toUserId.toString()],
        status: 'incoming',
        startTime: new Date(),
        endTime: null,
        duration: null
      });
      if (!sendToAllUserConnections(clients, toUserId, message)) {
        notificationService.notifyCall(toUserId, message.payload.fromUserName, message.payload.callType, callId, fromUserId)
          .catch(err => console.error('[Call] Error sending offline call push:', err));
      }
      // The invitation is out: the offer and ICE that came ahead of it follow
      releaseHeldSignals(callId, fromUserId, toUserId);
      return;
    }

    if (!(await isCallBetween(callId, fromUserId, toUserId))) {
      if (HELD_SIGNAL_TYPES.has(message.type)) {
        holdRemoteSignal(callId, toUserId, fromUserId, message);
        // The invitation may have been recorded while this was being checked
        const active = activeOneOnOneCalls?.get(callId);
        if (active && active.caller === fromUserId && active.callee === toUserId) {
          releaseHeldSignals(callId, fromUserId, toUserId);
        }
        return;
      }
      console.warn(`[Call] Dropping remote ${message.type} for call ${callId}: not a call between users ${fromUserId} and ${toUserId}`);
      return;
    }

    switch (message.type) {
      case 'call_accepted':
        markCallProcessed(callId);
        await storage.updateCallStatus(callId, 'accepted');
        break;

      case 'call_rejected':
      case 'call_failed': {
        markCallProcessed(callId);
        activeOneOnOneCalls?.delete(callId);
        const reason = message.payload.reason;
        await storage.updateCallStatus(callId, (reason === 'busy' || reason === 'declined') ? 'rejected' : 'missed');
        break;
      }

      case 'call_missed':
        markCallProcessed(callId);
        activeOneOnOneCalls?.delete(callId);
        await storage.updateCallStatus(callId, 'missed');
        break;

      case 'call_ended': {
        markCallProcessed(callId);
        activeOneOnOneCalls?.delete(callId);
        const existingCall = await storage.getCallByCallId(callId);
        if (existingCall && !TERMINAL_CALL_STATUSES.includes(existingCall.status)) {
          await storage.updateCallStatus(callId, 'ended');
        }
        break;
      }
    }

    sendToAllUserConnections(clients, toUserId, message);
  }

  /**
   * The link to another site went down. Calls still ringing with its users can no longer be
   * answered, so they fail now. Answered calls are left alone: their media goes TURN to TURN and
   * may still flow, and the apps end the call themselves when it stops.
   */
  async function failRingingCallsWith(remoteUserIds: ReadonlySet<number>) {
    for (const [callId, info] of Array.from(activeOneOnOneCalls?.entries() ?? [])) {
      const callerIsRemote = remoteUserIds.has(info.caller);
      if (!callerIsRemote && !remoteUserIds.has(info.callee)) continue;

      const existingCall = await storage.getCallByCallId(callId);
      if (existingCall && existingCall.status !== 'incoming') continue;

      markCallProcessed(callId);
      activeOneOnOneCalls?.delete(callId);
      await storage.updateCallStatus(callId, 'missed');

      const localUserId = callerIsRemote ? info.callee : info.caller;
      sendToAllUserConnections(clients, localUserId, {
        type: 'call_failed',
        payload: { callId, reason: 'site_unreachable', message: SITE_UNREACHABLE_MESSAGE }
      });
      console.log(`[Call] Ringing call ${callId} failed: site of the other party disconnected`);
    }
  }

  return {
    handleInitiateCall,
    handleAcceptCall,
    handleRejectCall,
    handleEndCall,
    handleWebRTCReady,
    receiveRemoteSignal,
    failRingingCallsWith
  };
}
