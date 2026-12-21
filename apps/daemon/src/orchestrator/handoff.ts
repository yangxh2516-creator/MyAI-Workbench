import type { Message } from "@myai/shared/contracts";
import { isCompactCheckpoint } from "./context.ts";

export const AUTO_HANDOFF = "本地交接摘录";
const LIMIT = 8000;
const greeting = /^(?:各位|大家|你好|hi|hello|在吗|能看到吗|测试|收到|好的?|嗯|ok|thanks|谢谢|辛苦了|[，。！？!?,.\s])*$/i;
const goal = /最开始|初衷|(?<!项)目的|目标|我想要|我希望|需求是|\b(?:goal|objective|i want)\b/i;
const question = /[?？]|能不能|要不要|有没有|假如|为什么|怎么办|怎么做|是不是|吗(?:[，。\s]|$)/;
const commit = /(?<![\w-])(?=[a-f\d]{0,39}\d)(?=[a-f\d]{0,39}[a-f])[a-f\d]{7,40}(?![\w-])/i;
const constraint = /禁止|不要|不允许|不能|不急|不着急|必须|务必|红线|同意|确认|拍板|改为|决定|取消|放弃|只改|优先|暂缓|暂不|先别|保留|偏好|否决|\b(?:must|never|avoid|instead|prefer|approved|reject|do not|don't)\b/i;
const outcome = /已(?:经|提交|完成|实现|修复|合并|验证|通过)|测试通过|验证通过|提交号?|\b[0-9a-f]{7,40}\b|\b(?:completed|fixed|committed|passed|merged)\b/i;
const pending = /下一步|接下来|未完成|尚未|剩余|待确认|待办|阻塞|待拍板|失败|原因|风险|\b(?:pending|blocked|remaining|next step|todo|failed)\b/i;

function clip(s: string, limit: number) {
  if (s.length <= limit) return s;
  const left = Math.floor((limit - 3) * 0.55);
  return s.slice(0, left).replace(/[\uD800-\uDBFF]$/, "") + " … " +
    s.slice(left + 3 - limit).replace(/^[\uDC00-\uDFFF]/, "");
}

export function isManualCheckpoint(m:Message) {
  if(!isCompactCheckpoint(m)) return false;
  const header=m.content_md.split(/\r?\n/,1)[0]!;
  return !header.includes(AUTO_HANDOFF) && !header.includes("完整记录保留在上方可随时回看");
}

function excerpt(s: string) {
  return s.replace(/`{3}[^\n]*\n[\s\S]*?(?:`{3,}|$)/g, " [代码块略] ")
    .replace(/!\[[^\]\n]*\]\([^)]*\)|\[图片附件 [^\]\n]*\]|data:[^\s,]+;base64,[\w+/=]+/gi, "[附件略]")
    .replace(/\s+/g, " ").trim();
}

// Re-select from source messages, never from concatenated automatic summaries.
// An edited checkpoint is a boundary: do not bring back anything the user removed.
export function draftHandoff(all: readonly (Message & {displayNumber:number})[]) {
  let start = 0, manual = "";
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i]!;
    if (!isManualCheckpoint(m)) continue;
    const [, ...body] = m.content_md.split(/\r?\n/);
    start = i + 1;
    manual = body.join("\n").trim();
    break;
  }
  const entries = all.slice(start).flatMap(m => {
    if (m.sender_kind === "system") return [];
    const text = excerpt(m.content_md);
    if (!text || (text.length < 100 && greeting.test(text.replace(/@[\w.-]+/g, "")))) return [];
    return [{ n:m.displayNumber, m, text }];
  });
  type Entry = (typeof entries)[number];
  const human = entries.filter(e => e.m.sender_kind === "human");
  const agents = entries.filter(e => e.m.sender_kind === "agent");
  const sections: string[] = [];
  const used = new Set<number>();
  // Reserve the newest request before allocating space to earlier human edits.
  let remaining = LIMIT;
  function section(title: string, rows: Entry[], budget: number, perRow: number, signal?: RegExp) {
    const heading = "【" + title + "】\n";
    budget = Math.min(budget, remaining - heading.length);
    const lines: string[] = [];
    for (const { n, m, text } of rows) {
      if (used.has(n)) continue;
      const match = m.sender_kind === "agent" && signal !== pending
        ? commit.exec(text) ?? signal?.exec(text)
        : signal?.exec(text);
      if (signal && !match) continue;
      const label = "- [" + m.sender_id + " #" + n + "] ";
      const size = Math.min(perRow, budget - label.length - 1);
      if (size < 60) break;
      // Keep the matching clause even when it is buried in a long progress report.
      const lead = match ? Math.max(0, Math.floor((size - 3) * 0.55) - match[0].length - 2) : 0;
      if (match && size < match[0].length + 8) continue;
      const pos = match && text.length > size ? Math.max(0, match.index - Math.min(lead, Math.floor(size / 4))) : 0;
      const body = pos ? "…" + text.slice(pos).replace(/^[\uDC00-\uDFFF]/, "") : text;
      const line = label + clip(body, size);
      lines.push(line);
      budget -= line.length + 1;
      used.add(n);
    }
    if (lines.length) {
      const part = heading + lines.reverse().join("\n");
      sections.push(part);
      remaining -= part.length + 1;
    }
  }
  section("最近的人类消息", human.slice(-2).reverse(), 880, 540);
  if (manual) {
    const allowance = remaining - 800;
    const part = (manual.length > allowance ? "【上次确认的交接（节选）】" : "【上次确认的交接】") + "\n" + clip(manual, allowance);
    sections.push(part);
    remaining -= part.length + 1;
  }
  section("最近回复", agents.slice(-2).reverse(), manual ? 810 : 1150, manual ? 440 : 620);
  section("早期需求", human.filter(e => e.text.length >= 8).slice(0, 1), 320, 290);
  section("目标线索", [...human].reverse().filter(e => goal.test(e.text)).slice(0, 2), 400, 260, goal);
  section("限制与偏好线索", [...human].reverse().filter(e => !question.test(e.text) && constraint.test(e.text)).slice(0, 5), 680, 260, constraint);
  section("进展与验证线索", [...agents].reverse(), manual ? 460 : 840, 270, outcome);
  section("待办与风险线索", [...agents].reverse(), manual ? 420 : 720, 240, pending);
  section("其他近期消息", [...human].reverse(), manual ? 300 : 480, 210);
  if (!sections.length) return "没有可摘录的实质内容，请参考本房间原文。";
  return sections.join("\n");
}
