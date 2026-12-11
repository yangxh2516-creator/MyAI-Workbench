import { useEffect, useState } from "react";
import { Info, Pencil, Plus, Trash2 } from "lucide-react";
import { api, type SlashCommand } from "../lib/api.ts";

const BUILTIN_SUMMARY = [
  { cmd: "/usage · /status", desc: "刷新额度状态；CLI 单间可一键打开原生终端" },
  { cmd: "/terminal", desc: "打开当前单间引擎的原生 CLI 终端（含 SSH 虚拟机）" },
  { cmd: "/export", desc: "导出当前房间消息为 Markdown" },
  { cmd: "/search", desc: "聚焦当前房间消息搜索框" },
  { cmd: "/board · /ledger · /snapshots", desc: "打开规则小黑板 / 审计账本 / 快照回退" },
  { cmd: "/blind · /standard · /chat · /autonomous", desc: "切换盲答或工作模式" },
  { cmd: "/fork · /settings · /guide · /help", desc: "分叉当前工作 / 打开设置 / 完整用法说明 / 帮助" },
];

export function SlashCommandsPanel({ onChanged }: { onChanged?: () => void }) {
  const [commands, setCommands] = useState<SlashCommand[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [trigger, setTrigger] = useState("");
  const [description, setDescription] = useState("");
  const [template, setTemplate] = useState("");

  useEffect(() => {
    let active = true;
    api
      .listSlashCommands()
      .then((rows) => {
        if (active) setCommands(rows);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, []);

  const resetForm = () => {
    setEditingId(null);
    setTrigger("");
    setDescription("");
    setTemplate("");
    setError("");
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTrigger = trigger.trim().toLowerCase().replace(/^\/+/, "");
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanTrigger)) {
      setError("触发词仅支持小写字母、数字、- 和 _，且需以字母或数字开头（最长 32 字符）。");
      return;
    }
    if (!template.trim()) {
      setError("请填写提示词模板内容。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const saved = await api.saveSlashCommand({
        ...(editingId ? { id: editingId } : {}),
        trigger: cleanTrigger,
        description: description.trim(),
        template: template.trim(),
      });
      setCommands((prev) =>
        [...(prev ?? []).filter((c) => c.id !== saved.id), saved].sort((a, b) => a.trigger.localeCompare(b.trigger)),
      );
      resetForm();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (item: SlashCommand) => {
    if (!window.confirm(`确认删除自定义斜杠命令 /${item.trigger} 吗？`)) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteSlashCommand(item.id);
      setCommands((prev) => (prev ?? []).filter((c) => c.id !== item.id));
      if (editingId === item.id) resetForm();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 text-[13px]">
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3.5 text-[12px] text-[var(--text-secondary)]">
        <div className="mb-1.5 flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
          <Info className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>关于斜杠命令（/）</span>
        </div>
        <p className="leading-relaxed">
          在输入框敲 <code className="rounded bg-[var(--bg-card)] px-1 font-mono">/</code> 即可唤起所有<strong>内置命令</strong>、<strong>工作流</strong>、<strong>带触发词的技能</strong>以及你在这里创建的<strong>自定义命令</strong>。模板内可写 <code className="rounded bg-[var(--bg-card)] px-1 font-mono">{"{input}"}</code> 占位符（例如输入 <code className="rounded bg-[var(--bg-card)] px-1 font-mono">/polish 这段话</code> 时自动填入）。
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-2 text-[12px] text-[var(--status-err)]">
          {error}
        </div>
      )}

      {/* Custom Slash Commands List */}
      <div className="space-y-2">
        <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
          我的自定义斜杠命令（{commands?.length ?? 0}）
        </div>
        {commands === null && <p className="text-[12px] text-[var(--text-muted)]">正在加载...</p>}
        {commands?.length === 0 && (
          <div className="rounded-xl border border-dashed border-[var(--border-hairline)] px-4 py-4 text-center text-[12px] text-[var(--text-muted)]">
            还没有自定义命令。你可以在下方新建一个（例如 <code className="font-mono">/review</code>、<code className="font-mono">/translate</code>），也可以在「技能」页为已有技能绑定触发词。
          </div>
        )}
        {commands?.map((item) => (
          <div
            key={item.id}
            className="flex items-start justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                  /{item.trigger}
                </span>
                {item.description && (
                  <span className="truncate text-[12px] text-[var(--text-secondary)]">{item.description}</span>
                )}
              </div>
              <pre className="mt-1.5 max-h-20 overflow-hidden whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-sidebar)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-muted)]">
                {item.template}
              </pre>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={busy}
                title="编辑"
                onClick={() => {
                  setEditingId(item.id);
                  setTrigger(item.trigger);
                  setDescription(item.description);
                  setTemplate(item.template);
                  setError("");
                }}
                className="cursor-pointer rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={busy}
                title="删除"
                onClick={() => void handleDelete(item)}
                className="cursor-pointer rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-err-bg)] hover:text-[var(--status-err)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Create / Edit Form */}
      <form onSubmit={(e) => void handleSave(e)} className="space-y-2.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-card)] p-3.5">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
            <Plus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            {editingId ? `编辑 /${trigger}` : "新增自定义斜杠命令"}
          </span>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="cursor-pointer text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              取消编辑
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="grid gap-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">触发词（不含 /）</span>
            <input
              type="text"
              required
              disabled={busy}
              value={trigger}
              placeholder="例如 polish、review、summary"
              onChange={(e) => setTrigger(e.target.value)}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </label>
          <label className="grid gap-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">简短说明（可选）</span>
            <input
              type="text"
              disabled={busy}
              value={description}
              placeholder="例如 润色文字并保持原意"
              onChange={(e) => setDescription(e.target.value)}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </label>
        </div>
        <label className="grid gap-1 text-[12px]">
          <span className="text-[var(--text-secondary)]">提示词模板（支持 {"{input}"} 占位符）</span>
          <textarea
            rows={4}
            required
            disabled={busy}
            value={template}
            placeholder={"请帮我审阅以下内容，按「关键问题 / 改进建议 / 可直接替换的修改稿」三段输出：\n\n{input}"}
            onChange={(e) => setTemplate(e.target.value)}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
        </label>
        <div className="flex justify-end">
          <button
            type="submit"
            disabled={busy}
            className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--on-primary)] transition hover:opacity-90 disabled:opacity-50"
          >
            {editingId ? "保存修改" : "添加命令"}
          </button>
        </div>
      </form>

      {/* Built-in Reference */}
      <details className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3.5 py-2.5">
        <summary className="cursor-pointer text-[12px] font-medium text-[var(--text-secondary)]">
          查看内置斜杠命令清单（{BUILTIN_SUMMARY.length} 组）
        </summary>
        <div className="mt-2 space-y-1 border-t border-[var(--border-hairline)] pt-2 text-[11.5px]">
          {BUILTIN_SUMMARY.map((item) => (
            <div key={item.cmd} className="flex items-baseline justify-between gap-3">
              <span className="shrink-0 font-mono font-medium text-[var(--accent-primary)]">{item.cmd}</span>
              <span className="text-right text-[var(--text-muted)]">{item.desc}</span>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
