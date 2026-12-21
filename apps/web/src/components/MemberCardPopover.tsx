import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AtSign, MessageSquare, X } from "lucide-react";
import type { Work } from "@myai/shared/contracts";
import type { AgentInfo, ModelOption, RoomId } from "../lib/api.ts";
import { useLang, useT } from "../lib/i18n.tsx";
import { AgentAvatar } from "./AgentAvatar.tsx";
import { effortLabel, modelEfforts, pinnedModelEffortLabel } from "./RoomEngineSettings.tsx";

export interface MemberCardAnchor {
  agentId: string;
  rect: { left: number; top: number; bottom: number; right: number };
}

export function MemberCardPopover({
  anchor,
  agent,
  work,
  activeRoom,
  running,
  models,
  onUpdateOverride,
  onMention,
  onOpenSolo,
  onClose,
}: {
  anchor: MemberCardAnchor;
  agent: AgentInfo;
  work: Work;
  activeRoom: RoomId;
  running: boolean;
  models: readonly ModelOption[];
  onUpdateOverride: (agentId: string, patch: { defaultModel?: string | null; defaultEffort?: AgentInfo["default_effort"] }) => Promise<void>;
  onMention: (agentId: string) => void;
  onOpenSolo: (agentId: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const en = useLang() === "en";
  const ref = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    const onPointer = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onPointer);
    };
  }, [onClose]);

  const workOverride = work.agent_overrides?.[agent.agent_id];
  const effectiveModel = workOverride?.model ?? agent.default_model;
  const efforts = modelEfforts(agent, models, effectiveModel);
  const inheritedEffort = agent.default_effort && efforts.includes(agent.default_effort) ? agent.default_effort : null;
  const effectiveEffort = workOverride?.effort && efforts.includes(workOverride.effort) ? workOverride.effort : inheritedEffort;
  const pinnedEffort = pinnedModelEffortLabel(agent.agent_id, effectiveModel);

  const policyLabel = work.write_policy === "full_access"
    ? (en ? "Full access" : "完全权限")
    : work.write_policy === "workspace_write"
      ? (en ? "Workspace write" : "工作区写入")
      : (en ? "Read-only" : "只读");

  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const cardWidth = 286;
  const cardHeight = 256;
  const left = Math.max(12, Math.min(vw - cardWidth - 12, anchor.rect.left));
  const top = anchor.rect.bottom + 8 + cardHeight <= vh
    ? anchor.rect.bottom + 8
    : Math.max(12, anchor.rect.top - cardHeight - 8);

  async function save(patch: { defaultModel?: string | null; defaultEffort?: AgentInfo["default_effort"] }) {
    setSaving(true);
    setError("");
    try {
      await onUpdateOverride(agent.agent_id, patch);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={(en ? "Member card · " : "成员卡片 · ") + agent.label}
      data-member-card={agent.agent_id}
      style={{ left, top, width: cardWidth }}
      className="fixed z-50 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-card)] p-3.5 text-[12.5px] text-[var(--text-primary)] shadow-[0_14px_38px_rgba(0,0,0,0.28)]"
    >
      <div className="flex items-start gap-2.5">
        <AgentAvatar id={agent.agent_id} label={agent.label} variant="badge" pulse={running} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <strong className="truncate text-[14px] font-semibold">{agent.label}</strong>
            <span className="rounded-full bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
              @{agent.agent_id}
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
            <span className={running ? "font-medium text-[var(--accent-primary)]" : ""}>
              {running ? (en ? "Working" : "工作中") : (en ? "Idle" : "空闲")}
            </span>
            <span>·</span>
            <span>{policyLabel}</span>
          </div>
        </div>
        <button
          type="button"
          aria-label={t.close}
          onClick={onClose}
          className="rounded-lg p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-3 space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
        <label className="flex items-center justify-between gap-2">
          <span className="shrink-0 text-[11.5px] text-[var(--text-secondary)]">{t.defaultModelLabel}</span>
          <select
            aria-label={en ? "Work model" : "本工作模型"}
            disabled={saving}
            value={workOverride?.model ?? ""}
            onChange={(e) => {
              const model = e.target.value || null;
              const drop = workOverride?.effort && !modelEfforts(agent, models, model ?? agent.default_model).includes(workOverride.effort);
              void save({ defaultModel: model, ...(drop ? { defaultEffort: null } : {}) });
            }}
            className="min-w-0 max-w-[172px] flex-1 truncate rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          >
            <option value="">{agent.default_model ? `${t.modelDefault} (${agent.default_model})` : t.modelDefault}</option>
            {workOverride?.model && !models.some((m) => m.id === workOverride.model) && (
              <option value={workOverride.model}>{workOverride.model}</option>
            )}
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
        </label>

        {(efforts.length > 0 || pinnedEffort) && (
          <label className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-[11.5px] text-[var(--text-secondary)]">{en ? "Effort" : "思考强度"}</span>
            {pinnedEffort ? (
              <span className="text-[11.5px] text-[var(--text-muted)]">{pinnedEffort}</span>
            ) : (
              <select
                aria-label={en ? "Work reasoning effort" : "本工作思考强度"}
                disabled={saving}
                value={workOverride?.effort ?? ""}
                onChange={(e) => {
                  const effort = (e.target.value || null) as AgentInfo["default_effort"];
                  void save({ defaultEffort: effort });
                }}
                className="min-w-0 max-w-[172px] flex-1 truncate rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              >
                <option value="">
                  {effectiveEffort && !workOverride?.effort
                    ? `${t.modelDefault} (${effortLabel(effectiveEffort, t)})`
                    : t.modelDefault}
                </option>
                {efforts.map((lv) => (
                  <option key={lv} value={lv}>{effortLabel(lv, t)}</option>
                ))}
              </select>
            )}
          </label>
        )}

        <p className="text-[11px] text-[var(--text-muted)]">
          {en ? "Applies only to this work" : "设置仅用于当前工作"}
        </p>
        {error && <p role="alert" className="text-[11px] text-[var(--status-error)]">{error}</p>}
      </div>

      <div className="mt-3 flex items-center gap-2 border-t border-[var(--border-hairline)] pt-2.5">
        <button
          type="button"
          onClick={() => { onMention(agent.agent_id); onClose(); }}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
        >
          <AtSign className="h-3.5 w-3.5" />
          {en ? "Mention" : "@提及"}
        </button>
        {activeRoom !== agent.agent_id && (
          <button
            type="button"
            onClick={() => { onOpenSolo(agent.agent_id); onClose(); }}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1.5 text-[12px] font-medium text-white transition hover:opacity-90"
          >
            <MessageSquare className="h-3.5 w-3.5" />
            {en ? "Solo room" : "进入单间"}
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}
