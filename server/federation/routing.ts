import type { RouteEntry } from './types';

/**
 * Routes to sites this server is not paired with directly, learned from its peers.
 *
 * Every heartbeat answer (hello) lists the sites the answering peer can reach, with the number of
 * hops (1 = its own direct peer). A site reachable only through peers is reached through the peer
 * with the fewest hops. Like a distance-vector protocol:
 *   - only peers whose link is connected count, so a route disappears with the link it uses;
 *   - a peer is never told about routes that go through itself (split horizon), which prevents
 *     two sites from routing through each other;
 *   - routes longer than MAX_HOPS are dropped, which ends longer loops.
 */

export const MAX_HOPS = 4;

export interface Route {
  /** Direct peer the traffic goes to next. */
  via: string;
  hops: number;
  siteName: string;
  directoryVersion: string | null;
}

export class RoutingTable {
  /** What each direct peer last said it can reach. */
  private readonly advertised = new Map<string, RouteEntry[]>();
  private routes = new Map<string, Route>();

  constructor(private readonly selfCode: string) { }

  setAdvertised(peer: string, entries: RouteEntry[] | undefined): void {
    this.advertised.set(peer, (entries ?? []).filter((entry) => entry.siteCode !== this.selfCode && entry.siteCode !== peer));
  }

  forget(peer: string): void {
    this.advertised.delete(peer);
  }

  /**
   * Recompute every route. `isConnectedPeer` says whether the direct link to a peer is up;
   * sites with an up direct link get no route (the link is used instead).
   */
  recompute(isConnectedPeer: (site: string) => boolean): Map<string, Route> {
    const next = new Map<string, Route>();
    for (const [peer, entries] of Array.from(this.advertised.entries())) {
      if (!isConnectedPeer(peer)) continue;
      for (const entry of entries) {
        const hops = entry.hops + 1;
        if (hops > MAX_HOPS || isConnectedPeer(entry.siteCode)) continue;
        const current = next.get(entry.siteCode);
        const better = !current || hops < current.hops || (hops === current.hops && peer < current.via);
        if (better) {
          next.set(entry.siteCode, { via: peer, hops, siteName: entry.siteName, directoryVersion: entry.directoryVersion ?? null });
        }
      }
    }
    this.routes = next;
    return next;
  }

  get(site: string): Route | undefined {
    return this.routes.get(site);
  }

  all(): Map<string, Route> {
    return this.routes;
  }

  /** Routes to tell `peer` about: everything reachable here, except what goes through `peer`. */
  advertiseTo(peer: string, directPeers: RouteEntry[]): RouteEntry[] {
    const entries = directPeers.filter((entry) => entry.siteCode !== peer);
    for (const [siteCode, route] of Array.from(this.routes.entries())) {
      if (route.via === peer || siteCode === peer) continue;
      entries.push({ siteCode, siteName: route.siteName, hops: route.hops, directoryVersion: route.directoryVersion });
    }
    return entries;
  }
}
