import { useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { ApiRequest, ApiResponse, HandoffScope } from "@myai/shared/contracts";
import { api, type AgentInfo, type RoomId } from "../lib/api.ts";
import { useLang, useT } from "../lib/i18n.tsx";

export type HandoffContext = {workId:string; room:RoomId; revision:string; agents:readonly AgentInfo[]};
export type HandoffDraft = ApiResponse<"generateHandoff"> & {scope:HandoffScope; label:string};

function MaterialPreview({selection,digest}:{selection:ApiRequest<"estimateHandoff">;digest:string}) {
  const en = useLang()==="en";
  const [open,setOpen] = useState(false);
  const [part,setPart] = useState(1);
  const [data,setData] = useState<ApiResponse<"inspectHandoff">>();
  const [error,setError] = useState("");
  useEffect(()=>{
    setData(undefined);
    setError("");
    if (!open) return;
    const request = new AbortController();
    api.inspectHandoff({...selection,digest,part},request.signal).then(res=>{
      if (!request.signal.aborted) setData(res);
    },err=>{
      if (!request.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    });
    return ()=>request.abort();
  },[open,part,selection,digest]);

  return <details className="min-w-0" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-[var(--accent-primary)]">{en?"Review text before sending":"查看将发送的文字"}</summary>
    {error ? <p role="alert">{error}</p> : data ? <>
      {data.total>1 && <label className="mt-2 flex items-center gap-2">
        {en?"Source section":"原文分段"}
        <select className="min-h-9 rounded-md border border-[var(--border-strong)] bg-[var(--bg-card)] px-2"
          value={part} onChange={e=>setPart(Number(e.target.value))}>
          {Array.from({length:data.total},(_,i)=><option key={i} value={i+1}>{i+1} / {data.total}</option>)}
        </select>
      </label>}
      <div className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-subtle)] p-3"
        tabIndex={0}>{data.content}</div>
    </> : open && <p role="status">{en?"Loading locally…":"正在本地读取…"}</p>}
  </details>;
}

export function HandoffGenerator({context, onResult, onCancel}: {
  context:HandoffContext; onResult:(draft:HandoffDraft)=>void; onCancel:()=>void;
}) {
  const t = useT();
  const en = useLang()==="en";
  const {workId,room,revision,agents} = context;
  const members = agents.filter(a => a.enabled && (room==="main" || a.agent_id===room));
  const [recipient,setRecipient] = useState("");
  const selected = members.find(a => a.agent_id===recipient && a.capabilities.canEnforceReadOnly);
  const [board,setBoard] = useState(false);
  const [plan,setPlan] = useState(false);
  const [estimate,setEstimate] = useState<{scope:ApiRequest<"estimateHandoff">;info:ApiResponse<"estimateHandoff">}>();
  const [error,setError] = useState("");
  const [progress,setProgress] = useState<ApiResponse<"handoffProgress">>();
  const [elapsed,setElapsed] = useState(0);
  const [retryOnce,setRetryOnce] = useState(false);
  const [parallel,setParallel] = useState(true);
  const [refresh,setRefresh] = useState(0);
  const active = useRef<AbortController | undefined>(undefined);
  const selection = useMemo(() => selected && ({
    work_id:workId,room,revision,agent_id:selected.agent_id,include_board:board,include_plan:plan,
  }),[workId,room,revision,selected?.agent_id,selected?.endpoint_fingerprint,selected?.label,board,plan]);
  const quote = selection && estimate?.scope===selection ? estimate.info : undefined;

  useEffect(() => {
    setEstimate(undefined);
    setProgress(undefined);
    if (!selection) return;
    const request = new AbortController();
    api.estimateHandoff(selection,request.signal).then(info => {
      if (!request.signal.aborted) setEstimate({scope:selection,info});
    }, err => {
      if (!request.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      request.abort();
      active.current?.abort();
      active.current = undefined;
    };
  },[selection,refresh]);

  useEffect(()=>{
    setError("");
    setRetryOnce(false);
  },[selection]);

  async function generate() {
    if (!selection || !quote || !selected || active.current) return;
    const request = new AbortController();
    active.current = request;
    setProgress({current:(quote.saved ?? 0)+1,total:quote.calls});
    setElapsed(0);
    setError("");
    const start = Date.now();
    const {digest,calls} = quote;
    let polling = false;
    const clock = window.setInterval(() => {
      if (request.signal.aborted) return;
      setElapsed(Math.floor((Date.now()-start)/1000));
      if (polling || calls===1) return;
      polling = true;
      api.handoffProgress(workId,digest,request.signal).then(info => {
        if (!request.signal.aborted && info.current) setProgress(info);
      }).catch(() => {}).finally(() => { polling = false; });
    },1000);
    try {
      const draft = await api.generateHandoff({...selection,digest,confirmed:true,
        ...(quote.saved ? {saved:quote.saved} : {}),
        ...(parallel && quote.parallel ? {parallel:true} : {}),
        ...(retryOnce ? {retry_once:true} : {}),
      },request.signal);
      if (!request.signal.aborted) onResult({...draft,label:selected.label,
        scope:{agent_id:selected.agent_id,digest,include_board:board,include_plan:plan}});
    } catch (err) {
      if (!request.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      window.clearInterval(clock);
      request.abort();
      if (active.current===request) {
        active.current = undefined;
        setProgress(undefined);
        setEstimate(undefined);
        setRetryOnce(false);
        setRefresh(n=>n+1);
      }
    }
  }

  const eligible = members.some(a=>a.capabilities.canEnforceReadOnly);
  const stop = () => {
    active.current?.abort();
    setError(en ? "Stopped. Your conversation is unchanged." : "已停止整理，原会话未变。");
  };
  return <>
    <p className="text-[var(--text-secondary)]">
      {en ? "Use text in this room, including quotes and recorded decisions. No other rooms or attachment files are read."
        : "整理本房间的文字，含已引用或转发的内容和询问答复。不读取其他房间或附件文件。"}
    </p>
    {eligible ? <>
      <label className="flex flex-col gap-1.5 font-medium">
        {room==="main" ? (en ? "Roundtable member" : "整理成员") : (en ? "Only this solo room’s member can process it" : "单间仅限本成员整理")}
        <select className="min-h-10 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 font-normal"
          value={selected?.agent_id ?? ""} disabled={!!progress} onChange={e => setRecipient(e.target.value)}>
          <option value="">{en ? "Select a member" : "请选择成员"}</option>
          {members.map(a => <option key={a.agent_id} value={a.agent_id} disabled={!a.capabilities.canEnforceReadOnly}>
            {a.label} · {a.agent_id}{!a.capabilities.canEnforceReadOnly && (en ? " (read-only unavailable)" : "（无法保证只读）")}
          </option>)}
        </select>
      </label>
      <fieldset disabled={!!progress} className="flex min-w-0 flex-wrap gap-x-6 gap-y-2">
        <legend className="mb-2 font-medium">{en ? "Optional shared context" : "同时参考（可选）"}</legend>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={board} onChange={e=>setBoard(e.target.checked)}/>
          {en ? "Active board items" : "生效中的黑板条目"}{board && quote && " · "+quote.board_items}
        </label>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={plan} onChange={e=>setPlan(e.target.checked)}/>
          {en ? "Plan goal, step names and status" : "任务树目标、步骤名与状态"}{plan && quote && " · "+quote.steps}
        </label>
      </fieldset>
      <div className="border-t border-[var(--border-hairline)] pt-3 leading-relaxed text-[var(--text-secondary)]" aria-live="polite">
        {quote && selected ? <>
          <p className="break-words font-medium text-[var(--text-primary)]">
            {en ? "Send to " : "将发送给 "}{selected.label} · {quote.destination} · {quote.model ?? (en ? "Default model" : "默认模型")}
          </p>
          <p>{quote.previous ? (en ? "Previous confirmed handoff and subsequent messages" : "上次确认的交接及其后消息")
              : (en ? "Original messages, including earlier local excerpts’ sources" : "原始对话，含此前本地摘录的来源")}
            {" · "}{quote.messages}{en ? " messages" : " 条"} · {quote.characters.toLocaleString()}{en ? " characters" : " 字符"}
          </p>
          {!!quote.saved && <p className="font-medium text-[var(--accent-primary)]">
            {en ? "Reusing "+quote.saved+" of "+quote.calls+" steps." : "已暂存 "+quote.saved+" / "+quote.calls+" 步，可接着整理。"}
          </p>}
          <p>{en ? "Up to "+(quote.calls-(quote.saved??0)+Number(retryOnce))+" new calls. Quota or fees may apply even if stopped. Drafting keeps sessions intact."
            : "本次最多调用模型 "+(quote.calls-(quote.saved??0)+Number(retryOnce))+" 次。生成草稿不会重置会话，中途停止也可能消耗额度或产生费用。"}</p>
          {quote.calls>1 && <p>{en ? "Unfinished drafts keep completed steps in memory for up to 30 minutes. Changes or restarting require a fresh preview."
            : "未完成时，成功的步骤在本机内存暂存最多 30 分钟。材料或设置变化、重启后需重新整理。"}</p>}
          <fieldset disabled={!!progress} className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
            {quote.parallel && <label className="flex items-center gap-2">
              <input type="checkbox" checked={parallel} onChange={e=>setParallel(e.target.checked)}/>
              {en ? "Two segments at a time" : "同时整理两段，按原顺序合并"}
            </label>}
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={retryOnce} onChange={e=>setRetryOnce(e.target.checked)}/>
              {en ? "Retry invalid text once per draft (one extra call)" : "正文不合格时自动重试（全程最多额外 1 次）"}
            </label>
          </fieldset>
        </> : selection && !error ? (en ? "Checking scope locally…" : "正在本地核对范围…") :
          (en ? "Nothing is sent until you choose to generate." : "选择成员只会在本地核对范围，点击生成后才发送。")}
      </div>
      {quote && selection && !progress && <MaterialPreview key={quote.digest} selection={selection} digest={quote.digest}/>}
    </> : <p role="status">{en ? "No member can guarantee a read-only turn. Use local excerpts instead."
      : "当前没有能保证只读整理的成员，仍可使用本地摘录。"}</p>}
    {error && <p role="alert" className="break-words text-[var(--text-primary)]">{error}</p>}
    <footer className="flex flex-wrap items-center justify-end gap-3">
      {progress ? <>
        <span role="status" className="mr-auto flex items-center gap-2 tabular-nums">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true"/>
          {en ? "Processing" : "整理中"} {Math.max(1,progress.current)} / {progress.total} · {elapsed}s
        </span>
        <button type="button" className="min-h-10 cursor-pointer rounded-lg border border-[var(--border-strong)] px-4 hover:bg-[var(--bg-hover)]" onClick={stop}>
          {en ? "Stop" : "停止整理"}
        </button>
      </> : <>
        <button type="button" onClick={onCancel} className="min-h-10 cursor-pointer px-2">{t.cancel}</button>
        {eligible && <button type="button" disabled={!quote || !selected} onClick={() => void generate()}
          className="min-h-10 cursor-pointer rounded-lg bg-[var(--accent-primary)] px-4 py-2 font-medium text-[var(--on-primary)] enabled:hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-45">
          {quote?.saved ? (en ? "Resume draft" : "继续整理剩余步骤") : (en ? "Send and generate draft" : "发送并生成草稿")}
        </button>}
      </>}
    </footer>
  </>;
}
