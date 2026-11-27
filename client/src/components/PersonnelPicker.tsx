import { useMemo, useState } from 'react';
import { Check, Search, X } from 'lucide-react';
import SiteBadge from './SiteBadge';

export interface PersonnelOption {
  id: number;
  callsign?: string | null;
  fullName?: string | null;
  firstName?: string | null;
  rank?: string | null;
  branch?: string | null;
  nrp?: string | null;
  status?: string | null;
  isOnline?: boolean;
  homeSite?: string | null;
}

interface PersonnelPickerProps {
  users: PersonnelOption[];
  selectedIds: number[];
  onToggle: (id: number) => void;
  /** Several personnel can be picked (group); otherwise picking one replaces the previous one. */
  multiple?: boolean;
  /** Double click / Enter on a personnel in single mode (e.g. start the chat right away). */
  onConfirm?: (id: number) => void;
  loading?: boolean;
}

const isOnline = (u: PersonnelOption) => u.status === 'online' || !!u.isOnline;
const nameOf = (u: PersonnelOption) => u.callsign || u.fullName || u.firstName || `Personel ${u.id}`;

/** Searchable list of personnel: callsign, name, rank, NRP and site, online first. */
export default function PersonnelPicker({
  users,
  selectedIds,
  onToggle,
  multiple = false,
  onConfirm,
  loading = false,
}: PersonnelPickerProps) {
  const [query, setQuery] = useState('');

  const visible = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return users
      .filter((u) => {
        if (terms.length === 0) return true;
        const haystack = [u.callsign, u.fullName, u.firstName, u.rank, u.branch, u.nrp, u.homeSite]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return terms.every((term) => haystack.includes(term));
      })
      .sort((a, b) => Number(isOnline(b)) - Number(isOnline(a)) || nameOf(a).localeCompare(nameOf(b), 'id'));
  }, [users, query]);

  const onlineCount = useMemo(() => users.filter(isOnline).length, [users]);

  return (
    <div className="rounded-md border border-[#333] bg-[#202020]">
      <div className="flex items-center gap-2 border-b border-[#333] px-3">
        <Search className="h-4 w-4 shrink-0 text-gray-500" />
        <input
          // The direct-chat dialog has nothing else to type in; the group dialog starts at its name field
          autoFocus={!multiple}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !multiple && visible.length > 0) {
              e.preventDefault();
              const first = visible[0];
              if (!selectedIds.includes(first.id)) onToggle(first.id);
              onConfirm?.(first.id);
            }
          }}
          placeholder="Cari callsign, nama, pangkat, atau NRP..."
          className="h-10 w-full bg-transparent text-sm text-gray-200 placeholder:text-gray-500 focus:outline-none"
          aria-label="Cari personel"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery('')}
            className="text-gray-500 hover:text-gray-300"
            aria-label="Hapus pencarian"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <div role="listbox" aria-multiselectable={multiple} className="max-h-72 overflow-y-auto p-1">
        {loading && users.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-gray-500">Memuat personel...</p>
        ) : visible.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-gray-500">
            {query ? `Tidak ada personel untuk "${query}"` : 'Belum ada personel lain'}
          </p>
        ) : (
          visible.map((u) => {
            const selected = selectedIds.includes(u.id);
            const online = isOnline(u);
            const name = nameOf(u);
            const detail = [u.rank, u.fullName && u.fullName !== name ? u.fullName : null, u.branch]
              .filter(Boolean)
              .join(' · ');
            return (
              <button
                key={u.id}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => onToggle(u.id)}
                onDoubleClick={() => !multiple && onConfirm?.(u.id)}
                className={`flex w-full items-center gap-3 rounded px-2 py-2 text-left transition-colors ${
                  selected ? 'bg-[#2d3328]' : 'hover:bg-[#2a2a2a]'
                }`}
              >
                <span className="relative shrink-0">
                  <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#2d3328] text-sm font-semibold text-[#8d9c6b]">
                    {name.charAt(0).toUpperCase()}
                  </span>
                  <span
                    className={`absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-[#202020] ${
                      online ? 'bg-green-500' : 'bg-gray-500'
                    }`}
                    title={online ? 'Online' : 'Offline'}
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className={`truncate text-sm font-medium ${selected ? 'text-[#a9bb80]' : 'text-gray-200'}`}>
                      {name}
                    </span>
                    <SiteBadge siteCode={u.homeSite} />
                  </span>
                  {detail && <span className="block truncate text-xs text-gray-500">{detail}</span>}
                </span>
                {multiple ? (
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                      selected ? 'border-[#8d9c6b] bg-[#8d9c6b] text-black' : 'border-gray-600'
                    }`}
                  >
                    {selected && <Check className="h-3 w-3" />}
                  </span>
                ) : (
                  selected && <Check className="h-4 w-4 shrink-0 text-[#8d9c6b]" />
                )}
              </button>
            );
          })
        )}
      </div>

      <div className="border-t border-[#333] px-3 py-1.5 text-xs text-gray-500">
        {users.length} personel · {onlineCount} online
        {multiple && selectedIds.length > 0 && <span className="text-[#8d9c6b]"> · {selectedIds.length} dipilih</span>}
      </div>
    </div>
  );
}
