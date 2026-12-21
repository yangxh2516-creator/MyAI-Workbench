import { duration } from "../lib/runDuration.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Clock3, FileDiff, GitBranch, GitMerge, Info, ListFilter, Maximize2, MessageSquarePlus, Minimize2, Search, ShieldCheck, UserRound, Users, X } from "lucide-react";
import type { ApiResponse, Message, Review, Run, Work } from "@myai/shared/contracts";
import { agentColors, agentDisplayName } from "../lib/agentTheme.ts";
import { api, type AgentInfo, type RoomId } from "../lib/api.ts";
import { graphRows, conciseRows, visibleExcerpt, groupActivity, highlights, latestReplyGroup, needsAttention, hasFailure, live, pageActivity, type ActivityGroup, type ActivityNode, type ActivityRow } from "../lib/activityGraph.ts";
import { useLang, useT } from "../lib/i18n.tsx";
import { statusLabel } from "../lib/runLabels.ts";
import { AgentAvatar } from "./AgentAvatar.tsx";
import { readDraft } from "../lib/planDraft.ts";
import { TaskPlanPanel, type PlanActions } from "./TaskPlanPanel.tsx";
import { useTaskPlan } from "../lib/useTaskPlan.ts";
import { dependencyRows, railPath } from "../lib/dependencyLayout.ts";
import "../styles/activity.css";

interface Props {
  planActions?:PlanActions;
  onTimeline:()=>void;
  onTreeColumns?:(count:number)=>void;
  roomMessages?:readonly Message[];
  planEpoch?: number;
  mode: "timeline" | "tree";
  nodes: ActivityNode[];
  work: Work;
  works?: readonly Work[];
  agents: readonly AgentInfo[];
  onRoom: (room:RoomId) => void;
  onMessage?: (room:RoomId, id:number) => void;
  onWorkMessage?: (work:string,room:RoomId,id:number) => void;
  onWork?: (work:string) => void;
  onDiff: (id:string) => void;
  onReview: (review:Review) => void;
  limit: number;
  expand: () => void;
  fetchMore?: () => void;
  fetchText: string;
  loading: boolean;
}

const time = (ts:number) => new Date(ts).toTimeString().slice(0,5);
const mark = (r:Run) => agentColors(r.agent_id).fg;
const muted = "var(--text-muted)";
function tone(row:ActivityRow) {
  if (row.extra?.kind==="plan_decision") return row.extra.accepted ? "var(--status-ok)" : "var(--status-warn)";
  if (row.phase === "decision") return row.run?.trace?.decision === "chosen" ? "var(--status-ok)" : "var(--status-warn)";
  if (row.phase === "supplement") return "var(--accent-primary)";
  return row.run ? mark(row.run) : row.extra ? "var(--accent-primary)" : muted;
}

function isDraft(run:Run) {
  return !run.trigger_msg_id && run.input_msg_range?.startsWith("plan:");
}

function DraftRecord({run}:{run:Run}) {
  const en=useLang()==="en";
  const [text,setText]=useState("");
  const [error,setError]=useState("");
  const plan=useMemo(()=>readDraft(text),[text]);
  function download() {
    const url=URL.createObjectURL(new Blob([JSON.stringify(plan,null,2)],{type:"application/json"}));
    const a=document.createElement("a");
    a.href=url;
    a.download="MyAI-plan-"+run.id.slice(0,8)+".json";
    a.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  return <>
    <div className="activity-links">
      {live(run) && <button onClick={()=>void api.stopRun(run.work_id,run.id).catch(e=>setError(String(e)))}>
        {en?"Stop draft":"停止起草"}</button>}
      {run.status==="completed" && !text && <button onClick={()=>void api.draftResult(run.work_id,run.id)
        .then(r=>{setText(r.content ?? "");setError("");}).catch(e=>setError(String(e)))}>
        {en?"View draft":"查看草稿"}</button>}
      {plan && <button onClick={download}>{en?"Save JSON":"另存为 JSON"}</button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {text && <pre className="whitespace-pre-wrap">{plan ? [plan.goal,...plan.steps.map((s,i)=>(i+1)+". "+s.title)].join("\n") : text}</pre>}
  </>;
}

function RunDetails({run, agents, onMessage, onRoom, dismiss, attach}: Pick<Props,"agents"|"onMessage"|"onRoom"> & {run:Run;dismiss:()=>void;attach?:()=>void}) {
  const en = useLang() === "en";
  const t = useT();
  const [inputs,setInputs] = useState<ApiResponse<"runInputs">>();
  const [error,setError] = useState(false);
  const [attempt,setAttempt] = useState(0);
  const trace = run.trace;
  useEffect(()=>{
    if (trace?.input_count == null) return;
    let current = true;
    setError(false);
    setInputs(undefined);
    void api.runInputs(run.work_id,run.id).then(data=>{ if(current) setInputs(data); })
      .catch(()=>{ if(current) setError(true); });
    return ()=>{ current=false; };
  },[run.id,run.work_id,trace?.input_count,run.prompt_sha256,attempt]);
  const jump = (room:RoomId,id:number) => onMessage ? onMessage(room,id) : onRoom(room);
  return <section className="activity-details" aria-label={en?"Run details":"运行详情"}>
    <header><strong>{agentDisplayName(run.agent_id,agents)} · {run.error_text==="daemon_restart"?(en?"Interrupted by restart":"重启中断"):statusLabel(run.status,t)}</strong>
      <button type="button" aria-label={t.close} onClick={dismiss}><X size={15}/></button></header>
    {isDraft(run) && <DraftRecord run={run}/>}
    <div>{run.actual_model_id || run.model_slug || run.agent_id} · {run.access_mode==="read" ? (en?"Read only":"只读") : (en?"Write":"可写")}</div>
    <div>{new Date(run.started_at).toLocaleDateString(en?"en":"zh-CN")} · {en?"Queued":"排队"} {time(run.started_at)}
      {trace?.started != null && <> · {en?"Started":"开始"} {time(trace.started)}</>}
      {run.ended_at != null && <> · {en?"Ended":"结束"} {time(run.ended_at)}</>}
    </div>
    {trace?.started != null && <div>{en?"Waited ":"等待 "}{duration(trace.started-run.started_at,en)}
      {run.ended_at != null && <> · {en?"Ran for ":"运行 "}{duration(run.ended_at-trace.started,en)}</>}</div>}
    <div className="activity-links">
      {attach && <button type="button" onClick={attach}>{en?"Link to step":"关联到步骤"}</button>}
      {run.trigger_msg_id && <button onClick={()=>jump(run.room,run.trigger_msg_id!)}>{en?"Open request":"查看触发消息"}</button>}
      {trace?.reply_id && <button onClick={()=>jump(run.room,trace.reply_id!)}>{en?"Open reply":"查看回复"}</button>}
      {trace?.supplements.map(s=><button key={s.id} onClick={()=>jump(run.room,s.id)}>
        {en?"Supplement":"补充"} · {s.status==="accepted"?(en?"Accepted":"已接收"):s.status==="pending"?(en?"Sending":"发送中"):(en?"Unconfirmed":"送达未确认")}
      </button>)}
    </div>
    {trace?.input_count == null ? <p>{live(run)?(en?"Waiting for the input list":"等待组装输入"):(en?"No input list recorded":"此轮未记录输入清单")}</p>
      : error ? <button onClick={()=>setAttempt(v=>v+1)}>{en?"Could not load inputs. Retry":"输入清单加载失败，点击重试"}</button>
      : inputs===null ? <p>{en?"No input list recorded":"此轮未记录输入清单"}</p> : inputs ? <>
        <p>{en?"Prompt entries may be clipped. Open originals by global ID.":"本轮组装的消息可能只取了片段。点全局编号查看原文。"}</p>
        {([ [run.room,inputs.room_ids,en?"Room":"本房间"], [inputs.notes_room,inputs.notes_ids,en?"Notes":"跨房笔记"] ] as const)
          .map(([room,ids,label])=>room && ids.length>0 && <details key={label}>
            <summary>{label} · {ids.length}</summary>
            <div className="activity-links">{ids.map(id=>inputs.unavailable?.includes(id)
              ? <span key={id}>#{id} {en?"unavailable":"已不可用"}</span>
              : <button key={id} onClick={()=>jump(room,id)}>#{id}</button>)}</div>
          </details>)}
      </> : <p>{en?"Loading inputs…":"正在加载输入清单…"}</p>}
  </section>;
}

type TimelineFilter="focus"|"all"|"linked"|"pending"|"errors";
type SavedTimelineState={
  filter:TimelineFilter;
  query:string;
  search:boolean;
  scrollTop:number;
  folded:Record<string,boolean>;
  showAllBranches:Record<string,boolean>;
};

export type TimelineStage="dispatch"|"parallel"|"converge"|"relay"|"review"|"rework";
export function timelineStages(group:ActivityGroup,rows:readonly ActivityRow[]):TimelineStage[] {
  const out:TimelineStage[]=[];
  if(group.runs.length>0) out.push("dispatch");
  const parallel=Boolean(group.blind) || rows.some(r=>r.lane>=1) ||
    group.runs.filter(r=>!r.trace?.parent).length>=2;
  if(parallel) out.push("parallel");
  const converge=group.extras.some(e=>e.kind==="merge") || rows.some(r=>(r.inputs?.length??0)>=2);
  if(converge) out.push("converge");
  const relay=group.runs.some(r=>r.trace?.relation==="relay" || r.trace?.relation==="quote");
  if(relay) out.push("relay");
  const review=group.extras.some(e=>e.kind==="review") || group.runs.some(r=>r.trace?.relation==="review");
  if(review) out.push("review");
  const rework=group.extras.some(e=>(e.kind==="plan_decision" && !e.accepted) || (e.kind==="review" && e.review.verdict==="changes_requested")) ||
    group.runs.some(r=>r.trace?.relation==="retry");
  if(rework) out.push("rework");
  return out;
}

function EventList({group, compact, focus, messages, agents, onRoom, onMessage, onWork, onDiff, onReview, onHistory, inspect, selected, savedFold, onFoldChange, savedBranches, onBranchesChange}:
  Pick<Props,"agents"|"onRoom"|"onMessage"|"onWork"|"onDiff"|"onReview"> &
  {group:ActivityGroup;compact:boolean;focus:boolean;messages:ReadonlyMap<number,Message>;inspect:(r:Run)=>void;selected?:string;onHistory:()=>void;
    savedFold?:boolean;onFoldChange?:(folded:boolean)=>void;savedBranches?:boolean;onBranchesChange?:(expanded:boolean)=>void}) {
  const t = useT();
  const en = useLang() === "en";
  const allRows = useMemo(()=>{
    const all=graphRows(group,"timeline");
    // Preserve dispatch and response anchors for real handoffs. Compact routine pairs only.
    return focus && group.runs.length===1 ? conciseRows(all) : all;
  },[group,focus]);
  const stages=useMemo(()=>timelineStages(group,allRows),[group,allRows]);
  const byId = useMemo(()=>new Map(group.runs.map(r=>[r.id,r])),[group]);
  const [closed,setClosed] = useState<boolean|undefined>(savedFold);
  const [showAllBranches,setShowAllBranches] = useState<boolean>(savedBranches ?? false);
  useEffect(()=>{ setClosed(savedFold); },[savedFold,group.id]);
  useEffect(()=>{ setShowAllBranches(savedBranches ?? false); },[savedBranches,group.id]);
  const hiddenBranchRows = useMemo(()=>{
    const maxRawLane=Math.max(0,...allRows.map(r=>r.lane));
    if(maxRawLane<2 || allRows.length<=6) return 0;
    return allRows.filter(r=>r.lane>=2 && !(r.run && live(r.run)) && r.phase!=="decision" &&
      !(r.extra?.kind==="review" && r.extra.review.verdict==="changes_requested") &&
      !(r.extra?.kind==="plan_decision" && !r.extra.accepted)).length;
  },[allRows]);
  const rows = useMemo(()=>{
    if(showAllBranches || hiddenBranchRows===0) return allRows;
    return allRows.filter(r=>r.lane<2 || (r.run && live(r.run)) || r.phase==="decision" ||
      (r.extra?.kind==="review" && r.extra.review.verdict==="changes_requested") ||
      (r.extra?.kind==="plan_decision" && !r.extra.accepted));
  },[allRows,showAllBranches,hiddenBranchRows]);
  const fold = rows.length>1 && !group.active && (closed ?? compact);
  const first = group.runs.find(r=>!r.trace?.parent);
  const blind = group.blind;
  const name = (r:Run)=>agentDisplayName(r.agent_id,agents);
  const gap = 70;
  const [traced,setTraced]=useState<string>();
  const splitRoot=rows[0]?.id==="origin" && rows.some(row=>row.phase==="start" && row.lane===0 || row.combined && row.lane===0);
  const laneOf=(row:ActivityRow)=>row.id==="origin" ? 0 : Math.min(3,row.lane+Number(splitRoot));
  const maxLane = Math.max(0,...rows.map(laneOf));
  const x = (lane:number)=>18+lane*(maxLane===3 ? 23 : 30);
  const xs = rows.map(row=>x(laneOf(row)));
  const y = (i:number)=>gap*(i+0.5);
  const positions = new Map(rows.map((r,i)=>[r.id,i]));
  const jump = (room:RoomId,id?:number|null)=>id && onMessage ? onMessage(room,id) : onRoom(room);
  const sealed = !!blind && !blind.summary?.published;
  function content(row:ActivityRow) {
    const r = row.run, extra = row.extra;
    if (extra) {
      if (extra.kind==="plan_decision") return {
        title:(extra.accepted ? (en?"Accepted":"验收通过") : (en?"Returned":"退回修改"))+" · "+extra.title,
        sub:["v"+extra.version,extra.note].filter(Boolean).join(" · "),
        icon:extra.accepted?<Check/>:<UserRound/>, click:onHistory,
      };
      if (extra.kind==="snapshot") return {title:t.taskTreeSnapshotNode, sub:extra.snapshot.diff_summary || extra.snapshot.run_id.slice(0,8),
        icon:<FileDiff/>, click:()=>onDiff(extra.snapshot.run_id)};
      if (extra.kind==="review") {
        const v = extra.review;
        const verdict = {pending:t.revPending,approved:t.revApproved,changes_requested:t.revChanges,waiting_env:t.revWaiting,
          needs_reconfirm:t.revReconfirm,retracted:t.revRetracted,superseded:t.revSuperseded}[v.verdict];
        return {title:t.taskTreeReviewNode+" · "+verdict,sub:agentDisplayName(v.reviewer_agent_id,agents),icon:<ShieldCheck/>,click:()=>onReview(v)};
      }
      if (extra.kind==="merge") return {title:t.taskTreeMergeNode,sub:extra.message.content_md.replace(/\s+/g," ").slice(0,100),
        icon:<GitMerge/>,click:()=>jump("main",extra.message.id)};
      return {title:t.taskTreeChildForkPrefix+extra.childWork.title,sub:extra.childWork.fork_source_room ?? "main",
        icon:<GitBranch/>,click:()=>onWork?.(extra.childWork.id)};
    }
    if (!r) {
      if(first && isDraft(first)) return {title:en?"Plan draft":"任务树起草",
        sub:en?"Independent read-only run":"独立只读运行",icon:<GitBranch/>,click:()=>inspect(first)};
      const count = blind?.runs.filter(r=>!live(r)).length;
      const state = blind?.runs.some(live) ? t.taskTreeBlindRunning+" "+count+"/"+blind.runs.length
        : !sealed ? t.taskTreeBlindPublished : blind?.summary ? t.taskTreeBlindReady : (en?"Awaiting group data":"等待分组状态");
      return {title:blind?t.taskTreeBlindGroup:(en?"Your request":"你发起任务"),
        sub:blind?state:first?.trace?.title || (first?.room==="main"?t.taskTreeMainLane:t.taskTreeSoloLane),
        icon:blind?<Users/>:<UserRound/>,click:()=>first && jump(first.room,first.trigger_msg_id)};
    }
    if(isDraft(r)) return {title:name(r)+" · "+(en?"Plan draft":"任务树起草"),sub:statusLabel(r.status,t),
      icon:<GitBranch/>,click:()=>inspect(r)};
    const tr = r.trace;
    if (row.note) return {title:en?"Your supplement":"你补充了要求",
      sub:row.note.status==="accepted"?(en?"Accepted by ":"本轮已接收 · ")+name(r):row.note.status==="pending"?(en?"Sending":"发送中"):(en?"Delivery uncertain":"送达未确认"),
      icon:<MessageSquarePlus/>,click:()=>jump(r.room,row.note?.id)};
    if (row.phase==="decision" && group.olderPermissions?.has(r.id)) return {
      title:en?"Earlier permission request":"历史授权请求",sub:name(r)+(en?" · No choice recorded":" · 未选择，查看原文"),icon:<Clock3/>,click:()=>jump(r.room,tr?.reply_id)};
    if (row.phase==="decision") return {title:tr?.decision==="pending"?(en?"Your decision":"等你拍板"):(en?"Decision recorded":"已选择"),
      sub:name(r)+(en?" · Open options":" · 查看选项"),icon:tr?.decision==="pending"?<UserRound/>:<Check/>,click:()=>jump(r.room,tr?.reply_id)};
    const actor = name(r);
    const icon = <AgentAvatar id={r.agent_id} label={actor}/>;
    const relation = r.blind_phase==="supplement" ? "supplement" : tr?.relation ?? "history";
    const kind = {request:en?"Assigned":"接到任务",relay:en?"Handoff":"接力",review:en?"Review":"复核",quote:en?"Forwarded":"转交",
      blind:en?"Independent":"独立作答",retry:en?"Retry":"重试",decision:en?"After decision":"按决定继续",supplement:t.taskTreeBlindSupplement,
      history:en?"History":"历史运行"}[relation];
    const elapsed = r.ended_at != null && tr?.started != null ? duration(r.ended_at-tr.started,en) : "";
    const parent = tr?.parent && byId.get(tr.parent);
    const room = r.room==="main"? t.taskTreeMainLane:t.taskTreeSoloLane;
    const status = r.error_text==="daemon_restart"?(en?"Interrupted by restart":"重启中断"):statusLabel(r.status,t);
    const verb = r.status==="completed" && tr?.reply_id ? (en?"replied":"回复") : status;
    const click = ()=>jump(r.room,sealed && r.blind_group_id ? null : tr?.reply_id ?? r.trigger_msg_id);
    const excerpt=visibleExcerpt(r,messages.get(tr?.reply_id ?? -1));
    if (row.phase==="result") {
      const action=row.combined && r.status==="completed" && relation!=="request" && relation!=="history" ? kind : verb;
      const fallback=parent ? (en?"From ":"来自 ")+name(parent) : room;
      return {title:actor+" "+action,sub:excerpt || fallback,elapsed,icon,click};
    }
    const detail = parent ? (en?"From ":"来自 ")+name(parent) : tr?.parent ? (en?"Earlier run":"上游在更早记录中") : room;
    const extraInputs = row.inputs?.length ? (en?"Includes ":"输入含 ")+row.inputs.map(name).join("、") : "";
    const showStatus = live(r) || tr?.started == null || r.ended_at == null;
    const sub = [relation==="history" ? tr?.title || excerpt || detail : detail, extraInputs,
      showStatus && relation!=="history" ? status : ""].filter(Boolean).join(" · ");
    const title=relation==="relay" || relation==="request"
      ? (en?"Sent to ":"发给 ")+actor : actor+" "+(relation==="history" ? status : kind);
    return {title,sub,icon,click};
  }
  const headline=first && isDraft(first) ? (en?"Plan draft":"任务树起草") : first?.trace?.title || (blind?t.taskTreeBlindGroup:[...new Set(group.runs.map(name))].join(en?", ":"、"));
  const summary=group.recentFailure ? (en?"Error":"出错") : needsAttention(group) ? (en?"Attention":"待处理")
    : group.active ? (en?"Active":"进行中") : group.runs.length+(en?" runs":" 次运行");
  const stageLabels:Record<TimelineStage,string>=en
    ? {dispatch:"Dispatch",parallel:"Parallel",converge:"Merge",relay:"Relay",review:"Review",rework:"Rework"}
    : {dispatch:"派发",parallel:"并行",converge:"汇合",relay:"接力",review:"复核",rework:"退回返工"};
  return <section className="activity-group" data-tree-node={blind?.id}>
    {rows.length>1 && <button className="activity-fold" type="button" aria-expanded={!fold}
      title={headline} disabled={group.active} onClick={()=>{const next=!fold;setClosed(next);onFoldChange?.(next);}}>
      {!group.active && (fold?<ChevronRight/>:<ChevronDown/>)}
      {fold && <span>{headline}</span>}
      <small>{summary}</small>
    </button>}
    {!fold && stages.length>1 && <div className="activity-stages" aria-label={en?"Collaboration stages":"协作阶段"}>
      {stages.map(st=><span key={st} data-stage={st}>{stageLabels[st]}</span>)}
    </div>}
    {!fold && hiddenBranchRows>0 && <button type="button" className="activity-branch-toggle"
      aria-expanded={showAllBranches}
      onClick={()=>{const next=!showAllBranches;setShowAllBranches(next);onBranchesChange?.(next);}}>
      {showAllBranches
        ? (en?"Collapse extra branches":"折叠多余分支")
        : (en?`Expand ${hiddenBranchRows} more branch items`:`展开其余 ${hiddenBranchRows} 项并行分支`)}
    </button>}
    {!fold && rows.some(r=>r.inputs?.length) && <div className="activity-key">
      <span>{en?"Dispatch":"触发"}</span><span>{en?"Reply in prompt":"回复随本轮传入"}</span>
    </div>}
    {!fold && <div className="activity-rows" onMouseLeave={()=>setTraced(undefined)} style={{paddingLeft:x(maxLane)+20}}>
      <svg className="activity-rails" width={x(maxLane)+18} height={rows.length*gap} aria-hidden="true">
        {rows.map((row,i)=>row.inputs?.map(other=>{
          const prev = positions.get("result:"+other.id) ?? positions.get("run:"+other.id);
          if (prev===undefined || prev>=i) return null;
          return <path key={row.id+":"+other.id} data-input-from={other.id}
            d={railPath(xs,prev,i,gap,true)}
            fill="none" stroke={mark(other)} strokeWidth="1.5" strokeDasharray="3 4"/>;
        }))}
        {rows.map((row,i)=>{
          const prev = row.from ? positions.get(row.from) : undefined;
          if (prev===undefined || prev>=i) return null;
          const tx=xs[i]!,ty=y(i);
          const path = railPath(xs,prev,i,gap,false);
          const active = row.phase==="start" && row.run?.status==="running";
          const connected=traced && (row.run?.id===traced || rows[prev]?.run?.id===traced);
          return <g key={row.id} stroke={tone(row)} fill="none" opacity={!traced || connected ? 1 : .25}>
            <path d={path} strokeOpacity=".9" strokeWidth={connected ? 2.2 : 1.4}/>
            {active && <path className="activity-flow" d={path} strokeWidth="2.6" strokeDasharray="5 30"/>}
            <path d={`M${tx-2.5} ${ty-20}l2.5 3 2.5-3`} strokeWidth="1.3"/>
          </g>;
        })}
      </svg>
      {rows.map((row,i)=>{
        const data = content(row);
        const r = row.run;
        const warn = (row.phase==="result" || row.phase==="start") && (r?.status==="failed" || r?.status==="usage_limit") ||
          row.phase==="decision" && r?.trace?.decision==="pending" && !group.olderPermissions?.has(r.id) ||
          row.extra?.kind==="review" && row.extra.review.verdict==="changes_requested";
        const dot=row.phase==="start" && !!r && !live(r) && r.trace?.started!=null && r.ended_at!=null && !warn;
        const showDuration=row.phase==="result" && data.elapsed;
        return <div key={row.id} className="activity-event"
          onMouseEnter={()=>setTraced(r?.id)} onFocus={()=>setTraced(r?.id)} onBlur={()=>setTraced(undefined)} data-phase={row.phase} data-live={!!r && live(r) || undefined} style={{height:gap}} data-alert={warn || undefined} data-selected={r?.id===selected && !!r || undefined}>
          <span className="activity-symbol" data-dot={dot||undefined}
            style={{left:xs[i]!-x(maxLane)-32,color:tone(row)}}>
            {dot ? null : data.icon}
            {showDuration && <small title={data.elapsed}>{data.elapsed!.replace("不足 1 秒","<1秒").replaceAll(" ","")}</small>}
          </span>
          <button type="button" data-tree-node={row.id==="origin"?undefined:row.id} onClick={data.click}
            title={data.title+" · "+data.sub} className="activity-open">
            <span><strong>{data.title}</strong><time>{time(row.at)}</time></span>
            <span><span>{data.sub}</span>{row.phase==="start" && r && live(r) && <Clock3 size={12}/>}</span>
          </button>
          {r && row.phase==="result" && !sealed && r.trace?.reply_id && <button type="button" className="activity-source" onClick={data.click}>
            <span aria-hidden="true">↪</span> {en?"Original message":"查看原消息"}
          </button>}
          {r && (row.phase==="start" || row.combined) && !(sealed && r.blind_group_id) && <button type="button" className="activity-inspect" onClick={()=>inspect(r)}
            aria-label={(en?"Run details · ":"运行详情 · ")+name(r)} aria-expanded={selected===r.id}><Info size={14}/></button>}
        </div>;
      })}
    </div>}
  </section>;
}

export function ActivityView(props:Props) {
  const {nodes,work,agents,loading} = props;
  const t=useT(), en=useLang()==="en";
  const timelineMemoryRef=useRef(new Map<string,SavedTimelineState>());
  const [filter,setFilter]=useState<TimelineFilter>("focus");
  const [query,setQuery]=useState("");
  const [search,setSearch]=useState(false);
  const [selected,setSelected]=useState<string>();
  const [zoomed,setZoomed]=useState(false);
  const [reducedMotion,setReducedMotion]=useState(false);
  const [foldedMap,setFoldedMap]=useState<Record<string,boolean>>({});
  const [branchesMap,setBranchesMap]=useState<Record<string,boolean>>({});
  const scrollRef=useRef<HTMLDivElement>(null);
  const prevWorkId=useRef(work.id);
  useEffect(()=>{
    if(prevWorkId.current!==work.id) {
      prevWorkId.current=work.id;
      const next=timelineMemoryRef.current.get(work.id);
      setFilter(next?.filter ?? "focus");
      setQuery(next?.query ?? "");
      setSearch(next?.search ?? false);
      setFoldedMap(next?.folded ?? {});
      setBranchesMap(next?.showAllBranches ?? {});
      setSelected(undefined);
      requestAnimationFrame(()=>{
        if(scrollRef.current) scrollRef.current.scrollTop=next?.scrollTop ?? 0;
      });
    }
  },[work.id]);
  useEffect(()=>{
    const existing=timelineMemoryRef.current.get(work.id);
    timelineMemoryRef.current.set(work.id,{
      filter,query,search,
      scrollTop:existing?.scrollTop ?? scrollRef.current?.scrollTop ?? 0,
      folded:foldedMap,
      showAllBranches:branchesMap,
    });
  },[work.id,filter,query,search,foldedMap,branchesMap]);
  useEffect(()=>{
    if(!zoomed)return;
    const onKey=(e:KeyboardEvent)=>{if(e.key==="Escape")setZoomed(false);};
    window.addEventListener("keydown",onKey);
    return ()=>window.removeEventListener("keydown",onKey);
  },[zoomed]);
  const messages=useMemo(()=>new Map(props.roomMessages?.map(m=>[m.id,m])),[props.roomMessages]);
  useEffect(()=>{if(props.mode==="tree")setSelected(undefined);},[props.mode]);
  const plan=useTaskPlan(work.id,props.planEpoch ?? 0,en);
  const {onTreeColumns,mode}=props;
  useLayoutEffect(()=>{
    if (mode!=="tree" || !onTreeColumns) return;
    const rows=dependencyRows(plan.data?.steps ?? []).rows;
    onTreeColumns(Math.max(0,...rows.map(row=>row.length)));
  },[mode,onTreeColumns,plan.data?.steps]);
  const groups=useMemo(()=>groupActivity(nodes,plan.data),[nodes,plan.data]);
  const recent=latestReplyGroup(groups);
  const available=useMemo(()=>groups.flatMap(g=>g.runs.filter(r=>r.ended_at!=null && !live(r) &&
    (!r.blind_group_id || g.blind?.summary?.published))),[groups]);
  const term=query.trim().toLowerCase();
  const lists=useMemo(()=>({focus:highlights(groups),all:groups,linked:groups.filter(g=>g.linked),
    pending:groups.filter(needsAttention),errors:groups.filter(hasFailure)}),[groups]);
  const matches=(term ? groups : lists[filter]).filter(g=>!term ||
    g.extras.some(n=>n.kind==="plan_decision" && n.title.toLowerCase().includes(term)) ||
    g.runs.some(r=>[r.id,r.trace?.title,r.agent_id,agentDisplayName(r.agent_id,agents),r.actual_model_id,visibleExcerpt(r,messages.get(r.trace?.reply_id ?? -1))].join(" ").toLowerCase().includes(term)));
  const {visible, shown, total}=pageActivity(matches,props.limit);
  const more=shown<total || props.fetchMore;
  const moreText=loading ? t.taskTreeLoading : shown<total
    ? t.taskTreeShowMore.replace("{shown}", String(shown)).replace("{loaded}", String(total))
    : props.fetchText;
  const current=selected && visible.flatMap(g=>g.runs).find(r=>r.id===selected);
  const origin=props.works?.find(w=>w.id===work.fork_source_work_id);
  const tree=props.mode==="tree";
  const byDay=new Map<string,ActivityGroup[]>();
  for (const group of visible) {
    const date=new Date(group.ts).toLocaleDateString(en?"en":"zh-CN",{year:"numeric",month:"long",day:"numeric"});
    if (!byDay.has(date)) byDay.set(date,[]);
    byDay.get(date)!.push(group);
  }
  const renderGroup=(g:ActivityGroup)=><EventList key={g.id} {...props} group={g}
    focus={!term && filter==="focus"} messages={messages}
    compact={!term && filter==="focus" && g!==visible[0] && g!==recent && !g.active && !needsAttention(g) &&
      !g.blind && !g.runs.some(r=>r.trace?.decision) && !g.extras.some(e=>e.kind!=="snapshot")}
    selected={selected} onHistory={()=>plan.open({kind:"history"})}
    savedFold={foldedMap[g.id]}
    onFoldChange={f=>setFoldedMap(prev=>({...prev,[g.id]:f}))}
    savedBranches={branchesMap[g.id]}
    onBranchesChange={b=>setBranchesMap(prev=>({...prev,[g.id]:b}))}
    inspect={r=>setSelected(prev=>prev===r.id?undefined:r.id)}/>;

  return <div className="activity-view" data-mode={props.mode} data-zoomed={zoomed||undefined} data-reduced-motion={reducedMotion||undefined}>
    <TaskPlanPanel messages={messages} actions={props.planActions} model={plan} tree={tree} work={work} groups={groups} available={available} agents={agents}
      onMessage={props.onMessage} onRoom={props.onRoom}/>
    {tree ? <button type="button" className="plan-timeline" onClick={props.onTimeline}>
      {en?"See runs and reviews in Timeline":"去时间线查看运行与复核"} <ChevronRight size={14}/>
    </button> : <>
    <nav aria-label={en?"Filter activity":"筛选时间线"}>
      {(["focus","linked","pending","errors","all"] as const).map(key=><button key={key} type="button"
        data-filter={key} aria-pressed={!term && key===filter} onClick={()=>{setFilter(key);setQuery("");setSelected(undefined);}}>
        {{focus:en?"Key":"重点",all:en?"All":"全部",linked:en?"Team":"协作",pending:en?"Open":"待处理",errors:en?"Errors":"出错"}[key]}
        {key!=="focus" && lists[key].length>0 && <span>{lists[key].length}</span>}
      </button>)}
      <button type="button" className="activity-tool" aria-pressed={reducedMotion}
        title={en?"Reduce timeline motion":"关闭时间线动效"} onClick={()=>setReducedMotion(v=>!v)}>
        {en?"Still":"静"}
      </button>
      <button type="button" className="activity-tool" aria-pressed={zoomed}
        aria-label={zoomed?(en?"Exit zoom":"退出放大"):(en?"Zoom timeline":"放大时间线")}
        onClick={()=>setZoomed(v=>!v)}>
        {zoomed?<Minimize2 size={14}/>:<Maximize2 size={14}/>}
      </button>
      <button className="activity-search" aria-label={en?"Search":"搜索任务"} aria-expanded={search} onClick={()=>{setSearch(v=>!v);setQuery("");}}>
        {search?<X size={15}/>:<Search size={15}/>}
      </button>
    </nav>
    {search && <input autoFocus type="search" value={query} onChange={e=>setQuery(e.target.value)}
      onKeyDown={e=>{if(e.key==="Escape"){setSearch(false);setQuery("");}}}
      placeholder={en?"Requests, agents, reply excerpts, run IDs":"搜索要求、成员、回复摘录、运行 ID"}/>}
    <div className="activity-scroll" ref={scrollRef}
      onScroll={e=>{const cur=timelineMemoryRef.current.get(work.id);if(cur)cur.scrollTop=e.currentTarget.scrollTop;}}
      key={work.id+filter+term}>
      {work.fork_source_work_id && (filter==="all" || filter==="focus") && !term && <button className="activity-origin" data-tree-node="fork-origin" disabled={!origin || !work.fork_source_msg_id}
        onClick={()=>origin && work.fork_source_msg_id && props.onWorkMessage?.(origin.id,work.fork_source_room ?? "main",work.fork_source_msg_id)}>
        <GitBranch size={15}/>{t.taskTreeForkOriginPrefix}{origin?.title ?? t.taskTreeForkOriginDeleted}
        {work.fork_source_msg_id ? " #"+work.fork_source_msg_id : ""}
      </button>}
      <div className="activity-scope">{en?"This work":"当前工作"} · {work.title}</div>
      {[...byDay].map(([date,day],i)=>{
        const label=<>{date}<span>{day.length}{en?" groups":" 组"}</span></>;
        const items=day.map(renderGroup);
        return !term && filter==="all" ?
          <details className="activity-day" key={date} open={i===0 || day.some(g=>g.active)}>
            <summary className="activity-date">{label}</summary>{items}
          </details> :
          <section className="activity-day" key={date}>
            <div className="activity-date">{label}</div>{items}
          </section>;
      })}
      {!term && filter==="focus" && lists.focus.length<groups.length &&
        <button type="button" className="activity-more" onClick={()=>setFilter("all")}>
          {en?"Show other activity":"查看其余记录"} · {groups.length-lists.focus.length}
        </button>}
      {!visible.length && <div className="activity-empty"><ListFilter size={18}/>{!nodes.length?t.taskTreeEmpty:en?"No matching tasks loaded":"已加载的记录中暂无匹配任务"}</div>}
      {more && <button type="button" data-testid="load-more-runs" onClick={()=>{
        props.expand();
        if (shown>=total) props.fetchMore?.();
      }} disabled={loading} className="activity-more">{moreText}</button>}
    </div>
    {current && <RunDetails key={current.id} run={current} agents={agents} onRoom={props.onRoom} onMessage={props.onMessage}
      attach={plan.data?.goal && available.includes(current) ? ()=>plan.open({kind:"attach",run:current}) : undefined}
      dismiss={()=>setSelected(undefined)}/>}
    </>}
  </div>;
}
