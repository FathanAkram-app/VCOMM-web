import { RefreshCw } from 'lucide-react';
import { queryClient } from '@/lib/queryClient';
import { useSites } from '@/hooks/useFederation';
import { LINK_STATUS_COLORS, LINK_STATUS_LABELS, SITES_QUERY_KEY } from '@/lib/federation';

function formatLastSeen(lastSeenAt: string | null): string {
  if (!lastSeenAt) return 'belum pernah terhubung';
  const seconds = Math.max(0, Math.round((Date.now() - new Date(lastSeenAt).getTime()) / 1000));
  if (seconds < 60) return `${seconds} dtk lalu`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} mnt lalu`;
  return new Date(lastSeenAt).toLocaleString('id-ID');
}

/**
 * Link status from this server to every other site. Personnel on a site that is not
 * "TERHUBUNG" cannot be called; messages to them stay pending until the link is back.
 * Hidden on servers without federation.
 */
export default function SiteStatusPanel() {
  const { data, isFetching } = useSites();
  if (!data?.enabled) return null;

  const { self, peers } = data;
  return (
    <div className="bg-[#1a1a1a] rounded-lg p-4 mb-4">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-lg font-medium text-[#8d9c6b]">Status Site</h3>
        <button
          type="button"
          className="p-1 text-[#8d9c6b] hover:text-[#a6c455] disabled:opacity-50"
          onClick={() => queryClient.invalidateQueries({ queryKey: SITES_QUERY_KEY })}
          disabled={isFetching}
          title="Muat ulang"
        >
          <RefreshCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <div className="divide-y divide-[#2a2a2a]">
        {self && (
          <SiteRow
            color={LINK_STATUS_COLORS.connected}
            name={self.siteName}
            meta={`${self.siteCode} • SITE ANDA`}
          />
        )}
        {peers.map((peer) => (
          <SiteRow
            key={peer.siteCode}
            color={LINK_STATUS_COLORS[peer.status]}
            name={peer.siteName}
            meta={`${peer.siteCode} • ${peer.via ? `lewat ${peer.via}` : formatLastSeen(peer.lastSeenAt)}${peer.pendingEvents ? ` • ${peer.pendingEvents} antrean` : ''}`}
            status={LINK_STATUS_LABELS[peer.status]}
          />
        ))}
      </div>

      {peers.length === 0 && (
        <p className="text-xs text-gray-500">Belum ada site lain yang dikonfigurasi di server ini.</p>
      )}
    </div>
  );
}

function SiteRow({ color, name, meta, status }: { color: string; name: string; meta: string; status?: string }) {
  return (
    <div className="flex items-center py-2">
      <span className="mr-3 h-2.5 w-2.5 flex-shrink-0 rounded-full" style={{ backgroundColor: color }} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-white">{name}</p>
        <p className="text-xs text-gray-500">{meta}</p>
      </div>
      {status && (
        <span className="text-[10px] font-bold tracking-wider" style={{ color }}>
          {status}
        </span>
      )}
    </div>
  );
}
