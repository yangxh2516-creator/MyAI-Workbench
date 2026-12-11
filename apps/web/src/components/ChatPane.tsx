import { api, type RunSnapshot } from "../lib/api.ts";
import { parseChangedFiles } from "../lib/snapshotFiles.ts";
import { AgentAvatar, UserAvatar } from "./AgentAvatar.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { AlertCircle, AlertTriangle, Check, CheckSquare, ChevronDown, ChevronRight, Copy, CornerUpLeft, Download, FileText, Loader2, Quote, Search, ShieldAlert, Sparkles, Square, StopCircle, X } from "lucide-react";
import { ReviewCard } from "./DeliveryReview.tsx";
import type { ApiResponse, Message, Review, Run } from "@myai/shared/contracts";
import type { Dictionary } from "@myai/shared/i18n/zh-CN";
import { useLang, useT } from "../lib/i18n.tsx";
import type { AgentHealth, AgentId, AgentInfo, RoomId, WorkMode } from "../lib/api.ts";
import { agentColors, agentDisplayName, isAgentBlockedByFiles } from "../lib/agentTheme.ts";
import { canStopRunNow } from "../lib/composerRules.ts";
import { statusLabel } from "../lib/runLabels.ts";
import { MarkdownContent } from "../lib/markdown.tsx";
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

function AttachmentThumb({ workId, id, alt, onPreview }: { workId: string; id: string; alt: string; onPreview: (url: string, alt: string) => void }) {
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
      className="cursor-pointer overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] transition hover:opacity-90"
    >
      <img src={src} alt={alt} className="h-20 max-w-[140px] object-cover" />
    </button>
  );
}

interface ChatPaneProps {
  showAuditBadges?: boolean;
  workTitle?: string;
  workRootPath: string | null;
  room: RoomId;
  messages: readonly Message[];
  blindGroups?: ApiResponse<"listBlindGroups">;
  blindGroupsLoaded?: boolean;
  onBlindAction?: (group: string, run?: string, published?: boolean) => Promise<void>;
  allRuns?: readonly Run[];
  activeRuns: readonly Run[];
  failedRuns: readonly Run[];
  streamBuffers: ReadonlyMap<string, string>;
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
  onReplyToChoiceCard?: (agentId: string, text: string) => Promise<void>;
  onStopRun: (runId: string) => Promise<void>;
  snapshots?: RunSnapshot[];
  onOpenDiff?: (id: string) => void;
  reviews?: Review[]; currentHead?:string|null; onRequestReview?:(m:Message)=>void; onReviewSaved?:(r:Review)=>void;
  onFork?: (id: number) => void;
  forking?: boolean;
  onRetract?: (id: number) => void;
  retracting?: boolean;
  onQuoteToMain: (sourceMsgIds: number[], targets: AgentId[]) => Promise<boolean>;
  onForwardToSolo?: (msg: Message, target: AgentId) => Promise<void>;
  onSaveAsSkill?: (draft: { name: string; description: string; content_md: string }) => void;
  onOpenSoloRoom?: (room: RoomId) => void;
  onDismissNotice?: (noticeId: string) => void;
  onOpenGuide?: () => void;
}

function compactMsgRange(range: string | null): string | null {
  if (!range) return null;
  const match = range.match(/#\d+(?:\.\.#\d+)?/);
  return match ? match[0] : range;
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
  if (steps.length === 0) return null;
  const doneCount = steps.filter((s) => s.status === "done").length;
  return (
    <div className="mb-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/65 px-3 py-2 text-[12px]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 text-left font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        <span className="inline-flex items-center gap-1.5">
          <span className={`h-1.5 w-1.5 rounded-full ${running && doneCount < steps.length ? "dot-pulse bg-[var(--accent-primary)]" : "bg-[var(--status-ok)]"}`} />
          <span>{`步骤进度 ${doneCount}/${steps.length}`}</span>
        </span>
        <span className="text-[11px] text-[var(--text-muted)]">{open ? "收起" : "展开"}</span>
      </button>
      {open && (
        <ul className="mt-1.5 space-y-1 border-t border-[var(--border-hairline)] pt-1.5">
          {steps.map((step, idx) => (
            <li key={`${step.title}-${idx}`} className="flex items-start gap-1.5 text-[12px]">
              <span
                className={`mt-0.5 shrink-0 font-mono text-[11px] ${
                  step.status === "done"
                    ? "text-[var(--status-ok)]"
                    : step.status === "doing"
                      ? "text-[var(--accent-primary)]"
                      : "text-[var(--text-muted)]"
                }`}
              >
                {step.status === "done" ? "✓" : step.status === "doing" ? "◐" : "○"}
              </span>
              <span className={step.status === "done" ? "text-[var(--text-secondary)]" : "text-[var(--text-primary)]"}>
                {step.title}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function effortDisplay(effort: NonNullable<Run["effort_level"]>, t: Dictionary): string {
  if (effort === "low") return t.effortLow;
  if (effort === "medium") return t.effortMedium;
  if (effort === "xhigh") return t.effortXHigh;
  if (effort === "max") return t.effortMax;
  return t.effortHigh;
}

export function ChatPane({
  showAuditBadges = true,
  workTitle,
  workRootPath,
  room,
  messages,
  allRuns = [], blindGroups = [], blindGroupsLoaded = true, onBlindAction,
  activeRuns,
  failedRuns,
  streamBuffers,
  runActivities,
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
  onReplyToChoiceCard,
  onStopRun,
  onQuoteToMain,
  onForwardToSolo,
  onSaveAsSkill,
  onOpenSoloRoom,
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
  const handleRevealPath = (rawPath: string, workId?: string) => {
    void api.revealPath(rawPath, workId).catch((err) => {
      setRevealError(err instanceof Error ? err.message : "无法在文件夹中定位该路径");
      window.setTimeout(() => setRevealError(null), 2600);
    });
  };
  const [selectMode, setSelectMode] = useState(false);
  const [quoteTargets, setQuoteTargets] = useState<AgentId[]>([]);
  const [quoting, setQuoting] = useState(false);
  const [forwardMenuMsgId, setForwardMenuMsgId] = useState<number | null>(null);
  const [choosingId, setChoosingId] = useState<number | null>(null);
  const [choiceReplies, setChoiceReplies] = useState<Record<number, string>>({});
  const [replyingChoiceMsgId, setReplyingChoiceMsgId] = useState<number | null>(null);

  useEffect(() => {
    if (!canQuoteToMain || room === "main") {
      setSelectMode(false);
    } else if (selectedQuoteIds.length > 0) {
      setSelectMode(true);
    }
  }, [room, canQuoteToMain, selectedQuoteIds.length]);

  useEffect(() => {
    setQuoteTargets((prev) => {
      const valid = prev.filter((id) => memberAgents.some((a) => a.agent_id === id) && !isAgentBlockedByFiles(id, workRootPath, healthMap));
      if (valid.length > 0) return valid;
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
  const [nowTick, setNowTick] = useState(() => Date.now());
  const roomActiveRuns = activeRuns.filter(run => run.room === room);
  const roomStream = roomActiveRuns
    .map(run => streamBuffers.get(run.id)?.length ?? 0).join(",");
  const roomNoticeCount = notices.filter(n => n.room === room).length;
  useEffect(() => {
    if (roomActiveRuns.length === 0) return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [roomActiveRuns.length]);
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
    setQuoteTargets((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const submitQuote = async () => {
    if (selectedQuoteIds.length === 0 || quoteTargets.length === 0 || quoting) return;
    setQuoting(true);
    try {
      const ordered = [...selectedQuoteIds].sort((a, b) => a - b);
      const ok = await onQuoteToMain(ordered, quoteTargets);
      if (ok) {
        setSelectMode(false);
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
  const normalizedQuery = searchQuery.trim().toLowerCase();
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

  const exportCleanMarkdown = () => {
    const roomTitle = room === "main" ? t.mainRoom : `${agentDisplayName(room, agents)} ${t.soloSuffix}`;
    const headerTitle = workTitle ? `${workTitle} · ${roomTitle}` : roomTitle;
    const lines: string[] = [
      `# ${headerTitle}`,
      "",
      `> 导出时间：${new Date().toLocaleString(lang)}`,
      "",
    ];
    let idx = 0;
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
      idx += 1;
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
  const blindTriggers = new Map(blindGroups.flatMap(group =>
    group.members.map(member => [member.trigger_msg_id, { group, member }] as const)));
  const sealedRuns = new Set(blindGroups.filter(g => !g.published).flatMap(g => g.members.map(m => m.latest_run_id)));
  const runsById = new Map(allRuns.map((r) => [r.id, r]));
  const isSolo = room !== "main";

  const deliveries = useMemo(() => new Map((snapshots ?? [])
    .filter(s => s.post_tree_ref !== null)
    .map(s => [s.run_id, { snapshot: s, files: parseChangedFiles(s.changed_files_json) }] as const)), [snapshots]);
  let roomNumber = 0;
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
        <div className="flex items-center justify-end gap-1.5 border-b border-[var(--border-hairline)]/60 bg-[var(--bg-canvas)] px-5 py-1 text-[11.5px]">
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
        following.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 80;
        if (following.current) setUnread(false);
      }} className="flex-1 overflow-x-hidden overflow-y-auto bg-[var(--bg-canvas)] px-6 py-6">
        <div className="mx-auto max-w-[var(--chat-width)] space-y-5">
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

          {visibleMessages.map((msg, msgIdx) => {
            if (msg.sender_kind === "system") {
              return (
                <div key={msg.id} className="flex justify-center">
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
            const colors = isHuman ? null : agentColors(msg.sender_id);
            const checked = selectedQuoteIds.includes(msg.id);
            const isPushback = msg.intent === "pushback";
            const delivery = !isHuman && msg.run_id ? deliveries.get(msg.run_id) : undefined;
            const localNo = ++roomNumber;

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
                ) : (
                  <AgentAvatar id={msg.sender_id} label={aiName} variant="badge" />
                )}

                <div className={`flex min-w-0 flex-col ${isHuman ? "max-w-[78%] items-end" : "max-w-[85%] flex-1 items-start"}`}>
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
                        className="inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[12.5px] font-semibold"
                        style={{ backgroundColor: colors?.bg, color: colors?.fg }}
                      >
                        <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: colors?.dot }} />
                        {aiName}
                      </span>
                    )}
                    {blind && onBlindAction && <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                      {!blind.group.published && (settled < blind.group.members.length
                        ? <span>{t.blindProgress} {settled}/{blind.group.members.length}</span>
                        : <button type="button" disabled={!canQuoteToMain} onClick={() => void onBlindAction(blind.group.id)}>{t.blindPublish}</button>)}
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
                    {showAuditBadges && !isHuman && msg.run_id && (() => {
                      const run = msg.run_audit ?? runsById.get(msg.run_id);
                      if (!run || (!run.actual_model_id && !run.input_msg_range && !run.prompt_sha256)) return null;
                      const rangeChip = compactMsgRange(run.input_msg_range);
                      const tooltipParts = [
                        run.input_msg_range && `${t.ledgerMsgRangeLabel}: ${run.input_msg_range}`,
                        run.prompt_sha256 && `${t.ledgerPromptHashLabel}: ${run.prompt_sha256}`,
                      ].filter(Boolean);
                      return (
                        <span
                          title={tooltipParts.length > 0 ? tooltipParts.join("\n") : undefined}
                          className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.2 font-mono text-[11px] text-[var(--text-muted)]"
                        >
                          {[run.actual_model_id, rangeChip && `${t.auditNumberLabel} ${rangeChip}`,
                            run.prompt_sha256 && t.ledgerPromptHashLabel + " " + run.prompt_sha256.slice(0, 12)].filter(Boolean).join(" · ")}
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
                      {!isHuman && !sealed && onRequestReview && <button type="button" className="review-button opacity-0 group-hover:opacity-100 focus:opacity-100"
                        onClick={e=>{e.stopPropagation();onRequestReview(msg);}}>{t.askReview}</button>}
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
                          title="撤回此条及后续未写入记录，并将原文填回输入框重新编辑发送"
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
                              description: `${workTitle} · #${msg.id}`.slice(0, 100),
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
                    style={!isHuman && !isPushback && colors ? { borderColor: colors.border } : undefined}
                    className={`w-fit max-w-full text-left transition ${
                      isPushback
                        ? "rounded-2xl rounded-tl-sm border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)]/75 px-4 py-3"
                        : isHuman
                          ? "rounded-2xl rounded-tr-sm border border-[var(--user-bubble-border)] bg-[var(--user-bubble-bg)] px-4 py-2.5 shadow-[0_1px_2px_rgba(26,24,22,0.04)]"
                          : "rounded-2xl rounded-tl-sm border bg-[var(--bg-card)] px-4 py-3 shadow-[0_2px_10px_rgba(26,24,22,0.04)]"
                    }`}
                  >
                    {(() => {
                      const parsed = extractMessageAttachments(msg.content_md);
                      const stepParsed = !isHuman ? extractStepLines(parsed.text) : { steps: [], text: parsed.text };
                      const isEmptyAgentTurn =
                        !isHuman &&
                        stepParsed.steps.length === 0 &&
                        !stepParsed.text.trim() &&
                        parsed.docs.length === 0 &&
                        parsed.items.length === 0 &&
                        choices.length === 0;
                      return (
                        <>
                          {stepParsed.steps.length > 0 && <StepChecklist steps={stepParsed.steps} />}
                          {stepParsed.text && (
                            <MarkdownContent
                              text={stepParsed.text}
                              hasWorkRoot={Boolean(workRootPath)}
                              onRevealPath={(rawPath) => handleRevealPath(rawPath, msg.work_id)}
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
                                  workId={msg.work_id}
                                  id={item.id}
                                  alt={item.alt}
                                  onPreview={(url, alt) => setPreviewImage({ url, alt })}
                                />
                              ))}
                            </div>
                          )}
                        </>
                      );
                    })()}

                    {/* Inline Decision Card */}
                    {choices.length > 0 && (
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
                        {onRequestReview && <button type="button" className="review-button" onClick={e=>{e.stopPropagation();onRequestReview(msg);}}>{t.askReview}</button>}
                        {delivery.files.map(file => <code key={file} className="break-all rounded bg-[var(--bg-subtle)] px-1.5">{file}</code>)}
                        <button type="button" disabled={delivery.snapshot.pruned_at != null} className="ml-auto text-[var(--accent-primary)] disabled:opacity-60"
                          onClick={e => { e.stopPropagation(); onOpenDiff(delivery.snapshot.run_id); }}>{delivery.snapshot.pruned_at != null ? t.snapshotPruned : t.snapshotViewDiff}</button>
                      </div>
                    </section>
                  )}

                  {!isHuman && onReviewSaved && reviews.filter(r=>r.source_msg_id===msg.id || (!r.source_msg_id && r.source_run_id && r.source_run_id===msg.run_id))
                    .map(r=><div id={"review-"+r.id} tabIndex={-1} key={r.id} className="w-full"><ReviewCard review={r} head={currentHead} agents={agents} bound={workRootPath ?? false} onSaved={onReviewSaved}/></div>)}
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
                const cleanText = notice.text.replace(/^Error:\s*/i, "");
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
                const cls = isLimit
                  ? "border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
                  : "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]";
                return (
                  <div key={run.id} className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px] ${cls}`}>
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <div className="min-w-0 flex-1 break-words">
                      <span className="mr-1.5 font-semibold">
                        <AgentAvatar id={run.agent_id} label={agentDisplayName(run.agent_id, agents)} />
                      {agentDisplayName(run.agent_id, agents)} · {statusLabel(run.status, t)}
                      </span>
                      {run.error_text && (() => {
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
            const elapsedSec = Math.max(0, Math.floor((nowTick - run.started_at) / 1000));
            const elapsedLabel = elapsedSec >= 60 ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s` : `${elapsedSec}s`;
            const isQueued = run.status === "queued";
            return (
              <div key={run.id} className="flex items-start gap-3.5">
                <AgentAvatar id={run.agent_id} label={runAgentName} variant="badge" pulse />
                <div className="flex min-w-0 max-w-[85%] flex-1 flex-col items-start">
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
                          isQueued ? "text-[var(--text-muted)]" : "text-[var(--status-running)]"
                        }`}
                      >
                        <span>{statusLabel(run.status, t)}</span>
                        {!isQueued && (
                          <span className="font-mono text-[11px] tabular-nums opacity-80">· {elapsedLabel}</span>
                        )}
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
                          {effortDisplay(run.effort_level, t)}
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
                        <span>{isQueued ? statusLabel(run.status, t) : "正在思考与准备输出…"}</span>
                        {!isQueued && (
                          <span className="font-mono text-[11.5px] tabular-nums text-[var(--text-muted)]">
                            {elapsedLabel}
                          </span>
                        )}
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
              disabled={quoting || quoteTargets.length === 0}
              onClick={() => void submitQuote()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--text-primary)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
            >
              <Quote className="h-3.5 w-3.5" />
              <span>{quoteTargets.length === 0 ? t.quoteNeedTarget : t.quoteSendNow}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
