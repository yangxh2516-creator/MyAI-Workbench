import {expect,it} from "vitest";
import type {Run} from "@myai/shared/contracts";
import {countdown,summarizeIsland,type IslandInput} from "../src/island/model.ts";

const base:IslandInput={work:"one",agents:[{agent_id:"codex",label:"Codex"},{agent_id:"claude",label:"Claude"}],
  en:false,online:true,runs:[],options:{mode:"live",motion:true,eco:false},inbox:[],quotas:new Map()};
it("keeps plan reviews separate from inbox approvals and only publishes them when live",()=>{
  expect(summarizeIsland({...base,reviews:3})).toMatchObject({reviews:3,pending:0});
  expect(summarizeIsland({...base,reviews:3,online:false}).reviews).toBeFalsy();
  expect(summarizeIsland({...base,reviews:3,options:{...base.options!,mode:"demo"}}).reviews).toBeFalsy();
});
function run(id:string,agent_id:string,fields:Partial<Run>={}):Run{
  return {id,agent_id,work_id:"one",status:"running",started_at:1,envelope_snapshot:"PRIVATE",...fields} as Run;
}
it("identifies real relay parents and active independent blind answers, ignoring other works and drafting",()=>{
  const runs=[run("a","codex",{status:"completed"}),run("b","claude",{trace:{relation:"relay",parent:"a"} as Run["trace"]}),
    run("c","codex",{work_id:"two"}),run("d","codex",{input_msg_range:"plan:project"})];
  const result=summarizeIsland({...base,runs});
  expect(result).toMatchObject({flow:"relay",from:"codex",to:"claude",members:[{status:"working"},{status:"done"}]});
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|work_id/);
  expect(summarizeIsland({...base,runs:runs.slice(1)}).flow).toBe("ordinary");
  expect(summarizeIsland({...base,runs:[...runs,run("e","codex",{blind_group_id:"group"})]}).flow).toBe("blind");
});
it("publishes no live data in demo, disabled or offline states, and never infers percentages from balances",()=>{
  const q={agent_id:"claude",checked_at:10,reset_at:null,quota_note:null,quotas:[{label:"balance",value:"76",reset_at:null}]};
  const real={...base,quotas:new Map([["claude",q]])};
  for(const mode of ["off","demo"] as const)expect(summarizeIsland({...real,options:{mode,motion:true,eco:false}}).members).toEqual([]);
  expect(summarizeIsland({...real,online:false}).members).toEqual([]);
  expect(summarizeIsland(real).members[1]?.percent).toBeNull();
  expect(countdown(null,0,false)).toBe("重置未知");
  expect(countdown(119000,0,false)).toBe("2 分钟");
});

it("distinguishes missing Claude quota from real percentages and expires windows independently",()=>{
  const real={...base,agents:[{agent_id:"ssh",driver:"claude",label:"Remote"}]};
  expect(summarizeIsland(real).members[0]).toMatchObject({quotaKind:"claude",percent:null});
  const q={agent_id:"ssh",checked_at:10,reset_at:null,quota_note:null,quotas:[
    {label:"Claude · 5 小时剩余",value:"0%",reset_at:new Date(5000).toISOString()},
    {label:"Claude · 周额度剩余",value:"56%",reset_at:new Date(10000).toISOString()}]};
  const input={...real,quotas:new Map([["ssh",q]])};
  expect(summarizeIsland(input,4000).members[0]).toMatchObject({quotaKind:"five_hour",percent:0});
  expect(summarizeIsland(input,5000).members[0]).toMatchObject({quotaKind:"week",percent:56});
  expect(summarizeIsland(input,10000).members[0]?.percent).toBeNull();
});

it("counts the current work's pending plan approvals without exposing their text or reference",()=>{
  const request={id:"plan:123",kind:"plan" as const,work_id:"one",work_title:"PRIVATE",room:"codex",agent_id:"codex",
    title:"PRIVATE",detail:"PRIVATE",created_at:2,message_id:123};
  const result=summarizeIsland({...base,inbox:[request,{...request,work_id:"two",agent_id:"claude"}]});
  expect(result.pending).toBe(1);
  expect(result.members.find(m=>m.id==="codex")?.status).toBe("waiting");
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|plan:123|message_id/);
});
