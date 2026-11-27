/**
 * WebRTC Configuration
 * Shared configuration for all WebRTC connections in the Web Client
 *
 * STUN and TURN come from this site's own server (GET /api/webrtc/ice-servers): its coturn, with
 * a short-lived TURN credential. No public STUN (sites have no internet) and no fixed password.
 * Peer connections are built synchronously, so the list is loaded ahead (loadIceServers) and
 * kept fresh; until it arrives, STUN on this server is used.
 */

let cachedIceServers: RTCIceServer[] | null = null;
let cachedExpiresAt = 0;
let loading: Promise<void> | null = null;
// Fetch again this long before the TURN credential expires
const REFRESH_MARGIN_MS = 10 * 60 * 1000;

function fallbackIceServers(): RTCIceServer[] {
  const host = typeof window !== 'undefined' && window.location.hostname ? window.location.hostname : 'chat.id';
  return [{ urls: `stun:${host}:3478` }];
}

/** Loads (or refreshes) the ICE servers for this user. Safe to call often. */
export function loadIceServers(): Promise<void> {
  if (cachedIceServers && cachedExpiresAt - REFRESH_MARGIN_MS > Date.now()) return Promise.resolve();
  if (loading) return loading;
  loading = (async () => {
    try {
      const res = await fetch('/api/webrtc/ice-servers', { credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
        cachedIceServers = data.iceServers;
        cachedExpiresAt = Number(data.expiresAt) || 0;
      }
    } catch (error) {
      console.warn('[WebRTC] Could not load ICE servers, using STUN on this server:', error);
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/** Forget the ICE servers (logout). */
export function clearIceServers(): void {
  cachedIceServers = null;
  cachedExpiresAt = 0;
}

/** ICE configuration for a new RTCPeerConnection. */
export const getIceServerConfig = (): RTCConfiguration => {
  // Refresh in the background when the credential is about to expire
  if (!cachedIceServers || cachedExpiresAt - REFRESH_MARGIN_MS <= Date.now()) void loadIceServers();

  return {
    iceServers: cachedIceServers ?? fallbackIceServers(),
    iceTransportPolicy: 'all',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require'
  };
};
