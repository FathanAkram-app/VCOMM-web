import type { DeliveryStatus } from '@shared/schema';

/**
 * Site-to-site federation as the web client sees it. Only the server checks the links to other
 * sites; the client shows what its own server reports (GET /api/federation/sites plus live
 * `site_status`, `user_status` and `message_status` WebSocket events). Mirrors the mobile app.
 */

export type LinkStatus = 'connected' | 'connecting' | 'disconnected';

export interface PeerSite {
  siteCode: string;
  siteName: string;
  /** How the site is reached overall: directly, or through another site (`via`). */
  status: LinkStatus;
  /** The site in between when this one is reached through another site. */
  via?: string | null;
  /** Status of the direct link; null when this server is not paired with the site. */
  linkStatus?: LinkStatus | null;
  lastSeenAt: string | null;
  /** The site's clock minus this server's, in ms (positive = ahead); null when unknown. */
  clockOffsetMs?: number | null;
  pendingEvents?: number;
}

export interface SitesOverview {
  enabled: boolean;
  self: { siteCode: string; siteName: string } | null;
  peers: PeerSite[];
}

export const SITES_QUERY_KEY = ['/api/federation/sites'] as const;

export const LINK_STATUS_COLORS: Record<LinkStatus, string> = {
  connected: '#4ade80',
  connecting: '#f2c94c',
  disconnected: '#d97070',
};

export const LINK_STATUS_LABELS: Record<LinkStatus, string> = {
  connected: 'TERHUBUNG',
  connecting: 'MENYAMBUNG',
  disconnected: 'TERPUTUS',
};

/** Applies a live `site_status` event to the cached overview. */
export function applySiteStatus(
  overview: SitesOverview | undefined,
  update: Pick<PeerSite, 'siteCode' | 'status'> & Partial<PeerSite>,
): SitesOverview | undefined {
  if (!overview) return overview;
  const exists = overview.peers.some((peer) => peer.siteCode === update.siteCode);
  return {
    ...overview,
    peers: exists
      ? overview.peers.map((peer) => (peer.siteCode === update.siteCode ? { ...peer, ...update } : peer))
      : [...overview.peers, { siteName: update.siteCode, lastSeenAt: null, ...update }],
  };
}

export type PresenceStatus = 'online' | 'offline' | 'connecting' | 'site_unreachable';

/**
 * What the chat header shows for a personnel. A personnel from another site is only "online"
 * while the link to that site is up; otherwise the site itself is the problem, not the person.
 */
export function resolvePresence(
  userStatus: string | undefined,
  homeSite: string | null | undefined,
  siteStatus: LinkStatus | undefined,
): PresenceStatus {
  if (homeSite) {
    if (siteStatus === 'connecting') return 'connecting';
    if (siteStatus !== 'connected') return 'site_unreachable';
  }
  return userStatus === 'online' ? 'online' : 'offline';
}

/** `homeSite` is always set for the two site states (see resolvePresence). */
export function presenceLabel(presence: PresenceStatus, homeSite?: string | null): string {
  switch (presence) {
    case 'online':
      return 'Online';
    case 'connecting':
      return `Menyambung ke site ${homeSite}`;
    case 'site_unreachable':
      return `Site ${homeSite} tidak terhubung`;
    default:
      return 'Offline';
  }
}

export type MessageStatus = 'pending' | 'sent' | 'delivered' | 'read';

/** Status of the user's own message, same rules as the mobile app. */
export function getMessageStatus(message: { isRead?: boolean; deliveryStatus?: DeliveryStatus | string | null }): MessageStatus {
  if (message.isRead) return 'read';
  if (message.deliveryStatus === 'pending') return 'pending';
  return message.deliveryStatus === 'delivered' ? 'delivered' : 'sent';
}

const DELIVERY_ORDER = ['pending', 'sent', 'delivered'];

/** The further of two delivery statuses: a status update never moves a message backwards. */
export function laterDeliveryStatus(current: string | null | undefined, next: string): string {
  return DELIVERY_ORDER.indexOf(next) > DELIVERY_ORDER.indexOf(current ?? '') ? next : (current ?? next);
}

export const MESSAGE_STATUS_LABELS: Record<MessageStatus, string> = {
  pending: 'Menunggu site tujuan terhubung',
  sent: 'Terkirim ke server tujuan',
  delivered: 'Diterima perangkat penerima',
  read: 'Dibaca',
};
