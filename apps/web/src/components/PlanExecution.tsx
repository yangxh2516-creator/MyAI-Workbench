import { useState } from "react";
import { Play, Square, ClipboardCheck } from "lucide-react";
import { planAllowsNext, type PlanExecution, type TaskPlan, type Work } from "@myai/shared/contracts";
import type { AgentInfo, RoomId } from "../lib/api.ts";
import { agentDisplayName } from "../lib/agentTheme.ts";
import { useLang } from "../lib/i18n.tsx";
import type { PlanModel } from "../lib/useTaskPlan.ts";

type Props={model:PlanModel;agents:readonly AgentInfo[]};

// Dependencies always precede their children. If a prerequisite is unchecked,
// remove affected descendants from this grant without selecting anything new.
function choices(plan:TaskPlan,wanted:ReadonlySet<string>) {
  const ready=new Set(plan.steps.filter(planAllowsNext).map(s=>s.id));
  const evidence=new Set(plan.evidence.map(e=>e.id));
  const selected=new Set<string>();
  const rows=plan.steps.map((step,index)=>{
    const unmet=step.depends_on.filter(id=>!ready.has(id));
    const missing=step.run_ids.some(id=>!evidence.has(id));
    const eligible=!missing && !step.paused && !step.ai_done && step.verdict!=="accepted" && !unmet.length;
    if (eligible && wanted.has(step.id)) {
      selected.add(step.id);
      ready.add(step.id);
    }
    return {step,index,unmet,missing,eligible};
  });
  return {rows,selected};
}

export function ExecutionSetup({base,work,room,agents,model}:Props & {base:TaskPlan;work:Work;room:RoomId}) {
  const en=useLang()==="en";
  const members=agents.filter(a=>a.enabled && work.members.includes(a.agent_id) &&
    (room==="main" ? work.members.length>1 : a.agent_id===room) && a.capabilities.canEnforceReadOnly);
  const [id,setId]=useState(members[0]?.agent_id??"");
  const [access,setAccess]=useState<PlanExecution["access_mode"]>("read");
  const [wanted,setWanted]=useState(()=>{
    const first=choices(base,new Set()).rows.find(r=>r.eligible);
    return new Set(first?[first.step.id]:[]);
  });
  const [continuous,setContinuous]=useState(new Set<string>());
  const member=members.find(a=>a.agent_id===id);
  const manual=member && !member.capabilities.allowAutoParticipate;
  const writable=!!work.root_path && (work.write_policy==="workspace_write" || work.write_policy==="full_access")
    && member?.capabilities.canAccessLocalFiles;
  const canFull=writable && work.write_policy==="full_access" && member?.capabilities.authKind!=="api_key";
  const mode=access==="full_access" ? (canFull?"full_access":"read") : access==="write" && writable?"write":"read";
  const {rows,selected}=choices(base,wanted);
  const stages=[...selected].map((step_id,i)=>({step_id,wait_for_review:i===selected.size-1 || !continuous.has(step_id)}));
  const firstGate=stages.findIndex(s=>s.wait_for_review);
  const firstStop=rows.find(r=>r.step.id===stages[firstGate]?.step_id);
  const busy=model.data?.execution?.state==="running" || model.data?.execution?.state==="waiting" || model.data?.execution?.state==="paused";
  function select(ids:Set<string>) {
    const next=choices(base,ids).selected;
    setWanted(next);
    // A new selection cannot silently inherit a skipped gate on a different transition.
    const before=[...selected],after=[...next];
    setContinuous(new Set(after.filter((key,i)=>continuous.has(key) && after[i+1] && after[i+1]===before[before.indexOf(key)+1])));
  }
  function change(key:string,checked:boolean) {
    const next=manual ? new Set<string>() : new Set(selected);
    if (checked) next.add(key); else next.delete(key);
    select(next);
  }
  const roomName=room==="main" ? (en?"Roundtable":"圆桌") : agentDisplayName(room,agents)+(en?" · private":" · 单间");
  if (!members.length) return <p className="plan-caution">{en?"This room needs an enabled member with enforced read-only access.":"当前房间没有能强制只读的可用成员，请切换到支持的成员单间或圆桌。"}</p>;
  return <div className="plan-setup">
    <h3>{base.goal}</h3>
    <p>{en?"Run one step at a time in ":"在"}{roomName}{en?". The AI can mark its own work. Only you can verify it.":"按顺序逐步执行。AI 提交依据后勾选「AI 完成」，「人类核验」始终由你勾选。"}</p>
    <div className="plan-options">
      <label className="plan-field">{en?"Member":"执行成员"}
        <select value={id} onChange={e=>{setId(e.target.value);setAccess("read");setContinuous(new Set());setWanted(new Set());}}>
          {members.map(a=><option key={a.agent_id} value={a.agent_id}>{agentDisplayName(a.agent_id,agents)}{a.remote_host_hint?" · SSH":""}</option>)}
        </select>
      </label>
      <label className="plan-field">{en?"Access for these steps":"本次权限"}
        <select value={mode} onChange={e=>setAccess(e.target.value as PlanExecution["access_mode"])}>
          <option value="read">{en?"Read only":"只读"}</option>
          <option value="write" disabled={!writable}>{en?"Workspace write":"工作区写入"}</option>
          <option value="full_access" disabled={!canFull}>{en?"Full access · this run":"完全权限 · 仅本次"}</option>
        </select>
      </label>
    </div>
    {mode==="write" && <p className="plan-caution">{en?"May change files in ":"允许修改此目录中的文件 · "}{work.root_path}</p>}
    {mode==="full_access" && <p className="plan-caution" role="alert">{en?
      "All selected steps can run commands and change files outside the workspace. Only the desktop can resume this run. Starting directory · ":
      "本次所选步骤均可执行命令、修改工作区外的文件。暂停后只能在电脑端恢复。起始目录 · "}{work.root_path}</p>}
    {!canFull && <p>{en?"Full access requires a bound folder, Full access for this work and a file-capable CLI member.":
      "使用完全权限需绑定工作目录，在输入框旁将本工作设为「完全权限」，并选择支持文件操作的 CLI 成员。"}</p>}
    {manual && <p>{en?"This member allows only one manually selected step.":"该成员仅允许手动点名，每次只能选一步。"}</p>}
    <div className="plan-pick">
      <strong>{en?"Steps":"执行步骤"} · {selected.size}/{rows.length}</strong>
      {!manual && <button type="button" onClick={()=>select(new Set(rows.map(r=>r.step.id)))}>{en?"Select available":"全选可执行步骤"}</button>}
      <button type="button" onClick={()=>select(new Set())}>{en?"Clear":"清空"}</button>
    </div>
    <p>{en?"Uncheck “Wait for me” to start the next selected step immediately after delivery.":"取消「等我核验」后，AI 交付这一步就会继续下一项。最后一步交付后结束本次执行。"}</p>
    <ol className="plan-stages">
      {rows.map(({step,index,eligible,missing,unmet})=>{
        const chosen=selected.has(step.id);
        const name=(index+1)+". "+step.title;
        const hint=step.paused ? (en?"Paused":"已暂停") : step.verdict==="accepted" ? (en?"Verified":"已核验") :
          step.ai_done ? (en?"AI completed":"AI 已完成") : missing ? (en?"Missing evidence":"依据失效") :
          unmet.length ? (en?"Requires step ":"需先选中或核验第 ")+unmet.map(key=>base.steps.findIndex(s=>s.id===key)+1).join(", ")+(en?"":" 步") : "";
        return <li key={step.id} data-selected={chosen||undefined}>
          <label>
            <input type="checkbox" checked={chosen} disabled={!eligible} aria-label={name} onChange={e=>change(step.id,e.target.checked)}/>
            <span>{name}{chosen && step.criteria && <small>{step.criteria}</small>}</span>
          </label>
          {chosen && step.id!==stages.at(-1)?.step_id ? <label className="plan-gate">
            <input type="checkbox" aria-label={(en?"Wait for me after ":"等我核验 · ")+name} checked={!continuous.has(step.id)}
              onChange={e=>{
                const next=new Set(continuous);
                if (e.target.checked) next.delete(step.id); else next.add(step.id);
                setContinuous(next);
              }}/>
            {en?"Wait for me":"等我核验"}
          </label> : <span>{chosen ? (en?"Last step":"最后一步") : hint}</span>}
        </li>;
      })}
    </ol>
    <p>{en?"Sends the room context, plan goal, titles, dependencies, progress and current criteria or return note to this member. Each step uses model quota. Changes, errors and missing reports stop execution.":"会将当前房间上下文、计划目标、各步标题、依赖和进度，以及当前步骤的要求和退回说明发给所选成员。每一步都消耗模型额度。改动计划、执行失败或缺少依据会停止后续执行。"}</p>
    {busy && <p role="alert" className="plan-caution">{en?"Execution already started.":"已有任务在执行或等待核验。"}</p>}
    <footer>
      <span>{firstStop && (firstGate<stages.length-1 ?
        (en?"First review after step ":"首次等待核验 · 第 ")+(firstStop.index+1)+(en?"":" 步") :
        (en?"Run to the end · ":"连续执行 ")+stages.length+(en?" steps":" 步"))}</span>
      <button type="button" className="plan-primary" disabled={busy || model.loadFailed || !member || !stages.length || (!!manual && stages.length>1)}
        onClick={()=>void model.execution({room,agent_id:id,expected_root:work.root_path,access_mode:mode,stages})}>
        <Play/>{mode==="full_access"?(en?"Start with full access":"以完全权限开始执行"):(en?"Allow and start":"允许并开始执行")}
      </button>
    </footer>
  </div>;
}

export function ExecutionStatus({plan,agents,model}:Props & {plan:TaskPlan}) {
  const en=useLang()==="en";
  const exec=plan.execution;
  const waiting=exec?.state==="waiting";
  const current=exec && plan.steps.findIndex(s=>s.id===exec.stages[exec.index]?.step_id);
  const next=exec && plan.steps.findIndex(s=>s.id===exec.stages[exec.index+1]?.step_id);
  if (exec && current!=null && current>=0 && (waiting || exec.state==="running" || exec.state==="paused")) {
    const step=plan.steps[current]!;
    return <div className="plan-execution" data-waiting={waiting||undefined}>
      <div role="status">
        <strong title={step.title}>{agentDisplayName(exec.agent_id,agents)} · {exec.state==="paused"?(en?"Paused before":"暂停在下一步前"):waiting?(en?"Waiting for you":"等你核验"):(en?"Running":"执行中")} · {current+1}. {step.title}</strong>
        <span>{exec.access_mode==="full_access"?(en?"Full access":"完全权限"):exec.access_mode==="read"?(en?"Read only":"只读"):(en?"Workspace write":"工作区写入")} · {
          exec.hold && exec.state!=="paused" ? (en?"Next step on hold":"后续步骤已暂停") : waiting && next!=null && next>=0 ? (en?"Verification starts step ":"核验后自动执行第 ")+(next+1)+(en?"":" 步") :
          (exec.index+1)+"/"+exec.stages.length}</span>
      </div>
      {waiting && <button type="button" disabled={model.saving} onClick={()=>model.open({kind:"step",id:step.id})}>
        <ClipboardCheck/>{en?"Review":"去核验"}</button>}
      {exec.control_id && (exec.hold || exec.index+1<exec.stages.length) &&
        <button type="button" disabled={model.saving} onClick={()=>void model.execution({control_id:exec.control_id!,action:exec.hold?"resume":"pause"})}>
          {exec.hold?(en?"Resume":"恢复后续"):(en?"Hold next step":"暂停后续")}</button>}
      <button type="button" disabled={model.saving} onClick={()=>void model.execution(exec.id)}>
        <Square/>{en?"Stop":"停止执行"}</button>
    </div>;
  }
  const remaining=plan.steps.some(s=>!s.paused && !s.ai_done && s.verdict!=="accepted");
  const check=plan.steps.filter(s=>s.ai_done && s.verdict!=="accepted").length;
  if (!remaining && !check) return null;
  return <div className="plan-execution">
    {exec?.state==="stopped" && <span role="status">{exec.reason}</span>}
    {remaining && <button type="button" disabled={model.loadFailed || model.saving} onClick={()=>model.open({kind:"execute"})}>
      <Play/>{en?"Run plan":"按任务树执行"}</button>}
    {check>0 && <span>{check+(en?" to verify":" 步待你核验")}</span>}
  </div>;
}
