import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, ClipboardCheck, FileClock, History, ListPlus, MessagesSquare, PencilLine, Plus, QrCode, Smartphone, Workflow, X } from "lucide-react";
import { discardDraft, PlanStart } from "./PlanStart.tsx";
import type { ActivityGroup } from "../lib/activityGraph.ts";
import type { Work, Run, TaskPlan } from "@myai/shared/contracts";
import type { AgentInfo, RoomId } from "../lib/api.ts";
import type { PlanModel } from "../lib/useTaskPlan.ts";
import { useLang } from "../lib/i18n.tsx";
import { agentDisplayName } from "../lib/agentTheme.ts";
import { PlanGraph } from "./PlanGraph.tsx";
import { ExecutionSetup, ExecutionStatus } from "./PlanExecution.tsx";
import { PhoneSharing } from "../mobile/PhoneSharing.tsx";
import { MobilePreview } from "../mobile/MobilePreview.tsx";
import { DraftLibrary, ProposalList } from "./PlanRecords.tsx";
import { proposalRequest, recoverEditor } from "../lib/planRecovery.ts";
import {Rehearsal} from "./Rehearsal.tsx";
import {targetStep,type PlanJump} from "../lib/planJump.ts";
import {PlanContext} from "./PlanContext.tsx";
import { PlanEditor } from "./PlanEditor.tsx";
import { PlanStepReview } from "./PlanStepReview.tsx";
import "../styles/task-plan.css";

export type PlanActions = {
  room:RoomId;
  proposal?:number;consumed?:()=>void;
  quotas?:ReadonlyMap<string,import("../lib/api.ts").AgentQuotaSummary>;
  recovery?:()=>void;
  locate?:PlanJump;located?:()=>void;
  health?:ReadonlyMap<string,import("../lib/api.ts").AgentHealth>;
  catalogs?:ReadonlyMap<string,import("../lib/modelAdvice.ts").Catalog>;
  fork:(room:RoomId,id:number)=>void;
  retry:(room:RoomId,text:string)=>void;
  diff:(run:string)=>void;
};
type Props = {
  model:PlanModel;
  tree:boolean;
  messages?:ReadonlyMap<number,import("@myai/shared/contracts").Message>;
  work:Work;
  groups:ActivityGroup[];
  available:Run[];
  agents:readonly AgentInfo[];
  actions?:PlanActions;
  onMessage?:(room:RoomId,id:number)=>void;
  onRoom:(room:RoomId)=>void;
};

function PlanHistory({plan}:{plan:TaskPlan}) {
  const en=useLang()==="en";
  const titles=new Map<string,string>();
  const entries=plan.history.map(e=>{
    const a=e.action;
    if (a.kind==="define") {
      titles.clear();
      a.steps.forEach((s,i)=>titles.set(s.id,(i+1)+". "+s.title));
    }
    const label={
      pause:en?"Paused":"暂停步骤",resume:en?"Resumed":"恢复步骤",
      define:en?"Plan saved":"保存计划",archive:en?"Archived":"归档计划",link:en?"Linked":"关联运行",
      ai_complete:en?"AI completed":"AI 完成",
      manual_complete:en?"Manually completed":"手动完成",reopen:en?"Reopened":"取消完成",
      allow_next:en?"Dependent steps allowed":"允许后续先做",
      unlink:en?"Unlinked":"解除关联",accept:en?"Accepted":"验收通过",return:en?"Returned":"退回修改",
    }[a.kind];
    return <li key={e.revision}>
      <small>v{e.version} · {new Date(e.at).toLocaleString(en?"en":"zh-CN")}</small>
      <strong>{label}{"step_id" in a && " · "+titles.get(a.step_id)}</strong>
      {"run_id" in a && <span title={a.run_id}>{a.run_id.slice(0,12)}</span>}
      {"note" in a && a.note && <p>{a.note}</p>}
      {a.kind==="define" && <details>
        <summary>{a.goal}</summary>
        {a.steps.map((s,i)=><p key={s.id}>{i+1}. {s.title}{s.criteria && " · "+s.criteria}
          {!!s.depends_on.length && " ← "+s.depends_on.map(id=>a.steps.findIndex(p=>p.id===id)+1).join(", ")}</p>)}
      </details>}
    </li>;
  });
  return <ol className="plan-history">{entries.reverse()}</ol>;
}

function PlanDialog({model,available,agents,onMessage,onRoom,actions,work}:Props) {
  const en=useLang()==="en";
  const ref=useRef<HTMLDialogElement>(null);
  const {base,screen}=model.dialog!;
  useEffect(()=>{
    const dialog=ref.current!;
    if (dialog.showModal) dialog.showModal();
    else dialog.open=true;
    return ()=>{ dialog.close?.(); };
  },[]);
  const title = {
    execute:en?"Run plan":"按任务树执行",
    rehearsal:en?"Conductor rehearsal":"模拟推进",
    context:en?"Share plan context":"给 AI 看任务树",
    drafts:en?"Draft history":"历史草稿",proposals:en?"AI suggestions":"AI 更新建议",
    edit:base.goal ? en?"Edit plan":"编辑计划" : en?"Create a plan":"新建计划",
    step:en?"Step acceptance":"步骤验收",history:en?"Plan history":"计划记录",attach:en?"Link to step":"关联到步骤",
  }[screen.kind];
  const step=screen.kind==="step" && base.steps.find(s=>s.id===screen.id);
  const stale=base.revision!==model.data?.revision;
  function jump(room:RoomId,id:number) {
    model.close();
    if (onMessage) onMessage(room,id);
    else onRoom(room);
  }
  return createPortal(<dialog className="plan-dialog" data-screen={screen.kind} ref={ref} aria-label={title}
    onCancel={e=>{e.preventDefault();model.close();}}>
    <header>
      <h2>{title}</h2>
      {base.goal && <small>v{base.version}</small>}
      <button type="button" aria-label={en?"Close":"关闭"} onClick={model.close} disabled={model.saving}><X/></button>
    </header>
    {!model.saving && (stale || model.error) && <div role="alert" className="plan-caution">{stale
      ? en?"This plan changed. Close and reopen to review it.":"计划已在其他窗口更新。请关闭后重新打开，核对新版本。" : model.error}</div>}
    <fieldset disabled={model.saving||stale} key={base.revision}>
      {screen.kind==="execute" && actions && <ExecutionSetup {...{base,agents,work,model}} room={actions.room}/>}
      {screen.kind==="rehearsal" && <Rehearsal {...{base,agents,work,available}} room={actions?.room??"main"}
        quotas={actions?.quotas} health={actions?.health} catalogs={actions?.catalogs}/>}
      {screen.kind==="context" && actions && <PlanContext base={base} current={model.loadFailed?undefined:model.data}
        room={actions.room==="main"?(en?"Roundtable":"圆桌"):agentDisplayName(actions.room,agents)+(en?" · private":" · 单间")}
        attach={text=>{model.close();actions.retry(actions.room,text);}}/>}
      {screen.kind==="drafts" && <DraftLibrary {...{model,base,agents}}/>}
      {screen.kind==="proposals" && <ProposalList {...{model,base,agents,jump}}/>}
      {screen.kind==="edit" && <PlanEditor model={model} base={base}/>}
      {screen.kind==="history" && <PlanHistory plan={base}/>}
      {step && <PlanStepReview {...{model,base,step,available,agents,jump,actions}}/>}
      {screen.kind==="attach" && <>
        <h3>{agentDisplayName(screen.run.agent_id,agents)} · {new Date(screen.run.started_at).toLocaleString(en?"en":"zh-CN")}</h3>
        <p>{en?"Select a step. Changing evidence reopens accepted steps and their dependants.":"选择要关联的步骤。变更证据后，该步骤与依赖它的步骤需要重新验收。"}</p>
        {base.steps.map((s,i)=>{
          const linked=s.run_ids.includes(screen.run.id);
          return <button type="button" key={s.id} className="plan-attach" disabled={linked||s.paused}
            onClick={()=>void model.save({kind:"link",step_id:s.id,run_id:screen.run.id},s.id)}>
            <span>{i+1}. {s.title}{s.paused && (en?" · Paused":" · 已暂停")}</span>{linked?<Check/>:<Plus/>}
          </button>;
        })}
      </>}
    </fieldset>
  </dialog>,document.body);
}

export function TaskPlanPanel(props:Props) {
  const {model,tree}=props;
  const en=useLang()==="en";
  const [phone,setPhone]=useState(false);
  const [sharing,setSharing]=useState(false);
  const [fold,setFold]=useState(false);
  const {data,open}=model;
  useEffect(()=>{
    if(data?.goal) discardDraft(props.work.id);
  },[props.work.id,data?.goal]);
  const [missed,setMissed]=useState(false);
  const requested=props.actions?.proposal;
  const locate=props.actions?.locate;
  useEffect(()=>{
    if(!locate||!tree||requested)return;
    if(!data&&!model.loadFailed)return;
    const id=data&&!model.loadFailed?targetStep(data,locate):undefined;
    if(id&&!model.dialog&&!model.saving)open({kind:"step",id});
    setMissed(!id&&"step" in locate);
    props.actions?.located?.();
  },[locate,tree,requested,data,model.loadFailed,model.dialog,model.saving]);
  useEffect(()=>{
    if (requested && tree && data && !model.dialog && !model.saving) {
      open({kind:"proposals",id:requested});
      props.actions?.consumed?.();
    }
  },[requested,tree,data,model.dialog,model.saving]);
  const history=en?"Plan history":"计划记录";
  const edit=en?"Edit plan":"编辑计划";
  if (!data && !model.loadFailed) return tree ? <p role="status">{en?"Loading plan…":"正在加载计划…"}</p> : null;
  if (!tree) return model.dialog ? <PlanDialog {...props}/> : null;
  const steps=data?.steps ?? [];
  const passed=steps.filter(s=>s.verdict==="accepted").length;
  const delivered=steps.filter(s=>s.ai_done).length;
  const progress=(en?"AI done ":"AI 完成 ")+delivered+"/"+steps.length+" · "+(en?"Verified ":"人类核验 ")+passed+"/"+steps.length;
  const saved=data && recoverEditor(data);
  const pending=data?.proposals?.filter(p=>p.status==="pending").length ?? 0;
  return <section className="work-plan">
    {missed&&<div className="plan-caution" role="status">
      {en?"The plan has changed. Check the current tree.":"简报对应的计划已改变，请查看当前任务树。"}
      <button onClick={()=>setMissed(false)}>{en?"Dismiss":"知道了"}</button>
    </div>}
    {data && <details key={data.goal ? "plan" : "empty"} className="plan-toolbox" open={data.goal ? undefined : true}>
      <summary>{en?"Plan tools and phone":"任务树工具与手机连接"}</summary>
      <div className="plan-library" role="group" aria-label={en?"Plan tools":"任务树工具"}>
      {data.goal && props.actions && <button onClick={()=>open({kind:"context"})} disabled={model.loadFailed}>
        <MessagesSquare aria-hidden/>{en?"Share plan context":"给 AI 看任务树"}</button>}
      {!!data.goal && props.actions && steps.length<50 && <button title={en?"Prepare a request in this room":"在当前输入框起草请求，发送后才会调用模型"}
        onClick={()=>props.actions!.retry(props.actions!.room,proposalRequest(data,0,en))}>
        <ListPlus aria-hidden/>{en?"Ask AI to add a step":"请 AI 补充步骤"}</button>}
      <button onClick={()=>open({kind:"drafts"})}><FileClock aria-hidden/>{en?"Draft history":"历史草稿"}</button>
      <button onClick={()=>open({kind:"rehearsal"})} disabled={model.loadFailed}>
        <Workflow aria-hidden/>{en?"Conductor rehearsal":"模拟推进"}</button>
      <button onClick={()=>setPhone(true)}><Smartphone aria-hidden/>{en?"Phone preview":"手机预览"}</button>
      <button onClick={()=>setSharing(true)}><QrCode aria-hidden/>{en?"Connect phone":"手机连接"}</button>
      </div>
    </details>}
    {(saved || !!data?.proposals?.length) && <div className="plan-followup">
      {saved && <button className="plan-resume" onClick={()=>open({kind:"edit",draft:saved})}>
        <PencilLine aria-hidden/>{en?"Resume edits":"继续上次编辑"}</button>}
      {!!data?.proposals?.length && <button data-pending={pending||undefined} onClick={()=>open({kind:"proposals"})}>
        <ClipboardCheck aria-hidden/>{en?"AI suggestions":"AI 建议"}{pending ? " · "+pending+(en?" pending":" 待确认") : ""}
        <ChevronRight aria-hidden/></button>}
    </div>}
    {model.loadFailed && <button className="plan-caution" onClick={model.retry}>{en?"Plan refresh failed. Retry":"计划加载失败，点击重试"}</button>}
    {data && (data.goal ? <>
      <div className="work-plan-title">
        <button type="button" onClick={()=>setFold(v=>!v)} aria-expanded={!fold} title={data.goal}>
          {fold?<ChevronRight/>:<ChevronDown/>}
          <strong>{data.goal}</strong>
        </button>
        <button type="button" title={edit} aria-label={edit} onClick={()=>open({kind:"edit",draft:saved})}><PencilLine/></button>
        <button type="button" title={history} aria-label={history} onClick={()=>open({kind:"history"})}><History/></button>
      </div>
      <div className="work-plan-progress">
        <div role="progressbar" aria-label={progress} aria-valuenow={passed} aria-valuemin={0} aria-valuemax={steps.length}>
          {steps.map((s,i)=><span key={s.id} title={i+1+". "+s.title} data-delivered={!!s.ai_done} data-verdict={s.verdict}/>)}
        </div>
        <span>{progress}</span>
      </div>
      {props.actions && <ExecutionStatus plan={data} model={model} agents={props.agents}/>}
      {!fold && <div className="plan-chat-checks">
        <label>{en?"AI checkmarks in chat":"普通聊天自动打勾"}
          <select disabled={model.saving||model.loadFailed||!!model.dialog} value={data.chat_checks??"visible"}
            onChange={e=>void model.setChatChecks(e.target.value as NonNullable<TaskPlan["chat_checks"]>)}>
            <option value="visible">{en?"Visible steps only":"仅本轮可见步骤"}</option>
            <option value="ready">{en?"Share ready steps":"共享可做步骤"}</option>
            <option value="off">{en?"Off":"关闭"}</option>
          </select>
        </label>
        <p>{data.chat_checks==="ready"?(en?"Roundtable and solo chats receive titles and criteria for ready steps and verified steps missing AI evidence. Plan edits reset sharing.":
          "本工作圆桌和单间会收到可做步骤及已核验但缺 AI 依据的步骤标题和验收标准。修改计划后需重新开启共享。"):
          data.chat_checks==="off"?(en?"Explicit checks and plan runs still work.":"仍可手动请 AI 检查或按任务树执行。"):
          (en?"Only steps with titles and criteria in this chat can match. AI can also supply missing evidence after your verification.":
          "圆桌和单间仅匹配本轮可见的标题和验收标准。已核验的步骤也可补交 AI 依据。")}</p>
      </div>}
      {!model.dialog && model.error && <p role="alert" className="plan-caution">{model.error}</p>}
      {!fold && <PlanGraph onToggle={model.toggle} disabled={model.saving||model.loadFailed} error={model.error} plan={data} agents={props.agents} onStep={id=>open({kind:"step",id})}/>}
    </> : <>
      <PlanStart work={props.work} agents={props.agents} groups={props.groups} edit={draft=>open({kind:"edit",draft:draft ?? saved})}/>
      {!!data.history.length && <button type="button" title={history} aria-label={history} onClick={()=>open({kind:"history"})}><History/></button>}
    </>)}
    {sharing && <PhoneSharing key={props.work.id} work={props.work} close={()=>setSharing(false)}/>}
    {phone && <MobilePreview props={props} close={()=>setPhone(false)}/>}
    {model.dialog && <PlanDialog {...props}/>}
  </section>;
}
