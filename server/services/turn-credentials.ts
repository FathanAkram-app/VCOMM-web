import crypto from 'crypto';

/**
 * ICE servers for this site's clients: STUN and TURN both on the site's own coturn, so calls work
 * without internet. Every site hands out its own; a cross-site call relays TURN to TURN.
 *
 * TURN credentials are short-lived (coturn "TURN REST API", `use-auth-secret`): the username is
 * `<expiry unix time>:<userId>` and the password is base64(HMAC-SHA1(TURN_SECRET, username)).
 * coturn checks them with the same secret, so no TURN accounts are kept anywhere.
 *
 *   TURN_SECRET        shared with coturn's static-auth-secret (without it only STUN is offered)
 *   TURN_PUBLIC_HOST   address clients use for coturn (default: the host they reached this server on)
 *   TURN_PORT          default 3478
 *   TURN_CREDENTIAL_TTL_SECONDS  default 43200 (12 hours)
 */
export interface IceServersResponse {
  iceServers: { urls: string[]; username?: string; credential?: string }[];
  /** When the TURN credential stops working (epoch ms); clients fetch again before that. */
  expiresAt: number;
}

const DEFAULT_TTL_SECONDS = 12 * 60 * 60;
let warnedNoSecret = false;

function ttlSeconds(): number {
  const value = Number(process.env.TURN_CREDENTIAL_TTL_SECONDS);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_TTL_SECONDS;
}

/** Hostname for a URL: IPv6 literals need brackets. */
function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function turnCredential(secret: string, userId: number, expiresAtSeconds: number) {
  const username = `${expiresAtSeconds}:${userId}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

export function iceServersFor(requestHost: string, userId: number): IceServersResponse {
  const host = urlHost(process.env.TURN_PUBLIC_HOST || requestHost);
  const port = process.env.TURN_PORT || '3478';
  const ttl = ttlSeconds();
  const expiresAtSeconds = Math.floor(Date.now() / 1000) + ttl;

  const iceServers: IceServersResponse['iceServers'] = [{ urls: [`stun:${host}:${port}`] }];

  const secret = process.env.TURN_SECRET;
  if (secret) {
    iceServers.push({
      urls: [`turn:${host}:${port}?transport=udp`, `turn:${host}:${port}?transport=tcp`],
      ...turnCredential(secret, userId, expiresAtSeconds),
    });
  } else if (!warnedNoSecret) {
    warnedNoSecret = true;
    console.warn('[TURN] TURN_SECRET is not set: clients get STUN only, calls across NAT or sites may have no audio');
  }

  return { iceServers, expiresAt: expiresAtSeconds * 1000 };
}
