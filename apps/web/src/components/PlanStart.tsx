import { useEffect, useRef, useState } from "react";
import { GitBranch, Plus } from "lucide-react";
import type { Work } from "@myai/shared/contracts";
import { api, type AgentInfo } from "../lib/api.ts";
import type { ActivityGroup } from "../lib/activityGraph.ts";
import { draftPrompt, readDraft, type PlanScope, type PlanDraft } from "../lib/planDraft.ts";
import { useLang } from "../lib/i18n.tsx";

type Ticket={room:string;run:string;scope:PlanScope;roundtable:boolean};
// Only keep identifiers across drawer remounts. Never persist the reply or auto-send again.
const requests=new Map<string,Promise<Ticket>>();

const draftKey=(work:string)=>"myai.plan.run."+work;
function restore(work:string):Promise<Ticket>|undefined {
  if(requests.has(work)) return requests.get(work);
  try {
    const saved=JSON.parse(sessionStorage.getItem(draftKey(work)) ?? "null");
    if(typeof saved?.run==="string" && typeof saved.room==="string") return Promise.resolve(saved);
  } catch { /* Session storage can be disabled. */ }
}
export function discardDraft(work:string) {
  requests.delete(work);
  try {sessionStorage.removeItem(draftKey(work));} catch { /* optional */ }
}

export function PlanStart({work,agents,groups,edit}:{work:Work;agents:readonly AgentInfo[];groups:ActivityGroup[];edit:(draft?:PlanDraft)=>void}) {
  const en=useLang()==="en";
  const members=agents.filter(a=>a.enabled && work.members.includes(a.agent_id));
  const [agent,choose]=useState(members[0]?.agent_id ?? "");
  const [scope,setScope]=useState<PlanScope>("project");
  const [focus,setFocus]=useState("");
  const file=useRef<HTMLInputElement>(null);
  const [importError,setImportError]=useState("");
  const [request,setRequest]=useState(()=>restore(work.id));
  const [ticket,setTicket]=useState<Ticket>();
  const [draft,setDraft]=useState<PlanDraft>();
  const [error,setError]=useState("");
  const [tries,retry]=useState(0);
  const selected=members.find(a=>a.agent_id===agent) ?? members[0];
  const run=ticket && groups.flatMap(g=>g.runs).find(r=>r.id===ticket.run && r.work_id===work.id && r.room===ticket.room);
  const status=run?.status;
  const count=ticket?.roundtable ? run?.trace?.notes_count :
    run?.trace?.input_count==null ? null : run.trace.input_count;
  const roundtable=work.members.length>1;
  function send() {
    if(!selected || request || requests.has(work.id)) return;
    const room=selected.agent_id;
    const pending=api.sendMessage(work.id,{mode:"room",room,content_md:draftPrompt(en,scope,focus),plan_scope:scope,
      access_mode:"read",include_cross_room_notes:roundtable}).then(({runs})=>{
        const run=runs.find(r=>r.room===room && r.work_id===work.id && r.agent_id===room);
        if(!run) throw Error(en?"No draft ID.":"未收到起草运行编号。");
        const ticket={room,run:run.id,scope,roundtable};
        try {sessionStorage.setItem(draftKey(work.id),JSON.stringify(ticket));} catch { /* optional */ }
        return ticket;
      });
    requests.set(work.id,pending);
    setRequest(pending);
  }
  useEffect(()=>{
    let current=true;
    request?.then(t=>{if(current)setTicket(t);},e=>{if(current)setError(String(e));});
    return ()=>{current=false;};
  },[request]);
  useEffect(()=>{
    if(!ticket || draft) return;
    if(!work.members.includes(ticket.room)) {
      setError(en?"Planner no longer belongs to this work.":"起草成员已离开这项工作。");
      return;
    }
    let current=true;
    let timer:number|undefined;
    const fetchResult=async()=>{
      try {
        const reply=await api.draftResult(work.id,ticket.run);
        if(!current) return;
        if(["running","starting","queued"].includes(reply.status)) {
          setError("");
          timer=window.setTimeout(fetchResult,1500);
          return;
        }
        if(reply.status!=="completed" || !reply.content) {
          setError(reply.error || (en?"Draft interrupted.":"本次起草未完成。"));
          return;
        }
        const plan=readDraft(reply.content);
        if(plan) {setError("");setDraft(plan);}
        else setError(en?"Invalid draft. Enter steps manually.":"草稿格式不符合要求，可手动填写步骤。");
      } catch(e) {if(current)setError(String(e));}
    };
    void fetchResult();
    return ()=>{current=false;window.clearTimeout(timer);};
  },[ticket,status,work.id,work.members,en,tries,draft]);
  function reset() {
    discardDraft(work.id);
    setRequest(undefined);setTicket(undefined);setError("");setDraft(undefined);
  }
  return <div className="plan-start">
    <GitBranch size={20}/>
    <h3>{en?"What do you want to deliver?":"这项工作要交付什么？"}</h3>
    <p>{en?"Define steps and dependencies, then link replies for acceptance.":"把目标拆成步骤，标出前置依赖。每一步都能关联回复，单独验收或退回。"}</p>
    <button type="button" className="plan-manual" onClick={()=>edit()}><Plus/>{en?"Create a plan":"新建计划"}</button>
    <input hidden ref={file} type="file" accept=".json" aria-label={en?"Plan file":"计划文件"} onChange={async e=>{
      const item=e.target.files?.[0];
      e.target.value="";
      if(!item) return;
      setImportError("");
      try {
        const plan=item.size<=128000 && readDraft(await item.text());
        if(plan) {edit(plan);return;}
      } catch { /* Show the same actionable message for unreadable files. */ }
      setImportError(en?"Choose a valid MyAI draft JSON with 1–24 steps.":"请选用包含 1 至 24 步的 MyAI 计划草稿 JSON 文件。");
    }}/>
    <button type="button" className="plan-import" onClick={()=>file.current?.click()}>{en?"Import JSON":"导入草稿"}</button>
    {importError && <p role="alert">{importError}</p>}
    {!!(selected || request) && <div className="plan-assist">
      <strong>{en?"Draft from discussion":"从讨论起草"}</strong>
      {!request ? <>
        <div className="plan-scope" role="group" aria-label={en?"Scope":"起草范围"}>
          {(["project","recent"] as const).map(key=><button key={key} type="button" aria-pressed={scope===key}
            onClick={()=>setScope(key)}>{key==="project" ? en?"Whole project":"整个项目" : en?"Recent topic":"近期讨论"}</button>)}
        </div>
        <p>{scope==="project" ? en?"Selects earlier agreements, pending milestones and later changes.":"回看早期约定、未完成的阶段和后续修正。"
          :en?"Uses the latest discussion only.":"只看最近一个话题。"}
          {roundtable ? en?" Uses visible roundtable excerpts without private chats.":"摘选可见的圆桌发言，不带单间历史。"
            :en?" Uses excerpts from this room.":"从本单间历史中摘选。"}
          {work.rigor_level!=="L0" && (en?" Includes the board.":"同时参考黑板。")}</p>
        <textarea rows={2} maxLength={300} value={focus} onChange={e=>setFocus(e.target.value)}
          aria-label={en?"Optional focus":"整理重点（可选）"} placeholder={en?"Optional focus, e.g. remaining features":"可选，例：只列已定但还没做的功能"}/>
        <p>{en?"One read-only run uses quota. Nothing is posted to chat. Review before saving.":"独立只读起草，消耗一次 AI 额度，不写入聊天。确认后才建立计划。"}</p>
        <div><select aria-label={en?"Planner":"起草成员"} value={selected?.agent_id} onChange={e=>choose(e.target.value)}>
          {members.map(a=><option key={a.agent_id} value={a.agent_id}>{a.label}</option>)}
        </select>
        <button type="button" onClick={send}>{en?"Draft with AI":"请 AI 起草"}</button></div>
      </> : <>
        {ticket && <p>{ticket.scope==="project" ? en?"Whole project":"整个项目" : en?"Recent topic":"近期讨论"}
          {count!=null && (en?" · "+count+" excerpts":" · 摘录 "+count+" 条"+(ticket.roundtable?"圆桌发言":"单间发言"))}</p>}
        {error ? <p role="alert">{error}</p> : draft ? <>
          <p>{draft.goal}</p><ol>{draft.steps.map(s=><li key={s.id}>{s.title}</li>)}</ol>
          <button type="button" onClick={()=>edit(draft)}>{en?"Review draft":"检查并编辑草稿"}</button>
        </> : <p role="status">{ticket?.room} {en?"Preparing draft…":"正在起草…"}</p>}
        {ticket && !draft && (!status || status==="completed") && <button type="button" onClick={()=>{setError("");retry(n=>n+1);}}>{en?"Refresh":"刷新结果"}</button>}
        {(error || draft || ticket && !status) && <button type="button" onClick={reset}>{en?"Dismiss":"忽略本次草稿"}</button>}
      </>}
    </div>}
  </div>;
}
