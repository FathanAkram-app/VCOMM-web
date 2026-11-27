import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { applySiteStatus, SITES_QUERY_KEY, type LinkStatus, type SitesOverview } from '@/lib/federation';

/**
 * Subscribes to the WebSocket messages CallContext re-broadcasts as 'websocket-message'.
 * `deps` must list everything `handler` reads from the component.
 */
function useWebSocketEvent(type: string, handler: (payload: any) => void, deps: unknown[]) {
  useEffect(() => {
    const listener = (event: Event) => {
      const message = (event as CustomEvent).detail;
      if (message?.type === type && message.payload) handler(message.payload);
    };
    window.addEventListener('websocket-message', listener);
    return () => window.removeEventListener('websocket-message', listener);
  }, [type, ...deps]);
}

/**
 * Link status from this server to every other site: a snapshot from the server, kept live by
 * `site_status` events. Refreshed after the WebSocket reconnects, since events sent while it
 * was down are lost.
 */
export function useSites() {
  const query = useQuery<SitesOverview>({
    queryKey: SITES_QUERY_KEY,
    staleTime: 30_000,
  });

  useWebSocketEvent('site_status', (payload) => {
    if (typeof payload.siteCode !== 'string') return;
    queryClient.setQueryData<SitesOverview>(SITES_QUERY_KEY, (previous) => applySiteStatus(previous, payload));
  }, []);

  useEffect(() => {
    const refresh = () => queryClient.invalidateQueries({ queryKey: SITES_QUERY_KEY });
    window.addEventListener('websocket-ready', refresh);
    return () => window.removeEventListener('websocket-ready', refresh);
  }, []);

  return query;
}

/** Link status of one site, or undefined for local personnel / unknown sites. */
export function useSiteStatus(siteCode: string | null | undefined): LinkStatus | undefined {
  const { data } = useSites();
  if (!siteCode) return undefined;
  return data?.peers.find((peer) => peer.siteCode === siteCode)?.status;
}

/** A user's online/offline status, starting from `initial` and following `user_status` events. */
export function useUserPresence(userId: number | undefined, initial: string | undefined): string | undefined {
  const [status, setStatus] = useState(initial);

  useEffect(() => {
    setStatus(initial);
  }, [userId, initial]);

  useWebSocketEvent('user_status', (payload) => {
    if (userId !== undefined && payload.userId === userId) setStatus(payload.status);
  }, [userId]);

  // Sent after every reconnect: user_status events missed while the link was down are lost
  useWebSocketEvent('presence_snapshot', (payload) => {
    if (userId === undefined || !Array.isArray(payload.online)) return;
    setStatus(payload.online.map(Number).includes(userId) ? 'online' : 'offline');
  }, [userId]);

  return status;
}
