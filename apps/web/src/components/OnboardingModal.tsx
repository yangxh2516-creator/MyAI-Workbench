import { useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import { useT } from "../lib/i18n.tsx";

export function OnboardingModal({onEnter, onOpenGuide, saving, saveError}:{
  onEnter:() => void; onOpenGuide?:() => void; saving:boolean; saveError:string | null;
}) {
  const t = useT();
  const [revision,refresh] = useState(0);
  const [result,setResult] = useState<Awaited<ReturnType<typeof api.onboarding>> | null>(null);
  const [error,setError] = useState("");
  const [migratingDir, setMigratingDir] = useState(false);
  const [migrateMsg, setMigrateMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  useEffect(() => {
    let active = true;
    setResult(null);
    setError("");
    api.onboarding().then(data => { if (active) setResult(data); })
      .catch(err => { if (active) setError(String(err)); });
    return () => { active = false; };
  },[revision]);
  const pending = !result && !error;
  const handleChangeDataDir = async () => {
    if (migratingDir) return;
    setMigrateMsg(null);
    setMigratingDir(true);
    try {
      const picked = await api.pickFolder(result?.data_dir);
      if (!picked.path) return;
      const res = await api.migrateDataDir(picked.path);
      setMigrateMsg({
        kind: "ok",
        text: res.relaunching
          ? `已迁移至 ${res.new_dir}，正在重启 MyAI…`
          : `已迁移至 ${res.new_dir}，重启 MyAI 后生效（原目录已保留备份）。`,
      });
    } catch (err) {
      setMigrateMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setMigratingDir(false);
    }
  };
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/35 p-4">
    <section role="dialog" aria-modal="true" aria-label={t.checkEnvironment} className="w-full max-w-lg rounded-xl bg-[var(--bg-panel)] p-6 shadow-xl">
      <h2 className="mb-4 font-semibold">{t.checkEnvironment}</h2>
      {pending && <p role="status">{t.checkingTools}</p>}
      {result?.tools.map(tool => <div key={tool.id} className="border-b border-[var(--border-hairline)] py-2">
        <div className="flex items-center justify-between"><strong>{tool.name}</strong>
          <span className={tool.available ? "text-[var(--status-ok)]" : "text-[var(--status-err)]"}>● {tool.available ? t.toolFound : t.toolMissing}</span>
        </div>
        {tool.path && <code className="break-all text-xs">{tool.path}</code>}
      </div>)}
      {result?.data_dir && (
        <div className="mt-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 py-2 text-[12px]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-[var(--text-primary)]">数据存储位置（默认 C 盘，可改到其他盘）</span>
            <button
              type="button"
              disabled={migratingDir || saving}
              onClick={() => void handleChangeDataDir()}
              className="shrink-0 cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              {migratingDir ? "迁移中…" : "更改位置"}
            </button>
          </div>
          <div className="mt-1 break-all font-mono text-[11px] text-[var(--text-muted)]">{result.data_dir}</div>
          {migrateMsg && (
            <div className={`mt-1 text-[11px] ${migrateMsg.kind === "err" ? "text-[var(--status-err)]" : "text-[var(--status-ok)]"}`}>
              {migrateMsg.text}
            </div>
          )}
        </div>
      )}
      {(error || saveError) && <p role="alert" className="text-[var(--status-err)]">{error || saveError}</p>}
      <div className="mt-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3 text-[12px] leading-relaxed text-[var(--text-secondary)]">
        <div className="mb-1 font-medium text-[var(--text-primary)]">30 秒了解房间隔离与协作</div>
        <ul className="space-y-0.5 text-[11.5px]">
          <li>· <strong>独立单间</strong>默认与<strong>公共圆桌</strong>物理隔离，互不可见（可按需手动补充圆桌消息）；真盲评始终完全隔离。</li>
          <li>· 圆桌可发<strong>背靠背盲答</strong>（冻结材料独立作答，点公开再对质），单间结论可<strong>一键回传圆桌</strong>。</li>
          <li>· <strong>规则小黑板</strong>跨所有房间共享，定一次规矩即可，无需当人肉中转站。</li>
        </ul>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <span className="text-[var(--text-muted)]">之后可随时在「设置 → 关于」或输入 <code className="font-mono">/guide</code> 查看</span>
          {onOpenGuide && (
            <button
              type="button"
              onClick={onOpenGuide}
              className="cursor-pointer font-medium text-[var(--accent-primary)] hover:underline"
            >
              查看完整用法说明 →
            </button>
          )}
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-3">
        <button disabled={pending || saving} onClick={() => refresh(n => n + 1)}>{t.recheck}</button>
        <button autoFocus disabled={saving} onClick={onEnter} className="rounded bg-[var(--accent-primary)] px-3 py-1 text-[var(--on-primary)]">{t.enterWorkspace}</button>
      </div>
    </section>
  </div>;
}
