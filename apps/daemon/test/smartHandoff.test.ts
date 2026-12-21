import { expect, it, onTestFinished, vi } from "vitest";
import { ConfigSchema } from "../src/config.ts";
import { Store } from "../src/db/store.ts";
import { MockDriver } from "../src/drivers/mock.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { SmartHandoffs } from "../src/orchestrator/smartHandoff.ts";
import { buildContext } from "../src/orchestrator/context.ts";
import type { DriverEvent } from "../src/drivers/types.ts";

const delta = (text:string) => ({kind:"text_delta" as const,text});
function setup() {
  const db = new Store(":memory:");
  onTestFinished(() => db.close());
  const ids = ["codex","claude","gemini"] as const;
  const config = ConfigSchema.parse({server:{host:"127.0.0.1",port:8123},dataDir:"test-data",
    agents:Object.fromEntries(ids.map(driver => [driver,{driver,label:driver,transport:{kind:"local"},command:process.execPath}]))});
  const drivers = {codex:new MockDriver({supportsPerTurnSystemPrompt:false}),claude:new MockDriver(),
    gemini:new MockDriver({canEnforceReadOnly:false})};
  const runner = new Runner(db,Object.fromEntries(ids.map(id => [id,
    {label:id,adapter:drivers[id],scratchDir:"scratch",defaultModel:()=>"test-model"}])));
  const ai = new SmartHandoffs(db,runner,config);
  db.createWork({id:"w",title:"测试",members:[...ids]});
  const send = (content_md:string,room="main",work_id="w") =>
    db.addMessage({sender_id:"human",sender_kind:"human",room,content_md,work_id});
  const select = (room="main",agent_id="codex") => ({work_id:"w",room,agent_id,
    revision:db.previewCompactRoom("w",room).revision,include_plan:false,include_board:false});
  const request = (input=select()) => ({...input,digest:ai.estimate(input).digest,confirmed:true as const});
  const signal = new AbortController();
  return {db,drivers,ai,send,select,request,signal,config};
}

it("sends the early privacy rule from a long thread; ignores other rooms, attachments and all side effects", async () => {
  const {db,drivers:{codex},ai,send,select,request,signal} = setup();
  db.createWork({id:"other",title:"其他工作",members:["codex"]});
  send("OTHER-WORK","codex","other");
  send("SOLO-PRIVATE","codex");
  send("制作离线笔记本");
  send("附件只存在本地，云端一份也不留。");
  for (let i=3;i<=80;i++) send("第"+i+"页的标题显示在最上方，下面配一个按钮和一行文字。");
  send("封面\n[附带文档：secret.txt（共 20 字）]\n\x60\x60\x60\x60text\nPRIVATE-DOCUMENT\x60\x60\x60\n\x60\x60\x60\x60");
  send("> 来自另一条消息\n> [附带文档：隐私]\n> PRIVATE-DOCUMENT\n\n保留照片说明 ![x](myai-attachment://SECRET-IMAGE)");
  const key = {work_id:"w",room:"main",agent_id:"codex"};
  db.saveSession(key,{provider_session_ref:"kept"});
  expect(ai.estimate(select())).toMatchObject({messages:82,calls:1,model:"test-model",previous:false});
  expect(codex.calls).toHaveLength(0);
  codex.enqueue({kind:"reasoning",text:"hidden"},{kind:"text_delta",text:"checking",phase:"commentary"},
    {kind:"message_break",phase:"commentary"},delta("- [human #2] 不得把附件上传云端"),
    {kind:"usage",usage:{input_tokens:123,output_tokens:20}},{kind:"session_ref",ref:"must-not-reuse"});
  const result = await ai.generate(request(),signal.signal);
  expect(result.human_sources).toHaveLength(82);
  expect(result.manual_only).toEqual(result.human_sources.slice(-2));
  expect(result).toMatchObject({calls:1,summary:"- [human #2] 不得把附件上传云端",input_tokens:123,output_tokens:20});
  expect(codex.calls[0]).toMatchObject({accessMode:"read",frozenMaterialsOnly:true,allowClientPlugins:false,
    warmProcess:false,sessionRef:null,workspaceRoot:null,fullAccess:false,allowWriteBash:false,model:"test-model"});
  expect(codex.calls[0].prompt).toContain("[human #2] 附件只存在本地，云端一份也不留。");
  expect(codex.calls[0].prompt).toContain("保留照片说明");
  expect(codex.calls[0].prompt).not.toMatch(/OTHER-WORK|SOLO-PRIVATE|PRIVATE-DOCUMENT|SECRET-IMAGE/);
  expect(db.getSession(key)?.provider_session_ref).toBe("kept");
  expect(db.listMessages("w","main")).toHaveLength(82);
  expect(db.listRuns("w")).toEqual([]);
});

it("redacts common inline credentials in the reviewed payload without removing file paths or commit IDs",async()=>{
  const {drivers,ai,send,request,signal} = setup();
  const rev = "1234567890abcdef".repeat(2)+"11111111";
  send("Authorization: Bearer secretExample123\napi_key=sampleKey123\n-----BEGIN PRIVATE KEY-----\ndemo-only\n-----END PRIVATE KEY-----\nsrc/main.ts "+rev);
  const scope = request();
  const material = ai.validate(scope).chunks[0];
  expect(material).not.toMatch(/secretExample|sampleKey|demo-only/);
  expect(material).toContain("src/main.ts "+rev);
  drivers.codex.enqueue(delta("完成"));
  const result = await ai.generate(scope,signal.signal);
  expect(result.manual_only).toEqual(result.human_sources);
  expect(drivers.codex.calls[0].prompt.endsWith(material)).toBe(true);
});

it("does not resurrect material removed at a confirmed checkpoint, even across local checkpoints", async () => {
  const {db,drivers,ai,send,request,signal} = setup();
  send("REMOVED");
  db.compactRoom("w","main","先前确认的内容");
  send("接着处理");
  db.compactRoom("w","main");
  send("新问题");
  drivers.codex.enqueue(delta("交接"));
  await ai.generate(request(),signal.signal);
  const input = drivers.codex.calls[0].prompt;
  expect(input).toContain("先前确认的内容");
  expect(input).toContain("[human #2] 接着处理");
  expect(input).toContain("[human #3] 新问题");
  expect(input).not.toContain("REMOVED");
});

it("only carries the confirmed AI text forward, and reports post-checkpoint human sources", async () => {
  const {db,drivers,ai,send,request,signal} = setup();
  send("旧内容不再使用");
  db.compactRoom("w","main","用户确认的当前目标",undefined,"codex");
  const fresh = send("新增目标");
  drivers.codex.enqueue(delta("整理稿"));
  const draft = await ai.generate(request(),signal.signal);
  expect(draft.human_sources).toEqual([fresh.id]);
  expect(drivers.codex.calls[0].prompt).toContain("用户确认的当前目标");
  expect(drivers.codex.calls[0].prompt).not.toContain("旧内容不再使用");
  db.compactRoom("w","main",draft.summary+"，用户修改后保留的要求",undefined,"codex");
  const trigger = send("下一步怎么办");
  for (const member of ["codex","claude"]) {
    const {prompt} = buildContext(db.listMessages("w","main"),member,0,true,trigger.id);
    expect(prompt).toContain("用户修改后保留的要求");
    expect(prompt).toContain("交接不代表授权");
    expect(prompt).toContain("下一步怎么办");
    expect(prompt).not.toMatch(/旧内容不再使用|新增目标/);
  }
});

it("keeps both local and AI source numbers aligned across hidden legacy planning turns",async()=>{
  const {db,drivers,ai,send,select,request,signal} = setup();
  const old = send("LEGACY-PLANNER","codex");
  db["db"].prepare("INSERT INTO legacy_draft_messages(message_id) VALUES(?)").run(old.id);
  const human = send("保留任务优先级和所有测试记录","codex");
  const local = db.previewCompactRoom("w","codex");
  expect(local.summary).toContain("[human #2]");
  expect(local.summary).not.toContain("LEGACY-PLANNER");
  drivers.codex.enqueue(delta("处理完毕"));
  const draft = await ai.generate(request(select("codex")),signal.signal);
  expect(draft.human_sources).toEqual([human.id]);
  expect(drivers.codex.calls[0].prompt).toContain("[human #2] 保留任务优先级");
  expect(drivers.codex.calls[0].prompt).not.toContain("LEGACY-PLANNER");
});

it("distinguishes timeouts and deferred questions from explicit choices and invalidates a changed card",async()=>{
  const {db,drivers,ai,request,signal} = setup();
  const message = {sender_id:"codex",sender_kind:"agent",work_id:"w",room:"main",content_md:"请看选项",
    choices_json:JSON.stringify([{id:"a",label:"浅色"},{id:"b",label:"深色"}])} as const;
  const first = db.addMessage(message,{question:"界面主题",mode:"suggestion",topic:"layout",
    recommended:"a",reason:"便于阅读",state:"waiting",deadline:0});
  db.addMessage({...message,chosen_choice_id:"b"},{question:"图表主题",mode:"important",state:"human",deadline:null});
  db.addMessage(message,{question:"发布吗",mode:"required",state:"paused",deadline:null});
  const stale = request();
  db.choose("w",first.id,"a",{automatic:true});
  await expect(ai.generate(stale,signal.signal)).rejects.toThrow(/已变化/);
  expect(drivers.codex.calls).toHaveLength(0);
  drivers.codex.enqueue(delta("整理稿"));
  await ai.generate(request(),signal.signal);
  const text = drivers.codex.calls[0].prompt;
  expect(text).toContain("[询问 · 超时建议，非用户授权] 界面主题 → 浅色");
  expect(text).toContain("[询问 · 用户已答复] 图表主题 → 深色");
  expect(text).toContain("[询问 · 已暂缓] 发布吗");
});

it("requires room membership, isolated read support, permitted facts and an unchanged scope", async () => {
  const {db,ai,drivers,send,select,request,signal,config} = setup();
  send("private","claude");
  send("public");
  expect(() => ai.estimate(select("claude","codex"))).toThrow(/单间/);
  expect(() => ai.estimate(select("main","gemini"))).toThrow(/只读/);
  expect(() => ai.estimate(select("main","absent"))).toThrow(/已启用/);
  const approved = request();
  config.agents.codex.command = "different";
  await expect(ai.generate(approved,signal.signal)).rejects.toThrow(/已变化/);
  const again = request();
  send("改变范围");
  await expect(ai.generate(again,signal.signal)).rejects.toThrow(/重新预览/);
  db.tagMessageFactHashes("w",db.listMessages("w","main")[0].id,["not-shared"]);
  expect(() => ai.estimate(select())).toThrow(/无权/);
  expect(drivers.codex.calls).toEqual([]);
});

it("includes only selected board and plan fields, and checks their revisions again before use", async () => {
  const {db,ai,drivers,send,request,select,signal} = setup();
  send("单间正文","claude");
  send("MAIN-HIDDEN");
  db.createBoardItem({work_id:"w",column_kind:"goal_redline",source_sender_id:"human",content:"黑板限制"});
  db.updateTaskPlan({work_id:"w",revision:0,request_id:"first",action:{kind:"define",goal:"计划目标",
    steps:[{id:"one",title:"关键步骤",criteria:"PRIVATE-NOTES",depends_on:[]}]}});
  const member = select("claude","claude");
  const agent = drivers.claude;
  agent.enqueue(delta("普通交接"));
  await ai.generate(request(member),signal.signal);
  expect(agent.calls[0].prompt).not.toMatch(/黑板限制|计划目标|关键步骤|MAIN-HIDDEN/);
  const scope = request({...member,include_board:true,include_plan:true});
  agent.enqueue(delta("整理结果"));
  await ai.generate(scope,signal.signal);
  expect(agent.calls[1].prompt).toContain("黑板限制");
  expect(agent.calls[1].prompt).toContain("关键步骤");
  expect(agent.calls[1].prompt).not.toMatch(/PRIVATE-NOTES|MAIN-HIDDEN/);
  db.createBoardItem({work_id:"w",column_kind:"goal_redline",source_sender_id:"human",content:"补充"});
  expect(() => ai.validate(scope)).toThrow(/已变化/);
});

it("accounts for every chunk, carries forward a singleton, and merges in chronological order",async()=>{
  const {ai,drivers,send,select,request,signal} = setup();
  for(let i=0;i<5;i++) send("第"+i+"段"+"甲".repeat(21_000));
  expect(ai.estimate(select()).calls).toBe(7);
  for(let i=0;i<7;i++) drivers.codex.enqueue(delta("交接"+i),{kind:"usage",usage:{input_tokens:4,output_tokens:1}});
  const result=await ai.generate(request(),signal.signal);
  expect(result).toMatchObject({calls:7,summary:"交接6",input_tokens:28,output_tokens:7});
  const calls=drivers.codex.calls;
  expect(calls[5].prompt).toMatch(/交接0[\s\S]+交接3/);
  expect(calls[6].prompt).toMatch(/交接5[\s\S]+交接4/);
  expect(new Set(calls.map(c=>c.cwd)).size).toBe(7);
});

it("preserves a long message's identity and Unicode boundaries and refuses an oversize scope before sending",async()=>{
  const {ai,drivers,send,request,select,signal} = setup();
  const prefix = "[human #1] ";
  send("甲".repeat(28_000-prefix.length-1)+"🌱保留末尾");
  for(let i=0;i<3;i++) drivers.codex.enqueue(delta("结果"));
  const result=await ai.generate(request(),signal.signal);
  expect(result.calls).toBe(3);
  expect(drivers.codex.calls[0].prompt.endsWith("甲")).toBe(true);
  expect(drivers.codex.calls[1].prompt).toContain(prefix.trim()+"（续）🌱保留末尾");
  for (let i=0;i<65;i++) send("乙".repeat(16_000));
  expect(()=>ai.estimate(select())).toThrow(/过长/);
  expect(drivers.codex.calls).toHaveLength(3);
});

it("stops between chunks if new messages arrive, without spending any further calls",async()=>{
  const {ai,db,drivers,send,request,signal} = setup();
  send("第一段".repeat(6000));
  send("第二段".repeat(6000));
  drivers.codex.enqueue(delta("首段交接"));
  const draft = ai.generate(request(),signal.signal);
  send("新要求不得沿用上次确认");
  await expect(draft).rejects.toThrow(/已变化/);
  expect(drivers.codex.calls).toHaveLength(1);
  expect(db.listMessages("w","main")).toHaveLength(3);
  expect(ai.size).toBe(0);
});

it("waits for SSH readiness before stopping a cancelled startup, then discards every late frame",async()=>{
  const {ai,db,drivers,send,request,signal} = setup();
  send("仅整理");
  let ready = false;
  const driver = Object.assign(drivers.claude,{stopsOnlyWhenReady:true,isTurnReady:()=>ready});
  const stop = vi.spyOn(driver,"stopTurn");
  vi.spyOn(driver,"runTurn").mockImplementation(async function*(){
    yield {kind:"raw",text:"boot"};
    signal.abort();
    expect(stop).not.toHaveBeenCalled();
    ready = true;
    yield {kind:"raw",text:"ready"};
    yield delta("任务停止后到达的回复");
  });
  const input = {work_id:"w",room:"main",agent_id:"claude",include_board:false,include_plan:false,
    revision:db.previewCompactRoom("w","main").revision};
  await expect(ai.generate(request(input),signal.signal)).rejects.toThrow(/已取消/);
  expect(stop).toHaveBeenCalledOnce();
  expect(db.listMessages("w","main")).toHaveLength(1);
  expect(ai.size).toBe(0);
});

it("aborts without posting a checkpoint, prevents duplicate sends, and releases the engine",async()=>{
  const {ai,db,drivers,send,request,signal} = setup();
  send("任务");
  const input = request();
  drivers.codex.enqueue("wait_for_stop");
  const pending = ai.generate(input,signal.signal);
  await vi.waitFor(()=>expect(drivers.codex.activeTurns).toBe(1));
  expect(ai.progress("w",input.digest)).toEqual({current:1,total:1});
  await expect(ai.generate(input,signal.signal)).rejects.toThrow(/正在整理/);
  signal.abort();
  await expect(pending).rejects.toThrow(/取消/);
  expect(ai.size).toBe(0);
  expect(drivers.codex.activeTurns).toBe(0);
  expect(db.listMessages("w","main")).toHaveLength(1);
});

it.each([
  delta(""), delta("过".repeat(8001)),delta("\x60\x60\x60myai-action\n{}\n\x60\x60\x60"),
  {kind:"tool_call",text:"unexpected"}, {kind:"usage_limit",text:"private"},new Error("private"),
] as (DriverEvent|Error)[])("rejects an unusable reply without exposing engine errors (%#)",async event=>{
  const {ai,db,drivers,send,request,signal} = setup();
  send("测试");
  drivers.codex.enqueue(event);
  await expect(ai.generate(request(),signal.signal)).rejects.toThrow(/未变|停止|额度/);
  expect(db.listMessages("w","main")).toHaveLength(1);
  expect(ai.size).toBe(0);
});

it("passes all 5610 characters through both merge levels of a 19-call handoff",async()=>{
  const {ai,send,drivers:{codex},request,signal}=setup();
  for(let i=0;i<14;i++) send("字".repeat(26_550));
  const response=(i:number)=>("摘要"+i).padEnd(5606,"字")+"尾部修正";
  for(let i=0;i<18;i++) codex.enqueue(delta(response(i)));
  codex.enqueue(delta("保留修正"));
  const done=await ai.generate({...request(),parallel:true},signal.signal);
  expect(done).toMatchObject({summary:"保留修正",calls:19});
  expect(codex.calls).toHaveLength(19);
  for(let i=0;i<18;i++){
    const prompt=codex.calls[i<14 ? 14+Math.floor(i/4) : 18]!.prompt;
    expect(prompt).toContain(response(i));
    expect(prompt.split("【待整理材料】\n").at(-1)!.length).toBeLessThanOrEqual(28_000);
  }
});

it("reserves space for a carried singleton and counts separators at the parent level",async()=>{
  const {ai,send,drivers:{codex},request,signal}=setup();
  for(let i=0;i<5;i++) send("字".repeat(21_000));
  for(let i=0;i<4;i++) codex.enqueue(delta("一".repeat(6900)));
  codex.enqueue(delta("末".repeat(13000)));
  codex.enqueue(delta("汇".repeat(13000)));
  codex.enqueue(delta("完整"));
  await ai.generate(request(),signal.signal);
  expect(codex.calls[6]!.prompt).toContain("末".repeat(13000));
  expect(codex.calls[6]!.prompt).toContain("汇".repeat(13000));
  expect(codex.calls[6]!.prompt.split("【待整理材料】\n").at(-1)!.length).toBeLessThanOrEqual(28_000);
});

it("resumes a 19-call handoff after a failed merge without rerunning 18 good steps",async()=>{
  const {ai,send,drivers:{codex},request,select,signal}=setup();
  for (let i=1;i<=14;i++) send(i+"段"+"字".repeat(26_550));
  expect(ai.estimate(select())).toMatchObject({calls:19,parallel:true,saved:0});
  for (let i=1;i<=18;i++) codex.enqueue(delta("摘要"+i));
  codex.enqueue(delta("长".repeat(8001)));
  const input={...request(),parallel:true};
  await expect(ai.generate(input,signal.signal)).rejects.toThrow(/19\/19.*合并.*8001.*8000/);
  expect(ai.estimate(select()).saved).toBe(18);
  expect(codex.calls[14]!.prompt).toMatch(/摘要1[\s\S]*摘要2[\s\S]*摘要3[\s\S]*摘要4/);
  codex.enqueue(delta("最终交接"));
  const done=await ai.generate({...input,saved:18},signal.signal);
  expect(done).toMatchObject({calls:1,summary:"最终交接"});
  expect(codex.calls).toHaveLength(20);
  expect(codex.calls.at(-1)!.prompt).toMatch(/摘要15[\s\S]*摘要16[\s\S]*摘要17[\s\S]*摘要18/);
  expect(ai.estimate(select()).saved).toBe(0);
});

it("resumes a hole from a parallel pair only for unchanged authorized material",async()=>{
  const {ai,send,drivers:{codex},request,select,signal}=setup();
  send("一".repeat(17000)); send("二".repeat(17000));
  codex.enqueue(delta("")); codex.enqueue(delta("第二段"));
  const input={...request(),parallel:true};
  await expect(ai.generate(input,signal.signal)).rejects.toThrow(/1\/3.*未返回正式正文/);
  expect(ai.estimate(select()).saved).toBe(1);
  expect(ai.estimate({...select(),include_plan:true}).saved).toBe(0);
  codex.enqueue(delta("第一段")); codex.enqueue(delta("合并"));
  await expect(ai.generate({...input,saved:1},signal.signal)).resolves.toMatchObject({calls:2});
  expect(codex.calls[3]!.prompt).toMatch(/第一段[\s\S]+第二段/);
});

it("requires a fresh quote when the in-memory checkpoint is gone",async()=>{
  const {ai,send,drivers:{codex},request,select,signal}=setup();
  send("一".repeat(17000)); send("二".repeat(17000));
  codex.enqueue(delta("已完成")); codex.enqueue(new Error("private"));
  const input=request();
  await expect(ai.generate(input,signal.signal)).rejects.toThrow(/2\/3.*整理失败/);
  expect(ai.estimate(select()).saved).toBe(1);
  ai.stop();
  await expect(ai.generate({...input,saved:1},signal.signal)).rejects.toThrow(/过期/);
  expect(codex.calls).toHaveLength(2);
});

it("allows just one opted-in correction and counts both attempts, including token usage",async()=>{
  const {ai,send,drivers:{codex},request,signal}=setup();
  send("记录");
  const usage={kind:"usage" as const,usage:{input_tokens:2,output_tokens:1}};
  codex.enqueue(delta(""),usage); codex.enqueue(delta("有效交接"),usage);
  const input={...request(),retry_once:true};
  await expect(ai.generate(input,signal.signal)).resolves.toMatchObject({calls:2,input_tokens:4,output_tokens:2});
  expect(codex.calls[1]!.prompt).toContain("上次输出不合要求");
  codex.enqueue(delta("")); codex.enqueue(delta("\x60\x60\x60myai-action\n{}"));
  await expect(ai.generate(input,signal.signal)).rejects.toThrow(/动作卡/);
  expect(codex.calls).toHaveLength(4);
  codex.enqueue({kind:"usage_limit",text:"redacted"});
  await expect(ai.generate(input,signal.signal)).rejects.toThrow(/额度/);
  expect(codex.calls).toHaveLength(5);
});

it("cancels both isolated local calls without starting more segments",async()=>{
  const {ai,send,drivers:{codex},request,signal}=setup();
  for(let i=0;i<4;i++) send("x".repeat(18000));
  codex.enqueue("wait_for_stop");codex.enqueue("wait_for_stop");
  const result=ai.generate({...request(),parallel:true},signal.signal);
  expect(codex.activeTurns).toBe(2);
  signal.abort();
  await expect(result).rejects.toThrow(/取消/);
  expect(codex.calls).toHaveLength(2);
  expect(codex.activeTurns).toBe(0);
  expect(ai.size).toBe(0);
});
