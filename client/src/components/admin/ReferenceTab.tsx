import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  BulkBar, ExcelTools, ListState, Panel, SearchInput, bodyCell, bulkMessage, ghostButton, headCell,
  inputClass, primaryButton, selectClass, useAdminAction, useSelection, type BulkResult,
} from "./common";

/** Ranks and branches are the same screen (list, filter, add/edit, bulk delete, Excel). */
interface Field {
  key: string;
  label: string;
  type?: "text" | "number" | "boolean" | "branch";
  required?: boolean;
}

interface Config {
  resource: "ranks" | "branches";
  title: string;
  noun: string;
  fields: Field[];
}

export const RANKS_CONFIG: Config = {
  resource: "ranks",
  title: "Military Ranks",
  noun: "pangkat",
  fields: [
    { key: "rankCode", label: "Kode", required: true },
    { key: "rankName", label: "Nama Pangkat", required: true },
    { key: "branch", label: "Kesatuan", type: "branch", required: true },
    { key: "level", label: "Level (1-20)", type: "number", required: true },
    { key: "isOfficer", label: "Perwira", type: "boolean" },
  ],
};

export const BRANCHES_CONFIG: Config = {
  resource: "branches",
  title: "Military Branches",
  noun: "kesatuan",
  fields: [
    { key: "branchCode", label: "Kode", required: true },
    { key: "branchName", label: "Nama", required: true },
    { key: "branchFullName", label: "Nama Lengkap", required: true },
    { key: "description", label: "Deskripsi" },
  ],
};

export default function ReferenceTab({ config }: { config: Config }) {
  const { resource, title, noun, fields } = config;
  const key = `/api/admin/${resource}`;
  const items = useQuery<any[]>({ queryKey: [key], staleTime: 0 });

  const [search, setSearch] = useState("");
  const [branch, setBranch] = useState("all");
  const [officer, setOfficer] = useState("all");
  const [editing, setEditing] = useState<Record<string, any> | null>(null);

  const isRanks = resource === "ranks";
  const needle = search.trim().toLowerCase();
  const all = items.data ?? [];
  const branchNames = Array.from(new Set(all.map((i) => i.branch).filter(Boolean))) as string[];
  const filtered = all.filter((item) =>
    (!needle || fields.some((f) => String(item[f.key] ?? "").toLowerCase().includes(needle))) &&
    (!isRanks || branch === "all" || item.branch === branch) &&
    (!isRanks || officer === "all" || String(!!item.isOfficer) === officer),
  );
  const selection = useSelection(filtered.map((i) => i.id));

  const remove = useAdminAction<number[], BulkResult>(
    (ids) => apiRequest("POST", `${key}/bulk-delete`, { ids }),
    { invalidate: [key], success: (r) => bulkMessage(r, "dihapus"), onDone: selection.clear },
  );
  const confirmRemove = (ids: number[]) => {
    if (confirm(`Hapus ${ids.length} ${noun}?`)) remove.mutate(ids);
  };

  return (
    <Panel
      title={<>{title} <span className="ml-2 text-sm font-normal text-gray-400">{filtered.length} / {all.length}</span></>}
      actions={<>
        <Button size="sm" className={primaryButton} onClick={() => setEditing({})}>
          <Plus className="w-4 h-4 mr-2" />Tambah
        </Button>
        <ExcelTools resource={resource} invalidate={[key]} />
      </>}
    >
      <div className="mb-4 flex flex-wrap gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder={`Cari ${noun}…`} />
        {isRanks && (
          <>
            <select aria-label="Kesatuan" className={selectClass} value={branch} onChange={(e) => setBranch(e.target.value)}>
              <option value="all">Semua kesatuan</option>
              {branchNames.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
            <select aria-label="Golongan" className={selectClass} value={officer} onChange={(e) => setOfficer(e.target.value)}>
              <option value="all">Semua golongan</option>
              <option value="true">Perwira</option>
              <option value="false">Non-perwira</option>
            </select>
          </>
        )}
      </div>

      <BulkBar count={selection.ids.length} label="Hapus terpilih" pending={remove.isPending}
        onClick={() => confirmRemove(selection.ids)} />

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[#333]">
              <th className="p-3 w-8">
                <input type="checkbox" aria-label="Pilih semua" checked={selection.allSelected} onChange={selection.toggleAll} />
              </th>
              {fields.map((f) => <th key={f.key} className={headCell}>{f.label}</th>)}
              <th className={headCell}>Aksi</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((item) => (
              <tr key={item.id} className="border-b border-[#2a2a2a] hover:bg-[#222]">
                <td className="p-3">
                  <input type="checkbox" aria-label={`Pilih ${item[fields[1].key]}`} checked={selection.has(item.id)}
                    onChange={() => selection.toggle(item.id)} />
                </td>
                {fields.map((f) => (
                  <td key={f.key} className={bodyCell}>
                    {f.type === "boolean" ? (item[f.key] ? "Ya" : "Tidak") : item[f.key] || "-"}
                  </td>
                ))}
                <td className={bodyCell}>
                  <div className="flex gap-1">
                    <Button size="sm" variant="outline" className={ghostButton} title="Ubah" aria-label="Ubah"
                      onClick={() => setEditing(item)}>
                      <Pencil className="w-4 h-4" />
                    </Button>
                    <Button size="sm" variant="outline" title="Hapus" aria-label="Hapus"
                      className="border-red-400 bg-transparent text-red-400 hover:bg-red-900 hover:text-white"
                      onClick={() => confirmRemove([item.id])}>
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ListState loading={items.isLoading} error={items.error} empty={filtered.length === 0} />

      {editing && <EditDialog config={config} item={editing} onClose={() => setEditing(null)} />}
    </Panel>
  );
}

function EditDialog({ config, item, onClose }: { config: Config; item: Record<string, any>; onClose: () => void }) {
  const key = `/api/admin/${config.resource}`;
  const branches = useQuery<any[]>({ queryKey: ["/api/admin/branches"] });
  const [form, setForm] = useState<Record<string, any>>(() =>
    Object.fromEntries(config.fields.map((f) => [f.key, item[f.key] ?? (f.type === "boolean" ? false : "")])),
  );
  const set = (name: string, value: unknown) => setForm((f) => ({ ...f, [name]: value }));

  const save = useAdminAction<void>(
    () => (item.id ? apiRequest("PUT", `${key}/${item.id}`, form) : apiRequest("POST", key, form)),
    { invalidate: [key], success: () => `Data ${config.noun} disimpan`, onDone: onClose },
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto bg-[#1a1a1a] border-[#333] text-white">
        <DialogHeader>
          <DialogTitle className="text-[#8d9c6b]">{item.id ? "Ubah" : "Tambah"} {config.noun}</DialogTitle>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          {config.fields.map((f) =>
            f.type === "boolean" ? (
              <label key={f.key} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={!!form[f.key]} onChange={(e) => set(f.key, e.target.checked)} />
                {f.label}
              </label>
            ) : (
              <div key={f.key}>
                <Label htmlFor={f.key}>{f.label}</Label>
                {f.type === "branch" ? (
                  <select id={f.key} required className={`${selectClass} w-full`} value={form[f.key]}
                    onChange={(e) => set(f.key, e.target.value)}>
                    <option value="">Pilih kesatuan</option>
                    {(branches.data ?? []).map((b) => <option key={b.id} value={b.branchName}>{b.branchName}</option>)}
                  </select>
                ) : (
                  <Input id={f.key} required={f.required} type={f.type === "number" ? "number" : "text"}
                    min={f.type === "number" ? 1 : undefined} max={f.type === "number" ? 20 : undefined}
                    value={form[f.key]} onChange={(e) => set(f.key, e.target.value)} className={inputClass} />
                )}
              </div>
            ),
          )}
          <Button type="submit" className={`w-full ${primaryButton}`} disabled={save.isPending}>Simpan</Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
