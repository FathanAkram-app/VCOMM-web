import { EventEmitter } from 'events';
import type { FederationConfig, PeerConfig } from './config';
import { ClockOffsetTracker } from './clock';
import { networkSim } from './network-sim';
import { signedHeaders } from './signing';
import { FEDERATION_API_PREFIX, type HelloResponse, type LinkStatus } from './types';

export interface PeerState {
  siteCode: string;
  siteName: string;
  status: LinkStatus;
  lastSeenAt: Date | null;
  lastError: string | null;
  /** The peer's clock minus ours, in ms (positive = the peer is ahead); null before the first heartbeat. */
  clockOffsetMs: number | null;
}

export class FederationRequestError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = 'FederationRequestError';
  }
}

interface PeerRuntime {
  config: PeerConfig;
  status: LinkStatus;
  consecutiveFailures: number;
  lastSeenAt: Date | null;
  lastError: string | null;
  heartbeatInFlight: boolean;
  clock: ClockOffsetTracker;
}

/**
 * One link per peer site, each judged on its own: a problem between site 1 and site 2 never
 * affects site 1 and site 3. A link is
 *   connected     – the last heartbeat succeeded
 *   connecting    – heartbeats are failing but still within the tolerance window (or not yet tried)
 *   disconnected  – `failuresBeforeDisconnect` heartbeats in a row failed
 * The tolerance window keeps a briefly flapping satellite link from bouncing every personnel
 * entry between online and offline.
 *
 * Emits:
 *   'status'    (siteCode, status, previous)  whenever a link changes state
 *   'heartbeat' (siteCode, hello)            after every successful heartbeat
 */
export class PeerLinks extends EventEmitter {
  private readonly peers = new Map<string, PeerRuntime>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly config: FederationConfig) {
    super();
    for (const peer of config.peers) this.peers.set(peer.siteCode, PeerLinks.runtimeFor(peer));
  }

  private static runtimeFor(config: PeerConfig): PeerRuntime {
    return { config, status: 'connecting', consecutiveFailures: 0, lastSeenAt: null, lastError: null, heartbeatInFlight: false, clock: new ClockOffsetTracker() };
  }

  /** Runs even with no peers yet: peers can be paired while the server is running. */
  start(): void {
    if (this.timer) return;
    this.heartbeatAll();
    this.timer = setInterval(() => this.heartbeatAll(), this.config.heartbeatIntervalMs);
  }

  /** Adds (or replaces) a peer at runtime and checks its link right away. */
  addPeer(config: PeerConfig): void {
    const previous = this.peers.get(config.siteCode);
    const runtime = PeerLinks.runtimeFor(config);
    this.peers.set(config.siteCode, runtime);
    if (previous && previous.status !== runtime.status) {
      this.emit('status', config.siteCode, runtime.status, previous.status);
    }
    if (this.timer) void this.heartbeat(runtime);
  }

  /** Forgets a peer. Emits a last 'disconnected' status so its personnel stop showing as online. */
  removePeer(siteCode: string): boolean {
    const peer = this.peers.get(siteCode);
    if (!peer) return false;
    if (peer.status !== 'disconnected') this.emit('status', siteCode, 'disconnected', peer.status);
    this.peers.delete(siteCode);
    return true;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  has(siteCode: string): boolean {
    return this.peers.has(siteCode);
  }

  getSecret(siteCode: string): string | undefined {
    return this.peers.get(siteCode)?.config.secret;
  }

  getStatus(siteCode: string): LinkStatus | undefined {
    return this.peers.get(siteCode)?.status;
  }

  isConnected(siteCode: string): boolean {
    return this.peers.get(siteCode)?.status === 'connected';
  }

  list(): PeerState[] {
    return Array.from(this.peers.values()).map((peer) => ({
      siteCode: peer.config.siteCode,
      siteName: peer.config.siteName,
      status: peer.status,
      lastSeenAt: peer.lastSeenAt,
      lastError: peer.lastError,
      clockOffsetMs: peer.clock.offsetMs,
    }));
  }

  /** Clock difference to a direct peer (see clock.ts), or null when unknown. */
  clockOffsetMs(siteCode: string): number | null {
    return this.peers.get(siteCode)?.clock.offsetMs ?? null;
  }

  connectedSites(): string[] {
    return Array.from(this.peers.values())
      .filter((peer) => peer.status === 'connected')
      .map((peer) => peer.config.siteCode);
  }

  /** Signed request to a peer. Throws FederationRequestError on network errors and non-2xx replies. */
  async request<T>(siteCode: string, method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const response = await this.send(siteCode, method, path, body, timeoutMs);
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Like request(), but hands back the raw response (used to stream files). */
  async send(
    siteCode: string,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs: number = this.config.requestTimeoutMs,
  ): Promise<Response> {
    const peer = this.peers.get(siteCode);
    if (!peer) throw new FederationRequestError(`Unknown peer site ${siteCode}`);

    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers: Record<string, string> = {
      ...signedHeaders(peer.config.secret, { from: this.config.siteCode, to: siteCode, method, path, body: payload }),
    };
    if (payload) headers['content-type'] = 'application/json';

    let response: Response;
    try {
      // Development only (no-op unless FEDERATION_NETWORK_SIM_FILE is set): a bad link
      if (networkSim.enabled && (await networkSim.pass()) === 'lost') {
        throw new Error('simulated network loss');
      }
      response = await fetch(`${peer.config.baseUrl}${path}`, {
        method,
        headers,
        body: payload || undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new FederationRequestError(`${siteCode} unreachable: ${(error as Error).message}`);
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new FederationRequestError(`${siteCode} replied ${response.status}: ${detail.slice(0, 200)}`, response.status);
    }
    return response;
  }

  private heartbeatAll(): void {
    for (const peer of Array.from(this.peers.values())) {
      void this.heartbeat(peer);
    }
  }

  private async heartbeat(peer: PeerRuntime): Promise<void> {
    if (peer.heartbeatInFlight) return;
    peer.heartbeatInFlight = true;
    const siteCode = peer.config.siteCode;

    try {
      const sentAt = Date.now();
      const hello = await this.request<HelloResponse>(siteCode, 'GET', `${FEDERATION_API_PREFIX}/hello`);
      const receivedAt = Date.now();
      if (hello?.siteCode !== siteCode) {
        throw new FederationRequestError(`expected site ${siteCode} but ${peer.config.baseUrl} is ${hello?.siteCode}`);
      }
      peer.clock.add(sentAt, receivedAt, hello.serverTime);
      peer.consecutiveFailures = 0;
      peer.lastSeenAt = new Date();
      peer.lastError = null;
      this.setStatus(peer, 'connected');
      if (this.peers.get(siteCode) === peer) this.emit('heartbeat', siteCode, hello);
    } catch (error) {
      peer.consecutiveFailures += 1;
      peer.lastError = (error as Error).message;
      const next: LinkStatus = peer.consecutiveFailures >= this.config.failuresBeforeDisconnect ? 'disconnected' : 'connecting';
      // Once disconnected, stay there until a heartbeat succeeds (don't flip back to "connecting")
      if (peer.status !== 'disconnected') this.setStatus(peer, next);
      if (peer.consecutiveFailures === 1 || next === 'disconnected') {
        console.warn(`[Federation] Heartbeat to ${siteCode} failed (${peer.consecutiveFailures}x): ${peer.lastError}`);
      }
    } finally {
      peer.heartbeatInFlight = false;
    }
  }

  private setStatus(peer: PeerRuntime, status: LinkStatus): void {
    // A heartbeat that finishes after its peer was removed or re-paired must not report anything
    if (peer.status === status || this.peers.get(peer.config.siteCode) !== peer) return;
    const previous = peer.status;
    peer.status = status;
    console.log(`[Federation] Link ${this.config.siteCode} ↔ ${peer.config.siteCode}: ${previous} → ${status}`);
    this.emit('status', peer.config.siteCode, status, previous);
  }
}
