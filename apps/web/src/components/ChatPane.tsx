import {BlindProofs} from "./Proofs.tsx";
import { DecisionPanel } from "./DecisionPanel.tsx";
import { effortLabel } from "./RoomEngineSettings.tsx";
import { api, type RunSnapshot } from "../lib/api.ts";
import { parseChangedFiles } from "../lib/snapshotFiles.ts";
import { AgentAvatar, UserAvatar } from "./AgentAvatar.tsx";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { sourceNumbers } from "./CompactDialog.tsx";
import { AlertCircle, AlertTriangle, Check, CheckSquare, ChevronDown, ChevronRight, Copy, CornerUpLeft, Download, FileText, Loader2, Quote, Search, ShieldAlert, Sparkles, Square, StopCircle, X } from "lucide-react";
import { ReviewButton, ReviewCard } from "./DeliveryReview.tsx";
import type { ApiResponse, Message, Review, Run } from "@myai/shared/contracts";
import type { Dictionary } from "@myai/shared/i18n/zh-CN";
import "../styles/message-receipts.css";
import { messageReceipts, receiptLabels } from "../lib/messageReceipts.ts";
import { useLang, useT } from "../lib/i18n.tsx";
import type { AgentHealth, AgentId, AgentInfo, RoomId, WorkMode } from "../lib/api.ts";
import { agentColors, agentDisplayName, isAgentBlockedByFiles } from "../lib/agentTheme.ts";
import { canStopRunNow } from "../lib/composerRules.ts";
import { statusLabel } from "../lib/runLabels.ts";
import { MarkdownContent, type QuoteBlockActions } from "../lib/markdown.tsx";
import { ImageLightbox } from "./ImageLightbox.tsx";

interface Choice {
  id: string;
  label: string;
}

export interface RunNotice {
  id: string;
  work_id: string;
  run_id: string;
  room: RoomId;
  kind: "warning" | "error" | "permission_denied" | "usage_limit";
  text: string;
}

export interface RunActivityItem {
  kind: "tool_call" | "tool_result" | "reasoning";
  label: string;
  detail?: string;
}

const MAX_ATTACHMENT_CACHE = 64;
const attachmentCache = new Map<string, string>();
function cacheAttachment(key: string, dataUrl: string) {
  if (attachmentCache.has(key)) attachmentCache.delete(key);
  attachmentCache.set(key, dataUrl);
  while (attachmentCache.size > MAX_ATTACHMENT_CACHE) {
    const oldest = attachmentCache.keys().next().value;
    if (oldest !== undefined) attachmentCache.delete(oldest);
    else break;
  }
}
const ATTACHMENT_MD_RE = /!\[([^\]]*)\]\(myai-attachment:\/\/([a-f0-9-]{36}\.(?:png|jpg|webp|gif))\)/g;
const DOC_ATTACHMENT_RE = /\[附带文档：([^\]]+)（((?:共|来自)[^）]+)）\]\r?\n(`{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\3(?=\r?\n|$)/g;

function extractMessageAttachments(content: string): {
  text: string;
  items: { alt: string; id: string }[];
  docs: { name: string; meta: string; body: string }[];
} {
  const items: { alt: string; id: string }[] = [];
  const docs: { name: string; meta: string; body: string }[] = [];
  const text = content
    .replace(DOC_ATTACHMENT_RE, (_m, name: string, meta: string, _fence: string, body: string) => {
      docs.push({ name: name.trim(), meta: meta.trim(), body });
      return "";
    })
    .replace(ATTACHMENT_MD_RE, (_m, alt: string, id: string) => {
      items.push({ alt: alt || id, id });
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, items, docs };
}

function DocAttachmentCard({ name, meta, body }: { name: string; meta: string; body: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)]/90 text-[12px]">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-subtle)]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <span className="truncate font-medium text-[var(--text-primary)]">{name}</span>
          <span className="shrink-0 text-[11px] text-[var(--text-muted)]">· {meta}</span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--text-muted)]">
          <span>{open ? "收起" : "展开"}</span>
          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        </span>
      </button>
      {open && (
        <pre className="max-h-72 overflow-auto border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)]/60 p-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-primary)]">
          {body}
        </pre>
      )}
    </div>
  );
}

function AttachmentThumb({ workId, id, alt, large, onPreview }: { workId: string; id: string; alt: string; large: boolean; onPreview: (url: string, alt: string) => void }) {
  const key = `${workId}:${id}`;
  const [src, setSrc] = useState<string | null>(() => attachmentCache.get(key) ?? null);
  useEffect(() => {
    if (src) return;
    let active = true;
    api.getAttachment(workId, id)
      .then((res) => {
        cacheAttachment(key, res.data_url);
        if (active) setSrc(res.data_url);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [key, workId, id, src]);
  if (!src) {
    return (
      <span className="inline-flex h-16 w-20 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[10.5px] text-[var(--text-muted)]">
        {alt.slice(0, 12)}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onPreview(src, alt); }}
      title={alt}
      className="max-w-full cursor-pointer overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] transition hover:opacity-90"
    >
      <img src={src} alt={alt} className={large ? "max-h-64 max-w-full object-contain" : "h-20 max-w-[140px] object-cover"} />
    </button>
  );
}

interface ChatPaneProps {
  showAuditBadges?: boolean;
  workTitle?: string;
  workRootPath: string | null;
  room: RoomId;
  messages: readonly Message[];
  locateId?: string;
  onLocateMessage?: (id: number) => void;
  onPlanProposal?: (id:number)=>void;
  blindGroups?: ApiResponse<"listBlindGroups">;
  blindGroupsLoaded?: boolean;
  onEditProof?:(group:string,index:number,override?:string)=>Promise<void>;
  onBlindAction?: (group: string, run?: string, published?: boolean,cross?:boolean) => Promise<void>;
  allRuns?: readonly Run[];
  activeRuns: readonly Run[];
  failedRuns: readonly Run[];
  onRecoveryChecks?:()=>void;
  streamBuffers: ReadonlyMap<string, string>;
  runProgress?: ReadonlyMap<string, readonly string[]>;
  lastActivityAt?: ReadonlyMap<string,number>;
  connected?: boolean;
  runActivities?: ReadonlyMap<string, readonly RunActivityItem[]>;
  notices: readonly RunNotice[];
  agents: readonly AgentInfo[];
  memberAgents: readonly AgentInfo[];
  canQuoteToMain: boolean;
  isReadOnlyMain?: boolean;
  workMode?: WorkMode;
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  selectedQuoteIds: readonly number[];
  onToggleQuoteId: (id: number) => void;
  onClearQuoteIds: () => void;
  onChoose: (messageId: number, choiceId: string) => Promise<void>;
  onRestoreDecision?: (messageId:number)=>void;
  onReplyToChoiceCard?: (agentId: string, text: string) => Promise<void>;
  onStopRun: (runId: string) => Promise<void>;
  snapshots?: RunSnapshot[];
  onOpenDiff?: (id: string) => void;
  reviews?: Review[]; currentHead?:string|null; onRequestReview?:(m:Message)=>void; onReviewSaved?:(r:Review)=>void;
  onFork?: (id: number) => void;
  forking?: boolean;
  onRetract?: (id: number) => void;
  retracting?: boolean;
  onQuoteToMain: (sourceMsgIds: number[], targets: AgentId[], excerpt?: string) => Promise<boolean>;
  onForwardToSolo?: (msg: Message, target: AgentId, excerpt?: string) => Promise<void>;
  onSaveAsSkill?: (draft: { name: string; description: string; content_md: string }) => void;
  onOpenSoloRoom?: (room: RoomId) => void;
  onAvatarClick?: (agentId: string, rect: { left: number; top: number; bottom: number; right: number }) => void;
  onDismissNotice?: (noticeId: string) => void;
  onOpenGuide?: () => void;
}

function compactMsgRange(range: string | null): string | null {
  if (!range) return null;
  const match = range.match(/(#\d+)(?:\.\.(#\d+))?/);
  if (match && match[1] === match[2]) return match[1]!;
  return match ? match[0] : range.startsWith("[上下文清单") ? null : range;
}

const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const EN_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export function formatMessageTime(ts: number, lang: "zh-CN" | "en", now = new Date()): { label: string; full: string; iso: string } | null {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameYear = d.getFullYear() === now.getFullYear();
  const label = lang === "en"
    ? `${EN_WEEKDAYS[d.getDay()]}, ${EN_MONTHS[d.getMonth()]} ${d.getDate()}${sameYear ? "" : `, ${d.getFullYear()}`} ${hh}:${mm}`
    : `${sameYear ? "" : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 ${ZH_WEEKDAYS[d.getDay()]} ${hh}:${mm}`;
  const full = d.toLocaleString(lang === "en" ? "en-US" : "zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return { label, full, iso: d.toISOString() };
}

function parseChoices(raw: string | null): Choice[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Choice[]) : [];
  } catch {
    return [];
  }
}

function intentBadge(intent: Message["intent"], t: Dictionary): { label: string; cls: string } | null {
  switch (intent) {
    case "redline":
      return { label: t.redline, cls: "bg-[var(--status-err-bg)] text-[var(--status-err)] border-[var(--status-err-border)]" };
    case "proposal":
      return { label: t.proposal, cls: "bg-[var(--accent-soft)] text-[var(--accent-primary)] border-[#bfdbfe]" };
    case "red_team":
      return { label: t.redTeam, cls: "bg-[var(--status-warn-bg)] text-[var(--status-warn)] border-[var(--status-warn-border)]" };
    case "pushback":
      return { label: t.pushback, cls: "bg-[var(--status-warn-bg)] text-[var(--status-warn)] border-[var(--status-warn-border)]" };
    case "quote":
      return { label: t.quote, cls: "bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-hairline)]" };
    case "decision":
      return { label: t.decision, cls: "bg-[var(--status-ok-bg)] text-[var(--status-ok)] border-[#a7f3d0]" };
    case "handoff":
      return { label: t.handoffBadge, cls: "bg-[#eef2ff] text-[#4338ca] border-[#c7d2fe]" };
    default:
      return null;
  }
}

export function friendlyRunErrorHint(raw: string | null | undefined, lang: string): string | null {
  if (!raw) return null;
  if (/context_(?:length|window)_exceeded|maximum context length|exceeds? (?:the |this model's )?context window|prompt is too long|上下文(?:窗口|长度)?(?:超限|已满)/i.test(raw)) {
    return lang==="en"
      ? "The input exceeded the model’s context window. Shorten it or use /compact to review a handoff before retrying."
      : "本轮输入超过了模型的上下文限制。请缩短输入，或使用 /compact 核对交接稿后再试。";
  }
  if (
    /reasoning_extraction|content filtering policy|usage policy|safety classifier|blocked by.{0,32}policy|later messages can be flagged|flagged.{0,32}safety/i.test(
      raw,
    )
  ) {
    return lang === "en"
      ? "Blocked by the upstream model's safety classifier (often a false positive on blind/protocol context). Switch to another model or start a fresh work/session and retry."
      : "上游模型安全分类器误拦截了本轮请求（常见于新模型在盲答或协议上下文下的误报）。建议在设置中切换其他模型，或新建一个工作后重试。";
  }
  return null;
}

function noticeMeta(kind: RunNotice["kind"], t: Dictionary) {
  switch (kind) {
    case "permission_denied":
      return { label: t.permissionDenied, cls: "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]", Icon: ShieldAlert };
    case "usage_limit":
      return { label: t.usageLimit, cls: "border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] text-[var(--status-warn)]", Icon: AlertTriangle };
    case "error":
      return { label: t.errorLabel, cls: "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]", Icon: AlertCircle };
    default:
      return { label: t.warningLabel, cls: "border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] text-[var(--status-warn)]", Icon: AlertTriangle };
  }
}

type ParsedStep = { status: "done" | "doing" | "todo"; title: string };

function extractStepLines(raw: string): { steps: ParsedStep[]; text: string } {
  const lines = raw.split(/\r?\n/);
  const stepsByTitle = new Map<string, ParsedStep>();
  const order: string[] = [];
  const kept: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  for (const line of lines) {
    if (fence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.len) {
        fence = null;
      }
      kept.push(line);
      continue;
    }
    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? "";
      const ch = marker[0] as "`" | "~";
      if (ch === "~" || !info.includes("`")) {
        fence = { char: ch, len: marker.length };
        kept.push(line);
        continue;
      }
    }
    // Skip indented code blocks (4+ leading spaces or leading tab)
    if (!/^(?: {4}|\t)/.test(line)) {
      const m = /^ {0,3}\[STEP\s+(done|doing|todo)\]\s+(.+?)\s*$/i.exec(line);
      if (m) {
        const status = m[1]!.toLowerCase() as ParsedStep["status"];
        const title = m[2]!.trim();
        const key = title.toLowerCase();
        if (!stepsByTitle.has(key)) order.push(key);
        stepsByTitle.set(key, { status, title });
        continue;
      }
    }
    kept.push(line);
  }
  const steps = order.map((k) => stepsByTitle.get(k)!);
  const text = steps.length > 0 ? kept.join("\n").replace(/^\n+/, "") : raw;
  return { steps, text };
}

function StepChecklist({ steps, running = false }: { steps: readonly ParsedStep[]; running?: boolean }) {
  const [open, setOpen] = useState(running);
  const en = useLang() === "en";
  if (steps.length === 0) return null;
  const doneCount = steps.filter((s) => s.status === "done").length;
  const pending = steps.filter(s => s.status === "todo").length;
  const complete = doneCount === steps.length;
  // A stored reply ends the live stream, but it doesn't certify unfinished work.
  const heading = running
    ? (en ? "Step progress " : "步骤进度 ") + doneCount + "/" + steps.length
    : complete ? (en ? "Steps completed · " : "步骤已完成 · ") + doneCount
      : (en ? `Step recap · ${steps.length} steps` : `步骤回顾 · ${steps.length} 项`) +
        (pending ? (en ? ` · ${pending} to do` : ` · ${pending} 项待办`) : "");
  return (
    <div className="mb-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/65 px-3 py-2 text-[12px]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between gap-2 text-left font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        <span className="inline-flex items-center gap-1.5">
          <span className={`h-1.5 w-1.5 rounded-full ${complete ? "bg-[var(--status-ok)]" : running ? "dot-pulse bg-[var(--accent-primary)]" : "bg-[var(--text-muted)]"}`} />
          <span>{heading}</span>
        </span>
        <span className="text-[11px] text-[var(--text-muted)]">{open ? (en ? "Collapse" : "收起") : (en ? "Expand" : "展开")}</span>
      </button>
      {open && (
        <ul className="mt-1.5 space-y-1 border-t border-[var(--border-hairline)] pt-1.5">
          {steps.map((step, idx) => (
            <li key={`${step.title}-${idx}`} className="flex items-start gap-1.5 text-[12px]">
              <span
                className={`mt-0.5 shrink-0 font-mono text-[11px] ${
                  step.status === "done"
                    ? "text-[var(--status-ok)]"
                    : running && step.status === "doing"
                      ? "text-[var(--accent-primary)]"
                      : "text-[var(--text-muted)]"
                }`}
              >
                {step.status === "done" ? "✓" : step.status === "doing" ? (running ? "◐" : "•") : "○"}
              </span>
              <span className={step.status === "done" ? "text-[var(--text-secondary)]" : "text-[var(--text-primary)]"}>
                {step.title}
                {!running && step.status === "todo" && <span className="ml-2 text-[var(--text-muted)]">{en ? "To do" : "待办"}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const HISTORY_PAGE = 50;

// Only the elapsed label ticks. Queued and completed runs need no clock.
const RunElapsed = memo(function RunElapsed({ startedAt,updated,connected }: { startedAt:number; updated?:number; connected:boolean }) {
  const en=useLang()==="en";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const label = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  const idle=Math.max(0,Math.floor((now-(updated??startedAt))/1000));
  const since=idle<5 ? (en?"just now":"刚刚") : idle<60 ? idle+(en?"s ago":" 秒前") : Math.floor(idle/60)+(en?"m ago":" 分钟前");
  return <>
    <span data-run-elapsed className="font-mono text-[11px] tabular-nums opacity-80">· {label}</span>
    <span className="text-[11px] tabular-nums text-[var(--text-secondary)]" data-activity-age="">
      {!connected ? (en?"Reconnecting…":"连接中断，正在重连") :
        updated ? (en?"Last activity ":"最近活动 ")+since : (en?"Waiting for activity":"等待活动回执")}
    </span>
  </>;
});

function WorkProgress({entries,live=false,supplement=false}:{entries?:readonly string[];live?:boolean;supplement?:boolean}) {
  const en=useLang()==="en";
  if(!entries?.length) return null;
  return <details className="group mb-2 min-w-0 text-xs text-[var(--text-secondary)]" data-work-progress="" open={supplement || undefined}>
    <summary className="cursor-pointer py-1 hover:text-[var(--text-primary)]">
      {supplement ? (en?"Updates and interim replies":"本轮有补充 · 过程与途中答复") : (en?"Work progress":"工作过程")} · {entries.length}{en?"":" 条"}
      {live && <span className="ml-2 inline-block max-w-[24em] truncate align-bottom group-open:hidden">{entries.at(-1)}</span>}
    </summary>
    <ol className={supplement ? "interim-replies" : "mt-1 max-h-72 overflow-y-auto border-l border-[var(--border-hairline)] pl-3 leading-relaxed"}>
      {entries.map((line,i)=><li key={i} className="mb-2 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{line}</li>)}
    </ol>
  </details>;
}

// Isolate attachment, step and Markdown parsing from streaming updates.
const HistoryBody = memo(function HistoryBody({
  content, workId, isHuman, hasWorkRoot, hasChoices, handleRevealPath, setPreviewImage,
  msg, canSendQuoteToMain, quoteSoloTargets, onSendQuoteToMain, onForwardQuoteToSolo,
}: {
  content: string; workId: string; isHuman: boolean; hasWorkRoot: boolean; hasChoices: boolean;
  handleRevealPath: (path: string, workId: string) => void;
  setPreviewImage: (image: { url: string; alt: string }) => void;
  msg?: Message;
  canSendQuoteToMain?: boolean;
  quoteSoloTargets?: readonly { id: string; label: string }[];
  onSendQuoteToMain?: (msgId: number, excerpt: string) => Promise<boolean>;
  onForwardQuoteToSolo?: (msg: Message, target: AgentId, excerpt: string) => Promise<void>;
}) {
  const lang = useLang();
  const parsed = extractMessageAttachments(content);
  const stepParsed = !isHuman ? extractStepLines(parsed.text) : { steps: [], text: parsed.text };
  const quoteActions = useMemo<QuoteBlockActions | undefined>(() => {
    if (!msg) return undefined;
    const sendMain = canSendQuoteToMain && onSendQuoteToMain
      ? (raw: string) => onSendQuoteToMain(msg.id, raw)
      : undefined;
    const fwdSolo = onForwardQuoteToSolo && quoteSoloTargets?.length
      ? (raw: string, targetId: string) => { void onForwardQuoteToSolo(msg, targetId, raw); }
      : undefined;
    if (!sendMain && !fwdSolo) return undefined;
    return { onSendToMain: sendMain, soloTargets: quoteSoloTargets, onForwardToSolo: fwdSolo };
  }, [msg, canSendQuoteToMain, onSendQuoteToMain, onForwardQuoteToSolo, quoteSoloTargets]);
  const isEmptyAgentTurn =
    !isHuman &&
    stepParsed.steps.length === 0 &&
    !stepParsed.text.trim() &&
    parsed.docs.length === 0 &&
    parsed.items.length === 0 &&
    !hasChoices;
  return (
    <>
      {stepParsed.steps.length > 0 && <StepChecklist steps={stepParsed.steps} />}
      {stepParsed.text && (
        <MarkdownContent
          text={stepParsed.text}
          hasWorkRoot={hasWorkRoot}
          onRevealPath={(rawPath) => handleRevealPath(rawPath, workId)}
          quoteActions={quoteActions}
        />
      )}
      {isEmptyAgentTurn && (
        <span className="text-[12.5px] italic text-[var(--text-muted)]">
          {lang === "en" ? "(No output in this turn)" : "（本轮未输出内容）"}
        </span>
      )}
      {parsed.docs.length > 0 && (
        <div className={`space-y-1.5 ${parsed.text ? "mt-2" : ""}`}>
          {parsed.docs.map((doc, idx) => (
            <DocAttachmentCard key={`${doc.name}-${idx}`} name={doc.name} meta={doc.meta} body={doc.body} />
          ))}
        </div>
      )}
      {parsed.items.length > 0 && (
        <div className={`flex flex-wrap gap-2 ${parsed.text || parsed.docs.length > 0 ? "mt-2" : ""}`}>
          {parsed.items.map((item) => (
            <AttachmentThumb
              key={item.id}
              workId={workId}
              id={item.id}
              alt={item.alt}
              large={!isHuman}
              onPreview={(url, alt) => setPreviewImage({ url, alt })}
            />
          ))}
        </div>
      )}
    </>
  );
});

export function ChatPane({
  showAuditBadges = true,
  workTitle,
  workRootPath,
  room,
  messages,
  locateId,
  onLocateMessage,
  onPlanProposal, allRuns = [], blindGroups = [], blindGroupsLoaded = true, onBlindAction,onEditProof,
  activeRuns,
  failedRuns,
  onRecoveryChecks,
  streamBuffers,
  runProgress,
  runActivities,
  lastActivityAt,
  connected=true,
  notices,
  agents,
  memberAgents,
  canQuoteToMain,
  isReadOnlyMain = false,
  workMode = "standard",
  healthMap,
  selectedQuoteIds,
  onToggleQuoteId,
  onClearQuoteIds,
  onChoose,
  onRestoreDecision,
  onReplyToChoiceCard,
  onStopRun,
  onQuoteToMain,
  onForwardToSolo,
  onSaveAsSkill,
  onOpenSoloRoom,
  onAvatarClick,
  onFork,
  snapshots,
  onOpenDiff, reviews=[], currentHead=null, onRequestReview, onReviewSaved,
  forking,
  onRetract,
  retracting,
  onDismissNotice,
  onOpenGuide,
}: ChatPaneProps) {
  const t = useT();
  const lang = useLang();
  const scrollPaneRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [previewImage, setPreviewImage] = useState<{ url: string; alt: string } | null>(null);
  const [revealError, setRevealError] = useState<string | null>(null);
  const handleRevealPath = useCallback((rawPath: string, workId?: string) => {
    void api.revealPath(rawPath, workId).catch((err) => {
      setRevealError(err instanceof Error ? err.message : "无法在文件夹中定位该路径");
      window.setTimeout(() => setRevealError(null), 2600);
    });
  }, []);
  const [selectMode, setSelectMode] = useState(false);
  const [quoteTargets, setQuoteTargets] = useState<AgentId[]>([]);
  const quoteTargetsTouchedRef = useRef(false);
  const [quoting, setQuoting] = useState(false);
  const [forwardMenuMsgId, setForwardMenuMsgId] = useState<number | null>(null);
  const [choosingId, setChoosingId] = useState<number | null>(null);
  const [choiceReplies, setChoiceReplies] = useState<Record<number, string>>({});
  const [replyingChoiceMsgId, setReplyingChoiceMsgId] = useState<number | null>(null);

  useEffect(() => {
    if (!canQuoteToMain || room === "main") {
      setSelectMode(false);
      quoteTargetsTouchedRef.current = false;
    } else if (selectedQuoteIds.length > 0) {
      setSelectMode(true);
    } else {
      quoteTargetsTouchedRef.current = false;
    }
  }, [room, canQuoteToMain, selectedQuoteIds.length]);

  useEffect(() => {
    setQuoteTargets((prev) => {
      const valid = prev.filter((id) => memberAgents.some((a) => a.agent_id === id) && !isAgentBlockedByFiles(id, workRootPath, healthMap));
      if (valid.length > 0 || quoteTargetsTouchedRef.current) return valid;
      return memberAgents
        .filter((a) => !isAgentBlockedByFiles(a.agent_id, workRootPath, healthMap))
        .slice(0, 2)
        .map((a) => a.agent_id);
    });
  }, [memberAgents, workRootPath, healthMap]);

  const following = useRef(true);
  const [unread, setUnread] = useState(false);
  const lastHumanMsgIdRef = useRef<number | null>(null);
  const firstMsgIdRef = useRef<number | null>(null);
  const prevMsgCountRef = useRef(0);
  const interimByRun=useMemo(()=>{
    const byRun=new Map<string,number>();
    for(const msg of messages) if(msg.run_id && msg.work_progress?.length) byRun.set(msg.run_id,msg.id);
    return byRun;
  },[messages]);
  const supplemented=useMemo(()=>new Set(messages.flatMap(m=>m.steering && m.steering.status!=="pending" ? [m.steering.run_id] : [])),[messages]);
  const receipts=useMemo(()=>messageReceipts(messages,allRuns),[messages,allRuns]);
  const roomActiveRuns = activeRuns.filter(run => run.room === room);
  const roomStream = roomActiveRuns
    .map(run => streamBuffers.get(run.id)?.length ?? 0).join(",");
  const roomNoticeCount = notices.filter(n => n.room === room).length;
  useLayoutEffect(() => {
    const firstId = messages.length > 0 ? messages[0]!.id : null;
    const isSameStream =
      prevMsgCountRef.current > 0 &&
      firstId !== null &&
      firstId === firstMsgIdRef.current;

    let latestHumanId: number | null = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.sender_kind === "human") {
        latestHumanId = m.id;
        break;
      }
    }
    const isNewHumanMessage =
      isSameStream &&
      latestHumanId !== null &&
      (lastHumanMsgIdRef.current === null || latestHumanId > lastHumanMsgIdRef.current);

    if (firstId !== null) firstMsgIdRef.current = firstId;
    prevMsgCountRef.current = messages.length;
    lastHumanMsgIdRef.current = latestHumanId;

    const snapBottom = () => {
      const pane = scrollPaneRef.current;
      if (pane) pane.scrollTop = pane.scrollHeight;
      else bottomRef.current?.scrollIntoView({ behavior: "instant", block: "end" });
    };

    if (!isSameStream) {
      if (messages.length > 0) {
        following.current = true;
        setUnread(false);
        snapBottom();
      }
      return;
    }

    if (isNewHumanMessage) {
      following.current = true;
      setUnread(false);
      snapBottom();
      return;
    }
    if (following.current) snapBottom();
    else setUnread(true);
  }, [messages, roomStream, roomNoticeCount, roomActiveRuns.length]);

  const toggleQuoteTarget = (id: AgentId) => {
    quoteTargetsTouchedRef.current = true;
    setQuoteTargets((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const submitQuote = async () => {
    if (selectedQuoteIds.length === 0 || quoting) return;
    setQuoting(true);
    try {
      const ordered = [...selectedQuoteIds].sort((a, b) => a - b);
      const ok = await onQuoteToMain(ordered, quoteTargets);
      if (ok) {
        setSelectMode(false);
        quoteTargetsTouchedRef.current = false;
        onClearQuoteIds();
      }
    } finally {
      setQuoting(false);
    }
  };

  const [dismissedFailedRunIds, setDismissedFailedRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [copiedMsgId, setCopiedMsgId] = useState<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const roomRuns = useMemo(() => {
    const rank = (status: Run["status"]) => (status === "running" ? 0 : status === "starting" ? 1 : 2);
    return activeRuns
      .filter((r) => r.room === room)
      .sort((a, b) => rank(a.status) - rank(b.status) || a.started_at - b.started_at);
  }, [activeRuns, room]);
  const numbered = useMemo(() => messages.filter(m => m.sender_kind !== "system"), [messages]);
  const triggerInfoById = useMemo(() => {
    const map = new Map<number, { localNo: number; snippet: string }>();
    let n = 0;
    for (const m of messages) {
      if (m.sender_kind === "system") continue;
      n += 1;
      const flat = m.content_md.replace(/!\[[^\]]*\]\([^)]*\)/g, "[图片]").replace(/\s+/g, " ").trim();
      const snippet = flat.length > 22 ? flat.slice(0, 21) + "…" : flat;
      map.set(m.id, { localNo: n, snippet });
    }
    return map;
  }, [messages]);
  const roomFailedRuns = failedRuns.filter((r) => r.room === room && !dismissedFailedRunIds.has(r.id));
  const locatingHistory = locateId?.startsWith("message-") || locateId?.startsWith("review-");
  const normalizedQuery = locatingHistory ? "" : searchQuery.trim().toLowerCase();
  // Keep full history for search, citations, stable numbering and export. Only trim the DOM.
  const [historyStart, setHistoryStart] = useState<number | null>(null);
  const collapseGap = useRef<number | null>(null);
  const anchor = useRef<{ node: Element; top: number } | null>(null);
  const latestStart = Math.max(0, messages.length - HISTORY_PAGE);
  const targetIndex = useMemo(() => {
    if (!locatingHistory) return -1;
    if (locateId?.startsWith("message-")) return messages.findIndex(m => "message-" + m.id === locateId);
    const review = reviews.find(r => "review-" + r.id === locateId);
    if (!review) return -1;
    return messages.findIndex(m => review.source_msg_id
      ? m.id === review.source_msg_id : !!review.source_run_id && m.run_id === review.source_run_id);
  }, [messages, locateId, locatingHistory, reviews]);
  const start = normalizedQuery ? 0 : Math.min(latestStart, historyStart ?? latestStart,
    targetIndex < 0 ? latestStart : Math.max(0, targetIndex - 5));
  useLayoutEffect(() => {
    if (targetIndex < 0) return;
    setSearchQuery("");
    setHistoryStart(start);
    following.current = false;
  }, [targetIndex, start]);
  const loadOlder = () => {
    const node = document.getElementById("message-" + messages[start]?.id);
    if (!start || anchor.current || !node) return;
    anchor.current = { node, top: node.getBoundingClientRect().top };
    following.current = false;
    setHistoryStart(Math.max(0, start - HISTORY_PAGE));
  };
  useLayoutEffect(() => {
    const gap = collapseGap.current;
    collapseGap.current = null;
    const saved = anchor.current;
    anchor.current = null;
    const pane = scrollPaneRef.current;
    if (pane && gap !== null && following.current && !normalizedQuery && !locatingHistory) {
      // Absolute position avoids double compensation when Chromium also anchors the scroll.
      pane.scrollTop = Math.max(0, pane.scrollHeight - pane.clientHeight - gap);
    } else if (pane && saved?.node.isConnected) {
      pane.scrollTop += saved.node.getBoundingClientRect().top - saved.top;
    }
  }, [start, historyStart, normalizedQuery, locatingHistory]);
  const visibleMessages = useMemo(
    () =>
      normalizedQuery
        ? messages.filter(
            (m) =>
              m.content_md.toLowerCase().includes(normalizedQuery) ||
              agentDisplayName(m.sender_id, agents).toLowerCase().includes(normalizedQuery),
          )
        : messages,
    [messages, normalizedQuery, agents],
  );

  const publishedBlindGroups = useMemo(
    () => new Set(blindGroups.filter((g) => g.published).map((g) => g.id)),
    [blindGroups],
  );

  const quoteSoloTargets = useMemo(
    () => (onForwardToSolo
      ? (room !== "main" ? memberAgents.filter((a) => a.agent_id !== room) : memberAgents).map((a) => ({ id: a.agent_id, label: a.label }))
      : []),
    [memberAgents, onForwardToSolo, room],
  );
  const handleSendQuoteBlockToMain = useCallback(
    (msgId: number, excerpt: string) => onQuoteToMain([msgId], [], excerpt),
    [onQuoteToMain],
  );
  const handleForwardQuoteBlockToSolo = useCallback(
    (msg: Message, target: AgentId, excerpt: string) => onForwardToSolo ? onForwardToSolo(msg, target, excerpt) : Promise.resolve(),
    [onForwardToSolo],
  );

  const exportCleanMarkdown = () => {
    const roomTitle = room === "main" ? t.mainRoom : `${agentDisplayName(room, agents)} ${t.soloSuffix}`;
    const headerTitle = workTitle ? `${workTitle} · ${roomTitle}` : roomTitle;
    const lines: string[] = [
      `# ${headerTitle}`,
      "",
      `> 导出时间：${new Date().toLocaleString(lang)}`,
      "",
    ];
    for (const msg of visibleMessages) {
      if (msg.sender_kind === "system") continue;
      if (msg.run_id) {
        if (sealedRuns.has(msg.run_id)) continue;
        const run = runsById.get(msg.run_id);
        // Fail closed: in a solo room, exclude any run-backed message until its Run record is known;
        // and exclude any blind-group answer unless its group is explicitly confirmed published.
        if (isSolo && !run) continue;
        if (run?.blind_group_id && (!blindGroupsLoaded || !publishedBlindGroups.has(run.blind_group_id))) continue;
      }
      const idx = triggerInfoById.get(msg.id)!.localNo;
      const who = msg.sender_kind === "human" ? (lang === "en" ? "You" : "你") : agentDisplayName(msg.sender_id, agents);
      lines.push(`## #${idx} ${who}`, "", msg.content_md.trim(), "");
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = `${workTitle || "myai"}-${roomTitle}`.replace(/[\\/:*?"<>|]+/g, "_");
    a.href = url;
    a.download = `${safeName}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const roomNotices = notices.filter((n) => n.room === room);
  const reportAt=new Map(blindGroups.filter(g=>g.published && g.report).map(g=>[g.report!.anchor,g]));
  const blindTriggers = new Map(blindGroups.flatMap(group =>
    group.members.map(member => [member.trigger_msg_id, { group, member }] as const)));
  const sealedRuns = new Set(blindGroups.filter(g => !g.published).flatMap(g => g.members.map(m => m.latest_run_id)));
  const runsById = new Map(allRuns.map((r) => [r.id, r]));
  const isSolo = room !== "main";

  const deliveries = useMemo(() => new Map((snapshots ?? [])
    .filter(s => s.post_tree_ref !== null)
    .map(s => [s.run_id, { snapshot: s, files: parseChangedFiles(s.changed_files_json) }] as const)), [snapshots]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-[var(--bg-card)]">
      {/* Solo room multi-select toolbar */}
      {isSolo && canQuoteToMain && messages.length > 0 && (
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-5 py-1.5 text-[12px]">
          <span className="text-[var(--text-muted)]">
            {workMode === "autonomous" ? t.autonomousModeSoloHint : t.emptySoloRoom}
          </span>
          <button
            type="button"
            onClick={() => {
              if (selectMode) {
                setSelectMode(false);
                onClearQuoteIds();
              } else {
                setSelectMode(true);
              }
            }}
            className={`inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition ${
              selectMode
                ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
            }`}
          >
            <Quote className="h-3 w-3" />
            <span>{selectMode ? t.quoteModeExit : t.quoteModeEnter}</span>
          </button>
        </div>
      )}

      {/* Compact Room Utility Bar (Search + Clean Markdown Export) */}
      {messages.length > 0 && (
        <div className="flex items-center justify-end gap-1.5 bg-[var(--bg-canvas)] px-5 py-1 text-[11.5px]">
          {searchOpen ? (
            <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5">
              <Search className="h-3 w-3 text-[var(--text-muted)]" />
              <input
                type="text"
                data-room-search-input
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setSearchQuery("");
                    setSearchOpen(false);
                  }
                }}
                placeholder="搜索本房间消息…"
                className="w-44 bg-transparent text-[11.5px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
              />
              {normalizedQuery && (
                <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  {visibleMessages.length}/{messages.length}
                </span>
              )}
              <button
                type="button"
                aria-label={t.close}
                onClick={() => {
                  setSearchQuery("");
                  setSearchOpen(false);
                }}
                className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              data-room-search
              onClick={() => setSearchOpen(true)}
              title="搜索本房间消息"
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <Search className="h-3 w-3" />
              <span>搜索</span>
            </button>
          )}
          <button
            type="button"
            data-room-export
            disabled={isSolo && !blindGroupsLoaded}
            onClick={exportCleanMarkdown}
            title={isSolo && !blindGroupsLoaded ? "正在同步盲答状态…" : "导出当前房间为干净的 Markdown 纪要"}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Download className="h-3 w-3" />
            <span>导出 MD</span>
          </button>
        </div>
      )}

      {/* Scrollable Timeline (warm ivory reading canvas) */}
      <div ref={scrollPaneRef} onScroll={event => {
        const pane = event.currentTarget;
        const gap = Math.max(0, pane.scrollHeight - pane.scrollTop - pane.clientHeight);
        following.current = gap <= 80;
        if (following.current) {
          setUnread(false);
          if (!normalizedQuery && historyStart !== null && !locateId) {
            if (start < latestStart) collapseGap.current = gap;
            setHistoryStart(null);
          }
        } else if (pane.scrollTop <= 80 && start > 0) {
          loadOlder();
        } else if (!normalizedQuery && historyStart === null) {
          // New messages must not evict the top row while reading earlier turns.
          setHistoryStart(start);
        }
      }} className="conversation flex-1 overflow-x-hidden overflow-y-auto bg-[var(--bg-canvas)] px-6 py-6">
        <div className="mx-auto max-w-[var(--chat-width)] space-y-6">
          {messages.length === 0 && roomRuns.length === 0 && (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-hairline)] bg-[var(--bg-panel)]/60 px-6 py-16 text-center">
              <div className="text-[14px] font-medium text-[var(--text-secondary)]">
                {room === "main" ? t.emptyMainRoom : t.emptySoloRoom}
              </div>
              {onOpenGuide && (
                <button
                  type="button"
                  onClick={onOpenGuide}
                  className="mt-2.5 cursor-pointer text-[12px] text-[var(--text-muted)] underline decoration-dotted underline-offset-4 transition hover:text-[var(--accent-primary)]"
                >
                  查看完整用法说明（单间隔离 · 防同质化 · 协作方式）
                </button>
              )}
            </div>
          )}
          {normalizedQuery && visibleMessages.length === 0 && (
            <div className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--bg-panel)]/60 px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
              未找到包含「{searchQuery.trim()}」的消息
            </div>
          )}

          {start > 0 && (
            <button type="button" data-older-messages onClick={loadOlder}
              className="block w-full cursor-pointer py-1 text-center text-[12px] text-[var(--text-muted)] hover:text-[var(--accent-primary)]">
              {lang === "en" ? "Load earlier messages" : "加载更早消息"}（{start}）
            </button>
          )}
          {visibleMessages.slice(start).map((msg, offset) => {
            const msgIdx = start + offset;
            if (msg.sender_kind === "system") {
              if (msg.content_md.includes(" · 权限受限 · ") || msg.content_md.endsWith(" · 权限被拒绝：当前运行权限不允许执行请求的操作。")) {
                const legacy = !msg.content_md.includes(" · 权限受限 · ");
                return (
                  <div key={msg.id} id={"message-" + msg.id}
                    className="flex items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-3 text-[13px] leading-relaxed text-[var(--text-secondary)]">
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <div>
                      {legacy ? <>
                        <strong>{msg.content_md.split(" · ")[0]} · 旧版权限提示</strong>
                        <p>{msg.run_audit?.legacy_success_output
                          ? "触发提示的命令已成功退出。旧版匹配到了输出中的权限字样，若任务已完成，无需授权或重试。"
                          : "旧版可能误读命令输出。请核对该轮回复，若任务已完成，无需授权或重试。若仍有未完成项，请先确认哪项操作受阻。"}</p>
                        <details><summary className="cursor-pointer">原始记录</summary>{msg.content_md}</details>
                      </> : msg.content_md}
                    </div>
                  </div>
                );
              }
              if (msg.content_md.startsWith("[上下文压缩检查点]")) {
                const [header, ...body] = msg.content_md.split("\n");
                const ids = header?.includes("按界面编号回看") ? sourceNumbers(msg.content_md, numbered) : [];
                return (
                  <details key={msg.id} id={"message-" + msg.id}
                    className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] px-4 py-3 text-[13px] text-[var(--text-secondary)]">
                    <summary className="cursor-pointer font-medium text-[var(--text-primary)]">{header}</summary>
                    {onLocateMessage && ids.length > 0 && <div className="mt-3 flex flex-wrap items-center gap-1">
                      {lang === "en" ? "Original messages" : "查看原文"}
                      {ids.map(n => <button key={n} type="button" className="cursor-pointer rounded bg-[var(--bg-subtle)] px-2 py-1 text-[var(--accent-primary)]"
                        onClick={() => onLocateMessage(numbered[n - 1]!.id)}>#{n}</button>)}
                    </div>}
                    <p className="mt-2 whitespace-pre-wrap break-words leading-relaxed">{body.join("\n").trim()}</p>
                  </details>
                );
              }
              return (
                <div key={msg.id} id={"message-" + msg.id} className="flex justify-center">
                  <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-1 text-[12px] text-[var(--text-secondary)]">
                    <AlertCircle className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span>{msg.content_md}</span>
                  </div>
                </div>
              );
            }

            const isHuman = msg.sender_kind === "human";
            const prevMsg = msgIdx > 0 ? visibleMessages[msgIdx - 1] : undefined;
            const prevPermChoice =
              prevMsg?.sender_kind === "agent" &&
              (prevMsg.chosen_choice_id === "__retry_full_once__" || prevMsg.chosen_choice_id === "__retry_full_work__");
            const isAutoPermContinuation =
              isHuman &&
              msg.intent === "decision" &&
              (/^(?:@[a-zA-Z0-9_-]+\s+)?权限已放行，请直接基于当前会话上下文/.test(msg.content_md.trim()) ||
                prevPermChoice);
            if (isAutoPermContinuation) {
              const permLabel =
                prevMsg?.chosen_choice_id === "__retry_full_work__"
                  ? "本工作永久放行，继续执行"
                  : "本次临时放行，继续执行";
              return (
                <div
                  key={msg.id}
                  id={"message-" + msg.id}
                  data-permission-receipt="true"
                  className="-mt-3 flex items-center pl-12"
                >
                  <span
                    title={msg.content_md}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--status-ok)]/25 bg-[var(--status-ok-bg)]/60 px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--status-ok)]"
                  >
                    <Check className="h-3 w-3" />
                    <span>↳ {permLabel}</span>
                  </span>
                </div>
              );
            }
            const sealed = !!msg.run_id && sealedRuns.has(msg.run_id);
            const blind = blindTriggers.get(msg.id);
            const settled = blind?.group.members.filter(m => !["queued", "starting", "running"].includes(m.status)).length ?? 0;
            const badge = intentBadge(msg.intent, t);
            const choices = parseChoices(msg.choices_json);
            const checked = selectedQuoteIds.includes(msg.id);
            const isPushback = msg.intent === "pushback";
            const colors = isHuman || isPushback ? null : agentColors(msg.sender_id);
            const delivery = !isHuman && msg.run_id ? deliveries.get(msg.run_id) : undefined;
            const localNo = triggerInfoById.get(msg.id)!.localNo;

            const aiName = isHuman ? t.humanLabel : agentDisplayName(msg.sender_id, agents);

            return (
              <article
                key={msg.id} id={"message-"+msg.id} data-message-run={msg.run_id ?? undefined} tabIndex={-1}
                onClick={selectMode && isSolo && !sealed ? () => onToggleQuoteId(msg.id) : undefined}
                className={`group relative flex items-start gap-3.5 transition ${
                  isHuman ? "flex-row-reverse" : "flex-row"
                } ${selectMode && isSolo ? "cursor-pointer" : ""} ${
                  checked ? "rounded-2xl bg-[var(--accent-soft)]/50 p-1.5 ring-2 ring-[var(--accent-primary)]" : ""
                }`}
              >
                {isHuman ? (
                  <UserAvatar label={t.humanLabel} />
                ) : onAvatarClick ? (
                  <button
                    type="button"
                    aria-label={aiName}
                    title={lang === "en" ? `${aiName} · Open member card` : `${aiName} · 点击打开成员卡片`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      onAvatarClick(msg.sender_id, { left: r.left, top: r.top, bottom: r.bottom, right: r.right });
                    }}
                    className="shrink-0 cursor-pointer rounded-full transition hover:opacity-90 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  >
                    <AgentAvatar id={msg.sender_id} label={aiName} variant="badge" />
                  </button>
                ) : (
                  <AgentAvatar id={msg.sender_id} label={aiName} variant="badge" />
                )}

                <div className={`flex min-w-0 flex-col ${isHuman ? "max-w-[86%] items-end" : "max-w-[100%] flex-1 items-start"}`}>
                  <div className={`mb-1 flex flex-wrap items-center gap-2 ${isHuman ? "flex-row-reverse" : ""}`}>
                    {selectMode && isSolo && !sealed && (
                      <span className="text-[var(--accent-primary)]">
                        {checked ? <CheckSquare className="h-4 w-4" /> : <Square className="h-4 w-4 text-[var(--text-muted)]" />}
                      </span>
                    )}
                    {isHuman ? (
                      <span className="text-[12.5px] font-semibold text-[var(--text-secondary)]">
                        {t.humanLabel}
                      </span>
                    ) : (
                      <span
                        className="text-[15px] font-semibold text-[var(--text-primary)]"
                      >
                        {aiName}
                      </span>
                    )}
                    {blind && onBlindAction && <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                      {!blind.group.published && (settled < blind.group.members.length
                        ? <span>{t.blindProgress} {settled}/{blind.group.members.length}</span>
                        : <button type="button" disabled={!canQuoteToMain} onClick={() => void onBlindAction(blind.group.id)}>{t.blindPublish}</button>)}
                      {blind.group.deep_round===1 && !blind.group.published && settled===blind.group.members.length &&
                        <button className="underline" type="button" disabled={!canQuoteToMain} onClick={()=>void onBlindAction(blind.group.id,undefined,false,true)}>
                          {lang==="en"?"Publish + cross-check once":"公开并交叉验证一次（额外消耗额度）"}
                        </button>}
                      {(!["queued", "starting", "running", "completed"].includes(blind.member.status) ||
                        (blind.group.published && blind.member.status === "completed")) &&
                        <button type="button" onClick={() => void onBlindAction(blind.group.id, blind.member.latest_run_id, blind.group.published)}>
                          {blind.group.published ? t.blindSupplement : t.blindRetry}
                        </button>}
                    </div>}
                    {badge && (
                      <span className={`rounded border px-1.5 py-0.2 text-[11px] font-medium ${badge.cls}`}>
                        {badge.label}
                      </span>
                    )}
                    <span
                      title={`${t.globalMsgIdTooltipPrefix}${msg.id}`}
                      className="font-mono text-[11.5px] text-[var(--text-muted)]"
                    >
                      #{localNo}
                    </span>
                    {(() => {
                      const timeInfo = formatMessageTime(msg.created_at, lang);
                      if (!timeInfo) return null;
                      return (
                        <time
                          dateTime={timeInfo.iso}
                          title={timeInfo.full}
                          data-message-time={msg.id}
                          className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]"
                        >
                          {timeInfo.label}
                        </time>
                      );
                    })()}
                    {isHuman && !sealed && receipts.has(msg.id) &&
                      <span className="message-receipts" title={lang==="en"
                        ? "Prompt entries may be excerpts. Inclusion does not guarantee the model acted on them."
                        : "输入可能只包含片段。纳入输入不代表模型已经处理。"}>
                        {Array.from(receipts.get(msg.id)!,([agent,state])=>
                          <span key={agent} data-receipt={state}>{agentDisplayName(agent,agents)} · {receiptLabels[state][lang==="en"?1:0]}</span>)}
                      </span>}
                    {isHuman && msg.steering && (
                      <span role="status" title={msg.steering.status === "unknown" ? t.steerUnknownHint : t.steerHint}
                        className={`text-[11.5px] ${msg.steering.status === "unknown" ? "text-[var(--status-warn)]" : msg.steering.status==="accepted" ? "rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 font-medium text-[var(--accent-primary)]" : "text-[var(--text-secondary)]"}`}>
                        {agentDisplayName(msg.steering.agent_id, agents)} · {msg.steering.status === "accepted"
                          ? t.steerAccepted : msg.steering.status === "pending" ? t.steerPending : t.steerUnknown}
                        {onLocateMessage && interimByRun.has(msg.steering.run_id) && <button type="button"
                          className="ml-2 cursor-pointer underline underline-offset-2" onClick={e=>{
                            e.stopPropagation(); onLocateMessage(interimByRun.get(msg.steering!.run_id)!);
                          }}>{lang==="en"?"View updates":"查看途中答复"}</button>}
                      </span>
                    )}
                    {showAuditBadges && !isHuman && msg.run_id && (() => {
                      const run = msg.run_audit ?? runsById.get(msg.run_id);
                      const corrected = msg.run_audit?.display_input_range;
                      const rangeChip = run ? (corrected ?? compactMsgRange(run.input_msg_range)) : null;
                      const parts = run ? [
                        run.actual_model_id,
                        rangeChip && `${t.auditNumberLabel} ${rangeChip}`,
                        corrected && /#\d+/.test(msg.content_md) && (lang==="en" ? "May cite older numbers" : "正文可能含旧编号"),
                      ].filter(Boolean) : [];
                      if (!run || parts.length === 0) return null;
                      const legacyHint = corrected && (lang === "en"
                        ? "Input numbers match the transcript. Older references in the reply may count system notices."
                        : "已按实际输入对应到界面编号。旧回复正文中的引用可能计入了系统提示。");
                      const tooltipParts = [
                        legacyHint,
                        run.input_msg_range && `${t.ledgerMsgRangeLabel}: ${run.input_msg_range}`,
                      ].filter(Boolean);
                      return (
                        <span
                          title={tooltipParts.length > 0 ? tooltipParts.join("\n") : undefined}
                          className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.2 font-mono text-[11px] text-[var(--text-muted)]"
                        >
                          {parts.join(" · ")}
                        </span>
                      );
                    })()}

                    <div className="flex items-center gap-1">
                      {!sealed && (
                        <button
                          type="button"
                          title={copiedMsgId === msg.id ? "已复制" : "复制全文"}
                          onClick={(e) => {
                            e.stopPropagation();
                            void navigator.clipboard?.writeText(msg.content_md).then(() => {
                              setCopiedMsgId(msg.id);
                              window.setTimeout(() => setCopiedMsgId((cur) => (cur === msg.id ? null : cur)), 1500);
                            }).catch(() => {});
                          }}
                          className="inline-flex cursor-pointer items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] opacity-0 transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] focus:opacity-100 group-hover:opacity-100"
                        >
                          {copiedMsgId === msg.id ? <Check className="h-3 w-3 text-[var(--status-ok)]" /> : <Copy className="h-3 w-3" />}
                          <span>{copiedMsgId === msg.id ? "已复制" : "复制"}</span>
                        </button>
                      )}
                      {!isHuman && !sealed && onRequestReview && <ReviewButton subtle onRequest={()=>onRequestReview(msg)}/>}
                      {!isSolo && msg.intent === "handoff" && msg.quoted_msg_id !== null && msg.sender_kind === "agent" && onOpenSoloRoom && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenSoloRoom(msg.sender_id as RoomId);
                          }}
                          className="inline-flex cursor-pointer items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-soft)]"
                        >
                          <span>查看单间原文 ↗</span>
                        </button>
                      )}
                      {isHuman && !isReadOnlyMain && onRetract && roomRuns.length === 0 && (
                        <button
                          type="button"
                          disabled={retracting}
                          title="撤回并将原文填回输入框。如果还会删除其他消息，会先请你确认。"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRetract(msg.id);
                          }}
                          className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] text-[var(--text-secondary)] opacity-0 transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] focus:opacity-100 group-hover:opacity-100 disabled:cursor-wait disabled:opacity-50"
                        >
                          {retracting ? "撤回中…" : "撤回重发"}
                        </button>
                      )}
                      {onFork && !sealed && (
                        <button type="button" disabled={forking}
                          className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] text-[var(--text-secondary)] opacity-0 group-hover:opacity-100 focus:opacity-100 disabled:cursor-wait"
                          onClick={event => { event.stopPropagation(); onFork(msg.id); }}>
                          {forking ? t.forking : t.forkHere}
                        </button>
                      )}
                      {!isHuman && !sealed && !selectMode && onSaveAsSkill && msg.content_md.trim().length > 0 && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const firstLine =
                              msg.content_md
                                .split(/\r?\n/)
                                .map((l) => l.replace(/^#+\s*/, "").trim())
                                .find((l) => l.length > 0) || workTitle || "Skill";
                            onSaveAsSkill({
                              name: firstLine.slice(0, 32),
                              description: `${workTitle} · #${localNo}`.slice(0, 100),
                              content_md: msg.content_md.trim().slice(0, 12000),
                            });
                          }}
                          className="hidden cursor-pointer items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-primary)] group-hover:inline-flex"
                        >
                          <Sparkles className="h-3 w-3" />
                          <span>{lang === "en" ? "Save Skill" : "存为 Skill"}</span>
                        </button>
                      )}
                      {!isSolo && onForwardToSolo && !selectMode && memberAgents.length > 0 && (
                        <div className="relative inline-flex items-center">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setForwardMenuMsgId((prev) => (prev === msg.id ? null : msg.id));
                            }}
                            className={`cursor-pointer items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] ${
                              forwardMenuMsgId === msg.id ? "inline-flex" : "hidden group-hover:inline-flex"
                            }`}
                          >
                            <CornerUpLeft className="h-3 w-3" />
                            <span>转到单间</span>
                          </button>
                          {forwardMenuMsgId === msg.id && (
                            <div
                              onClick={(e) => e.stopPropagation()}
                              className="absolute right-0 top-full z-30 mt-1 flex min-w-[140px] flex-col rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] p-1 shadow-[0_8px_20px_rgba(26,24,22,0.12)]"
                            >
                              {memberAgents.map((agent) => (
                                <button
                                  key={agent.agent_id}
                                  type="button"
                                  onClick={() => {
                                    setForwardMenuMsgId(null);
                                    void onForwardToSolo(msg, agent.agent_id);
                                  }}
                                  className="flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
                                >
                                  <span className="truncate">{agent.label} 单间</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                      {isSolo && !sealed && !selectMode && (() => {
                        const otherSoloTargets = onForwardToSolo
                          ? memberAgents.filter((a) => a.agent_id !== room)
                          : [];
                        if (!canQuoteToMain && otherSoloTargets.length === 0) return null;
                        return (
                          <div className="relative inline-flex items-center">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setForwardMenuMsgId((prev) => (prev === msg.id ? null : msg.id));
                              }}
                              className={`cursor-pointer items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] ${
                                forwardMenuMsgId === msg.id ? "inline-flex" : "hidden group-hover:inline-flex"
                              }`}
                            >
                              <Quote className="h-3 w-3" />
                              <span>{lang === "en" ? "Quote to…" : "引用到…"}</span>
                            </button>
                            {forwardMenuMsgId === msg.id && (
                              <div
                                onClick={(e) => e.stopPropagation()}
                                className="absolute right-0 top-full z-30 mt-1 flex min-w-[152px] flex-col rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] p-1 shadow-[0_8px_20px_rgba(26,24,22,0.12)]"
                              >
                                {canQuoteToMain && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setForwardMenuMsgId(null);
                                      setSelectMode(true);
                                      if (!selectedQuoteIds.includes(msg.id)) onToggleQuoteId(msg.id);
                                    }}
                                    className="flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
                                  >
                                    <span className="truncate">{lang === "en" ? "Roundtable" : "公共圆桌"}</span>
                                  </button>
                                )}
                                {otherSoloTargets.map((agent) => (
                                  <button
                                    key={agent.agent_id}
                                    type="button"
                                    data-quote-target={agent.agent_id}
                                    onClick={() => {
                                      setForwardMenuMsgId(null);
                                      void onForwardToSolo?.(msg, agent.agent_id);
                                    }}
                                    className="flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
                                  >
                                    <span className="truncate">{lang === "en" ? `${agent.label} solo` : `${agent.label} 单间`}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </div>

                  <div
                    style={colors ? { borderColor: `color-mix(in srgb, ${colors.border} 80%, ${colors.fg})` } : undefined}
                    className={`w-fit max-w-full text-left transition ${
                      isPushback
                        ? "rounded-2xl rounded-tl-sm border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)]/75 px-4 py-3"
                        : isHuman
                          ? "rounded-2xl rounded-br-sm border border-[var(--user-bubble-border)] bg-[var(--user-bubble-bg)] px-4 py-2.5"
                        : "rounded-2xl rounded-tl-sm border bg-[var(--bg-card)] px-4 py-3 text-[var(--text-primary)]"
                    }`}
                  >
                    {!isSolo && blindGroupsLoaded && reportAt.has(msg.id) && <BlindProofs group={reportAt.get(msg.id)!}
                      groups={blindGroups} locate={onLocateMessage} change={onEditProof}/>}
                    {!sealed && !isHuman && <WorkProgress entries={msg.work_progress} supplement={!!msg.run_id && supplemented.has(msg.run_id)}/> }
                    {msg.decision_card?.question!==msg.content_md && <HistoryBody content={msg.content_md} workId={msg.work_id} isHuman={isHuman}
                      hasWorkRoot={Boolean(workRootPath)} hasChoices={choices.length > 0}
                      handleRevealPath={handleRevealPath} setPreviewImage={setPreviewImage}
                      msg={!sealed ? msg : undefined}
                      canSendQuoteToMain={!sealed && isSolo && canQuoteToMain}
                      quoteSoloTargets={!sealed ? quoteSoloTargets : undefined}
                      onSendQuoteToMain={handleSendQuoteBlockToMain}
                      onForwardQuoteToSolo={onForwardToSolo ? handleForwardQuoteBlockToSolo : undefined} />}

                    {!sealed && !isHuman && msg.has_plan_proposal && onPlanProposal &&
                      <button type="button" className="message-proposal" onClick={()=>onPlanProposal(msg.id)}>
                        {lang==="en"?"Review task suggestion":"查看任务树建议"} →</button>}
                    {msg.reminder_hidden && !msg.chosen_choice_id && onRestoreDecision && <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                      {t.hiddenDecision}
                      <button type="button" className="min-h-8 cursor-pointer font-medium text-[var(--accent-primary)] hover:underline"
                        onClick={()=>onRestoreDecision(msg.id)}>{t.restoreDecision}</button>
                    </div>}
                    {msg.decision_card && <DecisionPanel key={msg.id} message={msg} choices={choices} readOnly={isReadOnlyMain}/>}
                    {/* Inline Decision Card */}
                    {!msg.decision_card && choices.length > 0 && (
                      <div className="mt-3 border-t border-[var(--border-hairline)] pt-2.5">
                        {msg.chosen_choice_id ? (
                          <div className="inline-flex items-center gap-1.5 rounded-md bg-[var(--status-ok-bg)] px-2.5 py-1 text-[12px] font-medium text-[var(--status-ok)]">
                            <Check className="h-3.5 w-3.5" />
                            <span>
                              {t.chosenReceiptPrefix}
                              {choices.find((c) => c.id === msg.chosen_choice_id)?.label ?? msg.chosen_choice_id}
                            </span>
                          </div>
                        ) : (
                          <div className="space-y-2">
                            <div className="flex flex-wrap gap-2">
                              {choices.map((choice) => (
                                <button
                                  key={choice.id}
                                  type="button"
                                  disabled={isReadOnlyMain || choosingId === msg.id || replyingChoiceMsgId === msg.id}
                                  title={isReadOnlyMain ? t.historicalMainReadOnlyBanner : undefined}
                                  onClick={async (e) => {
                                    e.stopPropagation();
                                    if (isReadOnlyMain) return;
                                    setChoosingId(msg.id);
                                    try {
                                      await onChoose(msg.id, choice.id);
                                    } finally {
                                      setChoosingId(null);
                                    }
                                  }}
                                  className="cursor-pointer rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(16,24,40,0.03)] transition hover:border-[var(--accent-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  {choice.label}
                                </button>
                              ))}
                            </div>
                            {!isReadOnlyMain && onReplyToChoiceCard && (
                              <form
                                onClick={(e) => e.stopPropagation()}
                                onSubmit={async (e) => {
                                  e.preventDefault();
                                  const draft = (choiceReplies[msg.id] ?? "").trim();
                                  if (!draft || replyingChoiceMsgId === msg.id) return;
                                  setReplyingChoiceMsgId(msg.id);
                                  try {
                                    await onReplyToChoiceCard(msg.sender_id, draft);
                                    setChoiceReplies((prev) => {
                                      const next = { ...prev };
                                      delete next[msg.id];
                                      return next;
                                    });
                                  } finally {
                                    setReplyingChoiceMsgId(null);
                                  }
                                }}
                                className="flex items-center gap-1.5"
                              >
                                <input
                                  type="text"
                                  data-choice-custom-reply={msg.id}
                                  value={choiceReplies[msg.id] ?? ""}
                                  disabled={replyingChoiceMsgId === msg.id || choosingId === msg.id}
                                  onChange={(e) =>
                                    setChoiceReplies((prev) => ({ ...prev, [msg.id]: e.target.value }))
                                  }
                                  placeholder="或直接自主回复（如：我已经删了）..."
                                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[12px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)]"
                                />
                                <button
                                  type="submit"
                                  disabled={
                                    !(choiceReplies[msg.id] ?? "").trim() ||
                                    replyingChoiceMsgId === msg.id ||
                                    choosingId === msg.id
                                  }
                                  className="shrink-0 cursor-pointer rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[12px] font-medium text-[var(--on-primary)] transition hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                                >
                                  {replyingChoiceMsgId === msg.id ? "发送中…" : "回复"}
                                </button>
                              </form>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {delivery && onOpenDiff && (delivery.files.length > 0 || !!delivery.snapshot.diff_summary) && (
                    <section className="furrow-card mt-2 w-full overflow-hidden rounded-xl bg-[var(--bg-card)] text-xs">
                      <div className="flex flex-wrap gap-2 bg-[var(--ink-header)] px-3 py-1.5 font-mono text-white">
                        <strong>{t.changedFileCount.replace("{count}", delivery.files.length.toLocaleString(lang))}</strong>
                        <span>{delivery.snapshot.diff_summary}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 px-3 py-2">
                        {onRequestReview && <ReviewButton onRequest={()=>onRequestReview(msg)}/>}
                        {delivery.files.map(file => <code key={file} className="break-all rounded bg-[var(--bg-subtle)] px-1.5">{file}</code>)}
                        <button type="button" disabled={delivery.snapshot.pruned_at != null} className="ml-auto text-[var(--accent-primary)] disabled:opacity-60"
                          onClick={e => { e.stopPropagation(); onOpenDiff(delivery.snapshot.run_id); }}>{delivery.snapshot.pruned_at != null ? t.snapshotPruned : t.snapshotViewDiff}</button>
                      </div>
                    </section>
                  )}

                  {!isHuman && onReviewSaved && reviews.filter(r=>r.source_msg_id===msg.id || (!r.source_msg_id && r.source_run_id && r.source_run_id===msg.run_id))
                    .map(r=><div id={"review-"+r.id} tabIndex={-1} key={r.id} className="w-full"><ReviewCard openDiff={onOpenDiff} review={r} head={currentHead} agents={agents} bound={workRootPath ?? false} onSaved={onReviewSaved}/></div>)}
                </div>
              </article>
            );
          })}

          {/* Harness Event Capsules (permission_denied / warning / usage_limit / error) */}
          {roomNotices.length > 0 && (
            <div className="space-y-1.5">
              {roomNotices.map((notice) => {
                const { label, cls, Icon } = noticeMeta(notice.kind, t);
                const run = runsById.get(notice.run_id);
                const actor = run ? agentDisplayName(run.agent_id, agents) : null;
                const cleanText = notice.text.replace(/^Error:\s*/i, "").replace(/^权限受限 · /, "");
                const friendlyHint = friendlyRunErrorHint(cleanText, lang);
                return (
                  <div
                    key={notice.id}
                    className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px] ${cls}`}
                  >
                    <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <div className="min-w-0 flex-1 break-words">
                      <span className="mr-1.5 font-semibold">
                        {actor ? `${actor} · ${label}` : label}:
                      </span>
                      {friendlyHint ? (
                        <>
                          <span>{friendlyHint}</span>
                          <details className="mt-1 text-[11px] opacity-80">
                            <summary className="cursor-pointer select-none">
                              {lang === "en" ? "Original upstream message" : "查看原始报错"}
                            </summary>
                            <div className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[10.5px]">
                              {cleanText}
                            </div>
                          </details>
                        </>
                      ) : (
                        <span>{cleanText}</span>
                      )}
                    </div>
                    {onDismissNotice && (
                      <button
                        type="button"
                        onClick={() => onDismissNotice(notice.id)}
                        title={t.close}
                        aria-label={t.close}
                        className="shrink-0 cursor-pointer rounded p-0.5 opacity-70 hover:bg-white/60 hover:opacity-100"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Persistent Failed / Rate-Limited Run Capsules for this Room */}
          {roomFailedRuns.length > 0 && (
            <div className="space-y-1.5">
              {roomFailedRuns.map((run) => {
                const isLimit = run.status === "usage_limit";
                const interrupted=run.error_text==="daemon_restart";
                const cls = isLimit||interrupted
                  ? "border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
                  : "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]";
                return (
                  <div key={run.id} className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px] ${cls}`}>
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <div className="min-w-0 flex-1 break-words">
                      <span className="mr-1.5 font-semibold">
                        <AgentAvatar id={run.agent_id} label={agentDisplayName(run.agent_id, agents)} />
                      {agentDisplayName(run.agent_id, agents)} · {interrupted?(lang==="en"?"Interrupted at restart":"重启中断"):statusLabel(run.status, t)}
                      </span>
                      {interrupted&&<>{lang==="en"?"No automatic retry. Check existing results.":"没有自动重试。请核对已有结果。"}
                        {onRecoveryChecks&&<button type="button" className="cursor-pointer underline" onClick={onRecoveryChecks}>{lang==="en"?"Restart checks":"中断核对"}</button>}</>}
                      {!interrupted&&run.error_text && (() => {
                        const friendlyHint = friendlyRunErrorHint(run.error_text, lang);
                        return friendlyHint ? (
                          <>
                            <span>{friendlyHint}</span>
                            <details className="mt-1 text-[11px] opacity-80">
                              <summary className="cursor-pointer select-none">
                                {lang === "en" ? "Original upstream message" : "查看原始报错"}
                              </summary>
                              <div className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[10.5px]">
                                {run.error_text}
                              </div>
                            </details>
                          </>
                        ) : (
                          <span>{run.error_text}</span>
                        );
                      })()}
                    </div>
                    <button
                      type="button"
                      aria-label={t.close}
                      onClick={() => setDismissedFailedRunIds((prev) => new Set([...prev, run.id]))}
                      className="cursor-pointer rounded p-0.5 opacity-60 hover:opacity-100"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Active Runs Streaming Cards */}
          {roomRuns.map((run) => {
            const colors = agentColors(run.agent_id);
            const streamText = streamBuffers.get(run.id) ?? "";
            const activities = runActivities?.get(run.id) ?? [];
            const latestActivity = activities.at(-1);
            const recentSteps = activities.slice(-4, -1);
            const canStopMidTurn = agents.find((a) => a.agent_id === run.agent_id)?.capabilities.canStopMidTurn ?? false;
            const canStop = canStopRunNow(run.status, canStopMidTurn);
            const stopLabel =
              canStop
                ? t.stop
                : run.status === "starting"
                  ? t.stoppingNotReady
                  : t.stopUnsupported;
            const runAgentName = agentDisplayName(run.agent_id, agents);
            const triggerInfo = run.trigger_msg_id != null ? triggerInfoById.get(run.trigger_msg_id) : undefined;
            const isQueued = run.status === "queued";
            return (
              <div key={run.id} className="flex items-start gap-3.5">
                <AgentAvatar id={run.agent_id} label={runAgentName} variant="badge" pulse />
                <div className="flex min-w-0 max-w-full flex-1 flex-col items-start">
                  <div className="mb-1 flex w-full items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[12.5px] font-semibold"
                        style={{ backgroundColor: colors.bg, color: colors.fg }}
                      >
                        {!isQueued ? (
                          <Loader2 className="h-3 w-3 shrink-0 animate-spin" style={{ color: colors.dot }} />
                        ) : (
                          <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: colors.dot }} />
                        )}
                        {runAgentName}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 text-[12px] font-medium ${
                          isQueued ? "text-[var(--text-muted)]" : "text-[var(--status-running)] flex-wrap"
                        }`}
                      >
                        <span>{statusLabel(run.status, t)}</span>
                        {!isQueued && <RunElapsed startedAt={run.started_at} updated={lastActivityAt?.get(run.id)} connected={connected}/>}
                      </span>
                      {triggerInfo && (
                        <span
                          title={triggerInfo.snippet}
                          className="max-w-[16rem] truncate rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-[11.5px] text-[var(--text-muted)]"
                        >
                          回复 #{triggerInfo.localNo}{triggerInfo.snippet ? ` · ${triggerInfo.snippet}` : ""}
                        </span>
                      )}
                      {run.effort_level && (
                        <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-[12px] text-[var(--text-secondary)]">
                          {effortLabel(run.effort_level, t)}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={!canStop}
                      title={stopLabel}
                      onClick={() => void onStopRun(run.id)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--status-err)] hover:text-[var(--status-err)] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <StopCircle className="h-3.5 w-3.5" />
                      <span>{stopLabel}</span>
                    </button>
                  </div>
                  <div
                    style={{ "--flow-color": colors.dot } as CSSProperties}
                    className="running-flow-card w-fit min-w-[10rem] max-w-full rounded-2xl rounded-tl-sm px-4 py-3 shadow-[0_2px_12px_rgba(0,0,0,0.05)]"
                  >
                    <WorkProgress entries={runProgress?.get(run.id)} supplement={supplemented.has(run.id)} live/>
                    {latestActivity && (
                      <div className={streamText ? "mb-2 border-b border-[var(--border-hairline)] pb-2" : ""}>
                        <div className="inline-flex max-w-full items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" style={{ color: colors.dot }} />
                          <span className="shrink-0 font-medium">{latestActivity.label}</span>
                          {latestActivity.detail && (
                            <span className="truncate font-mono text-[11.5px] text-[var(--text-muted)]">
                              {latestActivity.detail}
                            </span>
                          )}
                        </div>
                        {!streamText && recentSteps.length > 0 && (
                          <div className="mt-1.5 flex flex-col gap-0.5 pl-4">
                            {recentSteps.map((step, idx) => (
                              <div key={idx} className="flex max-w-full items-center gap-1.5 text-[11px] text-[var(--text-muted)] opacity-75">
                                <span className="shrink-0">· {step.label}</span>
                                {step.detail && <span className="truncate font-mono">{step.detail}</span>}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {streamText ? (() => {
                      const stepParsed = extractStepLines(streamText);
                      return (
                        <>
                          {stepParsed.steps.length > 0 && <StepChecklist steps={stepParsed.steps} running />}
                          {stepParsed.text && (
                            <MarkdownContent
                              text={stepParsed.text}
                              hasWorkRoot={Boolean(workRootPath)}
                              onRevealPath={(rawPath) => handleRevealPath(rawPath, run.work_id)}
                            />
                          )}
                        </>
                      );
                    })() : !latestActivity ? (
                      <span className="inline-flex items-center gap-2 py-0.5 text-[12.5px] text-[var(--text-secondary)]">
                        {!isQueued ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" style={{ color: colors.dot }} />
                        ) : (
                          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colors.dot }} />
                        )}
                        <span>{isQueued ? t.steerQueued : (lang==="en"?"Waiting for output…":"正在准备输出…")}</span>
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}

          <div ref={bottomRef} />
        </div>
      </div>

      {previewImage && (
        <ImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />
      )}
      {revealError && (
        <div
          role="status"
          className="fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] px-3.5 py-2 text-[12px] text-[var(--status-warn)] shadow-lg"
        >
          {revealError}
        </div>
      )}

      {unread && <button type="button" className="absolute bottom-4 right-4 rounded-full border border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-1 text-[var(--text-primary)] shadow"
        onClick={() => {
          following.current = true;
          setUnread(false);
          bottomRef.current?.scrollIntoView({behavior:"smooth", block:"end"});
        }}>{t.jumpToLatest}</button>}

      {/* Floating Multi-Select Quote Action Bar */}
      {selectMode && isSolo && canQuoteToMain && selectedQuoteIds.length > 0 && (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-6 py-3">
          <div className="mx-auto flex max-w-[var(--chat-width)] flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
              <span className="font-semibold text-[var(--text-primary)]">
                {t.quoteSelectedPrefix}
                {selectedQuoteIds.length}
                {t.quoteSelectedSuffix}
              </span>
              <span className="text-[var(--text-muted)]">· {t.quoteChooseTargets}:</span>
              <button
                type="button"
                onClick={() => {
                  quoteTargetsTouchedRef.current = true;
                  setQuoteTargets([]);
                }}
                className={`cursor-pointer rounded-md border px-2 py-0.5 text-[12px] font-medium transition ${
                  quoteTargets.length === 0
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)]"
                }`}
              >
                {t.quoteNoDispatch}
              </button>
              {memberAgents.map((agent) => {
                const blocked = isAgentBlockedByFiles(agent.agent_id, workRootPath, healthMap);
                const active = quoteTargets.includes(agent.agent_id);
                return (
                  <button
                    key={agent.agent_id}
                    type="button"
                    disabled={blocked}
                    title={blocked ? t.filesUnreachableBlock : undefined}
                    onClick={() => toggleQuoteTarget(agent.agent_id)}
                    className={`cursor-pointer rounded-md border px-2 py-0.5 text-[12px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                      active
                        ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                        : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {agent.label}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              disabled={quoting}
              onClick={() => void submitQuote()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--text-primary)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
            >
              <Quote className="h-3.5 w-3.5" />
              <span>{quoteTargets.length === 0 ? t.quoteSendOnly : t.quoteSendNow}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
