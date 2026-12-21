import type { Effort } from "@myai/shared/capabilities";
import type { Run, Work } from "@myai/shared/contracts";
import { mentionIndex, mentionNames } from "@myai/shared/mentions";
import type { AgentHealth, AgentId, AgentInfo, ModelOption, RoomId, WorkMode } from "./api.ts";
import { isAgentBlockedByFiles } from "./agentTheme.ts";

export type { Effort };

export function mainMentionNames(text: string, agents?: readonly AgentInfo[]): Set<AgentId> {
  return mentionNames(text, agents && mentionIndex(agents));
}

export function extractMainMentions(text: string, configuredIds: readonly AgentId[]): AgentId[] {
  const names = mainMentionNames(text);
  return names.has("all") ? [...configuredIds] : [...names].filter(id => configuredIds.includes(id));
}

function explicitTargets(names: ReadonlySet<AgentId>, agents: readonly AgentInfo[], workMode: WorkMode) {
  return agents.filter(agent =>
    names.has(agent.agent_id) ||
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
  const names = mainMentionNames(text, agents);
  if (names.size) return explicitTargets(names, agents, workMode);
  if (workMode === "chat") {
    return agents.filter((a) => a.capabilities.allowAutoParticipate);
  }
  return [...agents];
}

// No implicit fan-out. A broadcast, multiple pinned agents, or a mention
// that cannot be resolved must follow the normal dispatch/queue path.
export function steeringTarget(runs: readonly Run[], main: boolean, text: string,
  pinned: readonly AgentId[], resolved: readonly AgentInfo[]) {
  const active = runs.filter(r => r.status === "running" || r.status === "starting");
  const names = main ? mainMentionNames(text) : new Set<string>();
  if (names.has("all") || names.size > 1 || (names.size && resolved.length !== 1)) return;
  const targets = !main ? [] : names.size ? resolved.map(a => a.agent_id) : pinned;
  if (targets.length > 1) return;
  const candidates = targets.length ? active.filter(r => r.agent_id === targets[0]) : active;
  const run = candidates.length === 1 ? candidates[0] : undefined;
  return run?.status === "running" && run.steerable && !run.blind_group_id ? run : undefined;
}

export function computeSupportedEfforts(targets: readonly AgentInfo[], blind = false): Effort[] {
  if (!targets.length) return [];
  const levels = [...new Set(targets.flatMap(t => t.capabilities.supportedEfforts))];
  // Preserve upstream order for one engine. For unions, put familiar levels in ascending order.
  if (targets.length > 1) {
    const order = ["none","minimal","low","medium","high","xhigh","max","ultra","persistent"];
    const rank = (level: string) => order.includes(level) ? order.indexOf(level) : order.length;
    levels.sort((a,b) => rank(a) - rank(b));
  }
  return levels.filter((level) => {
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
  const resolved = explicitTargets(mainMentionNames(text, agents), agents, workMode);
  return resolved.filter((a) => isAgentBlockedByFiles(a.agent_id, workRootPath, healthMap));
}

export function canStopRunNow(status: string, canStopMidTurn: boolean): boolean {
  if (status === "queued") return true;
  // "starting" is stoppable: a CLI stuck before its first ready frame must not be unstoppable.
  // SSH drivers still refuse server-side (409) until ready.
  return (status === "running" || status === "starting") && canStopMidTurn;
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

const SYNTHETIC_CLIPBOARD_IMAGE_RE = /^image\.[a-z0-9]+$/i;

// PowerPoint/Excel/Word/WPS write both `text/plain` and a rendered synthetic `image.png`
// to the clipboard when copying text or shapes. Prefer plain text in that case while
// preserving screenshots (`text/plain` empty) and real files copied from Explorer.
export function shouldPreferPastedText(
  pastedText: string,
  files: readonly Pick<File, "name" | "type">[],
): boolean {
  if (!pastedText.trim() || !files.length) return false;
  return files.every(
    (f) => f.type.startsWith("image/") && (!f.name || SYNTHETIC_CLIPBOARD_IMAGE_RE.test(f.name)),
  );
}

export interface DesktopFileBridge {
  getPathForFile?: (file: File) => string | null;
}

export function resolveLocalFilePath(file: File, bridge?: DesktopFileBridge | null): string | null {
  try {
    const viaBridge = bridge?.getPathForFile?.(file);
    if (typeof viaBridge === "string" && viaBridge.trim()) return viaBridge.trim();
  } catch {
    // Ignore bridge failures on synthetic File objects.
  }
  const legacyPath = (file as File & { path?: unknown }).path;
  return typeof legacyPath === "string" && legacyPath.trim() ? legacyPath.trim() : null;
}

export function formatDroppedFilePath(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  return /\s/.test(trimmed) ? `"${trimmed}"` : trimmed;
}

export function appendDroppedFilePaths(currentText: string, paths: readonly string[]): string {
  const formatted: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const entry = formatDroppedFilePath(raw);
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    formatted.push(entry);
  }
  if (!formatted.length) return currentText;
  const block = formatted.join("\n");
  if (!currentText) return block;
  if (/\s$/.test(currentText)) return currentText + block;
  return `${currentText}\n${block}`;
}

export function isUnsupportedExtractError(message: string): boolean {
  return /暂不支持|未提取到有效文字/.test(message);
}
