import { useRef, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { Download, FileSpreadsheet, Search, Trash2, Upload } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

export const inputClass = "bg-[#2a2a2a] border-[#444] text-white";
export const selectClass = "h-10 rounded-md border border-[#444] bg-[#2a2a2a] px-3 text-sm text-white disabled:opacity-50";
export const primaryButton = "bg-[#8d9c6b] hover:bg-[#9dac7b] text-black";
export const ghostButton = "border-[#444] bg-transparent text-gray-200 hover:bg-[#333] hover:text-white";
export const headCell = "text-left p-3 text-sm font-medium text-gray-400 whitespace-nowrap";
export const bodyCell = "p-3 text-sm text-gray-300";

/** Readable message from an apiRequest error ('403: {"message": ...}'). */
export function errorMessage(error: unknown, fallback = "Terjadi kesalahan"): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  try {
    const parsed = JSON.parse(text.slice(text.indexOf(":") + 1).trim());
    if (parsed?.message) return parsed.message;
  } catch {
    // not JSON
  }
  return fallback;
}

/** A mutation that reports the outcome and refreshes the lists it touched. */
export function useAdminAction<TVariables, TResult = any>(
  run: (variables: TVariables) => Promise<Response>,
  options: {
    invalidate: string[];
    success?: (result: TResult, variables: TVariables) => string;
    onDone?: (result: TResult) => void;
  },
) {
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (variables: TVariables) => (await (await run(variables)).json()) as TResult,
    onSuccess: (result, variables) => {
      for (const key of [...options.invalidate, "/api/admin/logs"]) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
      if (options.success) toast({ title: "Berhasil", description: options.success(result, variables) });
      options.onDone?.(result);
    },
    onError: (error) => {
      toast({ title: "Gagal", description: errorMessage(error), variant: "destructive" });
    },
  });
}

export interface BulkResult {
  deleted?: number;
  restored?: number;
  skipped: Array<{ name: string; reason: string }>;
}

export function bulkMessage(result: BulkResult, verb: string): string {
  const count = result.deleted ?? result.restored ?? 0;
  const skipped = result.skipped.map((s) => `${s.name}: ${s.reason}`).join("; ");
  return `${count} data ${verb}.${skipped ? ` Dilewati: ${skipped}` : ""}`;
}

/** Row selection; only rows that are currently visible (after filtering) count. */
export function useSelection(visibleIds: number[]) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const ids = visibleIds.filter((id) => selected.has(id));
  const allSelected = visibleIds.length > 0 && ids.length === visibleIds.length;
  return {
    ids,
    has: (id: number) => selected.has(id),
    allSelected,
    toggle: (id: number) =>
      setSelected((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    toggleAll: () => setSelected(allSelected ? new Set() : new Set(visibleIds)),
    clear: () => setSelected(new Set()),
  };
}

export function BulkBar({ count, label, onClick, pending, icon }: {
  count: number; label: string; onClick: () => void; pending?: boolean; icon?: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div className="mb-3 flex items-center justify-between rounded-lg border border-[#555] bg-[#222] px-3 py-2">
      <span className="text-sm text-gray-200">{count} dipilih</span>
      <Button size="sm" variant="outline" disabled={pending} onClick={onClick}
        className="border-red-400 bg-transparent text-red-400 hover:bg-red-900 hover:text-white">
        {icon ?? <Trash2 className="w-4 h-4 mr-2" />}
        {label}
      </Button>
    </div>
  );
}

export function SearchInput({ value, onChange, placeholder }: {
  value: string; onChange: (value: string) => void; placeholder: string;
}) {
  return (
    <div className="relative min-w-[220px] flex-1">
      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
        className={`${inputClass} pl-10`} />
    </div>
  );
}

export function Panel({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
        <CardTitle className="text-lg text-[#8d9c6b]">{title}</CardTitle>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

export function ListState({ loading, error, empty }: { loading: boolean; error: unknown; empty: boolean }) {
  if (loading) return <p className="py-8 text-center text-gray-400">Memuat…</p>;
  if (error) return <p className="py-8 text-center text-red-400">{errorMessage(error, "Gagal memuat data")}</p>;
  if (empty) return <p className="py-8 text-center text-gray-500">Tidak ada data</p>;
  return null;
}

interface ImportResult {
  total: number;
  created: number;
  restored: number;
  skipped: number;
  errors: Array<{ row: number; message: string }>;
}

/** Template, import, and export buttons for one kind of data. Files are built by the server. */
export function ExcelTools({ resource, invalidate }: {
  resource: "users" | "ranks" | "branches" | "lapsit"; invalidate: string[];
}) {
  const { toast } = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const importFile = useMutation({
    mutationFn: async (file: File) => {
      const body = new FormData();
      body.append("file", file);
      const res = await fetch(`/api/admin/excel/${resource}/import`, { method: "POST", body, credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
      return (await res.json()) as ImportResult;
    },
    onSuccess: (data) => {
      for (const key of [...invalidate, "/api/admin/logs"]) queryClient.invalidateQueries({ queryKey: [key] });
      setResult(data);
    },
    onError: (error) => toast({ title: "Import gagal", description: errorMessage(error), variant: "destructive" }),
  });

  const download = async (kind: "export" | "template") => {
    try {
      const res = await apiRequest("GET", `/api/admin/excel/${resource}/${kind}`);
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `${kind === "export" ? "vcomm" : "template"}-${resource}.xlsx`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      toast({ title: "Gagal mengunduh", description: errorMessage(error), variant: "destructive" });
    }
  };

  return (
    <>
      <Button size="sm" variant="outline" className={ghostButton} onClick={() => download("template")}>
        <FileSpreadsheet className="w-4 h-4 mr-2" />Template
      </Button>
      <Button size="sm" variant="outline" className={ghostButton} disabled={importFile.isPending}
        onClick={() => fileInput.current?.click()}>
        <Upload className="w-4 h-4 mr-2" />{importFile.isPending ? "Mengimpor…" : "Import Excel"}
      </Button>
      <Button size="sm" variant="outline" className={ghostButton} onClick={() => download("export")}>
        <Download className="w-4 h-4 mr-2" />Export Excel
      </Button>
      <input ref={fileInput} type="file" accept=".xlsx" className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ""; // allow choosing the same file again
          if (file) importFile.mutate(file);
        }} />

      <Dialog open={result !== null} onOpenChange={(open) => !open && setResult(null)}>
        <DialogContent className="bg-[#1a1a1a] border-[#333] text-white">
          <DialogHeader><DialogTitle className="text-[#8d9c6b]">Hasil import</DialogTitle></DialogHeader>
          {result && (
            <div className="space-y-3 text-sm">
              <p>
                {result.total} baris: {result.created} ditambahkan, {result.restored} dipulihkan,{" "}
                {result.skipped} sudah ada (dilewati), {result.errors.length} gagal.
              </p>
              {result.errors.length > 0 && (
                <ul className="max-h-60 overflow-y-auto rounded-lg bg-[#222] p-3 text-red-300">
                  {result.errors.map((e) => <li key={e.row}>Baris {e.row}: {e.message}</li>)}
                </ul>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
