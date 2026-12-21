import { SideChat } from "./SideChat.tsx";
import { api, type SlashCommand, type Workflow } from "../lib/api.ts";
import { mentionIndex, scanMentions } from "@myai/shared/mentions";
import type { Message, Run, WritePolicy } from "@myai/shared/contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, ChevronUp, Clock, FileText, MessagesSquare, GripVertical, ImagePlus, Info, Pencil, Play, Quote, Scissors, Send, Shield, ShieldAlert, ShieldCheck, Split, Terminal, Workflow as WorkflowIcon, X, Zap } from "lucide-react";
import { useLang, useT } from "../lib/i18n.tsx";
import type { AgentHealth, AgentId, AgentInfo, RoomId, SendMessagePayload, WorkMode } from "../lib/api.ts";
import { agentColors, isAgentBlockedByFiles } from "../lib/agentTheme.ts";
import {
  appendDroppedFilePaths,
  findBlockedMainTargets,
  isUnsupportedExtractError,
  isWriteDisabledForTargets,
  resolveComposerTargets,
  resolveLocalFilePath,
  shouldPreferPastedText,
  steeringTarget,
  type DesktopFileBridge,
} from "../lib/composerRules.ts";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox.tsx";

type HumanIntent = "normal" | "redline" | "proposal" | "red_team" | "decision";

export type SendResult = boolean | { ok: boolean; runIds?: readonly string[] };

export interface PendingDraftImage {
  id: string;
  name: string;
  dataUrl: string;
}

export interface PendingDraftDoc {
  id: string;
  name: string;
  kind: "markdown" | "text" | "docx" | "pdf" | "pptx";
  text: string;
  chars: number;
  truncated: boolean;
  pasted?: boolean;
}

export interface PendingQuote {
  msgId: number;
  sourceLabel: string;
  excerpt: string;
  preview: string;
}

export interface QueuedComposerItem {
  id: string;
  preview: string;
  payload: SendMessagePayload;
  images?: readonly PendingDraftImage[];
  workflowGroup?: string;
  prerequisiteRunIds?: readonly string[];
  awaitingPredecessorDispatch?: boolean;
  editing?: boolean;
}

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const SOLO_CONCLUSION_PROMPT = [
  "请将本单间截至目前的讨论提炼为一份精简的阶段结论卡（供你后续进入圆桌时参考；若之前已有 `[阶段结论卡]`，请在上一份基础上增量更新，不要重复展开已被推翻的试错、报错日志与闲聊）。",
  "请严格以 `[阶段结论卡]` 作为第一行开头，总字数控制在 800 字以内，只包含以下三部分：",
  "1. **已确认结论**",
  "2. **关键改动与证据**（文件路径/提交/命令结果，无则写无）",
  "3. **未决问题与下一步**",
].join("\n");

interface ComposerProps {
  workId?: string;
  workRootPath: string | null;
  room: RoomId;
  hasSoloMessages?: boolean;
  hasSoloConclusion?: boolean;
  sentMainIdsVersion?: number;
  agents: readonly AgentInfo[];
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  sending: boolean;
  hasActiveRuns?: boolean;
  roomRuns?: readonly Run[];
  onSteer?: (runId: string, content: string, requestId: string, imageIds?:string[]) => Promise<boolean>;
  queuedMessages?: readonly QueuedComposerItem[];
  sendingQueueId?: string | null;
  canSendQueuedItem?: (item: QueuedComposerItem) => boolean;
  onQueueMessage?: (item: QueuedComposerItem) => void;
  onUpdateQueued?: (id: string, patch: Partial<QueuedComposerItem>) => void;
  onRemoveQueued?: (id: string) => void;
  onSendQueuedNow?: (id: string) => void;
  isReadOnlyMain: boolean;
  workMode?: WorkMode;
  workWritePolicy?: WritePolicy;
  onChangeWritePolicy?: (next: WritePolicy) => Promise<boolean | { ok: boolean; policy?: WritePolicy }> | void;
  sendShortcut?: "enter" | "ctrl_enter";
  chatMaxResponders?: number;
  onSend: (payload: SendMessagePayload) => Promise<SendResult>;
  onToggleBoard?: () => void;
  onOpenSnapshots?: () => void;
  onFork?: () => void;
  onCompact?: (summary?: string) => void;
  onOpenLedger?: () => void;
  onOpenSettings?: () => void;
  onOpenGuide?: () => void;
  onOpenUsage?: () => void;
  onOpenTerminal?: (agentId: AgentId) => void;
  onExportMarkdown?: () => void;
  onFocusSearch?: () => void;
  customSlashCommands?: readonly SlashCommand[];
  skillSlashCommands?: readonly { id: string; trigger: string; name: string; description: string; content_md: string }[];
  workflowsList?: readonly Workflow[];
  onChangeWorkMode?: (next: WorkMode) => void;
  onReorderMembers?: (orderedIds: AgentId[]) => Promise<void>;
  draftRestore?: {
    seq: number;
    workId: string;
    room: RoomId;
    text: string;
    images?: readonly PendingDraftImage[];
    docs?: readonly PendingDraftDoc[];
  } | null;
  onConsumeDraftRestore?: (seq: number) => void;
  initialDraft?: string;
  onDraftChange?: (text: string) => void;
  initialPendingImages?: readonly PendingDraftImage[];
  onPendingImagesChange?: (images: PendingDraftImage[]) => void;
  initialPendingDocs?: readonly PendingDraftDoc[];
  onPendingDocsChange?: (docs: PendingDraftDoc[]) => void;
  initialPendingQuote?: PendingQuote | null;
  onPendingQuoteChange?: (quote: PendingQuote | null) => void;
  soloHeaderSlot?: ReactNode;
}

export function Composer({
  workId,
  workRootPath,
  room,
  hasSoloMessages = false,
  hasSoloConclusion = false,
  sentMainIdsVersion = 0,
  agents,
  healthMap,
  sending,
  hasActiveRuns = false,
  roomRuns = [],
  onSteer,
  queuedMessages = [],
  sendingQueueId = null,
  canSendQueuedItem,
  onQueueMessage,
  onUpdateQueued,
  onRemoveQueued,
  onSendQueuedNow,
  isReadOnlyMain,
  workMode = "standard",
  workWritePolicy = "read_only",
  onChangeWritePolicy,
  sendShortcut = "enter",
  chatMaxResponders = 2,
  onSend,
  onToggleBoard,
  onOpenSnapshots,
  onOpenLedger,
  onFork,
  onCompact,
  onOpenSettings,
  onOpenGuide,
  onOpenUsage,
  onOpenTerminal,
  onExportMarkdown,
  onFocusSearch,
  customSlashCommands = [],
  skillSlashCommands = [],
  workflowsList = [],
  onChangeWorkMode,
  onReorderMembers,
  draftRestore,
  onConsumeDraftRestore,
  initialDraft = "",
  onDraftChange,
  initialPendingImages = [],
  onPendingImagesChange,
  initialPendingDocs = [],
  onPendingDocsChange,
  initialPendingQuote = null,
  onPendingQuoteChange,
  soloHeaderSlot,
}: ComposerProps) {
  const t = useT();
  const en = useLang() === "en";
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashNotice, setSlashNotice] = useState<{ kind: "unknown" | "info"; cmd?: string; message: string } | null>(null);
  const INTENTS: Array<{ key: HumanIntent; label: string; hint: string }> = [
    { key: "normal", label: t.normal, hint: t.intentNormalHint },
    { key: "redline", label: t.redline, hint: t.intentRedlineHint },
    { key: "proposal", label: t.proposal, hint: t.intentProposalHint },
    { key: "red_team", label: t.redTeam, hint: t.intentRedTeamHint },
  ];
  const [text, setText] = useState(initialDraft);
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const [intent, setIntent] = useState<HumanIntent>("normal");
  const [localWritePolicy, setLocalWritePolicy] = useState<WritePolicy>(workWritePolicy);
  const localWritePolicyRef = useRef<WritePolicy>(workWritePolicy);
  const workWritePolicyRef = useRef<WritePolicy>(workWritePolicy);
  workWritePolicyRef.current = workWritePolicy;
  const policySeqRef = useRef(0);
  const pendingPolicySaveRef = useRef<Promise<boolean> | null>(null);
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const permMenuRef = useRef<HTMLDivElement | null>(null);
  const effectivePolicy: WritePolicy = localWritePolicy;
  const accessMode: "read" | "write" = effectivePolicy === "read_only" ? "read" : "write";

  useEffect(() => {
    if (!pendingPolicySaveRef.current) {
      localWritePolicyRef.current = workWritePolicy;
      setLocalWritePolicy(workWritePolicy);
    }
  }, [workWritePolicy]);

  useEffect(() => {
    if (!permMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (permMenuRef.current && !permMenuRef.current.contains(e.target as Node)) {
        setPermMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [permMenuOpen]);

  const selectWritePolicy = async (next: WritePolicy) => {
    setPermMenuOpen(false);
    if (!pendingPolicySaveRef.current && next === localWritePolicyRef.current) return;
    const seq = ++policySeqRef.current;
    localWritePolicyRef.current = next;
    setLocalWritePolicy(next);
    if (onChangeWritePolicy) {
      const savePromise: Promise<boolean> = Promise.resolve()
        .then(async () => {
          const raw = await onChangeWritePolicy(next);
          if (raw && typeof raw === "object") {
            return { ok: raw.ok, policy: raw.policy };
          }
          return { ok: raw !== false, policy: undefined };
        })
        .then((res) => {
          if (policySeqRef.current === seq && !res.ok) {
            const fallback = res.policy ?? workWritePolicyRef.current;
            localWritePolicyRef.current = fallback;
            setLocalWritePolicy(fallback);
            return false;
          }
          return res.ok;
        })
        .catch(() => {
          if (policySeqRef.current === seq) {
            localWritePolicyRef.current = workWritePolicyRef.current;
            setLocalWritePolicy(workWritePolicyRef.current);
          }
          return false;
        })
        .finally(() => {
          if (policySeqRef.current === seq) {
            pendingPolicySaveRef.current = null;
          }
        });
      pendingPolicySaveRef.current = savePromise;
      await savePromise;
    }
  };
  const [draggedId, setDraggedId] = useState<AgentId | null>(null);
  const [dragOverId, setDragOverId] = useState<AgentId | null>(null);
  const [reordering, setReordering] = useState(false);
  const reorderingRef = useRef(false);
  const didDragRef = useRef(false);
  const [deepCheck,setDeepCheck]=useState(false);
  const [blindMode, setBlindMode] = useState(false);
  const dispatchModeStorageKey = `myai:dispatchMode:${workId ?? "default"}`;
  const readDispatchMode = (key: string): "serial" | "parallel" => {
    try {
      return window.localStorage.getItem(key) === "serial" ? "serial" : "parallel";
    } catch {
      return "parallel";
    }
  };
  const [dispatchMode, setDispatchMode] = useState<"serial" | "parallel">(() => readDispatchMode(dispatchModeStorageKey));
  useEffect(() => {
    setDispatchMode(readDispatchMode(dispatchModeStorageKey));
  }, [dispatchModeStorageKey]);
  const toggleDispatchMode = () => {
    setDispatchMode((prev) => {
      const next = prev === "parallel" ? "serial" : "parallel";
      try { window.localStorage.setItem(dispatchModeStorageKey, next); } catch { /* ignore */ }
      return next;
    });
  };
  const crossRoomStorageKey = room === "main" ? "myai:crossRoomNotes:main" : "myai:crossRoomNotes:solo";
  const [includeCrossRoomNotes, setIncludeCrossRoomNotes] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(crossRoomStorageKey) !== "false";
    } catch {
      return true;
    }
  });
  const toggleCrossRoomNotes = () => {
    setIncludeCrossRoomNotes((prev) => {
      const next = !prev;
      try { window.localStorage.setItem(crossRoomStorageKey, next ? "true" : "false"); } catch { /* ignore */ }
      return next;
    });
  };
  useEffect(()=>{setDeepCheck(false);},[workId,room,blindMode]);
  const [blindTargets, setBlindTargets] = useState<AgentId[]>([]);
  const pinnedTargetsKey = `myai:mainTargets:${workId ?? "default"}`;
  const [pinnedTargets, setPinnedTargets] = useState<AgentId[]>(() => {
    try {
      const raw = window.localStorage.getItem(pinnedTargetsKey);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is AgentId => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const savePinnedTargets = (next: AgentId[]) => {
    setPinnedTargets(next);
    try {
      window.localStorage.setItem(pinnedTargetsKey, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };
  const togglePinnedTarget = (id: AgentId) => {
    const valid = pinnedTargets.filter((x) => usableAgents.some((a) => a.agent_id === x));
    const next = valid.includes(id) ? valid.filter((x) => x !== id) : [...valid, id];
    savePinnedTargets(next);
  };
  const [allowUnenforcedRead, setAllowUnenforcedRead] = useState(false);
  const sentMainStorageKey = workId && room !== "main" ? `myai:sentMainIds:${workId}:${room}` : null;
  const readSentMainIds = (key: string | null): number[] => {
    if (!key) return [];
    try {
      const raw = window.localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === "number" && Number.isInteger(n)) : [];
    } catch {
      return [];
    }
  };
  const [sentMainIds, setSentMainIds] = useState<number[]>(() => readSentMainIds(sentMainStorageKey));
  useEffect(() => {
    setSentMainIds(readSentMainIds(sentMainStorageKey));
  }, [sentMainStorageKey, sentMainIdsVersion]);
  const [pendingSupplementIds, setPendingSupplementIds] = useState<number[]>([]);
  const queuedSupplementIds = useMemo(() => {
    if (room === "main" || queuedMessages.length === 0) return [];
    const sentSet = new Set(sentMainIds);
    const ids = new Set<number>();
    for (const q of queuedMessages) {
      if (q.payload.mode === "room" && q.payload.supplement_main_msg_ids?.length) {
        for (const id of q.payload.supplement_main_msg_ids) {
          if (!sentSet.has(id)) ids.add(id);
        }
      }
    }
    return [...ids].sort((a, b) => a - b);
  }, [room, queuedMessages, sentMainIds]);
  const [supplementModalMode, setSupplementModalMode] = useState<"pick" | "sent" | null>(null);
  const [mainMsgsForPicker, setMainMsgsForPicker] = useState<Message[] | null>(null);
  const [loadingMainMsgs, setLoadingMainMsgs] = useState(false);

  const openSupplementModal = async (mode: "pick" | "sent") => {
    if (!workId || room === "main") return;
    setSupplementModalMode(mode);
    setLoadingMainMsgs(true);
    try {
      const list = await api.listMessages(workId, "main");
      setMainMsgsForPicker(list.filter((m) => m.sender_kind !== "system" && m.content_md.trim().length > 0 && !m.content_md.startsWith("[已隐藏")));
    } catch {
      setMainMsgsForPicker([]);
    } finally {
      setLoadingMainMsgs(false);
    }
  };

  const [pendingImages, setPendingImages] = useState<PendingDraftImage[]>(() => [...initialPendingImages]);
  const onPendingImagesChangeRef = useRef(onPendingImagesChange);
  onPendingImagesChangeRef.current = onPendingImagesChange;
  const [pendingQuote, setPendingQuote] = useState<PendingQuote | null>(initialPendingQuote);
  const onPendingQuoteChangeRef = useRef(onPendingQuoteChange);
  onPendingQuoteChangeRef.current = onPendingQuoteChange;
  const [previewPendingImage, setPreviewPendingImage] = useState<LightboxImage | null>(null);
  const [pendingDocs, setPendingDocs] = useState<PendingDraftDoc[]>(() => [...initialPendingDocs]);
  const onPendingDocsChangeRef = useRef(onPendingDocsChange);
  onPendingDocsChangeRef.current = onPendingDocsChange;
  const [dragOver, setDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [capturingScreenshot, setCapturingScreenshot] = useState(false);
  const capturingScreenshotRef = useRef(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  const [workflowOpen, setWorkflowOpen] = useState(false);
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null);
  const [workflowsLoading, setWorkflowsLoading] = useState(false);
  const [workflowTopic, setWorkflowTopic] = useState("");
  const [workflowAgentOverrides, setWorkflowAgentOverrides] = useState<Record<string, AgentId[]>>({});
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  const [workflowSubmitting, setWorkflowSubmitting] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const editingQueueIdRef = useRef<string | null>(null);
  const onUpdateQueuedRef = useRef(onUpdateQueued);
  editingQueueIdRef.current = editingQueueId;
  onUpdateQueuedRef.current = onUpdateQueued;
  const workflowSubmittingRef = useRef(false);
  const workflowFetchSeqRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastRestoreSeqRef = useRef<number>(0);
  const handleCaptureScreenshot = async () => {
    if (!workId || capturingScreenshotRef.current || uploadingImage || pendingImages.length >= 4) return;
    capturingScreenshotRef.current = true;
    setCapturingScreenshot(true);
    setImageError(null);
    const targetWorkId = workId;
    try {
      const res = await api.captureScreenshot(targetWorkId);
      if (res.cancelled || !res.attachment) return;
      const preview = await api.getAttachment(targetWorkId, res.attachment.id);
      setPendingImages((prev) =>
        prev.length >= 4 || prev.some((item) => item.id === res.attachment!.id)
          ? prev
          : [...prev, { id: res.attachment!.id, name: res.attachment!.name, dataUrl: preview.data_url }],
      );
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (err) {
      setImageError(err instanceof Error ? err.message : t.captureScreenshotFailed);
    } finally {
      capturingScreenshotRef.current = false;
      setCapturingScreenshot(false);
    }
  };
  const handleCaptureScreenshotRef = useRef(handleCaptureScreenshot);
  handleCaptureScreenshotRef.current = handleCaptureScreenshot;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleCaptureScreenshotRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  useEffect(() => {
    if (!draftRestore || draftRestore.seq === lastRestoreSeqRef.current) return;
    if (draftRestore.workId !== workId || draftRestore.room !== room) return;
    lastRestoreSeqRef.current = draftRestore.seq;
    setText(draftRestore.text);
    setPendingImages(draftRestore.images ? [...draftRestore.images] : []);
    setPendingDocs(draftRestore.docs ? [...draftRestore.docs] : []);
    setSlashNotice(null);
    onConsumeDraftRestore?.(draftRestore.seq);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(draftRestore.text.length, draftRestore.text.length);
    });
  }, [draftRestore, workId, room, onConsumeDraftRestore]);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const MIN_H = 72;
    const MAX_H = 220;
    el.style.height = "auto";
    const nextH = text ? Math.min(Math.max(el.scrollHeight, MIN_H), MAX_H) : MIN_H;
    el.style.height = `${nextH}px`;
    if (backdropRef.current) {
      backdropRef.current.style.height = `${nextH}px`;
      backdropRef.current.scrollTop = el.scrollTop;
    }
  }, [text]);

  const memberNames = useMemo(() => mentionIndex(agents), [agents]);
  const mentions = useMemo(() => room === "main" && !blindMode ? scanMentions(text, memberNames) : [],
    [room, blindMode, text, memberNames]);
  // Even an unresolved name must suppress pinned recipients and implicit chat.
  const hasMentionInMain = mentions.length > 0;
  const mentionTokens = mentions.flatMap(({start, end, target}) => target ? [{start, end, target}] : []);
  const hasMentionHighlights = mentionTokens.length > 0;

  const editingItem = useMemo(
    () => (editingQueueId ? queuedMessages.find((q) => q.id === editingQueueId) ?? null : null),
    [editingQueueId, queuedMessages],
  );

  useEffect(() => {
    if (!editingQueueId) {
      onDraftChangeRef.current?.(text);
    }
  }, [text, editingQueueId]);

  useEffect(() => {
    if (!editingQueueId) {
      onPendingImagesChangeRef.current?.(pendingImages);
    }
  }, [pendingImages, editingQueueId]);

  useEffect(() => {
    if (!editingQueueId) {
      onPendingDocsChangeRef.current?.(pendingDocs);
    }
  }, [pendingDocs, editingQueueId]);

  useEffect(() => {
    if (!editingQueueId) {
      onPendingQuoteChangeRef.current?.(pendingQuote);
    }
  }, [pendingQuote, editingQueueId]);

  useEffect(() => {
    if (initialPendingQuote) {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [initialPendingQuote]);

  useEffect(() => {
    if (editingQueueId && !editingItem) {
      setEditingQueueId(null);
      setText("");
      setPendingImages([]);
      setImageError(null);
      setIntent("normal");
    }
  }, [editingQueueId, editingItem]);

  useEffect(() => {
    return () => {
      workflowFetchSeqRef.current += 1;
      if (editingQueueIdRef.current) {
        onUpdateQueuedRef.current?.(editingQueueIdRef.current, { editing: false });
      }
    };
  }, []);

  const openWorkflowMenu = () => {
    setWorkflowOpen((prev) => {
      const next = !prev;
      const seq = ++workflowFetchSeqRef.current;
      if (next) {
        setWorkflowError(null);
        setWorkflowsLoading(true);
        setWorkflows(null);
        api
          .listWorkflows()
          .then((list) => {
            if (workflowFetchSeqRef.current === seq) {
              setWorkflows(list);
              setWorkflowsLoading(false);
            }
          })
          .catch((err) => {
            if (workflowFetchSeqRef.current === seq) {
              setWorkflows([]);
              setWorkflowsLoading(false);
              setWorkflowError(err instanceof Error ? err.message : String(err));
            }
          });
      } else {
        setWorkflowsLoading(false);
      }
      if (next && !workflowTopic.trim() && text.trim()) {
        setWorkflowTopic(text.trim());
      }
      return next;
    });
  };

  const resolveWorkflowStepAgents = (wf: Workflow): AgentId[] => {
    const overrides = workflowAgentOverrides[wf.id];
    return wf.steps.map((step, i) => {
      const picked = overrides?.[i];
      if (picked) return picked;
      return step.agent_id;
    });
  };

  const blockedWorkflowAgents = (wf: Workflow) => [
    ...new Set(
      resolveWorkflowStepAgents(wf).filter(
        (id) => !agents.some((a) => a.agent_id === id) || isAgentBlockedByFiles(id, workRootPath, healthMap),
      ),
    ),
  ];

  const launchWorkflow = async (wf: Workflow) => {
    if (workflowSubmittingRef.current || sending || workflowsLoading) return;
    const topic = (workflowTopic.trim() || text.trim() || "基于当前房间已有讨论上下文").trim();
    if (!agents.length) return;
    const resolvedAgents = resolveWorkflowStepAgents(wf);
    const missing = blockedWorkflowAgents(wf);
    if (missing.length > 0) {
      setWorkflowError(`当前工作缺少或不可用成员：${missing.join("、")}，无法启动该流水线`);
      return;
    }
    setWorkflowError(null);
    const allowWrite = accessMode === "write" && !writeDisabled;
    const now = Date.now();
    const workflowGroup = `wfg-${wf.id}-${now}-${Math.random().toString(36).slice(2, 6)}`;
    const stepPayloads: QueuedComposerItem[] = wf.steps.map((step, idx) => {
      const targetId = resolvedAgents[idx]!;
      const matched = agents.find((a) => a.agent_id === targetId)!;
      const body = step.prompt_template.replaceAll("{topic}", topic);
      const content_md = `@${matched.agent_id} [${wf.name} · 阶段 ${idx + 1}/${wf.steps.length}：${step.title}]\n${body}`;
      const payload: SendMessagePayload = {
        mode: "main",
        content_md,
        intent: "normal",
        targets: [matched.agent_id],
        access_mode: step.access_mode === "write" && allowWrite ? "write" : "read",
      };
      return {
        id: `wf-${wf.id}-${idx}-${now}-${Math.random().toString(36).slice(2, 6)}`,
        preview: `[${idx + 1}/${wf.steps.length} ${step.title}] @${matched.agent_id}`,
        payload,
        workflowGroup,
      };
    });
    const [first, ...rest] = stepPayloads;
    if (!first) return;
    const usedWrite = stepPayloads.some((item) => item.payload.access_mode === "write");
    if (hasActiveRuns && onQueueMessage) {
      onQueueMessage(first);
      for (const item of rest) {
        onQueueMessage({ ...item, awaitingPredecessorDispatch: true });
      }
      setWorkflowOpen(false);
      setWorkflowTopic("");
      setText("");
      return;
    }
    workflowSubmittingRef.current = true;
    setWorkflowSubmitting(true);
    try {
      const res = await onSend(first.payload);
      const ok = typeof res === "boolean" ? res : res.ok;
      const stage1RunIds = typeof res === "boolean" ? undefined : res.runIds;
      if (!ok) return;
      rest.forEach((item, idx) => {
        if (idx === 0) {
          onQueueMessage?.({
            ...item,
            ...(stage1RunIds !== undefined ? { prerequisiteRunIds: stage1RunIds } : {}),
          });
        } else {
          onQueueMessage?.({ ...item, awaitingPredecessorDispatch: true });
        }
      });
      setWorkflowOpen(false);
      setWorkflowTopic("");
      setText("");
    } finally {
      workflowSubmittingRef.current = false;
      setWorkflowSubmitting(false);
    }
  };

  const inferImageMime = (file: File): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | null => {
    if (ALLOWED_IMAGE_MIMES.has(file.type)) {
      return file.type as "image/png" | "image/jpeg" | "image/webp" | "image/gif";
    }
    const lower = (file.name || "").toLowerCase();
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".gif")) return "image/gif";
    return null;
  };

  const attachFiles = async (files: FileList | File[]) => {
    if (!workId) return;
    setImageError(null);
    setAttachNotice(null);
    const list = Array.from(files);
    const desktopBridge = (window as Window & { myaiDesktop?: DesktopFileBridge }).myaiDesktop;
    const droppedPaths: { path: string; reason: "large" | "unsupported" }[] = [];
    const tryPathFallback = (file: File, reason: "large" | "unsupported"): boolean => {
      const localPath = resolveLocalFilePath(file, desktopBridge);
      if (!localPath) return false;
      droppedPaths.push({ path: localPath, reason });
      return true;
    };
    // React state in this handler is a snapshot for the whole batch.
    let imageSlots=4-pendingImages.length, docSlots=4-pendingDocs.length;
    for (const file of list) {
      const imageMime = inferImageMime(file);
      if (imageMime) {
        if (imageSlots <= 0) {
          setImageError(t.attachImageLimit);
          continue;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          if (tryPathFallback(file, "large")) continue;
          setImageError(t.attachImageTooLarge);
          continue;
        }
        setUploadingImage(true);
        try {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(new Error("读取图片失败"));
            reader.readAsDataURL(file);
          });
          const uploaded = await api.uploadAttachment(workId, {
            name: file.name || "screenshot.png",
            mime: imageMime,
            data_base64: dataUrl,
          });
          imageSlots--;
          setPendingImages((prev) =>
            prev.length >= 4 ? prev : [...prev, { id: uploaded.id, name: uploaded.name, dataUrl }],
          );
        } catch (err) {
          setImageError(err instanceof Error ? err.message : String(err));
        } finally {
          setUploadingImage(false);
        }
        continue;
      }

      if (file.size > 10 * 1024 * 1024) {
        if (tryPathFallback(file, "large")) continue;
        setImageError("单个文档不能超过 10 MB");
        continue;
      }
      if (docSlots <= 0) {
        setImageError("单条消息最多附带 4 份文档");
        continue;
      }
      setUploadingImage(true);
      try {
        const dataBase64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const raw = String(reader.result ?? "");
            const comma = raw.indexOf(",");
            resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
          };
          reader.onerror = () => reject(new Error("读取文档失败"));
          reader.readAsDataURL(file);
        });
        const extracted = await api.extractDocument(workId, {
          name: file.name || "document.txt",
          data_base64: dataBase64,
        });
        docSlots--;
        const docId = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        setPendingDocs((prev) => (prev.length >= 4 ? prev : [...prev, { id: docId, ...extracted }]));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isUnsupportedExtractError(msg) && tryPathFallback(file, "unsupported")) continue;
        setImageError(msg);
      } finally {
        setUploadingImage(false);
      }
    }
    if (droppedPaths.length > 0) {
      setText((prev) => appendDroppedFilePaths(prev, droppedPaths.map((p) => p.path)));
      const hasLarge = droppedPaths.some((p) => p.reason === "large");
      const hasUnsupported = droppedPaths.some((p) => p.reason === "unsupported");
      const reasonText = hasLarge && hasUnsupported
        ? "文件超过 10 MB 或暂不支持直接解析"
        : hasLarge
          ? "文件超过上限"
          : "该格式暂不支持直接解析";
      setAttachNotice(`已自动填入本地路径（${reasonText}，本机成员可直接读取）`);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  const attachFilesRef = useRef(attachFiles);
  attachFilesRef.current = attachFiles;

  useEffect(() => {
    if (!workId || isReadOnlyMain) return;
    const hasFiles = (dt: DataTransfer | null) =>
      Boolean(dt && (Array.from(dt.types ?? []).includes("Files") || (dt.files && dt.files.length > 0)));
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragOver(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragOver(false);
      if (e.dataTransfer?.files?.length) {
        void attachFilesRef.current(e.dataTransfer.files);
      }
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      dragDepthRef.current = 0;
      setDragOver(false);
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [workId, isReadOnlyMain]);

  const isMain = room === "main";
  const soloAgent = isMain ? null : agents.find((a) => a.agent_id === room) ?? null;

  const canReorder = isMain && !blindMode && agents.length >= 2 && Boolean(onReorderMembers);
  const reorderAgentTo = async (fromId: AgentId, toIndex: number) => {
    if (!onReorderMembers || reorderingRef.current) return;
    const ids = agents.map((a) => a.agent_id);
    const fromIndex = ids.indexOf(fromId);
    if (fromIndex < 0 || toIndex < 0 || toIndex >= ids.length || fromIndex === toIndex) return;
    const next = [...ids];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved!);
    reorderingRef.current = true;
    setReordering(true);
    try {
      await onReorderMembers(next);
    } finally {
      reorderingRef.current = false;
      setReordering(false);
    }
  };

  // Available member agents that are NOT blocked by unreachable shared files in bound-folder works
  const usableAgents = useMemo(
    () => agents.filter((a) => !isAgentBlockedByFiles(a.agent_id, workRootPath, healthMap)),
    [agents, workRootPath, healthMap],
  );

  useEffect(() => {
    setBlindTargets((prev) => {
      const valid = prev.filter((id) => usableAgents.some((a) => a.agent_id === id));
      if (valid.length >= 2) return valid;
      return usableAgents.slice(0, 2).map((a) => a.agent_id);
    });
  }, [usableAgents]);

  useEffect(() => {
    if (!isMain || isReadOnlyMain) setBlindMode(false);
  }, [isMain, isReadOnlyMain]);

  const effectivePinnedTargets = useMemo(
    () =>
      isMain && !blindMode
        ? usableAgents.filter((a) => pinnedTargets.includes(a.agent_id)).map((a) => a.agent_id)
        : [],
    [isMain, blindMode, pinnedTargets, usableAgents],
  );
  const allPinned =
    usableAgents.length > 0 && usableAgents.every((a) => effectivePinnedTargets.includes(a.agent_id));
  const toggleAllPinned = () => {
    if (allPinned) savePinnedTargets([]);
    else savePinnedTargets(usableAgents.map((a) => a.agent_id));
  };

  // Compute supported efforts & model selection capability strictly from actual target capabilities
  const relevantAgents = useMemo(() => {
    if (isMain && !blindMode && !hasMentionInMain && effectivePinnedTargets.length > 0) {
      return agents.filter((a) => effectivePinnedTargets.includes(a.agent_id));
    }
    return resolveComposerTargets({
      isMain,
      blindMode,
      blindTargets,
      soloAgent,
      text,
      agents,
      workMode,
    });
  }, [isMain, blindMode, blindTargets, soloAgent, text, agents, workMode, effectivePinnedTargets, hasMentionInMain]);

  const editLocksRead = Boolean(editingItem && editingItem.payload.access_mode !== "write");
  const writeDisabled = blindMode || editLocksRead || isWriteDisabledForTargets(relevantAgents, workRootPath);

  // Permission policy persists per-work; writeDisabled enforces effectiveAccess = "read" at submit time.

  const unenforcedSelected = useMemo(
    () =>
      blindMode
        ? agents.filter((a) => blindTargets.includes(a.agent_id) && !a.capabilities.canEnforceReadOnly)
        : [],
    [blindMode, agents, blindTargets],
  );

  useEffect(() => {
    if (unenforcedSelected.length === 0) setAllowUnenforcedRead(false);
  }, [unenforcedSelected.length]);

  const soloUnavailable = !isMain && soloAgent === null;
  const soloBlocked = !isMain && soloAgent !== null && isAgentBlockedByFiles(soloAgent.agent_id, workRootPath, healthMap);
  const anyAgentBlocked = useMemo(
    () => agents.some((a) => isAgentBlockedByFiles(a.agent_id, workRootPath, healthMap)),
    [agents, workRootPath, healthMap],
  );
  const blockedMainTargets = useMemo(() => {
    if (!isMain || blindMode) return [];
    const explicitTargets = editingItem?.payload.mode === "main" ? editingItem.payload.targets : undefined;
    if (explicitTargets?.length) {
      return agents.filter(
        (a) => explicitTargets.includes(a.agent_id) && isAgentBlockedByFiles(a.agent_id, workRootPath, healthMap),
      );
    }
    return findBlockedMainTargets(text, agents, workRootPath, healthMap, workMode);
  }, [isMain, blindMode, editingItem, text, agents, workRootPath, healthMap, workMode]);

  const toggleBlindTarget = (id: AgentId) => {
    setBlindTargets((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const inputDisabled = soloBlocked || soloUnavailable;
  const [cursor, setCursor] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [fileList, setFileList] = useState<{ root: string; work: string; paths: string[] } | null>(null);
  const updateCursor = (position: number) => {
    if (position === cursor) return;
    setCursor(position);
    setSuggestionIndex(0);
    setDismissed(false);
  };
  const nextCaret = useRef<number | null>(null);
  const token = !dismissed && !inputDisabled && !isReadOnlyMain && (workRootPath || (isMain && !blindMode))
    ? text.slice(0, cursor).match(/(?<![\w@])@([^\s@]*)$/)?.[1] : undefined;
  useEffect(() => {
    setFileList(null);
    if (!workId || !workRootPath) return;
    let current = true;
    api.listFiles(workId).then(paths => {
      if (current) setFileList({ work: workId, root: workRootPath, paths });
    }).catch(() => {});
    return () => { current = false; };
  }, [workId, workRootPath]);
  const suggestions = useMemo(() => {
    if (token === undefined) return [];
    const query = token.toLowerCase();
    const exact = memberNames.get(query);
    const options = agents.filter(a => [a.agent_id, a.label, ...(a.mention_aliases ?? [])]
      .some(name => name.toLowerCase().includes(query)))
      .sort((a,b) => Number(b.agent_id === exact) - Number(a.agent_id === exact))
      .map(a => ({ value: a.agent_id, label: a.label, file: false }));
    if (fileList && fileList.root === workRootPath && fileList.work === workId) {
      for (const path of fileList.paths) {
        const lower = path.toLowerCase();
        let pos = 0;
        for (const char of query) {
          pos = lower.indexOf(char, pos);
          if (pos < 0) break;
          pos++;
        }
        if (pos >= 0) options.push({ value: path, label: "", file: true });
        if (options.length >= 40) break;
      }
    }
    return options;
  }, [agents, memberNames, token, fileList, workRootPath, workId]);
  const activeSuggestion = Math.min(suggestionIndex, suggestions.length - 1);
  const suggestionTitle = workRootPath ? t.pathSuggestions : t.memberSuggestions;
  const insertSuggestion = (item: (typeof suggestions)[number]) => {
    if (token === undefined) return;
    const start = cursor - token.length - 1;
    // Inline code keeps literal paths (including @ and spaces) out of agent routing.
    const fence = item.file ? "`".repeat(1 + Math.max(0, ...(item.value.match(/`+/g) ?? []).map(s => s.length))) : "";
    const value = fence + "@" + item.value + fence;
    const tail = text.slice(cursor).replace(item.file ? /^\S*/ : /^[a-zA-Z0-9_-]*/, "");
    const inserted = text.slice(0, start) + value + (/^[\s，。！？、：；,.:;!?）)]/.test(tail) ? "" : " ");
    nextCaret.current = inserted.length;
    setText(inserted + tail);
    setDismissed(true);
    setCursor(inserted.length);
  };
  useLayoutEffect(() => {
    if (nextCaret.current !== null) {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = null;
    }
  }, [text]);
  const [side,setSide]=useState<{seed:string}|null>(null);
  const [sideMini,setSideMini]=useState(false);
  const allSlashCommands = useMemo(() => {
    const commands: Array<{
      cmd: string;
      desc: string;
      badge: "内置" | "工作流" | "技能" | "自定义";
      kind: "action" | "template";
      run: (arg?: string) => void;
    }> = [];
    const seen = new Set<string>();
    const add = (item: (typeof commands)[number]) => {
      const key = item.cmd.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      commands.push(item);
    };
    if (workId) for (const cmd of ["/side","/btw"]) add({
      cmd,desc:en?"Ask separately without interrupting":"独立旁聊，不影响主任务",badge:"内置",kind:"template",
      run:arg=>{
        if (side || editingItem || blindMode || pendingImages.length || pendingDocs.length || pendingQuote) {
          setSlashNotice({kind:"info",message:en?"Close the other side chat and use plain text outside blind or edit mode.":"请先关闭已有旁聊，退出盲答或编辑，并移除附件与引用。"});
          return;
        }
        setSideMini(false);
        setSide({seed:arg??""});
        setText("");
        setSlashNotice(null);
      },
    });
    const isSoloCli = Boolean(soloAgent && soloAgent.driver !== "openai-api");
    if (onToggleBoard) add({ cmd: "/board", desc: t.slashCmdBoard, badge: "内置", kind: "action", run: onToggleBoard });
    if (onOpenLedger) add({ cmd: "/ledger", desc: t.slashCmdLedger, badge: "内置", kind: "action", run: onOpenLedger });
    if (workRootPath && onOpenSnapshots) add({ cmd: "/snapshots", desc: t.slashCmdSnapshots, badge: "内置", kind: "action", run: onOpenSnapshots });
    add({
      cmd: "/usage",
      desc: isSoloCli ? `查看 ${soloAgent!.label} 额度 / 打开原生终端` : "查看各引擎额度与用量",
      badge: "内置",
      kind: "action",
      run: () => {
        if (onOpenUsage) onOpenUsage();
        else if (onOpenSettings) onOpenSettings();
        setSlashNotice({
          kind: "info",
          message: isSoloCli
            ? `已刷新额度。若需查看 ${soloAgent!.label} 终端实时限额，可点右侧打开原生终端。`
            : "已刷新各引擎额度状态。",
        });
      },
    });
    add({
      cmd: "/status",
      desc: "查看额度与引擎状态（同 /usage）",
      badge: "内置",
      kind: "action",
      run: () => {
        if (onOpenUsage) onOpenUsage();
        else if (onOpenSettings) onOpenSettings();
        setSlashNotice({
          kind: "info",
          message: isSoloCli
            ? `已刷新状态。若需在 ${soloAgent!.label} 终端执行 /status，可点右侧打开原生终端。`
            : "已刷新各引擎状态与额度。",
        });
      },
    });
    if (isSoloCli && soloAgent) {
      add({
        cmd: "/terminal",
        desc: `打开 ${soloAgent.label} 原生终端（可执行 /usage、/status 等）`,
        badge: "内置",
        kind: "action",
        run: () => {
          if (onOpenTerminal) onOpenTerminal(soloAgent.agent_id);
          else void api.launchLogin(soloAgent.agent_id, "interactive").catch(() => onOpenSettings?.());
        },
      });
    }
    if (onExportMarkdown) add({ cmd: "/export", desc: "导出当前房间记录为 Markdown", badge: "内置", kind: "action", run: onExportMarkdown });
    if (onFocusSearch) add({ cmd: "/search", desc: "搜索当前房间历史消息", badge: "内置", kind: "action", run: onFocusSearch });
    if (isMain && usableAgents.length >= 2) {
      add({ cmd: "/blind", desc: t.slashCmdBlind, badge: "内置", kind: "action", run: () => setBlindMode(v => !v) });
    }
    if (onChangeWorkMode) {
      add({ cmd: "/standard", desc: t.slashCmdModeStandard, badge: "内置", kind: "action", run: () => onChangeWorkMode("standard") });
      add({ cmd: "/chat", desc: t.slashCmdModeChat, badge: "内置", kind: "action", run: () => onChangeWorkMode("chat") });
      add({ cmd: "/autonomous", desc: t.slashCmdModeAuto, badge: "内置", kind: "action", run: () => onChangeWorkMode("autonomous") });
    }
    if (onFork) add({ cmd: "/fork", desc: t.slashFork, badge: "内置", kind: "action", run: onFork });
    if (onCompact) add({ cmd: "/compact", desc: t.slashCmdCompact, badge: "内置", kind: "action", run: (arg) => onCompact(arg?.trim() || undefined) });
    if (onOpenSettings) add({ cmd: "/settings", desc: t.slashCmdSettings, badge: "内置", kind: "action", run: onOpenSettings });
    if (onOpenGuide) add({ cmd: "/guide", desc: "查看完整用法说明（单间隔离与盲答原理）", badge: "内置", kind: "action", run: onOpenGuide });
    add({
      cmd: "/help",
      desc: "查看当前可用斜杠命令说明",
      badge: "内置",
      kind: "action",
      run: () => {
        setSlashNotice({
          kind: "info",
          message: "输入 / 可唤出内置命令、工作流、技能与自定义模板；在设置 →「斜杠命令」或「技能」中可新增自己的 /命令。",
        });
      },
    });
    const expandTemplate = (tpl: string, arg?: string) => {
      const cleanedArg = (arg ?? "").trim();
      const expanded = tpl.includes("{input}")
        ? tpl.replaceAll("{input}", cleanedArg)
        : cleanedArg
          ? `${tpl}\n\n${cleanedArg}`
          : tpl;
      setText(expanded);
      setSlashNotice(null);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(expanded.length, expanded.length);
      });
    };
    for (const custom of customSlashCommands) {
      add({
        cmd: "/" + custom.trigger,
        desc: custom.description || custom.template.replace(/\s+/g, " ").slice(0, 48),
        badge: "自定义",
        kind: "template",
        run: (arg) => expandTemplate(custom.template, arg),
      });
    }
    for (const sk of skillSlashCommands) {
      add({
        cmd: "/" + sk.trigger,
        desc: sk.description || sk.name,
        badge: "技能",
        kind: "template",
        run: (arg) => expandTemplate(sk.content_md, arg),
      });
    }
    if (isMain) {
      for (const wf of workflowsList) {
        add({
          cmd: "/" + wf.id,
          desc: `工作流：${wf.name}`,
          badge: "工作流",
          kind: "action",
          run: (arg) => {
            if (arg?.trim()) setWorkflowTopic(arg.trim());
            setWorkflowOpen(true);
            setWorkflows((prev) => prev ?? [...workflowsList]);
          },
        });
      }
    }
    return commands;
  }, [
    workId, en, side, editingItem, blindMode, pendingImages.length, pendingDocs.length, pendingQuote,
    soloAgent, onOpenUsage, onOpenTerminal, onExportMarkdown, onFocusSearch,
    onToggleBoard, onOpenLedger, workRootPath, onOpenSnapshots, isMain,
    usableAgents.length, onChangeWorkMode, onFork, onCompact, onOpenSettings, onOpenGuide, t,
    customSlashCommands, skillSlashCommands, workflowsList,
  ]);
  const matched = useMemo(() => {
    if (inputDisabled || isReadOnlyMain || !/^\/[a-zA-Z0-9_-]*$/.test(text)) return [];
    const query = text.slice(1).toLowerCase();
    return allSlashCommands.filter(item =>
      item.cmd.slice(1).toLowerCase().includes(query) || item.desc.toLowerCase().includes(query),
    );
  }, [inputDisabled, isReadOnlyMain, text, allSlashCommands]);
  const activeIdx = Math.min(slashIndex, Math.max(0, matched.length - 1));
  const executeCommand = (item: (typeof allSlashCommands)[number], arg?: string) => {
    setSlashIndex(0);
    if (item.kind === "action") {
      setText("");
      item.run(arg);
    } else {
      item.run(arg);
    }
  };

  if (isReadOnlyMain) {
    return (
      <div className="shrink-0 border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-6 py-4">
        <div className="mx-auto flex max-w-[var(--chat-width)] items-center gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] px-4 py-3 text-[12.5px] text-[var(--text-secondary)]">
          <Info className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
          <span>{t.historicalMainReadOnlyBanner}</span>
        </div>
      </div>
    );
  }

  const steeringBusy = useRef(false);
  const lastAttempt = useRef<{ run: string; content: string; id: string } | null>(null);
  const imgLinks = pendingImages.map((img) => `![${img.name.replace(/[\[\]\r\n]/g, "")}](myai-attachment://${img.id})`).join("\n");
  const steerContent = [text.trim(),imgLinks].filter(Boolean).join("\n\n");
  const steerCandidate = hasActiveRuns && onSteer && onQueueMessage && !editingItem && !blindMode &&
    intent === "normal" && !pendingDocs.length && !pendingQuote &&
    !pendingSupplementIds.length && steerContent.length <= 32000
    ? steeringTarget(roomRuns, isMain, text, effectivePinnedTargets, relevantAgents) : undefined;
  const steer = !pendingImages.length || steerCandidate?.steer_images ? steerCandidate : undefined;
  const chooseSteerTarget = isMain && !blindMode && !editingItem && !hasMentionInMain &&
    effectivePinnedTargets.length === 0 && roomRuns.some(r => r.status === "running" && r.steerable) &&
    roomRuns.filter(r => r.status === "running" || r.status === "starting").length > 1;
  const steerLabel = agents.find(a => a.agent_id === steer?.agent_id)?.label ?? steer?.agent_id;
  const canSubmit =
    !sending &&
    !uploadingImage &&
    !reordering &&
    (text.trim().length > 0 || pendingImages.length > 0 || pendingDocs.length > 0 || pendingQuote !== null) &&
    !soloUnavailable &&
    !soloBlocked &&
    blockedMainTargets.length === 0 &&
    (!blindMode || (blindTargets.length >= 2 && (unenforcedSelected.length === 0 || (!deepCheck && allowUnenforcedRead))));

  const buildPayload = (): { payload: SendMessagePayload; preview: string } | null => {
    const trimmed = text.trim();
    const docBlocks = pendingDocs
      .map((doc) => {
        const maxTicks = Math.max(2, ...(doc.text.match(/`+/g) ?? []).map((s) => s.length));
        const fence = "`".repeat(maxTicks + 1);
        const langTag = doc.kind === "markdown" ? "markdown" : "text";
        const header = `[附带文档：${doc.name}（共 ${doc.chars} 字${doc.truncated ? "，已截断至前 24000 字" : ""}）]`;
        return `${header}\n${fence}${langTag}\n${doc.text}\n${fence}`;
      })
      .join("\n\n");
    const quoteBlock =
      pendingQuote && !isMain && !blindMode
        ? `> [来自 ${pendingQuote.sourceLabel} · #${pendingQuote.msgId}]\n${pendingQuote.excerpt
            .split(/\r?\n/)
            .map((line) => `> ${line}`)
            .join("\n")}`
        : "";
    const content_md = [quoteBlock, trimmed, docBlocks, imgLinks].filter(Boolean).join("\n\n");
    if (!content_md) return null;
    const latestAccessMode: "read" | "write" = localWritePolicyRef.current === "read_only" ? "read" : "write";
    const effectiveAccess = writeDisabled ? "read" : latestAccessMode;
    const common = { content_md, intent };
    const preview =
      (pendingQuote && !isMain && !blindMode
        ? `[引用 #${pendingQuote.msgId}] ${trimmed || pendingQuote.preview}`
        : trimmed) ||
      [...pendingDocs.map((d) => `[文档] ${d.name}`), ...pendingImages.map((img) => `[图片] ${img.name}`)].join(" ");
    if (blindMode) {
      return {
        preview,
        payload: {
          ...common,
          mode: "blind",
          targets: blindTargets,
          ...(deepCheck && {deep_check:true}),
          access_mode: "read",
          ...(allowUnenforcedRead ? { allow_unenforced_read: true } : {}),
        },
      };
    }
    if (isMain) {
      const usePinned = !hasMentionInMain && effectivePinnedTargets.length > 0;
      return {
        preview,
        payload: {
          ...common,
          mode: "main",
          access_mode: effectiveAccess,
          ...(usePinned ? { targets: effectivePinnedTargets } : {}),
          ...(dispatchMode === "parallel" ? { dispatch_mode: "parallel" as const } : {}),
          ...(includeCrossRoomNotes ? {} : { include_cross_room_notes: false }),
        },
      };
    }
    if (soloAgent) {
      return {
        preview,
        payload: {
          ...common,
          mode: "room",
          room: soloAgent.agent_id,
          access_mode: effectiveAccess,
          ...(pendingQuote ? { quoted_msg_id: pendingQuote.msgId } : {}),
          ...(pendingSupplementIds.length > 0 ? { supplement_main_msg_ids: pendingSupplementIds } : {}),
        },
      };
    }
    return null;
  };

  const handleSubmit = async (forceLiteralSlash = false, queueInstead = false) => {
    if (!canSubmit || reorderingRef.current) return;
    const trimmed = text.trim();
    const sideCommand=/^(\/(?:side|btw))(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (workId && sideCommand && !forceLiteralSlash) {
      allSlashCommands.find(item=>item.cmd===sideCommand[1]!.toLowerCase())!.run(sideCommand[2]);
      return;
    }
    if (!forceLiteralSlash && !editingItem && pendingImages.length === 0 && pendingDocs.length === 0) {
      const slashMatch = /^(\/[a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
      if (slashMatch) {
        const rawCmd = slashMatch[1]!.toLowerCase();
        const arg = slashMatch[2];
        const exact = allSlashCommands.find((c) => c.cmd.toLowerCase() === rawCmd);
        if (exact) {
          executeCommand(exact, arg);
          return;
        }
        setSlashNotice({
          kind: "unknown",
          cmd: rawCmd,
          message: `未识别的斜杠命令 ${rawCmd}。原生 CLI 命令（如 /usage、/status、/compact）请在原生终端执行，避免误发给 AI 消耗额度。`,
        });
        return;
      }
    }
    setSlashNotice(null);
    while (pendingPolicySaveRef.current) {
      const savedOk = await pendingPolicySaveRef.current;
      if (savedOk === false) return;
    }
    const built = buildPayload();
    if (!built) return;
    const effectiveAccess = writeDisabled ? "read" : (localWritePolicyRef.current === "read_only" ? "read" : "write");
    if (editingItem) {
      const lockedAccess = editingItem.payload.access_mode === "write" ? effectiveAccess : "read";
      const updatedPayload: SendMessagePayload =
        editingItem.payload.mode === "blind"
          ? {
              ...editingItem.payload,
              content_md: built.payload.content_md,
              intent,
            }
          : {
              ...editingItem.payload,
              content_md: built.payload.content_md,
              intent,
              access_mode: lockedAccess,
            };
      if (onUpdateQueued) {
        onUpdateQueued(editingItem.id, {
          preview: built.preview,
          payload: updatedPayload,
          images: pendingImages.length > 0 ? pendingImages.map(({ id, name, dataUrl }) => ({ id, name, dataUrl })) : editingItem.images,
          editing: false,
        });
      }
      setEditingQueueId(null);
      setText("");
      setPendingImages([]);
      setPendingDocs([]);
      setImageError(null);
      setAttachNotice(null);
      return;
    }
    if (steeringBusy.current) return;
    if (steer && onSteer && !queueInstead) {
      steeringBusy.current = true;
      try {
        if (lastAttempt.current?.run !== steer.id || lastAttempt.current.content !== steerContent) {
          lastAttempt.current = { run: steer.id, content: steerContent,
            id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}` };
        }
        const images=pendingImages.map(image=>image.id);
        const sent=images.length ? await onSteer(steer.id,steerContent,lastAttempt.current.id,images)
          : await onSteer(steer.id,steerContent,lastAttempt.current.id);
        if (sent) {
          lastAttempt.current = null;
          if (images.length) setPendingImages(current=>current.filter(image=>!images.includes(image.id)));
          setText(current => current === text ? "" : current);
        }
      } finally { steeringBusy.current = false; }
      return;
    }
    if (hasActiveRuns && onQueueMessage && !blindMode) {
      if (steer && built.payload.mode === "main" && !hasMentionInMain && !built.payload.targets)
        built.payload.targets = [steer.agent_id];
      onQueueMessage({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        preview: built.preview,
        payload: built.payload,
        ...(pendingImages.length > 0
          ? { images: pendingImages.map(({ id, name, dataUrl }) => ({ id, name, dataUrl })) }
          : {}),
      });
      setText("");
      setPendingImages([]);
      setPendingDocs([]);
      setPendingQuote(null);
      if (pendingSupplementIds.length > 0) {
        setPendingSupplementIds([]);
      }
      setImageError(null);
      setAttachNotice(null);
      return;
    }
    const res = await onSend(built.payload);
    if(built.payload.mode==="blind")setDeepCheck(false);
    const ok = typeof res === "boolean" ? res : res.ok;
    if (ok) {
      setText("");
      setPendingImages([]);
      setPendingDocs([]);
      setPendingQuote(null);
      if (pendingSupplementIds.length > 0) {
        setPendingSupplementIds([]);
      }
      setImageError(null);
      setAttachNotice(null);
    }
  };

  const writeActive = !blindMode && !writeDisabled && accessMode === "write";
  const activeIntentHint = intent !== "normal" ? INTENTS.find((item) => item.key === intent)?.hint : null;

  const placeholder = blindMode
    ? t.composerBlindPlaceholder
    : isMain
      ? t.composerMainPlaceholder
      : t.composerSoloPlaceholder;

  return (
    <div className="chat-composer shrink-0 bg-[var(--bg-canvas)] px-6 pt-2 pb-2">
      <div className="mx-auto max-w-[var(--chat-width)]">
        {soloBlocked && (
          <div className="mb-2.5 flex items-center gap-2 rounded-xl border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-2 text-[12px] text-[var(--status-err)]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{t.filesUnreachableBlock}</span>
          </div>
        )}
        {blockedMainTargets.length > 0 && (
          <div className="mb-2.5 flex items-center gap-2 rounded-xl border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-2 text-[12px] text-[var(--status-err)]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {t.blockedMentionPrefix}
              {blockedMainTargets.map((a) => a.label).join(" / ")}
            </span>
          </div>
        )}

        {/* Queued Messages Strip */}
        {queuedMessages.length > 0 && (
          <div className="mb-2 space-y-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 py-2">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
              <Clock className="h-3 w-3 text-[var(--accent-primary)]" />
              <span>{t.queueHeader}</span>
            </div>
            {queuedMessages.map((q, i) => (
              <div
                key={q.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[12px]"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">#{i + 1}</span>
                  {q.images && q.images.length > 0 ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                      {q.images.slice(0, 3).map((img) => (
                        <button
                          key={img.id}
                          type="button"
                          title={img.name}
                          onClick={() => setPreviewPendingImage({ url: img.dataUrl, alt: img.name })}
                          className="h-4 w-4 cursor-pointer overflow-hidden rounded border border-[var(--border-hairline)]"
                        >
                          <img src={img.dataUrl} alt={img.name} className="h-full w-full object-cover" />
                        </button>
                      ))}
                      <span>{q.images.length} 张图</span>
                    </span>
                  ) : (() => {
                    const count = (q.payload.content_md.match(/!\[[^\]]*\]\(attachment:\/\/[a-zA-Z0-9_-]+\)/g) ?? []).length;
                    return count > 0 ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                        <ImagePlus className="h-3 w-3" />
                        <span>{count} 张图</span>
                      </span>
                    ) : null;
                  })()}
                  <span className="truncate text-[var(--text-primary)]">{q.preview}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {onSendQueuedNow && (
                    <button
                      type="button"
                      disabled={
                        Boolean(q.editing) ||
                        sendingQueueId === q.id ||
                        (canSendQueuedItem ? !canSendQueuedItem(q) : false)
                      }
                      title={t.queueSendNow}
                      onClick={() => onSendQueuedNow(q.id)}
                      className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Play className="h-3 w-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={sendingQueueId === q.id || sending}
                    title={t.queueEdit}
                    onClick={() => {
                      if (sendingQueueId === q.id || sending) return;
                      if (editingQueueId && editingQueueId !== q.id) {
                        onUpdateQueued?.(editingQueueId, { editing: false });
                      }
                      if (onUpdateQueued) {
                        onUpdateQueued(q.id, { editing: true });
                        setEditingQueueId(q.id);
                      } else {
                        onRemoveQueued?.(q.id);
                      }
                      setText(q.payload.content_md);
                      setIntent((q.payload.intent as HumanIntent | undefined) ?? "normal");
                      textareaRef.current?.focus();
                    }}
                    className={`cursor-pointer rounded p-1 hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-40 ${
                      q.editing ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    disabled={sendingQueueId === q.id}
                    title={t.queueRemove}
                    onClick={() => {
                      if (sendingQueueId === q.id) return;
                      if (editingQueueId === q.id) {
                        setEditingQueueId(null);
                        setText("");
                      }
                      onRemoveQueued?.(q.id);
                    }}
                    className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--status-err)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Elevated Floating Composer Card */}
        <div
          data-write-active={writeActive ? "true" : "false"}
          className={`relative rounded-2xl border transition ${
            dragOver
              ? "border-dashed border-[var(--accent-primary)] bg-[var(--accent-soft)]/30 ring-2 ring-[var(--accent-primary)]/25"
              : "border-[var(--border-strong)] bg-[var(--bg-card)] shadow-[0_3px_14px_#14263c09] focus-within:border-[var(--accent-primary)]"
          }`}
        >
          {dragOver && (
            <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-2xl bg-[var(--bg-card)]/90 backdrop-blur-[1px]">
              <div className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--accent-primary)] bg-[var(--accent-soft)] px-4 py-2.5 text-[13px] font-medium text-[var(--accent-primary)]">
                <FileText className="h-4 w-4" />
                <span>松手即可附带图片 / Markdown / Word (.docx) / PPT (.pptx) / PDF</span>
              </div>
            </div>
          )}
          {/* Slash Command & Path Suggestions Palette */}
          {suggestions.length > 0 && (
            <div role="listbox" aria-label={suggestionTitle} className="furrow-card absolute inset-x-3 bottom-full z-30 mb-2 overflow-hidden rounded-xl bg-[var(--bg-card)]">
              <div className="bg-[var(--ink-header)] px-3 py-1.5 font-mono text-[12px] text-white">{suggestionTitle} · {t.slashKeys}</div>
              <div className="max-h-56 overflow-auto">
                {suggestions.map((item, i) => <button type="button" role="option" key={String(item.file) + item.value}
                  aria-selected={i === activeSuggestion} ref={el => { if (el && i === activeSuggestion) el.scrollIntoView({block:"nearest"}); }}
                  onMouseDown={e => { if (e.button === 0) e.preventDefault(); }} onClick={() => insertSuggestion(item)}
                  className="block w-full truncate px-3 py-1.5 text-left font-mono text-[12px] aria-selected:bg-[var(--accent-soft)]">
                  @{item.value}{item.label && item.label.toLowerCase() !== item.value && <span className="ml-2 text-[var(--text-muted)]">{item.label}</span>}
                </button>)}
              </div>
            </div>
          )}
          {matched.length > 0 && (
            <div
              role="listbox"
              aria-label={t.slashHint}
              className="furrow-card absolute right-3 bottom-full left-3 z-30 mb-2 overflow-hidden rounded-xl bg-[var(--bg-card)]"
            >
              <div className="flex items-center justify-between bg-[var(--ink-header)] px-3 py-1.5 font-mono text-[11.5px] text-white/85">
                <span>{t.slashTitle}</span>
                <span>{t.slashKeys}</span>
              </div>
              <div className="max-h-60 divide-y divide-[var(--border-hairline)] overflow-y-auto">
                {matched.map((item, i) => (
                  <button
                    key={item.cmd}
                    type="button"
                    role="option"
                    aria-selected={i === activeIdx}
                    onClick={() => executeCommand(item)}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[12.5px] transition ${
                      i === activeIdx
                        ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                        : "hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                    }`}
                  >
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono font-semibold text-[var(--accent-primary)]">{item.cmd}</span>
                      {item.badge !== "内置" && (
                        <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                          {item.badge}
                        </span>
                      )}
                    </span>
                    <span className="truncate text-[12px] text-[var(--text-secondary)]">{item.desc}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Top Mention / Blind Strip (main room) or Solo Engine Settings Strip (solo room) */}
          {!isMain && soloHeaderSlot && (
            <div
              data-solo-engine-bar
              className="flex flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border-hairline)]/70 px-3.5 py-1.5"
            >
              {soloHeaderSlot}
            </div>
          )}
          {isMain && (
            <div className="recipients flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)]/70 px-3.5 py-2">
              {agents.length >= 2 && (
                <button
                  type="button"
                  title={t.blindDispatchHint}
                  disabled={usableAgents.length < 2}
                  onClick={() => setBlindMode((v) => !v)}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    blindMode
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                      : "border-transparent bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <Split className="h-3 w-3" />
                  <span>{t.blindDispatch}</span>
                </button>
              )}

              {!blindMode && agents.length >= 2 && (
                <button
                  type="button"
                  data-dispatch-mode={dispatchMode}
                  title={dispatchMode === "parallel" ? t.dispatchParallelHint : t.dispatchSerialHint}
                  onClick={toggleDispatchMode}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] font-medium transition ${
                    dispatchMode === "parallel"
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                      : "border-transparent bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <Zap className="h-3 w-3" />
                  <span>{dispatchMode === "parallel" ? t.dispatchParallel : t.dispatchSerial}</span>
                </button>
              )}

              {!blindMode && agents.length >= 2 && dispatchMode === "parallel" && effectivePolicy !== "read_only" && (
                <span
                  data-parallel-write-hint
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--status-warn)]"
                >
                  写入防冲突将依次执行，切「仅可查看」可真并行
                </span>
              )}

              {!blindMode && agents.length >= 2 && (
                <div className="relative">
                  <button
                    type="button"
                    title={t.workflowBtnHint}
                    onClick={openWorkflowMenu}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] font-medium transition ${
                      workflowOpen
                        ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                        : "border-transparent bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <WorkflowIcon className="h-3 w-3" />
                    <span>{t.workflowBtn}</span>
                  </button>
                  {workflowOpen && (
                    <div
                      data-popup
                      className="furrow-card absolute bottom-full left-0 z-30 mb-2 w-80 space-y-2.5 rounded-xl bg-[var(--bg-card)] p-3"
                    >
                      <div className="flex items-center justify-between text-[12px] font-semibold text-[var(--text-primary)]">
                        <span>{t.workflowBtn}</span>
                        <button
                          type="button"
                          onClick={() => setWorkflowOpen(false)}
                          className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <input
                        type="text"
                        value={workflowTopic}
                        onChange={(e) => setWorkflowTopic(e.target.value)}
                        placeholder={t.workflowTopicPlaceholder}
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[12px] outline-none focus:border-[var(--accent-primary)]"
                      />
                      {workflowError && (
                        <div role="alert" className="rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-2.5 py-1.5 text-[11px] text-[var(--status-err)]">
                          {workflowError}
                        </div>
                      )}
                      {workflowsLoading ? (
                        <div className="py-4 text-center text-[12px] text-[var(--text-muted)]">{t.checking}</div>
                      ) : (
                      <div className="max-h-56 space-y-1.5 overflow-y-auto">
                        {(workflows ?? []).map((wf) => {
                          const resolved = resolveWorkflowStepAgents(wf);
                          const missing = blockedWorkflowAgents(wf);
                          return (
                          <div
                            key={wf.id}
                            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)]/60 p-2 text-[12px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-semibold text-[var(--text-primary)]">{wf.name}</span>
                              <button
                                type="button"
                                disabled={workflowsLoading || workflowSubmitting || sending || !agents.length || missing.length > 0}
                                title={missing.length > 0 ? `缺少或不可用成员：${missing.join("、")}` : undefined}
                                onClick={() => void launchWorkflow(wf)}
                                className="shrink-0 cursor-pointer rounded-md bg-[var(--accent-primary)] px-2 py-0.5 text-[11px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                {workflowSubmitting ? t.sending : t.workflowRunBtn}
                              </button>
                            </div>
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                              {wf.steps.map((s, i) => {
                                const assigned = resolved[i] ?? s.agent_id;
                                const blocked =
                                  !agents.some((a) => a.agent_id === assigned) ||
                                  isAgentBlockedByFiles(assigned, workRootPath, healthMap);
                                return (
                                  <span
                                    key={i}
                                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 ${
                                      blocked
                                        ? "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]"
                                        : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)]"
                                    }`}
                                  >
                                    <span>{i + 1}.{s.title}</span>
                                    <select
                                      aria-label={`${wf.name} 阶段 ${i + 1} 引擎`}
                                      value={assigned}
                                      onChange={(e) => {
                                        const nextId = e.target.value as AgentId;
                                        setWorkflowAgentOverrides((prev) => {
                                          const base = [...(prev[wf.id] ?? resolved)];
                                          base[i] = nextId;
                                          return { ...prev, [wf.id]: base };
                                        });
                                      }}
                                      className="cursor-pointer rounded bg-transparent font-medium text-[var(--text-primary)] outline-none"
                                    >
                                      {!agents.some((a) => a.agent_id === assigned) && (
                                        <option value={assigned}>@{assigned}（缺席，请切换）</option>
                                      )}
                                      {agents.map((a) => (
                                        <option key={a.agent_id} value={a.agent_id}>
                                          @{a.label}
                                        </option>
                                      ))}
                                    </select>
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                          );
                        })}
                      </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {!blindMode && (
                <>
                  {canReorder && (
                    <span
                      title={t.replyOrderHint}
                      className="order-caption select-none text-[11.5px] font-medium text-[var(--text-muted)]"
                    >
                      {t.replyOrderLabel}:
                    </span>
                  )}
                  {agents.map((agent, idx) => {
                    const blocked = isAgentBlockedByFiles(agent.agent_id, workRootPath, healthMap);
                    const colors = agentColors(agent.agent_id);
                    const isOver = dragOverId === agent.agent_id && draggedId !== agent.agent_id;
                    return (
                      <button
                        key={agent.agent_id}
                        type="button"
                        data-reorder-agent={agent.agent_id}
                        aria-pressed={effectivePinnedTargets.includes(agent.agent_id)}
                        draggable={canReorder && !reordering}
                        disabled={blocked}
                        title={blocked ? t.filesUnreachableBlock : canReorder ? t.replyOrderHint : undefined}
                        onDragStart={(e) => {
                          if (!canReorder || reordering) return;
                          didDragRef.current = true;
                          setDraggedId(agent.agent_id);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", agent.agent_id);
                        }}
                        onDragOver={(e) => {
                          if (!canReorder) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          if (dragOverId !== agent.agent_id) setDragOverId(agent.agent_id);
                        }}
                        onDragLeave={() => {
                          if (dragOverId === agent.agent_id) setDragOverId(null);
                        }}
                        onDrop={(e) => {
                          if (!canReorder) return;
                          e.preventDefault();
                          const sourceId = draggedId ?? e.dataTransfer.getData("text/plain");
                          setDraggedId(null);
                          setDragOverId(null);
                          if (sourceId && sourceId !== agent.agent_id) {
                            void reorderAgentTo(sourceId, idx);
                          }
                        }}
                        onDragEnd={() => {
                          setDraggedId(null);
                          setDragOverId(null);
                          queueMicrotask(() => { didDragRef.current = false; });
                        }}
                        onKeyDown={(e) => {
                          if (!canReorder || !e.altKey) return;
                          if (e.key === "ArrowLeft" && idx > 0) {
                            e.preventDefault();
                            void reorderAgentTo(agent.agent_id, idx - 1);
                          } else if (e.key === "ArrowRight" && idx < agents.length - 1) {
                            e.preventDefault();
                            void reorderAgentTo(agent.agent_id, idx + 1);
                          }
                        }}
                        onClick={() => {
                          if (didDragRef.current) return;
                          togglePinnedTarget(agent.agent_id);
                          textareaRef.current?.focus();
                        }}
                        style={
                          effectivePinnedTargets.includes(agent.agent_id) && !isOver && draggedId !== agent.agent_id
                            ? { borderColor: colors.border, backgroundColor: colors.bg, color: colors.fg }
                            : undefined
                        }
                        className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                          canReorder ? "cursor-grab active:cursor-grabbing" : ""
                        } ${
                          isOver
                            ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--text-primary)]"
                            : draggedId === agent.agent_id
                              ? "border-dashed border-[var(--border-strong)] opacity-55"
                              : effectivePinnedTargets.includes(agent.agent_id)
                                ? "shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                                : "border-[var(--border-hairline)]/80 bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {canReorder && <GripVertical className="reorder-grip h-3 w-3 shrink-0 opacity-50" aria-hidden="true" />}
                        {canReorder ? (
                          <span
                            style={{ backgroundColor: colors.avatarBg }}
                            className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full font-mono text-[10.5px] font-semibold text-white"
                          >
                            {idx + 1}
                          </span>
                        ) : (
                          <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: colors.dot }} />
                        )}
                        <span>@{agent.label}</span>
                        {effectivePinnedTargets.includes(agent.agent_id) && (
                          <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                        )}
                      </button>
                    );
                  })}
                  {agents.length > 1 && (
                    <button
                      type="button"
                      disabled={anyAgentBlocked}
                      title={anyAgentBlocked ? t.allBlockedHint : allPinned ? "取消全选收件 AI" : "选中全部收件 AI（发送时无需在正文写 @）"}
                      onClick={() => {
                        toggleAllPinned();
                        textareaRef.current?.focus();
                      }}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                        allPinned
                          ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                          : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <span>{t.insertAll}</span>
                      {allPinned && <Check className="h-3 w-3 shrink-0" aria-hidden="true" />}
                    </button>
                  )}
                </>
              )}

              {blindMode && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <label className="flex items-center gap-1 text-[13px] cursor-pointer">
                    <input type="checkbox" checked={deepCheck} onChange={e=>{setDeepCheck(e.target.checked);setAllowUnenforcedRead(false);}}/>
                    {en?"Deep verification · this turn":"深度验证 · 仅本次"}
                  </label>
                  {deepCheck && <span className="text-xs text-[var(--text-secondary)]">
                    {en?"Strict read-only · up to 2 rounds. Confirm round 2 at publication.":"仅强只读 · 最多两轮，公开时另选是否交叉验证。按选择顺序分工，取消再选可调整。"}
                    {blindTargets.map((id,i)=>" "+id+" · "+(en?["Sources","Retest","Counterexample"]:["查原文","实测与反例","找反例"])[i%3]).join(" / ")}
                  </span>}
                  {agents.map((agent) => {
                    const blocked = isAgentBlockedByFiles(agent.agent_id, workRootPath, healthMap);
                    const selected = blindTargets.includes(agent.agent_id);
                    return (
                      <button
                        key={agent.agent_id}
                        type="button"
                        disabled={blocked}
                        title={blocked ? t.filesUnreachableBlock : undefined}
                        onClick={() => toggleBlindTarget(agent.agent_id)}
                        className={`cursor-pointer rounded-md border px-2 py-0.5 text-[12px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                          selected
                            ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                            : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {agent.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Blind Non-Strict Readonly Warning */}
          {unenforcedSelected.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] px-3.5 py-2 text-[12px] text-[var(--status-warn)]">
              <div className="flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {deepCheck?(en?"Remove members without enforced read-only access: ":"深度验证须取消选择无法强制只读的成员："):t.blindUnenforcedWarning}
                  {unenforcedSelected.map((a) => a.label).join(" / ")}
                </span>
              </div>
              {!deepCheck && <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <input
                  type="checkbox"
                  checked={allowUnenforcedRead}
                  onChange={(e) => setAllowUnenforcedRead(e.target.checked)}
                />
                <span>{t.blindAllowUnenforced}</span>
              </label>}
            </div>
          )}

          {/* Pending Quote Card (Roundtable/Solo -> Solo) */}
          {pendingQuote && !isMain && !blindMode && (
            <div
              data-pending-quote={pendingQuote.msgId}
              className="flex items-start justify-between gap-2 border-b border-[var(--border-hairline)]/70 bg-[var(--bg-sidebar)]/70 px-3.5 py-2"
            >
              <div className="min-w-0 flex-1 border-l-2 border-[var(--accent-primary)] pl-2.5">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--accent-primary)]">
                  <Quote className="h-3 w-3 shrink-0" />
                  <span className="truncate">
                    引用 · 来自 {pendingQuote.sourceLabel} · #{pendingQuote.msgId}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-2 break-words text-[12px] text-[var(--text-secondary)]">
                  {pendingQuote.preview}
                </p>
              </div>
              <button
                type="button"
                title={t.delete}
                aria-label="取消引用"
                onClick={() => setPendingQuote(null)}
                className="shrink-0 cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Pending Image & Document Attachments Preview */}
          {(pendingImages.length > 0 || pendingDocs.length > 0 || imageError || attachNotice || uploadingImage || capturingScreenshot) && (
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-hairline)]/60 px-3.5 py-2">
              {pendingImages.map((img) => (
                <div key={img.id} className="group relative overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)]">
                  <button
                    type="button"
                    data-pending-image-preview={img.id}
                    title={img.name}
                    onClick={() => setPreviewPendingImage({ url: img.dataUrl, alt: img.name })}
                    className="block cursor-zoom-in border-0 bg-transparent p-0"
                  >
                    <img src={img.dataUrl} alt={img.name} className="h-12 w-16 object-cover transition group-hover:opacity-90" />
                  </button>
                  <button
                    type="button"
                    title={t.delete}
                    onClick={() => setPendingImages((prev) => prev.filter((item) => item.id !== img.id))}
                    className="absolute right-0.5 top-0.5 cursor-pointer rounded-full bg-black/65 p-0.5 text-white hover:bg-black"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {pendingDocs.map((doc) =>
                doc.pasted ? (
                  <div
                    key={doc.id}
                    data-pasted-card
                    title={`粘贴的长文本（共 ${doc.chars} 字）`}
                    className="group relative flex w-[188px] flex-col justify-between gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-2.5 shadow-[0_1px_4px_rgba(0,0,0,0.04)]"
                  >
                    <button
                      type="button"
                      title={t.delete}
                      onClick={() => setPendingDocs((prev) => prev.filter((item) => item.id !== doc.id))}
                      className="absolute -right-1.5 -top-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-muted)] shadow-sm transition hover:bg-[var(--status-err-bg)] hover:text-[var(--status-err)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                    <div className="line-clamp-3 whitespace-pre-wrap break-words text-[11.5px] leading-snug text-[var(--text-secondary)]">
                      {doc.text.trim()}
                    </div>
                    <div className="flex items-center justify-between gap-1 pt-0.5">
                      <div className="flex items-center gap-1">
                        <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-[var(--text-muted)]">
                          PASTED
                        </span>
                        <span className="text-[10.5px] text-[var(--text-muted)]">
                          {doc.chars >= 1000 ? `${(doc.chars / 1000).toFixed(1)}k字` : `${doc.chars}字`}
                        </span>
                      </div>
                      <button
                        type="button"
                        title="展开到输入框编辑"
                        onClick={() => {
                          setText((prev) => (prev ? `${prev}\n${doc.text}` : doc.text));
                          setPendingDocs((prev) => prev.filter((item) => item.id !== doc.id));
                          requestAnimationFrame(() => textareaRef.current?.focus());
                        }}
                        className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    key={doc.id}
                    title={doc.truncated ? `${doc.name}（共 ${doc.chars} 字，已截取前 24,000 字）` : `${doc.name}（共 ${doc.chars} 字）`}
                    className="inline-flex max-w-[240px] items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                    <span className="truncate font-medium">{doc.name}</span>
                    <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">
                      {doc.chars >= 1000 ? `${(doc.chars / 1000).toFixed(1)}k字` : `${doc.chars}字`}
                    </span>
                    <button
                      type="button"
                      title={t.delete}
                      onClick={() => setPendingDocs((prev) => prev.filter((item) => item.id !== doc.id))}
                      className="ml-0.5 shrink-0 cursor-pointer rounded-full p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ),
              )}
              {uploadingImage && (
                <span className="text-[11.5px] text-[var(--text-muted)]">{t.attachImageUploading}</span>
              )}
              {capturingScreenshot && (
                <span className="text-[11.5px] text-[var(--accent-primary)]">{t.capturingScreenshot}</span>
              )}
              {imageError && (
                <span className="text-[11.5px] text-[var(--status-err)]">{imageError}</span>
              )}
              {attachNotice && (
                <span className="text-[11.5px] text-[var(--text-muted)]">{attachNotice}</span>
              )}
            </div>
          )}

          {slashNotice && (
            <div className={`flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2 text-[12px] ${
              slashNotice.kind === "unknown"
                ? "border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
                : "border-[var(--border-hairline)] bg-[var(--bg-sidebar)] text-[var(--text-secondary)]"
            }`}>
              <div className="flex min-w-0 items-center gap-1.5">
                {slashNotice.kind === "unknown" ? <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> : <Info className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />}
                <span>{slashNotice.message}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {soloAgent && soloAgent.driver !== "openai-api" && (
                  <button
                    type="button"
                    onClick={() => {
                      setSlashNotice(null);
                      setText("");
                      if (onOpenTerminal) onOpenTerminal(soloAgent.agent_id);
                      else void api.launchLogin(soloAgent.agent_id, "interactive").catch(() => onOpenSettings?.());
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <Terminal className="h-3 w-3" />
                    <span>打开原生终端</span>
                  </button>
                )}
                {slashNotice.kind === "unknown" && (
                  <button
                    type="button"
                    onClick={() => void handleSubmit(true)}
                    className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    仍作为普通消息发送
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t.close}
                  onClick={() => setSlashNotice(null)}
                  className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Main Input Textarea */}
          <div className="relative w-full">
            {hasMentionHighlights && (
              <div
                ref={backdropRef}
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-4 pt-3.5 pb-2 text-[length:calc(var(--ui-font-size)+1px)] leading-relaxed text-[var(--text-primary)]"
              >
                {(() => {
                  const nodes: ReactNode[] = [];
                  let pos = 0;
                  for (const span of mentionTokens) {
                    if (span.start > pos) nodes.push(text.slice(pos, span.start));
                    const colors = span.target === "all" ? null : agentColors(span.target);
                    const bg = colors ? colors.bg : "var(--accent-soft)";
                    const fg = colors ? colors.fg : "var(--accent-primary)";
                    nodes.push(
                      <mark
                        key={span.start}
                        style={{
                          backgroundColor: bg,
                          color: fg,
                          boxShadow: `0 0 0 2px ${bg}`,
                        }}
                        className="rounded-[4px] font-medium"
                      >
                        {text.slice(span.start, span.end)}
                      </mark>,
                    );
                    pos = span.end;
                  }
                  if (pos < text.length) nodes.push(text.slice(pos));
                  if (text.endsWith("\n")) nodes.push("\u200b");
                  return nodes;
                })()}
              </div>
            )}
          <textarea data-composer
            ref={textareaRef}
            rows={3}
            disabled={inputDisabled}
            value={text}
            onScroll={(e) => {
              if (backdropRef.current) {
                backdropRef.current.scrollTop = e.currentTarget.scrollTop;
                backdropRef.current.scrollLeft = e.currentTarget.scrollLeft;
              }
            }}
            onPaste={(e) => {
              // Capture files while the paste event is live. Explorer can supply
              // the same files in both lists, with no MIME type for some docs.
              const data = e.clipboardData;
              const pastedText = data?.getData("text/plain") ?? "";
              const files = data?.files?.length
                ? Array.from(data.files)
                : Array.from(data?.items ?? [])
                    .filter(item => item.kind === "file")
                    .map(item => item.getAsFile())
                    .filter((file): file is File => file !== null);
              if (files.length && workId && !shouldPreferPastedText(pastedText, files)) {
                e.preventDefault();
                void attachFiles(files);
                return;
              }
              if (
                pastedText &&
                (pastedText.length >= 600 || pastedText.split(/\r?\n/).length >= 12) &&
                pendingDocs.length < 4
              ) {
                e.preventDefault();
                const previewLine = pastedText.trim().replace(/\s+/g, " ");
                const cardTitle = previewLine.slice(0, 24) + (previewLine.length > 24 ? "…" : "");
                setPendingDocs((prev) =>
                  prev.length >= 4
                    ? prev
                    : [
                        ...prev,
                        {
                          id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                          name: cardTitle || `粘贴文本 #${prev.length + 1}`,
                          kind: "text",
                          text: pastedText,
                          chars: pastedText.length,
                          truncated: false,
                          pasted: true,
                        },
                      ],
                );
              }
            }}
            onSelect={e => updateCursor(e.currentTarget.selectionStart)}
            onKeyUp={e => updateCursor(e.currentTarget.selectionStart)}
            onClick={e => updateCursor(e.currentTarget.selectionStart)}
            onChange={(e) => {
              setCursor(e.target.selectionStart);
              setSuggestionIndex(0);
              setDismissed(false);
              setText(e.target.value);
              setSlashIndex(0);
              if (slashNotice) setSlashNotice(null);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || inputDisabled) return;
              if (
                e.key === "Backspace" &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey &&
                hasMentionHighlights &&
                e.currentTarget.selectionStart === e.currentTarget.selectionEnd
              ) {
                const caret = e.currentTarget.selectionStart;
                const hit = mentionTokens.find(
                  (s) =>
                    (caret > s.start && caret <= s.end) ||
                    (caret === s.end + 1 && text[s.end] === " "),
                );
                if (hit) {
                  e.preventDefault();
                  const delEnd = caret === hit.end + 1 ? hit.end + 1 : hit.end;
                  const nextText = text.slice(0, hit.start) + text.slice(delEnd);
                  setText(nextText);
                  setCursor(hit.start);
                  requestAnimationFrame(() => {
                    textareaRef.current?.setSelectionRange(hit.start, hit.start);
                  });
                  return;
                }
              }
              if (suggestions.length && !e.shiftKey) {
                if (e.key === "Escape") { e.preventDefault(); setDismissed(true); return; }
                if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                  e.preventDefault();
                  setSuggestionIndex((activeSuggestion + (e.key === "ArrowUp" ? -1 : 1) + suggestions.length) % suggestions.length);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  insertSuggestion(suggestions[activeSuggestion]);
                  return;
                }
              }
              if (matched.length > 0) {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setText("");
                  setSlashIndex(0);
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashIndex((i) => (i + 1) % matched.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashIndex((i) => (i - 1 + matched.length) % matched.length);
                  return;
                }
                if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
                  e.preventDefault();
                  executeCommand(matched[activeIdx]!);
                  return;
                }
              }
              if (steer && e.key === "Enter" && e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                void handleSubmit(false, true);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && e.ctrlKey === (sendShortcut === "ctrl_enter")) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={placeholder}
            className={`relative z-10 w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-[length:calc(var(--ui-font-size)+1px)] leading-relaxed outline-none placeholder:text-[var(--text-muted)] disabled:cursor-not-allowed disabled:opacity-50 ${
              hasMentionHighlights
                ? "text-transparent caret-[var(--text-primary)]"
                : "text-[var(--text-primary)]"
            }`}
          />
          </div>

          {workId && side && <SideChat workId={workId} room={room} agents={agents}
            preferred={steer?.agent_id ?? (effectivePinnedTargets.length===1 ? effectivePinnedTargets[0] : undefined)}
            initial={side.seed} mini={sideMini} setMini={setSideMini} close={()=>setSide(null)}/>}
          {/* Bottom Turn Settings Bar */}
          <div className="flex items-end justify-between gap-2 px-3.5 pb-3">
            <div className="min-w-0 flex-1 flex flex-wrap items-center gap-1.5">
              {workId && !blindMode && <button type="button" className="side-open"
                title={en?"Side chat · /side or /btw":"旁聊 · /side 或 /btw，不打断主任务"}
                aria-expanded={!!side && !sideMini}
                onClick={()=>{if (!side) setSide({seed:""}); setSideMini(!!side && !sideMini);}}>
                <MessagesSquare size={14}/>{en?"Side chat":"旁聊"}
              </button>}
              {workId && (
                <>
                  <button
                    type="button"
                    disabled={uploadingImage || capturingScreenshot || pendingImages.length >= 4}
                    title={t.attachImageBtn}
                    aria-label={t.attachImageBtn}
                    onClick={() => imageInputRef.current?.click()}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--bg-subtle)] p-1.5 text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <ImagePlus className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={uploadingImage || capturingScreenshot || pendingImages.length >= 4}
                    title={t.captureScreenshotBtn}
                    aria-label={t.captureScreenshotBtn}
                    onClick={() => void handleCaptureScreenshot()}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--bg-subtle)] p-1.5 transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45 ${
                      capturingScreenshot ? "text-[var(--accent-primary)]" : "text-[var(--text-secondary)]"
                    }`}
                  >
                    <Scissors className="h-3.5 w-3.5" />
                  </button>
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif,.md,.markdown,.txt,.docx,.pptx,.pdf,.csv,.tsv,.json,.yaml,.yml,.tex"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files?.length) void attachFiles(e.target.files);
                      e.target.value = "";
                    }}
                  />
                </>
              )}

              {/* Per-work 3-Level Permission Selector */}
              <div ref={permMenuRef} className="relative">
                <button
                  type="button"
                  disabled={writeDisabled}
                  data-permission-trigger
                  title={
                    !blindMode && isWriteDisabledForTargets(relevantAgents, workRootPath)
                      ? t.apiWriteDisabledHint
                      : "切换本工作权限级别（仅可查看 / 工作区内修改 / 完全权限，自动持久化）"
                  }
                  onClick={() => setPermMenuOpen((v) => !v)}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[12px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
                    writeDisabled || effectivePolicy === "read_only"
                      ? "bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      : "bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  {writeDisabled || effectivePolicy === "read_only" ? (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                      <span>仅可查看</span>
                    </>
                  ) : effectivePolicy === "workspace_write" ? (
                    <>
                      <Shield className="h-3.5 w-3.5 shrink-0" />
                      <span>工作区内修改</span>
                    </>
                  ) : (
                    <>
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                      <span>完全权限</span>
                    </>
                  )}
                  <ChevronUp className={`h-3 w-3 shrink-0 opacity-60 transition ${permMenuOpen ? "" : "rotate-180"}`} />
                </button>
                {permMenuOpen && !writeDisabled && (
                  <div
                    role="menu"
                    className="absolute bottom-full left-0 z-40 mb-1.5 w-[184px] rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-1 shadow-[0_10px_30px_rgba(15,23,42,0.14)]"
                  >
                    {(
                      [
                        { key: "read_only", label: "仅可查看", Icon: ShieldCheck },
                        { key: "workspace_write", label: "工作区内修改", Icon: Shield },
                        { key: "full_access", label: "完全权限", Icon: ShieldAlert },
                      ] as const
                    ).map(({ key, label, Icon }) => {
                      const active = effectivePolicy === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          onClick={() => selectWritePolicy(key)}
                          className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] transition ${
                            active
                              ? "bg-[var(--bg-subtle)] font-medium text-[var(--text-primary)]"
                              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <span className="inline-flex items-center gap-2">
                            <Icon className="h-3.5 w-3.5 shrink-0" />
                            <span>{label}</span>
                          </span>
                          {active && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--text-primary)]" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <span className="mx-0.5 h-3.5 w-px bg-[var(--border-hairline)]" aria-hidden="true" />

              {/* Human Intent Pills with clear tooltips */}
              <div className="intent-buttons flex items-center gap-0.5">
                {INTENTS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    title={item.hint}
                    onClick={() => setIntent(item.key)}
                    className={`cursor-pointer rounded-md px-2 py-0.5 text-[12px] font-medium transition ${
                      intent === item.key
                        ? item.key === "redline"
                          ? "bg-[var(--status-err-bg)] text-[var(--status-err)]"
                          : item.key === "red_team"
                            ? "bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
                            : "bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]/70 hover:text-[var(--text-secondary)]"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <select className="intent-compact" aria-label={en ? "Message intent" : "消息意图"} value={intent}
                onChange={e=>setIntent(e.target.value as HumanIntent)} title={activeIntentHint ?? t.intentNormalHint}>
                {INTENTS.map(item=><option key={item.key} value={item.key}>{item.label}</option>)}
              </select>

              {blindMode ? (
                <span
                  data-turn-context-pill="blind"
                  title="真盲评：使用干净临时会话，仅带入冻结材料，不带单间笔记、圆桌历史或小黑板"
                  className="inline-flex items-center rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--status-warn)]"
                >
                  真盲评 · 仅冻结材料
                </span>
              ) : isMain ? (
                <button
                  type="button"
                  data-turn-context-pill={includeCrossRoomNotes ? "on" : "off"}
                  onClick={toggleCrossRoomNotes}
                  title={
                    includeCrossRoomNotes
                      ? "本轮各引擎使用圆桌独立会话，各自附带本人单间近期笔记（≤5K字），别人单间不可见；点击可关闭"
                      : "本轮仅带圆桌历史与小黑板，不带入各自单间笔记；点击开启"
                  }
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                    includeCrossRoomNotes
                      ? "border-[var(--accent-primary)]/30 bg-[var(--accent-soft)]/70 text-[var(--accent-primary)] hover:bg-[var(--accent-soft)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      includeCrossRoomNotes ? "bg-[var(--accent-primary)]" : "bg-[var(--text-muted)]/50"
                    }`}
                  />
                  <span className="context-caption">
                    {includeCrossRoomNotes ? "本轮 · 圆桌会话 + 各自单间笔记" : "本轮 · 仅圆桌会话"}
                  </span>
                  <span className="context-short" aria-hidden>{includeCrossRoomNotes ? (en ? "Room + notes" : "圆桌 + 单间笔记") : (en ? "Room only" : "仅圆桌")}</span>
                </button>
              ) : (
                <div className="inline-flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-supplement-main-btn
                    onClick={() => void openSupplementModal("pick")}
                    title="单间默认与公共圆桌隔离。点击主动挑选圆桌消息随本轮一并发送给当前单间 AI"
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                      pendingSupplementIds.length > 0
                        ? "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                        : "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span>
                      {pendingSupplementIds.length > 0
                        ? `补充圆桌消息 · 已选 ${pendingSupplementIds.length} 条`
                        : "补充圆桌消息"}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-sent-main-pill
                    onClick={() => void openSupplementModal("sent")}
                    title="查看本设备已实际载入或排队待发送给当前单间 AI 的圆桌消息记录"
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                      sentMainIds.length > 0
                        ? "border-[var(--status-ok)]/30 bg-[var(--status-ok-bg)]/60 text-[var(--status-ok)] hover:bg-[var(--status-ok-bg)]"
                        : queuedSupplementIds.length > 0
                          ? "border-[var(--status-warn)]/35 bg-[var(--status-warn-bg)]/60 text-[var(--status-warn)] hover:bg-[var(--status-warn-bg)]"
                          : "border-transparent bg-[var(--bg-subtle)]/70 text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                    }`}
                  >
                    <span>
                      {queuedSupplementIds.length > 0
                        ? `本设备已发送记录 ${sentMainIds.length} 条 · 待发送 ${queuedSupplementIds.length} 条`
                        : sentMainIds.length > 0
                          ? `本设备已发送记录 ${sentMainIds.length} 条`
                          : "本设备已发送记录 0 条"}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-distill-solo-conclusion-btn
                    disabled={sending || hasActiveRuns || inputDisabled || !hasSoloMessages}
                    onClick={() => {
                      if (sending || hasActiveRuns || inputDisabled || !hasSoloMessages) return;
                      void onSend({
                        mode: "room",
                        room,
                        content_md: SOLO_CONCLUSION_PROMPT,
                        intent: "normal",
                        access_mode: "read",
                        include_cross_room_notes: false,
                      });
                    }}
                    title="手动让当前单间引擎提炼 ≤800 字阶段结论卡（仅留结论/改动/未决项，去试错噪音）；进圆桌时将优先携带此结论卡，不自动消耗额度"
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                      hasSoloConclusion
                        ? "border-[var(--status-ok)]/35 bg-[var(--status-ok-bg)]/60 text-[var(--status-ok)] hover:bg-[var(--status-ok-bg)]"
                        : "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <FileText className="h-3 w-3" />
                    <span>{hasSoloConclusion ? "更新阶段结论" : "提炼阶段结论"}</span>
                  </button>
                </div>
              )}

              {steer && <span className="truncate text-[12px] text-[var(--text-secondary)]" title={t.steerHint}>
                {t.steerTo} <strong>{steerLabel}</strong> · {steer.access_mode === "read" ? t.steerRead : t.steerWrite}
              </span>}
              {chooseSteerTarget && <span className="text-[12px] text-[var(--text-secondary)]">{t.steerChoose}</span>}
              {!chooseSteerTarget && !steer && !editingItem && !blindMode && roomRuns.some(r => r.status === "running") && (
                <span className="text-[12px] text-[var(--text-secondary)]">{pendingDocs.length ? t.steerDocuments : t.steerQueueOnly}</span>
              )}
              {!chooseSteerTarget && !steer && isMain && !blindMode && (text.trim().length > 0 || effectivePinnedTargets.length > 0) && (
                hasMentionInMain ? (
                  relevantAgents.length > 0 ? (
                    <span className="text-[12px] text-[var(--text-secondary)]">
                      {t.sendingToPrefix}
                      <strong className="font-medium text-[var(--text-primary)]">
                        {relevantAgents.map((a) => a.label).join("、")}
                      </strong>
                    </span>
                  ) : (
                    <span className="text-[12px] text-[var(--text-muted)]">{t.sendingToNone}</span>
                  )
                ) : effectivePinnedTargets.length > 0 ? (
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t.sendingToPrefix}
                    <strong className="font-medium text-[var(--text-primary)]">
                      {agents
                        .filter((a) => effectivePinnedTargets.includes(a.agent_id))
                        .map((a) => a.label)
                        .join("、")}
                    </strong>
                  </span>
                ) : workMode === "chat" ? (
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {relevantAgents.length > 0 ? (
                      <>
                        {t.chatCandidates}
                        <strong className="font-medium text-[var(--text-primary)]">
                          {relevantAgents.map((a) => a.label).join("、")}
                        </strong>
                        {t.chatReplyLimit.replace("{limit}", String(chatMaxResponders))}
                      </>
                    ) : (
                      t.sendingToNone
                    )}
                  </span>
                ) : (
                  <span className="text-[12px] text-[var(--text-muted)]">{t.noMentionHint}</span>
                )
              )}
              {blindMode && blindTargets.length < 2 && (
                <span className="text-[12px] text-[var(--status-warn)]">{t.blindNeedTwo}</span>
              )}
            </div>

            <div className="shrink-0 flex items-center gap-2">
              {blindMode && (
                <span className="rounded-md bg-[var(--accent-soft)] px-2 py-1 text-[12px] font-medium text-[var(--accent-primary)]">
                  {t.blindCountPrefix}
                  {blindTargets.length}
                  {t.blindCountSuffix}
                </span>
              )}
              {steer && <button type="button" disabled={!canSubmit} title={t.queueSendBtn + " (Alt+Enter)"}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--accent-soft)] disabled:opacity-50"
                onClick={() => void handleSubmit(false, true)}>
                <Clock className="h-3.5 w-3.5" />{t.queueSendBtn}
              </button>}
              <button
                type="button"
                title={sendShortcut === "enter" ? t.sendEnter : t.sendCtrlEnter}
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[var(--accent-primary)] px-4 py-1.5 text-[12.5px] font-semibold text-[var(--on-primary)] transition hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                {steer ? (
                  <><Zap className="h-3.5 w-3.5" /><span>{sending ? t.sending : t.steerNow}</span></>
                ) : hasActiveRuns && onQueueMessage && !blindMode ? (
                  <>
                    <Clock className="h-3.5 w-3.5" />
                    <span>{t.queueSendBtn}</span>
                  </>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5" />
                    <span>{sending ? t.sending : t.send}</span>
                  </>
                )}
              </button>
            </div>
          </div>
          {activeIntentHint && (
            <div className="border-t border-[var(--border-hairline)]/60 px-3.5 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
              {activeIntentHint}
            </div>
          )}
        </div>
      </div>

      {supplementModalMode && !isMain && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setSupplementModalMode(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[1px]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div>
                <h3 className="text-[14px] font-semibold text-[var(--text-primary)]">
                  {supplementModalMode === "pick" ? "补充圆桌消息（手动挑选）" : "本设备已发送记录（当前单间）"}
                </h3>
                <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                  {supplementModalMode === "pick"
                    ? "单间默认与公共圆桌物理隔离。勾选的消息仅随你下一条发言发送一次，不会每轮重复附带。"
                    : "以下为曾发送给当前单间 AI 的公共圆桌消息记录（CLI 长会话压缩后模型可能淡忘早期细节）。"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSupplementModalMode(null)}
                className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {(() => {
              const all = mainMsgsForPicker ?? [];
              const sentSet = new Set(sentMainIds);
              const queuedSet = new Set(queuedSupplementIds);
              const baseList =
                supplementModalMode === "sent"
                  ? all.filter((m) => sentSet.has(m.id) || queuedSet.has(m.id))
                  : all;
              const list = [...baseList].reverse();
              const pickedSet = new Set(pendingSupplementIds);
              const selectedChars = all
                .filter((m) => pickedSet.has(m.id))
                .reduce((sum, m) => sum + m.content_md.length, 0);
              return (
                <>
                  {supplementModalMode === "pick" && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)]/60 px-4 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setPendingSupplementIds(all.slice(-5).map((m) => m.id))}
                          className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                        >
                          最近 5 条
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingSupplementIds(all.slice(-10).map((m) => m.id))}
                          className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                        >
                          最近 10 条
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingSupplementIds(all.map((m) => m.id))}
                          className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                        >
                          全部 ({all.length})
                        </button>
                        {pendingSupplementIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setPendingSupplementIds([])}
                            className="cursor-pointer rounded-md px-2 py-0.5 text-[11.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            清空
                          </button>
                        )}
                      </div>
                      <span
                        className={`text-[11.5px] font-mono ${
                          selectedChars > 96000 ? "font-semibold text-[var(--status-warn)]" : "text-[var(--text-muted)]"
                        }`}
                      >
                        已选 {pendingSupplementIds.length} 条 · 约 {selectedChars.toLocaleString()} 字
                        {selectedChars > 96000 ? "（超出 96K 预算将自动截断尾部）" : ""}
                      </span>
                    </div>
                  )}

                  <div className="flex-1 space-y-1.5 overflow-y-auto px-4 py-3">
                    {loadingMainMsgs ? (
                      <div className="py-8 text-center text-[12.5px] text-[var(--text-muted)]">正在加载公共圆桌消息…</div>
                    ) : list.length === 0 ? (
                      <div className="py-8 text-center text-[12.5px] text-[var(--text-muted)]">
                        {supplementModalMode === "sent"
                          ? "当前单间尚未发送过任何公共圆桌消息。"
                          : "公共圆桌暂无可补充的讨论消息。"}
                      </div>
                    ) : (
                      list.map((m) => {
                        const roomSeq = all.findIndex((x) => x.id === m.id) + 1;
                        const checked = pickedSet.has(m.id);
                        const alreadySent = sentSet.has(m.id);
                        const queuedToSend = !alreadySent && queuedSet.has(m.id);
                        const senderName =
                          m.sender_kind === "human"
                            ? t.humanLabel
                            : agents.find((a) => a.agent_id === m.sender_id)?.label ?? m.sender_id;
                        return (
                          <label
                            key={m.id}
                            className={`flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2 text-[12.5px] transition ${
                              supplementModalMode === "pick" && checked
                                ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)]/50"
                                : "border-[var(--border-hairline)] bg-[var(--bg-canvas)]/70 hover:border-[var(--border-strong)]"
                            }`}
                          >
                            {supplementModalMode === "pick" && (
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setPendingSupplementIds((prev) =>
                                    prev.includes(m.id) ? prev.filter((id) => id !== m.id) : [...prev, m.id],
                                  )
                                }
                                className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--accent-primary)]"
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                                <span className="font-mono font-semibold text-[var(--text-primary)]">#{roomSeq}</span>
                                <span className="font-medium text-[var(--text-secondary)]">{senderName}</span>
                                <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                                  {m.content_md.length} 字
                                </span>
                                {alreadySent && (
                                  <span className="rounded bg-[var(--status-ok-bg)] px-1.5 py-0.2 text-[10.5px] font-medium text-[var(--status-ok)]">
                                    已发送过
                                  </span>
                                )}
                                {queuedToSend && (
                                  <span className="rounded bg-[var(--status-warn-bg)] px-1.5 py-0.2 text-[10.5px] font-medium text-[var(--status-warn)]">
                                    待发送
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-[12px] text-[var(--text-secondary)]">
                                {m.content_md.trim()}
                              </div>
                            </div>
                          </label>
                        );
                      })
                    )}
                  </div>

                  <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-4 py-2.5">
                    {supplementModalMode === "sent" && (
                      <button
                        type="button"
                        onClick={() => setSupplementModalMode("pick")}
                        className="cursor-pointer rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        去补充更多
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSupplementModalMode(null)}
                      className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--on-primary)] hover:bg-[var(--accent-primary-hover)]"
                    >
                      {supplementModalMode === "pick" ? "确定" : "关闭"}
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}
      {previewPendingImage && (
        <ImageLightbox image={previewPendingImage} onClose={() => setPreviewPendingImage(null)} />
      )}
    </div>
  );
}
