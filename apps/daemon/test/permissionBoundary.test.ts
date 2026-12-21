import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/db/store.ts";
import { MockDriver } from "../src/drivers/mock.ts";
import { GeminiDriver } from "../src/drivers/gemini.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { createServer } from "../src/server.ts";
import { addPresets, loadConfig } from "../src/config.ts";

let db: Store;
let claude: MockDriver;
let codex: MockDriver;
let runner: Runner;
let dir: string;
let url: string;
let service: ReturnType<typeof createServer>;

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, {
    method,
    headers: {
      "X-MyAI-Token": service.token,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: res.status === 204 ? null : await res.json() };
}

beforeEach(async () => {
  const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
  dir = mkdtempSync(join(tmpdir(), "myai-perm-boundary-"));
  config.dataDir = join(dir, "private");
  mkdirSync(config.dataDir, { recursive: true });
  const workDir = join(dir, "repo");
  mkdirSync(workDir, { recursive: true });
  addPresets(config);
  delete config.agents.gemini;
  config.server.port = 0;
  db = new Store(":memory:");
  claude = new MockDriver();
  codex = new MockDriver();
  const apiDriver = new MockDriver({ authKind: "api_key", canAccessLocalFiles: false, supportedEfforts: [] });
  runner = new Runner(db, {
    claude: { adapter: claude, label: "Claude", scratchDir: dir },
    codex: { adapter: codex, label: "Codex", scratchDir: dir },
    deepseek: { adapter: apiDriver, label: "DeepSeek", scratchDir: dir, enabled: () => config.agents.deepseek.enabled },
  });
  service = createServer({ config, store: db, runner, drivers: { claude, codex, deepseek: apiDriver, kimi: apiDriver } });
  const address = await service.listen();
  url = "http://" + address.address + ":" + address.port;
});

afterEach(async () => {
  await service.close();
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

it("P1#1: aborts queued workspace_write run when work is downgraded to read_only before dequeue", async () => {
  const work = (await api("POST", "/api/works", { title: "Downgrade", members: ["claude", "codex"], write_policy: "workspace_write" })).data;
  const firstMsg = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "hold" });
  const secondMsg = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "write later" });

  claude.enqueue("wait_for_stop");
  const held = runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: firstMsg.id, access_mode: "read" });
  const queued = runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: secondMsg.id, access_mode: "write" });

  // Downgrade work to read_only while second run is still queued
  const patched = await api("PATCH", `/api/works/${work.id}`, { changes: { write_policy: "read_only" } });
  expect(patched.status).toBe(200);
  expect(patched.data.write_policy).toBe("read_only");

  await runner.stopAndWait(held.id);
  const res = await queued.done;
  expect(res.run.status).toBe("failed");
  expect(res.run.error_text).toContain("仅可查看");
  // The queued write run must NEVER have invoked the driver
  expect(claude.calls).toHaveLength(1);
});

it("P1#3 + P2#1: roundtable empty-reply permission confirm dispatches ONLY one write run to the blocked agent and zero runs for keep_readonly", async () => {
  const work = (await api("POST", "/api/works", { title: "MainPerm", root_path: join(dir, "repo"), members: ["claude", "codex"], write_policy: "read_only" })).data;

  // Initial roundtable message mentioning BOTH @claude and @codex
  claude.enqueue({ kind: "permission_denied", text: "blocked" }, { kind: "final_text", text: "" });
  codex.enqueue({ kind: "final_text", text: "Codex 正常只读回答" });
  const sent = await api("POST", `/api/works/${work.id}/messages`, {
    mode: "main",
    content_md: "@claude @codex 请检查并修改",
    access_mode: "read",
  });
  expect(sent.status).toBe(200);
  await Promise.all(sent.data.runs.map((r: { id: string }) => new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (db.getRun(r.id)?.ended_at !== null) { clearInterval(timer); resolve(); }
    }, 10);
  })));

  const msgs = db.listMessages(work.id, "main");
  const claudeCard = msgs.find((m) => m.sender_id === "claude" && m.choices_json);
  expect(claudeCard).toBeTruthy();
  const choices = JSON.parse(claudeCard!.choices_json!) as Array<{ id: string }>;
  const retryOnce = choices.find((c) => c.id.startsWith("perm_retry_once:"))!;
  expect(retryOnce).toBeTruthy();

  // Confirm Claude's perm_retry_once on main; if Claude mentions @codex, Codex may be relayed strictly read-only (never inheriting write/full_access)
  const claudeCallsBefore = claude.calls.length;
  const codexCallsBefore = codex.calls.length;
  claude.enqueue({ kind: "final_text", text: "Claude 已按完全权限完成，@codex 供参考" });
  codex.enqueue({ kind: "final_text", text: "Codex 只读复核完成" });
  const chosen = await api("POST", `/api/works/${work.id}/messages/${claudeCard!.id}/choose`, { choice_id: retryOnce.id });
  expect(chosen).toMatchObject({ status: 200 });

  // Wait for Claude's continuation run and Codex's read-only relay run to finish
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (
        claude.calls.length > claudeCallsBefore &&
        codex.calls.length > codexCallsBefore &&
        db.listRuns(work.id).every((r) => r.ended_at !== null)
      ) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });

  // Claude gets 1 write call with allowWriteBash=true; relayed Codex gets strictly read-only with allowWriteBash=false!
  expect(claude.calls.length - claudeCallsBefore).toBe(1);
  expect(claude.calls.at(-1)?.accessMode).toBe("write");
  expect(claude.calls.at(-1)?.allowWriteBash).toBe(true);
  expect(codex.calls.length - codexCallsBefore).toBe(1);
  expect(codex.calls.at(-1)?.accessMode).toBe("read");
  expect(codex.calls.at(-1)?.allowWriteBash).toBeFalsy();

  // Also verify perm_keep_readonly dispatches ZERO runs
  claude.enqueue({ kind: "permission_denied", text: "blocked again" }, { kind: "final_text", text: "" });
  const sent2 = await api("POST", `/api/works/${work.id}/messages`, {
    mode: "room",
    room: "claude",
    content_md: "再测一次只读拒绝",
    access_mode: "read",
  });
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (db.getRun(sent2.data.runs[0].id)?.ended_at !== null) { clearInterval(timer); resolve(); }
    }, 10);
  });
  const soloCard = [...db.listMessages(work.id, "claude")].reverse().find((m) => m.sender_id === "claude" && m.choices_json)!;
  const callsBeforeKeep = claude.calls.length;
  const keepRes = await api("POST", `/api/works/${work.id}/messages/${soloCard.id}/choose`, { choice_id: "perm_keep_readonly" });
  expect(keepRes.status).toBe(200);
  await new Promise((r) => setTimeout(r, 40));
  expect(claude.calls.length).toBe(callsBeforeKeep);
});

it("P1#4: legacy ordinary card with perm_retry_work ID without permission_denied event does NOT escalate", async () => {
  const work = (await api("POST", "/api/works", { title: "Legacy", members: ["claude", "codex"], write_policy: "read_only" })).data;
  const trigger = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "旧问题" });
  const legacyRun = db.createRun({ work_id: work.id, room: "claude", agent_id: "claude", access_mode: "read", trigger_msg_id: trigger.id, board_version: 0, envelope_snapshot: "" });
  db.updateRunStatus(legacyRun.id, "completed");
  // Simulate a 2027242 card that had a model-generated choice with ID perm_retry_work:<trigger.id>, with NO permission_denied run_event
  const legacyCard = db.addMessage({
    work_id: work.id,
    room: "claude",
    sender_kind: "agent",
    sender_id: "claude",
    run_id: legacyRun.id,
    content_md: "请选择方案",
    choices_json: JSON.stringify([{ id: `perm_retry_work:${trigger.id}`, label: "继续方案A" }]),
  });

  claude.enqueue({ kind: "final_text", text: "按普通只读选项继续" });
  const res = await api("POST", `/api/works/${work.id}/messages/${legacyCard.id}/choose`, { choice_id: `perm_retry_work:${trigger.id}` });
  expect(res.status).toBe(200);
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (claude.calls.length >= 1 && db.listRuns(work.id).every((r) => r.ended_at !== null)) { clearInterval(timer); resolve(); }
    }, 10);
  });

  // Work must remain read_only and the dispatched run must be read-only
  expect(db.getWork(work.id)?.write_policy).toBe("read_only");
  expect(claude.calls.at(-1)?.accessMode).toBe("read");
});

it("P1#5: Gemini permission-denied error result preserves partial reply without leaking sensitive paths", async () => {
  const geminiDriver = new GeminiDriver("mock-agy");
  const decoder = geminiDriver.decoder({
    runId: "r-gem",
    cwd: dir,
    workspaceRoot: dir,
    sessionRef: null,
    accessMode: "read",
    allowWriteBash: false,
    allowClientPlugins: false,
    frozenMaterialsOnly: false,
    warmProcess: false,
    model: null,
    effort: null,
    systemPrompt: "",
    prompt: "inspect",
  });
  const secretPath = "/private/secret/vault/token.txt";
  const ev0 = decoder.parse({ event: "init", conversation_id: "conv-1" });
  const ev1 = decoder.parse({ event: "step_update", step_update: { step_type: "agent_response", step_index: 0, text_delta: "已分析前半段" } });
  const ev2 = decoder.parse({
    event: "result",
    result: {
      status: "ERROR",
      denied_actions: [{ tool: "run_command", path: secretPath, reason: "permission denied" }],
      error: `permission denied accessing ${secretPath}`,
    },
  });
  const allEvents = [...ev0, ...ev1, ...ev2];
  expect(allEvents.some((e) => e.kind === "permission_denied")).toBe(true);
  expect(allEvents.some((e) => String(e.kind) === "error")).toBe(false);

  // Replay decoded events through Runner and verify zero path leakage + confirmation card preserved
  const work = (await api("POST", "/api/works", { title: "GemLeak", members: ["claude"], write_policy: "read_only" })).data;
  const notices: string[] = [];
  runner.subscribe((ev) => {
    if (ev.type === "run_notice") notices.push(ev.text);
  });
  const m = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "查一下" });
  claude.enqueue(...allEvents);
  const res = await runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: m.id }).done;
  expect(res.run.status).toBe("completed");
  expect(res.run.error_text).toBeNull();
  expect(res.message?.content_md).toBe("已分析前半段");
  expect(res.message?.choices_json).toContain(`perm_retry_once:${m.id}`);
  expect(notices.join("\n")).not.toContain(secretPath);
});

it("P2#3 + P2#4: structured partial-output check, empty-detail permission_denied, and blind non-empty fallback", async () => {
  const work = (await api("POST", "/api/works", { title: "Edge", root_path: join(dir, "repo"), members: ["claude", "codex"], write_policy: "read_only" })).data;

  // P2#3: Partial reply quoting the fallback phrase must still be treated as partial output (continuation prompt)
  claude.enqueue(
    { kind: "text_delta", text: "我在检查文案「本轮未生成回复，请选择处理方式」时被拦截了。" },
    { kind: "permission_denied", text: "blocked" },
    { kind: "final_text", text: "我在检查文案「本轮未生成回复，请选择处理方式」时被拦截了。" },
  );
  const sent = await api("POST", `/api/works/${work.id}/messages`, {
    mode: "room",
    room: "claude",
    content_md: "原问题A",
    access_mode: "read",
  });
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (db.getRun(sent.data.runs[0].id)?.ended_at !== null) { clearInterval(timer); resolve(); }
    }, 10);
  });
  const card = [...db.listMessages(work.id, "claude")].reverse().find((m) => m.sender_id === "claude" && m.choices_json)!;
  const retryId = (JSON.parse(card.choices_json!) as Array<{ id: string }>).find((c) => c.id.startsWith("perm_retry_once:"))!.id;
  claude.enqueue({ kind: "final_text", text: "继续完成" });
  await api("POST", `/api/works/${work.id}/messages/${card.id}/choose`, { choice_id: retryId });
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (db.listRuns(work.id).every((r) => r.ended_at !== null)) { clearInterval(timer); resolve(); }
    }, 10);
  });
  const decisionMsg = [...db.listMessages(work.id, "claude")].reverse().find((m) => m.intent === "decision")!;
  expect(decisionMsg.content_md).toContain("接着刚才被权限拦截的步骤继续完成");

  // P2#4a: Empty-detail permission_denied still emits confirmation card
  claude.enqueue({ kind: "permission_denied", text: "" }, { kind: "final_text", text: "" });
  const mEmpty = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "空详情拒绝" });
  const rEmpty = await runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: mEmpty.id }).done;
  expect(rEmpty.message?.content_md).toContain("本轮未生成回复");
  expect(rEmpty.message?.choices_json).toContain(`perm_retry_once:${mEmpty.id}`);

  // P2#4b: Blind run with permission_denied and empty reply writes non-empty fallback without escalation choices
  claude.enqueue({ kind: "permission_denied", text: "blind blocked" }, { kind: "final_text", text: "" });
  codex.enqueue({ kind: "final_text", text: "Codex 盲答完成" });
  const blindTickets = runner.blind(work.id, ["claude", "codex"], "盲答问题", { allowUnenforcedRead: true });
  const [b1] = await Promise.all(blindTickets.map((t) => t.done));
  expect(b1.message?.content_md.trim().length).toBeGreaterThan(0);
  expect(b1.message?.choices_json).toBeNull();

  // P2#2: Ordinary blind run with empty final_text (no permission_denied) fails instead of inserting a 0-length AI message
  claude.enqueue({ kind: "final_text", text: "" });
  codex.enqueue({ kind: "final_text", text: "Codex 正常盲答" });
  const msgsBeforeEmptyBlind = db.listMessages(work.id, "claude").length;
  const blindTickets2 = runner.blind(work.id, ["claude", "codex"], "空回复盲答", { allowUnenforcedRead: true });
  const [bEmpty] = await Promise.all(blindTickets2.map((t) => t.done));
  expect(bEmpty.run.status).toBe("failed");
  expect(bEmpty.message).toBeUndefined();
  expect(db.listMessages(work.id, "claude").filter((m) => m.sender_kind === "agent" && m.content_md.length === 0)).toHaveLength(0);
  expect(db.listMessages(work.id, "claude").length).toBe(msgsBeforeEmptyBlind + 1); // only human trigger, no 0-length AI message
});

it("P1#3: Gemini subprocess exiting non-zero after permission denial preserves partial reply and leaks zero paths", async () => {
  const secretPath = "/private/secret/vault/token.txt";
  const fakeScript = join(dir, "fake-agy.mjs");
  writeFileSync(fakeScript, `
process.stdin.resume();
process.stdin.once("data", () => {
  console.log(JSON.stringify({ event: "init", conversation_id: "conv-nonzero" }));
  console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", step_index: 0, text_delta: "前半段分析结果" } }));
  console.log(JSON.stringify({ event: "result", result: { status: "ERROR", denied_actions: [{ tool: "run_command", path: ${JSON.stringify(secretPath)} }], error: "permission denied: " + ${JSON.stringify(secretPath)} } }));
  console.error("permission denied accessing " + ${JSON.stringify(secretPath)});
  process.exit(1);
});
`, "utf8");
  const realGemini = new GeminiDriver({ node: fakeScript });
  const localRunner = new Runner(db, {
    gemini: { adapter: realGemini, label: "Antigravity", scratchDir: dir },
  });
  const notices: string[] = [];
  localRunner.subscribe((ev) => {
    if (ev.type === "run_notice") notices.push(ev.text);
  });
  const work = db.createWork({ title: "NonZeroGem", root_path: join(dir, "repo"), members: ["gemini"], write_policy: "read_only" });
  const m = db.addMessage({ work_id: work.id, room: "gemini", sender_kind: "human", sender_id: "human", content_md: "执行命令" });
  try {
    const res = await localRunner.dispatch({ work_id: work.id, room: "gemini", agent_id: "gemini", trigger_msg_id: m.id }).done;
    expect(res.run.status).toBe("completed");
    expect(res.run.error_text).toBeNull();
    expect(res.message?.content_md).toBe("前半段分析结果");
    expect(res.message?.choices_json).toContain(`perm_retry_once:${m.id}`);
    expect(notices.join("\n")).not.toContain(secretPath);
  } finally {
    await realGemini.dispose();
  }
});

it.each([
  ["main","write","full_access","choose","write",true],
  ["main","write","workspace_write","respond","write",false],
  ["room","write","full_access","respond","write",true],
  ["room","write","workspace_write","choose","write",false],
  ["main","write","read_only","choose","read",false],
  ["room","read","full_access","choose","read",false],
  ["main","read","workspace_write","respond","read",false],
  ["main","write","full_access","legacy","write",true],
  ["room","write","full_access","legacy","write",true],
] as const)("human decision %s %s -> %s %s respects both source and current policy",async(mode,sourceAccess,policy,method,accessMode,fullAccess)=>{
  const work=(await api("POST","/api/works",{title:"Cards",members:["claude","codex"],root_path:join(dir,"repo"),write_policy:"full_access"})).data;
  const path="/api/works/"+work.id+"/messages";
  // Reproduce the reported sequence in the same work and with the same engine.
  const afterDraft=mode==="main" && method==="choose" && policy==="full_access";
  if(afterDraft) {
    codex.enqueue({kind:"text_delta",text:"独立草稿"});
    const draft=await api("POST",path,{mode:"room",room:"codex",plan_scope:"project",include_cross_room_notes:true,
      access_mode:"read",content_md:"[MyAI Plan] 整理整个项目"});
    expect(draft.status).toBe(200);
    await vi.waitFor(()=>expect(db.getRun(draft.data.runs[0].id)?.status).toBe("completed"));
    expect(codex.calls[0]).toMatchObject({accessMode:"read",fullAccess:false,frozenMaterialsOnly:true});
    expect(db.getWork(work.id)?.write_policy).toBe("full_access");
  }
  const action={...(method!=="legacy" && {question:{mode:"required",question:"是否安装？"}}),
    choices:[{id:"allow",label:"允许并安装，保留现有授权"},{id:"deny",label:"不安装"}]};
  codex.enqueue({kind:"text_delta",text:"等待答复。\n```myai-action\n"+JSON.stringify(action)+"\n```"});
  const sent=await api("POST",path,{mode,...(mode==="room"?{room:"codex"}:{targets:["codex"]}),
    content_md:"整理桌面程序",access_mode:sourceAccess});
  expect(sent.status).toBe(200);
  await vi.waitFor(()=>expect(db.getRun(sent.data.runs[0].id)?.status).toBe("completed"));
  const card=db.listMessages(work.id,mode==="room"?"codex":"main").at(-1)!;
  if(method!=="legacy") expect(card.decision_card?.mode).toBe("required");
  else expect(card.decision_card).toBeUndefined();
  db.updateWork(work.id,{write_policy:policy});
  codex.enqueue({kind:"text_delta",text:"已收到"});
  const response=await api("POST",path+"/"+card.id+(method==="respond"?"/respond":"/choose"),
    method==="respond"?{answer:"只执行已确认的内容"}:{choice_id:"allow"});
  expect(response.status).toBe(200);
  await vi.waitFor(()=>expect(codex.calls).toHaveLength(afterDraft?3:2));
  expect(codex.calls.at(-2)?.accessMode).toBe(sourceAccess);
  expect(codex.calls.at(-1)).toMatchObject({accessMode,fullAccess,frozenMaterialsOnly:false});
  expect(db.getRun(codex.calls.at(-1)!.runId!)?.access_mode).toBe(accessMode);
  expect(db.getWork(work.id)?.write_policy).toBe(policy);
  expect(claude.calls).toHaveLength(0);
});

it("does not renew one-shot full access through a question card",async()=>{
  const work=(await api("POST","/api/works",{title:"Once",members:["claude","codex"],root_path:join(dir,"repo"),write_policy:"read_only"})).data;
  const trigger=db.addMessage({work_id:work.id,room:"codex",sender_kind:"human",sender_id:"human",content_md:"仅本次"});
  const action={question:{mode:"required",question:"继续吗？"},choices:[{id:"yes",label:"继续"},{id:"no",label:"暂停"}]};
  codex.enqueue({kind:"text_delta",text:"\n```myai-action\n"+JSON.stringify(action)+"\n```"});
  const result=await runner.dispatch({work_id:work.id,room:"codex",agent_id:"codex",trigger_msg_id:trigger.id,
    access_mode:"write",oneShotFullAccess:true}).done;
  expect(codex.calls[0]).toMatchObject({accessMode:"write",fullAccess:true});
  expect(result.message?.decision_card?.mode).toBe("required");
  codex.enqueue({kind:"text_delta",text:"只读答复"});
  const response=await api("POST","/api/works/"+work.id+"/messages/"+result.message!.id+"/choose",{choice_id:"yes"});
  expect(response.status).toBe(200);
  await vi.waitFor(()=>expect(codex.calls).toHaveLength(2));
  expect(codex.calls[1]).toMatchObject({accessMode:"read",fullAccess:false,allowWriteBash:false});
  expect(db.getWork(work.id)?.write_policy).toBe("read_only");
});
