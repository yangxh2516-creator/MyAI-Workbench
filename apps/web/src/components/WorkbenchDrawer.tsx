import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  FileCode2,
  FileDiff,
  PanelRightClose,
  Search,
} from "lucide-react";
import type { ApiResponse, BlackboardItem, DefaultBoardRule, Message, Review, Run, Work } from "@myai/shared/contracts";
import { api, type AgentHealth, type AgentId, type AgentInfo, type RoomId, type RunSnapshot } from "../lib/api.ts";
import { ActivityView } from "./ActivityView.tsx";
import type { ActivityNode as TreeNode } from "../lib/activityGraph.ts";
import { useLang, useT } from "../lib/i18n.tsx";
import {ProjectNotes} from "./ProjectNotes.tsx";
import { Blackboard } from "./Blackboard.tsx";

export type DrawerTab = "timeline" | "board" | "tree" | "files";

interface WorkbenchDrawerProps {
  planEpoch?: number;
  roomMessages?: readonly Message[];
  width?: number;
  onTreeColumns?:(count:number)=>void;
  activeTab: DrawerTab;
  onChangeTab: (tab: DrawerTab) => void;
  work: Work;
  items: readonly BlackboardItem[];
  agents: readonly AgentInfo[];
  allAgents: readonly AgentInfo[];
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  runs: readonly Run[];
  runsTotal?: number;
  runsHasMore?: boolean;
  loadingMoreRuns?: boolean;
  onLoadMoreRuns?: () => void;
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
  planActions?:import("./TaskPlanPanel.tsx").PlanActions;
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

const INITIAL_TREE_NODES = 60;
const MORE_TREE_NODES = 100;
export function WorkbenchDrawer({
  width = 304,
  onTreeColumns,
  roomMessages,
  activeTab,
  onChangeTab,
  work,
  items,
  agents,
  allAgents,
  healthMap,
  runs,
  runsTotal,
  runsHasMore = false,
  loadingMoreRuns = false,
  planEpoch,
  onLoadMoreRuns,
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
  onJumpEvidence, planActions,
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
  const en = useLang() === "en";
  const [treeLimit, setTreeLimit] = useState(INITIAL_TREE_NODES);
  useEffect(() => setTreeLimit(INITIAL_TREE_NODES), [work.id]);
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

  const loadedNodes = useMemo<TreeNode[]>(() => {
    const nodes: TreeNode[] = [];
    const blindByGroup = new Map<string, Run[]>();
    const summaryByGroup = new Map<string, BlindGroupItem>();
    for (const g of blindGroups ?? []) summaryByGroup.set(g.id, g);
    for (const run of runs) {
      if (run.work_id!==work.id) continue;
      if (run.blind_group_id) {
        const list = blindByGroup.get(run.blind_group_id) ?? [];
        list.push(run);
        blindByGroup.set(run.blind_group_id, list);
      } else {
        nodes.push({
          id: `run:${run.id}`,
          kind: "run",
          ts: run.started_at,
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
        groupId,
        runs: sortedRuns,
        summary: summaryByGroup.get(groupId),
      });
    }
    for (const msg of mergeMessages ?? []) {
      if (msg.work_id!==work.id) continue;
      nodes.push({
        id: `merge:${msg.id}`,
        kind: "merge",
        ts: msg.created_at,
        message: msg,
      });
    }
    for (const childWork of works ?? []) {
      if (childWork.fork_source_work_id === work.id) {
        nodes.push({
          id: `child-fork:${childWork.id}`,
          kind: "child_fork",
          ts: childWork.created_at,
          childWork,
        });
      }
    }
    for (const snap of snapshots) {
      if (snap.work_id!==work.id) continue;
      nodes.push({
        id: `snap:${snap.run_id}`,
        kind: "snapshot",
        ts: snap.created_at,
        snapshot: snap,
      });
    }
    for (const rev of reviews) {
      if (rev.work_id!==work.id) continue;
      nodes.push({
        id: `rev:${rev.id}`,
        kind: "review",
        ts: rev.updated_at || rev.created_at,
        review: rev,
      });
    }
    return nodes.sort((a, b) => b.ts - a.ts);
  }, [runs, blindGroups, mergeMessages, works, work.id, snapshots, reviews]);

  const filteredFiles = useMemo(() => {
    if (!files) return [];
    const q = fileFilter.trim().toLowerCase();
    return q ? files.filter((f) => f.toLowerCase().includes(q)).slice(0, 200) : files.slice(0, 200);
  }, [files, fileFilter]);

  const pendingProposals = items.filter((i) => i.status === "proposed" || i.status === "reconsider").length;

  return (
    <aside
      style={{ width }}
      className="activity-drawer flex h-full shrink-0 flex-col border-l border-[var(--border-hairline)]"
    >
      <nav className="activity-tabs">
        {([
          ["timeline", t.drawerTabTimeline, Math.max(runsTotal ?? 0, runs.length)],
          ["tree", t.drawerTabTree, undefined],
          ["board", t.drawerTabBoard, pendingProposals],
          ["files", t.drawerTabFiles, undefined],
        ] as const).map(([tab,label,count]) => (
          <button key={tab} type="button" data-drawer-tab={tab} aria-pressed={activeTab===tab}
            title={tab==="timeline" ? (en ? "Who did what and when" : "按时间看谁做了什么、谁接手、谁复核")
              : tab==="tree" ? (en ? "Planned steps, dependencies and approvals" : "看计划里哪些步骤能并行，哪些还在等验收") : label}
            onClick={()=>onChangeTab(tab)}>
            {label}
            {!!count && <small title={tab==="timeline" ? t.totalRunsLabel : label}>{count}</small>}
          </button>
        ))}
        <button type="button" onClick={onClose} aria-label={t.collapseWorkbench} title={t.collapseWorkbench}>
          <PanelRightClose size={16}/>
        </button>
      </nav>

      {/* Tab 1: Blackboard */}
      {activeTab === "board" && (
        <div className="flex min-h-0 flex-1 flex-col">
          {planActions && <ProjectNotes key={work.id+":"+planActions.room} work={work} room={planActions.room}
            messages={roomMessages??[]} agents={allAgents} jump={onJumpEvidence} append={text=>planActions.retry(planActions.room,text)}/>}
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

      {(activeTab === "tree" || activeTab === "timeline") && (
        <ActivityView planActions={planActions} onTreeColumns={onTreeColumns} key={work.id} mode={activeTab} nodes={loadedNodes} work={work} works={works} planEpoch={planEpoch}
          roomMessages={roomMessages} onTimeline={()=>onChangeTab("timeline")} agents={allAgents} onRoom={onSelectRoom} onMessage={onJumpEvidence} onWorkMessage={onJumpWorkMessage}
          onWork={onSelectWork} onDiff={onOpenDiff} onReview={onOpenReview}
          limit={treeLimit} expand={()=>setTreeLimit(prev=>prev+MORE_TREE_NODES)}
          loading={loadingMoreRuns} fetchMore={runsHasMore ? onLoadMoreRuns : undefined}
          fetchText={t.taskTreeFetchMore.replace("{loaded}", String(runs.length)).replace("{total}", String(Math.max(runsTotal ?? 0,runs.length)))}
        />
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
