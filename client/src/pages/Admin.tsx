import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Award, BarChart3, Building, FileText, Settings, Shield, Users } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import DashboardTab from "@/components/admin/DashboardTab";
import UsersTab from "@/components/admin/UsersTab";
import LapsitTab from "@/components/admin/LapsitTab";
import ConfigTab from "@/components/admin/ConfigTab";
import ReferenceTab, { BRANCHES_CONFIG, RANKS_CONFIG } from "@/components/admin/ReferenceTab";
import SecurityTab from "@/components/admin/SecurityTab";

const tabClass =
  "shrink-0 h-9 px-3 text-gray-300 hover:bg-[#262626] data-[state=active]:bg-[#2d3328] data-[state=active]:text-[#8d9c6b] data-[state=active]:shadow-none";

/**
 * Admin menu inside the main dashboard (Chat page). Access is checked by AdminGuard on the route,
 * by the menu button, and on every request by the server.
 */
export default function Admin() {
  const { user } = useAuth();
  const [activeTab, setActiveTab] = useState("dashboard");
  const configs = useQuery<any[]>({ queryKey: ["/api/admin/config"] });
  const showLapsit =
    configs.data?.find((c) => c.configKey === "cms_lapsit_management_enabled")?.configValue !== "false";

  if (!user || (user.role !== "admin" && user.role !== "super_admin")) return null;

  const tabs = [
    { value: "dashboard", label: "Dashboard", icon: BarChart3, content: <DashboardTab /> },
    { value: "users", label: "Users", icon: Users, content: <UsersTab currentUser={{ id: user.id, role: user.role }} /> },
    ...(showLapsit ? [{ value: "lapsit", label: "Lapsit", icon: FileText, content: <LapsitTab /> }] : []),
    { value: "config", label: "Config", icon: Settings, content: <ConfigTab /> },
    { value: "ranks", label: "Ranks", icon: Award, content: <ReferenceTab key="ranks" config={RANKS_CONFIG} /> },
    { value: "branches", label: "Branches", icon: Building, content: <ReferenceTab key="branches" config={BRANCHES_CONFIG} /> },
    { value: "security", label: "Security", icon: Shield, content: <SecurityTab /> },
  ];

  return (
    <div className="min-h-full bg-[#111] pb-20 text-white md:pb-0">
      <div className="border-b border-[#333] p-4">
        <h1 className="text-xl font-semibold text-[#8d9c6b]">
          {user.role === "super_admin" ? "Super Admin" : "Admin"} Dashboard
        </h1>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <div className="overflow-x-auto border-b border-[#333] p-4">
          <TabsList className="flex h-auto w-max justify-start gap-2 bg-transparent p-0">
            {tabs.map(({ value, label, icon: Icon }) => (
              <TabsTrigger key={value} value={value} className={tabClass}>
                <Icon className="w-4 h-4 mr-2" />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {tabs.map(({ value, content }) => (
          <TabsContent key={value} value={value} className="m-0 p-4">
            {content}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
