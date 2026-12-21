import type { IslandMember, IslandOptions, IslandState } from "../../../../packages/shared/src/island-types.d.ts";
import type {ApiResponse, Run, TaskPlan} from "@myai/shared/contracts";

// The jump stays in the desktop app. Only a count crosses the island bridge.
export function reviewTarget(plan:TaskPlan) {
  const waiting=plan.steps.filter(s=>s.ai_done && s.verdict==="open" && !s.paused);
  const first=waiting.find(s=>s.ai_done?.wait_for_review)??waiting[0];
  return first?{count:waiting.length,jump:{work:plan.work_id,revision:plan.revision,step:first.id}}:undefined;
}

export const defaults:IslandOptions={mode:"off",motion:true,eco:false};
export type IslandInput={
  options?:IslandOptions;en:boolean;online:boolean;work?:string;
  reviews?:number;
  runs:readonly Run[];agents:readonly {agent_id:string;label:string;driver?:string}[];
  inbox:ApiResponse<"listInbox">["items"];
  quotas:ReadonlyMap<string,ApiResponse<"agentQuotas">["agents"][number]>;
};
const live=(r:Run)=>r.status==="running"||r.status==="queued"||r.status==="starting";

export function summarizeIsland(input:IslandInput,now=Date.now()):IslandState{
  const {options=defaults,en,online,work,agents,quotas}=input;
  const empty:IslandState={...options,en,online,pending:0,members:[],flow:"ordinary"};
  if(options.mode!=="live" || !work || !online)return empty;
  const members=new Set(agents.map(a=>a.agent_id));
  const runs=input.runs.filter(r=>r.work_id===work && members.has(r.agent_id) && !r.input_msg_range?.startsWith("plan:"))
    .sort((a,b)=>Number(live(b))-Number(live(a))||(b.ended_at??b.started_at)-(a.ended_at??a.started_at));
  const running=runs.filter(live);
  const pending=input.inbox.filter(item=>item.work_id===work && (item.kind==="decision" || item.kind==="proposal" || item.kind==="recovery" || item.kind==="plan"));
  const rows=agents.map(({agent_id:id,label,driver}):IslandMember=>{
    const run=runs.find(r=>r.agent_id===id);
    const waiting=pending.some(item=>item.agent_id===id);
    const active=running.some(r=>r.agent_id===id && r.status==="running");
    const status=active?"working":waiting || (run && live(run))?"waiting":
      run?.status==="completed"?"done":run?.status==="failed" || run?.status==="usage_limit"?"attention":"idle";
    const quota=quotas.get(id);
    // Only draw a ring for explicit remaining percentages. Never use a
    // currency amount, account balance, request count or token estimate.
    const valid=quota?.quotas.filter(q=>!q.reset_at||Date.parse(q.reset_at)>now)??[];
    const limited=valid.find(q=>q.value==="已限额");
    const window=limited??valid.find(q=>/剩余|remaining/i.test(q.label) && /^\d+(\.\d+)?%$/.test(q.value));
    const p=window?parseFloat(window.value):NaN;
    const reset=Date.parse(window?.reset_at??quota?.reset_at??valid[0]?.reset_at??"");
    const quotaKind=driver==="claude"||id==="claude"?
      limited || (quota?.reset_at && Date.parse(quota.reset_at)>now)?"limited":
      window?.label.includes("5 小时")?"five_hour":window?.label.includes("周")?"week":"claude":undefined;
    return {id,label:label.slice(0,32),status,percent:p>=0 && p<=100?p:null,reset:reset>now?reset:null,
      ...(quotaKind?{quotaKind}:{})};
  });
  const priority={working:0,waiting:1,attention:2,done:3,idle:4};
  const state:IslandState={...empty,pending:pending.length,reviews:input.reviews??0,
    members:rows.sort((a,b)=>priority[a.status]-priority[b.status]).slice(0,16)};
  if(running.some(r=>r.blind_group_id && r.blind_phase!=="supplement")){
    state.flow="blind";
  }else{
    const relay=running.find(r=>r.trace?.relation==="relay");
    const parent=relay?.trace?.parent && runs.find(r=>r.id===relay.trace?.parent);
    if(relay && parent && parent.agent_id!==relay.agent_id){
      state.flow="relay";state.from=parent.agent_id;state.to=relay.agent_id;
    }
  }
  return state;
}
export function example(state:IslandState,phase:number,base:number):IslandState {
  const blind=phase%2===1;
  return {...state,mode:"demo",online:true,flow:blind?"blind":"relay",pending:2,from:"codex",to:"claude",members:[
    {id:"codex",label:"Codex",status:blind?"working":"done",percent:76,reset:base+118*60_000},
    {id:"claude",label:"Claude",status:"working",percent:42,reset:base+37*60_000},
    {id:"gemini",label:"Gemini",status:"waiting",percent:89,reset:base+6*3600_000},
  ]};
}
export function countdown(reset:number|null,now:number,en:boolean) {
  if(!reset)return en?"No reset time":"重置未知";
  if(reset<=now)return en?"Refresh due":"待刷新";
  const value=Math.ceil((reset-now)/60_000),hours=Math.floor(value/60);
  if(hours>=48)return Math.floor(hours/24)+(en?"d ":" 天 ")+hours%24+(en?"h":" 小时");
  if(hours && value%60===0)return hours+(en?"h":" 小时");
  return (hours?hours+(en?"h ":" 小时 "):"")+value%60+(en?"m":" 分钟");
}
