import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { ListState, Panel, inputClass, useAdminAction } from "./common";

const KEY = "/api/admin/config";

export default function ConfigTab() {
  const configs = useQuery<any[]>({ queryKey: [KEY], staleTime: 0 });
  const save = useAdminAction<{ id: number; value: string }>(
    ({ id, value }) => apiRequest("PUT", `${KEY}/${id}`, { configValue: value }),
    { invalidate: [KEY, "/api/config/menu"], success: () => "Konfigurasi disimpan" },
  );

  const all = configs.data ?? [];
  const categories = Array.from(new Set(all.map((c) => c.category)));

  return (
    <div className="space-y-6">
      <ListState loading={configs.isLoading} error={configs.error} empty={all.length === 0} />
      {categories.map((category) => (
        <Panel key={category} title={<span className="capitalize">{category} Settings</span>}>
          <div className="space-y-3">
            {all.filter((c) => c.category === category).map((config) => (
              <div key={config.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-[#222] p-3">
                <div>
                  <p className="font-medium text-white">{config.configDescription}</p>
                  <p className="text-xs text-gray-500">{config.configKey}</p>
                </div>
                {config.configType === "boolean" ? (
                  <Switch aria-label={config.configKey} checked={config.configValue === "true"} disabled={save.isPending}
                    onCheckedChange={(checked) => save.mutate({ id: config.id, value: String(checked) })} />
                ) : (
                  // Saved on Enter or on leaving the field, not on every keystroke
                  <ValueInput key={config.configValue} config={config}
                    onSave={(value) => save.mutate({ id: config.id, value })} />
                )}
              </div>
            ))}
          </div>
        </Panel>
      ))}
    </div>
  );
}

function ValueInput({ config, onSave }: { config: any; onSave: (value: string) => void }) {
  const [value, setValue] = useState<string>(config.configValue);
  const commit = () => {
    if (value.trim() !== config.configValue) onSave(value.trim());
  };
  return (
    <Input aria-label={config.configKey} type={config.configType === "number" ? "number" : "text"} value={value}
      onChange={(e) => setValue(e.target.value)} onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      className={`${inputClass} w-48`} />
  );
}
