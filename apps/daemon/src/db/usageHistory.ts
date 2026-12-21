import {dayKey} from "@myai/shared/daily";
import type { RunUsage,UsageHistory,UsageTotals } from "@myai/shared/contracts";

type Entry={work:string; agent:string; model:string|null; actual:boolean; started:number; usage:RunUsage};
const empty=():UsageTotals=>({runs:0,reported_runs:0,complete_runs:0,cost_runs:0});
function group<T extends UsageTotals>(map:Map<string,T>,key:string,row:()=>T) {
  let value=map.get(key);
  if(!value){value=row();map.set(key,value);}
  return value;
}
function add(total:UsageTotals,{usage,started}:Entry,now:number){
  const input=usage.input_tokens,output=usage.output_tokens;
  total.runs++;
  if(input!==undefined && output!==undefined) total.complete_runs++;
  else if(started>now-3600_000)total.last_hour_incomplete=true;
  if(input!==undefined || output!==undefined) {
    total.reported_runs++;
    if(started>now-3600_000)total.last_hour_tokens=(total.last_hour_tokens??0)+(input??0)+(output??0);
  }
  if(usage.cost_usd!==undefined) total.cost_runs++;
  for(const k of ["input_tokens","output_tokens","cached_input_tokens","cost_usd"] as const)
    if(usage[k]!==undefined) total[k]=(total[k]??0)+usage[k];
}
function ranked<T extends UsageTotals>(items:Map<string,T>) {
  const amount=(i:T)=>(i.input_tokens??0)+(i.output_tokens??0);
  return [...items.values()].sort((a,b)=>amount(b)-amount(a)||b.runs-a.runs);
}

// Calendar days are local to the computer, including across DST changes.
// Attribute an entire turn to its start. Cached and reasoning counters are
// already present in input and output respectively and are never re-added.
export function summarizeHistory(entries:Iterable<Entry>,count:number,now:number,title:(id:string)=>string):UsageHistory {
  const days=new Map<string,UsageHistory["days"][number]>();
  const works=new Map<string,UsageHistory["works"][number]>();
  const models=new Map<string,UsageHistory["models"][number]>();
  const agents=new Map<string,UsageHistory["agents"][number]>();
  const total=empty();
  const first=new Date(now);
  first.setHours(0,0,0,0);first.setDate(first.getDate()-count+1);
  const date=new Date(first);
  for(let i=0;i<count;i++){
    const key=dayKey(date);
    days.set(key,{date:key,...empty()});
    date.setDate(date.getDate()+1);
  }
  for(const entry of entries){
    const {work,agent,model,actual,started}=entry;
    if(started>now)continue;
    if(started>=first.getTime()){
      const day=days.get(dayKey(new Date(started)));
      if(day)add(day,entry,now);
    }else continue;
    add(total,entry,now);
    add(group(works,work,()=>({work_id:work,title:title(work),...empty()})),entry,now);
    add(group(agents,agent,()=>({agent_id:agent,...empty()})),entry,now);
    add(group(models,JSON.stringify([agent,model,actual]),()=>({agent_id:agent,model,actual,...empty()})),entry,now);
  }
  return {as_of:now,total,days:[...days.values()],works:ranked(works),models:ranked(models),agents:ranked(agents)};
}
