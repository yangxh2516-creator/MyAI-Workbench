import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, KeyRound, PauseCircle, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import type { CodexAuthMode, CodexAuthStatus } from "@myai/shared/contracts";
import type { AgentId, UpdateAgentPayload } from "../lib/api.ts";
import { useLang } from "../lib/i18n.tsx";

interface CodexDualAuthCardProps {
  agentId: AgentId;
  status: CodexAuthStatus;
  busy: boolean;
  onUpdateAgent: (agentId: AgentId, patch: UpdateAgentPayload) => Promise<void>;
  onSaveSecret: (agentId: AgentId, apiKey: string) => Promise<void>;
  onDeleteSecret: (agentId: AgentId) => Promise<void>;
  runAction: (fn: () => Promise<void>, okMsg?: string) => Promise<void>;
}

const MODES: Array<{ id: CodexAuthMode; zh: string; en: string; descZh: string; descEn: string; tagZh?: string; tagEn?: string }> = [
  {
    id: "api_first",
    zh: "API 优先",
    en: "API first",
    descZh: "优先消耗到期清零的 API 赠送额度，接近上限或额度不足时自动切回会员。",
    descEn: "Use expiring API credits first; fall back to subscription near the safety limit.",
    tagZh: "推荐",
    tagEn: "Recommended",
  },
  {
    id: "subscription_first",
    zh: "会员优先",
    en: "Subscription first",
    descZh: "日常优先用会员，触及限额时自动切到 API，会员恢复后自动切回。",
    descEn: "Use subscription first; fail over to API on rate limits and return after reset.",
  },
  {
    id: "subscription",
    zh: "仅会员",
    en: "Subscription only",
    descZh: "只使用独立目录 ~/.myai-codex 的 ChatGPT 会员登录，不调用 API。",
    descEn: "Use only the ~/.myai-codex ChatGPT login; never bill the API key.",
  },
  {
    id: "api_only",
    zh: "仅 API",
    en: "API only",
    descZh: "只使用独立 API 环境，达到安全上限或余额不足时暂停任务，不切会员。",
    descEn: "Use only the isolated API profile; pause at the safety limit without switching.",
  },
];

export function CodexDualAuthCard({
  agentId,
  status,
  busy,
  onUpdateAgent,
  onSaveSecret,
  onDeleteSecret,
  runAction,
}: CodexDualAuthCardProps) {
  const en = useLang() === "en";
  const cfg = status.config;
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [budgetInput, setBudgetInput] = useState(() => String(cfg.api_budget_usd));
  const [reserveInput, setReserveInput] = useState(() => String(cfg.api_reserve_usd));
  const [pauseUnknown, setPauseUnknown] = useState(cfg.pause_on_unknown_usage);

  useEffect(() => {
    setBudgetInput(String(cfg.api_budget_usd));
    setReserveInput(String(cfg.api_reserve_usd));
    setPauseUnknown(cfg.pause_on_unknown_usage);
  }, [cfg.api_budget_usd, cfg.api_reserve_usd, cfg.pause_on_unknown_usage, agentId]);

  const parsedBudget = Number(budgetInput);
  const parsedReserve = Number(reserveInput);
  const budgetValid =
    Number.isFinite(parsedBudget) &&
    parsedBudget >= 0 &&
    parsedBudget <= 10000 &&
    Number.isFinite(parsedReserve) &&
    parsedReserve >= 0 &&
    parsedReserve <= 1000;
  const budgetDirty =
    budgetValid &&
    (parsedBudget !== cfg.api_budget_usd ||
      parsedReserve !== cfg.api_reserve_usd ||
      pauseUnknown !== cfg.pause_on_unknown_usage);

  const pct =
    status.api_effective_limit_usd > 0
      ? Math.min(100, Math.round((status.api_spent_usd / status.api_effective_limit_usd) * 100))
      : status.api_spent_usd > 0
        ? 100
        : 0;

  const channelLabel =
    status.active_channel === "api"
      ? en ? "Active: API channel" : "当前生效：API 通道"
      : status.active_channel === "subscription"
        ? en ? "Active: Subscription channel" : "当前生效：会员通道"
        : en ? "Active: Paused" : "当前状态：已暂停";

  const channelCls =
    status.active_channel === "api"
      ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
      : status.active_channel === "subscription"
        ? "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
        : "bg-[var(--status-warn-bg)] text-[var(--status-warn)]";

  return (
    <div data-codex-dual-auth className="space-y-3.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
          <ShieldCheck className="h-4 w-4 text-[var(--accent-primary)]" />
          <span>{en ? "Codex Dual Quota & Auto-Switch" : "Codex 双通道额度与自动切换"}</span>
        </div>
        <span data-codex-active-channel={status.active_channel} className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${channelCls}`}>
          {channelLabel}
        </span>
      </div>

      {status.fallback_reason && (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] px-3 py-2 text-[11.5px] text-[var(--status-warn)]">
          <PauseCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <span>{status.fallback_reason}</span>
            {status.api_paused_reason && (
              <button
                type="button"
                disabled={busy}
                data-codex-resume-api
                onClick={() =>
                  void runAction(
                    () => onUpdateAgent(agentId, { resumeCodexApi: true }),
                    en ? "API pause cleared" : "已解除 API 通道暂停状态",
                  )
                }
                className="ml-2 cursor-pointer underline underline-offset-2 disabled:opacity-50"
              >
                {en ? "Resume API" : "解除 API 暂停"}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Mode selector */}
      <div className="grid gap-2 sm:grid-cols-2">
        {MODES.map((m) => {
          const active = cfg.mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              disabled={busy}
              data-codex-auth-mode={m.id}
              aria-pressed={active}
              onClick={() => {
                if (active) return;
                void runAction(
                  () => onUpdateAgent(agentId, { codexAuth: { mode: m.id } }),
                  en ? `Switched to ${m.en}` : `已切换为「${m.zh}」模式`,
                );
              }}
              className={`cursor-pointer rounded-lg border p-2.5 text-left transition disabled:opacity-50 ${
                active
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)]/50"
                  : "border-[var(--border-hairline)] bg-[var(--bg-sidebar)] hover:border-[var(--border-strong)]"
              }`}
            >
              <div className="flex items-center gap-1.5">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">{en ? m.en : m.zh}</span>
                {m.tagZh && (
                  <span className="rounded bg-[var(--accent-primary)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--on-primary)]">
                    {en ? m.tagEn : m.tagZh}
                  </span>
                )}
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {en ? m.descEn : m.descZh}
              </p>
            </button>
          );
        })}
      </div>

      {/* Isolated API Key */}
      <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
            <KeyRound className="h-3.5 w-3.5" />
            <span>{en ? "Isolated Codex API Key" : "独立 Codex API 密钥"}</span>
          </div>
          {status.api_key_configured ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--status-ok)]">
              <CheckCircle2 className="h-3 w-3" />
              <span>
                {en ? "Configured" : "已配置"}
                {status.api_key_masked ? ` (${status.api_key_masked})` : ""}
                {status.api_key_storage === "dpapi"
                  ? en ? " · DPAPI encrypted" : " · Windows 加密保护"
                  : ""}
              </span>
            </span>
          ) : (
            <span className="text-[11px] text-[var(--text-muted)]">
              {status.api_key_storage === "locked"
                ? en ? "Key locked (sign in with original Windows account or re-save)" : "密钥已锁定，请重新保存"
                : en ? "Not configured" : "未配置"}
            </span>
          )}
        </div>

        <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
          {en
            ? "Runs native Codex CLI in a separate profile (~/.myai-codex-api) without touching your ChatGPT subscription login. Stored encrypted via MyAI secrets."
            : "在独立目录 ~/.myai-codex-api 中以原生 Codex CLI 运行，保留全部本地编程能力，不影响 ~/.myai-codex 的会员登录。密钥经 MyAI 加密保存。"}
        </p>

        <div className="flex items-center gap-2">
          <input
            type="password"
            data-codex-api-key-input
            value={apiKeyInput}
            onChange={(e) => setApiKeyInput(e.target.value)}
            placeholder={en ? "Paste sk-... OpenAI API key" : "粘贴 OpenAI API Key（sk-...）"}
            className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          <button
            type="button"
            data-codex-save-key
            disabled={busy || !apiKeyInput.trim()}
            onClick={() =>
              void runAction(async () => {
                await onSaveSecret(agentId, apiKeyInput.trim());
                setApiKeyInput("");
              }, en ? "Codex API key saved" : "Codex API 密钥已加密保存")
            }
            className="cursor-pointer rounded-lg bg-[var(--text-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
          >
            {en ? "Save" : "保存密钥"}
          </button>
          {status.api_key_configured && (
            <button
              type="button"
              data-codex-delete-key
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => onDeleteSecret(agentId),
                  en ? "Codex API key removed" : "已清除 Codex API 密钥及独立登录凭证",
                )
              }
              title={en ? "Remove API key" : "清除 API 密钥"}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--status-err)] hover:opacity-90 disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{en ? "Clear" : "清除"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Budget & Overage Guardrails */}
      <div className="space-y-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <span className="font-semibold text-[var(--text-primary)]">
            {en ? "API Spend Cap & Safety Reserve" : "防额外扣费护栏（预算上限与安全预留）"}
          </span>
          <span data-codex-spend-summary className="font-mono text-[11.5px] text-[var(--text-secondary)]">
            {en ? "Period spent " : "本期已估 "}
            <strong className="text-[var(--text-primary)]">${status.api_spent_usd.toFixed(2)}</strong>
            {" / "}
            ${status.api_effective_limit_usd.toFixed(2)}
            {en ? ` (${status.api_runs} runs)` : `（${status.api_runs} 次运行）`}
          </span>
        </div>

        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-card)]">
          <div
            className="h-full transition-all"
            style={{
              width: `${pct}%`,
              backgroundColor: pct >= 90 ? "var(--status-warn)" : "var(--accent-primary)",
            }}
          />
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="block text-[11.5px] text-[var(--text-secondary)]">
            <span>{en ? "API Budget Cap (USD)" : "API 预算上限（美元）"}</span>
            <input
              type="number"
              min={0}
              max={10000}
              step={1}
              data-codex-budget-input
              value={budgetInput}
              onChange={(e) => setBudgetInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </label>
          <label className="block text-[11.5px] text-[var(--text-secondary)]">
            <span>{en ? "Safety Reserve (USD)" : "安全预留余额（美元）"}</span>
            <input
              type="number"
              min={0}
              max={1000}
              step={0.5}
              data-codex-reserve-input
              value={reserveInput}
              onChange={(e) => setReserveInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </label>
        </div>

        <label className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
          <input
            type="checkbox"
            checked={pauseUnknown}
            disabled={busy}
            onChange={(e) => setPauseUnknown(e.target.checked)}
          />
          <span>
            {en
              ? "Pause API automatically when a run reports no usage/cost receipt"
              : "某轮未返回用量回执（额度不明）时自动暂停 API 调用"}
          </span>
        </label>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            disabled={busy}
            data-codex-reset-budget
            onClick={() =>
              void runAction(
                () => onUpdateAgent(agentId, { codexAuth: { budget_reset_at: Date.now() }, resumeCodexApi: true }),
                en ? "API period spend counter reset" : "已重置本期 API 消费统计",
              )
            }
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
          >
            <RotateCcw className="h-3 w-3" />
            <span>{en ? "Reset period counter" : "重置本期统计"}</span>
          </button>

          <button
            type="button"
            data-codex-save-budget
            disabled={busy || !budgetDirty}
            onClick={() =>
              void runAction(
                () =>
                  onUpdateAgent(agentId, {
                    codexAuth: {
                      api_budget_usd: parsedBudget,
                      api_reserve_usd: parsedReserve,
                      pause_on_unknown_usage: pauseUnknown,
                    },
                  }),
                en ? "API guardrails saved" : "API 防超支护栏已保存",
              )
            }
            className="cursor-pointer rounded-lg bg-[var(--text-primary)] px-3 py-1 text-[11.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
          >
            {en ? "Save guardrails" : "保存预算设置"}
          </button>
        </div>

        <div className="flex items-start gap-1.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
          <span>
            {en
              ? "API billing can lag and paid balances may be charged once promo credits run out. Disable auto-recharge in OpenAI Billing and keep a safety reserve."
              : "赠送额度用尽后，若账户仍有付费余额可能继续扣费且计费存在延迟。建议在 OpenAI 后台关闭自动充值并保留安全预留（费用按模型公开单价保守估算，不保证精确到分）。"}
          </span>
        </div>
      </div>
    </div>
  );
}
