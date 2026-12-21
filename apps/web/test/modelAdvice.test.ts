import {expect,it} from "vitest";
import type {Run,Work,TaskPlan} from "@myai/shared/contracts";
import type {AgentInfo,AgentHealth} from "../src/lib/api.ts";
import {advise} from "../src/lib/modelAdvice.ts";
import {assignments,advance,demoExercise} from "../src/lib/rehearsal.ts";

const agent:AgentInfo={agent_id:"codex",label:"Studio",enabled:true,driver:"codex",
  default_model:null,default_effort:"medium",is_custom:false,remote_host_hint:null,
  auth:{configured:true,kind:"local_cli",masked_hint:null,source:"cli"},
  capabilities:{authKind:"local_cli",canAccessLocalFiles:true,canEnforceReadOnly:true,
    canResumeSession:true,canSelectModelPerTurn:true,supportedEfforts:["low","medium","high"],
    canStopMidTurn:true,reportsUsageLimitResetAt:true,supportsPerTurnSystemPrompt:true,allowAutoParticipate:true}};
const health:AgentHealth={agent_id:"codex",command_available:true,ssh_connected:null,files_reachable:true,
  auth_status:"ok",capabilities:agent.capabilities};
const work={id:"work",members:["codex"],root_path:"X"} as Work;
const run=(id:string,model:string,ms:number):Run=>({id,agent_id:"codex",work_id:work.id,room:"main",
  trigger_msg_id:null,blind_group_id:null,prompt_upto_msg_id:null,access_mode:"read",board_version:0,
  actual_model_id:model,model_slug:"alias",effort_level:"medium",prompt_sha256:null,input_msg_range:"#2",
  envelope_snapshot:"",status:"completed",error_text:null,usage_json:"{}",started_at:1,ended_at:ms+1});
const plan:TaskPlan={work_id:work.id,goal:"W",version:1,revision:1,evidence:[],history:[],
  steps:["a","b","c","d","e","f"].map((id,n)=>({id,title:n<3?"实现功能":"检查资料",criteria:"",depends_on:[],
    note:"",run_ids:[id],verdict:"accepted"}))};
const runs=plan.steps.map((s,n)=>run(s.id,n<3?"slow":"fast",n<3?100000:2000));
const catalog={status:"ready" as const,models:["slow","fast"].map(id=>({id,label:id,efforts:["medium" as const]}))};
const input={agent,work,plan,runs,room:"main",health,catalog};

it("explains a recommendation with confirmed evidence, matching tasks and median wall time",()=>{
  const {options,blocked}=advise(input);
  expect(blocked).toBeUndefined();
  expect(options.build).toMatchObject({model:"slow",matched:true,attempts:3,completed:3,passed:3,returned:0,median:100000});
  expect(options.general.model).toBe("fast");
  const poor=runs.map(r=>r.actual_model_id==="fast"?{...r,status:"failed" as const}:r);
  const mixed={...plan,steps:plan.steps.map((s,n)=>n>2?{...s,verdict:"returned" as const}:s)};
  expect(advise({...input,plan:mixed,runs:poor}).options.general.model).toBe("slow");
});
it("keeps work choices above defaults and rules out unsupported efforts and absent pinned models",()=>{
  const pinned={...work,agent_overrides:{codex:{model:"slow",effort:"medium" as const}}};
  const base={...input,work:pinned,agent:{...agent,default_model:"fast"}};
  expect(advise(base).options.general).toMatchObject({fixed:true,model:"slow",effort:"medium"});
  expect(advise({...base,catalog:{...catalog,models:[catalog.models[1]!]}}).blocked).toBe("model");
  expect(advise({...base,work:{...work,agent_overrides:{codex:{model:"slow",effort:"high"}}}}).blocked).toBe("effort");
  expect(advise({...base,catalog:undefined}).options.general.model).toBe("slow");
});
it("does not invent outcomes or combine other works, rooms, blind, draft, stopped, unverified or tiny samples",()=>{
  const original=runs[0]!;
  const excluded:Run[]=[{...original,room:"codex"},{...original,agent_id:"claude"},{...original,work_id:"other"},
    {...original,blind_group_id:"b"},{...original,input_msg_range:"plan:project"},{...original,status:"stopped"},
    {...original,actual_model_id:null,model_slug:"slow"},{...original,status:"failed",error_text:"daemon_restart"}];
  const data={...input,runs:[...excluded,...runs.slice(0,2)]};
  expect(advise(data).options.general.model).toBeNull();
  expect(advise({...data,agent:{...agent,default_model:"slow"}}).options.general).toMatchObject({attempts:2,weight:0});
  expect(advise({...input,room:"codex"}).options.build.model).toBeNull();
  expect(advise({...input,plan:{...plan,work_id:"other"}}).options.build.model).toBeNull();
  const done=advise({...input,plan:{...plan,steps:[]}}).options.general;
  expect(done).toMatchObject({completed:3,passed:0,returned:0,matched:false});
});
it("restricts disabled, disconnected, expired, workspace-unreachable and unenforced participants",()=>{
  expect(advise({...input,health:{...health,command_available:false}}).blocked).toBe("command");
  expect(advise({...input,health:{...health,files_reachable:false}}).blocked).toBe("files");
  expect(advise({...input,health:{...health,auth_status:"expired"}}).blocked).toBe("auth");
  expect(advise({...input,health:{...health,network_ok:false}}).blocked).toBe("offline");
  expect(advise({...input,agent:{...agent,capabilities:{...agent.capabilities,canEnforceReadOnly:false}}}).blocked).toBe("readonly");
  const e=demoExercise(false);
  e.people[0]!.advice=advise({...input,health:{...health,ssh_connected:false}});
  e.people[2]!.remaining=0;
  expect([...assignments(e).values()]).toEqual(["b"]);
  expect(advance(advance(e,"start"),"deliver").items[1]?.hold).toBe("noPeer");
});
it("never recommends an unsynced model, another agent's preference, or an unsupported per-turn selection",()=>{
  expect(advise({...input,catalog:undefined}).options.general.model).toBeNull();
  expect(advise({...input,catalog:{...catalog,status:"loading"}}).options.general.model).toBeNull();
  expect(advise({...input,agent:{...agent,capabilities:{...agent.capabilities,canSelectModelPerTurn:false}}}).options.general.model).toBeNull();
  expect(advise({...input,work:{...work,agent_overrides:{claude:{model:"slow"}}}}).options.general.model).toBe("fast");
});
