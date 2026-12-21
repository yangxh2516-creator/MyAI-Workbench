import type { CodexAuthConfig, CodexAuthStatus, RunUsage } from "@myai/shared/contracts";
import { codexApiHome } from "../codex-home.ts";
import type { Store } from "../db/store.ts";
import type { AgentSettings } from "../settings.ts";

export type CodexChannel = "subscription" | "api";

export type CodexChannelResolution =
  | { channel: CodexChannel; fallbackNotice?: string }
  | { channel: "paused"; reason: string };

// Conservative per-1M-token USD estimates when the CLI does not emit exact cost_usd.
// Prefer slightly overestimating over underestimating so safety reserves protect against overage.
interface TokenPricing {
  input: number;
  cachedInput: number;
  output: number;
}

const DEFAULT_CONSERVATIVE_PRICING: TokenPricing = { input: 3.0, cachedInput: 0.3, output: 15.0 };

function pricingForModel(model?: string | null): TokenPricing {
  const id = (model ?? "").toLowerCase();
  if (!id) return DEFAULT_CONSERVATIVE_PRICING;
  if (/pro|max|deep-research/.test(id)) return { input: 15.0, cachedInput: 1.5, output: 60.0 };
  if (/nano/.test(id)) return { input: 0.25, cachedInput: 0.025, output: 1.0 };
  if (/mini|spark/.test(id)) return { input: 1.0, cachedInput: 0.1, output: 4.0 };
  if (/gpt-5\.4|gpt-5\.3|gpt-5\.2|gpt-5|codex/.test(id)) return { input: 2.5, cachedInput: 0.25, output: 15.0 };
  if (/\bo3\b/.test(id)) return { input: 2.5, cachedInput: 0.625, output: 10.0 };
  if (/gpt-4\.1|gpt-4o/.test(id)) return { input: 3.0, cachedInput: 0.75, output: 12.0 };
  return DEFAULT_CONSERVATIVE_PRICING;
}

export function estimateCodexCostUsd(usage: RunUsage, model?: string | null): number | null {
  if (typeof usage.cost_usd === "number" && Number.isFinite(usage.cost_usd) && usage.cost_usd >= 0) {
    return usage.cost_usd;
  }
  const totalInput = usage.input_tokens;
  const output = usage.output_tokens;
  if (totalInput === undefined && output === undefined) return null;
  const cached = Math.min(totalInput ?? 0, usage.cached_input_tokens ?? 0);
  const nonCachedInput = Math.max(0, (totalInput ?? 0) - cached);
  const outTokens = Math.max(0, output ?? 0);
  const price = pricingForModel(model);
  const usd =
    (nonCachedInput * price.input + cached * price.cachedInput + outTokens * price.output) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

function fmtUsd(value: number): string {
  return "$" + value.toFixed(2);
}

export class CodexAuthController {
  private readonly apiRetryAt = new Map<string, number>();
  private readonly apiPaused = new Map<string, string>();
  private readonly subResetAt = new Map<string, string>();
  private readonly lastNotifiedFallback = new Map<string, string>();

  constructor(
    private readonly store: Store,
    private readonly settings: AgentSettings,
  ) {}

  config(agentId: string): CodexAuthConfig {
    return this.settings.codexAuth(agentId);
  }

  clearApiPause(agentId: string) {
    this.apiPaused.delete(agentId);
    this.apiRetryAt.delete(agentId);
    this.clearFallbackNotice(agentId);
  }

  noteApiLimit(agentId: string, message: string, resetAt?: string, now = Date.now()) {
    // Billing failures can also be HTTP 429. Never expire a billing pause on a timer.
    const hard = /insufficient[_ ]quota|billing[_ ]hard[_ ]limit|credit balance|(?:current|monthly|billing) quota|余额不足|欠费/i.test(message);
    if (hard || !/\b(?:429|TPM|RPM)\b|rate[ _-]?limit|(?:tokens?|requests?) per min|too many requests|限速|限流/i.test(message)) {
      this.pauseApi(agentId, "Codex API 返回余额或额度不足：" + message.slice(0, 120));
      return;
    }
    const reset = Date.parse(resetAt ?? "");
    const retry = /(?:try again in|retry[ -]after[: ]+)\s*((?:\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?|minutes?|hours?|[smh])\s*)+)/i.exec(message);
    let delay = 0;
    for (const [,value,unit] of (retry?.[1] ?? "").matchAll(/(\d+(?:\.\d+)?)\s*(ms|milliseconds?|seconds?|minutes?|hours?|[smh])/gi)) {
      delay += Number(value) * (/^(ms|milli)/i.test(unit!) ? 1 : /^m/i.test(unit!) ? 60000 : /^h/i.test(unit!) ? 3600000 : 1000);
    }
    const until = reset > now ? reset : now + (delay > 0 && delay <= 86400000 ? Math.ceil(delay) : 60000);
    this.apiRetryAt.set(agentId, Math.max(until, this.apiRetryAt.get(agentId) ?? 0));
    return this.throttleNotice(agentId, now);
  }

  private throttleNotice(agentId: string, now: number) {
    const until = this.apiRetryAt.get(agentId);
    if (!until || until <= now) return null;
    return "Codex API 临时限速，" + new Date(until).toLocaleTimeString("zh-CN",{hour12:false}) + " 后的新请求按原策略选通道";
  }

  pauseApi(agentId: string, reason: string) {
    this.apiPaused.set(agentId, reason);
  }

  shouldNotifyFallback(agentId: string, scopeKey: string, notice: string): boolean {
    const key = `${agentId}::${scopeKey}`;
    if (this.lastNotifiedFallback.get(key) === notice) return false;
    this.lastNotifiedFallback.set(key, notice);
    return true;
  }

  clearFallbackNotice(agentId: string, scopeKey?: string) {
    const prefix = scopeKey ? `${agentId}::${scopeKey}` : `${agentId}::`;
    for (const k of [...this.lastNotifiedFallback.keys()]) {
      if (scopeKey ? k === prefix : k.startsWith(prefix)) this.lastNotifiedFallback.delete(k);
    }
  }

  noteSubscriptionLimit(agentId: string, resetAt?: string) {
    if (resetAt && Number.isFinite(Date.parse(resetAt))) {
      this.subResetAt.set(agentId, resetAt);
    } else {
      // If provider gave no explicit reset timestamp, cool down subscription for 10 minutes
      // before probing it again in subscription_first mode.
      this.subResetAt.set(agentId, new Date(Date.now() + 10 * 60_000).toISOString());
    }
  }

  clearSubscriptionLimit(agentId: string) {
    if (this.subResetAt.delete(agentId)) {
      this.clearFallbackNotice(agentId);
    }
  }

  private activeSubReset(agentId: string, now: number): string | null {
    const inMem = this.subResetAt.get(agentId);
    const persisted = this.store.latestUsageReset(agentId, "subscription");
    const candidates = [inMem, persisted].filter((v): v is string => !!v && Number.isFinite(Date.parse(v)) && Date.parse(v) > now);
    if (!candidates.length) {
      if (inMem) this.subResetAt.delete(agentId);
      return null;
    }
    candidates.sort((a, b) => Date.parse(b) - Date.parse(a));
    return candidates[0]!;
  }

  private apiAvailability(agentId: string, cfg: CodexAuthConfig, now: number): {
    available: boolean;
    reason: string | null;
    spent: number;
    effectiveLimit: number;
    runs: number;
  } {
    const cred = this.settings.codexApiCredential(agentId);
    const { spentUsd, runs } = this.store.codexApiSpend(agentId, cfg.budget_reset_at);
    const effectiveLimit = Math.max(0, Math.round((cfg.api_budget_usd - cfg.api_reserve_usd) * 10000) / 10000);
    if (cred.storage === "locked") {
      return { available: false, reason: "Codex API 密钥已锁定，请用原 Windows 账户重启或重新保存密钥", spent: spentUsd, effectiveLimit, runs };
    }
    if (!cred.key) {
      return { available: false, reason: "尚未配置 Codex API 密钥", spent: spentUsd, effectiveLimit, runs };
    }
    const paused = this.apiPaused.get(agentId);
    if (paused) {
      return { available: false, reason: paused, spent: spentUsd, effectiveLimit, runs };
    }
    if (cfg.api_budget_usd <= 0 || effectiveLimit <= 0) {
      return { available: false, reason: "API 预算上限未预留可用额度，已暂停调用以防额外扣费", spent: spentUsd, effectiveLimit, runs };
    }
    if (spentUsd >= effectiveLimit) {
      return {
        available: false,
        reason: `API 已达安全上限（已用 ${fmtUsd(spentUsd)} / 可用上限 ${fmtUsd(effectiveLimit)}，预留 ${fmtUsd(cfg.api_reserve_usd)}）`,
        spent: spentUsd,
        effectiveLimit,
        runs,
      };
    }
    const cooling = this.throttleNotice(agentId, now);
    if (cooling) return { available: false, reason: cooling, spent: spentUsd, effectiveLimit, runs };
    return { available: true, reason: null, spent: spentUsd, effectiveLimit, runs };
  }

  resolveChannel(agentId: string, now = Date.now()): CodexChannelResolution {
    const cfg = this.config(agentId);
    const api = this.apiAvailability(agentId, cfg, now);
    const subReset = this.activeSubReset(agentId, now);
    const subAvailable = !subReset;

    if (cfg.mode === "subscription") {
      return { channel: "subscription" };
    }
    if (cfg.mode === "api_only") {
      return api.available
        ? { channel: "api" }
        : { channel: "paused", reason: `${api.reason ?? "API 通道不可用"}。当前为「仅 API」模式，已暂停任务并保留进度。` };
    }
    if (cfg.mode === "api_first") {
      if (api.available) return { channel: "api" };
      if (subAvailable) {
        return {
          channel: "subscription",
          fallbackNotice: `${api.reason ?? "API 通道不可用"}，已自动切回 Codex 会员模式。`,
        };
      }
      return {
        channel: "paused",
        reason: `Codex API 与会员额度均暂不可用（${api.reason ?? "API 不可用"}；会员限额预计恢复于 ${subReset}），已暂停任务并保留进度。`,
      };
    }
    // subscription_first
    if (subAvailable) return { channel: "subscription" };
    if (api.available) {
      return {
        channel: "api",
        fallbackNotice: `Codex 会员额度暂受限（预计恢复于 ${subReset}），已自动切换至 API 通道继续。`,
      };
    }
    return {
      channel: "paused",
      reason: `Codex 会员与 API 额度均暂不可用（会员预计恢复于 ${subReset}；${api.reason ?? "API 不可用"}），已暂停任务并保留进度。`,
    };
  }

  canFailover(agentId: string, failedChannel: CodexChannel, now = Date.now()): { next: CodexChannel; notice: string } | null {
    const cfg = this.config(agentId);
    if (cfg.mode === "subscription" || cfg.mode === "api_only") return null;
    if (failedChannel === "api" && cfg.mode === "api_first") {
      const subReset = this.activeSubReset(agentId, now);
      if (!subReset) {
        return { next: "subscription", notice: (this.throttleNotice(agentId, now) ?? "Codex API 返回额度不足") + "，已自动切回会员模式继续本轮任务。" };
      }
      return null;
    }
    if (failedChannel === "subscription" && cfg.mode === "subscription_first") {
      const api = this.apiAvailability(agentId, cfg, now);
      if (api.available) {
        return { next: "api", notice: "Codex 会员额度受限，已自动切换至 API 通道继续本轮任务。" };
      }
      return null;
    }
    return null;
  }

  onApiTurnCompleted(agentId: string, sawUsage: boolean): string | null {
    const cfg = this.config(agentId);
    if (!sawUsage && cfg.pause_on_unknown_usage) {
      const reason = "上一轮 API 未返回用量回执，已按防超支策略暂停 API 通道";
      this.pauseApi(agentId, reason);
      return reason;
    }
    return null;
  }

  status(agentId: string, now = Date.now()): CodexAuthStatus {
    const cfg = this.config(agentId);
    const cred = this.settings.codexApiCredential(agentId);
    const api = this.apiAvailability(agentId, cfg, now);
    const subReset = this.activeSubReset(agentId, now);
    const resolved = this.resolveChannel(agentId, now);
    return {
      config: cfg,
      active_channel: resolved.channel,
      fallback_reason: resolved.channel === "paused" ? resolved.reason : (resolved.fallbackNotice ?? null),
      api_key_configured: !!cred.key,
      api_key_source: cred.source === "secret" || cred.source === "env" ? cred.source : "none",
      ...(cred.storage ? { api_key_storage: cred.storage } : {}),
      api_key_masked: cred.key ? "••••" + (cred.key.length >= 12 ? cred.key.slice(-4) : "") : null,
      api_can_protect: process.platform === "win32",
      api_spent_usd: Math.round(api.spent * 10000) / 10000,
      api_effective_limit_usd: api.effectiveLimit,
      api_runs: api.runs,
      api_paused_reason: this.apiPaused.get(agentId) ?? null,
      subscription_reset_at: subReset,
      api_home: codexApiHome(),
    };
  }
}
