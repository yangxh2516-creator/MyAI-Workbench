import type { DriverEvent } from "./types.ts";
import { object } from "./spawn.ts";
import { RunUsageSchema } from "@myai/shared/contracts";

export function usageEvents(
  raw: unknown,
  cost?: unknown,
  extra?: { context_tokens?: number; context_window?: number },
): DriverEvent[] {
  const u = object(raw);
  let input = u.input_tokens ?? u.prompt_tokens;
  if (typeof input === "number" && ("cache_read_input_tokens" in u || "cache_creation_input_tokens" in u || "cache_read_tokens" in u)) {
    // Anthropic and Gemini/agy report fresh input and cache tokens separately.
    for (const part of [u.cache_read_input_tokens,u.cache_creation_input_tokens,u.cache_read_tokens]) {
      if (typeof part === "number" && part >= 0 && Number.isSafeInteger(part)) input = Number(input) + part;
    }
  }
  const fields = {
    input_tokens: input,
    cached_input_tokens: u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens ??
      u.prompt_cache_hit_tokens ?? object(u.prompt_tokens_details).cached_tokens,
    output_tokens: u.output_tokens ?? u.completion_tokens,
    reasoning_tokens: u.reasoning_output_tokens ?? u.thinking_tokens ?? object(u.output_tokens_details).thinking_tokens ??
      object(u.completion_tokens_details).reasoning_tokens,
    context_tokens: extra?.context_tokens,
    context_window: extra?.context_window,
    cost_usd: cost ?? u.cost_usd,
  };
  const usage = RunUsageSchema.parse(Object.fromEntries(Object.entries(fields).filter(([k,v]) =>
    typeof v === "number" && v >= 0 && (k === "cost_usd" ? Number.isFinite(v) : Number.isSafeInteger(v)))));
  return Object.keys(usage).length ? [{kind:"usage",usage}] : [];
}
