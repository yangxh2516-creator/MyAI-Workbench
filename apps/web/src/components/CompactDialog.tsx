import { useEffect, useMemo, useRef, useState } from "react";
import type { HandoffScope, Message } from "@myai/shared/contracts";
import { useLang, useT } from "../lib/i18n.tsx";
import { HandoffGenerator, type HandoffContext, type HandoffDraft } from "./HandoffGenerator.tsx";

function checkSources(summary: string, numbered: readonly Message[]) {
  const numbers = new Set<number>();
  const unmatched = new Set<string>();
  for (const [label, sender, id] of summary.matchAll(/\[([a-z][a-z0-9_-]*) #(\d+)\]/g)) {
    const n = Number(id);
    if (numbered[n - 1]?.sender_id === sender) numbers.add(n);
    else unmatched.add(label);
  }
  return {ids:[...numbers],unmatched:[...unmatched]};
}

export function sourceNumbers(summary: string, numbered: readonly Message[]) {
  return checkSources(summary,numbered).ids;
}

function CheckOmissions({numbered,humanIds,manualOnly,cited,value,onAdd,pending}:{
  numbered:readonly Message[]; humanIds:number[]; manualOnly:number[]; cited:number[]; value:string;
  onAdd:(next:string)=>void; pending:boolean;
}) {
  const en = useLang()==="en";
  const [pick,setPick] = useState<number>();
  const included = new Set(humanIds);
  const linked = new Set(cited);
  const missing = numbered.flatMap((m,i) => m.sender_kind==="human" && included.has(m.id) && !linked.has(i+1) ? [i+1] : []);
  if (!missing.length) return null;
  const n = pick && missing.includes(pick) ? pick : missing[0]!;
  const message = numbered[n-1]!;
  const original = message.content_md.trim();
  const next = value.trimEnd() + "\n- [human #" + n + "] " + original;
  const canInsert = !!original && !manualOnly.includes(message.id) && next.length<=8000;
  return <details className="min-w-0">
    <summary className="cursor-pointer">{en ? "Your messages without a direct reference" : "未直接引用的用户消息"} ({missing.length})</summary>
    <p className="mt-2 text-[var(--text-secondary)]">{en ? "The draft may already cover these. Add an original message only if needed."
      : "这些消息可能已被概括。若有遗漏，可把原话补入草稿。"}</p>
    <select className="my-2 min-h-9 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-card)] px-2"
      value={n} onChange={e=>setPick(Number(e.target.value))} aria-label={en?"Check a message":"选择要核对的原话"}>
      {missing.map(num=><option key={num} value={num}>#{num} {numbered[num-1]!.content_md.slice(0,50)}</option>)}
    </select>
    <p className="max-h-32 overflow-auto whitespace-pre-wrap break-words">{original}</p>
    {canInsert ? <button type="button" disabled={pending} className="mt-1 min-h-9 cursor-pointer text-[var(--accent-primary)]"
      onClick={()=>onAdd(next)}>{en?"Append original to draft":"补入草稿"}</button> :
      <p className="mt-1 text-[var(--text-secondary)]">{en?"Too long or includes omitted material. Add key points manually.":"消息过长或含已遮盖的内容，请手动补充要点。"}</p>}
  </details>;
}

export function CompactDialog({ initial, draft, count, messages, pending, error, onCancel, onConfirm, context }: {
  initial: string;
  draft: string;
  count: number;
  messages: readonly Message[];
  pending: boolean;
  error?: string;
  onCancel: () => void;
  context?: HandoffContext;
  onConfirm: (value: string, smart?:HandoffScope) => void;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const en = useLang()==="en";
  const [mode,setMode] = useState<"local"|"ai">("local");
  const [local,setLocal] = useState(initial);
  const [result,setResult] = useState<HandoffDraft>();
  const [edited,setEdited] = useState("");
  const smart = mode === "ai" && context ? result : undefined;
  const value = smart ? edited : local;
  const setValue = smart ? setEdited : setLocal;
  const original = smart?.summary ?? draft;
  const [source, setSource] = useState<number>();
  const numbered = useMemo(() => messages.filter(m => m.sender_kind !== "system"), [messages]);
  const {ids,unmatched} = checkSources(value, numbered);
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (smart) editor.current?.focus(); },[smart]);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog ref={dialog} aria-labelledby="handoff-title" onCancel={e => { e.preventDefault(); if (!pending) onCancel(); }}
      className="m-auto w-[min(720px,94vw)] rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-0 text-[var(--text-primary)] shadow-xl backdrop:bg-black/45">
      <div className="flex max-h-[90dvh] flex-col gap-3.5 overflow-y-auto p-4 text-[13px] leading-relaxed sm:p-6">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="handoff-title" className="text-base font-semibold">{t.compactPreview}</h2>
          {mode === "local" && <span className="text-[var(--text-muted)]">{t.compactCount.replace("{count}", String(count))}</span>}
        </header>
        {context && <p className="text-[var(--text-secondary)]">
          {en ? "Local Codex compacts ongoing threads automatically. This optional handoff restarts all members in this room only after you confirm."
            : "手动交接是可选的。本地 Codex 续聊时会按需自动压缩，其他引擎的处理方式各有不同。确认后本房间所有成员将从交接稿重新开始。"}
        </p>}
        {context && <div role="group" aria-label={en ? "Handoff method" : "交接方式"}
          className="flex shrink-0 gap-5 border-b border-[var(--border-hairline)]">
          {(["local","ai"] as const).map(method => <button key={method} type="button" aria-pressed={mode===method} disabled={pending}
            className="min-h-9 cursor-pointer border-b-2 border-transparent pb-1 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] aria-pressed:border-[var(--accent-primary)] aria-pressed:text-[var(--accent-primary)]"
            onClick={() => {setMode(method);setSource(undefined);}}>
            {method==="local" ? (en ? "Local excerpts" : "本地摘录") : (en ? "AI handoff" : "AI 整理")}
          </button>)}
        </div>}
        {context && mode==="ai" && !smart ? <HandoffGenerator context={context} onCancel={onCancel}
          onResult={next => {setResult(next);setEdited(next.summary);setSource(undefined);}}/> : <>
        {smart ? <div className="text-[var(--text-secondary)]">
          <p className="break-words font-medium text-[var(--text-primary)]">
            {smart.label} · {smart.calls}{en ? " calls" : " 次调用"}
            {smart.input_tokens!==undefined && (en ? " · Input " : " · 输入 ")+smart.input_tokens.toLocaleString()}
            {smart.output_tokens!==undefined && (en ? " · Output " : " · 输出 ")+smart.output_tokens.toLocaleString()}
            {(smart.input_tokens!==undefined || smart.output_tokens!==undefined) && " tokens"}
          </p>
          <p>{en ? "Check any limits, decisions and unfinished work. Confirming resets sessions for every member in this room. Original messages stay available."
            : "请核对限制、决定和未完成项。确认压缩后，本房间所有成员会从这份交接重新开始，原消息仍可回看。"}</p>
          {unmatched.length ? <p role="status" className="break-all">{en ? "Check unmatched senders or numbers " : "以下引用的发言人或编号与原文不符，请核对 "}
            {unmatched.slice(0,5).join(" ")}{unmatched.length>5 && "…"}</p> :
            !ids.length && <p>{en ? "No matching citations found. Verify against the original conversation." : "未匹配到可核对的消息编号，请对照原对话检查。"}</p>}
        </div> : <p className="text-[var(--text-secondary)]">{t.compactExplain}</p>}
        <textarea ref={editor} value={value} onChange={e => setValue(e.target.value)} disabled={pending}
          maxLength={8000} aria-label={t.compactPreview}
          className="h-[42vh] min-h-32 resize-y rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3 leading-relaxed focus:outline-[var(--accent-primary)]" />
        <div className="flex items-center justify-between gap-2">
          <button type="button" disabled={pending || value === original} onClick={() => setValue(original)}
            className="cursor-pointer text-[var(--accent-primary)] disabled:opacity-40">{smart ? (en ? "Restore AI draft" : "恢复 AI 原稿") : t.compactReset}</button>
          <span className="tabular-nums text-[var(--text-muted)]">{value.length} / 8000</span>
        </div>
        {ids.length > 0 && <details>
          <summary className="cursor-pointer">{t.compactSources} ({ids.length})</summary>
          <div className="my-2 flex max-h-32 flex-wrap gap-1 overflow-auto">
            {ids.map(n => <button type="button" key={n} aria-pressed={source === n} onClick={() => setSource(n)}
              className="cursor-pointer rounded bg-[var(--bg-subtle)] px-2 py-1 aria-pressed:bg-[var(--accent-primary)] aria-pressed:text-[var(--on-primary)]">#{n}</button>)}
          </div>
          {source && ids.includes(source) && <p key={source} className="max-h-36 overflow-auto whitespace-pre-wrap break-all leading-relaxed">
            {numbered[source - 1]?.content_md}
          </p>}
        </details>}
        {smart && <CheckOmissions numbered={numbered} humanIds={smart.human_sources} manualOnly={smart.manual_only}
          cited={ids} value={value} onAdd={setEdited} pending={pending}/>}
        {error && <p role="alert" className="break-words font-medium">{error}</p>}
        <footer className="flex justify-end gap-3">
          <button type="button" disabled={pending} onClick={onCancel} className="cursor-pointer px-2">{t.cancel}</button>
          <button type="button" disabled={pending || !value.trim() || value.length > 8000}
            onClick={() => smart ? onConfirm(value.trim(),smart.scope) : onConfirm(value.trim())} className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-4 py-2 text-[var(--on-primary)] disabled:opacity-40">
            {pending ? t.compactingRoom : t.compactConfirm}
          </button>
        </footer>
        </>}
      </div>
    </dialog>
  );
}
