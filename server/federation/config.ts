import fs from 'fs';
import path from 'path';
import { z } from 'zod';

/**
 * Site-to-site federation settings.
 *
 * Every VCOMM server is one site. There is no central server: each site lists the peers it talks
 * to directly, and each pair of sites shares one secret used to sign requests in both directions.
 *
 *   FEDERATION_ENABLED=true
 *   FEDERATION_SITE_CODE=SITE1            (unique per site, A-Z 0-9 _ -)
 *   FEDERATION_SITE_NAME=Site 1
 *   FEDERATION_PEERS_FILE=./federation-peers.json   (or FEDERATION_PEERS='[...]' inline JSON)
 *   FEDERATION_PUBLIC_URL=http://10.0.1.5:5000      (this server as other sites reach it; for pairing)
 *   FEDERATION_REGISTRY_URL=http://blm.id:3003/api/v1   (optional: list of sites from the master IP registry)
 *
 * Peers come from the file above and from pairing in the admin page (table federation_peers).
 *
 * Peers file: [{ "siteCode": "SITE2", "siteName": "Site 2",
 *                "baseUrl": "http://172.27.100.72:5000", "secret": "<same value on both sites>" }]
 */

export const SITE_CODE_PATTERN = /^[A-Z0-9_-]{1,32}$/;

export const peerSchema = z.object({
  siteCode: z.string().regex(SITE_CODE_PATTERN, 'siteCode must be 1-32 chars of A-Z, 0-9, _ or -'),
  siteName: z.string().min(1).max(100),
  baseUrl: z.string().url().transform((url) => url.replace(/\/+$/, '')),
  secret: z.string().min(32, 'secret must be at least 32 characters'),
});

export type PeerConfig = z.infer<typeof peerSchema>;

export interface FederationConfig {
  enabled: boolean;
  siteCode: string;
  siteName: string;
  /** How other sites reach this server (FEDERATION_PUBLIC_URL); sent to a peer when pairing. */
  publicUrl: string | null;
  peers: PeerConfig[];
  /** Interval between heartbeats to each peer. */
  heartbeatIntervalMs: number;
  /** Consecutive failed heartbeats before a link goes from "connecting" to "disconnected". */
  failuresBeforeDisconnect: number;
  /** Timeout for a single request to a peer. */
  requestTimeoutMs: number;
  /** Maximum accepted clock difference between sites when verifying signatures. */
  maxClockSkewMs: number;
  /** How often the user directory is re-pulled from a connected peer. */
  directorySyncIntervalMs: number;
  /** Events sent to a peer per request when draining the outbox. */
  outboxBatchSize: number;
  /**
   * Master IP registry (e.g. http://blm.id:3003/api/v1): the list of sites shown in Admin ->
   * Federasi, to test and connect with a pairing code. Null = not used.
   */
  registryUrl: string | null;
  /** App key of VCOMM in the registry (GET <registryUrl>/apps/<app>). */
  registryApp: string;
  /**
   * Sites reached only through another site are introduced and connect directly, so they keep
   * talking when the site in between goes down (server/federation/introduction.ts).
   */
  autoIntroduce: boolean;
  registrySyncIntervalMs: number;
}

function readPositiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function readPeers(): PeerConfig[] {
  const inline = process.env.FEDERATION_PEERS;
  const file = path.resolve(process.env.FEDERATION_PEERS_FILE || 'federation-peers.json');

  let raw: unknown;
  if (inline) {
    raw = JSON.parse(inline);
  } else if (fs.existsSync(file)) {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } else {
    return [];
  }
  return z.array(peerSchema).parse(raw);
}

export function loadFederationConfig(): FederationConfig {
  const enabled = process.env.FEDERATION_ENABLED === 'true';
  const siteCode = (process.env.FEDERATION_SITE_CODE || '').trim().toUpperCase();
  const siteName = (process.env.FEDERATION_SITE_NAME || siteCode).trim();

  const config: FederationConfig = {
    enabled,
    siteCode,
    siteName,
    publicUrl: (process.env.FEDERATION_PUBLIC_URL || '').trim().replace(/\/+$/, '') || null,
    peers: [],
    heartbeatIntervalMs: readPositiveInt('FEDERATION_HEARTBEAT_MS', 15_000),
    failuresBeforeDisconnect: readPositiveInt('FEDERATION_FAILURES_BEFORE_DISCONNECT', 3),
    requestTimeoutMs: readPositiveInt('FEDERATION_REQUEST_TIMEOUT_MS', 5_000),
    maxClockSkewMs: readPositiveInt('FEDERATION_MAX_CLOCK_SKEW_MS', 5 * 60_000),
    directorySyncIntervalMs: readPositiveInt('FEDERATION_DIRECTORY_SYNC_MS', 5 * 60_000),
    outboxBatchSize: readPositiveInt('FEDERATION_OUTBOX_BATCH', 50),
    registryUrl: (process.env.FEDERATION_REGISTRY_URL || '').trim() || null,
    registryApp: (process.env.FEDERATION_REGISTRY_APP || 'chat').trim(),
    registrySyncIntervalMs: readPositiveInt('FEDERATION_REGISTRY_SYNC_MS', 5 * 60_000),
    autoIntroduce: process.env.FEDERATION_AUTO_INTRODUCE !== 'false',
  };

  if (!enabled) return config;

  if (!SITE_CODE_PATTERN.test(siteCode)) {
    throw new Error('FEDERATION_SITE_CODE must be set (1-32 chars of A-Z, 0-9, _ or -) when FEDERATION_ENABLED=true');
  }

  config.peers = readPeers();
  const seen = new Set<string>();
  for (const peer of config.peers) {
    if (peer.siteCode === siteCode) throw new Error(`Federation peer list contains this site (${siteCode})`);
    if (seen.has(peer.siteCode)) throw new Error(`Federation peer ${peer.siteCode} is listed twice`);
    seen.add(peer.siteCode);
  }
  return config;
}
