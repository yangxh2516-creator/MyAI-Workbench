import {useRef,useState} from "react";
import {ArrowLeft,ArrowRight,Check,ChevronDown,ChevronRight,CircleAlert,Clock3,GitFork,House,UsersRound,Wifi,WifiOff,X} from "lucide-react";
import {AgentAvatar} from "../components/AgentAvatar.tsx";
import {dependencyRows,dependencyPath,fitDependencyRows,nodeHeight,rowGap} from "../lib/dependencyLayout.ts";
import type { PhoneView as View } from "../lib/phoneView.ts";
import type {PhoneCommand,PhoneSubmission} from "@myai/shared/phone";
import {PhoneCollaboration} from "./PhoneCollaboration.tsx";
import {UsageTrend,amount,asLocalTime} from "../components/UsageTrend.tsx";
import { demoViews } from "./demo.ts";
import "./phone.css";

const pages=[["工作台",House],["任务树",GitFork],["时间线",Clock3],["成员",UsersRound]] as const;
const statuses={done:"已核验",review:"待核验",open:"待完成",paused:"已暂停",returned:"已退回",waiting:"等前置"};
const allowsNext=(s:View["steps"][number])=>s.state==="done" || (s.state==="review" && s.ai==="continue");
const workDisplay=(title:string,folder?:string)=>folder && folder!==title ? `${folder} · ${title}` : title;
function Progress({view}:{view:View}){
  const ai=view.steps.filter(s=>s.ai).length;
  const verified=view.steps.filter(s=>s.state==="done").length;
  return <span className="ph-checks"><span>AI 完成 {ai}/{view.steps.length}</span><span>人类核验 {verified}/{view.steps.length}</span></span>;
}
const events={merged:"已合并",completed:"已回复",running:"工作中",queued:"排队中",starting:"准备中",failed:"运行失败",stopped:"已停止",usage_limit:"额度受限"};
const clock=(n:number)=>new Date(n).toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit",hour12:false});
function RequestInfo({item}:{item:View["requests"][number]}) {
  const info=[item.reply && "#"+item.reply,item.revision && "r"+item.revision,item.at && asLocalTime(item.at)].filter(Boolean);
  return <><strong>{item.title}</strong>{!!info.length && <small className="ph-reference">{info.join(" · ")}</small>}<p>{item.detail}</p></>;
}
function PhoneBrief({view,open}:{view:View;open:(index:number)=>void}){
  const day=view.today;
  if(!day)return null;
  const usage=view.scope?.quota===false?undefined:view.usage?.days.find(d=>d.date===day.date);
  const activity=view.scope?.roundtable===false?[]:view.events.filter(e=>e.at>=day.from);
  const issues=activity.filter(e=>!e.interrupted&&(e.status==="failed"||e.status==="usage_limit")).length;
  const done=day.accepted.filter(n=>view.steps[n]?.state==="done");
  const ready=view.steps.flatMap((s,n)=>s.state==="open"?[n]:[]);
  const stalled=view.steps.filter(s=>s.state==="paused"||s.state==="returned").length;
  const step=(n:number)=><button className="ph-link" key={n} onClick={()=>open(n)}>
    <span>#{n+1}　{view.steps[n]!.title}</span><ChevronRight/></button>;
  return <details className="ph-brief">
    <summary>今日简报 <small>验收 {done.length} · 可跟进 {ready.length}</small><ChevronDown/></summary>
    <div className="ph-note">{day.date} · 电脑当地时间 · {workDisplay(view.title,view.folder)}</div>
    <p>暂停或退回 {stalled} 步 · 等待前置 {view.steps.filter(s=>s.state==="waiting").length} 步</p>
    {!!activity.length&&<p>最近同步的 {activity.length} 条当日圆桌记录里，已回复 {activity.filter(e=>e.status==="completed").length} 条，失败或限额 {issues} 条，重启中断 {activity.filter(e=>e.interrupted).length} 条。</p>}
    {usage&&<p>圆桌消耗 {amount(usage)} Token</p>}
    {!!done.length&&<><strong>今天验收</strong>{done.map(step)}</>}
    {!!ready.length&&<><strong>接下来可跟进</strong>{ready.slice(0,3).map(step)}
      {ready.length>3&&<small>其余 {ready.length-3} 步可在任务树查看</small>}</>}
  </details>;
}
function Face({id}:{id:string}) {
  return <span className="ph-face" data-agent={id}><AgentAvatar id={id}/></span>;
}

function Tree({view,select}:{view:View;select:(i:number)=>void}) {
  const graph=fitDependencyRows(dependencyRows(view.steps),260);
  const height=graph.rows.length*(nodeHeight+rowGap)-rowGap;
  return <div className="ph-graph" style={{height}}>
    <svg aria-hidden="true" viewBox={"0 0 1000 "+height} preserveAspectRatio="none">
      {graph.nodes.flatMap(({parents},i)=>parents.map(p=><path key={p+"-"+i} fill="none"
        stroke={allowsNext(view.steps[p]!)?"#6dcbb1":"#888f9c"} vectorEffect="non-scaling-stroke"
        strokeWidth="1.5" strokeDasharray={allowsNext(view.steps[p]!)?undefined:"4 4"} d={dependencyPath(graph,p,i)}/>))}
    </svg>
    {graph.rows.map((row,n)=><div key={n} style={{height:nodeHeight,marginTop:n?rowGap:0}}>{row.map(i=>{
      const s=view.steps[i]!;
      return <button key={s.id} data-state={s.state} onClick={()=>select(i)}>
        <span><b>{i+1}</b>{statuses[s.state]}{s.agent && <Face id={s.agent}/>}</span><strong>{s.title}</strong>
      </button>;
    })}</div>)}
  </div>;
}
function Feed({view,latest=false}:{view:View;latest?:boolean}) {
  const rows=latest ? view.events.filter(e=>e.text).slice(0,2) : view.events;
  if (!rows.length) return <p>暂无可显示的圆桌记录。</p>;
  return <ol className="ph-feed">{rows.map((e,i)=><li key={i}>
    <Face id={e.agent}/><div><div className="ph-row"><strong>{view.members.find(m=>m.id===e.agent)?.name??e.agent}</strong>
    <small>{e.interrupted?"重启中断":events[e.status]}</small><time title={new Date(e.at).toLocaleString("zh-CN")}>
    {new Date(e.at).toDateString()===new Date().toDateString()?"":new Date(e.at).toLocaleDateString("zh-CN",{month:"numeric",day:"numeric"})+" "}{clock(e.at)}</time></div>
    {!!e.text && <p>{e.text}</p>}</div></li>)}</ol>;
}

type Remote={seen:string;leave:()=>void;sending:boolean;receipt:string;send:(command:PhoneCommand)=>void;
  submit:(input:PhoneSubmission)=>void;switchWork?:(workId:string)=>void;spent:string};

function PlanLauncher({view,remote}:{view:View;remote:Remote}) {
  const launch=view.launch;
  const [open,setOpen]=useState(false);
  const [member,setMember]=useState(0);
  const [chosen,setChosen]=useState<number[]>([]);
  const [write,setWrite]=useState(false);
  const [confirm,setConfirm]=useState(false);
  if(!launch) return <section className="ph-controls"><strong>计划控制</strong>
    <p>当前没有可控制的圆桌计划。请在电脑端选择「按任务树执行」，或先在任务树建立可开始的步骤。</p>
    {remote.receipt && <small role="status">{remote.receipt}</small>}</section>;
  const safeMember=member<launch.members.length?member:0;
  const satisfied=new Set(view.steps.filter(allowsNext).map(s=>s.id));
  const selectedSteps=chosen.filter(i=>i<launch.steps.length).sort((a,b)=>a-b);
  const selectedIds=new Set(selectedSteps.map(i=>launch.steps[i]!.id));
  const isEligible=(idx:number)=>{
    const s=launch.steps[idx]!;
    return s.depends_on.every(dep=>satisfied.has(dep) || selectedIds.has(dep));
  };
  const toggleStep=(idx:number)=>{
    setChosen(prev=>{
      if(prev.includes(idx)) {
        // Removing a step also unselects downstream steps depending on it.
        const next=prev.filter(i=>i!==idx);
        const kept=new Set(satisfied);
        const pruned:number[]=[];
        for(const i of [...next].sort((a,b)=>a-b)) {
          const st=launch.steps[i]!;
          if(st.depends_on.every(dep=>kept.has(dep))) { pruned.push(i); kept.add(st.id); }
        }
        return pruned;
      }
      return [...prev,idx].sort((a,b)=>a-b);
    });
  };
  const targetMember=launch.members[safeMember]!;
  return <section className="ph-controls ph-compose" aria-label="按任务树执行">
    <small>{workDisplay(view.title,view.folder)} · 计划控制</small>
    {!open ? <>
      <p>当前暂无运行中的计划，可直接从手机发起受控执行。</p>
      <div><button type="button" disabled={remote.sending} onClick={()=>{
        const firstReady=launch.steps.findIndex(s=>s.ready);
        setMember(0);setWrite(false);setConfirm(false);
        setChosen(firstReady>=0?[firstReady]:[]);
        setOpen(true);
      }}>按任务树执行</button></div>
    </> : remote.sending ? <p role="status">等待电脑回执…</p> : confirm ? <>
      <strong>确认启动按任务树执行</strong>
      <p className="ph-preview">执行成员：{targetMember.name}{targetMember.weakReadOnly?"（非强只读）":""}{"\n"}权限：{write?"工作区写入":"只读执行"}（不开放完全权限）{"\n"}步骤：{selectedSteps.map(i=>`#${launch.steps[i]!.index+1} ${launch.steps[i]!.title}`).join(" → ")}</p>
      <small>每步完成后会停在核验点等待你确认，可能消耗模型额度。</small>
      <div>
        <button type="button" onClick={()=>setConfirm(false)}>返回修改</button>
        <button type="button" onClick={()=>{
          setConfirm(false);setOpen(false);
          remote.send({action:"start",launch_id:launch.launch_id,member:safeMember,steps:selectedSteps,write:launch.canWrite && write});
        }}>确认启动</button>
      </div>
    </> : <>
      <strong>按任务树执行（圆桌）</strong>
      <small>1. 选择执行成员</small>
      <div className="ph-chips">
        {launch.members.map((m,i)=><button key={m.id} type="button" aria-pressed={safeMember===i} onClick={()=>setMember(i)}>
          {safeMember===i?"✓ ":""}{m.name}{m.weakReadOnly?"（非强只读）":""}</button>)}
      </div>
      <small>2. 选择要执行的步骤（按顺序依次推进，每步等人类核验）</small>
      <div className="ph-step-picks">
        {launch.steps.map((s,i)=>{
          const checked=selectedSteps.includes(i);
          const enabled=checked || isEligible(i);
          return <button key={s.id} type="button" aria-pressed={checked} disabled={!enabled} onClick={()=>toggleStep(i)}>
            {checked?"✓ ":""}#{s.index+1} {s.title}</button>;
        })}
      </div>
      {launch.canWrite && <div className="ph-chips">
        <button type="button" aria-pressed={!write} onClick={()=>setWrite(false)}>{!write?"✓ ":""}只读执行</button>
        <button type="button" aria-pressed={write} onClick={()=>setWrite(true)}>{write?"✓ ":""}工作区写入</button>
      </div>}
      {!launch.canWrite && <small>本工作当前仅允许只读执行（完全权限仅支持电脑端）。</small>}
      <div>
        <button type="button" onClick={()=>setOpen(false)}>取消</button>
        <button type="button" disabled={!selectedSteps.length} onClick={()=>setConfirm(true)}>核对计划</button>
      </div>
    </>}
    {!remote.sending && remote.receipt && <small role="status">上次操作 · {remote.receipt}</small>}
  </section>;
}

function PlanControls({view,remote}:{view:View;remote:Remote}) {
  const plan=view.execution;
  const [pending,confirm]=useState<Extract<PhoneCommand,{control_id:string}>>();
  if (plan===undefined) return null;
  if (!plan) return <PlanLauncher view={view} remote={remote}/>;
  const prompt=pending?.control_id===plan.control_id?pending:undefined;
  const active=plan.state!=="finished" && plan.state!=="stopped";
  const status=plan.state==="waiting"?"等待电脑核验":plan.state==="paused"?"已暂停，下一步":
    plan.state==="finished"?"计划已完成":plan.state==="stopped"?(plan.stopping?"后续已停止，当前运行尚未结束":"计划已停止"):"正在执行";
  function choose(action:"pause"|"resume"|"stop") {
    if(plan)confirm({control_id:plan.control_id,action});
  }
  return <section className="ph-controls">
    <small>{workDisplay(view.title,view.folder)} · 圆桌 · {plan.fullAccess?"完全权限 · 仅电脑可恢复":plan.write?"工作区写入":"只读执行"}</small>
    <small>{status} · 第 {plan.step} 步</small>
    <strong>{view.steps[plan.step-1]?.title}</strong>
    {plan.hold && plan.state!=="paused" && <p>本步结束后暂停，不会自动开始下一步。</p>}
    {remote.sending ? <p role="status">等待电脑回执…</p> : active && (prompt ? <>
      <p>{prompt.action==="stop"?"取消后续步骤并请求中断当前运行。已写入的内容会保留，停止后不能在手机恢复。":
        prompt.action==="pause"?"本步继续，下一步暂停。仍需核验的步骤不会自动放行。":
        "按电脑原授权继续，可能消耗模型额度"+(plan.write?"并写入工作区":"")+"。仍需核验的步骤不会自动放行。"}</p>
      <div><button onClick={()=>confirm(undefined)}>取消</button>
        <button className={prompt.action==="stop"?"ph-danger":""} onClick={()=>{confirm(undefined);remote.send(prompt);}}>
          确认{prompt.action==="pause"?"暂停":prompt.action==="stop"?"停止":"恢复"}</button></div>
    </> : <div>
      {plan.canPause && <button onClick={()=>choose("pause")}>暂停后续</button>}
      {plan.hold && !plan.fullAccess && <button onClick={()=>choose("resume")}>恢复后续</button>}
      <button className="ph-danger" onClick={()=>choose("stop")}>停止计划</button>
    </div>)}
    {!remote.sending && remote.receipt && <small role="status">上次操作 · {remote.receipt}</small>}
  </section>;
}
export function PhoneView({local,close,remote}:{local?:View;close?:()=>void;remote?:Remote}) {
  const [demo,setDemo]=useState(!local);
  const [mock]=useState(()=>demoViews(Date.now()));
  const [offline,setOffline]=useState(false);
  const [page,setPage]=useState(0);
  const [idx,setIdx]=useState(0);
  const [selected,setSelected]=useState<string>();
  const [action,select]=useState("");
  const [timelineRoom,setTimelineRoom]=useState<string>("main");
  const scroll=useRef<HTMLDivElement>(null);
  const projects=demo?mock:[local!];
  const view=projects[idx]!;
  const detail=view.steps.findIndex(s=>s.id===selected);
  const step=view.steps[detail];
  const done=(v:View)=>v.steps.filter(s=>s.state==="done").length;
  const requests=projects.flatMap((v,i)=>v.requests.map(r=>({...r,project:i})));
  const viewTitle=workDisplay(view.title,view.folder);
  const coveredReplies=new Set(view.requests.flatMap(r=>r.reply==null?[]:[r.reply]));
  const extraPending=(view.collaboration?.actions??[]).filter(a=>
    a.kind==="approval" || (a.kind==="answer" && (a.solo || a.reply==null || !coveredReplies.has(a.reply))));
  const totalPending=requests.length+extraPending.length;
  function go(p:number,project=idx,index?:number) {
    setPage(p);setIdx(project);setSelected(index==null?undefined:projects[project]?.steps[index]?.id);
    if(scroll.current)scroll.current.scrollTop=0;
  }
  return <div className="phone-view">
    <div className="ph-head">
      {page===0 && !step ? <strong><svg viewBox="0 0 28 28" width="25" height="25" aria-hidden="true"><path d="M4 21V7l10 10L24 7v14" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" fill="none"/></svg>MyAI</strong>
        : <button onClick={()=>go(step?page:0)}><ArrowLeft/>{step?pages[page]![0]:"工作台"}</button>}
      <small>{demo?"只读演示":remote?(view.collaboration?"已连接 · 协作":view.execution===undefined?"已连接 · 只读":"已连接 · 计划控制"):"本机只读"}</small>
      {remote && <button className="ph-network" disabled={remote.sending} onClick={remote.leave}>断开设备</button>}
      {demo && <button className="ph-network" aria-pressed={offline} onClick={()=>setOffline(!offline)} title="模拟断开或恢复连接">
        {offline?<WifiOff/>:<Wifi/>}{offline?"已离线":"模拟在线"}</button>}
      {close && <button aria-label="关闭手机预览" onClick={close}><X/></button>}
    </div>
    {demo && offline && <div className="ph-offline">模拟离线 · 仅查看上次记录，点上方「已离线」重连</div>}
    <div className="ph-page" ref={scroll}>
      {remote && !step && view.works && view.works.length>1 && remote.switchWork && (
        <div className="ph-switch ph-work-switch" role="group" aria-label="切换项目">
          {view.works.map(w=><button key={w.id} type="button" aria-pressed={w.active} disabled={remote.sending}
            onClick={()=>{select("");setSelected(undefined);setTimelineRoom("main");remote.switchWork!(w.id);}}>
            {workDisplay(w.title,w.folder)}{w.pending?` (${w.pending})`:""}</button>)}
        </div>
      )}
      {remote && !step && (page===0 || page===1) && <>
        {view.collaboration && <PhoneCollaboration data={view.collaboration} title={viewTitle} selected={action}
          select={select} sending={remote.sending||remote.spent===view.collaboration.ticket} receipt={remote.receipt} submit={remote.submit}/>}
        <PlanControls view={view} remote={view.collaboration?{...remote,receipt:""}:remote}/>
      </>}
      {step ? <>
        <small>{viewTitle} · 第 {detail!+1} 步</small>
        <h1>{step.title}</h1>
        <div className="ph-row">{step.agent && <><Face id={step.agent}/>{view.members.find(m=>m.id===step.agent)?.name} · </>}{statuses[step.state]}</div>
        <div className="ph-checks">
          <span>{step.ai?"AI 已完成":"AI 未标记完成"}</span>
          <span>{step.state==="done"?"人类已核验":"人类未核验"}</span>
        </div>
        {step.verdict && <div className="ph-note">{step.verdict.kind==="return"?"已退回":step.verdict.kind==="manual_complete"?"人工勾选":"已验收交付"} · {asLocalTime(step.verdict.at)} · 记录 {step.verdict.revision}</div>}
        <h2>验收标准</h2><p>{step.criteria||"未填写"}</p>
        {!!step.depends_on.length && <><h2>前置步骤</h2>
          {step.depends_on.map(id=>{const i=view.steps.findIndex(s=>s.id===id);
            return <button className="ph-link" key={id} onClick={()=>go(page,idx,i)}>{i+1}. {view.steps[i]!.title}<ChevronRight/></button>;})}</>}
        {!!step.delivery?.length && <><h2>关联的圆桌交付</h2>
          {step.delivery.map((item,i)=><div className="ph-delivery" key={i}>
            <div className="ph-row"><Face id={item.agent}/>{view.members.find(m=>m.id===item.agent)?.name}
              <small>{item.interrupted?"重启中断":events[item.status]} · {asLocalTime(item.at)}</small></div>
            {item.text && <p>{item.reply?"#"+item.reply+"　":""}{item.text}</p>}
          </div>)}</>}
        {view.requests.filter(r=>r.step===detail).map((r,i)=><div className="ph-request" key={i}><RequestInfo item={r}/></div>)}
        <p className="ph-note">步骤验收和修改请回到电脑。</p>
      </> : page===0 ? <>
        <div className="ph-row"><h1>待处理</h1><small>{totalPending} 项</small></div>
        {view.limitedActivity && <p className="ph-note">询问只展示最近 250 次圆桌运行中的待处理项，完整列表请在电脑查看。</p>}
        {!totalPending && <div className="ph-empty"><Check/>当前共享范围内暂无待处理事项</div>}
        {extraPending.map(item=><section key={item.key} className="ph-request">
          <div className="ph-row"><CircleAlert/>{viewTitle}</div>
          <strong>{item.title}</strong>
          <p>{item.detail}</p>
          <button type="button" onClick={()=>{select(item.key);go(0);}}>查看并处理 <ArrowRight/></button>
        </section>)}
        {requests.map((r,i)=>{
          const item=r.reply==null?undefined:view.collaboration?.actions.find(a=>!a.solo && a.reply===r.reply);
          return <section key={i} className="ph-request">
          <div className="ph-row"><CircleAlert/>{workDisplay(projects[r.project]!.title,projects[r.project]!.folder)}</div>
          <RequestInfo item={item?.kind==="proposal"?{...r,detail:item.detail}:r}/>
          {item?<button onClick={()=>{select(item.key);go(0);}}>查看并处理 <ArrowRight/></button>:
            r.step!=null ? <button onClick={()=>go(0,r.project,r.step)}>查看步骤 <ArrowRight/></button>:<small>请回到电脑处理</small>}
        </section>;})}
        <h2>{demo?"我的工作":"当前工作"}</h2>
        {projects.map((v,i)=><button key={i} className="ph-project" onClick={()=>go(1,i)}>
          <span className="ph-row"><GitFork/><strong>{workDisplay(v.title,v.folder)}</strong><ChevronRight/></span>
          <Progress view={v}/>
          <span className="ph-status">{(v.requests.length || (i===idx && extraPending.length))?"待你确认":v.members.some(m=>m.active)?"正在运行":v.steps.length && done(v)===v.steps.length?"已完成":"待跟进"}
            {v.steps.find(s=>s.state==="open") && " · "+v.steps.find(s=>s.state==="open")!.title}</span>
          <span className="ph-progress">{v.steps.map(s=><i key={s.id} data-state={s.state}/>)}</span>
        </button>)}
        <PhoneBrief view={view} open={i=>go(0,idx,i)}/>
        {view.scope?.roundtable!==false && <><h2>最近回复</h2><Feed view={view} latest/></>}
        <div className="ph-note">{remote?"上次同步 "+remote.seen+" · 仅分享此工作。验收与修改请回电脑操作。":demo?"示例数据 · 不连接真实工作，不调用模型。":"仅在本机显示当前工作。单间和盲答不进入对话预览，未开放网络访问。"}</div>
      </> : <>
        <small>{viewTitle}</small><h1>{pages[page]![0]}</h1>
        {projects.length>1 && <div className="ph-switch">{projects.map((v,i)=><button key={i} aria-pressed={i===idx} onClick={()=>go(page,i)}>{v.title}</button>)}</div>}
        {page===1 && (view.steps.length ? <><p>{view.goal}</p>
          <Progress view={view}/>
          <small>{view.version?"v"+view.version+" · 记录 "+view.revision:"点步骤查看详情"}</small>
          <Tree view={view} select={i=>go(1,idx,i)}/></>:<p>当前工作尚未创建计划。</p>)}
        {page===2 && (() => {
          const soloRooms=view.solo_rooms??[];
          const activeSolo=timelineRoom!=="main" ? soloRooms.find(r=>r.agent===timelineRoom) : undefined;
          const showingMain=!activeSolo;
          return <>
            {soloRooms.length>0 && <div className="ph-switch ph-work-switch" role="group" aria-label="切换房间时间线">
              {view.scope?.roundtable!==false && <button type="button" aria-pressed={showingMain} onClick={()=>setTimelineRoom("main")}>公共圆桌</button>}
              {soloRooms.map(r=><button key={r.agent} type="button" aria-pressed={activeSolo?.agent===r.agent}
                onClick={()=>setTimelineRoom(r.agent)}>{r.name}单间</button>)}
            </div>}
            {showingMain ? (view.scope?.roundtable===false?<p>此设备未获准查看圆桌时间线。可在电脑端重新配对时勾选圆桌摘要。</p>:
              <><p>公共圆桌 · 最近的运行与回复摘要</p><Feed view={view}/></>)
              : <><p>{activeSolo.name} 单间 · 最近运行与回复摘要</p>
                {activeSolo.events.length ? <ol className="ph-feed">{activeSolo.events.map((e,i)=><li key={i}>
                  <Face id={e.agent}/><div><div className="ph-row"><strong>{activeSolo.name}</strong>
                  <small>{e.interrupted?"重启中断":events[e.status]}</small><time title={new Date(e.at).toLocaleString("zh-CN")}>
                  {new Date(e.at).toDateString()===new Date().toDateString()?"":new Date(e.at).toLocaleDateString("zh-CN",{month:"numeric",day:"numeric"})+" "}{clock(e.at)}</time></div>
                  {!!e.text && <p>{e.text}</p>}</div></li>)}</ol> : <p>该单间暂无可显示的记录。</p>}</>}
          </>;
        })()}
        {page===3 && <><p>{view.scope?.quota===false?"公共圆桌成员状态":"账号额度取自最近一次回执，跨工作共用。缺失的比例不做推算。"}</p>
          {view.scope?.quota!==false && view.usage && <>
            <h2>本工作 · 圆桌用量</h2>
            <UsageTrend report={view.usage}/>
            <div className="ph-note">以电脑当地的运行开始时间计。输入已含缓存，单间、盲答和起草不计入这里。</div>
          </>}
          {view.members.map(m=>{
            const activity=view.usage?.agents.find(r=>r.agent_id===m.id);
            return <section className="ph-member" key={m.id}>
            <div className="ph-row"><Face id={m.id}/><strong>{m.name}</strong><small>{m.active?"工作中":"空闲"}</small></div>
            {view.scope?.quota===false?<p>未分享额度</p>:<>
              {activity && <p>近 7 天 · {amount(activity)} Token</p>}
              {m.quota.length ? m.quota.map((q,i)=>{
                const reset=m.resets?.[i];
                return <p key={i}>{reset && Date.parse(reset)<=Date.now()?"已过重置时间，等待读取":q+(reset?" · "+asLocalTime(reset)+" 重置":"")}</p>;
              }) : <p>暂无额度数据</p>}
              {m.limited_until && Date.parse(m.limited_until)>Date.now() && <p>限额至 {asLocalTime(m.limited_until)}</p>}
              {!!m.quota_at && m.quota.length>0 && <p>读取于 {asLocalTime(m.quota_at)}</p>}
            </>}</section>;})}</>}
      </>}
      {local && !remote && page===0 && !step && <button className="ph-link" onClick={()=>{setDemo(!demo);setOffline(false);go(0,0);}}>
        {demo?"返回本机工作":"体验模拟数据"}<ChevronRight/></button>}
    </div>
    <nav aria-label="手机视图">{pages.map(([title,Icon],i)=><button key={i} aria-current={page===i?"page":undefined} onClick={()=>go(i)}>
      <Icon/>{title}</button>)}</nav>
  </div>;
}
