import {planAllowsNext,type TaskPlan} from "@myai/shared/contracts";

export type Selection="all"|"open"|"ready"|"none";
export function selectedSteps(plan:TaskPlan,kind:Selection) {
  const permitted=new Set(plan.steps.filter(planAllowsNext).map(s=>s.id));
  const done=new Set(plan.steps.filter(s=>s.verdict==="accepted").map(s=>s.id));
  return new Set(plan.steps.filter(s=>kind==="all" ||
    (kind==="open" && !done.has(s.id)) ||
    (kind==="ready" && !done.has(s.id) && !s.ai_done && !s.paused && s.depends_on.every(id=>permitted.has(id))))
    .map(s=>s.id));
}

// Explicit, human-reviewed quotations. Never copy comments, messages,
// evidence, run IDs, paths from snapshots, or routing instructions.
export function planContext(plan:TaskPlan,chosen:ReadonlySet<string>,criteria:boolean,goal:boolean,en:boolean,check=false){
  const selected=plan.steps.filter(s=>chosen.has(s.id));
  if(!selected.length)return "";
  const num=new Map(plan.steps.map((s,i)=>[s.id,i+1]));
  const ready=selectedSteps(plan,"ready");
  const text=(s:string)=>s.replace(/[\r\n\t\u2028\u2029]+/g," ").replace(/@(?=\S)/g,"@ ").trim();
  const lines=[(en?"Selected plan context":"我选中的任务树资料")+" · v"+plan.version+" · r"+plan.revision+" · "+selected.length+"/"+plan.steps.length+
    (check ? (en?" steps. Only the requested AI checks are authorized.":" 步。仅授权上述 AI 完成打勾。"):
      en?" steps. For reference only. This does not grant permissions.":" 步。仅供参考，不授予执行或修改计划的权限。")];
  if(goal)lines.push((en?"Goal · ":"目标 · ")+text(plan.goal));
  for(const s of selected){
    const status=s.verdict==="accepted"?(en?"Accepted":"已验收"):s.paused?(en?"Paused":"已暂停"):
      s.ai_done?(s.ai_done.wait_for_review?(en?"AI done, waiting for verification":"AI 已完成，等核验"):(en?"AI done, may continue":"AI 已完成，允许继续")):
      s.verdict==="returned"?(en?"Returned":"已退回"):ready.has(s.id)?(en?"Ready":"可开始"):(en?"Waiting":"等前置");
    const depends=s.depends_on.map(id=>num.get(id)).join(",");
    lines.push(num.get(s.id)+". ["+status+"] "+text(s.title)+(depends?(en?" · needs ":" · 前置 ")+depends:""));
    if(criteria && s.criteria)lines.push((en?"   Acceptance · ":"   验收 · ")+text(s.criteria));
  }
  return lines.map(line=>"> "+line).join("\n");
}
