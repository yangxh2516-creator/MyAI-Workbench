import { useState } from "react";
import { RefreshCw, Settings, SlidersHorizontal, X } from "lucide-react";
import { useLang, useT } from "../lib/i18n.tsx";
import type { AgentHealth, AgentId, AgentInfo, UsageSummary } from "../lib/api.ts";
import { agentColors, formatCostUsd, formatNumber } from "../lib/agentTheme.ts";

interface SettingsModalProps {
  agents: readonly AgentInfo[];
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  usageSummary: UsageSummary | null;
  onClose: () => void;
  onToggleEnabled: (agentId: AgentId, enabled: boolean) => Promise<void>;
  onOpenEngine: (agentId: AgentId) => void;
  onRefreshUsage: () => Promise<void>;
}

export function SettingsModal({
  agents,
  healthMap,
  usageSummary,
  onClose,
  onToggleEnabled,
  onOpenEngine,
  onRefreshUsage,
}: SettingsModalProps) {
  const t = useT();
  const lang = useLang();
  const [busyId, setBusyId] = useState<AgentId | null>(null);
  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const handleToggle = async (agent: AgentInfo) => {
    setBusyId(agent.agent_id);
    setErrorText(null);
    try {
      await onToggleEnabled(agent.agent_id, !agent.enabled);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRefreshUsage = async () => {
    setRefreshingUsage(true);
    setErrorText(null);
    try {
      await onRefreshUsage();
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshingUsage(false);
    }
  };

  const globalRows = usageSummary?.global ?? [];

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/25 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-[680px] flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-[0_18px_50px_rgba(15,23,42,0.16)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="flex items-center gap-2">
            <Settings className="h-4 w-4 text-[var(--text-primary)]" />
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              {t.globalSettings}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            title={t.close}
            className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {errorText && (
            <div className="rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-2 text-[12px] text-[var(--status-err)]">
              {errorText}
            </div>
          )}
          {/* Engines Overview */}
          <section>
            <div className="mb-1 text-[13px] font-semibold text-[var(--text-primary)]">
              {t.newInstallGuideTitle}
            </div>
            <p className="mb-3 text-[12px] text-[var(--text-muted)]">{t.newInstallGuideDesc}</p>
            <div className="space-y-2">
              {agents.map((agent) => {
                const colors = agentColors(agent.agent_id);
                const health = healthMap.get(agent.agent_id);
                const toggling = busyId === agent.agent_id;
                return (
                  <div
                    key={agent.agent_id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3.5 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: agent.enabled ? colors.dot : "#cbd5e1" }}
                        />
                        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {agent.label}
                        </span>
                        <span className="rounded bg-[var(--bg-card)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] ring-1 ring-[var(--border-hairline)]">
                          {agent.driver}
                        </span>
                        {agent.auth.kind === "api_key" && (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${
                              agent.auth.configured
                                ? "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                                : "bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
                            }`}
                          >
                            {agent.auth.configured
                              ? agent.auth.masked_hint ?? t.authOk
                              : t.authMissingKey}
                          </span>
                        )}
                        {(health?.auth_status === "expired" || health?.auth_status === "logged_out") && (
                          <span className="rounded bg-[var(--status-err-bg)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--status-err)]">
                            {health.auth_status === "logged_out" ? t.authLoggedOut : t.authExpired}
                          </span>
                        )}
                      </div>
                      {agent.remote_host_hint && (
                        <div className="mt-0.5 pl-4 text-[11px] text-[var(--text-muted)]">
                          {agent.remote_host_hint}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={toggling}
                        onClick={() => void handleToggle(agent)}
                        className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-50 ${
                          agent.enabled
                            ? "border-[var(--border-strong)] bg-[var(--bg-card)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                            : "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        {agent.enabled ? t.engineEnabled : t.engineDisabled}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenEngine(agent.agent_id);
                        }}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                      >
                        <SlidersHorizontal className="h-3 w-3" />
                        <span>{t.configureEngine}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Global Usage Summary */}
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3.5">
            <div className="mb-2.5 flex items-center justify-between">
              <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                {t.usageSectionTitle} · {t.usageGlobalTotal}
              </span>
              <button
                type="button"
                disabled={refreshingUsage}
                onClick={() => void handleRefreshUsage()}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${refreshingUsage ? "animate-spin" : ""}`} />
                <span>{t.refresh}</span>
              </button>
            </div>
            {globalRows.length === 0 ? (
              <div className="py-3 text-center text-[12px] text-[var(--text-muted)]">
                {t.usageNoData}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-[var(--border-hairline)] text-[11px] text-[var(--text-muted)]">
                      <th className="py-1.5 pr-3 font-medium">{t.engineStatus}</th>
                      <th className="py-1.5 pr-3 font-medium">{t.usageRuns}</th>
                      <th className="py-1.5 pr-3 font-medium">{t.usageInputTokens}</th>
                      <th className="py-1.5 pr-3 font-medium">{t.usageCachedTokens}</th>
                      <th className="py-1.5 pr-3 font-medium">{t.usageOutputTokens}</th>
                      <th className="py-1.5 font-medium">{t.usageCostUsd}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-hairline)]">
                    {globalRows.map((row) => {
                      const info = agents.find((a) => a.agent_id === row.agent_id);
                      const cost = formatCostUsd(row.usage.cost_usd, lang);
                      return (
                        <tr key={row.agent_id} className="text-[var(--text-primary)]">
                          <td className="py-2 pr-3 font-medium">{info?.label ?? row.agent_id}</td>
                          <td className="py-2 pr-3 font-mono">{formatNumber(row.runs, lang)}</td>
                          <td className="py-2 pr-3 font-mono">{formatNumber(row.usage.input_tokens, lang)}</td>
                          <td className="py-2 pr-3 font-mono">{formatNumber(row.usage.cached_input_tokens, lang)}</td>
                          <td className="py-2 pr-3 font-mono">{formatNumber(row.usage.output_tokens, lang)}</td>
                          <td className="py-2 font-mono text-[var(--text-secondary)]">{cost ?? "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
