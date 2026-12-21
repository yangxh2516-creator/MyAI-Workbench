import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PlanActionSchema, PlanProposalSchema, planAllowsNext, type PlanAction } from "@myai/shared/contracts";
import { Store } from "../src/db/store.ts";

let dir:string, file:string, db:Store;
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),"myai-plan-"));
  file=join(dir,"state.db");
  db=new Store(file);
  for (const id of ["w","other"]) db.createWork({id,title:id});
});
afterEach(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
const read=()=>db.taskPlan("w");
function update(action:PlanAction) {
  const revision=read().revision;
  return db.updateTaskPlan({work_id:"w",revision,request_id:"test-"+revision,action});
}
const define = {kind:"define",goal:"交付",steps:[
  {id:"a",title:"分组",criteria:"有原表",depends_on:[]},
  {id:"b",title:"单位",criteria:"",depends_on:[]},
  {id:"c",title:"汇合",criteria:"",depends_on:["a","b"]},
  {id:"d",title:"制图",criteria:"",depends_on:["c"]},
]} as const;
const definition=()=>PlanActionSchema.parse(define);
function attempt(work_id="w",status:"completed"|"failed"|"queued"="completed",sealed=false) {
  const trigger=db.addMessage({work_id,room:"codex",sender_kind:"human",sender_id:"human",content_md:"私人要求"});
  const run=db.createRun({work_id,room:"codex",agent_id:"codex",trigger_msg_id:trigger.id,
    envelope_snapshot:"",blind_group_id:sealed?"hidden":null});
  if (status==="completed") db.addMessage({work_id,room:"codex",sender_kind:"agent",sender_id:"codex",run_id:run.id,content_md:"原文 [报告](F:/out/test.pdf) [网站](https://example.com/file.zip)"});
  if (status!=="queued") db.updateRunStatus(run.id,status);
  return run;
}
const link=(step_id:string,run_id:string)=>update({kind:"link",step_id,run_id});
const accept=(step_id:string)=>update({kind:"accept",step_id,note:"已核对"});
const verdicts=()=>read().steps.map(step=>step.verdict);

it("tracks attempts and reopens only affected dependants on a return or plan change",()=>{
  update(definition());
  const first=attempt();
  link("a",first.id);
  link("c",attempt().id);
  expect(()=>accept("c")).toThrow(/前置步骤/);
  expect(verdicts()).toEqual(["open","open","open","open"]);
  accept("a");
  link("b",attempt().id); accept("b"); accept("c");
  link("d",attempt().id); accept("d");
  expect(verdicts()).toEqual(["accepted","accepted","accepted","accepted"]);
  update({kind:"return",step_id:"a",note:"再查原表"});
  expect(verdicts()).toEqual(["returned","accepted","open","open"]);
  const second=attempt();
  link("a",second.id);
  expect(read().steps[0].run_ids).toEqual([first.id,second.id]);
  accept("a"); accept("c"); accept("d");
  const next=definition();
  if (next.kind!=="define") throw Error();
  next.steps[1].criteria="确认投加量单位";
  update(next);
  expect(verdicts()).toEqual(["accepted","open","open","open"]);
  const before=read();
  expect(before.version).toBe(2);
  expect(before.history.find(e=>e.action.kind==="return")?.action).toMatchObject({note:"再查原表"});
  expect(JSON.stringify(before)).not.toMatch(/私人要求|原文/);
  db.close(); db=new Store(file);
  expect(read()).toEqual(before);
  update({kind:"archive"});
  expect(read().steps).toEqual([]);
  expect(read().history).toHaveLength(before.revision+1);
  expect(update(definition()).steps[0].run_ids).toEqual([]);
  expect(db.taskPlan("other").history).toEqual([]);
});

it("rejects wrong-work, sealed or running evidence and requires a completed response for acceptance",()=>{
  update(definition());
  for(const r of [attempt("other"),attempt("w","completed",true),attempt("w","queued")]) {
    expect(()=>link("a",r.id)).toThrow(/只能关联/);
  }
  const failed=attempt("w","failed");
  link("a",failed.id);
  expect(()=>link("a",failed.id)).toThrow(/已关联/);
  expect(()=>accept("a")).toThrow(/完整回复/);
  update({kind:"unlink",step_id:"a",run_id:failed.id});
  expect(read().steps[0].run_ids).toEqual([]);
  expect(()=>update({kind:"return",step_id:"a",note:"  "})).toThrow();
  expect(read().revision).toBe(3);
});

it("excludes retracted deliveries from progress even though a past decision remains recorded",()=>{
  update(definition());
  const r=attempt();
  link("a",r.id); accept("a");
  const token=db.retractMessage("w","codex",r.trigger_msg_id!).preview!.token;
  db.retractMessage("w","codex",r.trigger_msg_id!,token);
  expect(read().steps[0].verdict).toBe("open");
  expect(read().history.at(-1)?.action.kind).toBe("accept");
  expect(()=>accept("a")).toThrow(/失效/);
});

it("records manual completion separately, enforces prerequisites and reopens only dependent branches",()=>{
  update(definition());
  const mark=(step_id:string)=>update({kind:"manual_complete",step_id,note:"checked"});
  expect(()=>mark("c")).toThrow(/前置/);
  for(const id of ["a","b","c","d"]) mark(id);
  db.close(); db=new Store(file);
  expect(read().steps.every(s=>s.verdict==="accepted")).toBe(true);
  expect(read().history.at(-1)?.action.kind).toBe("manual_complete");
  update({kind:"reopen",step_id:"a"});
  expect(read().steps.map(s=>s.verdict)).toEqual(["open","accepted","open","open"]);
  expect(()=>update({kind:"reopen",step_id:"a"})).toThrow();
  update({kind:"link",step_id:"a",run_id:attempt().id});
  expect(()=>mark("a")).toThrow(/已关联/);
  update({kind:"accept",step_id:"a",note:"OK"});
});

it("persists a pause without losing a return and rejects changes until resumed",()=>{
  update(definition());
  const r=attempt();
  link("a",r.id);
  update({kind:"return",step_id:"a",note:"核对"});
  update({kind:"pause",step_id:"a"});
  update(definition());
  db.close();
  db=new Store(file);
  expect(read().steps[0]).toMatchObject({paused:true,note:"核对",verdict:"returned"});
  expect(()=>accept("a")).toThrow(/恢复/);
  expect(()=>update({kind:"unlink",step_id:"a",run_id:r.id})).toThrow(/恢复/);
  expect(()=>update({kind:"pause",step_id:"a"})).toThrow(/恢复/);
  update({kind:"resume",step_id:"a"});
  expect(read().steps[0].verdict).toBe("returned");
  accept("a");
  expect(()=>update({kind:"pause",step_id:"a"})).toThrow(/已完成/);
  update({kind:"pause",step_id:"b"});
  expect(()=>update({kind:"manual_complete",step_id:"b",note:""})).toThrow(/恢复/);
  expect(()=>accept("c")).toThrow(/前置/);
});

it("serves only linked evidence from this work, without private message bodies",()=>{
  update(definition());
  const r=attempt();
  expect(()=>db.planAttempt("w",r.id)).toThrow();
  link("a",r.id);
  const details=db.planAttempt("w",r.id);
  expect(details).toMatchObject({trigger:{id:r.trigger_msg_id,sender_kind:"human"},reviews:[],snapshot:null,usage:{}});
  expect(details.reply_files).toEqual(["F:/out/test.pdf"]);
  expect(JSON.stringify(details)).not.toMatch(/私人要求|原文/);
  expect(()=>db.planAttempt("other",r.id)).toThrow();
  update({kind:"unlink",step_id:"a",run_id:r.id});
  expect(()=>db.planAttempt("w",r.id)).toThrow();
});

function suggest(proposal:Parameters<Store["proposePlan"]>[2]) {
  const r=attempt();
  const message=db.listMessages("w","codex").find(m=>m.run_id===r.id)!;
  const revision=read().revision;
  const queued=db.proposePlan(message,revision,proposal);
  const decide=(decision:"approve"|"reject",work_id="w")=>db.resolvePlanProposal({work_id,message_id:message.id,revision,decision});
  return {r,message,queued,decide};
}
it("records only AI delivery on approval, keeping the human gate closed through restart",()=>{
  update(definition());
  const before=read();
  const p=suggest({kind:"complete",step:1,reason:"原表已核对"});
  expect(p.queued).toBe(true);
  expect(read().steps).toEqual(before.steps);
  expect(read().history).toEqual(before.history);
  expect(()=>p.decide("approve","other")).toThrow();
  db.close();db=new Store(file);
  expect(read().proposals?.[0]).toMatchObject({status:"pending",message_id:p.message.id});
  const after=p.decide("approve");
  expect(after.steps[0]).toMatchObject({verdict:"open",run_ids:[p.r.id],note:"",
    ai_done:{run_id:p.r.id,note:"原表已核对",wait_for_review:true}});
  expect(after.proposals?.[0].status).toBe("approved");
  expect(()=>p.decide("approve")).toThrow();
  expect(read().revision).toBe(before.revision+1);
  expect(suggest({kind:"complete",step:1,reason:"重复"}).queued).toBe(false);
  db.close();db=new Store(file);
  expect(read().steps[0]).toEqual(after.steps[0]);
  update({kind:"manual_complete",step_id:"b",note:""});
  expect(()=>update({kind:"manual_complete",step_id:"c",note:""})).toThrow();
  const verified=update({kind:"accept",step_id:"a",note:"人工复核"});
  expect(verified.steps[0]).toMatchObject({verdict:"accepted",note:"人工复核",ai_done:after.steps[0].ai_done});
  expect(update({kind:"manual_complete",step_id:"c",note:""}).steps[2].verdict).toBe("accepted");
});
it("supplements a verified step without erasing its note or reopening dependent checks",()=>{
  update(definition());
  for(const step_id of ["a","b","c","d"]) update({kind:"manual_complete",step_id,note:"核验"+step_id});
  const before=read();
  const rejected=suggest({kind:"complete",step:1,reason:"未确认"});
  expect(rejected.decide("reject").steps).toEqual(before.steps);
  expect(suggest({kind:"edit",step:1,title:"标题",criteria:"标准",reason:"修改"}).queued).toBe(false);
  const p=suggest({kind:"complete",step:1,reason:"补交依据"});
  expect(p.queued).toBe(true);
  const after=p.decide("approve");
  expect(after.steps[0]).toMatchObject({verdict:"accepted",note:"核验a",run_ids:[p.r.id],
    ai_done:{run_id:p.r.id,note:"补交依据",wait_for_review:true}});
  expect(after.steps.slice(1)).toEqual(before.steps.slice(1));
  expect(after.history.at(-1)?.action.kind).toBe("ai_complete");
  db.close();db=new Store(file);
  expect(read().steps).toEqual(after.steps);
});
it("approves the 7-11 fork atomically with human-selected gates, then invalidates only affected descendants",()=>{
  const deps:number[][]=[[],[],[],[],[],[],[2,3,4],[7],[8],[7],[2,10],[9]];
  update({kind:"define",goal:"测试",steps:deps.map((before,i)=>({
    id:String(i+1),title:"任务"+(i+1),criteria:"",depends_on:before.map(String)}))});
  for(let i=1;i<=6;i++)update({kind:"manual_complete",step_id:String(i),note:"人类核验"});
  const revision=read().revision;
  const items=[7,8,9,10,11].map(step=>({step,reason:"PRIVATE 依据 "+step}));
  const p=suggest({kind:"batch_complete",items});
  expect(p.queued).toBe(true);
  expect(db.listInbox().items.find(i=>i.message_id===p.message.id)?.plan_change)
    .toEqual({revision,operation:"batch_complete",step:null});
  expect(JSON.stringify(db.listInbox())).not.toContain("PRIVATE 依据");
  const approve=(wait:number[])=>db.resolvePlanProposal({work_id:"w",revision,message_id:p.message.id,
    decision:"approve",approvals:items.map(({step})=>({step,wait_for_review:wait.includes(step)}))});
  expect(()=>p.decide("approve")).toThrow();
  expect(()=>approve([10])).toThrow();
  expect(read().revision).toBe(revision);
  expect(read().steps[6].ai_done).toBeUndefined();
  expect(read().proposals?.[0].status).toBe("pending");
  const saved=approve([9,11]);
  expect(saved.revision).toBe(revision+5);
  expect(saved.steps.slice(6,11).map(planAllowsNext)).toEqual([true,true,false,true,false]);
  expect(saved.steps.slice(6,11).every(s=>s.verdict==="open" && s.ai_done?.run_id===p.r.id)).toBe(true);
  expect(saved.steps.slice(6,11).map(s=>s.ai_done?.note)).toEqual(items.map(i=>i.reason));
  expect(()=>approve([])).toThrow();
  db.close();db=new Store(file);
  expect(read().steps).toEqual(saved.steps);
  expect(()=>update({kind:"manual_complete",step_id:"12",note:""})).toThrow();
  const returned=update({kind:"return",step_id:"8",note:"请重做"});
  expect(returned.steps[7].verdict).toBe("returned");
  expect(returned.steps[8].ai_done).toBeUndefined();
  expect(returned.steps[10].ai_done).toEqual(saved.steps[10].ai_done);
});
it("requires strictly ordered evidence and lets a human approve only a subset of the proposed steps",()=>{
  update(definition());
  const items=[1,2].map(step=>({step,reason:"依据 "+step}));
  for(const invalid of [[],[items[0],items[0]],items.slice().reverse(),[{...items[0],wait_for_review:false}],[{step:1,reason:" "}]])
    expect(PlanProposalSchema.safeParse({kind:"batch_complete",items:invalid}).success).toBe(false);
  const p=suggest({kind:"batch_complete",items});
  const approve=(step:number)=>db.resolvePlanProposal({work_id:"w",revision:1,message_id:p.message.id,
    decision:"approve",approvals:[{step,wait_for_review:false}]});
  expect(()=>approve(3)).toThrow();
  expect(approve(1).steps[1].ai_done).toBeUndefined();
  expect(planAllowsNext(read().steps[0])).toBe(true);
  const q=suggest({kind:"complete",step:2,reason:"补交"});
  expect(q.queued).toBe(true);
  const single=db.resolvePlanProposal({work_id:"w",revision:2,message_id:q.message.id,
    decision:"approve",approvals:[{step:2,wait_for_review:false}]});
  expect(single.steps[1]).toMatchObject({verdict:"open",ai_done:{wait_for_review:false}});
  expect(suggest({kind:"complete",step:3,reason:"后续"}).queued).toBe(true);
});
it("rejects a stale change, duplicate clicks, missing prerequisites and paused targets",()=>{
  update(definition());
  expect(suggest({kind:"complete",step:3,reason:"还没有前置"}).queued).toBe(false);
  const p=suggest({kind:"edit",step:1,title:"范围",criteria:"验收",reason:"改范围"});
  expect(p.decide("reject").steps[0].title).toBe("分组");
  expect(()=>p.decide("approve")).toThrow();
  const q=suggest({kind:"complete",step:1,reason:"已完成"});
  update({kind:"pause",step_id:"a"});
  expect(read().proposals?.[0].status).toBe("stale");
  expect(()=>q.decide("approve")).toThrow();
  expect(suggest({kind:"complete",step:1,reason:"已完成"}).queued).toBe(false);
  expect(read().steps[0].run_ids).toEqual([]);
});
it("applies a scoped edit or append without reordering or overwriting other steps",()=>{
  update(definition());
  const edited=suggest({kind:"edit",step:3,title:"合并",criteria:"数量不变",reason:"更具体"}).decide("approve");
  expect(edited.steps[2]).toMatchObject({id:"c",title:"合并",depends_on:["a","b"]});
  const after=suggest({kind:"add",title:"归档报告",criteria:"可打开",reason:"便于复查"}).decide("approve");
  expect(after.steps.slice(0,4)).toEqual(edited.steps);
  expect(after.steps[4]).toMatchObject({title:"归档报告",depends_on:[],verdict:"open"});
});
it("keeps 22- and 24-step draft histories distinct across works and restarts",()=>{
  const make=(work_id:string,count:number)=>{
    const run=db.createRun({work_id,room:"codex",agent_id:"codex",envelope_snapshot:"",input_msg_range:"plan:project"});
    db.startDraft(run,"test");
    db.finishDraft(run.id,JSON.stringify({kind:"define",goal:"test",steps:Array.from({length:count},(_,i)=>
      ({id:"s"+i,title:"步骤 "+i,criteria:"",depends_on:[]}))}));
    db.updateRunStatus(run.id,"completed");
    return run.id;
  };
  const ids=[make("w",24),make("w",22)];
  const other=make("other",22);
  attempt();
  db.close();db=new Store(file);
  expect(db.planDrafts("w").map(row=>row.run_id)).toEqual(ids.reverse());
  expect(db.planDrafts("w").map(row=>row.step_count)).toEqual([22,24]);
  expect(JSON.stringify(db.planDrafts("w"))).not.toContain("步骤 1");
  expect(()=>db.draftResult("w",other)).toThrow();
  expect(JSON.parse(db.draftResult("w",ids[0]).content!).steps).toHaveLength(22);
  expect(read().revision).toBe(0);
});

it("recovers a fenced legacy plan after migration and excludes ordinary or blind messages",()=>{
  function legacy(tag:string,blind:boolean){
    const trigger=db.addMessage({work_id:"w",room:"codex",sender_kind:"human",sender_id:"human",content_md:tag});
    const run=db.createRun({work_id:"w",room:"codex",agent_id:"codex",trigger_msg_id:trigger.id,
      envelope_snapshot:"",input_msg_range:"plan:recent",blind_group_id:blind?"hidden":null});
    const plan={kind:"define",goal:"旧草稿",steps:[{id:"a",title:"历史步骤",criteria:"",depends_on:[]}]};
    const reply=db.addMessage({work_id:"w",room:"codex",sender_kind:"agent",sender_id:"codex",run_id:run.id,
      content_md:"旧版\n```json\n"+JSON.stringify(plan)+"\n```"});
    db.updateRunStatus(run.id,"completed");
    return {id:run.id,content:reply.content_md};
  }
  const visible=legacy("[MyAI Plan] old",false);
  const privateMsg=legacy("普通单间",false);
  const sealed=legacy("[MyAI Plan] blind",true);
  db.close();db=new Store(file);
  expect(db.planDrafts("w")).toMatchObject([{run_id:visible.id,step_count:1,legacy:true}]);
  expect(db.draftResult("w",visible.id).content).toBe(visible.content);
  for(const id of [privateMsg.id,sealed.id]) expect(()=>db.draftResult("w",id)).toThrow();
  expect(read().revision).toBe(0);
});

it("matches actionable suggestions across inbox, plan and overview without leaking private proposal text",()=>{
  update(definition());
  const p=suggest({kind:"complete",step:1,reason:"PRIVATE-REASON"});
  const q=suggest({kind:"add",title:"PRIVATE-TITLE",criteria:"PRIVATE-CHECK",reason:"PRIVATE-REASON"});
  const other=suggest({kind:"edit",step:1,title:"PRIVATE-EDIT",criteria:"验收",reason:"PRIVATE-REASON"});
  const pending=()=>db.listInbox().items.filter(i=>i.kind==="plan");
  expect(pending()).toHaveLength(3);
  expect(new Set(pending().map(i=>i.id)).size).toBe(3);
  expect(pending().find(i=>i.message_id===p.message.id)).toMatchObject({work_id:"w",agent_id:"codex",room:"codex",
    plan_change:{operation:"complete",step:1,revision:1}});
  expect(pending().find(i=>i.message_id===q.message.id)?.plan_change).toEqual({operation:"add",step:null,revision:1});
  expect(JSON.stringify(pending())).not.toContain("PRIVATE");
  expect(db.dailyBrief().works.find(w=>w.work_id==="w")?.suggestions).toBe(3);
  expect(read().revision).toBe(1);
  other.decide("reject");
  expect(pending()).toHaveLength(2);
  p.decide("approve");
  expect(pending()).toHaveLength(0);
  expect(db.dailyBrief().works.find(w=>w.work_id==="w")?.suggestions).toBe(0);
  expect(()=>q.decide("approve")).toThrow();
  expect(read().proposals?.find(i=>i.message_id===q.message.id)?.status).toBe("stale");
});
