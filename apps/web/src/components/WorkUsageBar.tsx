import { Activity, Coins, Database, Gauge, Hash, Minimize2 } from "lucide-react";
import type { Run } from "@myai/shared/contracts";
import type { UsageRow } from "../lib/api.ts";
import { formatCostUsd, formatNumber } from "../lib/agentTheme.ts";
import { useLang, useT } from "../lib/i18n.tsx";

export function estimateContextWindow(model?: string | null, agentId?: string | null): number {
  const m = (model ?? "").toLowerCase();
  const a = (agentId ?? "").toLowerCase();
  if (
    a === "gemini" ||
    m.includes("gemini") ||
    m.includes("neon") ||
    m.includes("deepseek-flash") ||
    m.includes("deepseek-v4") ||
    m.includes("[1m]")
  ) {
    return 1_000_000;
  }
  if (a === "codex" || m.includes("gpt-5") || m.includes("codex")) {
    return 400_000;
  }
  if (a === "kimi" || m.includes("kimi") || m.includes("moonshot")) {
    return 256_000;
  }
  return 200_000;
}

function parseRunContext(run?: Run | null): { used: number | null; window: number | null } {
  if (!run?.usage_json) return { used: null, window: null };
  try {
    const parsed = JSON.parse(run.usage_json) as {
      context_tokens?: unknown;
      context_window?: unknown;
      input_tokens?: unknown;
    };
    const used =
      typeof parsed.context_tokens === "number" && parsed.context_tokens > 0
        ? parsed.context_tokens
        : typeof parsed.input_tokens === "number" && parsed.input_tokens > 0
          ? parsed.input_tokens
          : null;
    const win =
      typeof parsed.context_window === "number" && parsed.context_window > 0
        ? parsed.context_window
        : null;
    return { used, window: win };
  } catch {
    return { used: null, window: null };
  }
}

export function WorkUsageBar({
  rows,
  latestRun,
  latestRunLabel,
  compactedAfterLatestRun = false,
  compacting = false,
  onCompact,
  onOpen,
}: {
  rows: UsageRow[] | null;
  latestRun?: Run | null;
  latestRunLabel?: string;
  compactedAfterLatestRun?: boolean;
  compacting?: boolean;
  onCompact?: () => void;
  onOpen: () => void;
}) {
  const t = useT();
  const lang = useLang();
  function total(key: "input_tokens" | "cached_input_tokens" | "output_tokens" | "cost_usd") {
    let sum: number | undefined;
    for (const row of rows ?? []) {
      const value = row.usage[key];
      if (value !== undefined) sum = (sum ?? 0) + value;
    }
    return sum;
  }
  const input = total("input_tokens");
  const cached = total("cached_input_tokens");
  const totalInput =
    input === undefined ? undefined : cached !== undefined && cached > input ? input + cached : input;
  const rate =
    totalInput && totalInput > 0 && cached !== undefined
      ? Math.min(1, cached / totalInput).toLocaleString(lang, { style: "percent", maximumFractionDigits: 1 })
      : null;
  const output = total("output_tokens");
  const tokens = totalInput === undefined && output === undefined ? undefined : (totalInput ?? 0) + (output ?? 0);
  const unit = tokens !== undefined && tokens >= 1_000_000 ? 1_000_000 : tokens !== undefined && tokens >= 1_000 ? 1_000 : 1;
  const compact = tokens === undefined ? "—" : (tokens / unit).toLocaleString(lang, { maximumFractionDigits: 1 }) +
    (unit === 1_000_000 ? "M" : unit === 1_000 ? "K" : "");
  const cost = formatCostUsd(total("cost_usd"), lang) ?? "—";
  const duration = rows?.reduce((sum, row) => sum + (row.timing?.duration_ms ?? 0), 0) ?? 0;
  const measured = rows?.reduce((sum, row) => sum + (row.timing?.output_tokens ?? 0), 0) ?? 0;

  const { used: rawCtxUsed, window: reportedWindow } = parseRunContext(latestRun);
  const ctxUsed = compactedAfterLatestRun ? null : rawCtxUsed;
  const ctxLimit = reportedWindow ?? estimateContextWindow(latestRun?.actual_model_id ?? latestRun?.model_slug, latestRun?.agent_id);
  const ctxPct = ctxUsed !== null ? Math.min(100, Math.round((ctxUsed / ctxLimit) * 100)) : null;
  const isHighContext = ctxPct !== null && ctxPct >= 75;
  const rawCtxHint = ctxUsed !== null
    ? (isHighContext
      ? t.contextMeterHighHint
      : t.contextMeterHint
          .replace("{used}", formatNumber(ctxUsed, lang))
          .replace("{limit}", formatNumber(ctxLimit, lang)))
    : "";
  const ctxHint = rawCtxHint && latestRunLabel ? `${latestRunLabel} · ${rawCtxHint}` : rawCtxHint;

  const details = [
    t.usageWorkScopeHint,
    t.usageInputTokens + " " + formatNumber(input, lang),
    t.usageCachedTokens + " " + formatNumber(cached, lang),
    t.usageOutputTokens + " " + formatNumber(output, lang),
    t.usageCostUsd + " " + cost,
    ctxHint,
  ].filter(Boolean).join(" · ");

  return (
    <div className="flex shrink-0 flex-wrap items-center justify-center gap-x-2 gap-y-1 bg-[var(--bg-canvas)] px-4 pb-2.5 pt-0.5">
      <button type="button" onClick={onOpen} aria-label={t.settingsNavUsage} title={rows?.length ? details : t.usageWorkScopeHint}
        className="flex cursor-pointer flex-wrap items-center justify-center gap-x-3.5 gap-y-1 font-mono text-[11.5px] text-[var(--text-muted)] transition hover:text-[var(--text-primary)] [&>span]:inline-flex [&>span]:items-center [&>span]:gap-1">
        {rows?.length ? <>
          <span className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 font-sans text-[11px] font-medium text-[var(--text-secondary)]">
            {t.usageWorkScope}
          </span>
          <span><Activity size={12} />{formatNumber(rows.reduce((sum, row) => sum + row.runs, 0), lang)} {t.meterRounds}</span>
          <span><Hash size={12} />{compact} tok</span>
          <span><Database size={12} />{t.meterCache} {rate ?? "—"}</span>
          <span><Coins size={12} />{cost}</span>
          {duration > 0 && <span><Gauge size={12} />{(1000 * measured / duration).toLocaleString(lang, { maximumFractionDigits: 1 })} tok/s</span>}
          {compactedAfterLatestRun ? (
            <span className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 font-sans text-[11px] text-[var(--status-ok)]">
              {t.contextMeterLabel} · {t.contextMeterCompacted}
            </span>
          ) : ctxPct !== null && (
            <span title={ctxHint} className="inline-flex items-center gap-1.5">
              <span className="font-sans">
                {latestRunLabel ? `${t.contextMeterLabel} · ${latestRunLabel}` : t.contextMeterLabel}
              </span>
              <span className="inline-block h-1.5 w-9 overflow-hidden rounded-full bg-[var(--bg-hover)]">
                <span
                  className="block h-full rounded-full transition-all"
                  style={{
                    width: `${Math.max(4, ctxPct)}%`,
                    backgroundColor:
                      ctxPct >= 90 ? "var(--status-err)" : ctxPct >= 75 ? "var(--status-warn)" : "var(--accent-primary)",
                  }}
                />
              </span>
              <span
                className={
                  ctxPct >= 90
                    ? "text-[var(--status-err)]"
                    : ctxPct >= 75
                      ? "text-[var(--status-warn)]"
                      : undefined
                }
              >
                {ctxPct}%
              </span>
            </span>
          )}
        </> : t.usageNoData}
      </button>
      {isHighContext && onCompact && (
        <button
          type="button"
          disabled={compacting}
          onClick={onCompact}
          title={t.contextMeterHighHint}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 px-2 py-0.5 font-sans text-[11px] font-medium text-[var(--status-warn)] transition hover:bg-[var(--status-warn)]/20 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Minimize2 size={11} />
          <span>{compacting ? t.compactingRoom : t.compactRoomBtn}</span>
        </button>
      )}
    </div>
  );
}
