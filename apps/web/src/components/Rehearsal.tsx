import {useState} from "react";
import {ArrowRight, Check, CirclePause, FlaskConical, Play, RotateCcw} from "lucide-react";
import type {TaskPlan,Work,Run} from "@myai/shared/contracts";
import {advise,type Catalog,type Reason} from "../lib/modelAdvice.ts";
import type {AgentInfo,AgentHealth,AgentQuotaSummary,RoomId} from "../lib/api.ts";
import {advance,assignments,demoExercise,dependenciesMet,fromPlan,observedLimit,usedSteps,
  type Exercise,type ExerciseItem,type Focus,type Player} from "../lib/rehearsal.ts";
import {useLang} from "../lib/i18n.tsx";
import "./rehearsal.css";

type Props={
  base:TaskPlan;work:Work;agents:readonly AgentInfo[];
  quotas?:ReadonlyMap<string,AgentQuotaSummary>;room:RoomId;available:Run[];
  health?:ReadonlyMap<string,AgentHealth>;catalogs?:ReadonlyMap<string,Catalog>;
};
const focuses:Focus[]=["general","research","build","verify"];
const focusLabels={general:["通用","General"],research:["调研","Research"],build:["实现","Build"],verify:["验证","Verify"]};
const eventNames={
  assigned:["模拟派出","Assigned"],review:["送交复核","Sent for review"],noPeer:["缺少独立复核人","Needs a different reviewer"],
  passed:["复核通过，待验收","Review passed, awaiting acceptance"],failed:["退回返工","Returned"],blocked:["连续两次失败，暂停","Paused after two failures"],
  accepted:["模拟人工验收","Accepted in demo"],scope:["超出范围，暂停","Outside scope"],unknown:["结果不明，暂停","Unknown outcome"],
  resume:["核对后重排","Requeued after check"],recovered:["已核实有交付","Delivery verified"],manual:["人工核对，无模拟复核","Manual check without peer review"],
};
const holdNames={
  paused:["原计划已暂停","Paused in plan"],evidence:["已有运行，先核对","Existing run, check first"],
  unknown:["结果不明，禁止自动重试","Unknown outcome, no retries"],scope:["超出只读范围","Outside read-only scope"],
  twice:["连续两次失败","Two consecutive failures"],noPeer:["缺少独立复核人","No other reviewer"],
};
function FocusSelect({value,change,en,label}:{value:Focus;change:(v:Focus)=>void;en:boolean;label:string}){
  return <select aria-label={label} value={value} onChange={e=>change(e.target.value as Focus)}>
    {focuses.map(f=><option key={f} value={f}>{focusLabels[f][en?1:0]}</option>)}
  </select>;
}
function name(e:Exercise,id?:string){return e.people.find(p=>p.id===id)?.name??"—";}

function EditItem({exercise,index,change,en}:{exercise:Exercise;index:number;change:(patch:Partial<ExerciseItem>)=>void;en:boolean}){
  const i=exercise.items[index]!;
  return <div className="rh-edit">
    <input aria-label={en?"Step name":"步骤名称"} value={i.title} maxLength={120} onChange={e=>change({title:e.target.value})}/>
    <FocusSelect label={en?"Task type":"步骤类型"} value={i.focus} change={focus=>change({focus})} en={en}/>
    <textarea rows={2} aria-label={en?"Acceptance criteria":"验收标准"} placeholder={en?"Acceptance criteria":"验收标准"}
      maxLength={300} value={i.criteria} onChange={e=>change({criteria:e.target.value})}/>
    {index>0&&<div className="rh-deps">{en?"Prerequisites":"前置"}
      {exercise.items.slice(0,index).map((p,n)=><label key={p.id} title={p.title}>
        <input type="checkbox" checked={i.depends_on.includes(p.id)} onChange={e=>change({depends_on:e.target.checked?
          [...i.depends_on,p.id]:i.depends_on.filter(id=>id!==p.id)})}/>{n+1}
      </label>)}
    </div>}
  </div>;
}

const blocks:Record<Reason,[string,string]>={
  auth:["需要登录","Sign-in required"],offline:["连接不可用","Disconnected"],files:["项目目录不可达","Work folder unavailable"],
  readonly:["无法保证只读","Read-only unavailable"],model:["指定模型未在目录中","Model missing from catalog"],
  effort:["指定强度不受支持","Effort unsupported"],command:["命令不可用","Command unavailable"],
};
function ModelReason({person:p,focus,en}:{person?:Player;focus:Focus;en:boolean}){
  if(!p?.advice)return null;
  const info=p.advice;
  if(info.blocked)return <span className="plan-caution">{blocks[info.blocked][en?1:0]}</span>;
  const r=info.options[focus];
  return <div className="rh-reason">
    <strong>{p.name} · {r.model??(en?"Engine default":"引擎默认")}{r.effort&&" · "+r.effort}</strong>
    <span>{r.fixed?(en?"Retained preference":"沿用已指定模型"):r.model?(en?"Suggested from history":"历史表现推荐"):
      (en?"Insufficient evidence for a switch":"没有足够依据推荐切换")}
      {p.focus===focus&&focus!=="general"&&(en?" · specialty match":" · 特长匹配")}
      {p.remaining===null?(en?" · limit unknown":" · 额度未知"):(en?" · remaining ":" · 剩余 ")+p.remaining+"%"}</span>
    {r.model&&<span>{r.matched?(en?"Similar tasks":"同类任务"):(en?"All task types":"混合任务")}
      {en?" · completed ":" · 运行完成 "}{r.completed}/{r.attempts}
      {en?" · accepted ":" · 验收 "}{r.passed}{en?" · returned ":" · 退回 "}{r.returned}
      {r.median!==null&&(en?" · median ":" · 耗时中位数 ")+(r.median/1000).toFixed(1)+" s"}
      {r.attempts<3&&(en?" · too few to rank":" · 样本少，不参与评分")}</span>}
    {(!info.catalogKnown||!info.healthKnown)&&<small>{en?"Incomplete model or health information":"模型目录或健康信息不全"}</small>}
  </div>;
}

export function Rehearsal({base,work,agents,quotas,available,room,health,catalogs}:Props){
  const en=useLang()==="en";
  const l=en?1:0;
  const [sample,example]=useState(true);
  const [started,start]=useState(false);
  const [state,set]=useState(()=>demoExercise(en));
  const [frozen,freeze]=useState(false);
  const [ended,end]=useState(false);
  const [people]=useState(()=>{
    const snapshot=Date.now();
    return work.members.flatMap<Player>(id=>{
    const a=agents.find(row=>row.agent_id===id&&row.enabled);
    if(!a)return [];
    const remaining=observedLimit(quotas?.get(id),snapshot);
    const advice=advise({work,plan:base,agent:a,runs:available,room,health:health?.get(id),catalog:catalogs?.get(id)});
    return [{id,name:a.label,focus:"general",enabled:!advice.blocked&&remaining!==0,remaining,advice}];
    });
  });
  function load(useDemo:boolean){
    example(useDemo);start(false);end(false);freeze(false);
    set(useDemo?demoExercise(en):fromPlan(base,people));
  }
  const used=usedSteps(state);
  const picks=assignments(state);
  const done=state.items.filter(i=>i.status==="done").length;
  const complete=done===state.items.length;
  const held=state.items.filter(i=>i.status==="hold").length;
  const running=started&&!ended&&!complete;
  const allowed=state.people.some(p=>p.enabled&&!p.advice?.blocked&&p.remaining!==0);
  const valid=state.goal.trim()&&state.items.every(i=>i.title.trim())&&allowed&&Number.isSafeInteger(state.budget)&&state.budget>0;
  function move(action:Parameters<typeof advance>[1],id?:string){
    if(running&&!frozen)set(previous=>advance(previous,action,id));
  }
  function changePlayer(id:string,patch:Partial<Player>){
    set({...state,people:state.people.map(p=>p.id===id?{...p,...patch}:p)});
  }
  const count=(status:ExerciseItem["status"])=>state.items.filter(i=>i.status===status).length;
  const next=count("doing")?"deliver":state.items.some(i=>i.status==="review"&&i.reviewer)?"pass":
    count("waiting")?"accept":picks.size?"start":undefined;
  const label=next&&{
    start:en?"Simulate assignments · "+picks.size:"模拟派出 "+picks.size+" 步",
    deliver:en?"Deliver for review":"模拟交付，送交复核",
    pass:en?"Simulate review pass":"模拟复核通过",
    accept:en?"Simulate human acceptance":"模拟人工验收",
  }[next];
  function summary(i:ExerciseItem){
    if(i.locked)return en?"Already accepted":"原计划已完成";
    if(i.status==="hold")return holdNames[i.hold!]![l];
    if(i.status==="todo"){
      if(!dependenciesMet(state.items,i))return en?"Waiting on prerequisites":"等待前置";
      if(picks.has(i.id))return (en?"Next · ":"拟派给 ")+name(state,picks.get(i.id));
      return used>=state.budget?(en?"Out of budget":"预算已用完"):(en?"Queued":"排队中");
    }
    if(i.status==="review"&&!i.reviewer)return en?"Waiting for a reviewer":"排队待复核";
    return {doing:en?"Working":"执行中",review:en?"In review":"复核中",waiting:en?"Awaiting human":"待人工验收",done:en?"Accepted in demo":"模拟已验收"}[i.status];
  }
  const indexOf=(id:string)=>state.items.findIndex(i=>i.id===id)+1;
  return <section className="rh">
    <div className="rh-info"><FlaskConical/>{en?"Local exercise only. No AI calls, file access, approvals or changes to the plan. Closing clears this exercise.":
      "本机演练，关闭即清空。不调用模型、不读写项目文件、不授权，也不修改任务树。"}</div>
    {!started?<div className="rh-switch">
      <button aria-pressed={sample} title={en?"Switching clears edits":"切换计划会重置演练编辑"} onClick={()=>{if(!sample)load(true);}}>{en?"Example":"示例计划"}</button>
      {!!base.steps.length&&<button aria-pressed={!sample} title={en?"Switching clears edits":"切换计划会重置演练编辑"} onClick={()=>{if(sample)load(false);}}>{en?"Copy this plan":"当前计划副本"}</button>}
    </div>:<h3>{state.goal}</h3>}
    {!started&&<label className="plan-field">{en?"Goal in this exercise":"演练目标"}
      <input value={state.goal} maxLength={180} onChange={e=>set({...state,goal:e.target.value})}/></label>}
    <div className="rh-budget">
      <label>{en?"Attempt budget":"派出预算"}
        <input type="number" step={1} min={Math.max(1,used)} value={state.budget||""}
          disabled={ended||complete} onChange={e=>set({...state,budget:Math.max(used,Math.floor(Number(e.target.value)))})}/>
      </label>
      <small>{en?"Used "+used+" · retries count too":"已用 "+used+" 次，返工也计入"}</small>
      <span>{en?"Read-only":"只读范围"}</span>
    </div>
    {!started&&<>
      <div className="rh-players">
        {state.people.map(p=><div key={p.id}>
          <label><input type="checkbox" checked={p.enabled} disabled={p.remaining===0||!!p.advice?.blocked} onChange={e=>changePlayer(p.id,{enabled:e.target.checked})}/>{p.name}</label>
          <small className={p.advice?.blocked?"plan-caution":""}>{p.advice?.blocked?blocks[p.advice.blocked][l]:p.remaining===null?(en?"No reading":"额度未知"):(en?"Left ":"剩余 ")+p.remaining+"%"}</small>
          <FocusSelect en={en} label={p.name+(en?" specialty":"特长")} value={p.focus} change={focus=>changePlayer(p.id,{focus})}/>
        </div>)}
      </div>
      <p>{sample?(en?"All people and limits are fictional.":"成员和额度都是示例。"):
        (en?"Active members in this work. Limits show the lowest recent percentage at opening.":"仅列本工作已启用成员。额度取打开时近期回执里的最低剩余比例。")}
        {en?" Specialty comes first, then remaining quota. Zero is skipped. Unknown is allowed. Expand steps to edit.":"优先匹配特长，再看剩余额度。跳过零额度，未知可参与。展开步骤可编辑。"}</p>
      {!sample&&<p>{en?"Expand a step for the proposed model. Only loaded results in this room with a confirmed model count. Three or more samples let outcomes and median time inform the ranking. Defaults are retained.":
        "展开步骤看推荐依据。只统计本房间已加载、实际模型明确的运行。至少 3 条才参考完成率、人工验收和耗时。保留指定模型与强度。"}
      </p>}
      {!allowed&&<p className="plan-caution">{en?"No participants. Select a member or try the example.":"没有可参与的成员，请选择成员或改用示例。"}</p>}
    </>}
    <div className="rh-meter" aria-live="polite">
      <strong>{en?"Accepted":"已验收"} {done}/{state.items.length}</strong>
      <progress max={state.items.length} value={done}/>
      {!!held&&<span>{en?"Paused ":"暂停 "}{held}</span>}
    </div>
    {started&&<div className="rh-status" role="status">{ended?(en?"Exercise stopped.":"已结束演练。"):
      complete?(en?"Exercise complete. No actual tasks were run.":"演练完成，未执行真实任务。"):
      frozen?(en?"Paused. No steps will advance.":"已暂停，所有步骤保持原状。"):
      !next?(used>=state.budget?(en?"Increase the attempt budget to continue.":"预算已用完，可调高派出预算。"):
        (en?"Check the paused steps below.":"请核对下方暂停步骤。")):
      (en?"Review this round, then continue or test a failure.":"检查本轮安排，可继续，也可在步骤里演练异常。")}</div>}
    <ol className="rh-items">
      {state.items.map((i,n)=><li key={i.id} data-state={i.status}>
        <details>
          <summary><span className="rh-number">{i.status==="done"?<Check/>:n+1}</span>
            <span>{i.title||"…"}{i.depends_on.length>0&&<small>{en?"After ":"前置 "}{i.depends_on.map(indexOf).join(" · ")}</small>}</span>
            <strong>{summary(i)}</strong></summary>
          {!sample&&!i.locked&&<ModelReason person={state.people.find(p=>p.id===(picks.get(i.id)??i.owner))} focus={i.focus} en={en}/>}
          {!started&&!i.locked?<EditItem exercise={state} index={n} en={en} change={patch=>set({...state,
            items:state.items.map(x=>x.id===i.id?{...x,...patch}:x)})}/>:<p>{i.criteria||(en?"No criteria recorded.":"未填写验收标准。")}</p>}
        </details>
        {started&&i.owner&&<div className="rh-route">{name(state,i.owner)}
          {i.reviewer&&<><ArrowRight/>{name(state,i.reviewer)}{en?" · review":" 复核"}</>}
          <small>{en?"Attempt ":"第 "}{i.attempts}{en?"":" 次"}</small></div>}
        {running&&!frozen&&dependenciesMet(state.items,i)&&<div className="rh-actions">
          {(i.status==="doing"||(i.status==="review"&&i.reviewer)||i.status==="waiting")&&
            <button onClick={()=>move("fail",i.id)}>{i.status==="doing"?(en?"Fail":"模拟失败"):(en?"Return":"模拟退回")}</button>}
          {i.status==="doing"&&<>
            <button onClick={()=>move("scope",i.id)}>{en?"Needs permission":"超出权限"}</button>
            <button onClick={()=>move("unknown",i.id)}>{en?"Unknown result":"结果不明"}</button>
          </>}
          {i.hold==="unknown"&&<button onClick={()=>move("recover",i.id)}>{en?"Verified delivery, review":"核实已有交付，送审"}</button>}
          {(i.hold==="noPeer"||i.hold==="evidence")&&<button onClick={()=>move("manual",i.id)}>{en?"Simulate manual check":"模拟人工单独核对"}</button>}
          {i.status==="hold"&&i.hold!=="noPeer"&&<button onClick={()=>move("resume",i.id)}>
            {i.hold==="scope"?(en?"Limit to scope and requeue":"缩小范围后重排"):(en?"Checked, requeue":"核对后重排")}</button>}
        </div>}
      </li>)}
    </ol>
    {started&&(ended||complete)&&<div className="rh-report">
      <h4>{en?"Exercise results":"演练小结"}</h4>
      <p>{en?"Accepted here ":"本次模拟验收 "}{state.items.filter(i=>i.status==="done"&&!i.locked).length}
        {en?" · Peer review passes ":" 步 · 复核通过 "}{state.events.filter(e=>e.type==="passed").length}
        {en?" · Failures and returns ":" 次 · 失败及退回 "}{state.events.filter(e=>e.type==="failed"||e.type==="blocked").length}
        {en?" · Outstanding ":" 次 · 未完成 "}{state.items.length-done}{en?"":" 步"}</p>
      {state.items.filter(i=>i.status!=="done").map(i=><div key={i.id}>#{indexOf(i.id)} {i.title} · {summary(i)}</div>)}
    </div>}
    {state.events.length>0&&<details className="rh-log" open={ended||complete||undefined}>
      <summary>{en?"Simulation record":"演练记录"} · {state.events.length}</summary>
      {state.events.map((e,n)=><div key={n}><small>#{indexOf(e.step)} · {e.attempt||"—"}</small>
        <span>{eventNames[e.type][l]}</span><span>{name(state,e.owner)}{e.reviewer&&" → "+name(state,e.reviewer)}</span></div>)}
    </details>}
    <footer>
      {started?(ended||complete)?<button onClick={()=>load(sample)}><RotateCcw/>{en?"Restart":"重新演练"}</button>:<>
        <button onClick={()=>end(true)}>{en?"Stop":"结束演练"}</button>
        <button onClick={()=>freeze(!frozen)}>{frozen?<Play/>:<CirclePause/>}{frozen?(en?"Resume":"继续"):(en?"Pause":"暂停")}</button>
        {!frozen&&next&&<button className="plan-primary" onClick={()=>move(next)}>{label}</button>}
      </>:<button className="plan-primary" disabled={!valid||complete} onClick={()=>start(true)}>
        {complete?(en?"All accepted":"均已验收"):(en?"Confirm exercise setup":"确认演练范围")}</button>}
    </footer>
  </section>;
}
