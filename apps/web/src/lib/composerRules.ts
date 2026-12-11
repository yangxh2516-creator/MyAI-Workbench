import { EffortSchema } from "@myai/shared/capabilities";
import { AgentIdSchema, type Work } from "@myai/shared/contracts";
import type { AgentHealth, AgentId, AgentInfo, ModelOption, RoomId, WorkMode } from "./api.ts";
import { isAgentBlockedByFiles } from "./agentTheme.ts";

export type Effort = (typeof EffortSchema.options)[number];

function stripCode(text: string): string {
  let fence = "";
  const lines = text.split(/\r?\n/).map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = "";
      }
      return "";
    }
    if (marker && !(marker[1].startsWith("`") && marker[2].includes("`"))) {
      fence = marker[1];
      return "";
    }
    return line;
  });
  return lines.join("\n").replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ");
}

// Match the daemon Router's prose boundaries, including valid IDs outside this work.
export function mainMentionNames(text: string): Set<AgentId> {
  const names = new Set<AgentId>();
  for (const match of stripCode(text).matchAll(/(?<![\w@])@([a-z][a-z0-9_-]{1,23})(?![\w-])/gi)) {
    const name = match[1].toLowerCase();
    if (name === "all" || AgentIdSchema.safeParse(name).success) names.add(name);
  }
  return names;
}

export function extractMainMentions(text: string, configuredIds: readonly AgentId[]): AgentId[] {
  const names = mainMentionNames(text);
  return names.has("all") ? [...configuredIds] : [...names].filter(id => configuredIds.includes(id));
}

export function mentionTokenForAgent(agent: Pick<AgentInfo, "agent_id" | "label">): string {
  const label = agent.label.trim();
  if (/^[a-z][a-z0-9_-]{1,23}$/i.test(label) && label.toLowerCase() !== "all") return label;
  return agent.agent_id;
}

function explicitTargets(names: ReadonlySet<AgentId>, agents: readonly AgentInfo[], workMode: WorkMode) {
  return agents.filter(agent =>
    names.has(agent.agent_id) ||
    names.has(agent.label.trim().toLowerCase()) ||
    (names.has("all") && (workMode === "standard" || agent.capabilities.allowAutoParticipate)));
}

export function resolveComposerTargets(params: {
  isMain: boolean;
  blindMode: boolean;
  blindTargets: readonly AgentId[];
  soloAgent: AgentInfo | null;
  text: string;
  agents: readonly AgentInfo[];
  workMode?: WorkMode;
}): AgentInfo[] {
  const { isMain, blindMode, blindTargets, soloAgent, text, agents, workMode = "standard" } = params;
  if (blindMode) return agents.filter((a) => blindTargets.includes(a.agent_id));
  if (!isMain) return soloAgent ? [soloAgent] : [];
  const names = mainMentionNames(text);
  if (names.size) return explicitTargets(names, agents, workMode);
  if (workMode === "chat") {
    return agents.filter((a) => a.capabilities.allowAutoParticipate);
  }
  return [...agents];
}

export function computeSupportedEfforts(targets: readonly AgentInfo[], blind = false): Effort[] {
  if (!targets.length) return [];
  return EffortSchema.options.filter((level) => {
    const supports = (target: AgentInfo) => target.capabilities.supportedEfforts.includes(level);
    return blind ? targets.some(supports) : targets.every(supports);
  });
}

export function canSelectModel(targets: readonly AgentInfo[], blind: boolean): boolean {
  const supports = (target: AgentInfo) => target.capabilities.canSelectModelPerTurn;
  return targets.length > 0 && (blind ? targets.some(supports) : targets.every(supports));
}

export function computeModelOptions(
  targets: readonly AgentInfo[],
  modelsMap: ReadonlyMap<AgentId, readonly ModelOption[]>,
  blind: boolean,
): ModelOption[] {
  if (!targets.length || !canSelectModel(targets, blind)) return [];
  if (targets.length === 1) {
    return [...(modelsMap.get(targets[0].agent_id) ?? [])];
  }
  // Both roundtable and blind dispatch send a single model_slug across targets;
  // only expose models shared by every target so vendor-specific IDs are never sent to another engine.
  const first = modelsMap.get(targets[0].agent_id) ?? [];
  return first.filter((m) =>
    targets.slice(1).every((t) => (modelsMap.get(t.agent_id) ?? []).some((cand) => cand.id === m.id)),
  );
}

export function findBlockedMainTargets(
  text: string,
  agents: readonly AgentInfo[],
  workRootPath: string | null,
  healthMap: ReadonlyMap<AgentId, AgentHealth>,
  workMode: WorkMode = "standard",
): AgentInfo[] {
  if (!workRootPath) return [];
  const resolved = explicitTargets(mainMentionNames(text), agents, workMode);
  return resolved.filter((a) => isAgentBlockedByFiles(a.agent_id, workRootPath, healthMap));
}

export function canStopRunNow(status: string, canStopMidTurn: boolean): boolean {
  if (status === "queued") return true;
  return status === "running" && canStopMidTurn;
}

export function resolveDefaultRoom(work: Pick<Work, "members">): RoomId {
  return work.members.length >= 2 ? "main" : work.members[0];
}

export function shouldAutoOpenBoard(work: Pick<Work, "rigor_level" | "members"> & { board_version?: number }, hasItems = false): boolean {
  return work.rigor_level === "L1" && work.members.length >= 2 && ((work.board_version ?? 0) > 0 || hasItems);
}

export function isWriteDisabledForTargets(targets: readonly AgentInfo[], rootPath: string | null = null): boolean {
  return targets.length > 0 && targets.every(t => !t.capabilities.canAccessLocalFiles || (t.driver === "openai-api" && !rootPath));
}
