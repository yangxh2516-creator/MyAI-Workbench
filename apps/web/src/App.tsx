import { RequestReview, ReviewDialog, ReviewCard } from "./components/DeliveryReview.tsx";
import { WorkBriefBar } from "./components/WorkBriefBar.tsx";
import { OnboardingModal } from "./components/OnboardingModal.tsx";
import { UsageGuideModal } from "./components/UsageGuideModal.tsx";
import { QuickSwitcher } from "./components/QuickSwitcher.tsx";
import { notifyDesktop } from "./lib/desktopNotifications.ts";
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { RoomEngineSettings } from "./components/RoomEngineSettings.tsx";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { X } from "lucide-react";
import type { Review, ApiResponse, BlackboardItem, Message, Run, WebSocketEvent, Work, WritePolicy } from "@myai/shared/contracts";
import { getDictionary, I18nProvider } from "./lib/i18n.tsx";
import {
  api,
  connectSocket,
  type AgentHealth,
  type AgentId,
  type AgentInfo,
  type AgentQuotaSummary,
  type CreateAgentPayload,
  type GlobalSettings,
  type ModelOption,
  type RunSnapshot,
  type RoomId,
  type SendMessagePayload,
  type SlashCommand,
  type UsageSummary,
  type WorkMode,
  type Workflow,
} from "./lib/api.ts";
import { resolveDefaultRoom, shouldAutoOpenBoard } from "./lib/composerRules.ts";
import { Sidebar } from "./components/Sidebar.tsx";
import { RoomTabs } from "./components/RoomTabs.tsx";
import { ChatPane, type RunActivityItem, type RunNotice } from "./components/ChatPane.tsx";
import { WorkUsageBar } from "./components/WorkUsageBar.tsx";
import { Composer, type PendingDraftDoc, type PendingDraftImage, type PendingQuote, type QueuedComposerItem } from "./components/Composer.tsx";
import { WorkbenchDrawer, type DrawerTab } from "./components/WorkbenchDrawer.tsx";
import { LightBeamOverlay, type LightBeamEvent } from "./components/LightBeamOverlay.tsx";
import { agentColors } from "./lib/agentTheme.ts";
import { LedgerModal } from "./components/LedgerModal.tsx";
import { SettingsCenter, type ModelCatalogEntry, type SettingsTab } from "./components/SettingsCenter.tsx";
import { SnapshotsDrawer } from "./components/SnapshotsDrawer.tsx";

const LIVE_STATUSES = new Set<Run["status"]>(["queued", "starting", "running"]);
const TERMINAL_STATUSES = new Set<Run["status"]>(["completed", "failed", "stopped", "usage_limit"]);
const FAILURE_STATUSES = new Set<Run["status"]>(["failed", "stopped", "usage_limit"]);
const ERROR_STATUSES = new Set<Run["status"]>(["failed", "usage_limit"]);
const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = GlobalSettingsSchema.parse({});
const LAST_ROOM_STORAGE_KEY = "myai:lastRoomByWork";

function loadLastRooms(): Record<string, RoomId> {
  try {
    const raw = window.localStorage.getItem(LAST_ROOM_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, RoomId> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function persistLastRooms(map: Record<string, RoomId>) {
  try {
    window.localStorage.setItem(LAST_ROOM_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function mergeMessages(existing: Message[], incoming: Message[]) {
  const byId = new Map(existing.map(message => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return Array.from(byId.values()).sort((a, b) => a.id - b.id);
}

export function App() {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [modelCatalogs, setModelCatalogs] = useState<Map<AgentId, ModelCatalogEntry>>(() => new Map());
  const pendingModelWrites = useRef(new Set<AgentId>());
  const [savingModelAgents, setSavingModelAgents] = useState<ReadonlySet<AgentId>>(() => new Set());
  const [healthList, setHealthList] = useState<AgentHealth[]>([]);
  const [quotaMap, setQuotaMap] = useState<Map<AgentId, AgentQuotaSummary>>(() => new Map());
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);
  const quotaSeqRef = useRef(0);
  const appliedQuotaSeqRef = useRef<Map<AgentId, number>>(new Map());
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [refreshingHealth, setRefreshingHealth] = useState(false);
  const settingsRequestSeq = useRef(0);
  const appliedSettingsSeq = useRef(0);
  const settingsWritePending = useRef(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [globalSettings, setGlobalSettings] = useState<GlobalSettings>(DEFAULT_GLOBAL_SETTINGS);
  const [usageSummary, setUsageSummary] = useState<(UsageSummary & { workId: string | null }) | null>(null);
  const [works, setWorks] = useState<Work[]>([]);
  const [activeWorkId, setActiveWorkId] = useState<string | null>(null);
  const [activeRoom, setActiveRoom] = useState<RoomId>("main");
  const lastRoomByWorkRef = useRef<Record<string, RoomId> | null>(null);
  if (lastRoomByWorkRef.current === null) lastRoomByWorkRef.current = loadLastRooms();
  const [mainHasHistory, setMainHasHistory] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [mainMergeMessages, setMainMergeMessages] = useState<Message[]>([]);
  const mainMergeLoadedWorkRef = useRef<string | null>(null);
  const [boardItems, setBoardItems] = useState<BlackboardItem[]>([]);
  const [blindRevision, refreshBlind] = useState(0);
  const [blindFeed, setBlindFeed] = useState<{ work: string; groups: ApiResponse<"listBlindGroups"> } | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [streamBuffers, setStreamBuffers] = useState<Map<string, string>>(() => new Map());
  const [runActivities, setRunActivities] = useState<Map<string, RunActivityItem[]>>(() => new Map());
  const [notices, setNotices] = useState<RunNotice[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [boardOpen, setBoardOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("board");
  const [lightBeams, setLightBeams] = useState<LightBeamEvent[]>([]);
  const forkPending = useRef(false);
  const [forking, setForking] = useState(false);
  const compactPending = useRef(false);
  const [compacting, setCompacting] = useState(false);
  const [sending, setSending] = useState(false);
  const [queuedByRoom, setQueuedByRoom] = useState<Record<string, QueuedComposerItem[]>>({});
  const draftsByRoomRef = useRef<Record<string, string>>({});
  const draftImagesByRoomRef = useRef<Record<string, PendingDraftImage[]>>({});
  const draftDocsByRoomRef = useRef<Record<string, PendingDraftDoc[]>>({});
  const draftQuotesByRoomRef = useRef<Record<string, PendingQuote>>({});
  const drainingQueueRef = useRef(false);
  const [drafting, setDrafting] = useState(false);
  const [selectedQuoteIds, setSelectedQuoteIds] = useState<number[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxItems, setInboxItems] = useState<ApiResponse<"listInbox">["items"]>([]);
  const inboxItemsRef = useRef(inboxItems);
  inboxItemsRef.current = inboxItems;
  const [dismissedInboxIds, setDismissedInboxIds] = useState<string[]>(() => {
    try {
      const raw = window.localStorage?.getItem?.("myai:dismissedInboxIds");
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(-500) : [];
    } catch {
      return [];
    }
  });
  const dismissInboxIds = useCallback((ids: readonly string[]) => {
    if (!ids.length) return;
    setDismissedInboxIds((prev) => {
      const next = [...new Set([...prev, ...ids])].slice(-500);
      try {
        window.localStorage?.setItem?.("myai:dismissedInboxIds", JSON.stringify(next));
      } catch {
        /* ignore storage errors */
      }
      return next;
    });
  }, []);
  const visibleInboxItems = useMemo(() => {
    if (dismissedInboxIds.length === 0) return inboxItems;
    const dismissed = new Set(dismissedInboxIds);
    return inboxItems.filter((item) => item.kind === "running" || !dismissed.has(item.id));
  }, [inboxItems, dismissedInboxIds]);
  const dismissableInboxIds = useMemo(
    () => visibleInboxItems.filter((item) => item.kind !== "running").map((item) => item.id),
    [visibleInboxItems],
  );
  const [saveSkillDraft, setSaveSkillDraft] = useState<{ name: string; description: string; content_md: string } | null>(null);
  const [savingSkill, setSavingSkill] = useState(false);
  const [skillSavedToast, setSkillSavedToast] = useState<string | null>(null);
  const inboxReqSeqRef = useRef(0);
  const lastAppliedInboxReqIdRef = useRef(0);
  const inFlightInboxReqIdsRef = useRef<Set<number>>(new Set());
  const pendingAutoDismissRef = useRef<{ key: string; maxReqId: number } | null>(null);
  const refreshInbox = useCallback(async () => {
    if (typeof api.listInbox !== "function") return;
    const reqId = ++inboxReqSeqRef.current;
    inFlightInboxReqIdsRef.current.add(reqId);
    try {
      const res = await api.listInbox();
      const items = res.items ?? [];
      if (reqId >= lastAppliedInboxReqIdRef.current) {
        lastAppliedInboxReqIdRef.current = reqId;
        setInboxItems(items);
      }
      const pending = pendingAutoDismissRef.current;
      const currentKey = activeWorkRef.current ? `${activeWorkRef.current}:${activeRoomRef.current}` : null;
      if (pending && pending.key === currentKey && reqId <= pending.maxReqId) {
        const seenFailedIds = items
          .filter((item) => item.kind === "failed" && item.work_id === activeWorkRef.current && item.room === activeRoomRef.current)
          .map((item) => item.id);
        if (seenFailedIds.length > 0) dismissInboxIds(seenFailedIds);
      }
    } catch {
      /* ignore transient inbox load failure */
    } finally {
      inFlightInboxReqIdsRef.current.delete(reqId);
      const pending = pendingAutoDismissRef.current;
      if (pending) {
        let hasEarlierInFlight = false;
        for (const id of inFlightInboxReqIdsRef.current) {
          if (id <= pending.maxReqId) {
            hasEarlierInFlight = true;
            break;
          }
        }
        if (!hasEarlierInFlight) pendingAutoDismissRef.current = null;
      }
    }
  }, [dismissInboxIds]);
  useEffect(() => {
    void refreshInbox();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshInbox();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [refreshInbox]);
  const [settingsView, setSettingsView] = useState<{
    open: boolean;
    tab: SettingsTab;
    agentId: AgentId | null;
    engineOnly?: boolean;
  }>({ open: false, tab: "general", agentId: null });
  const [targetSnapshot, setTargetSnapshot] = useState<string | null>(null);
  const [snapshotRevision, refreshSnapshots] = useState(0);
  const [snapshotList, setSnapshotList] = useState<{ work: string; root: string; rows: RunSnapshot[] } | null>(null);
  const [reviewFeed,setReviewFeed]=useState<{work:string;root:string|null;data:ApiResponse<"listReviews">}|null>(null);
  const [reviewRevision,refreshReviews]=useState(0);
  const [reviewMessage,setReviewMessage]=useState<Message|null>(null);
  const [selectedReview,setSelectedReview]=useState<Review|null>(null);
  const [pendingModeSwitch, setPendingModeSwitch] = useState<{ title: string; detail: string; apply: () => Promise<void> } | null>(null);
  const [locate,setLocate]=useState<{work:string;id:string}|null>(null);
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [checkEnvironment,setCheckEnvironment] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);

  const activeWorkRef = useRef<string | null>(null);
  const activeRoomRef = useRef<RoomId>("main");
  const lastMsgIdRef = useRef<number | null>(null);
  const pendingRoomMessages = useRef<Message[] | null>(null);
  const roomLoadSeqRef = useRef<number>(0);
  const usageSeqRef = useRef<number>(0);
  const modelSeqRef = useRef<Map<AgentId, number>>(new Map());
  const boardManualOverrideRef = useRef<boolean>(false);

  activeWorkRef.current = activeWorkId;
  activeRoomRef.current = activeRoom;
  const queuedByRoomRef = useRef(queuedByRoom);
  queuedByRoomRef.current = queuedByRoom;
  const settingsRef = useRef(globalSettings);
  settingsRef.current = globalSettings;
  useEffect(() => {
    const root = document.documentElement;
    const mode = globalSettings.uiTheme;
    const media = mode === "system" ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;
    const apply = () => { root.dataset.theme = mode === "system" ? (media?.matches ? "dark" : "light") : mode; };
    apply();
    media?.addEventListener("change", apply);
    return () => media?.removeEventListener("change", apply);
  }, [globalSettings.uiTheme]);

  useEffect(() => {
    const root = document.documentElement;
    const { uiAccent, uiFont, uiFontSize, uiChatWidth, uiCustomFont } = globalSettings;
    Object.assign(root.dataset, { accent: uiAccent, font: uiFont, size: uiFontSize, width: uiChatWidth });
    root.style.setProperty("--custom-font", JSON.stringify(uiCustomFont));
  }, [globalSettings]);
  const t = getDictionary(globalSettings.uiLanguage);

  const showError = useCallback((err: unknown) => {
    setErrorBanner(err instanceof Error ? err.message : String(err));
  }, []);

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem("myai:sidebarWidth"));
      return Number.isFinite(saved) && saved >= 200 && saved <= 360 ? saved : 248;
    } catch {
      return 248;
    }
  });
  const [boardWidth, setBoardWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem("myai:boardWidth"));
      return Number.isFinite(saved) && saved >= 240 && saved <= 440 ? saved : 304;
    } catch {
      return 304;
    }
  });
  const [resizingPane, setResizingPane] = useState<"sidebar" | "board" | null>(null);

  const clampSidebar = useCallback((candidate: number, currentBoard: number, isBoardOpen: boolean) => {
    const viewport = typeof window === "undefined" ? 1280 : window.innerWidth;
    const maxByViewport = Math.max(200, viewport - (isBoardOpen ? currentBoard : 0) - 420);
    return Math.round(Math.min(Math.min(360, maxByViewport), Math.max(200, candidate)));
  }, []);

  const clampBoard = useCallback((candidate: number, currentSidebar: number) => {
    const viewport = typeof window === "undefined" ? 1280 : window.innerWidth;
    const maxByViewport = Math.max(240, viewport - currentSidebar - 420);
    return Math.round(Math.min(Math.min(440, maxByViewport), Math.max(240, candidate)));
  }, []);

  const startResize = useCallback((pane: "sidebar" | "board", e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    setResizingPane(pane);
    const startX = e.clientX;
    const initialSidebar = sidebarWidth;
    const initialBoard = boardWidth;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (pane === "sidebar") {
        const next = clampSidebar(initialSidebar + dx, initialBoard, boardOpen);
        setSidebarWidth(next);
        try { window.localStorage.setItem("myai:sidebarWidth", String(next)); } catch { /* ignore */ }
      } else {
        const next = clampBoard(initialBoard - dx, initialSidebar);
        setBoardWidth(next);
        try { window.localStorage.setItem("myai:boardWidth", String(next)); } catch { /* ignore */ }
      }
    };
    const onUp = () => {
      setResizingPane(null);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, [sidebarWidth, boardWidth, boardOpen, clampSidebar, clampBoard]);

  const healthMap = useMemo(() => {
    const map = new Map<AgentId, AgentHealth>();
    for (const item of healthList) map.set(item.agent_id, item);
    return map;
  }, [healthList]);

  const activeWork = useMemo(
    () => works.find((w) => w.id === activeWorkId) ?? null,
    [works, activeWorkId],
  );

  const roomAgent = activeRoom === "main" ? undefined : agents.find(agent => agent.agent_id === activeRoom);

  // Enabled configured agents that are members of the active work
  const workMemberAgents = useMemo(() => {
    if (!activeWork) return [];
    const byId = new Map(agents.map((a) => [a.agent_id, a]));
    return activeWork.members
      .map((id) => byId.get(id))
      .filter((a): a is AgentInfo => a !== undefined && a.enabled);
  }, [activeWork, agents]);

  const loadModelsForAgent = useCallback(async (agentId: AgentId) => {
    const seq = (modelSeqRef.current.get(agentId) ?? 0) + 1;
    modelSeqRef.current.set(agentId, seq);
    setModelCatalogs((prev) => {
      const next = new Map(prev);
      const existing = prev.get(agentId);
      next.set(agentId, { status: "loading", models: existing?.models ?? [] });
      return next;
    });
    try {
      const models = await api.listModels(agentId);
      if (modelSeqRef.current.get(agentId) !== seq) return;
      setModelCatalogs((prev) => {
        const next = new Map(prev);
        next.set(agentId, { status: "ready", models });
        return next;
      });
    } catch {
      if (modelSeqRef.current.get(agentId) !== seq) return;
      setModelCatalogs((prev) => {
        const next = new Map(prev);
        const existing = prev.get(agentId);
        next.set(agentId, { status: "error", models: existing?.models ?? [] });
        return next;
      });
    }
  }, []);

  const loadModelsForAgents = useCallback(
    (list: readonly AgentInfo[]) => {
      for (const agent of list) {
        void loadModelsForAgent(agent.agent_id);
      }
    },
    [loadModelsForAgent],
  );

  const loadAgents = useCallback(async () => {
    const list = await api.listAgents();
    setAgents(list);
    void loadModelsForAgents(list);
    return list;
  }, [loadModelsForAgents]);

  const loadGlobalSettings = useCallback(async () => {
    const seq = ++settingsRequestSeq.current;
    try {
      const prefs = await api.getSettings();
      if (seq > appliedSettingsSeq.current) {
        appliedSettingsSeq.current = seq;
        setGlobalSettings(prefs);
      }
      return true;
    } catch {
      // Keep the workspace usable while saved onboarding status is unknown.
      return false;
    }
  }, []);

  const lastHealthCheckAtRef = useRef(0);
  const loadHealth = useCallback(async (silent = false) => {
    lastHealthCheckAtRef.current = Date.now();
    if (!silent) setRefreshingHealth(true);
    try {
      const res = await api.health();
      setHealthList(res.agents);
      if (res.data_dir) setDataDir(res.data_dir);
    } catch (err) {
      if (!silent) showError(err);
    } finally {
      if (!silent) setRefreshingHealth(false);
    }
  }, [showError]);

  useEffect(() => {
    const checkSilent = (minGapMs: number) => {
      if (document.hidden) return;
      if (Date.now() - lastHealthCheckAtRef.current < minGapMs) return;
      void loadHealth(true);
    };
    const onFocus = () => checkSilent(15_000);
    const onNetChange = () => void loadHealth(true);
    const timer = window.setInterval(() => checkSilent(55_000), 60_000);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onNetChange);
    window.addEventListener("offline", onNetChange);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onNetChange);
      window.removeEventListener("offline", onNetChange);
    };
  }, [loadHealth]);

  const loadQuotas = useCallback(async (force = false, agentId?: AgentId) => {
    const seq = ++quotaSeqRef.current;
    if (!agentId) setRefreshingQuotas(true);
    try {
      const res = await api.agentQuotas({ force, agent_id: agentId });
      if (!res?.agents) return;
      setQuotaMap((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const item of res.agents) {
          const applied = appliedQuotaSeqRef.current.get(item.agent_id) ?? 0;
          if (seq < applied) continue;
          appliedQuotaSeqRef.current.set(item.agent_id, seq);
          next.set(item.agent_id, item);
          changed = true;
        }
        return changed ? next : prev;
      });
    } catch {
      // Ignore transient quota fetch errors.
    } finally {
      if (!agentId && quotaSeqRef.current === seq) setRefreshingQuotas(false);
    }
  }, []);

  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") {
        void loadQuotas(false);
      }
    };
    const timer = window.setInterval(refreshIfVisible, 5 * 60_000);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [loadQuotas]);

  const [customSlashCommands, setCustomSlashCommands] = useState<SlashCommand[]>([]);
  const [skillSlashCommands, setSkillSlashCommands] = useState<Array<{ id: string; trigger: string; name: string; description: string; content_md: string }>>([]);
  const [workflowsList, setWorkflowsList] = useState<Workflow[]>([]);

  const loadSlashCatalog = useCallback(async () => {
    const [cmds, sks, wfs] = await Promise.all([
      api.listSlashCommands().catch(() => null),
      api.listSkills().catch(() => null),
      api.listWorkflows().catch(() => null),
    ]);
    if (cmds) setCustomSlashCommands(cmds);
    if (sks) {
      setSkillSlashCommands(
        sks
          .filter((s) => Boolean(s.slash_command))
          .map((s) => ({ id: s.id, trigger: s.slash_command!, name: s.name, description: s.description, content_md: s.content_md })),
      );
    }
    if (wfs) setWorkflowsList(wfs);
  }, []);

  const loadUsage = useCallback(async (workId?: string | null) => {
    const seq = ++usageSeqRef.current;
    const requestedWork = workId ?? null;
    try {
      const summary = await api.usageSummary(requestedWork);
      if (usageSeqRef.current !== seq || activeWorkRef.current !== requestedWork) return;
      setUsageSummary({ ...summary, workId: requestedWork });
    } catch {
      // Ignore transient usage fetch errors.
    }
  }, []);

  const selectWork = useCallback((work: Work | null) => {
    boardManualOverrideRef.current = false;
    if (!work) {
      setActiveWorkId(null);
      setBoardOpen(false);
      return;
    }
    setActiveWorkId(work.id);
    const savedRoom = lastRoomByWorkRef.current?.[work.id];
    const validSaved =
      savedRoom !== undefined &&
      ((savedRoom === "main" && work.members.length >= 2) || work.members.includes(savedRoom));
    setActiveRoom(validSaved ? savedRoom : resolveDefaultRoom(work));
    setBoardOpen(shouldAutoOpenBoard(work));
  }, []);

  const loadWorks = useCallback(async () => {
    const list = await api.listWorks();
    setWorks(list);
    const currentId = activeWorkRef.current;
    const existing = currentId ? list.find((w) => w.id === currentId) : null;
    if (existing) {
      return list;
    }
    selectWork(list[0] ?? null);
    return list;
  }, [selectWork]);

  const fullRefreshRoomRef = useRef<string | null>(null);
  const syncMessages = useCallback(async (workId: string, room: RoomId) => {
    // Hold new arrivals until missing predecessors have their room numbers.
    const roomKey = `${workId}:${room}`;
    const needsFull = fullRefreshRoomRef.current === roomKey;
    const buffered = [...(pendingRoomMessages.current ?? [])];
    pendingRoomMessages.current = buffered;
    const since = needsFull ? 0 : (lastMsgIdRef.current ?? 0);
    let history: Message[] = [];
    let complete = false;
    try {
      history = await api.listMessages(workId, room, since);
      complete = true;
    } finally {
      if (pendingRoomMessages.current === buffered && activeWorkRef.current === workId && activeRoomRef.current === room) {
        pendingRoomMessages.current = null;
        const batch = mergeMessages(history, buffered);
        if (needsFull && complete) {
          if (fullRefreshRoomRef.current === roomKey) fullRefreshRoomRef.current = null;
          lastMsgIdRef.current = batch.at(-1)?.id ?? 0;
          setMessages(batch);
          if (room === "main") {
            setMainHasHistory(batch.length > 0);
            mainMergeLoadedWorkRef.current = workId;
            setMainMergeMessages(batch.filter((m) => m.intent === "handoff" || m.intent === "quote"));
          }
        } else {
          lastMsgIdRef.current = complete ? Math.max(since, batch.at(-1)?.id ?? 0) : null;
          setMessages(prev => mergeMessages(prev, batch));
          if (room === "main") {
            if (batch.length) setMainHasHistory(true);
            if (complete) {
              mainMergeLoadedWorkRef.current = workId;
              const merges = batch.filter((m) => m.intent === "handoff" || m.intent === "quote");
              if (merges.length) setMainMergeMessages((prev) => mergeMessages(prev, merges));
            }
          }
        }
      }
    }
  }, []);

  const [loadedRoomKey, setLoadedRoomKey] = useState<string | null>(null);
  const [sentMainIdsVersion, setSentMainIdsVersion] = useState(0);
  const [pausedQueueIds, setPausedQueueIds] = useState<ReadonlySet<string>>(() => new Set());
  const [sendingQueueId, setSendingQueueId] = useState<string | null>(null);
  const sendingQueueIdRef = useRef<string | null>(null);
  const terminalRunStatusRef = useRef<Map<string, Run["status"]>>(new Map());
  const runsMutationSeqRef = useRef<number>(0);

  const [liveRunsByWork, setLiveRunsByWork] = useState<Record<string, string[]>>({});
  const applyRunList = useCallback((workRuns: readonly Run[], seqAtStart: number) => {
    for (const r of workRuns) {
      if (TERMINAL_STATUSES.has(r.status)) {
        terminalRunStatusRef.current.set(r.id, r.status);
      }
    }
    const targetWid = workRuns[0]?.work_id ?? activeWorkRef.current;
    if (targetWid) {
      const liveIds = workRuns
        .filter((r) => {
          const st = terminalRunStatusRef.current.get(r.id) ?? r.status;
          return LIVE_STATUSES.has(st);
        })
        .map((r) => r.id);
      setLiveRunsByWork((prev) => {
        const current = prev[targetWid] ?? [];
        if (current.length === liveIds.length && current.every((id, i) => id === liveIds[i])) return prev;
        const next = { ...prev };
        if (liveIds.length > 0) next[targetWid] = liveIds;
        else delete next[targetWid];
        return next;
      });
    }
    const isStaleSnapshot = seqAtStart < runsMutationSeqRef.current;
    setRuns((prev) => {
      const normalized = workRuns.map((r) => {
        const terminal = terminalRunStatusRef.current.get(r.id);
        return terminal && terminal !== r.status ? { ...r, status: terminal } : r;
      });
      if (!isStaleSnapshot) return normalized;
      const incomingIds = new Set(normalized.map((r) => r.id));
      const newerOnly = prev
        .filter((r) => !incomingIds.has(r.id) && r.work_id === activeWorkRef.current)
        .map((r) => {
          const terminal = terminalRunStatusRef.current.get(r.id);
          return terminal && terminal !== r.status ? { ...r, status: terminal } : r;
        });
      return [...newerOnly, ...normalized];
    });
  }, []);

  const loadRoomData = useCallback(async (workId: string, room: RoomId, seq: number, isSingleMember: boolean) => {
    const runsSeqAtStart = runsMutationSeqRef.current;
    const [, board, workRuns, mainProbe] = await Promise.all([
      syncMessages(workId, room),
      api.listBoard(workId),
      api.listRuns(workId),
      isSingleMember && room !== "main" ? api.listMessages(workId, "main", 0) : Promise.resolve(null),
    ]);
    if (
      roomLoadSeqRef.current !== seq ||
      activeWorkRef.current !== workId ||
      activeRoomRef.current !== room
    ) {
      return;
    }
    setBoardItems(board);
    const hasEffectiveRules = board.some((item) => item.status !== "archived");
    if (!boardManualOverrideRef.current && !hasEffectiveRules) {
      setBoardOpen(false);
    }
    applyRunList(workRuns, runsSeqAtStart);
    setLoadedRoomKey(`${workId}:${room}`);
    if (mainProbe !== null) {
      setMainHasHistory(mainProbe.length > 0);
    }
  }, [syncMessages, applyRunList]);

  const [firstLaunch,setFirstLaunch] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [retracting, setRetracting] = useState(false);
  const [draftRestore, setDraftRestore] = useState<{
    seq: number;
    workId: string;
    room: RoomId;
    text: string;
    images?: readonly PendingDraftImage[];
    docs?: readonly PendingDraftDoc[];
  } | null>(null);
  const draftRestoreSeqRef = useRef(0);
  const onboardingOpen = checkEnvironment || (firstLaunch && !works.length && !globalSettings.onboardingCompleted);
  // Initial bootstrap
  useEffect(() => {
    let current = true;
    void Promise.all([loadGlobalSettings(),loadWorks()]).then(([known,list]) => {
      if (current && known && !list.length) setFirstLaunch(true);
    }).catch(showError);
    void Promise.all([loadAgents(),loadHealth(),loadUsage(null),loadQuotas(false),loadSlashCatalog()]).catch(showError);
    return () => { current = false; };
  }, [loadAgents, loadGlobalSettings, loadWorks, loadHealth, loadUsage, loadQuotas, loadSlashCatalog, showError]);

  // Immediately clear cross-work state when switching works so stale work A never displays under work B
  useEffect(() => {
    terminalRunStatusRef.current.clear();
    runsMutationSeqRef.current += 1;
    setSelectedQuoteIds([]);
    setReviewMessage(null);setSelectedReview(null);setLocate((prev) => (prev && prev.work === activeWorkId ? prev : null));
    setBoardItems([]);
    setRuns([]);
    setStreamBuffers(new Map());
    setMainHasHistory(false);
    setMainMergeMessages([]);
    mainMergeLoadedWorkRef.current = null;
    setSnapshotsOpen(false);
    setTargetSnapshot(null);
    setLedgerOpen(false);
    setNotices((prev) => (activeWorkId ? prev.filter((n) => n.work_id === activeWorkId) : []));
    void loadUsage(activeWorkId);
  }, [activeWorkId, loadUsage]);

  // Immediately clear messages when switching work or room; keep work-scoped notices across room tabs
  const boundRoot = activeWork?.root_path;
  useEffect(() => {
    if (!activeWorkId || !boundRoot) { setSnapshotList(null); return; }
    let current = true;
    api.listSnapshots(activeWorkId).then(rows => {
      if (current) setSnapshotList({work: activeWorkId, root: boundRoot, rows});
    }).catch(() => {});
    return () => { current = false; };
  }, [activeWorkId, boundRoot, snapshotRevision]);

  const feed=reviewFeed && reviewFeed.work===activeWorkId && reviewFeed.root===(boundRoot ?? null) ? reviewFeed.data:null;
  const workSnapshots=snapshotList?.work===activeWorkId && snapshotList?.root===boundRoot ? snapshotList?.rows ?? []:[];
  useEffect(()=>{
    if (!activeWorkId) return;
    let current=true, seq=0;
    const load=async()=>{
      const ticket=++seq;
      try {
        const data=await api.listReviews(activeWorkId);
        if(current && ticket===seq) setReviewFeed({work:activeWorkId,root:boundRoot ?? null,data});
      } catch { if(current && ticket===seq) setReviewFeed(null); }
    };
    void load();
    window.addEventListener("focus",load);
    const timer=window.setInterval(()=>{if(!document.hidden) void load();},30000);
    return ()=>{current=false;window.clearInterval(timer);window.removeEventListener("focus",load);};
  },[activeWorkId,boundRoot,reviewRevision,snapshotRevision]);
  function locateReview(r:Review) {
    const sourceRoom=JSON.parse(r.history_json)[0]?.source_room;
    if (activeWork && sourceRoom && (sourceRoom==="main" || activeWork.members.includes(sourceRoom))) {
      setActiveRoom(sourceRoom);
      setLocate({work:r.work_id,id:"review-"+r.id});
    }
    setSelectedReview(r);
  }
  function reviewSaved(r:Review) {
    if(activeWorkRef.current!==r.work_id) return;
    setReviewFeed(previous=>previous?.work===r.work_id ? {...previous,data:{...previous.data,reviews:[r,...previous.data.reviews.filter(row=>row.id!==r.id)]}}:previous);
    refreshReviews(n=>n+1);
  }
  useEffect(()=>{
    if(!locate || locate.work!==activeWorkId) return;
    const el=document.getElementById(locate.id);
    if(el){el.scrollIntoView({block:"center"});el.focus({preventScroll:true});setLocate(null);}
  },[locate,activeWorkId,activeRoom,messages,boardItems,boardOpen]);
  const activeWorkMemberCount = activeWork?.members.length ?? 0;
  useEffect(() => {
    const seq = ++roomLoadSeqRef.current;
    setLoadedRoomKey(null);
    setQueuedByRoom((prev) => {
      let changed = false;
      const next: Record<string, QueuedComposerItem[]> = {};
      for (const [k, items] of Object.entries(prev)) {
        if (items.some((item) => item.editing)) {
          changed = true;
          next[k] = items.map((item) => (item.editing ? { ...item, editing: false } : item));
        } else {
          next[k] = items;
        }
      }
      return changed ? next : prev;
    });
    setMessages([]);
    lastMsgIdRef.current = null;
    pendingRoomMessages.current = null;
    if (!activeWorkId) return;
    void loadRoomData(activeWorkId, activeRoom, seq, activeWorkMemberCount < 2).catch(showError);
  }, [activeWorkId, activeRoom, activeWorkMemberCount, loadRoomData, showError]);

  // Live WebSocket subscription + work-scoped reconnect catch-up
  useEffect(() => {
    let wasDisconnected = false;
    const close = connectSocket(
      (event: WebSocketEvent) => {
        notifyDesktop(event, settingsRef.current);
        if ((event.type === "run_status" && event.blind_group_id && event.work_id === activeWorkRef.current &&
            (event.status === "queued" || TERMINAL_STATUSES.has(event.status))) ||
            (event.type === "new_message" && event.message.work_id === activeWorkRef.current && event.message.intent === "quote"))
          refreshBlind(n => n + 1);
        if (event.type==="review_changed") {
          if(event.work_id===activeWorkRef.current) refreshReviews(n=>n+1);
          return;
        }
        if ((event.type==="message_updated" || event.type==="new_message") && event.message.choices_json) {
          if (event.message.work_id===activeWorkRef.current) refreshReviews(n=>n+1);
          void refreshInbox();
        }
        if (event.type === "new_message") {
          const msg = event.message;
          if (msg.work_id === activeWorkRef.current && msg.room === "main") {
            setMainHasHistory(true);
            if (msg.intent === "handoff" || msg.intent === "quote") {
              setMainMergeMessages((prev) => mergeMessages(prev, [msg]));
            }
          }
          if (msg.work_id === activeWorkRef.current && msg.room === activeRoomRef.current) {
            if (pendingRoomMessages.current) pendingRoomMessages.current.push(msg);
            else {
              setMessages(prev => mergeMessages(prev, [msg]));
              if (lastMsgIdRef.current !== null) lastMsgIdRef.current = Math.max(lastMsgIdRef.current, msg.id);
              if (msg.sender_kind === "agent" && msg.run_id) {
                const beamId = `${msg.id}-${Date.now()}`;
                const color = agentColors(msg.sender_id).dot;
                window.setTimeout(() => {
                  setLightBeams((prev) => [
                    ...prev.slice(-8),
                    {
                      id: beamId,
                      sourceSelector: `#message-${msg.id}`,
                      targetSelector: `[data-tree-node="run:${msg.run_id}"]`,
                      color,
                    },
                  ]);
                }, 60);
              }
            }
          } else if (msg.sender_kind === "agent") {
            const key = `${msg.work_id}:${msg.room}`;
            setUnreadRoomsByKey((prev) => {
              if (prev.has(key)) return prev;
              const next = new Set(prev);
              next.add(key);
              return next;
            });
          }
          return;
        }
        if (event.type === "human_mentioned") {
          if (event.work_id !== activeWorkRef.current || event.room !== activeRoomRef.current) {
            const key = `${event.work_id}:${event.room}`;
            setMentionedRoomsByKey((prev) => {
              if (prev.has(key)) return prev;
              const next = new Set(prev);
              next.add(key);
              return next;
            });
          }
          return;
        }
        if (event.type === "message_updated") {
          const msg = event.message;
          if (msg.work_id === activeWorkRef.current && msg.room === activeRoomRef.current) {
            pendingRoomMessages.current?.push(msg);
            setMessages((prev) => prev.map((m) => (m.id === msg.id ? msg : m)));
          }
          return;
        }
        if (event.type === "board_changed") {
          void refreshInbox();
          void api.listWorks().then(setWorks).catch(() => {});
          const targetWork = event.work_id;
          if (targetWork === activeWorkRef.current) {
            void api
              .listBoard(targetWork)
              .then((items) => {
                if (activeWorkRef.current === targetWork) setBoardItems(items);
              })
              .catch(() => {});
          }
          return;
        }
        if (event.type === "text_delta") {
          if (event.work_id === activeWorkRef.current) {
            setStreamBuffers((prev) => {
              const next = new Map(prev);
              next.set(event.run_id, (next.get(event.run_id) ?? "") + event.text);
              return next;
            });
          }
          return;
        }
        if (event.type === "run_activity") {
          if (event.work_id === activeWorkRef.current) {
            setRunActivities((prev) => {
              const next = new Map(prev);
              const existing = next.get(event.run_id) ?? [];
              const item: RunActivityItem = {
                kind: event.kind,
                label: event.label,
                ...(event.detail ? { detail: event.detail } : {}),
              };
              const last = existing.at(-1);
              if (last && last.kind === item.kind && last.label === item.label && last.detail === item.detail) {
                return prev;
              }
              const updated = last && last.kind === "reasoning" && item.kind === "reasoning"
                ? [...existing.slice(0, -1), item]
                : [...existing.slice(-11), item];
              next.set(event.run_id, updated);
              return next;
            });
          }
          return;
        }
        if (event.type === "run_notice") {
          if (event.kind === "permission_denied") return;
          if (event.work_id === activeWorkRef.current) {
            setNotices((prev) => [
              ...prev
                .filter(
                  (n) =>
                    !(
                      n.work_id === event.work_id &&
                      n.room === event.room &&
                      n.kind === event.kind &&
                      n.text === event.text
                    ),
                )
                .slice(-60),
              {
                id: `${event.run_id}-${Date.now()}-${Math.random()}`,
                work_id: event.work_id,
                run_id: event.run_id,
                room: event.room,
                kind: event.kind,
                text: event.text,
              },
            ]);
          }
          return;
        }
        if (event.type === "supplement_loaded") {
          if (event.room !== "main" && event.message_ids.length > 0) {
            const key = `myai:sentMainIds:${event.work_id}:${event.room}`;
            try {
              const raw = window.localStorage.getItem(key);
              const prev = raw ? JSON.parse(raw) : [];
              const prevIds = Array.isArray(prev)
                ? prev.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
                : [];
              const merged = [...new Set([...prevIds, ...event.message_ids])].sort((a, b) => a - b);
              window.localStorage.setItem(key, JSON.stringify(merged));
            } catch {
              /* ignore */
            }
            setSentMainIdsVersion((v) => v + 1);
          }
          return;
        }
        if (event.type === "usage_changed" || (event.type === "run_status" && event.status === "queued")) {
          if (event.work_id === activeWorkRef.current) void loadUsage(event.work_id);
          if (event.type === "usage_changed") return;
        }
        if (event.type === "run_status") {
          void refreshInbox();
          setLiveRunsByWork((prev) => {
            const wid = event.work_id;
            const current = prev[wid] ?? [];
            const isLive = LIVE_STATUSES.has(event.status);
            if (isLive) {
              if (current.includes(event.run_id)) return prev;
              return { ...prev, [wid]: [...current, event.run_id] };
            }
            if (!current.includes(event.run_id)) return prev;
            const filtered = current.filter((id) => id !== event.run_id);
            const next = { ...prev };
            if (filtered.length > 0) next[wid] = filtered;
            else delete next[wid];
            return next;
          });
          if (event.status === "completed" && event.work_id === activeWorkRef.current) {
            setNotices((prev) =>
              prev.filter((n) => n.room !== event.room || (n.kind !== "error" && n.kind !== "usage_limit")),
            );
          }
          if (!LIVE_STATUSES.has(event.status)) {
            setStreamBuffers((prev) => {
              if (!prev.has(event.run_id)) return prev;
              const next = new Map(prev);
              next.delete(event.run_id);
              return next;
            });
            setRunActivities((prev) => {
              if (!prev.has(event.run_id)) return prev;
              const next = new Map(prev);
              next.delete(event.run_id);
              return next;
            });
            if (event.work_id === activeWorkRef.current) refreshSnapshots(n => n + 1);
            void loadUsage(activeWorkRef.current);
            void loadQuotas(true, event.room !== "main" ? event.room : undefined);
            if (event.status === "failed" || event.status === "completed" || event.status === "usage_limit") {
              void loadHealth();
            }
          }
          const targetWork = event.work_id;
          if (targetWork === activeWorkRef.current) {
            runsMutationSeqRef.current += 1;
            if (TERMINAL_STATUSES.has(event.status)) {
              terminalRunStatusRef.current.set(event.run_id, event.status);
            }
            setRuns((prev) =>
              prev.some((r) => r.id === event.run_id)
                ? prev.map((r) =>
                    r.id === event.run_id
                      ? { ...r, status: terminalRunStatusRef.current.get(r.id) ?? event.status }
                      : r,
                  )
                : prev,
            );
            const seqAtStart = runsMutationSeqRef.current;
            void api
              .listRuns(targetWork)
              .then((workRuns) => {
                if (activeWorkRef.current === targetWork) applyRunList(workRuns, seqAtStart);
              })
              .catch(() => {});
          }
        }
      },
      (connected) => {
        setWsConnected(connected);
        if (!connected) {
          wasDisconnected = true;
          return;
        }
        if (wasDisconnected && activeWorkRef.current) {
          wasDisconnected = false;
          const workId = activeWorkRef.current;
          const room = activeRoomRef.current;
          void refreshInbox();
          void loadUsage(workId);
          refreshSnapshots(n => n + 1);
          void syncMessages(workId, room).catch(showError);
          void api
            .listBoard(workId)
            .then((items) => {
              if (activeWorkRef.current === workId) setBoardItems(items);
            })
            .catch(() => {});
          const seqAtStart = runsMutationSeqRef.current;
          void api
            .listRuns(workId)
            .then((workRuns) => {
              if (activeWorkRef.current === workId) applyRunList(workRuns, seqAtStart);
            })
            .catch(() => {});
        }
      },
    );
    return close;
  }, [loadUsage, syncMessages, showError, applyRunList, refreshInbox]);

  const activeRuns = useMemo(() => runs.filter((r) => LIVE_STATUSES.has(r.status)), [runs]);
  const failedRuns = useMemo(() => {
    const latestByRoom = new Map<RoomId, Run>();
    for (const run of runs) {
      if (!latestByRoom.has(run.room)) latestByRoom.set(run.room, run);
    }
    return [...latestByRoom.values()].filter((r) => {
      if (!ERROR_STATUSES.has(r.status)) return false;
      if (
        r.error_text &&
        /OAuth.*expired|authentication.failed|HTTP (401|403)|鉴权失败/i.test(r.error_text) &&
        healthMap.get(r.agent_id)?.auth_status === "ok"
      ) {
        return false;
      }
      return true;
    });
  }, [runs, healthMap]);

  const [unreadRoomsByKey, setUnreadRoomsByKey] = useState<ReadonlySet<string>>(() => new Set());
  const [mentionedRoomsByKey, setMentionedRoomsByKey] = useState<ReadonlySet<string>>(() => new Set());
  const prevRoomLocationRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeWorkId) return;
    if (lastRoomByWorkRef.current && lastRoomByWorkRef.current[activeWorkId] !== activeRoom) {
      lastRoomByWorkRef.current[activeWorkId] = activeRoom;
      persistLastRooms(lastRoomByWorkRef.current);
    }
    const key = `${activeWorkId}:${activeRoom}`;
    const prevKey = prevRoomLocationRef.current;
    prevRoomLocationRef.current = key;
    if (prevKey && prevKey !== key) {
      const seenFailedIds = inboxItemsRef.current
        .filter((item) => item.kind === "failed" && item.work_id === activeWorkId && item.room === activeRoom)
        .map((item) => item.id);
      if (seenFailedIds.length > 0) dismissInboxIds(seenFailedIds);
      if (inFlightInboxReqIdsRef.current.size > 0) {
        let maxReqId = 0;
        for (const id of inFlightInboxReqIdsRef.current) {
          if (id > maxReqId) maxReqId = id;
        }
        pendingAutoDismissRef.current = { key, maxReqId };
      } else {
        pendingAutoDismissRef.current = null;
      }
    }
    setUnreadRoomsByKey((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setMentionedRoomsByKey((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, [activeWorkId, activeRoom, dismissInboxIds]);

  const unreadRooms = useMemo(() => {
    const out = new Set<RoomId>();
    if (!activeWorkId) return out;
    const prefix = `${activeWorkId}:`;
    for (const k of unreadRoomsByKey) {
      if (k.startsWith(prefix)) out.add(k.slice(prefix.length) as RoomId);
    }
    return out;
  }, [unreadRoomsByKey, activeWorkId]);

  const mentionedRooms = useMemo(() => {
    const out = new Set<RoomId>();
    if (!activeWorkId) return out;
    const prefix = `${activeWorkId}:`;
    for (const k of mentionedRoomsByKey) {
      if (k.startsWith(prefix)) out.add(k.slice(prefix.length) as RoomId);
    }
    return out;
  }, [mentionedRoomsByKey, activeWorkId]);

  const unreadWorkIds = useMemo(() => {
    const out = new Set<string>();
    for (const k of unreadRoomsByKey) {
      const idx = k.indexOf(":");
      if (idx > 0) {
        const wid = k.slice(0, idx);
        if (wid !== activeWorkId) out.add(wid);
      }
    }
    return out;
  }, [unreadRoomsByKey, activeWorkId]);

  const mentionedWorkIds = useMemo(() => {
    const out = new Set<string>();
    for (const k of mentionedRoomsByKey) {
      const idx = k.indexOf(":");
      if (idx > 0) {
        const wid = k.slice(0, idx);
        if (wid !== activeWorkId) out.add(wid);
      }
    }
    return out;
  }, [mentionedRoomsByKey, activeWorkId]);

  const runningRooms = useMemo(() => new Set<RoomId>(activeRuns.map((r) => r.room)), [activeRuns]);
  const runningWorkIds = useMemo(() => {
    const out = new Set<string>(Object.keys(liveRunsByWork));
    for (const r of activeRuns) out.add(r.work_id);
    return out;
  }, [liveRunsByWork, activeRuns]);
  const pendingProposalCount = useMemo(
    () => boardItems.filter((item) => item.status === "proposed" || item.status === "reconsider").length,
    [boardItems],
  );

  const handleCreateWork = async (input: {
    title: string;
    root_path: string | null;
    extra_roots?: string[];
    rigor_level: "L0" | "L1";
    work_mode: WorkMode;
    members: AgentId[];
  }) => {
    try {
      const created = await api.createWork(input);
      setWorks((prev) => [created, ...prev]);
      selectWork(created);
      setErrorBanner(null);
    } catch (err) {
      showError(err);
      throw err;
    }
  };

  const lastForkMessage = messages.filter(m => m.work_id === activeWorkId && m.room === activeRoom && m.sender_kind !== "system").at(-1);
  const forkFrom = async (messageId: number) => {
    if (!activeWorkId || forkPending.current) return;
    const seq = roomLoadSeqRef.current;
    const stillHere = () => activeWorkRef.current === activeWorkId && activeRoomRef.current === activeRoom && roomLoadSeqRef.current === seq;
    forkPending.current = true;
    setForking(true);
    try {
      const fork = await api.forkWork(activeWorkId, { room: activeRoom, upto_msg_id: messageId });
      setWorks(prev => [fork, ...prev.filter(work => work.id !== fork.id)]);
      if (stillHere()) {
        selectWork(fork);
        setActiveRoom(activeRoom);
        setErrorBanner(null);
      }
    } catch (error) {
      if (stillHere()) showError(error);
    } finally {
      forkPending.current = false;
      setForking(false);
    }
  };

  const handleCompactRoom = async (summary?: string) => {
    if (!activeWorkId || compactPending.current) return;
    const workId = activeWorkId;
    const room = activeRoom;
    compactPending.current = true;
    setCompacting(true);
    try {
      const res = await api.compactRoom(workId, room, summary);
      if (activeWorkRef.current === workId && activeRoomRef.current === room) {
        setMessages((prev) => (prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message]));
        setErrorBanner(null);
      }
    } catch (error) {
      if (activeWorkRef.current === workId) showError(error);
    } finally {
      compactPending.current = false;
      setCompacting(false);
    }
  };

  const handleDeleteWork = async (workId: string) => {
    try {
      await api.deleteWork(workId);
      if (lastRoomByWorkRef.current && workId in lastRoomByWorkRef.current) {
        delete lastRoomByWorkRef.current[workId];
        persistLastRooms(lastRoomByWorkRef.current);
      }
      setWorks((prev) => {
        const next = prev.filter((w) => w.id !== workId);
        if (activeWorkId === workId) {
          selectWork(next[0] ?? null);
        }
        return next;
      });
      setErrorBanner(null);
    } catch (err) {
      showError(err);
    }
  };

  const hasEffectiveRulesForActiveWork = useMemo(
    () => boardItems.some((item) => item.work_id === activeWorkId && item.status !== "archived"),
    [boardItems, activeWorkId],
  );

  const applyToggleRigor = async (workId: string, next: "L0" | "L1") => {
    try {
      const updated = await api.updateWork(workId, { rigor_level: next });
      setWorks((prev) => prev.map((w) => (w.id === updated.id
        ? { ...w, rigor_level: updated.rigor_level, updated_at: Math.max(w.updated_at, updated.updated_at) }
        : w)));
      if (activeWorkRef.current !== workId) return;
      if (!boardManualOverrideRef.current) {
        setBoardOpen(shouldAutoOpenBoard(updated) && hasEffectiveRulesForActiveWork);
      }
      setErrorBanner(null);
    } catch (err) {
      if (activeWorkRef.current === workId) showError(err);
    }
  };

  const handleToggleRigor = async (next: "L0" | "L1") => {
    if (!activeWork || activeWork.rigor_level === next) return;
    const workId = activeWork.id;
    if (messages.length > 0 || mainHasHistory) {
      setPendingModeSwitch({
        title: next === "L0" ? t.rigorL0 : t.rigorL1,
        detail: next === "L0" ? t.switchRigorToL0Confirm : t.switchRigorToL1Confirm,
        apply: () => applyToggleRigor(workId, next),
      });
      return;
    }
    await applyToggleRigor(workId, next);
  };

  const applyChangeWorkMode = async (workId: string, next: WorkMode) => {
    try {
      const updated = await api.updateWork(workId, { work_mode: next });
      setWorks((prev) => prev.map((w) => (w.id === updated.id
        ? { ...w, work_mode: updated.work_mode, updated_at: Math.max(w.updated_at, updated.updated_at) }
        : w)));
      if (activeWorkRef.current === workId) setErrorBanner(null);
    } catch (err) {
      if (activeWorkRef.current === workId) showError(err);
    }
  };

  const handleChangeWorkMode = async (next: WorkMode) => {
    if (!activeWork || activeWork.work_mode === next) return;
    const workId = activeWork.id;
    if (messages.length > 0 || mainHasHistory) {
      const label = next === "chat" ? t.workModeChat : next === "autonomous" ? t.workModeAutonomous : t.workModeStandard;
      setPendingModeSwitch({
        title: label,
        detail: t.switchWorkModeConfirm,
        apply: () => applyChangeWorkMode(workId, next),
      });
      return;
    }
    await applyChangeWorkMode(workId, next);
  };

  const handleUpdateMembers = async (members: AgentId[]) => {
    if (!activeWork) return;
    const workId = activeWork.id;
    const prevWasMulti = activeWork.members.length >= 2;
    try {
      const updated = await api.updateWork(workId, { members });
      setWorks((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
      if (activeWorkRef.current !== workId) return;
      const nextIsMulti = updated.members.length >= 2;
      if (!boardManualOverrideRef.current && prevWasMulti !== nextIsMulti) {
        setBoardOpen(shouldAutoOpenBoard(updated) && hasEffectiveRulesForActiveWork);
      }
      if (activeRoom !== "main" && !updated.members.includes(activeRoom)) {
        setActiveRoom(resolveDefaultRoom(updated));
      } else if (activeRoom === "main" && updated.members.length < 2 && !mainHasHistory) {
        setActiveRoom(updated.members[0]);
      }
      setErrorBanner(null);
    } catch (err) {
      if (activeWorkRef.current === workId) showError(err);
    }
  };

  const handleSend = async (payload: SendMessagePayload): Promise<{ ok: boolean; runIds: string[] }> => {
    const workId = activeWorkId;
    if (!workId) return { ok: false, runIds: [] };
    setSending(true);
    setErrorBanner(null);
    try {
      const res = await api.sendMessage(workId, payload);
      if (activeWorkRef.current === workId) {
        if (res.runs.length > 0) {
          runsMutationSeqRef.current += 1;
          for (const r of res.runs) {
            if (TERMINAL_STATUSES.has(r.status)) {
              terminalRunStatusRef.current.set(r.id, r.status);
            }
          }
          setRuns((prev) => {
            const ids = new Set(prev.map((r) => r.id));
            const added = res.runs
              .filter((r) => !ids.has(r.id))
              .map((r) => {
                const terminal = terminalRunStatusRef.current.get(r.id);
                return terminal && terminal !== r.status ? { ...r, status: terminal } : r;
              });
            return [...added, ...prev];
          });
        }
        if (payload.mode === "blind") {
          const clearedRooms = new Set<RoomId>(payload.targets);
          setNotices((prev) => prev.filter((n) => !clearedRooms.has(n.room)));
        } else {
          const targetRoom: RoomId = payload.mode === "main" ? "main" : payload.room;
          setNotices((prev) => prev.filter((n) => n.room !== targetRoom));
        }
      }
      return { ok: true, runIds: res.runs.map((r) => r.id) };
    } catch (err) {
      if (activeWorkRef.current === workId) showError(err);
      return { ok: false, runIds: [] };
    } finally {
      setSending(false);
    }
  };

  const writePolicySeqRef = useRef<Map<string, number>>(new Map());
  const writePolicyChainRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const confirmedWritePolicyRef = useRef<Map<string, WritePolicy>>(new Map());

  const handleChoose = async (messageId: number, choiceId: string) => {
    if (!activeWorkId) return;
    const workId = activeWorkId;
    const currentRoom = activeRoom;
    try {
      const chosen = await api.choose(workId, messageId, choiceId);
      if (chosen?.navigate_room && activeWorkRef.current === workId && activeRoomRef.current === currentRoom) {
        setActiveRoom(chosen.navigate_room);
      } else if (choiceId.startsWith("perm_retry_work:")) {
        const seqBefore = writePolicySeqRef.current.get(workId) ?? 0;
        api.listWorks().then((list) => {
          const updated = list.find((w) => w.id === workId);
          if (updated && (writePolicySeqRef.current.get(workId) ?? 0) === seqBefore) {
            const persisted = updated.write_policy ?? "read_only";
            confirmedWritePolicyRef.current.set(workId, persisted);
            setWorks((prev) => prev.map((w) => (w.id === updated.id
              ? { ...w, write_policy: persisted, updated_at: Math.max(w.updated_at, updated.updated_at) }
              : w)));
          }
        }).catch(() => { /* ignore */ });
      }
    } catch (err) {
      if (activeWorkRef.current === workId && activeRoomRef.current === currentRoom) showError(err);
    }
  };

  useEffect(() => {
    if (!activeWorkId) return;
    let current = true;
    api.listBlindGroups(activeWorkId).then(groups => {
      if (current) setBlindFeed({ work: activeWorkId, groups });
    }).catch(error => { if (current) showError(error); });
    return () => { current = false; };
  }, [activeWorkId, blindRevision, wsConnected, showError]);

  const prevWsConnectedRef = useRef(false);
  useEffect(() => {
    const wasConnected = prevWsConnectedRef.current;
    prevWsConnectedRef.current = wsConnected;
    if (!activeWorkId) return;
    if (activeRoom === "main") return;
    const reconnected = !wasConnected && wsConnected;
    if (!reconnected && mainMergeLoadedWorkRef.current === activeWorkId) return;
    let current = true;
    api.listMessages(activeWorkId, "main", 0).then((list) => {
      if (!current) return;
      mainMergeLoadedWorkRef.current = activeWorkId;
      setMainMergeMessages((prev) => mergeMessages(prev, list.filter((m) => m.intent === "handoff" || m.intent === "quote")));
    }).catch(() => { /* ignore */ });
    return () => { current = false; };
  }, [activeWorkId, activeRoom, wsConnected]);

  const handleBlindAction = async (group: string, run?: string, published = false) => {
    if (!activeWorkId) return;
    try {
      if (run) await api.retryBlind(activeWorkId, run, published);
      else {
        await api.publishBlind(activeWorkId, group);
        if (activeWorkRef.current === activeWorkId) setActiveRoom("main");
      }
    } catch (error) {
      if (activeWorkRef.current === activeWorkId) showError(error);
    } finally { refreshBlind(n => n + 1); }
  };

  const handleStopRun = async (runId: string) => {
    if (!activeWorkId) return;
    try {
      await api.stopRun(activeWorkId, runId);
    } catch (err) {
      showError(err);
    }
  };

  const handleQuoteToMain = async (sourceMsgIds: number[], targets: AgentId[]): Promise<boolean> => {
    if (!activeWorkId) return false;
    const workId = activeWorkId;
    try {
      await api.quote(workId, sourceMsgIds, targets);
      if (activeWorkRef.current !== workId) return false;
      setActiveRoom("main");
      setErrorBanner(null);
      return true;
    } catch (err) {
      if (activeWorkRef.current === workId) showError(err);
      return false;
    }
  };

  const handleAddBoard = async (column: BlackboardItem["column_kind"], content: string) => {
    if (!activeWorkId) return;
    try {
      await api.createBoardItem(activeWorkId, column, content);
      setErrorBanner(null);
    } catch (err) {
      showError(err);
    }
  };

  const handleUpdateBoard = async (itemId: string, content: string) => {
    if (!activeWorkId) return;
    try {
      await api.updateBoardItem(activeWorkId, itemId, { content });
      setErrorBanner(null);
    } catch (err) {
      showError(err);
    }
  };

  const handleDeleteBoard = async (itemId: string) => {
    if (!activeWorkId) return;
    try {
      await api.deleteBoardItem(activeWorkId, itemId);
      setErrorBanner(null);
    } catch (err) {
      showError(err);
    }
  };

  const handleReviewProposal = async (itemId: string, decision: "confirm" | "reject") => {
    if (!activeWorkId) return;
    try {
      await api.reviewProposal(activeWorkId, itemId, decision);
      setErrorBanner(null);
    } catch (err) {
      showError(err);
    }
  };

  const handleReconsiderBoard = async (itemId: string) => {
    if (!activeWorkId) return;
    try {
      await api.reconsiderBoardItem(activeWorkId, itemId);
      setErrorBanner(null);
    } catch (err) {
      showError(err);
    }
  };

  const handleDraftBoard = async (agentId: AgentId) => {
    if (!activeWorkId) return;
    setDrafting(true);
    setErrorBanner(null);
    try {
      await api.draftBoard(activeWorkId, agentId);
    } catch (err) {
      showError(err);
    } finally {
      setDrafting(false);
    }
  };

  const handleSaveGlobalSettings = async (patch: Partial<GlobalSettings>) => {
    if (settingsWritePending.current) return false;
    const seq = ++settingsRequestSeq.current;
    settingsWritePending.current = true;
    setSavingSettings(true);
    setSettingsError(null);
    try {
      const updated = await api.updateSettings(patch);
      appliedSettingsSeq.current = seq;
      setGlobalSettings(updated);
      return true;
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      settingsWritePending.current = false;
      setSavingSettings(false);
    }
  };

  const writeModelCatalog = async (agentId: AgentId, write: () => Promise<ModelOption[]>) => {
    const pending = pendingModelWrites.current;
    if (pending.has(agentId)) throw new Error(t.modelListSavePending);
    pending.add(agentId);
    setSavingModelAgents(new Set(pending));
    try {
      const models = await write();
      modelSeqRef.current.set(agentId, (modelSeqRef.current.get(agentId) ?? 0) + 1);
      setModelCatalogs(prev => new Map(prev).set(agentId, { status: "ready", models }));
    } finally {
      pending.delete(agentId);
      setSavingModelAgents(new Set(pending));
    }
  };

  const handleUpdateAgent = async (
    agentId: AgentId,
    body: {
      enabled?: boolean;
      label?: string;
      trustFingerprint?: string | null;
      allowWorkspaceFiles?: boolean;
      allowClientPlugins?: boolean;
      allowAutoParticipate?: boolean;
      defaultModel?: string | null;
      defaultEffort?: AgentInfo["default_effort"];
      models?: ModelOption[];
    },
  ) => {
    const update = async () => {
      const updated = await api.updateAgent(agentId, body);
      setAgents(prev => prev.map(agent => agent.agent_id === agentId ? updated : agent));
    };
    const models = body.models;
    if (models !== undefined) {
      await writeModelCatalog(agentId, async () => {
        await update();
        return models;
      });
    } else {
      await update();
    }
    void loadHealth();
  };

  const handleSyncModels = (agentId: AgentId) =>
    writeModelCatalog(agentId, () => api.syncModels(agentId));

  const handleSaveSecret = async (agentId: AgentId, apiKey: string) => {
    await api.setSecret(agentId, apiKey);
    const current = agents.find((a) => a.agent_id === agentId);
    if (current && !current.enabled) {
      await api.updateAgent(agentId, { enabled: true });
    }
    await loadAgents();
    await loadHealth();
    appliedQuotaSeqRef.current.set(agentId, ++quotaSeqRef.current);
    void loadQuotas(true, agentId);
  };

  const handleDeleteSecret = async (agentId: AgentId) => {
    await api.deleteSecret(agentId);
    await loadAgents();
    await loadHealth();
    appliedQuotaSeqRef.current.set(agentId, ++quotaSeqRef.current);
    void loadQuotas(true, agentId);
  };

  const handleCreateAgent = async (payload: CreateAgentPayload): Promise<AgentInfo> => {
    const created = await api.createAgent(payload);
    setAgents((prev) => [...prev.filter((a) => a.agent_id !== created.agent_id), created]);
    void loadModelsForAgent(created.agent_id);
    void loadHealth();
    return created;
  };

  const handleDeleteAgent = async (agentId: AgentId) => {
    await api.deleteAgent(agentId);
    setAgents((prev) => prev.filter((a) => a.agent_id !== agentId));
    setModelCatalogs((prev) => {
      if (!prev.has(agentId)) return prev;
      const next = new Map(prev);
      next.delete(agentId);
      return next;
    });
    void loadHealth();
  };

  useEffect(() => {
    const keydown = (event:KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.defaultPrevented) return;
      if (onboardingOpen) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSwitcherOpen(true);
        return;
      }
      if (event.key !== "Escape" || switcherOpen || settingsView.open || snapshotsOpen || ledgerOpen ||
          document.querySelector('[role="dialog"], [data-popup]')) return;
      const composer = document.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
      if (composer?.value || (event.target instanceof HTMLElement && event.target !== composer &&
          event.target.closest("input,textarea,select,[contenteditable=true]"))) return;
      const latest = activeRuns.filter(run => run.room === activeRoom && run.work_id === activeWorkId)
        .sort((a,b) => b.started_at - a.started_at)[0];
      if (latest) { event.preventDefault(); void handleStopRun(latest.id); }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  });

  const isReadOnlyMain = activeWork !== null && activeRoom === "main" && activeWork.members.length < 2;
  const activeQueueKey = activeWork ? `${activeWork.id}:${activeRoom}` : null;
  const activeRoomHasRuns = activeWork
    ? activeRuns.some((r) => r.work_id === activeWork.id && r.room === activeRoom)
    : false;
  const currentRoomQueue = activeQueueKey ? (queuedByRoom[activeQueueKey] ?? []) : [];
  const humanQueueClientIdRef = useRef<string>(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `win-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
  );
  const desiredHumanQueueRef = useRef<Set<string>>(new Set());
  const confirmedHumanQueueRef = useRef<Set<string>>(new Set());
  const inFlightHumanQueueRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const reconcileHumanQueue = useCallback((workId: string, forceHeartbeat = false) => {
    if (!mountedRef.current || inFlightHumanQueueRef.current.has(workId)) return;
    const want = desiredHumanQueueRef.current.has(workId);
    const confirmed = confirmedHumanQueueRef.current.has(workId);
    if (want === confirmed && !(forceHeartbeat && want)) return;
    const clientId = humanQueueClientIdRef.current;
    inFlightHumanQueueRef.current.add(workId);
    let succeeded = false;
    void api
      .setHumanQueue(workId, clientId, want)
      .then(() => {
        succeeded = true;
        if (want) confirmedHumanQueueRef.current.add(workId);
        else confirmedHumanQueueRef.current.delete(workId);
      })
      .catch(() => {
        /* leave confirmed state untouched so reconnect or next change retries */
      })
      .finally(() => {
        inFlightHumanQueueRef.current.delete(workId);
        if (!mountedRef.current) return;
        const nextWant = desiredHumanQueueRef.current.has(workId);
        const stillNeedsSync = nextWant !== confirmedHumanQueueRef.current.has(workId);
        if (stillNeedsSync && (succeeded || nextWant !== want)) {
          reconcileHumanQueue(workId);
        }
      });
  }, []);
  useEffect(() => {
    const desiredPending = new Set<string>();
    for (const [key, items] of Object.entries(queuedByRoom)) {
      if (!key.endsWith(":main")) continue;
      if (items.some((item) => !item.workflowGroup)) {
        desiredPending.add(key.slice(0, -":main".length));
      }
    }
    desiredHumanQueueRef.current = desiredPending;
    const allWorkIds = new Set<string>([...desiredPending, ...confirmedHumanQueueRef.current]);
    for (const workId of allWorkIds) {
      reconcileHumanQueue(workId);
    }
  }, [queuedByRoom, wsConnected, reconcileHumanQueue]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!mountedRef.current || !wsConnected) return;
      for (const workId of desiredHumanQueueRef.current) {
        reconcileHumanQueue(workId, true);
      }
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [wsConnected, reconcileHumanQueue]);
  useEffect(() => {
    mountedRef.current = true;
    const clearClientQueues = () => {
      const clientId = humanQueueClientIdRef.current;
      const toClear = new Set<string>([
        ...confirmedHumanQueueRef.current,
        ...desiredHumanQueueRef.current,
        ...inFlightHumanQueueRef.current,
      ]);
      for (const workId of toClear) {
        void api.setHumanQueue(workId, clientId, false).catch(() => {});
      }
      confirmedHumanQueueRef.current.clear();
      desiredHumanQueueRef.current.clear();
    };
    window.addEventListener("pagehide", clearClientQueues);
    window.addEventListener("beforeunload", clearClientQueues);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", clearClientQueues);
      window.removeEventListener("beforeunload", clearClientQueues);
      clearClientQueues();
    };
  }, []);
  const latestRoomRun = useMemo(() => {
    if (!activeWork) return null;
    const roomOnly = runs
      .filter((r) => r.work_id === activeWork.id && r.room === activeRoom && r.usage_json && r.usage_json !== "{}")
      .sort((a, b) => b.started_at - a.started_at);
    const withRealContext = roomOnly.find((r) => {
      try {
        const parsed = JSON.parse(r.usage_json) as { context_tokens?: unknown };
        if (typeof parsed.context_tokens !== "number" || parsed.context_tokens <= 0) return false;
        // Skip legacy pre-fix Codex resume runs whose thread-cumulative sum exceeded its 400k window.
        if (r.agent_id === "codex" && parsed.context_tokens > 400_000) return false;
        return true;
      } catch {
        return false;
      }
    });
    return withRealContext ?? roomOnly[0] ?? null;
  }, [runs, activeWork, activeRoom]);
  const compactedAfterLatestRun = useMemo(() => {
    if (!activeWork) return false;
    const latestCheckpoint = messages
      .filter(
        (m) =>
          m.work_id === activeWork.id &&
          m.room === activeRoom &&
          m.sender_kind === "system" &&
          m.content_md.startsWith("[上下文压缩检查点]"),
      )
      .at(-1);
    if (!latestCheckpoint) return false;
    const runTime = latestRoomRun?.ended_at ?? latestRoomRun?.started_at ?? 0;
    return latestCheckpoint.created_at >= runTime;
  }, [activeWork, activeRoom, messages, latestRoomRun]);

  const getKnownRunStatus = useCallback(
    (runId: string) => terminalRunStatusRef.current.get(runId) ?? runs.find((r) => r.id === runId)?.status,
    [runs],
  );

  const canSendQueuedItemNow = useCallback(
    (item: QueuedComposerItem) => {
      if (!activeQueueKey || loadedRoomKey !== activeQueueKey) return false;
      if (sending || Boolean(item.editing) || sendingQueueId === item.id) return false;
      if (item.workflowGroup) {
        if (activeRoomHasRuns) return false;
        if (item.awaitingPredecessorDispatch) return false;
        if (item.prerequisiteRunIds !== undefined) {
          if (item.prerequisiteRunIds.length === 0) return false;
          if (!item.prerequisiteRunIds.every((id) => getKnownRunStatus(id) === "completed")) return false;
        }
      }
      return true;
    },
    [activeQueueKey, loadedRoomKey, sending, sendingQueueId, activeRoomHasRuns, getKnownRunStatus],
  );

  useEffect(() => {
    if (!activeQueueKey || loadedRoomKey !== activeQueueKey || activeRoomHasRuns || sending || drainingQueueRef.current) return;
    if (currentRoomQueue.length === 0) return;

    // 1. Mark any workflow stages whose prerequisite runs have already failed as paused
    const newlyPausedIds: string[] = [];
    const failedGroups = new Set<string>();
    for (const item of currentRoomQueue) {
      if (item.prerequisiteRunIds !== undefined) {
        const failedOrEmpty =
          item.prerequisiteRunIds.length === 0 ||
          item.prerequisiteRunIds.some((id) => {
            const st = getKnownRunStatus(id);
            return st !== undefined && FAILURE_STATUSES.has(st);
          });
        if (failedOrEmpty) {
          if (!pausedQueueIds.has(item.id)) newlyPausedIds.push(item.id);
          if (item.workflowGroup) failedGroups.add(item.workflowGroup);
        }
      }
    }
    if (failedGroups.size > 0) {
      for (const item of currentRoomQueue) {
        if (item.workflowGroup && failedGroups.has(item.workflowGroup) && !pausedQueueIds.has(item.id)) {
          newlyPausedIds.push(item.id);
        }
      }
    }
    if (newlyPausedIds.length > 0) {
      setPausedQueueIds((prev) => {
        const updated = new Set(prev);
        for (const id of newlyPausedIds) updated.add(id);
        return updated;
      });
    }

    // 2. Find the first runnable item, skipping paused/failed workflows so independent items behind them can proceed
    let next: QueuedComposerItem | undefined;
    for (const item of currentRoomQueue) {
      if (pausedQueueIds.has(item.id) || newlyPausedIds.includes(item.id)) continue;
      if (item.workflowGroup && failedGroups.has(item.workflowGroup)) continue;
      if (item.editing) return;
      if (item.awaitingPredecessorDispatch) continue;
      if (item.prerequisiteRunIds !== undefined) {
        if (!item.prerequisiteRunIds.every((id) => getKnownRunStatus(id) === "completed")) continue;
      }
      next = item;
      break;
    }
    if (!next) return;

    const queueKey = activeQueueKey;
    drainingQueueRef.current = true;
    sendingQueueIdRef.current = next.id;
    setSendingQueueId(next.id);
    void handleSend(next.payload)
      .then(({ ok, runIds }) => {
        if (ok) {
          setQueuedByRoom((prev) => {
            const remaining = (prev[queueKey] ?? []).filter((item) => item.id !== next.id);
            if (!next.workflowGroup) return { ...prev, [queueKey]: remaining };
            let wiredNext = false;
            const wired = remaining.map((item) => {
              if (!wiredNext && item.workflowGroup === next.workflowGroup && item.awaitingPredecessorDispatch) {
                wiredNext = true;
                return { ...item, awaitingPredecessorDispatch: false, prerequisiteRunIds: runIds };
              }
              return item;
            });
            return { ...prev, [queueKey]: wired };
          });
          if (next.workflowGroup && runIds.length === 0) {
            setPausedQueueIds((prev) => {
              const updated = new Set(prev);
              for (const item of queuedByRoomRef.current[queueKey] ?? []) {
                if (item.workflowGroup === next.workflowGroup && item.id !== next.id) updated.add(item.id);
              }
              return updated;
            });
          }
        } else {
          setPausedQueueIds((prev) => {
            const updated = new Set(prev);
            updated.add(next.id);
            if (next.workflowGroup) {
              for (const item of queuedByRoomRef.current[queueKey] ?? []) {
                if (item.workflowGroup === next.workflowGroup) updated.add(item.id);
              }
            }
            return updated;
          });
        }
      })
      .finally(() => {
        sendingQueueIdRef.current = null;
        setSendingQueueId(null);
        drainingQueueRef.current = false;
      });
  }, [activeQueueKey, loadedRoomKey, activeRoomHasRuns, sending, currentRoomQueue, pausedQueueIds, getKnownRunStatus]);

  return (
    <I18nProvider lang={globalSettings.uiLanguage}>
    {onboardingOpen && <OnboardingModal saving={savingSettings} saveError={settingsError} onOpenGuide={() => setGuideOpen(true)} onEnter={async () => {
      if (globalSettings.onboardingCompleted || await handleSaveGlobalSettings({onboardingCompleted:true})) {
        setFirstLaunch(false);
        setCheckEnvironment(false);
      }
    }} />}
    {guideOpen && <UsageGuideModal onClose={() => setGuideOpen(false)} />}
    {switcherOpen && <QuickSwitcher close={() => setSwitcherOpen(false)} items={[
      ...works.map(work => ({key:"work:"+work.id,label:work.title,action:() => selectWork(work)})),
      ...(activeWork ? [...(activeWork.members.length > 1 || mainHasHistory ? ["main"] : []), ...activeWork.members].map(room => ({
        key:"room:"+room, label:activeWork.title+" / "+(room === "main" ? t.mainRoom : agents.find(a => a.agent_id === room)?.label ?? room),
        action:() => setActiveRoom(room),
      })) : []),
    ]} />}
    <div className={`flex h-screen w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] ${resizingPane ? "select-none cursor-col-resize" : ""}`}>
      <Sidebar
        width={sidebarWidth}
        works={works}
        activeWorkId={activeWorkId}
        runningWorkIds={runningWorkIds}
        unreadWorkIds={unreadWorkIds}
        mentionedWorkIds={mentionedWorkIds}
        agents={agents}
        healthMap={healthMap}
        quotaMap={quotaMap}
        refreshingHealth={refreshingHealth}
        refreshingQuotas={refreshingQuotas}
        globalSettings={globalSettings}
        onSelectWork={(id) => {
          const target = works.find((w) => w.id === id) ?? null;
          selectWork(target);
        }}
        onCreateWork={handleCreateWork}
        onDeleteWork={handleDeleteWork}
        onRenameWork={async (id, title) => {
          const updated = await api.updateWork(id, { title });
          setWorks((prev) => prev.map((w) => (w.id === updated.id ? { ...w, title: updated.title } : w)));
        }}
        onRefreshHealth={() => { void loadHealth(); void loadQuotas(true); }}
        onOpenSettings={() => {
          setSettingsView({ open: true, tab: "general", agentId: null });
          void loadUsage(activeWorkId);
        }}
        onOpenInbox={() => {
          setInboxOpen(true);
          void refreshInbox();
        }}
        inboxCount={visibleInboxItems.length}
        onSelectEngine={(id) => {
          setSettingsView({ open: true, tab: "engines", agentId: id, engineOnly:true });
          void loadUsage(activeWorkId);
        }}
      />
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t.resizeSidebarHint}
        aria-valuenow={sidebarWidth}
        aria-valuemin={200}
        aria-valuemax={360}
        tabIndex={0}
        data-resize-handle="sidebar"
        title={t.resizeSidebarHint}
        onPointerDown={(e) => startResize("sidebar", e)}
        onDoubleClick={() => {
          setSidebarWidth(248);
          try { window.localStorage.setItem("myai:sidebarWidth", "248"); } catch { /* ignore */ }
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            const delta = e.key === "ArrowRight" ? 16 : -16;
            const next = clampSidebar(sidebarWidth + delta, boardWidth, boardOpen);
            setSidebarWidth(next);
            try { window.localStorage.setItem("myai:sidebarWidth", String(next)); } catch { /* ignore */ }
          }
        }}
        className={`group relative z-10 w-1.5 shrink-0 cursor-col-resize transition-colors ${
          resizingPane === "sidebar" ? "bg-[var(--accent-primary)]/35" : "hover:bg-[var(--accent-primary)]/25"
        }`}
      />

      <main className="flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
        {(errorBanner || (!settingsView.open && settingsError)) && (
          <div className="flex items-center justify-between border-b border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-5 py-2 text-[12.5px] text-[var(--status-err)]">
            <span role="alert">{errorBanner || settingsError}</span>
            <button
              type="button"
              onClick={() => errorBanner ? setErrorBanner(null) : setSettingsError(null)}
              className="cursor-pointer rounded p-0.5 hover:bg-white/60"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {activeWork ? (
          <>
            <RoomTabs
              key={"tabs:" + activeWork.id}
              onSaveRoot={async (root_path, extra_roots) => {
                const updated = await api.updateWork(activeWork.id, {
                  root_path,
                  ...(extra_roots !== undefined ? { extra_roots } : {}),
                });
                setWorks(prev => prev.map(work => work.id === updated.id ? { ...work, root_path: updated.root_path, extra_roots: updated.extra_roots } : work));
              }}
              work={activeWork}
              activeRoom={activeRoom}
              allAgents={agents}
              healthMap={healthMap}
              runningRooms={runningRooms}
              unreadRooms={unreadRooms}
              mentionedRooms={mentionedRooms}
              wsConnected={wsConnected}
              boardOpen={boardOpen}
              pendingProposalCount={pendingProposalCount}
              mainHasHistory={mainHasHistory}
              onSelectRoom={setActiveRoom}
              onToggleRigor={(next) => void handleToggleRigor(next)}
              onChangeWorkMode={(next) => void handleChangeWorkMode(next)}
              globalMaxRelayHops={globalSettings.maxRelayHops}
              globalChatMaxResponders={globalSettings.chatMaxResponders}
              onUpdateWorkLimits={async (patch) => {
                const workId = activeWork.id;
                try {
                  const updated = await api.updateWork(workId, patch);
                  setWorks((prev) => prev.map((w) => (w.id === updated.id
                    ? {
                        ...w,
                        ...(patch.max_relay_hops !== undefined ? { max_relay_hops: updated.max_relay_hops ?? null } : {}),
                        ...(patch.chat_max_responders !== undefined ? { chat_max_responders: updated.chat_max_responders ?? null } : {}),
                        ...(patch.auto_approve_peer_ask !== undefined ? { auto_approve_peer_ask: Boolean(updated.auto_approve_peer_ask) } : {}),
                        updated_at: Math.max(w.updated_at, updated.updated_at),
                      }
                    : w)));
                  return true;
                } catch (err) {
                  showError(err);
                  return false;
                }
              }}
              onToggleBoard={() => {
                boardManualOverrideRef.current = true;
                setBoardOpen((v) => !v);
              }}
              onOpenSnapshots={() => { setTargetSnapshot(null); setSnapshotsOpen(true); }}
              onOpenLedger={() => setLedgerOpen(true)}
              onUpdateMembers={handleUpdateMembers}
            />
            <WorkBriefBar reviews={feed?.reviews ?? []} head={feed?.current_head ?? null} decisions={feed?.pending_decisions ?? []}
              snapshots={workSnapshots} agents={agents} proposals={boardItems.filter(p=>p.work_id===activeWork.id)}
              onDiff={id=>{setTargetSnapshot(id);setSnapshotsOpen(true);}} onReview={locateReview}
              onDecision={d=>{setActiveRoom(d.room);setLocate({work:activeWork.id,id:"message-"+d.id});}}
              onBoard={id=>{boardManualOverrideRef.current=true;setBoardOpen(true);setLocate({work:activeWork.id,id:"board-item-"+id});}}/>
            <ChatPane key={JSON.stringify([activeWorkId,activeRoom])}
              showAuditBadges={globalSettings.showAuditBadges}
              workTitle={activeWork.title}
              workRootPath={activeWork.root_path}
              room={activeRoom}
              messages={messages}
              blindGroups={blindFeed?.work === activeWork.id ? blindFeed.groups : []}
              blindGroupsLoaded={blindFeed?.work === activeWork.id}
              onBlindAction={handleBlindAction} allRuns={runs}
              activeRuns={activeRuns}
              failedRuns={failedRuns}
              streamBuffers={streamBuffers}
              runActivities={runActivities}
              notices={notices}
              agents={agents}
              memberAgents={workMemberAgents}
              canQuoteToMain={activeWork.members.length >= 2}
              isReadOnlyMain={isReadOnlyMain}
              workMode={activeWork.work_mode}
              healthMap={healthMap}
              selectedQuoteIds={selectedQuoteIds}
              onToggleQuoteId={(id) =>
                setSelectedQuoteIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
              }
              onClearQuoteIds={() => setSelectedQuoteIds([])}
              onChoose={handleChoose}
              onReplyToChoiceCard={async (agentId, replyText) => {
                if (!activeWork) return;
                const access: "read" | "write" = activeWork.write_policy === "read_only" ? "read" : "write";
                if (activeRoom === "main") {
                  await handleSend({
                    mode: "main",
                    content_md: `@${agentId} ${replyText}`,
                    intent: "normal",
                    access_mode: access,
                  });
                } else {
                  await handleSend({
                    mode: "room",
                    room: activeRoom,
                    content_md: replyText,
                    intent: "normal",
                    access_mode: access,
                  });
                }
              }}
              onStopRun={handleStopRun}
              reviews={feed?.reviews} currentHead={feed?.current_head} onRequestReview={setReviewMessage} onReviewSaved={reviewSaved}
              snapshots={workSnapshots}
              onOpenDiff={id => { setTargetSnapshot(id); setSnapshotsOpen(true); }}
              onFork={forkFrom}
              forking={forking}
              retracting={retracting}
              onRetract={(msgId) => {
                if (!activeWork || retracting) return;
                const workId = activeWork.id;
                const targetRoom = activeRoom;
                setRetracting(true);
                void api
                  .retractMessage(workId, targetRoom, msgId)
                  .then(async (res) => {
                    if (activeWorkRef.current !== workId || activeRoomRef.current !== targetRoom) return;
                    setNotices((prev) => prev.filter((n) => n.room !== targetRoom));
                    setErrorBanner(null);
                    const docRe = /\[附带文档：([^\]]+)（((?:共|来自)[^）]+)）\]\r?\n(`{3,})([^\r\n]*)\r?\n([\s\S]*?)\r?\n\3(?=\r?\n|$)/g;
                    const restoredDocs: PendingDraftDoc[] = [];
                    const withoutDocs = res.content_md.replace(
                      docRe,
                      (_full, rawName: string, rawMeta: string, _fence: string, rawLang: string, body: string) => {
                        const name = rawName.trim();
                        const meta = rawMeta.trim();
                        const lowerName = name.toLowerCase();
                        const lang = rawLang.trim().toLowerCase();
                        const kind: PendingDraftDoc["kind"] =
                          lowerName.endsWith(".md") || lowerName.endsWith(".markdown") || lang === "markdown"
                            ? "markdown"
                            : lowerName.endsWith(".docx")
                              ? "docx"
                              : lowerName.endsWith(".pdf")
                                ? "pdf"
                                : "text";
                        const charsMatch = meta.match(/共\s*(\d+)\s*字/);
                        const chars = charsMatch ? Number.parseInt(charsMatch[1]!, 10) : body.length;
                        const truncated = meta.includes("已截断");
                        const pasted = !/\.[a-z0-9]{1,8}$/i.test(name);
                        restoredDocs.push({
                          id: `retract-doc-${Date.now()}-${restoredDocs.length}`,
                          name,
                          kind,
                          text: body,
                          chars,
                          truncated,
                          ...(pasted ? { pasted: true } : {}),
                        });
                        return "";
                      },
                    );
                    const imgRe = /!\[([^\]]*)\]\(myai-attachment:\/\/([a-zA-Z0-9_.-]+)\)/g;
                    const matches = [...withoutDocs.matchAll(imgRe)];
                    const restoredImages: PendingDraftImage[] = [];
                    const restoredIds = new Set<string>();
                    if (matches.length > 0) {
                      const fetched = await Promise.all(
                        matches.map(async (m) => {
                          const name = m[1] || "image.png";
                          const id = m[2]!;
                          try {
                            const att = await api.getAttachment(workId, id);
                            return { id, name, dataUrl: att.data_url };
                          } catch {
                            return null;
                          }
                        }),
                      );
                      for (const item of fetched) {
                        if (item && !restoredIds.has(item.id)) {
                          restoredIds.add(item.id);
                          restoredImages.push(item);
                        }
                      }
                    }
                    const cleanedText = (restoredIds.size > 0 || restoredDocs.length > 0)
                      ? withoutDocs
                          .replace(imgRe, (full, _alt, id: string) => (restoredIds.has(id) ? "" : full))
                          .replace(/\n{3,}/g, "\n\n")
                          .trim()
                      : res.content_md;
                    draftRestoreSeqRef.current += 1;
                    setDraftRestore({
                      seq: draftRestoreSeqRef.current,
                      workId,
                      room: targetRoom,
                      text: cleanedText,
                      ...(restoredImages.length > 0 ? { images: restoredImages } : {}),
                      ...(restoredDocs.length > 0 ? { docs: restoredDocs } : {}),
                    });

                    const runSeq = runsMutationSeqRef.current;
                    const runsRefresh = api
                      .listRuns(workId)
                      .then((freshRuns) => {
                        if (activeWorkRef.current === workId) applyRunList(freshRuns, runSeq);
                      })
                      .catch((err) => {
                        if (activeWorkRef.current === workId && activeRoomRef.current === targetRoom) showError(err);
                      });

                    fullRefreshRoomRef.current = `${workId}:${targetRoom}`;
                    const msgsRefresh = syncMessages(workId, targetRoom).catch((err) => {
                      if (activeWorkRef.current === workId && activeRoomRef.current === targetRoom) showError(err);
                    });

                    await Promise.allSettled([msgsRefresh, runsRefresh]);
                  })
                  .catch((err) => {
                    if (activeWorkRef.current === workId && activeRoomRef.current === targetRoom) showError(err);
                  })
                  .finally(() => setRetracting(false));
              }}
              onQuoteToMain={handleQuoteToMain}
              onForwardToSolo={async (msg, target) => {
                if (!activeWork) return;
                const workId = activeWork.id;
                const excerpt = msg.content_md.length > 6000 ? msg.content_md.slice(0, 6000) + "\n…（已截断）" : msg.content_md;
                const sourceLabel =
                  msg.room === "main"
                    ? "公共圆桌"
                    : `${agents.find((a) => a.agent_id === msg.room)?.label ?? msg.room} 单间`;
                const firstLine =
                  excerpt
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .find((l) => l.length > 0) ?? "";
                const preview = firstLine.length > 90 ? firstLine.slice(0, 90) + "…" : firstLine || "(空消息)";
                const targetKey = `${workId}:${target}`;
                draftQuotesByRoomRef.current[targetKey] = {
                  msgId: msg.id,
                  sourceLabel,
                  excerpt,
                  preview,
                };
                setActiveRoom(target);
              }}
              onOpenSoloRoom={(targetRoom) => setActiveRoom(targetRoom)}
              onSaveAsSkill={setSaveSkillDraft}
              onDismissNotice={(id) => setNotices((prev) => prev.filter((n) => n.id !== id))}
              onOpenGuide={() => setGuideOpen(true)}
            />
            <Composer
              sendShortcut={globalSettings.sendShortcut}
              workId={activeWork.id}
              key={"composer:" + activeWork.id + ":" + activeRoom}
              initialDraft={activeQueueKey ? (draftsByRoomRef.current[activeQueueKey] ?? "") : ""}
              onDraftChange={(val) => {
                if (!activeQueueKey) return;
                if (val) draftsByRoomRef.current[activeQueueKey] = val;
                else delete draftsByRoomRef.current[activeQueueKey];
              }}
              initialPendingImages={activeQueueKey ? (draftImagesByRoomRef.current[activeQueueKey] ?? []) : []}
              onPendingImagesChange={(imgs) => {
                if (!activeQueueKey) return;
                if (imgs.length > 0) draftImagesByRoomRef.current[activeQueueKey] = imgs;
                else delete draftImagesByRoomRef.current[activeQueueKey];
              }}
              initialPendingDocs={activeQueueKey ? (draftDocsByRoomRef.current[activeQueueKey] ?? []) : []}
              onPendingDocsChange={(docs) => {
                if (!activeQueueKey) return;
                if (docs.length > 0) draftDocsByRoomRef.current[activeQueueKey] = docs;
                else delete draftDocsByRoomRef.current[activeQueueKey];
              }}
              initialPendingQuote={activeQueueKey ? (draftQuotesByRoomRef.current[activeQueueKey] ?? null) : null}
              onPendingQuoteChange={(quote) => {
                if (!activeQueueKey) return;
                if (quote) draftQuotesByRoomRef.current[activeQueueKey] = quote;
                else delete draftQuotesByRoomRef.current[activeQueueKey];
              }}
              soloHeaderSlot={roomAgent ? (
                <RoomEngineSettings
                  key={"engine:" + activeWork.id + ":" + activeRoom}
                  agent={roomAgent}
                  workOverride={activeWork.agent_overrides?.[activeRoom]}
                  models={modelCatalogs.get(activeRoom)?.models ?? []}
                  onUpdate={async (agentId, patch) => {
                    const current = activeWork.agent_overrides ?? {};
                    const prevEntry = current[agentId] ?? {};
                    const nextEntry: { model?: string | null; effort?: AgentInfo["default_effort"] } = {
                      ...prevEntry,
                      ...(patch.defaultModel !== undefined ? { model: patch.defaultModel } : {}),
                      ...(patch.defaultEffort !== undefined ? { effort: patch.defaultEffort } : {}),
                    };
                    if (nextEntry.model == null) delete nextEntry.model;
                    if (nextEntry.effort == null) delete nextEntry.effort;
                    const nextOverrides = { ...current };
                    if (nextEntry.model == null && nextEntry.effort == null) {
                      delete nextOverrides[agentId];
                    } else {
                      nextOverrides[agentId] = nextEntry;
                    }
                    const updated = await api.updateWork(activeWork.id, { agent_overrides: nextOverrides });
                    setWorks((prev) =>
                      prev.map((w) => (w.id === updated.id ? { ...w, agent_overrides: updated.agent_overrides } : w)),
                    );
                  }}
                  onSync={handleSyncModels}
                />
              ) : undefined}
              workRootPath={activeWork.root_path}
              room={activeRoom}
              hasSoloMessages={activeRoom !== "main" && messages.some((m) => m.sender_kind !== "system")}
              hasSoloConclusion={
                activeRoom !== "main" &&
                messages.some((m) => {
                  if (m.sender_kind !== "agent" && m.sender_kind !== "system") return false;
                  const firstLine = m.content_md.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? "";
                  return firstLine.startsWith("[阶段结论卡]");
                })
              }
              sentMainIdsVersion={sentMainIdsVersion}
              agents={workMemberAgents}
              healthMap={healthMap}
              sending={sending}
              hasActiveRuns={activeRoomHasRuns}
              queuedMessages={currentRoomQueue}
              sendingQueueId={sendingQueueId}
              canSendQueuedItem={canSendQueuedItemNow}
              onQueueMessage={(item) => {
                if (!activeQueueKey) return;
                setQueuedByRoom((prev) => ({
                  ...prev,
                  [activeQueueKey]: [...(prev[activeQueueKey] ?? []), item],
                }));
              }}
              onUpdateQueued={(id, patch) => {
                if (!activeQueueKey || sendingQueueIdRef.current === id) return;
                setQueuedByRoom((prev) => ({
                  ...prev,
                  [activeQueueKey]: (prev[activeQueueKey] ?? []).map((item) =>
                    item.id === id ? { ...item, ...patch } : item,
                  ),
                }));
              }}
              onRemoveQueued={(id) => {
                if (!activeQueueKey || sendingQueueIdRef.current === id) return;
                setQueuedByRoom((prev) => {
                  const list = prev[activeQueueKey] ?? [];
                  const removed = list.find((item) => item.id === id);
                  let remaining = list.filter((item) => item.id !== id);
                  if (removed?.workflowGroup && !removed.awaitingPredecessorDispatch) {
                    let transferred = false;
                    remaining = remaining.map((item) => {
                      if (!transferred && item.workflowGroup === removed.workflowGroup && item.awaitingPredecessorDispatch) {
                        transferred = true;
                        return {
                          ...item,
                          awaitingPredecessorDispatch: false,
                          prerequisiteRunIds: removed.prerequisiteRunIds,
                        };
                      }
                      return item;
                    });
                  }
                  return { ...prev, [activeQueueKey]: remaining };
                });
                setPausedQueueIds((prev) => {
                  if (!prev.has(id)) return prev;
                  const next = new Set(prev);
                  next.delete(id);
                  return next;
                });
              }}
              onSendQueuedNow={(id) => {
                if (!activeQueueKey || sending || drainingQueueRef.current) return;
                const queueKey = activeQueueKey;
                const found = (queuedByRoom[queueKey] ?? []).find((item) => item.id === id);
                if (!found || !canSendQueuedItemNow(found)) return;
                drainingQueueRef.current = true;
                sendingQueueIdRef.current = id;
                setSendingQueueId(id);
                void handleSend(found.payload)
                  .then(({ ok, runIds }) => {
                    if (ok) {
                      setQueuedByRoom((prev) => {
                        const remaining = (prev[queueKey] ?? []).filter((item) => item.id !== id);
                        if (!found.workflowGroup) return { ...prev, [queueKey]: remaining };
                        let wiredNext = false;
                        const wired = remaining.map((item) => {
                          if (!wiredNext && item.workflowGroup === found.workflowGroup && item.awaitingPredecessorDispatch) {
                            wiredNext = true;
                            return { ...item, awaitingPredecessorDispatch: false, prerequisiteRunIds: runIds };
                          }
                          return item;
                        });
                        return { ...prev, [queueKey]: wired };
                      });
                      setPausedQueueIds((prev) => {
                        const next = new Set(prev);
                        let changed = next.delete(id);
                        if (found.workflowGroup && runIds.length > 0) {
                          for (const item of queuedByRoomRef.current[queueKey] ?? []) {
                            if (item.workflowGroup === found.workflowGroup && next.delete(item.id)) {
                              changed = true;
                            }
                          }
                        }
                        return changed ? next : prev;
                      });
                    }
                  })
                  .finally(() => {
                    sendingQueueIdRef.current = null;
                    setSendingQueueId(null);
                    drainingQueueRef.current = false;
                  });
              }}
              isReadOnlyMain={isReadOnlyMain}
              workMode={activeWork.work_mode}
              workWritePolicy={activeWork.write_policy ?? "read_only"}
              onChangeWritePolicy={async (next) => {
                const workId = activeWork.id;
                if (!confirmedWritePolicyRef.current.has(workId)) {
                  confirmedWritePolicyRef.current.set(workId, activeWork.write_policy ?? "read_only");
                }
                const seq = (writePolicySeqRef.current.get(workId) ?? 0) + 1;
                writePolicySeqRef.current.set(workId, seq);
                const prevChain = writePolicyChainRef.current.get(workId) ?? Promise.resolve();
                const task = prevChain
                  .catch(() => {})
                  .then(async (): Promise<{ ok: boolean; policy: WritePolicy }> => {
                    try {
                      const updated = await api.updateWork(workId, { write_policy: next });
                      const persisted = updated.write_policy ?? next;
                      confirmedWritePolicyRef.current.set(workId, persisted);
                      setWorks((prev) => prev.map((w) => (w.id === updated.id
                        ? { ...w, write_policy: persisted, updated_at: Math.max(w.updated_at, updated.updated_at) }
                        : w)));
                      return { ok: true, policy: persisted };
                    } catch (err) {
                      if (activeWorkRef.current === workId && writePolicySeqRef.current.get(workId) === seq) {
                        showError(err);
                      }
                      return {
                        ok: false,
                        policy: confirmedWritePolicyRef.current.get(workId) ?? (activeWork.write_policy ?? "read_only"),
                      };
                    }
                  });
                writePolicyChainRef.current.set(workId, task);
                return await task;
              }}
              chatMaxResponders={activeWork.chat_max_responders ?? globalSettings.chatMaxResponders}
              onFork={lastForkMessage && !forking ? () => void forkFrom(lastForkMessage.id) : undefined}
              onCompact={!compacting ? (summary) => void handleCompactRoom(summary) : undefined}
              onSend={handleSend}
              onToggleBoard={() => {
                boardManualOverrideRef.current = true;
                setBoardOpen((v) => !v);
              }}
              onOpenSnapshots={activeWork.root_path ? () => { setTargetSnapshot(null); setSnapshotsOpen(true); } : undefined}
              onOpenLedger={() => setLedgerOpen(true)}
              onOpenSettings={() => setSettingsView({ open: true, tab: "general", agentId: null })}
              onOpenGuide={() => setGuideOpen(true)}
              onOpenUsage={() => {
                void loadQuotas(true, activeRoom !== "main" ? activeRoom : undefined);
                void loadUsage(activeWork.id);
              }}
              onOpenTerminal={(agentId) => {
                void api.launchLogin(agentId, "interactive").catch(showError);
              }}
              onExportMarkdown={() => {
                const btn = document.querySelector<HTMLButtonElement>("[data-room-export]");
                btn?.click();
              }}
              onFocusSearch={() => {
                const input = document.querySelector<HTMLInputElement>("[data-room-search-input]");
                if (input) {
                  input.focus();
                } else {
                  document.querySelector<HTMLButtonElement>("[data-room-search]")?.click();
                }
              }}
              customSlashCommands={customSlashCommands}
              skillSlashCommands={skillSlashCommands}
              workflowsList={workflowsList}
              onChangeWorkMode={handleChangeWorkMode}
              draftRestore={draftRestore && draftRestore.workId === activeWork.id && draftRestore.room === activeRoom ? draftRestore : null}
              onConsumeDraftRestore={(seq) => setDraftRestore((prev) => (prev && prev.seq === seq ? null : prev))}
              onReorderMembers={async (orderedEnabled) => {
                try {
                  const updated = await api.updateWork(activeWork.id, { member_order: orderedEnabled });
                  setWorks((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
                } catch (err) {
                  showError(err);
                }
              }}
            />
            <WorkUsageBar
              rows={usageSummary?.workId === activeWork.id ? usageSummary.work : null}
              latestRun={latestRoomRun}
              latestRunLabel={
                latestRoomRun
                  ? (agents.find((a) => a.agent_id === latestRoomRun.agent_id)?.label ?? latestRoomRun.agent_id)
                  : undefined
              }
              compactedAfterLatestRun={compactedAfterLatestRun}
              compacting={compacting}
              onCompact={() => void handleCompactRoom()}
              onOpen={() => setSettingsView({ open: true, tab: "usage", agentId: null })}
            />
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center bg-[var(--bg-card)] px-6 text-center">
            <div className="text-[15px] font-medium text-[var(--text-secondary)]">
              {t.selectOrCreateWork}
            </div>
          </div>
        )}
      </main>

      {activeWork && boardOpen && (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t.resizeBoardHint}
            aria-valuenow={boardWidth}
            aria-valuemin={240}
            aria-valuemax={440}
            tabIndex={0}
            data-resize-handle="board"
            title={t.resizeBoardHint}
            onPointerDown={(e) => startResize("board", e)}
            onDoubleClick={() => {
              setBoardWidth(304);
              try { window.localStorage.setItem("myai:boardWidth", "304"); } catch { /* ignore */ }
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                const delta = e.key === "ArrowLeft" ? 16 : -16;
                const next = clampBoard(boardWidth + delta, sidebarWidth);
                setBoardWidth(next);
                try { window.localStorage.setItem("myai:boardWidth", String(next)); } catch { /* ignore */ }
              }
            }}
            className={`group relative z-10 w-1.5 shrink-0 cursor-col-resize transition-colors ${
              resizingPane === "board" ? "bg-[var(--accent-primary)]/35" : "hover:bg-[var(--accent-primary)]/25"
            }`}
          />
          <WorkbenchDrawer
            width={boardWidth}
            activeTab={drawerTab}
            onChangeTab={setDrawerTab}
            work={activeWork}
            items={boardItems}
            agents={workMemberAgents}
            allAgents={agents}
            healthMap={healthMap}
            runs={runs}
            snapshots={workSnapshots}
            reviews={feed?.reviews ?? []}
            blindGroups={blindFeed?.work === activeWork.id ? blindFeed.groups : []}
            mergeMessages={mainMergeMessages}
            works={works}
            drafting={drafting}
            onAdd={handleAddBoard}
            onUpdate={handleUpdateBoard}
            onDelete={handleDeleteBoard}
            onReview={handleReviewProposal}
            onReconsider={handleReconsiderBoard}
            onJumpEvidence={(room, msgId) => {
              setActiveRoom(room);
              setLocate({ work: activeWork.id, id: "message-" + msgId });
            }}
            onJumpWorkMessage={(workId, room, msgId) => {
              setActiveWorkId(workId);
              setActiveRoom(room);
              setLocate({ work: workId, id: "message-" + msgId });
            }}
            onSelectWork={(workId) => {
              const target = works.find((w) => w.id === workId);
              if (target) selectWork(target);
              else setActiveWorkId(workId);
            }}
            onDraft={handleDraftBoard}
            defaultBoardRules={globalSettings.defaultBoardRules}
            onToggleDefaultRule={async (column_kind, content) => {
              const trimmed = content.trim();
              if (!trimmed) return;
              const current = globalSettings.defaultBoardRules ?? [];
              const exists = current.some((r) => r.column_kind === column_kind && r.content.trim() === trimmed);
              const next = exists
                ? current.filter((r) => !(r.column_kind === column_kind && r.content.trim() === trimmed))
                : [...current, { column_kind, content: trimmed }].slice(0, 12);
              const updated = await api.updateSettings({ defaultBoardRules: next });
              setGlobalSettings(updated);
            }}
            onSaveAsSkill={setSaveSkillDraft}
            onSelectRoom={setActiveRoom}
            onOpenDiff={(id) => {
              setTargetSnapshot(id);
              setSnapshotsOpen(true);
            }}
            onOpenReview={locateReview}
            onClose={() => {
              boardManualOverrideRef.current = true;
              setBoardOpen(false);
            }}
          />
        </>
      )}

      {settingsView.open && (
        <SettingsCenter key={settingsView.engineOnly ? settingsView.agentId : "global"}
          engineOnly={settingsView.engineOnly}
          onOpenGlobal={() => setSettingsView({open:true,tab:"general",agentId:null})}
          onCheckEnvironment={() => setCheckEnvironment(true)}
          initialTab={settingsView.tab}
          initialAgentId={settingsView.agentId}
          agents={agents}
          modelCatalogs={modelCatalogs}
          savingModelAgents={savingModelAgents}
          healthMap={healthMap}
          refreshingHealth={refreshingHealth}
          globalSettings={globalSettings}
          dataDir={dataDir}
          usageSummary={usageSummary}
          activeWorkId={activeWorkId}
          onClose={() => setSettingsView((prev) => ({ ...prev, open: false }))}
          savingSettings={savingSettings}
          settingsError={settingsError}
          onSaveGlobalSettings={handleSaveGlobalSettings}
          onUpdateAgent={handleUpdateAgent}
          onSyncModels={handleSyncModels}
          onReloadModels={loadModelsForAgent}
          onCreateAgent={handleCreateAgent}
          onDeleteAgent={handleDeleteAgent}
          onSaveSecret={handleSaveSecret}
          onDeleteSecret={handleDeleteSecret}
          onLaunchLogin={async (id, mode) => {
            await api.launchLogin(id, mode);
          }}
          onRefreshHealth={loadHealth}
          onRefreshUsage={() => loadUsage(activeWorkId)}
          onSlashCatalogChanged={() => { void loadSlashCatalog(); }}
          onOpenGuide={() => setGuideOpen(true)}
        />
      )}

      {activeWork && reviewMessage?.work_id===activeWork.id && <RequestReview key={reviewMessage.id} work={activeWork.id} message={reviewMessage.id}
        agents={workMemberAgents} author={reviewMessage.sender_id} onClose={()=>setReviewMessage(null)}
        onSaved={r=>{reviewSaved(r);setReviewMessage(null);setSelectedReview(r);}}/>}
      {activeWork && selectedReview?.work_id===activeWork.id && <ReviewDialog title={t.reviewScope} onClose={()=>setSelectedReview(null)}>
        <ReviewCard expanded review={feed?.reviews.find(r=>r.id===selectedReview.id) ?? selectedReview} agents={agents}
          head={feed?.current_head ?? null} bound={activeWork.root_path ?? false} onSaved={r=>{reviewSaved(r);setSelectedReview(r);}}/>
      </ReviewDialog>}
      {activeWork && snapshotsOpen && (
        <SnapshotsDrawer
          initialRunId={targetSnapshot}
          key={activeWork.id}
          workId={activeWork.id}
          workTitle={activeWork.title}
          onClose={() => setSnapshotsOpen(false)}
        />
      )}

      {activeWork && ledgerOpen && (
        <LedgerModal
          key={activeWork.id}
          workId={activeWork.id}
          onClose={() => setLedgerOpen(false)}
        />
      )}
      {pendingModeSwitch && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]"
          onClick={() => setPendingModeSwitch(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[14px] font-semibold text-[var(--text-primary)]">{pendingModeSwitch.title}</div>
            <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
              {pendingModeSwitch.detail}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingModeSwitch(null)}
                className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
              >
                {t.cancel}
              </button>
              <button
                type="button"
                onClick={() => {
                  const action = pendingModeSwitch.apply;
                  setPendingModeSwitch(null);
                  void action();
                }}
                className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--on-primary)] hover:opacity-90"
              >
                {t.confirmSwitchBtn}
              </button>
            </div>
          </div>
        </div>
      )}

      {inboxOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]"
          onClick={() => setInboxOpen(false)}
        >
          <div
            data-inbox-modal
            className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div>
                <div className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                  {globalSettings.uiLanguage === "en" ? "Global Inbox" : "全局待处理收件箱"}
                </div>
                <div className="text-[11.5px] text-[var(--text-muted)]">
                  {globalSettings.uiLanguage === "en"
                    ? "Running tasks, failures, pending decisions & blackboard proposals across all works"
                    : "汇总所有工作的运行中任务、报错阻塞、待拍板选项与待审批黑板提案"}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {dismissableInboxIds.length > 0 && (
                  <button
                    type="button"
                    data-dismiss-all-inbox
                    onClick={() => dismissInboxIds(dismissableInboxIds)}
                    className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                  >
                    {globalSettings.uiLanguage === "en" ? "Dismiss all" : "全部忽略"}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t.close}
                  onClick={() => setInboxOpen(false)}
                  className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-3">
              {visibleInboxItems.length === 0 ? (
                <div className="py-10 text-center text-[13px] text-[var(--text-muted)]">
                  {globalSettings.uiLanguage === "en" ? "All clear! No pending items." : "当前全部清爽，没有待处理或阻塞项。"}
                </div>
              ) : (
                <div className="space-y-2">
                  {visibleInboxItems.map((item) => {
                    const badgeCls =
                      item.kind === "failed"
                        ? "bg-[var(--status-err-bg)] text-[var(--status-err)]"
                        : item.kind === "running"
                          ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                          : "bg-[var(--status-warn-bg)] text-[var(--status-warn)]";
                    const canDismiss = item.kind !== "running";
                    return (
                      <div
                        key={item.id}
                        className="flex items-start gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] transition hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-subtle)]/70"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (item.kind === "failed") dismissInboxIds([item.id]);
                            setInboxOpen(false);
                            const target = works.find((w) => w.id === item.work_id);
                            if (target) selectWork(target);
                            else setActiveWorkId(item.work_id);
                            setActiveRoom(item.room);
                            if (item.kind === "proposal") {
                              boardManualOverrideRef.current = true;
                              setBoardOpen(true);
                              setDrawerTab("board");
                            }
                          }}
                          className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 px-3 py-2.5 text-left"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                              {item.work_title}
                            </span>
                            <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${badgeCls}`}>
                              {item.title}
                            </span>
                          </div>
                          {item.detail && (
                            <div className="line-clamp-2 text-[12px] text-[var(--text-secondary)]">
                              {item.detail}
                            </div>
                          )}
                        </button>
                        {canDismiss && (
                          <button
                            type="button"
                            data-dismiss-inbox={item.id}
                            title={globalSettings.uiLanguage === "en" ? "Dismiss item" : "忽略本项"}
                            aria-label={globalSettings.uiLanguage === "en" ? "Dismiss item" : "忽略本项"}
                            onClick={() => dismissInboxIds([item.id])}
                            className="mr-1.5 mt-2 shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {saveSkillDraft && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]"
          onClick={() => !savingSkill && setSaveSkillDraft(null)}
        >
          <form
            data-save-skill-modal
            onSubmit={(e) => {
              e.preventDefault();
              if (savingSkill || !saveSkillDraft.name.trim() || !saveSkillDraft.content_md.trim()) return;
              const slug =
                saveSkillDraft.name
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, "-")
                  .replace(/^-+|-+$/g, "")
                  .slice(0, 32) || `skill-${Date.now().toString(36)}`;
              setSavingSkill(true);
              void api
                .saveSkill({
                  id: `${slug}-${Date.now().toString(36).slice(-4)}`,
                  name: saveSkillDraft.name.trim(),
                  description: saveSkillDraft.description.trim() || saveSkillDraft.name.trim(),
                  content_md: saveSkillDraft.content_md.trim(),
                })
                .then(() => {
                  const savedName = saveSkillDraft.name.trim();
                  setSaveSkillDraft(null);
                  setSkillSavedToast(globalSettings.uiLanguage === "en" ? `Saved Skill: ${savedName}` : `已存为 Skill：${savedName}`);
                  window.setTimeout(() => setSkillSavedToast(null), 3000);
                })
                .catch((err) => showError(err))
                .finally(() => setSavingSkill(false));
            }}
            className="w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                {globalSettings.uiLanguage === "en" ? "Save as Reusable Skill" : "一键提炼存为 Skill"}
              </div>
              <button
                type="button"
                aria-label={t.close}
                onClick={() => !savingSkill && setSaveSkillDraft(null)}
                className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-3 space-y-2.5">
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {globalSettings.uiLanguage === "en" ? "Skill Name" : "Skill 名称"}
                </label>
                <input
                  type="text"
                  value={saveSkillDraft.name}
                  onChange={(e) => setSaveSkillDraft({ ...saveSkillDraft, name: e.target.value })}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {globalSettings.uiLanguage === "en" ? "Description" : "简短说明"}
                </label>
                <input
                  type="text"
                  value={saveSkillDraft.description}
                  onChange={(e) => setSaveSkillDraft({ ...saveSkillDraft, description: e.target.value })}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {globalSettings.uiLanguage === "en" ? "Skill Content (Markdown)" : "Skill 正文（默认不全局启用，按需触发）"}
                </label>
                <textarea
                  rows={6}
                  value={saveSkillDraft.content_md}
                  onChange={(e) => setSaveSkillDraft({ ...saveSkillDraft, content_md: e.target.value })}
                  className="min-h-[120px] w-full resize-y rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={savingSkill}
                onClick={() => setSaveSkillDraft(null)}
                className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
              >
                {t.cancel}
              </button>
              <button
                type="submit"
                disabled={savingSkill || !saveSkillDraft.name.trim() || !saveSkillDraft.content_md.trim()}
                className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-45"
              >
                {savingSkill ? "…" : globalSettings.uiLanguage === "en" ? "Save Skill" : "保存 Skill"}
              </button>
            </div>
          </form>
        </div>
      )}

      {skillSavedToast && (
        <div className="fixed bottom-5 right-5 z-50 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--text-primary)] shadow-lg">
          {skillSavedToast}
        </div>
      )}

      <LightBeamOverlay
        beams={lightBeams}
        onDone={(id) => setLightBeams((prev) => prev.filter((b) => b.id !== id))}
      />
    </div>
    </I18nProvider>
  );
}
