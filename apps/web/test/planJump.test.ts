import {it,expect} from "vitest";
import type {Run,TaskPlan} from "@myai/shared/contracts";
import {latestResult,targetStep} from "../src/lib/planJump.ts";
import {reviewTarget} from "../src/island/model.ts";

const run=(id:string,ended_at:number|null,patch:Partial<Run>={}):Run=>({id,work_id:"w",room:"main",ended_at,...patch} as Run);
const step={id:"a",title:"Fixture",criteria:"",run_ids:["one"],depends_on:[],verdict:"open" as const,note:""};
const plan:TaskPlan={work_id:"w",goal:"W",revision:3,version:1,steps:[step],history:[],
  evidence:[{id:"one",at:100,agent_id:"codex",reply_id:1,status:"completed",room:"main"}]};

it("prioritizes review gates and drops stale or already verified targets",()=>{
  const ai_done={run_id:"one",at:100,note:"PRIVATE",wait_for_review:true};
  const queue={...plan,steps:[
    {...step,id:"later",ai_done:{...ai_done,wait_for_review:false}},
    {...step,id:"paused",paused:true,ai_done},
    {...step,id:"accepted",verdict:"accepted" as const,ai_done},
    {...step,id:"blocked",ai_done},
  ]};
  expect(reviewTarget(plan)).toBeUndefined();
  const target=reviewTarget(queue)!;
  expect(target).toEqual({count:2,jump:{step:"blocked",revision:3,work:"w"}});
  expect(targetStep(queue,target.jump)).toBe("blocked");
  expect(targetStep({...queue,revision:4},target.jump)).toBeUndefined();
  expect(targetStep({...queue,work_id:"another"},target.jump)).toBeUndefined();
});

it("only locates a recorded match in the current work and room, ignoring drafts, blind or in-flight activity",()=>{
  const rows=[run("new",200,{room:"codex"}),run("draft",300,{input_msg_range:"plan:project"}),
    run("hidden",400,{blind_group_id:"x"}),run("one",100),run("old",60),run("other",500,{work_id:"B"}),run("live",null)];
  const jump=latestResult("w","main",rows)!;
  expect(targetStep(plan,jump)).toBe("a");
  expect(targetStep({...plan,evidence:[]},jump)).toBeUndefined();
  expect(targetStep({...plan,work_id:"b"},jump)).toBeUndefined();
  expect(targetStep({...plan,steps:[step,{...step,id:"b"}]},jump)).toBeUndefined();
  expect(latestResult("w","main",[...rows,run("duplicate-time",100)])).toBeUndefined();
  expect(latestResult("w","claude",rows)).toBeUndefined();
});
it("checks both versioned step identity and work for a brief shortcut",()=>{
  const jump={work:"w",revision:3,step:"a"};
  expect(targetStep(plan,jump)).toBe("a");
  expect(targetStep(plan,{...jump,step:"b"})).toBeUndefined();
  expect(targetStep(plan,{...jump,revision:2})).toBeUndefined();
  expect(targetStep(plan,{...jump,work:"B"})).toBeUndefined();
});
