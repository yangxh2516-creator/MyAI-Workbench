// @vitest-environment jsdom
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message, Run, Work } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { App } from "../src/App.tsx";
import { api, connectSocket, type AgentInfo, type UsageSummary } from "../src/lib/api.ts";

vi.mock("../src/lib/api.ts", async (original) => ({
  ...await original<typeof import("../src/lib/api.ts")>(),
  connectSocket: vi.fn(() => () => {}),
}));

const workA: Work = { work_mode:"standard", id: "A", title: "工作 A", rigor_level: "L1", members: ["codex", "claude"],
  root_path: null, language_mode: "auto", board_version: 1, created_at: 1, updated_at: 1 };
const workB: Work = { ...workA, id: "B", title: "工作 B" };
const agents: AgentInfo[] = workA.members.map(id => ({
  agent_id: id, label: id, driver: id === "codex" ? "codex" : "claude", enabled: true,
  default_model: null, default_effort: null, is_custom:false, remote_host_hint: null,
  auth: { kind: "local_cli", configured: true, source: "cli", masked_hint: null },
  capabilities: { authKind: "local_cli", allowAutoParticipate: true, canAccessLocalFiles: true, canEnforceReadOnly: true,
    canSelectModelPerTurn: true, canResumeSession: true, canStopMidTurn: true,
    supportsPerTurnSystemPrompt: false, reportsUsageLimitResetAt: false, supportedEfforts: [] },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try { window.localStorage?.clear?.(); } catch { /* ignore */ }
  HTMLElement.prototype.scrollIntoView = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(api, "listAgents").mockResolvedValue(agents);
  vi.spyOn(api, "getSettings").mockResolvedValue({
    ...GlobalSettingsSchema.parse({}),
    defaultRootPath: null,
    defaultRigorLevel: "L1",
    defaultLanguageMode: "auto",
    uiTheme: "light",
    uiLanguage: "zh-CN",
    maxRelayHops: 3,
    chatMaxResponders: 2,
  });
  vi.spyOn(api, "listWorks").mockResolvedValue([workA, workB]);
  vi.spyOn(api, "listModels").mockResolvedValue([]);
  vi.spyOn(api, "health").mockResolvedValue({ agents: [] });
  vi.spyOn(api, "listMessages").mockResolvedValue([]);
  vi.spyOn(api, "listBoard").mockImplementation(async (workId) => [
    {
      id: "b-" + workId,
      short_no: 1,
      work_id: workId,
      column_kind: "goal_redline",
      content: "示例底线",
      status: "active",
      source_sender_id: "human",
      evidence_msg_id: null,
      introduced_in_version: 1,
      updated_at: 1,
    },
  ]);
  vi.spyOn(api, "listBlindGroups").mockResolvedValue([]);
  vi.spyOn(api, "listRuns").mockResolvedValue(runsPage([]));
  vi.spyOn(api, "usageSummary").mockResolvedValue({ global: [], work: null });
  vi.spyOn(api, "getPersona").mockResolvedValue({ enabled: false, persona: "", chattiness: "balanced" });
  vi.spyOn(api, "listMemories").mockResolvedValue([]);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  try { window.localStorage?.clear?.(); } catch { /* ignore */ }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const runsPage = (runs: Run[], total = runs.length, has_more = false) => ({ runs, total, has_more });

async function clickText(selector: string, text: string) {
  const element = Array.from(host.querySelectorAll<HTMLElement>(selector))
    .find(node => node.textContent?.trim() === text);
  if (!element) throw new Error("Missing control: " + text);
  await act(async () => element.click());
}

async function startPatchInA(kind: "rigor" | "members") {
  const patch = deferred<Work>();
  const update = vi.spyOn(api, "updateWork").mockReturnValueOnce(patch.promise);
  await act(async () => root.render(<App />));
  if (kind === "rigor") {
    await clickText("header button", zhCN.rigorL0);
    expect(update).toHaveBeenCalledWith("A", { rigor_level: "L0" });
  } else {
    await act(async () => host.querySelector<HTMLButtonElement>(`button[title="${zhCN.addOrRemoveMembers}"]`)!.click());
    await clickText("header button", "claude");
    expect(update).toHaveBeenCalledWith("A", { members: ["codex"] });
  }
  await clickText("aside span", workB.title);
  expect(host.querySelector("h1")?.textContent).toBe(workB.title);
  // Give B its own banner: stale successes must not clear it and stale failures must not replace it.
  update.mockRejectedValueOnce(new Error("B 修改失败"));
  await clickText("header button", zhCN.rigorL0);
  expect(host.textContent).toContain("B 修改失败");
  return patch;
}

it.each(["rigor", "members"] as const)("keeps B's board, room and banner on A's late %s success, while saving A", async kind => {
  const patch = await startPatchInA(kind);
  const updated: Work = kind === "rigor" ? { ...workA, rigor_level: "L0" } : { ...workA, members: ["codex"] };
  await act(async () => patch.resolve(updated));
  expect(host.querySelectorAll("aside")).toHaveLength(2); // sidebar and open blackboard
  expect(host.querySelector("main textarea")?.getAttribute("placeholder")).toBe(zhCN.composerMainPlaceholder);
  expect(host.textContent).toContain("B 修改失败");
  await clickText("aside span", workA.title);
  expect(host.querySelectorAll("aside")).toHaveLength(1); // L0 or single member
  if (kind === "members") expect(host.querySelector("main textarea")?.getAttribute("placeholder")).toBe(zhCN.composerSoloPlaceholder);
});

it.each(["rigor", "members"] as const)("does not replace B's banner on A's late %s failure", async kind => {
  const patch = await startPatchInA(kind);
  await act(async () => patch.reject(new Error("A 修改失败")));
  expect(host.textContent).toContain("B 修改失败");
  expect(host.textContent).not.toContain("A 修改失败");
});

it("switches the main window from the island only with a current picker token", async()=>{
  const publish=vi.fn();
  let notify:Parameters<NonNullable<typeof window.myaiIsland>["onNotice"]>[0]=()=>{};
  window.myaiIsland={publish,onNotice:fn=>{notify=fn;return ()=>{};}};
  try {
    vi.mocked(api.getSettings).mockResolvedValue(GlobalSettingsSchema.parse({desktopIsland:{mode:"live",motion:false,eco:true}}));
    vi.spyOn(api,"taskPlan").mockImplementation(async work_id=>({work_id,revision:0,version:0,goal:"",steps:[],history:[],evidence:[]}));
    await act(async()=>root.render(<App/>));
    const [,status]=vi.mocked(connectSocket).mock.calls.at(-1)!;
    await act(async()=>status(true));
    const state=()=>publish.mock.calls.at(-1)![0];
    expect(state().picker).toBeUndefined();
    await act(async()=>notify("works"));
    expect(state().picker.map((p:{title:string})=>p.title)).toEqual(["工作 A","工作 B"]);
    const old=state().picker[1].token;
    expect(state().picker[1]).not.toHaveProperty("id");
    await act(async()=>notify("cancelWorks"));
    await act(async()=>notify({pick:old}));
    expect(host.querySelector("h1")?.textContent).toBe(workA.title);
    await act(async()=>notify("works"));
    await act(async()=>notify({pick:state().picker[1].token}));
    expect(host.querySelector("h1")?.textContent).toBe(workB.title);
    expect(state().workNumber).toBe(2);
    expect(state().picker).toBeUndefined();
  }finally{delete window.myaiIsland;}
});

it("hides A's usage while B loads and after B fails, keeping global usage", async () => {
  const pending = deferred<UsageSummary>();
  const global = [{ agent_id: "codex", runs: 4, usage: { input_tokens: 987654 } }];
  const work = [{ agent_id: "codex", runs: 2, usage: { input_tokens: 123456 } }];
  vi.mocked(api.usageSummary).mockImplementation(async id =>
    id === "B" ? pending.promise : { global, work: id === "A" ? work : null });
  const openUsageCards = async () => {
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="' + zhCN.globalSettings + '"]')!.click());
    await clickText("nav button", "codex");
  };
  await act(async () => root.render(<App />));
  await openUsageCards();
  expect(host.textContent).toContain("123,456");
  expect(host.textContent).toContain("987,654");
  await act(async () => host.querySelector<HTMLButtonElement>(`button[title="${zhCN.close}"]`)!.click());
  await clickText("aside span", workB.title);
  await openUsageCards();
  expect(api.usageSummary).toHaveBeenCalledWith("B");
  expect(host.textContent).not.toContain("123,456");
  expect(host.textContent).toContain("987,654");
  await act(async () => pending.reject(new Error("B 用量暂不可用")));
  expect(host.textContent).toContain(zhCN.usageNoData);
  expect(host.textContent).not.toContain("123,456");
  expect(host.textContent).toContain("987,654");
});

it("holds live arrivals until initial history and reconnect gaps have been merged", async () => {
  const first = deferred<Message[]>();
  const catchup = deferred<Message[]>();
  vi.mocked(api.listMessages).mockReturnValueOnce(first.promise).mockReturnValueOnce(catchup.promise);
  await act(async () => root.render(<App />));
  const [receive, status] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  const message = (id: number): Message => ({
    id, work_id: "A", room: "main", sender_id: "human", sender_kind: "human", intent: "normal",
    content_md: "msg " + id, mentions_json: "[]", choices_json: null, chosen_choice_id: null,
    quoted_msg_id: null, run_id: null, created_at: id,
  });
  const live = (id: number) => receive({ type: "new_message", message: message(id) });
  const badges = () => Array.from(host.querySelectorAll('[title^="' + zhCN.globalMsgIdTooltipPrefix + '"]'))
    .map(node => [node.getAttribute("title")!.slice(zhCN.globalMsgIdTooltipPrefix.length), node.textContent]);
  await act(async () => live(20));
  expect(badges()).toEqual([]);
  await act(async () => first.resolve([message(10)]));
  expect(badges()).toEqual([["10", "#1"], ["20", "#2"]]);
  await act(async () => { status(false); status(true); live(40); });
  expect(api.listMessages).toHaveBeenLastCalledWith("A", "main", 20);
  expect(badges()).toHaveLength(2);
  await act(async () => catchup.resolve([message(30), message(40)]));
  expect(badges()).toEqual([["10", "#1"], ["20", "#2"], ["30", "#3"], ["40", "#4"]]);
});

it("updates the work meter on live usage and opens usage settings", async () => {
  const summary = vi.mocked(api.usageSummary);
  summary.mockResolvedValue({ global: [], work: [
    { agent_id: "codex", runs: 1, usage: { input_tokens: 0 } },
  ] });
  await act(async () => root.render(<App />));
  const meter = host.querySelector<HTMLButtonElement>('main button[aria-label="' + zhCN.settingsNavUsage + '"]')!;
  expect(meter.textContent).not.toContain("%");
  summary.mockResolvedValue({ global: [], work: [
    { agent_id: "codex", runs: 1, usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 12000, cost_usd: 0.125 }, timing:{output_tokens:12000, duration_ms:6000} },
    { agent_id: "claude", runs: 2, usage: { input_tokens: 300, cached_input_tokens: 50, output_tokens: 1, cost_usd: 0.125 } },
  ] });
  const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  await act(async () => receive({ type: "usage_changed", work_id: "A" }));
  expect(meter.textContent).toContain("3 " + zhCN.meterRounds);
  expect(meter.textContent).toContain("25%");
  expect(meter.textContent).toContain("12.4K tok");
  expect(meter.textContent).toContain("2,000 tok/s");
  expect(meter.title).toContain(zhCN.usageOutputTokens + " 12,001");
  expect(meter.textContent).toContain("0.2500");
  await act(async () => meter.click());
  expect(host.textContent).toContain(zhCN.usageSectionTitle + " · " + zhCN.usageGlobalTotal);
});

it("binds, edits and clears the work directory, preserving the draft after a failed save", async () => {
  const update = vi.spyOn(api,"updateWork").mockRejectedValueOnce(new Error("write in progress"))
    .mockImplementation(async (_id, patch) => ({...workA, root_path:patch.root_path ?? null}));
  const files = vi.spyOn(api,"listFiles").mockResolvedValue([]);
  const snaps = vi.spyOn(api,"listSnapshots").mockResolvedValue([]);
  await act(async () => root.render(<App />));
  const open = async () => act(async () => host.querySelector<HTMLButtonElement>('button[title="' + zhCN.editRoot + '"]')!.click());
  const input = () => host.querySelector<HTMLInputElement>("header form input")!;
  const edit = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input(),value);
    input().dispatchEvent(new Event("input",{bubbles:true}));
  });
  const save = async () => clickText("header form button",zhCN.save);
  await open();
  await edit("F:/first");
  await save();
  expect(host.textContent).toContain("write in progress");
  expect(input().value).toBe("F:/first");
  await save();
  expect(files).toHaveBeenCalledTimes(1);
  expect(snaps).toHaveBeenCalledTimes(1);
  await open();
  await edit("F:/second");
  await save();
  expect(files).toHaveBeenCalledTimes(2);
  expect(snaps).toHaveBeenCalledTimes(2);
  await open();
  await edit("");
  await save();
  expect(update).toHaveBeenLastCalledWith("A",{root_path:null});
  expect(host.querySelector("header")?.textContent).toContain(zhCN.pureDiscussion);
});

it("replaces live step indicators with a recap without claiming unfinished steps succeeded", async () => {
  const body = "[STEP doing] 核对\n[STEP done] 核对\n[STEP doing] 修改\n[STEP doing] 验证\n完成本轮回复";
  const base = { work_id:"A",room:"main",sender_id:"codex",sender_kind:"agent",created_at:1 } as Message;
  vi.mocked(api.listMessages).mockResolvedValue([
    {...base,id:1,sender_kind:"system",sender_id:"system",content_md:"Codex · 权限被拒绝：当前运行权限不允许执行请求的操作。",
      run_audit:{actual_model_id:null,prompt_sha256:null,input_msg_range:null,legacy_success_output:true}},
    {...base,id:2,content_md:body},
    {...base,id:3,content_md:"[STEP todo] 后续检查\n留待下一轮"},
    {...base,id:4,content_md:"[STEP done] 提交\n提交完成"},
  ]);
  await act(async () => root.render(<App />));
  expect(host.textContent).toContain("旧版权限提示");
  expect(host.textContent).toContain("触发提示的命令已成功退出");
  expect(host.textContent).toContain("无需授权或重试");
  expect(host.textContent).toContain("步骤回顾 · 3 项");
  expect(host.textContent).not.toContain("步骤进度 1/3");
  expect(host.textContent).toContain("1 项待办");
  expect(host.textContent).toContain("步骤已完成 · 1");
  await clickText("#message-2 button span", "步骤回顾 · 3 项");
  const card = host.querySelector("#message-2")!;
  expect(card.textContent).toContain("修改");
  expect(card.textContent).not.toContain("◐");
  expect(card.textContent?.match(/✓/g)).toHaveLength(1);
});

it("keeps a live permission hint scoped to its run, then clears it and ignores late notices", async () => {
  let receive!: (ev:unknown) => void;
  vi.mocked(connectSocket).mockImplementation(cb => { receive = cb as typeof receive; return () => {}; });
  const run = {id:"active",work_id:"A",agent_id:"codex",room:"main",status:"running",started_at:1} as Run;
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([run]));
  await act(async () => root.render(<App />));
  const notice = { type:"run_notice",work_id:"A",room:"main",run_id:"active",kind:"permission_denied",text:"本轮仍在运行，暂时无需操作。" };
  await act(async () => {
    receive(notice);
    receive({...notice,run_id:"other"});
    receive({type:"run_status",work_id:"A",room:"main",run_id:"other",status:"completed"});
  });
  expect(host.textContent?.match(/暂时无需操作/g)).toHaveLength(1);
  await act(async () => {
    receive({type:"run_status",work_id:"A",room:"main",run_id:"active",status:"completed"});
    receive(notice);
  });
  expect(host.textContent).not.toContain("暂时无需操作");
});

it("only stops the latest active run in the current room with an empty draft", async () => {
  const run = {id:"older",work_id:"A",agent_id:"codex",room:"main",status:"running",started_at:1} as Run;
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([run,{...run,id:"latest",started_at:2},{...run,id:"solo",room:"codex",started_at:3}]));
  const stop = vi.spyOn(api,"stopRun").mockResolvedValue(run);
  await act(async () => root.render(<App />));
  const composer = host.querySelector("textarea[data-composer]") as HTMLTextAreaElement;
  const esc = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"})); });
  composer.value = "draft";
  await esc();
  expect(stop).not.toHaveBeenCalled();
  composer.value = "";
  await esc();
  expect(stop).toHaveBeenCalledWith("A","latest");
});

it("opens a delivery review from an AI message without offering the author",async()=>{
  vi.mocked(api.listMessages).mockResolvedValue([{id:7,work_id:"A",room:"main",sender_id:"claude",sender_kind:"agent",intent:"normal",content_md:"delivery",mentions_json:"[]",
    choices_json:null,chosen_choice_id:null,quoted_msg_id:null,run_id:null,created_at:7}]);
  await act(async()=>root.render(<App/>));
  await clickText("button","请复核");
  expect([...host.querySelectorAll("dialog select option,[role=dialog] select option")].map(o=>o.getAttribute("value"))).toEqual(["codex"]);
});

it("auto-collapses an empty blackboard even when board_version > 0 or only archived items exist, including across L1->L0->L1 toggles", async () => {
  vi.mocked(api.listBoard).mockResolvedValue([
    {
      id: "b-arch",
      short_no: 1,
      work_id: "A",
      column_kind: "goal_redline",
      content: "已归档规则",
      status: "archived",
      source_sender_id: "human",
      evidence_msg_id: null,
      introduced_in_version: 1,
      updated_at: 1,
    },
  ]);
  vi.spyOn(api, "updateWork").mockImplementation(async (_id, patch) => ({
    ...workA,
    ...(patch.rigor_level ? { rigor_level: patch.rigor_level } : {}),
  }));
  await act(async () => root.render(<App />));
  expect(host.querySelectorAll("aside")).toHaveLength(1);
  await clickText("header button", zhCN.rigorL0);
  expect(host.querySelectorAll("aside")).toHaveLength(1);
  await clickText("header button", zhCN.rigorL1);
  expect(host.querySelectorAll("aside")).toHaveLength(1);
});

it("waits for stage 1 run returned by HTTP before advancing workflow stages and pauses tail stages on failure (P1-4)", async () => {
  vi.spyOn(api, "listWorkflows").mockResolvedValue([
    {
      id: "tri-app",
      name: "三阶段流",
      description: "",
      steps: [
        { title: "方案", agent_id: "codex", prompt_template: "S1 {topic}", access_mode: "read" },
        { title: "实现", agent_id: "claude", prompt_template: "S2 {topic}", access_mode: "read" },
        { title: "验收", agent_id: "codex", prompt_template: "S3 {topic}", access_mode: "read" },
      ],
    },
  ]);
  const runningStage1: Run = {
    id: "wf-run-1", work_id: "A", room: "main", agent_id: "codex", trigger_msg_id: 10, blind_group_id: null,
    access_mode: "read", board_version: 1, prompt_upto_msg_id: 10, prompt_sha256: null, actual_model_id: null,
    input_msg_range: null, model_slug: null, effort_level: null, envelope_snapshot: "", status: "running",
    error_text: null, usage_json: "{}", started_at: 10, ended_at: null,
  };
  const sendSpy = vi.spyOn(api, "sendMessage").mockResolvedValue({
    messages: [{
      id: 10, work_id: "A", room: "main", sender_id: "human", sender_kind: "human", intent: "normal",
      content_md: "@codex [三阶段流 · 阶段 1/3：方案]\nS1 测试", mentions_json: '["codex"]',
      choices_json: null, chosen_choice_id: null, quoted_msg_id: null, run_id: null, created_at: 10,
    }],
    runs: [runningStage1],
  });

  await act(async () => root.render(<App />));
  const wfBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes(zhCN.workflowBtn),
  )!;
  await act(async () => wfBtn.click());
  const topicInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.workflowTopicPlaceholder}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(topicInput, "测试");
    topicInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await clickText("button", zhCN.workflowRunBtn);

  // Without ANY WebSocket event, Stage 2 & 3 must WAIT because HTTP response contained running wf-run-1!
  expect(sendSpy).toHaveBeenCalledTimes(1);
  expect(sendSpy).toHaveBeenCalledWith("A", expect.objectContaining({ mode: "main", targets: ["codex"] }));
  expect(host.textContent).toContain("[2/3 实现] @claude");
  expect(host.textContent).toContain("[3/3 验收] @codex");

  // Stage 1 fails -> remaining workflow stages must stay paused and NOT auto-fire!
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([{ ...runningStage1, status: "failed", ended_at: 20 }]));
  const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "wf-run-1", status: "failed" });
  });
  expect(sendSpy).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("[2/3 实现] @claude");
});

it("handles early WS failure before HTTP return, offline failure on reconnect, stale listRuns, unrelated failures, and preserves targets/permissions on queue edit (P1-4 & P1-6)", async () => {
  vi.spyOn(api, "listWorkflows").mockResolvedValue([
    {
      id: "two-step",
      name: "双阶段",
      description: "",
      steps: [
        { title: "分析", agent_id: "codex", prompt_template: "S1 {topic}", access_mode: "read" },
        { title: "汇总", agent_id: "codex", prompt_template: "S2 {topic}", access_mode: "read" },
      ],
    },
  ]);

  const makeMsg = (id: number, content_md: string): Message => ({
    id, work_id: "A", room: "main", sender_id: "human", sender_kind: "human", intent: "normal",
    content_md, mentions_json: '["codex"]', choices_json: null, chosen_choice_id: null, quoted_msg_id: null, run_id: null, created_at: id,
  });
  const makeRun = (id: string, status: Run["status"]): Run => ({
    id, work_id: "A", room: "main", agent_id: "codex", trigger_msg_id: 1, blind_group_id: null,
    access_mode: "read", board_version: 1, prompt_upto_msg_id: 1, prompt_sha256: null, actual_model_id: null,
    input_msg_range: null, model_slug: null, effort_level: null, envelope_snapshot: "", status,
    error_text: null, usage_json: "{}", started_at: 1, ended_at: status === "running" ? null : 2,
  });

  // Case 1: WS failed arrives BEFORE Stage 1 HTTP response resolves
  const stage1Http = deferred<{ messages: Message[]; runs: Run[] }>();
  const sendSpy = vi.spyOn(api, "sendMessage").mockReturnValueOnce(stage1Http.promise);

  await act(async () => root.render(<App />));
  const [receive, setWsStatus] = vi.mocked(connectSocket).mock.calls.at(-1)!;

  const openAndLaunch = async (topic: string) => {
    const wfBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes(zhCN.workflowBtn),
    )!;
    await act(async () => wfBtn.click());
    const topicInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.workflowTopicPlaceholder}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(topicInput, topic);
      topicInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const runBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === zhCN.workflowRunBtn,
    )!;
    await act(async () => {
      runBtn.click();
    });
  };

  await openAndLaunch("先失败后回包");
  // Emit WS failed BEFORE stage1Http resolves!
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("wf-early", "failed")]));
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "wf-early", status: "failed" });
  });
  await act(async () => {
    stage1Http.resolve({ messages: [makeMsg(1, "s1")], runs: [makeRun("wf-early", "running")] });
    await Promise.resolve();
    await Promise.resolve();
  });
  // Stage 2 MUST NOT be sent because wf-early already failed!
  expect(sendSpy).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("[2/2 汇总] @codex");
  // Clear paused Stage 2
  await act(async () => {
    host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueRemove}"]`)!.click();
  });

  // Case 2: Disconnect during Stage 1 failure; reconnect listRuns returns failed (no WS run_status)
  sendSpy.mockResolvedValueOnce({ messages: [makeMsg(2, "s1-off")], runs: [makeRun("wf-offline", "running")] });
  await openAndLaunch("断线失败");
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("wf-offline", "failed")]));
  await act(async () => {
    setWsStatus(false);
    setWsStatus(true);
  });
  expect(sendSpy).toHaveBeenCalledTimes(2);
  await act(async () => host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueRemove}"]`)!.click());

  // Case 3, 4 & P1-6: Stale listRuns + unrelated failure + Edit queued Stage 2 preserving targets=["codex"] & read access
  const staleList = deferred<{ runs: Run[]; total: number; has_more: boolean }>();
  vi.mocked(api.listRuns).mockReturnValueOnce(staleList.promise);
  // Trigger a background listRuns before launching workflow so staleList started at an older seq
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "unrelated-old", status: "running" });
  });

  sendSpy
    .mockResolvedValueOnce({ messages: [makeMsg(3, "s1-ok")], runs: [makeRun("wf-good-1", "running")] })
    .mockResolvedValueOnce({ messages: [makeMsg(4, "s2-ok")], runs: [makeRun("wf-good-2", "completed")] });
  await openAndLaunch("编辑重发");
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(3));

  // Stale earlier listRuns resolves with [] -> MUST NOT wipe wf-good-1 or trigger Stage 2 early!
  await act(async () => staleList.resolve(runsPage([])));
  expect(sendSpy).toHaveBeenCalledTimes(3);

  // Unrelated run fails in main -> MUST NOT pause our workflow!
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("wf-good-1", "running"), makeRun("unrelated-old", "failed")]));
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "unrelated-old", status: "failed" });
  });
  expect(sendSpy).toHaveBeenCalledTimes(3);

  // Edit queued Stage 2 to mention @claude in prose -> targets MUST remain ["codex"] and access_mode "read"!
  await act(async () => host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueEdit}"]`)!.click());
  const composerArea = host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      composerArea,
      "更新后的阶段2：整理 @claude 的意见",
    );
    composerArea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    composerArea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  // Stage 1 is still running, so edited Stage 2 stays in queue!
  expect(sendSpy).toHaveBeenCalledTimes(3);

  // Complete wf-good-1 -> edited Stage 2 dispatches automatically with targets: ["codex"] and access_mode: "read"!
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("wf-good-1", "completed")]));
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "wf-good-1", status: "completed" });
  });
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(4));
  expect(sendSpy).toHaveBeenLastCalledWith(
    "A",
    expect.objectContaining({
      mode: "main",
      content_md: "更新后的阶段2：整理 @claude 的意见",
      targets: ["codex"],
      access_mode: "read",
    }),
  );
});

it("isolates composer draft text and one-shot write permission when switching rooms", async () => {
  const workWithRoot: Work = { ...workA, root_path: "F:\\proj" };
  vi.mocked(api.listWorks).mockResolvedValue([workWithRoot]);
  vi.spyOn(api, "updateWork").mockImplementation(async (id, changes) => ({ ...workWithRoot, ...changes, id } as Work));
  const sendSpy = vi.spyOn(api, "sendMessage").mockResolvedValue({
    messages: [{
      id: 1, work_id: "A", room: "claude", sender_id: "human", sender_kind: "human", intent: "normal",
      content_md: "new", mentions_json: "[]", choices_json: null, chosen_choice_id: null, quoted_msg_id: null, run_id: null, created_at: 1,
    }],
    runs: [],
  });

  await act(async () => root.render(<App />));
  await act(async () => host.querySelector<HTMLButtonElement>('button[data-room-tab="codex"]')!.click());

  const codexArea = host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(codexArea, "codex draft");
    codexArea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>("button[data-permission-trigger]")!.click());
  await clickText('[role="menuitemradio"]', "工作区内修改");
  expect(host.querySelector('[data-write-active="true"]')).not.toBeNull();

  // Switch to Claude room: draft must be cleared, while per-work write_policy persists
  await act(async () => host.querySelector<HTMLButtonElement>('button[data-room-tab="claude"]')!.click());
  const claudeArea = host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  expect(claudeArea.value).toBe("");
  expect(host.querySelector('[data-write-active="true"]')).not.toBeNull();

  // Sending in Claude room uses Claude's own text and the work's persisted write policy
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(claudeArea, "claude only");
    claudeArea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    claudeArea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(sendSpy).toHaveBeenCalledWith("A", expect.objectContaining({ room: "claude", content_md: "claude only", access_mode: "write" }));
});

it("waits for runs load before draining queued messages on work switch and preserves failed items", async () => {
  const activeRunA: Run = {
    id: "run-a1", work_id: "A", room: "main", agent_id: "codex", trigger_msg_id: 1, blind_group_id: null,
    access_mode: "read", board_version: 1, prompt_upto_msg_id: 1, prompt_sha256: null, actual_model_id: null,
    input_msg_range: null, model_slug: null, effort_level: null, envelope_snapshot: "", status: "running",
    error_text: null, usage_json: "{}", started_at: 1, ended_at: null,
  };
  let runsCallsA = 0;
  const deferredRunsA = deferred<{ runs: Run[]; total: number; has_more: boolean }>();
  vi.mocked(api.listRuns).mockImplementation(async (workId) => {
    if (workId === "A") {
      runsCallsA += 1;
      if (runsCallsA === 1) return runsPage([activeRunA]);
      return deferredRunsA.promise;
    }
    return runsPage([]);
  });
  const sendSpy = vi.spyOn(api, "sendMessage")
    .mockRejectedValueOnce(new Error("网络暂时中断"))
    .mockResolvedValueOnce({
      messages: [{
        id: 2, work_id: "A", room: "main", sender_id: "human", sender_kind: "human", intent: "normal",
        content_md: "@codex queued task", mentions_json: "[]", choices_json: null, chosen_choice_id: null,
        quoted_msg_id: null, run_id: null, created_at: 2,
      }],
      runs: [],
    });

  await act(async () => root.render(<App />));

  // Queue a message while A has an active run
  const area = host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "@codex queued task");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await clickText("button", zhCN.queueSendBtn);
  expect(host.textContent).toContain("@codex queued task");
  expect(sendSpy).not.toHaveBeenCalled();

  // Switch to B: must NOT send A's queued message to B
  await clickText("aside span", workB.title);
  expect(sendSpy).not.toHaveBeenCalled();

  // Switch back to A while listRuns("A") is still pending: must NOT drain early!
  await clickText("aside span", workA.title);
  expect(sendSpy).not.toHaveBeenCalled();

  // Resolve listRuns("A") as idle -> auto-drain attempts send, which fails -> item MUST remain in queue!
  await act(async () => deferredRunsA.resolve(runsPage([])));
  expect(sendSpy).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("@codex queued task");

  // Click manual send now (Play button) -> succeeds and removes item from queue
  await act(async () => host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueSendNow}"]`)!.click());
  expect(sendSpy).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain(zhCN.queueHeader);
});

it("blocks Send Now on unmet workflow prerequisites, locks in-flight queue edits, clears edit lock on room switch, rewires middle-stage deletions, and skips paused workflows for independent chains (U24)", async () => {
  const workWithRoot: Work = { ...workA, root_path: "F:\\proj" };
  vi.mocked(api.listWorks).mockResolvedValue([workWithRoot]);
  vi.spyOn(api, "updateWork").mockImplementation(async (id, changes) => ({ ...workWithRoot, ...changes, id } as Work));
  vi.spyOn(api, "listFiles").mockResolvedValue([]);
  vi.spyOn(api, "listSnapshots").mockResolvedValue([]);
  vi.spyOn(api, "listReviews").mockResolvedValue({ reviews: [], current_head: null, pending_decisions: [] });
  vi.spyOn(api, "listWorkflows").mockResolvedValue([
    {
      id: "tri-write",
      name: "三阶段写流",
      description: "",
      steps: [
        { title: "方案", agent_id: "codex", prompt_template: "A1 {topic}", access_mode: "read" },
        { title: "实现", agent_id: "claude", prompt_template: "A2 {topic}", access_mode: "write" },
        { title: "验收", agent_id: "codex", prompt_template: "A3 {topic}", access_mode: "read" },
      ],
    },
    {
      id: "indep-b",
      name: "独立流B",
      description: "",
      steps: [
        { title: "分析B", agent_id: "codex", prompt_template: "B1 {topic}", access_mode: "read" },
        { title: "总结B", agent_id: "claude", prompt_template: "B2 {topic}", access_mode: "read" },
      ],
    },
  ]);

  const makeMsg = (id: number, content_md: string): Message => ({
    id, work_id: "A", room: "main", sender_id: "human", sender_kind: "human", intent: "normal",
    content_md, mentions_json: '["codex"]', choices_json: null, chosen_choice_id: null, quoted_msg_id: null, run_id: null, created_at: id,
  });
  const makeRun = (id: string, agent_id: "codex" | "claude", status: Run["status"]): Run => ({
    id, work_id: "A", room: "main", agent_id, trigger_msg_id: 1, blind_group_id: null,
    access_mode: "read", board_version: 1, prompt_upto_msg_id: 1, prompt_sha256: null, actual_model_id: null,
    input_msg_range: null, model_slug: null, effort_level: null, envelope_snapshot: "", status,
    error_text: null, usage_json: "{}", started_at: 1, ended_at: status === "running" ? null : 2,
  });

  const sendSpy = vi.spyOn(api, "sendMessage");
  await act(async () => root.render(<App />));
  const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;

  const launchIndex = async (index: number, topic: string) => {
    const wfBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes(zhCN.workflowBtn),
    )!;
    await act(async () => wfBtn.click());
    const topicInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.workflowTopicPlaceholder}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(topicInput, topic);
      topicInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const runButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
      (b) => b.textContent?.trim() === zhCN.workflowRunBtn,
    );
    await act(async () => {
      runButtons[index]!.click();
    });
  };

  // 1) P1-2 & P2-3: Launch Workflow A (with write enabled), then launch independent Workflow B while A1 is running
  await act(async () => host.querySelector<HTMLButtonElement>("button[data-permission-trigger]")!.click());
  await clickText('[role="menuitemradio"]', "工作区内修改"); // enable write mode
  sendSpy
    .mockResolvedValueOnce({ messages: [makeMsg(1, "A1")], runs: [makeRun("run-A1", "codex", "running")] })
    .mockResolvedValueOnce({ messages: [makeMsg(2, "B1")], runs: [makeRun("run-B1", "codex", "running")] })
    .mockResolvedValueOnce({ messages: [makeMsg(3, "B2")], runs: [makeRun("run-B2", "claude", "completed")] });
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-A1", "codex", "running")]));
  await launchIndex(0, "任务A");
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));

  // While A1 is running, clicking Send Now on A2 (write stage) MUST be disabled and blocked!
  const playButtonsWhileRunning = Array.from(
    host.querySelectorAll<HTMLButtonElement>(`button[title="${zhCN.queueSendNow}"]`),
  );
  expect(playButtonsWhileRunning[0]!.disabled).toBe(true);
  await act(async () => {
    playButtonsWhileRunning[0]!.click();
  });
  expect(sendSpy).toHaveBeenCalledTimes(1);

  // Enqueue independent Workflow B while A1 is running
  await launchIndex(1, "任务B");
  expect(sendSpy).toHaveBeenCalledTimes(1);

  // Fail A1 -> A2 & A3 pause (Send Now on A2 STILL disabled!), while independent B1 automatically dispatches!
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-A1", "codex", "failed")]));
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "run-A1", status: "failed" });
  });
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));
  expect(sendSpy).toHaveBeenLastCalledWith("A", expect.objectContaining({ content_md: expect.stringContaining("B1 任务B"), targets: ["codex"] }));

  const playButtonsAfterFail = Array.from(
    host.querySelectorAll<HTMLButtonElement>(`button[title="${zhCN.queueSendNow}"]`),
  );
  expect(playButtonsAfterFail[0]!.disabled).toBe(true);
  await act(async () => {
    playButtonsAfterFail[0]!.click();
  });
  expect(sendSpy).toHaveBeenCalledTimes(2);

  // Complete B1 -> B2 automatically dispatches even though A2/A3 are still paused ahead of it!
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-A1", "codex", "failed"), makeRun("run-B1", "codex", "completed")]));
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "run-B1", status: "completed" });
  });
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(3));
  expect(sendSpy).toHaveBeenLastCalledWith("A", expect.objectContaining({ content_md: expect.stringContaining("B2 任务B"), targets: ["claude"] }));

  // Remove paused A2 and A3
  while (host.querySelector(`button[title="${zhCN.queueRemove}"]`)) {
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueRemove}"]`)!.click();
    });
  }

  // 2) P2-2, P2-1 & P1-3: Launch 3-stage workflow C; delete middle stage C2 -> C3 inherits prerequisite;
  //    start editing C3, switch rooms & return -> edit lock is cleared; complete C1 -> while C3 HTTP is in flight, Edit is disabled!
  const c3Http = deferred<{ messages: Message[]; runs: Run[] }>();
  sendSpy
    .mockResolvedValueOnce({ messages: [makeMsg(10, "C1")], runs: [makeRun("run-C1", "codex", "running")] })
    .mockReturnValueOnce(c3Http.promise);
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-C1", "codex", "running")]));
  await launchIndex(0, "任务C");
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(4));

  // Delete middle stage C2 ([2/3 实现]) -> C3 ([3/3 验收]) inherits prerequisite run-C1
  const removeButtons = Array.from(host.querySelectorAll<HTMLButtonElement>(`button[title="${zhCN.queueRemove}"]`));
  expect(removeButtons).toHaveLength(2);
  await act(async () => {
    removeButtons[0]!.click();
  });
  expect(host.textContent).not.toContain("[2/3 实现]");
  expect(host.textContent).toContain("[3/3 验收]");

  // Start editing C3, then switch to codex solo room and back to main -> edit lock MUST clear!
  await act(async () => {
    host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueEdit}"]`)!.click();
  });
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-C1", "codex", "running")]));
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[data-room-tab="codex"]')!.click();
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[data-room-tab="main"]')!.click();
  });

  // Complete C1 -> C3 auto-dispatches (c3Http stays in flight)
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-C1", "codex", "completed")]));
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "run-C1", status: "completed" });
  });
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(5));

  // P1-3: While C3 HTTP request is in flight, its Edit button MUST be disabled!
  const inFlightEditBtn = host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueEdit}"]`)!;
  expect(inFlightEditBtn.disabled).toBe(true);

  await act(async () => {
    c3Http.resolve({ messages: [makeMsg(11, "C3")], runs: [makeRun("run-C3", "codex", "completed")] });
  });
  expect(host.textContent).not.toContain("[3/3 验收]");
});

it("blocks Send Now while returning work listRuns is pending, unblocks independent workflow when paused stage is editing, and unpauses stage 3 after stage 2 manual retry (U26)", async () => {
  vi.spyOn(api, "listWorkflows").mockResolvedValue([
    {
      id: "tri-retry",
      name: "三阶段重试流",
      description: "",
      steps: [
        { title: "方案", agent_id: "codex", prompt_template: "R1 {topic}", access_mode: "read" },
        { title: "实现", agent_id: "claude", prompt_template: "R2 {topic}", access_mode: "read" },
        { title: "验收", agent_id: "codex", prompt_template: "R3 {topic}", access_mode: "read" },
      ],
    },
  ]);

  const makeMsg = (id: number, content_md: string): Message => ({
    id, work_id: "A", room: "main", sender_id: "human", sender_kind: "human", intent: "normal",
    content_md, mentions_json: '["codex"]', choices_json: null, chosen_choice_id: null, quoted_msg_id: null, run_id: null, created_at: id,
  });
  const makeRun = (id: string, agent_id: "codex" | "claude", status: Run["status"]): Run => ({
    id, work_id: "A", room: "main", agent_id, trigger_msg_id: 1, blind_group_id: null,
    access_mode: "read", board_version: 1, prompt_upto_msg_id: 1, prompt_sha256: null, actual_model_id: null,
    input_msg_range: null, model_slug: null, effort_level: null, envelope_snapshot: "", status,
    error_text: null, usage_json: "{}", started_at: 1, ended_at: status === "running" ? null : 2,
  });

  const sendSpy = vi.spyOn(api, "sendMessage");
  await act(async () => root.render(<App />));
  const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;

  const launchFlow = async (topic: string) => {
    const wfBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes(zhCN.workflowBtn),
    )!;
    await act(async () => wfBtn.click());
    const topicInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.workflowTopicPlaceholder}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(topicInput, topic);
      topicInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const runBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === zhCN.workflowRunBtn,
    )!;
    await act(async () => { runBtn.click(); });
  };

  // P2-2: Stage 1 completes, Stage 2 fails transient HTTP send (pausing Stage 2 & 3), user clicks Play on Stage 2 -> succeeds & completes -> Stage 3 auto-dispatches!
  sendSpy
    .mockResolvedValueOnce({ messages: [makeMsg(1, "R1")], runs: [makeRun("run-R1", "codex", "running")] })
    .mockRejectedValueOnce(new Error("临时网络错误"))
    .mockResolvedValueOnce({ messages: [makeMsg(2, "R2")], runs: [makeRun("run-R2", "claude", "running")] })
    .mockResolvedValueOnce({ messages: [makeMsg(3, "R3")], runs: [makeRun("run-R3", "codex", "completed")] });
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-R1", "codex", "running")]));
  await launchFlow("重试测试");
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));

  // Complete R1 -> R2 auto-sends and fails transiently -> R2 & R3 paused
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-R1", "codex", "completed")]));
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "run-R1", status: "completed" });
  });
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));

  // Manually retry R2 -> succeeds and unpauses R3!
  const retryPlay = host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueSendNow}"]`)!;
  expect(retryPlay.disabled).toBe(false);
  await act(async () => { retryPlay.click(); });
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(3));

  // Complete R2 -> R3 auto-dispatches WITHOUT needing another manual click!
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-R1", "codex", "completed"), makeRun("run-R2", "claude", "completed")]));
  await act(async () => {
    receive({ type: "run_status", work_id: "A", room: "main", run_id: "run-R2", status: "completed" });
  });
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(4));
  expect(sendSpy).toHaveBeenLastCalledWith("A", expect.objectContaining({ content_md: expect.stringContaining("R3 重试测试") }));

  // P1-3: Work A has active run, queued workflow stage 1; switch A -> B -> A while listRuns(A) is pending -> Send Now MUST be disabled!
  const pendingRunsA = deferred<{ runs: Run[]; total: number; has_more: boolean }>();
  sendSpy.mockResolvedValueOnce({ messages: [makeMsg(4, "busy")], runs: [makeRun("run-busy", "codex", "running")] });
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([makeRun("run-busy", "codex", "running")]));
  await launchFlow("占线");
  await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(5));
  await launchFlow("切回工作门禁");
  // Switch to B
  vi.mocked(api.listRuns).mockResolvedValueOnce(runsPage([]));
  await clickText("aside span", workB.title);
  // Switch back to A with pending listRuns(A)
  vi.mocked(api.listRuns).mockReturnValueOnce(pendingRunsA.promise);
  await clickText("aside span", workA.title);
  const playButtonsPending = Array.from(host.querySelectorAll<HTMLButtonElement>(`button[title="${zhCN.queueSendNow}"]`));
  expect(playButtonsPending.length).toBeGreaterThan(0);
  expect(playButtonsPending.every((b) => b.disabled)).toBe(true);
  await act(async () => { playButtonsPending[0]!.click(); });
  expect(sendSpy).toHaveBeenCalledTimes(5);
  await act(async () => { pendingRunsA.resolve(runsPage([makeRun("run-busy", "codex", "running")])); });
});

it("U35 P2-2 & P2-3: loads published blind group status in main and keeps main merge nodes after switching to solo room", async () => {
  const handoffMsg: Message = {
    id: 77,
    work_id: "A",
    room: "main",
    sender_id: "claude",
    sender_kind: "agent",
    intent: "handoff",
    content_md: "> [来自 Claude 单间自主递交]\n单间汇入内容",
    mentions_json: "[]",
    choices_json: null,
    chosen_choice_id: null,
    quoted_msg_id: 12,
    run_id: null,
    created_at: 2000,
  };
  const blindRun: Run = {
    id: "run-b1",
    work_id: "A",
    room: "codex",
    agent_id: "codex",
    trigger_msg_id: 1,
    blind_group_id: "bg-pub",
    blind_phase: "independent",
    access_mode: "read",
    board_version: 0,
    prompt_upto_msg_id: 1,
    model_slug: null,
    effort_level: null,
    prompt_sha256: null,
    actual_model_id: null,
    input_msg_range: null,
    envelope_snapshot: "",
    status: "completed",
    error_text: null,
    usage_json: "{}",
    started_at: 1000,
    ended_at: 1500,
  };
  vi.mocked(api.listMessages).mockImplementation(async (_work, room) => (room === "main" ? [handoffMsg] : []));
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([blindRun]));
  vi.mocked(api.listBlindGroups).mockResolvedValue([
    {
      id: "bg-pub",
      published: true,
      members: [{ agent_id: "codex", trigger_msg_id: 1, latest_run_id: "run-b1", status: "completed" }],
    },
  ]);

  await act(async () => root.render(<App />));
  // Open right drawer if collapsed and switch to Task Tree directly from main room
  if (!host.querySelector('[data-drawer-tab="timeline"]')) {
    const openBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes(zhCN.blackboard),
    );
    if (openBtn) await act(async () => openBtn.click());
  }
  const treeTab = host.querySelector<HTMLButtonElement>('[data-drawer-tab="timeline"]')!;
  await act(async () => treeTab.click());

  // P2-3: Published blind group MUST display "已公开至圆桌" (not "待公开") right from main
  expect(host.querySelector('[data-tree-node="blind:bg-pub"]')?.textContent).toContain(zhCN.taskTreeBlindPublished);
  // P2-2: Merge node visible in main
  expect(host.querySelector('[data-tree-node="merge:77"]')).not.toBeNull();

  // Switch to solo room (codex) by clicking the blind-group member node -> merge node MUST still be visible!
  const soloBtn = host.querySelector<HTMLButtonElement>('[data-tree-node="run:run-b1"]')!;
  await act(async () => soloBtn.click());
  expect(host.querySelector('[data-tree-node="merge:77"]')).not.toBeNull();
  expect(host.querySelector('[data-tree-node="blind:bg-pub"]')?.textContent).toContain(zhCN.taskTreeBlindPublished);
});

it("U36 P2: loads main merge nodes if switched to solo before main history resolves, and catches up after solo reconnect", async () => {
  const merge77: Message = {
    id: 77,
    work_id: "A",
    room: "main",
    sender_id: "claude",
    sender_kind: "agent",
    intent: "handoff",
    content_md: "> [来自 Claude 单间自主递交]\n早先汇入",
    mentions_json: "[]",
    choices_json: null,
    chosen_choice_id: null,
    quoted_msg_id: 10,
    run_id: null,
    created_at: 2000,
  };
  const merge88: Message = {
    id: 88,
    work_id: "A",
    room: "main",
    sender_id: "codex",
    sender_kind: "agent",
    intent: "quote",
    content_md: "> [codex #15]\n断线期间汇入",
    mentions_json: "[]",
    choices_json: null,
    chosen_choice_id: null,
    quoted_msg_id: 15,
    run_id: null,
    created_at: 3000,
  };
  const pendingInitialMain = deferred<Message[]>();
  let mainCalls = 0;
  vi.mocked(api.listMessages).mockImplementation(async (_work, room) => {
    if (room !== "main") return [];
    mainCalls += 1;
    if (mainCalls === 1) return pendingInitialMain.promise;
    if (mainCalls === 2) return [merge77];
    return [merge77, merge88];
  });
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([
    {
      id: "run-s1",
      work_id: "A",
      room: "codex",
      agent_id: "codex",
      trigger_msg_id: 1,
      blind_group_id: null,
      access_mode: "read",
      board_version: 0,
      prompt_upto_msg_id: 1,
      model_slug: null,
      effort_level: null,
      prompt_sha256: null,
      actual_model_id: null,
      input_msg_range: null,
      envelope_snapshot: "",
      status: "completed",
      error_text: null,
      usage_json: "{}",
      started_at: 1000,
      ended_at: 1500,
    },
  ]));

  await act(async () => root.render(<App />));
  const [, status] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  await act(async () => status(true));

  // Open timeline & switch to solo room BEFORE initial main history resolves!
  if (!host.querySelector('[data-drawer-tab="timeline"]')) {
    const openBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes(zhCN.blackboard),
    );
    if (openBtn) await act(async () => openBtn.click());
  }
  await act(async () => host.querySelector<HTMLButtonElement>('[data-drawer-tab="timeline"]')!.click());
  const codexSoloTab = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.includes("codex") && b.textContent?.includes(zhCN.soloSuffix),
  )!;
  await act(async () => codexSoloTab.click());

  // Solo fallback fetched main merge messages -> merge:77 appears
  expect(host.querySelector('[data-tree-node="merge:77"]')).not.toBeNull();

  // Disconnect & reconnect while staying in solo room -> merge:88 caught up!
  await act(async () => status(false));
  await act(async () => status(true));
  expect(host.querySelector('[data-tree-node="merge:77"]')).not.toBeNull();
  expect(host.querySelector('[data-tree-node="merge:88"]')).not.toBeNull();

  await act(async () => pendingInitialMain.resolve([merge77]));
});

it("isolates serial/parallel dispatchMode per work and shows unread badge on inactive works in sidebar", async () => {
  const restoreStorage = mockStorage();
  try {
    await act(async () => root.render(<App />));

    // Initially in Work A, dispatchMode defaults to parallel
    const getDispatchBtn = () => host.querySelector<HTMLButtonElement>("[data-dispatch-mode]")!;
    expect(getDispatchBtn().getAttribute("data-dispatch-mode")).toBe("parallel");

    // Toggle Work A to serial
    await act(async () => getDispatchBtn().click());
    expect(getDispatchBtn().getAttribute("data-dispatch-mode")).toBe("serial");

    // Receive an AI message in inactive Work B -> sidebar shows unread badge for B
    const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;
    await act(async () => {
      receive({
        type: "new_message",
        message: {
          id: 201,
          work_id: "B",
          room: "main",
          sender_id: "codex",
          sender_kind: "agent",
          intent: "normal",
          content_md: "工作 B 新消息",
          mentions_json: "[]",
          choices_json: null,
          chosen_choice_id: null,
          quoted_msg_id: null,
          run_id: "run-b-1",
          created_at: 201,
        },
      });
    });
    expect(host.querySelector('[data-work-unread-badge="B"]')).not.toBeNull();
    expect(host.querySelector('[data-work-unread-badge="A"]')).toBeNull();

    // Switch to Work B -> unread badge clears AND Work B stays parallel (independent from Work A's serial)
    const workBItem = Array.from(host.querySelectorAll<HTMLElement>("aside span")).find(
      (el) => el.textContent?.trim() === "工作 B",
    )!;
    await act(async () => workBItem.click());
    expect(host.querySelector('[data-work-unread-badge="B"]')).toBeNull();
    expect(getDispatchBtn().getAttribute("data-dispatch-mode")).toBe("parallel");

    // Switch back to Work A -> Work A remembers serial
    const workAItem = Array.from(host.querySelectorAll<HTMLElement>("aside span")).find(
      (el) => el.textContent?.trim() === "工作 A",
    )!;
    await act(async () => workAItem.click());
    expect(getDispatchBtn().getAttribute("data-dispatch-mode")).toBe("serial");

    // Pin targets in reverse click order (claude then codex) -> payload.targets MUST still follow member order [codex, claude]
    const sendSpy = vi.spyOn(api, "sendMessage").mockResolvedValue({ messages: [], runs: [] });
    const claudeChip = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("@claude"),
    )!;
    const codexChip = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("@codex"),
    )!;
    await act(async () => claudeChip.click());
    await act(async () => codexChip.click());
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "按顺序回复");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === zhCN.send,
    )!;
    await act(async () => sendBtn.click());
    expect(sendSpy).toHaveBeenCalledWith("A", expect.objectContaining({ mode: "main", targets: ["codex", "claude"] }));
  } finally { restoreStorage(); }
});

it("reconciles human queue relay hold after clearing queue during offline disconnect and reconnecting", async () => {
  const runningRun: Run = {
    id: "run-active-1",
    work_id: "A",
    room: "main",
    agent_id: "codex",
    trigger_msg_id: 1,
    blind_group_id: null,
    access_mode: "read",
    board_version: 1,
    prompt_upto_msg_id: 1,
    prompt_sha256: null,
    actual_model_id: null,
    input_msg_range: null,
    model_slug: null,
    effort_level: null,
    envelope_snapshot: "",
    status: "running",
    error_text: null,
    usage_json: "{}",
    started_at: 1,
    ended_at: null,
  };
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([runningRun]));
  const queueSpy = vi.spyOn(api, "setHumanQueue").mockResolvedValueOnce(null);

  await act(async () => root.render(<App />));
  const [, setWsStatus] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  await act(async () => setWsStatus(true));

  // Queue a human message while a run is active -> setHumanQueue(A, clientId, true) succeeds
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "后续补充消息");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const queueBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.includes(zhCN.queueSendBtn) || b.textContent?.trim() === zhCN.send,
  )!;
  await act(async () => queueBtn.click());
  await vi.waitFor(() => expect(queueSpy).toHaveBeenCalledWith("A", expect.any(String), true));
  const clientId = queueSpy.mock.calls[0]![1];

  // Disconnect WS and remove the queued message while offline -> first false sync FAILS
  queueSpy.mockRejectedValueOnce(new Error("offline"));
  await act(async () => setWsStatus(false));
  const removeBtn = host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueRemove}"]`)!;
  await act(async () => removeBtn.click());
  await vi.waitFor(() => expect(queueSpy).toHaveBeenCalledWith("A", clientId, false));

  // Reconnect WS -> frontend MUST reconcile and retry setHumanQueue(A, clientId, false)
  queueSpy.mockResolvedValueOnce(null);
  await act(async () => setWsStatus(true));
  await vi.waitFor(() =>
    expect(queueSpy.mock.calls.filter((c) => c[0] === "A" && c[1] === clientId && c[2] === false).length).toBeGreaterThanOrEqual(2),
  );
});

it("serializes human queue sync and sends final true when re-queued while cancel is in flight", async () => {
  const runningRun: Run = {
    id: "run-active-2",
    work_id: "A",
    room: "main",
    agent_id: "codex",
    trigger_msg_id: 1,
    blind_group_id: null,
    access_mode: "read",
    board_version: 1,
    prompt_upto_msg_id: 1,
    prompt_sha256: null,
    actual_model_id: null,
    input_msg_range: null,
    model_slug: null,
    effort_level: null,
    envelope_snapshot: "",
    status: "running",
    error_text: null,
    usage_json: "{}",
    started_at: 1,
    ended_at: null,
  };
  vi.mocked(api.listRuns).mockResolvedValue(runsPage([runningRun]));
  const cancelInFlight = deferred<null>();
  const queueSpy = vi
    .spyOn(api, "setHumanQueue")
    .mockResolvedValueOnce(null)
    .mockReturnValueOnce(cancelInFlight.promise)
    .mockResolvedValueOnce(null);

  await act(async () => root.render(<App />));
  const [, setWsStatus] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  await act(async () => setWsStatus(true));

  const enqueueText = async (msg: string) => {
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, msg);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const queueBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes(zhCN.queueSendBtn) || b.textContent?.trim() === zhCN.send,
    )!;
    await act(async () => queueBtn.click());
  };

  // 1. Queue first message -> confirmed true
  await enqueueText("第一条排队");
  await vi.waitFor(() => expect(queueSpy).toHaveBeenCalledTimes(1));
  const clientId = queueSpy.mock.calls[0]![1];
  expect(queueSpy).toHaveBeenNthCalledWith(1, "A", clientId, true);

  // 2. Cancel it -> false request is in flight
  const removeBtn = host.querySelector<HTMLButtonElement>(`button[title="${zhCN.queueRemove}"]`)!;
  await act(async () => removeBtn.click());
  await vi.waitFor(() => expect(queueSpy).toHaveBeenCalledTimes(2));
  expect(queueSpy).toHaveBeenNthCalledWith(2, "A", clientId, false);

  // 3. Re-queue BEFORE cancel resolves -> must wait (still 2 calls), then immediately send true once cancel finishes
  await enqueueText("取消后立刻重排");
  expect(queueSpy).toHaveBeenCalledTimes(2);

  await act(async () => {
    cancelInFlight.resolve(null);
    await Promise.resolve();
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(queueSpy).toHaveBeenCalledTimes(3));
  expect(queueSpy).toHaveBeenNthCalledWith(3, "A", clientId, true);
});

it("keeps POSIX root '/' distinct from unbound chats and preserves case-sensitive POSIX project groups", async () => {
  vi.mocked(api.listWorks).mockResolvedValue([
    { ...workA, id: "w-root", title: "Root Work", root_path: "/" },
    { ...workA, id: "w-upper", title: "Upper Work", root_path: "/Projects/App" },
    { ...workA, id: "w-lower", title: "Lower Work", root_path: "/Projects/app" },
    { ...workA, id: "w-unbound", title: "Unbound Work", root_path: null },
  ]);
  await act(async () => root.render(<App />));

  expect(host.querySelector('[data-work-group="/"]')).not.toBeNull();
  expect(host.querySelector('[data-work-group="/Projects/App"]')).not.toBeNull();
  expect(host.querySelector('[data-work-group="/Projects/app"]')).not.toBeNull();
  expect(host.querySelector('[data-work-group="__unbound__"]')).not.toBeNull();
});

it("remembers and restores the last visited room per work when switching works", async () => {
  const listMessagesSpy = vi.mocked(api.listMessages);
  await act(async () => root.render(<App />));
  // Initially in work A, main roundtable
  await vi.waitFor(() => expect(listMessagesSpy).toHaveBeenCalledWith("A", "main", 0));

  // Switch to claude solo room in work A
  await act(async () => host.querySelector<HTMLButtonElement>('button[data-room-tab="claude"]')!.click());
  await vi.waitFor(() => expect(listMessagesSpy).toHaveBeenCalledWith("A", "claude", 0));

  // Switch to work B (defaults to main)
  await clickText("aside span", workB.title);
  await vi.waitFor(() => expect(listMessagesSpy).toHaveBeenCalledWith("B", "main", 0));

  // Switch back to work A -> should restore claude solo room, not main
  listMessagesSpy.mockClear();
  await clickText("aside span", workA.title);
  await vi.waitFor(() => expect(listMessagesSpy).toHaveBeenNthCalledWith(1, "A", "claude", 0));
  expect(host.querySelector('button[data-room-tab="claude"]')?.className).toContain("font-semibold");
  expect(host.querySelector('button[data-room-tab="main"]')?.className).not.toContain("font-semibold");
});

it("quotes a solo message into another solo room composer draft without auto-sending and hides returnToMain", async () => {
  const sendSpy = vi.spyOn(api, "sendMessage");
  vi.mocked(api.listMessages).mockImplementation(async (workId, room) => {
    if (workId === "A" && room === "claude") {
      return [
        {
          id: 493,
          work_id: "A",
          room: "claude",
          sender_id: "claude",
          sender_kind: "agent",
          content_md: "方案第一行\n方案第二行",
          intent: "normal",
          quoted_msg_id: null,
          run_id: "run-493",
          mentions_json: "[]",
          choices_json: null,
          chosen_choice_id: null,
          created_at: 1000,
        },
      ];
    }
    return [];
  });
  await act(async () => root.render(<App />));

  // Leave an unsent draft in codex solo room first
  await act(async () => host.querySelector<HTMLButtonElement>('button[data-room-tab="codex"]')!.click());
  const codexInput = host.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(codexInput, "帮我只看第2点");
    codexInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Switch to claude solo room and verify returnToMain is gone
  await act(async () => host.querySelector<HTMLButtonElement>('button[data-room-tab="claude"]')!.click());
  await vi.waitFor(() => expect(host.textContent).toContain("方案第一行"));
  expect(host.textContent).not.toContain("回传圆桌");

  // Open unified "引用到…" dropdown and forward to Codex solo room
  const quoteBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("引用到…"))!;
  expect(quoteBtn).toBeTruthy();
  await act(async () => quoteBtn.click());
  expect(host.querySelector('button[data-quote-target="claude"]')).toBeNull();
  const codexItem = host.querySelector<HTMLButtonElement>('button[data-quote-target="codex"]')!;
  expect(codexItem).toBeTruthy();
  await act(async () => codexItem.click());

  // Should switch to codex solo room, show quote card, preserve clean draft in textarea, and NOT send yet
  await vi.waitFor(() => expect(host.querySelector('button[data-room-tab="codex"]')?.className).toContain("font-semibold"));
  const quoteCard = host.querySelector('[data-pending-quote="493"]');
  expect(quoteCard).not.toBeNull();
  expect(quoteCard?.textContent).toContain("来自 claude 单间 · #493");
  expect(quoteCard?.textContent).toContain("方案第一行");
  const nextInput = host.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(nextInput.value).toBe("帮我只看第2点");
  expect(sendSpy).not.toHaveBeenCalled();
});

it("shows all generated images on the agent reply and opens the selected image for saving", async () => {
  const ids = [1,2,3].map(n => "123e4567-e89b-12d3-a456-42661417400" + n + ".png");
  const content_md = ["已生成",...ids.map((id,i) => "![生成图片 " + (i+1) + "](myai-attachment://" + id + ")")].join("\n\n");
  vi.mocked(api.listMessages).mockImplementation(async (work,room) => work === "A" && room === "main" ? [{
    id: 502, work_id: work, room, sender_id:"codex", sender_kind:"agent", content_md,
    intent:"normal", quoted_msg_id:null, run_id:null, mentions_json:"[]", choices_json:null,
    chosen_choice_id:null, created_at:2000,
  }] : []);
  const get = vi.spyOn(api,"getAttachment").mockImplementation(async (_,id) => ({
    id, mime:"image/png", data_url:"data:image/png;base64,"+btoa(id),
  }));
  await act(async () => root.render(<App />));
  await vi.waitFor(() => expect(host.querySelectorAll('img[alt^="生成图片"]')).toHaveLength(3));
  expect(host.textContent).not.toContain("myai-attachment://");
  for (const id of ids) expect(get).toHaveBeenCalledWith("A",id);
  await act(async () => host.querySelector<HTMLImageElement>('img[alt="生成图片 2"]')!.click());
  expect(document.querySelector("[data-lightbox-save]")).toBeTruthy();
  expect(document.querySelectorAll('img[alt="生成图片 2"]')).toHaveLength(2);
});

it("restores md/pdf document chips and uuid.png image thumbnails when retracting a message", async () => {
  const imgId = "123e4567-e89b-12d3-a456-426614174000.png";
  const retractedContent = [
    "请帮我看下这两个文档和截图",
    "[附带文档：notes.md（共 18 字）]\n```markdown\n# 标题\n正文内容在这里\n```",
    "[附带文档：report.pdf（共 120 字）]\n```text\nPDF正文内容\n```",
    `![shot.png](myai-attachment://${imgId})`,
  ].join("\n\n");

  vi.mocked(api.listMessages).mockImplementation(async (workId, room) => {
    if (workId === "A" && room === "main") {
      return [
        {
          id: 501,
          work_id: "A",
          room: "main",
          sender_id: "human",
          sender_kind: "human",
          content_md: retractedContent,
          intent: "normal",
          quoted_msg_id: null,
          run_id: null,
          mentions_json: "[]",
          choices_json: null,
          chosen_choice_id: null,
          created_at: 2000,
        },
      ];
    }
    return [];
  });
  vi.spyOn(api, "retractMessage").mockResolvedValue({
    content_md: retractedContent,
    deleted_count: 1,
  });
  vi.spyOn(api, "getAttachment").mockResolvedValue({
    id: imgId,
    mime: "image/png",
    data_url: "data:image/png;base64,iVBORw0KGgo=",
  });

  await act(async () => root.render(<App />));
  await vi.waitFor(() => expect(host.textContent).toContain("请帮我看下这两个文档和截图"));

  const retractBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("撤回"))!;
  expect(retractBtn).toBeTruthy();
  await act(async () => retractBtn.click());

  await vi.waitFor(() => {
    const input = host.querySelector<HTMLTextAreaElement>("textarea");
    expect(input?.value).toBe("请帮我看下这两个文档和截图");
  });
  expect(host.textContent).toContain("notes.md");
  expect(host.textContent).toContain("report.pdf");
  const thumb = host.querySelector<HTMLImageElement>('img[alt="shot.png"]');
  expect(thumb).not.toBeNull();
  expect(thumb?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
});

it("excludes active runs from the inbox and allows dismissing stopped results", async () => {
  vi.spyOn(api, "listInbox").mockResolvedValue({
    items: [
      { id: "stop:1", kind: "stopped", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "已停止", detail: "停止运行", created_at: 3500 },
      { id: "run:1", kind: "running", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "执行中", detail: "正在分析", created_at: 3000 },
      { id: "fail:2", kind: "failed", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "报错阻塞", detail: "超时失败", created_at: 2000 },
      { id: "prop:3", kind: "proposal", work_id: workB.id, work_title: workB.title, room: "main", agent_id: null, title: "待审批提案", detail: "新增红线 R9", created_at: 1000 },
    ],
  });

  await act(async () => root.render(<App />));
  const openBtn = await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("待处理") && b.textContent?.includes("3"));
    expect(btn).toBeTruthy();
    return btn!;
  });

  await act(async () => openBtn.click());
  const modal = host.querySelector("[data-inbox-modal]")!;
  expect(modal).not.toBeNull();
  const scope=(label:string)=>[...modal.querySelectorAll("button")].find(b=>b.textContent===label)!;
  await act(async()=>scope("当前工作").click());
  expect(modal.textContent).not.toContain("正在分析");
  expect(modal.textContent).toContain("停止运行");
  expect(modal.textContent).toContain("报错阻塞");
  expect(modal.textContent).not.toContain("新增红线 R9");
  await act(async()=>scope("全部工作").click());
  expect(modal.textContent).toContain("新增红线 R9");
  expect(modal.querySelector('[data-dismiss-inbox="run:1"]')).toBeNull();
  const dismissFail = modal.querySelector<HTMLButtonElement>('[data-dismiss-inbox="fail:2"]')!;
  expect(dismissFail).not.toBeNull();

  await act(async () => dismissFail.click());
  expect(modal.textContent).not.toContain("超时失败");
  expect(modal.textContent).toContain("新增红线 R9");
  expect(openBtn.textContent).toContain("2");

  const dismissAll = modal.querySelector<HTMLButtonElement>("[data-dismiss-all-inbox]")!;
  expect(dismissAll).not.toBeNull();
  await act(async () => dismissAll.click());
  expect(modal.textContent).not.toContain("新增红线 R9");
  expect(modal.textContent).not.toContain("停止运行");
  expect(openBtn.textContent).not.toMatch(/\d/);
});

it("refreshes inbox immediately on run_status and auto-dismisses failed items when navigated to", async () => {
  let onEvent: ((ev: unknown) => void) | null = null;
  vi.mocked(connectSocket).mockImplementation((cb) => {
    onEvent = cb as (ev: unknown) => void;
    return () => {};
  });
  let inboxItems: Awaited<ReturnType<typeof api.listInbox>>["items"] = [
    { id: "run:10", kind: "running", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "执行中", detail: "只读任务", created_at: 3000 },
    { id: "fail:20", kind: "failed", work_id: workB.id, work_title: workB.title, room: "main", agent_id: "codex", title: "执行失败", detail: "网络断开", created_at: 2000 },
    { id: "prop:30", kind: "proposal", work_id: workB.id, work_title: workB.title, room: "main", agent_id: "codex", title: "待审批提案", detail: "新增红线", created_at: 1000 },
  ];
  vi.spyOn(api, "listInbox").mockImplementation(async () => ({ items: inboxItems }));

  await act(async () => root.render(<App />));
  await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("待处理") && b.textContent?.includes("2"));
    expect(btn).toBeTruthy();
  });

  // 1) When run completes, inbox refreshes immediately via WebSocket without waiting 15s
  inboxItems = inboxItems.map(item => item.id === "run:10" ? {...item,kind:"completed",id:"result:10",work_id:workB.id,title:"已完成"} : item);
  await act(async () => {
    onEvent?.({ type: "run_status", run_id: "10", work_id: workA.id, room: "main", agent_id: "codex", status: "completed" });
  });
  await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("待处理") && b.textContent?.includes("3"));
    expect(btn).toBeTruthy();
  });

  // 2) Switching into workB:main auto-dismisses both run results, while keeping proposal prop:30
  await clickText("aside span", workB.title);
  await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("待处理") && b.textContent?.includes("1"));
    expect(btn).toBeTruthy();
  });
});

it("auto-dismisses failed inbox items that finish loading right after switching into that room", async () => {
  const pendingInbox = deferred<Awaited<ReturnType<typeof api.listInbox>>>();
  vi.spyOn(api, "listInbox").mockImplementation(() => pendingInbox.promise);

  await act(async () => root.render(<App />));
  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent).toBe(workA.title);
  });

  // Switch into workB:main BEFORE listInbox resolves
  await clickText("aside span", workB.title);
  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent).toBe(workB.title);
  });

  // Now listInbox resolves with a failed item and a proposal in workB:main
  await act(async () => {
    pendingInbox.resolve({
      items: [
        { id: "fail:21", kind: "failed", work_id: workB.id, work_title: workB.title, room: "main", agent_id: "codex", title: "执行失败", detail: "延迟加载的报错", created_at: 2000 },
        { id: "prop:31", kind: "proposal", work_id: workB.id, work_title: workB.title, room: "main", agent_id: "codex", title: "待审批提案", detail: "新增红线", created_at: 1000 },
      ],
    });
  });

  // fail:21 should be auto-dismissed, leaving only prop:31 (badge = 1)
  await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("待处理") && b.textContent?.includes("1"));
    expect(btn).toBeTruthy();
  });
});

it("does not auto-dismiss new failures after an in-flight inbox request fails or overlaps", async () => {
  let onEvent: ((ev: unknown) => void) | null = null;
  vi.mocked(connectSocket).mockImplementation((cb) => {
    onEvent = cb as (ev: unknown) => void;
    return () => {};
  });
  const req1 = deferred<Awaited<ReturnType<typeof api.listInbox>>>();
  const req2 = deferred<Awaited<ReturnType<typeof api.listInbox>>>();
  const req3 = deferred<Awaited<ReturnType<typeof api.listInbox>>>();
  const listInboxSpy = vi.spyOn(api, "listInbox")
    .mockImplementationOnce(() => req1.promise)
    .mockImplementationOnce(() => req2.promise)
    .mockImplementationOnce(() => req3.promise);

  await act(async () => root.render(<App />));
  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent).toBe(workA.title);
    expect(listInboxSpy).toHaveBeenCalledTimes(1);
  });

  // Switch into workB:main while req1 is still in flight
  await clickText("aside span", workB.title);
  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent).toBe(workB.title);
  });

  // Case 1: req1 fails -> pending auto-dismiss must clear so req2's new failure is NOT auto-dismissed
  await act(async () => {
    req1.reject(new Error("network down"));
  });
  await act(async () => {
    onEvent?.({ type: "run_status", run_id: "new-fail", work_id: workB.id, room: "main", agent_id: "codex", status: "failed" });
  });
  await vi.waitFor(() => expect(listInboxSpy).toHaveBeenCalledTimes(2));
  await act(async () => {
    req2.resolve({
      items: [
        { id: "fail:new-1", kind: "failed", work_id: workB.id, work_title: workB.title, room: "main", agent_id: "codex", title: "执行失败", detail: "新发生的报错", created_at: 3000 },
      ],
    });
  });
  await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("待处理") && b.textContent?.includes("1"));
    expect(btn).toBeTruthy();
  });

  // Case 2: Overlapping requests — req3 starts before switch to workA, req4 starts after switch
  const req4 = deferred<Awaited<ReturnType<typeof api.listInbox>>>();
  listInboxSpy.mockImplementationOnce(() => req4.promise);
  await act(async () => {
    onEvent?.({ type: "run_status", run_id: "pre-switch", work_id: workA.id, room: "main", agent_id: "codex", status: "failed" });
  });
  await vi.waitFor(() => expect(listInboxSpy).toHaveBeenCalledTimes(3));
  await clickText("aside span", workA.title);
  await vi.waitFor(() => {
    expect(host.querySelector("h1")?.textContent).toBe(workA.title);
  });
  // Trigger req4 AFTER switching to workA
  await act(async () => {
    onEvent?.({ type: "run_status", run_id: "post-switch", work_id: workA.id, room: "main", agent_id: "codex", status: "failed" });
  });
  await vi.waitFor(() => expect(listInboxSpy).toHaveBeenCalledTimes(4));
  // req4 resolves with a brand new failure in workA + old failure from before switch
  await act(async () => {
    req4.resolve({
      items: [
        { id: "fail:old-a", kind: "failed", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "执行失败", detail: "切换前的报错", created_at: 4000 },
        { id: "fail:new-a", kind: "failed", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "执行失败", detail: "切换后新报错", created_at: 5000 },
      ],
    });
  });
  // req3 (started before switch) resolves only with fail:old-a -> only fail:old-a is auto-dismissed, fail:new-a stays!
  await act(async () => {
    req3.resolve({
      items: [
        { id: "fail:old-a", kind: "failed", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "执行失败", detail: "切换前的报错", created_at: 4000 },
      ],
    });
  });
  await vi.waitFor(() => {
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("待处理") && b.textContent?.includes("1"));
    expect(btn).toBeTruthy();
  });
});

it.each(["work", "room"])("never remounts old history during a %s switch", async kind => {
  const old: Message = {
    id: 911, work_id: "A", room: "main", sender_kind: "agent", sender_id: "codex",
    intent: "normal", content_md: "old history", mentions_json: "[]", choices_json: null,
    chosen_choice_id: null, quoted_msg_id: null, run_id: null, created_at: 1,
  };
  vi.mocked(api.listMessages).mockImplementation(async (work, room) =>
    work === "A" && room === "main" ? [old] : [{...old, id: 912, work_id: work, room, content_md: "next history"}]);
  await act(async () => root.render(<App />));
  expect(host.querySelector("#message-911")).toBeTruthy();
  // Inspect intermediate commits, not just the DOM after the loading effect clears it.
  const remounted: Element[] = [];
  const observer = new MutationObserver(records => {
    for (const record of records) for (const node of Array.from(record.addedNodes)) {
      if (node instanceof Element && (node.id === "message-911" || node.querySelector("#message-911"))) {
        remounted.push(node);
      }
    }
  });
  observer.observe(host, { childList: true, subtree: true });
  try {
    if (kind === "work") await clickText("aside span", workB.title);
    else await act(async () => host.querySelector<HTMLButtonElement>('button[data-room-tab="claude"]')!.click());
    expect(host.querySelector("#message-912")).toBeTruthy();
    expect(remounted).toHaveLength(0);
  } finally { observer.disconnect(); }
});

it("allows cancelling a cascade before deleting replies or restoring the draft", async () => {
  const original: Message = {id: 61, work_id:"A", room:"main", sender_kind:"human", sender_id:"human",
    intent:"normal",content_md:"interjection",mentions_json:"[]",choices_json:null,
    chosen_choice_id:null,quoted_msg_id:null,run_id:null,created_at:1};
  vi.mocked(api.listMessages).mockResolvedValue([original]);
  const token = "a".repeat(64);
  const retract = vi.spyOn(api,"retractMessage").mockResolvedValue({
    content_md:original.content_md,deleted_count:0,preview:{token,additional:2,replies:1},
  });
  const confirm = vi.spyOn(window,"confirm").mockReturnValue(false);
  await act(async () => root.render(<App />));
  const button = host.querySelector<HTMLButtonElement>('#message-61 button[title^="撤回"]')!;
  await act(async () => button.click());
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/2 条消息.*1 条 AI 回复/));
  expect(retract).toHaveBeenCalledTimes(1);
  expect(host.querySelector("textarea")?.value).not.toBe("interjection");
  confirm.mockReturnValue(true);
  retract.mockResolvedValueOnce({content_md:"interjection",deleted_count:0,preview:{token,additional:2,replies:1}})
    .mockResolvedValueOnce({content_md:"interjection",deleted_count:3});
  await act(async () => button.click());
  expect(retract).toHaveBeenLastCalledWith("A","main",61,token);
  expect(host.querySelector("textarea")?.value).toBe("interjection");
});

function mockStorage() {
  const store = new Map<string, string>();
  const origStorage = Object.getOwnPropertyDescriptor(window, "localStorage");
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    },
  });
  return () => {
    if (origStorage) Object.defineProperty(window, "localStorage", origStorage);
    else Reflect.deleteProperty(window, "localStorage");
  };
}

it("keeps the drawer selection and collapse state per work across switches and reloads", async () => {
  const restoreStorage = mockStorage();
  try {
    const selected = () => host.querySelector('[data-drawer-tab][aria-pressed="true"]')?.getAttribute("data-drawer-tab");
    await act(async () => root.render(<App />));
    expect(selected()).toBe("board");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-drawer-tab="timeline"]')!.click());
    await clickText("aside span", workB.title);
    expect(selected()).toBe("board");
    await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${zhCN.collapseWorkbench}"]`)!.click());
    await clickText("aside span", workA.title);
    expect(selected()).toBe("timeline");
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<App />));
    await clickText("aside span", workA.title);
    expect(selected()).toBe("timeline");
    await clickText("aside span", workB.title);
    expect(selected()).toBeUndefined();
  } finally { restoreStorage(); }
});

it("ignores a corrupt drawer preference and keeps a chosen tab even without rules", async () => {
  const restoreStorage = mockStorage();
  try {
    window.localStorage.setItem("myai:drawer:A", JSON.stringify({tab:"obsolete",open:true}));
    window.localStorage.setItem("myai:drawer:B", JSON.stringify({tab:"files",open:true}));
    vi.mocked(api.listBoard).mockResolvedValue([]);
    await act(async () => root.render(<App />));
    expect(host.querySelector("[data-drawer-tab]")).toBeNull();
    await clickText("aside span", workB.title);
    expect(host.querySelector('[data-drawer-tab="files"]')?.getAttribute("aria-pressed")).toBe("true");
  } finally { restoreStorage(); }
});

it("opens the right work and suggestion from a live inbox event without accepting or editing it",async()=>{
  const input={id:"plan:54",kind:"plan" as const,work_id:"B",work_title:workB.title,room:"codex",agent_id:"codex",title:"任务树更新建议",
    detail:"申请 AI 完成 · 第 1 步 · r3",created_at:30,message_id:54,display_no:3,plan_change:{operation:"complete" as const,revision:3,step:1}};
  const refresh=vi.spyOn(api,"listInbox").mockResolvedValue({items:[]});
  const plans=vi.spyOn(api,"taskPlan").mockImplementation(async id=>({work_id:id,revision:3,version:1,goal:"交付",history:[],evidence:[],
    proposals:[54,55].map(n=>({message_id:n,run_id:"result-"+n,agent_id:"codex",room:"codex",revision:3,at:30,status:"pending" as const,
      proposal:{kind:"complete" as const,step:1,reason:id+"依据"+n}})),
    steps:[{id:"s",title:id+"步骤",criteria:"核验",depends_on:[],verdict:"open",note:"",run_ids:[]}]}));
  const resolve=vi.spyOn(api,"resolvePlanProposal");
  const save=vi.spyOn(api,"updateTaskPlan");
  await act(async()=>root.render(<App/>));
  refresh.mockResolvedValue({items:[input]});
  const [receive]=vi.mocked(connectSocket).mock.calls.at(-1)!;
  await act(async()=>receive({type:"task_plan_changed",work_id:"B",revision:3}));
  const open=[...host.querySelectorAll("button")].find(b=>b.textContent?.includes("待处理") && b.textContent.includes("1"));
  expect(open).toBeTruthy();
  await act(async()=>open!.click());
  const modal=host.querySelector("[data-inbox-modal]")!;
  expect(modal.querySelector("[data-dismiss-inbox]")).toBeNull();
  const target=[...modal.querySelectorAll("button")].find(b=>b.textContent?.includes("申请 AI 完成 · 第 1 步"));
  expect(target?.textContent).toContain("单间 #3");
  expect(target?.textContent).not.toContain("#54");
  await act(async()=>target!.click());
  expect(plans).toHaveBeenCalledWith("B");
  const dialog=document.querySelector(".plan-dialog");
  expect(dialog?.textContent).toContain("B依据54");
  expect(dialog?.textContent).toContain("同意并标记 AI 完成");
  expect(dialog?.textContent).toContain("仍需等你核验");
  expect(dialog?.textContent).not.toMatch(/A依据|B依据55/);
  expect(resolve).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it("auto-dismisses completed results in the currently visible active room while keeping hidden-tab completions", async () => {
  let onEvent: ((ev: unknown) => void) | null = null;
  vi.mocked(connectSocket).mockImplementation((cb) => {
    onEvent = cb as (ev: unknown) => void;
    return () => {};
  });
  let inboxItems: Awaited<ReturnType<typeof api.listInbox>>["items"] = [];
  vi.spyOn(api, "listInbox").mockImplementation(async () => ({ items: inboxItems }));

  await act(async () => root.render(<App />));
  await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe(workA.title));

  inboxItems = [
    { id: "result:r-visible", kind: "completed", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "已完成", detail: "有新回复，点击查看", created_at: 4000 },
  ];
  await act(async () => {
    onEvent?.({ type: "run_status", run_id: "r-visible", work_id: workA.id, room: "main", agent_id: "codex", status: "completed" });
  });
  await vi.waitFor(() => {
    const btn = host.querySelector<HTMLButtonElement>("[data-open-inbox]");
    expect(btn).toBeTruthy();
    expect(btn?.textContent).not.toMatch(/\d/);
  });

  const origVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  try {
    inboxItems = [
      ...inboxItems,
      { id: "result:r-hidden", kind: "completed", work_id: workA.id, work_title: workA.title, room: "main", agent_id: "codex", title: "已完成", detail: "有新回复，点击查看", created_at: 5000 },
    ];
    await act(async () => {
      onEvent?.({ type: "run_status", run_id: "r-hidden", work_id: workA.id, room: "main", agent_id: "codex", status: "completed" });
    });
    await vi.waitFor(() => {
      const btn = host.querySelector<HTMLButtonElement>("[data-open-inbox]");
      expect(btn?.textContent).toContain("1");
    });
  } finally {
    if (origVisibility) Object.defineProperty(document, "visibilityState", origVisibility);
    else delete (document as { visibilityState?: string }).visibilityState;
  }
});
