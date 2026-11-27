import crypto from 'crypto';
import { z } from 'zod';
import { peerSchema, SITE_CODE_PATTERN } from './config';
import type { FederationService } from './federation.service';
import { FEDERATION_API_PREFIX } from './types';

/**
 * Pairing two sites, "like Termius": the admin of site B creates a one-time code, the admin of
 * site A enters B's address and that code, and both servers end up sharing a secret.
 *
 *   A → B  GET  /federation/v1/pair/info   who are you? (site code, clock)
 *   A → B  POST /federation/v1/pair        A's public key + proof that A knows the code
 *   B → A  (response)                      B's public key + proof that B knows the code
 *
 * Asking first (the usual way from the list of sites): A's admin presses "Minta hubungan",
 *   A → B  POST /federation/v1/pair/request      "site A wants to connect" (B's admins are notified)
 *   A → B  GET  /federation/v1/pair/request/:id  pending / approved / declined / expired / paired
 * B's admin approves; B shows a 5-character code that works only for site A, B's admin tells it
 * to A's admin (phone, radio), and A pairs with it as above.
 *
 * The code itself never travels: each side proves it knows the code with an HMAC over the
 * exchange. The shared secret is derived on each side from an X25519 key agreement, so it never
 * travels either; someone who only watches the traffic cannot compute it.
 */

export const PAIRING_PROTOCOL = 'vcomm-pair-v1';
export const PAIRING_CODE_TTL_MS = 10 * 60_000;
export const PAIR_INFO_PATH = `${FEDERATION_API_PREFIX}/pair/info`;
export const PAIR_PATH = `${FEDERATION_API_PREFIX}/pair`;
export const UNPAIR_PATH = `${FEDERATION_API_PREFIX}/unpair`;
export const PAIR_REQUEST_PATH = `${FEDERATION_API_PREFIX}/pair/request`;

/** A request to connect stays open this long; so does the code given for it. */
export const PAIR_REQUEST_TTL_MS = 10 * 60_000;
/** Code given for a request: short enough to say over the radio, and it only works for that site. */
const REQUEST_CODE_LENGTH = 5;
/** Wrong codes typed for one request before its code stops working (the admin can approve again). */
const MAX_REQUEST_CODE_TRIES = 5;
/** Requests one address may send in a window, and requests waiting at once. */
const MAX_REQUESTS_PER_ADDRESS = 10;
const MAX_OPEN_REQUESTS = 30;

/** 32 symbols without look-alikes (no I, O, 0, 1): 16 symbols = 80 bits. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 16;

/** Wrong codes accepted per remote address in a window, so codes cannot be guessed online. */
const MAX_FAILED_ATTEMPTS = 10;
const ATTEMPT_WINDOW_MS = 10 * 60_000;

export type PairingFailure =
  | 'not_configured'
  | 'invalid_url'
  | 'unreachable'
  | 'wrong_server'
  | 'same_site'
  | 'already_paired'
  | 'clock_skew'
  | 'bad_code'
  | 'rate_limited'
  | 'invalid_request'
  | 'request_not_found';

export const PAIRING_MESSAGES: Record<PairingFailure, string> = {
  not_configured: 'Federasi belum aktif di server ini, atau FEDERATION_PUBLIC_URL belum diisi.',
  invalid_url: 'Alamat server tidak valid. Contoh: http://10.0.1.5:5000',
  unreachable: 'Server tidak terjangkau. Periksa alamat dan jaringan antar site.',
  wrong_server: 'Bukan server yang dimaksud: alamat itu bukan server VCOMM atau tidak bisa membuktikan kodenya.',
  same_site: 'Alamat itu adalah server ini sendiri.',
  already_paired: 'Site ini sudah terhubung lewat file konfigurasi; lepas dari konfigurasi dulu.',
  clock_skew: 'Jam kedua server tidak sinkron (selisih lebih dari 5 menit). Perbaiki NTP.',
  bad_code: 'Kode pairing salah, sudah dipakai, atau kedaluwarsa.',
  rate_limited: 'Terlalu banyak percobaan kode yang salah. Coba lagi beberapa menit lagi.',
  invalid_request: 'Permintaan pairing tidak valid.',
  request_not_found: 'Permintaan hubungan tidak ditemukan atau sudah berakhir.',
};

const HTTP_STATUS: Record<PairingFailure, number> = {
  not_configured: 400,
  invalid_url: 400,
  unreachable: 502,
  wrong_server: 502,
  same_site: 409,
  already_paired: 409,
  clock_skew: 422,
  bad_code: 401,
  rate_limited: 429,
  invalid_request: 400,
  request_not_found: 404,
};

export class PairingError extends Error {
  readonly status: number;

  constructor(readonly reason: PairingFailure, message: string = PAIRING_MESSAGES[reason]) {
    super(message);
    this.name = 'PairingError';
    this.status = HTTP_STATUS[reason];
  }
}

export interface PairInfo {
  protocol: typeof PAIRING_PROTOCOL;
  siteCode: string;
  siteName: string;
  serverTime: number;
}

/** Result of testing a site from the master IP registry before connecting it (Admin -> Federasi). */
export interface ProbeResult {
  ok: boolean;
  reason?: 'unreachable' | 'wrong_server' | 'not_configured' | 'site_mismatch' | 'same_site' | 'clock_skew';
  message: string;
  siteCode?: string;
  siteName?: string;
  /** Round trip of the test request. */
  latencyMs?: number;
  /** That server's clock minus ours (approximate). */
  clockSkewMs?: number;
}

const pairRequestSchema = z.object({
  protocol: z.literal(PAIRING_PROTOCOL),
  siteCode: z.string().regex(SITE_CODE_PATTERN),
  siteName: z.string().min(1).max(100),
  publicUrl: z.string().url(),
  targetSiteCode: z.string().regex(SITE_CODE_PATTERN),
  publicKey: z.string().min(1).max(200),
  timestamp: z.number().int(),
  proof: z.string().regex(/^[0-9a-f]{64}$/),
});
type PairRequest = z.infer<typeof pairRequestSchema>;

const pairResponseSchema = z.object({
  siteCode: z.string().regex(SITE_CODE_PATTERN),
  siteName: z.string().min(1).max(100),
  publicKey: z.string().min(1).max(200),
  proof: z.string().regex(/^[0-9a-f]{64}$/),
});

const pairRequestNoticeSchema = z.object({
  protocol: z.literal(PAIRING_PROTOCOL),
  requestId: z.string().uuid(),
  siteCode: z.string().regex(SITE_CODE_PATTERN),
  siteName: z.string().min(1).max(100),
  publicUrl: z.string().url(),
  targetSiteCode: z.string().regex(SITE_CODE_PATTERN),
  timestamp: z.number().int(),
});

const requestStatusSchema = z.object({
  status: z.enum(['pending', 'approved', 'declined', 'expired', 'paired']),
  expiresAt: z.string().optional(),
});

/**
 * How the address a requesting site gave compares with the master IP registry here:
 * match / different_address (listed with another address) / not_listed; null = no registry.
 */
export type RegistryMatch = 'match' | 'different_address' | 'not_listed' | null;

/** A request from another site to connect to this one (site B's side). */
export interface IncomingPairRequest {
  id: string;
  siteCode: string;
  siteName: string;
  publicUrl: string;
  remoteAddress: string;
  registryMatch: RegistryMatch;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'declined' | 'expired' | 'paired';
  /** The code given when approved (shown to this site's admins only). */
  code: string | null;
  codeExpiresAt: number | null;
  /** The code was typed wrong too often and no longer works; approving again gives a new one. */
  codeLocked: boolean;
  codeTries: number;
}

/** A request this site sent to another one (site A's side). */
export interface OutgoingPairRequest {
  id: string;
  siteCode: string;
  siteName: string;
  baseUrl: string;
  createdAt: number;
  expiresAt: number;
  status: 'waiting' | 'approved' | 'declined' | 'expired' | 'paired';
  lastCheckedAt: number;
  lastError: string | null;
}

const pairInfoSchema = z.object({
  protocol: z.literal(PAIRING_PROTOCOL),
  siteCode: z.string().regex(SITE_CODE_PATTERN),
  siteName: z.string().min(1).max(100),
  serverTime: z.number(),
});

/** Upper case, without the dashes and spaces people type or paste. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function formatCode(code: string): string {
  return code.match(/.{1,4}/g)!.join('-');
}

function generateCode(length = CODE_LENGTH): string {
  const bytes = crypto.randomBytes(length);
  return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
}

function proofOf(code: string, transcript: string[]): string {
  return crypto.createHmac('sha256', code).update(transcript.join('\n')).digest('hex');
}

function proofMatches(code: string, transcript: string[], proof: string): boolean {
  const expected = Buffer.from(proofOf(code, transcript), 'hex');
  const actual = Buffer.from(proof, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function requestTranscript(req: Omit<PairRequest, 'proof'>): string[] {
  return [PAIRING_PROTOCOL, 'request', req.siteCode, req.targetSiteCode, req.publicUrl, req.publicKey, String(req.timestamp)];
}

function responseTranscript(req: PairRequest, siteCode: string, publicKey: string): string[] {
  return [PAIRING_PROTOCOL, 'response', req.siteCode, siteCode, req.publicKey, publicKey, String(req.timestamp)];
}

export function newKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return { privateKey, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

/**
 * Same value on both sides: X25519 agreement, stretched with the code (or an introduction's nonce)
 * and both site codes.
 */
export function deriveSecret(
  privateKey: crypto.KeyObject, peerPublicKey: string, code: string, initiator: string, responder: string,
  protocol: string = PAIRING_PROTOCOL,
): string {
  let peerKey: crypto.KeyObject;
  try {
    peerKey = crypto.createPublicKey({ key: Buffer.from(peerPublicKey, 'base64'), format: 'der', type: 'spki' });
  } catch {
    throw new PairingError('invalid_request', 'Kunci publik dari site lawan tidak valid.');
  }
  const shared = crypto.diffieHellman({ privateKey, publicKey: peerKey });
  const secret = crypto.hkdfSync('sha256', shared, code, `${protocol}|${initiator}|${responder}`, 32);
  return Buffer.from(secret).toString('hex');
}

interface ActiveCode {
  expiresAt: number;
  createdBy: number | null;
  /** Code given for a request: it only works for that site. */
  boundSite?: string;
  requestId?: string;
}

export class PairingService {
  /** Codes waiting to be used, in memory: a restart simply invalidates them. */
  private readonly codes = new Map<string, ActiveCode>();
  private readonly failedAttempts = new Map<string, { count: number; resetAt: number }>();
  /** Requests to connect: received from other sites (by id), and sent from here (by site code). */
  private readonly incoming = new Map<string, IncomingPairRequest>();
  private readonly outgoing = new Map<string, OutgoingPairRequest>();
  private readonly requestsByAddress = new Map<string, { count: number; resetAt: number }>();
  /** Told about every new request from another site (notifies this site's super admins). */
  onIncomingRequest: ((request: IncomingPairRequest) => void) | null = null;

  constructor(private readonly federation: FederationService) { }

  private assertReady(): void {
    if (!this.federation.enabled) throw new PairingError('not_configured');
  }

  private pruneCodes(now = Date.now()): void {
    for (const [code, entry] of Array.from(this.codes.entries())) {
      if (entry.expiresAt <= now) this.codes.delete(code);
    }
  }

  // ─── Site B: the side that hands out a code ───

  createCode(createdBy: number | null): { code: string; expiresAt: string } {
    this.assertReady();
    this.pruneCodes();
    const code = generateCode();
    const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
    this.codes.set(code, { expiresAt, createdBy });
    return { code: formatCode(code), expiresAt: new Date(expiresAt).toISOString() };
  }

  info(): PairInfo {
    this.assertReady();
    return { protocol: PAIRING_PROTOCOL, siteCode: this.federation.siteCode, siteName: this.federation.config.siteName, serverTime: Date.now() };
  }

  /** Handles A's pairing request. */
  async accept(body: unknown, remoteAddress: string): Promise<z.infer<typeof pairResponseSchema>> {
    this.assertReady();
    const parsed = pairRequestSchema.safeParse(body);
    if (!parsed.success) throw new PairingError('invalid_request');
    const req = parsed.data;

    this.checkAttempts(remoteAddress);
    if (req.targetSiteCode !== this.federation.siteCode) throw new PairingError('wrong_server');
    if (req.siteCode === this.federation.siteCode) throw new PairingError('same_site');
    if (Math.abs(Date.now() - req.timestamp) > this.federation.config.maxClockSkewMs) throw new PairingError('clock_skew');

    // Which active code (if any) produced this proof. A code given for a request only works for
    // the site that asked.
    this.pruneCodes();
    const transcript = requestTranscript(req);
    const code = Array.from(this.codes.entries())
      .filter(([, entry]) => !entry.boundSite || entry.boundSite === req.siteCode)
      .map(([candidate]) => candidate)
      .find((candidate) => proofMatches(candidate, transcript, req.proof));
    if (!code) {
      this.recordFailure(remoteAddress);
      this.recordRequestCodeFailure(req.siteCode);
      throw new PairingError('bad_code');
    }
    if (this.federation.isConfiguredPeer(req.siteCode)) throw new PairingError('already_paired');

    const peerUrl = peerSchema.shape.baseUrl.safeParse(req.publicUrl);
    if (!peerUrl.success) throw new PairingError('invalid_url');

    // One use only, also when saving fails below: a new code is cheap
    const { createdBy, requestId } = this.codes.get(code)!;
    this.codes.delete(code);
    const request = requestId ? this.incoming.get(requestId) : undefined;
    if (request) {
      request.status = 'paired';
      request.code = null;
    }

    const keys = newKeyPair();
    const secret = deriveSecret(keys.privateKey, req.publicKey, code, req.siteCode, this.federation.siteCode);
    await this.federation.addPairedPeer({ siteCode: req.siteCode, siteName: req.siteName, baseUrl: peerUrl.data, secret }, createdBy);
    console.log(`[Federation] Paired with ${req.siteCode} (${peerUrl.data}) using a code from this site`);

    return {
      siteCode: this.federation.siteCode,
      siteName: this.federation.config.siteName,
      publicKey: keys.publicKey,
      proof: proofOf(code, responseTranscript(req, this.federation.siteCode, keys.publicKey)),
    };
  }

  /** A wrong code from a site that has a code waiting for it: after a few, that code stops working. */
  private recordRequestCodeFailure(siteCode: string): void {
    for (const [code, entry] of Array.from(this.codes.entries())) {
      if (entry.boundSite !== siteCode || !entry.requestId) continue;
      const request = this.incoming.get(entry.requestId);
      if (!request) continue;
      request.codeTries += 1;
      if (request.codeTries >= MAX_REQUEST_CODE_TRIES) {
        this.codes.delete(code);
        request.status = 'pending';
        request.code = null;
        request.codeExpiresAt = null;
        request.codeLocked = true;
        console.warn(`[Federation] Code for the request from ${siteCode} was typed wrong ${request.codeTries} times; it no longer works`);
      }
    }
  }

  private checkAttempts(remoteAddress: string): void {
    const entry = this.failedAttempts.get(remoteAddress);
    if (entry && entry.resetAt > Date.now() && entry.count >= MAX_FAILED_ATTEMPTS) {
      throw new PairingError('rate_limited');
    }
  }

  private recordFailure(remoteAddress: string): void {
    const now = Date.now();
    const entry = this.failedAttempts.get(remoteAddress);
    if (!entry || entry.resetAt <= now) {
      this.failedAttempts.set(remoteAddress, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
    } else {
      entry.count += 1;
    }
  }

  // ─── Testing a site before connecting it ───

  /**
   * Can this server reach the VCOMM server at `baseUrl`, and is it the site the master IP registry
   * says it is? Asks its public pair/info (no secret involved), so it is safe to repeat.
   */
  async probe(baseUrl: string, expectedSiteCode: string): Promise<ProbeResult> {
    this.assertReady();
    const fail = (reason: NonNullable<ProbeResult['reason']>, message: string, extra: Partial<ProbeResult> = {}): ProbeResult =>
      ({ ok: false, reason, message, ...extra });

    const started = Date.now();
    let payload: unknown;
    try {
      payload = await this.call(baseUrl, 'GET', PAIR_INFO_PATH);
    } catch (error) {
      const reason = error instanceof PairingError ? error.reason : 'unreachable';
      if (reason === 'unreachable') {
        return fail('unreachable', `Server ${baseUrl} tidak terjangkau dari server ini. Periksa jaringan antar site (TCP port server itu) dan apakah VCOMM di sana menyala.`);
      }
      if (reason === 'not_configured') return fail('not_configured', 'Server itu menjawab, tapi federasi belum aktif di sana (FEDERATION_ENABLED / FEDERATION_SITE_CODE).');
      return fail('wrong_server', 'Alamat itu menjawab, tapi bukan server VCOMM dengan federasi.');
    }
    const latencyMs = Date.now() - started;

    const info = pairInfoSchema.safeParse(payload);
    if (!info.success) return fail('wrong_server', 'Alamat itu menjawab, tapi bukan server VCOMM dengan federasi.', { latencyMs });
    const found = { siteCode: info.data.siteCode, siteName: info.data.siteName, latencyMs };
    if (info.data.siteCode === this.federation.siteCode) return fail('same_site', 'Alamat itu adalah server ini sendiri.', found);
    if (info.data.siteCode !== expectedSiteCode) {
      return fail(
        'site_mismatch',
        `Server di alamat itu memakai kode ${info.data.siteCode}, padahal di master data IP tercatat ${expectedSiteCode}. Samakan FEDERATION_SITE_CODE di server itu dulu.`,
        found,
      );
    }
    // Its clock at the middle of the round trip, compared with ours
    const clockSkewMs = Math.round(info.data.serverTime - (started + latencyMs / 2));
    if (Math.abs(clockSkewMs) > this.federation.config.maxClockSkewMs) {
      return fail('clock_skew', `Jam server itu selisih ${Math.round(Math.abs(clockSkewMs) / 1000)} detik dengan server ini (maksimal 5 menit). Perbaiki NTP dulu.`, { ...found, clockSkewMs });
    }
    return {
      ok: true,
      message: `Terjangkau (${latencyMs} ms): ${info.data.siteName} (${info.data.siteCode}). Hubungkan dengan kode pairing dari admin site itu.`,
      ...found,
      clockSkewMs,
    };
  }

  // ─── Site A: the side whose admin enters B's address and code ───

  async pairWith(rawBaseUrl: string, rawCode: string, pairedBy: number | null): Promise<{ siteCode: string; siteName: string }> {
    this.assertReady();
    const publicUrl = this.federation.config.publicUrl;
    if (!publicUrl) throw new PairingError('not_configured');

    const baseUrl = peerSchema.shape.baseUrl.safeParse(rawBaseUrl.trim());
    if (!baseUrl.success || !/^https?:\/\//.test(baseUrl.data)) throw new PairingError('invalid_url');
    const code = normalizeCode(rawCode);
    // 16 symbols from "Buat kode", 5 from an approved request
    if (code.length !== CODE_LENGTH && code.length !== REQUEST_CODE_LENGTH) throw new PairingError('bad_code');

    // 1. Is it a VCOMM site, which one, and is its clock close to ours?
    const info = pairInfoSchema.safeParse(await this.call(baseUrl.data, 'GET', PAIR_INFO_PATH));
    if (!info.success) throw new PairingError('wrong_server');
    if (info.data.siteCode === this.federation.siteCode) throw new PairingError('same_site');
    if (this.federation.isConfiguredPeer(info.data.siteCode)) throw new PairingError('already_paired');
    if (Math.abs(Date.now() - info.data.serverTime) > this.federation.config.maxClockSkewMs) throw new PairingError('clock_skew');

    // 2. Exchange keys, each side proving it knows the code
    const keys = newKeyPair();
    const unsigned = {
      protocol: PAIRING_PROTOCOL,
      siteCode: this.federation.siteCode,
      siteName: this.federation.config.siteName,
      publicUrl,
      targetSiteCode: info.data.siteCode,
      publicKey: keys.publicKey,
      timestamp: Date.now(),
    } as const;
    const request: PairRequest = { ...unsigned, proof: proofOf(code, requestTranscript(unsigned)) };
    const reply = pairResponseSchema.safeParse(await this.call(baseUrl.data, 'POST', PAIR_PATH, request));
    if (!reply.success) throw new PairingError('wrong_server');

    // 3. The answer must come from the site we asked, holding the same code
    const proven = reply.data.siteCode === info.data.siteCode
      && proofMatches(code, responseTranscript(request, reply.data.siteCode, reply.data.publicKey), reply.data.proof);
    if (!proven) throw new PairingError('wrong_server');

    const secret = deriveSecret(keys.privateKey, reply.data.publicKey, code, this.federation.siteCode, reply.data.siteCode);
    await this.federation.addPairedPeer({ siteCode: reply.data.siteCode, siteName: reply.data.siteName, baseUrl: baseUrl.data, secret }, pairedBy);
    console.log(`[Federation] Paired with ${reply.data.siteCode} (${baseUrl.data})`);
    const sent = this.outgoing.get(reply.data.siteCode);
    if (sent) sent.status = 'paired';
    return { siteCode: reply.data.siteCode, siteName: reply.data.siteName };
  }

  // ─── Asking to connect (site A sends, site B decides) ───

  private pruneRequests(now = Date.now()): void {
    for (const [id, request] of Array.from(this.incoming.entries())) {
      if ((request.status === 'pending' || request.status === 'approved') && request.expiresAt <= now) {
        request.status = 'expired';
        request.code = null;
      }
      // Finished requests stay listed for an hour, then go
      if (request.expiresAt + 60 * 60_000 <= now) this.incoming.delete(id);
    }
    for (const [siteCode, request] of Array.from(this.outgoing.entries())) {
      if ((request.status === 'waiting' || request.status === 'approved') && request.expiresAt <= now) request.status = 'expired';
      if (request.expiresAt + 60 * 60_000 <= now) this.outgoing.delete(siteCode);
    }
  }

  private registryMatchOf(siteCode: string, publicUrl: string): RegistryMatch {
    if (!this.federation.registryStatus) return null;
    const listed = this.federation.registryAddressOf(siteCode);
    if (!listed) return 'not_listed';
    try {
      return new URL(listed).host === new URL(publicUrl).host ? 'match' : 'different_address';
    } catch {
      return 'different_address';
    }
  }

  /** Site B: another site asks to connect. Only a notice: nothing is trusted until the code is used. */
  receiveRequest(body: unknown, remoteAddress: string): { status: 'pending'; expiresAt: string } {
    this.assertReady();
    const parsed = pairRequestNoticeSchema.safeParse(body);
    if (!parsed.success) throw new PairingError('invalid_request');
    const notice = parsed.data;
    if (notice.targetSiteCode !== this.federation.siteCode) throw new PairingError('wrong_server');
    if (notice.siteCode === this.federation.siteCode) throw new PairingError('same_site');
    if (Math.abs(Date.now() - notice.timestamp) > this.federation.config.maxClockSkewMs) throw new PairingError('clock_skew');
    if (this.federation.links.has(notice.siteCode)) {
      throw new PairingError('already_paired', 'Site itu sudah terhubung dengan server ini.');
    }
    const publicUrl = peerSchema.shape.baseUrl.safeParse(notice.publicUrl);
    if (!publicUrl.success) throw new PairingError('invalid_url');

    const now = Date.now();
    this.pruneRequests(now);
    const window = this.requestsByAddress.get(remoteAddress);
    if (window && window.resetAt > now && window.count >= MAX_REQUESTS_PER_ADDRESS) throw new PairingError('rate_limited');
    if (!window || window.resetAt <= now) this.requestsByAddress.set(remoteAddress, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
    else window.count += 1;

    // A new request from the same site replaces its open one (and the code given for it)
    for (const [id, open] of Array.from(this.incoming.entries())) {
      if (open.siteCode !== notice.siteCode) continue;
      this.incoming.delete(id);
      for (const [code, entry] of Array.from(this.codes.entries())) if (entry.requestId === id) this.codes.delete(code);
    }
    const open = Array.from(this.incoming.values()).filter((r) => r.status === 'pending' || r.status === 'approved');
    if (open.length >= MAX_OPEN_REQUESTS) throw new PairingError('rate_limited');

    const request: IncomingPairRequest = {
      id: notice.requestId,
      siteCode: notice.siteCode,
      siteName: notice.siteName,
      publicUrl: publicUrl.data,
      remoteAddress,
      registryMatch: this.registryMatchOf(notice.siteCode, publicUrl.data),
      createdAt: now,
      expiresAt: now + PAIR_REQUEST_TTL_MS,
      status: 'pending',
      code: null,
      codeExpiresAt: null,
      codeLocked: false,
      codeTries: 0,
    };
    this.incoming.set(request.id, request);
    console.log(`[Federation] ${notice.siteCode} (${publicUrl.data}) asks to connect`);
    try {
      this.onIncomingRequest?.(request);
    } catch (error) {
      console.warn('[Federation] Could not notify admins about a request to connect:', error);
    }
    return { status: 'pending', expiresAt: new Date(request.expiresAt).toISOString() };
  }

  /** Site B: where a request stands, for the site that sent it (never the code). */
  requestStatus(id: string): z.infer<typeof requestStatusSchema> {
    this.assertReady();
    this.pruneRequests();
    const request = this.incoming.get(id);
    if (!request) throw new PairingError('request_not_found');
    const expiresAt = request.status === 'approved' && request.codeExpiresAt ? request.codeExpiresAt : request.expiresAt;
    return { status: request.status, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Site B's admin approves: a 5-character code that only works for the site that asked. */
  approveRequest(id: string, approvedBy: number | null): { code: string; expiresAt: string } {
    this.assertReady();
    this.pruneRequests();
    const request = this.incoming.get(id);
    if (!request || (request.status !== 'pending' && request.status !== 'approved')) throw new PairingError('request_not_found');
    for (const [code, entry] of Array.from(this.codes.entries())) if (entry.requestId === id) this.codes.delete(code);

    let code = generateCode(REQUEST_CODE_LENGTH);
    while (this.codes.has(code)) code = generateCode(REQUEST_CODE_LENGTH);
    const now = Date.now();
    const expiresAt = now + PAIR_REQUEST_TTL_MS;
    this.codes.set(code, { expiresAt, createdBy: approvedBy, boundSite: request.siteCode, requestId: id });
    Object.assign(request, { status: 'approved', code, codeExpiresAt: expiresAt, codeLocked: false, codeTries: 0, expiresAt });
    console.log(`[Federation] Request from ${request.siteCode} approved; code given`);
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  declineRequest(id: string): void {
    this.assertReady();
    const request = this.incoming.get(id);
    if (!request || (request.status !== 'pending' && request.status !== 'approved')) throw new PairingError('request_not_found');
    for (const [code, entry] of Array.from(this.codes.entries())) if (entry.requestId === id) this.codes.delete(code);
    request.status = 'declined';
    request.code = null;
    console.log(`[Federation] Request from ${request.siteCode} declined`);
  }

  listIncoming(): IncomingPairRequest[] {
    this.pruneRequests();
    return Array.from(this.incoming.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Requests waiting for an answer here: the badge on this site's admin menu. */
  pendingIncomingCount(): number {
    this.pruneRequests();
    return Array.from(this.incoming.values()).filter((r) => r.status === 'pending').length;
  }

  /** Site A: ask the site at `baseUrl` to connect. `expectedSiteCode` comes from the registry list. */
  async requestPairing(rawBaseUrl: string, expectedSiteCode: string | null): Promise<OutgoingPairRequest> {
    this.assertReady();
    const publicUrl = this.federation.config.publicUrl;
    if (!publicUrl) throw new PairingError('not_configured');
    const baseUrl = peerSchema.shape.baseUrl.safeParse(rawBaseUrl.trim());
    if (!baseUrl.success || !/^https?:\/\//.test(baseUrl.data)) throw new PairingError('invalid_url');

    const info = pairInfoSchema.safeParse(await this.call(baseUrl.data, 'GET', PAIR_INFO_PATH));
    if (!info.success) throw new PairingError('wrong_server');
    if (info.data.siteCode === this.federation.siteCode) throw new PairingError('same_site');
    if (expectedSiteCode && info.data.siteCode !== expectedSiteCode) {
      throw new PairingError(
        'wrong_server',
        `Server di alamat itu memakai kode ${info.data.siteCode}, padahal di master data IP tercatat ${expectedSiteCode}.`,
      );
    }
    if (this.federation.links.has(info.data.siteCode)) {
      throw new PairingError('already_paired', 'Site itu sudah terhubung dengan server ini.');
    }
    if (Math.abs(Date.now() - info.data.serverTime) > this.federation.config.maxClockSkewMs) throw new PairingError('clock_skew');

    const requestId = crypto.randomUUID();
    const answer = await this.call(baseUrl.data, 'POST', PAIR_REQUEST_PATH, {
      protocol: PAIRING_PROTOCOL,
      requestId,
      siteCode: this.federation.siteCode,
      siteName: this.federation.config.siteName,
      publicUrl,
      targetSiteCode: info.data.siteCode,
      timestamp: Date.now(),
    });
    const status = requestStatusSchema.safeParse(answer);
    const now = Date.now();
    const request: OutgoingPairRequest = {
      id: requestId,
      siteCode: info.data.siteCode,
      siteName: info.data.siteName,
      baseUrl: baseUrl.data,
      createdAt: now,
      expiresAt: status.success && status.data.expiresAt ? Date.parse(status.data.expiresAt) : now + PAIR_REQUEST_TTL_MS,
      status: 'waiting',
      lastCheckedAt: now,
      lastError: null,
    };
    this.outgoing.set(request.siteCode, request);
    console.log(`[Federation] Asked ${request.siteCode} (${request.baseUrl}) to connect`);
    return request;
  }

  /** Site A: asks each site still deciding where the request stands (at most every few seconds). */
  async refreshOutgoing(): Promise<void> {
    this.pruneRequests();
    const now = Date.now();
    const due = Array.from(this.outgoing.values())
      .filter((r) => (r.status === 'waiting' || r.status === 'approved') && now - r.lastCheckedAt >= 3000);
    await Promise.all(due.map(async (request) => {
      request.lastCheckedAt = Date.now();
      try {
        const answer = requestStatusSchema.safeParse(await this.call(request.baseUrl, 'GET', `${PAIR_REQUEST_PATH}/${request.id}`));
        if (!answer.success) throw new PairingError('wrong_server');
        // "paired" here comes from our own pairing; B reports it as well once the code is used
        request.status = answer.data.status === 'pending' ? 'waiting' : answer.data.status;
        if (answer.data.expiresAt) request.expiresAt = Date.parse(answer.data.expiresAt);
        request.lastError = null;
      } catch (error) {
        if (error instanceof PairingError && error.reason === 'request_not_found') {
          request.status = 'expired';
          request.lastError = 'Permintaan tidak ditemukan lagi di site itu (mungkin servernya dimulai ulang). Minta hubungan lagi.';
        } else {
          request.lastError = error instanceof PairingError ? error.message : 'Site itu tidak menjawab';
        }
      }
    }));
  }

  listOutgoing(): OutgoingPairRequest[] {
    this.pruneRequests();
    return Array.from(this.outgoing.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  cancelOutgoing(siteCode: string): boolean {
    return this.outgoing.delete(siteCode);
  }

  /** Unsigned call to a site that is not a peer yet. Errors from B keep B's reason. */
  private async call(baseUrl: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.federation.config.requestTimeoutMs),
      });
    } catch {
      throw new PairingError('unreachable');
    }

    const payload = await response.json().catch(() => null);
    if (response.ok) return payload;
    const reason = payload?.reason as PairingFailure | undefined;
    if (reason && reason in PAIRING_MESSAGES) throw new PairingError(reason);
    throw new PairingError('wrong_server');
  }

  /** Removes a peer here and asks the peer to remove us too (best effort). */
  async unpair(siteCode: string): Promise<{ removed: boolean; peerNotified: boolean }> {
    this.assertReady();
    if (this.federation.isConfiguredPeer(siteCode)) throw new PairingError('already_paired');
    let peerNotified = false;
    if (this.federation.links.has(siteCode)) {
      try {
        await this.federation.links.request(siteCode, 'POST', UNPAIR_PATH, {});
        peerNotified = true;
      } catch (error) {
        console.warn(`[Federation] Could not tell ${siteCode} about the unpairing: ${(error as Error).message}`);
      }
    }
    const removed = await this.federation.removePairedPeer(siteCode);
    return { removed, peerNotified };
  }
}
