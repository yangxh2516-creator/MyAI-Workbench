import { planAllowsNext, type PlanAction, type PlanRecord, type TaskPlan } from "@myai/shared/contracts";

type Step = TaskPlan["steps"][number];

// Definitions are topologically ordered. Invalidating a step reaches only its
// dependants, even across a chain of several parallel joins.
function invalidate(steps: Step[], changed: Set<string>) {
  for (const step of steps) {
    if (changed.has(step.id) || step.depends_on.some(id=>changed.has(id))) {
      changed.add(step.id);
      step.verdict = "open";
      step.note = "";
      delete step.ai_done;
    }
  }
}

export function projectPlan(work_id:string, entries: {revision:number; at:number; action:PlanRecord}[]): TaskPlan {
  const state:TaskPlan = {work_id, revision:0, version:0, goal:"", steps:[], history:[], evidence:[]};
  for (const entry of entries) {
    const {action} = entry;
    if (action.kind==="define") {
      const prev = new Map(state.steps.map(step=>[step.id,step]));
      const changed = new Set<string>();
      state.steps = action.steps.map(def=>{
        const old = prev.get(def.id);
        if (!old || state.goal!==action.goal || old.title!==def.title || old.criteria!==def.criteria ||
            old.depends_on.length!==def.depends_on.length || old.depends_on.some(id=>!def.depends_on.includes(id))) {
          changed.add(def.id);
        }
        return {...def, ...(old?.paused ? {paused:true} : {}), ...(old?.ai_done && {ai_done:old.ai_done}),
          run_ids:old?.run_ids ?? [], verdict:old?.verdict ?? "open", note:old?.note ?? ""};
      });
      invalidate(state.steps,changed);
      state.goal=action.goal;
      state.version++;
    } else if (action.kind==="archive") {
      state.goal="";
      state.steps=[];
    } else {
      const step = state.steps.find(s=>s.id===action.step_id)!;
      if (action.kind==="pause") step.paused=true;
      else if (action.kind==="resume") delete step.paused;
      else if (action.kind==="allow_next") {
        if(step.ai_done) step.ai_done={...step.ai_done,wait_for_review:false};
      }
      else if (action.kind==="reopen" && step.ai_done) {
        // Undoing verification is distinct from returning the delivery.
        // Keep the AI report. Only a restored gate blocks downstream work.
        const report=step.ai_done;
        if (report.wait_for_review) invalidate(state.steps,new Set([step.id]));
        step.ai_done=report;
        step.verdict="open";
        step.note="";
      } else if (!(action.kind==="ai_complete" && step.verdict==="accepted") &&
                 !(action.kind==="accept" && step.ai_done)) {
        // Adding the other check preserves the existing decision and downstream progress.
        invalidate(state.steps,new Set([step.id]));
      }
      if(action.kind==="ai_complete") {
        step.run_ids.push(action.run_id);
        step.ai_done={run_id:action.run_id,note:action.note,wait_for_review:action.wait_for_review,at:entry.at};
      }
      if (action.kind==="link") step.run_ids.push(action.run_id);
      if (action.kind==="unlink") step.run_ids=step.run_ids.filter(id=>id!==action.run_id);
      if (action.kind==="accept" || action.kind==="manual_complete" || action.kind==="return") {
        step.verdict = action.kind==="return" ? "returned" : "accepted";
        step.note = action.note;
      }
    }
    state.revision=entry.revision;
    state.history.push({...entry, version:state.version});
  }
  return state;
}

// A run may have been retracted under the existing room rules. Keep the
// old decision in the journal but don't count missing evidence as accepted.
export function checkPlanEvidence(state: TaskPlan) {
  const present = new Set(state.evidence.map(r=>r.id));
  const lost = state.steps.filter(s=>(s.verdict==="accepted" && s.run_ids.some(id=>!present.has(id))) ||
    (s.ai_done && !state.evidence.some(r=>r.id===s.ai_done!.run_id && r.reply_id && r.status==="completed")));
  if (lost.length) invalidate(state.steps,new Set(lost.map(s=>s.id)));
}

export function planConflict(state:TaskPlan, action:PlanAction):string|undefined {
  if (action.kind==="define") return;
  if (!state.steps.length) return "没有进行中的计划";
  if (action.kind==="archive") return;
  const step = state.steps.find(s=>s.id===action.step_id);
  if (!step) return "步骤已变更，请刷新计划";
  if (action.kind==="resume") return step.paused ? undefined : "步骤未暂停";
  if (step.paused) return "请先恢复暂停的步骤";
  if (action.kind==="allow_next") {
    if (step.verdict!=="open" || !step.ai_done?.wait_for_review) return "该步骤没有等待放行的 AI 交付";
    if (step.depends_on.some(id=>!state.steps.some(s=>s.id===id && planAllowsNext(s)))) return "请先核验或放行前置步骤";
    return;
  }
  if (action.kind==="pause") return step.verdict==="accepted" ? "已完成的步骤不能暂停" : undefined;
  if (action.kind==="link") {
    if (step.run_ids.includes(action.run_id)) return "这次运行已关联到该步骤";
  } else if (action.kind==="unlink") {
    if (!step.run_ids.includes(action.run_id)) return "该步骤未关联这次运行";
  } else if (action.kind==="return" && !step.run_ids.length) {
    return "请先关联需要退回的运行";
  } else if (action.kind==="reopen") {
    if (step.verdict!=="accepted") return "只能取消已完成的步骤";
  } else if (action.kind==="accept" || action.kind==="manual_complete") {
    if (step.verdict==="accepted") return "该步骤已经验收";
    if (step.depends_on.some(id=>!state.steps.some(s=>s.id===id && planAllowsNext(s)))) {
      return "请先验收所有前置步骤";
    }
    if (action.kind==="manual_complete") {
      if (step.run_ids.length) return "已关联回复的步骤请按回复验收";
      return;
    }
    const evidence = new Map(state.evidence.map(item=>[item.id,item]));
    if (step.run_ids.some(id=>!evidence.has(id))) return "请先解除已失效的运行关联";
    const latest = evidence.get(step.run_ids.at(-1) ?? "");
    if (!latest?.reply_id || latest.status!=="completed") return "请先关联一次有完整回复的已完成运行";
  }
}
