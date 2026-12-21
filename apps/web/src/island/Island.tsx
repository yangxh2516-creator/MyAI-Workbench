import {useEffect,useRef,useState} from "react";
import {ArrowUpRight,Check,ChevronDown,ChevronRight,CircleAlert,GitFork,GripHorizontal,Inbox,Pause,Radio,Send,ShieldAlert,X} from "lucide-react";
import type { IslandActionItem,IslandCommand,IslandMember,IslandState } from "../../../../packages/shared/src/island-types.d.ts";
import {AgentAvatar} from "../components/AgentAvatar.tsx";
import {example,countdown} from "./model.ts";
import "./island.css";

function Face({member:m,now}:{member:IslandMember;now:number}){
  const percent=m.reset && m.reset<=now?null:m.percent;
  return <span className="mi-face" data-status={m.status} title={m.label}>
    <AgentAvatar id={m.id} label={m.label}/>
    <svg viewBox="0 0 36 36" className="mi-ring" aria-hidden="true">
      <circle cx="18" cy="18" r="16" fill="none" stroke="#3a3e44" strokeWidth="2"/>
      {percent!==null && <circle cx="18" cy="18" r="16" fill="none" stroke="currentColor" strokeWidth="2"
        strokeLinecap="round" pathLength="100" strokeDasharray={percent+" 100"} transform="rotate(-90 18 18)"/>}
    </svg>
    <i>{m.status==="done"?<Check size={9}/>:m.status==="waiting"?<Pause size={8}/>:m.status==="attention"?"!":""}</i>
  </span>;
}

function ActionCard({item,en,busy,send}:{item:IslandActionItem;en:boolean;busy:boolean;send:(action:IslandCommand)=>void}) {
  const [reply,setReply]=useState("");
  const modeText=item.mode==="suggestion"?(en?"Suggestion":"普通建议"):item.mode==="important"?(en?"Important":"重要决策"):item.mode==="required"?(en?"Required":"必须确认"):null;
  const scopeText=item.scope==="write"?(en?"Writable":"可写"):item.scope==="read"?(en?"Read-only":"只读"):null;
  return <div className="mi-card" data-kind={item.kind}>
    <div className="mi-card-head">
      <b>{item.workTitle}</b>
      <small>{item.agentLabel} · {item.roomLabel}</small>
      <button type="button" className="mi-jump" title={en?"Jump to message":"回到对应房间与消息"}
        onClick={()=>send({jump:item.token})}><ArrowUpRight size={13}/></button>
    </div>
    <p className="mi-card-title">{item.title}</p>
    {(modeText || scopeText) && <div className="mi-tags">
      {modeText && <span>{modeText}</span>}
      {scopeText && <span>{scopeText}</span>}
    </div>}
    {item.kind==="question" ? <>
      {!!item.options?.length && <div className="mi-opts">
        {item.options.map((opt,idx)=><button key={idx} type="button" disabled={busy}
          className={idx===item.recommended?"mi-opt mi-opt-rec":"mi-opt"}
          onClick={()=>send({answer:{token:item.token,option:idx}})}>
          {opt}{idx===item.recommended?(en?" · Rec":" · 推荐"):""}
        </button>)}
      </div>}
      {item.allowText && <div className="mi-reply">
        <input type="text" maxLength={500} disabled={busy} value={reply}
          placeholder={en?"Or type a reply…":"或直接输入自由回复…"}
          onChange={e=>setReply(e.target.value)}
          onKeyDown={e=>{if(e.key==="Enter" && reply.trim() && !busy){send({answer:{token:item.token,text:reply.trim()}});setReply("");}}}/>
        <button type="button" disabled={busy||!reply.trim()} aria-label={en?"Send reply":"发送回复"}
          onClick={()=>{if(!reply.trim())return;send({answer:{token:item.token,text:reply.trim()}});setReply("");}}>
          <Send size={13}/>
        </button>
      </div>}
    </> : <div className="mi-card-foot">
      <small>{item.kind==="review"?(en?"Verify in task tree":"待人类核验"):(en?"Confirm in MyAI":"涉及授权或审批，回主窗口确认")}</small>
      <button type="button" className="mi-confirm-jump" onClick={()=>send({jump:item.token})}>
        {item.kind==="review"?(en?"Verify":"去核验"):<><ShieldAlert size={12}/>{en?"Confirm":"去主窗口确认"}</>}
      </button>
    </div>}
  </div>;
}

export function Island({state,expanded,send,preview=false}:{state:IslandState;expanded:boolean;send:(action:IslandCommand)=>void;preview?:boolean}){
  const demo=state.mode==="demo";
  const [base]=useState(()=>Date.now());
  const [phase,setPhase]=useState(0);
  const [now,tick]=useState(base);
  const [tab,setTab]=useState<"overview"|"works"|"tasks">("overview");
  const [workFilter,setWorkFilter]=useState<string>("");
  const [workMode,setWorkMode]=useState<"all"|"busy"|"waiting">("all");
  const dragging=useRef(false);
  const leaving=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const enter=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const frame=useRef(0);
  const motion=state.motion && !state.eco;
  // Reset cross-work filters whenever offline, demo, or collapsed so stale state never leaks across sessions.
  useEffect(()=>{
    if(!state.online || demo || !expanded){
      setWorkFilter("");
      setWorkMode("all");
      if(!state.online || demo) setTab("overview");
    }
  },[state.online,demo,expanded]);
  const nextReset=Math.min(...state.members.map(m=>m.reset && m.reset>now?m.reset:Infinity));
  useEffect(()=>{
    if(expanded || demo || !Number.isFinite(nextReset))return;
    const timer=setTimeout(()=>tick(Date.now()),Math.min(2_147_483_647,Math.max(1,nextReset-Date.now())));
    return ()=>clearTimeout(timer);
  },[expanded,demo,nextReset,now]);
  useEffect(()=>{
    if(!expanded)return;
    tick(Date.now());
    const interval=setInterval(()=>tick(Date.now()),state.eco?60_000:15_000);
    return ()=>clearInterval(interval);
  },[expanded,state.eco]);
  useEffect(()=>{
    if(!demo || !motion || !expanded)return;
    const interval=setInterval(()=>setPhase(v=>v+1),5500);
    return ()=>clearInterval(interval);
  },[demo,motion,expanded]);
  useEffect(()=>()=>{clearTimeout(leaving.current);clearTimeout(enter.current);cancelAnimationFrame(frame.current);},[]);
  const data=demo?example(state,phase,base):state;
  const {members,en,flow,pending,online}=data;
  const picker=!demo && online ? data.picker : undefined;
  const worksSummary=!demo && online ? data.worksSummary??[] : [];
  const allItems=!demo && online ? data.items??[] : [];
  const reviews=!demo && online ? data.reviews??0 : 0;
  const totalPending=worksSummary.length ? worksSummary.reduce((sum,w)=>sum+w.pending,0) : pending;
  const totalReviews=worksSummary.length ? worksSummary.reduce((sum,w)=>sum+w.reviews,0) : reviews;
  const totalRunning=worksSummary.length ? worksSummary.reduce((sum,w)=>sum+w.running,0) : members.filter(m=>m.status==="working").length;
  const reviewLabel=en?reviews+" to verify":"待核验 "+reviews;
  const statuses=en?{working:"Working",idle:"Idle",waiting:"Waiting",attention:"Review",done:"Done"}:
    {working:"工作中",idle:"空闲",waiting:"等待",attention:"需查看",done:"已完成"};
  const count=members.filter(m=>m.status==="working").length;
  const waiting=members.filter(m=>m.status==="waiting").length;
  const alert=members.some(m=>m.status==="attention");
  const activity=!online?(en?"Offline":"未连接"):totalRunning?(en?totalRunning+" active":totalRunning+" 运行中"):
    totalReviews?(en?totalReviews+" to verify":"待核验 "+totalReviews):waiting?(en?waiting+" waiting":waiting+" 位等待"):alert?(en?"Check":"需查看"):
    members.some(m=>m.status==="done")?(en?"Done":"已完成"):en?"Idle":"空闲";
  const name=(id?:string)=>members.find(m=>m.id===id)?.label??"";
  const pendingTitle=en?"Needs your input":"待你拍板";
  const title=demo?(en?"Preview":"演示"):en?"Current work":"当前工作";
  const filteredWorks=worksSummary.filter(w=>workMode==="all" ? true : workMode==="busy" ? w.running>0 : (w.pending>0 || w.reviews>0));
  const filteredItems=workFilter ? allItems.filter(i=>i.workToken===workFilter) : allItems;
  function stopDrag(){
    if(!dragging.current)return;
    dragging.current=false;cancelAnimationFrame(frame.current);frame.current=0;send("end");
  }
  const grip=<button className="mi-grip" type="button" aria-label={en?"Drag to move":"拖动窗口"} disabled={preview}
    onPointerDown={e=>{if(e.button!==0)return;clearTimeout(enter.current);clearTimeout(leaving.current);
      dragging.current=true;e.currentTarget.setPointerCapture(e.pointerId);send("start");}}
    onPointerMove={()=>{if(dragging.current && !frame.current)frame.current=requestAnimationFrame(()=>{frame.current=0;send("move");});}}
    onLostPointerCapture={stopDrag} onPointerUp={stopDrag} onPointerCancel={stopDrag}><GripHorizontal size={16}/></button>;
  return <div className="myai-island" data-expanded={expanded} data-motion={motion} data-eco={state.eco} data-demo={demo}
    onPointerEnter={()=>{clearTimeout(leaving.current);if(!preview && !expanded)enter.current=setTimeout(()=>{if(!dragging.current)send("expand");},240);}}
    onPointerLeave={()=>{clearTimeout(enter.current);if(!preview && !dragging.current)leaving.current=setTimeout(()=>send("collapse"),680);}}
    onKeyDown={e=>{if(e.key==="Escape")send(picker?"cancelWorks":"collapse");}}>
    {!expanded?<div className="mi-compact">{grip}
      <button type="button" aria-label={title+" · "+activity} className="mi-open" onClick={()=>send("expand")}>
        <span className="mi-stack">{members.slice(0,3).map(m=><Face key={m.id} member={m} now={now}/>)}</span>
        <b>{demo?title:activity}</b>
      </button>
      {!!totalPending && <button type="button" className="mi-count" aria-label={pendingTitle+" "+totalPending} onClick={()=>send("inbox")}>{totalPending>99?"99+":totalPending}</button>}
    </div>:<>
      <header>{grip}{demo||!online||preview?<b>{title}</b>:
        <button className="mi-switch" type="button" aria-expanded={!!picker}
          aria-label={picker?(en?"Back":"返回"):(en?"Switch work":"切换工作")} onClick={()=>send(picker?"cancelWorks":"works")}>
          <b>{picker?(en?"Back":"返回"):(en?"Switch work":"切换工作")+(data.workNumber?" · "+data.workNumber:"")}</b><ChevronDown size={14}/>
        </button>}<small>{activity}</small>
        {!preview && <button type="button" className="mi-close" onClick={()=>send("disable")} aria-label={en?"Turn off island":"关闭灵动岛"}><X size={15}/></button>}
      </header>
      {!picker && !demo && online && (worksSummary.length>0 || allItems.length>0) && <nav className="mi-tabs" aria-label={en?"Island views":"灵动岛视图"}>
        <button type="button" aria-pressed={tab==="overview"} onClick={()=>setTab("overview")}>{en?"Now":"总览"}</button>
        <button type="button" aria-pressed={tab==="works"} onClick={()=>setTab("works")}>{en?"Works":"各工作"}{worksSummary.length?` (${worksSummary.length})`:""}</button>
        <button type="button" aria-pressed={tab==="tasks"} onClick={()=>setTab("tasks")}>{en?"Tasks":"待办"}{allItems.length?` (${allItems.length})`:""}</button>
      </nav>}
      {picker?<div className="mi-list" aria-label={en?"Works":"工作列表"}>
        {!picker.length && <div className="mi-empty">{en?"No works":"暂无工作"}</div>}
        {picker.map((w,i)=><button type="button" className="mi-work" aria-current={w.current}
          key={w.token} onClick={()=>send({pick:w.token})}>
          <small>{i+1}</small><b>{w.title||(en?"Untitled":"未命名")}</b>{w.current&&<Check size={15}/>}
        </button>)}
      </div>:tab==="works" && !demo && online?<div className="mi-list" aria-label={en?"All works status":"跨工作状态"}>
        <div className="mi-filters">
          {(["all","busy","waiting"] as const).map(m=><button key={m} type="button" aria-pressed={workMode===m}
            onClick={()=>setWorkMode(m)}>{{all:en?"All":"全部",busy:en?"Active":"忙碌",waiting:en?"Waiting":"待处理"}[m]}</button>)}
        </div>
        {!filteredWorks.length && <div className="mi-empty">{en?"No matching works":"暂无匹配工作"}</div>}
        {filteredWorks.map(w=><div className="mi-work-row" key={w.token} data-current={w.current||undefined}>
          <button type="button" className="mi-work-main" onClick={()=>send({jump:w.token})}>
            <b>{w.title||(en?"Untitled":"未命名")}</b>
            <span className="mi-badges">
              {w.running>0 && <i data-kind="run">{en?"Run ":"运行 "}{w.running}</i>}
              {w.pending>0 && <i data-kind="wait">{en?"Ask ":"拍板 "}{w.pending}</i>}
              {w.reviews>0 && <i data-kind="rev">{en?"Rev ":"核验 "}{w.reviews}</i>}
              {!w.running && !w.pending && !w.reviews && <i>{en?"Idle":"空闲"}</i>}
            </span>
          </button>
          {(w.pending>0 || w.reviews>0) && <button type="button" className="mi-filter-go"
            title={en?"Filter tasks for this work":"筛选此工作待办"}
            onClick={()=>{setWorkFilter(w.token);setTab("tasks");}}><ChevronRight size={14}/></button>}
        </div>)}
      </div>:tab==="tasks" && !demo && online?<div className="mi-list" aria-label={en?"Pending items":"待办与询问"}>
        {worksSummary.length>1 && <div className="mi-filters">
          <button type="button" aria-pressed={!workFilter} onClick={()=>setWorkFilter("")}>{en?"All works":"全部工作"}</button>
          {worksSummary.filter(w=>w.pending>0||w.reviews>0||w.token===workFilter).map(w=>
            <button key={w.token} type="button" aria-pressed={workFilter===w.token} onClick={()=>setWorkFilter(w.token)}>{w.title}</button>)}
        </div>}
        {data.feedback && <div className="mi-feedback" role="status">{data.feedback}</div>}
        {!filteredItems.length && <div className="mi-empty">{en?"Nothing waiting":"暂无待拍板或待核验事项"}</div>}
        {filteredItems.map(item=><ActionCard key={item.token} item={item} en={en} busy={data.busyToken===item.token} send={send}/>)}
      </div>:<><div className="mi-flow" data-flow={flow} key={flow}>
        {flow==="relay"?<><span>{name(data.from)}</span><i/><span>{name(data.to)}</span><small>{en?"Relay":"接力"}</small></>:
          flow==="blind"?<><i/><i/><i/><b>{en?"Independent blind answers":"盲答 · 独立进行"}</b></>:
          <><Radio size={15}/><span>{!online?(en?"Reconnecting…":"正在重新连接…"):en?"Members and quota":"成员与额度"}</span></>}
      </div>
      <div className="mi-list">
        {members.map(m=>{
          const expired=m.reset && m.reset<=now;
          return <button type="button" className="mi-member" key={m.id} data-status={m.status}
            disabled={demo} title={demo?undefined:en?"Usage and cost":"查看额度与统计"} onClick={()=>send("usage")}>
            <Face member={m} now={now}/><b>{m.label}</b><span>{statuses[m.status]}</span>
            <div>{expired?(en?"Refresh due":"待刷新"):m.quotaKind==="limited"?(en?"Limited":"已限额"):m.percent!==null?
              (m.quotaKind==="five_hour"?"5h ":m.quotaKind==="week"?(en?"Week ":"周 "):"")+m.percent+"%":
              m.quotaKind?(en?"No % reported":"未返回比例"):"—"}
              <small>{m.quotaKind && (!m.reset || expired) && (m.percent===null || expired)?
                (en?"CLI · /usage":"终端 · /usage"):
                (m.reset && !expired?(en?"Resets in ":"重置 "):"")+countdown(m.reset,now,en)}</small>
            </div>
          </button>;
        })}
        {!members.length && <div className="mi-empty">{online?(en?"Select a work in MyAI":"请在 MyAI 选择工作"):(en?"Waiting for desktop data":"等待桌面端恢复连接")}</div>}
      </div></>}
      <footer>{demo?<button type="button" className="mi-example" onClick={()=>setPhase(p=>p+1)}>{en?"Switch demo":"切换演示"}</button>:
        <button type="button" disabled={!online} onClick={()=>allItems.length?setTab("tasks"):send("inbox")}>
          {totalPending?<CircleAlert size={15}/>:<Inbox size={15}/>}{(en?"Inbox":"待处理")+" · "+(online?totalPending:"—")}</button>}
        {!demo&&<button className="mi-tree" type="button" disabled={!online||(!members.length&&!reviews)} onClick={()=>send("tree")}
          title={reviews?(en?"Review the next AI delivery in the task tree":"打开待核验步骤，优先查看阻塞后续任务的交付"):
            en?"Open the task tree or the step linked to the latest result in this room":"打开任务树，当前房间最近一次结果仅关联一个步骤时直接定位"}>
          <GitFork size={14}/>{reviews?reviewLabel:en?"Task tree":"任务树"}</button>}
        {preview?<span>{pendingTitle+" · "+totalPending}</span>:
          <button type="button" onClick={()=>send("open")}>{en?"Open MyAI":"打开 MyAI"}<ChevronRight size={14}/></button>}
      </footer>
    </>}
  </div>;
}
