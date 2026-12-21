import { AgentAvatar } from "./AgentAvatar.tsx";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileDiff,
  Folder,
  FolderOpen,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  PanelRightOpen,
  ShieldCheck,
  SlidersHorizontal,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import type { Work } from "@myai/shared/contracts";
import { useLang, useT } from "../lib/i18n.tsx";
import { api, type AgentHealth, type AgentId, type AgentInfo, type RoomId, type WorkMode } from "../lib/api.ts";
import { agentColors, isAgentBlockedByFiles } from "../lib/agentTheme.ts";

interface RoomTabsProps {
  work: Work;
  activeRoom: RoomId;
  allAgents: readonly AgentInfo[];
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  runningRooms: ReadonlySet<RoomId>;
  unreadRooms?: ReadonlySet<RoomId>;
  mentionedRooms?: ReadonlySet<RoomId>;
  wsConnected: boolean;
  boardOpen: boolean;
  drawerLabel?: string;
  pendingProposalCount: number;
  mainHasHistory: boolean;
  onSaveRoot: (root: string | null, extra_roots?: string[]) => Promise<void>;
  onSelectRoom: (room: RoomId) => void;
  onToggleRigor: (next: "L0" | "L1") => void;
  onChangeWorkMode: (next: WorkMode) => void;
  globalMaxRelayHops?: number;
  globalChatMaxResponders?: number;
  onUpdateWorkLimits?: (patch: { max_relay_hops?: number | null; chat_max_responders?: number | null; auto_approve_peer_ask?: boolean }) => Promise<boolean>;
  onToggleBoard: () => void;
  onOpenSnapshots?: () => void;
  onOpenLedger?: () => void;
  onUpdateMembers: (members: AgentId[]) => Promise<void>;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  rightSlot?: ReactNode;
}

export function RoomTabs({
  work,
  activeRoom,
  allAgents,
  healthMap,
  runningRooms,
  unreadRooms,
  mentionedRooms,
  wsConnected,
  boardOpen,
  drawerLabel,
  pendingProposalCount,
  mainHasHistory,
  onSaveRoot,
  onSelectRoom,
  onToggleRigor,
  onChangeWorkMode,
  globalMaxRelayHops = 3,
  globalChatMaxResponders = 2,
  onUpdateWorkLimits,
  onToggleBoard,
  onOpenSnapshots,
  onOpenLedger,
  onUpdateMembers,
  sidebarCollapsed = false,
  onToggleSidebar,
  rightSlot,
}: RoomTabsProps) {
  const t = useT();
  const lang = useLang();
  const [membersOpen, setMembersOpen] = useState(false);
  const [savingMembers, setSavingMembers] = useState(false);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [savingLimits, setSavingLimits] = useState(false);
  const limitsPopoverRef = useRef<HTMLDivElement | null>(null);
  const [draftRelay, setDraftRelay] = useState<number>(work.max_relay_hops ?? globalMaxRelayHops);
  const [draftChatMax, setDraftChatMax] = useState<number>(work.chat_max_responders ?? globalChatMaxResponders);
  const effectiveRelayRef = useRef(work.max_relay_hops ?? globalMaxRelayHops);
  const effectiveChatMaxRef = useRef(work.chat_max_responders ?? globalChatMaxResponders);
  effectiveRelayRef.current = work.max_relay_hops ?? globalMaxRelayHops;
  effectiveChatMaxRef.current = work.chat_max_responders ?? globalChatMaxResponders;

  useEffect(() => {
    setDraftRelay(work.max_relay_hops ?? globalMaxRelayHops);
  }, [work.max_relay_hops, globalMaxRelayHops, limitsOpen]);

  useEffect(() => {
    setDraftChatMax(work.chat_max_responders ?? globalChatMaxResponders);
  }, [work.chat_max_responders, globalChatMaxResponders, limitsOpen]);

  const commitLimits = async (patch: { max_relay_hops?: number | null; chat_max_responders?: number | null; auto_approve_peer_ask?: boolean }) => {
    if (!onUpdateWorkLimits) return;
    setSavingLimits(true);
    try {
      const ok = await onUpdateWorkLimits(patch);
      if (!ok) {
        setDraftRelay(effectiveRelayRef.current);
        setDraftChatMax(effectiveChatMaxRef.current);
      }
    } catch {
      setDraftRelay(effectiveRelayRef.current);
      setDraftChatMax(effectiveChatMaxRef.current);
    } finally {
      setSavingLimits(false);
    }
  };

  useEffect(() => {
    if (!limitsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (limitsPopoverRef.current && !limitsPopoverRef.current.contains(e.target as Node)) {
        setLimitsOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [limitsOpen]);

  const [editingRoot, setEditingRoot] = useState(false);
  const [draftRoot, setDraftRoot] = useState("");
  const [draftExtraRoots, setDraftExtraRoots] = useState<string[]>([]);
  const [savingRoot, setSavingRoot] = useState(false);
  const [rootError, setRootError] = useState("");
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollArrows = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    updateScrollArrows();
    const el = tabsRef.current;
    if (!el) return;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateScrollArrows) : null;
    ro?.observe(el);
    window.addEventListener("resize", updateScrollArrows);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updateScrollArrows);
    };
  }, [work.members.length, activeRoom, updateScrollArrows]);

  useEffect(() => {
    const el = Array.from(tabsRef.current?.querySelectorAll<HTMLButtonElement>("[data-room-tab]") ?? []).find(
      (btn) => btn.dataset.roomTab === activeRoom,
    );
    el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    updateScrollArrows();
  }, [activeRoom, updateScrollArrows]);

  const scrollTabs = (dir: -1 | 1) => {
    tabsRef.current?.scrollBy?.({ left: dir * 160, behavior: "smooth" });
  };
  async function saveRoot() {
    if (savingRoot) return;
    setSavingRoot(true);
    setRootError("");
    const prevExtra = work.extra_roots ?? [];
    const extraChanged =
      draftExtraRoots.length !== prevExtra.length ||
      draftExtraRoots.some((d, i) => d !== prevExtra[i]);
    try { await onSaveRoot(draftRoot.trim() || null, extraChanged ? draftExtraRoots : undefined); setEditingRoot(false); }
    catch (error) { setRootError(error instanceof Error ? error.message : String(error)); }
    finally { setSavingRoot(false); }
  }

  const agentMap = new Map(allAgents.map((a) => [a.agent_id, a]));
  const isMultiMember = work.members.length >= 2;
  const showMainTab = isMultiMember || mainHasHistory || activeRoom === "main";

  const candidateIds: AgentId[] = [
    ...work.members,
    ...allAgents.filter((a) => a.enabled && !work.members.includes(a.agent_id)).map((a) => a.agent_id),
  ];

  const handleToggleMember = async (id: AgentId) => {
    if (savingMembers) return;
    const exists = work.members.includes(id);
    if (exists && work.members.length <= 1) return;
    const next = exists ? work.members.filter((m) => m !== id) : [...work.members, id];
    setSavingMembers(true);
    try {
      await onUpdateMembers(next);
    } finally {
      setSavingMembers(false);
    }
  };

  return (
    <header className="room-header furrow-double-rule shrink-0 bg-[var(--bg-canvas)]">
      {/* Top Meta Row */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-5 pt-3 pb-1.5">
          <div className="work-heading flex min-w-0 max-w-full items-center gap-2">
          {onToggleSidebar && sidebarCollapsed && (
            <button
              type="button"
              data-toggle-sidebar="expand"
              onClick={onToggleSidebar}
              title={lang === "en" ? "Expand sidebar" : "展开左侧栏"}
              aria-label={lang === "en" ? "Expand sidebar" : "展开左侧栏"}
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <PanelLeftOpen size={15} />
            </button>
          )}
          <div className="relative min-w-0 max-w-[40%]">
            <button type="button" title={t.editRoot} aria-expanded={editingRoot} disabled={savingRoot}
              onClick={() => { setDraftRoot(work.root_path ?? ""); setDraftExtraRoots(work.extra_roots ?? []); setRootError(""); setEditingRoot(!editingRoot); }}
              className="flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]">
              <Folder size={14} className="shrink-0" /><span className="truncate" title={work.root_path ?? undefined}>{work.root_path?.split(/[\\/]/).filter(Boolean).at(-1) || work.root_path || t.pureDiscussion}</span>
              {(work.extra_roots?.length ?? 0) > 0 && (
                <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]">
                  +{work.extra_roots!.length}
                </span>
              )}
              <Pencil size={11} className="opacity-60" />
            </button>
            {editingRoot && <form data-popup className="furrow-card absolute left-0 z-30 mt-1 w-96 max-w-[80vw] rounded-xl bg-[var(--bg-card)] p-3 text-[12px]"
              onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === "Escape" && !savingRoot) { e.preventDefault(); setEditingRoot(false); } }}
              onSubmit={e => { e.preventDefault(); void saveRoot(); }}>
              <label>{t.editRoot}
                <div className="my-2 flex items-center gap-1.5">
                  <input autoFocus value={draftRoot} disabled={savingRoot} placeholder={t.rootEditHint}
                    onChange={e => setDraftRoot(e.target.value)} className="min-w-0 flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] p-2 font-mono text-[11.5px]" />
                  <button
                    type="button"
                    disabled={savingRoot}
                    title={t.pickFolderBtn}
                    onClick={() => {
                      void api.pickFolder(draftRoot.trim() || undefined).then((res) => {
                        if (res?.path) setDraftRoot(res.path);
                      }).catch(() => {});
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-2 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>{t.pickFolderBtn}</span>
                  </button>
                </div>
              </label>
              <div className="mt-2 mb-2.5 border-t border-[var(--border-hairline)] pt-2">
                <div className="mb-1 flex items-center justify-between text-[11.5px] font-medium text-[var(--text-secondary)]">
                  <span>{t.extraRootsLabel}</span>
                  <button
                    type="button"
                    disabled={savingRoot}
                    onClick={() => {
                      void api.pickFolder(draftRoot.trim() || undefined).then((res) => {
                        const p = res?.path?.trim();
                        if (p && p !== draftRoot.trim() && !draftExtraRoots.includes(p)) {
                          setDraftExtraRoots((prev) => [...prev, p]);
                        }
                      }).catch(() => {});
                    }}
                    className="cursor-pointer text-[11px] font-medium text-[var(--accent-primary)] hover:underline"
                  >
                    {t.extraRootsAdd}
                  </button>
                </div>
                <p className="mb-1.5 text-[10.5px] text-[var(--text-muted)]">{t.extraRootsHint}</p>
                {draftExtraRoots.length > 0 && (
                  <div className="max-h-28 space-y-1 overflow-y-auto">
                    {draftExtraRoots.map((dir) => (
                      <div key={dir} className="flex items-center justify-between gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]">
                        <span className="min-w-0 truncate">{dir}</span>
                        <button
                          type="button"
                          disabled={savingRoot}
                          onClick={() => setDraftExtraRoots((prev) => prev.filter((x) => x !== dir))}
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
              {rootError && <p role="alert" className="text-[var(--status-err)]">{rootError}</p>}
              <div className="flex items-center justify-between gap-2">
                {draftRoot.trim() ? (
                  <button type="button" disabled={savingRoot} onClick={() => setDraftRoot("")} className="cursor-pointer text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                    {t.clearFolderBtn}
                  </button>
                ) : <span />}
                <div className="flex gap-3">
                  <button type="button" disabled={savingRoot} onClick={() => setEditingRoot(false)}>{t.cancel}</button>
                  <button disabled={savingRoot}>{savingRoot ? t.savingChanges : t.save}</button>
                </div>
              </div>
            </form>}
          </div>
            <ChevronRight size={14} className="shrink-0 text-[var(--text-muted)]" />
            <h1 className="truncate text-[17px] font-semibold tracking-tight text-[var(--text-primary)]" title={work.title}>
              {work.title}
            </h1>
          </div>

        <div className="room-controls flex min-w-0 max-w-full flex-wrap items-center gap-1">
          {/* Work Member Manager Popover */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setMembersOpen((v) => !v)}
              title={t.addOrRemoveMembers}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <UserPlus className="h-3.5 w-3.5" />
              <span className="room-tool-label">
                {t.manageMembers} ({work.members.length})
              </span>
            </button>
            {membersOpen && (
              <div data-popup className="absolute right-0 z-30 mt-1.5 w-56 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-2 shadow-[0_8px_24px_rgba(26,24,22,0.12)]">
                <div className="mb-1.5 px-2 text-[12px] font-medium text-[var(--text-muted)]">
                  {t.addOrRemoveMembers}
                </div>
                <div className="space-y-0.5">
                  {candidateIds.map((id) => {
                    const info = agentMap.get(id);
                    const joined = work.members.includes(id);
                    const disabled = savingMembers || (joined && work.members.length <= 1);
                    const colors = agentColors(id);
                    return (
                      <button
                        key={id}
                        type="button"
                        disabled={disabled}
                        onClick={() => void handleToggleMember(id)}
                        className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-left text-[12.5px] transition hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: info?.enabled ? colors.dot : "var(--border-strong)" }}
                          />
                          <AgentAvatar id={id} label={info?.label} />
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {info?.label ?? id}
                          </span>
                          {!info && (
                            <span className="rounded bg-[var(--bg-subtle)] px-1 text-[11px] text-[var(--text-muted)]">
                              {t.memberUnconfigured}
                            </span>
                          )}
                          {info && !info.enabled && (
                            <span className="rounded bg-[var(--bg-subtle)] px-1 text-[11px] text-[var(--text-muted)]">
                              {t.memberDisabled}
                            </span>
                          )}
                          {work.work_mode !== "standard" && info && !info.capabilities.allowAutoParticipate && (
                            <span
                              title={t.manualMentionOnlyHint}
                              className="rounded bg-[var(--status-warn-bg)] px-1 text-[11px] text-[var(--status-warn)]"
                            >
                              {t.manualMentionOnlyBadge}
                            </span>
                          )}
                        </div>
                        {joined && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Work Mode Picker */}
          <span className="relative inline-flex items-center">
            <select
              title={
                work.work_mode === "chat"
                  ? t.workModeChatHint
                  : work.work_mode === "autonomous"
                    ? t.workModeAutonomousHint
                    : t.workModeStandardHint
              }
              value={work.work_mode}
              onChange={(e) => onChangeWorkMode(e.target.value as WorkMode)}
              className="cursor-pointer appearance-none rounded-lg border border-transparent bg-transparent py-1 pl-2 pr-5.5 text-[12px] font-medium text-[var(--text-secondary)] outline-none transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] focus:border-[var(--border-hairline)] focus:bg-[var(--bg-card)]"
            >
              <option value="standard">{t.workModeStandard}</option>
              <option value="chat">{t.workModeChat}</option>
              <option value="autonomous">{t.workModeAutonomous}</option>
            </select>
            <ChevronDown className="pointer-events-none absolute right-1 h-3.5 w-3.5 text-[var(--text-muted)]" />
          </span>

          {/* Per-work Relay / Chat Limit Override */}
          {onUpdateWorkLimits && (
            <div ref={limitsPopoverRef} className="relative">
              <button
                type="button"
                title="本工作专属上限设置（可覆盖全局默认跳数与闲聊回复数）"
                onClick={() => setLimitsOpen((v) => !v)}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1 text-[11.5px] font-medium transition ${
                  work.max_relay_hops != null || work.chat_max_responders != null
                    ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                {(work.max_relay_hops != null || work.chat_max_responders != null || work.auto_approve_peer_ask) && (
                  <span className="font-mono text-[10.5px]">
                    {[
                      work.max_relay_hops != null ? `${work.max_relay_hops}跳` : null,
                      work.chat_max_responders != null ? `${work.chat_max_responders}人` : null,
                      work.auto_approve_peer_ask ? "自动求助" : null,
                    ].filter(Boolean).join("·")}
                  </span>
                )}
              </button>
              {limitsOpen && (
                <div className="absolute right-0 top-full z-40 mt-1.5 w-[290px] rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3.5 shadow-[0_12px_32px_rgba(15,23,42,0.14)]">
                  <div className="mb-2.5 flex items-center justify-between">
                    <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">本工作上限设置</span>
                    {(work.max_relay_hops != null || work.chat_max_responders != null) && (
                      <button
                        type="button"
                        disabled={savingLimits}
                        onClick={() => { void commitLimits({ max_relay_hops: null, chat_max_responders: null }); }}
                        className="cursor-pointer text-[11px] text-[var(--accent-primary)] hover:underline disabled:opacity-50"
                      >
                        全部跟随全局
                      </button>
                    )}
                  </div>
                  <div className="space-y-3 text-[12px]">
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <span className="font-medium text-[var(--text-primary)]">
                          最大自动接力跳数：{draftRelay}
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          {work.max_relay_hops == null ? `跟随全局 (${globalMaxRelayHops})` : "本工作专属"}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={1}
                        max={50}
                        disabled={savingLimits}
                        value={draftRelay}
                        onChange={(e) => setDraftRelay(Number(e.target.value))}
                        onMouseUp={() => {
                          if (draftRelay !== (work.max_relay_hops ?? globalMaxRelayHops)) {
                            void commitLimits({ max_relay_hops: draftRelay });
                          }
                        }}
                        onTouchEnd={() => {
                          if (draftRelay !== (work.max_relay_hops ?? globalMaxRelayHops)) {
                            void commitLimits({ max_relay_hops: draftRelay });
                          }
                        }}
                        onKeyUp={() => {
                          if (draftRelay !== (work.max_relay_hops ?? globalMaxRelayHops)) {
                            void commitLimits({ max_relay_hops: draftRelay });
                          }
                        }}
                        className="w-full accent-[var(--accent-primary)]"
                      />
                      {work.max_relay_hops != null && (
                        <button
                          type="button"
                          disabled={savingLimits}
                          onClick={() => { void commitLimits({ max_relay_hops: null }); }}
                          className="mt-0.5 cursor-pointer text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline"
                        >
                          恢复跟随全局 ({globalMaxRelayHops})
                        </button>
                      )}
                    </div>
                    <div className="border-t border-[var(--border-hairline)] pt-2.5">
                      <div className="mb-1 flex items-center justify-between">
                        <span className="font-medium text-[var(--text-primary)]">
                          闲聊单轮最多回复 AI：{draftChatMax}
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          {work.chat_max_responders == null ? `跟随全局 (${globalChatMaxResponders})` : "本工作专属"}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={1}
                        max={10}
                        disabled={savingLimits}
                        value={draftChatMax}
                        onChange={(e) => setDraftChatMax(Number(e.target.value))}
                        onMouseUp={() => {
                          if (draftChatMax !== (work.chat_max_responders ?? globalChatMaxResponders)) {
                            void commitLimits({ chat_max_responders: draftChatMax });
                          }
                        }}
                        onTouchEnd={() => {
                          if (draftChatMax !== (work.chat_max_responders ?? globalChatMaxResponders)) {
                            void commitLimits({ chat_max_responders: draftChatMax });
                          }
                        }}
                        onKeyUp={() => {
                          if (draftChatMax !== (work.chat_max_responders ?? globalChatMaxResponders)) {
                            void commitLimits({ chat_max_responders: draftChatMax });
                          }
                        }}
                        className="w-full accent-[var(--accent-primary)]"
                      />
                      {work.chat_max_responders != null && (
                        <button
                          type="button"
                          disabled={savingLimits}
                          onClick={() => { void commitLimits({ chat_max_responders: null }); }}
                          className="mt-0.5 cursor-pointer text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline"
                        >
                          恢复跟随全局 ({globalChatMaxResponders})
                        </button>
                      )}
                    </div>
                    <div className="border-t border-[var(--border-hairline)] pt-2.5">
                      <label className="flex cursor-pointer items-start justify-between gap-2">
                        <span className="min-w-0">
                          <span className="block font-medium text-[var(--text-primary)]">自动批准推荐求助</span>
                          <span className="mt-0.5 block text-[11px] leading-snug text-[var(--text-muted)]">
                            AI 发起定向求助时自动按推荐去向派发（受跳数上限与同轮互斥保护）
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          disabled={savingLimits}
                          checked={Boolean(work.auto_approve_peer_ask)}
                          onChange={(e) => { void commitLimits({ auto_approve_peer_ask: e.target.checked }); }}
                          className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent-primary)]"
                        />
                      </label>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* L0 / L1 Rigor Segmented Switch */}
          <div className="inline-flex rounded-lg bg-[var(--bg-subtle)] p-0.5">
            {(["L0", "L1"] as const).map((level) => (
              <button
                key={level}
                type="button"
                title={level === "L0" ? t.rigorL0Hint : t.rigorL1Hint}
                onClick={() => onToggleRigor(level)}
                className={`cursor-pointer rounded-md px-2 py-0.5 text-[12px] font-medium transition ${
                  work.rigor_level === level
                    ? "bg-[var(--bg-card)] text-[var(--text-primary)] shadow-[0_1px_2px_rgba(26,24,22,0.06)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                }`}
              >
                {level === "L0" ? t.rigorL0 : t.rigorL1}
              </button>
            ))}
          </div>

          <span className="mx-1 h-4 w-px bg-[var(--border-hairline)]" aria-hidden="true" />

          {/* Write Snapshots & Diff (bound-directory works) */}
          {work.root_path && onOpenSnapshots && (
            <button
              type="button"
              onClick={onOpenSnapshots}
              title={t.snapshotsDrawerTitle}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <FileDiff className="h-3.5 w-3.5" />
              <span className="room-tool-label">{t.snapshotsBtn}</span>
            </button>
          )}

          {/* Audit Ledger Modal */}
          {onOpenLedger && (
            <button
              type="button"
              onClick={onOpenLedger}
              title={t.ledgerModalTitle}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span className="room-tool-label">{t.ledgerBtn}</span>
            </button>
          )}

          {/* Reopen the selected workbench tab. The badge belongs to board proposals. */}
          {!boardOpen && (
            <button
              type="button"
              onClick={onToggleBoard}
              title={t.drawerTabTimeline+" · "+t.drawerTabTree+" · "+t.blackboard}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <PanelRightOpen className="h-3.5 w-3.5" />
              <span className="room-tool-label">{drawerLabel ?? t.drawerTabTimeline}</span>
              {pendingProposalCount > 0 && (
                <span title={t.blackboard} className="rounded-full bg-[var(--status-warn)] px-1.5 text-[11px] font-semibold text-[var(--on-primary)]">
                  {pendingProposalCount}
                </span>
              )}
            </button>
          )}

          {/* Live WebSocket Status with explicit text */}
          <span
            title={wsConnected ? t.wsConnected : t.wsReconnecting}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium ${
              wsConnected
                ? "text-[var(--status-ok)]"
                : "bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
            }`}
          >
            {wsConnected ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
            <span className="room-tool-label">{wsConnected ? t.wsConnectedShort : t.wsReconnectingShort}</span>
          </span>
        </div>
      </div>

      {/* Room Navigation Tabs with Scroll Arrows + Inline Room Engine Settings */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-5">
        <div className="flex min-w-[220px] flex-1 items-center gap-0.5">
          {canScrollLeft && (
            <button
              type="button"
              onClick={() => scrollTabs(-1)}
              title={t.scrollTabsLeft}
              aria-label={t.scrollTabsLeft}
              className="shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          )}
          <div
            ref={tabsRef}
            onScroll={updateScrollArrows}
            className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          >
            {showMainTab && (
              <button
                type="button"
                data-room-tab="main"
                aria-current={activeRoom === "main" ? "page" : undefined}
                onClick={() => onSelectRoom("main")}
                className={`relative flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-t-lg border border-b-2 px-3 py-1.5 text-[13px] transition ${
                  activeRoom === "main"
                    ? "border-transparent border-b-[var(--accent-primary)] font-semibold text-[var(--accent-primary)]"
                    : "border-transparent font-medium text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]/70 hover:text-[var(--text-secondary)]"
                }`}
              >
                {runningRooms.has("main") ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--status-running)]" />
                ) : (
                  <Users className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{isMultiMember ? t.mainRoom : t.historicalMainRoom}</span>
                {runningRooms.has("main") && (
                  <span className="rounded-full bg-[color-mix(in_srgb,var(--status-running)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--status-running)]">
                    思考中
                  </span>
                )}
                {activeRoom !== "main" && mentionedRooms?.has("main") && (
                  <span
                    data-mention-badge="main"
                    className="inline-flex items-center rounded-full bg-[var(--status-warn)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white"
                  >
                    {lang === "en" ? "@me" : "@我"}
                  </span>
                )}
                {activeRoom !== "main" && !runningRooms.has("main") && !mentionedRooms?.has("main") && unreadRooms?.has("main") && (
                  <span
                    data-unread-badge="main"
                    className="inline-flex items-center rounded-full bg-[var(--accent-primary)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white"
                  >
                    {lang === "en" ? "New" : "新"}
                  </span>
                )}
              </button>
            )}

            {work.members.map((memberId) => {
              const agent = agentMap.get(memberId);
              const selected = activeRoom === memberId;
              const colors = agentColors(memberId);
              const running = runningRooms.has(memberId);
              const hasMention = !selected && Boolean(mentionedRooms?.has(memberId));
              const hasUnread = !selected && !running && !hasMention && Boolean(unreadRooms?.has(memberId));
              const blocked = isAgentBlockedByFiles(memberId, work.root_path, healthMap);
              const inactive = !agent || !agent.enabled;
              return (
                <button
                  key={memberId}
                  type="button"
                  data-room-tab={memberId}
                  aria-current={selected ? "page" : undefined}
                  onClick={() => onSelectRoom(memberId)}
                  className={`relative flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-t-lg border border-b-2 px-3 py-1.5 text-[13px] transition ${
                    selected
                      ? "border-transparent border-b-[var(--accent-primary)] font-semibold text-[var(--accent-primary)]"
                      : "border-transparent font-medium text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]/70 hover:text-[var(--text-secondary)]"
                  }`}
                >
                  {running ? (
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin"
                      style={{ color: colors.dot }}
                    />
                  ) : (
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: inactive ? "var(--border-strong)" : colors.dot }}
                    />
                  )}
                  <AgentAvatar id={memberId} label={agent?.label} />
                  <span className={inactive ? "text-[var(--text-muted)]" : undefined}>
                    {agent?.label ?? memberId} {t.soloSuffix}
                  </span>
                  {running && (
                    <span
                      className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none"
                      style={{ backgroundColor: colors.bg, color: colors.fg }}
                    >
                      思考中
                    </span>
                  )}
                  {hasMention && (
                    <span
                      data-mention-badge={memberId}
                      className="inline-flex items-center rounded-full bg-[var(--status-warn)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white"
                    >
                      {lang === "en" ? "@me" : "@我"}
                    </span>
                  )}
                  {hasUnread && (
                    <span
                      data-unread-badge={memberId}
                      className="inline-flex items-center rounded-full bg-[var(--accent-primary)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white"
                    >
                      {lang === "en" ? "New" : "新"}
                    </span>
                  )}
                  {!agent && (
                    <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.2 text-[11px] text-[var(--text-muted)]">
                      {t.memberUnconfigured}
                    </span>
                  )}
                  {agent && !agent.enabled && (
                    <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.2 text-[11px] text-[var(--text-muted)]">
                      {t.memberDisabled}
                    </span>
                  )}
                  {blocked && (
                    <span className="rounded bg-[var(--status-err-bg)] px-1.5 py-0.2 text-[11px] text-[var(--status-err)]">
                      {t.filesUnreachable}
                    </span>
                  )}
                  {work.work_mode !== "standard" && agent && !agent.capabilities.allowAutoParticipate && (
                    <span
                      title={t.manualMentionOnlyHint}
                      className="rounded bg-[var(--status-warn-bg)] px-1.5 py-0.2 text-[11px] text-[var(--status-warn)]"
                    >
                      {t.manualMentionOnlyBadge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {canScrollRight && (
            <button
              type="button"
              onClick={() => scrollTabs(1)}
              title={t.scrollTabsRight}
              aria-label={t.scrollTabsRight}
              className="shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          )}
        </div>
        {rightSlot}
      </div>
    </header>
  );
}
