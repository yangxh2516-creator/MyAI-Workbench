import { mkdtemp, readFile, realpath, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeWorkspaceTool } from "../src/drivers/workspace-files.ts";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach,expect,it,vi } from "vitest";
import { OpenAiDriver } from "../src/drivers/openai.ts";
import { childEnv } from "../src/drivers/spawn.ts";
import type { AgentConfig } from "../src/config.ts";
import type { TurnInput } from "../src/drivers/types.ts";
import { Store } from "../src/db/store.ts";
import { Runner } from "../src/orchestrator/runner.ts";
const agent:AgentConfig = {driver:"openai-api",enabled:true,label:"Test",defaultModel:"test",transport:{kind:"api",baseUrl:"https://example.org/v1"}};
const driver = new OpenAiDriver(agent,()=>"test-key");
const turn:TurnInput = {runId:"test",cwd:"",accessMode:"read",model:null,effort:null,sessionRef:null,systemPrompt:"",prompt:"hi"};
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();vi.useRealTimers();});
it("keeps reasoning only in run events and sends the file limitation even in L0",async () => {
  const frames = [
    {choices:[{delta:{reasoning_content:"private-thought"}}]},
    {choices:[{delta:{content:"公开回答"},finish_reason:"stop"}]},
    {choices:[],usage:{prompt_tokens:13,completion_tokens:7,completion_tokens_details:{reasoning_tokens:5}}},
  ];
  const sse = frames.map(f => "data: "+JSON.stringify(f)+"\r\n\r\n").join("")+"data: [DONE]\n\n";
  const fetcher = vi.fn(async () => new Response(sse));
  vi.stubGlobal("fetch",fetcher);
  const db = new Store(":memory:",["test"]);
  try {
    db.createWork({id:"w",title:"L0",rigor_level:"L0"});
    const runner = new Runner(db,{test:{label:"Test",adapter:driver,scratchDir:"F:/scratch"}});
    for(let i=0;i<2;i++) {
      const {run,message} = await runner.dispatch({work_id:"w",room:"test",agent_id:"test"}).done;
      expect(run.status).toBe("completed");
      expect(message?.content_md).toBe("公开回答");
      expect(db.listRunEvents(run.id).filter(e=>e.event_kind==="reasoning")).toHaveLength(1);
      expect(JSON.parse(run.usage_json)).toEqual({input_tokens:13,output_tokens:7,reasoning_tokens:5});
      expect(run.envelope_snapshot).toContain("你无法读取或修改本地工作目录");
    }
    expect(fetcher).toHaveBeenCalledWith("https://example.org/v1/chat/completions",expect.objectContaining({
      redirect:"error",body:expect.not.stringContaining("private-thought"),
    }));
  } finally {db.close();}
});
it.each([401,403,402,429])("maps HTTP %i without exposing upstream error bodies",async status => {
  const fetcher = vi.fn(async ()=>new Response("sensitive response",{status}));
  vi.stubGlobal("fetch",fetcher);
  const collect = (async () => { const events = []; for await (const e of driver.runTurn(turn)) events.push(e); return events; })();
  if ([401,403].includes(status)) {
    const err = await collect.catch(e => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("鉴权失败");
    expect((err as Error).message).not.toContain("sensitive response");
  }
  else expect((await collect).at(-1)).toMatchObject({kind:"usage_limit",text:status===402?"账户余额不足":"请求已触及额度限制"});
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("redacts echoed credentials (including 1-3 char keys and non-message JSON tokens) in disk-persisted SQLite runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "myai-openai-redact-"));
  const dbPath = join(dir, "myai.db");
  const longSecret = "sk-synthetic-secret-9876543210";
  const shortSecret = "k9!";
  let currentSecret = longSecret;
  const secretDriver = new OpenAiDriver(agent, () => currentSecret);
  const db = new Store(dbPath, ["test"]);
  let authId = "", longBadId = "", shortBadId = "", jsonNoMsgId = "", rawDumpId = "";
  try {
    db.createWork({ id: "w", title: "Redact", rigor_level: "L0" });
    const runner = new Runner(db, { test: { label: "Test", adapter: secretDriver, scratchDir: join(dir, "scratch") } });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: `Invalid key ${longSecret}` } }), { status: 401 })));
    authId = (await runner.dispatch({ work_id: "w", room: "test", agent_id: "test" }).done).run.id;

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: "model_retired", message: `Model retired for Bearer ${longSecret}` } }), { status: 400 })));
    longBadId = (await runner.dispatch({ work_id: "w", room: "test", agent_id: "test" }).done).run.id;

    currentSecret = shortSecret;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: `Rejected credential ${shortSecret} on endpoint` } }), { status: 500 })));
    shortBadId = (await runner.dispatch({ work_id: "w", room: "test", agent_id: "test" }).done).run.id;

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { code: "invalid_model", type: "invalid_request_error" },
      token: "other-gateway-token-777",
      secret: "other-secret-888",
    }), { status: 404 })));
    jsonNoMsgId = (await runner.dispatch({ work_id: "w", room: "test", agent_id: "test" }).done).run.id;

    vi.stubGlobal("fetch", vi.fn(async () => new Response(`<html>Gateway dump token=raw-proxy-tok-555 key=${shortSecret}</html>`, { status: 502 })));
    rawDumpId = (await runner.dispatch({ work_id: "w", room: "test", agent_id: "test" }).done).run.id;
  } finally {
    db.close();
  }

  const reopened = new Store(dbPath, ["test"]);
  try {
    const authRun = reopened.getRun(authId)!;
    expect(authRun.error_text).toContain("鉴权失败");
    expect(authRun.error_text).not.toContain(longSecret);

    const longBadRun = reopened.getRun(longBadId)!;
    expect(longBadRun.error_text).toContain("model_retired");
    expect(longBadRun.error_text).toContain("Model retired");
    expect(longBadRun.error_text).not.toContain(longSecret);

    const shortBadRun = reopened.getRun(shortBadId)!;
    expect(shortBadRun.error_text).toContain("Rejected credential ***");
    expect(shortBadRun.error_text).not.toContain(shortSecret);

    const jsonNoMsgRun = reopened.getRun(jsonNoMsgId)!;
    expect(jsonNoMsgRun.error_text).toContain("invalid_model");
    expect(jsonNoMsgRun.error_text).not.toContain("other-gateway-token-777");
    expect(jsonNoMsgRun.error_text).not.toContain("other-secret-888");

    const rawDumpRun = reopened.getRun(rawDumpId)!;
    expect(rawDumpRun.error_text).toBe("API 请求失败（HTTP 502）");
    expect(rawDumpRun.error_text).not.toContain("raw-proxy-tok-555");
    expect(rawDumpRun.error_text).not.toContain(shortSecret);
  } finally {
    reopened.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("retries a 400 once without stream_options and preserves the envelope and cancellation signal", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, {status: 400}))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'));
  vi.stubGlobal("fetch", fetcher);
  const events = [];
  for await (const event of driver.runTurn({...turn, systemPrompt: "  规则\n"})) events.push(event);
  expect(events).toEqual([{kind: "turn_started"}, {kind: "text_delta", text: "OK"}]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [[url, first], [retryUrl, second]] = fetcher.mock.calls;
  const commonBody = {model: "test", stream: true, messages: [
    {role: "system", content: "  规则\n"}, {role: "user", content: "hi"},
  ]};
  const firstBody = JSON.parse(String(first?.body));
  const secondBody = JSON.parse(String(second?.body));
  expect(firstBody).toMatchObject({...commonBody, stream_options: {include_usage: true}});
  expect(secondBody).toMatchObject(commonBody);
  expect(secondBody).not.toHaveProperty("stream_options");
  expect(firstBody.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(["search_web", "fetch_webpage"]);
  expect(retryUrl).toBe(url);
  expect(second?.signal).toBe(first?.signal);
  expect(second).toMatchObject({headers: first?.headers, method: "POST", redirect: "error"});
});

it("reports the second HTTP 400 without further retries", async () => {
  const fetcher = vi.fn(async () => new Response(null, {status: 400}));
  vi.stubGlobal("fetch", fetcher);
  const stream = driver.runTurn(turn);
  await stream.next();
  await expect(stream.next()).rejects.toThrow("HTTP 400");
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each([false,true])("aborts stalled streams (received first frame: %s)", async first => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (_url:string,{signal}:{signal:AbortSignal}) => new Response(new ReadableStream({
    start(stream) {
      const data = first ? 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n' : ': heartbeat\n\n';
      stream.enqueue(new TextEncoder().encode(data));
      signal.addEventListener("abort",()=>stream.error(signal.reason));
    },
  })));
  const it = driver.runTurn(turn);
  await it.next();
  if (first) await it.next();
  const failed = expect(it.next()).rejects.toThrow("超时");
  await vi.advanceTimersByTimeAsync(first ? 120000 : 60000);
  await failed;
});
it("filters built-in and configured credentials case-insensitively",()=>{
  for(const name of ["DEEPSEEK_API_KEY","MOONSHOT_API_KEY","KIMI_API_KEY","CUSTOM_TOKEN"]) vi.stubEnv(name,"example");
  const env = childEnv(["custom_token"]);
  for(const name of ["DEEPSEEK_API_KEY","MOONSHOT_API_KEY","KIMI_API_KEY","CUSTOM_TOKEN"]) expect(env[name]).toBeUndefined();
});

it("reads split UTF-8 SSE frames from a loopback OpenAI-compatible endpoint",async () => {
  let received = "";
  const server = createServer(async (req,res) => {
    for await (const bytes of req) received += bytes.toString();
    if (req.url !== "/v1/chat/completions" || req.headers.authorization !== "Bearer fixture") {
      res.writeHead(401).end(); return;
    }
    res.writeHead(200,{"content-type":"text/event-stream"});
    const frame = Buffer.from('data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
    const split = frame.indexOf("你")+1;
    res.write(frame.subarray(0,split));
    setImmediate(()=>res.end(frame.subarray(split)));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const baseUrl = "http://127.0.0.1:"+(server.address() as AddressInfo).port+"/v1";
    const adapter = new OpenAiDriver({...agent,transport:{kind:"api",baseUrl}},()=>"fixture");
    const events = [];
    for await (const e of adapter.runTurn(turn)) events.push(e);
    expect(events).toContainEqual({kind:"text_delta",text:"你好"});
    const receivedBody = JSON.parse(received);
    expect(receivedBody).toMatchObject({model:"test",stream:true,stream_options:{include_usage:true},
      messages:[{role:"user",content:turn.prompt}]});
    expect(receivedBody.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(["search_web", "fetch_webpage"]);
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});

function responseFrames(frames:object[]) {
  return new Response(frames.map(frame => "data: "+JSON.stringify(frame)+"\n\n").join("")+"data: [DONE]\n\n");
}
function toolFrame(name:string,args:object,id:string,content="") {
  const argsText = JSON.stringify(args);
  return responseFrames([
    {choices:[{delta:{content,tool_calls:[{index:0,id,type:"function",function:{name,arguments:argsText.slice(0,3)}}]}}]},
    {choices:[{delta:{tool_calls:[{index:0,function:{arguments:argsText.slice(3)}}]},finish_reason:"tool_calls"}]},
    {choices:[],usage:{prompt_tokens:10,completion_tokens:2}},
  ]);
}

it("runs streamed tools under the Runner write snapshot and totals usage across requests",async () => {
  const root = await mkdtemp(join(tmpdir(),"myai-api-files-"));
  const db = new Store(":memory:",["test"]);
  try {
    execFileSync("git",["init","-q",root],{windowsHide:true});
    db.createWork({id:"w",title:"Workspace",root_path:root,members:["test"]});
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(toolFrame("write_file",{path:"src/a.txt",content:"one\ntwo\n"},"a"))
      .mockResolvedValueOnce(toolFrame("edit_file",{path:"src/a.txt",old_string:"two",new_string:"three"},"b"))
      .mockResolvedValueOnce(toolFrame("read_file",{path:"src/a.txt",start_line:2,end_line:2},"c"))
      .mockResolvedValueOnce(responseFrames([{choices:[{delta:{content:"done"},finish_reason:"stop"}],usage:{prompt_tokens:4,completion_tokens:1}}]));
    vi.stubGlobal("fetch",fetcher);
    const runner = new Runner(db,{test:{label:"API",adapter:driver,scratchDir:root}});
    const {run,message} = await runner.dispatch({work_id:"w",room:"test",agent_id:"test",access_mode:"write"}).done;
    expect(run.status,run.error_text ?? "").toBe("completed");
    expect(message?.run_id).toBe(run.id);
    expect(JSON.parse(run.usage_json)).toEqual({input_tokens:34,output_tokens:7,context_tokens:4});
    expect(JSON.parse(db.getSnapshot("w",run.id)!.changed_files_json)).toEqual(["src/a.txt"]);
    const last = JSON.parse(String(fetcher.mock.calls[3][1]?.body));
    expect(last.messages.at(-1)).toEqual({role:"tool",tool_call_id:"c",content:"three\n"});
    expect(last.messages.at(-2).tool_calls[0].function.name).toBe("read_file");
  } finally { db.close(); await rm(root,{recursive:true,force:true}); }
});

it("shortens older large retrievals after three intact rounds without breaking tool pairs", async () => {
  const root = await mkdtemp(join(tmpdir(),"myai-api-rollover-"));
  try {
    const content = "start" + "x".repeat(30000) + "end";
    await writeFile(join(root, "large.txt"), content);
    const fetcher = vi.fn<typeof fetch>();
    for (const id of ["a","b","c","d"]) fetcher.mockResolvedValueOnce(toolFrame("read_file",{path:"large.txt"},id));
    fetcher.mockResolvedValueOnce(responseFrames([{choices:[{delta:{content:"done"},finish_reason:"stop"}]}]));
    vi.stubGlobal("fetch",fetcher);
    for await (const _ of driver.runTurn({...turn, workspaceRoot:root})) { /* drain */ }
    const results = (i:number) => JSON.parse(String(fetcher.mock.calls[i]![1]?.body)).messages
      .filter((m:{role:string}) => m.role === "tool") as {tool_call_id:string;content:string}[];
    expect(results(3)[0]!.content).toBe(content);
    expect(results(4).map(m => m.tool_call_id)).toEqual(["a","b","c","d"]);
    expect(results(4)[0]!.content).toMatch(/^start.*已缩短.*end$/s);
    expect(results(4)[0]!.content.length).toBeLessThan(1024);
    expect(results(4).slice(1).every(m => m.content === content)).toBe(true);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("restricts tools to bound, opted-in workspaces and enforces read-only calls",async () => {
  const root = await mkdtemp(join(tmpdir(),"myai-api-read-"));
  try {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(toolFrame("write_file",{path:"no.txt",content:"no"},"x"))
      .mockResolvedValueOnce(responseFrames([{choices:[{delta:{content:"denied"}}]}]))
      .mockResolvedValueOnce(responseFrames([]));
    vi.stubGlobal("fetch",fetcher);
    const config = {...agent};
    const api = new OpenAiDriver(config,()=>"test");
    for await (const _ of api.runTurn({...turn,workspaceRoot:root})) { /* drain */ }
    const request = (i:number) => JSON.parse(String(fetcher.mock.calls[i][1]?.body));
    expect(request(0).tools.map((t:{function:{name:string}}) => t.function.name)).toEqual(["list_files","read_file","grep_files","search_web","fetch_webpage"]);
    expect(request(1).messages.at(-1).content).toContain("unavailable");
    await expect(readFile(join(root,"no.txt"))).rejects.toMatchObject({code:"ENOENT"});
    config.allowWorkspaceFiles = false;
    expect(api.capabilities.canAccessLocalFiles).toBe(false);
    for await (const _ of api.runTurn({...turn,accessMode:"write",workspaceRoot:root})) { /* drain */ }
    expect(request(2).tools.map((t:{function:{name:string}}) => t.function.name)).toEqual(["search_web","fetch_webpage"]);
    // Blind mode must expose zero tools (not even fetch_webpage)
    fetcher.mockResolvedValueOnce(responseFrames([{choices:[{delta:{content:"blind-ok"}}]}]));
    for await (const _ of api.runTurn({...turn,frozenMaterialsOnly:true,workspaceRoot:root})) { /* drain */ }
    expect(request(3)).not.toHaveProperty("tools");
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("bounds searches and reads, and rejects traversal and linked subdirectories",async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(),"myai-api-path-")));
  const root = join(parent,"root"), outside = join(parent,"outside");
  const run = (name:string,args:object) => executeWorkspaceTool(root,true,name,args,new AbortController().signal);
  try {
    await mkdir(root); await mkdir(outside);
    await writeFile(join(outside,"secret"),"private");
    await symlink(outside,join(root,"linked"),"junction");
    await writeFile(join(root,"text"),"hello\n".repeat(8000));
    expect(JSON.parse(await run("list_files",{}))).toEqual(["text"]);
    expect(JSON.parse(await run("grep_files",{query:"hello"}))).toHaveLength(50);
    expect(Buffer.byteLength(await run("read_file",{path:"text"}))).toBe(32768);
    for (const path of ["../outside/secret","linked/secret"]) {
      await expect(run("read_file",{path})).rejects.toThrow();
      await expect(run("write_file",{path,content:"changed"})).rejects.toThrow();
      await expect(run("edit_file",{path,old_string:"private",new_string:"changed"})).rejects.toThrow();
    }
    expect(await readFile(join(outside,"secret"),"utf8")).toBe("private");
  } finally { await rm(parent,{recursive:true,force:true}); }
});

it("stops at twelve requests and can cancel before executing a streamed tool",async () => {
  const root = await mkdtemp(join(tmpdir(),"myai-api-stop-"));
  try {
    const fetcher = vi.fn(async () => toolFrame("list_files",{},"list"));
    vi.stubGlobal("fetch",fetcher);
    const collect = async () => { for await (const _ of driver.runTurn({...turn,workspaceRoot:root})) {} };
    await expect(collect()).rejects.toThrow("round limit");
    expect(fetcher).toHaveBeenCalledTimes(12);
    fetcher.mockImplementation(async () => toolFrame("write_file",{path:"never",content:"stop"},"write"));
    const stream = driver.runTurn({...turn,workspaceRoot:root,accessMode:"write"});
    for await (const event of stream) {
      if (event.kind !== "tool_call") continue;
      await driver.stopTurn(turn.runId);
      await expect(stream.next()).rejects.toThrow();
      break;
    }
    await expect(readFile(join(root,"never"))).rejects.toMatchObject({code:"ENOENT"});
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("filters credential names before discovery, search, reads and writes",async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(),"myai-file-policy-")));
  const run = (name:string,args:object) => executeWorkspaceTool(root,true,name,args,new AbortController().signal);
  try {
    const blocked = [".claude/config",".codex/config",".gemini/config","secrets.json",".npmrc",".git-credentials","cert.pfx",".env",".env.prod","TLS.PEM","app.key","cert.p12","id_rsa.pub","id_ed25519",".ssh/config"];
    for (const dir of [".ssh",".claude",".codex",".gemini"]) await mkdir(join(root,dir));
    for (const path of [".mcp.json",".vscode/tasks.json"]) await expect(run("write_file",{path,content:"x"})).rejects.toThrow();
    for (const path of blocked) {
      await writeFile(join(root,path),"private-marker");
      await expect(run("read_file",{path})).rejects.toThrow();
      await expect(run("edit_file",{path,old_string:"private-marker",new_string:"X"})).rejects.toThrow();
      await expect(run("write_file",{path,content:"X"})).rejects.toThrow();
    }
    for (const path of [".env.example",".env.sample"]) {
      await run("write_file",{path,content:"public"});
      expect(await run("read_file",{path})).toBe("public");
    }
    expect(JSON.parse(await run("list_files",{}))).toEqual([".env.example",".env.sample"]);
    expect(JSON.parse(await run("grep_files",{query:"private-marker"}))).toEqual([]);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it.each([["before","after",1],["","after",0],["before","",0]] as const)("separates only adjacent rounds with text (%s,%s)",async (before,after,count) => {
  const root = await mkdtemp(join(tmpdir(),"myai-break-"));
  try {
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(toolFrame("list_files",{},"a",before)).mockResolvedValueOnce(responseFrames([{choices:[{delta:{content:after}}]}])));
    const events = [];
    for await (const event of driver.runTurn({...turn,workspaceRoot:root})) events.push(event.kind);
    expect(events.filter(e=>e==="message_break")).toHaveLength(count);
  } finally {await rm(root,{recursive:true,force:true});}
});
