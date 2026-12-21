import { useEffect, useState } from "react";
import { Check, Pause } from "lucide-react";
import type {Message} from "@myai/shared/contracts";
import {api} from "../lib/api.ts";
import {useLang} from "../lib/i18n.tsx";
import "../styles/decision.css";

type Props={message:Message;choices:{id:string;label:string}[];readOnly:boolean};

export function DecisionPanel({message,choices,readOnly}:Props) {
  const en=useLang()==="en";
  const [local,setLocal]=useState<Message>();
  const [draft,setDraft]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [now,setNow]=useState(Date.now);
  const current=message.chosen_choice_id ? message : local ?? message;
  const card=current.decision_card!;
  const {mode,state,question,deadline}=card;
  const selected=card.answer || choices.find(c=>c.id===current.chosen_choice_id)?.label;
  const remaining=deadline ? Math.max(0,Math.ceil((deadline-now)/1000)) : 0;
  const clock=Math.floor(remaining/60)+":"+String(remaining%60).padStart(2,"0");
  useEffect(()=>{
    if(!deadline) return;
    const timer=window.setInterval(()=>setNow(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[deadline]);
  async function submit(action:"pause"|"reply"|"choice",id?:string) {
    if(busy||readOnly) return;
    setBusy(true);
    setError("");
    try {
      const saved=action==="choice" ? await api.choose(message.work_id,message.id,id!) :
        await api.respondCard(message.work_id,message.id,action==="reply"?draft.trim():undefined);
      setLocal(saved);
    } catch(e) {setError(String(e));}
    finally {setBusy(false);}
  }
  const title=mode==="suggestion" ? (en?"Suggestion":"普通建议") :
    mode==="important" ? (en?"Important decision":"重要决策") : (en?"Confirmation required":"必须确认");
  return <section className="decision-panel" aria-label={title} onClick={e=>e.stopPropagation()}>
    <header>
      <strong>{title}</strong>
      {!selected && (deadline ? <>
        <span role="timer">{clock} {remaining===0 ? (en?"Resolving…":"处理中…") :
          mode==="suggestion" ? (en?"until AI selects the recommendation":"后 AI 采用推荐项") :
            (en?"until paused":"后暂缓此项")}</span>
        {!readOnly && <button type="button" disabled={busy} onClick={()=>void submit("pause")}>
          <Pause size={12}/>{en?"Stop timer":"停止计时"}</button>}
      </> : <span>{state==="paused" ? (en?"Paused · awaiting you":"已暂缓 · 等你决定") :
        (en?"Waiting for your reply":"等你回复，不自动选择")}</span>)}
    </header>
    <h4>{question}</h4>
    {card.reason && <p>{card.recommended && <b>{en?"Recommended · ":"推荐 · "}{choices.find(c=>c.id===card.recommended)?.label}　</b>}{card.reason}</p>}
    {selected ? <div className="decision-result"><Check size={15}/>
      {state==="automatic" ? (en?"AI chose on timeout":"AI 超时自主选择") : (en?"You answered":"人类已答复")} · {selected}
      {card.decided_at && <time title={new Date(card.decided_at).toLocaleString()}>{new Date(card.decided_at).toLocaleTimeString(en?"en":"zh-CN",{hour:"2-digit",minute:"2-digit"})}</time>}
    </div> : !readOnly && <>
      <p>{en ? "Your reply keeps the original task’s access within current work permissions. Automatic answers are read-only."
        : "手动答复沿用原任务权限，受当前工作权限限制。超时自动选择只读。"}</p>
      <div className="decision-options">{choices.map(c=><button type="button" key={c.id}
        disabled={busy} data-preferred={c.id===card.recommended}
        onClick={()=>void submit("choice",c.id)}>{c.label}</button>)}</div>
      <form onSubmit={e=>{e.preventDefault();if(draft.trim()) void submit("reply");}}>
        <input aria-label={en?"Other answer":"其他意见"} placeholder={en?"Write another answer":"输入其他意见"}
          value={draft} maxLength={4000} onChange={e=>setDraft(e.target.value)}/>
        <button disabled={busy || !draft.trim()}>{en?"Reply":"回复"}</button>
      </form>
      {error && <p role="alert">{error}</p>}
    </>}
  </section>;
}
