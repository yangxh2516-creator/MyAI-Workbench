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

export function buildCrossRoomNotesWithMeta(
  messages: readonly Message[],
  direction: "solo_to_main" | "main_to_solo",
  budget = CROSS_ROOM_CHAR_BUDGET,
  selectedIds?: readonly number[],
  senderLabels?: ReadonlyMap<string, string>,
): CrossRoomNotesResult {
  if (!messages.length || budget <= 0) return { text: "", loadedIds: [] };
  const seqById = new Map<number, number>();
  messages.forEach((m, idx) => seqById.set(m.id, idx + 1));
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
      const entry = `[圆桌 #${seqById.get(m.id) ?? m.id} · ${senderName(m)}] ${m.content_md}`;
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
    const anchorEntry = `[${senderName(anchoredConclusion)} #${seqById.get(anchoredConclusion.id) ?? anchoredConclusion.id}] ${anchoredConclusion.content_md}`;
    const pinned = anchorEntry.length > budget ? anchorEntry.slice(0, budget) + "…" : anchorEntry;
    let remaining = budget - pinned.length;
    const tailParts: string[] = [];
    const tailIds: number[] = [];
    for (let i = eligible.length - 1; i >= 1; i--) {
      const m = eligible[i]!;
      if (m.id === anchoredConclusion.id) continue;
      const entry = `[${senderName(m)} #${seqById.get(m.id) ?? m.id}] ${m.content_md}`;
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
    const entry = `[${senderName(m)} #${seqById.get(m.id) ?? m.id}] ${m.content_md}`;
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

export function buildContext(messages: readonly Message[], agent: AgentId, cursor: number,
  rebuild: boolean, trigger: number | null, deliveries:ReadonlyMap<number,string> = new Map(),
  budget = CONTEXT_CHAR_BUDGET, senderLabels?: ReadonlyMap<string, string>) {
  const seqById = new Map<number, number>();
  messages.forEach((m, idx) => seqById.set(m.id, idx + 1));
  const num = (id: number) => seqById.get(id) ?? id;
  const senderName = (m: Message) =>
    m.sender_kind === "agent" ? (senderLabels?.get(m.sender_id) || m.sender_id) : m.sender_id;
  const line = (m:Message, max = Infinity) => {
    const body = "[" + senderName(m) + " #" + num(m.id) + "] " + m.content_md;
    const note = m.sender_kind === "agent" ? deliveries.get(m.id) : undefined;
    if (!note || note.length+1 >= max) return body.slice(0,max);
    return body.slice(0,max-note.length-1) + "\n" + note;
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
  const scanned = rebuild ? scoped : messages.filter(m => m.id > cursor);
  const upto = scanned.at(-1)?.id ?? null;
  const selected = scanned.filter(m =>
    (m.sender_kind !== "system" || (rebuild && isCompactCheckpoint(m))) && (rebuild || m.sender_id !== agent));
  function manifest(ids: number[], body: string) {
    const seqs = ids.map(num);
    const range = seqs.length ? "#" + seqs[0] + "..#" + seqs.at(-1) : "无";
    const inputRange = "[上下文清单：本轮包含房间消息 " + range + "，共 " + ids.length +
      " 条，省略 " + (selected.length - ids.length) + " 条]";
    return { prompt: [inputRange, body].filter(Boolean).join("\n"), upto, inputRange };
  }
  if (!rebuild) {
    const parts: string[] = [];
    let size = 0;
    for (let i = selected.length - 1; i >= 0; i--) {
      const entry = line(selected[i]);
      const marker = i ? "（中间省略 " + i + " 条较早消息）\n" : "";
      const available = budget - size - marker.length - (parts.length ? 1 : 0);
      if (entry.length > available && parts.length) break;
      parts.push(line(selected[i],available));
      size += parts.at(-1)!.length + (parts.length > 1 ? 1 : 0);
      if (entry.length > available) break;
    }
    // A mandatory task can be older than the tail (e.g. serial roundtable) or exceed the history budget.
    // Preserve it verbatim while spending the history allowance on the remaining messages.
    const task = trigger === null ? selected.at(-1) : selected.find(m => m.id === trigger);
    if (task) {
      const fromEnd = selected.length - 1 - selected.indexOf(task);
      const full = line(task);
      if (fromEnd >= parts.length) {
        const kept = selected.slice(selected.length - parts.length);
        return manifest([task.id,...kept.map(m => m.id)],[full,...parts.reverse()].join("\n"));
      }
      parts[fromEnd] = full;
    }
    const omitted = selected.length - parts.length;
    if (omitted) parts.push("（中间省略 " + omitted + " 条较早消息）");
    return manifest(selected.slice(omitted).map(m => m.id), parts.reverse().join("\n"));
  }

  // The triggering question can precede replies from earlier roundtable speakers.
  // Preserve it in full and budget all other messages newest-first.
  const current = trigger ?? selected.at(-1)?.id;
  const parts: { id: number; text: string }[] = [];
  let remaining = budget;
  for (let i = selected.length - 1; i >= 0; i--) {
    const message = selected[i];
    if (message.id === current) {
      parts.push({ id: message.id, text: line(message) });
    } else if (remaining > 0) {
      const text = line(message,remaining);
      parts.push({ id: message.id, text });
      remaining -= text.length + 1;
    }
  }
  parts.reverse();
  return manifest(parts.map(p => p.id), parts.map(p => p.text).join("\n"));
}
