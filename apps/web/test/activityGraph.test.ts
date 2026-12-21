import { messageReceipts } from "../src/lib/messageReceipts.ts";
import { expect, it } from "vitest";
import type { Message, Run, RunSnapshot, RunTrace, TaskPlan } from "@myai/shared/contracts";
import {
  applyActivityMessage, conciseRows, highlights, needsAttention, visibleExcerpt, graphRows, groupActivity, pageActivity, reconcileActivity, type ActivityNode,
} from "../src/lib/activityGraph.ts";

function run(id:string, start:number, end:number, parent:string|null=null, trace:Partial<RunTrace>={}):Run {
  return {
    id, work_id:"w", room:"main",agent_id:id,status:"completed",started_at:start,ended_at:end,
    trace:{root:"msg:1",relation:parent?"relay":"request",started:start,parent,reply_id:end,related:[],
      title:"",supplements:[],decision:null,input_count:1,notes_count:0,...trace},
  } as Run;
}
const node = (r:Run):ActivityNode=>({id:"run:"+r.id,ts:r.started_at,kind:"run",run:r});

it("uses one root with parallel lanes, keeps input evidence distinct and orders the same task by mode",()=>{
  const nodes = [
    node(run("a",1,5)),
    node(run("b",7,20,"a",{supplements:[{id:9,at:10,status:"accepted"}]})),
    node(run("c",7,12,"a")),
    node(run("d",21,30,"b",{relation:"review",related:["a","b","c","orphan"],decision:"pending"})),
  ];
  const groups = groupActivity(nodes);
  expect(groups).toHaveLength(1);
  expect(groups[0]).toMatchObject({pending:true,linked:true});
  const timeline = graphRows(groups[0],"timeline");
  expect(timeline.map(e=>e.id)).toEqual(["origin","run:a","result:a","run:b","run:c",
    "note:9","result:c","result:b","run:d","result:d","decision:d"]);
  expect(timeline[3].lane).not.toBe(timeline[4].lane);
  expect(timeline[8].from).toBe("result:b");
  expect(timeline[8].inputs?.map(r=>r.id)).toEqual(["c"]);
  const tree = graphRows(groups[0],"tree");
  expect(tree.map(e=>e.id)).toEqual(["origin","run:a","run:b","run:d","decision:d","run:c"]);
  expect(tree[3].from).toBe("run:b");
  expect(pageActivity(groups,1)).toMatchObject({total:4,shown:4});
});

it("keeps partial-page and independent legacy runs visible without assigning a parent by time",()=>{
  const legacy = run("old",10,30);
  delete legacy.trace;
  const old = {...legacy, id:"old-2"};
  const child = run("later",11,22,"unloaded");
  const groups = groupActivity([node(legacy),node(old),node(child)]);
  expect(groups).toHaveLength(3);
  expect(groups.flatMap(g=>graphRows(g,"tree")).every(r=>!r.from)).toBe(true);
  expect(graphRows(groups[0],"timeline")).toHaveLength(1);
  expect(groupActivity([node(child),node(run("unloaded",1,9))])).toHaveLength(1);
});

it("binds merge and snapshot evidence to the precise source even when capture began before completion",()=>{
  const groups = groupActivity([
    node(run("a",1,5)),node(run("b",2,8)),
    {id:"snap:a",ts:1,kind:"snapshot",snapshot:{run_id:"a"} as RunSnapshot},
    {id:"merge:9",ts:9,kind:"merge",message:{quoted_msg_id:8} as Message},
  ]);
  const timeline=graphRows(groups[0],"timeline");
  expect(timeline.find(e=>e.id==="snap:a")).toMatchObject({from:"result:a",at:5});
  expect(timeline.find(e=>e.id==="merge:9")?.from).toBe("result:b");
});

it("keeps confirmations monotonic across duplicate websocket events and delayed HTTP pages",()=>{
  const r=run("a",1,9,null,{decision:"pending"});
  const receipt={id:3,work_id:"w",room:"main",created_at:5,
    steering:{run_id:r.id,agent_id:"a",status:"accepted"}} as Message;
  const choice={id:9,work_id:"w",room:"main",sender_kind:"agent",run_id:r.id,
    choices_json:'[{"id":"ok","label":"确认"}]',chosen_choice_id:"ok"} as Message;
  const confirmed = applyActivityMessage(applyActivityMessage([r],receipt),choice);
  const hidden=applyActivityMessage([r],{...choice,chosen_choice_id:null,reminder_hidden:true})[0]!;
  expect(hidden.trace?.decision).toBeNull();
  const pending=applyActivityMessage([hidden],{...choice,chosen_choice_id:null})[0]!;
  expect(pending.trace?.decision).toBe("pending");
  expect(reconcileActivity(pending,hidden,true).trace?.decision).toBeNull();
  expect(reconcileActivity(hidden,pending).trace?.decision).toBeNull();
  expect(reconcileActivity(pending,hidden).trace?.decision).toBe("pending");
  expect(applyActivityMessage(confirmed,{...receipt,work_id:"another"})).toBe(confirmed);
  expect(applyActivityMessage(confirmed,{...receipt,steering:{...receipt.steering!,status:"pending"}})).toBe(confirmed);
  const merged = reconcileActivity(r,confirmed[0]);
  expect(merged.trace).toMatchObject({supplements:[{id:3,status:"accepted"}],decision:"chosen"});
  expect(groupActivity([node(merged)])[0].pending).toBe(false);
  expect(r.trace?.supplements).toEqual([]);
});

it("preserves the original decision evidence when a new version renames a retried step",()=>{
  const original={id:"s",title:"旧表",criteria:"",depends_on:[]};
  const revised={...original,title:"新表"};
  const plan:TaskPlan={
    work_id:"w",revision:6,version:2,goal:"核对",
    steps:[{...revised,run_ids:["a","b"],verdict:"returned",note:"再查"}],
    evidence:[],
    history:[
      {revision:1,at:11,version:1,action:{kind:"define",goal:"核对",steps:[original]}},
      {revision:2,at:12,version:1,action:{kind:"link",step_id:"s",run_id:"a"}},
      {revision:3,at:13,version:1,action:{kind:"accept",step_id:"s",note:"第一版"}},
      {revision:4,at:14,version:2,action:{kind:"define",goal:"核对",steps:[revised]}},
      {revision:5,at:15,version:2,action:{kind:"link",step_id:"s",run_id:"b"}},
      {revision:6,at:16,version:2,action:{kind:"return",step_id:"s",note:"再查"}},
    ],
  };
  const nodes = [node(run("a",1,5)),node(run("b",6,9,null,{root:"msg:2"}))];
  const [newer,older]=groupActivity(nodes,plan);
  expect(newer).toMatchObject({pending:true,extras:[{source:"b",title:"新表",version:2,accepted:false}]});
  expect(older).toMatchObject({pending:false,extras:[{source:"a",title:"旧表",version:1,accepted:true}]});
  expect(graphRows(older,"timeline").at(-1)?.from).toBe("result:a");
  expect(groupActivity(nodes,plan,false).flatMap(g=>g.extras)).toHaveLength(0);
});

it("keeps decisions, failures, unknown receipts and live work in focus while retaining all history",()=>{
  const turn=(id:string,at:number,status:Run["status"]="completed",trace:Partial<RunTrace>={})=>
    node({...run(id,at,at+1,null,{root:id,...trace}),status});
  const groups=groupActivity([turn("quiet",1),turn("bad",2,"failed"),turn("limited",3,"usage_limit"),
    turn("live",4,"running"),turn("choice",5,"completed",{decision:"pending"}),
    turn("receipt",6,"completed",{supplements:[{id:5,at:6,status:"unknown"}]}),turn("last",7)]);
  expect(highlights(groups).map(g=>g.id)).toEqual(["last","receipt","choice","live","limited","bad"]);
  expect(groups.filter(needsAttention).map(g=>g.id)).toEqual(["receipt","choice","limited","bad"]);
  expect(groups).toHaveLength(7);
  const older=groupActivity([turn("stopped",1,"stopped"),turn("last",2),turn("working",3,"running",{reply_id:null})]);
  expect(highlights(older).map(g=>g.id)).toEqual(["working","last"]);
});

it("combines direct replies without breaking relay edges, shared inputs or supplements",()=>{
  const group=groupActivity([node(run("a",1,3)),node(run("b",1,4)),
    node(run("c",5,6,"b",{related:["a"]})),node(run("d",7,9,"c",{supplements:[{id:12,at:8,status:"unknown"}]}))])[0]!;
  const rows=conciseRows(graphRows(group,"timeline"));
  expect(rows.find(r=>r.id==="result:c")).toMatchObject({from:"result:b",combined:true,inputs:[{id:"a"}]});
  expect(rows.map(r=>r.id)).toEqual(["origin","result:a","result:b","result:c","run:d","note:12","result:d"]);
  for(const row of rows) if(row.from) expect(rows.some(p=>p.id===row.from)).toBe(true);
});

it("uses matching visible replies only and excludes blind, quoted or code content",()=>{
  const r=run("a",1,5);
  const m={id:5,work_id:"w",room:"main",run_id:"a",sender_id:"a",sender_kind:"agent",content_md:"**结果**\n下一行"} as Message;
  expect(visibleExcerpt(r,m)).toBe("结果");
  for(const patch of [{room:"a"},{work_id:"other"},{run_id:"other"},{sender_id:"b"},{id:6},{quoted_msg_id:3},
    {content_md:"> private"},{content_md:"{secret}"}]) expect(visibleExcerpt(r,{...m,...patch})).toBe("");
  expect(visibleExcerpt({...r,blind_group_id:"x"},m)).toBe("");
});

it("distinguishes actual prompt membership, queued work and previous turns per member",()=>{
  const msg={id:7,room:"main",work_id:"w",sender_kind:"human",created_at:10} as Message;
  const prior={...run("a",1,2,null,{human_inputs:[1]}),status:"running",trigger_msg_id:1} as Run;
  const direct={...run("b",11,12,null,{root:"msg:7",human_inputs:[7]}),trigger_msg_id:7};
  const queue:Run={...direct,agent_id:"a",status:"queued"};
  const relay={...run("c",14,15,"b",{root:"msg:7",human_inputs:[]}),trigger_msg_id:12};
  const hidden={...direct,agent_id:"d",blind_group_id:"secret"};
  const cross={...direct,agent_id:"e",work_id:"different"};
  const solo={...direct,agent_id:"f",room:"f"};
  expect(messageReceipts([msg],[prior,direct,relay,hidden,cross,solo]).get(7))
    .toEqual(new Map([["a","earlier"],["b","included"],["c","excluded"]]));
  expect(messageReceipts([msg],[queue,prior]).get(7)?.get("a")).toBe("queued");
  expect(messageReceipts([msg],[prior,{...queue,status:"merged"}]).get(7)?.get("a")).toBe("merged");
  expect(messageReceipts([{...msg,steering:{agent_id:"a",run_id:"a",status:"accepted"}}],[prior,direct]).get(7))
    .toEqual(new Map([["b","included"]]));
  expect(messageReceipts([msg],[{...direct,trace:undefined,prompt_upto_msg_id:20}]).get(7)?.get("b")).toBe("unknown");
  expect(reconcileActivity({...direct,trace:run("b",11,12).trace},direct).trace?.human_inputs).toEqual([7]);
});

it("keeps genuine decisions but removes older permission prompts, choices and failures from focus",()=>{
  const day=86400000;
  const make=(id:string,at:number,agent_id:string,trace:Partial<RunTrace>={},status:Run["status"]="completed")=>
    node({...run(id,at,at+1,null,{root:id,...trace}),agent_id,status});
  const groups=groupActivity([make("old",1,"a",{decision:"pending",permission_request:true}),
    make("decision",2,"a",{decision:"pending"}),make("picked",3,"a",{decision:"chosen"}),
    make("failed",4,"a",{},"failed"),make("unanswered",5,"b",{decision:"pending",permission_request:true}),
    make("today",day*2,"a")]);
  expect(highlights(groups).map(g=>g.id)).toEqual(["today","unanswered","decision"]);
  expect(groups.find(g=>g.id==="old")?.olderPermissions?.has("old")).toBe(true);
  expect(groups).toHaveLength(6);
});
