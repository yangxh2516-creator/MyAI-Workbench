import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  ClipboardList,
  CornerUpLeft,
  FileCode2,
  FileDiff,
  FolderOpen,
  GitBranch,
  GitMerge,
  PanelRightClose,
  Search,
  ShieldCheck,
  Users,
} from "lucide-react";
import type { ApiResponse, BlackboardItem, DefaultBoardRule, Message, Review, Run, Work } from "@myai/shared/contracts";
import { api, type AgentHealth, type AgentId, type AgentInfo, type RoomId, type RunSnapshot } from "../lib/api.ts";
import { agentColors, agentDisplayName } from "../lib/agentTheme.ts";
import { useT } from "../lib/i18n.tsx";
import { Blackboard } from "./Blackboard.tsx";
import { statusLabel } from "../lib/runLabels.ts";

export type DrawerTab = "board" | "tree" | "files";

interface WorkbenchDrawerProps {
  width?: number;
  activeTab: DrawerTab;
  onChangeTab: (tab: DrawerTab) => void;
  work: Work;
  items: readonly BlackboardItem[];
  agents: readonly AgentInfo[];
  allAgents: readonly AgentInfo[];
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  runs: readonly Run[];
  snapshots: readonly RunSnapshot[];
  reviews: readonly Review[];
  blindGroups?: readonly ApiResponse<"listBlindGroups">[number][];
  mergeMessages?: readonly Message[];
  works?: readonly Work[];
  drafting: boolean;
  onAdd: (column: BlackboardItem["column_kind"], content: string) => Promise<void>;
  onUpdate: (itemId: string, content: string) => Promise<void>;
  onDelete: (itemId: string) => Promise<void>;
  onReview: (itemId: string, decision: "confirm" | "reject") => Promise<void>;
  onReconsider?: (itemId: string) => Promise<void>;
  onJumpEvidence?: (room: RoomId, msgId: number) => void;
  onJumpWorkMessage?: (workId: string, room: RoomId, msgId: number) => void;
  onSelectWork?: (workId: string) => void;
  onDraft: (agentId: AgentId) => Promise<void>;
  defaultBoardRules?: readonly DefaultBoardRule[];
  onToggleDefaultRule?: (column: BlackboardItem["column_kind"], content: string) => Promise<void>;
  onSaveAsSkill?: (draft: { name: string; description: string; content_md: string }) => void;
  onSelectRoom: (room: RoomId) => void;
  onOpenDiff: (runId: string) => void;
  onOpenReview: (review: Review) => void;
  onClose: () => void;
}

type BlindGroupItem = ApiResponse<"listBlindGroups">[number];

type TreeNode =
  | { id: string; kind: "run"; ts: number; lane: "main" | "solo"; run: Run }
  | { id: string; kind: "blind_group"; ts: number; lane: "main"; groupId: string; runs: Run[]; summary?: BlindGroupItem }
  | { id: string; kind: "merge"; ts: number; lane: "main"; message: Message }
  | { id: string; kind: "child_fork"; ts: number; lane: "solo"; childWork: Work }
  | { id: string; kind: "snapshot"; ts: number; lane: "main" | "solo"; snapshot: RunSnapshot }
  | { id: string; kind: "review"; ts: number; lane: "main" | "solo"; review: Review };

export function WorkbenchDrawer({
  width = 304,
  activeTab,
  onChangeTab,
  work,
  items,
  agents,
  allAgents,
  healthMap,
  runs,
  snapshots,
  reviews,
  blindGroups,
  mergeMessages,
  works,
  drafting,
  onAdd,
  onUpdate,
  onDelete,
  onReview,
  onReconsider,
  onJumpEvidence,
  onJumpWorkMessage,
  onSelectWork,
  onDraft,
  defaultBoardRules,
  onToggleDefaultRule,
  onSaveAsSkill,
  onSelectRoom,
  onOpenDiff,
  onOpenReview,
  onClose,
}: WorkbenchDrawerProps) {
  const t = useT();
  const [files, setFiles] = useState<string[] | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState("");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ path: string; content: string; truncated: boolean; binary: boolean } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      previewSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    previewSeqRef.current += 1;
    setFiles(null);
    setSelectedFile(null);
    setPreview(null);
    setPreviewLoading(false);
    setFilesError(null);
  }, [work.id, work.root_path]);

  useEffect(() => {
    if (activeTab !== "files" || !work.root_path || files !== null) return;
    let active = true;
    setFilesLoading(true);
    setFilesError(null);
    api
      .listFiles(work.id)
      .then((list) => {
        if (active) setFiles(list);
      })
      .catch((err) => {
        if (active) setFilesError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setFilesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeTab, work.id, work.root_path, files]);

  const openFilePreview = async (path: string) => {
    const seq = ++previewSeqRef.current;
    const targetWorkId = work.id;
    setSelectedFile(path);
    setPreview(null);
    setPreviewLoading(true);
    setFilesError(null);
    try {
      const res = await api.readFilePreview(targetWorkId, path);
      if (previewSeqRef.current !== seq) return;
      setPreview(res);
    } catch (err) {
      if (previewSeqRef.current !== seq) return;
      setFilesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (previewSeqRef.current === seq) setPreviewLoading(false);
    }
  };

  const treeNodes = useMemo<TreeNode[]>(() => {
    const nodes: TreeNode[] = [];
    const blindByGroup = new Map<string, Run[]>();
    const summaryByGroup = new Map<string, BlindGroupItem>();
    for (const g of blindGroups ?? []) summaryByGroup.set(g.id, g);
    for (const run of runs) {
      if (run.blind_group_id) {
        const list = blindByGroup.get(run.blind_group_id) ?? [];
        list.push(run);
        blindByGroup.set(run.blind_group_id, list);
      } else {
        nodes.push({
          id: `run:${run.id}`,
          kind: "run",
          ts: run.started_at,
          lane: run.room === "main" ? "main" : "solo",
          run,
        });
      }
    }
    for (const [groupId, groupRuns] of blindByGroup) {
      const sortedRuns = [...groupRuns].sort((a, b) => a.started_at - b.started_at);
      const latestTs = sortedRuns.reduce((max, r) => Math.max(max, r.started_at), 0);
      nodes.push({
        id: `blind:${groupId}`,
        kind: "blind_group",
        ts: latestTs,
        lane: "main",
        groupId,
        runs: sortedRuns,
        summary: summaryByGroup.get(groupId),
      });
    }
    for (const msg of mergeMessages ?? []) {
      nodes.push({
        id: `merge:${msg.id}`,
        kind: "merge",
        ts: msg.created_at,
        lane: "main",
        message: msg,
      });
    }
    for (const childWork of works ?? []) {
      if (childWork.fork_source_work_id === work.id) {
        nodes.push({
          id: `child-fork:${childWork.id}`,
          kind: "child_fork",
          ts: childWork.created_at,
          lane: "solo",
          childWork,
        });
      }
    }
    for (const snap of snapshots) {
      nodes.push({
        id: `snap:${snap.run_id}`,
        kind: "snapshot",
        ts: snap.created_at,
        lane: "main",
        snapshot: snap,
      });
    }
    for (const rev of reviews) {
      nodes.push({
        id: `rev:${rev.id}`,
        kind: "review",
        ts: rev.updated_at || rev.created_at,
        lane: "main",
        review: rev,
      });
    }
    return nodes.sort((a, b) => b.ts - a.ts).slice(0, 60);
  }, [runs, blindGroups, mergeMessages, works, work.id, snapshots, reviews]);

  // Build multi-lane Git-Graph column assignment (Lane 0 = main, Lanes 1..N = solo agent/fork branch rails)
  const laneLayout = useMemo(() => {
    const agentLanes = new Map<string, number>();
    let nextLane = 1;
    const register = (key: string) => {
      if (!agentLanes.has(key)) {
        agentLanes.set(key, Math.min(nextLane, 3));
        nextLane += 1;
      }
      return agentLanes.get(key)!;
    };
    for (const n of treeNodes) {
      if (n.kind === "run" && n.lane === "solo") register(n.run.agent_id);
      if (n.kind === "merge" && n.message.sender_kind === "agent") register(n.message.sender_id);
      if (n.kind === "blind_group") {
        for (const r of n.runs) register(r.agent_id);
      }
      if (n.kind === "child_fork") register("fork");
    }
    const maxLane = Math.max(1, ...agentLanes.values());
    const laneX = (lane: number) => 10 + lane * 13;
    const railWidth = laneX(maxLane) + 10;
    return { agentLanes, maxLane, laneX, railWidth };
  }, [treeNodes]);

  const forkSourceWork = work.fork_source_work_id
    ? works?.find((w) => w.id === work.fork_source_work_id)
    : undefined;

  const filteredFiles = useMemo(() => {
    if (!files) return [];
    const q = fileFilter.trim().toLowerCase();
    return q ? files.filter((f) => f.toLowerCase().includes(q)).slice(0, 200) : files.slice(0, 200);
  }, [files, fileFilter]);

  const pendingProposals = items.filter((i) => i.status === "proposed" || i.status === "reconsider").length;

  return (
    <aside
      style={{ width }}
      className="furrow-grid-paper flex h-full shrink-0 flex-col border-l border-[var(--border-hairline)]"
    >
      {/* Unified Apple Segmented Drawer Header */}
      <div className="flex items-center justify-between gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-2">
        <div className="inline-flex min-w-0 flex-1 rounded-lg bg-[var(--bg-subtle)] p-0.5">
          {(
            [
              { key: "board", label: t.drawerTabBoard, Icon: ClipboardList, badge: pendingProposals || undefined },
              { key: "tree", label: t.drawerTabTree, Icon: GitBranch, badge: runs.length || undefined },
              { key: "files", label: t.drawerTabFiles, Icon: FolderOpen, badge: undefined },
            ] as const
          ).map(({ key, label, Icon, badge }) => (
            <button
              key={key}
              type="button"
              data-drawer-tab={key}
              onClick={() => onChangeTab(key)}
              className={`inline-flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-medium transition ${
                activeTab === key
                  ? "bg-[var(--bg-card)] text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{label}</span>
              {badge !== undefined && badge > 0 && (
                <span className="rounded-full bg-[var(--accent-soft)] px-1 font-mono text-[10px] text-[var(--accent-primary)]">
                  {badge}
                </span>
              )}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onClose}
          title={t.collapseBoardBtn}
          aria-label={t.collapseBoardBtn}
          className="shrink-0 cursor-pointer rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <PanelRightClose className="h-4 w-4" />
        </button>
      </div>

      {/* Tab 1: Blackboard */}
      {activeTab === "board" && (
        <div className="flex min-h-0 flex-1 flex-col">
          <Blackboard
            embedded
            work={work}
            items={items}
            agents={agents}
            healthMap={healthMap}
            drafting={drafting}
            onAdd={onAdd}
            onUpdate={onUpdate}
            onDelete={onDelete}
            onReview={onReview}
            onReconsider={onReconsider}
            onJumpEvidence={onJumpEvidence}
            onDraft={onDraft}
            defaultBoardRules={defaultBoardRules}
            onToggleDefaultRule={onToggleDefaultRule}
            onSaveAsSkill={onSaveAsSkill}
          />
        </div>
      )}

      {/* Tab 2: Multi-Lane Git Branch Graph Task Tree */}
      {activeTab === "tree" && (
        <div className="flex-1 overflow-y-auto p-3">
          {treeNodes.length === 0 && !work.fork_source_work_id ? (
            <div className="rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-card)] p-4 text-center text-[12px] text-[var(--text-muted)]">
              {t.taskTreeEmpty}
            </div>
          ) : (
            <div className="space-y-1.5">
              {treeNodes.map((node, idx) => {
                const isFirst = idx === 0;
                const isLast = idx === treeNodes.length - 1 && !work.fork_source_work_id;
                const mainX = laneLayout.laneX(0);
                const w = laneLayout.railWidth;
                const yMid = 22;

                const renderRailCell = (
                  accentColor: string,
                  branchLane?: number,
                  curveKind?: "branch-out" | "merge-in" | "blind-fan" | "fork-off",
                  pulsing?: boolean,
                ) => {
                  const targetX = branchLane !== undefined ? laneLayout.laneX(branchLane) : mainX;
                  return (
                    <svg
                      aria-hidden="true"
                      viewBox={`0 0 ${w} 48`}
                      className="h-auto w-full shrink-0 self-stretch"
                      style={{ width: w, minHeight: 44 }}
                      preserveAspectRatio="none"
                    >
                      {/* Continuous Main trunk line */}
                      <line
                        x1={mainX}
                        y1={isFirst ? yMid : 0}
                        x2={mainX}
                        y2={isLast ? yMid : 48}
                        stroke="var(--border-strong)"
                        strokeWidth="1.75"
                      />
                      {curveKind === "branch-out" && branchLane !== undefined && (
                        <>
                          <path
                            d={`M ${mainX} 48 C ${mainX} ${yMid + 8} ${targetX} ${yMid + 8} ${targetX} ${yMid}`}
                            fill="none"
                            stroke={accentColor}
                            strokeWidth="1.75"
                            strokeOpacity="0.85"
                          />
                          <line
                            x1={targetX}
                            y1={0}
                            x2={targetX}
                            y2={yMid}
                            stroke={accentColor}
                            strokeWidth="1.5"
                            strokeDasharray="2.5 2.5"
                            strokeOpacity="0.45"
                          />
                          <circle cx={targetX} cy={yMid} r="4" fill={accentColor} stroke="var(--bg-panel)" strokeWidth="1.5" />
                        </>
                      )}
                      {curveKind === "merge-in" && branchLane !== undefined && (
                        <>
                          <path
                            d={`M ${targetX} 48 C ${targetX} ${yMid + 6} ${mainX} ${yMid + 6} ${mainX} ${yMid}`}
                            fill="none"
                            stroke={accentColor}
                            strokeWidth="1.75"
                          />
                          <circle cx={mainX} cy={yMid} r="4" fill={accentColor} stroke="var(--bg-panel)" strokeWidth="1.5" />
                        </>
                      )}
                      {curveKind === "blind-fan" && (
                        <>
                          <path
                            d={`M ${mainX} 46 C ${mainX} 34 ${laneLayout.laneX(1)} 34 ${laneLayout.laneX(1)} ${yMid} C ${laneLayout.laneX(1)} 10 ${mainX} 10 ${mainX} 2`}
                            fill="none"
                            stroke={accentColor}
                            strokeWidth="1.6"
                            strokeOpacity="0.8"
                          />
                          <circle cx={mainX} cy={yMid} r="4.2" fill={accentColor} stroke="var(--bg-panel)" strokeWidth="1.5" />
                          <circle cx={laneLayout.laneX(1)} cy={yMid} r="3" fill={accentColor} />
                        </>
                      )}
                      {curveKind === "fork-off" && branchLane !== undefined && (
                        <>
                          <path
                            d={`M ${mainX} 44 C ${mainX} ${yMid + 6} ${targetX} ${yMid + 6} ${targetX} ${yMid}`}
                            fill="none"
                            stroke="var(--accent-primary)"
                            strokeWidth="1.6"
                            strokeDasharray="3 2"
                          />
                          <circle cx={targetX} cy={yMid} r="4" fill="var(--bg-panel)" stroke="var(--accent-primary)" strokeWidth="2" />
                        </>
                      )}
                      {!curveKind && (
                        <circle
                          cx={mainX}
                          cy={yMid}
                          r={pulsing ? "4.5" : "4"}
                          fill={accentColor}
                          stroke="var(--bg-panel)"
                          strokeWidth="1.5"
                        />
                      )}
                    </svg>
                  );
                };

                if (node.kind === "child_fork") {
                  const forkLane = laneLayout.agentLanes.get("fork") ?? 1;
                  return (
                    <div key={node.id} className="flex items-stretch gap-1">
                      {renderRailCell("var(--accent-primary)", forkLane, "fork-off")}
                      <button
                        type="button"
                        data-tree-node={node.id}
                        onClick={() => onSelectWork?.(node.childWork.id)}
                        className="min-w-0 flex-1 cursor-pointer rounded-xl border border-dashed border-[var(--accent-primary)]/50 bg-[var(--accent-soft)]/35 px-2.5 py-2 text-left transition hover:border-[var(--accent-primary)]"
                      >
                        <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--accent-primary)]">
                          <GitBranch className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">
                            {t.taskTreeChildForkPrefix}
                            {node.childWork.title}
                          </span>
                        </div>
                        {node.childWork.fork_source_msg_id != null && (
                          <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            #{node.childWork.fork_source_msg_id}
                          </div>
                        )}
                      </button>
                    </div>
                  );
                }

                if (node.kind === "blind_group") {
                  const liveCount = node.runs.filter(
                    (r) => r.status === "queued" || r.status === "starting" || r.status === "running",
                  ).length;
                  const doneCount = node.runs.length - liveCount;
                  const isPublished = node.summary?.published === true;
                  const statusText =
                    liveCount > 0
                      ? `${t.taskTreeBlindRunning} ${doneCount}/${node.runs.length}`
                      : isPublished
                        ? t.taskTreeBlindPublished
                        : t.taskTreeBlindReady;
                  return (
                    <div key={node.id} className="flex items-stretch gap-1">
                      {renderRailCell("var(--accent-primary)", 1, "blind-fan", liveCount > 0)}
                      <div
                        data-tree-node={node.id}
                        className="min-w-0 flex-1 rounded-xl border border-[var(--accent-primary)]/35 bg-[var(--bg-card)] p-2.5"
                      >
                        <div className="flex items-center justify-between gap-1.5 text-[11.5px]">
                          <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-primary)]">
                            <Users className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                            <span>{t.taskTreeBlindGroup}</span>
                          </span>
                          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                            {statusText}
                          </span>
                        </div>
                        <div className="mt-2 space-y-1 border-l border-dashed border-[var(--border-strong)] pl-2">
                          {node.runs.map((r) => {
                            const colors = agentColors(r.agent_id);
                            const name = agentDisplayName(r.agent_id, allAgents);
                            const durSec =
                              r.ended_at && r.started_at
                                ? `${((r.ended_at - r.started_at) / 1000).toFixed(1)}s`
                                : null;
                            return (
                              <button
                                key={r.id}
                                type="button"
                                data-tree-node={`run:${r.id}`}
                                onClick={() => onSelectRoom(r.room)}
                                className="flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-lg bg-[var(--bg-sidebar)] px-2 py-1 text-left text-[11px] transition hover:bg-[var(--bg-subtle)]"
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span
                                    className={`h-2 w-2 shrink-0 rounded-full ${r.status === "running" ? "dot-pulse" : ""}`}
                                    style={{ backgroundColor: colors.dot }}
                                  />
                                  <span className="truncate font-medium text-[var(--text-primary)]">{name}</span>
                                  {r.blind_phase === "supplement" && (
                                    <span className="shrink-0 rounded bg-[var(--status-warn-bg)] px-1 text-[9.5px] text-[var(--status-warn)]">
                                      {t.taskTreeBlindSupplement}
                                    </span>
                                  )}
                                </span>
                                <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                                  {statusLabel(r.status, t)}
                                  {durSec ? ` · ${durSec}` : ""}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  );
                }

                if (node.kind === "merge") {
                  const sender = agentDisplayName(node.message.sender_id, allAgents);
                  const mergeLane = laneLayout.agentLanes.get(node.message.sender_id) ?? 1;
                  const mergeColor =
                    node.message.sender_kind === "agent"
                      ? agentColors(node.message.sender_id).dot
                      : "var(--accent-primary)";
                  const previewLine = node.message.content_md
                    .replace(/^>[^\n]*\n?/, "")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 64);
                  return (
                    <div key={node.id} className="flex items-stretch gap-1">
                      {renderRailCell(mergeColor, mergeLane, "merge-in")}
                      <button
                        type="button"
                        data-tree-node={node.id}
                        onClick={() => {
                          if (onJumpEvidence) onJumpEvidence("main", node.message.id);
                          else onSelectRoom("main");
                        }}
                        className="min-w-0 flex-1 cursor-pointer rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-2 text-left transition hover:border-[var(--accent-primary)]"
                      >
                        <div className="flex items-center justify-between gap-1.5 text-[11.5px]">
                          <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-primary)]">
                            <GitMerge className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                            <span>{t.taskTreeMergeNode}</span>
                          </span>
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            {sender} · #{node.message.id}
                          </span>
                        </div>
                        {previewLine && (
                          <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                            {previewLine}
                          </div>
                        )}
                      </button>
                    </div>
                  );
                }

                if (node.kind === "run") {
                  const colors = agentColors(node.run.agent_id);
                  const name = agentDisplayName(node.run.agent_id, allAgents);
                  const durSec =
                    node.run.ended_at && node.run.started_at
                      ? `${((node.run.ended_at - node.run.started_at) / 1000).toFixed(1)}s`
                      : null;
                  const isSolo = node.lane === "solo";
                  const soloLane = isSolo ? (laneLayout.agentLanes.get(node.run.agent_id) ?? 1) : undefined;
                  return (
                    <div key={node.id} className="flex items-stretch gap-1">
                      {renderRailCell(colors.dot, soloLane, isSolo ? "branch-out" : undefined, node.run.status === "running")}
                      <button
                        type="button"
                        data-tree-node={node.id}
                        onClick={() => onSelectRoom(node.run.room)}
                        className="min-w-0 flex-1 cursor-pointer rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-2 text-left transition hover:border-[var(--border-strong)]"
                      >
                        <div className="flex items-center justify-between gap-1.5 text-[11.5px]">
                          <span className="truncate font-semibold text-[var(--text-primary)]">{name}</span>
                          <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                            {isSolo ? t.taskTreeSoloLane : t.taskTreeMainLane}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                          <span>{statusLabel(node.run.status, t)}</span>
                          {durSec && <span>· {durSec}</span>}
                          {(node.run.actual_model_id || node.run.model_slug) && (
                            <span className="truncate">· {node.run.actual_model_id || node.run.model_slug}</span>
                          )}
                        </div>
                      </button>
                    </div>
                  );
                }

                if (node.kind === "snapshot") {
                  return (
                    <div key={node.id} className="flex items-stretch gap-1">
                      {renderRailCell("var(--accent-primary)")}
                      <button
                        type="button"
                        data-tree-node={node.id}
                        onClick={() => onOpenDiff(node.snapshot.run_id)}
                        className="min-w-0 flex-1 cursor-pointer rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-2 text-left transition hover:border-[var(--accent-primary)]"
                      >
                        <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                          <FileDiff className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                          <span>{t.taskTreeSnapshotNode}</span>
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                          {node.snapshot.diff_summary || node.snapshot.run_id.slice(0, 8)}
                        </div>
                      </button>
                    </div>
                  );
                }

                return (
                  <div key={node.id} className="flex items-stretch gap-1">
                    {renderRailCell("var(--status-ok)")}
                    <button
                      type="button"
                      data-tree-node={node.id}
                      onClick={() => onOpenReview(node.review)}
                      className="min-w-0 flex-1 cursor-pointer rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-2 text-left transition hover:border-[var(--status-ok)]"
                    >
                      <div className="flex items-center justify-between gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
                        <span className="inline-flex items-center gap-1">
                          <ShieldCheck className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                          <span>{t.taskTreeReviewNode}</span>
                        </span>
                        <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                          {node.review.verdict}
                        </span>
                      </div>
                      {node.review.verdict_summary && (
                        <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                          {node.review.verdict_summary}
                        </div>
                      )}
                    </button>
                  </div>
                );
              })}
              {work.fork_source_work_id && (
                <div className="flex items-stretch gap-1">
                  <svg
                    aria-hidden="true"
                    viewBox={`0 0 ${laneLayout.railWidth} 40`}
                    className="h-auto shrink-0 self-stretch"
                    style={{ width: laneLayout.railWidth, minHeight: 38 }}
                    preserveAspectRatio="none"
                  >
                    <line
                      x1={laneLayout.laneX(0)}
                      y1={0}
                      x2={laneLayout.laneX(0)}
                      y2={20}
                      stroke="var(--border-strong)"
                      strokeWidth="1.75"
                    />
                    <circle
                      cx={laneLayout.laneX(0)}
                      cy={20}
                      r="4"
                      fill="var(--bg-panel)"
                      stroke="var(--border-strong)"
                      strokeWidth="2"
                    />
                  </svg>
                  <button
                    key="fork-origin"
                    type="button"
                    data-tree-node="fork-origin"
                    disabled={!forkSourceWork || !onJumpWorkMessage || work.fork_source_msg_id == null}
                    onClick={() => {
                      if (forkSourceWork && onJumpWorkMessage && work.fork_source_msg_id != null) {
                        onJumpWorkMessage(
                          forkSourceWork.id,
                          (work.fork_source_room ?? "main") as RoomId,
                          work.fork_source_msg_id,
                        );
                      }
                    }}
                    className="min-w-0 flex-1 cursor-pointer rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-sidebar)] px-2.5 py-2 text-left text-[11.5px] transition hover:border-[var(--accent-primary)] disabled:cursor-default disabled:opacity-70"
                  >
                    <div className="flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
                      <CornerUpLeft className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate">
                        {t.taskTreeForkOriginPrefix}
                        {forkSourceWork ? forkSourceWork.title : t.taskTreeForkOriginDeleted}
                        {work.fork_source_msg_id != null ? ` #${work.fork_source_msg_id}` : ""}
                      </span>
                    </div>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Read-Only Workspace File Browser */}
      {activeTab === "files" && (
        <div className="flex min-h-0 flex-1 flex-col p-3">
          {!work.root_path ? (
            <div className="rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-card)] p-4 text-center text-[12px] text-[var(--text-muted)]">
              {t.filesTabUnbound}
            </div>
          ) : selectedFile ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    previewSeqRef.current += 1;
                    setSelectedFile(null);
                    setPreview(null);
                    setPreviewLoading(false);
                    setFilesError(null);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>{t.filesPreviewBack}</span>
                </button>
                <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">{selectedFile}</span>
              </div>
              {filesError && (
                <div className="rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-2.5 py-2 text-[11.5px] text-[var(--status-err)]">
                  {filesError}
                </div>
              )}
              {previewLoading ? (
                <div className="py-6 text-center text-[12px] text-[var(--text-muted)]">{t.checking}</div>
              ) : preview?.binary ? (
                <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3 text-[12px] text-[var(--text-muted)]">
                  {t.filesBinaryNotice}
                </div>
              ) : preview ? (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)]">
                  {preview.truncated && (
                    <div className="border-b border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] px-2.5 py-1 text-[11px] text-[var(--status-warn)]">
                      {t.filesTruncatedNotice}
                    </div>
                  )}
                  <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                    {preview.content}
                  </pre>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  placeholder={t.filesFilterPlaceholder}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] py-1.5 pl-8 pr-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
              {filesError && (
                <div className="rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-2.5 py-2 text-[11.5px] text-[var(--status-err)]">
                  {filesError}
                </div>
              )}
              {filesLoading ? (
                <div className="py-6 text-center text-[12px] text-[var(--text-muted)]">{t.checking}</div>
              ) : (
                <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
                  {filteredFiles.map((filePath) => (
                    <button
                      key={filePath}
                      type="button"
                      onClick={() => void openFilePreview(filePath)}
                      className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-left font-mono text-[11.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate">{filePath}</span>
                    </button>
                  ))}
                  {snapshots.length > 0 && (
                    <div className="mt-3 border-t border-[var(--border-hairline)] pt-2">
                      <div className="mb-1 flex items-center gap-1 px-1 text-[11px] font-medium text-[var(--text-muted)]">
                        <CheckCircle2 className="h-3 w-3 text-[var(--status-ok)]" />
                        <span>{t.snapshotsBtn} ({snapshots.length})</span>
                      </div>
                      {snapshots.slice(0, 6).map((snap) => (
                        <button
                          key={snap.run_id}
                          type="button"
                          onClick={() => onOpenDiff(snap.run_id)}
                          className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <FileDiff className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                          <span className="truncate">{snap.diff_summary || snap.run_id.slice(0, 8)}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
