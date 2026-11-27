import type { DeliveryStatus, Message, WebSocketMessage } from '@shared/schema';
import type { FederationStorage } from '../federation/federation.storage';

/**
 * Message status as the sender sees it:
 *   pending   – waiting for a remote site to accept it (link down or not yet flushed)
 *   sent      – stored on every site involved, recipient not connected yet
 *   delivered – a recipient's device is connected and received it
 *   read      – isRead flag (set when a recipient opens the conversation)
 *
 * Clients get `message_status` events: { conversationId, messageIds, deliveryStatus?, isRead? }.
 */

export interface StatusNotifier {
  sendToUser(userId: number, message: WebSocketMessage): boolean;
  isUserConnected(userId: number): boolean;
}

/** Implemented by the federation service; absent when federation is disabled. */
export interface RemoteStatusPublisher {
  publishDelivered(originSite: string, globalIds: string[]): Promise<void>;
  publishRead(conversationId: number, readerId: number): Promise<void>;
}

export class MessageStatusService {
  private remote: RemoteStatusPublisher | null = null;

  constructor(
    private readonly store: FederationStorage,
    private readonly notifier: StatusNotifier,
  ) { }

  setRemotePublisher(remote: RemoteStatusPublisher): void {
    this.remote = remote;
  }

  /**
   * Status of a message written on this site, right after it was stored and before it is
   * broadcast. `pendingRemote` = it still has to reach at least one other site.
   */
  async statusAfterCreate(message: Message, memberIds: number[], pendingRemote: boolean): Promise<DeliveryStatus> {
    if (pendingRemote) return 'pending';

    const reached = memberIds.some((id) => id !== message.senderId && this.notifier.isUserConnected(id));
    if (!reached) return 'sent';

    await this.store.advanceDeliveryStatus([message.id], 'delivered');
    return 'delivered';
  }

  /** A local user connected: everything waiting for them is now delivered. */
  async onUserConnected(userId: number): Promise<void> {
    const rows = await this.store.markDeliveredForRecipient(userId);
    if (rows.length === 0) return;

    const remoteByOrigin = new Map<string, string[]>();
    const localBySender = new Map<string, { senderId: number; conversationId: number; ids: number[] }>();

    for (const row of rows) {
      if (row.originSite) {
        // Written on another site: tell that site, it owns the sender's view of the status
        const list = remoteByOrigin.get(row.originSite) ?? [];
        list.push(row.globalId);
        remoteByOrigin.set(row.originSite, list);
      } else if (row.conversationId) {
        const key = `${row.senderId}:${row.conversationId}`;
        const entry = localBySender.get(key) ?? { senderId: row.senderId, conversationId: row.conversationId, ids: [] };
        entry.ids.push(row.id);
        localBySender.set(key, entry);
      }
    }

    for (const { senderId, conversationId, ids } of Array.from(localBySender.values())) {
      this.notify(senderId, conversationId, ids, { deliveryStatus: 'delivered' });
    }
    if (this.remote) {
      for (const [originSite, globalIds] of Array.from(remoteByOrigin.entries())) {
        await this.remote.publishDelivered(originSite, globalIds);
      }
    }
  }

  /** A remote site accepted messages written here (`delivered` = its recipient was connected). */
  async onRemoteAccepted(messages: Message[], delivered: boolean): Promise<void> {
    const changed = await this.store.advanceDeliveryStatus(messages.map((m) => m.id), delivered ? 'delivered' : 'sent');
    this.notifyChanged(messages, changed, delivered ? 'delivered' : 'sent');
  }

  /** A remote site reports that its recipients got messages written here. */
  async onRemoteDelivered(messages: Message[]): Promise<void> {
    const changed = await this.store.advanceDeliveryStatus(messages.map((m) => m.id), 'delivered');
    this.notifyChanged(messages, changed, 'delivered');
  }

  /** A local user opened a conversation. */
  async markConversationRead(conversationId: number, readerId: number): Promise<void> {
    await this.applyRead(conversationId, readerId);
    await this.remote?.publishRead(conversationId, readerId);
  }

  /** A user on another site opened the conversation. */
  async applyRead(conversationId: number, readerId: number): Promise<void> {
    const rows = await this.store.markConversationRead(conversationId, readerId);

    const idsBySender = new Map<number, number[]>();
    for (const row of rows) {
      const list = idsBySender.get(row.senderId) ?? [];
      list.push(row.id);
      idsBySender.set(row.senderId, list);
    }
    for (const [senderId, ids] of Array.from(idsBySender.entries())) {
      this.notify(senderId, conversationId, ids, { isRead: true });
    }
  }

  private notifyChanged(messages: Message[], changedIds: number[], deliveryStatus: DeliveryStatus): void {
    const changed = new Set(changedIds);
    for (const message of messages) {
      if (changed.has(message.id) && message.conversationId) {
        this.notify(message.senderId, message.conversationId, [message.id], { deliveryStatus });
      }
    }
  }

  private notify(
    senderId: number,
    conversationId: number,
    messageIds: number[],
    patch: { deliveryStatus?: DeliveryStatus; isRead?: boolean },
  ): void {
    this.notifier.sendToUser(senderId, { type: 'message_status', payload: { conversationId, messageIds, ...patch } });
  }
}
