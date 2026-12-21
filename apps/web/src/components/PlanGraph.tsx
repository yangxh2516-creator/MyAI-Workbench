import { useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Circle, CircleAlert, CircleCheck, RotateCcw, Maximize2, X, GitFork, Minus, Plus, Square } from "lucide-react";
import { planAllowsNext, type TaskPlan } from "@myai/shared/contracts";
import type { AgentInfo } from "../lib/api.ts";
import { agentColors, agentDisplayName } from "../lib/agentTheme.ts";
import { dependencyPath, dependencyRows, fitDependencyRows, nodeHeight, rowGap } from "../lib/dependencyLayout.ts";
import { useLang } from "../lib/i18n.tsx";
import { AgentAvatar } from "./AgentAvatar.tsx";

type Props={plan:TaskPlan; agents:readonly AgentInfo[]; onStep:(id:string)=>void;
  disabled:boolean;error:string;onToggle:(step:TaskPlan["steps"][number])=>void};

function useGraphWidth(visible:boolean) {
  const ref=useRef<HTMLDivElement>(null);
  const [width,setWidth]=useState(0);
  useLayoutEffect(()=>{
    const graph=ref.current;
    if(!visible || !graph) return;
    setWidth(graph.clientWidth);
    if(typeof ResizeObserver==="undefined") return;
    const observer=new ResizeObserver(([entry])=>{
      if(entry) setWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(graph);
    return ()=>observer.disconnect();
  },[visible]);
  return {ref,width};
}

export function PlanGraph({plan,agents,onStep,onToggle,disabled,error}:Props) {
  const en=useLang()==="en";
  const {steps}=plan;
  const evidence=new Map(plan.evidence.map(e=>[e.id,e]));
  const graph = dependencyRows(steps);
  const { rows, nodes } = graph;
  const [focus, setFocus] = useState<number | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const columns = Math.max(1, ...rows.map(row => row.length));
  const independent = rows.length === 1 && columns > 1;
  const inline=useGraphWidth(true);
  const large=useGraphWidth(expanded);
  const [scale,setScale]=useState(100);
  const items=steps.map((step,i)=>{
    const {parents}=nodes[i]!;
    const run=evidence.get(step.run_ids.at(-1) ?? "");
    const blocked=parents.some(p=>!planAllowsNext(steps[p]!));
    const running=plan.execution?.state==="running" && plan.execution.stages[plan.execution.index]?.step_id===step.id;
    const missing=step.run_ids.some(id=>!evidence.has(id));
    const returned=step.verdict==="returned", accepted=step.verdict==="accepted";
    const ready=!accepted && !returned && !blocked && !missing && run?.status==="completed" && !!run.reply_id;
    const status=running ? (en?"Running":"执行中") : step.paused ? (en?"Paused":"已暂停") : accepted ? (run ? (en?"Accepted":"已验收") : (en?"Done":"已完成"))
      : step.ai_done ? (en?"To verify":"待核验")
      : returned ? (en?"Returned":"已退回")
      : missing ? (en?"Missing evidence":"证据已失效")
      : blocked ? (en?"Waiting":"等前置")
      : !run ? (en?"To do":"待完成") : ready ? (en?"Review":"待验收") : (en?"Needs reply":"待补交");
    const agent=run ? agentDisplayName(run.agent_id,agents) : "";
    const accent=run ? agentColors(run.agent_id).fg : "var(--activity-dim)";
    const deps=parents.length ? (en?"After ":"依赖 ")+parents.map(n=>n+1).join(en?", ":"、") : "";
    const attempts=step.run_ids.length>1 ? step.run_ids.length+(en?" attempts":" 次运行") : "";
    const sub=[agent,status,deps,attempts].filter(Boolean).join(" · ");
    return {step,run,agent,parents,accent,sub,status,deps,accepted,returned,blocked,missing,ready,running,alert:!running && !step.paused && (returned||missing||ready)};
  });
  const attention=items.filter(i=>i.alert);
  const gate=plan.execution?.state==="waiting" ? plan.execution.stages[plan.execution.index]?.step_id : undefined;
  const next=attention.find(i=>i.step.id===gate) ?? attention.find(i=>i.returned || i.missing) ?? attention[0] ?? items.find(i=>!i.step.paused && !i.blocked && !i.accepted);
  const title = en ? "Step dependencies" : "步骤依赖";
  const branchColor = (i: number) => {
    const row = rows[nodes[i]!.depth]!;
    return row.length === 1 ? "var(--activity-accent)" :
      ["var(--plan-blue)", "var(--plan-purple)", "var(--activity-accent)", "var(--plan-orange)"][row.indexOf(i) % 4];
  };
  const zoom = en ? "Expand graph" : "放大查看";
  function canvas(view:ReturnType<typeof useGraphWidth>,percent=100) {
    const fitted=independent ? graph : fitDependencyRows(graph,view.width);
    const height=Math.max(0,fitted.rows.length*(nodeHeight+rowGap)-rowGap);
    return <div className="plan-canvas" onMouseLeave={()=>setFocus(null)}>
      <div className="plan-graph" ref={view.ref} data-independent={independent || undefined}
        style={{zoom:percent/100,height:independent ? undefined : height}}>
        {!independent && <svg aria-hidden="true" className="plan-rails" width="100%" height={height}
          viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none">
          {items.flatMap((item,i)=>item.parents.map(p=>({p,i})))
            .sort((a,b)=>Number(b.i!==focus && b.p!==focus)-Number(a.i!==focus && a.p!==focus))
            .map(({p,i})=>{
              const selected=focus===p || focus===i;
              const color=branchColor(rows[nodes[i]!.depth]!.length > 1 ? i : p);
              return <path key={p+"-"+i} fill="none" vectorEffect="non-scaling-stroke"
                d={dependencyPath(fitted,p,i)} strokeWidth={selected ? 2.5 : 1.6}
                stroke={selected ? "var(--activity-accent)" : color}
                strokeOpacity={selected ? 1 : focus!==null ? .18 : .95}
                strokeDasharray={!planAllowsNext(items[p]!.step) ? "4 3" : undefined}/>;
            })}
        </svg>}
        {fitted.rows.map((row,level)=><div className="plan-level" key={level} data-depth={nodes[row[0]!]!.depth} style={{height:independent ? undefined : nodeHeight, marginTop:level ? rowGap : 0}}>
          {!independent && level>0 && nodes[fitted.rows[level-1]![0]!]!.depth===nodes[row[0]!]!.depth &&
            <span className="plan-wrap-note">{en?"Same level":"同层并行"}</span>}
          {row.map(i=>{
            const {step,run,agent,accent,sub,status,deps,accepted,returned,blocked,alert,parents}=items[i]!;
            const canCheck=accepted || !step.paused && !items[i]!.running && (!returned && !blocked && !items[i]!.missing && (!run || items[i]!.ready));
            const gate=plan.execution?.state==="waiting" && !plan.execution.hold && plan.execution.stages[plan.execution.index]?.step_id===step.id;
            const label=accepted ? (en?"Reopen":"取消完成") : gate ? (en?"Verify and continue":"人类核验并继续执行") :
              step.ai_done ? (en?"Verify":"人类核验") : run ? (en?"Accept reply":"验收回复") : (en?"Mark done":"标记完成");
            const ai=step.ai_done ? (en?"AI completed":"AI 已完成") : (en?"No AI report":"AI 尚未提交完成依据");
            const related=focus!==null && (parents.includes(focus) || nodes[focus]?.parents.includes(i));
            return <div className="plan-cell" key={step.id}>
              <div className="plan-face">
                <button type="button" data-plan-step={step.id} data-verdict={step.verdict}
                  data-running={items[i]!.running||undefined} data-paused={step.paused} data-blocked={blocked||undefined} data-attention={alert||undefined} data-related={related||undefined}
                  onMouseEnter={()=>setFocus(i)} onFocus={()=>setFocus(i)} onBlur={()=>setFocus(null)}
                  title={[step.title,sub,step.note,step.criteria].filter(Boolean).join(" · ")}
                  onClick={()=>{ if (dialog.current?.open) dialog.current.close(); onStep(step.id); }}>
                  <span className="plan-meta">
                    <span className="plan-avatar" style={{color:branchColor(i)}}>
                      {i+1}
                    </span>
                    <em>{status}</em>
                    {!canCheck && (returned?<RotateCcw/>:alert?<CircleAlert/>:null)}
                  </span>
                  <strong>{step.title}</strong>
                  <small>{run && <span style={{color:accent}}><AgentAvatar id={run.agent_id} label={agent}/></span>}
                    {returned && step.note ? step.note : blocked ? deps : agent || step.criteria || deps}</small>
                </button>
                <div className="plan-marks">
                  <span data-ai-done={!!step.ai_done} role="img" aria-label={ai+" · "+step.title}
                    title={step.ai_done ? ai+" · "+step.ai_done.note : ai}>
                    {step.ai_done ? <CircleCheck/> : <Circle/>}<span>AI<b>{en?" done":" 完成"}</b></span>
                  </span>
                  {canCheck ? <label className="plan-check" title={label+" · "+step.title}>
                    <input type="checkbox" aria-label={label+" · "+step.title} checked={accepted} disabled={disabled}
                      onFocus={()=>setFocus(i)} onBlur={()=>setFocus(null)} onChange={()=>onToggle(step)}/>
                    <span>{en?"Verify":<><b>人类</b>核验</>}</span>
                  </label> : <span aria-disabled="true"><Square/><span>{en?"Verify":<><b>人类</b>核验</>}</span></span>}
                </div>
              </div>
            </div>;
          })}
        </div>)}
      </div>
    </div>;
  }
  return <>
    {next && <button type="button" className="plan-next" onClick={()=>onStep(next.step.id)}>
      <span>{attention.length ? (en?"Needs attention":"待处理")+" "+attention.length : (en?"Next":"下一步")}</span>
      <strong>{next.step.title}</strong><ChevronRight/>
    </button>}
    <div className="plan-graph-bar">
      <GitFork/>{independent ? (en ? "No prerequisites" : "未设前置关系") : columns>1 ? (en ? "Parallel branches" : "并行分支") : title}
      <button type="button" onClick={()=>{setFocus(null);setScale(100);setExpanded(true);dialog.current?.showModal();}}>
        <Maximize2/>{zoom}
      </button>
    </div>
    {canvas(inline)}
    <dialog ref={dialog} className="plan-map" aria-label={title} onClose={()=>{setExpanded(false);setFocus(null);}}>
      <div className="plan-graph-bar">
        <strong title={plan.goal}>{plan.goal}</strong>
        <div className="plan-zoom" role="group" aria-label={en?"Graph zoom":"任务树缩放"}>
          <button type="button" aria-label={en?"Zoom out":"缩小"} disabled={scale<=70} onClick={()=>setScale(v=>v-10)}><Minus/></button>
          <button type="button" title={en?"Reset zoom":"恢复默认缩放"} onClick={()=>setScale(100)}>{scale}%</button>
          <button type="button" aria-label={en?"Zoom in":"放大"} disabled={scale>=160} onClick={()=>setScale(v=>v+10)}><Plus/></button>
        </div>
        <button type="button" onClick={()=>dialog.current?.close()} aria-label={en?"Close":"关闭"}><X/></button>
      </div>
      {!independent && rows.length>1 && <p className="plan-legend">
        {en ? "Solid lines allow continuation. Dashed lines are pending. Focus a step to trace its connections."
          : "实线表示可以继续，虚线表示仍在等待前置步骤。悬停或用键盘聚焦步骤可查看相连路径。"}
      </p>}
      {error && <p role="alert" className="plan-caution">{error}</p>}
      {expanded && canvas(large,scale)}
    </dialog>
  </>;
}
