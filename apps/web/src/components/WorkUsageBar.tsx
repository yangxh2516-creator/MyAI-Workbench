import { Activity, Coins, Database, Gauge, Hash } from "lucide-react";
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

function parseRunContext(run?: Run | null): { used: number | null; window: number | null; measured:boolean } {
  if (!run?.usage_json) return { used: null, window: null, measured:false };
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
    return { used, window: win, measured:typeof parsed.context_tokens==="number" && parsed.context_tokens>0 };
  } catch {
    return { used: null, window: null, measured:false };
  }
}

export function RoomContextUsage({run,label,reset}:{run:Run|null;label?:string;reset:boolean}) {
  const lang=useLang();
  const en=lang==="en";
  const {used,window:reported,measured}=parseRunContext(run);
  const limit=reported ?? estimateContextWindow(run?.actual_model_id ?? run?.model_slug,run?.agent_id);
  const estimate=reported===null || !measured;
  const percent=used===null ? null : Math.min(100,Math.round(100*used/limit));
  return <div className="uc-stamp" data-room-context="">
    <span className="break-all">{en?"Room context":"当前房间上下文"}{!reset && label ? " · "+label : ""}</span>
    <span>{reset ? (en?"Manual handoff confirmed":"已确认手动交接") :
      used===null ? (en?"No reading yet":"暂无读数") :
      <>{estimate && (en?"Estimated ":"估算 ")}{formatNumber(used,lang)} / {formatNumber(limit,lang)} tok · {percent}%</>}</span>
  </div>;
}

export function WorkUsageBar({rows,compacting=false,onOpen}: {
  rows: UsageRow[] | null;
  compacting?: boolean;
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

  const details = [
    t.usageWorkScopeHint,
    t.usageInputTokens + " " + formatNumber(input, lang),
    t.usageCachedTokens + " " + formatNumber(cached, lang),
    t.usageOutputTokens + " " + formatNumber(output, lang),
    t.usageCostUsd + " " + cost,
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
        </> : t.usageNoData}
      </button>
      {compacting && <span role="status" className="text-[11px] text-[var(--text-secondary)]">
        {lang==="en"?"Organizing context…":"正在整理上下文…"}
      </span>}
    </div>
  );
}
