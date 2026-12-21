import { MyAiActionSchema, type MyAiAction } from "@myai/shared/contracts";

export interface ParsedReply { text: string; action?: MyAiAction; dispatches?: MyAiAction[]; error?: string }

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

const FLAT_ACTION_KEYS = new Set(["handoff_to_main", "ask_peer"]);

const stripAt = (value: unknown) =>
  typeof value === "string" ? value.trim().replace(/^@+/, "") : value;

function normalizeActionPayload(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  const hasAction = typeof obj.action === "string";
  const hasType = typeof obj.type === "string";
  let normalized: Record<string, unknown> = obj;
  if (hasAction !== hasType) {
    const key = (hasAction ? obj.action : obj.type) as string;
    if (FLAT_ACTION_KEYS.has(key) && !Object.hasOwn(obj, key)) {
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === "action" || k === "type") continue;
        rest[k] = v;
      }
      normalized = { [key]: rest };
    }
  }
  const askPeer = normalized.ask_peer;
  if (askPeer && typeof askPeer === "object" && !Array.isArray(askPeer)) {
    const rec = askPeer as Record<string, unknown>;
    if (typeof rec.target === "string") {
      normalized = { ...normalized, ask_peer: { ...rec, target: stripAt(rec.target) } };
    }
  }
  const handoff = normalized.handoff_to_main;
  if (handoff && typeof handoff === "object" && !Array.isArray(handoff)) {
    const rec = handoff as Record<string, unknown>;
    if (Array.isArray(rec.targets)) {
      normalized = { ...normalized, handoff_to_main: { ...rec, targets: rec.targets.map(stripAt) } };
    }
  }
  return normalized;
}

// A batch contains only independent, manually approved transfers. Validate all
// items before emitting any cards, including adjacent trailing action fences.
function dispatchBatch(values: unknown[]): MyAiAction[] | undefined {
  const entries: unknown[] = [];
  for (const raw of values) {
    const value = normalizeActionPayload(raw);
    if (Array.isArray(value)) entries.push(...value);
    else if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (keys.length === 1 && Array.isArray(obj.dispatches)) entries.push(...obj.dispatches);
      else if (keys.length && keys.every(k => FLAT_ACTION_KEYS.has(k))) {
        for (const k of keys) {
          const items = Array.isArray(obj[k]) ? obj[k] : [obj[k]];
          if (!items.length) throw new Error("空派单列表");
          for (const item of items) entries.push({[k]:item});
        }
      } else if (values.length === 1) return;
      else throw new Error("多卡片仅支持派单与同步");
    } else if (values.length === 1) return;
    else throw new Error("无效派单");
    if (!entries.length || entries.length > 8) throw new Error("每轮支持 1–8 张派单卡");
  }
  return entries.map(item => {
    const action = MyAiActionSchema.parse(normalizeActionPayload(item));
    if (Object.keys(action).length !== 1 || !(action.ask_peer || action.handoff_to_main))
      throw new Error("每张卡片只能有一个派单或同步动作");
    return action;
  });
}

function stripFenceSpan(reply: string, start: number, end: number): string {
  const before = reply.slice(0, start).trimEnd();
  const after = reply.slice(end).trimStart();
  if (!before) return after;
  if (!after) return before;
  return `${before}\n\n${after}`;
}

function decodeActionBlocks(
  reply: string,
  spanStart: number,
  spanEnd: number,
  payload: string,
  preceding: readonly { start: number; end: number; body: string }[],
): ParsedReply {
  let start = spanStart;
  const values = [JSON.parse(payload)];
  // Non-transfer cards retain last-fence semantics. A legacy combined
  // object keeps autonomous handoff behavior outside standard mode.
  const single = normalizeActionPayload(values[0]) as Record<string, unknown> | null;
  const legacyPair = single?.ask_peer && single.handoff_to_main &&
    !Array.isArray(single.ask_peer) && !Array.isArray(single.handoff_to_main);
  const transfer = Array.isArray(single) || (single && Object.keys(single).some(k=>FLAT_ACTION_KEYS.has(k) || k==="dispatches"));
  if (transfer) for (let i = preceding.length - 1; i >= 0; i--) {
    const prev = preceding[i]!;
    if (reply.slice(prev.end,start).trim()) break;
    if (values.length >= 8) throw new Error("每轮最多 8 张派单卡");
    values.unshift(JSON.parse(prev.body));
    start = prev.start;
  }
  const batch = legacyPair && values.length===1 ? undefined : dispatchBatch(values);
  if (batch) return batch.length > 1
    ? {text:stripFenceSpan(reply,start,spanEnd),dispatches:batch}
    : {text:stripFenceSpan(reply,start,spanEnd),action:batch[0]};
  const value = normalizeActionPayload(values[0]) as Record<string, unknown> & { question?: Record<string, unknown>; choices?: unknown };
  const parsed = MyAiActionSchema.safeParse(value);
  if (!parsed.success) {
    // Some engines add a free-form topic even to human-only questions.
    // Recover only a standalone choice card. Never infer an auto-answer category.
    if (typeof value?.question?.topic !== "string" || !Array.isArray(value.choices)
        || Object.keys(value).some(k => k !== "question" && k !== "choices")
        || !parsed.error.issues.every(e => e.path.join(".") === "question.topic")) throw parsed.error;
    delete value.question.topic;
    if (value.question.mode === "suggestion") value.question.mode = "required";
  }
  const action = parsed.success ? parsed.data : MyAiActionSchema.parse(value);
  return { text: stripFenceSpan(reply, spanStart, spanEnd), action };
}

export function parseActions(reply: string, draft = false): ParsedReply {
  const preceding: {start:number;end:number;body:string}[] = [];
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
    if (fence.action && !trailing) preceding.push({start:fence.start,end,body:bodyText});
    if ((fence.action || inlineActionHeader) && trailing) {
      const payload = inlineActionHeader ? bodyText.replace(/^\s*myai-action\r?\n/, "") : bodyText;
      try {
        return decodeActionBlocks(reply, fence.start, end, payload, preceding);
      } catch (error) {
        try {
          const fallback = parseFallbackAction(payload);
          if (fallback) return { text: reply.slice(0, fence.start).trimEnd(), action: fallback };
        } catch { /* fall through */ }
        return { text: draft ? reply.slice(0,fence.start).trimEnd() : reply, error: String(error) };
      }
    }
    fence = undefined;
  }
  if (fence?.action) return { text: reply, error: "myai-action 缺少结束标记" };
  // Recover a valid explicit ```myai-action fence when the model appended closing prose after it.
  // Invalid or non-JSON blocks in the middle of a reply remain untouched.
  for (let i = preceding.length - 1; i >= 0; i--) {
    const candidate = preceding[i]!;
    try {
      return decodeActionBlocks(reply, candidate.start, candidate.end, candidate.body, preceding.slice(0, i));
    } catch {
      // Keep scanning earlier fences or fall back to raw prose.
    }
  }
  return { text: reply };
}
