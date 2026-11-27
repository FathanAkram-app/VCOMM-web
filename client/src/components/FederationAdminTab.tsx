import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Activity, Bell, Check, CheckCircle2, Copy, Database, KeyRound, Link2, Loader2, Network, RefreshCw, Send, Server, Unlink, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { queryClient } from '@/lib/queryClient';
import { LINK_STATUS_COLORS, LINK_STATUS_LABELS, SITES_QUERY_KEY, type PeerSite } from '@/lib/federation';

/**
 * Admin -> Federasi (super admin): sites listed in the master IP registry are tested and connected
 * one by one with a pairing code from their admin ("like Termius"); any other site is paired by
 * entering its address and code by hand.
 */

interface RegistrySite {
  siteCode: string;
  siteName: string;
  baseUrl: string;
  self: boolean;
}

interface RegistryStatus {
  url: string;
  app: string;
  syncedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  fromCache: boolean;
  skipped: number;
  sites: RegistrySite[];
}

interface ProbeResult {
  ok: boolean;
  reason?: string;
  message: string;
  latencyMs?: number;
}

/** A site this server links with, plus when its personnel list was last copied here. */
type SitePeer = PeerSite & {
  source: 'config' | 'pairing' | 'relay';
  directorySyncedAt?: string | null;
  personnelCount?: number | null;
  /** Paired peers: the site that introduced it (null = paired by an admin). */
  introducedBy?: string | null;
  /** Sites reached through another site: how the automatic introduction stands. */
  introduction?: IntroductionState | null;
};

/** Automatic introduction to a site reached through another one (server/federation/introduction.ts). */
interface IntroductionState {
  phase: 'offered' | 'other_side' | 'unreachable' | 'failed' | 'blocked' | 'disabled';
  via: string | null;
  message: string;
  retryAt: string | null;
}

const INTRODUCTION_LABELS: Record<IntroductionState['phase'], string> = {
  offered: 'Menghubungkan langsung…',
  other_side: 'Menunggu tawaran dari site itu',
  unreachable: 'Tidak terjangkau langsung, tetap lewat perantara',
  failed: 'Belum berhasil, dicoba lagi',
  blocked: 'Pernah dilepas admin',
  disabled: 'Kenalan otomatis mati',
};

/** Another site asked to connect to this one. */
interface IncomingRequest {
  id: string;
  siteCode: string;
  siteName: string;
  publicUrl: string;
  registryMatch: 'match' | 'different_address' | 'not_listed' | null;
  status: 'pending' | 'approved' | 'declined' | 'expired' | 'paired';
  expiresAt: string | null;
  code: string | null;
  codeExpiresAt: string | null;
  codeLocked: boolean;
}

/** This site asked another one to connect. */
interface OutgoingRequest {
  id: string;
  siteCode: string;
  siteName: string;
  baseUrl: string;
  status: 'waiting' | 'approved' | 'declined' | 'expired' | 'paired';
  expiresAt: string | null;
  lastError: string | null;
}

interface FederationOverview {
  enabled: boolean;
  self: { siteCode: string; siteName: string; publicUrl: string | null } | null;
  /** relay = not paired with this site, reached through another one */
  peers: SitePeer[];
  /** null when the master IP registry is not set up (FEDERATION_REGISTRY_URL) */
  registry: RegistryStatus | null;
  requests?: { incoming: IncomingRequest[]; outgoing: OutgoingRequest[] };
}

/** Requests from other sites waiting for an answer (badge on the admin menu). */
export const PAIR_REQUEST_COUNT_KEY = ['/api/admin/federation/requests/pending-count'];

function execCommandCopyTextarea(text: string): boolean {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.contentEditable = 'true';
  textarea.readOnly = false;
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.fontSize = '12pt';
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
    previousFocus?.focus({ preventScroll: true });
  }
}

function selectAndCopyElement(element: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection) return false;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

/**
 * Copies to the clipboard. The Clipboard API only exists on https and localhost, and site servers
 * are plain http, so it falls back to an off-screen textarea and then direct DOM selection with
 * execCommand('copy'). If all fail, the fallback element stays selected so Ctrl+C works immediately.
 */
async function copyText(text: string, fallbackElement?: HTMLElement | null): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to execCommand copy
    }
  }
  if (execCommandCopyTextarea(text)) return true;
  if (fallbackElement && selectAndCopyElement(fallbackElement)) return true;
  return false;
}

const OVERVIEW_KEY = ['/api/admin/federation'];

/** Calls the admin API and turns its { message } errors into readable Error messages. */
async function adminRequest<T>(method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message ?? `Permintaan gagal (${response.status})`);
  return data as T;
}

function refreshPeers() {
  queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY });
  queryClient.invalidateQueries({ queryKey: SITES_QUERY_KEY });
}

/** Clock difference worth a warning: messages are corrected for it, but a shared clock is better. */
function clockNote(offsetMs: number | null | undefined): string {
  if (offsetMs === null || offsetMs === undefined || Math.abs(offsetMs) < 30_000) return '';
  const seconds = Math.round(Math.abs(offsetMs) / 1000);
  const text = seconds >= 120 ? `${Math.round(seconds / 60)} menit` : `${seconds} detik`;
  return ` • jam site itu ${offsetMs > 0 ? 'lebih maju' : 'tertinggal'} ${text} dari server ini (urutan pesan dikoreksi otomatis; sinkronkan jam kalau bisa)`;
}

function formatLastSeen(lastSeenAt: string | null): string {
  if (!lastSeenAt) return 'belum pernah terhubung';
  const seconds = Math.max(0, Math.round((Date.now() - new Date(lastSeenAt).getTime()) / 1000));
  if (seconds < 60) return `${seconds} dtk lalu`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} mnt lalu`;
  return new Date(lastSeenAt).toLocaleString('id-ID');
}

export default function FederationAdminTab() {
  const { data, isLoading, error } = useQuery<FederationOverview>({
    queryKey: OVERVIEW_KEY,
    queryFn: () => adminRequest('GET', '/api/admin/federation'),
    refetchInterval: 5000,
  });

  if (isLoading) return <p className="text-gray-400">Memuat...</p>;
  if (error) return <p className="text-red-400">{(error as Error).message}</p>;
  if (!data?.enabled) {
    return (
      <Card className="bg-[#1a1a1a] border-[#333]">
        <CardContent className="p-6 text-gray-300">
          Federasi belum aktif di server ini. Set <code>FEDERATION_ENABLED=true</code> dan <code>FEDERATION_SITE_CODE</code>, lalu restart.
        </CardContent>
      </Card>
    );
  }

  const incoming = data.requests?.incoming ?? [];
  const outgoing = data.requests?.outgoing ?? [];
  const listed = new Set((data.registry?.sites ?? []).map((site) => site.siteCode));
  // Requests to sites outside the registry list (added by address) are shown on their own
  const unlistedOutgoing = outgoing.filter((request) => !listed.has(request.siteCode) && request.status !== 'paired');

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <IncomingRequestsCard requests={incoming} />
      <ThisServerCard self={data.self} />
      <PairingCodeCard />
      <RegistryCard registry={data.registry} peers={data.peers} outgoing={outgoing} />
      {unlistedOutgoing.length > 0 && (
        <Card className="bg-[#1a1a1a] border-[#333] lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center text-[#8d9c6b]">
              <Send className="w-5 h-5 mr-2" /> Permintaan hubungan terkirim
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm divide-y divide-[#2a2a2a]">
            {unlistedOutgoing.map((request) => (
              <div key={request.id} className="py-2">
                <p className="font-semibold text-white">{request.siteName} <span className="text-gray-400 font-normal">({request.siteCode})</span></p>
                <p className="text-xs text-gray-500 font-mono">{request.baseUrl}</p>
                <OutgoingRequestPanel request={request} />
              </div>
            ))}
          </CardContent>
        </Card>
      )}
      <AddServerCard canPair={!!data.self?.publicUrl} />
      <PeersCard peers={data.peers.filter((peer) => peer.source !== 'relay')} />
      <RelayedSitesCard sites={data.peers.filter((peer) => peer.source === 'relay')} />
    </div>
  );
}

function ThisServerCard({ self }: { self: FederationOverview['self'] }) {
  const [copiedUrl, setCopiedUrl] = useState<boolean | null>(null);
  const urlRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (copiedUrl === null) return;
    const timer = setTimeout(() => setCopiedUrl(null), 2500);
    return () => clearTimeout(timer);
  }, [copiedUrl]);

  const copyUrl = async () => {
    if (self?.publicUrl) setCopiedUrl(await copyText(self.publicUrl, urlRef.current));
  };

  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader>
        <CardTitle className="flex items-center text-[#8d9c6b]">
          <Server className="w-5 h-5 mr-2" /> Server ini
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <p className="text-white text-lg font-semibold">{self?.siteName} <span className="text-gray-400 text-sm">({self?.siteCode})</span></p>
        <div className="flex flex-wrap items-center gap-2 text-gray-400">
          <span>Alamat untuk site lain:</span>
          {self?.publicUrl ? (
            <>
              <span ref={urlRef} className="text-white font-mono select-all">{self.publicUrl}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={copyUrl}
                className={`h-7 px-2 text-xs ${copiedUrl ? 'border-[#8d9c6b] text-[#8d9c6b] bg-[#2d3328]/40' : 'border-[#333] text-gray-300'}`}
              >
                {copiedUrl ? <Check className="w-3.5 h-3.5 mr-1" /> : <Copy className="w-3.5 h-3.5 mr-1" />}
                {copiedUrl ? 'Tersalin' : 'Salin'}
              </Button>
            </>
          ) : (
            <span className="text-yellow-400">belum diisi (FEDERATION_PUBLIC_URL). Server ini masih bisa membuat kode, tapi tidak bisa memulai pairing.</span>
          )}
        </div>
        {copiedUrl === false && <p className="text-yellow-400 text-xs">Browser menolak menyalin. Blok alamat di atas lalu tekan Ctrl+C.</p>}
      </CardContent>
    </Card>
  );
}

function PairingCodeCard() {
  const [issued, setIssued] = useState<{ code: string; expiresAt: string } | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [copied, setCopied] = useState<boolean | null>(null);
  const codeRef = useRef<HTMLParagraphElement>(null);

  const create = useMutation({
    mutationFn: () => adminRequest<{ code: string; expiresAt: string }>('POST', '/api/admin/federation/pairing-codes'),
    onSuccess: (result) => {
      setIssued(result);
      setCopied(null);
    },
  });

  // "Tersalin" goes back to "Salin" after a moment, so a second copy shows it worked again
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!issued) return;
    const tick = () => setRemaining(Math.max(0, Math.round((new Date(issued.expiresAt).getTime() - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [issued]);

  const expired = !!issued && remaining === 0;
  // If even the fallback copy is blocked, the code stays selected and the button says so
  const copy = async () => {
    if (issued && !expired) setCopied(await copyText(issued.code, codeRef.current));
  };

  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader>
        <CardTitle className="flex items-center text-[#8d9c6b]">
          <KeyRound className="w-5 h-5 mr-2" /> Kode pairing untuk site lain
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-gray-400">
          Berikan kode ini ke admin site lain. Admin itu memasukkannya bersama alamat server ini di halaman Federasi miliknya. Kode sekali pakai dan berlaku 10 menit.
        </p>
        {issued && (
          <div
            onClick={() => { if (!expired) void copy(); }}
            title={expired ? undefined : 'Klik untuk menyalin kode'}
            className={`rounded border p-4 text-center transition-colors ${expired ? 'border-[#333] opacity-50' : 'border-[#8d9c6b] cursor-pointer hover:bg-[#2d3328]/20'}`}
          >
            <p ref={codeRef} className="font-mono text-2xl tracking-widest text-white select-all">{issued.code}</p>
            <p className="mt-1 text-xs text-gray-400">
              {expired ? 'Kedaluwarsa' : `Berlaku ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} lagi`}
            </p>
          </div>
        )}
        <div className="flex gap-2">
          <Button type="button" onClick={() => create.mutate()} disabled={create.isPending} className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]">
            {create.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 mr-2" />}
            {issued ? 'Buat kode baru' : 'Buat kode'}
          </Button>
          {issued && !expired && (
            <Button
              type="button"
              variant="outline"
              onClick={copy}
              className={copied ? 'border-[#8d9c6b] text-[#8d9c6b] bg-[#2d3328]/40' : 'border-[#333] text-gray-300'}
            >
              {copied ? <Check className="w-4 h-4 mr-2" /> : <Copy className="w-4 h-4 mr-2" />}
              {copied ? 'Tersalin' : 'Salin'}
            </Button>
          )}
        </div>
        {copied === false && <p className="text-yellow-400">Browser menolak menyalin. Kode sudah diblok, tekan Ctrl+C untuk menyalin.</p>}
        {create.error && <p className="text-red-400">{(create.error as Error).message}</p>}
      </CardContent>
    </Card>
  );
}

/**
 * Sites of the master IP registry. For each one: its link (if paired) with the steps of connecting,
 * a connection test, "Minta hubungan" (that site's admin approves and reads out a 5-character code),
 * and "Lepas".
 */
function RegistryCard({ registry, peers, outgoing }: { registry: RegistryStatus | null; peers: SitePeer[]; outgoing: OutgoingRequest[] }) {
  const sync = useMutation({
    mutationFn: () => adminRequest<RegistryStatus>('POST', '/api/admin/federation/registry/sync'),
    onSettled: refreshPeers,
  });
  if (!registry) return null;

  const peerBySite = new Map(peers.map((peer) => [peer.siteCode, peer]));
  const requestBySite = new Map(outgoing.map((request) => [request.siteCode, request]));
  const others = registry.sites.filter((site) => !site.self);
  const linked = others.filter((site) => {
    const peer = peerBySite.get(site.siteCode);
    return peer && peer.source !== 'relay';
  }).length;
  const self = registry.sites.find((site) => site.self);

  return (
    <Card className="bg-[#1a1a1a] border-[#333] lg:col-span-2">
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div>
          <CardTitle className="flex items-center text-[#8d9c6b]">
            <Database className="w-5 h-5 mr-2" /> Site dari master data IP ({linked}/{others.length} terhubung)
          </CardTitle>
          <p className="mt-1 text-xs text-gray-500 break-all">
            {registry.url} (app {registry.app}) •{' '}
            {registry.syncedAt ? `daftar dari ${new Date(registry.syncedAt).toLocaleString('id-ID')}` : 'belum pernah terbaca'}
            {registry.fromCache ? ' (salinan tersimpan)' : ''}
            {registry.skipped ? ` • ${registry.skipped} entri dilewati (IP 0.0.0.0 atau tidak valid)` : ''}
          </p>
        </div>
        <Button size="sm" variant="outline" className="border-[#333] text-gray-300" disabled={sync.isPending} onClick={() => sync.mutate()}>
          <RefreshCw className={`w-4 h-4 mr-1 ${sync.isPending ? 'animate-spin' : ''}`} /> Baca ulang
        </Button>
      </CardHeader>
      <CardContent className="text-sm">
        <p className="mb-2 text-xs text-gray-500">
          Pilih site lalu tekan <span className="text-gray-300">Minta hubungan</span>. Admin site itu mendapat notifikasi, menyetujui, dan
          menyampaikan kode 5 karakter. Masukkan kode itu di sini; setelah itu server terhubung dan data personil tersinkron. Hubungan berlaku dua arah.
        </p>
        {registry.lastError && (
          <p className="mb-2 text-yellow-400">
            Master data IP tidak terbaca terakhir kali: {registry.lastError}.
            {registry.syncedAt ? ' Daftar terakhir tetap ditampilkan.' : ''}
          </p>
        )}
        {!self && registry.syncedAt && (
          <p className="mb-2 text-yellow-400">
            Server ini tidak ada di master data IP: kode site-nya ({'FEDERATION_SITE_CODE'}) harus sama dengan kode di master data IP.
          </p>
        )}
        <div className="divide-y divide-[#2a2a2a]">
          {registry.sites.map((site) => (
            <RegistryRow key={site.siteCode} site={site} peer={peerBySite.get(site.siteCode)} request={requestBySite.get(site.siteCode)} />
          ))}
        </div>
        {sync.error && <p className="mt-2 text-red-400">{(sync.error as Error).message}</p>}
      </CardContent>
    </Card>
  );
}

function RegistryRow({ site, peer, request }: { site: RegistrySite; peer: SitePeer | undefined; request: OutgoingRequest | undefined }) {
  const test = useMutation({
    mutationFn: () => adminRequest<ProbeResult>('POST', `/api/admin/federation/registry/${encodeURIComponent(site.siteCode)}/test`),
  });
  const ask = useMutation({
    mutationFn: () => adminRequest<OutgoingRequest>('POST', '/api/admin/federation/requests', { siteCode: site.siteCode }),
    onSuccess: () => test.reset(),
    onSettled: refreshPeers,
  });
  const asking = request && (request.status === 'waiting' || request.status === 'approved');
  const unpair = useMutation({
    mutationFn: () => adminRequest<{ peerNotified: boolean }>('DELETE', `/api/admin/federation/peers/${encodeURIComponent(site.siteCode)}`),
    onSettled: refreshPeers,
  });

  const direct = peer && peer.source !== 'relay' ? peer : undefined;
  const status = direct ? linkStatusOf(direct) : null;

  return (
    <div className="py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
          style={{ backgroundColor: site.self ? '#8d9c6b' : status ? LINK_STATUS_COLORS[status] : '#4b5563' }}
        />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-white">{site.siteName} <span className="text-gray-400 font-normal">({site.siteCode})</span></p>
          <p className="text-xs text-gray-500">
            <span className="font-mono">{site.baseUrl}</span>
            {direct && ` • ${formatLastSeen(direct.lastSeenAt)}`}
            {direct && clockNote(direct.clockOffsetMs)}
            {!direct && peer?.via ? ` • belum terhubung langsung, terjangkau lewat ${peer.via}` : ''}
          </p>
        </div>
        {site.self ? (
          <span className="text-[10px] font-bold tracking-wider text-[#8d9c6b]">SERVER INI</span>
        ) : direct ? (
          <>
            <span className="text-[10px] font-bold tracking-wider" style={{ color: LINK_STATUS_COLORS[status!] }}>
              {LINK_STATUS_LABELS[status!]}
            </span>
            {direct.source === 'pairing' && (
              <Button
                size="sm"
                variant="outline"
                className="border-red-900 text-red-400 hover:bg-red-950"
                disabled={unpair.isPending}
                onClick={() => {
                  if (window.confirm(`Lepas ${site.siteName} (${site.siteCode})? Site itu ikut melepas server ini kalau bisa dihubungi.`)) {
                    unpair.mutate();
                  }
                }}
              >
                <Unlink className="w-4 h-4 mr-1" /> Lepas
              </Button>
            )}
          </>
        ) : (
          <>
            <span className="text-[10px] font-bold tracking-wider text-gray-500">BELUM TERHUBUNG</span>
            <Button size="sm" variant="outline" className="border-[#333] text-gray-300" disabled={test.isPending} onClick={() => test.mutate()}>
              {test.isPending ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Activity className="w-4 h-4 mr-1" />}
              Tes koneksi
            </Button>
            <Button
              size="sm"
              className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]"
              disabled={ask.isPending || !!asking}
              onClick={() => ask.mutate()}
            >
              {ask.isPending ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Send className="w-4 h-4 mr-1" />}
              {asking ? 'Diminta' : 'Minta hubungan'}
            </Button>
          </>
        )}
      </div>

      {test.data && !direct && (
        <p className={`mt-1 ml-5 flex items-start text-xs ${test.data.ok ? 'text-green-400' : 'text-red-400'}`}>
          {test.data.ok ? <CheckCircle2 className="w-3.5 h-3.5 mr-1.5 mt-px flex-shrink-0" /> : <XCircle className="w-3.5 h-3.5 mr-1.5 mt-px flex-shrink-0" />}
          {test.data.message}
        </p>
      )}
      {test.error && <p className="mt-1 ml-5 text-xs text-red-400">{(test.error as Error).message}</p>}

      {ask.error && <p className="mt-1 ml-5 text-xs text-red-400">{(ask.error as Error).message}</p>}
      {request && !direct && <OutgoingRequestPanel request={request} />}
      {direct && <div className="ml-5"><SyncSteps peer={direct} /></div>}
      {unpair.error && <p className="mt-1 ml-5 text-xs text-red-400">{(unpair.error as Error).message}</p>}
    </div>
  );
}

/** Seconds left until `iso`, ticking every second (0 when past or missing). */
function useCountdown(iso: string | null | undefined): number {
  const [remaining, setRemaining] = useState(0);
  useEffect(() => {
    if (!iso) {
      setRemaining(0);
      return;
    }
    const tick = () => setRemaining(Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [iso]);
  return remaining;
}

const mmss = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

const REGISTRY_MATCH_TEXT: Record<string, { text: string; className: string }> = {
  match: { text: 'Alamat sesuai master data IP', className: 'text-green-400' },
  different_address: { text: 'Alamat berbeda dengan master data IP: pastikan dulu ke admin site itu', className: 'text-yellow-400' },
  not_listed: { text: 'Site ini tidak ada di master data IP: pastikan dulu ke admin site itu', className: 'text-yellow-400' },
};

/**
 * After pairing: is the code accepted, is the server reachable, and has its personnel list been
 * copied here. Each step turns green on its own as the heartbeat and the first sync complete.
 */
function SyncSteps({ peer }: { peer: SitePeer }) {
  const status = linkStatusOf(peer);
  const steps: { label: string; state: 'done' | 'busy' | 'failed' }[] = [
    { label: 'Kode valid', state: 'done' },
    {
      label: status === 'connected' ? 'Server terhubung' : status === 'connecting' ? 'Menghubungkan server...' : 'Server belum terjangkau',
      state: status === 'connected' ? 'done' : status === 'connecting' ? 'busy' : 'failed',
    },
    {
      label: peer.directorySyncedAt
        ? `Data tersinkron${peer.personnelCount !== null && peer.personnelCount !== undefined ? ` (${peer.personnelCount} personil)` : ''}`
        : 'Menyinkronkan data personil...',
      state: peer.directorySyncedAt ? 'done' : status === 'connected' ? 'busy' : 'failed',
    },
  ];
  return (
    <ol className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" aria-label="Tahapan koneksi">
      {steps.map((step) => (
        <li
          key={step.label}
          className={`flex items-center ${step.state === 'done' ? 'text-green-400' : step.state === 'busy' ? 'text-yellow-400' : 'text-gray-500'}`}
        >
          {step.state === 'done' ? <CheckCircle2 className="w-3.5 h-3.5 mr-1" />
            : step.state === 'busy' ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" />
            : <XCircle className="w-3.5 h-3.5 mr-1" />}
          {step.label}
        </li>
      ))}
    </ol>
  );
}

/**
 * A request this site sent: waiting for the other admin, then the 5-character code they read out,
 * then connected. Shown in the site's row of the registry list (or on its own for a manual address).
 */
function OutgoingRequestPanel({ request }: { request: OutgoingRequest }) {
  const [code, setCode] = useState('');
  const remaining = useCountdown(request.expiresAt);
  const pair = useMutation({
    mutationFn: () => adminRequest<{ siteCode: string; siteName: string }>('POST', '/api/admin/federation/peers', { baseUrl: request.baseUrl, code }),
    onSuccess: () => setCode(''),
    onSettled: refreshPeers,
  });
  const cancel = useMutation({
    mutationFn: () => adminRequest('DELETE', `/api/admin/federation/requests/outgoing/${encodeURIComponent(request.siteCode)}`),
    onSettled: refreshPeers,
  });
  const again = useMutation({
    mutationFn: () => adminRequest('POST', '/api/admin/federation/requests', { siteCode: request.siteCode, baseUrl: request.baseUrl }),
    onSettled: refreshPeers,
  });

  if (request.status === 'paired') return null;
  return (
    <div className="mt-2 ml-5 rounded border border-[#333] bg-[#141414] p-3 text-xs space-y-2">
      {request.status === 'waiting' && (
        <p className="flex items-center text-yellow-400">
          <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
          Menunggu persetujuan admin {request.siteCode}{remaining > 0 ? ` (sisa ${mmss(remaining)})` : ''}. Minta admin di sana membuka Admin → Federasi.
        </p>
      )}
      {request.status === 'approved' && (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            pair.mutate();
          }}
        >
          <p className="text-green-400">
            Disetujui oleh admin {request.siteCode}. Masukkan kode 5 karakter yang disampaikan admin itu{remaining > 0 ? ` (berlaku ${mmss(remaining)})` : ''}.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5))}
              placeholder="K7Q2M"
              aria-label={`Kode dari admin ${request.siteCode}`}
              className="h-9 w-32 bg-[#111] border-[#333] text-white font-mono text-lg tracking-[0.3em] uppercase"
              autoComplete="off"
              autoFocus
            />
            <Button type="submit" size="sm" disabled={pair.isPending || code.length !== 5} className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]">
              {pair.isPending ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Link2 className="w-4 h-4 mr-1" />}
              {pair.isPending ? 'Memvalidasi...' : 'Sambungkan'}
            </Button>
          </div>
          {pair.error && <p className="text-red-400">{(pair.error as Error).message}</p>}
        </form>
      )}
      {request.status === 'declined' && <p className="text-red-400">Ditolak oleh admin {request.siteCode}.</p>}
      {request.status === 'expired' && <p className="text-gray-400">Permintaan kedaluwarsa tanpa jawaban.</p>}
      {request.lastError && request.status !== 'declined' && <p className="text-yellow-400">{request.lastError}</p>}
      <div className="flex gap-2">
        {(request.status === 'declined' || request.status === 'expired') && (
          <Button size="sm" variant="outline" className="h-7 border-[#333] text-gray-300" disabled={again.isPending} onClick={() => again.mutate()}>
            Minta lagi
          </Button>
        )}
        <Button size="sm" variant="ghost" className="h-7 text-gray-400" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
          {request.status === 'waiting' || request.status === 'approved' ? 'Batalkan' : 'Tutup'}
        </Button>
      </div>
      {again.error && <p className="text-red-400">{(again.error as Error).message}</p>}
    </div>
  );
}

/** Requests from other sites to connect to this one: approve (gives a 5-character code) or decline. */
function IncomingRequestsCard({ requests }: { requests: IncomingRequest[] }) {
  const open = requests.filter((r) => r.status === 'pending' || r.status === 'approved');
  if (open.length === 0) return null;
  return (
    <Card className="bg-[#1a1a1a] border-[#8d9c6b] lg:col-span-2">
      <CardHeader>
        <CardTitle className="flex items-center text-[#8d9c6b]">
          <Bell className="w-5 h-5 mr-2" /> Permintaan hubungan dari site lain ({open.length})
        </CardTitle>
      </CardHeader>
      <CardContent className="text-sm divide-y divide-[#2a2a2a]">
        {open.map((request) => (
          <IncomingRequestRow key={request.id} request={request} />
        ))}
      </CardContent>
    </Card>
  );
}

function IncomingRequestRow({ request }: { request: IncomingRequest }) {
  const remaining = useCountdown(request.status === 'approved' ? request.codeExpiresAt : request.expiresAt);
  const [copied, setCopied] = useState<boolean | null>(null);
  const codeRef = useRef<HTMLSpanElement>(null);
  const approve = useMutation({
    mutationFn: () => adminRequest<{ code: string; expiresAt: string }>('POST', `/api/admin/federation/requests/${request.id}/approve`),
    onSettled: () => {
      refreshPeers();
      queryClient.invalidateQueries({ queryKey: PAIR_REQUEST_COUNT_KEY });
    },
  });
  const decline = useMutation({
    mutationFn: () => adminRequest('POST', `/api/admin/federation/requests/${request.id}/decline`),
    onSettled: () => {
      refreshPeers();
      queryClient.invalidateQueries({ queryKey: PAIR_REQUEST_COUNT_KEY });
    },
  });
  const match = request.registryMatch ? REGISTRY_MATCH_TEXT[request.registryMatch] : null;

  return (
    <div className="py-3 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-white">
            {request.siteName} <span className="text-gray-400 font-normal">({request.siteCode})</span> ingin terhubung dengan server ini
          </p>
          <p className="text-xs text-gray-500">
            <span className="font-mono">{request.publicUrl}</span>
            {request.status === 'pending' && remaining > 0 ? ` • berakhir dalam ${mmss(remaining)}` : ''}
          </p>
          {match && <p className={`text-xs ${match.className}`}>{match.text}</p>}
        </div>
        {request.status === 'pending' && (
          <>
            <Button size="sm" className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]" disabled={approve.isPending} onClick={() => approve.mutate()}>
              {approve.isPending ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <CheckCircle2 className="w-4 h-4 mr-1" />}
              Setujui
            </Button>
            <Button size="sm" variant="outline" className="border-red-900 text-red-400 hover:bg-red-950" disabled={decline.isPending} onClick={() => decline.mutate()}>
              <XCircle className="w-4 h-4 mr-1" /> Tolak
            </Button>
          </>
        )}
      </div>
      {request.codeLocked && request.status === 'pending' && (
        <p className="text-xs text-yellow-400">Kode sebelumnya salah diketik terlalu sering dan sudah tidak berlaku. Setujui lagi untuk membuat kode baru.</p>
      )}
      {request.status === 'approved' && request.code && (
        <div className="flex flex-wrap items-center gap-3 rounded border border-[#8d9c6b] p-3">
          <span ref={codeRef} className="font-mono text-3xl tracking-[0.4em] text-white select-all">{request.code}</span>
          <div className="text-xs text-gray-400 flex-1 min-w-[12rem]">
            Sampaikan kode ini ke admin {request.siteCode} (telepon/radio). Hanya berlaku untuk {request.siteCode}
            {remaining > 0 ? `, ${mmss(remaining)} lagi` : ', sudah kedaluwarsa'}.
          </div>
          <Button
            size="sm"
            variant="outline"
            className={copied ? 'border-[#8d9c6b] text-[#8d9c6b]' : 'border-[#333] text-gray-300'}
            onClick={async () => setCopied(await copyText(request.code!, codeRef.current))}
          >
            {copied ? <Check className="w-4 h-4 mr-1" /> : <Copy className="w-4 h-4 mr-1" />} {copied ? 'Tersalin' : 'Salin'}
          </Button>
          <Button size="sm" variant="ghost" className="text-gray-400" disabled={decline.isPending} onClick={() => decline.mutate()}>
            Batalkan
          </Button>
        </div>
      )}
      {(approve.error || decline.error) && (
        <p className="text-xs text-red-400">{((approve.error || decline.error) as Error).message}</p>
      )}
    </div>
  );
}

function AddServerCard({ canPair }: { canPair: boolean }) {
  const [baseUrl, setBaseUrl] = useState('');
  const [code, setCode] = useState('');

  const pair = useMutation({
    mutationFn: () => adminRequest<{ siteCode: string; siteName: string }>('POST', '/api/admin/federation/peers', { baseUrl, code }),
    onSuccess: () => {
      setCode('');
      refreshPeers();
    },
  });
  // Without a code: ask that site to connect (its admin approves and reads out a code)
  const ask = useMutation({
    mutationFn: () => adminRequest<OutgoingRequest>('POST', '/api/admin/federation/requests', { baseUrl }),
    onSettled: refreshPeers,
  });

  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader>
        <CardTitle className="flex items-center text-[#8d9c6b]">
          <Link2 className="w-5 h-5 mr-2" /> Tambah server manual
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (code.trim()) pair.mutate();
            else ask.mutate();
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="peer-url" className="text-gray-300">Alamat server site lain</Label>
            <Input id="peer-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://10.0.2.5:5000" className="bg-[#111] border-[#333] text-white" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="peer-code" className="text-gray-300">Kode pairing dari admin site itu (kosongkan untuk meminta hubungan)</Label>
            <Input id="peer-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="K7Q2M atau XXXX-XXXX-XXXX-XXXX" className="bg-[#111] border-[#333] text-white font-mono uppercase" autoComplete="off" />
          </div>
          <Button type="submit" disabled={!canPair || pair.isPending || ask.isPending || !baseUrl} className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]">
            {pair.isPending || ask.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : code.trim() ? <Link2 className="w-4 h-4 mr-2" /> : <Send className="w-4 h-4 mr-2" />}
            {pair.isPending ? 'Menghubungkan...' : code.trim() ? 'Hubungkan' : 'Minta hubungan'}
          </Button>
        </form>
        {pair.isSuccess && (
          <p className="mt-3 flex items-center text-green-400 text-sm">
            <CheckCircle2 className="w-4 h-4 mr-2" /> Berhasil terhubung dengan {pair.data.siteName} ({pair.data.siteCode}).
          </p>
        )}
        {ask.isSuccess && (
          <p className="mt-3 flex items-center text-green-400 text-sm">
            <Send className="w-4 h-4 mr-2" /> Permintaan terkirim ke {ask.data.siteName} ({ask.data.siteCode}). Tunggu persetujuan admin di sana.
          </p>
        )}
        {(pair.error || ask.error) && (
          <p className="mt-3 flex items-start text-red-400 text-sm">
            <XCircle className="w-4 h-4 mr-2 mt-0.5 flex-shrink-0" /> {((pair.error || ask.error) as Error).message}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/** Direct link status of a paired site (falls back to the overall status on older servers). */
function linkStatusOf(peer: PeerSite) {
  return peer.linkStatus ?? peer.status;
}

function PeersCard({ peers }: { peers: FederationOverview['peers'] }) {
  const unpair = useMutation({
    mutationFn: (siteCode: string) => adminRequest<{ peerNotified: boolean }>('DELETE', `/api/admin/federation/peers/${encodeURIComponent(siteCode)}`),
    onSettled: refreshPeers,
  });

  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader>
        <CardTitle className="flex items-center text-[#8d9c6b]">
          <Server className="w-5 h-5 mr-2" /> Server tersambung ({peers.length})
        </CardTitle>
      </CardHeader>
      <CardContent className="text-sm">
        {peers.length === 0 && <p className="text-gray-500">Belum ada site lain. Hubungkan dari daftar master data IP, atau tambahkan dengan kode pairing.</p>}
        <div className="divide-y divide-[#2a2a2a]">
          {peers.map((peer) => (
            <div key={peer.siteCode} className="flex items-center py-2">
              <span className="mr-3 h-2.5 w-2.5 flex-shrink-0 rounded-full" style={{ backgroundColor: LINK_STATUS_COLORS[linkStatusOf(peer)] }} />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-white">{peer.siteName} <span className="text-gray-400 font-normal">({peer.siteCode})</span></p>
                <p className="text-xs text-gray-500">
                  {formatLastSeen(peer.lastSeenAt)}
                  {peer.source !== 'relay' && clockNote(peer.clockOffsetMs)}
                  {peer.via ? ` • link langsung putus, sementara lewat ${peer.via}` : ''}
                  {peer.pendingEvents ? ` • ${peer.pendingEvents} antrean` : ''}
                  {peer.source === 'config' ? ' • dari file konfigurasi' : ''}
                  {peer.introducedBy ? ` • dikenalkan oleh ${peer.introducedBy}` : ''}
                </p>
                {peer.source !== 'relay' && <SyncSteps peer={peer} />}
              </div>
              <span className="mr-3 text-[10px] font-bold tracking-wider" style={{ color: LINK_STATUS_COLORS[linkStatusOf(peer)] }}>
                {LINK_STATUS_LABELS[linkStatusOf(peer)]}
              </span>
              {peer.source === 'pairing' && (
                <Button
                  size="sm"
                  variant="outline"
                  className="border-red-900 text-red-400 hover:bg-red-950"
                  disabled={unpair.isPending}
                  onClick={() => {
                    if (window.confirm(`Lepas ${peer.siteName} (${peer.siteCode})? Site itu ikut melepas server ini kalau bisa dihubungi. Pesan yang masih antre tetap dikirim kalau site itu masih terjangkau lewat site lain.`)) {
                      unpair.mutate(peer.siteCode);
                    }
                  }}
                >
                  <Unlink className="w-4 h-4 mr-1" /> Lepas
                </Button>
              )}
            </div>
          ))}
        </div>
        {unpair.error && <p className="mt-2 text-red-400">{(unpair.error as Error).message}</p>}
      </CardContent>
    </Card>
  );
}

/** Sites this server is not paired with but reaches through a paired site. */
function RelayedSitesCard({ sites }: { sites: FederationOverview['peers'] }) {
  if (sites.length === 0) return null;
  return (
    <Card className="bg-[#1a1a1a] border-[#333] lg:col-span-2">
      <CardHeader>
        <CardTitle className="flex items-center text-[#8d9c6b]">
          <Network className="w-5 h-5 mr-2" /> Terjangkau lewat site lain ({sites.length})
        </CardTitle>
      </CardHeader>
      <CardContent className="text-sm">
        <p className="mb-2 text-xs text-gray-500">
          Belum tersambung langsung. Pesan, call, dan daftar personil diteruskan oleh site perantara, yang juga bisa membaca isinya.
          Server mencoba tersambung langsung secara otomatis (dikenalkan oleh site perantara), supaya tetap jalan saat perantara mati.
        </p>
        <div className="divide-y divide-[#2a2a2a]">
          {sites.map((site) => (
            <div key={site.siteCode} className="flex items-center py-2">
              <span className="mr-3 h-2.5 w-2.5 flex-shrink-0 rounded-full" style={{ backgroundColor: LINK_STATUS_COLORS[site.status] }} />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-white">{site.siteName} <span className="text-gray-400 font-normal">({site.siteCode})</span></p>
                <p className="text-xs text-gray-500">
                  {site.via ? `lewat ${site.via}` : 'tidak ada rute saat ini'}
                  {site.pendingEvents ? ` • ${site.pendingEvents} antrean` : ''}
                </p>
                {site.introduction && (
                  <p className="text-xs text-gray-400" title={site.introduction.message}>
                    Link langsung: {INTRODUCTION_LABELS[site.introduction.phase]}
                    {site.introduction.phase === 'unreachable' || site.introduction.phase === 'failed' || site.introduction.phase === 'blocked'
                      ? ` — ${site.introduction.message}` : ''}
                  </p>
                )}
              </div>
              <span className="text-[10px] font-bold tracking-wider" style={{ color: LINK_STATUS_COLORS[site.status] }}>
                {LINK_STATUS_LABELS[site.status]}
              </span>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
