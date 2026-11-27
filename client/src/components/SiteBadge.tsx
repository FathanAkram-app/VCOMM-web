import { useSiteStatus } from '@/hooks/useFederation';
import { LINK_STATUS_COLORS, LINK_STATUS_LABELS } from '@/lib/federation';

interface SiteBadgeProps {
  /** Site code of a personnel whose account lives on another site. Renders nothing when empty. */
  siteCode?: string | null;
  className?: string;
}

/** Small tag that marks personnel from another site, colored by that site's link status. */
export default function SiteBadge({ siteCode, className = '' }: SiteBadgeProps) {
  const status = useSiteStatus(siteCode) ?? 'connecting';
  if (!siteCode) return null;

  const color = LINK_STATUS_COLORS[status];
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-px text-[9px] font-bold tracking-wide ${className}`}
      style={{ borderColor: color, color }}
      title={`Site ${siteCode}: ${LINK_STATUS_LABELS[status]}`}
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} />
      {siteCode}
    </span>
  );
}
