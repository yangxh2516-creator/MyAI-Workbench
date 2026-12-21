import { Server } from "node:net";
import { Skills } from "../src/skills.ts";
import { request as httpRequest } from "node:http";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { realpathSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { WebSocketEventSchema, type WebSocketEvent, type Message, type Run } from "@myai/shared/contracts";
import { addPresets, loadConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db/store.ts";
import { MockDriver } from "../src/drivers/mock.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { PlanExecutions } from "../src/orchestrator/planExecution.ts";
import { createServer } from "../src/server.ts";

let store: Store;
let a: MockDriver, b: MockDriver;
let service: ReturnType<typeof createServer>;
let url: string;
let testConfig:Config;
let testDir:string;
const path = "/api/works/A";
const delta = (text: string) => ({ kind: "text_delta" as const, text });
async function request(method: string, route: string, input?: unknown) {
  const res = await fetch(url + route, { method, headers: {"X-MyAI-Token":service.token, ...(input === undefined ? {} : { "content-type": "application/json" })},
    body: input === undefined ? undefined : JSON.stringify(input) });
  return { status: res.status, data: await res.json() };
}
async function connect() {
  const client = new WebSocket(url.replace("http:", "ws:") + "/ws","myai."+service.token);
  const events: WebSocketEvent[] = [];
  client.on("message", bytes => events.push(WebSocketEventSchema.parse(JSON.parse(bytes.toString()))));
  await once(client, "open");
  return { client, events };
}
beforeEach(async () => {
  const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
  testConfig = config;
  testDir = await mkdtemp(join(tmpdir(),"myai-settings-"));
  config.dataDir = join(testDir,"private");
  await mkdir(config.dataDir);
  addPresets(config);
  delete config.agents.gemini;
  config.server.port = 0;
  store = new Store(":memory:");
  a = new MockDriver(); b = new MockDriver();
  const api = new MockDriver({authKind:"api_key",canAccessLocalFiles:false,supportedEfforts:[]});
  const runner = new Runner(store, {
    deepseek:{adapter:api,label:"DeepSeek",scratchDir:"F:/scratch",enabled:()=>config.agents.deepseek.enabled},
    claude: { adapter: a, label: "Claude", scratchDir: "F:/scratch" },
    codex: { adapter: b, label: "Codex", scratchDir: "F:/scratch" },
  });
  service = createServer({ config, store, runner, drivers: { claude: a, codex: b, deepseek:api,kimi:api } });
  const address = await service.listen();
  expect(address.address).toBe("127.0.0.1");
  url = "http://" + address.address + ":" + address.port;
  store.createWork({ id: "A", title: "讨论" });
});
afterEach(async () => { await service.close(); store.close(); await rm(testDir,{recursive:true,force:true}); });

describe("authorized plan runs",()=>{
  const route=path+"/task-plan";
  const steps=["one","two","three"].map((id,i,keys)=>({id,title:"任务"+id,criteria:"检查"+id,
    depends_on:i?[keys[i-1]!]:[]}));
  const start={confirmed:true,request_id:"start",revision:1,room:"codex",agent_id:"codex",access_mode:"read",expected_root:null as string|null,
    stages:steps.map(({id},i)=>({step_id:id,wait_for_review:i!==0}))};
  const run=(options:Partial<typeof start>={})=>request("POST",route+"/execute",{...start,...options});
  const action=(revision:number,kind:string,step_id:string,note="")=>
    request("POST",route,{revision,request_id:"accept-"+revision,action:{kind,step_id,note}});
  const done=(step:number)=>delta("已生成实际结果。\n\x60\x60\x60myai-action\n"+
    JSON.stringify({plan_proposal:{kind:"complete",step,reason:"已核对结果"+step}})+"\n\x60\x60\x60");
  const read=async()=> (await request("GET",route)).data;
  const state=async(expected:string)=>vi.waitFor(async()=>expect((await read()).execution.state).toBe(expected));
  beforeEach(()=>{
    store.updateTaskPlan({work_id:"A",request_id:"p",revision:0,action:{kind:"define",goal:"清点三个项目",steps}});
  });

  it("runs in order, waits at the selected gate, and records human checks separately",async()=>{
    store.addMessage({work_id:"A",room:"codex",sender_kind:"human",sender_id:"human",content_md:"沿用蓝色格式"});
    store.addMessage({work_id:"A",room:"main",sender_kind:"human",sender_id:"human",content_md:"圆桌未分享的细节"});
    b.enqueue(done(1)); b.enqueue(done(2)); b.enqueue(done(3));
    const launched=await run();
    expect(launched).toMatchObject({status:200,data:{execution:{index:0,state:"running"}}});
    await state("waiting");
    const plan=await read();
    expect(plan.revision).toBe(3);
    expect(plan.steps[0]).toMatchObject({ai_done:{wait_for_review:false,note:"已核对结果1"},verdict:"open"});
    expect(plan.steps[1]).toMatchObject({ai_done:{wait_for_review:true},verdict:"open"});
    expect(plan.steps[2].ai_done).toBeUndefined();
    expect(plan.evidence).toHaveLength(2);
    expect(plan.proposals??[]).toHaveLength(0);
    expect((await run()).data.execution.id).toBe(launched.data.execution.id);
    expect(b.calls).toHaveLength(2);
    expect(b.calls[0]).toMatchObject({accessMode:"read",fullAccess:false,allowClientPlugins:false});
    expect(b.calls[0]?.prompt).toContain("沿用蓝色格式");
    expect(b.calls[0]?.prompt).not.toContain("圆桌未分享的细节");
    expect(b.calls[1]?.prompt).toContain("检查two");
    expect((await action(3,"accept","two")).status).toBe(200);
    await state("finished");
    expect(b.calls).toHaveLength(3);
    const checked=await action(5,"accept","one");
    expect(checked.status).toBe(200);
    expect(checked.data.steps.map((s:{verdict:string})=>s.verdict)).toEqual(["accepted","accepted","open"]);
    expect(checked.data.steps[2].ai_done.note).toBe("已核对结果3");
    const undo=await request("POST",route,{revision:6,request_id:"undo",action:{kind:"reopen",step_id:"one"}});
    expect(undo.data.steps[0]).toMatchObject({verdict:"open",ai_done:{note:"已核对结果1"}});
    expect(undo.data.steps[2].ai_done.note).toBe("已核对结果3");
    expect((await action(7,"return","one","需要修订")).status).toBe(200);
    expect((await read()).steps.every((s:{ai_done?:unknown})=>!s.ai_done)).toBe(true);
  });

  it("rejects forged, stale, out-of-order, cross-room and unapproved requests",async()=>{
    expect((await request("POST",route,{revision:1,request_id:"force",action:{kind:"ai_complete",step_id:"one",
      run_id:"manual",note:"ok",wait_for_review:false}})).status).toBe(400);
    expect((await run({confirmed:false})).status).toBe(400);
    expect((await run({revision:0})).status).toBe(409);
    expect((await run({room:"claude"})).status).toBe(409);
    expect((await run({stages:start.stages.slice(1)})).status).toBe(409);
    expect((await run({stages:[start.stages[0]!,start.stages[0]!]})).status).toBe(409);
    expect((await run({access_mode:"write"})).status).toBe(409);
    expect(b.calls).toHaveLength(0);
  });

  it.each(["main","codex"])("limits phone controls to a public grant and stops only its current run in %s",async room=>{
    const runner=new Runner(store,{codex:{adapter:b,label:"Codex",scratchDir:"F:/scratch"}});
    const jobs=new PlanExecutions(store,runner,testConfig,()=>{});
    const input={...start,confirmed:true as const,work_id:"A",access_mode:"read" as const,room};
    b.enqueue(done(1));b.enqueue("wait_for_stop");
    const initial=jobs.start(input).execution!;
    const current=()=>jobs.phoneView(store.taskPlan("A"));
    const hold={control_id:initial.control_id!,action:"pause" as const};
    if(room!=="main") {
      expect(current()).toBeNull();
      expect(()=>jobs.control("A",hold,true)).toThrow();
      jobs.stop({work_id:"A",execution_id:initial.id});
      await vi.waitFor(()=>expect(store.getRun(initial.run_id!)?.ended_at).not.toBeNull());
      return;
    }
    expect(jobs.control("A",hold,true).execution).toMatchObject({hold:true,state:"running"});
    await vi.waitFor(()=>expect(current()).toMatchObject({state:"paused",step:2}));
    expect(b.calls).toHaveLength(1);
    const resume={control_id:current()!.control_id,action:"resume" as const};
    const second=jobs.control("A",resume,true).execution!;
    expect(()=>jobs.control("A",resume,true)).toThrow();
    await vi.waitFor(()=>expect(b.activeTurns).toBe(1));
    expect(b.calls).toHaveLength(2);
    jobs.control("A",{control_id:second.control_id!,action:"stop"},true);
    await vi.waitFor(()=>expect(store.getRun(second.run_id!)?.status).toBe("stopped"));
    expect(current()).toMatchObject({state:"stopped",stopping:false});
    expect(()=>jobs.control("A",{control_id:current()!.control_id,action:"resume"},true)).toThrow();
    expect(store.taskPlan("A").steps[1].ai_done).toBeUndefined();
  });

  it("holds at a review gate, consumes each transition once and resumes only the approved next stage",async()=>{
    b.enqueue(done(1)); b.enqueue(done(2)); b.enqueue(done(3));
    await run({room:"main"});
    await state("waiting");
    const command=(control_id:string,action:string)=>request("POST",route+"/control",{control_id,action});
    const first=(await read()).execution.control_id;
    expect((await command(first,"resume")).status).toBe(409);
    expect((await command(first,"pause")).data.execution.hold).toBe(true);
    expect((await command(first,"pause")).status).toBe(409);
    const second=(await read()).execution.control_id;
    expect((await command(second,"resume")).data.execution.state).toBe("waiting");
    expect(b.calls).toHaveLength(2);
    const hold=await command((await read()).execution.control_id,"pause");
    expect((await action(3,"accept","two")).data.execution.state).toBe("paused");
    expect((await command(hold.data.execution.control_id,"resume")).status).toBe(409);
    expect(b.calls).toHaveLength(2);
    const nonce=(await read()).execution.control_id;
    const results=await Promise.all([command(nonce,"resume"),command(nonce,"resume")]);
    expect(results.map(r=>r.status).sort()).toEqual([200,409]);
    await state("finished");
    expect(b.calls).toHaveLength(3);
    expect(b.calls[2]).toMatchObject({accessMode:"read",fullAccess:false});
  });

  it.each(["missing","wrong","denied","asks","stopped"])("does not mark or advance on %s",async(kind)=>{
    if (kind==="wrong") b.enqueue(done(2));
    else if(kind==="denied") b.enqueue({kind:"permission_denied",text:"denied"},done(1));
    else if(kind==="stopped") b.enqueue("wait_for_stop");
    else if(kind==="asks") b.enqueue(delta("@human 请确认\n"),done(1));
    else b.enqueue(delta("已完成"));
    const launched=await run();
    if(kind==="stopped") {
      await vi.waitFor(()=>expect(b.activeTurns).toBe(1));
      expect((await request("POST",route+"/stop",{execution_id:"old"})).status).toBe(409);
      expect((await request("POST",route+"/stop",{execution_id:launched.data.execution.id})).status).toBe(200);
      await vi.waitFor(()=>expect(b.activeTurns).toBe(0));
    }
    await state("stopped");
    expect(store.taskPlan("A").revision).toBe(1);
    expect(b.calls).toHaveLength(1);
  });

  it("does not resume a revoked or changed plan when a later acceptance arrives",async()=>{
    b.enqueue(done(1));b.enqueue(done(2));
    await run();
    await state("waiting");
    const paused=await request("POST",route,{revision:3,request_id:"pause",action:{kind:"pause",step_id:"three"}});
    expect(paused.data.execution.state).toBe("stopped");
    expect((await action(4,"accept","two")).status).toBe(200);
    expect(b.calls).toHaveLength(2);
    expect((await run()).data.execution.state).toBe("stopped");
    expect((await run({revision:5})).status).toBe(409);
    expect(b.calls).toHaveLength(2);
  });

  it("requires an explicit full-access batch and rechecks the work policy at a review gate",async()=>{
    const workspace=join(testDir,"project");
    await mkdir(workspace);
    const grant={access_mode:"full_access",expected_root:workspace};
    store.updateWork("A",{root_path:workspace,write_policy:"workspace_write"});
    expect((await run(grant)).status).toBe(409);
    store.updateWork("A",{write_policy:"full_access"});
    expect((await run({...grant,confirmed:false})).status).toBe(400);
    expect((await run({...grant,expected_root:null})).status).toBe(409);
    expect(b.calls).toHaveLength(0);
    b.enqueue(done(1));b.enqueue(done(2));
    expect(await run(grant)).toMatchObject({status:200,data:{execution:{access_mode:"full_access"}}});
    await state("waiting");
    expect(b.calls).toHaveLength(2);
    for(const call of b.calls)
      expect(call).toMatchObject({accessMode:"write",fullAccess:true,allowWriteBash:true,allowClientPlugins:false});
    store.updateWork("A",{write_policy:"workspace_write"});
    expect((await action(3,"accept","two")).status).toBe(200);
    await state("stopped");
    expect(b.calls).toHaveLength(2);
    store.updateWork("A",{write_policy:"full_access"});
    b.enqueue(done(3));
    await run({revision:4,request_id:"bounded",access_mode:"write",expected_root:workspace,stages:start.stages.slice(2)});
    await state("finished");
    expect(b.calls[2]).toMatchObject({accessMode:"write",fullAccess:false,allowWriteBash:false});
  });

  it("permits phone hold but requires desktop resume for a full-access plan",async()=>{
    const workspace=join(testDir,"project");
    await mkdir(workspace);
    store.updateWork("A",{root_path:workspace,write_policy:"full_access"});
    const runner=new Runner(store,{codex:{adapter:b,label:"Codex",scratchDir:"F:/scratch"}});
    const jobs=new PlanExecutions(store,runner,testConfig,()=>{});
    b.enqueue(done(1));b.enqueue(done(2));
    const initial=jobs.start({...start,work_id:"A",room:"main",confirmed:true,access_mode:"full_access",
      expected_root:workspace,stages:start.stages.slice(0,2)}).execution!;
    const current=()=>jobs.phoneView(store.taskPlan("A"))!;
    expect(current()).toMatchObject({fullAccess:true,canPause:true});
    jobs.control("A",{control_id:initial.control_id!,action:"pause"},true);
    await vi.waitFor(()=>expect(current().state).toBe("paused"));
    const resume={control_id:current().control_id,action:"resume" as const};
    expect(()=>jobs.control("A",resume,true)).toThrow("电脑端恢复");
    expect(b.calls).toHaveLength(1);
    jobs.control("A",resume);
    await vi.waitFor(()=>expect(current().state).toBe("finished"));
    expect(b.calls[1]?.fullAccess).toBe(true);
  });

  it("bounds workspace writes even in a full-access work and rechecks the grant before continuing",async()=>{
    const workspace=join(testDir,"project");
    await mkdir(workspace);
    store.updateWork("A",{root_path:workspace,write_policy:"full_access"});
    b.enqueue(done(1));b.enqueue(done(2));
    expect((await run({access_mode:"write"})).status).toBe(409);
    const launched=await run({access_mode:"write",expected_root:workspace});
    expect(launched.status).toBe(200);
    await state("waiting");
    expect(b.calls[0]).toMatchObject({accessMode:"write",fullAccess:false,allowWriteBash:false,allowClientPlugins:false});
    store.updateWork("A",{write_policy:"workspace_write"});
    expect((await action(3,"accept","two")).status).toBe(200);
    await state("stopped");
    expect(b.calls).toHaveLength(2);
  });

  it("revokes the waiting grant and clears AI checks if a source reply is retracted",async()=>{
    const trigger=store.addMessage({work_id:"A",room:"codex",sender_kind:"human",sender_id:"human",content_md:"先核对样例"});
    b.enqueue(done(1));b.enqueue(done(2));
    await run();
    await state("waiting");
    const route=path+"/messages/"+trigger.id+"/retract";
    const preview=await request("POST",route,{room:"codex"});
    expect(preview.data.preview.token).toBeTruthy();
    expect((await read()).execution.state).toBe("waiting");
    const removed=await request("POST",route,{room:"codex",confirmation:preview.data.preview.token});
    expect(removed.status).toBe(200);
    const plan=await read();
    expect(plan.execution.state).toBe("stopped");
    expect(plan.steps.map((s:{ai_done?:unknown})=>s.ai_done)).toEqual([undefined,undefined,undefined]);
    expect((await action(3,"accept","two")).status).toBe(409);
    expect(b.calls).toHaveLength(2);
  });

  it("only permits one explicit step for members who opt out of automatic runs",async()=>{
    b.capabilities.allowAutoParticipate=false;
    expect((await run()).status).toBe(409);
    b.enqueue(done(1));
    expect((await run({stages:[start.stages[0]!]})).status).toBe(200);
    await state("finished");
    expect(b.calls).toHaveLength(1);
  });
});

describe("loopback HTTP and WebSocket", () => {
  it("dismisses an old reminder without answering, granting access or losing the original card",async()=>{
    const input={work_id:"A",room:"main",sender_kind:"agent",sender_id:"codex",content_md:"早期问题",
      choices_json:JSON.stringify([{id:"yes",label:"同意"},{id:"no",label:"不同意"}])} as const;
    const legacy=store.addMessage(input);
    const timed=store.addMessage(input,{mode:"suggestion",topic:"layout",question:"列表还是网格",state:"waiting",
      recommended:"yes",reason:"阅读方便",deadline:Date.now()+60000});
    const reminder=(id:number,hidden:boolean)=>request("POST",path+"/messages/"+id+"/reminder",{hidden});
    expect(store.pendingDecisions("A")).toHaveLength(2);
    expect((await reminder(legacy.id,true)).data).toMatchObject({reminder_hidden:true,chosen_choice_id:null});
    expect((await reminder(legacy.id,true)).status).toBe(200);
    expect(store.pendingDecisions("A").map(d=>d.id)).toEqual([timed.id]);
    expect(store.listInbox().items.some(i=>i.message_id===legacy.id)).toBe(false);
    expect(store.getMessage("A",legacy.id).choices_json).toBe(input.choices_json);
    expect((await reminder(timed.id,true)).data.decision_card).toMatchObject({state:"paused",deadline:null});
    expect(store.timedCards(Date.now()+120000)).toHaveLength(0);
    expect(store.pendingDecisions("A")).toHaveLength(0);
    await reminder(timed.id,false);
    expect(store.getMessage("A",timed.id).decision_card?.state).toBe("paused");
    expect(store.pendingDecisions("A").map(d=>d.id)).toEqual([timed.id]);
    store.choose("A",legacy.id,"no");
    expect(store.getMessage("A",legacy.id).reminder_hidden).toBeUndefined();
    expect((await reminder(legacy.id,false)).status).toBe(409);
    expect([...a.calls,...b.calls]).toHaveLength(0);
  });

  it("versions local plans, rejects stale updates and replays a request only once", async () => {
    const route = path+"/task-plan";
    const {client,events} = await connect();
    try {
      const first = {request_id:"a",revision:0,action:{kind:"define",goal:"整理数据",
        steps:[{id:"one",title:"整理",criteria:"",depends_on:[]}]}};
      expect((await request("GET",route)).data).toMatchObject({revision:0,steps:[]});
      const saved = await request("POST",route,first);
      expect(saved).toMatchObject({status:200,data:{revision:1,version:1,goal:"整理数据"}});
      expect(await request("POST",route,first)).toEqual(saved);
      expect((await request("POST",route,{...first,request_id:"stale"})).status).toBe(409);
      expect((await request("POST",route,{...first,action:{kind:"archive"}})).status).toBe(409);
      const cycle = {...first,revision:1,request_id:"cycle",action:{...first.action,
        steps:[{...first.action.steps[0],depends_on:["one"]}]}};
      expect((await request("POST",route,cycle)).status).toBe(400);
      const accept = {revision:1,request_id:"early",action:{kind:"accept",step_id:"one",note:""}};
      expect((await request("POST",route,accept)).status).toBe(409);
      await vi.waitFor(()=>expect(events.filter(e=>e.type==="task_plan_changed")).toEqual([
        {type:"task_plan_changed",work_id:"A",revision:1},
      ]));
      expect((await request("GET",route)).data.history).toHaveLength(1);
      expect(store.listRuns("A")).toEqual([]);
      expect(a.calls.length+b.calls.length).toBe(0);
    } finally { client.close(); }
  });

  it("shares only the current plan in ordinary chat and applies the first check without a proposal or a second dispatch",async()=>{
    const route=path+"/task-plan";
    const title="检查本地服务",criteria="需要回环测试";
    await request("POST",route,{revision:0,request_id:"define",
      action:{kind:"define",goal:"完成检查",steps:[{id:"s",title,criteria,depends_on:[]}]}});
    const setting={mode:"ready",revision:1,previous:null};
    const changed=await request("POST",route+"/chat-checks",setting);
    expect(changed.data).toMatchObject({revision:1,chat_checks:"ready"});
    expect((await request("POST",route+"/chat-checks",{...setting,mode:"off"})).status).toBe(409);
    store.createWork({id:"B",title:"另一个工作"});
    expect(store.taskPlan("B").chat_checks).toBeUndefined();
    const delivery="完成服务检查",verification="回环测试通过";
    b.enqueue(delta(delivery+"，"+verification+"\n```myai-action\n"+JSON.stringify({
      plan_delivery:[{step:1,title,delivery,verification}]})+"\n```"));
    const sent=await request("POST",path+"/messages",{mode:"main",content_md:"@codex 继续"});
    await vi.waitFor(()=>expect(store.getRun(sent.data.runs[0].id)?.status).toBe("completed"));
    expect(b.calls[0]?.prompt).toContain(criteria);
    const {data}=await request("GET",route);
    expect(data).toMatchObject({revision:2,steps:[{verdict:"open",ai_done:{wait_for_review:true,run_id:sent.data.runs[0].id}}]});
    expect(data.proposals).toBeUndefined();
    expect(b.calls).toHaveLength(1);
    expect((await request("POST",route+"/chat-checks",{revision:2,previous:data.chat_checks_id,mode:"off"})).data.chat_checks).toBe("off");
  });

  it("makes plan suggestions opt-in even in full access mode and records one explicit HTTP decision",async()=>{
    const route=path+"/task-plan";
    const resolve=route+"/proposals/resolve";
    store.updateWork("A",{write_policy:"full_access"});
    store.createWork({id:"B",title:"其他工作"});
    const action={kind:"define",goal:"测试",steps:[{id:"first",title:"检查",criteria:"通过",depends_on:[]}]};
    expect((await request("POST",route,{request_id:"init",revision:0,action})).status).toBe(200);
    const proposal={kind:"complete",step:1,reason:"测试已通过"};
    const {client,events}=await connect();
    try {
      b.enqueue(delta("完成检查。\n```myai-action\n"+
        JSON.stringify({plan_proposal:proposal})+"\n```"));
      const sent=await request("POST",path+"/messages",{mode:"room",room:"codex",access_mode:"read",
        content_md:"请给任务树第 1 步打个勾"});
      const run=sent.data.runs[0].id;
      await vi.waitFor(()=>expect(store.getRun(run)?.status).toBe("completed"));
      const msg=store.listMessages("A","codex").at(-1)!;
      expect(msg.has_plan_proposal).toBe(true);
      await vi.waitFor(()=>expect(events).toContainEqual(expect.objectContaining({
        type:"message_updated",message:expect.objectContaining({id:msg.id,has_plan_proposal:true}),
      })));
      expect((await request("GET",route)).data).toMatchObject({revision:1,steps:[{verdict:"open",run_ids:[]}],
        proposals:[{message_id:msg.id,status:"pending",proposal}]});
      expect((await request("GET",route+"/drafts")).data).toEqual([]);
      const inbox=async ()=>(await request("GET","/api/inbox")).data.items;
      expect(await inbox()).toContainEqual(expect.objectContaining({kind:"plan",message_id:msg.id,
        work_id:"A",room:"codex",plan_change:{operation:"complete",step:1,revision:1}}));
      const input={revision:1,message_id:msg.id,decision:"approve"};
      expect((await request("POST",resolve,{...input,decision:"automatic"})).status).toBe(400);
      expect((await request("POST",resolve,{...input,automatic:true})).status).toBe(400);
      expect((await request("POST",resolve.replace("/A/","/B/"),input)).status).toBe(409);
      expect((await request("POST",resolve,{...input,revision:0})).status).toBe(409);
      expect(store.taskPlan("A").revision).toBe(1);
      const results=await Promise.all([request("POST",resolve,input),request("POST",resolve,input)]);
      expect(results.map(r=>r.status).sort()).toEqual([200,409]);
      expect((await request("GET",route)).data).toMatchObject({revision:2,steps:[{verdict:"open",run_ids:[run],
        ai_done:{run_id:run,note:proposal.reason,wait_for_review:true}}],
        proposals:[{status:"approved"}]});
      expect(await inbox()).not.toContainEqual(expect.objectContaining({kind:"plan"}));
      expect(b.calls).toHaveLength(1);
    } finally {client.close();}
  });

  it("requires an explicit gate for every selected batch item over HTTP and never starts another run",async()=>{
    const route=path+"/task-plan",resolve=route+"/proposals/resolve";
    const steps=["a","b"].map((id,i)=>({id,title:id,criteria:"测试",depends_on:i?["a"]:[]}));
    expect((await request("POST",route,{request_id:"init",revision:0,action:{kind:"define",goal:"测试",steps}})).status).toBe(200);
    const items=[1,2].map(step=>({step,reason:"验证"+step}));
    b.enqueue(delta("已检查。\n```myai-action\n"+JSON.stringify({plan_proposal:{kind:"batch_complete",items}})+"\n```"));
    const sent=await request("POST",path+"/messages",{mode:"room",room:"codex",access_mode:"read",
      content_md:"请检查任务树第 1～2 步，完成后申请打勾"});
    await vi.waitFor(()=>expect(store.getRun(sent.data.runs[0].id)?.status).toBe("completed"));
    const msg=store.listMessages("A","codex").at(-1)!;
    const input={revision:1,message_id:msg.id,decision:"approve"};
    expect((await request("GET","/api/inbox")).data.items).toContainEqual(expect.objectContaining({
      message_id:msg.id,plan_change:{operation:"batch_complete",step:null,revision:1}}));
    expect((await request("POST",resolve,input)).status).toBe(409);
    expect((await request("POST",resolve,{...input,approvals:[{step:1}]})).status).toBe(400);
    expect((await request("POST",resolve,{...input,approvals:[{step:1,wait_for_review:false,accept:true}]})).status).toBe(400);
    const approvals=[{step:1,wait_for_review:false},{step:2,wait_for_review:true}];
    expect((await request("POST",resolve,{...input,approvals})).data).toMatchObject({revision:3,
      steps:[{verdict:"open",ai_done:{note:"验证1",wait_for_review:false}},{verdict:"open",ai_done:{note:"验证2",wait_for_review:true}}]});
    expect(b.calls).toHaveLength(1);
  });

  async function ask(mode="suggestion",question="默认用哪种布局？",access_mode:"read"|"write"="read",room="codex",topic="layout") {
    const action={question:{question,mode,topic,recommended:"a",reason:"信息更集中"},
      choices:[{id:"a",label:"列表"},{id:"b",label:"网格"}]};
    b.enqueue(delta("整理完成。\n```myai-action\n"+JSON.stringify(action)+"\n```"));
    const sent=await request("POST",path+"/messages",room==="main"
      ? {mode:"main",access_mode,content_md:"@codex 请整理界面"}
      : {mode:"room",room,access_mode,content_md:"请整理界面"});
    await vi.waitFor(()=>expect(store.getRun(sent.data.runs[0].id)?.status).toBe("completed"));
    const card=store.listMessages("A",room).at(-1)!;
    expect(card.decision_card).toBeDefined();
    return card;
  }

  it.each([["choose","standard"],["respond","standard"],["choose","autonomous"]] as const)(
    "relays from a human roundtable card via %s in %s only after the original member replies",async (route,work_mode)=>{
    store.updateWork("A",{work_mode,write_policy:"full_access",max_relay_hops:20});
    const card=await ask("required","允许本次隔离测试吗？","write","main");
    b.enqueue(delta("@claude 请独立复审，复审后回复 `@codex`。"));
    a.enqueue(delta("复审完成"));
    const target=path+"/messages/"+card.id+"/"+route;
    const body=route==="choose"?{choice_id:"a"}:{answer:"同意本次，请先完成再交给 @claude"};
    expect((await request("POST",target,body)).status).toBe(200);
    await vi.waitFor(()=>expect(store.listRuns("A").filter(r=>r.status==="completed")).toHaveLength(3));
    const runs=(await request("GET",path+"/runs")).data.runs as Run[];
    const continued=runs.find(r=>r.trace?.relation==="decision")!;
    const relay=runs.find(r=>r.agent_id==="claude")!;
    expect(continued).toMatchObject({agent_id:"codex",trace:{parent:card.run_id}});
    expect(relay).toMatchObject({trigger_msg_id:continued.trace!.reply_id,trace:{relation:"relay",parent:continued.id}});
    expect(b.calls[1]).toMatchObject({accessMode:"write",fullAccess:true});
    expect((await request("POST",target,body)).status).toBe(409);
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(2);
  });

  it.each(["main","codex"])("keeps chat and private answer continuations single-recipient in %s",async room=>{
    if(room==="main")store.updateWork("A",{work_mode:"chat"});
    const card=await ask("required","继续吗？","read",room);
    b.enqueue(delta("@claude 请复核"));
    expect((await request("POST",path+"/messages/"+card.id+"/choose",{choice_id:"a"})).status).toBe(200);
    await vi.waitFor(()=>expect(store.listMessages("A",room).at(-1)?.content_md).toContain("请复核"));
    expect(store.listRuns("A")).toHaveLength(2);
    expect(a.calls).toHaveLength(0);
  });

  it("keeps manual-only restrictions on a roundtable card continuation",async()=>{
    await request("PUT","/api/config/agents/claude",{allowAutoParticipate:false});
    const card=await ask("required","继续吗？","read","main");
    b.enqueue(delta("@claude 请复核"));
    expect((await request("POST",path+"/messages/"+card.id+"/choose",{choice_id:"b"})).status).toBe(200);
    await vi.waitFor(()=>expect(store.listMessages("A","main").at(-1)?.content_md).toContain("仅允许手动点名"));
    expect(a.calls).toHaveLength(0);
  });

  it("turns a custom-topic question into one actionable reminder without a duplicate completion",async()=>{
    const card=await ask("important","下一轮核查范围？","read","main","qc_scope");
    expect(card.decision_card?.mode).toBe("important");
    expect(card.content_md).not.toContain("myai-action");
    expect(JSON.parse(card.choices_json!)).toHaveLength(2);
    expect(store.listInbox().items.filter(i=>i.message_id===card.id).map(i=>i.kind)).toEqual(["decision"]);
  });

  it("applies the project hop cap and read-only policy after a card answer",async()=>{
    store.updateWork("A",{write_policy:"read_only",max_relay_hops:1});
    const card=await ask("important","继续吗？","read","main");
    b.enqueue(delta("@claude 请复核"));
    a.enqueue(delta("@codex 再看一次"));
    expect((await request("POST",path+"/messages/"+card.id+"/choose",{choice_id:"a"})).status).toBe(200);
    await vi.waitFor(()=>expect(store.listMessages("A","main").at(-1)?.content_md).toContain("已达接力跳数上限"));
    expect(a.calls[0]).toMatchObject({accessMode:"read",fullAccess:false});
    expect(b.calls).toHaveLength(2);
  });

  it.each(["codex","main"])("automatically resumes a suggestion once, as system, without writes, approvals or relays in %s",async room=>{
    store.updateWork("A",{write_policy:"full_access"});
    const card=await ask("suggestion","默认用哪种布局？","write",room);
    expect(b.calls[0]).toMatchObject({accessMode:"write",fullAccess:true});
    expect(card.decision_card!.deadline!-card.created_at).toBeCloseTo(180000,-2);
    b.enqueue(delta('@claude 完成\n```myai-action\n{"choices":[{"id":"more","label":"继续"}]}\n```'));
    const clock=vi.spyOn(Date,"now").mockReturnValue(card.created_at+181000);
    try {
      await vi.waitFor(()=>expect(store.getMessage("A",card.id).decision_card?.state).toBe("automatic"),{timeout:3000});
      expect(b.calls[1]).toMatchObject({accessMode:"read",fullAccess:false,frozenMaterialsOnly:true});
      expect(b.calls[1]?.prompt).toContain("非人类授权");
      const history=store.listMessages("A",room);
      expect(history[2]).toMatchObject({sender_kind:"system",intent:"decision"});
      expect(history[3]?.choices_json).toBeNull();
      expect((await request("POST",path+"/messages/"+card.id+"/choose",{choice_id:"b"})).status).toBe(409);
      expect(a.calls).toHaveLength(0);
      expect(b.calls).toHaveLength(2);
    } finally {clock.mockRestore();}
  });

  it("pauses important items and never auto-approves sensitive or required choices",async()=>{
    const sensitive=await ask("suggestion","删除并发布吗？");
    const required=await ask("required");
    const card=await ask("important");
    expect(sensitive.decision_card).toMatchObject({mode:"required",deadline:null});
    expect(required.decision_card?.deadline).toBeNull();
    expect(card.decision_card!.deadline!-card.created_at).toBeCloseTo(900000,-2);
    const clock=vi.spyOn(Date,"now").mockReturnValue(card.created_at+901000);
    try {
      await vi.waitFor(()=>expect(store.getMessage("A",card.id).decision_card?.state).toBe("paused"),{timeout:3000});
      expect(store.getMessage("A",card.id).chosen_choice_id).toBeNull();
      expect(b.calls).toHaveLength(3);
    } finally {clock.mockRestore();}
  });

  it("serializes custom answers with clicks, preserves a paused card, and rejects forged timers",async()=>{
    const card=await ask();
    const target=path+"/messages/"+card.id;
    expect((await request("POST",target+"/respond",{automatic:true})).status).toBe(400);
    expect((await request("POST",target+"/respond",{})).data.decision_card).toMatchObject({deadline:null,state:"paused"});
    b.enqueue(delta("收到"));
    const result=await request("POST",target+"/respond",{answer:"用紧凑列表"});
    expect(result.data.decision_card).toMatchObject({state:"human",answer:"用紧凑列表"});
    expect((await request("POST",target+"/choose",{choice_id:"b"})).status).toBe(409);
    expect(store.pendingDecisions("A")).toHaveLength(0);
    expect(b.calls).toHaveLength(2);
  });

  it("cancels outstanding suggestion timers on opt-out",async()=>{
    const card=await ask();
    expect((await request("PUT","/api/config/settings",{autoSuggestions:false})).status).toBe(200);
    expect(store.getMessage("A",card.id).decision_card).toMatchObject({state:"paused",deadline:null});
    expect(store.timedCards(Number.MAX_SAFE_INTEGER)).toEqual([]);
  });

  it("routes project drafts through an explicit read-only request with roundtable receipts",async()=>{
    const earlier=store.addMessage({work_id:"A",room:"main",sender_id:"human",sender_kind:"human",content_md:"最开始的目标是异地只读查看"});
    const body={mode:"room",room:"codex",access_mode:"read",include_cross_room_notes:true,
      plan_scope:"project",content_md:"[MyAI Plan] 整理整个项目"};
    for(const patch of [{access_mode:"write"},{include_cross_room_notes:false},{supplement_main_msg_ids:[earlier.id]}]){
      expect((await request("POST",path+"/messages",{...body,...patch})).status).toBe(422);
    }
    expect(store.listMessages("A","codex")).toHaveLength(0);
    b.enqueue(delta("draft"));
    const response=await request("POST",path+"/messages",body);
    expect(response.status).toBe(200);
    const id=response.data.runs[0].id;
    await vi.waitFor(()=>expect(store.getRun(id)?.status).toBe("completed"));
    expect(b.calls).toHaveLength(1);
    expect(response.data.messages).toEqual([]);
    expect(store.listMessages("A","codex")).toEqual([]);
    expect((await request("GET",path+"/runs/"+id+"/draft")).data).toMatchObject({status:"completed",content:"draft"});
    expect((await request("GET","/api/works/B/runs/"+id+"/draft")).status).not.toBe(200);
    expect(b.calls[0]?.prompt).toContain("异地只读查看");
    expect((await request("GET",path+"/runs/"+id+"/inputs")).data).toMatchObject({notes_room:"main",notes_ids:[earlier.id]});
  });

  it("returns the dispatch chain on a paged list and scopes prompt receipts to the work", async () => {
    a.enqueue(delta("@codex 接力"));
    b.enqueue(delta("完成"));
    const res = await request("POST",path+"/messages",{mode:"main",content_md:"@claude 查一下"});
    expect(res.status).toBe(200);
    const first = res.data.runs[0] as Run;
    await vi.waitFor(()=>expect(store.listRuns("A").filter(r=>r.status==="completed")).toHaveLength(2));
    const runs = (await request("GET",path+"/runs")).data.runs as Run[];
    const parent = runs.find(r=>r.id===first.id)!;
    const relay = runs.find(r=>r.id!==first.id)!;
    expect(parent.trace).toMatchObject({root:"msg:"+parent.trigger_msg_id,relation:"request",parent:null,
      input_count:1,notes_count:0,title:"@claude 查一下",reply_id:relay.trigger_msg_id});
    expect(parent.trace!.started).toBeGreaterThanOrEqual(parent.started_at);
    expect(parent.trace!.started).toBeLessThanOrEqual(parent.ended_at!);
    expect(relay.trace).toMatchObject({root:parent.trace!.root,parent:parent.id,relation:"relay",related:[]});
    expect((await request("GET",path+"/runs?limit=1")).data.runs[0].trace).toEqual(relay.trace);
    const inputs = "/runs/"+relay.id+"/inputs";
    expect(await request("GET",path+inputs)).toEqual({status:200,data:{
      room_ids:[parent.trigger_msg_id,relay.trigger_msg_id],notes_ids:[],notes_room:null,
    }});
    store.createWork({id:"B",title:"别的工作"});
    expect((await request("GET","/api/works/B"+inputs)).status).toBe(404);
    expect((await request("GET",path+"/runs/missing/inputs")).status).toBe(404);
  });

  it("previews without dispatch, rejects stale edits and commits the reviewed room only", async () => {
    const send = (content_md:string) => store.addMessage({work_id:"A",room:"main",sender_id:"human",sender_kind:"human",content_md});
    send("最初目标是手机上可以查看任务进度");
    const preview = () => request("POST", path + "/compact/preview", {room:"main"});
    const first = await preview();
    expect(first.status).toBe(200);
    expect(first.data.summary).toContain("手机上可以查看");
    expect(store.listMessages("A","main")).toHaveLength(1);
    send("保留最新决定");
    const confirm = (revision:string) => request("POST",path + "/compact",{room:"main",revision,summary:"确认后的交接"});
    expect((await confirm(first.data.revision)).status).toBe(409);
    const fresh = await preview();
    const result = await confirm(fresh.data.revision);
    expect(result.status).toBe(200);
    expect(result.data.compacted_count).toBe(2);
    expect(result.data.message.content_md).toContain("确认后的交接");
    expect(store.listMessages("A","main")).toHaveLength(3);
    expect([...a.calls,...b.calls]).toHaveLength(0);
  });

  it("separates handoff permission from checkpoint confirmation and rechecks the approved content", async () => {
    const send = (content_md:string) => store.addMessage({work_id:"A",room:"main",sender_id:"human",sender_kind:"human",content_md});
    const first = send("仅保留本地备份");
    const setup = async () => {
      const preview = await request("POST",path+"/compact/preview",{room:"main"});
      expect(preview.data).not.toHaveProperty("all");
      const scope = {agent_id:"codex",include_board:false,include_plan:false};
      const input = {room:"main",revision:preview.data.revision,...scope};
      const quote = await request("POST",path+"/compact/estimate",input);
      expect(quote).toMatchObject({status:200,data:{calls:1}});
      const smart = {...scope,digest:quote.data.digest};
      return {
        inspect:(part:number)=>request("POST",path+"/compact/material",{...input,...smart,part}),
        draft:(confirmed?:boolean)=>request("POST",path+"/compact/draft",{...input,...smart,confirmed}),
        commit:()=>request("POST",path+"/compact",{room:"main",revision:input.revision,smart,summary:"核对完毕"}),
      };
    };
    const old = await setup();
    expect(await old.inspect(1)).toMatchObject({status:200,data:{total:1,content:"[human #1] 仅保留本地备份"}});
    expect((await old.inspect(0)).status).toBe(400);
    expect((await old.inspect(2)).status).toBe(409);
    expect((await old.draft()).status).toBe(400);
    expect((await old.draft(false)).status).toBe(400);
    expect(b.calls).toHaveLength(0);
    b.enqueue({kind:"text_delta",text:"[human #1] 仅在本地备份"});
    expect(await old.draft(true)).toMatchObject({status:200,data:{calls:1,human_sources:[first.id]}});
    expect(store.listMessages("A","main")).toHaveLength(1);
    send("还要支持撤销");
    expect((await old.inspect(1)).status).toBe(409);
    expect((await old.commit()).status).toBe(409);
    expect((await old.draft(true)).status).toBe(409);
    expect(b.calls).toHaveLength(1);
    const current = await setup();
    b.enqueue({kind:"text_delta",text:"新的总结"});
    expect((await current.draft(true)).status).toBe(200);
    expect(await current.commit()).toMatchObject({status:200,data:{compacted_count:2}});
    const messages = store.listMessages("A","main");
    expect(messages).toHaveLength(3);
    expect(messages.at(-1)?.content_md).toMatch(/AI 整理，用户确认 · codex[\s\S]*核对完毕$/);
    expect((await current.commit()).status).toBe(409);
    expect(a.calls).toHaveLength(0);
    expect(b.calls).toHaveLength(2);
  });

  it("returns passive health, orphan PIDs and configured capabilities; blocks file-dependent dispatch", async () => {
    vi.spyOn(a, "health").mockResolvedValue({ commandAvailable: true, filesReachable: false,
      sshConnected: true, orphanProcesses: [{ runId: "gone", pid: 31 }] } as Awaited<ReturnType<typeof a.health>>);
    const state = await request("GET", "/api/health");
    expect(state.data.agents[0]).toMatchObject({ ssh_connected: true, files_reachable: false, orphan_processes: [{ run_id: "gone", pid: 31 }] });
    expect((await request("GET", "/api/config/agents")).data.map((p: {label: string}) => p.label)).toEqual(["Claude", "Codex","DeepSeek","Kimi"]);
    expect(a.calls).toHaveLength(0);
    await request("PATCH", path, { changes: { root_path: "F:/project" } });
    for (const body of [{ mode: "room", room: "claude" }, { mode: "blind", targets: ["codex","claude"] }, { mode: "main" }]) {
      const result = await request("POST", path + "/messages", { ...body, content_md: "@codex @claude" });
      expect(result.status).toBe(409);
      expect(result.data.error).toMatch(/文件不通/);
    }
    expect((await request("POST", path + "/board/draft", { agent_id: "claude" })).status).toBe(409);
    expect(store.listMessages("A", "main")).toEqual([]);
    expect(b.calls).toHaveLength(0);
    await request("PATCH", path, { changes: { root_path: null } });
    expect((await request("POST", path + "/messages", { mode:"room", room:"claude", content_md:"讨论" })).status).toBe(200);
  });

  it("binds only loopback, validates requests, and supports work CRUD", async () => {
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    expect(() => createServer({ config: { ...config, server:{host:"0.0.0.0" as "127.0.0.1", port:0} },
      store, runner: new Runner(store, {}), drivers: {} })).toThrow(/127.0.0.1/);
    const created = await request("POST", "/api/works", { title:"B" });
    const target = "/api/works/" + created.data.id;
    expect((await request("GET", target)).data.title).toBe("B");
    expect((await request("GET", "/api/works")).data).toHaveLength(2);
    expect((await request("PATCH", target, { changes: { rigor_level: "L0" } })).data.rigor_level).toBe("L0");
    expect((await request("PATCH", target, { work_id:"A", changes:{ title:"bad" } })).status).toBe(400);
    expect((await request("GET", target + "/messages?room=all")).status).toBe(400);
    expect((await request("DELETE", target)).status).toBe(200);
    expect((await request("GET", target)).status).toBe(404);
  });

  it("dispatches distinct read-only blind runs with frozen versions and no main message", async () => {
    a.enqueue("wait_for_stop"); b.enqueue("wait_for_stop");
    const { data } = await request("POST", path + "/messages", { mode:"blind", targets:["claude","codex"], intent:"red_team", content_md:"独立判断" });
    expect(data.messages.map((m: Message) => [m.room, m.intent])).toEqual([["claude","red_team"],["codex","red_team"]]);
    expect(data.runs[0].blind_group_id).toBeTruthy();
    for (const run of data.runs as Run[]) expect(run).toMatchObject({ access_mode:"read", blind_group_id:data.runs[0].blind_group_id, board_version:0 });
    expect(a.calls[0].accessMode).toBe("read"); expect(b.calls[0].accessMode).toBe("read");
    expect((await request("GET", path + "/messages?room=main")).data).toEqual([]);
    expect((await request("DELETE", path)).status).toBe(409);
    for (const run of data.runs) expect((await request("POST", path + "/runs/" + run.id + "/stop")).status).toBe(200);
    await vi.waitFor(() => expect(data.runs.every((r: Run) => store.getRun(r.id)?.status === "stopped")).toBe(true));
  });

  it("withholds staged blind proposals from streamed text and board reads until the last run ends", async () => {
    const { client, events } = await connect();
    const proposal = { column_kind:"role_division", content:"仅在组结束后展示" };
    a.enqueue(delta("可见答复\n``"), delta("`myai-action\n" + JSON.stringify({blackboard_proposals:[proposal]}) + "\n```"));
    b.enqueue({ kind:"permission_denied", text:"工具被拒绝" }, "wait_for_stop");
    const {data} = await request("POST", path+"/messages",{mode:"blind",targets:["claude","codex"],content_md:"讨论"});
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({type:"run_notice",kind:"permission_denied"})));
    expect((await request("GET",path+"/board")).data).toEqual([]);
    const partial = events.flatMap(e => e.type === "text_delta" ? [e.text] : []).join("");
    expect(partial).toBe("可见答复\n");
    expect(events.some(e => e.type === "new_message" && e.message.content_md === "可见答复")).toBe(true);
    const stop = await request("POST",path+"/runs/"+data.runs[1].id+"/stop");
    expect(stop.data.status).toBe("stopped");
    expect((await request("GET",path+"/board")).data[0]).toMatchObject({status:"proposed",content:proposal.content});
    client.close();
  });

  it("U31 gates publication and manual quotes, exposes retry and makes publication idempotent", async () => {
    a.enqueue(delta("independent A")); b.enqueue("wait_for_stop");
    const { data } = await request("POST",path+"/messages",{mode:"blind",targets:["claude","codex"],content_md:"Q"});
    const [left, right] = data.runs as Run[];
    await vi.waitFor(() => expect(store.getRun(left.id)?.status).toBe("completed"));
    const publish = path + "/blind/" + left.blind_group_id + "/publish";
    const reply = store.listMessages("A","claude").at(-1)!;
    expect((await request("POST",publish)).status).toBe(409);
    expect((await request("POST",path+"/quote",{source_msg_ids:[reply.id],targets:["codex"]})).status).toBe(409);
    expect((await request("POST",path+"/reviews",{source_msg_id:reply.id,reviewer_agent_id:"codex"})).status).toBe(409);
    expect((await request("POST",path+"/runs/"+right.id+"/stop")).status).toBe(200);
    b.enqueue(delta("independent B"));
    const retry = await request("POST",path+"/runs/"+right.id+"/retry-blind");
    expect(retry.status).toBe(200);
    await vi.waitFor(() => expect(store.getRun(retry.data.id)?.status).toBe("completed"));
    expect((await request("POST",publish)).status).toBe(200);
    expect((await request("POST",publish)).status).toBe(200);
    expect((await request("GET",path+"/blind")).data[0]).toMatchObject({published:true,members:[
      {latest_run_id:left.id},{latest_run_id:retry.data.id},
    ]});
    const extra = await request("POST",path+"/runs/"+retry.data.id+"/retry-blind",{after_publication:true});
    expect(extra.data.blind_phase).toBe("supplement");
    const group = (await request("GET",path+"/runs")).data.runs as Run[];
    expect(group.find(r=>r.id===retry.data.id)?.trace).toMatchObject({
      relation:"retry",parent:right.id,root:"blind:"+left.blind_group_id,title:"",
    });
    expect(group.find(r=>r.id===extra.data.id)?.trace).toMatchObject({
      relation:"supplement",parent:retry.data.id,root:"blind:"+left.blind_group_id,
    });
  });

  it("quotes multiple originals atomically, counts Unicode characters and runs targets in order", async () => {
    const original = (room: "claude" | "codex", content_md: string) => store.addMessage({ work_id:"A", room, sender_kind:"agent", sender_id:room, content_md });
    const long = original("claude", "😀".repeat(6000) + "尾");
    const short = original("codex", "原文\n@claude 不应重复派发");
    const invalid = await request("POST", path + "/quote", { source_msg_ids:[short.id, 9999], targets:["claude"] });
    expect(invalid.status).toBe(404); expect(store.listMessages("A","main")).toEqual([]);
    b.enqueue(delta("第一位发言")); a.enqueue(delta("第二位发言"));
    const { data } = await request("POST", path + "/quote", { source_msg_ids:[long.id,short.id], targets:["codex","claude"] });
    expect(data.messages[0]).toMatchObject({ room:"main", intent:"quote", quoted_msg_id:long.id,
      content_md: "> [来自 Claude 单间 · 全局 #" + long.id + "]\n" + "😀".repeat(6000) + "\n（已截断，原文 6001 字）" });
    expect(data.messages[1].content_md).toBe("> [来自 Codex 单间 · 全局 #" + short.id + "]\n" + short.content_md);
    expect(data.runs.map((r: Run) => r.agent_id)).toEqual(["codex","claude"]);
    await vi.waitFor(() => expect(a.calls).toHaveLength(1));
    expect(a.calls[0].prompt).toContain("第一位发言"); expect(b.calls).toHaveLength(1);
  });

  it("labels the global source ID in English quotes", async () => {
    const prefs = await request("GET", "/api/config/settings");
    expect((await request("PUT", "/api/config/settings", { ...prefs.data, uiLanguage: "en" })).status).toBe(200);
    const source = store.addMessage({ work_id: "A", room: "codex", sender_kind: "agent", sender_id: "codex", content_md: "original" });
    a.enqueue(delta("ok"));
    const result = await request("POST", path + "/quote", { source_msg_ids: [source.id], targets: ["claude"] });
    expect(result.data.messages[0]).toMatchObject({ quoted_msg_id: source.id,
      content_md: "> [From Codex room · Audit #" + source.id + "]\noriginal" });
  });

  it("returns merged receipts for queued roundtable messages through the normal send API",async()=>{
    const send=async(text:string)=>(await request("POST",path+"/messages",{mode:"main",content_md:"@codex "+text})).data.runs[0].id as string;
    b.enqueue("wait_for_stop");
    const blocker=await send("working");
    await vi.waitFor(()=>expect(b.activeTurns).toBe(1));
    b.enqueue(delta("All four requests answered"));
    const ids:string[]=[];
    for (let i=1;i<=4;i++) ids.push(await send("request-"+i));
    expect((await request("POST",path+"/runs/"+blocker+"/stop")).status).toBe(200);
    await vi.waitFor(async()=>{
      const {data}=await request("GET",path+"/runs");
      expect(ids.map(id=>data.runs.find((r:Run)=>r.id===id)?.status)).toEqual(["completed","merged","merged","merged"]);
    });
    expect(b.calls).toHaveLength(2);
    expect(b.calls[1]?.prompt.match(/request-\d/g)).toEqual(["request-1","request-2","request-3","request-4"]);
  });

  it("exposes steering only for eligible live turns and sends receipts over HTTP and WebSocket", async () => {
    const { client, events } = await connect();
    const steer = vi.fn(async () => {});
    Object.assign(b, { canSteer: () => true, steerTurn: steer });
    b.enqueue("wait_for_stop");
    const start = await request("POST", path + "/messages", { mode: "main", content_md: "@codex begin" });
    const id = start.data.runs[0].id;
    const endpoint = path + "/runs/" + id;
    const body = { room: "main", request_id: "test-steer", content_md: "keep all" };
    await vi.waitFor(async () => expect((await request("GET", path + "/runs")).data.runs[0].steerable).toBe(true));
    expect((await request("POST", endpoint + "/steer", { ...body, access_mode: "write" })).status).toBeGreaterThanOrEqual(400);
    expect((await request("POST", endpoint + "/steer", { ...body, room: "codex" })).status).toBe(409);
    const delivered = await request("POST", endpoint + "/steer", body);
    expect(delivered.status).toBe(200);
    expect(delivered.data.steering).toEqual({ status: "accepted", run_id: id, agent_id: "codex" });
    expect(await request("POST", endpoint + "/steer", body)).toEqual(delivered);
    expect(steer).toHaveBeenCalledExactlyOnceWith(id, body.content_md);
    await vi.waitFor(() => expect(events).toContainEqual({ type: "message_updated", message: delivered.data }));
    expect(events).toContainEqual({ type: "new_message", message: { ...delivered.data, steering: { ...delivered.data.steering, status: "pending" } } });
    expect(b.calls).toHaveLength(1);
    await request("POST", endpoint + "/stop");
    expect((await request("POST", endpoint + "/steer", { ...body, request_id: "after" })).status).toBe(409);
    expect((await request("GET", path + "/runs")).data.runs[0].steerable).toBeUndefined();
    client.close();
  });

  it("rehydrates only a work's public live output and drops it at the end of a turn", async()=>{
    store.createWork({id:"B",title:"Other"});
    b.enqueue({kind:"text_delta",text:"检查进度",phase:"commentary"},{kind:"message_break",phase:"commentary"},
      {kind:"reasoning",text:"private-reasoning"},{kind:"tool_call",text:"Read"},
      delta("可见回答"+String.fromCharCode(96).repeat(3)+"myai-action\nsecret-action"),"wait_for_stop");
    const start=await request("POST",path+"/messages",{mode:"room",room:"codex",content_md:"begin"});
    const id=start.data.runs[0].id;
    const snapshot=async()=> (await request("GET",path+"/runs")).data.runs[0].live_display;
    await vi.waitFor(async()=>expect(await snapshot()).toMatchObject({text:"可见回答",progress:["检查进度"]}));
    const frame=await snapshot();
    expect(frame.at).toBeGreaterThan(0);
    expect(frame.seq).toBeGreaterThan(1);
    expect(frame.activities.length).toBeGreaterThan(0);
    expect(JSON.stringify(frame)).not.toMatch(/private-reasoning|secret-action/);
    expect((await request("GET","/api/works/B/runs")).data.runs).toEqual([]);
    await request("POST",path+"/runs/"+id+"/stop");
    await vi.waitFor(async()=>expect(await snapshot()).toBeUndefined());
  });

  it("streams while the run is active and catches up after reconnect using an exclusive cursor", async () => {
    const { client, events } = await connect();
    a.enqueue(delta("片段"), "wait_for_stop");
    const { data } = await request("POST", path + "/messages", { mode:"main", content_md:"@claude 发言" });
    const id = data.runs[0].id;
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type:"text_delta",run_id:id,text:"片段" })));
    expect(events.filter(e => e.type === "run_status").map(e => e.status)).toEqual(["queued","starting","running"]);
    expect(events).toContainEqual({ type:"new_message",message:data.messages[0] });
    const disconnected = once(client, "close"); client.close(); await disconnected;
    await request("POST", path + "/runs/" + id + "/stop");
    const silent = await request("POST", path + "/messages", { mode:"main", content_md:"无需点名" });
    expect(silent.data.runs).toEqual([]);
    const reconnected = await connect();
    const catchup = await request("GET", path + "/messages?room=main&since_msg_id=" + data.messages[0].id);
    expect(catchup.data).toEqual(silent.data.messages);
    reconnected.client.close();
  });

  it("accepts a stop during startup and rejects cross-work control", async () => {
    store.createWork({ id:"B", title:"另一个工作" });
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const runTurn = a.runTurn.bind(a);
    vi.spyOn(a, "runTurn").mockImplementation(async function* (input) { await gate; yield* runTurn(input); });
    a.enqueue("wait_for_stop");
    const { data } = await request("POST", path + "/messages", { mode:"room", room:"claude", content_md:"等待启动" });
    const suffix = "/runs/" + data.runs[0].id + "/stop";
    let early!: Promise<Awaited<ReturnType<typeof request>>>;
    const stopSpy = vi.spyOn(a, "stopTurn");
    try {
      expect((await request("POST", "/api/works/B" + suffix)).status).toBe(404);
      await vi.waitFor(() => expect(dbStatus()).toBe("starting"));
      early = request("POST", path + suffix);
      await vi.waitFor(() => expect(stopSpy).toHaveBeenCalledWith(data.runs[0].id));
    } finally { release(); }
    const res = await early;
    expect(res.status).toBe(200);
    expect(dbStatus()).toBe("stopped");
    function dbStatus() { return store.getRun(data.runs[0].id)?.status; }
  });

  it("keeps the Early Stop gate for drivers that only stop when ready", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const runTurn = a.runTurn.bind(a);
    vi.spyOn(a, "runTurn").mockImplementation(async function* (input) { await gate; yield* runTurn(input); });
    Object.assign(a, { stopsOnlyWhenReady: true, isTurnReady: () => false });
    a.enqueue("wait_for_stop");
    const { data } = await request("POST", path + "/messages", { mode:"room", room:"claude", content_md:"等待启动" });
    const suffix = "/runs/" + data.runs[0].id + "/stop";
    try {
      await vi.waitFor(() => expect(store.getRun(data.runs[0].id)?.status).toBe("starting"));
      const early = await request("POST", path + suffix);
      expect(early.status).toBe(409); expect(early.data.error).toContain("就绪");
    } finally {
      Object.assign(a, { stopsOnlyWhenReady: false, isTurnReady: undefined });
      release();
    }
    expect((await request("POST", path + suffix)).status).toBe(200);
  });

  it("allows one choice to commit and trigger, even with concurrent clicks", async () => {
    const card = store.addMessage({ work_id:"A", room:"codex", sender_kind:"agent", sender_id:"codex",
      choices_json:'[{"id":"yes","label":"采用"}]', content_md:"请选择" });
    const target = path + "/messages/" + card.id + "/choose";
    expect((await request("POST", target, {choice_id:"invalid"})).status).toBe(422);
    const clicks = await Promise.all([request("POST",target,{choice_id:"yes"}), request("POST",target,{choice_id:"yes"})]);
    expect(clicks.map(r => r.status).sort()).toEqual([200,409]);
    expect(store.getMessage("A", card.id).chosen_choice_id).toBe("yes");
    expect(b.calls).toHaveLength(1); expect(b.calls[0].prompt).toContain("采用");
  });

  it("drafts only with the selected agent, reviews proposals and edits the active board", async () => {
    const proposals = ["目标", "分工", "经验"].map(content => ({ column_kind:"goal_redline", content }));
    b.enqueue(delta("请确认\n```myai-action\n" + JSON.stringify({blackboard_proposals:proposals}) + "\n```"));
    const draft = await request("POST",path+"/board/draft",{agent_id:"codex"});
    await vi.waitFor(() => expect(store.getRun(draft.data.id)?.status).toBe("completed"));
    const {data: items} = await request("GET", path+"/board");
    expect(items).toHaveLength(3); expect(items.every((i: {status:string}) => i.status === "proposed")).toBe(true);
    expect(a.calls).toHaveLength(0); expect(b.calls).toHaveLength(1);
    expect((await request("POST",path+"/board/"+items[0].id+"/review",{decision:"confirm"})).data.status).toBe("active");
    expect((await request("POST",path+"/board/"+items[1].id+"/review",{decision:"reject"})).data.status).toBe("archived");
    const human = await request("POST",path+"/board",{column_kind:"role_division",content:"新规则"});
    const target = path+"/board/"+human.data.id;
    expect((await request("PATCH",target,{changes:{content:"修改"}})).data.content).toBe("修改");
    expect((await request("DELETE",target)).status).toBe(200);
  });

  it("returns all live runs, accurate total, and paginates finished runs beyond 500", async () => {
    const liveRun = store.createRun({ work_id: "A", room: "claude", agent_id: "claude", envelope_snapshot: "" });
    const finishedIds: string[] = [];
    for (let i = 0; i < 505; i++) {
      const done = store.createRun({ work_id: "A", room: "codex", agent_id: "codex", envelope_snapshot: "" });
      store.updateRunStatus(done.id, "completed");
      finishedIds.push(done.id);
    }
    const page1 = await request("GET", path + "/runs");
    expect(page1.status).toBe(200);
    expect(page1.data.total).toBe(506);
    expect(page1.data.has_more).toBe(true);
    expect(page1.data.runs.some((r: Run) => r.id === liveRun.id)).toBe(true);
    expect(page1.data.runs).toHaveLength(501);

    // Load older finished runs beyond the initial 500-item window.
    const page2 = await request("GET", path + "/runs?limit=200&offset=500");
    expect(page2.status).toBe(200);
    expect(page2.data.total).toBe(506);
    expect(page2.data.has_more).toBe(false);
    expect(page2.data.runs).toHaveLength(5);

    const combinedIds = new Set([
      ...page1.data.runs.map((r: Run) => r.id),
      ...page2.data.runs.map((r: Run) => r.id),
    ]);
    expect(combinedIds.size).toBe(506);
    expect(combinedIds.has(liveRun.id)).toBe(true);
    expect(combinedIds.has(finishedIds[0]!)).toBe(true);
  });

  it("serves static files inside staticDir and blocks symlink escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "myai-static-"));
    const outside = await mkdtemp(join(tmpdir(), "myai-outside-"));
    try {
      await writeFile(join(root, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");
      await writeFile(join(outside, "secret.txt"), "SECRET", "utf8");
      symlinkSync(outside, join(root, "linked-directory"), process.platform === "win32" ? "junction" : "dir");
      const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
      delete config.agents.gemini;
      config.server.port = 0;
      const staticStore = new Store(":memory:");
      const staticRunner = new Runner(staticStore, {
        claude: { adapter: a, label: "Claude", scratchDir: "F:/scratch" },
        codex: { adapter: b, label: "Codex", scratchDir: "F:/scratch" },
      });
      const staticSvc = createServer({ config, store: staticStore, runner: staticRunner, drivers: { claude: a, codex: b }, staticDir: root });
      const addr = await staticSvc.listen();
      const base = "http://" + addr.address + ":" + addr.port;
      try {
        const home = await fetch(base + "/");
        expect(home.status).toBe(200);
        expect(await home.text()).toContain("OK");
        const trav = await fetch(base + "/..%2Fsecret.txt");
        expect(trav.status).toBe(403);
        const linked = await fetch(base + "/linked-directory/secret.txt");
        expect(linked.status).toBe(403);
      } finally {
        await staticSvc.close();
        staticStore.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

it("gates room, blind, quote and board drafts on work membership before dispatch", async () => {
  store.updateWork("A", { members: ["codex"] });
  for (const [suffix, body] of [
    ["/messages", { mode: "room", room: "claude", content_md: "?" }],
    ["/messages", { mode: "blind", targets: ["codex","claude"], content_md: "?" }],
    ["/quote", { targets: ["claude"], source_msg_ids: [1] }],
    ["/board/draft", { agent_id: "claude" }],
  ]) {
    expect(await request("POST", path + suffix, body)).toEqual({ status: 422, data: { error: "该 AI 未加入当前工作" } });
  }
  expect(store.listRuns("A")).toEqual([]);
});

it("prefers live Codex sign-out over a previous successful run and rechecks login", async () => {
  const run = store.createRun({work_id:"A",room:"main",agent_id:"codex",envelope_snapshot:""});
  store.updateRunStatus(run.id,"completed");
  let status = "logged_out";
  Object.assign(b, { loginStatus: async () => status });
  const auth = async () => (await request("GET","/api/health")).data.agents[1].auth_status;
  expect(await auth()).toBe("logged_out");
  status = "unknown";
  expect(await auth()).toBe("unknown");
  status = "ok";
  expect(await auth()).toBe("ok");
});

it("reports scoped usage and recovers authentication after success", async () => {
  const fields = {work_id:"A",room:"main",agent_id:"codex",envelope_snapshot:""};
  const failed = store.createRun(fields);
  store.updateRunStatus(failed.id,"failed",{error_text:"OAuth session expired"});
  const auth = async () => (await request("GET","/api/health")).data.agents[1].auth_status;
  expect(await auth()).toBe("expired");
  b.enqueue({kind:"usage",usage:{input_tokens:32,cached_input_tokens:12}},delta("ok"));
  await request("POST",path+"/messages",{mode:"room",room:"codex",content_md:"?"});
  await vi.waitFor(async () => expect(await auth()).toBe("ok"));
  store.createWork({id:"B",title:"B"});
  store.createRun({...fields,work_id:"B"});
  const summary = (await request("GET","/api/usage/summary?work_id=A")).data;
  expect(summary.work).toEqual([{agent_id:"codex",runs:2,usage:{input_tokens:32,cached_input_tokens:12}}]);
  expect(summary.global[0].runs).toBe(3);
});

it.each([["PUT",""],["GET","/models"],["GET","/secret"],["PUT","/secret"],["DELETE","/secret"],["POST","/launch-login"]])(
  "rejects forged Host and cross-site Origin on %s agent%s",async (method,suffix) => {
    for (const headers of [{Host:"evil.com:8300"},{Origin:"https://evil.example"}]) {
      const status = await new Promise((resolve,reject) => {
        httpRequest(url+"/api/config/agents/deepseek"+suffix,{method,headers},res => {
          res.resume(); resolve(res.statusCode);
        }).on("error",reject).end();
      });
      expect(status).toBe(403);
    }
  });
it("masks credentials, invalidates changed origins and limits settings updates",async () => {
  const agent = "/api/config/agents/deepseek";
  const transport = testConfig.agents.deepseek.transport;
  if (transport.kind !== "api") throw new Error("unexpected transport");
  for (const patch of [{command:"bad"},{baseUrl:"https://example.org"},{transport:{kind:"api",baseUrl:"https://example.org"}}])
    expect((await request("PUT",agent,patch)).status).toBe(400);
  expect((await request("PUT",agent,{enabled:true,defaultModel:"selected"})).data.default_model).toBe("selected");
  for (const [apiKey,hint] of [["short","••••"],["test-key-1234","••••1234"]]) {
    const result = await request("PUT",agent+"/secret",{apiKey});
    expect(result.data).toMatchObject({configured:true,masked_hint:hint,source:"secret"});
    expect(JSON.stringify(result.data)).not.toContain(apiKey);
  }
  transport.baseUrl = "https://example.org";
  expect((await request("GET",agent+"/secret")).data.configured).toBe(false);
  expect((await request("GET","/api/health")).data.agents.find((a:{agent_id:string})=>a.agent_id==="deepseek").auth_status).toBe("missing_key");
  expect((await request("DELETE",agent+"/secret")).status).toBe(200);
});
it("rejects API-only writes and downgrades only the API member of a broadcast",async () => {
  await request("PUT","/api/config/agents/deepseek",{enabled:true});
  store.updateWork("A",{members:["deepseek","codex"]});
  for (const body of [{mode:"room",room:"deepseek"},{mode:"main"}])
    expect((await request("POST",path+"/messages",{...body,access_mode:"write",content_md:"@deepseek"})).status).toBe(422);
  const result = await request("POST",path+"/messages",{mode:"main",access_mode:"write",content_md:"@all"});
  expect(result.data.runs.map((r:Run)=>[r.agent_id,r.access_mode])).toEqual([["deepseek","read"],["codex","write"]]);
});

it("downgrades an agent's single API relay within a human write turn",async () => {
  await request("PUT","/api/config/agents/deepseek",{enabled:true});
  store.updateWork("A",{members:["codex","deepseek"]});
  b.enqueue(delta("@deepseek 请复核"));
  const result = await request("POST",path+"/messages",{mode:"main",access_mode:"write",effort_level:"medium",content_md:"@codex"});
  expect(result.status).toBe(200);
  await vi.waitFor(()=>expect(store.listRuns("A")).toContainEqual(expect.objectContaining({
    agent_id:"deepseek",status:"completed",access_mode:"read",effort_level:null,
  })));
});

it.each([["GET","/api/system/onboarding"],["GET","/api/skills"],["POST","/api/skills"],["PUT","/api/skills/test"],["DELETE","/api/skills/test"],["GET",path+"/files"],["POST",path+"/fork"],["GET",path+"/snapshots"],["GET",path+"/snapshots/r/diff"],["POST",path+"/snapshots/r/restore"],["GET",path+"/ledger"],["POST","/api/config/agents"],["DELETE","/api/config/agents/codex"],["GET","/api/config/agents/codex/persona"],["PUT","/api/config/agents/codex/persona"],
  ["GET","/api/config/agents/codex/memories"],["POST","/api/config/agents/codex/memories"],["DELETE","/api/config/agents/codex/memories/m"],
  ["GET","/api/config/settings"],["PUT","/api/config/settings"],["POST","/api/config/agents/codex/models/sync"]])(
  "guards %s %s against forged Host and cross-site Origin",async (method,route) => {
    for (const headers of [{Host:"evil.example"},{Origin:"https://evil.example"}]) {
      const status = await new Promise((resolve,reject) => {
        httpRequest(url+route,{method,headers},res=>{res.resume();resolve(res.statusCode);}).on("error",reject).end();
      });
      expect(status).toBe(403);
    }
  });
it("merges preference patches and applies defaults only to new works",async () => {
  const route = "/api/config/settings";
  expect((await request("GET",route)).data.maxRelayHops).toBe(3);
  await request("PUT",route,{defaultRootPath:"F:/work",defaultRigorLevel:"L0",chatMaxResponders:1});
  expect((await request("PUT",route,{maxRelayHops:5})).data.chatMaxResponders).toBe(1);
  expect((await request("PUT",route,{maxRelayHops:51})).status).toBe(400);
  expect((await request("POST","/api/works",{title:"X",root_path:null})).data).toMatchObject({root_path:null,rigor_level:"L0"});
  expect((await request("POST","/api/works",{title:"Y"})).data.root_path).toBe("F:/work");
  expect(store.getWork("A")?.root_path).toBeNull();
});

it("reports only unambiguous aliases and preserves the last three names across settings reloads", async () => {
  const { AgentSettings } = await import("../src/settings.ts");
  const route = "/api/config/agents/";
  for (const label of ["旧一","旧二","旧三","旧四","龙妹"]) {
    const result = await request("PUT",route+"codex",{label});
    expect(result.status).toBe(200);
    expect(result.data.mention_aliases).toContain(label);
  }
  const reloaded = new AgentSettings(testConfig);
  reloaded.applySaved();
  expect(reloaded.previousNames("codex")).toEqual(["旧四","旧三","旧二"]);
  expect((await request("PUT",route+"claude",{label:"旧四"})).data.mention_aliases).toEqual([]);
  const list = (await request("GET","/api/agents")).data;
  expect(list.find((a:{agent_id:string}) => a.agent_id === "codex").mention_aliases).toEqual(["龙妹","旧三","旧二"]);
  reloaded.clearOverrides("codex");
  expect(new AgentSettings(testConfig).previousNames("codex")).toEqual([]);
});

it("persists editable model lists and effort, rejects commands and unsupported effort",async () => {
  const route = "/api/config/agents/codex";
  const models = [{id:"custom",label:"Custom"}];
  const prevCodexHome = process.env.MYAI_CODEX_HOME;
  process.env.MYAI_CODEX_HOME = join(testConfig.dataDir, "missing-codex-home");
  try {
    const invented = [{...models[0], efforts:["future-v2"]}];
    expect((await request("PUT",route,{models:invented, defaultModel:"custom", defaultEffort:"future-v2"})).status).toBe(422);
    expect((await request("PUT",route,{models,defaultEffort:"high"})).data.default_effort).toBe("high");
    expect((await request("GET",route+"/models")).data).toEqual(models);
    expect((await request("POST",route+"/models/sync")).data).toContainEqual(models[0]);
    expect((await request("PUT",route,{models,transport:{kind:"local"}})).status).toBe(400);
    expect((await request("PUT","/api/config/agents/deepseek",{defaultEffort:"high"})).status).toBe(422);
  } finally {
    if (prevCodexHome === undefined) delete process.env.MYAI_CODEX_HOME;
    else process.env.MYAI_CODEX_HOME = prevCodexHome;
  }
});

it("merges persona patches and scopes manual memory management to the engine",async () => {
  const base = "/api/config/agents/codex";
  expect((await request("GET",base+"/persona")).data.enabled).toBe(false);
  await request("PUT",base+"/persona",{persona:" 编辑 ",enabled:true});
  expect((await request("PUT",base+"/persona",{chattiness:"quiet"})).data).toEqual({enabled:true,persona:"编辑",chattiness:"quiet"});
  expect((await request("POST",base+"/memories",{content:"字".repeat(201)})).status).toBe(400);
  const memo = (await request("POST",base+"/memories",{content:"😀".repeat(200)})).data;
  expect((await request("DELETE","/api/config/agents/claude/memories/"+memo.id)).status).toBe(404);
  expect((await request("GET",base+"/memories")).data).toEqual([memo]);
  expect((await request("DELETE",base+"/memories/"+memo.id)).data).toBe(null);
});

it("hot-registers an API engine, binds its secret, and retains history after guarded deletion",async () => {
  const base = "/api/config/agents";
  const key = "test-only-value-1234";
  const input = {agent_id:"custom-ai",label:"Custom",driver:"openai-api",baseUrl:"https://example.com/v1",apiKey:key};
  const created = await request("POST",base,input);
  expect(created.data).toMatchObject({agent_id:input.agent_id,is_custom:true,auth:{configured:true,masked_hint:"••••1234"}});
  expect(await readFile(join(testConfig.dataDir,"custom-agents.json"),"utf8")).not.toContain(key);
  const secrets = async () => JSON.parse(await readFile(join(testConfig.dataDir,"secrets.json"),"utf8")).agents;
  const saved = (await secrets())[input.agent_id];
  expect(saved.baseUrlOrigin).toBe("https://example.com");
  if (process.platform === "win32") {
    expect(created.data.auth).toMatchObject({storage:"dpapi",can_protect:true});
    expect(!!saved.dpapiV1 && !("apiKey" in saved) && !JSON.stringify(saved).includes(key)).toBe(true);
  } else {
    expect(created.data.auth).toMatchObject({storage:"plain",can_protect:false});
    expect(saved.apiKey === key).toBe(true);
  }
  expect((await request("POST",base,input)).status).toBe(409);
  expect((await request("DELETE",base+"/codex")).status).toBe(200);
  const route = base+"/"+input.agent_id;
  for (const changes of [{baseUrl:"https://other.org"},{transport:{kind:"api"}},{command:"C:/test.exe"}])
    expect((await request("PUT",route,changes)).status).toBe(400);
  expect((await request("GET","/api/health")).data.agents).toContainEqual(expect.objectContaining({agent_id:input.agent_id}));
  store.updateWork("A",{members:[input.agent_id]});
  const run = store.createRun({work_id:"A",agent_id:input.agent_id,room:"main",envelope_snapshot:""});
  for (const status of ["queued","starting","running"] as const) {
    store.updateRunStatus(run.id,status);
    expect((await request("DELETE",route)).status).toBe(409);
  }
  store.updateRunStatus(run.id,"completed");
  store.addMessage({work_id:"A",room:"main",sender_id:input.agent_id,sender_kind:"agent",content_md:"archived"});
  expect((await request("DELETE",route)).status).toBe(200);
  expect((await secrets())[input.agent_id]).toBeUndefined();
  expect((await request("GET","/api/health")).data.agents).not.toContainEqual(expect.objectContaining({agent_id:input.agent_id}));
  expect(store.listMessages("A","main")[0].content_md).toBe("archived");
});
it.each(["claude","codex","gemini"])("hot-registers a local %s adapter",async driver => {
  const base="/api/config/agents", input={driver,label:"CLI",agent_id:"my-cli"};
  for (const command of ["bare.exe","C:/run.cmd",{node:"C:/unsafe&entry.js"}])
    expect((await request("POST",base,{...input,command})).status).toBe(400);
  expect((await request("POST",base,{...input,command:{node:"C:/entry.js"}})).data)
    .toMatchObject({is_custom:true,driver,capabilities:{authKind:"local_cli"}});
});
it("rejects credential-bearing URLs, remote HTTP and secrets in query parameters",async () => {
  const base="/api/config/agents", input={driver:"openai-api",label:"API",agent_id:"my-api"};
  for (const baseUrl of ["http://example.org","https://u:p@example.org","http://localhost.evil.example"])
    expect((await request("POST",base,{...input,baseUrl})).status).toBe(400);
  for (const path of [base,"/api/config/%61gents"])
    expect((await request("POST",path+"?apiKey=test",{...input,baseUrl:"https://example.org"})).status).toBe(400);
});

it("handles an engine ID that is also an inherited object property",async () => {
  const path = "/api/config/agents";
  expect((await request("POST",path,{agent_id:"constructor",driver:"openai-api",label:"Test",baseUrl:"https://example.org"})).status).toBe(200);
  expect((await request("GET",path+"/constructor/persona")).data.enabled).toBe(false);
  expect((await request("PUT",path+"/constructor/persona",{enabled:true})).data.enabled).toBe(true);
  expect((await request("GET",path+"/constructor/persona")).data.enabled).toBe(true);
});

it("exports complete history beyond the runs list limit and renders Markdown", async () => {
  for (let i=0; i<51; i++) {
    const run = store.createRun({work_id:"A",room:"main",agent_id:"claude",envelope_snapshot:""});
    store.updateRunStatus(run.id,"completed");
  }
  const item = store.createBoardItem({work_id:"A",source_sender_id:"human",column_kind:"goal_redline",content:"第一版"});
  store.updateBoardItem("A",item.id,{content:"第二版"});
  const source = store.addMessage({work_id:"A",room:"claude",sender_kind:"human",sender_id:"human",content_md:"原文"});
  for (const intent of ["quote","handoff","decision"] as const)
    store.addMessage({work_id:"A",room:"main",sender_kind:"human",sender_id:"human",content_md:intent,intent,quoted_msg_id:source.id});
  const {timeline} = (await request("GET",path+"/ledger")).data;
  expect(timeline).toHaveLength(56);
  expect(timeline.filter((e:{type:string}) => e.type === "board")[0].revision.content).toBe("第一版");
  expect(timeline.at(-1).message.quoted_msg_id).toBe(source.id);
  const md = await fetch(url+path+"/ledger?format=md",{headers:{"X-MyAI-Token":service.token}});
  expect(md.headers.get("content-type")).toContain("text/markdown");
  expect(await md.text()).toContain("requested_model");
});

it("serializes writes across work aliases and restores only the recorded working-tree delta", async () => {
  const root = join(testDir,"repo");
  await mkdir(root);
  const git = (...args:string[]) => execFileSync("git",["-c","core.autocrlf=false",...args],{cwd:root,encoding:"utf8"});
  git("init","-q");
  const file = (name:string, content:string) => writeFile(join(root,name),content);
  await file("tracked.txt","base"); await file("deleted.txt","original"); await file("unrelated.txt","base");
  git("add","."); git("-c","user.name=Test","-c","user.email=test@localhost","commit","-qm","base");
  await file("tracked.txt","staged"); git("add","tracked.txt");
  await file("tracked.txt","dirty before"); await file("prior.txt","untracked before");
  const staged = git("diff","--cached");
  const indexBefore = await readFile(join(root,".git","index"));
  store.updateWork("A",{root_path:root});
  const alias = join(testDir,"repository-alias");
  symlinkSync(root,alias,"junction");
  store.createWork({id:"B",title:"other",root_path:alias});
  const start = async (work:string, agent:string) => {
    const res = await request("POST","/api/works/"+work+"/messages",{mode:"room",room:agent,access_mode:"write",content_md:"edit"});
    expect(res.status).toBe(200);
    return res.data.runs[0].id as string;
  };
  a.enqueue("wait_for_stop"); b.enqueue("wait_for_stop");
  const id = await start("A","claude");
  await vi.waitFor(() => expect(store.getRun(id)?.status).toBe("running"),{timeout:10000});
  const second = await start("B","codex");
  expect(store.getRun(second)?.status).toBe("queued");
  await file("tracked.txt","after"); await rm(join(root,"deleted.txt")); await file("prior.txt","after");
  await file("[new] file.txt","大".repeat(50000));
  await request("POST",path+"/runs/"+id+"/stop");
  await vi.waitFor(() => expect(store.getRun(second)?.status).toBe("running"),{timeout:10000});
  const snapshots = (await request("GET",path+"/snapshots")).data;
  expect(snapshots).toHaveLength(1);
  expect(JSON.parse(snapshots[0].changed_files_json).sort()).toEqual(["[new] file.txt","deleted.txt","prior.txt","tracked.txt"]);
  expect(store.getRun(id)?.status).toBe("stopped");
  expect(snapshots[0].post_tree_ref).toBeTruthy();
  expect(snapshots[0].base_head).toBe(git("rev-parse","HEAD").trim());
  expect(snapshots[0].diff_summary).toContain("4 files changed");
  const api = path+"/snapshots/"+id;
  const preview = (await request("GET",api+"/diff")).data;
  expect(preview.truncated).toBe(true);
  expect(Buffer.byteLength(preview.diff)).toBeLessThanOrEqual(102400);
  expect((await request("POST",api+"/restore")).status).toBe(409);
  expect((await request("GET","/api/works/B/snapshots/"+id+"/diff")).status).toBe(404);
  await request("POST","/api/works/B/runs/"+second+"/stop");
  await file("unrelated.txt","later"); await file("tracked.txt","later edit");
  git("gc","--prune=now");
  expect(git("for-each-ref","--format=%(refname)","refs/myai/snapshots")).toContain("refs/myai/snapshots/");
  const conflict = await request("POST",api+"/restore");
  expect(conflict.status).toBe(409);
  expect(conflict.data.changed_files).toEqual(["tracked.txt"]);
  await file("tracked.txt","newer edit");
  const stale = await request("POST",api+"/restore",{force_state_hash:conflict.data.state_hash});
  expect(stale.status).toBe(409);
  const restored = await request("POST",api+"/restore",{force_state_hash:stale.data.state_hash});
  expect(restored.status,JSON.stringify(restored.data)).toBe(200);
  expect(git("show",restored.data.backup_ref+":tracked.txt")).toBe("newer edit");
  expect(await readFile(join(root,"tracked.txt"),"utf8")).toBe("dirty before");
  expect(await readFile(join(root,"prior.txt"),"utf8")).toBe("untracked before");
  expect(await readFile(join(root,"deleted.txt"),"utf8")).toBe("original");
  expect(await readFile(join(root,"unrelated.txt"),"utf8")).toBe("later");
  await expect(readFile(join(root,"[new] file.txt"))).rejects.toMatchObject({code:"ENOENT"});
  expect(await readFile(join(root,".git","index"))).toEqual(indexBefore);
  expect(git("diff","--cached")).toBe(staged);
  expect(git("stash","list")).toBe("");
  await file("tracked.txt","post-restore edit");
  const undoConflict = await request("POST",api+"/undo");
  expect(undoConflict.status).toBe(409);
  expect((await request("POST",api+"/undo",{force_state_hash:undoConflict.data.state_hash})).status).toBe(200);
  expect(await readFile(join(root,"tracked.txt"),"utf8")).toBe("newer edit");
  expect((await request("DELETE",path)).status).toBe(200);
  expect(git("for-each-ref","--format=%(refname)","refs/myai/snapshots")).not.toContain(id);
},30000);

it("reads legacy preferences and persists UI language across independent requests", async () => {
  const route = "/api/config/settings";
  await writeFile(join(testConfig.dataDir,"settings.json"),JSON.stringify({maxRelayHops:5}));
  expect((await request("GET",route)).data).toMatchObject({uiTheme:"light",uiLanguage:"zh-CN",maxRelayHops:5});
  expect((await request("PUT",route,{uiTheme:"dark",uiLanguage:"en"})).data.uiLanguage).toBe("en");
  expect(JSON.parse(await readFile(join(testConfig.dataDir,"settings.json"),"utf8"))).toMatchObject({uiTheme:"dark",uiLanguage:"en",maxRelayHops:5});
  await request("PUT",route,{maxRelayHops:4});
  expect((await request("GET",route)).data.uiLanguage).toBe("en");
  expect((await request("PUT",route,{uiLanguage:"fr"})).status).toBe(400);
  expect((await request("PUT",route,{uiLanguage:"zh-CN"})).data.uiLanguage).toBe("zh-CN");
});

it("forks only the selected room prefix and active board into an independent work", async () => {
  const inherited = { members: ["codex"], root_path: "F:/project", rigor_level: "L0", work_mode: "chat", language_mode: "en" } as const;
  store.updateWork("A", { ...inherited, members: [...inherited.members] });
  const key = { work_id: "A", agent_id: "codex", room: "codex" };
  store.saveSession(key, { provider_session_ref: "original-session" });
  const run = store.createRun({ ...key, envelope_snapshot: "original" });
  const original = { work_id: "A", room: "codex", sender_id: "codex", sender_kind: "agent" } as const;
  const first = store.addMessage({ ...original, content_md: "first" });
  store.addMessage({ ...original, room: "main", content_md: "private to main" });
  const end = store.addMessage({ ...original, content_md: "selected", intent: "decision", run_id: run.id,
    quoted_msg_id: first.id, mentions_json: '["codex"]', choices_json: '[{"id":"ok","label":"OK"}]', chosen_choice_id: "ok" });
  store.addMessage({ ...original, content_md: "later" });
  const fields = { work_id: "A", source_sender_id: "codex", column_kind: "goal_redline" } as const;
  const rule = store.createBoardItem({ ...fields, content: "active", evidence_msg_id: first.id });
  store.reviewProposal("A", rule.id, "confirm");
  store.createBoardItem({ ...fields, content: "pending" });
  const body = { room: "codex", upto_msg_id: end.id };
  expect((await request("POST", path + "/fork", { ...body, room: "main" })).status).toBe(404);
  expect((await request("POST", path + "/fork", { ...body, upto_msg_id: 99999 })).status).toBe(404);
  expect(store.listWorks()).toHaveLength(1);
  const result = await request("POST", path + "/fork", body);
  expect(result.status).toBe(200);
  const fork = result.data;
  expect(fork).toMatchObject({ ...inherited, title: "讨论 · 分叉", board_version: 1 });
  const copied = store.listMessages(fork.id, "codex");
  expect(copied.map(m => m.content_md)).toEqual(["first", "selected"]);
  const { run_audit, ...messageFields } = end;
  expect(copied[1]).toMatchObject({ ...messageFields, id: expect.any(Number), work_id: fork.id, quoted_msg_id: null,
    run_id: null });
  expect(copied[0].id).toBeGreaterThan(end.id);
  expect(store.listMessages(fork.id, "main")).toEqual([]);
  expect(store.listRuns(fork.id)).toEqual([]);
  expect(store.getSession({ ...key, work_id: fork.id })).toBeUndefined();
  expect(store.listBoardItems(fork.id)).toEqual([expect.objectContaining({ content: "active", status: "active",
    source_sender_id: "codex", evidence_msg_id: null })]);
  expect((await request("POST", "/api/works/" + fork.id + "/fork", body)).status).toBe(404);
  await request("PUT", "/api/config/settings", { uiLanguage: "en" });
  expect((await request("POST", path + "/fork", body)).data.title).toBe("讨论 · Fork");
  expect((await request("POST", path + "/fork", { ...body, title: "custom" })).data.title).toBe("custom");
});

it("renames an existing engine and applies participation overrides to discovery, health and dispatch", async () => {
  const agent = "/api/config/agents/codex";
  const old = store.addMessage({ work_id:"A", room:"codex", sender_kind:"agent", sender_id:"codex", content_md:"history" });
  store.updateWork("A", { work_mode:"chat", members:["codex","claude"] });
  const patch = await request("PUT",agent,{label:"Antigravity",allowAutoParticipate:false});
  expect(patch.data).toMatchObject({agent_id:"codex",label:"Antigravity",capabilities:{allowAutoParticipate:false}});
  expect((await request("GET","/api/config/agents")).data).toContainEqual(expect.objectContaining({agent_id:"codex",label:"Antigravity"}));
  expect((await request("GET","/api/health")).data.agents.find((row: {agent_id:string}) => row.agent_id === "codex").capabilities.allowAutoParticipate).toBe(false);
  a.enqueue(delta("ok"));
  await request("POST",path+"/messages",{mode:"main",content_md:"hello"});
  await vi.waitFor(() => expect(a.calls.length).toBe(1));
  expect(b.calls).toHaveLength(0);
  await request("PUT",agent,{allowAutoParticipate:true});
  b.enqueue(delta("ok"));
  await request("POST",path+"/messages",{mode:"main",content_md:"hello again"});
  await vi.waitFor(() => expect(b.calls.length).toBe(1));
  expect(store.getMessage("A",old.id).sender_id).toBe("codex");
});

it("lists only project files inside the bound directory, skipping build trees and directory links", async () => {
  expect((await request("GET", path + "/files")).data).toEqual([]);
  const root = join(testDir, "project");
  await mkdir(join(root, "src"), {recursive:true});
  await writeFile(join(root, "src", "app.ts"), "");
  for (const name of [".git","node_modules","dist","release",".next","__pycache__"]) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "hidden"), "");
  }
  symlinkSync(testDir, join(root, "outside"), "junction");
  store.updateWork("A", {root_path:root});
  expect((await request("GET", path + "/files")).data).toEqual(["src/app.ts"]);
});

it("caps file suggestions at 2000 entries", async () => {
  const root = join(testDir, "many-files");
  await mkdir(root);
  for (let i = 0; i < 2001; i++) await writeFile(join(root, String(i)), "");
  store.updateWork("A", { root_path: root });
  const result = await request("GET", path + "/files");
  expect(result.status).toBe(200);
  expect(result.data).toHaveLength(2000);
}, 60000);

it("persists skill activation, validates paths and reports local tool availability", async () => {
  const doc = {id:"notes",name:"Notes",description:"Write notes",content_md:"Keep notes"};
  expect((await request("POST","/api/skills",{...doc,id:"../outside"})).status).toBe(400);
  expect((await request("POST","/api/skills",doc)).data.enabled_global).toBe(false);
  expect((await request("PUT","/api/skills/notes",{enabled_agents:["codex"]})).status).toBe(200);
  expect((await request("GET","/api/skills")).data).toEqual([{...doc,enabled_global:false,enabled_agents:["codex"]}]);
  const skills = new Skills(testConfig.dataDir);
  expect(skills.prefix("codex")).toContain("Keep notes");
  expect(skills.prefix("claude")).toBe("");
  skills.enable({id:"notes",enabled_global:true});
  expect(skills.prefix("claude")).toContain("Keep notes");
  skills.save({...doc,content_md:"a".repeat(20000)});
  expect(skills.prefix("claude")).toHaveLength(12000);
  expect((await request("DELETE","/api/skills/notes")).status).toBe(200);
  expect((await request("GET","/api/skills")).data).toEqual([]);
  expect((await request("GET","/api/system/onboarding")).data.tools.map((t:{id:string}) => t.id)).toEqual(["claude","codex","agy","git","ssh"]);
});

it.each([false,true])("retains a write failure when snapshot finalization also fails=%s",async failSnapshot => {
  const root = join(testDir,"partial");
  await mkdir(root);
  execFileSync("git",["init","-q"],{cwd:root});
  store.updateWork("A",{root_path:root});
  vi.spyOn(a,"runTurn").mockImplementation(async function* () {
    yield delta("working");
    await writeFile(join(root,"partial.txt"),"partial change");
    throw new Error("CLI 无输出超时");
  });
  if (failSnapshot) vi.spyOn(store,"completeSnapshot").mockImplementation(() => { throw new Error("snapshot error"); });
  const response = await request("POST",path+"/messages",{mode:"room",room:"claude",access_mode:"write",content_md:"edit"});
  const id = response.data.runs[0].id;
  await vi.waitFor(() => expect(store.getRun(id)?.status).toBe("failed"),{timeout:10000});
  expect(store.getRun(id)?.error_text).toContain("CLI 无输出超时");
  if (failSnapshot) expect(store.listRunEvents(id)).toContainEqual(expect.objectContaining({event_kind:"warning",payload_json:expect.stringContaining("snapshot error")}));
  else {
    expect((await request("GET",path+"/snapshots/"+id+"/diff")).data.diff).toContain("+partial change");
    expect((await request("POST",path+"/snapshots/"+id+"/restore")).status).toBe(200);
    await expect(readFile(join(root,"partial.txt"))).rejects.toMatchObject({code:"ENOENT"});
  }
});

it("isolates daemon state at bind and dispatch while preserving historical reads",async () => {
  expect((await request("POST","/api/works",{title:"isolated",root_path:testConfig.dataDir})).status).toBe(422);
  expect((await request("PATCH",path,{changes:{root_path:testConfig.dataDir}})).status).toBe(422);
  const junction = join(testDir,"swap");
  await mkdir(junction);
  expect((await request("PATCH",path,{changes:{root_path:junction}})).status).toBe(200);
  await rm(junction,{recursive:true});
  symlinkSync(testConfig.dataDir,junction,"junction");
  expect((await request("POST",path+"/messages",{mode:"room",room:"claude",content_md:"hello"})).status).toBe(422);
  store.updateWork("A",{root_path:testConfig.dataDir});
  expect((await request("GET",path+"/messages?room=claude")).status).toBe(200);
  expect((await request("POST",path+"/messages",{mode:"room",room:"claude",content_md:"hello"})).status).toBe(422);
});

it("protects room notes behind desktop authentication and validates versions and source scope",async()=>{
  const notes=path+"/rooms/main/notes";
  const id="/493fdc52-140d-4c7a-825a-cfcb740eceba";
  const body={revision:0,source_msg_id:null,category:"goal",content:"发布前检查",reason:"本机授权"};
  expect((await fetch(url+notes)).status).toBe(401);
  expect((await request("PUT",notes+id,{...body,room:"codex"})).status).toBe(400);
  expect((await request("PUT",notes+id,body)).status).toBe(200);
  expect((await request("GET",notes)).data).toMatchObject([{revision:1,content:body.content,source_status:"manual"}]);
  expect((await request("GET",path+"/rooms/codex/notes")).data).toEqual([]);
  expect((await request("PUT",notes+id,body)).status).toBe(409);
  expect((await request("DELETE",notes+id,{revision:2})).status).toBe(409);
  expect((await request("DELETE",notes+id,{revision:1})).status).toBe(200);
  expect((await request("GET",notes)).data).toEqual([]);
});

it("allows roundtable usage only for a specific work and validated calendar periods",async()=>{
  expect((await request("GET","/api/usage/history?days=1")).status).toBe(400);
  expect((await request("GET","/api/usage/history?days=7&scope=roundtable")).status).toBe(400);
  const report=await request("GET","/api/usage/history?days=30&scope=roundtable&work_id=A");
  expect(report.status).toBe(200);
  expect(report.data.days).toHaveLength(30);
  expect(report.data.total).toMatchObject({runs:0,reported_runs:0});
});

it("keeps phone controls behind desktop auth and does not start a listener on inspection",async()=>{
  for(const route of ["/api/phone","/api/phone/invite","/api/phone/manage","/api/phone/stop"]){
    const response=await fetch(url+route,{method:route==="/api/phone"?"GET":"POST"});
    expect(response.status).toBe(401);
  }
  expect((await request("GET","/api/phone")).data).toMatchObject({origin:null,invite:null,devices:[]});
  expect((await request("POST","/api/phone/invite",{address:"0.0.0.0",port:8443,work_id:"A",roundtable:false,quota:false})).status).toBeGreaterThanOrEqual(400);
  expect((await request("GET","/api/phone")).data.origin).toBeNull();
});

it("requires a startup token and consumes the bootstrap code exactly once",async () => {
  const anonymous = await fetch(url+"/api/works");
  expect(anonymous.status).toBe(401);
  expect(anonymous.headers.get("X-Frame-Options")).toBe("DENY");
  expect(anonymous.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(anonymous.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  const exchange = () => fetch(url+"/api/auth/exchange",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:service.bootstrapCode})});
  const responses = await Promise.all([exchange(),exchange()]);
  expect(responses.map(r=>r.status).sort()).toEqual([200,401]);
  const {token} = await responses.find(r=>r.ok)!.json();
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect((await fetch(url+"/api/works",{headers:{Authorization:"Bearer "+token}})).status).toBe(200);
  const ws = new WebSocket(url.replace("http:","ws:")+"/ws");
  await expect(once(ws,"open")).rejects.toThrow(/401/);
});

it("reads skills with corrupt activation but refuses destructive changes",async () => {
  const skills = new Skills(testConfig.dataDir);
  skills.save({id:"sample",name:"Sample",description:"",content_md:"text"});
  const path = join(testConfig.dataDir,"skills-config.json");
  await writeFile(path,"broken");
  const warn = vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    expect(skills.list()[0].enabled_global).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(()=>skills.enable({id:"sample",enabled_global:true})).toThrow();
    expect(()=>skills.remove("sample")).toThrow();
    expect(await readFile(path,"utf8")).toBe("broken");
    expect(skills.list()).toHaveLength(1);
  } finally { warn.mockRestore(); }
});

function seedSnapshot(root:string,created_at:number,post:string|null) {
  const run = store.createRun({work_id:"A",room:"claude",agent_id:"claude",envelope_snapshot:""});
  store.updateRunStatus(run.id,"completed");
  store.startSnapshot({work_id:"A",run_id:run.id,root_path:root,created_at,base_head:post,pre_tree_ref:post ?? "pre",
    post_tree_ref:post,changed_files_json:'["a.ts"]',diff_summary:"1 file changed",backup_ref:null});
  return run.id;
}

it("retains historical delivery summaries when the 31st snapshot releases Git refs",async () => {
  const root = join(testDir,"retention");
  await mkdir(root);
  const git = (...args:string[])=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
  git("init","-q"); git("-c","user.name=Test","-c","user.email=test@localhost","commit","--allow-empty","-qm","initial");
  const ref = git("rev-parse","HEAD");
  store.updateWork("A",{root_path:root});
  const first = seedSnapshot(root,1,ref);
  const msg = store.addMessage({work_id:"A",room:"claude",sender_id:"claude",sender_kind:"agent",run_id:first,content_md:"done"});
  git("update-ref","refs/myai/snapshots/"+first+"/post",ref);
  for (let i=2;i<=30;i++) seedSnapshot(root,i,ref);
  const created = await request("POST",path+"/messages",{mode:"room",room:"claude",access_mode:"write",content_md:"work"});
  await vi.waitFor(()=>expect(store.getRun(created.data.runs[0].id)?.status).toBe("completed"),{timeout:10000});
  expect(git("for-each-ref","refs/myai/snapshots/"+first)).toBe("");
  expect(store.roomDeliveries("A","claude").get(msg.id)).toContain("a.ts");
  expect((await request("GET",path+"/snapshots")).data.find((s:{run_id:string})=>s.run_id===first)).toMatchObject({pruned_at:expect.any(Number),diff_summary:"1 file changed"});
  for (const action of ["diff","restore","undo"]) expect((await request(action==="diff"?"GET":"POST",path+"/snapshots/"+first+"/"+action)).status).toBe(409);
},15000);

it("deletes a legacy work even when its snapshot cleanup is forbidden",async () => {
  seedSnapshot(testConfig.dataDir,1,"old");
  const warn = vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    expect((await request("DELETE",path)).status).toBe(200);
    expect(store.getWork("A")).toBeFalsy();
    expect(store.snapshotRows("A")).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
  } finally { warn.mockRestore(); }
});

it("prunes moved directories and unfinished crash snapshots without blocking later retention",async () => {
  const root = join(testDir,"current");
  await mkdir(root);
  execFileSync("git",["init","-q",root]);
  store.updateWork("A",{root_path:root});
  const moved = join(testDir,"moved");
  const completed = seedSnapshot(moved,0,"old");
  const crashed = seedSnapshot(moved,1,null);
  for (let i=2;i<=30;i++) seedSnapshot(root,i,"stable");
  const warn = vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    const result = await request("POST",path+"/messages",{mode:"room",room:"claude",access_mode:"write",content_md:"finish"});
    await vi.waitFor(()=>expect(store.getRun(result.data.runs[0].id)?.status).toBe("completed"),{timeout:10000});
    for (const id of [completed,crashed]) expect(store.getSnapshot("A",id).pruned_at).toEqual(expect.any(Number));
    expect(store.snapshotRows("A",true)).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {warn.mockRestore();}
});

it("serves CSP and validates the host with the cached listening port",async () => {
  const lookup = vi.spyOn(Server.prototype,"address");
  try {
    const response = await fetch(url+"/api/works",{headers:{"X-MyAI-Token":service.token}});
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("ws://127.0.0.1:"+new URL(url).port);
    expect(lookup).not.toHaveBeenCalled();
  } finally { lookup.mockRestore(); }
});

it.each(["restore","undo"])("returns 422 when the snapshot root cannot be verified for %s",async action => {
  const id = seedSnapshot(testConfig.dataDir,1,"old");
  const route = path+"/snapshots/"+id+"/"+action;
  expect((await request("POST",route)).status).toBe(422);
  const lookup = vi.spyOn(realpathSync,"native").mockImplementation(()=>{throw Object.assign(new Error("permission denied"),{code:"EACCES"});});
  try { expect((await request("POST",route)).status).toBe(422); }
  finally { lookup.mockRestore(); }
});

it("binds delivery reviews to their author, target and measured evidence",async()=>{
  const root=join(testDir,"delivery");
  await mkdir(root);
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
  git("init","-q");
  const commit=()=>git("-c","user.name=Test","-c","user.email=t@localhost","commit","--allow-empty","-qm","version");
  commit();
  const target=git("rev-parse","HEAD");
  store.updateWork("A",{root_path:root});
  const source=seedSnapshot(root,1,target);
  const route=path+"/reviews";
  const body={source_run_id:source,reviewer_agent_id:"codex"};
  expect((await request("POST",route,{...body,reviewer_agent_id:"claude"})).status).toBe(422);
  commit();
  const waiting=await request("POST",route,body);
  expect(waiting.data).toMatchObject({env_check_status:"waiting_env",verdict:"waiting_env",target_ref:target});
  expect(b.calls).toHaveLength(0);
  git("checkout","--detach",target);
  const sub=route+"/"+waiting.data.id;
  b.enqueue(delta("Reviewed\n"+String.fromCharCode(96).repeat(3)+'myai-action\n{"review_verdict":{"verdict":"approved","summary":"Checked"}}\n'+String.fromCharCode(96).repeat(3)));
  expect((await request("POST",sub+"/retry")).status).toBe(200);
  const read=async()=>(await request("GET",route)).data.reviews[0];
  await vi.waitFor(async()=>expect((await read()).verdict).toBe("needs_reconfirm"));
  expect(b.calls[0].accessMode).toBe("read");
  expect(JSON.parse((await read()).evidence_json)[0].provenance).toBe("reported");
  expect((await request("POST",sub+"/run-check",{command:"git status | echo ok",confirmed:true})).status).not.toBe(200);
  const measured=await request("POST",sub+"/run-check",{command:"git status --porcelain",confirmed:true});
  const evidence=JSON.parse(measured.data.evidence_json);
  expect(evidence[1]).toMatchObject({provenance:"system_exec",commit:target,exit_code:0,timed_out:false,output_sha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
  b.enqueue(delta("Reviewed\n"+String.fromCharCode(96).repeat(3)+"myai-action\n"+JSON.stringify({
    review_verdict:{verdict:"approved",summary:"Checked",evidence_ids:[evidence[1].id]}
  })+"\n"+String.fromCharCode(96).repeat(3)));
  expect((await request("POST",sub+"/retry")).status).toBe(200);
  await vi.waitFor(async()=>expect((await read()).verdict).toBe("approved"));
  const independent=await request("PATCH",sub,{action:"retract_evidence",evidence_id:evidence[0].id,reason:"Later check withdrawn"});
  expect(independent.data.verdict).toBe("approved");
  const changed=await request("PATCH",sub,{action:"retract_evidence",evidence_id:evidence[1].id,reason:"Wrong assumption"});
  expect(changed.data.verdict).toBe("needs_reconfirm");
  expect(JSON.parse(changed.data.evidence_json)[0].status).toBe("retracted");
  expect(changed.data.history_json).toContain("approved");
  for(const [method,suffix] of [["GET",""],["POST",""],["POST","/x/run-check"],["POST","/x/retry"],["PATCH","/x"]]){
    for(const [headers,status] of [[{},401],[{Origin:"https://foreign.invalid"},403]] as const)
      expect((await fetch(url+route+suffix,{method,headers:headers as HeadersInit})).status).toBe(status);
    const code=await new Promise(resolve=>httpRequest(url+route+suffix,{method,headers:{host:"forged.invalid"}},res=>{res.resume();resolve(res.statusCode)}).end());
    expect(code).toBe(403);
  }
});

it("keeps an unstructured discussion review reported and rejects manufactured evidence",async()=>{
  const msg=store.addMessage({work_id:"A",room:"main",sender_id:"claude",sender_kind:"agent",content_md:"delivery"});
  b.enqueue(delta("Reviewed by inspection only."));
  const route=path+"/reviews";
  const created=await request("POST",route,{source_msg_id:msg.id,reviewer_agent_id:"codex",system_check_command:"git status --porcelain"});
  expect(created.data.env_check_status).toBe("unverified");
  await vi.waitFor(()=>expect(JSON.parse(store.review("A",created.data.id).evidence_json)).toMatchObject([{provenance:"reported",detail:"Reviewed by inspection only."}]));
  const detail=route+"/"+created.data.id;
  expect((await request("PATCH",detail,{action:"report",detail:"test",provenance:"system_exec"})).status).toBe(400);
  expect((await request("POST",detail+"/run-check",{command:"git status --porcelain"})).status).toBe(400);
  const withdrawn=await request("PATCH",detail,{action:"retract",reason:"wrong scope"});
  expect(withdrawn.data).toMatchObject({verdict:"retracted",retracted_by:"human",verdict_summary:"Reviewed by inspection only."});
});

it("runs the installed pnpm preset and records the real package exit as evidence",async()=>{
  const root=join(testDir,"pnpm-workspace");
  await mkdir(join(root,"probe"),{recursive:true});
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
  await writeFile(join(root,"pnpm-workspace.yaml"),"packages:\n  - probe\n");
  await writeFile(join(root,"package.json"),JSON.stringify({name:"review-test-root",private:true}));
  await writeFile(join(root,"probe","package.json"),JSON.stringify({name:"review-probe",version:"1.0.0",scripts:{typecheck:"node -e \"require('fs').writeFileSync('.checked','ran');process.exit(7)\""}}));
  await writeFile(join(root,".gitignore"),".checked\n");
  git("init","-q");git("add",".");git("-c","user.name=Test","-c","user.email=t@localhost","commit","-qm","fixture");
  store.updateWork("A",{root_path:root});
  const msg=store.addMessage({work_id:"A",room:"main",sender_id:"claude",sender_kind:"agent",content_md:"Review the package"});
  const route=path+"/reviews";
  const created=await request("POST",route,{source_msg_id:msg.id,reviewer_agent_id:"codex"});
  const result=await request("POST",route+"/"+created.data.id+"/run-check",{command:"pnpm --filter review-probe run typecheck",confirmed:true});
  expect(result.status,JSON.stringify(result.data)).toBe(200);
  const measured=JSON.parse(result.data.evidence_json).find((e:{provenance:string})=>e.provenance==="system_exec");
  expect(await readFile(join(root,"probe",".checked"),"utf8")).toBe("ran");
  expect(measured.exit_code).toBeGreaterThan(0);
  expect(measured).toMatchObject({timed_out:false,commit:git("rev-parse","HEAD")});
},30000);

it("reviews a real uncommitted write snapshot and blocks drift before retry or a measured check",async()=>{
  const root=join(testDir,"uncommitted");
  await mkdir(root);
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
  git("init","-q");
  await writeFile(join(root,"tracked.txt"),"base\n");
  await writeFile(join(root,"removed.txt"),"base\n");
  git("add",".");git("-c","user.name=Test","-c","user.email=t@localhost","commit","-qm","base");
  const head=git("rev-parse","HEAD");
  await writeFile(join(root,"tracked.txt"),"before write\n");
  store.updateWork("A",{root_path:root});
  vi.spyOn(a,"runTurn").mockImplementation(async function*(){
    yield delta("Working");
    await writeFile(join(root,"tracked.txt"),"delivered\n");
    await writeFile(join(root,"new [1].txt"),"new\n");
    await rm(join(root,"removed.txt"));
    yield delta("Done");
  });
  const write=await request("POST",path+"/messages",{mode:"room",room:"claude",access_mode:"write",content_md:"deliver"});
  const run=write.data.runs[0].id;
  await vi.waitFor(()=>expect(store.getRun(run)?.status).toBe("completed"),{timeout:10000});
  const snap=store.getSnapshot("A",run);
  expect(snap.post_tree_ref).not.toBe(head);
  expect(snap.base_head).toBe(head);
  const index=await readFile(join(root,".git","index"));
  const route=path+"/reviews";
  const created=await request("POST",route,{source_run_id:run,reviewer_agent_id:"codex"});
  expect(created.data).toMatchObject({env_check_status:"verified",env_checked_head:head,env_worktree_clean:false,target_ref:snap.post_tree_ref,target_base_head:head});
  const traceRuns = (await request("GET",path+"/runs")).data.runs as Run[];
  expect(traceRuns.find(r=>r.id===created.data.review_run_id)?.trace).toMatchObject({
    relation:"review", parent:run, root:traceRuns.find(r=>r.id===run)?.trace?.root, title:"",
  });
  await vi.waitFor(()=>expect(store.getRun(created.data.review_run_id)?.status).toBe("completed"),{timeout:10000});
  expect(b.calls[0].accessMode).toBe("read");
  const listing=(await request("GET",route)).data;
  expect(listing.current_head).toBe(head);
  expect(listing.reviews[0].target_base_head).toBe(head);
  const sub=route+"/"+created.data.id;
  const check=(command:string)=>request("POST",sub+"/run-check",{command,confirmed:true});
  for(const command of ["git diff --stat","git status --porcelain"]) {
    const result=await check(command);
    expect(result.status,JSON.stringify(result.data)).toBe(200);
    expect(JSON.parse(result.data.evidence_json).at(-1)).toMatchObject({provenance:"system_exec",command,commit:head,exit_code:0});
  }
  expect((await check("pnpm --filter sample run typecheck")).status).toBe(409);
  await writeFile(join(root,"new [1].txt"),"tampered\n");
  expect((await check("git diff --stat")).status).toBe(409);
  const blocked=await request("POST",sub+"/retry");
  expect(blocked.data).toMatchObject({verdict:"waiting_env",env_check_status:"waiting_env",env_checked_head:head,env_worktree_clean:false});
  expect(blocked.data.env_check_detail).toContain("快照");
  expect(b.calls).toHaveLength(1);
  expect(await readFile(join(root,".git","index"))).toEqual(index);
},30000);

it("reorders existing members via member_order without dropping concurrently added members or re-adding removed ones", async () => {
  expect((await request("PUT", "/api/config/agents/deepseek", { enabled: true })).status).toBe(200);
  const work = (await request("POST", "/api/works", { title: "Order", members: ["claude", "codex"] })).data;
  // Simulate another window adding deepseek concurrently
  expect((await request("PATCH", `/api/works/${work.id}`, { changes: { members: ["claude", "codex", "deepseek"] } })).data.members)
    .toEqual(["claude", "codex", "deepseek"]);
  // Stale window submits member_order for [codex, claude] plus an unjoined member "kimi"
  const reordered = await request("PATCH", `/api/works/${work.id}`, {
    changes: { member_order: ["codex", "claude", "kimi"] },
  });
  expect(reordered.status).toBe(200);
  expect(reordered.data.members).toEqual(["codex", "claude", "deepseek"]);
  // Simulate another window removing claude concurrently, then stale window reordering with claude included
  expect((await request("PATCH", `/api/works/${work.id}`, { changes: { members: ["codex", "deepseek"] } })).data.members)
    .toEqual(["codex", "deepseek"]);
  const afterRemove = await request("PATCH", `/api/works/${work.id}`, {
    changes: { member_order: ["claude", "deepseek", "codex"] },
  });
  expect(afterRemove.status).toBe(200);
  expect(afterRemove.data.members).toEqual(["deepseek", "codex"]);
  // Reject conflicting members + member_order in the same request
  expect((await request("PATCH", `/api/works/${work.id}`, {
    changes: { members: ["codex"], member_order: ["codex"] },
  })).status).toBe(400);
});

it("authenticates the desktop daily brief and validates calendar input",async()=>{
  const route="/api/daily-brief";
  expect((await fetch(url+route)).status).toBe(401);
  expect((await request("GET",route+"?date=2025-02-30")).status).toBe(400);
  expect((await request("GET",route+"?date=9999-01-01")).status).toBe(400);
  expect((await request("GET",route+"?work_id=A")).status).toBe(400);
  expect((await request("GET",route+"?date=2024-02-29")).data).toMatchObject({date:"2024-02-29"});
  expect((await request("GET",route)).status).toBe(200);
});

it("keeps restart checks authenticated, scoped, revision-checked and independent of execution",async()=>{
  const r=store.createRun({work_id:"A",room:"main",agent_id:"codex",envelope_snapshot:""});
  store.recoverInterruptedRuns();
  const route=path+"/recovery",item=route+"/"+r.id;
  expect((await fetch(url+route)).status).toBe(401);
  expect((await request("GET",route)).data).toMatchObject([{run_id:r.id,decision:"pending"}]);
  expect((await request("PUT",item,{revision:0,decision:"retry"})).status).toBe(400);
  expect((await request("PUT",item,{revision:0,decision:"checked",access_mode:"write"})).status).toBe(400);
  expect((await request("PUT",item,{revision:0,decision:"checked"})).data).toMatchObject({decision:"checked",revision:1});
  expect((await request("PUT",item,{revision:0,decision:"no_result"})).status).toBe(409);
  expect(store.listRuns("A")).toHaveLength(1);
});

it("requires checking a lost peer review before retry and grants no permission while checking",async()=>{
  const msg=store.addMessage({work_id:"A",room:"main",sender_id:"claude",sender_kind:"agent",content_md:"source"});
  const run=store.createRun({work_id:"A",room:"codex",agent_id:"codex",envelope_snapshot:""});
  store.recoverInterruptedRuns();
  store.saveReview({id:"lost",work_id:"A",source_run_id:null,source_msg_id:msg.id,author_agent_id:"claude",
    reviewer_agent_id:"codex",review_run_id:run.id,focus_notes:"",target_ref:null,target_base_head:null,
    changed_files_json:"[]",env_check_status:"unverified",env_check_detail:"",env_checked_head:null,env_worktree_clean:null,
    verdict:"pending",verdict_summary:"",same_vendor_warning:false,evidence_json:"[]",
    history_json:JSON.stringify([{action:"create",at:1,root:null,source_room:"main"}]),
    retract_reason:null,retracted_by:null,retracted_at:null,created_at:1,updated_at:1});
  store.saveReview({...store.review("A","lost"),id:"orphan",review_run_id:null,verdict:"waiting_env",history_json:"[]"});
  const orphan=await request("POST",path+"/reviews/orphan/retry",{});
  expect(orphan.data).toMatchObject({env_check_status:"waiting_env",env_check_detail:expect.stringContaining("创建记录")});
  const route=path+"/reviews/lost/retry";
  expect((await request("POST",route,{})).status).toBe(409);
  expect((await request("PUT",path+"/recovery/"+run.id,{revision:0,decision:"checked"})).status).toBe(200);
  expect(b.calls).toHaveLength(0);
  b.enqueue(delta("reviewed"));
  const retry=await request("POST",route,{});
  expect(retry.status,JSON.stringify(retry.data).slice(0,200)).toBe(200);
  await vi.waitFor(()=>expect(store.getRun(retry.data.review_run_id)?.status).toBe("completed"));
  expect(store.getRun(retry.data.review_run_id)?.access_mode).toBe("read");
});

describe("temporary side questions",()=>{
  const ask={room:"main",agent_id:"codex",question:"why?",include_recent:true,history:[]};
  it("answers during a live turn with a fresh frozen session and no dispatch or room writes",async()=>{
    b.enqueue("wait_for_stop");
    const start=await request("POST",path+"/messages",{mode:"main",content_md:"@codex continue"});
    const id=start.data.runs[0].id;
    await vi.waitFor(()=>expect(b.activeTurns).toBe(1));
    try {
      store.addMessage({work_id:"A",room:"claude",sender_id:"human",sender_kind:"human",content_md:"other-room-secret"});
      const before=store.listMessages("A","main");
      b.enqueue({kind:"text_delta",phase:"commentary",text:"checking"},{kind:"message_break",phase:"final_answer"},delta("answer @claude"));
      const res=await request("POST",path+"/side-question",ask);
      expect(res).toEqual({status:200,data:{answer:"answer @claude",context_count:1}});
      const side=b.calls.at(-1)!;
      expect(side).toMatchObject({sessionRef:null,workspaceRoot:null,warmProcess:false,frozenMaterialsOnly:true,accessMode:"read",fullAccess:false,allowWriteBash:false});
      expect(side.prompt).toContain("continue");
      expect(side.prompt).not.toContain("other-room-secret");
      expect(side.runId).not.toBe(id);
      expect(store.listMessages("A","main")).toEqual(before);
      expect(a.calls).toHaveLength(0);
      expect(b.activeTurns).toBe(1);
      expect(store.getRun(id)?.status).toBe("running");
    } finally { await request("POST",path+"/runs/"+id+"/stop"); }
  });
  it("rejects room and member mismatches, extra permissions and tool use",async()=>{
    for(const invalid of [{room:"claude"},{agent_id:"missing"},{access_mode:"write"}]){
      expect((await request("POST",path+"/side-question",{...ask,...invalid})).status).toBeGreaterThanOrEqual(400);
    }
    Object.assign(a.capabilities,{canEnforceReadOnly:false});
    expect((await request("POST",path+"/side-question",{...ask,agent_id:"claude"})).status).toBe(409);
    expect(a.calls).toHaveLength(0);
    expect(b.calls).toHaveLength(0);
    b.enqueue({kind:"permission_denied",text:"blocked"});
    expect((await request("POST",path+"/side-question",ask)).status).toBe(409);
    store.addMessage({work_id:"A",room:"main",sender_id:"human",sender_kind:"human",content_md:"hidden"});
    b.enqueue(delta("result"));
    expect((await request("POST",path+"/side-question",{...ask,include_recent:false})).data.context_count).toBe(0);
    expect(b.calls.at(-1)!.prompt).not.toContain("hidden");
  });
});

it("cancels only the side turn on disconnect and prevents duplicate in-flight requests",async()=>{
  const question={room:"main",agent_id:"codex",question:"what?",include_recent:false,history:[]};
  b.enqueue("wait_for_stop");
  const started=await request("POST",path+"/messages",{mode:"main",content_md:"@codex main"});
  const id=started.data.runs[0].id;
  const cancel=new AbortController();
  try {
    await vi.waitFor(()=>expect(b.activeTurns).toBe(1));
    b.enqueue("wait_for_stop");
    const pending=fetch(url+path+"/side-question",{method:"POST",headers:{"X-MyAI-Token":service.token,
      "content-type":"application/json"},body:JSON.stringify(question),signal:cancel.signal}).catch(()=>null);
    await vi.waitFor(()=>expect(b.activeTurns).toBe(2));
    expect((await request("POST",path+"/side-question",question)).status).toBe(409);
    cancel.abort();
    await pending;
    await vi.waitFor(()=>expect(b.activeTurns).toBe(1));
    expect(store.getRun(id)?.status).toBe("running");
  } finally { cancel.abort(); await request("POST",path+"/runs/"+id+"/stop"); }
});

it("resumes roundtable auto-relay after approving a solo ask_peer to main",async()=>{
  a.enqueue(delta("需要 Codex 协助核对\n```myai-action\n"+JSON.stringify({
    ask_peer:{target:"codex",reason:"核对细节",question:"请帮我检查",recommended_room:"main"},
  })+"\n```"));
  const ask=await request("POST",path+"/messages",{mode:"room",room:"claude",content_md:"检查一下"});
  const askRunId=ask.data.runs[0].id;
  await vi.waitFor(()=>expect(store.getRun(askRunId)?.status).toBe("completed"));
  const askMsg=store.listMessages("A","claude").find(m=>m.run_id===askRunId)!;
  b.enqueue(delta("核对完毕，交回 @claude 继续"));
  a.enqueue(delta("Claude 收到圆桌接力"));
  const chosen=await request("POST",`${path}/messages/${askMsg.id}/choose`,{choice_id:"ask_peer_approve_main:codex"});
  expect(chosen.status).toBe(200);
  await vi.waitFor(()=>expect(a.calls).toHaveLength(2));
  expect(b.calls).toHaveLength(1);
  expect(store.listMessages("A","main").some(m=>m.sender_id==="claude" && m.content_md.includes("Claude 收到圆桌接力"))).toBe(true);
});

it("follows work write_policy for manual ask_peer, auto ask_peer and /quote while keeping read-only guards",async()=>{
  // 1) read_only work keeps solo ask_peer and /quote read-only
  store.updateWork("A",{write_policy:"read_only"});
  const qReadSrc=store.addMessage({work_id:"A",room:"claude",sender_kind:"agent",sender_id:"claude",content_md:"只读引用源"});
  b.enqueue(delta("只读引用收到"));
  const qRead=await request("POST",path+"/quote",{source_msg_ids:[qReadSrc.id],targets:["codex"]});
  expect(qRead.status).toBe(200);
  await vi.waitFor(()=>expect(b.calls).toHaveLength(1));
  expect(b.calls.at(-1)).toMatchObject({accessMode:"read",fullAccess:false});

  // 2) workspace_write work grants workspace write to manual ask_peer (solo), /quote, and auto_approve_peer_ask (main + relay)
  store.updateWork("A",{write_policy:"workspace_write",auto_approve_peer_ask:false});
  a.enqueue(delta("请 Codex 在单间帮改\n```myai-action\n"+JSON.stringify({
    ask_peer:{target:"codex",reason:"单间协助",question:"请直接修改",recommended_room:"solo"},
  })+"\n```"));
  const askSolo=await request("POST",path+"/messages",{mode:"room",room:"claude",content_md:"帮我改代码",access_mode:"write"});
  await vi.waitFor(()=>expect(store.getRun(askSolo.data.runs[0].id)?.status).toBe("completed"));
  const askSoloMsg=store.listMessages("A","claude").find(m=>m.run_id===askSolo.data.runs[0].id)!;
  b.enqueue(delta("单间已按工作区权限处理"));
  const chooseSolo=await request("POST",`${path}/messages/${askSoloMsg.id}/choose`,{choice_id:"ask_peer_approve_solo:codex"});
  expect(chooseSolo.status).toBe(200);
  await vi.waitFor(()=>expect(b.calls).toHaveLength(2));
  expect(b.calls.at(-1)).toMatchObject({accessMode:"write",fullAccess:false});

  b.enqueue(delta("引用按工作区权限处理"));
  const qWrite=await request("POST",path+"/quote",{source_msg_ids:[qReadSrc.id],targets:["codex"]});
  expect(qWrite.status).toBe(200);
  await vi.waitFor(()=>expect(b.calls).toHaveLength(3));
  expect(b.calls.at(-1)).toMatchObject({accessMode:"write",fullAccess:false});

  // 3) full_access + auto_approve_peer_ask to main grants full_access and resumes roundtable relay
  store.updateWork("A",{write_policy:"full_access",auto_approve_peer_ask:true});
  a.enqueue(delta("自动派到圆桌\n```myai-action\n"+JSON.stringify({
    ask_peer:{target:"codex",reason:"圆桌协作",question:"请全权处理",recommended_room:"main"},
  })+"\n```"));
  b.enqueue(delta("已处理完毕，交给 @claude 确认"));
  a.enqueue(delta("Claude 收到自动批准圆桌接力"));
  const askAuto=await request("POST",path+"/messages",{mode:"room",room:"claude",content_md:"全权推进",access_mode:"write"});
  await vi.waitFor(()=>expect(store.getRun(askAuto.data.runs[0].id)?.status).toBe("completed"));
  await vi.waitFor(()=>expect(b.calls).toHaveLength(4));
  expect(b.calls.at(-1)).toMatchObject({accessMode:"write",fullAccess:true});
  await vi.waitFor(()=>expect(a.calls).toHaveLength(3));
  expect(a.calls.at(-1)).toMatchObject({accessMode:"write",fullAccess:true});

  // 4) chat-only engine (canAccessLocalFiles=false) safely stays read-only on /quote even in full_access work
  const prevCap=b.capabilities.canAccessLocalFiles;
  b.capabilities.canAccessLocalFiles=false;
  try {
    b.enqueue(delta("纯对话引擎只读引用"));
    const qChatOnly=await request("POST",path+"/quote",{source_msg_ids:[qReadSrc.id],targets:["codex"]});
    expect(qChatOnly.status).toBe(200);
    await vi.waitFor(()=>expect(b.calls).toHaveLength(5));
    expect(b.calls.at(-1)).toMatchObject({accessMode:"read",fullAccess:false});
  } finally {
    b.capabilities.canAccessLocalFiles=prevCap;
  }
});

it("supports roundtable ask_peer dispatch into peer solo room with manual approval, auto-approve, reject and no double relay",async()=>{
  store.updateWork("A",{write_policy:"workspace_write",auto_approve_peer_ask:false});

  // 1) Manual approval from roundtable: even if body mentions @codex, roundtable must NOT double-relay before approval
  a.enqueue(delta("这部分代码请 @codex 去单间独立复核\n```myai-action\n"+JSON.stringify({
    ask_peer:{target:"codex",reason:"独立复核 v2.1",question:"请检查边界条件并给出结论"},
  })+"\n```"));
  const sent=await request("POST",path+"/messages",{mode:"main",content_md:"@claude 看看下一步怎么分派"});
  expect(sent.status).toBe(200);
  await vi.waitFor(()=>expect(store.getRun(sent.data.runs[0].id)?.status).toBe("completed"));
  // Wait briefly to confirm codex was NOT auto-relayed in main
  await new Promise((r)=>setTimeout(r,40));
  expect(b.calls).toHaveLength(0);

  const card=store.listMessages("A","main").filter((m)=>m.sender_id==="claude").at(-1)!;
  const choices=JSON.parse(card.choices_json??"[]") as Array<{id:string;label:string}>;
  expect(choices.map((c)=>c.id)).toEqual(["ask_peer_approve_solo:codex","ask_peer_reject"]);
  expect(choices[0]!.label).toContain("派到 @");
  expect(choices[0]!.label).toContain("单间");

  // Rejecting invalid approve_main on a roundtable card
  const badMain=await request("POST",`${path}/messages/${card.id}/choose`,{choice_id:"ask_peer_approve_main:codex"});
  expect(badMain.status).toBe(422);

  // Approving solo navigates to codex solo room, uses roundtable source header, and follows work write_policy
  b.enqueue(delta("单间已收到圆桌派单并完成复核"));
  const approved=await request("POST",`${path}/messages/${card.id}/choose`,{choice_id:"ask_peer_approve_solo:codex"});
  expect(approved.status).toBe(200);
  expect(approved.data.navigate_room).toBe("codex");
  await vi.waitFor(()=>expect(b.calls).toHaveLength(1));
  expect(b.calls[0]).toMatchObject({accessMode:"write",fullAccess:false});
  const forwarded=store.listMessages("A","codex").find((m)=>m.intent==="quote")!;
  expect(forwarded.content_md).toContain("来自 公共圆桌（");
  expect(forwarded.content_md).toContain("独立复核 v2.1");
  expect(forwarded.content_md).toContain("请检查边界条件并给出结论");
  // Only the distilled ask_peer brief is forwarded, NOT the verbose surrounding reply
  expect(forwarded.content_md).not.toContain("这部分代码请 @codex 去单间独立复核");

  // 2) Reject from roundtable records human decision without dispatching codex
  a.enqueue(delta("可再派单一次\n```myai-action\n"+JSON.stringify({
    ask_peer:{target:"codex",reason:"可选检查",question:"是否需要额外扫描"},
  })+"\n```"));
  const sent2=await request("POST",path+"/messages",{mode:"main",content_md:"@claude 还有什么"});
  await vi.waitFor(()=>expect(store.getRun(sent2.data.runs[0].id)?.status).toBe("completed"));
  const card2=store.listMessages("A","main").filter((m)=>m.sender_id==="claude").at(-1)!;
  const rejected=await request("POST",`${path}/messages/${card2.id}/choose`,{choice_id:"ask_peer_reject"});
  expect(rejected.status).toBe(200);
  expect(rejected.data.navigate_room).toBeUndefined();
  await new Promise((r)=>setTimeout(r,40));
  expect(b.calls).toHaveLength(1);

  // 3) Auto-approve from roundtable always routes to target solo room (even if recommended_room="main") without double relay
  store.updateWork("A",{write_policy:"full_access",auto_approve_peer_ask:true});
  a.enqueue(delta("超长背景废话不要发过去，自动派到 @codex 单间执行\n```myai-action\n"+JSON.stringify({
    ask_peer:{target:"codex",reason:"独立修改",question:"请直接修复并跑测试",recommended_room:"main"},
  })+"\n```"));
  b.enqueue(delta("单间已全权处理完毕"));
  const sent3=await request("POST",path+"/messages",{mode:"main",content_md:"@claude 自动分派吧"});
  await vi.waitFor(()=>expect(store.getRun(sent3.data.runs[0].id)?.status).toBe("completed"));
  await vi.waitFor(()=>expect(b.calls).toHaveLength(2));
  expect(b.calls[1]).toMatchObject({accessMode:"write",fullAccess:true});
  const autoForwarded=store.listMessages("A","codex").filter((m)=>m.intent==="quote").at(-1)!;
  expect(autoForwarded.content_md).toContain("来自 公共圆桌（");
  expect(autoForwarded.content_md).toContain("自动批准定向求助");
  expect(autoForwarded.content_md).toContain("请直接修复并跑测试");
  expect(autoForwarded.content_md).not.toContain("超长背景废话不要发过去");
  // Ensure codex was NOT also dispatched in main
  expect(store.listRuns("A").filter((r)=>r.agent_id==="codex" && r.room==="main")).toHaveLength(0);

  // 4) Casual chat mode ignores ask_peer in main
  store.updateWork("A",{work_mode:"chat",auto_approve_peer_ask:false});
  a.enqueue(delta("随便聊聊\n```myai-action\n"+JSON.stringify({
    ask_peer:{target:"codex",reason:"闲聊",question:"不应弹出"},
  })+"\n```"));
  const sent4=await request("POST",path+"/messages",{mode:"main",content_md:"@claude 聊聊天"});
  await vi.waitFor(()=>expect(store.getRun(sent4.data.runs[0].id)?.status).toBe("completed"));
  const chatMsg=store.listMessages("A","main").filter((m)=>m.sender_id==="claude").at(-1)!;
  expect(chatMsg.choices_json).toBeNull();
});

it("separates roundtable dispatch cards and suppresses duplicate public relay",async()=>{
  store.updateWork("A",{work_mode:"standard",auto_approve_peer_ask:true});
  a.enqueue(delta("@codex 转单间\n```myai-action\n"+JSON.stringify({ask_peer:[
    {target:"claude",reason:"另开",question:"核对甲"},
    {target:"codex",reason:"复核",question:"核对乙"},
  ]})+"\n```"));
  const sent=await request("POST",path+"/messages",{mode:"main",content_md:"@claude 分配两项"});
  const id=sent.data.runs[0].id;
  await vi.waitFor(()=>expect(store.getRun(id)?.status).toBe("completed"));
  const cards=store.listMessages("A","main").filter(m=>m.run_id===id && m.choices_json);
  expect(cards).toHaveLength(2);
  expect(cards[0]!.choices_json).toContain("ask_peer_approve_solo:claude");
  expect(cards[1]!.choices_json).toContain("ask_peer_approve_solo:codex");
  expect((await request("POST",path+"/messages/"+cards[0]!.id+"/choose",{choice_id:"ask_peer_approve_solo:codex"})).status).toBe(422);
  expect(b.calls).toHaveLength(0);
});

it("keeps same-target requests and roundtable summaries individually addressable within one turn",async()=>{
  store.updateWork("A",{work_mode:"standard",auto_approve_peer_ask:true});
  const dispatches=[
    {ask_peer:{target:"codex",reason:"复核",question:"第一项"}},
    {handoff_to_main:{summary:"只公开摘要"}},
    {ask_peer:{target:"codex",reason:"审查",question:"第三项"}},
  ];
  a.enqueue(delta("私有正文\n```myai-action\n"+JSON.stringify({dispatches})+"\n```"));
  const sent=await request("POST",path+"/messages",{mode:"room",room:"claude",content_md:"派三项"});
  await vi.waitFor(()=>expect(store.getRun(sent.data.runs[0].id)?.status).toBe("completed"));
  const cards=store.listMessages("A","claude").filter(m=>m.run_id===sent.data.runs[0].id && m.choices_json);
  expect(cards).toHaveLength(3);
  expect(b.calls).toHaveLength(0);
  const choose=(i:number,choice_id:string)=>request("POST",path+"/messages/"+cards[i]!.id+"/choose",{choice_id});
  b.enqueue(delta("第三项完成"));
  expect((await choose(2,"ask_peer_approve_solo:codex")).status).toBe(200);
  expect((await choose(2,"ask_peer_approve_solo:codex")).status).not.toBe(200);
  expect((await choose(0,"ask_peer_reject")).status).toBe(200);
  expect((await choose(1,"handoff_approve_main")).status).toBe(200);
  const forwarded=store.listMessages("A","codex").find(m=>m.intent==="quote")!;
  expect(forwarded.content_md).toContain("第三项");
  expect(forwarded.content_md).not.toMatch(/私有正文|第一项|只公开摘要/);
  expect(store.listMessages("A","main").at(-1)?.content_md).toContain("只公开摘要");
  await vi.waitFor(()=>expect(b.calls).toHaveLength(1));
});

it("supports one-click solo handoff_to_main in standard mode and silent excerpt /quote to roundtable",async()=>{
  store.updateWork("A",{work_mode:"standard",write_policy:"workspace_write",auto_approve_peer_ask:false});

  // 1) Standard-mode solo handoff_to_main generates one-click approval buttons and posts ONLY summary
  a.enqueue(delta("这里是一大段单间调试日志，不需要同步到圆桌\n```myai-action\n"+JSON.stringify({
    handoff_to_main:{summary:"v2.2 已交付：正文与 SI 组装稿已就绪。",targets:["codex"]},
  })+"\n```"));
  const sent=await request("POST",path+"/messages",{mode:"room",room:"claude",content_md:"整理圆桌同步"});
  expect(sent.status).toBe(200);
  await vi.waitFor(()=>expect(store.getRun(sent.data.runs[0].id)?.status).toBe("completed"));

  const card=store.listMessages("A","claude").filter((m)=>m.sender_id==="claude").at(-1)!;
  const choices=JSON.parse(card.choices_json??"[]") as Array<{id:string;label:string}>;
  expect(choices.map((c)=>c.id)).toEqual(["handoff_approve_main","handoff_approve_main_quiet","handoff_reject"]);

  // Quiet approval posts ONLY summary to main, navigates to main, and wakes zero AIs
  const quietRes=await request("POST",`${path}/messages/${card.id}/choose`,{choice_id:"handoff_approve_main_quiet"});
  expect(quietRes.status).toBe(200);
  expect(quietRes.data.navigate_room).toBe("main");
  await new Promise((r)=>setTimeout(r,40));
  expect(b.calls).toHaveLength(0);
  const posted=store.listMessages("A","main").at(-1)!;
  expect(posted.intent).toBe("handoff");
  expect(posted.quoted_msg_id).toBe(card.id);
  expect(posted.content_md).toContain("v2.2 已交付：正文与 SI 组装稿已就绪。");
  expect(posted.content_md).not.toContain("这里是一大段单间调试日志");

  // 2) Full approval with target wakes codex on main following work write_policy
  a.enqueue(delta("内部草稿别同步\n```myai-action\n"+JSON.stringify({
    handoff_to_main:{summary:"请 Codex 刷新交付清单 SHA",targets:["codex"]},
  })+"\n```"));
  const sent2=await request("POST",path+"/messages",{mode:"room",room:"claude",content_md:"再发一条需要通知的"});
  await vi.waitFor(()=>expect(store.getRun(sent2.data.runs[0].id)?.status).toBe("completed"));
  const card2=store.listMessages("A","claude").filter((m)=>m.sender_id==="claude").at(-1)!;
  b.enqueue(delta("Codex 已收到圆桌同步并处理"));
  const notifyRes=await request("POST",`${path}/messages/${card2.id}/choose`,{choice_id:"handoff_approve_main"});
  expect(notifyRes.status).toBe(200);
  expect(notifyRes.data.navigate_room).toBe("main");
  await vi.waitFor(()=>expect(b.calls).toHaveLength(1));
  expect(b.calls[0]).toMatchObject({accessMode:"write",fullAccess:false});

  // 3) Silent excerpt /quote posts ONLY the quoted block text to roundtable with targets: []
  const soloMsg=store.addMessage({
    work_id:"A",room:"claude",sender_kind:"agent",sender_id:"claude",
    content_md:"长篇分析正文不要转发\n\n> v2.2 精炼同步卡片正文",
  });
  const quoteRes=await request("POST",path+"/quote",{
    source_msg_ids:[soloMsg.id],targets:[],excerpt:"v2.2 精炼同步卡片正文",
  });
  expect(quoteRes.status).toBe(200);
  expect(quoteRes.data.runs).toEqual([]);
  const synced=store.listMessages("A","main").at(-1)!;
  expect(synced.quoted_msg_id).toBe(soloMsg.id);
  expect(synced.content_md).toContain("v2.2 精炼同步卡片正文");
  expect(synced.content_md).not.toContain("长篇分析正文不要转发");
  await new Promise((r)=>setTimeout(r,40));
  expect(b.calls).toHaveLength(1);

  // Rejects excerpt with multiple source messages
  const badQuote=await request("POST",path+"/quote",{
    source_msg_ids:[card.id,soloMsg.id],targets:[],excerpt:"不应允许",
  });
  expect(badQuote.status).toBe(400);
});
