import type { Message } from "@myai/shared/contracts";
import type { AgentId } from "../drivers/types.ts";

export function deliveryNote(files:string, summary:string) {
  const paths:string[] = JSON.parse(files);
  if (!paths.length) return null;
  const inline = (s:string) => s.replace(/[\x00-\x1f\x7f]/g," ").slice(0,160);
  const more = paths.length > 5 ? " … (+" + (paths.length-5) + ")" : "";
  return "[已改动文件：" + paths.slice(0,5).map(inline).join(", ") + more + " | " + inline(summary) + "]";
}

export const CONTEXT_CHAR_BUDGET = 96000;
export const CROSS_ROOM_CHAR_BUDGET = 5000;
export const COMPACT_CHECKPOINT_PREFIX = "[上下文压缩检查点]";
export const SOLO_CONCLUSION_PREFIX = "[阶段结论卡]";

export function isCompactCheckpoint(m: Pick<Message, "sender_kind" | "content_md">): boolean {
  return m.sender_kind === "system" && m.content_md.startsWith(COMPACT_CHECKPOINT_PREFIX);
}

export function isSoloConclusion(m: Pick<Message, "sender_kind" | "content_md">): boolean {
  if (m.sender_kind !== "agent" && m.sender_kind !== "system") return false;
  const firstLine = m.content_md.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine.startsWith(SOLO_CONCLUSION_PREFIX);
}

export interface CrossRoomNotesResult {
  text: string;
  loadedIds: number[];
}

// Number the complete transcript before selecting inputs, trimming history or masking facts.
export function transcriptNumbers(messages: Iterable<{id:number; sender_kind:string}>) {
  const numbers = new Map<number, number>();
  for (const m of messages) if (m.sender_kind !== "system") numbers.set(m.id, numbers.size + 1);
  return numbers;
}

function numberedAuthor(name: string, number?: number) {
  return number == null ? name : name + " #" + number;
}

export function buildCrossRoomNotesWithMeta(
  messages: readonly Message[],
  direction: "solo_to_main" | "main_to_solo",
  budget = CROSS_ROOM_CHAR_BUDGET,
  selectedIds?: readonly number[],
  senderLabels?: ReadonlyMap<string, string>,
  seqById: ReadonlyMap<number, number> = transcriptNumbers(messages),
): CrossRoomNotesResult {
  if (!messages.length || budget <= 0) return { text: "", loadedIds: [] };
  const senderName = (m: Pick<Message, "sender_kind" | "sender_id">) =>
    m.sender_kind === "agent" ? (senderLabels?.get(m.sender_id) || m.sender_id) : m.sender_id;

  if (selectedIds && selectedIds.length > 0) {
    const wanted = new Set(selectedIds);
    const chosen = messages.filter(
      (m) =>
        wanted.has(m.id) &&
        (m.sender_kind !== "system" || isCompactCheckpoint(m)) &&
        m.content_md.trim().length > 0 &&
        !m.content_md.startsWith("[已隐藏"),
    );
    if (!chosen.length) return { text: "", loadedIds: [] };
    const effectiveBudget = Math.max(budget, CONTEXT_CHAR_BUDGET);
    const parts: string[] = [];
    const loadedIds: number[] = [];
    let used = 0;
    for (const m of chosen) {
      const entry = `[${numberedAuthor("圆桌",seqById.get(m.id))} · ${senderName(m)}] ${m.content_md}`;
      const avail = effectiveBudget - used - (parts.length ? 1 : 0);
      if (avail <= 0) break;
      const clipped = entry.length > avail ? entry.slice(0, avail) + "…" : entry;
      parts.push(clipped);
      loadedIds.push(m.id);
      used += clipped.length + (parts.length > 1 ? 1 : 0);
      if (entry.length > avail) break;
    }
    if (!parts.length) return { text: "", loadedIds: [] };
    const omitted = chosen.length - parts.length;
    const header =
      omitted > 0
        ? `[用户手动补充的公共圆桌消息（共选中 ${chosen.length} 条，本轮载入 ${parts.length} 条，超出预算省略 ${omitted} 条；若与共享小黑板已生效决定冲突，以小黑板为准）]`
        : `[用户手动补充的公共圆桌消息（共 ${parts.length} 条；若与共享小黑板已生效决定冲突，以小黑板为准）]`;
    return { text: [header, ...parts, "[/用户手动补充的公共圆桌消息]"].join("\n"), loadedIds };
  }

  let scoped = messages;
  let anchoredConclusion: Message | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (direction === "solo_to_main" && isSoloConclusion(m)) {
      scoped = messages.slice(i);
      anchoredConclusion = m;
      break;
    }
    if (isCompactCheckpoint(m)) {
      scoped = messages.slice(i);
      break;
    }
  }
  const eligible = scoped.filter(
    (m) =>
      (m.sender_kind !== "system" || isCompactCheckpoint(m) || isSoloConclusion(m)) &&
      m.content_md.trim().length > 0 &&
      !m.content_md.startsWith("[已隐藏"),
  );
  if (!eligible.length) return { text: "", loadedIds: [] };
  if (direction === "solo_to_main" && anchoredConclusion) {
    const anchorEntry = `[${numberedAuthor(senderName(anchoredConclusion),seqById.get(anchoredConclusion.id))}] ${anchoredConclusion.content_md}`;
    const pinned = anchorEntry.length > budget ? anchorEntry.slice(0, budget) + "…" : anchorEntry;
    let remaining = budget - pinned.length;
    const tailParts: string[] = [];
    const tailIds: number[] = [];
    for (let i = eligible.length - 1; i >= 1; i--) {
      const m = eligible[i]!;
      if (m.id === anchoredConclusion.id) continue;
      const entry = `[${numberedAuthor(senderName(m),seqById.get(m.id))}] ${m.content_md}`;
      const available = remaining - 1;
      if (available <= 0) break;
      if (entry.length > available && tailParts.length) break;
      const clipped = entry.length > available ? entry.slice(0, available) + "…" : entry;
      tailParts.push(clipped);
      tailIds.push(m.id);
      remaining -= clipped.length + 1;
      if (entry.length > available) break;
    }
    tailParts.reverse();
    tailIds.reverse();
    return {
      text: [
        "[本人单间阶段结论与后续笔记（仅你自己可见，其他引擎不可见；已优先载入最近一次阶段结论卡，过滤更早试错过程）]",
        pinned,
        ...tailParts,
        "[/本人单间阶段结论与后续笔记]",
      ].join("\n"),
      loadedIds: [anchoredConclusion.id, ...tailIds],
    };
  }
  const parts: string[] = [];
  const loadedIds: number[] = [];
  let used = 0;
  for (let i = eligible.length - 1; i >= 0; i--) {
    const m = eligible[i]!;
    const entry = `[${numberedAuthor(senderName(m),seqById.get(m.id))}] ${m.content_md}`;
    const available = budget - used - (parts.length ? 1 : 0);
    if (available <= 0) break;
    if (entry.length > available && parts.length) break;
    const clipped = entry.length > available ? entry.slice(0, available) + "…" : entry;
    parts.push(clipped);
    loadedIds.push(m.id);
    used += clipped.length + (parts.length > 1 ? 1 : 0);
    if (entry.length > available) break;
  }
  if (!parts.length) return { text: "", loadedIds: [] };
  parts.reverse();
  loadedIds.reverse();
  if (direction === "solo_to_main") {
    return {
      text: [
        "[本人单间近期笔记（仅你自己可见，其他引擎不可见；完整历史仍在你的单间，仅供参考）]",
        ...parts,
        "[/本人单间近期笔记]",
      ].join("\n"),
      loadedIds,
    };
  }
  return {
    text: [
      "[公共圆桌近期讨论摘要（未确认写入黑板，仅供参考；若与共享小黑板已生效决定冲突，以小黑板为准）]",
      ...parts,
      "[/公共圆桌近期讨论摘要]",
    ].join("\n"),
    loadedIds,
  };
}

export function buildCrossRoomNotes(
  messages: readonly Message[],
  direction: "solo_to_main" | "main_to_solo",
  budget = CROSS_ROOM_CHAR_BUDGET,
  selectedIds?: readonly number[],
  senderLabels?: ReadonlyMap<string, string>,
): string {
  return buildCrossRoomNotesWithMeta(messages, direction, budget, selectedIds, senderLabels).text;
}

export interface QueuedInputs {
  deferred: ReadonlySet<number>;
  candidates: ReadonlyMap<number,string>;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function sliceByUtf8Bytes(text: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes)) return text;
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return text.slice(0, lo);
}

const MANIFEST_HEADER_RESERVE_BYTES = 192;

export function buildContext(messages: readonly Message[], agent: AgentId, cursor: number,
  rebuild: boolean, trigger: number | null, deliveries:ReadonlyMap<number,string> = new Map(),
  budget = CONTEXT_CHAR_BUDGET, senderLabels?: ReadonlyMap<string, string>, queue?:QueuedInputs,
  seqById: ReadonlyMap<number, number> = transcriptNumbers(messages), maxBytes?: number) {
  const byteBudget = maxBytes !== undefined && Number.isFinite(maxBytes)
    ? Math.max(0, maxBytes - MANIFEST_HEADER_RESERVE_BYTES)
    : Infinity;
  const clip = (text: string, maxChars: number, maxUtf8Bytes: number) => {
    const byChars = Number.isFinite(maxChars) ? text.slice(0, Math.max(0, maxChars)) : text;
    return sliceByUtf8Bytes(byChars, maxUtf8Bytes);
  };
  const senderName = (m: Message) =>
    m.sender_kind === "agent" ? (senderLabels?.get(m.sender_id) || m.sender_id) : m.sender_id;
  const line = (m:Message, max = Infinity, maxUtf8Bytes = Infinity) => {
    const question=m.decision_card?.question;
    const body = "[" + numberedAuthor(senderName(m),seqById.get(m.id)) + "] " + m.content_md +
      (question && question!==m.content_md ? "\n[询问] "+question : "");
    const note = m.sender_kind === "agent" ? deliveries.get(m.id) : undefined;
    const noteBytes = note ? utf8Bytes(note) : 0;
    if (!note || note.length+1 >= max || noteBytes+1 >= maxUtf8Bytes) return clip(body, max, maxUtf8Bytes);
    return clip(body, max-note.length-1, maxUtf8Bytes-noteBytes-1) + "\n" + note;
  };
  let scoped = messages;
  if (rebuild) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isCompactCheckpoint(messages[i]!)) {
        scoped = messages.slice(i);
        break;
      }
    }
  }
  // Preserve original room numbering. Later queued requests are reserved for
  // their own turns unless their entire body fits in this turn. A cursor can
  // have crossed a still-pending request (e.g. after a reply by another agent).
  const scanned = (rebuild ? scoped : messages.filter(m => m.id > cursor || (queue && m.id===trigger)))
    .filter(m=>!queue?.deferred.has(m.id));
  const upto = scanned.at(-1)?.id ?? null;
  const selected = scanned.filter(m =>
    (m.sender_kind !== "system" || m.intent==="decision" || (rebuild && isCompactCheckpoint(m))) && (rebuild || m.sender_id !== agent) &&
    // The resumed thread already has these inputs. Do not advance its cursor
    // past intervening messages or hide them from other agents / rebuilds.
    (rebuild || m.id === trigger || m.steering?.agent_id !== agent));
  function manifest(ids: number[], body: string) {
    const omitted=selected.length-ids.length;
    let through=upto;
    if (queue?.candidates.size && trigger!==null && ids.includes(trigger)) {
      const extra:number[]=[];
      const byId = new Map(messages.map(m => [m.id,m]));
      const hint="\n[本轮合并了同一人连续发来的请求，请结合上下文逐项回应，最新更正优先。]";
      const hintBytes = utf8Bytes(hint);
      let bodyBytes = Number.isFinite(byteBudget) ? utf8Bytes(body) : 0;
      for (const id of queue.candidates.keys()) {
        const m=byId.get(id);
        if (!m || m.id!==id) break;
        const entry=line(m);
        const entryBytes = Number.isFinite(byteBudget) ? utf8Bytes(entry) : 0;
        if (body.length+entry.length+1+hint.length>budget) break;
        if (bodyBytes+entryBytes+1+hintBytes>byteBudget) break;
        body+="\n"+entry;
        bodyBytes += entryBytes + 1;
        extra.push(id);
        through=Math.max(through??0,id);
      }
      if (extra.length) {
        body+=hint;
        ids=[...ids,...extra].sort((a,b)=>a-b);
      }
    }
    const seqs = ids.flatMap(id => seqById.get(id) ?? []);
    const range = seqs.length ? "#" + seqs[0] + "..#" + seqs.at(-1) : "无";
    const inputRange = "[上下文清单：本轮包含房间消息 " + range + "，共 " + ids.length +
      " 条，省略 " + omitted + " 条，按界面编号，系统提示不占号" +
      (ids.length > seqs.length ? "，含 " + (ids.length-seqs.length) + " 条系统提示" : "") + "]";
    return { prompt: [inputRange, body].filter(Boolean).join("\n"), upto:through, inputRange, ids };
  }
  if (!rebuild) {
    const task = trigger === null ? selected.at(-1) : selected.find(m => m.id === trigger);
    const taskIdx = task ? selected.indexOf(task) : -1;
    const taskFull = task ? line(task) : undefined;
    const taskFullBytes = taskFull && Number.isFinite(byteBudget) ? utf8Bytes(taskFull) : 0;
    const parts: string[] = [];
    let size = 0;
    let byteSize = 0;
    for (let i = selected.length - 1; i >= 0; i--) {
      const m = selected[i];
      const isTask = m === task;
      const entry = isTask ? taskFull! : line(m);
      const entryBytes = Number.isFinite(byteBudget) ? (isTask ? taskFullBytes : utf8Bytes(entry)) : 0;
      const marker = i ? "（中间省略 " + i + " 条较早消息）\n" : "";
      const markerBytes = Number.isFinite(byteBudget) ? utf8Bytes(marker) : 0;
      const sep = parts.length ? 1 : 0;
      const reservedTaskBytes = Number.isFinite(byteBudget) && taskIdx !== -1 && i > taskIdx ? taskFullBytes + 1 : 0;
      const available = budget - size - marker.length - sep;
      const availableBytes = byteBudget - byteSize - markerBytes - sep - reservedTaskBytes;
      if (isTask) {
        parts.push(entry);
        size += entry.length + (parts.length > 1 ? 1 : 0);
        byteSize += entryBytes + (parts.length > 1 ? 1 : 0);
        if (entry.length > available || entryBytes > availableBytes) break;
        continue;
      }
      const exceeds = entry.length > available || entryBytes > availableBytes;
      if (exceeds && parts.length) break;
      const clipped = exceeds ? line(m, available, availableBytes) : entry;
      parts.push(clipped);
      size += clipped.length + (parts.length > 1 ? 1 : 0);
      byteSize += (Number.isFinite(byteBudget) ? utf8Bytes(clipped) : 0) + (parts.length > 1 ? 1 : 0);
      if (exceeds) break;
    }
    // A mandatory task can be older than the tail (e.g. serial roundtable) or exceed the history budget.
    // Preserve it verbatim while spending the history allowance on the remaining messages.
    if (task && taskFull !== undefined) {
      const fromEnd = selected.length - 1 - taskIdx;
      if (fromEnd >= parts.length) {
        const kept = selected.slice(selected.length - parts.length);
        return manifest([task.id,...kept.map(m => m.id)],[taskFull,...parts.reverse()].join("\n"));
      }
      parts[fromEnd] = taskFull;
    }
    const omitted = selected.length - parts.length;
    if (omitted) parts.push("（中间省略 " + omitted + " 条较早消息）");
    return manifest(selected.slice(omitted).map(m => m.id), parts.reverse().join("\n"));
  }

  // The triggering question can precede replies from earlier roundtable speakers.
  // Preserve it in full. Reserve room for the visible checkpoint before
  // filling the remainder newest-first, even after a long gap between runs.
  const current = trigger ?? selected.at(-1)?.id;
  const currentMsg = current !== undefined ? selected.find(m => m.id === current) : undefined;
  const currentFull = currentMsg ? line(currentMsg) : undefined;
  const parts: { id: number; text: string }[] = [];
  let remaining = budget;
  let remainingBytes = Number.isFinite(byteBudget)
    ? Math.max(0, byteBudget - (currentFull ? utf8Bytes(currentFull) + 1 : 0))
    : Infinity;
  const first = selected[0];
  const pinned = first && first.id !== current && isCompactCheckpoint(first) && budget > 0 && remainingBytes > 0
    ? { id: first.id, text: line(first, budget, remainingBytes) } : undefined;
  if (pinned) {
    remaining -= pinned.text.length + 1;
    if (Number.isFinite(remainingBytes)) remainingBytes -= utf8Bytes(pinned.text) + 1;
  }
  for (let i = selected.length - 1; i >= 0; i--) {
    const message = selected[i];
    if (message.id === pinned?.id) continue;
    if (message.id === current) {
      parts.push({ id: message.id, text: currentFull ?? line(message) });
    } else if (remaining > 0 && remainingBytes > 0) {
      const text = line(message, remaining, remainingBytes);
      if (!text) break;
      parts.push({ id: message.id, text });
      remaining -= text.length + 1;
      if (Number.isFinite(remainingBytes)) remainingBytes -= utf8Bytes(text) + 1;
    }
  }
  if (pinned) parts.push(pinned);
  parts.reverse();
  return manifest(parts.map(p => p.id), parts.map(p => p.text).join("\n"));
}
