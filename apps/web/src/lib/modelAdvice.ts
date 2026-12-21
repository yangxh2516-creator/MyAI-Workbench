import {parsePinnedGeminiEffort,type Run,type TaskPlan,type Work} from "@myai/shared/contracts";
import {resolveEfforts} from "@myai/shared/capabilities";
import type {AgentInfo,AgentHealth,ModelOption,RoomId} from "./api.ts";
import type {Focus} from "./rehearsal.ts";

export type Catalog={status:"loading"|"ready"|"error";models:readonly ModelOption[]};
type Data={agent:AgentInfo;work:Work;room:RoomId;health?:AgentHealth;catalog?:Catalog;plan:TaskPlan;runs:readonly Run[]};
export type Reason="auth"|"offline"|"files"|"readonly"|"model"|"effort"|"command";
export type Candidate={
  model:string|null;effort:string|null;fixed:boolean;matched:boolean;
  attempts:number;completed:number;passed:number;returned:number;median:number|null;
  weight:number;
};
export type Advice={blocked?:Reason;options:Record<Focus,Candidate>;catalogKnown:boolean;healthKnown:boolean};

export function inferFocus(title:string):Focus{
  if(/测试|核对|验收|复核|验证|test|check|review|audit/i.test(title))return "verify";
  if(/调查|研究|分析|梳理|调研|research|inspect|study/i.test(title))return "research";
  if(/实现|修改|建立|开发|修复|build|fix|implement/i.test(title))return "build";
  return "general";
}

function availability({agent,health,work}:Data):Reason|undefined{
  if(!agent.enabled||health?.command_available===false)return "command";
  if(!agent.auth.configured||(health&&["missing_key","logged_out","expired"].includes(health.auth_status)))return "auth";
  if(health?.ssh_connected===false||health?.network_ok===false)return "offline";
  if(work.root_path&&health?.files_reachable===false)return "files";
  if(!agent.capabilities.canEnforceReadOnly)return "readonly";
}

function report(history:Run[],plan:TaskPlan,model:string|null,effort:string|null,fixed:boolean,focus:Focus):Candidate{
  // A returned step may have been retried by a different model. Attribute a
  // verdict only to the latest explicitly linked run, once per run.
  const outcomes=new Map<string,Set<string>>();
  const kinds=new Map<string,Set<Focus>>();
  for(const s of plan.steps){
    for(const id of s.run_ids){
      const set=kinds.get(id)??new Set<Focus>();
      set.add(inferFocus(s.title));kinds.set(id,set);
    }
    const last=s.run_ids.at(-1);
    if(!last||s.verdict==="open")continue;
    const set=outcomes.get(last)??new Set<string>();
    set.add(s.verdict);outcomes.set(last,set);
  }
  // A requested alias is not evidence of which model actually responded.
  const full=model?history.filter(r=>r.actual_model_id===model):[];
  const same=focus==="general"?[]:full.filter(r=>kinds.get(r.id)?.has(focus)||
    (r.trace?.relation==="review"&&focus==="verify"));
  const matched=same.length>=3;
  const sample=matched?same:full;
  const durations:number[]=[];
  let completed=0,passed=0,returned=0;
  for(const r of sample){
    if(r.status==="completed"){
      completed++;
      if(r.ended_at&&r.ended_at>r.started_at)durations.push(r.ended_at-r.started_at);
    }
    const verdict=outcomes.get(r.id);
    if(verdict?.size===1){
      if(verdict.has("accepted"))passed++;
      if(verdict.has("returned"))returned++;
    }
  }
  durations.sort((a,b)=>a-b);
  const n=durations.length;
  const median=n?(durations[Math.floor((n-1)/2)]!+durations[Math.floor(n/2)]!)/2:null;
  // Small, bounded tie-breakers. A run ending normally is never treated as
  // acceptance. No speed bonus or scoring for one-off samples.
  const weight=sample.length>=3?
    (matched?10:0)+20*(passed-returned)/(passed+returned+2)+10*(completed/sample.length-.5)+
    (median&&n>=3?5/(1+median/60000):0):0;
  return {model,effort,fixed,matched,attempts:sample.length,completed,passed,returned,median,weight};
}

export function advise(data:Data):Advice {
  const {agent:a,work,room,health,catalog,plan}=data;
  const override=work.agent_overrides?.[a.agent_id];
  const pinned=override?.model??a.default_model;
  const effort=override?.effort??a.default_effort;
  const models=catalog?.status==="ready"?catalog.models:[];
  const catalogKnown=models.length>0;
  const fixed=!!pinned;
  const supports=(model:string|null)=>{
    const level=a.agent_id==="gemini"?parsePinnedGeminiEffort(model):null;
    if(level)return !effort||level===effort;
    const levels=a.capabilities.authKind==="local_cli"?
      resolveEfforts(a.driver,models,model,a.capabilities.supportedEfforts):a.capabilities.supportedEfforts;
    return !effort||levels.includes(effort);
  };
  let blocked=availability(data);
  if(pinned&&catalogKnown&&!models.some(m=>m.id===pinned))blocked??="model";
  if(catalogKnown&&pinned&&!supports(pinned))blocked??="effort";
  const history=plan.work_id===work.id&&work.members.includes(a.agent_id)?
    data.runs.filter(r=>r.work_id===work.id&&r.room===room&&r.agent_id===a.agent_id&&r.ended_at!=null&&
      !r.blind_group_id&&!r.input_msg_range?.startsWith("plan:")&&r.error_text!=="daemon_restart"&&["completed","failed"].includes(r.status)):[];
  const known=new Set(history.map(r=>r.actual_model_id));
  const other=!fixed&&a.capabilities.canSelectModelPerTurn?models.filter(m=>known.has(m.id)&&supports(m.id)):[];
  function choose(focus:Focus){
    const candidate=(id:string|null)=>report(history,plan,id,
      (a.agent_id==="gemini"?parsePinnedGeminiEffort(id):null)??effort,fixed,focus);
    if(fixed)return candidate(pinned);
    const list=other.map(m=>candidate(m.id)).filter(r=>r.attempts>=3&&r.weight>0);
    return list.sort((a,b)=>b.weight-a.weight||b.attempts-a.attempts)[0]??candidate(null);
  }
  return {blocked,healthKnown:!!health,catalogKnown,options:{general:choose("general"),
    build:choose("build"),research:choose("research"),verify:choose("verify")}};
}
