import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessagesSquare, Minus, X } from "lucide-react";
import { api, type AgentInfo, type RoomId } from "../lib/api.ts";
import { useLang } from "../lib/i18n.tsx";
import "../styles/side-chat.css";

type Exchange = {question:string;answer:string;context_count:number};

export function SideChat({workId,room,agents,preferred,initial,mini,setMini,close}:{
  workId:string; room:RoomId; agents:readonly AgentInfo[]; preferred?:string;
  initial:string; mini:boolean; setMini:(v:boolean)=>void; close:()=>void;
}) {
  const en=useLang()==="en";
  const members=agents.filter(a=>a.enabled && (room==="main" || room===a.agent_id));
  const eligible=members.filter(a=>a.capabilities.canEnforceReadOnly);
  const [target,setTarget]=useState(()=>
    (preferred && eligible.some(a=>a.agent_id===preferred) ? preferred : eligible[0]?.agent_id) ?? "");
  const [recent,setRecent]=useState(true);
  const [draft,setDraft]=useState(initial);
  const [history,setHistory]=useState<Exchange[]>([]);
  const [pending,setPending]=useState("");
  const [error,setError]=useState("");

  const job=useRef<AbortController|null>(null);
  const log=useRef<HTMLDivElement>(null);
  const input=useRef<HTMLTextAreaElement>(null);
  const allowed=eligible.some(a=>a.agent_id===target);
  useEffect(()=>()=>{ job.current?.abort(); job.current=null; },[]);
  useEffect(()=>{ if(!mini) input.current?.focus(); },[mini]);
  useEffect(()=>{
    if(log.current) log.current.scrollTop=log.current.scrollHeight;
  },[history,pending,mini,error]);
  const submit=async()=>{
    const question=draft.trim();
    if(job.current || !allowed || !question || question.length>4000) return;
    const request=new AbortController();
    job.current=request;
    setError(""); setPending(question);
    try {
      const result=await api.sideQuestion({work_id:workId,room,agent_id:target,question,
        include_recent:recent,history:history.slice(-2).map(({question,answer})=>({question,answer:answer.slice(0,6000)}))
      },request.signal);
      if(request.signal.aborted) return;
      setHistory(prev=>[...prev.slice(-9),{question,...result}]);
      setDraft("");
    } catch(err) {
      if(!request.signal.aborted) setError(err instanceof Error?err.message:String(err));
    } finally {
      if(job.current===request){ job.current=null; setPending(""); }
    }
  };
  const title=en?"Side chat":"旁聊";
  return createPortal(<div className="side-chat" role="dialog" data-mini={mini} aria-label={title} data-popup
    onKeyDown={e=>{e.stopPropagation(); if(e.key==="Escape" && !e.nativeEvent.isComposing) setMini(!mini);}}>
    <div className="side-head">
      <button type="button" onClick={()=>setMini(!mini)} aria-expanded={!mini}>
        <MessagesSquare size={17}/>{title}
        <span>{pending?(en?"Answering…":"回答中…"):error?(en?"Retry":"待重试"):history.length?(en?"Answered":"已答复"):(en?"Read only":"只读")}</span>
      </button>
      {!mini && <button type="button" aria-label={en?"Minimize":"收起旁聊"} onClick={()=>setMini(true)}><Minus size={16}/></button>}
      <button type="button" title={en?"Close and clear":"关闭并清空旁聊"} onClick={close}><X size={16}/></button>
    </div>
    {!mini && <>
      <div className="side-options">
        <select aria-label={en?"Responder":"回答成员"} value={allowed?target:""} disabled={!!pending}
          onChange={e=>{setTarget(e.target.value); setHistory([]); setError("");}}>
          {!allowed && <option value="" disabled>{en?"Choose member":"选择成员"}</option>}
          {members.map(a=><option key={a.agent_id} value={a.agent_id} disabled={!a.capabilities.canEnforceReadOnly}>
            {a.label}{!a.capabilities.canEnforceReadOnly && (en?" · Read-only unavailable":" · 无法强制只读")}
          </option>)}
        </select>
        <label><input type="checkbox" checked={recent} disabled={!!pending} onChange={e=>setRecent(e.target.checked)}/>
          {en?"Include up to 4 room excerpts":"附本房间最多 4 条摘录"}</label>
      </div>
      <p>{!allowed?(en?"Read-only unavailable. Choose an eligible member.":"当前引擎不能保证只读，请选择支持只读的成员。"):
        en?"Separate request. No tools or relay. Uses quota. Last two Q&As follow. Close, change member or room to clear.":
        "独立问答，另计额度。不读文件、不接力。追问附最近两轮，关闭或切换成员、房间后清空。"}</p>
      <div className="side-log" ref={log} role="log">
        {history.map(({question,answer,context_count},i)=><div key={i}>
          <div className="side-q">{question}</div><div>{answer}</div>
          <small>{en?"Room excerpts":"本轮房间摘录"} · {context_count}</small>
        </div>)}
        {pending && <div role="status">{en?"Waiting for reply…":"正在旁聊，主任务不受影响…"}</div>}
        {error && <div role="alert">{error}</div>}
      </div>
      <form onSubmit={e=>{e.preventDefault();void submit();}}>
        <textarea aria-label={title} ref={input} value={draft} maxLength={4000} readOnly={!!pending}
          placeholder={en?"Ask without interrupting…":"顺便问一句…"} onChange={e=>setDraft(e.target.value)}
          onKeyDown={e=>{if(e.key==="Enter" && !e.shiftKey && !e.nativeEvent.isComposing){e.preventDefault();void submit();}}}/>
        {pending?<button key="cancel" type="button" onClick={()=>job.current?.abort()}>{en?"Stop":"停止旁聊"}</button>:
          <button key="send" type="submit" disabled={!allowed || !draft.trim() || draft.length>4000}>{en?"Ask":"提问"}</button>}
      </form>
    </>}
  </div>,document.body);
}
