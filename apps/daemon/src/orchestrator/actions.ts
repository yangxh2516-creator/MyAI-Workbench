import { MyAiActionSchema, type MyAiAction } from "@myai/shared/contracts";

export interface ParsedReply { text: string; action?: MyAiAction; error?: string }

function parseFallbackAction(raw: string): MyAiAction | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const memories: string[] = [];
  for (const line of lines) {
    const m = /^chat_memory_add\s*:\s*(.+)$/.exec(line);
    if (!m) return null;
    let val = m[1]!.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    if (val) memories.push(val);
  }
  if (!memories.length) return null;
  return MyAiActionSchema.parse({ chat_memory_add: memories.slice(0, 2) });
}

export function parseActions(reply: string): ParsedReply {
  // Track surrounding fences so a quoted Markdown example cannot submit an action.
  let fence: { marker: string; action: boolean; untagged: boolean; start: number; body: number } | undefined;
  for (const match of reply.matchAll(/^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const [line, marker, suffix] = match;
    const end = match.index + line.length;
    if (!fence) {
      const tag = suffix.trim();
      fence = {
        marker,
        action: marker.startsWith("\x60") && tag === "myai-action",
        untagged: marker.startsWith("\x60") && tag === "",
        start: match.index,
        body: end,
      };
      continue;
    }
    if (marker[0] !== fence.marker[0] || marker.length < fence.marker.length || suffix.trim()) continue;
    const bodyText = reply.slice(fence.body, match.index);
    const trailing = !reply.slice(end).trim();
    const inlineActionHeader = fence.untagged && trailing && /^\s*myai-action\r?\n/.test(bodyText);
    if ((fence.action || inlineActionHeader) && trailing) {
      const payload = inlineActionHeader ? bodyText.replace(/^\s*myai-action\r?\n/, "") : bodyText;
      try {
        const action = MyAiActionSchema.parse(JSON.parse(payload));
        return { text: reply.slice(0, fence.start).trimEnd(), action };
      } catch (error) {
        try {
          const fallback = parseFallbackAction(payload);
          if (fallback) return { text: reply.slice(0, fence.start).trimEnd(), action: fallback };
        } catch { /* fall through */ }
        return { text: reply, error: String(error) };
      }
    }
    fence = undefined;
  }
  return fence?.action ? { text: reply, error: "myai-action 缺少结束标记" } : { text: reply };
}
