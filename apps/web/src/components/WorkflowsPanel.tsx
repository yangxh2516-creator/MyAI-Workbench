import { useEffect, useState } from "react";
import { Plus, Trash2, Workflow as WorkflowIcon } from "lucide-react";
import { api, type AgentInfo, type Workflow } from "../lib/api.ts";
import { useT } from "../lib/i18n.tsx";

const BUILTIN_WORKFLOW_IDS = new Set(["dev-review", "red-team-debate", "deep-research", "peer-verify"]);

function slugifyWorkflowId(name: string, existingIds: ReadonlySet<string>) {
  const base = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 40)
    || "flow-" + Math.random().toString(36).slice(2, 7);
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = "-" + i;
    const candidate = base.slice(0, Math.max(1, 48 - suffix.length)) + suffix;
    if (!existingIds.has(candidate)) return candidate;
  }
  return base.slice(0, 40) + "-" + Math.random().toString(36).slice(2, 7);
}

export function WorkflowsPanel({ agents }: { agents: readonly AgentInfo[] }) {
  const t = useT();
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const defaultAgentId = agents[0]?.agent_id ?? "codex";

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [steps, setSteps] = useState<Workflow["steps"]>([
    { title: "阶段 1", agent_id: defaultAgentId, prompt_template: "请分析以下任务：\n{topic}", access_mode: "read" },
  ]);

  useEffect(() => {
    let active = true;
    api
      .listWorkflows()
      .then((rows) => {
        if (active) setWorkflows(rows);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !steps.length || busy) return;
    setBusy(true);
    setError("");
    try {
      const existingIds = new Set((workflows ?? []).map((w) => w.id));
      const saved = await api.saveWorkflow({
        id: slugifyWorkflowId(name, existingIds),
        name: name.trim(),
        description: description.trim(),
        steps,
        create_only: true,
      });
      setWorkflows((prev) => [...(prev ?? []).filter((w) => w.id !== saved.id), saved]);
      setName("");
      setDescription("");
      setSteps([
        { title: "阶段 1", agent_id: defaultAgentId, prompt_template: "请分析以下任务：\n{topic}", access_mode: "read" },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-xl space-y-4">
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3.5 py-2.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
        {t.workflowUsageHint}
      </div>
      {error && (
        <div role="alert" className="rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-2 text-[12px] text-[var(--status-err)]">
          {error}
        </div>
      )}

      {workflows === null ? (
        <p className="text-[12.5px] text-[var(--text-muted)]">{t.checking}</p>
      ) : workflows.length === 0 ? (
        <p className="text-[12.5px] text-[var(--text-muted)]">{t.workflowEmpty}</p>
      ) : (
        <div className="space-y-2.5">
          {workflows.map((wf) => (
            <div key={wf.id} className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-primary)]">
                    <WorkflowIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <span>{wf.name}</span>
                    {BUILTIN_WORKFLOW_IDS.has(wf.id) && (
                      <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                        {t.workflowBuiltInBadge}
                      </span>
                    )}
                    <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] font-normal text-[var(--text-secondary)]">
                      {t.workflowStepCount.replace("{count}", String(wf.steps.length))}
                    </span>
                  </div>
                  {wf.description && (
                    <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">{wf.description}</p>
                  )}
                </div>
                <button
                  type="button"
                  disabled={busy}
                  title={t.delete}
                  onClick={async () => {
                    setBusy(true);
                    setError("");
                    try {
                      await api.deleteWorkflow(wf.id);
                      setWorkflows((prev) => (prev ?? []).filter((item) => item.id !== wf.id));
                    } catch (err) {
                      setError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--status-err-bg)] hover:text-[var(--status-err)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              <ol className="mt-2.5 space-y-1.5 border-t border-[var(--border-hairline)] pt-2">
                {wf.steps.map((step, idx) => (
                  <li key={idx} className="flex items-center gap-2 text-[12px]">
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] font-mono text-[11px] font-semibold text-[var(--accent-primary)]">
                      {idx + 1}
                    </span>
                    <span className="font-medium text-[var(--text-primary)]">{step.title}</span>
                    <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.2 font-mono text-[11px] text-[var(--text-secondary)]">
                      @{step.agent_id}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          ))}
        </div>
      )}

      {/* New Workflow Template Form */}
      <form onSubmit={handleCreate} className="space-y-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-sidebar)] p-3.5">
        <div className="text-[13px] font-semibold text-[var(--text-primary)]">{t.workflowNewBtn}</div>
        <div className="grid gap-2 sm:grid-cols-2">
          <input
            type="text"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t.skillName}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[12px] outline-none focus:border-[var(--accent-primary)]"
          />
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t.skillDescription}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[12px] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
        <div className="space-y-2">
          {steps.map((step, idx) => (
            <div key={idx} className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px] font-semibold text-[var(--text-muted)]">#{idx + 1}</span>
                <input
                  type="text"
                  required
                  value={step.title}
                  onChange={(e) =>
                    setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, title: e.target.value } : s)))
                  }
                  placeholder={t.workflowStepTitle}
                  className="min-w-0 flex-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 py-1 text-[12px] outline-none"
                />
                <select
                  value={step.agent_id}
                  onChange={(e) =>
                    setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, agent_id: e.target.value } : s)))
                  }
                  className="rounded border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2 py-1 text-[12px]"
                >
                  {agents.map((a) => (
                    <option key={a.agent_id} value={a.agent_id}>
                      {a.label}
                    </option>
                  ))}
                </select>
                {steps.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setSteps((prev) => prev.filter((_, i) => i !== idx))}
                    className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:text-[var(--status-err)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <textarea
                rows={2}
                required
                value={step.prompt_template}
                onChange={(e) =>
                  setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, prompt_template: e.target.value } : s)))
                }
                placeholder={t.workflowStepPrompt}
                className="w-full rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-1.5 font-mono text-[11.5px] outline-none"
              />
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            disabled={steps.length >= 8}
            onClick={() =>
              setSteps((prev) => [
                ...prev,
                {
                  title: `阶段 ${prev.length + 1}`,
                  agent_id: agents[prev.length % Math.max(1, agents.length)]?.agent_id ?? defaultAgentId,
                  prompt_template: "请基于上一阶段继续推进：\n{topic}",
                  access_mode: "read",
                },
              ])
            }
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t.workflowAddStep}</span>
          </button>
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
          >
            {t.save}
          </button>
        </div>
      </form>
    </div>
  );
}
