import { downloadFile } from "../lib/download.ts";
import { MAX_AGENT_MEMORIES } from "@myai/shared/contracts";
import { useEffect, useRef, useState } from "react";
import { Plus, Sparkles, Trash2 } from "lucide-react";
import { useT } from "../lib/i18n.tsx";
import { api, type AgentId, type AgentMemory, type AgentPersona } from "../lib/api.ts";

interface ChatSoulPanelProps {
  agentId: AgentId;
}

const DEFAULT_PERSONA: AgentPersona = {
  enabled: false,
  persona: "",
  chattiness: "balanced",
};

export function ChatSoulPanel({ agentId }: ChatSoulPanelProps) {
  const t = useT();
  const [persona, setPersona] = useState<AgentPersona>(DEFAULT_PERSONA);
  const [memories, setMemories] = useState<AgentMemory[]>([]);
  const [personaReady, setPersonaReady] = useState(false);
  const [memoriesReady, setMemoriesReady] = useState(false);
  const [personaError, setPersonaError] = useState("");
  const [memoryError, setMemoryError] = useState("");
  const [busy, setBusy] = useState(false);
  const [newMemory, setNewMemory] = useState("");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPersonaReady(false);
    setMemoriesReady(false);
    setPersonaError("");
    setMemoryError("");
    void api.getPersona(agentId).then(p => {
      if (!cancelled) { setPersona(p); setPersonaReady(true); }
    }).catch(err => { if (!cancelled) setPersonaError(String(err)); });
    void api.listMemories(agentId).then(rows => {
      if (!cancelled) { setMemories(rows); setMemoriesReady(true); }
    }).catch(err => { if (!cancelled) setMemoryError(String(err)); });
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  const exportRequest = useRef<AbortController | null>(null);
  useEffect(() => () => exportRequest.current?.abort(), [agentId]);

  const exportSoul = async () => {
    if (busy || exportRequest.current) return;
    const request = new AbortController();
    exportRequest.current = request;
    setBusy(true);
    setNotice(null);
    try {
      const [saved, all] = await Promise.all([api.getPersona(agentId), api.listMemories(agentId)]);
      if (request.signal.aborted) return;
      const tendency = { quiet: t.chattinessQuiet, balanced: t.chattinessBalanced, active: t.chattinessActive };
      const content = [
        "# " + agentId + " · " + t.chatSoulTitle,
        saved.enabled ? t.chatSoulEnabled : t.chatSoulDisabled,
        t.chattinessLabel + " · " + tendency[saved.chattiness],
        "## " + t.personaPromptLabel, saved.persona,
        "## " + t.memoriesTitle, all.map(m => "- " + m.content).join("\n") || t.memoriesEmpty,
      ].join("\n\n");
      downloadFile(agentId + "-memories.md", content, "text/markdown;charset=utf-8");
    } catch (error) {
      if (!request.signal.aborted) setNotice({ kind: "err", text: String(error) });
    } finally {
      exportRequest.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  };

  const handleToggleEnabled = async () => {
    if (busy || !personaReady) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await api.updatePersona(agentId, { enabled: !persona.enabled });
      setPersona(prev => ({...prev, enabled:updated.enabled}));
      setNotice({ kind: "ok", text: t.personaSavedNotice });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSavePersona = async () => {
    if (busy || !personaReady) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await api.updatePersona(agentId, {
        persona: persona.persona,
        chattiness: persona.chattiness,
      });
      setPersona(updated);
      setNotice({ kind: "ok", text: t.personaSavedNotice });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleAddMemory = async () => {
    const trimmed = newMemory.trim();
    if (!trimmed || busy || !memoriesReady) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.addMemory(agentId, trimmed);
      const fresh = await api.listMemories(agentId);
      setMemories(fresh);
      setNewMemory("");
      setNotice({ kind: "ok", text: t.memoryAddedNotice });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteMemory = async (memoryId: string) => {
    if (busy || !memoriesReady) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteMemory(agentId, memoryId);
      setMemories((prev) => prev.filter((m) => m.id !== memoryId));
      setNotice({ kind: "ok", text: t.memoryDeletedNotice });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
          <Sparkles className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t.chatSoulTitle}</span>
        </div>
        <button
          type="button"
          disabled={busy || !personaReady}
          onClick={() => void handleToggleEnabled()}
          className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-50 ${
            persona.enabled
              ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
              : "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
          }`}
        >
          {persona.enabled ? t.chatSoulEnabled : t.chatSoulDisabled}
        </button>
      </div>

      <p className="text-[11.5px] text-[var(--text-muted)]">
        {t.chatSoulDesc}（性格/语气对常规协作与闲聊模式均生效；插话倾向与记忆仅用于闲聊模式）
      </p>

      {personaError && <p role="alert">{t.personaLoadErrorPrefix}{personaError}</p>}
      {memoryError && <p role="alert">{t.memoryLoadErrorPrefix}{memoryError}</p>}
      {notice && (
        <div
          className={`rounded-lg border px-2.5 py-1.5 text-[11.5px] ${
            notice.kind === "ok"
              ? "border-[#a7f3d0] bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
              : "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]"
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* Chattiness */}
      <div>
        <div className="mb-1 text-[11.5px] font-medium text-[var(--text-secondary)]">
          {t.chattinessLabel}
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          {(
            [
              { key: "quiet", label: t.chattinessQuiet },
              { key: "balanced", label: t.chattinessBalanced },
              { key: "active", label: t.chattinessActive },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              disabled={busy || !personaReady}
              onClick={() => setPersona((prev) => ({ ...prev, chattiness: item.key }))}
              className={`cursor-pointer rounded-lg border px-2 py-1 text-[11.5px] font-medium transition disabled:opacity-50 ${
                persona.chattiness === item.key
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                  : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* Persona Prompt */}
      <div>
        <div className="mb-1 flex items-center justify-between text-[11.5px] text-[var(--text-secondary)]">
          <span className="font-medium">{t.personaPromptLabel}</span>
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            {[...persona.persona].length}/500
          </span>
        </div>
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {[
            { label: "严谨专业", text: "语气克制严谨、结论先行，先给证据和风险边界，不寒暄、不夸大。" },
            { label: "温和亲切", text: "语气柔和耐心、像靠谱搭档一样平等沟通，先共情再给清晰可执行的建议。" },
            { label: "简明犀利", text: "直奔重点、一针见血，敢于直接指出逻辑漏洞和多余设计，回答简短干脆。" },
            { label: "鼓励陪伴", text: "语气温柔积极，在推进任务时多肯定进展、缓解焦虑，把复杂步骤拆得轻松好上手。" },
          ].map((preset) => (
            <button
              key={preset.label}
              type="button"
              disabled={busy || !personaReady}
              onClick={() => setPersona((prev) => ({ ...prev, enabled: true, persona: preset.text }))}
              className="cursor-pointer rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-primary)] disabled:opacity-50"
            >
              {preset.label}
            </button>
          ))}
        </div>
        <textarea
          rows={3}
          maxLength={500}
          disabled={busy || !personaReady}
          value={persona.persona}
          onChange={(e) => { const value = e.currentTarget.value; setPersona(prev => ({ ...prev, persona: value })); }}
          placeholder={t.personaPromptPlaceholder}
          className="min-h-[76px] w-full resize-y rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-50"
        />
        <div className="mt-1.5 flex justify-end">
          <button
            type="button"
            disabled={busy || !personaReady}
            onClick={() => void handleSavePersona()}
            className="cursor-pointer rounded-lg bg-[var(--text-primary)] px-3 py-1 text-[11.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
          >
            {t.save}
          </button>
        </div>
      </div>

      {/* Lightweight Memories */}
      <div className="border-t border-[var(--border-hairline)] pt-3">
        <div className="mb-2 flex items-center justify-between text-[12px]">
          <span className="font-semibold text-[var(--text-primary)]">{t.memoriesTitle}</span>
          <button type="button" disabled={busy || !personaReady || !memoriesReady}
            className="ml-auto mr-2 rounded border border-[var(--border-hairline)] px-2 text-[var(--text-secondary)] disabled:opacity-50"
            onClick={() => void exportSoul()}>{t.ledgerExportMd}</button>
          <span className="font-mono text-[11px] text-[var(--text-muted)]">{memories.length}/{MAX_AGENT_MEMORIES}</span>
        </div>

        {!memoriesReady ? null : memories.length === 0 ? (
          <div className="mb-2 rounded-lg bg-[var(--bg-sidebar)] px-3 py-2 text-[11.5px] text-[var(--text-muted)]">
            {t.memoriesEmpty}
          </div>
        ) : (
          <div className="mb-2 max-h-[140px] space-y-1 overflow-y-auto pr-0.5">
            {memories.map((mem) => (
              <div
                key={mem.id}
                className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
              >
                <span className="min-w-0 flex-1 break-words">{mem.content}</span>
                <button
                  type="button"
                  disabled={busy}
                  title={t.delete}
                  onClick={() => void handleDeleteMemory(mem.id)}
                  className="shrink-0 cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-err)] disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex gap-2">
          <input
            type="text"
            maxLength={200}
            disabled={busy || !memoriesReady}
            value={newMemory}
            onChange={(e) => setNewMemory(e.target.value)}
            placeholder={t.memoryInputPlaceholder}
            className="flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] outline-none focus:border-[var(--accent-primary)] disabled:opacity-50"
          />
          <button
            type="button"
            disabled={busy || !memoriesReady || !newMemory.trim()}
            onClick={() => void handleAddMemory()}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t.addModelBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
