import { useQuery } from "@tanstack/react-query";
import { Database, MessageSquare, Phone, Server, UserCheck, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Panel, errorMessage } from "./common";

function Stat({ icon, label, value, note }: { icon: React.ReactNode; label: string; value?: number; note: string }) {
  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardContent className="flex items-center gap-4 p-6">
        {icon}
        <div>
          <p className="text-sm text-gray-400">{label}</p>
          <p className="text-2xl font-bold text-white">{value ?? "–"}</p>
          <p className="text-xs text-gray-500">{note}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between py-1">
      <span className="text-gray-300">{label}</span>
      <span className="text-white">{children}</span>
    </div>
  );
}

export default function DashboardTab() {
  const stats = useQuery<any>({ queryKey: ["/api/admin/dashboard/stats"], refetchInterval: 10000, staleTime: 0 });
  const health = useQuery<any>({ queryKey: ["/api/admin/dashboard/health"], refetchInterval: 30000, staleTime: 0 });

  const s = stats.data;
  const h = health.data;
  const uptime = h?.server?.uptime ?? 0;
  const failed = stats.error ?? health.error;

  return (
    <div className="space-y-6">
      {failed ? <p className="text-red-400">{errorMessage(failed, "Gagal memuat dashboard")}</p> : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat icon={<UserCheck className="w-8 h-8 text-[#8d9c6b]" />} label="User Online" value={s?.users.online}
          note={`Total: ${s?.users.total ?? "–"}`} />
        <Stat icon={<MessageSquare className="w-8 h-8 text-blue-400" />} label="Pesan Hari Ini" value={s?.messages.today}
          note={`Total: ${s?.messages.total ?? "–"}`} />
        <Stat icon={<Phone className="w-8 h-8 text-green-400" />} label="Panggilan Hari Ini" value={s?.calls.today}
          note={`Total: ${s?.calls.total ?? "–"}`} />
        <Stat icon={<Users className="w-8 h-8 text-purple-400" />} label="Percakapan" value={s?.conversations.total}
          note="Chat dan grup" />
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Panel title={<span className="flex items-center"><Database className="w-5 h-5 mr-2" />Database Status</span>}>
          <Row label="Status">
            <Badge variant={h?.database.status === "healthy" ? "default" : "destructive"}>
              {h?.database.status ?? "–"}
            </Badge>
          </Row>
          <Row label="Ukuran">{h?.database.size ?? "–"}</Row>
        </Panel>

        <Panel title={<span className="flex items-center"><Server className="w-5 h-5 mr-2" />Server Status</span>}>
          <Row label="Status">
            <Badge variant={health.isError ? "destructive" : "default"}>
              {health.isError ? "tidak terjangkau" : h?.server.status ?? "–"}
            </Badge>
          </Row>
          <Row label="Uptime">{h ? `${Math.floor(uptime / 3600)}j ${Math.floor((uptime % 3600) / 60)}m` : "–"}</Row>
          <Row label="Memori">{h ? `${Math.round(h.server.memory.rss / 1024 / 1024)} MB` : "–"}</Row>
        </Panel>
      </div>
    </div>
  );
}
