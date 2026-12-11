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

describe("loopback HTTP and WebSocket", () => {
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

  it("rejects early stop and cross-work control without interrupting another run", async () => {
    store.createWork({ id:"B", title:"另一个工作" });
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const runTurn = a.runTurn.bind(a);
    vi.spyOn(a, "runTurn").mockImplementation(async function* (input) { await gate; yield* runTurn(input); });
    a.enqueue("wait_for_stop");
    const { data } = await request("POST", path + "/messages", { mode:"room", room:"claude", content_md:"等待启动" });
    const suffix = "/runs/" + data.runs[0].id + "/stop";
    try {
      expect((await request("POST", "/api/works/B" + suffix)).status).toBe(404);
      const early = await request("POST", path + suffix); expect(early.status).toBe(409); expect(early.data.error).toContain("就绪");
    } finally { release(); }
    await vi.waitFor(() => expect(dbStatus()).toBe("running"));
    expect((await request("POST", path + suffix)).status).toBe(200);
    function dbStatus() { return store.getRun(data.runs[0].id)?.status; }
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

  it("returns all live runs even when more than 50 finished runs exist", async () => {
    const liveRun = store.createRun({ work_id: "A", room: "claude", agent_id: "claude", envelope_snapshot: "" });
    for (let i = 0; i < 55; i++) {
      const done = store.createRun({ work_id: "A", room: "codex", agent_id: "codex", envelope_snapshot: "" });
      store.updateRunStatus(done.id, "completed");
    }
    const { status, data } = await request("GET", path + "/runs");
    expect(status).toBe(200);
    expect(data.some((r: Run) => r.id === liveRun.id)).toBe(true);
    expect(data.length).toBe(51);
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

it("persists editable model lists and effort, rejects commands and unsupported effort",async () => {
  const route = "/api/config/agents/codex";
  const models = [{id:"custom",label:"Custom"}];
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(testConfig.dataDir, "missing-codex-home");
  try {
    expect((await request("PUT",route,{models,defaultEffort:"high"})).data.default_effort).toBe("high");
    expect((await request("GET",route+"/models")).data).toEqual(models);
    expect((await request("POST",route+"/models/sync")).data).toContainEqual(models[0]);
    expect((await request("PUT",route,{models,transport:{kind:"local"}})).status).toBe(400);
    expect((await request("PUT","/api/config/agents/deepseek",{defaultEffort:"high"})).status).toBe(422);
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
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
  expect((await secrets())[input.agent_id]).toEqual({apiKey:key,baseUrlOrigin:"https://example.com"});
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
  await vi.waitFor(async()=>expect((await read()).verdict).toBe("approved"));
  expect(b.calls[0].accessMode).toBe("read");
  expect(JSON.parse((await read()).evidence_json)[0].provenance).toBe("ai_tool");
  expect((await request("POST",sub+"/run-check",{command:"git status | echo ok",confirmed:true})).status).not.toBe(200);
  const measured=await request("POST",sub+"/run-check",{command:"git status --porcelain",confirmed:true});
  const evidence=JSON.parse(measured.data.evidence_json);
  expect(evidence[1]).toMatchObject({provenance:"system_exec",commit:target,exit_code:0,timed_out:false,output_sha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
  const independent=await request("PATCH",sub,{action:"retract_evidence",evidence_id:evidence[1].id,reason:"Later check withdrawn"});
  expect(independent.data.verdict).toBe("approved");
  const changed=await request("PATCH",sub,{action:"retract_evidence",evidence_id:evidence[0].id,reason:"Wrong assumption"});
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
