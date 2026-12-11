import { useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  Info,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useLang, useT } from "../lib/i18n.tsx";
import type { AgentHealth, AgentId, AgentInfo, ModelOption, UsageRow } from "../lib/api.ts";
import { agentColors, formatCostUsd, formatNumber, formatResetAt } from "../lib/agentTheme.ts";

interface EngineDrawerProps {
  agent: AgentInfo;
  health?: AgentHealth;
  models: readonly ModelOption[];
  workUsage?: UsageRow;
  globalUsage?: UsageRow;
  hasActiveWork: boolean;
  onClose: () => void;
  onRefreshHealth: () => Promise<void>;
  onUpdateAgent: (body: { enabled?: boolean; defaultModel?: string | null }) => Promise<void>;
  onSaveSecret: (apiKey: string) => Promise<void>;
  onDeleteSecret: () => Promise<void>;
  onLaunchLogin: () => Promise<void>;
}

function UsageCard({ title, row }: { title: string; row?: UsageRow }) {
  const t = useT();
  const lang = useLang();
  if (!row) {
    return (
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
        <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">{title}</div>
        <div className="mt-1 text-[12px] text-[var(--text-muted)]">{t.usageNoData}</div>
      </div>
    );
  }
  const cost = formatCostUsd(row.usage.cost_usd, lang);
  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
      <div className="mb-2 flex items-center justify-between text-[11.5px] font-semibold text-[var(--text-primary)]">
        <span>{title}</span>
        <span className="font-mono text-[var(--text-muted)]">
          {formatNumber(row.runs, lang)} {t.usageRuns}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 text-[11.5px]">
        <div>
          <div className="text-[var(--text-muted)]">{t.usageInputTokens}</div>
          <div className="font-mono font-medium text-[var(--text-primary)]">
            {formatNumber(row.usage.input_tokens, lang)}
          </div>
        </div>
        <div>
          <div className="text-[var(--text-muted)]">{t.usageOutputTokens}</div>
          <div className="font-mono font-medium text-[var(--text-primary)]">
            {formatNumber(row.usage.output_tokens, lang)}
          </div>
        </div>
        <div>
          <div className="text-[var(--text-muted)]">{t.usageCachedTokens}</div>
          <div className="font-mono font-medium text-[var(--text-primary)]">
            {formatNumber(row.usage.cached_input_tokens, lang)}
          </div>
        </div>
        {cost && (
          <div>
            <div className="text-[var(--text-muted)]">{t.usageCostUsd}</div>
            <div className="font-mono font-medium text-[var(--text-primary)]">{cost}</div>
          </div>
        )}
      </div>
      {row.usage.resetAt && (
        <div className="mt-2 rounded bg-[var(--status-warn-bg)] px-2 py-1 text-[11px] text-[var(--status-warn)]">
          {t.usageResetAt}：{formatResetAt(row.usage.resetAt, lang)}
        </div>
      )}
    </div>
  );
}

export function EngineDrawer({
  agent,
  health,
  models,
  workUsage,
  globalUsage,
  hasActiveWork,
  onClose,
  onRefreshHealth,
  onUpdateAgent,
  onSaveSecret,
  onDeleteSecret,
  onLaunchLogin,
}: EngineDrawerProps) {
  const t = useT();
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const colors = agentColors(agent.agent_id);

  const authBadge = (() => {
    const s = health?.auth_status;
    if (s === "expired") return { label: t.authExpired, cls: "bg-[var(--status-err-bg)] text-[var(--status-err)]" };
    if (s === "missing_key") return { label: t.authMissingKey, cls: "bg-[var(--status-warn-bg)] text-[var(--status-warn)]" };
    if (s === "ok") return { label: t.authOk, cls: "bg-[var(--status-ok-bg)] text-[var(--status-ok)]" };
    return { label: t.authUnknown, cls: "bg-[var(--bg-subtle)] text-[var(--text-muted)]" };
  })();

  const runAction = async (fn: () => Promise<void>, successMsg?: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await fn();
      if (successMsg) setFeedback({ kind: "ok", text: successMsg });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/20 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <aside
        className="flex h-full w-full max-w-[400px] flex-col border-l border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-[-10px_0_32px_rgba(15,23,42,0.12)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="h-3 w-3 rounded-full" style={{ backgroundColor: colors.dot }} />
            <div>
              <div className="flex items-center gap-1.5 text-[15px] font-semibold text-[var(--text-primary)]">
                <span>{agent.label}</span>
                <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] font-normal text-[var(--text-muted)]">
                  {agent.driver}
                </span>
              </div>
              <div className="text-[11.5px] text-[var(--text-muted)]">{t.engineDrawerTitle}</div>
            </div>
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
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {feedback && (
            <div
              className={`rounded-lg border px-3 py-2 text-[12px] ${
                feedback.kind === "ok"
                  ? "border-[#a7f3d0] bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                  : "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]"
              }`}
            >
              {feedback.text}
            </div>
          )}

          {/* Status & Enable Toggle */}
          <div className="flex items-center justify-between rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={`rounded px-2 py-0.5 text-[11px] font-medium ${authBadge.cls}`}>
                {authBadge.label}
              </span>
              {health?.ssh_connected !== null && health?.ssh_connected !== undefined && (
                <span className="rounded bg-[var(--bg-card)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                  {health.ssh_connected ? t.sshConnected : t.sshDisconnected}
                </span>
              )}
              {!agent.capabilities.canAccessLocalFiles && (
                <span className="rounded bg-[var(--bg-card)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                  {t.chatOnlyBadge}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(() => onUpdateAgent({ enabled: !agent.enabled }))}
                className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-50 ${
                  agent.enabled
                    ? "border-[var(--border-strong)] bg-[var(--bg-card)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                }`}
              >
                {agent.enabled ? t.engineEnabled : t.engineDisabled}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(onRefreshHealth)}
                title={t.recheckHealth}
                className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
              </button>
            </div>
          </div>

          {/* Remote Data / Compliance Notices */}
          {agent.remote_host_hint && (
            <div className="flex items-start gap-2 rounded-xl border border-[#bfdbfe] bg-[var(--accent-soft)] px-3 py-2.5 text-[12px] text-[var(--accent-primary)]">
              <Info className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {t.remoteDataNoticePrefix}
                <strong className="font-mono">{agent.remote_host_hint}</strong>
                {t.remoteDataNoticeSuffix}
              </span>
            </div>
          )}

          {agent.driver === "gemini" && (
            <div className="flex items-start gap-2 rounded-xl border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] px-3 py-2.5 text-[12px] text-[var(--status-warn)]">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t.agyTosNotice}</span>
            </div>
          )}

          {/* Default Model Picker */}
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3.5">
            <label className="mb-1.5 block text-[12px] font-semibold text-[var(--text-primary)]">
              {t.defaultModelLabel}
            </label>
            <select
              disabled={busy}
              value={agent.default_model ?? ""}
              onChange={(e) =>
                void runAction(() =>
                  onUpdateAgent({ defaultModel: e.target.value ? e.target.value : null }),
                )
              }
              className="w-full cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] outline-none hover:border-[var(--border-strong)] disabled:opacity-50"
            >
              <option value="">{t.modelDefault}</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          {/* Login / Switch Account / API Key Section */}
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3.5">
            {agent.capabilities.authKind === "api_key" ? (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                    <KeyRound className="h-3.5 w-3.5" />
                    <span>API Key</span>
                  </div>
                  <span className="font-mono text-[11.5px] text-[var(--text-muted)]">
                    {agent.auth.masked_hint ?? "—"}
                  </span>
                </div>
                <p className="text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  {t.loginGuideApiKey}
                </p>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  {agent.auth.source === "secret"
                    ? t.keySourceSecret
                    : agent.auth.source === "env"
                      ? t.keySourceEnv
                      : t.keySourceNone}
                </div>
                <input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder={t.apiKeyPlaceholder}
                  autoComplete="off"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <button
                    type="button"
                    disabled={busy || agent.auth.source !== "secret"}
                    onClick={() => void runAction(onDeleteSecret, t.keyClearedNotice)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--status-err)] hover:text-[var(--status-err)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{t.clearKey}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy || !apiKeyInput.trim()}
                    onClick={() =>
                      void runAction(async () => {
                        await onSaveSecret(apiKeyInput.trim());
                        setApiKeyInput("");
                      }, t.keySavedNotice)
                    }
                    className="cursor-pointer rounded-lg bg-[var(--text-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
                  >
                    {t.saveKey}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                  <Terminal className="h-3.5 w-3.5" />
                  <span>{t.launchLoginBtn}</span>
                </div>
                <p className="text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  {agent.capabilities.authKind === "ssh_cli"
                    ? t.loginGuideSshCli
                    : t.loginGuideLocalCli}
                </p>
                {health?.files_reachable === false && (
                  <div className="flex items-center gap-1.5 rounded-lg bg-[var(--status-err-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-err)]">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{t.filesUnreachableBlock}</span>
                  </div>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runAction(onLaunchLogin, t.loginLaunchedNotice)}
                  className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[var(--text-primary)] px-3 py-2 text-[12.5px] font-medium text-[var(--on-primary)] transition hover:opacity-90 disabled:opacity-50"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>{busy ? t.launchingLogin : t.launchLoginBtn}</span>
                </button>
              </div>
            )}
          </div>

          {/* Usage & Quota Section */}
          <div className="space-y-2">
            <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
              {t.usageSectionTitle}
            </div>
            {hasActiveWork && <UsageCard title={t.usageCurrentWork} row={workUsage} />}
            <UsageCard title={t.usageGlobalTotal} row={globalUsage} />
          </div>
        </div>
      </aside>
    </div>
  );
}
