import { useState, useEffect } from "react";
import { useAuth } from "@/hooks/useAuth";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { 
  Table, 
  TableBody, 
  TableCell, 
  TableHead, 
  TableHeader, 
  TableRow 
} from "@/components/ui/table";
import { 
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { 
  Plus, Edit, Trash2, Settings, Users, Building, Award, 
  BarChart3, Shield, Activity, Database, Server, MessageSquare,
  Phone, UserCheck, AlertTriangle, Network, ArrowLeft
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { Badge } from "@/components/ui/badge";
import FederationAdminTab from "@/components/FederationAdminTab";
import SiteBadge from "@/components/SiteBadge";

/** Readable message from an apiRequest error ('403: {"message": ...}'). */
function apiErrorMessage(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message : String(error ?? '');
  const json = text.slice(text.indexOf(':') + 1).trim();
  try {
    const parsed = JSON.parse(json);
    if (parsed?.message) return parsed.message;
  } catch {
    // not JSON
  }
  return fallback;
}

const ROLE_LABELS: Record<string, string> = { user: 'User', admin: 'Admin', super_admin: 'Super Admin' };

export default function Admin({ embedded = false }: { embedded?: boolean }) {
  const { user, isLoading } = useAuth();
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState("dashboard");
  const tabClass = "shrink-0 h-9 px-3 text-gray-300 hover:bg-[#262626] data-[state=active]:bg-[#2d3328] data-[state=active]:text-[#8d9c6b] data-[state=active]:shadow-none";
  const [authChecked, setAuthChecked] = useState(false);
  // Requests from other sites waiting for an answer: count on the Federasi tab
  const { data: pairRequestCount } = useQuery<{ incoming: number }>({
    queryKey: ['/api/admin/federation/requests/pending-count'],
    enabled: user?.role === 'super_admin',
    refetchInterval: 30000,
  });
  const pendingPairRequests = pairRequestCount?.incoming ?? 0;

  useEffect(() => {
    // Enhanced authentication check for admin access
    const checkAdminAccess = async () => {
      try {
        const response = await fetch('/api/auth/user', {
          credentials: 'include'
        });
        
        if (!response.ok) {
          // Not authenticated at all
          alert('Anda belum login. Silakan login terlebih dahulu.');
          window.location.href = '/login';
          return;
        }
        
        const userData = await response.json();
        
        if (!userData || (userData.role !== 'admin' && userData.role !== 'super_admin')) {
          // Authenticated but not admin
          alert('Akses ditolak. Anda tidak memiliki hak akses Admin.');
          window.location.href = '/';
          return;
        }
        
        setAuthChecked(true);
      } catch (error) {
        console.error('Error checking admin access:', error);
        alert('Terjadi kesalahan saat memeriksa akses. Silakan login ulang.');
        window.location.href = '/login';
      }
    };

    if (!isLoading) {
      checkAdminAccess();
    }
  }, [isLoading]);

  // Show loading until authentication is verified
  if (isLoading || !authChecked) {
    return (
      <div className="min-h-screen bg-[#111] flex items-center justify-center">
        <div className="flex flex-col items-center space-y-4">
          <div className="w-10 h-10 border-4 border-[#8d9c6b] border-t-transparent rounded-full animate-spin"></div>
          <div className="text-[#8d9c6b]">VERIFYING ADMIN ACCESS...</div>
        </div>
      </div>
    );
  }

  // Double check user authentication
  if (!user || (user.role !== 'admin' && user.role !== 'super_admin')) {
    return (
      <div className="flex items-center justify-center h-screen bg-[#111]">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-red-400 mb-4">ACCESS DENIED</h1>
          <p className="text-gray-400 mb-4">Admin privileges required</p>
          <button 
            onClick={() => window.location.href = '/login'}
            className="px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700"
          >
            Return to Login
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`${embedded ? 'min-h-full' : 'min-h-screen'} bg-[#111] text-white`}>
      {/* Header */}
      <div className="flex flex-wrap justify-between items-center gap-4 p-4 border-b border-[#333]">
        <h1 className="text-xl font-semibold text-[#8d9c6b]">Admin Dashboard</h1>
        {!embedded && (
          <Button asChild variant="outline" size="sm" className="border-[#8d9c6b] bg-transparent text-white hover:bg-[#8d9c6b] hover:text-black">
            <a href="/chat"><ArrowLeft className="w-4 h-4" /> Halaman Utama</a>
          </Button>
        )}
      </div>

      {/* Main Content */}
      <div>
        <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
          <div className="overflow-x-auto border-b border-[#333] p-4">
          <TabsList className="flex h-auto w-max justify-start gap-2 bg-transparent p-0">
            <TabsTrigger value="dashboard" className={tabClass}>
              <BarChart3 className="w-4 h-4 mr-2" />
              Dashboard
            </TabsTrigger>
            <TabsTrigger value="users" className={tabClass}>
              <Users className="w-4 h-4 mr-2" />
              Users
            </TabsTrigger>
            <TabsTrigger value="config" className={tabClass}>
              <Settings className="w-4 h-4 mr-2" />
              Config
            </TabsTrigger>
            <TabsTrigger value="ranks" className={tabClass}>
              <Award className="w-4 h-4 mr-2" />
              Ranks
            </TabsTrigger>
            <TabsTrigger value="branches" className={tabClass}>
              <Building className="w-4 h-4 mr-2" />
              Branches
            </TabsTrigger>
            <TabsTrigger value="security" className={tabClass}>
              <Shield className="w-4 h-4 mr-2" />
              Security
            </TabsTrigger>
            {user.role === 'super_admin' && (
              <TabsTrigger value="federation" className={tabClass}>
                <Network className="w-4 h-4 mr-2" />
                Federasi
                {pendingPairRequests > 0 && (
                  <span className="ml-2 min-w-[18px] h-[18px] px-1 rounded-full bg-orange-500 text-black text-[10px] font-bold leading-[18px] text-center">
                    {pendingPairRequests}
                  </span>
                )}
              </TabsTrigger>
            )}
          </TabsList>
          </div>

          <TabsContent value="dashboard" className="m-0 p-4">
            <DashboardOverviewTab />
          </TabsContent>

          <TabsContent value="users" className="m-0 p-4">
            <UserManagementTab currentUser={{ id: user.id, role: user.role ?? null }} />
          </TabsContent>

          <TabsContent value="config" className="m-0 p-4">
            <SystemConfigTab />
          </TabsContent>

          <TabsContent value="ranks" className="m-0 p-4">
            <MilitaryRanksTab />
          </TabsContent>

          <TabsContent value="branches" className="m-0 p-4">
            <MilitaryBranchesTab />
          </TabsContent>

          <TabsContent value="security" className="m-0 p-4">
            <SecurityMonitoringTab />
          </TabsContent>

          {user.role === 'super_admin' && (
            <TabsContent value="federation" className="m-0 p-4">
              <FederationAdminTab />
            </TabsContent>
          )}
        </Tabs>
      </div>
    </div>
  );
}

// System Configuration Tab Component
function SystemConfigTab() {
  const { toast } = useToast();

  const { data: configs, isLoading } = useQuery({
    queryKey: ['/api/admin/config'],
  });

  const updateConfigMutation = useMutation({
    mutationFn: async ({ id, value }: { id: number; value: string }) => {
      return apiRequest('PUT', `/api/admin/config/${id}`, { configValue: value });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/config'] });
      toast({
        title: "Success",
        description: "Configuration updated successfully",
      });
    },
  });

  const handleConfigChange = (config: any, newValue: string | boolean) => {
    const value = typeof newValue === 'boolean' ? newValue.toString() : newValue;
    updateConfigMutation.mutate({ id: config.id, value });
  };

  if (isLoading) return <div>Loading...</div>;

  // Group configs by category
  const configsByCategory = configs?.reduce((acc: any, config: any) => {
    if (!acc[config.category]) acc[config.category] = [];
    acc[config.category].push(config);
    return acc;
  }, {}) || {};

  return (
    <div className="space-y-6">
      {Object.entries(configsByCategory).map(([category, categoryConfigs]: [string, any]) => (
        <Card key={category} className="bg-[#1a1a1a] border-[#333]">
          <CardHeader>
            <CardTitle className="text-[#8d9c6b] capitalize">{category} Settings</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {categoryConfigs.map((config: any) => (
              <div key={config.id} className="flex items-center justify-between p-3 bg-[#222] rounded-lg">
                <div className="flex-1">
                  <Label className="text-white font-medium">{config.configKey}</Label>
                  <p className="text-sm text-gray-400 mt-1">{config.configDescription}</p>
                </div>
                <div className="ml-4">
                  {config.configType === 'boolean' ? (
                    <Switch
                      checked={config.configValue === 'true'}
                      onCheckedChange={(checked) => handleConfigChange(config, checked)}
                    />
                  ) : (
                    <Input
                      value={config.configValue}
                      onChange={(e) => handleConfigChange(config, e.target.value)}
                      className="w-32 bg-[#333] border-[#555]"
                    />
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

// Military Ranks Tab Component
function MilitaryRanksTab() {
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);

  const { data: ranks, isLoading } = useQuery({
    queryKey: ['/api/admin/ranks'],
  });

  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="text-[#8d9c6b]">Military Ranks</CardTitle>
        <Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
          <DialogTrigger asChild>
            <Button className="bg-[#2d3328] hover:bg-[#8d9c6b]">
              <Plus className="w-4 h-4 mr-2" />
              Add Rank
            </Button>
          </DialogTrigger>
          <DialogContent className="bg-[#1a1a1a] border-[#333]">
            <DialogHeader>
              <DialogTitle className="text-white">Add New Military Rank</DialogTitle>
            </DialogHeader>
            <AddRankForm onSuccess={() => setIsAddDialogOpen(false)} />
          </DialogContent>
        </Dialog>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div>Loading...</div>
        ) : (
          <RanksTable ranks={ranks || []} />
        )}
      </CardContent>
    </Card>
  );
}

// Military Branches Tab Component
function MilitaryBranchesTab() {
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);

  const { data: branches, isLoading } = useQuery({
    queryKey: ['/api/admin/branches'],
  });

  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="text-[#8d9c6b]">Military Branches</CardTitle>
        <Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
          <DialogTrigger asChild>
            <Button className="bg-[#2d3328] hover:bg-[#8d9c6b]">
              <Plus className="w-4 h-4 mr-2" />
              Add Branch
            </Button>
          </DialogTrigger>
          <DialogContent className="bg-[#1a1a1a] border-[#333]">
            <DialogHeader>
              <DialogTitle className="text-white">Add New Military Branch</DialogTitle>
            </DialogHeader>
            <AddBranchForm onSuccess={() => setIsAddDialogOpen(false)} />
          </DialogContent>
        </Dialog>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div>Loading...</div>
        ) : (
          <BranchesTable branches={branches || []} />
        )}
      </CardContent>
    </Card>
  );
}

// Military Units Tab Component
function MilitaryUnitsTab() {
  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader>
        <CardTitle className="text-[#8d9c6b]">Military Units</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-gray-400">Units management coming soon...</p>
      </CardContent>
    </Card>
  );
}

// Helper Components
function RanksTable({ ranks }: { ranks: any[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow className="border-[#333]">
          <TableHead className="text-gray-300">Code</TableHead>
          <TableHead className="text-gray-300">Name</TableHead>
          <TableHead className="text-gray-300">Branch</TableHead>
          <TableHead className="text-gray-300">Level</TableHead>
          <TableHead className="text-gray-300">Officer</TableHead>
          <TableHead className="text-gray-300">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {ranks.map((rank) => (
          <TableRow key={rank.id} className="border-[#333]">
            <TableCell className="text-white">{rank.rankCode}</TableCell>
            <TableCell className="text-white">{rank.rankName}</TableCell>
            <TableCell className="text-white">{rank.branch}</TableCell>
            <TableCell className="text-white">{rank.level}</TableCell>
            <TableCell className="text-white">{rank.isOfficer ? 'Yes' : 'No'}</TableCell>
            <TableCell>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" className="text-white border-[#555]">
                  <Edit className="w-3 h-3" />
                </Button>
                <Button size="sm" variant="outline" className="text-red-400 border-red-400">
                  <Trash2 className="w-3 h-3" />
                </Button>
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function BranchesTable({ branches }: { branches: any[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow className="border-[#333]">
          <TableHead className="text-gray-300">Code</TableHead>
          <TableHead className="text-gray-300">Name</TableHead>
          <TableHead className="text-gray-300">Full Name</TableHead>
          <TableHead className="text-gray-300">Status</TableHead>
          <TableHead className="text-gray-300">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {branches.map((branch) => (
          <TableRow key={branch.id} className="border-[#333]">
            <TableCell className="text-white">{branch.branchCode}</TableCell>
            <TableCell className="text-white">{branch.branchName}</TableCell>
            <TableCell className="text-white">{branch.branchFullName}</TableCell>
            <TableCell className="text-white">{branch.isActive ? 'Active' : 'Inactive'}</TableCell>
            <TableCell>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" className="text-white border-[#555]">
                  <Edit className="w-3 h-3" />
                </Button>
                <Button size="sm" variant="outline" className="text-red-400 border-red-400">
                  <Trash2 className="w-3 h-3" />
                </Button>
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function AddRankForm({ onSuccess }: { onSuccess: () => void }) {
  const { toast } = useToast();
  const [formData, setFormData] = useState({
    rankCode: '',
    rankName: '',
    branch: '',
    level: 1,
    isOfficer: false
  });

  const createRankMutation = useMutation({
    mutationFn: async (data: any) => {
      return apiRequest('POST', '/api/admin/ranks', data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/ranks'] });
      toast({
        title: "Success",
        description: "Rank created successfully",
      });
      onSuccess();
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    createRankMutation.mutate(formData);
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <Label htmlFor="rankCode" className="text-white">Rank Code</Label>
        <Input
          id="rankCode"
          value={formData.rankCode}
          onChange={(e) => setFormData(prev => ({ ...prev, rankCode: e.target.value }))}
          className="bg-[#333] border-[#555] text-white"
          placeholder="e.g., LET"
        />
      </div>
      <div>
        <Label htmlFor="rankName" className="text-white">Rank Name</Label>
        <Input
          id="rankName"
          value={formData.rankName}
          onChange={(e) => setFormData(prev => ({ ...prev, rankName: e.target.value }))}
          className="bg-[#333] border-[#555] text-white"
          placeholder="e.g., Letnan"
        />
      </div>
      <div>
        <Label htmlFor="branch" className="text-white">Branch</Label>
        <Input
          id="branch"
          value={formData.branch}
          onChange={(e) => setFormData(prev => ({ ...prev, branch: e.target.value }))}
          className="bg-[#333] border-[#555] text-white"
          placeholder="e.g., TNI AD"
        />
      </div>
      <div>
        <Label htmlFor="level" className="text-white">Level</Label>
        <Input
          id="level"
          type="number"
          value={formData.level}
          onChange={(e) => setFormData(prev => ({ ...prev, level: parseInt(e.target.value) }))}
          className="bg-[#333] border-[#555] text-white"
        />
      </div>
      <div className="flex items-center space-x-2">
        <Switch
          id="isOfficer"
          checked={formData.isOfficer}
          onCheckedChange={(checked) => setFormData(prev => ({ ...prev, isOfficer: checked }))}
        />
        <Label htmlFor="isOfficer" className="text-white">Officer Rank</Label>
      </div>
      <Button type="submit" className="w-full bg-[#2d3328] hover:bg-[#8d9c6b]">
        Create Rank
      </Button>
    </form>
  );
}

// Dashboard Overview Tab Component
function DashboardOverviewTab() {
  const { data: stats, isLoading: statsLoading } = useQuery({
    queryKey: ['/api/admin/dashboard/stats'],
    refetchInterval: 30000, // Refresh every 30 seconds
  });

  const { data: health, isLoading: healthLoading } = useQuery({
    queryKey: ['/api/admin/dashboard/health'],
    refetchInterval: 60000, // Refresh every minute
  });

  if (statsLoading || healthLoading) return <div>Loading dashboard...</div>;

  return (
    <div className="space-y-6">
      {/* Real-time Statistics */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="bg-[#1a1a1a] border-[#333]">
          <CardContent className="p-6">
            <div className="flex items-center">
              <UserCheck className="h-8 w-8 text-[#8d9c6b]" />
              <div className="ml-4">
                <p className="text-sm font-medium text-gray-400">Users Online</p>
                <p className="text-2xl font-bold text-white">{stats?.users?.online || 0}</p>
                <p className="text-xs text-gray-500">Total: {stats?.users?.total || 0}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-[#1a1a1a] border-[#333]">
          <CardContent className="p-6">
            <div className="flex items-center">
              <MessageSquare className="h-8 w-8 text-blue-400" />
              <div className="ml-4">
                <p className="text-sm font-medium text-gray-400">Messages Today</p>
                <p className="text-2xl font-bold text-white">{stats?.messages?.today || 0}</p>
                <p className="text-xs text-gray-500">Total: {stats?.messages?.total || 0}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-[#1a1a1a] border-[#333]">
          <CardContent className="p-6">
            <div className="flex items-center">
              <Phone className="h-8 w-8 text-green-400" />
              <div className="ml-4">
                <p className="text-sm font-medium text-gray-400">Calls Today</p>
                <p className="text-2xl font-bold text-white">{stats?.calls?.today || 0}</p>
                <p className="text-xs text-gray-500">Total: {stats?.calls?.total || 0}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-[#1a1a1a] border-[#333]">
          <CardContent className="p-6">
            <div className="flex items-center">
              <Users className="h-8 w-8 text-purple-400" />
              <div className="ml-4">
                <p className="text-sm font-medium text-gray-400">Conversations</p>
                <p className="text-2xl font-bold text-white">{stats?.conversations?.total || 0}</p>
                <p className="text-xs text-gray-500">Active channels</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* System Health */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <Card className="bg-[#1a1a1a] border-[#333]">
          <CardHeader>
            <CardTitle className="text-[#8d9c6b] flex items-center">
              <Database className="w-5 h-5 mr-2" />
              Database Status
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <span className="text-gray-300">Status</span>
                <Badge variant={health?.database?.status === 'healthy' ? 'default' : 'destructive'}>
                  {health?.database?.status || 'Unknown'}
                </Badge>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-gray-300">Size</span>
                <span className="text-white">{health?.database?.size || 'Unknown'}</span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-[#1a1a1a] border-[#333]">
          <CardHeader>
            <CardTitle className="text-[#8d9c6b] flex items-center">
              <Server className="w-5 h-5 mr-2" />
              Server Status
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <span className="text-gray-300">Status</span>
                <Badge variant="default">Running</Badge>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-gray-300">Uptime</span>
                <span className="text-white">
                  {Math.floor((health?.server?.uptime || 0) / 3600)}h {Math.floor(((health?.server?.uptime || 0) % 3600) / 60)}m
                </span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-gray-300">Memory</span>
                <span className="text-white">
                  {Math.round((health?.server?.memory?.rss || 0) / 1024 / 1024)}MB
                </span>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

// User Management Tab Component
// Rules are enforced by the server (AdminService); the page only hides what would be refused.
function UserManagementTab({ currentUser }: { currentUser: { id: number; role: string | null } }) {
  const { toast } = useToast();
  const [query, setQuery] = useState('');
  const isSuperAdmin = currentUser.role === 'super_admin';

  const { data, isLoading } = useQuery({
    queryKey: ['/api/admin/users'],
    refetchInterval: 30000,
  });
  const users: any[] = Array.isArray(data) ? data : [];

  const onDone = (description: string) => {
    queryClient.invalidateQueries({ queryKey: ['/api/admin/users'] });
    queryClient.invalidateQueries({ queryKey: ['/api/admin/logs'] });
    toast({ title: 'Berhasil', description });
  };
  const onFail = (fallback: string) => (error: unknown) => {
    queryClient.invalidateQueries({ queryKey: ['/api/admin/users'] });
    toast({ title: 'Gagal', description: apiErrorMessage(error, fallback), variant: 'destructive' });
  };

  const updateRoleMutation = useMutation({
    mutationFn: ({ userId, role }: { userId: number; role: string }) =>
      apiRequest('PUT', `/api/admin/users/${userId}/role`, { role }),
    onSuccess: (_res, { role }) => onDone(`Peran diubah menjadi ${ROLE_LABELS[role] ?? role}`),
    onError: onFail('Gagal mengubah peran'),
  });

  const updateStatusMutation = useMutation({
    mutationFn: ({ userId, status }: { userId: number; status: 'active' | 'disabled' }) =>
      apiRequest('PUT', `/api/admin/users/${userId}/status`, { status }),
    onSuccess: (_res, { status }) =>
      onDone(status === 'disabled' ? 'Akun dinonaktifkan dan dikeluarkan dari semua perangkat' : 'Akun diaktifkan kembali'),
    onError: onFail('Gagal mengubah status akun'),
  });

  const deleteMutation = useMutation({
    mutationFn: (userId: number) => apiRequest('DELETE', `/api/admin/users/${userId}`),
    onSuccess: () => onDone('Akun dihapus'),
    onError: onFail('Gagal menghapus akun'),
  });

  if (isLoading) return <div className="text-gray-400">Memuat personil...</div>;

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const visible = users.filter((u) => {
    if (terms.length === 0) return true;
    const text = [u.callsign, u.fullName, u.nrp, u.rank, u.branch, u.homeSite].filter(Boolean).join(' ').toLowerCase();
    return terms.every((t) => text.includes(t));
  });

  // What the signed-in admin may do with a row (mirrors the server rules)
  const canManage = (u: any) => {
    if (u.homeSite || u.id === currentUser.id) return false;
    const targetIsAdmin = u.role === 'admin' || u.role === 'super_admin';
    return !targetIsAdmin || isSuperAdmin;
  };

  const busy = updateRoleMutation.isPending || updateStatusMutation.isPending || deleteMutation.isPending;

  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader className="space-y-3">
        <CardTitle className="text-[#8d9c6b]">Manajemen Personil</CardTitle>
        <p className="text-sm text-gray-400">
          {isSuperAdmin
            ? 'Sebagai Super Admin Anda bisa mengubah peran dan mengelola akun admin.'
            : 'Peran hanya bisa diubah oleh Super Admin. Anda bisa menonaktifkan atau menghapus akun personil biasa.'}
        </p>
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Cari callsign, nama, NRP, pangkat..."
          className="max-w-sm bg-[#222] border-[#333] text-white"
        />
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="border-[#333]">
              <TableHead className="text-gray-300">Callsign</TableHead>
              <TableHead className="text-gray-300">Nama</TableHead>
              <TableHead className="text-gray-300">NRP</TableHead>
              <TableHead className="text-gray-300">Pangkat / Satuan</TableHead>
              <TableHead className="text-gray-300">Peran</TableHead>
              <TableHead className="text-gray-300">Koneksi</TableHead>
              <TableHead className="text-gray-300">Akun</TableHead>
              <TableHead className="text-gray-300 text-right">Aksi</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((u) => {
              const disabled = u.status === 'disabled';
              const online = u.status === 'online';
              const manageable = canManage(u);
              const roleEditable = isSuperAdmin && !u.homeSite && u.id !== currentUser.id;
              return (
                <TableRow key={u.id} className={`border-[#333] ${disabled ? 'opacity-60' : ''}`}>
                  <TableCell className="text-white">
                    <span className="inline-flex items-center gap-2">
                      {u.callsign}
                      <SiteBadge siteCode={u.homeSite} />
                      {u.id === currentUser.id && <span className="text-xs text-gray-500">(Anda)</span>}
                    </span>
                  </TableCell>
                  <TableCell className="text-white">{u.fullName || '-'}</TableCell>
                  <TableCell className="text-gray-300">{u.homeSite ? '-' : u.nrp}</TableCell>
                  <TableCell className="text-gray-300">{[u.rank, u.branch].filter(Boolean).join(' / ') || '-'}</TableCell>
                  <TableCell>
                    {roleEditable ? (
                      <select
                        value={u.role || 'user'}
                        disabled={busy}
                        onChange={(e) => {
                          const role = e.target.value;
                          if (confirm(`Ubah peran ${u.callsign} menjadi ${ROLE_LABELS[role]}?`)) {
                            updateRoleMutation.mutate({ userId: u.id, role });
                          } else {
                            e.target.value = u.role || 'user';
                          }
                        }}
                        className="bg-[#262626] text-white border border-[#444] rounded px-2 py-1 text-sm"
                      >
                        <option value="user">User</option>
                        <option value="admin">Admin</option>
                        <option value="super_admin">Super Admin</option>
                      </select>
                    ) : (
                      <Badge variant="outline" className="border-[#555] text-gray-200">
                        {ROLE_LABELS[u.role] ?? 'User'}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <span className="inline-flex items-center gap-2 text-sm text-gray-300">
                      <span className={`h-2.5 w-2.5 rounded-full ${online ? 'bg-green-500' : 'bg-gray-500'}`} />
                      {online ? 'Online' : 'Offline'}
                    </span>
                  </TableCell>
                  <TableCell>
                    {disabled ? (
                      <Badge variant="destructive">Nonaktif</Badge>
                    ) : (
                      <Badge variant="outline" className="border-[#4a5a3a] text-[#a9bb80]">Aktif</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {manageable ? (
                      <span className="inline-flex gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          className="border-[#555] bg-transparent text-white hover:bg-[#262626]"
                          onClick={() => {
                            const next = disabled ? 'active' : 'disabled';
                            const question = disabled
                              ? `Aktifkan kembali akun ${u.callsign}?`
                              : `Nonaktifkan ${u.callsign}? Ia akan keluar dari semua perangkat dan tidak bisa login.`;
                            if (confirm(question)) updateStatusMutation.mutate({ userId: u.id, status: next });
                          }}
                        >
                          {disabled ? 'Aktifkan' : 'Nonaktifkan'}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          className="border-red-900 bg-transparent text-red-400 hover:bg-red-950"
                          onClick={() => {
                            if (confirm(`Hapus akun ${u.callsign} secara permanen?`)) deleteMutation.mutate(u.id);
                          }}
                          aria-label={`Hapus ${u.callsign}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </Button>
                      </span>
                    ) : (
                      <span className="text-xs text-gray-500">
                        {u.homeSite ? 'Kelola di site asal' : u.id === currentUser.id ? '-' : 'Hanya Super Admin'}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
            {visible.length === 0 && (
              <TableRow className="border-[#333]">
                <TableCell colSpan={8} className="text-center text-gray-500 py-6">
                  {query ? `Tidak ada personil untuk "${query}"` : 'Belum ada personil'}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

const ACTION_LABELS: Record<string, string> = {
  UPDATE_USER_ROLE: 'Ubah peran',
  DISABLE_USER: 'Nonaktifkan akun',
  ENABLE_USER: 'Aktifkan akun',
  DELETE_USER: 'Hapus akun',
  BOOTSTRAP_SUPER_ADMIN: 'Super Admin pertama (dari pengaturan server)',
  UPDATE_CONFIG: 'Ubah konfigurasi',
};

// Security Monitoring Tab Component: what admins changed on this server (audit log)
function SecurityMonitoringTab() {
  const { data: logsData, isLoading } = useQuery({
    queryKey: ['/api/admin/logs'],
    refetchInterval: 30000,
  });
  const { data: usersData } = useQuery({ queryKey: ['/api/admin/users'] });

  if (isLoading) return <div className="text-gray-400">Memuat log...</div>;

  const logs: any[] = Array.isArray(logsData) ? logsData : [];
  const callsignById = new Map<string, string>(
    (Array.isArray(usersData) ? usersData : []).map((u: any) => [String(u.id), u.callsign]),
  );
  const nameOf = (id: string | null | undefined) =>
    id === 'system' ? 'Server' : (id && callsignById.get(String(id))) || (id ? `#${id}` : '-');
  const describe = (log: any) => {
    const before = log.oldData ?? {};
    const after = log.newData ?? {};
    if (log.action === 'UPDATE_USER_ROLE') {
      return `${ROLE_LABELS[before.role] ?? before.role ?? '?'} → ${ROLE_LABELS[after.role] ?? after.role}`;
    }
    if (log.action === 'DELETE_USER' && before.callsign) return `${before.callsign} (${before.nrp ?? ''})`;
    return '';
  };

  return (
    <Card className="bg-[#1a1a1a] border-[#333]">
      <CardHeader>
        <CardTitle className="text-[#8d9c6b] flex items-center">
          <AlertTriangle className="w-5 h-5 mr-2" />
          Log Aktivitas Admin
        </CardTitle>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="border-[#333]">
              <TableHead className="text-gray-300">Waktu</TableHead>
              <TableHead className="text-gray-300">Oleh</TableHead>
              <TableHead className="text-gray-300">Aksi</TableHead>
              <TableHead className="text-gray-300">Sasaran</TableHead>
              <TableHead className="text-gray-300">Detail</TableHead>
              <TableHead className="text-gray-300">IP</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {logs.map((log) => (
              <TableRow key={log.id} className="border-[#333]">
                <TableCell className="text-white whitespace-nowrap">
                  {log.createdAt ? new Date(log.createdAt).toLocaleString('id-ID') : '-'}
                </TableCell>
                <TableCell className="text-white">{nameOf(log.adminId)}</TableCell>
                <TableCell className="text-white">{ACTION_LABELS[log.action] ?? log.action}</TableCell>
                <TableCell className="text-gray-300">
                  {log.targetTable === 'users' ? nameOf(log.targetId) : log.targetTable || '-'}
                </TableCell>
                <TableCell className="text-gray-300">{describe(log) || '-'}</TableCell>
                <TableCell className="text-gray-400">{log.ipAddress || '-'}</TableCell>
              </TableRow>
            ))}
            {logs.length === 0 && (
              <TableRow className="border-[#333]">
                <TableCell colSpan={6} className="text-center text-gray-500 py-6">Belum ada aktivitas admin</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function AddBranchForm({ onSuccess }: { onSuccess: () => void }) {
  const { toast } = useToast();
  const [formData, setFormData] = useState({
    branchCode: '',
    branchName: '',
    branchFullName: '',
    description: ''
  });

  const createBranchMutation = useMutation({
    mutationFn: async (data: any) => {
      return apiRequest('POST', '/api/admin/branches', data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/branches'] });
      toast({
        title: "Success",
        description: "Branch created successfully",
      });
      onSuccess();
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    createBranchMutation.mutate(formData);
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <Label htmlFor="branchCode" className="text-white">Branch Code</Label>
        <Input
          id="branchCode"
          value={formData.branchCode}
          onChange={(e) => setFormData(prev => ({ ...prev, branchCode: e.target.value }))}
          className="bg-[#333] border-[#555] text-white"
          placeholder="e.g., TNI-AD"
        />
      </div>
      <div>
        <Label htmlFor="branchName" className="text-white">Branch Name</Label>
        <Input
          id="branchName"
          value={formData.branchName}
          onChange={(e) => setFormData(prev => ({ ...prev, branchName: e.target.value }))}
          className="bg-[#333] border-[#555] text-white"
          placeholder="e.g., TNI AD"
        />
      </div>
      <div>
        <Label htmlFor="branchFullName" className="text-white">Full Name</Label>
        <Input
          id="branchFullName"
          value={formData.branchFullName}
          onChange={(e) => setFormData(prev => ({ ...prev, branchFullName: e.target.value }))}
          className="bg-[#333] border-[#555] text-white"
          placeholder="e.g., Tentara Nasional Indonesia Angkatan Darat"
        />
      </div>
      <Button type="submit" className="w-full bg-[#2d3328] hover:bg-[#8d9c6b]">
        Create Branch
      </Button>
    </form>
  );
}
