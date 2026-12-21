import {useEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {ArrowUpRight,ChevronLeft,ChevronRight,RefreshCw,X} from "lucide-react";
import type {DailyBrief as Report} from "@myai/shared/contracts";
import {dayKey} from "@myai/shared/daily";
import {api,type AgentInfo,type RoomId} from "../lib/api.ts";
import {agentDisplayName} from "../lib/agentTheme.ts";
import {useLang} from "../lib/i18n.tsx";
import {activityRank,needsAction,summarizeRows,type WorkBrief} from "../lib/dailyBrief.ts";
import "./daily-brief.css";

type Target={step:string;revision:number}|"recovery"|"tree"|"board"|"timeline"|"inbox"|{room:RoomId;message:number};
type Props={
  agents:readonly AgentInfo[];archived:ReadonlySet<string>;active:string|null;
  close:()=>void;show:(work:string,where:Target)=>void;
};
const results={merged:["已合并","Merged"],completed:["已结束","Completed"],queued:["排队","Queued"],starting:["启动","Starting"],running:["运行","Running"],
  stopped:["停止","Stopped"],failed:["失败","Failed"],usage_limit:["限额","Limited"]};
const verdicts={pending:["待复核","Pending"],approved:["复核通过","Approved"],changes_requested:["需修改","Changes requested"],
  waiting_env:["待核实环境","Check environment"],needs_reconfirm:["需重确认","Reconfirm"],retracted:["已撤回","Retracted"],superseded:["已替代","Superseded"]};
function number(value:number){return value.toLocaleString();}
function tokens(total:ReturnType<typeof summarizeRows>){
  return total.reported?(total.partial?"≥ ":"")+number(total.tokens):"—";
}
function shift(date:string,days:number){
  const d=new Date(date+"T12:00:00");
  d.setDate(d.getDate()+days);
  return dayKey(d);
}

function Details({w,agents,show,en}:{w:WorkBrief;agents:Props["agents"];show:Props["show"];en:boolean}){
  const l=en?1:0;
  const p=w.plan;
  const result=w.results;
  const select=(target:Target)=>show(w.work_id,target);
  const toStep=(s:WorkBrief["plan"]["ready"][number])=><li key={s.id}>
    <button className="db-plan-link" onClick={()=>select({step:s.id,revision:p.revision})}>
      #{s.number} {s.title}<ArrowUpRight/></button></li>;
  return <div className="db-details">
    <div className="db-section">
      <div className="db-jumps">
        <button onClick={()=>select("tree")}>{en?"Task tree":"任务树"}<ArrowUpRight/></button>
        <button onClick={()=>select("recovery")}>{en?"Restart checks":"中断核对"}{w.recovery>0?" · "+w.recovery:""}<ArrowUpRight/></button>
        <button onClick={()=>select("timeline")}>{en?"Timeline":"时间线"}<ArrowUpRight/></button>
        {!!w.decisions&&<button onClick={()=>select("inbox")}>{en?"Questions now ":"当前询问 "}{w.decisions}<ArrowUpRight/></button>}
        {!!w.board&&<button onClick={()=>select("board")}>{en?"Board proposals now ":"当前黑板提案 "}{w.board}<ArrowUpRight/></button>}
        {!!w.suggestions&&<button onClick={()=>select("tree")}>{en?"Plan proposals now ":"当前计划建议 "}{w.suggestions}<ArrowUpRight/></button>}
      </div>
      {!!p.accepted.length&&<div className="db-bullet"><b>{en?"Newly accepted":"当天验收"}</b>
        <ul>{p.accepted.map(toStep)}</ul></div>}
      <div className="db-bullet"><b>{en?"Results":"运行结果"}</b>
        <div>{en?"Completed ":"完成 "}{result.completed} · {en?"Failed ":"失败 "}{result.failed} · {en?"Limited ":"限额 "}{result.limited} · {en?"Stopped ":"停止 "}{result.stopped}
          {result.interrupted>0&&<span> · {en?"Interrupted ":"重启中断 "}{result.interrupted}</span>}
          {result.changes>0&&<span> · {en?"File changes ":"文件变动 "}{result.changes}{en?"":" 次"}</span>}</div>
      </div>
      {!!w.reviews.length&&<div className="db-bullet"><b>{en?"Review updates":"复核更新"}</b>
        <div>{w.reviews.map(r=>verdicts[r.verdict][l]+" "+r.total).join(" · ")}</div></div>}
      {p.total>0&&<div className="db-bullet"><b>{en?"Plan status":"计划状态"}</b>
        <div>{en?"Paused ":"暂停 "}{p.paused} · {en?"Returned ":"退回 "}{p.returned} · {en?"Linked, verify ":"已关联待核对 "}{p.check} · {en?"Waiting on dependencies ":"等待前置 "}{p.waiting}</div>
      </div>}
      {!!p.ready.length&&<div className="db-bullet"><b>{en?"Ready":"可以开始"}</b>
        <ul>{p.ready.slice(0,3).map(toStep)}
          {p.ready.length>3&&<li>{en?"Plus "+(p.ready.length-3)+" more in the task tree":"另有 "+(p.ready.length-3)+" 步，见任务树"}</li>}</ul></div>}
      {w.usage.runs>0&&<div className="db-bullet"><b>{en?"Usage":"资源消耗"}</b>
        <div>{tokens(summarizeRows([w]))} Token · {en?"Full counts ":"完整回执 "}{w.usage.complete_runs}/{w.usage.runs}
          {w.usage.cost_usd!==undefined&&<span> · {en?"Reference cost":"费用参考"} {"$"+w.usage.cost_usd.toFixed(4)} ({w.usage.cost_runs}/{w.usage.runs})</span>}</div>
      </div>}
    </div>
    {!!w.recent.length&&<div className="db-traces">
      <h4>{en?"Latest results · up to 8":"最近结束的运行 · 最多 8 条"}</h4>
      {w.recent.map((r,n)=><button key={n} disabled={r.message===null}
        onClick={()=>{if(r.message!==null)select({room:r.room,message:r.message});}}>
        <time>{new Date(r.at).toLocaleTimeString(en?"en-GB":"zh-CN",{hour:"2-digit",minute:"2-digit"})}</time>
        <span>{agentDisplayName(r.agent_id,agents)} · {r.room==="main"?(en?"Table":"圆桌"):(en?"Private":"单间")}</span>
        <span>{r.interrupted?(en?"Interrupted":"重启中断"):results[r.status][l]}{r.changes>0&&" · "+r.changes+(en?" file changes":" 次文件变动")}{r.review&&" · "+verdicts[r.review][l]}</span>
        <small>{r.display_no?"#"+r.display_no:r.message?(en?"Source":"原文"):(en?"No link":"无原文")}</small>
      </button>)}
    </div>}
  </div>;
}

export function DailyBrief({agents,archived,active,close,show}:Props){
  const en=useLang()==="en";
  const ref=useRef<HTMLDialogElement>(null);
  const [day,date]=useState<string>();
  const [reload,refresh]=useState(0);
  const [result,set]=useState<Report>();
  const [busy,loading]=useState(true);
  const [error,fail]=useState(false);
  const [all,includeArchived]=useState(false);
  const [query,search]=useState("");
  const [filter,filterBy]=useState("all");
  const [who,pick]=useState<string>();
  const [expanded,toggle]=useState<string|null>(active);
  useEffect(()=>{
    const node=ref.current!;
    node.showModal?.();
    if(!node.open)node.open=true;
    return ()=>node.close?.();
  },[]);
  useEffect(()=>{
    let current=true;
    loading(true);fail(false);
    void api.dailyBrief(day).then(data=>{
      if(current){set(data);pick(undefined);}
    }).catch(()=>{if(current)fail(true);}).finally(()=>{if(current)loading(false);});
    return ()=>{current=false;};
  },[day,reload]);
  const data=result&&result.date===(day??result.today)?result:undefined;
  const rows=(data?.works??[]).filter(w=>all||!archived.has(w.work_id));
  const total=summarizeRows(rows);
  const list=rows.filter(w=>w.title.toLowerCase().includes(query.trim().toLowerCase())&&
    (!who||w.active.some(p=>p.agent_id===who))&&
    (filter==="all"||(filter==="active"?w.active.length>0:filter==="action"?needsAction(w):activityRank(w)>=2)))
    .sort((a,b)=>activityRank(b)-activityRank(a));
  return createPortal(<dialog className="db-dialog" ref={ref} aria-label={en?"Work overview":"工作总览"} onCancel={e=>{e.preventDefault();close();}}>
    <header>
      <h2>{en?"Work overview":"工作总览"}</h2>
      <div className="db-date">
        <button aria-label={en?"Previous day":"前一天"} disabled={!data||busy} onClick={()=>date(shift(data!.date,-1))}><ChevronLeft/></button>
        <input aria-label={en?"Report date":"简报日期"} type="date" value={day??data?.date??""} max={result?.today}
          onChange={e=>{if(e.target.value&&e.target.validity.valid)date(e.target.value);}}/>
        <button aria-label={en?"Next day":"后一天"} disabled={!data||data.date>=data.today||busy} onClick={()=>date(shift(data!.date,1))}><ChevronRight/></button>
        <button onClick={()=>{date(undefined);refresh(n=>n+1);}}>{en?"Today":"今天"}</button>
      </div>
      <button aria-label={en?"Refresh":"刷新"} disabled={busy} onClick={()=>refresh(n=>n+1)}><RefreshCw/></button>
      <button aria-label={en?"Close":"关闭"} onClick={close}><X/></button>
    </header>
    {error&&<p role="alert">{en?"Refresh failed. Retry to get the latest results.":"刷新失败，请重试。已有数据以上次读取时间为准。"}</p>}
    {busy&&!data&&<p role="status">{en?"Loading report…":"正在读取工作记录…"}</p>}
    {data&&<>
      <div className="db-intro"><h3>{en?"Daily brief":"当日简报"}</h3>
        <small>{rows.length}{en?" works · read ":" 个工作 · 读取于 "}{new Date(data.as_of).toLocaleTimeString(en?"en-GB":"zh-CN")}</small>
      </div>
      <div className="db-numbers">
        <div>{en?"Steps accepted":"当天验收"}<strong>{total.done}</strong></div>
        <div>{en?"Runs completed":"运行完成"}<strong>{total.completed}</strong></div>
        <div>Token<strong>{tokens(total)}</strong></div>
        <div>{en?"Pending now":"当前待处理"}<strong>{total.pending}</strong></div>
        <div>{en?"Running / queued now":"当前运行 / 排队"}<strong>{total.running} / {total.queued}</strong></div>
      </div>
      {!!total.people.size&&<div className="db-people">
        {[...total.people].map(([id,p])=><button key={id} aria-pressed={id===who} onClick={()=>pick(id===who?undefined:id)}>
          {agentDisplayName(id,agents)} · {p.running} / {p.queued}
          {p.works.length>1&&<b>{p.works.length}{en?" works":" 个工作"}</b>}
        </button>)}
      </div>}
      <div className="db-controls">
        <input type="search" aria-label={en?"Search work":"搜索工作"} value={query} onChange={e=>search(e.target.value)} placeholder={en?"Work name":"搜索工作名称"}/>
        <select value={filter} aria-label={en?"Filter":"筛选"} onChange={e=>filterBy(e.target.value)}>
          <option value="all">{en?"All works":"全部工作"}</option>
          <option value="active">{en?"Running or queued":"正在运行或排队"}</option>
          <option value="action">{en?"Needs attention":"需要关注"}</option>
          <option value="events">{en?"Activity or pending":"有进展或待办"}</option>
        </select>
        {!!archived.size&&<label><input type="checkbox" checked={all} onChange={e=>{includeArchived(e.target.checked);pick(undefined);}}/>
          {en?"Include archived":"包含归档"}</label>}
      </div>
      {!list.length&&<p>{en?"No matching works.":"没有符合条件的工作。"}</p>}
      {list.map(w=>{
        const open=w.work_id===expanded;
        const count=w.decisions+w.board+w.suggestions+w.recovery;
        const s=summarizeRows([w]);
        return <section className="db-work" key={w.work_id}>
          <button className="db-row" aria-expanded={open} onClick={()=>toggle(open?null:w.work_id)}>
            <ChevronRight/>
            <span><strong>{w.title}</strong>
              <small>{archived.has(w.work_id)&&(en?"Archived · ":"已归档 · ")}
                {w.active.length?(en?"Running ":"运行 ")+s.running+(en?" · queued ":" · 排队 ")+s.queued:(en?"Idle now":"当前空闲")}
                {count>0&&(en?" · Pending ":" · 待处理 ")+count}{w.recovery>0&&(en?" · Restart check":" · 有中断")}</small>
            </span>
            <span>{w.plan.total?w.plan.done+" / "+w.plan.total:(en?"No plan":"未建计划")}
              {w.plan.total>0&&<progress value={w.plan.done} max={w.plan.total}/>}
            </span>
            <span>{en?"Accepted ":"验收 "}{w.plan.accepted.length}<small>{tokens(s)} Token</small></span>
          </button>
          {open&&<Details {...{w,en,agents,show}}/>}
        </section>;
      })}
      <p className="db-hint">{en?"Totals cover all included works. Filters narrow the list. Acceptance reflects the selected day’s closing plan. Usage follows start dates, results follow end dates. Review counts use the latest change date. Current queues and pending items are live at refresh. — means missing, ≥ means incomplete.":
        "顶部汇总包含所选范围内所有工作。筛选只改变列表。计划按当天结束时的状态统计，消耗按开始日，结果按结束日，复核按最近更新日。当前待处理包括未答询问、黑板提案、计划建议和中断核对。切换日期不改变当前占用及待处理。— 表示未知，≥ 表示回执不全。"}</p>
    </>}
  </dialog>,document.body);
}
