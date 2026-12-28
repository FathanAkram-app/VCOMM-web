import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pencil, RotateCcw, Trash2, UserPlus } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  BulkBar, ExcelTools, ListState, Panel, SearchInput, bodyCell, bulkMessage, ghostButton, headCell,
  inputClass, primaryButton, selectClass, useAdminAction, useSelection, type BulkResult,
} from "./common";

const USERS_KEY = "/api/admin/users";
const DELETED_KEY = "/api/admin/users?view=deleted";
const ROLE_LABELS: Record<string, string> = { user: "User", admin: "Admin", super_admin: "Super Admin" };

export interface CurrentUser {
  id: number;
  role: string;
}

interface AdminUserRow {
  id: number;
  callsign: string;
  nrp: string;
  fullName: string | null;
  rank: string | null;
  branch: string | null;
  role: string | null;
  disabled: boolean;
  online: boolean;
  inactiveSeconds: number | null;
  lastSeenAt: string | null;
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return "kurang dari 1 menit";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} menit`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} jam ${minutes % 60} menit`;
  const days = Math.floor(hours / 24);
  return `${days} hari ${hours % 24} jam`;
}

function Presence({ user }: { user: AdminUserRow }) {
  return (
    <div className="flex items-start gap-2 whitespace-nowrap">
      <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${user.online ? "bg-green-500" : "bg-gray-500"}`} />
      <div>
        <p className={user.online ? "text-green-400" : "text-gray-300"}>{user.online ? "Online" : "Offline"}</p>
        {!user.online && (
          <p className="text-xs text-gray-500" title={user.lastSeenAt ? new Date(user.lastSeenAt).toLocaleString("id-ID") : undefined}>
            {user.inactiveSeconds === null ? "Belum pernah aktif" : `Tidak aktif ${formatDuration(user.inactiveSeconds)}`}
          </p>
        )}
      </div>
    </div>
  );
}

export default function UsersTab({ currentUser }: { currentUser: CurrentUser }) {
  const isSuperAdmin = currentUser.role === "super_admin";

  const [view, setView] = useState<"active" | "deleted">("active");
  const [search, setSearch] = useState("");
  const [presence, setPresence] = useState("all");
  const [role, setRole] = useState("all");
  const [branch, setBranch] = useState("all");
  const [rank, setRank] = useState("all");
  const [showAdd, setShowAdd] = useState(false);
  const [editing, setEditing] = useState<AdminUserRow | null>(null);

  const deletedView = view === "deleted";
  const users = useQuery<AdminUserRow[]>({
    queryKey: [deletedView ? DELETED_KEY : USERS_KEY],
    refetchInterval: 10000,
    staleTime: 0,
  });

  // Presence changes arrive over the WebSocket (CallContext)
  useEffect(() => {
    const onMessage = (event: Event) => {
      const message = (event as CustomEvent).detail;
      if (message?.type === "user_status") {
        queryClient.invalidateQueries({ queryKey: [USERS_KEY] });
      }
    };
    window.addEventListener("websocket-message", onMessage);
    return () => window.removeEventListener("websocket-message", onMessage);
  }, []);

  const all = users.data ?? [];
  const branches = Array.from(new Set(all.map((u) => u.branch).filter(Boolean))) as string[];
  const ranks = Array.from(new Set(all.map((u) => u.rank).filter(Boolean))) as string[];
  const needle = search.trim().toLowerCase();
  const filtered = all.filter((u) =>
    (!needle || [u.callsign, u.nrp, u.fullName, u.rank, u.branch].some((v) => v?.toLowerCase().includes(needle))) &&
    (presence === "all" ||
      (presence === "online" && u.online) ||
      (presence === "offline" && !u.online) ||
      (presence === "disabled" && u.disabled)) &&
    (role === "all" || (u.role ?? "user") === role) &&
    (branch === "all" || u.branch === branch) &&
    (rank === "all" || u.rank === rank),
  );

  // Mirrors the server rules (AdminService); the server enforces them
  const canManage = (u: AdminUserRow) =>
    u.id !== currentUser.id && (isSuperAdmin || (u.role !== "admin" && u.role !== "super_admin"));
  const selection = useSelection(filtered.filter(canManage).map((u) => u.id));
  const onlineCount = all.filter((u) => u.online).length;

  const lists = [USERS_KEY, DELETED_KEY, "/api/admin/dashboard/stats"];
  const changeRole = useAdminAction(
    ({ id, value }: { id: number; value: string }) => apiRequest("PUT", `/api/admin/users/${id}/role`, { role: value }),
    { invalidate: lists, success: (_r, v) => `Role diubah menjadi ${ROLE_LABELS[v.value]}` },
  );
  const changeStatus = useAdminAction(
    ({ id, value }: { id: number; value: string }) => apiRequest("PUT", `/api/admin/users/${id}/status`, { status: value }),
    { invalidate: lists, success: (_r, v) => (v.value === "disabled" ? "Akun dinonaktifkan" : "Akun diaktifkan") },
  );
  const remove = useAdminAction<number[], BulkResult>(
    (ids) => apiRequest("POST", "/api/admin/users/bulk-delete", { ids }),
    { invalidate: lists, success: (r) => bulkMessage(r, "dihapus"), onDone: selection.clear },
  );
  const restore = useAdminAction<number[], BulkResult>(
    (ids) => apiRequest("POST", "/api/admin/users/bulk-restore", { ids }),
    { invalidate: lists, success: (r) => bulkMessage(r, "dipulihkan"), onDone: selection.clear },
  );

  const confirmRemove = (ids: number[]) => {
    if (confirm(`Hapus ${ids.length} user? Akunnya tidak bisa login lagi; riwayat pesan tetap ada dan akun bisa dipulihkan.`)) {
      remove.mutate(ids);
    }
  };

  return (
    <Panel
      title={<>User Management <span className="ml-2 text-sm font-normal text-gray-400">
        {deletedView ? `${all.length} terhapus` : `${onlineCount} online · ${all.length - onlineCount} offline`}
      </span></>}
      actions={<>
        <Button size="sm" className={primaryButton} onClick={() => setShowAdd(true)}>
          <UserPlus className="w-4 h-4 mr-2" />Tambah User
        </Button>
        <ExcelTools resource="users" invalidate={lists} />
      </>}
    >
      <div className="mb-4 flex flex-wrap gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Cari callsign, NRP, nama…" />
        <select aria-label="Status" className={selectClass} value={presence} onChange={(e) => setPresence(e.target.value)}>
          <option value="all">Semua status</option>
          <option value="online">Online</option>
          <option value="offline">Offline</option>
          <option value="disabled">Disabled</option>
        </select>
        <select aria-label="Role" className={selectClass} value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="all">Semua role</option>
          {Object.entries(ROLE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <select aria-label="Kesatuan" className={selectClass} value={branch} onChange={(e) => setBranch(e.target.value)}>
          <option value="all">Semua kesatuan</option>
          {branches.map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        <select aria-label="Pangkat" className={selectClass} value={rank} onChange={(e) => setRank(e.target.value)}>
          <option value="all">Semua pangkat</option>
          {ranks.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        <select aria-label="Tampilan" className={selectClass} value={view}
          onChange={(e) => { setView(e.target.value as "active" | "deleted"); selection.clear(); }}>
          <option value="active">User aktif</option>
          <option value="deleted">User terhapus</option>
        </select>
      </div>

      <BulkBar count={selection.ids.length} pending={remove.isPending || restore.isPending}
        label={deletedView ? "Pulihkan" : "Hapus terpilih"}
        icon={deletedView ? <RotateCcw className="w-4 h-4 mr-2" /> : undefined}
        onClick={() => (deletedView ? restore.mutate(selection.ids) : confirmRemove(selection.ids))} />

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[#333]">
              <th className="p-3 w-8">
                <input type="checkbox" aria-label="Pilih semua" checked={selection.allSelected} onChange={selection.toggleAll} />
              </th>
              {["Aktivitas", "Callsign", "NRP", "Nama", "Pangkat", "Kesatuan", "Role", "Akun", "Aksi"].map((h) => (
                <th key={h} className={headCell}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((u) => {
              const self = u.id === currentUser.id;
              const manageable = canManage(u);
              return (
                <tr key={u.id} className="border-b border-[#2a2a2a] hover:bg-[#222]">
                  <td className="p-3">
                    <input type="checkbox" aria-label={`Pilih ${u.callsign}`} disabled={!manageable}
                      checked={manageable && selection.has(u.id)} onChange={() => selection.toggle(u.id)} />
                  </td>
                  <td className={bodyCell}><Presence user={u} /></td>
                  <td className={`${bodyCell} font-medium text-white`}>
                    {u.callsign}{self && <Badge variant="outline" className="ml-2 text-gray-400">Anda</Badge>}
                  </td>
                  <td className={bodyCell}>{u.nrp}</td>
                  <td className={bodyCell}>{u.fullName || "-"}</td>
                  <td className={bodyCell}>{u.rank || "-"}</td>
                  <td className={bodyCell}>{u.branch || "-"}</td>
                  <td className={bodyCell}>
                    {isSuperAdmin && !self && !deletedView ? (
                      <select aria-label={`Role ${u.callsign}`} className={selectClass} value={u.role ?? "user"}
                        onChange={(e) => {
                          const value = e.target.value;
                          if (confirm(`Ubah role ${u.callsign} menjadi ${ROLE_LABELS[value]}?`)) changeRole.mutate({ id: u.id, value });
                        }}>
                        {Object.entries(ROLE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                      </select>
                    ) : ROLE_LABELS[u.role ?? "user"]}
                  </td>
                  <td className={bodyCell}>
                    {manageable && !deletedView ? (
                      <select aria-label={`Status akun ${u.callsign}`} className={selectClass}
                        value={u.disabled ? "disabled" : "active"} disabled={changeStatus.isPending}
                        onChange={(e) => changeStatus.mutate({ id: u.id, value: e.target.value })}>
                        <option value="active">Enabled</option>
                        <option value="disabled">Disabled</option>
                      </select>
                    ) : u.disabled ? "Disabled" : "Enabled"}
                  </td>
                  <td className={bodyCell}>
                    {deletedView ? (
                      manageable && (
                        <Button size="sm" variant="outline" className={ghostButton} onClick={() => restore.mutate([u.id])}>
                          <RotateCcw className="w-4 h-4 mr-2" />Pulihkan
                        </Button>
                      )
                    ) : self ? <span className="text-gray-600">Hanya lihat</span> : (
                      manageable && (
                        <div className="flex gap-2">
                          <Button size="sm" variant="outline" title="Edit" aria-label={`Edit ${u.callsign}`}
                            className={ghostButton} onClick={() => setEditing(u)}>
                            <Pencil className="w-4 h-4" />
                          </Button>
                          <Button size="sm" variant="outline" title="Hapus" aria-label={`Hapus ${u.callsign}`}
                            className="border-red-400 bg-transparent text-red-400 hover:bg-red-900 hover:text-white"
                            onClick={() => confirmRemove([u.id])}>
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>
                      )
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <ListState loading={users.isLoading} error={users.error} empty={filtered.length === 0} />

      {showAdd && <UserDialog isSuperAdmin={isSuperAdmin} invalidate={lists} onClose={() => setShowAdd(false)} />}
      {editing && (
        <UserDialog user={editing} isSuperAdmin={isSuperAdmin} invalidate={[...lists, "/api/all-users"]}
          onClose={() => setEditing(null)} />
      )}
    </Panel>
  );
}

/** Keeps a stored value selectable when the Ranks / Branches list no longer offers it. */
const withCurrent = (options: { value: string; label: string }[], current: string) =>
  !current || options.some((o) => o.value === current) ? options : [{ value: current, label: current }, ...options];

/** Adds a user, or edits one when `user` is given. */
function UserDialog({ user, isSuperAdmin, invalidate, onClose }: {
  user?: AdminUserRow; isSuperAdmin: boolean; invalidate: string[]; onClose: () => void;
}) {
  const [form, setForm] = useState({
    nrp: user?.nrp ?? "", callsign: user?.callsign ?? "", fullName: user?.fullName ?? "", password: "",
    rank: user?.rank ?? "", branch: user?.branch ?? "", role: user?.role ?? "user",
  });
  const set = (key: keyof typeof form, value: string) => setForm((f) => ({ ...f, [key]: value }));
  const branches = useQuery<any[]>({ queryKey: ["/api/admin/branches"] });
  const ranks = useQuery<any[]>({ queryKey: ["/api/admin/ranks"] });
  const branchOptions = withCurrent(
    (branches.data ?? []).map((b) => ({ value: b.branchName, label: b.branchName })), form.branch);
  const rankOptions = withCurrent(
    (ranks.data ?? []).filter((r) => !form.branch || r.branch === form.branch)
      .map((r) => ({ value: r.rankName, label: `${r.rankName} (${r.branch})` })),
    form.rank);

  const save = useAdminAction<void, { outcome?: string; passwordChanged?: boolean }>(
    () => (user
      ? apiRequest("PUT", `/api/admin/users/${user.id}`, form)
      : apiRequest("POST", "/api/admin/users", form)),
    {
      invalidate,
      success: (r) => {
        if (user) return r.passwordChanged ? "Data dan password disimpan, user harus login ulang" : "Data user disimpan";
        return r.outcome === "restored" ? "Akun lama dengan NRP ini dipulihkan" : "User ditambahkan";
      },
      onDone: onClose,
    },
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto bg-[#1a1a1a] border-[#333] text-white">
        <DialogHeader><DialogTitle className="text-[#8d9c6b]">{user ? `Edit User ${user.callsign}` : "Tambah User"}</DialogTitle></DialogHeader>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          <div>
            <Label htmlFor="nrp">NRP (angka)</Label>
            <Input id="nrp" required inputMode="numeric" pattern={form.nrp === user?.nrp ? undefined : "[0-9]{1,30}"} value={form.nrp}
              onChange={(e) => set("nrp", e.target.value.replace(/\D/g, ""))} className={inputClass} />
          </div>
          <div>
            <Label htmlFor="callsign">Callsign</Label>
            <Input id="callsign" required value={form.callsign} onChange={(e) => set("callsign", e.target.value)} className={inputClass} />
          </div>
          <div>
            <Label htmlFor="fullName">Nama lengkap</Label>
            <Input id="fullName" value={form.fullName} onChange={(e) => set("fullName", e.target.value)} className={inputClass} />
          </div>
          <div>
            <Label htmlFor="password">{user ? "Password baru (min. 6)" : "Password awal (min. 6)"}</Label>
            <Input id="password" type="password" required={!user} minLength={6} autoComplete="new-password" value={form.password}
              placeholder={user ? "Kosongkan jika tidak diganti" : undefined}
              onChange={(e) => set("password", e.target.value)} className={inputClass} />
            {user && form.password && (
              <p className="mt-1 text-xs text-yellow-500">User ini akan logout dari semua perangkat dan login dengan password baru.</p>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="branch">Kesatuan</Label>
              <select id="branch" className={`${selectClass} w-full`} value={form.branch}
                onChange={(e) => setForm((f) => ({ ...f, branch: e.target.value, rank: "" }))}>
                <option value="">-</option>
                {branchOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            <div>
              <Label htmlFor="rank">Pangkat</Label>
              <select id="rank" className={`${selectClass} w-full`} value={form.rank} onChange={(e) => set("rank", e.target.value)}>
                <option value="">-</option>
                {rankOptions.map((o, i) => <option key={i} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          </div>
          {isSuperAdmin && (
            <div>
              <Label htmlFor="role">Role</Label>
              <select id="role" className={`${selectClass} w-full`} value={form.role} onChange={(e) => set("role", e.target.value)}>
                {Object.entries(ROLE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
          )}
          <Button type="submit" className={`w-full ${primaryButton}`} disabled={save.isPending}>Simpan</Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
