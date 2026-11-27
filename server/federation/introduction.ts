import crypto from 'crypto';
import { peerSchema } from './config';
import type { FederationService, IntroductionEventFor } from './federation.service';
import { deriveSecret, newKeyPair, type PairingService } from './pairing';
import type { IntroductionAnswer, IntroductionOffer } from './types';

/**
 * Introductions: site A is paired with B, B with C. C is reached from A through B (relay). Here A
 * and C also connect directly, so they keep talking when B goes down, and no admin has to pair
 * them. An admin pairs a new site with one site; it then connects to every site reached from there.
 *
 *   1. A (the site with the smaller code, so only one side starts) sends C an offer through the
 *      route: a fresh X25519 public key, a nonce and A's address.
 *   2. C accepts it automatically (it trusts B, which passed the offer on), after checking that A's
 *      address answers from C. It derives the link secret, saves A and answers with its own key.
 *   3. A derives the same secret and saves C. Heartbeats then run on the direct link; until it is
 *      connected, messages keep going through B.
 *
 * The secret never travels. The sites in between could swap the keys, but they are already
 * trusted with everything relayed through them, so this adds no new trust.
 * An admin removing a link (on either side) stops the two sites from being introduced again until
 * an admin pairs them by hand.
 */

export const INTRODUCTION_PROTOCOL = 'vcomm-intro-v1';
/** How often the routes are checked for sites to introduce (also on every route change). */
const CHECK_INTERVAL_MS = 30_000;
/** An offer without an answer by then is dropped. */
const OFFER_TTL_MS = 2 * 60_000;
/** After a failed introduction, wait this long before offering again. */
const RETRY_AFTER_MS = 5 * 60_000;
/** The other site refuses (its admin removed this site): ask much less often. */
const RETRY_BLOCKED_MS = 30 * 60_000;

export type IntroductionPhase =
  /** Offer sent, waiting for the answer. */
  | 'offered'
  /** The other site will start (it has the smaller site code). */
  | 'other_side'
  /** The two sites cannot reach each other's address directly: messages keep going through the route. */
  | 'unreachable'
  | 'failed'
  /** An admin removed the link on one side. */
  | 'blocked'
  /** FEDERATION_AUTO_INTRODUCE=false here or on the other site. */
  | 'disabled';

export interface IntroductionState {
  phase: IntroductionPhase;
  /** The site the introduction goes through. */
  via: string | null;
  message: string;
  updatedAt: string;
  /** When it is tried again (failed, unreachable, blocked by the other site). */
  retryAt: string | null;
}

interface PendingOffer {
  nonce: string;
  privateKey: crypto.KeyObject;
  via: string;
  expiresAt: number;
}

const ANSWER_MESSAGES: Record<Exclude<IntroductionAnswer['status'], 'accepted'>, string> = {
  already: 'Site itu menganggap sudah tersambung langsung; dicoba lagi nanti.',
  unreachable: 'Site itu tidak bisa menjangkau alamat server ini secara langsung. Pesan tetap lewat site perantara.',
  blocked: 'Admin site itu pernah melepas server ini. Hubungkan lagi dengan kode pairing kalau perlu.',
  disabled: 'Kenalan otomatis dimatikan di site itu (FEDERATION_AUTO_INTRODUCE=false).',
};

export class IntroductionService {
  private readonly offers = new Map<string, PendingOffer>();
  private readonly states = new Map<string, IntroductionState>();
  private timer: NodeJS.Timeout | null = null;
  private scheduled: NodeJS.Timeout | null = null;

  constructor(private readonly federation: FederationService, private readonly pairing: PairingService) { }

  private get enabled(): boolean {
    return this.federation.enabled && this.federation.config.autoIntroduce;
  }

  start(): void {
    if (!this.federation.enabled) return;
    // Offers from other sites are answered even with introductions off here (the answer says so)
    this.federation.onIntroductionEvent = (origin, event) => this.onEvent(origin, event);
    this.federation.introductionStateOf = (site) => this.stateOf(site);
    if (!this.enabled) {
      console.log('[Federation] Introductions are off (FEDERATION_AUTO_INTRODUCE=false)');
      return;
    }
    this.federation.onRoutesChanged = () => this.schedule();
    this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.scheduled) clearTimeout(this.scheduled);
    this.timer = null;
    this.scheduled = null;
  }

  /** How the introduction to `site` stands, for Admin -> Federasi (sites reached through others). */
  stateOf(site: string): IntroductionState | null {
    if (this.federation.isIntroductionBlocked(site)) {
      return this.state('blocked', null, 'Link langsung ke site ini pernah dilepas admin. Hubungkan lagi dengan kode pairing kalau perlu.');
    }
    if (!this.enabled) return this.state('disabled', null, 'Kenalan otomatis dimatikan di server ini.');
    const known = this.states.get(site);
    if (known) return known;
    if (site < this.federation.siteCode) return this.state('other_side', null, 'Menunggu tawaran link langsung dari site itu.');
    return null;
  }

  private state(phase: IntroductionPhase, via: string | null, message: string, retryAfterMs?: number): IntroductionState {
    return {
      phase,
      via,
      message,
      updatedAt: new Date().toISOString(),
      retryAt: retryAfterMs ? new Date(Date.now() + retryAfterMs).toISOString() : null,
    };
  }

  private setState(site: string, phase: IntroductionPhase, via: string | null, message: string, retryAfterMs?: number): void {
    this.states.set(site, this.state(phase, via, message, retryAfterMs));
  }

  /** Routes change in bursts (one per heartbeat): look once they settle. */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = null;
      void this.check();
    }, 1000);
    this.scheduled.unref?.();
  }

  /** Offers a direct link to every site reached through another site that has none yet. */
  async check(): Promise<void> {
    if (!this.enabled || !this.federation.config.publicUrl) return;
    const now = Date.now();
    for (const [site, offer] of Array.from(this.offers.entries())) {
      if (offer.expiresAt > now) continue;
      this.offers.delete(site);
      this.setState(site, 'failed', offer.via, 'Tawaran link langsung tidak dijawab.', RETRY_AFTER_MS);
    }

    const candidates = this.federation.sitesReachedThroughOthers();
    const current = new Set(candidates.map((candidate) => candidate.siteCode));
    // Forget sites that are now direct peers or no longer reached at all
    for (const site of Array.from(this.states.keys())) if (!current.has(site)) this.states.delete(site);

    for (const { siteCode, via } of candidates) {
      if (this.federation.isIntroductionBlocked(siteCode)) continue;
      // Only one side starts: the one with the smaller site code
      if (this.federation.siteCode > siteCode) continue;
      if (this.offers.has(siteCode)) continue;
      const retryAt = this.states.get(siteCode)?.retryAt;
      if (retryAt && Date.parse(retryAt) > now) continue;
      void this.offer(siteCode, via);
    }
  }

  private async offer(site: string, via: string): Promise<void> {
    const keys = newKeyPair();
    const nonce = crypto.randomBytes(16).toString('hex');
    this.offers.set(site, { nonce, privateKey: keys.privateKey, via, expiresAt: Date.now() + OFFER_TTL_MS });
    this.setState(site, 'offered', via, `Menawarkan link langsung lewat ${via}.`);
    const payload: IntroductionOffer = {
      nonce,
      siteName: this.federation.config.siteName,
      publicUrl: this.federation.config.publicUrl!,
      publicKey: keys.publicKey,
    };
    try {
      await this.federation.sendIntroduction(site, 'introduce.offer', payload);
      console.log(`[Federation] Offered ${site} a direct link (through ${via})`);
    } catch (error) {
      if (this.offers.get(site)?.nonce === nonce) this.offers.delete(site);
      this.setState(site, 'failed', via, `Tawaran tidak sampai: ${(error as Error).message}`, RETRY_AFTER_MS);
    }
  }

  private onEvent(origin: string, event: IntroductionEventFor): Promise<void> {
    return event.type === 'offer' ? this.onOffer(origin, event.payload) : this.onAnswer(origin, event.payload);
  }

  /** Site C: a site reached through another one offers a direct link. Accepted automatically. */
  private async onOffer(origin: string, offer: IntroductionOffer): Promise<void> {
    const answer = (status: IntroductionAnswer['status'], extra: Partial<IntroductionAnswer> = {}) =>
      this.federation.sendIntroduction(origin, 'introduce.answer', { nonce: offer.nonce, status, ...extra });
    const via = this.federation.reachability(origin).via;
    const publicUrl = this.federation.config.publicUrl;

    if (!this.enabled || !publicUrl) return answer('disabled');
    if (this.federation.isIntroductionBlocked(origin)) return answer('blocked');
    // A peer from the config file, or a link that works: nothing to do. A saved peer whose link does
    // not connect (the other site lost it) is replaced below.
    if (this.federation.isConfiguredPeer(origin) || this.federation.links.isConnected(origin)) return answer('already');

    const baseUrl = peerSchema.shape.baseUrl.safeParse(offer.publicUrl);
    const probe = baseUrl.success ? await this.pairing.probe(baseUrl.data, origin) : null;
    if (!baseUrl.success || !probe?.ok) {
      this.setState(origin, 'unreachable', via, probe?.message ?? 'Alamat site itu tidak valid.', RETRY_AFTER_MS);
      return answer('unreachable');
    }

    const keys = newKeyPair();
    const secret = deriveSecret(keys.privateKey, offer.publicKey, offer.nonce, origin, this.federation.siteCode, INTRODUCTION_PROTOCOL);
    const introducer = via ?? this.federation.introducerOf(origin) ?? origin;
    await this.federation.addPairedPeer({ siteCode: origin, siteName: offer.siteName, baseUrl: baseUrl.data, secret }, null, introducer);
    this.states.delete(origin);
    console.log(`[Federation] Connected directly to ${origin} (${baseUrl.data}), introduced by ${introducer}`);
    await answer('accepted', { siteName: this.federation.config.siteName, publicUrl, publicKey: keys.publicKey });
  }

  /** Site A: the answer to an offer sent from here. */
  private async onAnswer(origin: string, answer: IntroductionAnswer): Promise<void> {
    const pending = this.offers.get(origin);
    if (!pending || pending.nonce !== answer.nonce) return;
    this.offers.delete(origin);

    if (answer.status !== 'accepted') {
      const phase: IntroductionPhase = answer.status === 'already' ? 'failed' : answer.status;
      const retry = answer.status === 'blocked' || answer.status === 'disabled' ? RETRY_BLOCKED_MS : RETRY_AFTER_MS;
      this.setState(origin, phase, pending.via, ANSWER_MESSAGES[answer.status], retry);
      return;
    }
    const baseUrl = peerSchema.shape.baseUrl.safeParse(answer.publicUrl);
    if (!baseUrl.success || !answer.publicKey || !answer.siteName) {
      this.setState(origin, 'failed', pending.via, 'Jawaban site itu tidak lengkap.', RETRY_AFTER_MS);
      return;
    }
    let secret: string;
    try {
      secret = deriveSecret(pending.privateKey, answer.publicKey, pending.nonce, this.federation.siteCode, origin, INTRODUCTION_PROTOCOL);
    } catch {
      this.setState(origin, 'failed', pending.via, 'Kunci dari site itu tidak valid.', RETRY_AFTER_MS);
      return;
    }
    await this.federation.addPairedPeer({ siteCode: origin, siteName: answer.siteName, baseUrl: baseUrl.data, secret }, null, pending.via);
    this.states.delete(origin);
    console.log(`[Federation] Connected directly to ${origin} (${baseUrl.data}), introduced by ${pending.via}`);
  }
}
