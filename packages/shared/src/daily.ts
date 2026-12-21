import type {TaskPlan} from "./contracts.ts";
import {planAllowsNext} from "./planStatus.ts";

// Use the desktop's local calendar even when a reader travels across zones.
export function dayKey(date:Date) {
  return [String(date.getFullYear()).padStart(4,"0"),String(date.getMonth()+1).padStart(2,"0"),
    String(date.getDate()).padStart(2,"0")].join("-");
}
export function localDay(now:number,day?:string){
  const today=dayKey(new Date(now));
  const date=day??today;
  const start=new Date(date+"T00:00:00");
  if(!Number.isFinite(+start)||dayKey(start)!==date||date>today)throw new Error("无效的本地日期");
  const end=new Date(start);
  end.setDate(end.getDate()+1);
  return {today,date,from:+start,until:Math.min(now+1,+end)};
}

export function dailySteps(plan:TaskPlan,from:number,until:number){
  const latest=new Map<string,number>();
  for(const e of plan.history){
    if(e.at<from||e.at>=until)continue;
    const a=e.action;
    if(a.kind==="accept"||a.kind==="manual_complete")latest.set(a.step_id,e.revision);
    if(a.kind==="archive")latest.clear();
  }
  const permitted=new Set(plan.steps.filter(planAllowsNext).map(s=>s.id));
  const closed=new Set(plan.steps.filter(s=>s.verdict==="accepted").map(s=>s.id));
  const accepted:number[]=[],ready:number[]=[],check:number[]=[],paused:number[]=[],waiting:number[]=[],returned:number[]=[];
  plan.steps.forEach((s,i)=>{
    if(closed.has(s.id)){
      if(latest.has(s.id))accepted.push(i);
    }else if(s.paused)paused.push(i);
    else if(!s.depends_on.every(key=>permitted.has(key)))waiting.push(i);
    else if(s.verdict==="returned")returned.push(i);
    else if(s.run_ids.length)check.push(i);
    else ready.push(i);
  });
  return {accepted,ready,check,paused,waiting,returned,done:closed.size};
}
