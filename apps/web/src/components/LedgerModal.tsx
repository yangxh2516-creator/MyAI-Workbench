import { downloadFile } from "../lib/download.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Download, FileText, ShieldCheck, X } from "lucide-react";
import { useLang, useT } from "../lib/i18n.tsx";
import { statusLabel } from "../lib/runLabels.ts";
import { api, type Ledger } from "../lib/api.ts";

interface LedgerModalProps {
  workId: string;
  onClose: () => void;
}

export function LedgerModal({ workId, onClose }: LedgerModalProps) {
  const t = useT();
  const lang = useLang();
  const intentLabels = { normal: t.normal, redline: t.redline, proposal: t.proposal,
    red_team: t.redTeam, decision: t.decision, quote: t.quote, pushback: t.pushback, handoff: t.handoffBadge };
  const revisionLabels = {
    "新增": t.ledgerRuleAdded,
    "修改": t.ledgerRuleEdited,
    "归档": t.archive,
    "复议": t.ledgerRuleReconsidered,
    "恢复": t.ledgerRuleRestored,
  };
  const roomLabel = (room: string) => room === "main" ? t.mainRoom : room + t.soloSuffix;
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const activeExport = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => activeExport.current?.abort(), [workId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setExporting(false);
    setErrorText(null);
    setLedger(null);
    void api
      .getLedgerJson(workId)
      .then((data) => {
        if (!cancelled) setLedger(data);
      })
      .catch((err) => {
        if (!cancelled) setErrorText(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workId]);

  const exportLedger = async (format: "json" | "md") => {
    if (!ledger || ledger.work.id !== workId) return;
    const controller = new AbortController();
    activeExport.current = controller;
    setExporting(true);
    setErrorText(null);
    try {
      const content = format === "md" ? await api.getLedgerMarkdown(workId, controller.signal) : JSON.stringify(ledger, null, 2);
      if (controller.signal.aborted) return;
      const mime = format === "md" ? "text/markdown" : "application/json";
      downloadFile(`myai-ledger-${workId}.${format}`, content, mime + ";charset=utf-8");
    } catch (err) {
      if (!controller.signal.aborted) setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeExport.current === controller) {
        activeExport.current = null;
        if (!controller.signal.aborted) setExporting(false);
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/25 p-5 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="furrow-card flex h-[82vh] w-full max-w-[820px] flex-col overflow-hidden rounded-xl bg-[var(--bg-card)] shadow-[0_20px_50px_rgba(23,22,20,0.24)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header (Fieldbook Dark Ink Band) */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ink-border)] bg-[var(--ink-header)] px-5 py-4 text-white">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-4 w-4 text-[var(--accent-primary)]" />
            <div>
              <h2 className="text-[15px] font-semibold text-white">
                {t.ledgerModalTitle}
              </h2>
              {ledger && (
                <div className="font-mono text-[11.5px] text-white/65">
                  {ledger.work.title} · {t.ledgerTimelineCountPrefix}
                  {ledger.timeline.length}
                  {t.ledgerTimelineCountSuffix}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!ledger || exporting}
              onClick={() => void exportLedger("json")}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-white/25 bg-white/10 px-2.5 py-1.5 text-[12px] font-medium text-white hover:bg-white/20 disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5" />
              <span>{t.ledgerExportJson}</span>
            </button>
            <button
              type="button"
              disabled={!ledger || exporting}
              onClick={() => void exportLedger("md")}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1.5 text-[12px] font-semibold text-[var(--on-primary)] hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
            >
              <FileText className="h-3.5 w-3.5" />
              <span>{t.ledgerExportMd}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              title={t.close}
              className="cursor-pointer rounded-md p-1 text-white/70 hover:bg-white/15 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="furrow-grid-paper flex-1 space-y-2.5 overflow-y-auto px-5 py-4">
          {errorText && (
            <div className="rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-2 text-[12px] text-[var(--status-err)]">
              {errorText}
            </div>
          )}

          {loading ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--text-muted)]">
              {t.checking}
            </div>
          ) : !ledger || ledger.timeline.length === 0 ? (
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-6 text-center text-[12.5px] text-[var(--text-muted)]">
              {t.ledgerEmpty}
            </div>
          ) : (
            ledger.timeline.map((entry, idx) => {
              const timeStr =
                entry.at === null ? t.ledgerUnknownTime : new Date(entry.at).toLocaleString(lang);
              if (entry.type === "run") {
                const r = entry.run;
                return (
                  <div
                    key={`run-${r.run_id}-${idx}`}
                    className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3 text-[12px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent-primary)]">
                          {t.ledgerTypeRun}
                        </span>
                        <span className="font-semibold text-[var(--text-primary)]">{r.agent_id}</span>
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          {t.ledgerRoomLabel}：{roomLabel(r.room)} · {t.ledgerAccessLabel}：{r.access_mode === "write" ? t.accessWrite : t.accessRead} · {t.ledgerStatusLabel}：{statusLabel(r.status, t)}
                        </span>
                      </div>
                      <span className="text-[11px] text-[var(--text-muted)]">{timeStr}</span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
                      <span>
                        {t.ledgerRequestedModelLabel}: {r.requested_model ?? "—"}
                      </span>
                      <span>
                        {t.ledgerActualModelLabel}: {r.actual_model_id ?? t.ledgerModelUnreported}
                      </span>
                      <span>
                        {t.ledgerMsgRangeLabel}: {r.input_msg_range ?? "—"}
                      </span>
                      <span title={r.prompt_sha256 ?? undefined}>
                        {t.ledgerPromptHashLabel}: {r.prompt_sha256 ? r.prompt_sha256.slice(0, 12) : "—"}
                      </span>
                    </div>
                  </div>
                );
              }
              if (entry.type === "board") {
                const rev = entry.revision;
                return (
                  <div
                    key={`board-${rev.version}-${rev.id}-${idx}`}
                    className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3 text-[12px]"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <span className="rounded bg-[var(--bg-card)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                          {t.ledgerTypeBoard} {t.boardVersionPrefix}{rev.version}
                        </span>
                        <span className="font-mono text-[11px] text-[var(--text-primary)]">
                          R{rev.short_no} · {revisionLabels[rev.kind]}
                        </span>
                      </div>
                      <span className="text-[11px] text-[var(--text-muted)]">{timeStr}</span>
                    </div>
                    {rev.content && (
                      <div className="mt-1 text-[12px] text-[var(--text-secondary)]">{rev.content}</div>
                    )}
                  </div>
                );
              }
              const m = entry.message;
              return (
                <div
                  key={`msg-${m.id}-${idx}`}
                  className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3 text-[12px]"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-[var(--status-ok-bg)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--status-ok)]">
                        {t.ledgerTypeMessage} · {t.ledgerIntentLabel}：{intentLabels[m.intent]}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                        #{m.id} ({m.sender_kind === "human" ? t.humanLabel : m.sender_kind === "system" ? t.systemLabel : m.sender_id} → {roomLabel(m.room)})
                        {m.quoted_msg_id ? ` ← #${m.quoted_msg_id}` : ""}
                      </span>
                    </div>
                    <span className="text-[11px] text-[var(--text-muted)]">{timeStr}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
