import { useEffect, useRef, useState } from "react";
import {planAllowsNext,type ApiResponse,type ApprovalSteps,type TaskPlan} from "@myai/shared/contracts";
import { api, type AgentInfo, type RoomId } from "../lib/api.ts";
import { agentDisplayName } from "../lib/agentTheme.ts";
import { useLang } from "../lib/i18n.tsx";
import { readDraft, type PlanDraft } from "../lib/planDraft.ts";
import { recoverEditor } from "../lib/planRecovery.ts";
import type { PlanModel } from "../lib/useTaskPlan.ts";

type RecordProps={model:PlanModel;base:TaskPlan;agents:readonly AgentInfo[]};
type Proposal=NonNullable<TaskPlan["proposals"]>[number];
// Reconstruct a partial approval by the original numbering, even after renames,
// reordering, returns or later verification. Do not use today's step index.
function batchReceipts(plan:TaskPlan,item:Proposal) {
  if(item.status!=="approved" || item.proposal.kind!=="batch_complete")return;
  const receipts=new Map<number,boolean>();
  let ids:string[]=[];
  for(const {revision,action} of plan.history){
    if(revision<=item.revision && action.kind==="define")ids=action.steps.map(s=>s.id);
    if(revision>item.revision && action.kind==="ai_complete" && action.run_id===item.run_id)
      receipts.set(ids.indexOf(action.step_id)+1,action.wait_for_review);
  }
  return receipts;
}
function DeliveryReview({base,model,item,items,batch}:{base:TaskPlan;model:PlanModel;item:Proposal;
  items:{step:number;reason:string}[];batch:boolean}){
  const en=useLang()==="en";
  const id=item.message_id;
  const pending=item.status==="pending";
  const receipts=batchReceipts(base,item);
  const [skip,setSkip]=useState<Set<number>>(new Set());
  const [allow,setAllow]=useState<Set<number>>(new Set());
  const ready=new Set(base.steps.filter(planAllowsNext).map(s=>s.id));
  const approvals:ApprovalSteps=[];
  const rows=items.map(({step,reason})=>{
    const current=base.steps[step-1];
    const blocked=current?.depends_on.filter(key=>!ready.has(key)).map(key=>base.steps.findIndex(s=>s.id===key)+1)??[];
    const selected=pending && !!current && !blocked.length && !skip.has(step);
    if(selected){
      const release=current.verdict!=="accepted" && allow.has(step);
      approvals.push({step,wait_for_review:!release});
      if(release)ready.add(current.id);
    }
    const change=(include:boolean,release:boolean)=>{
      const omitted=new Set(skip);
      include?omitted.delete(step):omitted.add(step);
      setSkip(omitted);
      // Recheck any later permissions after a prerequisite changes.
      const next=new Set([...allow].filter(n=>n<step));
      if(include && release)next.add(step);
      setAllow(next);
    };
    const label=(en?"Step ":"第 ")+step+(en?"":" 步");
    return <section key={step} className="plan-delivery-review">
      <label className="draft-step">{pending && batch && <input type="checkbox" disabled={!!blocked.length}
        checked={selected} onChange={e=>change(e.target.checked,false)}/>}
        <strong>{label}{pending && current?" · "+current.title:""}</strong></label>
      {pending && current?.criteria && <small>{current.criteria}</small>}
      <p className="plan-quote">{en?"Evidence · ":"依据 · "}{reason}</p>
      {receipts && <small>{!receipts.has(step)?en?"Not recorded":"本次未记录":
        receipts.get(step)?en?"Recorded · no early release":"已记录 · 未提前放行":
        en?"Recorded · dependent work allowed":"已记录 · 已允许后续先做"}</small>}
      {pending && current && (current.verdict==="accepted"?
        <small>{en?"Keeps your existing verification.":"保留已有的人类核验和备注。"}</small>:
        blocked.length?<small>{en?"Requires verification or permission to continue after step ":"需先核验或允许后续先做的前置步骤 · "}{blocked.join("、")}</small>:
        selected && <label className="draft-step"><input type="checkbox" checked={allow.has(step)}
          onChange={e=>change(true,e.target.checked)}/>{en?"Allow dependent work before verification":"允许依赖这一步的任务先做"}</label>)}
    </section>;
  });
  return <>
    <h3>{batch?(en?"Batch AI completion":"批量申请 AI 完成"):(en?"AI completion request":"完成申请")}</h3>
    {pending && <p>{en?"Only AI completion is recorded. By default dependent work waits for your verification. No work starts here.":
      "只标记 AI 完成，后续任务默认仍需等你核验。允许先做不会自动派单，也不改变写权限。"}</p>}
    {rows}
    {pending && <>
      {approvals.length<items.length && <p role="status">{en?"Unselected steps will need a new request.":"未选或受阻的步骤不会写入，之后需要重新申请。"}</p>}
      <div className="plan-tools plan-decide">
        <button type="button" onClick={()=>void model.resolve(id,"reject")}>{en?"Reject":"拒绝"}</button>
        <button type="button" className="plan-primary" disabled={!approvals.length}
          onClick={()=>void model.resolve(id,"approve",approvals)}>
          {en?"Approve · Mark AI completed":"同意并标记 AI 完成"}{batch?" · "+approvals.length+"/"+items.length:""}
        </button>
      </div>
    </>}
  </>;
}
export function ProposalList({model,base,agents,jump}:RecordProps & {jump:(room:RoomId,id:number)=>void}) {
  const en=useLang()==="en";
  const decisions={approved:en?"Approved":"已同意",rejected:en?"Rejected":"已拒绝",stale:en?"Outdated":"旧版本 · 已失效",pending:en?"Awaiting approval":"待你确认"};
  const screen=model.dialog?.screen;
  const id=screen?.kind==="proposals" ? screen.id : undefined;
  const items=[...(model.data?.proposals ?? [])].filter(p=>!id || p.message_id===id).sort((a,b)=>Number(b.status==="pending")-Number(a.status==="pending"));
  return <div className="plan-records">
    <p>{en?"Only your approval changes the plan. Other suggestions for an older revision expire.":"只有你点同意才会修改计划。计划一旦变更，同一旧版本的其他建议将失效。"}</p>
    {!items.length && <p>{en?"Suggestion unavailable.":"这条建议已不可用。"}</p>}
    {items.map(item=>{
      const p=item.proposal;
      const current=p.kind==="edit"?base.steps[p.step-1]:undefined;
      const pending=item.status==="pending";
      const label=p.kind==="edit" ? (en?"Edit step":"修改步骤") : (en?"Add independent step":"新增独立步骤");
      return <article key={item.message_id}>
        <div className="plan-tools"><strong>{agentDisplayName(item.agent_id,agents)}</strong>
          <span>{decisions[item.status]}</span>
          <button onClick={()=>jump(item.room,item.message_id)}>{en?"View reply":"查看原回复"}</button></div>
        {p.kind==="complete"||p.kind==="batch_complete"?
          <DeliveryReview model={model} base={base} item={item}
            items={p.kind==="complete"?[p]:p.items} batch={p.kind==="batch_complete"}/> : <>
        <h3>{label}{p.kind!=="add" && " · "+(en?"Step ":"第 ")+p.step+(en?"":" 步")}</h3>
        {pending && current && <p className="plan-quote">{current.title}<br/>{current.criteria}</p>}
        <div className="plan-new-value"><strong>{p.title}</strong><div>{p.criteria}</div></div>
        <p>{en?"Reason · ":"依据 · "}{p.reason}</p>
        {pending && <div className="plan-tools plan-decide">
          <button type="button" onClick={()=>void model.resolve(item.message_id,"reject")}>{en?"Reject":"拒绝"}</button>
          <button type="button" className="plan-primary" onClick={()=>void model.resolve(item.message_id,"approve")}>
            {en?"Approve · ":"同意并"}{label}</button>
        </div>}</>}
      </article>;
    })}
  </div>;
}

export function DraftLibrary({model,base,agents}:RecordProps) {
  const en=useLang()==="en";
  const [rows,setRows]=useState<ApiResponse<"planDrafts">>();
  const [selected,select]=useState("");
  const [file,setFile]=useState<File>();
  const upload=useRef<HTMLInputElement>(null);
  const previewing=!!selected||!!file;
  const [draft,setDraft]=useState<PlanDraft>();
  const [error,setError]=useState("");
  const [attempt,retry]=useState(0);
  const [picked,setPicked]=useState(new Set<string>());
  useEffect(()=>{
    let active=true;
    setError("");setDraft(undefined);setPicked(new Set());
    const failed=()=>{if(active)setError(en?"Could not load drafts.":"草稿读取失败。");};
    if(file) {
      const bad=en?"Choose a valid MyAI draft JSON with 1–24 steps.":"请选择包含 1 至 24 步的 MyAI 草稿 JSON 文件。";
      if(file.size>128000)setError(bad);
      else void file.text().then(text=>{
        if(!active)return;
        const plan=readDraft(text);
        if(plan)setDraft(plan);else setError(bad);
      }).catch(failed);
    }
    else if (selected) void api.draftResult(base.work_id,selected).then(result=>{
      if (!active) return;
      const plan=result.status==="completed" && result.content && readDraft(result.content);
      if (plan) setDraft(plan);
      else setError(en?"This record is not a valid plan.":"这条记录缺少可恢复的计划内容。");
    }).catch(failed);
    else void api.planDrafts(base.work_id).then(list=>{if(active)setRows(list);}).catch(failed);
    return ()=>{active=false;};
  },[base.work_id,selected,attempt,en,file]);
  function choose(id:string,checked:boolean) {
    if (!draft) return;
    const next=new Set(picked);
    if (checked) {
      next.add(id);
      for (const s of [...draft.steps].reverse()) if (next.has(s.id)) s.depends_on.forEach(d=>next.add(d));
    } else {
      next.delete(id);
      for (const s of draft.steps) if (s.depends_on.some(d=>!next.has(d))) next.delete(s.id);
    }
    setPicked(next);
  }
  function edit() {
    if (!draft) return;
    if (recoverEditor(base) && !window.confirm(en?"Start from this draft? New edits will replace your local draft.":"改用此草稿？继续编辑会覆盖本机暂存的修改。")) return;
    const steps=base.steps.map(({id,title,criteria,depends_on})=>({id,title,criteria,depends_on}));
    const merged=base.goal ? {...draft,goal:base.goal,steps:[...steps,...draft.steps.filter(s=>picked.has(s.id))]} : draft;
    model.open({kind:"edit",draft:merged});
  }
  return <div className="plan-records">
    {previewing && <button onClick={()=>{select("");setFile(undefined);setDraft(undefined);}}>{en?"Back to drafts":"返回草稿列表"}</button>}
    {!previewing && base.goal && <>
      <input hidden type="file" ref={upload} accept=".json" aria-label={en?"Append draft file":"选择补充草稿文件"}
        onChange={e=>{const item=e.target.files?.[0];e.target.value="";if(item)setFile(item);}}/>
      <button type="button" onClick={()=>upload.current?.click()}>{en?"Append from JSON":"从 JSON 追加步骤"}</button>
    </>}
    {!previewing && <p>{en?"Only this work. Previewing does not run a model or change the plan.":"只显示当前工作。查看和恢复不消耗模型额度，不会修改正式计划。"}</p>}
    {error ? <p role="alert">{error}<button onClick={()=>retry(n=>n+1)}>{en?"Retry":"重试"}</button></p> :
      previewing ? draft ? <>
        <h3>{draft.goal}</h3>
        {file && <p>{en?"Local file · ":"本机文件 · "}{file.name}{en?". The existing goal, IDs and decisions are kept. Confirm dependencies in the editor.":"。保留原目标、步骤和验收记录。请在编辑页检查与原步骤的依赖关系。"}</p>}
        <p>{draft.steps.length}{en?" steps":" 步"}{base.goal && (en?" · Choose steps to append. Prerequisites are selected with them.":" · 已有正式计划。选择要追加的步骤，自动带上前置依赖。")}</p>
        {draft.steps.map((s,i)=><label key={s.id} className="draft-step">
          {!!base.goal && <input type="checkbox" checked={picked.has(s.id)} onChange={e=>choose(s.id,e.target.checked)}/>}
          <span><strong>{i+1}. {s.title}</strong>{base.steps.some(step=>step.title===s.title) &&
            <small className="plan-caution">{en?"A step with this name already exists.":"已有同名步骤，请核对是否重复。"}</small>}
            <small>{s.criteria}</small></span></label>)}
        {base.steps.length+picked.size>50 && <p role="alert">{en?"Limit of 50 steps exceeded.":"合并后超过 50 步，请减少选择。"}</p>}
        <footer><button type="button" className="plan-primary" disabled={!!base.goal && (!picked.size || base.steps.length+picked.size>50)}
          onClick={edit}>{base.goal ? (en?"Preview additions":"追加并检查")+" · "+picked.size : en?"Continue editing":"继续编辑"}</button></footer>
      </> : <p role="status">{en?"Loading…":"正在读取…"}</p> :
      rows ? rows.length ? rows.map(r=><button key={r.run_id} type="button" className="draft-record" onClick={()=>select(r.run_id)}>
        <span><strong>{agentDisplayName(r.agent_id,agents)}{r.step_count && " · "+r.step_count+(en?" steps":" 步")}{r.legacy && (en?" · Legacy":" · 旧版")}</strong>
          <small>{new Date(r.at).toLocaleString(en?"en":"zh-CN")} · {r.size.toLocaleString()}{en?" chars":" 字符"}</small></span>
        {en?"Preview":"预览"}</button>) : <p>{en?"No completed drafts yet.":"当前工作还没有已完成的草稿。"}</p> : <p>{en?"Loading…":"正在读取…"}</p>}
  </div>;
}
