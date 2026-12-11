import { AgentAvatar } from "./AgentAvatar.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Inbox,
  Layers,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Settings,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { Work } from "@myai/shared/contracts";
import { useLang, useT, type UiLanguage } from "../lib/i18n.tsx";
import { api, type AgentHealth, type AgentId, type AgentInfo, type AgentQuotaSummary, type GlobalSettings, type WorkMode } from "../lib/api.ts";
import { agentColors, formatResetAt } from "../lib/agentTheme.ts";

interface SidebarProps {
  width?: number;
  works: readonly Work[];
  activeWorkId: string | null;
  runningWorkIds: ReadonlySet<string>;
  unreadWorkIds?: ReadonlySet<string>;
  mentionedWorkIds?: ReadonlySet<string>;
  agents: readonly AgentInfo[];
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  quotaMap?: ReadonlyMap<AgentId, AgentQuotaSummary>;
  refreshingHealth: boolean;
  refreshingQuotas?: boolean;
  globalSettings: GlobalSettings;
  onSelectWork: (workId: string) => void;
  onCreateWork: (input: {
    title: string;
    root_path: string | null;
    extra_roots?: string[];
    rigor_level: "L0" | "L1";
    work_mode: WorkMode;
    members: AgentId[];
  }) => Promise<void>;
  onDeleteWork: (workId: string) => Promise<void>;
  onRenameWork?: (workId: string, title: string) => Promise<void>;
  onRefreshHealth: () => void;
  onOpenSettings: () => void;
  onOpenInbox?: () => void;
  inboxCount?: number;
  onSelectEngine: (agentId: AgentId) => void;
}

function formatSidebarQuota(
  quota: AgentQuotaSummary | undefined,
  lang: UiLanguage,
  t: { quotaLoading: string; quotaResetPrefix: string },
  refreshing: boolean,
): { text: string; tooltip: string; isWarn: boolean } | null {
  if (!quota) return refreshing ? { text: t.quotaLoading, tooltip: t.quotaLoading, isWarn: false } : null;
  const now = Date.now();
  const checkedDate = typeof quota.checked_at === "number" ? new Date(quota.checked_at) : null;
  const checkedLine = checkedDate && !Number.isNaN(checkedDate.getTime())
    ? `${lang === "en" ? "Updated " : "更新于 "}${checkedDate.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`
    : null;
  if (quota.reset_at) {
    const parsedTopReset = Date.parse(quota.reset_at);
    if (!Number.isFinite(parsedTopReset) || parsedTopReset > now - 60_000) {
      const dt = new Date(quota.reset_at);
      const hhmm = Number.isNaN(dt.getTime())
        ? quota.reset_at
        : dt.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      const fullReset = formatResetAt(quota.reset_at, lang);
      const msg = `${t.quotaResetPrefix}${hhmm}`;
      const tooltipParts = [
        `${t.quotaResetPrefix}${fullReset}`,
        quota.quota_note || null,
        checkedLine,
      ].filter(Boolean);
      return { text: msg, tooltip: tooltipParts.join("\n"), isWarn: true };
    }
  }
  if (quota.quotas.length > 0) {
    const quotaLines = quota.quotas
      .map((q) => {
        const parsedReset = q.reset_at ? Date.parse(q.reset_at) : Number.NaN;
        const resetLabel = q.reset_at && (!Number.isFinite(parsedReset) || parsedReset > now - 60_000)
          ? formatResetAt(q.reset_at, lang)
          : null;
        return `${q.label}: ${q.value}${resetLabel ? ` (${t.quotaResetPrefix}${resetLabel})` : ""}`;
      })
      .join("\n");
    const tooltip = [quotaLines, checkedLine].filter(Boolean).join("\n");
    const fiveH = quota.quotas.find((q) => /5\s*小时|five\s*hour/i.test(q.label));
    const weekly = quota.quotas.find((q) => /周额度|weekly/i.test(q.label));
    if (fiveH || weekly) {
      const parts: string[] = [];
      if (fiveH) parts.push(`5h ${fiveH.value}`);
      if (weekly) parts.push(`周 ${weekly.value}`);
      const low = [fiveH?.value, weekly?.value].some((v) => v && Number.parseInt(v, 10) <= 20);
      return { text: parts.join(" · "), tooltip, isWarn: low };
    }
    const first = quota.quotas[0]!;
    const compactVal = first.value.replace(/（[^）]*）/g, "").trim();
    const isBalance = /余额|balance/i.test(first.label);
    return {
      text: isBalance ? `余额 ${compactVal}` : `${first.label}: ${compactVal}`,
      tooltip,
      isWarn: false,
    };
  }
  if (quota.quota_note) {
    return { text: quota.quota_note, tooltip: quota.quota_note, isWarn: false };
  }
  return null;
}

export function Sidebar({
  width = 248,
  works,
  activeWorkId,
  runningWorkIds,
  unreadWorkIds,
  mentionedWorkIds,
  agents,
  healthMap,
  quotaMap,
  refreshingHealth,
  refreshingQuotas = false,
  globalSettings,
  onSelectWork,
  onCreateWork,
  onDeleteWork,
  onRenameWork,
  onRefreshHealth,
  onOpenSettings,
  onOpenInbox,
  inboxCount = 0,
  onSelectEngine,
}: SidebarProps) {
  const t = useT();
  const lang = useLang();
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [rootPath, setRootPath] = useState(globalSettings.defaultRootPath ?? "");
  const [extraRoots, setExtraRoots] = useState<string[]>([]);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [newFolderError, setNewFolderError] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [rigor, setRigor] = useState<"L0" | "L1">(globalSettings.defaultRigorLevel);
  const [workMode, setWorkMode] = useState<WorkMode>("standard");
  const [selectedMembers, setSelectedMembers] = useState<AgentId[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Work | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [savingRename, setSavingRename] = useState(false);

  const commitRename = async (work: Work) => {
    const next = renameDraft.trim();
    if (!next || next === work.title || !onRenameWork || savingRename) {
      setRenamingId(null);
      return;
    }
    setSavingRename(true);
    try {
      await onRenameWork(work.id, next);
    } finally {
      setSavingRename(false);
      setRenamingId(null);
    }
  };

  const enabledAgents = useMemo(() => agents.filter((a) => a.enabled), [agents]);
  const [archivedIds, setArchivedIds] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem("myai:archivedWorks");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const [showArchived, setShowArchived] = useState(false);
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);
  const toggleArchiveWork = (work: Work) => {
    setArchivedIds((prev) => {
      const exists = prev.includes(work.id);
      const next = exists ? prev.filter((id) => id !== work.id) : [...prev, work.id];
      try {
        window.localStorage.setItem("myai:archivedWorks", JSON.stringify(next));
      } catch {
        /* ignore */
      }
      if (!exists && work.id === activeWorkId) {
        const fallback = works.find((w) => w.id !== work.id && !next.includes(w.id));
        if (fallback) onSelectWork(fallback.id);
      }
      return next;
    });
  };
  const activeWorks = useMemo(() => works.filter((w) => !archivedSet.has(w.id)), [works, archivedSet]);
  const archivedWorks = useMemo(() => works.filter((w) => archivedSet.has(w.id)), [works, archivedSet]);

  const [workListView, setWorkListView] = useState<"grouped" | "flat">(() => {
    try {
      return window.localStorage.getItem("myai:workListView") === "flat" ? "flat" : "grouped";
    } catch {
      return "grouped";
    }
  });
  const toggleWorkListView = () => {
    setWorkListView((prev) => {
      const next = prev === "grouped" ? "flat" : "grouped";
      try { window.localStorage.setItem("myai:workListView", next); } catch { /* ignore */ }
      return next;
    });
  };

  const [workOrder, setWorkOrder] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem("myai:workOrder");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const saveWorkOrder = (next: string[]) => {
    setWorkOrder(next);
    try { window.localStorage.setItem("myai:workOrder", JSON.stringify(next)); } catch { /* ignore */ }
  };
  const [draggingWorkId, setDraggingWorkId] = useState<string | null>(null);
  const [dragOverWorkId, setDragOverWorkId] = useState<string | null>(null);

  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem("myai:collapsedWorkGroups");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const collapsedGroupSet = useMemo(() => new Set(collapsedGroups), [collapsedGroups]);
  const toggleGroupCollapse = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try { window.localStorage.setItem("myai:collapsedWorkGroups", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };

  const orderedActiveWorks = useMemo(() => {
    if (workOrder.length === 0) return activeWorks;
    const rank = new Map<string, number>();
    workOrder.forEach((id, idx) => rank.set(id, idx));
    return [...activeWorks].sort((a, b) => {
      const ra = rank.get(a.id);
      const rb = rank.get(b.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra === undefined && rb !== undefined) return -1;
      if (ra !== undefined && rb === undefined) return 1;
      return 0;
    });
  }, [activeWorks, workOrder]);

  const reorderActiveWork = (dragId: string, targetId: string) => {
    if (!dragId || !targetId || dragId === targetId) return;
    const ids = orderedActiveWorks.map((w) => w.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    ids.splice(to, 0, dragId);
    saveWorkOrder(ids);
  };

  const workGroups = useMemo(() => {
    const normalizeKey = (p: string | null) => {
      const trimmed = p?.trim() ?? "";
      if (!trimmed) return "__unbound__";
      const isWinPath = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
      if (isWinPath) {
        const slashed = trimmed.replace(/\\/g, "/");
        if (/^[A-Za-z]:\/+$/.test(slashed)) return slashed.slice(0, 3).toLowerCase();
        return slashed.replace(/\/+$/, "").toLowerCase();
      }
      if (/^\/+$/.test(trimmed)) return "/";
      return trimmed.replace(/\/+$/, "");
    };
    const folderLabel = (p: string) => {
      const trimmed = p.trim();
      if (/^\/+$/.test(trimmed)) return "/";
      const stripped = trimmed.replace(/[\\/]+$/, "");
      const parts = stripped.split(/[\\/]/).filter(Boolean);
      return parts.at(-1) || trimmed;
    };
    const map = new Map<string, { key: string; label: string; rootPath: string | null; items: Work[]; firstIndex: number }>();
    orderedActiveWorks.forEach((w, idx) => {
      const key = normalizeKey(w.root_path);
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          label: w.root_path ? folderLabel(w.root_path) : (lang === "en" ? "Unbound chats" : "未绑定目录"),
          rootPath: w.root_path ?? null,
          items: [],
          firstIndex: idx,
        };
        map.set(key, group);
      }
      group.items.push(w);
    });
    const list = [...map.values()];
    list.sort((a, b) => {
      const aUnbound = a.rootPath === null;
      const bUnbound = b.rootPath === null;
      if (aUnbound !== bUnbound) return aUnbound ? 1 : -1;
      return a.firstIndex - b.firstIndex;
    });
    return list;
  }, [orderedActiveWorks, lang]);

  const openNewWorkModal = (presetPath?: string | null) => {
    setRootPath(presetPath !== undefined ? (presetPath ?? "") : (globalSettings.defaultRootPath ?? ""));
    setRigor(globalSettings.defaultRigorLevel);
    setCreating(true);
  };

  useEffect(() => {
    setSelectedMembers((prev) => {
      const valid = prev.filter((id) => enabledAgents.some((a) => a.agent_id === id));
      if (valid.length > 0) return valid;
      return enabledAgents.map((a) => a.agent_id);
    });
  }, [enabledAgents]);

  useEffect(() => {
    if (!creating) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setCreating(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [creating]);

  const toggleMember = (id: AgentId) => {
    setSelectedMembers((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const submitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedMembers.length === 0 || submitting) return;
    setSubmitting(true);
    try {
      const trimmedRoot = rootPath.trim();
      if (trimmedRoot && typeof api.createDir === "function") {
        await api.createDir(trimmedRoot).catch(() => {});
      }
      await onCreateWork({
        title: title.trim() || t.defaultWorkTitlePrefix + new Date().toLocaleTimeString(lang, { hour:"2-digit", minute:"2-digit", hourCycle:"h23" }),
        root_path: trimmedRoot ? trimmedRoot : null,
        extra_roots: extraRoots,
        rigor_level: rigor,
        work_mode: workMode,
        members: selectedMembers,
      });
      setExtraRoots([]);
      setNewFolderOpen(false);
      setNewFolderName("");
      setNewFolderError(null);
      setTitle("");
      setRootPath(globalSettings.defaultRootPath ?? "");
      setRigor(globalSettings.defaultRigorLevel);
      setWorkMode("standard");
      setCreating(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <aside
      style={{ width }}
      className="flex h-full shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)]"
    >
      {/* Brand Header -> Opens Global Settings */}
      <div className="flex items-center justify-between px-3 pt-3.5 pb-2.5">
        <button
          type="button"
          onClick={onOpenSettings}
          title={t.globalSettings}
          className="group flex min-w-0 flex-1 cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--ink-header)] text-white">
              <Layers className="h-3.5 w-3.5 text-white" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
                {t.appName}
              </div>
              <div className="truncate text-[12px] text-[var(--text-muted)]">{t.appSubtitle}</div>
            </div>
          </div>
          <Settings className="h-4 w-4 shrink-0 text-[var(--text-muted)] transition group-hover:text-[var(--text-primary)]" />
        </button>
      </div>

      {/* New Work & Global Inbox Actions */}
      <div className="flex items-center gap-1.5 px-3 pb-3">
        <button
          type="button"
          onClick={() => openNewWorkModal()}
          className="flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-2 text-[13px] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(26,24,22,0.04)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-panel)]"
        >
          <Plus className="h-4 w-4 text-[var(--accent-primary)]" />
          <span className="truncate">{t.newWork}</span>
        </button>
        {onOpenInbox && (
          <button
            type="button"
            data-open-inbox
            onClick={onOpenInbox}
            title={lang === "en" ? "Global Inbox (active, failed, decisions, proposals)" : "全局待处理收件箱（运行中 / 报错 / 待拍板 / 黑板提案）"}
            className={`relative inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-2 text-[12px] font-medium shadow-[0_1px_2px_rgba(26,24,22,0.04)] transition ${
              inboxCount > 0
                ? "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)]"
                : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Inbox className="h-3.5 w-3.5" />
            <span>{lang === "en" ? "Inbox" : "待处理"}</span>
            {inboxCount > 0 && (
              <span className="rounded-full bg-[var(--accent-primary)] px-1.5 py-0.2 text-[10px] font-semibold leading-tight text-white">
                {inboxCount > 99 ? "99+" : inboxCount}
              </span>
            )}
          </button>
        )}
      </div>

      {/* Work List */}
      <div className="flex items-center justify-between px-4 pt-1.5 pb-1.5">
        <span className="text-[12px] font-medium text-[var(--text-muted)]">{t.workList}</span>
        {activeWorks.length > 0 && (
          <button
            type="button"
            data-work-view-toggle
            title={
              workListView === "grouped"
                ? (lang === "en" ? "Switch to flat list" : "切换为按时间/自定义平铺")
                : (lang === "en" ? "Group by project folder" : "切换为按项目目录分组")
            }
            onClick={toggleWorkListView}
            className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {workListView === "grouped"
              ? (lang === "en" ? "By Project" : "按项目")
              : (lang === "en" ? "Flat" : "平铺")}
          </button>
        )}
      </div>
      <div className="flex-1 overflow-y-auto px-2.5 pb-3">
        {works.length === 0 ? (
          <div className="px-2 py-6 text-center text-[12.5px] text-[var(--text-muted)]">
            {t.emptyWorks}
          </div>
        ) : (
          <div className="space-y-1">
            {(() => {
              const renderWorkRow = (work: Work, groupKey?: string) => {
                const active = work.id === activeWorkId;
                const running = runningWorkIds.has(work.id);
                const hasMention = !active && Boolean(mentionedWorkIds?.has(work.id));
                const hasUnread = !active && !running && !hasMention && Boolean(unreadWorkIds?.has(work.id));
                const isDragOver = dragOverWorkId === work.id && draggingWorkId !== null && draggingWorkId !== work.id;
                return (
                  <div
                    key={work.id}
                    data-work-item={work.id}
                    draggable={renamingId !== work.id}
                    onDragStart={(e) => {
                      setDraggingWorkId(work.id);
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", groupKey ? `${groupKey}::${work.id}` : work.id);
                    }}
                    onDragOver={(e) => {
                      if (!draggingWorkId || draggingWorkId === work.id) return;
                      if (groupKey) {
                        const dragWork = orderedActiveWorks.find((w) => w.id === draggingWorkId);
                        const dragGroup = workGroups.find((g) => g.items.some((w) => w.id === dragWork?.id))?.key;
                        if (dragGroup !== groupKey) return;
                      }
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dragOverWorkId !== work.id) setDragOverWorkId(work.id);
                    }}
                    onDragLeave={() => {
                      if (dragOverWorkId === work.id) setDragOverWorkId(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (draggingWorkId && draggingWorkId !== work.id) {
                        const allowDrop =
                          !groupKey ||
                          workGroups.find((g) => g.items.some((w) => w.id === draggingWorkId))?.key === groupKey;
                        if (allowDrop) reorderActiveWork(draggingWorkId, work.id);
                      }
                      setDraggingWorkId(null);
                      setDragOverWorkId(null);
                    }}
                    onDragEnd={() => {
                      setDraggingWorkId(null);
                      setDragOverWorkId(null);
                    }}
                    onClick={() => onSelectWork(work.id)}
                    className={`group flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 transition ${
                      isDragOver ? "border-t-2 border-[var(--accent-primary)]" : ""
                    } ${
                      draggingWorkId === work.id ? "opacity-50" : ""
                    } ${
                      active
                        ? "bg-[var(--bg-card)] text-[var(--text-primary)] shadow-[0_1px_3px_rgba(26,24,22,0.06)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/80 hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        {running ? (
                          <span className="dot-pulse h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--status-running)] ring-2 ring-[var(--status-running)]/25" />
                        ) : work.root_path ? (
                          <Folder className={`h-3.5 w-3.5 shrink-0 ${active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"}`} />
                        ) : (
                          <MessageSquare className={`h-3.5 w-3.5 shrink-0 ${active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"}`} />
                        )}
                        {renamingId === work.id ? (
                          <input
                            type="text"
                            autoFocus
                            value={renameDraft}
                            disabled={savingRename}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onBlur={() => void commitRename(work)}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing) return;
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void commitRename(work);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setRenamingId(null);
                              }
                            }}
                            className="min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[12.5px] font-medium text-[var(--text-primary)] outline-none"
                          />
                        ) : (
                          <span
                            onDoubleClick={(e) => {
                              if (!onRenameWork) return;
                              e.stopPropagation();
                              setRenamingId(work.id);
                              setRenameDraft(work.title);
                            }}
                            title={onRenameWork ? `${work.title}（双击重命名，可拖拽排序）` : work.title}
                            className="truncate text-[13px] font-medium"
                          >
                            {work.title}
                          </span>
                        )}
                        {hasMention && (
                          <span
                            data-work-mention-badge={work.id}
                            className="inline-flex shrink-0 items-center rounded-full bg-[var(--status-warn)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white"
                          >
                            {lang === "en" ? "@me" : "@我"}
                          </span>
                        )}
                        {running && (
                          <span
                            data-work-running-badge={work.id}
                            className="inline-flex shrink-0 items-center rounded-full bg-[var(--status-running)]/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-[var(--status-running)]"
                          >
                            {lang === "en" ? "Running" : "工作中"}
                          </span>
                        )}
                        {hasUnread && (
                          <span
                            data-work-unread-badge={work.id}
                            className="inline-flex shrink-0 items-center rounded-full bg-[var(--accent-primary)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white"
                          >
                            {lang === "en" ? "New" : "新"}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 pl-5.5 text-[12px] text-[var(--text-muted)]">
                        <span>{work.rigor_level === "L1" ? t.rigorL1 : t.rigorL0}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {work.members.length}
                          {t.memberCountSuffix}
                        </span>
                        {work.work_mode !== "standard" && (
                          <span className="rounded bg-[var(--accent-soft)] px-1.5 text-[11px] font-medium text-[var(--accent-primary)]">
                            {work.work_mode === "chat" ? t.workModeChat : t.workModeAutonomous}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="ml-1 flex shrink-0 items-center gap-0.5">
                      {onRenameWork && renamingId !== work.id && (
                        <button
                          type="button"
                          title="重命名工作"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingId(work.id);
                            setRenameDraft(work.title);
                          }}
                          className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] focus:opacity-100 focus-visible:opacity-100 group-hover:opacity-100"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        title="归档工作"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleArchiveWork(work);
                        }}
                        className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] focus:opacity-100 focus-visible:opacity-100 group-hover:opacity-100"
                      >
                        <Archive className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title={running ? t.deleteWorkBlocked : t.delete}
                        disabled={running}
                        onClick={(e) => {
                          e.stopPropagation();
                          setPendingDelete(work);
                        }}
                        className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--status-err-bg)] hover:text-[var(--status-err)] focus:opacity-100 focus-visible:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-30"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              };

              if (workListView === "flat") {
                return orderedActiveWorks.map((work) => renderWorkRow(work));
              }

              return workGroups.map((group) => {
                const collapsed = collapsedGroupSet.has(group.key);
                const groupRunning = group.items.some((w) => runningWorkIds.has(w.id));
                const groupMention = group.items.some((w) => w.id !== activeWorkId && mentionedWorkIds?.has(w.id));
                const groupUnread = group.items.some((w) => w.id !== activeWorkId && !runningWorkIds.has(w.id) && unreadWorkIds?.has(w.id));
                return (
                  <div key={group.key} data-work-group={group.key} className="pb-1">
                    <div className="group/hdr flex items-center justify-between gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)]/60">
                      <button
                        type="button"
                        onClick={() => toggleGroupCollapse(group.key)}
                        title={group.rootPath ?? group.label}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left hover:text-[var(--text-primary)]"
                      >
                        {collapsed ? <ChevronRight className="h-3.5 w-3.5 shrink-0" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0" />}
                        {group.rootPath ? (
                          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]/80" />
                        ) : (
                          <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                        )}
                        <span className="truncate">{group.label}</span>
                        <span className="shrink-0 text-[10.5px] opacity-70">({group.items.length})</span>
                        {collapsed && groupRunning && (
                          <span className="dot-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-running)]" />
                        )}
                        {collapsed && groupMention && (
                          <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--status-warn)] px-1 py-0.5 text-[9.5px] font-semibold leading-none text-white">
                            {lang === "en" ? "@me" : "@我"}
                          </span>
                        )}
                        {collapsed && !groupMention && groupUnread && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]" />
                        )}
                      </button>
                      <button
                        type="button"
                        data-project-new-work={group.key}
                        title={
                          group.rootPath
                            ? (lang === "en" ? `New work in ${group.label}` : `在「${group.label}」下新建工作`)
                            : (lang === "en" ? "New unbound chat" : "新建未绑定目录的对话")
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          openNewWorkModal(group.rootPath);
                        }}
                        className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] opacity-70 transition hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-primary)] group-hover/hdr:opacity-100"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    {!collapsed && (
                      <div className="mt-0.5 space-y-1 pl-1.5">
                        {group.items.map((work) => renderWorkRow(work, group.key))}
                      </div>
                    )}
                  </div>
                );
              });
            })()}

            {archivedWorks.length > 0 && (
              <div className="pt-2">
                <button
                  type="button"
                  data-archived-works-toggle
                  onClick={() => setShowArchived((v) => !v)}
                  className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-secondary)]"
                >
                  {showArchived ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  <Archive className="h-3 w-3" />
                  <span>已归档 ({archivedWorks.length})</span>
                  {!showArchived && archivedWorks.some((w) => w.id !== activeWorkId && !runningWorkIds.has(w.id) && unreadWorkIds?.has(w.id)) && (
                    <span
                      data-archived-unread-dot
                      className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-primary)]"
                    />
                  )}
                </button>
                {showArchived && (
                  <div className="mt-1 space-y-1 pl-1">
                    {archivedWorks.map((work) => {
                      const active = work.id === activeWorkId;
                      const running = runningWorkIds.has(work.id);
                      const hasUnread = !active && !running && Boolean(unreadWorkIds?.has(work.id));
                      return (
                        <div
                          key={work.id}
                          onClick={() => onSelectWork(work.id)}
                          className={`group flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 opacity-80 transition hover:opacity-100 ${
                            active
                              ? "bg-[var(--bg-card)] text-[var(--text-primary)] shadow-[0_1px_3px_rgba(26,24,22,0.06)]"
                              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]/70 hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <Archive className="h-3 w-3 shrink-0" />
                            <span className="truncate text-[12.5px]">{work.title}</span>
                            {hasUnread && (
                              <span
                                data-work-unread-badge={work.id}
                                className="inline-flex shrink-0 items-center rounded-full bg-[var(--accent-primary)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white"
                              >
                                {lang === "en" ? "New" : "新"}
                              </span>
                            )}
                          </div>
                          <div className="ml-1 flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              title="取消归档"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleArchiveWork(work);
                              }}
                              className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-primary)] focus:opacity-100 focus-visible:opacity-100 group-hover:opacity-100"
                            >
                              <ArchiveRestore className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              title={running ? t.deleteWorkBlocked : t.delete}
                              disabled={running}
                              onClick={(e) => {
                                e.stopPropagation();
                                setPendingDelete(work);
                              }}
                              className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--status-err-bg)] hover:text-[var(--status-err)] focus:opacity-100 focus-visible:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-30"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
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
      </div>

      {/* Engine Status List -> Compact frameless rows */}
      <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 py-2.5">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <span className="text-[12px] font-medium text-[var(--text-muted)]">
            {t.engineStatus}
          </span>
          <button
            type="button"
            onClick={onRefreshHealth}
            disabled={refreshingHealth}
            title={t.refresh}
            className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshingHealth ? "animate-spin" : ""}`} />
          </button>
        </div>
        <div className="max-h-[290px] space-y-0.5 overflow-y-auto">
          {agents.map((agent) => {
            const health = healthMap.get(agent.agent_id);
            const colors = agentColors(agent.agent_id);
            const ok = agent.enabled && (health?.command_available ?? false);
            const rawQuota = quotaMap?.get(agent.agent_id);
            const quotaInfo =
              agent.enabled && (ok || rawQuota?.reset_at || (rawQuota?.quotas.length ?? 0) > 0)
                ? formatSidebarQuota(rawQuota, lang, t, refreshingQuotas)
                : null;
            const fileUnreachable = health?.files_reachable === false;
            const sshDisconnected = health?.ssh_connected === false;
            const orphans = health?.orphan_processes?.length ?? 0;
            const authStatus = health?.auth_status;
            const lastError = agent.enabled ? (health?.last_error ?? null) : null;
            const networkDown = agent.enabled && health?.network_ok === false;
            const networkError = networkDown ? (health?.network_error ?? null) : null;
            const isConnError = Boolean(
              networkDown ||
              (lastError &&
              /timed out|timeout|econnrefused|enotfound|etimedout|fetch failed|network|socket|proxy|connection|unreachable/i.test(lastError)),
            );
            const hasWarning = agent.enabled && (fileUnreachable || sshDisconnected || orphans > 0);
            const isCli = agent.driver !== "openai-api";
            const statusText = !agent.enabled
              ? t.engineManualOff
              : !health && refreshingHealth
                ? t.checking
                : authStatus === "expired"
                  ? t.authExpired
                  : authStatus === "missing_key"
                    ? t.authMissingKey
                    : !ok
                      ? (isCli ? t.engineNotInstalled : t.offline)
                      : networkDown
                        ? t.engineConnError
                        : lastError
                          ? (isConnError ? t.engineConnError : t.engineRunError)
                          : t.online;
            const detailHints = [
              !agent.enabled ? t.engineManualOffHint : null,
              agent.enabled && !ok && isCli && authStatus !== "expired" ? t.engineNotInstalledHint : null,
              networkError ? `${t.engineConnError}: ${networkError}` : null,
              lastError ? `${isConnError ? t.engineConnError : t.engineRunError}: ${lastError}` : null,
              health?.ssh_connected !== null && health?.ssh_connected !== undefined
                ? (health.ssh_connected ? t.sshConnected : t.sshDisconnected)
                : null,
              fileUnreachable ? t.filesUnreachable : null,
              agent.driver === "openai-api" && agent.allow_workspace_files === false ? t.chatOnlyBadge : null,
              orphans > 0 ? `${t.orphanProcessesPrefix}${orphans}` : null,
            ].filter(Boolean).join(" · ");
            const isCliQuotaHint = isCli && agent.enabled && Boolean(quotaInfo && !rawQuota?.quotas.length && !rawQuota?.reset_at && rawQuota?.quota_note);
            return (
              <div
                key={agent.agent_id}
                className="group flex w-full flex-col rounded-lg px-2 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-hover)]"
              >
                <button
                  type="button"
                  title={[detailHints, quotaInfo?.tooltip].filter(Boolean).join("\n") || undefined}
                  onClick={() => onSelectEngine(agent.agent_id)}
                  className="flex w-full cursor-pointer items-center justify-between gap-1 text-left"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor: !ok
                          ? "var(--border-strong)"
                          : networkDown || lastError || authStatus === "expired"
                            ? "var(--status-err)"
                            : colors.dot,
                      }}
                    />
                    <AgentAvatar id={agent.agent_id} label={agent.label} />
                    <span
                      className={`truncate font-medium ${
                        agent.enabled ? "text-[var(--text-primary)]" : "text-[var(--text-muted)]"
                      }`}
                    >
                      {agent.label}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {agent.enabled && agent.capabilities.canAccessLocalFiles && (
                      <span
                        title={agent.capabilities.canEnforceReadOnly ? t.strictReadOnlyHint : t.weakReadOnlyHint}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          agent.capabilities.canEnforceReadOnly
                            ? "bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                            : "bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
                        }`}
                      >
                        {agent.capabilities.canEnforceReadOnly ? t.strictReadOnlyBadge : t.weakReadOnlyBadge}
                      </span>
                    )}
                    {agent.driver === "openai-api" && agent.allow_workspace_files === false && (
                      <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {t.chatOnlyBadge}
                      </span>
                    )}
                    {hasWarning && (
                      <AlertTriangle
                        aria-label={detailHints}
                        className="h-3.5 w-3.5 text-[var(--status-warn)]"
                      />
                    )}
                    <span
                      className={`text-[11.5px] ${
                        !agent.enabled
                          ? "text-[var(--text-muted)]"
                          : !health && refreshingHealth
                            ? "text-[var(--text-muted)]"
                            : authStatus === "expired"
                              ? "text-[var(--status-err)]"
                              : authStatus === "missing_key"
                                ? "text-[var(--status-warn)]"
                                : !ok || networkDown
                                  ? "text-[var(--status-err)]"
                                  : lastError
                                    ? (isConnError ? "text-[var(--status-err)]" : "text-[var(--status-warn)]")
                                    : "text-[var(--status-ok)]"
                      }`}
                    >
                      {statusText}
                    </span>
                    <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100" />
                  </div>
                </button>
                {quotaInfo && (
                  isCliQuotaHint ? (
                    <button
                      type="button"
                      title={quotaInfo.tooltip}
                      onClick={() => {
                        void api.launchLogin(agent.agent_id, "interactive").catch(() => onSelectEngine(agent.agent_id));
                      }}
                      className="mt-0.5 flex w-full cursor-pointer items-center gap-1 truncate pl-4 text-left text-[10.5px] text-[var(--text-muted)] transition hover:text-[var(--accent-primary)] hover:underline"
                    >
                      <Terminal className="h-2.5 w-2.5 shrink-0" />
                      <span className="truncate">{quotaInfo.text}</span>
                    </button>
                  ) : (
                    <div
                      title={quotaInfo.tooltip}
                      onClick={() => onSelectEngine(agent.agent_id)}
                      className={`mt-0.5 w-full cursor-pointer truncate pl-4 text-[10.5px] ${
                        quotaInfo.isWarn ? "font-medium text-[var(--status-warn)]" : "text-[var(--text-muted)]"
                      }`}
                    >
                      {quotaInfo.text}
                    </div>
                  )
                )}
              </div>
            );
          })}
        </div>
      </div>
      {creating && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1.5px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setCreating(false);
          }}
        >
          <form
            data-popup
            role="dialog"
            aria-modal="true"
            aria-label={t.newWork}
            onSubmit={submitCreate}
            className="flex max-h-[90vh] w-full max-w-[480px] flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-[0_24px_60px_rgba(0,0,0,0.24)]"
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
              <div className="flex items-center gap-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                  <Plus className="h-4 w-4" />
                </div>
                <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">{t.newWork}</h2>
              </div>
              <button
                type="button"
                aria-label={t.cancel}
                onClick={() => setCreating(false)}
                className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="space-y-4 overflow-y-auto px-5 py-4">
              <div>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t.workTitlePlaceholder}
                  autoFocus
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] text-[var(--text-primary)] outline-none transition focus:border-[var(--accent-primary)]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-[var(--text-secondary)]">
                  <label>{t.rootPathLabel}</label>
                  {rootPath.trim() && (
                    <button
                      type="button"
                      onClick={() => setRootPath("")}
                      className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] font-normal text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                      <span>{t.clearFolderBtn}</span>
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={rootPath}
                    onChange={(e) => setRootPath(e.target.value)}
                    placeholder={t.rootPathPlaceholder}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[12px] text-[var(--text-primary)] outline-none transition focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    title={t.pickFolderBtn}
                    onClick={() => {
                      void api.pickFolder(rootPath.trim() || undefined).then((res) => {
                        if (res?.path) setRootPath(res.path);
                      }).catch(() => {});
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[12px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>{t.pickFolderBtn}</span>
                  </button>
                  <button
                    type="button"
                    data-new-folder-toggle
                    title={lang === "en" ? "Create a new project folder" : "填入项目名一键新建文件夹"}
                    onClick={() => {
                      setNewFolderOpen((v) => !v);
                      setNewFolderError(null);
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-2 text-[12px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    <span>{lang === "en" ? "New" : "新建"}</span>
                  </button>
                </div>
                {newFolderOpen && (
                  <div className="mt-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 p-2">
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={newFolderName}
                        onChange={(e) => {
                          setNewFolderName(e.target.value);
                          setNewFolderError(null);
                        }}
                        placeholder={
                          lang === "en"
                            ? "New folder name (created under current/default root)"
                            : "输入新项目文件夹名（将建在当前/默认目录下）"
                        }
                        className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                      />
                      <button
                        type="button"
                        disabled={creatingFolder || !newFolderName.trim()}
                        onClick={() => {
                          const name = newFolderName.trim().replace(/[\\/]+/g, "");
                          if (!name) return;
                          const base = (rootPath.trim() || globalSettings.defaultRootPath?.trim() || "").replace(/[\\/]+$/, "");
                          if (!base) {
                            setNewFolderError(
                              lang === "en"
                                ? "Pick a parent folder first or enter a full path above."
                                : "请先选择上级目录，或直接在上方输入完整路径。",
                            );
                            return;
                          }
                          const sepChar = base.includes("\\") ? "\\" : "/";
                          const full = `${base}${sepChar}${name}`;
                          setCreatingFolder(true);
                          setNewFolderError(null);
                          void api
                            .createDir(full)
                            .then((res) => {
                              setRootPath(res.path);
                              if (!title.trim()) setTitle(name);
                              setNewFolderName("");
                              setNewFolderOpen(false);
                            })
                            .catch((err) => {
                              setNewFolderError(err instanceof Error ? err.message : String(err));
                            })
                            .finally(() => setCreatingFolder(false));
                        }}
                        className="shrink-0 cursor-pointer rounded-md bg-[var(--accent-primary)] px-2.5 py-1.5 text-[11.5px] font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {creatingFolder ? "…" : lang === "en" ? "Create" : "创建"}
                      </button>
                    </div>
                    {newFolderError && (
                      <div className="mt-1 text-[11px] text-[var(--status-err)]">{newFolderError}</div>
                    )}
                  </div>
                )}
                <div className="mt-1.5 text-[11px] leading-snug text-[var(--text-muted)]">
                  {t.perWorkRootHint}
                </div>
                <div className="mt-2.5">
                  <div className="mb-1 flex items-center justify-between text-[11.5px] font-medium text-[var(--text-secondary)]">
                    <span>{t.extraRootsLabel}</span>
                    <button
                      type="button"
                      onClick={() => {
                        void api.pickFolder(rootPath.trim() || undefined).then((res) => {
                          const p = res?.path?.trim();
                          if (p && p !== rootPath.trim() && !extraRoots.includes(p)) {
                            setExtraRoots((prev) => [...prev, p]);
                          }
                        }).catch(() => {});
                      }}
                      className="cursor-pointer text-[11px] font-medium text-[var(--accent-primary)] hover:underline"
                    >
                      {t.extraRootsAdd}
                    </button>
                  </div>
                  {extraRoots.length > 0 && (
                    <div className="space-y-1">
                      {extraRoots.map((dir) => (
                        <div key={dir} className="flex items-center justify-between gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-primary)]">
                          <span className="min-w-0 truncate">{dir}</span>
                          <button
                            type="button"
                            onClick={() => setExtraRoots((prev) => prev.filter((x) => x !== dir))}
                            className="shrink-0 cursor-pointer text-[var(--text-muted)] hover:text-[var(--status-err)]"
                            aria-label="Remove directory"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Member Checkboxes */}
              <div>
                <div className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-[var(--text-secondary)]">
                  <span>{t.selectMembers}</span>
                  <span className="font-mono text-[11.5px] text-[var(--text-muted)]">{selectedMembers.length}</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {enabledAgents.map((agent) => {
                    const checked = selectedMembers.includes(agent.agent_id);
                    const colors = agentColors(agent.agent_id);
                    return (
                      <button
                        key={agent.agent_id}
                        type="button"
                        onClick={() => toggleMember(agent.agent_id)}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12.5px] font-medium transition ${
                          checked
                            ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                            : "border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                        }`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: colors.dot }} />
                        <AgentAvatar id={agent.agent_id} label={agent.label} />
                        <span>{agent.label}</span>
                        {workMode !== "standard" && !agent.capabilities.allowAutoParticipate && (
                          <span
                            title={t.manualMentionOnlyHint}
                            className="rounded bg-[var(--status-warn-bg)] px-1 text-[10px] font-normal text-[var(--status-warn)]"
                          >
                            {t.manualMentionOnlyBadge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
                <div className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                  {selectedMembers.length === 0 ? t.needOneMember : t.memberCountHint}
                </div>
              </div>

              {/* Work Mode Selector */}
              <div>
                <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">{t.workModeLabel}</div>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { key: "standard", label: t.workModeStandard, hint: t.workModeStandardHint },
                      { key: "chat", label: t.workModeChat, hint: t.workModeChatHint },
                      { key: "autonomous", label: t.workModeAutonomous, hint: t.workModeAutonomousHint },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      title={m.hint}
                      onClick={() => setWorkMode(m.key)}
                      className={`cursor-pointer rounded-lg border px-2.5 py-2 text-left transition ${
                        workMode === m.key
                          ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                          : "border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                      }`}
                    >
                      <div className="text-[12.5px] font-medium">{m.label}</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Rigor Level */}
              <div className="grid grid-cols-2 gap-2">
                {(["L1", "L0"] as const).map((level) => (
                  <button
                    key={level}
                    type="button"
                    onClick={() => setRigor(level)}
                    className={`cursor-pointer rounded-lg border px-3 py-2 text-[12.5px] font-medium transition ${
                      rigor === level
                        ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                        : "border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                    }`}
                  >
                    {level === "L1" ? t.rigorL1 : t.rigorL0}
                  </button>
                ))}
              </div>
            </div>

            {/* Modal Footer */}
            <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-5 py-3">
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                {t.cancel}
              </button>
              <button
                type="submit"
                disabled={selectedMembers.length === 0 || submitting}
                className="cursor-pointer rounded-lg bg-[var(--text-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--on-primary)] transition hover:opacity-90 disabled:opacity-40"
              >
                {t.create}
              </button>
            </div>
          </form>
        </div>
      )}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t.delete}
        message={t.confirmDeleteWork}
        confirmLabel={t.delete}
        cancelLabel={t.cancel}
        danger
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (target) void onDeleteWork(target.id);
        }}
      />
    </aside>
  );
}
