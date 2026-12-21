import { AgentIdSchema } from "./contracts.ts";

// IDs remain the only values in dispatches, permissions and stored mentions.
// null means a name has multiple owners. A real ID always wins over a label.
export type MentionIndex = ReadonlyMap<string, string | null>;
type Member = {
  agent_id: string; label: string; driver?: string;
  previous?: readonly string[];
  // When supplied by the daemon these were checked against ALL configured
  // agents, including disabled agents and those outside the current work.
  mention_aliases?: readonly string[];
};

const humanName = /^(?:人类|你|human)(?![\w-])/;

export function mentionAlias(label: string) {
  const name = label.trim().toLowerCase();
  if (humanName.test(name) || /^(?:all|main|system)$/.test(name)) return;
  if (/^[a-z][a-z0-9_-]{1,23}$/.test(name)) return AgentIdSchema.safeParse(name).success ? name : undefined;
  if (/^[a-z\p{Script=Han}][a-z0-9_\p{Script=Han}-]{0,23}$/u.test(name) && /\p{Script=Han}/u.test(name)) return name;
}

export function mentionIndex(members: readonly Member[]): MentionIndex {
  const ids = new Set(members.map(m => m.agent_id));
  const index = new Map<string, string | null>();
  for (const id of ids) index.set(id, id);
  for (const m of members) {
    const defaults = m.agent_id === "gemini" && m.driver === "gemini" ? ["antigravity", "agy"] : [];
    for (const label of m.mention_aliases ?? [m.label, ...defaults, ...(m.previous ?? [])]) {
      const name = mentionAlias(label);
      if (!name || ids.has(name)) continue;
      index.set(name, index.has(name) && index.get(name) !== m.agent_id ? null : m.agent_id);
    }
  }
  return index;
}

// Mask instead of deleting so selection offsets still refer to the original textarea.
function prose(text: string) {
  let fence = "";
  const lines = text.split("\n").map(line => {
    const marker = /^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)\r?$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
    } else if (marker && !(marker[1].startsWith("\x60") && marker[2].includes("\x60"))) {
      fence = marker[1];
    } else if (!/^ {0,3}>/.test(line)) return line;
    return " ".repeat(line.length);
  });
  return lines.join("\n").replace(/(?<!\x60)(\x60+)(?!\x60)[\s\S]*?\1(?!\x60)/g, token => " ".repeat(token.length));
}

export function scanMentions(text: string, index?: MentionIndex) {
  const spans: {start: number; end: number; name: string; target?: string}[] = [];
  if (!text.includes("@")) return spans;
  for (const match of prose(text).matchAll(/(?<![\w@])@([a-zA-Z\p{Script=Han}][a-zA-Z0-9_\p{Script=Han}-]*)/gu)) {
    const raw = match[1].toLowerCase();
    // A mixed nickname takes precedence. Preserve the existing "@codex请看"
    // shorthand, but never match a shorter Chinese nickname inside a longer one.
    const name = index?.has(raw) ? raw : /^[a-z][a-z0-9_-]+/.exec(raw)?.[0] ?? raw;
    // An unseparated long Chinese request is unresolved. Never let it
    // silently select pinned recipients or fall through to implicit chat.
    if (humanName.test(name) || (name !== "all" && !/\p{Script=Han}/u.test(name) && !mentionAlias(name))) continue;
    const target = name === "all" ? name : index?.get(name) ?? undefined;
    spans.push({start: match.index, end: match.index + 1 + name.length, name, target});
  }
  return spans;
}

export function mentionNames(text: string, index?: MentionIndex): Set<string> {
  return new Set(scanMentions(text, index).map(span => span.target ?? span.name));
}

export function mentionsHuman(text: string) {
  return /(?<![\w@])@(?:human|人类|你)(?![\w-])/i.test(prose(text));
}
