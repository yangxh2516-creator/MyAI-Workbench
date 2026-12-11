import { parseChangedFiles } from "../lib/snapshotFiles.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, FileDiff, Pin, RefreshCw, RotateCcw, X } from "lucide-react";
import { useLang, useT } from "../lib/i18n.tsx";
import { api, SnapshotConflict, type RunSnapshot } from "../lib/api.ts";

interface SnapshotsDrawerProps {
  workId: string;
  workTitle: string;
  initialRunId?: string | null;
  onClose: () => void;
}

type DiffState = { status: "loading" } | { status: "failed"; error: string }
  | { status: "ready"; diff: string; truncated: boolean };

export function SnapshotsDrawer({ workId, workTitle, initialRunId, onClose }: SnapshotsDrawerProps) {
  const t = useT();
  const lang = useLang();
  const [snapshots, setSnapshots] = useState<RunSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [pinningId, setPinningId] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [diffMap, setDiffMap] = useState<Map<string, DiffState>>(() => new Map());
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const listSequence = useRef(0);
  const lifetime = useRef(0);

  const loadList = useCallback(async () => {
    const sequence = ++listSequence.current;
    setLoading(true);
    setListError(null);
    try {
      const list = await api.listSnapshots(workId);
      if (sequence === listSequence.current) setSnapshots(list);
    } catch (err) {
      if (sequence === listSequence.current) setListError(err instanceof Error ? err.message : String(err));
    } finally {
      if (sequence === listSequence.current) setLoading(false);
    }
  }, [workId]);

  useEffect(() => {
    setSnapshots([]);
    setExpandedRunId(null);
    setDiffMap(new Map());
    setRestoringId(null);
    setNotice(null);
    void loadList();
    return () => {
      ++listSequence.current;
      ++lifetime.current;
    };
  }, [loadList]);

  const handleToggleDiff = async (runId: string) => {
    if (expandedRunId === runId) {
      setExpandedRunId(null);
      return;
    }
    setExpandedRunId(runId);
    const existing = diffMap.get(runId);
    if (existing && existing.status !== "failed") return;
    const generation = lifetime.current;
    const update = (entry: DiffState) => {
      if (lifetime.current === generation) setDiffMap(prev => new Map(prev).set(runId, entry));
    };
    update({status: "loading"});
    try {
      update({status: "ready", ...await api.snapshotDiff(workId, runId)});
    } catch (err) {
      update({status: "failed", error: err instanceof Error ? err.message : String(err)});
    }
  };

  const located = useRef<string | null>(null);
  const targetRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!initialRunId || located.current === initialRunId ||
      !snapshots.some(s => s.run_id === initialRunId && s.post_tree_ref !== null && s.pruned_at == null)) return;
    located.current = initialRunId;
    targetRow.current?.scrollIntoView({ block: "center" });
    void handleToggleDiff(initialRunId);
  }, [initialRunId, snapshots, handleToggleDiff]);

  const handleRestore = async (runId: string, undo=false) => {
    if (restoringId || !window.confirm(undo ? t.snapshotUndo : t.snapshotConfirmRestore)) return;
    const generation = lifetime.current;
    setRestoringId(runId);
    setNotice(null);
    try {
      const operation = undo ? api.undoSnapshot : api.restoreSnapshot;
      let hash:string|undefined, backup_ref:string;
      for (;;) {
        try { ({backup_ref} = hash ? await operation(workId,runId,hash) : await operation(workId,runId)); break; }
        catch (error) {
          if (!(error instanceof SnapshotConflict)) throw error;
          if (lifetime.current !== generation || !window.confirm(t.snapshotConfirmConflict+"\n"+error.files.join("\n"))) return;
          hash = error.hash;
        }
      }
      if (lifetime.current !== generation) return;
      setNotice({kind: "ok", text: undo ? t.snapshotUndoDone : t.snapshotRestoredPrefix + backup_ref});
      void loadList();
    } catch (err) {
      if (lifetime.current === generation) setNotice({kind: "err", text: err instanceof Error ? err.message : String(err)});
    } finally {
      if (lifetime.current === generation) setRestoringId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/25 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <aside
        className="furrow-grid-paper flex h-full w-full max-w-[640px] flex-col border-l border-[var(--ink-border)] shadow-[-10px_0_32px_rgba(23,22,20,0.2)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header (Fieldbook Dark Ink Band) */}
        <div className="flex items-center justify-between border-b border-[var(--ink-border)] bg-[var(--ink-header)] px-5 py-4 text-white">
          <div className="flex items-center gap-2.5">
            <FileDiff className="h-4 w-4 text-[var(--accent-primary)]" />
            <div>
              <h2 className="text-[14.5px] font-semibold text-white">
                {t.snapshotsDrawerTitle}
              </h2>
              <div className="font-mono text-[11.5px] text-white/65">{workTitle}</div>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadList()}
              title={t.refresh}
              className="cursor-pointer rounded-md border border-white/20 bg-white/10 p-1.5 text-white/80 hover:bg-white/20 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              title={t.close}
              className="cursor-pointer rounded-md p-1.5 text-white/70 hover:bg-white/15 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {notice && (
            <div
              className={`rounded-lg border px-3 py-2 text-[12px] ${
                notice.kind === "ok"
                  ? "border-[#a7f3d0] bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                  : "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]"
              }`}
            >
              <span className="select-text break-all">{notice.text}</span>
            </div>
          )}

          {listError && <div role="alert" className="break-words text-[12px] text-[var(--status-warn)]">
            {t.snapshotRefreshFailed}：{listError}
          </div>}

          {loading && snapshots.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--text-muted)]">
              {t.checking}
            </div>
          ) : snapshots.length === 0 ? (
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-6 text-center text-[12.5px] text-[var(--text-muted)]">
              {t.snapshotsEmpty}
            </div>
          ) : (
            snapshots.map((snap) => {
              const files = parseChangedFiles(snap.changed_files_json);
              const expanded = expandedRunId === snap.run_id;
              const diffEntry = diffMap.get(snap.run_id);
              const pruned = snap.pruned_at != null;
              const pending = !pruned && snap.post_tree_ref === null;
              return (
                <div
                  key={snap.run_id}
                  ref={snap.run_id === initialRunId ? targetRow : undefined}
                  className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3.5 shadow-[0_1px_2px_rgba(16,24,40,0.03)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-[12px]">
                        <span className="font-mono font-semibold text-[var(--text-primary)]">
                          {snap.run_id.slice(0, 8)}
                        </span>
                        <span className="text-[var(--text-muted)]">
                          {new Date(snap.created_at).toLocaleString(lang)}
                        </span>
                      </div>
                      {snap.diff_summary && (
                        <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-secondary)]">
                          {snap.diff_summary}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {!pruned && !pending && (
                        <button
                          type="button"
                          disabled={pinningId === snap.run_id}
                          title={snap.pinned ? "已钉住（不受 30 份自动清理影响），点击取消" : "钉住此快照，防止被 30 份滚动上限清理"}
                          onClick={async () => {
                            setPinningId(snap.run_id);
                            try {
                              const updated = await api.pinSnapshot(workId, snap.run_id, !snap.pinned);
                              setSnapshots((prev) => prev.map((s) => (s.run_id === updated.run_id ? updated : s)));
                            } catch (err) {
                              setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
                            } finally {
                              setPinningId(null);
                            }
                          }}
                          className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition disabled:opacity-40 ${
                            snap.pinned
                              ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                              : "border-[var(--border-hairline)] bg-[var(--bg-sidebar)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <Pin className="h-3 w-3" />
                          <span>{snap.pinned ? "已钉住" : "钉住"}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={pruned || pending}
                        onClick={() => void handleToggleDiff(snap.run_id)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                      >
                        {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        <span>{expanded ? t.snapshotHideDiff : t.snapshotViewDiff}</span>
                      </button>
                      <button
                        type="button"
                        disabled={pruned || pending || restoringId !== null}
                        onClick={() => void handleRestore(snap.run_id)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--status-warn)] hover:opacity-90 disabled:opacity-40"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>{restoringId === snap.run_id ? t.snapshotRestoring : t.snapshotRestoreBtn}</span>
                      </button>
                    </div>
                  </div>

                  {(pruned || pending) && <div className="mt-2 text-[12px] text-[var(--text-muted)]">{pruned ? t.snapshotPruned : t.snapshotPending}</div>}
                  {snap.backup_ref && <div className="mt-2 select-text break-all font-mono text-[11px]">
                    {t.snapshotBackupLabel}：{snap.backup_ref} <button disabled={pruned || pending || restoringId !== null} onClick={()=>void handleRestore(snap.run_id,true)}>{t.snapshotUndo}</button>
                  </div>}
                  {files.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-1 text-[11px]">
                      <span className="text-[var(--text-muted)]">{t.snapshotChangedFilesPrefix}</span>
                      {files.map((f) => (
                        <span
                          key={f}
                          className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]"
                        >
                          {f}
                        </span>
                      ))}
                    </div>
                  )}

                  {expanded && !pruned && (
                    <div className="mt-3 overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)]">
                      {diffEntry?.status === "ready" && diffEntry.truncated && (
                        <div className="flex items-center gap-1.5 border-b border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] px-3 py-1.5 text-[11px] text-[var(--status-warn)]">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          <span>{t.snapshotDiffTruncated}</span>
                        </div>
                      )}
                      <pre className="max-h-[320px] overflow-auto p-3 font-mono text-[11.5px] leading-relaxed">
                        {diffEntry?.status === "ready" ? (
                          diffEntry.diff ? (
                            diffEntry.diff.split("\n").map((line, i) => (
                              <div
                                key={i}
                                className={
                                  line.startsWith("+") && !line.startsWith("+++")
                                    ? "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                                    : line.startsWith("-") && !line.startsWith("---")
                                      ? "bg-[var(--status-err-bg)] text-[var(--status-err)]"
                                      : line.startsWith("@@")
                                        ? "text-[var(--accent-primary)]"
                                        : "text-[var(--text-primary)]"
                                }
                              >
                                {line}
                              </div>
                            ))
                          ) : (
                            <span className="text-[var(--text-muted)]">{t.snapshotDiffEmpty}</span>
                          )
                        ) : diffEntry?.status === "failed" ? (
                          <span role="alert" className="text-[var(--status-err)]">{t.snapshotDiffFailed}：{diffEntry.error}</span>
                        ) : (
                          <span className="text-[var(--text-muted)]">{t.checking}</span>
                        )}
                      </pre>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
