import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Clock } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ListState, Panel } from "./common";

const ACTION_LABELS: Record<string, string> = {
  LOGIN_SUCCESS: "Login berhasil",
  LOGIN_FAILED: "Login gagal",
  CREATE_USER: "Tambah user",
  RESTORE_USER: "Pulihkan user",
  UPDATE_USER: "Ubah data user",
  DELETE_USER: "Hapus user",
  DISABLE_USER: "Nonaktifkan akun",
  ENABLE_USER: "Aktifkan akun",
  UPDATE_USER_ROLE: "Ubah role",

  CREATE_RANK: "Tambah pangkat",
  RESTORE_RANK: "Pulihkan pangkat",
  UPDATE_RANK: "Ubah pangkat",
  DELETE_RANK: "Hapus pangkat",
  CREATE_BRANCH: "Tambah kesatuan",
  RESTORE_BRANCH: "Pulihkan kesatuan",
  UPDATE_BRANCH: "Ubah kesatuan",
  DELETE_BRANCH: "Hapus kesatuan",
  UPDATE_CONFIG: "Ubah konfigurasi",
  DELETE_LAPSIT: "Hapus lapsit",
  IMPORT_EXCEL: "Import Excel",
};

/** Short description of what a log entry was about. */
function detail(log: any): string {
  const data = log.newData ?? {};
  if (data.reason) return `NRP ${data.nrp}: ${data.reason}`;
  if (data.nrp) {
    const who = `${data.callsign ? `${data.callsign} · ` : ""}NRP ${data.nrp}`;
    return data.changed ? `${who} (diubah: ${data.changed.join(", ")})` : who;
  }
  return data.callsign ?? data.key ?? data.rankCode ?? data.branchCode ?? `${log.targetTable ?? ""} #${log.targetId ?? "-"}`;
}

function LogList({ entries }: { entries: any[] }) {
  return (
    <div className="max-h-[28rem] space-y-2 overflow-y-auto">
      {entries.map((log) => (
        <div key={log.id} className="flex items-start justify-between gap-3 rounded bg-[#222] p-3">
          <div className="min-w-0">
            <p className={`text-sm ${log.action === "LOGIN_FAILED" ? "text-red-400" : "text-white"}`}>
              {ACTION_LABELS[log.action] ?? log.action}
              {log.actorCallsign && <span className="text-gray-400"> · {log.actorCallsign}</span>}
            </p>
            <p className="break-words text-xs text-gray-400">{detail(log)}</p>
            {log.ipAddress && <p className="text-xs text-gray-500">IP: {log.ipAddress}</p>}
          </div>
          <Badge variant="outline" className="shrink-0 text-xs text-gray-300">
            {new Date(log.createdAt).toLocaleString("id-ID")}
          </Badge>
        </div>
      ))}
    </div>
  );
}

export default function SecurityTab() {
  const security = useQuery<{ summary: any; events: any[] }>({
    queryKey: ["/api/admin/dashboard/security"],
    refetchInterval: 30000,
    staleTime: 0,
  });
  const logs = useQuery<any[]>({ queryKey: ["/api/admin/logs"], refetchInterval: 30000, staleTime: 0 });
  const summary = security.data?.summary;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[
          ["Login gagal (24 jam)", summary?.failedLogins24h],
          ["User online", summary?.onlineUsers],
          ["Akun disabled", summary?.disabledAccounts],
          ["Akun terhapus", summary?.deletedAccounts],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border border-[#333] bg-[#1a1a1a] p-4">
            <p className="text-sm text-gray-400">{label}</p>
            <p className="text-2xl font-bold text-white">{value ?? "–"}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title={<span className="flex items-center"><AlertTriangle className="w-5 h-5 mr-2" />Security Events</span>}>
          <LogList entries={security.data?.events ?? []} />
          <ListState loading={security.isLoading} error={security.error} empty={security.data?.events.length === 0} />
        </Panel>
        <Panel title={<span className="flex items-center"><Clock className="w-5 h-5 mr-2" />Admin Activity Logs</span>}>
          <LogList entries={logs.data ?? []} />
          <ListState loading={logs.isLoading} error={logs.error} empty={logs.data?.length === 0} />
        </Panel>
      </div>
    </div>
  );
}
