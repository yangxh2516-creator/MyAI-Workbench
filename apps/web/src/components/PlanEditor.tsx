import { keepEditor, recoverEditor } from "../lib/planRecovery.ts";
import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type { PlanAction, TaskPlan } from "@myai/shared/contracts";
import { useLang } from "../lib/i18n.tsx";
import type { PlanModel } from "../lib/useTaskPlan.ts";

type DraftStep = Extract<PlanAction,{kind:"define"}>["steps"][number];
const newStep = ():DraftStep=>({id:crypto.randomUUID(),title:"",criteria:"",depends_on:[]});

export function PlanEditor({base,model}:{base:TaskPlan; model:PlanModel}) {
  const en=useLang()==="en";
  const screen=model.dialog?.screen;
  const draft=screen?.kind==="edit" ? screen.draft : undefined;
  const [goal,setGoal]=useState(draft?.goal ?? base.goal);
  const [steps,setSteps]=useState<DraftStep[]>(()=>draft?.steps ?? (base.steps.length
    ? base.steps.map(({id,title,criteria,depends_on})=>({id,title,criteria,depends_on})) : [newStep()]));
  const [archive,setArchive]=useState(false);
  function change(id:string, patch:Partial<DraftStep>) {
    setSteps(prev=>prev.map(s=>s.id===id?{...s,...patch}:s));
  }
  function remove(id:string) {
    setSteps(prev=>prev.filter(s=>s.id!==id).map(s=>({...s,depends_on:s.depends_on.filter(d=>d!==id)})));
  }
  function move(i:number,delta:number) {
    const next=[...steps];
    next.splice(i+delta,0,...next.splice(i,1));
    setSteps(next);
  }
  const label=(index:number)=> (en?"Step ":"步骤 ")+(index+1);
  const old=new Map(base.steps.map(s=>[s.id,s]));
  const changed=new Set<string>();
  for(const step of steps) {
    const prev=old.get(step.id);
    if (!prev || goal.trim()!==base.goal || step.title.trim()!==prev.title || step.criteria.trim()!==prev.criteria ||
        step.depends_on.length!==prev.depends_on.length ||
        step.depends_on.some(id=>!prev.depends_on.includes(id)||changed.has(id))) changed.add(step.id);
  }
  const removed=base.steps.filter(s=>!steps.some(item=>item.id===s.id));
  const reset=base.steps.filter(s=>(s.verdict==="accepted" || s.ai_done) && changed.has(s.id));
  const dirty=changed.size || removed.length || steps.some((s,i)=>base.steps[i]?.id!==s.id);
  const [storageError,setStorageError]=useState(false);
  const [cached,setCached]=useState(()=>!!recoverEditor(base));
  const initial=useRef({steps,goal});
  useEffect(()=>{
    if (initial.current.steps===steps && initial.current.goal===goal && !draft) return;
    const ok=keepEditor(base,dirty ? {kind:"define",goal,steps} : undefined);
    setStorageError(!ok);
    if (ok) setCached(!!dirty);
  },[base,dirty,goal,steps,draft]);
  function discard() {
    if (!window.confirm(en?"Discard local edits? Your saved plan and draft history will stay intact.":
        "放弃本机暂存的修改？正式计划和历史草稿都会保留。")) return;
    if (keepEditor(base)) model.close();
    else setStorageError(true);
  }
  const disabled=!goal.trim() || steps.some(s=>!s.title.trim()) || !dirty;
  if (archive) return <div className="plan-confirm">
    <h3>{base.goal}</h3>
    <p>{en?"Archive this plan? Its decisions will remain in the history. Runs and files stay in place."
      :"归档当前计划后可以创建新目标。验收记录会保留，运行和文件不受影响。"}</p>
    <footer>
      <button type="button" onClick={()=>setArchive(false)}>{en?"Back":"返回"}</button>
      <button type="button" className="plan-primary" onClick={()=>void model.save({kind:"archive"})}>{en?"Archive plan":"确认归档"}</button>
    </footer>
  </div>;
  return <form onSubmit={e=>{
    e.preventDefault();
    if (!disabled) void model.save({kind:"define",goal,steps});
  }}>
    {storageError && <p className="plan-caution" role="alert">{en?"Local draft unavailable. Keep this window open.":"本机草稿保存失败，请暂时不要关闭窗口。"}</p>}
    {cached && !storageError && <div className="plan-tools">
      <span>{en?"Local draft · Not applied to your plan":"已暂存在本机，尚未写入正式计划"}</span>
      <button type="button" onClick={discard}>{en?"Discard edits":"放弃暂存"}</button>
    </div>}
    {draft && <p className="plan-caution">{en?"Draft. Check the goal, criteria and dependencies before saving.":"草稿尚未保存。请核对目标、验收标准和前置依赖。"}</p>}
    <label className="plan-field">{en?"Goal":"目标"}
      <input required maxLength={180} value={goal} placeholder={en?"What will you deliver?":"最终要交付什么？"} onChange={e=>setGoal(e.target.value)}/>
    </label>
    <p>{en?"Steps are independent until you select prerequisites. This plan never starts an agent."
      :"默认各步骤可以并行。需要等其他步骤完成时，勾选前置步骤。保存计划不会派单。"}</p>
    <ol className="plan-editor">
      {steps.map((s,i)=><li key={s.id}>
        <div className="plan-row">
          <strong>{String(i+1).padStart(2,"0")}</strong>
          <input aria-label={label(i)} required maxLength={120} value={s.title}
            placeholder={en?"Step name":"步骤名称"} onChange={e=>change(s.id,{title:e.target.value})}/>
          <button aria-label={(en?"Move up ":"上移 ")+label(i)} type="button" disabled={i===0||s.depends_on.includes(steps[i-1]!.id)}
            onClick={()=>move(i,-1)}><ArrowUp/></button>
          <button aria-label={(en?"Move down ":"下移 ")+label(i)} type="button" disabled={i===steps.length-1||steps[i+1]!.depends_on.includes(s.id)}
            onClick={()=>move(i,1)}><ArrowDown/></button>
          <button aria-label={(en?"Remove ":"删除 ")+label(i)} type="button" disabled={steps.length===1}
            onClick={()=>remove(s.id)}><Trash2/></button>
        </div>
        <div className="plan-subfield">
          <textarea rows={s.criteria.length>34?2:1} aria-label={label(i)+(en?" criteria":" 验收标准")} maxLength={300} value={s.criteria}
            placeholder={en?"Acceptance criteria (optional)":"验收标准（可选）"} onChange={e=>change(s.id,{criteria:e.target.value})}/>
          {i>0 && <details className="plan-dep-picker">
            <summary>{en?"Depends on":"前置步骤"} · {s.depends_on.length
              ? steps.slice(0,i).flatMap((p,j)=>s.depends_on.includes(p.id)?[j+1]:[]).join(en?", ":"、")
              : en?"None":"无"}</summary>
            <div className="plan-deps">
            {steps.slice(0,i).map((p,j)=><label key={p.id} title={p.title||label(j)}>
              <input type="checkbox" aria-label={label(i)+(en?" depends on ":" 依赖 ")+label(j)}
                checked={s.depends_on.includes(p.id)} onChange={e=>change(s.id,{depends_on:e.target.checked
                  ? [...s.depends_on,p.id] : s.depends_on.filter(id=>id!==p.id)})}/>
              <span>{j+1}. {p.title || label(j)}</span>
            </label>)}
            </div>
          </details>}
        </div>
      </li>)}
    </ol>
    <button className="plan-add" type="button" disabled={steps.length>=50} onClick={()=>setSteps(prev=>[...prev,newStep()])}>
      <Plus/>{en?"Add step":"添加步骤"}
    </button>
    {!!removed.length && <p className="plan-caution">{en?"Removed from this version":"从本版移除"} · {removed.map(s=>s.title).join(" / ")}</p>}
    {!!reset.length && <p className="plan-caution">{en?"Recheck after saving":"保存后需要重新验收"} · {reset.map(s=>s.title).join(" / ")}</p>}
    <footer>
      {!!base.goal && <button type="button" onClick={()=>setArchive(true)}>{en?"Archive":"归档计划"}</button>}
      <button type="button" onClick={model.close}>{en?"Cancel":"取消"}</button>
      <button className="plan-primary" disabled={disabled} type="submit">
        {base.goal ? (en?"Save version ":"保存新版 ")+"v"+(base.version+1) : en?"Create plan":"创建计划"}
      </button>
    </footer>
  </form>;
}
