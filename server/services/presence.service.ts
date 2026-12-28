import { WebSocket } from 'ws';
import { inArray } from 'drizzle-orm';
import { users } from '@shared/schema';
import { db } from '../db';
import type { ClientsMap } from '../websocket/utils/types';

const TOUCH_INTERVAL = 30_000;

/**
 * Who is using VComm right now. "Online" means at least one open WebSocket (the users.status
 * column is not reliable: it stays "online" after the app is closed). users.last_seen_at is
 * refreshed while connected, so it survives a server restart.
 */
class PresenceService {
  private clients: ClientsMap | null = null;
  private timer?: NodeJS.Timeout;

  initialize(clients: ClientsMap) {
    this.clients = clients;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => void this.touch(this.onlineIds()), TOUCH_INTERVAL);
    this.timer.unref?.();
  }

  isOnline(userId: number): boolean {
    for (const socket of Array.from(this.clients?.get(userId)?.values() ?? [])) {
      if (socket.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  onlineIds(): number[] {
    return Array.from(this.clients?.keys() ?? []).filter((id) => this.isOnline(id));
  }

  async touch(userIds: number[]): Promise<void> {
    if (userIds.length === 0) return;
    try {
      await db.update(users).set({ lastSeenAt: new Date() }).where(inArray(users.id, userIds));
    } catch (error) {
      console.error('[Presence] Failed to update last seen:', error);
    }
  }

  /** Sends to every open connection of a user; false when the user has none. */
  send(userId: number, message: unknown): boolean {
    let sent = false;
    const text = JSON.stringify(message);
    this.clients?.get(userId)?.forEach((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(text);
      sent = true;
    });
    return sent;
  }

  /** Ends every connection of a user (account disabled or deleted, password changed). */
  disconnect(userId: number, message: string, reason = 'account_disabled'): void {
    this.send(userId, { type: 'session_terminated', payload: { reason, message } });
    this.clients?.get(userId)?.forEach((socket) => socket.close());
  }
}

export const presenceService = new PresenceService();
