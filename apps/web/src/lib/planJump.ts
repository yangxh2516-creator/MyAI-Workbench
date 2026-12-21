import type {Run,TaskPlan} from "@myai/shared/contracts";

export type PlanJump=
  | {work:string;step:string;revision:number}
  | {work:string;run:string;room:string};

// Run and plan identifiers stay in the main window. The island sends a
// navigation command without learning which work or steps it targets.
export function latestResult(work:string,room:string,runs:readonly Run[]):PlanJump|undefined{
  const list=runs.filter(r=>r.work_id===work&&r.room===room&&r.ended_at!==null&&
    !r.blind_group_id&&!r.input_msg_range?.startsWith("plan:"))
    .sort((a,b)=>b.ended_at!-a.ended_at!);
  if(!list[0]||list[0].ended_at===list[1]?.ended_at)return;
  return {work,room,run:list[0].id};
}
export function targetStep(plan:TaskPlan,jump:PlanJump):string|undefined{
  if(plan.work_id!==jump.work)return;
  if("step" in jump){
    return jump.revision===plan.revision?plan.steps.find(s=>s.id===jump.step)?.id:undefined;
  }
  if(!plan.evidence.some(e=>e.id===jump.run&&e.room===jump.room))return;
  const matches=plan.steps.filter(s=>s.run_ids.includes(jump.run));
  return matches.length===1?matches[0]!.id:undefined;
}
