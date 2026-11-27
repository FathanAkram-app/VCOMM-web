import { SITE_CODE_PATTERN } from './config';

/**
 * The master IP registry (master-site: sites and the IP of every app per site, kept by a trusted
 * admin) as the list of sites a super admin can connect to. It is an address book only: this
 * server reads it now and then and shows it in Admin -> Federasi, where the admin tests a site and
 * connects it with a pairing code from that site's admin (trust still comes from the code).
 */

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** One usable site of the registry. */
export interface RegistryEntry {
  siteCode: string;
  siteName: string;
  ip: string;
  port: number;
}

/**
 * Sites from a registry answer (`{ data: { sites: [...] } }`, as /api/v1/apps/<app> returns).
 * Entries without a valid site code, IPv4 address (0.0.0.0 is a placeholder) or port are skipped.
 */
export function parseRegistry(body: unknown): { entries: RegistryEntry[]; skipped: number } {
  const root = body as any;
  const list: unknown[] = Array.isArray(root?.data?.sites) ? root.data.sites
    : Array.isArray(root?.sites) ? root.sites
    : Array.isArray(root?.data) ? root.data
    : [];
  const entries: RegistryEntry[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const item of list as any[]) {
    const siteCode = typeof item?.siteCode === 'string' ? item.siteCode.trim().toUpperCase() : '';
    const ip = typeof item?.ip === 'string' ? item.ip.trim() : '';
    const port = Number(item?.port);
    if (!SITE_CODE_PATTERN.test(siteCode) || !IPV4.test(ip) || ip === '0.0.0.0' || !Number.isInteger(port) || port < 1 || port > 65535 || seen.has(siteCode)) {
      skipped++;
      continue;
    }
    seen.add(siteCode);
    entries.push({
      siteCode,
      siteName: typeof item?.siteName === 'string' && item.siteName.trim() ? item.siteName.trim().slice(0, 100) : siteCode,
      ip,
      port,
    });
  }
  entries.sort((a, b) => a.siteCode.localeCompare(b.siteCode, 'en', { numeric: true }));
  return { entries, skipped };
}

export interface RegistrySite {
  siteCode: string;
  siteName: string;
  baseUrl: string;
  /** This server's own entry. */
  self: boolean;
}

export interface RegistrySnapshot {
  fetchedAt: string;
  entries: RegistryEntry[];
}

export interface RegistryStatus {
  url: string;
  app: string;
  /** When the list in use was read from the registry. */
  syncedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  /** The list in use is the copy saved at the last successful read (the registry was not reached since start). */
  fromCache: boolean;
  skipped: number;
  sites: RegistrySite[];
}

export interface RegistryOptions {
  url: string;
  app: string;
  intervalMs: number;
  timeoutMs: number;
}

export interface RegistryHooks {
  ownSite: string;
  loadCache(): Promise<RegistrySnapshot | null>;
  saveCache(snapshot: RegistrySnapshot): Promise<void>;
}

export const baseUrlOf = (entry: RegistryEntry): string => `http://${entry.ip}:${entry.port}`;

/** Reads the registry now and then; keeps the last good list for when it is unreachable. */
export class RegistrySync {
  private timer: NodeJS.Timeout | null = null;
  private syncing: Promise<void> | null = null;
  private current: RegistryStatus;

  constructor(private readonly options: RegistryOptions, private readonly hooks: RegistryHooks) {
    this.current = {
      url: options.url, app: options.app, syncedAt: null, lastAttemptAt: null, lastError: null,
      fromCache: false, skipped: 0, sites: [],
    };
  }

  get status(): RegistryStatus {
    return this.current;
  }

  /** Address of a listed site, or undefined (this server or not listed). */
  addressOf(siteCode: string): string | undefined {
    return this.current.sites.find((site) => site.siteCode === siteCode && !site.self)?.baseUrl;
  }

  /** Shows the saved list (if any) right away, before the registry answers. */
  async loadCached(): Promise<void> {
    try {
      const cached = await this.hooks.loadCache();
      if (cached?.entries?.length) this.applySnapshot(cached, 0, true);
    } catch (error) {
      console.warn('[Federation] Could not read the saved registry list:', (error as Error).message);
    }
  }

  start(): void {
    if (this.timer) return;
    void this.syncNow();
    this.timer = setInterval(() => void this.syncNow(), this.options.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One read of the registry (concurrent calls share it). */
  syncNow(): Promise<void> {
    if (!this.syncing) this.syncing = this.sync().finally(() => { this.syncing = null; });
    return this.syncing;
  }

  private async sync(): Promise<void> {
    const url = `${this.options.url.replace(/\/+$/, '')}/apps/${encodeURIComponent(this.options.app)}`;
    this.current = { ...this.current, lastAttemptAt: new Date().toISOString() };
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(this.options.timeoutMs), headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`registry replied ${response.status}`);
      const { entries, skipped } = parseRegistry(await response.json());
      // An empty answer is more likely a broken registry than every site removed: keep the last list
      if (entries.length === 0) throw new Error('registry returned no usable site');
      const snapshot: RegistrySnapshot = { fetchedAt: new Date().toISOString(), entries };
      this.applySnapshot(snapshot, skipped, false);
      this.current = { ...this.current, lastError: null };
      await this.hooks.saveCache(snapshot).catch((error) => {
        console.warn('[Federation] Could not save the registry list:', (error as Error).message);
      });
    } catch (error) {
      const message = (error as Error).name === 'TimeoutError' ? 'registry tidak menjawab' : (error as Error).message;
      if (this.current.lastError !== message) console.warn(`[Federation] Registry ${url}: ${message}`);
      this.current = { ...this.current, lastError: message };
    }
  }

  private applySnapshot(snapshot: RegistrySnapshot, skipped: number, fromCache: boolean): void {
    const sites = snapshot.entries.map((entry) => ({
      siteCode: entry.siteCode,
      siteName: entry.siteName,
      baseUrl: baseUrlOf(entry),
      self: entry.siteCode === this.hooks.ownSite,
    }));
    this.current = { ...this.current, syncedAt: snapshot.fetchedAt, fromCache, skipped, sites };
  }
}
