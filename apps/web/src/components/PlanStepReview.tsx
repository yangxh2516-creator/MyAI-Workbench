import { proposalRequest } from "../lib/planRecovery.ts";
import { PlanAttempt } from "./PlanAttempt.tsx";
import type { PlanActions } from "./TaskPlanPanel.tsx";
import { useState } from "react";
import { planAllowsNext, type Run, type TaskPlan } from "@myai/shared/contracts";
import type { PlanModel } from "../lib/useTaskPlan.ts";
import type { AgentInfo, RoomId } from "../lib/api.ts";
import { agentDisplayName } from "../lib/agentTheme.ts";
import { useLang, useT } from "../lib/i18n.tsx";
import { statusLabel } from "../lib/runLabels.ts";

export type StepProps = {
  actions?:PlanActions;
  model:PlanModel;
  base:TaskPlan;
  step:TaskPlan["steps"][number];
  available:Run[];
  agents:readonly AgentInfo[];
  jump:(room:RoomId,id:number)=>void;
};

export function PlanStepReview({model,base,step,available,agents,jump,actions}:StepProps) {
  const en=useLang()==="en", t=useT();
  const [note,setNote]=useState("");
  const [chosen,setChosen]=useState("");
  const [removing,setRemoving]=useState("");
  const [expanded,setExpanded]=useState(step.run_ids.at(-1));
  const events:TaskPlan["history"]=[];
  for (const entry of base.history) {
    const a=entry.action;
    if (a.kind==="archive" || (a.kind==="define" && !a.steps.some(s=>s.id===step.id))) events.length=0;
    else if ("step_id" in a && a.step_id===step.id && (a.kind==="return" || a.kind==="accept" || a.kind==="manual_complete")) events.push(entry);
  }
  const returns=events.filter(e=>e.action.kind==="return").length;
  const evidence=new Map(base.evidence.map(r=>[r.id,r]));
  const last=evidence.get(step.run_ids.at(-1) ?? "");
  const unmet=base.steps.filter(s=>step.depends_on.includes(s.id) && !planAllowsNext(s));
  const missing=step.run_ids.some(id=>!evidence.has(id));
  const waiting=unmet.length ? (en?"Waiting for ":"等待验收前置步骤 · ")+unmet.map(s=>s.title).join(" / ")
    : missing ? (en?"Unlink unavailable evidence before accepting.":"请先解除已失效的关联。")
    : !step.run_ids.length ? "" : last?.status!=="completed" || !last.reply_id ? (en?"Link a completed reply before accepting.":"验收前请关联一条已完成的回复。") : "";
  const affected=new Set([step.id]);
  for (const s of base.steps) if (s.depends_on.some(id=>affected.has(id))) affected.add(s.id);
  const recheck=base.steps.filter(s=>affected.has(s.id) && (s.verdict==="accepted" || s.ai_done));
  const exec=model.data?.execution;
  const current=exec && exec.stages[exec.index]?.step_id===step.id;
  const gate=current && exec?.state==="waiting" && !exec.hold;
  const running=current && exec?.state==="running";
  const next=gate && base.steps.find(s=>s.id===exec?.stages[exec.index+1]?.step_id);
  const candidates=available.filter(r=>!step.run_ids.includes(r.id)).sort((a,b)=>(b.ended_at??0)-(a.ended_at??0));
  const time=(at:number)=>new Date(at).toLocaleString(en?"en":"zh-CN",{year:"numeric",month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
  const name=(id:string)=>agentDisplayName(id,agents);
  return <div className="plan-review">
    <h3>{step.title}</h3>
    {!!step.criteria && <p>{step.criteria}</p>}
    {step.ai_done && <div className="plan-report">
      <strong>{en?"AI completed":"AI 已完成"} · {time(step.ai_done.at)}</strong>
      <p>{step.ai_done.note}</p>
      {step.verdict!=="accepted" && <span>{step.ai_done.wait_for_review
        ? en?"Your verification is required before dependent work.":"后续依赖这一步的任务需要等你核验。"
        : en?"Other steps may proceed before your verification.":"已允许后续步骤先做，你仍可核验或退回。"}</span>}
    </div>}
    {!!step.note && <p className="plan-quote">{step.verdict==="returned"?(en?"Returned":"上次退回"):(en?"Accepted":"已验收")} · {step.note}</p>}
    <div className="plan-tools">
      <strong>{running ? (en?"Running":"执行中") : step.paused ? (en?"Paused":"已暂停") : step.verdict==="accepted" ? (en?"Done":"已完成") :
        step.ai_done ? (en?"Awaiting verification":"待人类核验") : step.verdict==="returned" ? (en?"Returned":"已退回") : (en?"Open":"未完成")}</strong>
      <span>{en?"Returns for rework":"退回返工"} · {returns}</span>
      {step.verdict!=="accepted" && <button type="button" disabled={!!note||!!chosen||!!removing}
        onClick={()=>void model.save({kind:step.paused?"resume":"pause",step_id:step.id},step.id)}>
        {step.paused ? (en?"Resume step":"恢复步骤") : (en?"Pause step":"暂停步骤")}</button>}
      {step.ai_done?.wait_for_review && step.verdict==="open" && !step.paused && !waiting &&
        exec?.state!=="running" && exec?.state!=="waiting" && exec?.state!=="paused" &&
        <button type="button" disabled={!!note||!!chosen||!!removing}
          onClick={()=>void model.save({kind:"allow_next",step_id:step.id},step.id)}>
          {en?"Allow dependent steps before verification":"允许后续先做"}</button>}
    </div>
    {actions && !step.paused && !running && !step.ai_done && <div className="plan-tools">
      <button type="button" disabled={!!note||!!chosen||!!removing} onClick={()=>{
        model.close();actions.retry(actions.room,proposalRequest(base,base.steps.indexOf(step)+1,en));
      }}>{step.verdict==="accepted" ? en?"Request AI evidence":"请 AI 补交完成依据" : en?"Ask AI to check and mark done":"请 AI 检查并打勾"}</button>
      <span>{en?"Sending allows AI to mark this step done with evidence. You control verification.":"发送后允许 AI 凭依据打第一个勾。人类核验仍由你决定。"}</span>
    </div>}
    {step.paused && <p>{en?"Excluded from next steps. Active conversations continue.":"已从下一步中跳过。进行中的对话不会停止，恢复后可继续关联和验收。"}</p>}
    {!!events.length && <details><summary>{en?"Decision history":"验收记录"} · {events.length}</summary>
      {events.map(({action:a,at,revision})=><p key={revision}>{time(at)} · {a.kind==="return" ? (en?"Returned":"退回") :
        a.kind==="manual_complete" ? (en?"Manual":"手动完成") : (en?"Accepted":"验收通过")} {"note" in a && a.note}</p>)}
    </details>}
    {!step.run_ids.length && <p>{en?"No linked run. Participants and outputs are unknown.":"未关联运行，无法确认执行成员、输入或产出。"}</p>}
    <h4>{en?"Linked attempts":"已关联的运行"} · {step.run_ids.length}</h4>
    {step.run_ids.map((id,i)=>{
      const r=evidence.get(id);
      return <div key={id}><div className="plan-attempt">
        <button type="button" disabled={!r?.reply_id} title={id} onClick={()=>r?.reply_id && jump(r.room,r.reply_id)}>
          <strong>{i+1}. {r ? name(r.agent_id)+" · "+statusLabel(r.status,t) : (en?"Unavailable":"已不可用")}</strong>
          <span>{r?time(r.at)+" · "+(r.room==="main"?t.taskTreeMainLane:t.taskTreeSoloLane):id.slice(0,12)}</span>
        </button>
        {r && <button aria-expanded={expanded===id} onClick={()=>setExpanded(expanded===id ? undefined : id)}>
          {expanded===id ? (en?"Collapse":"收起") : (en?"Details":"详情")}</button>}
        {!step.paused && (removing===id ? <>
          <button type="button" onClick={()=>setRemoving("")}>{en?"Cancel":"取消"}</button>
          <button type="button" className="plan-caution" onClick={()=>void model.save({kind:"unlink",step_id:step.id,run_id:id},step.id)}>
            {en?"Confirm unlink":"确认解除"}</button>
        </> : <button type="button" onClick={()=>setRemoving(id)}>{en?"Unlink":"解除关联"}</button>)}
        </div>
        {r && expanded===id && <PlanAttempt run={r} {...{model,base,step,agents,jump,actions}}/>}
      </div>;
    })}
    {!step.paused && <>
    {candidates.length>0 ? <div className="plan-row plan-picker">
      <select aria-label={en?"Select run":"选择运行"} value={chosen} onChange={e=>setChosen(e.target.value)}>
        <option value="">{en?"Select a loaded run…":"选择已加载的运行…"}</option>
        {candidates.map(r=><option key={r.id} value={r.id}>
          {name(r.agent_id)} · {time(r.ended_at!)} · {statusLabel(r.status,t)} · {r.trace?.title?.slice(0,30) || r.id.slice(0,8)}
        </option>)}
      </select>
      <button type="button" disabled={!chosen} onClick={()=>void model.save({kind:"link",step_id:step.id,run_id:chosen},step.id)}>
        {en?"Link":"关联"}
      </button>
    </div> : <p>{en?"Load earlier runs or wait for a reply to link more evidence.":"可展开更早记录，或等新回复完成后再关联。"}</p>}
    {!!recheck.length && <p className="plan-caution">{en?"Changing evidence or returning reopens":"变更关联或退回后需要重新验收"} · {recheck.map(s=>s.title).join(" / ")}</p>}
    <label className="plan-field">{en?"Decision note":"验收说明"}
      <textarea value={note} maxLength={500} rows={2} placeholder={en?"Required for a return":"退回时请说明原因"} onChange={e=>setNote(e.target.value)}/>
    </label>
    {waiting && <p className="plan-caution">{waiting}</p>}
    <p className={next?"plan-caution":undefined}>{next ? (en?"Verification starts the next authorized step · ":"核验后将自动执行下一步 · ")+next.title
      : running ? (en?"Wait for the AI to finish or stop execution.":"请等本步交付，或先停止执行。")
      : step.verdict==="returned"
      ? (en?"Accepting now changes your decision on the same reply. Link any revised reply first.":"当前仍是退回时的回复。直接通过会改判这份结果，如已返工请先关联新回复。")
      : (en?"This records your decision only. No new run will start.":"这里只记录你的决定。退回后可自行派单，再把新回复关联到本步骤。")}</p>
    <footer>
      <button type="button" disabled={!note.trim() || !step.run_ids.length || !!chosen || !!removing} onClick={()=>void model.save({kind:"return",step_id:step.id,note})}>
        {en?"Return":"退回修改"}
      </button>
      <button type="button" className="plan-primary" disabled={!!running||!!waiting||!!chosen||!!removing||step.verdict==="accepted"}
        onClick={()=>void model.save({kind:step.run_ids.length?"accept":"manual_complete",step_id:step.id,note})}>
        {gate ? (en?"Verify and continue":"核验通过并继续") : step.verdict==="accepted" ? (en?"Completed":"已完成") : !step.run_ids.length ? (en?"Mark done":"手动完成") : en?"Accept step":"验收通过"}
      </button>
    </footer></>}
  </div>;
}
