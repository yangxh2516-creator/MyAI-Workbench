import type { UiLanguage } from "./i18n.tsx";
import type { AgentId, AgentHealth, AgentInfo } from "./api.ts";

export interface AgentPalette {
  fg: string;
  bg: string;
  border: string;
  dot: string;
  avatarBg: string;
}

const CUSTOM_PALETTES: readonly AgentPalette[] = [
  { fg: "#7e22ce", bg: "#f5e8ff", border: "#d8b4fe", dot: "#7e22ce", avatarBg: "#7e22ce" },
  { fg: "#9d174d", bg: "#fce7f3", border: "#f9a8d4", dot: "#be185d", avatarBg: "#be185d" },
  { fg: "#0e7490", bg: "#ecfeff", border: "#a5f3fc", dot: "#0e7490", avatarBg: "#0e7490" },
  { fg: "#3f6212", bg: "#f7fee7", border: "#bef264", dot: "#4d7c0f", avatarBg: "#4d7c0f" },
];

export function agentColors(id: string): AgentPalette {
  const lower = id.toLowerCase();
  if (lower === "claude" || lower.startsWith("claude-")) {
    return {
      fg: "var(--agent-claude)",
      bg: "var(--agent-claude-bg)",
      border: "var(--agent-claude-border)",
      dot: "#b84a27",
      avatarBg: "#b84a27",
    };
  }
  if (lower === "codex" || lower.startsWith("codex-") || lower.startsWith("openai") || lower.startsWith("gpt")) {
    return {
      fg: "var(--agent-codex)",
      bg: "var(--agent-codex-bg)",
      border: "var(--agent-codex-border)",
      dot: "#0d755a",
      avatarBg: "#0d755a",
    };
  }
  if (lower === "gemini" || lower.startsWith("gemini-") || lower === "agy" || lower.startsWith("antigravity")) {
    return {
      fg: "var(--agent-gemini)",
      bg: "var(--agent-gemini-bg)",
      border: "var(--agent-gemini-border)",
      dot: "#2563eb",
      avatarBg: "#2563eb",
    };
  }
  if (lower === "deepseek" || lower.startsWith("deepseek-")) {
    return {
      fg: "var(--agent-deepseek)",
      bg: "var(--agent-deepseek-bg)",
      border: "var(--agent-deepseek-border)",
      dot: "#5b4ce6",
      avatarBg: "#5b4ce6",
    };
  }
  if (lower === "kimi" || lower.startsWith("kimi-") || lower.startsWith("moonshot")) {
    return {
      fg: "var(--agent-kimi)",
      bg: "var(--agent-kimi-bg)",
      border: "var(--agent-kimi-border)",
      dot: "#a35c07",
      avatarBg: "#a35c07",
    };
  }
  let hash = 0;
  for (let i = 0; i < lower.length; i++) hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
  return CUSTOM_PALETTES[hash % CUSTOM_PALETTES.length]!;
}

export function agentDisplayName(id: string, agents: readonly AgentInfo[]): string {
  return agents.find((a) => a.agent_id === id)?.label ?? id;
}

export function isAgentBlockedByFiles(
  agentId: AgentId,
  workRootPath: string | null,
  healthMap: ReadonlyMap<AgentId, AgentHealth>,
): boolean {
  if (!workRootPath) return false;
  return healthMap.get(agentId)?.files_reachable === false;
}

export function formatNumber(n: number | undefined, locale: UiLanguage): string {
  return n === undefined ? "—" : n.toLocaleString(locale);
}

export function formatCostUsd(cost: number | undefined, locale: UiLanguage): string | null {
  if (cost === undefined) return null;
  return cost.toLocaleString(locale, {
    style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4,
  });
}

export function formatResetAt(value: string, locale: UiLanguage): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale);
}
