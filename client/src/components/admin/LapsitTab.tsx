import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Eye, Trash2 } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LAPSIT_PRIORITY, LAPSIT_STATUS } from "@shared/schema";
import {
  ExcelTools, ListState, Panel, SearchInput, bodyCell, ghostButton, headCell, selectClass, useAdminAction,
} from "./common";

const KEY = "/api/admin/lapsit";

const formatDate = (value: string) =>
  new Date(value).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });

export default function LapsitTab() {
  const reports = useQuery<any[]>({ queryKey: [KEY], refetchInterval: 30000, staleTime: 0 });
  const [search, setSearch] = useState("");
  const [priority, setPriority] = useState("all");
  const [status, setStatus] = useState("all");
  const [open, setOpen] = useState<any>(null);

  const needle = search.trim().toLowerCase();
  const all = reports.data ?? [];
  const filtered = all.filter((r) =>
    (!needle || [r.title, r.categoryName, r.reporterName, r.reporterNrp, r.location, r.details]
      .some((v) => v?.toLowerCase().includes(needle))) &&
    (priority === "all" || r.priority === priority) &&
    (status === "all" || r.status === status),
  );

  const remove = useAdminAction<number>((id) => apiRequest("DELETE", `${KEY}/${id}`), {
    invalidate: [KEY],
    success: () => "Laporan dihapus",
  });

  return (
    <Panel
      title={<>Laporan Situasi (Lapsit) <span className="ml-2 text-sm font-normal text-gray-400">{filtered.length} / {all.length}</span></>}
      actions={<ExcelTools resource="lapsit" invalidate={[KEY]} />}
    >
      <div className="mb-4 flex flex-wrap gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Cari judul, kategori, pelapor, lokasi…" />
        <select aria-label="Prioritas" className={selectClass} value={priority} onChange={(e) => setPriority(e.target.value)}>
          <option value="all">Semua prioritas</option>
          {LAPSIT_PRIORITY.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        <select aria-label="Status" className={selectClass} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="all">Semua status</option>
          {LAPSIT_STATUS.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[#333]">
              {["Tanggal", "Pelapor", "Kategori", "Judul", "Lokasi", "Prioritas", "Status", "Aksi"].map((h) => (
                <th key={h} className={headCell}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((r) => (
              <tr key={r.id} className="border-b border-[#2a2a2a] hover:bg-[#222]">
                <td className={`${bodyCell} whitespace-nowrap`}>{formatDate(r.createdAt)}</td>
                <td className={bodyCell}>{r.reporterName ?? r.reporterId}</td>
                <td className={bodyCell}>{r.categoryName ?? "-"}</td>
                <td className={`${bodyCell} text-white`}>{r.title}</td>
                <td className={bodyCell}>{r.location || "-"}</td>
                <td className={bodyCell}>
                  <Badge variant={r.priority === "urgent" ? "destructive" : "secondary"}>{r.priority}</Badge>
                </td>
                <td className={bodyCell}>{r.status}</td>
                <td className={bodyCell}>
                  <div className="flex gap-1">
                    <Button size="sm" variant="outline" className={ghostButton} title="Lihat" aria-label="Lihat"
                      onClick={() => setOpen(r)}>
                      <Eye className="w-4 h-4" />
                    </Button>
                    <Button size="sm" variant="outline" title="Hapus" aria-label="Hapus"
                      className="border-red-400 bg-transparent text-red-400 hover:bg-red-900 hover:text-white"
                      onClick={() => confirm("Hapus laporan ini secara permanen?") && remove.mutate(r.id)}>
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ListState loading={reports.isLoading} error={reports.error} empty={filtered.length === 0} />

      <Dialog open={open !== null} onOpenChange={(value) => !value && setOpen(null)}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto bg-[#1a1a1a] border-[#333] text-white">
          {open && (
            <>
              <DialogHeader><DialogTitle className="text-[#8d9c6b]">{open.title}</DialogTitle></DialogHeader>
              <p className="text-sm text-gray-400">
                {open.reporterName} ({open.reporterNrp}) · {open.categoryName} · {formatDate(open.createdAt)} · {open.classification}
                {open.location ? ` · ${open.location}` : ""}
              </p>
              <p className="whitespace-pre-wrap rounded-lg bg-[#222] p-4 text-sm">{open.details}</p>
              {open.attachmentUrl && (
                <a href={open.attachmentUrl} target="_blank" rel="noopener noreferrer" className="block">
                  <img src={open.attachmentUrl} alt={open.attachmentName ?? "Lampiran"} className="max-h-96 rounded-lg" />
                  <span className="text-sm text-blue-400">{open.attachmentName ?? "Buka lampiran"}</span>
                </a>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </Panel>
  );
}
