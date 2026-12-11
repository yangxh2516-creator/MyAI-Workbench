import { useEffect, useRef, useState } from "react";
import { Download, FileUp, FolderSearch, Info, ClipboardPaste } from "lucide-react";
import type { ApiResponse } from "@myai/shared/contracts";
import { api, type AgentInfo } from "../lib/api.ts";
import { useT } from "../lib/i18n.tsx";

const empty = { id: "", name: "", description: "", content_md: "", slash_command: "" };

function slugifySkillId(raw: string): string {
  const base = raw
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "")
    .slice(0, 48);
  return base || "skill-" + Math.random().toString(36).slice(2, 8);
}

function parseSkillMarkdown(raw: string, fallbackName = ""): { id: string; name: string; description: string; content_md: string; slash_command: string } {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(raw);
  let name = fallbackName.replace(/\.md$/i, "").trim();
  let description = "";
  let content_md = raw.trim();
  if (match) {
    const frontmatter = match[1];
    content_md = match[2].trim();
    for (const line of frontmatter.split(/\r?\n/)) {
      const m = /^(name|description)\s*:\s*(.*)$/i.exec(line.trim());
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].trim().replace(/^["']|["']$/g, "");
      if (key === "name" && val) name = val;
      if (key === "description") description = val;
    }
  }
  if (!name) {
    const heading = /^#\s+(.+)$/m.exec(content_md);
    name = heading ? heading[1].trim().slice(0, 60) : "Imported Skill";
  }
  return {
    id: slugifySkillId(name),
    name,
    description,
    content_md: content_md || name,
    slash_command: "",
  };
}

export function SkillsPanel({ agents, onChanged }: { agents: readonly AgentInfo[]; onChanged?: () => void }) {
  const t = useT();
  const [skills, setSkills] = useState<ApiResponse<"listSkills"> | null>(null);
  const [discovered, setDiscovered] = useState<ApiResponse<"discoverSkills"> | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, reload] = useState(0);
  const [draft, setDraft] = useState(empty);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    setError("");
    api
      .listSkills()
      .then((rows) => {
        if (active) setSkills(rows);
      })
      .catch((err) => {
        if (active) setError(String(err));
      });
    return () => {
      active = false;
    };
  }, [revision]);

  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const replace = (row: ApiResponse<"saveSkill">) => {
    setSkills((old) =>
      [...(old ?? []).filter((s) => s.id !== row.id), row].sort((a, b) => a.id.localeCompare(b.id)),
    );
    setDiscovered((old) =>
      old ? old.map((item) => (item.id === row.id ? { ...item, installed: true } : item)) : old,
    );
    onChanged?.();
  };

  const handleDiscover = async () => {
    setDiscovering(true);
    setError("");
    try {
      setDiscovered(await api.discoverSkills());
    } catch (err) {
      setError(String(err));
    } finally {
      setDiscovering(false);
    }
  };

  const handleImportFile = async (file: File) => {
    const raw = await file.text();
    const parsed = parseSkillMarkdown(raw, file.name);
    if (skills?.some((s) => s.id === parsed.id)) {
      setDraft(parsed);
      setError(t.duplicateSkill);
      return;
    }
    await perform(async () => {
      replace(await api.saveSkill(parsed));
    });
  };

  const handleImportPaste = async () => {
    if (!pasteText.trim()) return;
    const parsed = parseSkillMarkdown(pasteText);
    if (skills?.some((s) => s.id === parsed.id)) {
      setDraft(parsed);
      setError(t.duplicateSkill);
      return;
    }
    await perform(async () => {
      replace(await api.saveSkill(parsed));
      setPasteText("");
      setPasteOpen(false);
    });
  };

  return (
    <div className="max-w-xl space-y-4">
      <div className="flex items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3.5 py-2.5 text-[12px] text-[var(--text-secondary)]">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
        <span>{t.skillsCrossEngineHint}</span>
      </div>

      {/* One-Click Import Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy || discovering}
          onClick={() => void handleDiscover()}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
        >
          <FolderSearch className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{discovering ? t.discoveringSkills : t.discoverSkillsBtn}</span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <FileUp className="h-3.5 w-3.5" />
          <span>{t.importSkillFileBtn}</span>
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".md,.markdown,.txt"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void handleImportFile(file);
          }}
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => setPasteOpen((v) => !v)}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <ClipboardPaste className="h-3.5 w-3.5" />
          <span>{t.pasteSkillBtn}</span>
        </button>
      </div>

      {pasteOpen && (
        <div className="space-y-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-sidebar)] p-3">
          <textarea
            rows={5}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={t.pasteSkillPlaceholder}
            className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] p-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={busy || !pasteText.trim()}
              onClick={() => void handleImportPaste()}
              className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
            >
              {t.parseAndImportSkill}
            </button>
          </div>
        </div>
      )}

      {discovered !== null && (
        <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
          {discovered.length === 0 ? (
            <p className="text-[12px] text-[var(--text-muted)]">{t.noDiscoveredSkills}</p>
          ) : (
            discovered.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-2 text-[12px]"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-[var(--text-primary)]">{item.name}</span>
                    <code className="rounded bg-[var(--bg-subtle)] px-1 text-[11px] text-[var(--text-secondary)]">
                      {item.id}
                    </code>
                    <span className="text-[10.5px] text-[var(--text-muted)]">{item.source}</span>
                  </div>
                  {item.description && (
                    <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-secondary)]">
                      {item.description}
                    </p>
                  )}
                </div>
                {(() => {
                  const installedSkill = skills?.find((s) => s.id === item.id);
                  const hasUpdate =
                    item.installed &&
                    installedSkill !== undefined &&
                    installedSkill.content_md.trim() !== item.content_md.trim();
                  if (item.installed && !hasUpdate) {
                    return (
                      <span className="shrink-0 rounded-md bg-[var(--status-ok-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-ok)]">
                        {t.skillImportedBadge}
                      </span>
                    );
                  }
                  return (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void perform(async () => {
                          replace(
                            await api.saveSkill({
                              id: item.id,
                              name: item.name,
                              description: item.description,
                              content_md: item.content_md,
                              source: item.source,
                            }),
                          );
                        })
                      }
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
                    >
                      <Download className="h-3 w-3" />
                      <span>{hasUpdate ? t.save : t.importSkillAction}</span>
                    </button>
                  );
                })()}
              </div>
            ))
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-[var(--status-err)]">
          {error}
        </p>
      )}
      {!skills && (error ? <button onClick={() => reload((n) => n + 1)}>{t.refresh}</button> : <p>{t.loadingSkills}</p>)}
      {skills?.length === 0 && <p>{t.noSkills}</p>}
      {skills?.map((skill) => (
        <fieldset key={skill.id} disabled={busy} className="rounded-lg border border-[var(--border-hairline)] p-3">
          <legend>
            {skill.name} <code>{skill.id}</code>
            {skill.slash_command && (
              <span className="ml-1.5 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent-primary)]">
                /{skill.slash_command}
              </span>
            )}
          </legend>
          <p className="mb-2">{skill.description}</p>
          <label>
            <input
              type="checkbox"
              checked={skill.enabled_global}
              onChange={(e) => {
                const enabled_global = e.target.checked;
                void perform(async () => replace(await api.enableSkill({ id: skill.id, enabled_global })));
              }}
            />{" "}
            {t.enableEverywhere}
          </label>
          <fieldset disabled={skill.enabled_global} className="my-2 flex flex-wrap gap-3 disabled:opacity-60">
            <legend>{t.enableForAgents}</legend>
            {agents.map((agent) => (
              <label key={agent.agent_id}>
                <input
                  type="checkbox"
                  checked={skill.enabled_agents.includes(agent.agent_id)}
                  onChange={(e) => {
                    const enabled_agents = e.target.checked
                      ? [...skill.enabled_agents, agent.agent_id]
                      : skill.enabled_agents.filter((id) => id !== agent.agent_id);
                    void perform(async () => replace(await api.enableSkill({ id: skill.id, enabled_agents })));
                  }}
                />{" "}
                {agent.label}
              </label>
            ))}
          </fieldset>
          <div className="mb-2 flex items-center gap-2 text-[12px]">
            <span className="text-[var(--text-muted)]">斜杠触发词（可选）：</span>
            <input
              type="text"
              defaultValue={skill.slash_command ?? ""}
              placeholder="例如 review（输入 /review 唤起）"
              onBlur={(e) => {
                const next = e.target.value.trim().toLowerCase().replace(/^\/+/, "");
                const prev = skill.slash_command ?? "";
                if (next === prev) return;
                void perform(async () => {
                  replace(await api.saveSkill({
                    id: skill.id,
                    name: skill.name,
                    description: skill.description,
                    content_md: skill.content_md,
                    slash_command: next || null,
                  }));
                });
              }}
              className="w-48 rounded border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-[12px] text-[var(--text-primary)]"
            />
          </div>
          <button
            className="text-[var(--status-err)]"
            onClick={() => {
              if (window.confirm(t.deleteSkillConfirm.replace("{name}", skill.name)))
                void perform(async () => {
                  await api.deleteSkill(skill.id);
                  setSkills((old) => old!.filter((s) => s.id !== skill.id));
                  onChanged?.();
                });
            }}
          >
            {t.delete}
          </button>
        </fieldset>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (skills?.some((s) => s.id === draft.id)) {
            setError(t.duplicateSkill);
            return;
          }
          void perform(async () => {
            const cleanTrigger = draft.slash_command.trim().toLowerCase().replace(/^\/+/, "");
            replace(await api.saveSkill({
              id: draft.id,
              name: draft.name,
              description: draft.description,
              content_md: draft.content_md,
              ...(cleanTrigger ? { slash_command: cleanTrigger } : {}),
            }));
            setDraft(empty);
          });
        }}
      >
        <fieldset disabled={!skills || busy} className="grid gap-2 rounded-lg border border-[var(--border-strong)] p-3">
          <legend>{t.newSkill}</legend>
          {(["id", "name", "slash_command", "description", "content_md"] as const).map((key) => (
            <label key={key} className="grid gap-1">
              {{ id: t.skillIdHint, name: t.skillName, slash_command: "斜杠触发词（可选，如 review → 输入 /review 唤起）", description: t.skillDescription, content_md: t.skillBody }[key]}
              {key === "content_md" ? (
                <textarea
                  rows={4}
                  required
                  value={draft[key]}
                  className="rounded border p-2 font-mono"
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                />
              ) : (
                <input
                  required={key !== "description" && key !== "slash_command"}
                  value={draft[key]}
                  placeholder={key === "slash_command" ? "可选：仅支持小写字母、数字、-、_" : undefined}
                  className="rounded border p-1"
                  pattern={key === "id" ? "[a-z0-9][a-z0-9_\\-]{0,47}" : key === "slash_command" ? "[a-z0-9][a-z0-9_\\-]{0,31}" : undefined}
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                />
              )}
            </label>
          ))}
          <button className="justify-self-end rounded bg-[var(--accent-primary)] px-3 py-1 text-[var(--on-primary)]">
            {t.save}
          </button>
        </fieldset>
      </form>
    </div>
  );
}
