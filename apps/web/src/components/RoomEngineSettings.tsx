import { resolveEfforts, type Effort } from "@myai/shared/capabilities";
import type { Dictionary } from "@myai/shared/i18n/zh-CN";
import { parsePinnedGeminiEffort } from "@myai/shared/contracts";
import { useState } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import type { AgentInfo, ModelOption } from "../lib/api.ts";
import { useT } from "../lib/i18n.tsx";

export function modelEfforts(agent: AgentInfo, models: readonly ModelOption[], model: string | null) {
  const levels = agent.capabilities.supportedEfforts;
  if (agent.capabilities.authKind !== "local_cli") return levels;
  return resolveEfforts(agent.driver, models, model, levels);
}

export function effortLabel(level: Effort, t: Dictionary) {
  const labels: Record<string,string> = { low:t.effortLow, medium:t.effortMedium, high:t.effortHigh, xhigh:t.effortXHigh,
    max:t.effortMax, ultra:t.effortUltra, persistent:t.effortPersistent };
  return Object.hasOwn(labels, level) ? labels[level]! : level;
}

type Defaults = { defaultModel?: string | null; defaultEffort?: AgentInfo["default_effort"] };

export function pinnedModelEffortLabel(agentId: string, modelSlug: string | null | undefined): string | null {
  if (agentId !== "gemini") return null;
  const level = parsePinnedGeminiEffort(modelSlug);
  if (!level) return null;
  const map: Record<string, string> = {
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
  };
  return map[level] ?? level;
}

export function RoomEngineSettings({ agent, workOverride, models, onUpdate, onSync }: {
  agent: AgentInfo;
  workOverride?: { model?: string | null; effort?: AgentInfo["default_effort"] };
  models: readonly ModelOption[];
  onUpdate: (id: string, patch: Defaults) => Promise<void>;
  onSync?: (id: string) => Promise<void>;
}) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState("");
  async function save(patch: Defaults) {
    setSaving(true);
    setError("");
    try { await onUpdate(agent.agent_id, patch); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  }
  async function sync() {
    if (!onSync || syncing) return;
    setSyncing(true);
    setError("");
    try { await onSync(agent.agent_id); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSyncing(false); }
  }
  const effectiveModel = workOverride?.model ?? agent.default_model;
  const efforts = modelEfforts(agent, models, effectiveModel);
  const inherited = agent.default_effort && efforts.includes(agent.default_effort) ? agent.default_effort : null;
  const effectiveEffort = workOverride?.effort && efforts.includes(workOverride.effort) ? workOverride.effort : inherited;
  const pinnedEffort = pinnedModelEffortLabel(agent.agent_id, effectiveModel);
  const selectStyle = "min-w-0 max-w-[14rem] cursor-pointer appearance-none truncate rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] py-0.5 pl-2.5 pr-6 text-[12px] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(26,24,22,0.03)] outline-none transition hover:border-[var(--border-strong)] focus:border-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-55";
  const busy = saving || syncing;
  return <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2.5 gap-y-1 py-0.5 text-[12px] text-[var(--text-muted)]">
    <div className="inline-flex min-w-0 max-w-full items-center gap-1">
      <label className="relative inline-flex min-w-0 max-w-full items-center gap-1.5" title="仅对当前工作生效，不影响其他工作与全局默认">
        <span className="shrink-0">{t.defaultModelLabel}</span>
        <select className={selectStyle} disabled={busy} value={effectiveModel ?? ""}
          onChange={e => {
            const model = e.target.value || null;
            const drop = workOverride?.effort && !modelEfforts(agent, models, model ?? agent.default_model).includes(workOverride.effort);
            void save({ defaultModel: model, ...(drop && { defaultEffort: null }) });
          }}>
          <option value="">{agent.default_model ? `${t.modelDefault} (${agent.default_model})` : t.modelDefault}</option>
          {effectiveModel && !models.some(m => m.id === effectiveModel) &&
            <option value={effectiveModel}>{effectiveModel}</option>}
          {models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
        <ChevronDown className="pointer-events-none absolute right-1.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
      </label>
      {onSync && (
        <button
          type="button"
          disabled={busy}
          title={t.syncModelsBtn}
          aria-label={t.syncModelsBtn}
          onClick={() => void sync()}
          className="shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
        </button>
      )}
    </div>
    {efforts.length > 0 && (
      <label
        className="relative inline-flex min-w-0 max-w-full items-center gap-1.5"
        title={pinnedEffort ? `当前模型已内置思考档位（${pinnedEffort}），运行时将按模型内置档位执行` : "仅对当前工作生效，不影响其他工作与全局默认"}
      >
        <span className="shrink-0">{t.defaultEffortLabel}</span>
        <select
          className={selectStyle}
          disabled={busy || Boolean(pinnedEffort)}
          value={pinnedEffort ? "__pinned__" : (effectiveEffort ?? "")}
          onChange={e => void save({defaultEffort: efforts.find(v => v === e.target.value) ?? null})}
        >
          {pinnedEffort ? (
            <option value="__pinned__">{`随模型内置 (${pinnedEffort})`}</option>
          ) : (
            <>
              <option value="">{inherited ? `${t.effortDefault} (${effortLabel(inherited, t)})` : t.effortDefault}</option>
              {efforts.map(v => <option key={v} value={v}>{effortLabel(v, t)}</option>)}
            </>
          )}
        </select>
        {!pinnedEffort && <ChevronDown className="pointer-events-none absolute right-1.5 h-3.5 w-3.5 text-[var(--text-muted)]" />}
      </label>
    )}
    {saving && <span role="status" className="text-[12px] text-[var(--text-muted)]">{t.savingChanges}</span>}
    {error && <span role="alert" className="text-[12px] text-[var(--status-err)]">{error}</span>}
  </div>;
}
