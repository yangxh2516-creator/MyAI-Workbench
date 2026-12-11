import { useState } from "react";
import { Check, PanelRightClose, Pencil, Pin, Plus, RotateCcw, Sparkles, Trash2, X } from "lucide-react";
import type { BlackboardItem, DefaultBoardRule, Work } from "@myai/shared/contracts";
import { useLang, useT } from "../lib/i18n.tsx";
import type { AgentHealth, AgentId, AgentInfo, RoomId } from "../lib/api.ts";
import { agentDisplayName, isAgentBlockedByFiles } from "../lib/agentTheme.ts";

interface BlackboardProps {
  width?: number;
  embedded?: boolean;
  work: Work;
  items: readonly BlackboardItem[];
  agents: readonly AgentInfo[];
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  drafting: boolean;
  onAdd: (column: BlackboardItem["column_kind"], content: string) => Promise<void>;
  onUpdate: (itemId: string, content: string) => Promise<void>;
  onDelete: (itemId: string) => Promise<void>;
  onReview: (itemId: string, decision: "confirm" | "reject") => Promise<void>;
  onReconsider?: (itemId: string) => Promise<void>;
  onJumpEvidence?: (room: RoomId, msgId: number) => void;
  onDraft: (agentId: AgentId) => Promise<void>;
  defaultBoardRules?: readonly DefaultBoardRule[];
  onToggleDefaultRule?: (column: BlackboardItem["column_kind"], content: string) => Promise<void>;
  onSaveAsSkill?: (draft: { name: string; description: string; content_md: string }) => void;
  onClose?: () => void;
}

export function Blackboard({
  width = 304,
  embedded = false,
  work,
  items,
  agents,
  healthMap,
  drafting,
  onAdd,
  onUpdate,
  onDelete,
  onReview,
  onReconsider,
  onJumpEvidence,
  onDraft,
  defaultBoardRules = [],
  onToggleDefaultRule,
  onSaveAsSkill,
  onClose,
}: BlackboardProps) {
  const t = useT();
  const lang = useLang();
  const COLUMNS: Array<{ key: BlackboardItem["column_kind"]; label: string; sample: string }> = [
    { key: "goal_redline", label: t.goalRedline, sample: t.boardSampleGoal },
    { key: "role_division", label: t.roleDivision, sample: t.boardSampleRole },
    { key: "lessons_learned", label: t.lessonsLearned, sample: t.boardSampleLesson },
  ];
  const [addingColumn, setAddingColumn] = useState<BlackboardItem["column_kind"] | null>(null);
  const [newContent, setNewContent] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState("");
  const [draftMenuOpen, setDraftMenuOpen] = useState(false);

  const activeItems = items.filter((item) => item.status === "active");
  const proposedItems = items.filter((item) => item.status === "proposed");
  const reconsiderItems = items.filter((item) => item.status === "reconsider");

  const formatShortTime = (ts?: number | null) =>
    ts ? new Date(ts).toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";

  const renderEvidenceLink = (item: BlackboardItem) => {
    if (item.evidence_msg_id == null) return null;
    const label =
      (item.evidence_kind === "self" ? t.evidenceSelfPrefix : t.evidencePrefix) + item.evidence_msg_id;
    const targetRoom: RoomId = item.evidence_room ?? "main";
    if (!onJumpEvidence) return <span>{label}</span>;
    return (
      <button
        type="button"
        onClick={() => onJumpEvidence(targetRoom, item.evidence_msg_id!)}
        className="cursor-pointer underline decoration-dotted underline-offset-2 hover:text-[var(--accent-primary)]"
      >
        {label}
      </button>
    );
  };

  const handleAdd = async (column: BlackboardItem["column_kind"]) => {
    if (!newContent.trim()) return;
    await onAdd(column, newContent.trim());
    setNewContent("");
    setAddingColumn(null);
  };

  const handleSaveEdit = async (itemId: string) => {
    if (!editContent.trim()) return;
    await onUpdate(itemId, editContent.trim());
    setEditingId(null);
    setEditContent("");
  };

  const content = (
    <>
      {/* Header (Apple Cool Frosted Band) */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4 py-2.5 text-[var(--text-primary)]">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-primary)]" />
            <span className="truncate">{t.blackboard}</span>
            <span className="font-mono text-[11px] font-normal text-[var(--text-muted)]">
              {activeItems.length}/8
            </span>
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">{t.boardLimitHint}</div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {/* Single-AI Draft Trigger */}
          <div className="relative">
            <button
              type="button"
              disabled={drafting || agents.length === 0}
              onClick={() => setDraftMenuOpen((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{drafting ? t.draftingBoard : t.draftBoard}</span>
            </button>
            {draftMenuOpen && (
              <div className="furrow-card absolute right-0 z-20 mt-1 w-44 rounded-xl bg-[var(--bg-card)] py-1 text-[var(--text-primary)]">
                {agents.map((agent) => {
                  const blocked = isAgentBlockedByFiles(agent.agent_id, work.root_path, healthMap);
                  return (
                    <button
                      key={agent.agent_id}
                      type="button"
                      disabled={blocked}
                      title={blocked ? t.filesUnreachableBlock : undefined}
                      onClick={() => {
                        setDraftMenuOpen(false);
                        void onDraft(agent.agent_id);
                      }}
                      className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <span>{agent.label}</span>
                      {blocked && (
                        <span className="rounded bg-[var(--status-err-bg)] px-1 text-[10px] text-[var(--status-err)]">
                          {t.filesUnreachable}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title={t.collapseBoardBtn}
              aria-label={t.collapseBoardBtn}
              className="cursor-pointer rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <PanelRightClose className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Board Sections */}
      <div className="flex-1 space-y-4 overflow-y-auto p-3.5">
        {/* Pending Proposals */}
        {proposedItems.length > 0 && (
          <section className="rounded-xl border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] p-3">
            <div className="mb-2 flex items-center justify-between text-[12px] font-semibold text-[var(--status-warn)]">
              <span>
                {t.pendingProposals} ({proposedItems.length})
              </span>
            </div>
            <div className="space-y-2">
              {proposedItems.map((item) => {
                const colLabel = COLUMNS.find((c) => c.key === item.column_kind)?.label ?? item.column_kind;
                return (
                  <div
                    key={item.id} id={"board-item-"+item.id} tabIndex={-1}
                    className="rounded-lg border border-[var(--status-warn-border)] bg-[var(--bg-card)] p-2.5 shadow-[0_1px_2px_rgba(16,24,40,0.03)]"
                  >
                    <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                      <span>{colLabel}</span>
                      <span className="flex items-center gap-1.5 truncate">
                        <span>{agentDisplayName(item.source_sender_id, agents)}</span>
                        {item.evidence_msg_id != null && (
                          <>
                            <span>·</span>
                            {renderEvidenceLink(item)}
                          </>
                        )}
                      </span>
                    </div>
                    <p className="text-[12.5px] leading-snug text-[var(--text-primary)]">
                      {item.content}
                    </p>
                    {item.column_kind === "lessons_learned" && item.evidence_kind !== "cited" && (
                      <div className="mt-1 text-[10.5px] text-[var(--status-warn)]">
                        {t.evidenceNeedsExternal}
                      </div>
                    )}
                    <div className="mt-2 flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => void onReview(item.id, "reject")}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                      >
                        <X className="h-3 w-3" />
                        {t.reject}
                      </button>
                      <button
                        type="button"
                        onClick={() => void onReview(item.id, "confirm")}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-[var(--text-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--on-primary)] hover:opacity-90"
                      >
                        <Check className="h-3 w-3" />
                        {t.confirm}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Reconsidering Rules (pulled out of active board for re-evaluation) */}
        {reconsiderItems.length > 0 && (
          <section className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-subtle)] p-3">
            <div className="mb-2 flex items-center justify-between text-[12px] font-semibold text-[var(--text-secondary)]">
              <span>
                {t.reconsideringRules} ({reconsiderItems.length})
              </span>
            </div>
            <div className="space-y-2">
              {reconsiderItems.map((item) => {
                const colLabel = COLUMNS.find((c) => c.key === item.column_kind)?.label ?? item.column_kind;
                return (
                  <div
                    key={item.id}
                    id={"board-item-" + item.id}
                    tabIndex={-1}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] p-2.5"
                  >
                    <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                      <span>
                        R{item.short_no} · {colLabel}
                      </span>
                      <span className="flex items-center gap-1.5 truncate">
                        <span>{agentDisplayName(item.source_sender_id, agents)}</span>
                        {item.evidence_msg_id != null && (
                          <>
                            <span>·</span>
                            {renderEvidenceLink(item)}
                          </>
                        )}
                      </span>
                    </div>
                    <p className="text-[12.5px] leading-snug text-[var(--text-primary)]">
                      {item.content}
                    </p>
                    {item.decided_at != null && (
                      <div className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                        {t.decidedAtPrefix}
                        {formatShortTime(item.decided_at)}
                      </div>
                    )}
                    <div className="mt-2 flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => void onReview(item.id, "reject")}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                      >
                        <X className="h-3 w-3" />
                        {t.archive}
                      </button>
                      <button
                        type="button"
                        onClick={() => void onReview(item.id, "confirm")}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-[var(--text-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--on-primary)] hover:opacity-90"
                      >
                        <Check className="h-3 w-3" />
                        {t.restoreRule}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Three Active Columns */}
        {COLUMNS.map(({ key, label, sample }) => {
          const colItems = activeItems.filter((i) => i.column_kind === key);
          return (
            <section
              key={key}
              className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3"
            >
              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-[12.5px] font-semibold text-[var(--text-primary)]">{label}</h2>
                <button
                  type="button"
                  onClick={() => {
                    setAddingColumn(addingColumn === key ? null : key);
                    setNewContent("");
                  }}
                  title={t.addRule}
                  className="inline-flex cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Plus className="h-3 w-3" />
                  <span>{t.addRule}</span>
                </button>
              </div>

              {colItems.length === 0 && addingColumn !== key && (
                <div className="space-y-1.5 py-1">
                  <div className="text-[11.5px] text-[var(--text-muted)]">{t.boardEmpty}</div>
                  <button
                    type="button"
                    data-board-sample={key}
                    onClick={() => void onAdd(key, sample)}
                    className="block w-full cursor-pointer rounded-lg border border-dashed border-[var(--border-strong)] bg-[var(--bg-sidebar)]/70 px-2.5 py-1.5 text-left text-[11.5px] text-[var(--text-secondary)] transition hover:border-[var(--accent-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-primary)]"
                  >
                    <span className="font-medium text-[var(--text-muted)]">{t.boardUseSamplePrefix}</span>
                    <span>{sample}</span>
                  </button>
                </div>
              )}

              <div className="space-y-1.5">
                {colItems.map((item) => {
                  const isEditing = editingId === item.id;
                  return (
                    <div
                      key={item.id}
                      className="group rounded-lg border border-transparent bg-[var(--bg-sidebar)] px-2.5 py-2 transition hover:border-[var(--border-hairline)] hover:bg-[var(--bg-hover)]"
                    >
                      {isEditing ? (
                        <div className="space-y-1.5">
                          <textarea
                            rows={4}
                            maxLength={120}
                            value={editContent}
                            onChange={(e) => setEditContent(e.target.value)}
                            className="min-h-[96px] w-full resize-y rounded border border-[var(--accent-primary)] bg-[var(--bg-card)] p-2 text-[12.5px] leading-relaxed outline-none"
                          />
                          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                            <span>{[...editContent].length}/120</span>
                            <div className="flex gap-1">
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                className="cursor-pointer rounded px-2 py-0.5 hover:bg-[var(--bg-subtle)]"
                              >
                                {t.cancel}
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleSaveEdit(item.id)}
                                className="cursor-pointer rounded bg-[var(--text-primary)] px-2 py-0.5 text-[var(--on-primary)]"
                              >
                                {t.save}
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 text-[12.5px] leading-snug text-[var(--text-primary)]">
                            <span className="mr-1.5 inline-block rounded bg-[var(--bg-card)] px-1 py-0.2 font-mono text-[10.5px] font-semibold text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                              R{item.short_no}
                            </span>
                            <span className="break-words">{item.content}</span>
                            {(item.evidence_msg_id != null || item.decided_at != null) && (
                              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                                {item.evidence_msg_id != null && renderEvidenceLink(item)}
                                {item.evidence_msg_id != null && item.decided_at != null && <span>·</span>}
                                {item.decided_at != null && (
                                  <span>
                                    {t.decidedAtPrefix}
                                    {formatShortTime(item.decided_at)}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-0.5">
                            {onToggleDefaultRule && (() => {
                              const isDefault = defaultBoardRules.some(
                                (r) => r.column_kind === item.column_kind && r.content.trim() === item.content.trim(),
                              );
                              return (
                                <button
                                  type="button"
                                  title={
                                    isDefault
                                      ? lang === "en"
                                        ? "Default for new works (click to remove)"
                                        : "已设为新工作默认规则（点击取消）"
                                      : lang === "en"
                                        ? "Set as default rule for new works"
                                        : "设为新工作默认规则"
                                  }
                                  aria-label={isDefault ? "取消默认规则" : "设为默认规则"}
                                  onClick={() => void onToggleDefaultRule(item.column_kind, item.content)}
                                  className={`cursor-pointer rounded p-1 transition ${
                                    isDefault
                                      ? "inline-flex text-[var(--accent-primary)] hover:bg-[var(--accent-soft)]"
                                      : "hidden text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] group-hover:inline-flex"
                                  }`}
                                >
                                  <Pin className="h-3 w-3" />
                                </button>
                              );
                            })()}
                            <div className="hidden items-center gap-0.5 group-hover:flex">
                              {onSaveAsSkill && (
                                <button
                                  type="button"
                                  title={lang === "en" ? "Save as reusable Skill" : "一键提炼存为 Skill"}
                                  aria-label={lang === "en" ? "Save as Skill" : "存为 Skill"}
                                  onClick={() =>
                                    onSaveAsSkill({
                                      name: `${work.title.slice(0, 24)} · R${item.short_no}`,
                                      description: item.content.replace(/\s+/g, " ").trim().slice(0, 80),
                                      content_md: item.content.trim(),
                                    })
                                  }
                                  className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-primary)]"
                                >
                                  <Sparkles className="h-3 w-3" />
                                </button>
                              )}
                              {onReconsider && (
                                <button
                                  type="button"
                                  title={t.reconsider}
                                  aria-label={t.reconsider}
                                  onClick={() => void onReconsider(item.id)}
                                  className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                </button>
                              )}
                              <button
                                type="button"
                                title={t.edit}
                                onClick={() => {
                                  setEditingId(item.id);
                                  setEditContent(item.content);
                                }}
                                className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                title={t.delete}
                                onClick={() => void onDelete(item.id)}
                                className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--status-err-bg)] hover:text-[var(--status-err)]"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {addingColumn === key && (
                <div className="mt-2 space-y-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-sidebar)] p-2">
                  <textarea
                    rows={4}
                    maxLength={120}
                    autoFocus
                    value={newContent}
                    onChange={(e) => setNewContent(e.target.value)}
                    placeholder={t.rulePlaceholder}
                    className="min-h-[96px] w-full resize-y rounded border border-[var(--border-hairline)] bg-[var(--bg-card)] p-2 text-[12.5px] leading-relaxed outline-none focus:border-[var(--accent-primary)]"
                  />
                  <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span>{[...newContent].length}/120</span>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => setAddingColumn(null)}
                        className="cursor-pointer rounded px-2 py-0.5 hover:bg-[var(--bg-subtle)]"
                      >
                        {t.cancel}
                      </button>
                      <button
                        type="button"
                        disabled={!newContent.trim()}
                        onClick={() => void handleAdd(key)}
                        className="cursor-pointer rounded bg-[var(--text-primary)] px-2.5 py-0.5 font-medium text-[var(--on-primary)] disabled:opacity-40"
                      >
                        {t.save}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </>
  );

  if (embedded) {
    return <div className="flex min-h-0 flex-1 flex-col">{content}</div>;
  }

  return (
    <aside
      style={{ width }}
      className="furrow-grid-paper flex h-full shrink-0 flex-col border-l border-[var(--border-hairline)]"
    >
      {content}
    </aside>
  );
}
