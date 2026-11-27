import crypto from 'crypto';
import type { Conversation, Message, WebSocketMessage } from '@shared/schema';
import type { IStorage } from '../storage';
import type { CallRelayResult, ClientsMap } from '../websocket/utils/types';
import type { MessageStatusService, RemoteStatusPublisher } from '../services/message-status.service';
import { notificationService } from '../services/notification.service';
import type { FederationConfig, PeerConfig } from './config';
import type { FederationStorage, MemberSiteInfo } from './federation.storage';
import { FederationRequestError, PeerLinks, type PeerState } from './peer-links';
import { fromCallSignal, toCallSignal } from './call-signals';
import {
  fromGroupCallCommand,
  fromGroupSignal,
  isGroupPeerSignalType,
  toGroupCallCommand,
  toGroupSignal,
} from './group-call-signals';
import { MAX_HOPS, RoutingTable } from './routing';
import { toLocalTime } from './clock';
import { RegistrySync, type RegistrySnapshot, type RegistryStatus } from './registry';
import {
  FEDERATION_API_PREFIX,
  directoryUserSchema,
  federationEventSchema,
  routeEntrySchema,
  EPHEMERAL_EVENT_TYPES,
  type ConversationDescriptor,
  type DirectoryUser,
  type EventResult,
  type FederatedMessage,
  type FederationEvent,
  type HelloResponse,
  type IntroductionAnswer,
  type IntroductionOffer,
  type LinkStatus,
  type RelayEnvelope,
  type RouteEntry,
  type UserRef,
} from './types';

export const RELAY_PATH = `${FEDERATION_API_PREFIX}/relay`;

/** An introduction event as handed to IntroductionService. */
export type IntroductionEventFor =
  | { type: 'offer'; payload: IntroductionOffer }
  | { type: 'answer'; payload: IntroductionAnswer };

/** A relay request this site cannot pass on. `status` is the HTTP status for the previous hop. */
export class RelayError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'RelayError';
  }
}

/** How this site reaches another one right now. `via` = the peer in between (null = direct). */
export interface Reachability {
  status: LinkStatus;
  via: string | null;
}

/** Live WebSocket helpers, attached once the WebSocket server exists. */
export interface RealtimeBridge {
  getClients(): ClientsMap;
  sendToUser(userId: number, message: WebSocketMessage): boolean;
  broadcastToConversation(conversationId: number, message: WebSocketMessage): Promise<void>;
  broadcastToAll(message: WebSocketMessage, excludeUserId?: number): void;
  broadcastGroupUpdate(groupId: number, updateType: string, data: any): Promise<void>;
  /** Apply a call message from a remote user (shadow id) to a local user. */
  receiveCallSignal(toUserId: number, fromUserId: number, message: WebSocketMessage): Promise<void>;
  /** Fail the calls still ringing with these (remote) users. */
  failRingingCallsWith(userIds: ReadonlySet<number>): Promise<void>;
  /** Run a group call command of a remote user (shadow id) for a group call this site runs. */
  receiveGroupCommand(fromUserId: number, message: WebSocketMessage): Promise<void>;
  /** Deliver a group call message from another site to a local user. */
  receiveGroupSignal(toUserId: number, message: WebSocketMessage, conversationId: number | null, originSite: string): Promise<void>;
  /** A site went down: drop its users (shadow ids) from group calls run here, forget calls it runs. */
  dropGroupCallsWithSite(site: string, shadowIds: ReadonlySet<number>): Promise<void>;
}

/** An event the receiving site rejects permanently (bad data, not allowed). Never retried. */
export class FederationEventError extends Error { }

export interface SiteOverview extends Omit<PeerState, 'lastError' | 'status'> {
  /** How the site is reached overall (directly or through another site). */
  status: LinkStatus;
  /** The peer in between when the site is reached through another site. */
  via: string | null;
  /** Status of the direct link; null for sites this server is not paired with. */
  linkStatus: LinkStatus | null;
  pendingEvents: number;
  /** Last time the site's personnel list was copied here, and how many personnel it held. */
  directorySyncedAt?: string | null;
  personnelCount?: number | null;
  /** Paired peers: the site that introduced it (null = paired by an admin). */
  introducedBy?: string | null;
  /** Sites reached through another site: how the introduction stands (introduction.ts). */
  introduction?: unknown;
}

export interface SitesOverview {
  enabled: boolean;
  self: { siteCode: string; siteName: string } | null;
  peers: SiteOverview[];
}

/** Outbox entries are dropped (and logged) after this many failed deliveries. */
const MAX_OUTBOX_ATTEMPTS = 500;

/** Call signals per request to a peer (the peer accepts up to 200 events per batch). */
const CALL_SIGNAL_BATCH = 50;

/** Attachments are stored under /uploads on their origin site; remote copies go through a proxy. */
const UPLOADS_PREFIX = '/uploads/';
const FILE_PROXY_TIMEOUT_MS = 10 * 60_000;

export class FederationService implements RemoteStatusPublisher {
  readonly links: PeerLinks;
  private realtime: RealtimeBridge | null = null;
  /** Shadow user id → site, for remote users currently online. */
  private readonly remoteOnline = new Map<number, string>();
  private readonly flushing = new Set<string>();
  private readonly lastDirectorySync = new Map<string, { at: number; version: string | null; count?: number }>();
  private readonly directorySyncing = new Set<string>();
  /** User id → reference. A user's home site never changes, so entries never go stale. */
  private readonly userRefCache = new Map<number, UserRef>();
  /** Call signals waiting for each site. Sent in order: an offer must arrive before its ICE candidates. */
  private readonly callSignalQueues = new Map<string, FederationEvent[]>();
  private readonly callSignalSending = new Set<string>();
  /** Routes to sites that are reached through a peer. */
  private readonly routing: RoutingTable;
  /** Last reachability reported per site, to notice changes. */
  private readonly reported = new Map<string, Reachability>();
  /** Directory version each direct peer announced in its last hello (passed on in routes). */
  private readonly helloVersions = new Map<string, string>();
  /** List of sites from the master IP registry (address book for Admin -> Federasi). */
  private registry: RegistrySync | null = null;
  /** Paired peers that were introduced by another site: peer -> site that introduced it. */
  private readonly introducedBy = new Map<string, string>();
  /** Sites not to be introduced again (an admin removed the link). */
  private readonly introduceBlocked = new Set<string>();
  /** Handles introduction events (set by IntroductionService); runs after the event is acknowledged. */
  onIntroductionEvent: ((originSite: string, event: IntroductionEventFor) => Promise<void>) | null = null;
  /** Told whenever the routes may have changed (IntroductionService looks for new sites). */
  onRoutesChanged: (() => void) | null = null;
  /** Introduction state per site for the admin page (set by IntroductionService). */
  introductionStateOf: ((siteCode: string) => unknown) | null = null;

  constructor(
    readonly config: FederationConfig,
    private readonly store: FederationStorage,
    private readonly storage: IStorage,
    private readonly status: MessageStatusService,
  ) {
    this.links = new PeerLinks(config);
    this.routing = new RoutingTable(config.siteCode);
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  get siteCode(): string {
    return this.config.siteCode;
  }

  attachRealtime(realtime: RealtimeBridge): void {
    this.realtime = realtime;
  }

  start(): void {
    if (!this.enabled) {
      console.log('[Federation] Disabled (FEDERATION_ENABLED != true)');
      return;
    }
    this.status.setRemotePublisher(this);
    // Deferred: a link status event fires before PeerLinks has finished updating (or removing) the peer
    this.links.on('status', () => setImmediate(() => this.refreshRoutes()));
    this.links.on('heartbeat', (site: string, hello: HelloResponse) => void this.onHeartbeat(site, hello));
    void this.loadPairedPeers()
      .then(() => this.setupRegistry())
      .finally(() => {
        this.links.start();
        this.registry?.start();
        const peers = this.links.list().map((p) => p.siteCode);
        console.log(`[Federation] Site ${this.siteCode} (${this.config.siteName}) with ${peers.length} peer(s): ${peers.join(', ') || '-'}`);
        if (!this.config.publicUrl) console.warn('[Federation] FEDERATION_PUBLIC_URL is not set: this site cannot start a pairing');
      });
  }

  // ─── Master IP registry ───

  /** The registry list (if FEDERATION_REGISTRY_URL is set), starting from the copy saved at the last read. */
  private async setupRegistry(): Promise<void> {
    if (!this.config.registryUrl) return;
    this.registry = new RegistrySync(
      { url: this.config.registryUrl, app: this.config.registryApp, intervalMs: this.config.registrySyncIntervalMs, timeoutMs: this.config.requestTimeoutMs },
      {
        ownSite: this.siteCode,
        loadCache: async () => (await this.store.getRegistryCache()) as RegistrySnapshot | null,
        saveCache: (snapshot) => this.store.saveRegistryCache(snapshot),
      },
    );
    await this.registry.loadCached();
    console.log(`[Federation] Master IP registry: ${this.config.registryUrl} (app ${this.config.registryApp})`);
  }

  get registryStatus(): RegistryStatus | null {
    return this.registry?.status ?? null;
  }

  /** Address of a site listed in the registry (not this server), or undefined. */
  registryAddressOf(siteCode: string): string | undefined {
    return this.registry?.addressOf(siteCode);
  }

  /** Reads the registry now (admin button) and returns what it shows. */
  async syncRegistryNow(): Promise<RegistryStatus | null> {
    await this.registry?.syncNow();
    return this.registryStatus;
  }

  // ─── Peers ───

  /** Peers from the config file / env; they are managed there, not by pairing. */
  isConfiguredPeer(siteCode: string): boolean {
    return this.config.peers.some((peer) => peer.siteCode === siteCode);
  }

  /** Peers paired earlier through the admin page. A config peer with the same code wins. */
  private async loadPairedPeers(): Promise<void> {
    try {
      for (const row of await this.store.listPairedPeers()) {
        if (this.isConfiguredPeer(row.siteCode)) {
          console.warn(`[Federation] Paired peer ${row.siteCode} ignored: it is also in the peers file`);
          continue;
        }
        this.links.addPeer({ siteCode: row.siteCode, siteName: row.siteName, baseUrl: row.baseUrl, secret: row.secret });
        if (row.introducedBy) this.introducedBy.set(row.siteCode, row.introducedBy);
      }
      for (const site of await this.store.listIntroduceBlocks()) this.introduceBlocked.add(site);
    } catch (error) {
      console.error('[Federation] Failed to load paired peers:', error);
    }
  }

  /**
   * Saves a peer and connects to it. `introducedBy` = the site that introduced it (automatic);
   * null = an admin paired it, which also lets the site be introduced again after a removal.
   */
  async addPairedPeer(peer: PeerConfig, pairedBy: number | null, introducedBy: string | null = null): Promise<void> {
    await this.store.savePairedPeer({ ...peer, pairedBy, introducedBy });
    if (introducedBy) {
      this.introducedBy.set(peer.siteCode, introducedBy);
    } else {
      this.introducedBy.delete(peer.siteCode);
      if (this.introduceBlocked.delete(peer.siteCode)) await this.store.unblockIntroduction(peer.siteCode);
    }
    this.lastDirectorySync.delete(peer.siteCode);
    this.links.addPeer(peer);
  }

  /** Site that introduced this peer, or null when an admin paired it. */
  introducerOf(siteCode: string): string | null {
    return this.introducedBy.get(siteCode) ?? null;
  }

  isIntroductionBlocked(siteCode: string): boolean {
    return this.introduceBlocked.has(siteCode);
  }

  /** Sites reached only through another site, with the site in between: candidates for an introduction. */
  sitesReachedThroughOthers(): { siteCode: string; siteName: string; via: string }[] {
    return Array.from(this.routing.all().entries())
      .filter(([site]) => !this.links.has(site) && site !== this.siteCode)
      .map(([siteCode, route]) => ({ siteCode, siteName: route.siteName, via: route.via }));
  }

  /** Sends one introduction event (offer or answer) to `site`, directly or through the route. */
  async sendIntroduction(site: string, type: 'introduce.offer' | 'introduce.answer', payload: IntroductionOffer | IntroductionAnswer): Promise<void> {
    const [result] = await this.deliver(site, [{ id: crypto.randomUUID(), type, payload }]);
    if (result && !result.ok) throw new FederationRequestError(result.error ?? `${site} rejected the introduction`);
  }

  /**
   * Forgets a paired peer. Messages still queued for it stay queued: the site may remain
   * reachable through another site. Its personnel stay listed.
   */
  async removePairedPeer(siteCode: string): Promise<boolean> {
    if (this.isConfiguredPeer(siteCode)) return false;
    // Removed by an admin (here or on the peer): do not introduce the two sites to each other again
    this.introducedBy.delete(siteCode);
    if (!this.introduceBlocked.has(siteCode)) {
      this.introduceBlocked.add(siteCode);
      await this.store.blockIntroduction(siteCode);
    }
    const removedRow = await this.store.deletePairedPeer(siteCode);
    const removedLink = this.links.removePeer(siteCode);
    this.routing.forget(siteCode);
    this.helloVersions.delete(siteCode);
    this.lastDirectorySync.delete(siteCode);
    this.refreshRoutes();
    // Clients were told it is disconnected. Unless another site still leads to it, stop listing it
    // (a site whose route drops on its own stays listed as disconnected).
    if (!this.routing.get(siteCode)) this.reported.delete(siteCode);
    if (removedRow || removedLink) console.log(`[Federation] Unpaired from ${siteCode}`);
    return removedRow || removedLink;
  }

  // ─── Reachability and routes ───

  /** How `site` is reached now: over its direct link, through another site, or not at all. */
  reachability(site: string): Reachability {
    if (this.links.isConnected(site)) return { status: 'connected', via: null };
    const route = this.routing.get(site);
    if (route) return { status: 'connected', via: route.via };
    return { status: this.links.getStatus(site) ?? 'disconnected', via: null };
  }

  isReachable(site: string): boolean {
    return this.reachability(site).status === 'connected';
  }

  private reachableSites(): string[] {
    return Array.from(new Set([...this.links.connectedSites(), ...Array.from(this.routing.all().keys())]));
  }

  private siteName(site: string): string {
    return this.links.list().find((peer) => peer.siteCode === site)?.siteName ?? this.routing.get(site)?.siteName ?? site;
  }

  /** Routes this site tells `peer` about in its hello answer. */
  routesFor(peer: string): RouteEntry[] {
    const direct = this.links.list()
      .filter((link) => link.status === 'connected')
      .map((link) => ({ siteCode: link.siteCode, siteName: link.siteName, hops: 1, directoryVersion: this.helloVersions.get(link.siteCode) ?? null }));
    return this.routing.advertiseTo(peer, direct);
  }

  /** Recompute routes and act on every site whose reachability changed. */
  private refreshRoutes(): void {
    this.routing.recompute((site) => this.links.isConnected(site));
    const sites = new Set([
      ...Array.from(this.reported.keys()),
      ...this.links.list().map((peer) => peer.siteCode),
      ...Array.from(this.routing.all().keys()),
    ]);
    for (const site of Array.from(sites)) {
      const now = this.reachability(site);
      const before = this.reported.get(site);
      if (before?.status === now.status && before?.via === now.via) continue;
      this.reported.set(site, now);
      void this.onSiteStatus(site, now, before);
    }
    this.onRoutesChanged?.();
  }

  // ─── Status for clients ───

  async getSitesOverview(): Promise<SitesOverview> {
    if (!this.enabled) return { enabled: false, self: null, peers: [] };
    const pending = await this.store.countOutbox();
    const direct: SiteOverview[] = this.links.list().map(({ lastError: _lastError, status: linkStatus, ...peer }) => ({
      ...peer,
      ...this.reachability(peer.siteCode),
      linkStatus,
      pendingEvents: pending.get(peer.siteCode) ?? 0,
      ...this.directorySyncOf(peer.siteCode),
      introducedBy: this.introducerOf(peer.siteCode),
    }));
    // Sites reached (or once reached) only through other sites
    const indirectCodes = new Set([...Array.from(this.routing.all().keys()), ...Array.from(this.reported.keys())]);
    const indirect: SiteOverview[] = Array.from(indirectCodes)
      .filter((site) => !this.links.has(site) && site !== this.siteCode)
      .sort()
      .map((siteCode) => ({
        siteCode,
        siteName: this.siteName(siteCode),
        ...this.reachability(siteCode),
        linkStatus: null,
        lastSeenAt: null,
        clockOffsetMs: null,
        pendingEvents: pending.get(siteCode) ?? 0,
        ...this.directorySyncOf(siteCode),
        introducedBy: null,
        introduction: this.introductionStateOf?.(siteCode) ?? null,
      }));
    return {
      enabled: true,
      self: { siteCode: this.siteCode, siteName: this.config.siteName },
      peers: [...direct, ...indirect],
    };
  }

  private directorySyncOf(site: string): { directorySyncedAt: string | null; personnelCount: number | null } {
    const last = this.lastDirectorySync.get(site);
    return {
      directorySyncedAt: last ? new Date(last.at).toISOString() : null,
      personnelCount: last?.count ?? null,
    };
  }

  /** Presence of a shadow user as seen from this site. */
  getRemotePresence(user: { id: number; homeSite: string | null }): { status: 'online' | 'offline'; siteStatus: LinkStatus } | null {
    if (!user.homeSite) return null;
    const siteStatus = this.reachability(user.homeSite).status;
    const online = siteStatus === 'connected' && this.remoteOnline.has(user.id);
    return { status: online ? 'online' : 'offline', siteStatus };
  }

  // ─── Identity ───

  private async toUserRefs(userIds: number[]): Promise<Map<number, UserRef>> {
    const info = await this.store.getUsersSiteInfo(userIds);
    const refs = new Map<number, UserRef>();
    for (const [id, { homeSite, remoteUserId }] of Array.from(info.entries())) {
      if (!homeSite) refs.set(id, { site: this.siteCode, id });
      else if (remoteUserId) refs.set(id, { site: homeSite, id: remoteUserId });
    }
    return refs;
  }

  private async userRef(userId: number): Promise<UserRef | null> {
    const cached = this.userRefCache.get(userId);
    if (cached) return cached;
    const ref = (await this.toUserRefs([userId])).get(userId) ?? null;
    if (ref) this.userRefCache.set(userId, ref);
    return ref;
  }

  private memberRef(member: MemberSiteInfo): UserRef | null {
    if (!member.homeSite) return { site: this.siteCode, id: member.userId };
    return member.remoteUserId ? { site: member.homeSite, id: member.remoteUserId } : null;
  }

  /** Local user id for a reference, creating a shadow for remote users. Null for unknown local ids. */
  private async resolveUserRef(ref: UserRef): Promise<number | null> {
    if (ref.site === this.siteCode) {
      return (await this.store.isLocalUser(ref.id)) ? ref.id : null;
    }
    return this.store.ensureShadowUser(ref.site, ref.id);
  }

  /** Same id on every site for the direct chat between two users, so both copies match up. */
  static directChatGlobalId(a: UserRef, b: UserRef): string {
    const key = [`${a.site}:${a.id}`, `${b.site}:${b.id}`].sort().join('|');
    const hex = crypto.createHash('sha256').update(`vcomm-direct-chat|${key}`).digest('hex');
    // Format as an RFC 4122 name-based UUID (version 5 layout)
    const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }

  /**
   * Called after a direct chat is created. If it involves a remote user it takes the deterministic
   * cross-site id; returns the id of the conversation to use (an existing copy may win).
   */
  async assignDirectChatGlobalId(conversationId: number, userA: number, userB: number): Promise<number> {
    if (!this.enabled) return conversationId;
    const refs = await this.toUserRefs([userA, userB]);
    const a = refs.get(userA);
    const b = refs.get(userB);
    if (!a || !b || (a.site === this.siteCode && b.site === this.siteCode)) return conversationId;
    return this.store.assignGlobalId(conversationId, FederationService.directChatGlobalId(a, b));
  }

  // ─── Outgoing ───

  /**
   * Every other site with members in the conversation. A site that cannot be reached right now
   * (no direct link and no route) still gets its events queued: they go out once it is reachable.
   */
  private remoteSitesOf(members: MemberSiteInfo[]): string[] {
    const sites = new Set<string>();
    for (const member of members) {
      if (member.homeSite && member.homeSite !== this.siteCode) sites.add(member.homeSite);
    }
    return Array.from(sites);
  }

  private describe(conversation: Conversation, members: MemberSiteInfo[]): ConversationDescriptor {
    return {
      globalId: conversation.globalId,
      isGroup: !!conversation.isGroup,
      name: conversation.name,
      description: conversation.description,
      classification: conversation.classification,
      ownerSite: conversation.homeSite ?? this.siteCode,
      members: members.flatMap((member) => {
        const user = this.memberRef(member);
        return user ? [{ user, role: member.role }] : [];
      }),
      updatedAt: (conversation.updatedAt ?? conversation.createdAt ?? new Date()).toISOString(),
    };
  }

  private async enqueue(sites: string[], build: () => Omit<FederationEvent, 'id'>): Promise<void> {
    for (const site of sites) {
      // One event id per destination: the outbox keys on it
      const event = { ...build(), id: crypto.randomUUID() } as FederationEvent;
      await this.store.enqueue(site, event);
    }
    for (const site of sites) void this.flushOutbox(site);
  }

  /**
   * Queue a message written here for every other site that has members in its conversation.
   * Returns true when it has to reach another site (its status is then "pending").
   */
  async publishMessage(message: Message): Promise<boolean> {
    if (!this.enabled || !message.conversationId) return false;
    const conversation = await this.store.getConversation(message.conversationId);
    if (!conversation) return false;

    const members = await this.store.getMembersWithSite(conversation.id);
    const sites = this.remoteSitesOf(members);
    if (sites.length === 0) return false;

    const [senderRef] = Array.from((await this.toUserRefs([message.senderId])).values());
    if (!senderRef) return false;

    const replyTo = message.replyToId ? await this.store.getMessage(message.replyToId) : undefined;
    const federated: FederatedMessage = {
      globalId: message.globalId,
      sender: senderRef,
      content: message.content,
      classification: message.classification,
      hasAttachment: !!message.hasAttachment,
      attachmentType: message.attachmentType,
      attachmentUrl: message.attachmentUrl,
      attachmentName: message.attachmentName,
      attachmentSize: message.attachmentSize,
      attachmentThumbnailUrl: message.attachmentThumbnailUrl,
      replyToGlobalId: replyTo?.globalId ?? null,
      createdAt: (message.createdAt ?? new Date()).toISOString(),
    };
    const descriptor = this.describe(conversation, members);

    await this.store.setDeliveryStatus(message.id, 'pending');
    await this.enqueue(sites, () => ({ type: 'message.new', payload: { conversation: descriptor, message: federated } }));
    return true;
  }

  async publishMessageDeleted(message: Message): Promise<void> {
    if (!this.enabled || !message.conversationId || message.originSite) return;
    const sites = this.remoteSitesOf(await this.store.getMembersWithSite(message.conversationId));
    await this.enqueue(sites, () => ({ type: 'message.deleted', payload: { globalId: message.globalId } }));
  }

  /** Send the conversation's current details and members to every site involved. */
  async publishConversation(conversationId: number, extraSites: string[] = []): Promise<void> {
    if (!this.enabled) return;
    const conversation = await this.store.getConversation(conversationId);
    if (!conversation) return;

    const members = await this.store.getMembersWithSite(conversationId);
    const sites = new Set([...this.remoteSitesOf(members), ...extraSites.filter((site) => site !== this.siteCode)]);
    if (sites.size === 0) return;

    const descriptor = this.describe(conversation, members);
    await this.enqueue(Array.from(sites), () => ({ type: 'conversation.upsert', payload: descriptor }));
  }

  /** Site a user belongs to (null for local users); used to notify a removed member's site. */
  async siteOfUser(userId: number): Promise<string | null> {
    const info = await this.store.getUsersSiteInfo([userId]);
    return info.get(userId)?.homeSite ?? null;
  }

  async publishRead(conversationId: number, readerId: number): Promise<void> {
    if (!this.enabled) return;
    const conversation = await this.store.getConversation(conversationId);
    if (!conversation) return;
    const sites = this.remoteSitesOf(await this.store.getMembersWithSite(conversationId));
    if (sites.length === 0) return;
    const reader = (await this.toUserRefs([readerId])).get(readerId);
    if (!reader) return;
    await this.enqueue(sites, () => ({
      type: 'conversation.read',
      payload: { conversationGlobalId: conversation.globalId, reader },
    }));
  }

  async publishDelivered(originSite: string, globalIds: string[]): Promise<void> {
    if (!this.enabled || originSite === this.siteCode) return;
    for (let i = 0; i < globalIds.length; i += 500) {
      const chunk = globalIds.slice(i, i + 500);
      await this.enqueue([originSite], () => ({ type: 'message.delivered', payload: { globalIds: chunk } }));
    }
  }

  async publishTyping(conversationId: number, userId: number, isTyping: boolean): Promise<void> {
    if (!this.enabled) return;
    const conversation = await this.store.getConversation(conversationId);
    if (!conversation) return;
    const sites = this.remoteSitesOf(await this.store.getMembersWithSite(conversationId));
    if (sites.length === 0) return;
    const user = (await this.toUserRefs([userId])).get(userId);
    if (!user) return;
    for (const site of sites) {
      this.sendEphemeral(site, { type: 'typing', payload: { conversationGlobalId: conversation.globalId, user, isTyping } });
    }
  }

  publishPresence(userId: number, status: 'online' | 'offline'): void {
    if (!this.enabled) return;
    for (const site of this.reachableSites()) {
      this.sendEphemeral(site, { type: 'presence', payload: { user: { site: this.siteCode, id: userId }, status } });
    }
  }

  /** Fire-and-forget: presence/typing are worthless once stale, so they are never queued. */
  private sendEphemeral(site: string, event: Omit<FederationEvent, 'id'>): void {
    if (!this.isReachable(site)) return;
    this.deliver(site, [{ ...event, id: crypto.randomUUID() }]).catch(() => {
      // Ignored: the next directory sync corrects presence
    });
  }

  /**
   * Send events to `site`: over the direct link, or to the next site on the route, which passes
   * them on. Either way the answer holds the destination's own results.
   */
  private async deliver(site: string, events: unknown[]): Promise<EventResult[]> {
    const { status, via } = this.reachability(site);
    if (status !== 'connected') throw new FederationRequestError(`${site} is not reachable`);
    if (!via) {
      const response = await this.links.request<{ results: EventResult[] }>(site, 'POST', `${FEDERATION_API_PREFIX}/events`, { events });
      return response?.results ?? [];
    }
    const hops = this.routing.get(site)?.hops ?? MAX_HOPS;
    const envelope: RelayEnvelope = { origin: this.siteCode, to: site, ttl: MAX_HOPS, events };
    // Each hop waits for the next one, so allow one request timeout per hop
    const response = await this.links.request<{ results: EventResult[] }>(via, 'POST', RELAY_PATH, envelope, this.config.requestTimeoutMs * hops);
    return response?.results ?? [];
  }

  /**
   * A peer passes on events written by `envelope.origin` for `envelope.to`: handle them when they
   * are for this site, otherwise forward them one hop further and return the destination's answer.
   * Nothing is stored here; when the destination cannot be reached the origin keeps and retries them.
   */
  async relay(fromPeer: string, envelope: RelayEnvelope): Promise<EventResult[]> {
    if (envelope.origin === this.siteCode) throw new RelayError(400, 'events came back to their origin');
    if (envelope.to === this.siteCode) return this.handleEvents(envelope.origin, envelope.events);
    if (envelope.ttl <= 1) throw new RelayError(508, `hop limit reached before ${envelope.to}`);

    const { status, via } = this.reachability(envelope.to);
    const next = via ?? envelope.to;
    if (status !== 'connected' || next === fromPeer || next === envelope.origin) {
      throw new RelayError(503, `${envelope.to} is not reachable from ${this.siteCode}`);
    }
    const hops = via ? (this.routing.get(envelope.to)?.hops ?? MAX_HOPS) : 1;
    try {
      const response = await this.links.request<{ results: EventResult[] }>(
        next, 'POST', RELAY_PATH, { ...envelope, ttl: envelope.ttl - 1 }, this.config.requestTimeoutMs * hops,
      );
      return response?.results ?? [];
    } catch (error) {
      throw new RelayError(502, `relay to ${envelope.to} through ${next} failed: ${(error as Error).message}`);
    }
  }

  // ─── Calls ───

  /**
   * Forward a 1:1 call message for `toUserId` when that user belongs to another site.
   * A new call needs a connected link. Signals of a call in progress are still sent while the link
   * is only "connecting", so a short drop on the inter-site link does not break a running call.
   */
  async relayCallSignal(toUserId: number, fromUserId: number, message: WebSocketMessage): Promise<CallRelayResult> {
    if (!this.enabled) return 'local';
    try {
      const to = await this.userRef(toUserId);
      if (!to || to.site === this.siteCode) return 'local';

      const siteStatus = this.reachability(to.site).status;
      const reachable = message.type === 'incoming_call' ? siteStatus === 'connected' : siteStatus !== 'disconnected';
      if (!reachable) return 'site_unreachable';

      const from = await this.userRef(fromUserId);
      if (!from || from.site !== this.siteCode) {
        console.warn(`[Federation] Call signal from non-local user ${fromUserId} not relayed`);
        return 'site_unreachable';
      }

      const signal = toCallSignal(message, await this.callSignalRefs(message));
      if (!signal) {
        console.warn(`[Federation] Invalid ${message.type} for call ${message.payload?.callId} not relayed`);
        return 'site_unreachable';
      }

      this.queueCallSignal(to.site, { id: crypto.randomUUID(), type: 'call.signal', payload: { from, to, signal } });
      return 'relayed';
    } catch (error) {
      console.error('[Federation] Failed to relay call signal:', error);
      return 'site_unreachable';
    }
  }

  /** References for the site-local ids a call message carries. */
  private async callSignalRefs(message: WebSocketMessage): Promise<{ caller?: UserRef; conversationGlobalId?: string | null }> {
    const payload = message.payload ?? {};
    const refs: { caller?: UserRef; conversationGlobalId?: string | null } = {};

    const callerUserId = Number(payload.callerUserId);
    if (Number.isInteger(callerUserId) && callerUserId > 0) {
      refs.caller = (await this.userRef(callerUserId)) ?? undefined;
    }

    if ('conversationId' in payload) {
      const conversationId = Number(payload.conversationId);
      const conversation = Number.isInteger(conversationId) && conversationId > 0
        ? await this.store.getConversation(conversationId)
        : undefined;
      refs.conversationGlobalId = conversation?.globalId ?? null;
    }
    return refs;
  }

  // ─── Group calls ───
  //
  // The site that owns a group conversation (its homeSite) runs its call room. Commands of users
  // of other sites are forwarded to it; the room's messages for them come back to their site.
  // Offer/answer/ICE go straight between the two participants' sites. Like 1:1 call signals these
  // are sent in order and never queued in the outbox.

  /** Site that owns a conversation, when it is not this one. */
  async ownerSiteOf(conversationId: number): Promise<string | null> {
    if (!this.enabled) return null;
    const conversation = await this.store.getConversation(conversationId);
    const owner = conversation?.homeSite;
    return owner && owner !== this.siteCode ? owner : null;
  }

  /** Remote (shadow) users who are online on a connected site (presence snapshot). */
  onlineRemoteUserIds(): number[] {
    return Array.from(this.remoteOnline.keys()).filter((userId) => this.isRemoteUserOnline(userId));
  }

  /** A remote (shadow) user is online and their site is connected. */
  isRemoteUserOnline(userId: number): boolean {
    const site = this.remoteOnline.get(userId);
    return !!site && this.reachability(site).status === 'connected';
  }

  /**
   * Send a local user's group call command to the site that runs the group's calls. Starting or
   * joining needs a connected link; leaving still goes out while the link is only "connecting".
   */
  async forwardGroupCommand(ownerSite: string, conversationId: number, fromUserId: number, message: WebSocketMessage): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const status = this.reachability(ownerSite).status;
      const needsLink = message.type === 'start_group_call' || message.type === 'join_group_call';
      if (needsLink ? status !== 'connected' : status === 'disconnected') return false;

      const [conversation, from] = await Promise.all([
        this.store.getConversation(conversationId),
        this.userRef(fromUserId),
      ]);
      if (!conversation || !from || from.site !== this.siteCode) return false;

      const command = toGroupCallCommand(message, from, conversation.globalId);
      if (!command) {
        console.warn(`[Federation] Invalid ${message.type} for group ${conversationId} not forwarded`);
        return false;
      }
      this.queueCallSignal(ownerSite, { id: crypto.randomUUID(), type: 'group_call.command', payload: command });
      return true;
    } catch (error) {
      console.error('[Federation] Failed to forward group call command:', error);
      return false;
    }
  }

  /** Send a group call message for `toUserId` to their site when they belong to another one. */
  async relayGroupSignal(toUserId: number, message: WebSocketMessage, conversationId: number | null): Promise<CallRelayResult> {
    if (!this.enabled) return 'local';
    try {
      const to = await this.userRef(toUserId);
      if (!to || to.site === this.siteCode) return 'local';

      const status = this.reachability(to.site).status;
      const reachable = message.type === 'incoming_group_call' ? status === 'connected' : status !== 'disconnected';
      if (!reachable) return 'site_unreachable';

      const conversation = conversationId ? await this.store.getConversation(conversationId) : undefined;
      const signal = await toGroupSignal(message, conversation?.globalId ?? null, (ids) => this.toUserRefs(ids));
      if (!signal) return 'site_unreachable';

      this.queueCallSignal(to.site, { id: crypto.randomUUID(), type: 'group_call.signal', payload: { to, signal } });
      return 'relayed';
    } catch (error) {
      console.error('[Federation] Failed to relay group call message:', error);
      return 'site_unreachable';
    }
  }

  private queueCallSignal(site: string, event: FederationEvent): void {
    const queue = this.callSignalQueues.get(site) ?? [];
    queue.push(event);
    this.callSignalQueues.set(site, queue);
    if (!this.callSignalSending.has(site)) void this.sendCallSignals(site);
  }

  /** Signals are never queued in the outbox: a call that cannot connect now has no use for them later. */
  private async sendCallSignals(site: string): Promise<void> {
    this.callSignalSending.add(site);
    try {
      let queue: FederationEvent[] | undefined;
      while ((queue = this.callSignalQueues.get(site)) && queue.length > 0) {
        const events = queue.splice(0, CALL_SIGNAL_BATCH);
        try {
          for (const result of await this.deliver(site, events)) {
            if (!result.ok) console.warn(`[Federation] ${site} rejected call signal ${result.id}: ${result.error}`);
          }
        } catch (error) {
          console.warn(`[Federation] ${events.length} call signal(s) to ${site} lost: ${(error as Error).message}`);
        }
      }
    } finally {
      this.callSignalSending.delete(site);
    }
  }

  /** Deliver queued events to a site, oldest first, while it is reachable (directly or via a route). */
  async flushOutbox(site: string): Promise<void> {
    if (this.flushing.has(site) || !this.isReachable(site)) return;
    this.flushing.add(site);
    try {
      while (this.isReachable(site)) {
        const batch = await this.store.takeBatch(site, this.config.outboxBatchSize);
        if (batch.length === 0) break;

        let results: EventResult[];
        try {
          results = await this.deliver(site, batch.map((entry) => entry.payload));
        } catch (error) {
          const message = (error as Error).message;
          await this.store.recordOutboxFailure(batch.map((entry) => entry.id), message);
          const expired = batch.filter((entry) => entry.attempts + 1 >= MAX_OUTBOX_ATTEMPTS);
          if (expired.length > 0) {
            console.error(`[Federation] Dropping ${expired.length} event(s) for ${site} after ${MAX_OUTBOX_ATTEMPTS} attempts: ${message}`);
            await this.store.removeFromOutbox(expired.map((entry) => entry.id));
          }
          break;
        }

        const resultById = new Map(results.map((result) => [result.id, result]));
        const done: number[] = [];
        for (const entry of batch) {
          const result = resultById.get(entry.eventId);
          if (!result) continue; // not processed by the peer: retried on the next flush
          done.push(entry.id);
          if (!result.ok) {
            console.error(`[Federation] ${site} rejected ${entry.eventType} ${entry.eventId}: ${result.error}`);
            continue;
          }
          await this.onEventAccepted(entry.payload as FederationEvent, result);
        }
        await this.store.removeFromOutbox(done);
        if (done.length === 0) break;
      }
    } catch (error) {
      console.error(`[Federation] Outbox flush to ${site} failed:`, error);
    } finally {
      this.flushing.delete(site);
    }
  }

  private async onEventAccepted(event: FederationEvent, result: EventResult): Promise<void> {
    if (event.type !== 'message.new') return;
    const message = await this.store.findMessageByGlobalId(event.payload.message.globalId);
    if (message && !message.originSite) await this.status.onRemoteAccepted([message], !!result.delivered);
  }

  // ─── Site lifecycle ───

  /** A site became reachable, unreachable, or is now reached another way. */
  private async onSiteStatus(site: string, now: Reachability, before: Reachability | undefined): Promise<void> {
    const { status, via } = now;
    const peer = this.links.list().find((p) => p.siteCode === site);
    this.realtime?.broadcastToAll({
      type: 'site_status',
      payload: { siteCode: site, siteName: this.siteName(site), status, via, lastSeenAt: peer?.lastSeenAt ?? null },
    });
    if (before && (before.status !== status || before.via !== via)) {
      console.log(`[Federation] ${site}: ${before.status}${before.via ? ` via ${before.via}` : ''} → ${status}${via ? ` via ${via}` : ''}`);
    }

    if (status === 'connected') {
      // Direct link: the heartbeat that follows syncs the directory and drains the outbox.
      // Through another site: no heartbeat of its own, so do it now.
      if (via) {
        await this.syncDirectoryIfStale(site, this.routing.get(site)?.directoryVersion ?? null);
        await this.flushOutbox(site);
      }
    } else if (status === 'disconnected') {
      // The site is unreachable: nobody there can be shown as online any more
      for (const [userId, userSite] of Array.from(this.remoteOnline.entries())) {
        if (userSite === site) this.setRemotePresence(userId, site, 'offline');
      }
      // ...and calls still ringing with its users can no longer be answered
      try {
        const shadowIds = new Set(await this.store.getShadowUserIdsForSite(site));
        await this.realtime?.failRingingCallsWith(shadowIds);
        // Its users drop out of the group calls run here; the calls it runs are gone for us
        await this.realtime?.dropGroupCallsWithSite(site, shadowIds);
      } catch (error) {
        console.error(`[Federation] Failed to end ringing calls with ${site}:`, error);
      }
    }
  }

  private async onHeartbeat(site: string, hello: HelloResponse): Promise<void> {
    this.helloVersions.set(site, hello.directoryVersion);
    const routes = routeEntrySchema.array().safeParse(hello.routes ?? []);
    this.routing.setAdvertised(site, routes.success ? routes.data : []);
    this.refreshRoutes();

    await this.syncDirectoryIfStale(site, hello.directoryVersion);
    await this.flushOutbox(site);

    // Sites reached through this peer: refresh their directory when it changed, send what waits
    for (const [routedSite, route] of Array.from(this.routing.all().entries())) {
      if (route.via !== site) continue;
      await this.syncDirectoryIfStale(routedSite, route.directoryVersion);
      void this.flushOutbox(routedSite);
    }
  }

  private async syncDirectoryIfStale(site: string, version: string | null): Promise<void> {
    const last = this.lastDirectorySync.get(site);
    const stale = !last
      || (version !== null && last.version !== version)
      || Date.now() - last.at >= this.config.directorySyncIntervalMs;
    if (stale) await this.syncDirectory(site, version);
  }

  // ─── Directory & presence ───

  /** Local users as published to peers. */
  async getDirectory(): Promise<DirectoryUser[]> {
    const clients = this.realtime?.getClients();
    const users = await this.store.getLocalDirectory();
    return users.map((user) => ({ ...user, online: !!clients?.get(user.id)?.size }));
  }

  /**
   * Directory asked for by a peer: this site's own users, or (`site` given) the users of a site
   * this server knows, so a peer that is not paired with that site can still list them.
   */
  async getDirectoryOf(site: string | undefined): Promise<DirectoryUser[]> {
    if (!site || site === this.siteCode) return this.getDirectory();
    const users = await this.store.getShadowDirectory(site);
    return users.map(({ shadowId, ...user }) => ({ ...user, online: this.remoteOnline.has(shadowId) }));
  }

  getDirectoryVersion(): Promise<string> {
    return this.store.getDirectoryVersion();
  }

  async syncDirectory(site: string, version: string | null = null): Promise<void> {
    if (this.directorySyncing.has(site)) return;
    const { status, via } = this.reachability(site);
    if (status !== 'connected') return;
    this.directorySyncing.add(site);
    try {
      const raw = via
        ? await this.links.request<unknown>(via, 'GET', `${FEDERATION_API_PREFIX}/users?site=${encodeURIComponent(site)}`)
        : await this.links.request<unknown>(site, 'GET', `${FEDERATION_API_PREFIX}/users`);
      const users = directoryUserSchema.array().parse(raw);
      const onlineNow = new Set<number>();

      // One personnel that cannot be saved (e.g. a constraint left in an old database) must not
      // keep every other personnel of that site out of the list
      let failed = 0;
      for (const user of users) {
        try {
          const shadowId = await this.store.upsertShadowUser(site, user);
          if (user.online) onlineNow.add(shadowId);
        } catch (error) {
          failed++;
          if (failed <= 3) {
            console.warn(`[Federation] Could not save ${user.callsign} (${user.nrp}) from ${site}: ${(error as Error).message}`);
          }
        }
      }
      if (failed > 0) console.warn(`[Federation] ${failed} of ${users.length} personnel from ${site} could not be saved`);
      for (const shadowId of await this.store.getShadowUserIdsForSite(site)) {
        this.setRemotePresence(shadowId, site, onlineNow.has(shadowId) ? 'online' : 'offline');
      }
      this.lastDirectorySync.set(site, { at: Date.now(), version, count: users.length - failed });
      console.log(`[Federation] Directory synced from ${site}${via ? ` (via ${via})` : ''}: ${users.length} user(s), ${onlineNow.size} online`);
    } catch (error) {
      console.warn(`[Federation] Directory sync from ${site} failed: ${(error as Error).message}`);
    } finally {
      this.directorySyncing.delete(site);
    }
  }

  private setRemotePresence(shadowId: number, site: string, status: 'online' | 'offline'): void {
    const wasOnline = this.remoteOnline.has(shadowId);
    if (status === 'online') this.remoteOnline.set(shadowId, site);
    else this.remoteOnline.delete(shadowId);
    if (wasOnline !== (status === 'online')) {
      this.realtime?.broadcastToAll({ type: 'user_status', payload: { userId: shadowId, status } });
    }
  }

  // ─── Incoming ───

  /**
   * Process a batch written by `originSite`: the peer that sent it, or the site at the start of a
   * relay (see relay()). Throws on unexpected errors so the sender retries the batch.
   */
  async handleEvents(originSite: string, rawEvents: unknown[]): Promise<EventResult[]> {
    const results: EventResult[] = [];
    for (const raw of rawEvents) {
      const parsed = federationEventSchema.safeParse(raw);
      const id = typeof (raw as any)?.id === 'string' ? (raw as any).id : 'unknown';
      if (!parsed.success) {
        results.push({ id, ok: false, error: `invalid event: ${parsed.error.issues[0]?.message}` });
        continue;
      }
      try {
        const delivered = await this.handleEvent(originSite, parsed.data);
        results.push({ id, ok: true, delivered });
      } catch (error) {
        if (!(error instanceof FederationEventError)) throw error;
        results.push({ id, ok: false, error: error.message });
      }
    }
    return results;
  }

  private assertFromSender(originSite: string, ref: UserRef): void {
    if (ref.site !== originSite) {
      throw new FederationEventError(`site ${originSite} cannot act for a user of site ${ref.site}`);
    }
  }

  private async handleEvent(originSite: string, event: FederationEvent): Promise<boolean | undefined> {
    switch (event.type) {
      case 'message.new':
        return this.receiveMessage(originSite, event.payload.conversation, event.payload.message);

      case 'message.deleted': {
        const message = await this.store.findMessageByGlobalId(event.payload.globalId);
        if (!message || message.isDeleted) return;
        if (message.originSite !== originSite) throw new FederationEventError('only the origin site can delete a message');
        await this.storage.deleteMessage(message.id);
        if (message.conversationId) {
          await this.realtime?.broadcastToConversation(message.conversationId, {
            type: 'message_deleted',
            payload: { messageId: message.id, conversationId: message.conversationId, deletedByUserId: message.senderId },
          });
        }
        return;
      }

      case 'message.delivered': {
        const messages = (await this.store.findMessagesByGlobalIds(event.payload.globalIds)).filter((m) => !m.originSite);
        await this.status.onRemoteDelivered(messages);
        return;
      }

      case 'conversation.read': {
        this.assertFromSender(originSite, event.payload.reader);
        const conversation = await this.store.findConversationByGlobalId(event.payload.conversationGlobalId);
        if (!conversation) return;
        const readerId = await this.resolveUserRef(event.payload.reader);
        if (readerId) await this.status.applyRead(conversation.id, readerId);
        return;
      }

      case 'conversation.upsert': {
        const { conversation, changed } = await this.applyConversation(originSite, event.payload, true);
        if (changed && conversation.isGroup) {
          await this.realtime?.broadcastGroupUpdate(conversation.id, 'federation_sync', { conversationId: conversation.id });
        }
        return;
      }

      case 'introduce.offer':
      case 'introduce.answer': {
        if (originSite === this.siteCode) throw new FederationEventError('an introduction cannot come from this site');
        const handler = this.onIntroductionEvent;
        if (!handler) throw new FederationEventError('introductions are not handled on this site');
        const hook: IntroductionEventFor = event.type === 'introduce.offer'
          ? { type: 'offer', payload: event.payload }
          : { type: 'answer', payload: event.payload };
        // Handled after this request returns: an answer may first test the other site's address
        setImmediate(() => {
          handler(originSite, hook).catch((error) => console.warn(`[Federation] Introduction from ${originSite} failed:`, error));
        });
        return;
      }

      case 'presence': {
        this.assertFromSender(originSite, event.payload.user);
        const shadowId = await this.store.findShadowUserId(originSite, event.payload.user.id);
        if (shadowId) this.setRemotePresence(shadowId, originSite, event.payload.status);
        return;
      }

      case 'typing': {
        this.assertFromSender(originSite, event.payload.user);
        const [conversation, userId] = await Promise.all([
          this.store.findConversationByGlobalId(event.payload.conversationGlobalId),
          this.store.findShadowUserId(originSite, event.payload.user.id),
        ]);
        if (conversation && userId) {
          await this.realtime?.broadcastToConversation(conversation.id, {
            type: 'typing',
            payload: { userId, conversationId: conversation.id, isTyping: event.payload.isTyping },
          });
        }
        return;
      }

      case 'call.signal': {
        const { from, to, signal } = event.payload;
        this.assertFromSender(originSite, from);
        if (to.site !== this.siteCode || !(await this.store.isLocalUser(to.id))) {
          throw new FederationEventError('call target is not a user of this site');
        }
        const fromUserId = await this.store.ensureShadowUser(from.site, from.id);

        // In a 1:1 call the caller is one of the two parties; anything else is ignored
        const isCaller = (ref: UserRef) => signal.caller?.site === ref.site && signal.caller?.id === ref.id;
        let callerUserId: number | null = null;
        if (isCaller(from)) callerUserId = fromUserId;
        else if (isCaller(to)) callerUserId = to.id;

        const conversation = signal.conversationGlobalId
          ? await this.store.findConversationByGlobalId(signal.conversationGlobalId)
          : undefined;

        const message = fromCallSignal(signal, { fromUserId, callerUserId, conversationId: conversation?.id ?? null });
        await this.realtime?.receiveCallSignal(to.id, fromUserId, message);
        return;
      }

      case 'group_call.command': {
        // A user of another site acts on a group call this site runs
        const command = event.payload;
        this.assertFromSender(originSite, command.from);
        const conversation = await this.store.findConversationByGlobalId(command.conversationGlobalId);
        if (!conversation || !conversation.isGroup) throw new FederationEventError('unknown group');
        if (conversation.homeSite) throw new FederationEventError('this site does not run calls of this group');

        const fromUserId = await this.store.ensureShadowUser(command.from.site, command.from.id);
        if (!(await this.storage.getConversationMembership(fromUserId, conversation.id))) {
          throw new FederationEventError('sender is not a member of the group');
        }
        await this.realtime?.receiveGroupCommand(fromUserId, fromGroupCallCommand(command, { fromUserId, conversationId: conversation.id }));
        return;
      }

      case 'group_call.signal': {
        const { to, signal } = event.payload;
        if (to.site !== this.siteCode || !(await this.store.isLocalUser(to.id))) {
          throw new FederationEventError('group call target is not a user of this site');
        }
        const conversation = signal.conversationGlobalId
          ? await this.store.findConversationByGlobalId(signal.conversationGlobalId)
          : undefined;

        if (isGroupPeerSignalType(signal.type)) {
          // Offer/answer/ICE: only a site's own users can send them
          if (!signal.fromUserId) throw new FederationEventError('group signal without sender');
          this.assertFromSender(originSite, signal.fromUserId);
        } else if (!conversation || conversation.homeSite !== originSite) {
          // Room messages: only the site that owns the group runs its calls
          throw new FederationEventError(`site ${originSite} does not run calls of this group`);
        }

        const message = await fromGroupSignal(signal, {
          conversationId: conversation?.id ?? null,
          resolve: (ref) => this.resolveUserRef(ref),
        });
        await this.realtime?.receiveGroupSignal(to.id, message, conversation?.id ?? null, originSite);
        return;
      }

      default:
        if (EPHEMERAL_EVENT_TYPES.has((event as FederationEvent).type)) return;
        throw new FederationEventError(`unsupported event type ${(event as FederationEvent).type}`);
    }
  }

  /**
   * Create or update the local copy of a conversation.
   * `authoritative` (conversation.upsert) replaces details and the member list; a descriptor that
   * only accompanies a message may create the conversation or add members, never remove any.
   */
  private async applyConversation(
    originSite: string,
    descriptor: ConversationDescriptor,
    authoritative: boolean,
  ): Promise<{ conversation: Conversation; changed: boolean }> {
    if (!descriptor.members.some((member) => member.user.site === originSite)) {
      throw new FederationEventError('a site can only share conversations its own users are in');
    }

    const resolved: { userId: number; role: string; site: string }[] = [];
    for (const member of descriptor.members) {
      const userId = await this.resolveUserRef(member.user);
      if (userId) resolved.push({ userId, role: member.role, site: member.user.site });
    }
    if (!resolved.some((member) => member.site === this.siteCode)) {
      throw new FederationEventError('conversation has no members on this site');
    }

    const existing = await this.store.findConversationByGlobalId(descriptor.globalId);
    const desired = resolved.map(({ userId, role }) => ({ userId, role }));

    if (!existing) {
      const creator = resolved.find((member) => member.site === descriptor.ownerSite) ?? resolved[0];
      const conversation = await this.store.createConversation({
        globalId: descriptor.globalId,
        homeSite: descriptor.ownerSite === this.siteCode ? null : descriptor.ownerSite,
        isGroup: descriptor.isGroup,
        name: descriptor.name,
        description: descriptor.description,
        classification: descriptor.classification,
        createdById: creator.userId,
        updatedAt: new Date(descriptor.updatedAt),
      });
      await this.store.setConversationMembers(conversation.id, desired);
      return { conversation, changed: true };
    }

    if (!descriptor.isGroup) return { conversation: existing, changed: false };

    if (authoritative) {
      await this.store.updateConversationMeta(existing.id, {
        name: descriptor.name,
        description: descriptor.description,
        classification: descriptor.classification,
        updatedAt: new Date(),
      });
      await this.store.setConversationMembers(existing.id, desired);
      return { conversation: existing, changed: true };
    }

    const currentIds = new Set((await this.store.getMembersWithSite(existing.id)).map((m) => m.userId));
    const missing = desired.filter((member) => !currentIds.has(member.userId));
    for (const member of missing) {
      await this.storage.addConversationMember(member.userId, existing.id, member.role);
    }
    return { conversation: existing, changed: missing.length > 0 };
  }

  /** Store a message written on another site and push it to local members. Returns "delivered". */
  private async receiveMessage(originSite: string, descriptor: ConversationDescriptor, incoming: FederatedMessage): Promise<boolean> {
    this.assertFromSender(originSite, incoming.sender);

    const duplicate = await this.store.findMessageByGlobalId(incoming.globalId);
    if (duplicate) return duplicate.deliveryStatus === 'delivered';

    const { conversation } = await this.applyConversation(originSite, descriptor, false);
    const senderId = await this.resolveUserRef(incoming.sender);
    if (!senderId) throw new FederationEventError('unknown sender');

    const replyTo = incoming.replyToGlobalId ? await this.store.findMessageByGlobalId(incoming.replyToGlobalId) : undefined;
    const message = await this.storage.createMessage(
      {
        content: incoming.content,
        senderId,
        conversationId: conversation.id,
        classification: incoming.classification,
        hasAttachment: incoming.hasAttachment,
        attachmentType: incoming.attachmentType,
        attachmentUrl: this.proxiedUploadUrl(originSite, incoming.attachmentUrl),
        attachmentName: incoming.attachmentName,
        attachmentSize: incoming.attachmentSize,
        attachmentThumbnailUrl: this.proxiedUploadUrl(originSite, incoming.attachmentThumbnailUrl),
        replyToId: replyTo?.id,
      },
      {
        globalId: incoming.globalId,
        originSite: originSite,
        // On this server's clock: the other site's clock may be minutes off (no internet, no NTP),
        // which would put its messages before or after ours in the wrong order
        createdAt: toLocalTime(Date.parse(incoming.createdAt), this.links.clockOffsetMs(originSite)),
      },
    );

    const members = await this.store.getMembersWithSite(conversation.id);
    const localRecipients = members.filter((m) => !m.homeSite && m.userId !== senderId).map((m) => m.userId);
    const clients = this.realtime?.getClients();
    const delivered = localRecipients.some((id) => !!clients?.get(id)?.size);
    if (delivered) await this.store.advanceDeliveryStatus([message.id], 'delivered');

    const sender = await this.storage.getUser(senderId);
    const senderName = sender?.callsign || sender?.fullName || 'Someone';
    await this.realtime?.broadcastToConversation(conversation.id, {
      type: 'new_message',
      payload: {
        ...message,
        deliveryStatus: delivered ? 'delivered' : message.deliveryStatus,
        conversationId: conversation.id,
        senderName,
        senderId,
        senderSite: originSite,
      },
    });

    const preview = incoming.content || (incoming.hasAttachment ? `[${incoming.attachmentType ?? 'file'}]` : '');
    for (const recipientId of localRecipients) {
      try {
        await notificationService.notifyMessage(
          recipientId, senderName, preview, conversation.id, conversation.isGroup ? conversation.name ?? undefined : undefined,
        );
      } catch (error) {
        console.error('[Federation] Notification failed:', error);
      }
    }
    return delivered;
  }

  /** "/uploads/x.jpg" on the origin site → path of the authenticated proxy on this site. */
  private proxiedUploadUrl(site: string, url: string | null): string | null {
    if (!url || !url.startsWith(UPLOADS_PREFIX)) return url;
    return `/api/federation/files/${site}${url}`;
  }

  /**
   * Fetch an attachment from its origin site (used by the file proxy): directly, or through the
   * next site on the route, which fetches it one hop further. `ttl` bounds the number of hops.
   */
  async fetchRemoteFile(site: string, uploadPath: string, ttl: number = MAX_HOPS): Promise<Response> {
    const { status, via } = this.reachability(site);
    if (status !== 'connected') throw new FederationRequestError(`${site} is not reachable`, 503);
    const params: Record<string, string> = { path: uploadPath };
    if (via) Object.assign(params, { site, ttl: String(ttl) });
    const query = new URLSearchParams(params).toString();
    // The timeout covers the whole body, so allow time for large videos over a slow link
    return this.links.send(via ?? site, 'GET', `${FEDERATION_API_PREFIX}/files?${query}`, undefined, FILE_PROXY_TIMEOUT_MS);
  }
}
