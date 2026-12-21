// @vitest-environment jsdom
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message, Run, TaskPlan, Work } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { LedgerModal } from "../src/components/LedgerModal.tsx";
import { SnapshotsDrawer } from "../src/components/SnapshotsDrawer.tsx";
import { App } from "../src/App.tsx";
import { dependencyRows, dependencyPath, fitDependencyRows } from "../src/lib/dependencyLayout.ts";
import { phoneView } from "../src/lib/phoneView.ts";
import { groupActivity } from "../src/lib/activityGraph.ts";
import { api, connectSocket, type AgentInfo } from "../src/lib/api.ts";

vi.mock("../src/lib/api.ts", async (original) => ({
  ...await original<typeof import("../src/lib/api.ts")>(),
  connectSocket: vi.fn(() => () => {}),
}));

const codexAgent: AgentInfo = {
  agent_id: "codex",
  is_custom: false,
  label: "Codex",
  driver: "codex",
  enabled: true,
  default_model: "gpt-5.4",
  default_effort: "medium",
  remote_host_hint: null,
  auth: { kind: "local_cli", configured: true, source: "cli", masked_hint: null },
  capabilities: {
    authKind: "local_cli",
    allowAutoParticipate: true,
    canAccessLocalFiles: true,
    canEnforceReadOnly: true,
    canSelectModelPerTurn: true,
    canResumeSession: true,
    canStopMidTurn: true,
    supportsPerTurnSystemPrompt: false,
    reportsUsageLimitResetAt: false,
    supportedEfforts: ["low", "medium", "high"],
  },
};

const gitWork: Work = {
  id: "W-GIT",
  title: "代码目录工作",
  root_path: "C:\\workspace\\demo-project",
  rigor_level: "L1",
  work_mode: "standard",
  language_mode: "auto",
  board_version: 1,
  members: ["codex"],
  created_at: 1,
  updated_at: 1,
};

const sampleRun: Run = {
  id: "run-12345678",
  work_id: "W-GIT",
  room: "codex",
  agent_id: "codex",
  trigger_msg_id: 1,
  blind_group_id: null,
  access_mode: "write",
  board_version: 1,
  prompt_upto_msg_id: 1,
  prompt_sha256: "a".repeat(64),
  actual_model_id: "gpt-5.4-live",
  input_msg_range: "#1..#1",
  model_slug: "gpt-5.4",
  effort_level: "medium",
  envelope_snapshot: "",
  status: "completed",
  error_text: null,
  usage_json: "{}",
  started_at: 1000,
  ended_at: 2000,
};

const sampleMsg: Message = {
  id: 2,
  work_id: "W-GIT",
  room: "codex",
  sender_id: "codex",
  sender_kind: "agent",
  intent: "normal",
  content_md: "已完成修改",
  mentions_json: "[]",
  choices_json: null,
  chosen_choice_id: null,
  quoted_msg_id: null,
  run_id: "run-12345678",
  created_at: 2000,
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try { window.localStorage?.clear?.(); } catch { /* ignore */ }
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  URL.createObjectURL = vi.fn(() => "blob:mock");
  URL.revokeObjectURL = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(api, "listAgents").mockResolvedValue([codexAgent]);
  vi.spyOn(api, "listModels").mockResolvedValue([{ id: "gpt-5.4", label: "GPT-5.4" }]);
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
  vi.spyOn(api, "listWorks").mockResolvedValue([gitWork]);
  vi.spyOn(api, "health").mockResolvedValue({ agents: [] });
  vi.spyOn(api, "listMessages").mockResolvedValue([sampleMsg]);
  vi.spyOn(api, "listBoard").mockResolvedValue([]);
  vi.spyOn(api, "listRuns").mockResolvedValue({ runs: [sampleRun], total: 1, has_more: false });
  vi.spyOn(api, "usageSummary").mockResolvedValue({ global: [], work: null });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("displays per-message actual_model_id and input_msg_range badges and exports audit ledger (3E)", async () => {
  vi.spyOn(api, "getLedgerJson").mockResolvedValue({
    work: gitWork,
    timeline: [
      {
        type: "run",
        at: 1000,
        run: { ...sampleRun, actual_model_id: null, run_id: sampleRun.id, requested_model: "gpt-5.4" },
      },
    ],
  });
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const getMd = vi.spyOn(api, "getLedgerMarkdown").mockResolvedValue("# 工作审计账本");

  await act(async () => root.render(<App />));

  // Message header shows actual_model_id and input_msg_range
  expect(host.textContent).toContain("gpt-5.4-live · 消息 #1");
  expect(host.textContent).not.toContain("消息 #1..#1");
  expect(host.querySelector('article span[title*="#1..#1"]')).not.toBeNull();

  // Open Ledger Modal
  const ledgerBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("header button")).find((b) =>
    b.textContent?.includes(zhCN.ledgerBtn),
  )!;
  await act(async () => ledgerBtn.click());

  expect(host.textContent).toContain(zhCN.ledgerModalTitle);
  expect(host.textContent).toContain("aaaaaaaaaaaa");
  expect(host.textContent).toContain(zhCN.ledgerRequestedModelLabel + ": gpt-5.4");
  expect(host.textContent).toContain(zhCN.ledgerActualModelLabel + ": " + zhCN.ledgerModelUnreported);
  expect(host.textContent).toContain(zhCN.ledgerStatusLabel + "：" + zhCN.statusCompleted);

  const exportMdBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes(zhCN.ledgerExportMd),
  )!;
  await act(async () => exportMdBtn.click());
  expect(getMd).toHaveBeenCalledWith("W-GIT", expect.any(AbortSignal));
  expect(download).toHaveBeenCalledTimes(1);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock");
});

it("opens SnapshotsDrawer, loads diff preview, and restores snapshot with backup_ref notice (T19)", async () => {
  vi.spyOn(api, "listSnapshots").mockResolvedValue([
    {
      run_id: "run-12345678",
      work_id: "W-GIT",
      root_path: "C:\\workspace\\demo-project",
      base_head: "1111111",
      pre_tree_ref: "2222222",
      post_tree_ref: "3333333",
      changed_files_json: JSON.stringify(["src/app.ts"]),
      diff_summary: "1 file changed, 2 insertions(+)",
      backup_ref: null,
      created_at: 2000,
    },
  ]);
  const getDiff = vi.spyOn(api, "snapshotDiff").mockResolvedValue({
    diff: "@@ -1 +1 @@\n-old\n+new",
    truncated: false,
  });
  const restore = vi.spyOn(api, "restoreSnapshot").mockResolvedValue({ backup_ref: "abcdef1234567890" });

  await act(async () => root.render(<App />));

  const snapBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("header button")).find((b) =>
    b.textContent?.includes(zhCN.snapshotsBtn),
  )!;
  await act(async () => snapBtn.click());

  expect(host.textContent).toContain("src/app.ts");
  expect(host.textContent).toContain("1 file changed, 2 insertions(+)");

  const diffBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("aside button")).find((b) =>
    b.textContent?.includes(zhCN.snapshotViewDiff),
  )!;
  await act(async () => diffBtn.click());
  expect(getDiff).toHaveBeenCalledWith("W-GIT", "run-12345678");
  expect(host.textContent).toContain("+new");

  const restoreBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes(zhCN.snapshotRestoreBtn),
  )!;
  await act(async () => restoreBtn.click());
  expect(restore).toHaveBeenCalledWith("W-GIT", "run-12345678");
  expect(host.textContent).toContain("abcdef123456");
});

function button(label: string, index = 0) {
  const matches = [...host.querySelectorAll("button")].filter(b => b.textContent?.trim() === label);
  return matches[index]!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

it("decodes a real Markdown response and preserves the daemon's JSON error message", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response("# 工作审计账本\n", {headers:{"Content-Type":"text/markdown"}}))
    .mockResolvedValueOnce(Response.json({error:"仅限本机访问"}, {status:403}));
  vi.stubGlobal("fetch", fetchMock);
  await expect(api.getLedgerMarkdown("A")).resolves.toBe("# 工作审计账本\n");
  await expect(api.getLedgerMarkdown("A")).rejects.toThrow("仅限本机访问");
});

it.each(["close", "switch"])("discards a late Markdown download on %s", async action => {
  vi.spyOn(api,"getLedgerJson").mockImplementation(async id => ({work:{...gitWork,id},timeline:[]}));
  const pending = deferred<string>();
  const fetchMd = vi.spyOn(api,"getLedgerMarkdown").mockReturnValue(pending.promise);
  const modal = (id:string) => <LedgerModal workId={id} onClose={() => root.render(null)} />;
  await act(async () => root.render(modal("A")));
  await act(async () => button(zhCN.ledgerExportMd).click());
  await act(async () => {
    if (action === "switch") root.render(modal("B"));
    else host.querySelector<HTMLButtonElement>(`button[title="${zhCN.close}"]`)!.click();
  });
  expect(fetchMd.mock.calls[0][1]?.aborted).toBe(true);
  await act(async () => pending.resolve("A"));
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it.each(["json", "md"])("cleans up the Blob URL and reports a %s download failure", async format => {
  vi.spyOn(api,"getLedgerJson").mockResolvedValue({work:gitWork,timeline:[]});
  vi.spyOn(api,"getLedgerMarkdown").mockResolvedValue("# 正文");
  vi.spyOn(HTMLAnchorElement.prototype,"click").mockImplementation(() => {throw new Error("download failed");});
  await act(async () => root.render(<LedgerModal workId={gitWork.id} onClose={() => {}} />));
  await act(async () => button(format === "md" ? zhCN.ledgerExportMd : zhCN.ledgerExportJson).click());
  expect(host.textContent).toContain("download failed");
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock");
  expect(document.querySelector("a[download]")).toBeNull();
});

it("shows independent audit fields on historical messages outside the recent runs window without prompt hash", async () => {
  vi.mocked(api.listRuns).mockResolvedValue({ runs: [], total: 0, has_more: false });
  const hashes = "c".repeat(64);
  vi.mocked(api.listMessages).mockResolvedValue([
    {actual_model_id:"reported-only",input_msg_range:null,prompt_sha256:null},
    {actual_model_id:null,input_msg_range:"range-only",prompt_sha256:null},
    {actual_model_id:null,input_msg_range:null,prompt_sha256:hashes},
  ].map((run_audit,i) => ({...sampleMsg,id:10+i,run_id:"old-"+i,run_audit})));
  await act(async () => root.render(<App />));
  for (const field of ["reported-only","range-only"]) expect(host.textContent).toContain(field);
  expect(host.textContent).not.toContain(hashes.slice(0,12));
  expect(host.querySelector(`[title*="${hashes}"]`)).toBeNull();
});

it("keeps restore locked while other diffs finish, and keeps the receipt when refresh fails", async () => {
  const snap = {work_id:"A",root_path:"F:/repo",base_head:null,pre_tree_ref:"before",post_tree_ref:"after",
    changed_files_json:"[]",diff_summary:"",backup_ref:null,created_at:1};
  vi.spyOn(api,"listSnapshots").mockResolvedValueOnce([
    {...snap,run_id:"1"},{...snap,run_id:"2"},{...snap,run_id:"3",post_tree_ref:null}
  ]).mockRejectedValueOnce(new Error("list unavailable"));
  const restoring = deferred<{backup_ref:string}>();
  const restore = vi.spyOn(api,"restoreSnapshot").mockReturnValue(restoring.promise);
  vi.spyOn(api,"snapshotDiff").mockRejectedValueOnce(new Error("diff failed"))
    .mockResolvedValueOnce({diff:"+ok",truncated:true});
  await act(async () => root.render(<SnapshotsDrawer workId="A" workTitle="A" onClose={() => {}} />));
  expect(button(zhCN.snapshotViewDiff,2).disabled).toBe(true);
  expect(button(zhCN.snapshotRestoreBtn,2).disabled).toBe(true);
  expect(host.textContent).toContain(zhCN.snapshotPending);
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  await act(async () => button(zhCN.snapshotRestoreBtn).click());
  expect(restore).not.toHaveBeenCalled();
  await act(async () => button(zhCN.snapshotRestoreBtn).click());
  await act(async () => button(zhCN.snapshotViewDiff,1).click());
  expect(host.textContent).toContain("diff failed");
  expect(host.querySelector("pre")?.textContent).not.toContain(zhCN.checking);
  expect(button(zhCN.snapshotRestoring).disabled).toBe(true);
  expect(button(zhCN.snapshotRestoreBtn).disabled).toBe(true);
  await act(async () => button(zhCN.snapshotHideDiff).click());
  await act(async () => button(zhCN.snapshotViewDiff,1).click());
  expect(host.textContent).toContain(zhCN.snapshotDiffTruncated);
  const backup = "deaf".repeat(10);
  await act(async () => restoring.resolve({backup_ref:backup}));
  expect(host.textContent).toContain(zhCN.snapshotRestoredPrefix + backup);
  expect(host.textContent).toContain(zhCN.snapshotRefreshFailed + "：list unavailable");
  restore.mockRejectedValueOnce(new Error("目录有待执行或正在进行的写入"));
  await act(async () => button(zhCN.snapshotRestoreBtn).click());
  expect(host.textContent).toContain("目录有待执行或正在进行的写入");
});

it("shows the completed delivery on refresh and opens its specific diff", async () => {
  const snap = { work_id:gitWork.id, run_id:sampleRun.id, root_path:gitWork.root_path!, base_head:null,
    pre_tree_ref:"before", post_tree_ref:"after", changed_files_json:'["source.ts"]', diff_summary:"+2",
    backup_ref:null, created_at:1 };
  vi.spyOn(api, "listSnapshots").mockResolvedValueOnce([{...snap, post_tree_ref:null}])
    .mockResolvedValue([{...snap, run_id:"other"}, snap]);
  const diff = vi.spyOn(api,"snapshotDiff").mockResolvedValue({diff:"+target",truncated:false});
  await act(async () => root.render(<App />));
  expect(host.querySelector("main section code")).toBeNull();
  const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  await act(async () => receive({type:"run_status",status:"completed",work_id:gitWork.id,room:"codex",run_id:snap.run_id}));
  const card = host.querySelector("article section.furrow-card")!;
  expect(card.textContent).toContain("source.ts");
  await act(async () => Array.from(card.querySelectorAll("button")).find(button=>button.textContent===zhCN.snapshotViewDiff)!.click());
  expect(diff).toHaveBeenCalledTimes(1);
  expect(diff).toHaveBeenCalledWith(gitWork.id, snap.run_id);
  expect(host.textContent).toContain("+target");
});

async function openTaskTree(tab:"tree"|"timeline"="tree") {
  await act(async () => root.render(<App />));
  // Open drawer if collapsed, then switch to the requested tab.
  let treeTab = host.querySelector<HTMLButtonElement>(`[data-drawer-tab="${tab}"]`);
  if (!treeTab) {
    const toggleBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      (b.getAttribute("title") ?? "").includes("小黑板") || (b.getAttribute("aria-label") ?? "").includes("小黑板"),
    );
    if (toggleBtn) await act(async () => toggleBtn.click());
    treeTab = host.querySelector<HTMLButtonElement>(`[data-drawer-tab="${tab}"]`);
  }
  expect(treeTab).toBeTruthy();
  await act(async () => treeTab!.click());
  if(tab==="timeline") {
    const all=host.querySelector<HTMLButtonElement>('[data-filter="all"]')!;
    await act(async()=>all.click());
  }
  return treeTab!;
}

it("counts accepted steps independently of runs, shows both branches and disables stale approval",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:8,version:1,goal:"测试交付",history:[],
    evidence:[{id:sampleRun.id,at:2000,reply_id:2,agent_id:"codex",room:"codex",status:"completed"}],
    steps:[[],["1"],["1"],["2","3"]].map((depends_on,i)=>({
      id:String(i+1),title:"任务"+i,criteria:"",depends_on,verdict:i===3?"returned":"accepted",
      note:i===3?"补充来源":"",run_ids:[sampleRun.id],
    }))};
  vi.spyOn(api,"planAttempt").mockResolvedValue({trigger:{sender_id:"human",sender_kind:"human",id:1},
    queued:0,started:500,usage:{input_tokens:91,output_tokens:13,usage_scope:"turn"},error:null,
    snapshot:{files:["app.ts"],pruned:false,summary:""},reviews:[{reviewer_agent_id:"claude",verdict:"approved",updated_at:1}]});
  vi.spyOn(api,"runInputs").mockResolvedValue({room_ids:[1],notes_room:null,notes_ids:[]});
  const fetch=vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  const update=vi.spyOn(api,"updateTaskPlan").mockResolvedValue(plan);
  await openTaskTree();
  expect(host.querySelector(".work-plan-progress")?.textContent).toContain("3/4");
  expect(host.querySelectorAll(".plan-rails path")).toHaveLength(4);
  const levels = Array.from(host.querySelectorAll(".plan-level")).map(row =>
    Array.from(row.querySelectorAll("[data-plan-step]")).map(step=>step.getAttribute("data-plan-step")));
  expect(levels).toEqual([["1"],["2","3"],["4"]]);
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-plan-step="2"]')!.focus());
  expect(Array.from(host.querySelectorAll("[data-related]")).map(el=>el.getAttribute("data-plan-step"))).toEqual(["1","4"]);
  expect(host.querySelector('[data-plan-step="4"]')?.textContent).toContain("补充来源");
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-plan-step="4"]')!.click());
  const detail=document.querySelector(".plan-trace")!.textContent;
  expect(detail).toContain("输入 91 · 输出 13");
  expect(detail).toContain("app.ts");
  expect(detail).toContain("触发消息 · 全局 #1");
  expect(detail).toMatch(/claude/i);
  const accept=()=>document.querySelector<HTMLButtonElement>(".plan-dialog .plan-primary")!;
  expect(accept().disabled).toBe(false);
  const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  fetch.mockResolvedValue({...plan,revision:9});
  await act(async()=>receive({type:"task_plan_changed",work_id:"not-this-work",revision:9}));
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async()=>receive({type:"task_plan_changed",work_id:gitWork.id,revision:9}));
  expect(document.querySelector(".plan-dialog [role=alert]")?.textContent).toContain("计划已在其他窗口更新");
  await act(async()=>accept().click());
  expect(update).not.toHaveBeenCalled();
});

it("pauses a step without sending anything, blocks quick completion and restores it",async()=>{
  const step:TaskPlan["steps"][number]={id:"s",title:"等外部输入",criteria:"",depends_on:[],verdict:"open",note:"",run_ids:[]};
  const plan:TaskPlan={work_id:gitWork.id,revision:1,version:1,goal:"交付",history:[],evidence:[],steps:[step]};
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  const update=vi.spyOn(api,"updateTaskPlan")
    .mockResolvedValueOnce({...plan,revision:2,steps:[{...step,paused:true}]})
    .mockResolvedValueOnce({...plan,revision:3});
  await openTaskTree();
  await act(async()=>host.querySelector<HTMLButtonElement>("[data-plan-step]")!.click());
  const toggle=()=>document.querySelector<HTMLButtonElement>(".plan-dialog .plan-tools button")!;
  await act(async()=>toggle().click());
  expect(update.mock.calls[0][0].action).toEqual({kind:"pause",step_id:"s"});
  expect(host.querySelector(".plan-next")).toBeNull();
  expect(host.querySelector(".plan-check")).toBeNull();
  expect(document.querySelector(".plan-dialog .plan-primary")).toBeNull();
  await act(async()=>toggle().click());
  expect(update.mock.calls[1][0].action).toEqual({kind:"resume",step_id:"s"});
  expect(host.querySelector(".plan-check")).not.toBeNull();
});

it("drafts retries without sending, and forks only the selected attempt after confirmation",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:3,version:1,goal:"交付",history:[],
    evidence:[{id:sampleRun.id,at:2000,reply_id:2,agent_id:"codex",room:"codex",status:"completed"}],
    steps:[{id:"s",title:"核对",criteria:"保留原表",depends_on:[],verdict:"returned",note:"重新计算",run_ids:[sampleRun.id]}]};
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  vi.spyOn(api,"planAttempt").mockResolvedValue({trigger:null,queued:0,started:null,usage:{},error:null,snapshot:null,reviews:[]});
  vi.spyOn(api,"runInputs").mockResolvedValue(null);
  const send=vi.spyOn(api,"sendMessage");
  const fork=vi.spyOn(api,"forkWork").mockResolvedValue({...gitWork,id:"fork"});
  await openTaskTree();
  const open=()=>act(async()=>host.querySelector<HTMLButtonElement>("[data-plan-step]")!.click());
  const action=(text:string)=>Array.from(document.querySelectorAll<HTMLButtonElement>(".plan-trace button")).find(b=>b.textContent===text)!;
  await open();
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  await act(async()=>action("从回复分叉").click());
  expect(fork).not.toHaveBeenCalled();
  await act(async()=>action("在原房间起草重试").click());
  expect(send).not.toHaveBeenCalled();
  expect(Array.from(host.querySelectorAll("textarea")).some(el=>el.value.includes("核对\n保留原表\n重新计算"))).toBe(true);
  await open();
  await act(async()=>action("从回复分叉").click());
  expect(fork).toHaveBeenCalledWith(gitWork.id,{room:"codex",upto_msg_id:2});
});

it("prepares a scoped AI evidence request without reopening an already verified step",async()=>{
  vi.spyOn(api,"taskPlan").mockResolvedValue({work_id:gitWork.id,revision:7,version:1,goal:"交付",history:[],evidence:[],
    steps:[{id:"s",title:"核对原表",criteria:"逐行验证",depends_on:[],verdict:"accepted",note:"人工确认",run_ids:[]}]});
  const update=vi.spyOn(api,"updateTaskPlan");
  await openTaskTree();
  await act(async()=>host.querySelector<HTMLButtonElement>("[data-plan-step]")!.click());
  const request=Array.from(document.querySelectorAll<HTMLButtonElement>(".plan-dialog button"))
    .find(b=>b.textContent==="请 AI 补交完成依据");
  await act(async()=>request!.click());
  expect(Array.from(host.querySelectorAll("textarea")).some(el=>
    el.value.includes("[MyAI Task r7 #1]") && el.value.includes("直接标记 AI 完成") &&
    el.value.includes("核对原表") && !el.value.includes("人工确认"))).toBe(true);
  expect(update).not.toHaveBeenCalled();
});

it("opens the acceptance editor without submitting a prompt and only sends the selected step's revision",async()=>{
  const draft:TaskPlan={work_id:gitWork.id,revision:3,version:1,goal:"交付",history:[],
    evidence:[{id:sampleRun.id,at:2000,reply_id:2,agent_id:"codex",room:"codex",status:"completed"}],
    steps:[{id:"s",title:"核对",criteria:"",depends_on:[],verdict:"open",note:"",run_ids:[sampleRun.id]}]};
  vi.spyOn(api,"taskPlan").mockResolvedValue(draft);
  const update=vi.spyOn(api,"updateTaskPlan").mockResolvedValue({...draft,revision:4,steps:[{...draft.steps[0],verdict:"accepted"}]});
  await openTaskTree();
  await act(async()=>host.querySelector<HTMLButtonElement>("[data-plan-step]")!.click());
  const save=document.querySelector<HTMLButtonElement>(".plan-dialog .plan-primary")!;
  await act(async()=>{save.click();save.click();});
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith({work_id:gitWork.id,revision:3,request_id:expect.any(String),action:{kind:"accept",step_id:"s",note:""}});
  expect(host.querySelector(".work-plan-progress")?.textContent).toContain("1/1");
  expect(document.querySelector(".plan-dialog")).toBeNull();
});

it("searches the loaded page before rendering it and loads input IDs only on inspection",async()=>{
  const history = Array.from({length:80},(_,index)=>({...sampleRun,id:"old-"+index,started_at:2000+index,ended_at:3000+index}));
  const traced:Run = {...sampleRun, trace:{root:"msg:1",relation:"request",parent:null,related:[],title:"指定的旧任务",
    reply_id:2,decision:"pending",started:1100,input_count:1,notes_count:1,supplements:[]}};
  vi.mocked(api.listRuns).mockResolvedValue({runs:[...history,traced],total:81,has_more:false});
  const inputs=vi.spyOn(api,"runInputs").mockResolvedValue({room_ids:[1],notes_room:"main",notes_ids:[42],unavailable:[42]});
  await openTaskTree("timeline");
  const getRow=()=>host.querySelector('[data-tree-node="run:run-12345678"]');
  expect(getRow()).toBeNull();
  await act(async()=>host.querySelector<HTMLButtonElement>(".activity-search")!.click());
  const search=host.querySelector<HTMLInputElement>('.activity-view input')!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(search,"指定的旧任务");
    search.dispatchEvent(new Event("input",{bubbles:true}));
  });
  expect(getRow()).toBeTruthy();
  expect(host.querySelectorAll('[data-tree-node^="run:"]')).toHaveLength(1);
  expect(inputs).not.toHaveBeenCalled();
  await act(async()=>host.querySelector<HTMLButtonElement>(".activity-inspect")!.click());
  expect(inputs).toHaveBeenCalledWith(gitWork.id,traced.id);
  const details=host.querySelector(".activity-details")!;
  expect(details.textContent).toContain("#42 已不可用");
  expect([...details.querySelectorAll("button")].some(b=>b.textContent==="#42")).toBe(false);
  expect(details.textContent).toContain("#1");
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-drawer-tab="tree"]')!.click());
  expect(host.querySelector(".activity-scroll")).toBeNull();
  await act(async()=>host.querySelector<HTMLButtonElement>(".plan-timeline")!.click());
  expect(host.querySelector('[data-tree-node="result:run-12345678"]')).toBeTruthy();
  expect(inputs).toHaveBeenCalledTimes(1);
});

it("shows distinct member receipts for parallel work, steering and queued turns",async()=>{
  vi.mocked(api.listWorks).mockResolvedValue([{...gitWork,members:["codex","claude","gemini"]}]);
  const msg:Message={...sampleMsg,room:"main",sender_kind:"human",sender_id:"human",run_id:null,id:10,
    steering:{agent_id:"gemini",run_id:"g",status:"accepted"}};
  const r:Run={...sampleRun,room:"main",trigger_msg_id:10,status:"running",ended_at:null,trace:{
    root:"msg:10",relation:"request",parent:null,related:[],title:"",reply_id:null,decision:null,
    started:1100,input_count:1,notes_count:0,supplements:[],human_inputs:[10],
  }};
  vi.mocked(api.listMessages).mockResolvedValue([msg]);
  vi.mocked(api.listRuns).mockResolvedValue({runs:[r,{...r,id:"c",agent_id:"claude",status:"queued"},
    {...r,id:"g",agent_id:"gemini",trigger_msg_id:1}],total:3,has_more:false});
  await act(async()=>root.render(<App/>));
  const row=host.querySelector("#message-10")!;
  expect(row.querySelector('[data-receipt="queued"]')?.textContent).toMatch(/claude · 排队中/i);
  expect(row.querySelector('[data-receipt="included"]')?.textContent).toMatch(/codex · 已纳入输入/i);
  expect(row.querySelectorAll("[data-receipt]")).toHaveLength(2);
  expect(row.textContent).toMatch(/gemini · 本轮已接收/i);
});

it("refreshes live supplement receipts and closes decisions even without another status event",async()=>{
  const active:Run = {...sampleRun, status:"running", ended_at:null,trace:{
    root:"msg:1",relation:"request",parent:null,related:[],title:"",reply_id:null,decision:null,
    started:1100,input_count:1,notes_count:0,supplements:[],
  }};
  vi.mocked(api.listRuns).mockResolvedValue({runs:[active],total:1,has_more:false});
  await openTaskTree("timeline");
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-drawer-tab="tree"]')!.click());
  expect(host.querySelector(".activity-scroll")).toBeNull();
  await act(async()=>host.querySelector<HTMLButtonElement>(".plan-timeline")!.click());
  const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  const supplement:Message = {...sampleMsg,id:31,sender_kind:"human",sender_id:"human",run_id:null,
    steering:{run_id:active.id,agent_id:"codex",status:"pending"}};
  await act(async()=>receive({type:"new_message",message:supplement}));
  const receipt=()=>host.querySelector('[data-tree-node="note:31"]')?.textContent;
  expect(receipt()).toContain("发送中");
  await act(async()=>receive({type:"message_updated",message:{...supplement,steering:{...supplement.steering!,status:"accepted"}}}));
  expect(receipt()).toContain("本轮已接收");
  const card={...sampleMsg,id:32,choices_json:'[{"id":"a","label":"确认"}]'};
  await act(async()=>receive({type:"new_message",message:card}));
  const decision=()=>host.querySelector('[data-tree-node^="decision:"]')?.textContent;
  expect(decision()).toContain("等你拍板");
  await act(async()=>receive({type:"message_updated",message:{...card,chosen_choice_id:"a"}}));
  expect(decision()).toContain("已选择");
});

it("shows true total run count in timeline badge and loads older runs on demand", async () => {
  const olderRun = { ...sampleRun, id: "older-run-0", started_at: 1, ended_at: 2 };
  vi.mocked(api.listRuns)
    .mockResolvedValueOnce({ runs: [sampleRun], total: 506, has_more: true })
    .mockResolvedValueOnce({ runs: [olderRun], total: 506, has_more: false });
  const treeTab = await openTaskTree("timeline");
  expect(treeTab.textContent).toContain("506");

  const loadMoreBtn = host.querySelector<HTMLButtonElement>('[data-testid="load-more-runs"]');
  expect(loadMoreBtn).toBeTruthy();
  expect(loadMoreBtn!.textContent).toContain("506");

  await act(async () => loadMoreBtn!.click());
  expect(vi.mocked(api.listRuns)).toHaveBeenLastCalledWith(gitWork.id, { limit: 200, offset: 1 });
  expect(host.querySelector('[data-testid="load-more-runs"]')).toBeNull();
  expect(host.querySelector(`[data-tree-node="run:${olderRun.id}"]`)).toBeTruthy();
});

it("expands local history before fetching more and keeps old active runs and blind groups visible", async () => {
  const history = Array.from({ length: 503 }, (_, i) => ({
    ...sampleRun, id: `finished-${i}`, started_at: 600 - i, ended_at: 601 - i,
  }));
  const live: Run[] = [
    { ...sampleRun, id: "slow", started_at: 10, ended_at: null, status: "running" },
    { ...sampleRun, id: "waiting", started_at: 9, ended_at: null, status: "queued" },
    { ...sampleRun, id: "opening", started_at: 8, ended_at: null, status: "starting", blind_group_id: "old" },
  ];
  const listRuns = vi.mocked(api.listRuns)
    .mockResolvedValueOnce({ runs: [...live, ...history.slice(0, 500)], total: 506, has_more: true })
    .mockResolvedValueOnce({ runs: history.slice(500), total: 506, has_more: false });
  expect((await openTaskTree("timeline")).textContent).toContain("506");
  const more = () => host.querySelector<HTMLButtonElement>('[data-testid="load-more-runs"]');
  const runIds = () => Array.from(host.querySelectorAll('[data-tree-node^="run:"]'), n => n.getAttribute("data-tree-node"));
  expect(runIds()).toHaveLength(63);
  expect(runIds()).toEqual(expect.arrayContaining(live.map(r => `run:${r.id}`)));
  expect(host.querySelector('[data-tree-node="blind:old"]')).toBeTruthy();
  expect(more()!.textContent).toContain("503");
  for (let i = 0; i < 5; i++) await act(async () => more()!.click());
  expect(listRuns).toHaveBeenCalledTimes(1);
  expect(runIds()).toHaveLength(503);
  expect(more()!.textContent).toContain("506");
  await act(async () => more()!.click());
  expect(listRuns).toHaveBeenLastCalledWith(gitWork.id, { limit: 200, offset: 500 });
  expect(more()).toBeNull();
  expect(runIds()).toHaveLength(506);
  expect(new Set(runIds())).toEqual(new Set([...live, ...history].map(r => `run:${r.id}`)));
}, 15000);

it("windows long history without renumbering it and prepends older pages", async () => {
  const history = Array.from({length: 366}, (_, index) => ({
    ...sampleMsg, id: index + 1, run_id: null, content_md: "history-" + (index + 1),
  }));
  vi.mocked(api.listMessages).mockResolvedValue(history);
  await act(async () => root.render(<App />));
  const rows = () => host.querySelectorAll('article[id^="message-"]');
  expect(rows()).toHaveLength(50);
  expect(host.querySelector("#message-317")?.textContent).toContain("#317");
  expect(host.querySelector("#message-1")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("[data-older-messages]")!.click());
  expect(rows()).toHaveLength(100);
  expect(host.querySelector("#message-267")?.textContent).toContain("history-267");

  const pane = host.querySelector("#message-267")!.parentElement!.parentElement!;
  Object.defineProperties(pane, {
    clientHeight: { value: 500 },
    scrollHeight: { get: () => rows().length * 100 },
  });
  pane.scrollTop = 10000 - 500 - 60;
  await act(async () => { pane.dispatchEvent(new Event("scroll")); });
  expect(rows()).toHaveLength(50);
  expect(pane.scrollHeight - pane.clientHeight - pane.scrollTop).toBe(60);
});

it("only shows an engine compaction signal for this room and clears it on completion",async()=>{
  const run={...sampleRun,status:"running" as const,ended_at:null,usage_json:'{"context_tokens":990,"context_window":1000}'};
  vi.mocked(api.listRuns).mockResolvedValue({runs:[run],total:1,has_more:false});
  vi.mocked(api.listMessages).mockResolvedValue([]);
  await act(async()=>root.render(<App/>));
  const [receive]=vi.mocked(connectSocket).mock.calls.at(-1)!;
  const where={work_id:gitWork.id,room:run.room,run_id:run.id};
  const signal={...where,type:"context_compaction" as const,seq:1,active:true};
  const footer=()=>host.querySelector('button[aria-label="额度与统计"]')!.parentElement!;
  expect(footer().textContent).not.toMatch(/99%|上下文|手动交接/);
  await act(async()=>receive({...signal,work_id:"another"}));
  expect(footer().textContent).not.toContain("正在整理上下文");
  await act(async()=>receive(signal));
  expect(footer().textContent).toContain("正在整理上下文");
  await act(async()=>receive({...signal,seq:2,active:false}));
  expect(footer().textContent).not.toContain("正在整理上下文");
  await act(async()=>receive({...signal,seq:3}));
  await act(async()=>receive({...where,type:"run_status",status:"completed"}));
  expect(footer().textContent).not.toContain("正在整理上下文");
});

it("batches streaming fragments in order and discards pending text on completion", async () => {
  const run = {...sampleRun,status:"running" as const,ended_at:null};
  vi.mocked(api.listRuns).mockResolvedValue({ runs:[run],total:1,has_more:false });
  vi.mocked(api.listMessages).mockResolvedValue([]);
  await act(async () => root.render(<App />));
  const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;
  const where = {work_id:gitWork.id,room:run.room,run_id:run.id};
  vi.useFakeTimers();
  try {
    await act(async () => {
      receive({...where,type:"text_delta",seq:1,text:"chunk-one"});
      receive({...where,type:"text_delta",seq:2,text:"-two"});
    });
    expect(host.textContent).not.toContain("chunk-one");
    await act(async () => { vi.advanceTimersByTime(55); });
    expect(host.textContent).toContain("chunk-one-two");
    await act(async () => {
      receive({...where,type:"text_delta",seq:3,text:"-progress"});
      receive({...where,type:"run_progress",seq:4,text:"阶段结果"});
      receive({...where,type:"text_delta",seq:5,text:"正式答复"});
      vi.advanceTimersByTime(60);
    });
    expect(host.querySelector("[data-work-progress]")?.textContent).toContain("阶段结果");
    expect(host.textContent).not.toContain("chunk-one");
    expect(host.textContent).toContain("正式答复");
    await act(async () => {
      receive({...where,type:"text_delta",seq:6,text:"-pending"});
      receive({...where,type:"run_status",status:"completed"});
      vi.advanceTimersByTime(60);
    });
    expect(host.textContent).not.toContain("正式答复");
    expect(host.querySelector("[data-work-progress]")).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("ticks only the active clock without revisiting history and stops it on completion", async () => {
  vi.useFakeTimers();
  try {
    const run = { ...sampleRun, status: "running" as const, started_at: Date.now() - 59000, ended_at: null };
    vi.mocked(api.listRuns).mockResolvedValue({ runs: [run], total: 1, has_more: false });
    const readChoices = vi.fn(() => null);
    vi.mocked(api.listMessages).mockResolvedValue([{ ...sampleMsg, run_id: null, get choices_json() { return readChoices(); } }]);
    await act(async () => root.render(<App />));
    expect(readChoices).toHaveBeenCalled();
    readChoices.mockClear();
    const clock = () => host.querySelector("[data-run-elapsed]");
    expect(clock()?.textContent).toContain("59s");
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(clock()?.textContent).toContain("1m 0s");
    expect(readChoices).not.toHaveBeenCalled();
    const [receive] = vi.mocked(connectSocket).mock.calls.at(-1)!;
    await act(async () => receive({type:"run_status",status:"completed",work_id:gitWork.id,room:run.room,run_id:run.id}));
    expect(clock()).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("keeps routine history searchable without mixing it into the task plan",async()=>{
  vi.mocked(api.listRuns).mockResolvedValue({runs:[sampleRun,{...sampleRun,id:"older",started_at:10,ended_at:50}],total:2,has_more:false});
  await openTaskTree();
  expect(host.querySelector(".activity-event")).toBeNull();
  await act(async()=>host.querySelector<HTMLButtonElement>(".plan-timeline")!.click());
  expect(host.querySelector('[data-filter="focus"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector('[data-tree-node="run:older"]')).toBeNull();
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click());
  expect(host.querySelector('[data-tree-node="run:older"]')).toBeTruthy();
});

it("only drafts on explicit request, uses a single read-only room turn and requires a separate save",async()=>{
  const blank:TaskPlan={work_id:gitWork.id,revision:0,version:0,goal:"",steps:[],history:[],evidence:[]};
  vi.spyOn(api,"taskPlan").mockResolvedValue(blank);
  const update=vi.spyOn(api,"updateTaskPlan").mockResolvedValue({...blank,goal:"交付",revision:1});
  const send=vi.spyOn(api,"sendMessage").mockResolvedValue({messages:[],runs:[sampleRun]});
  const content_md=JSON.stringify({kind:"define",goal:"交付",steps:[{id:"a",title:"检查",criteria:"完成验证",depends_on:[]}]});
  vi.spyOn(api,"draftResult").mockResolvedValue({status:"completed",error:null,content:content_md});
  await openTaskTree();
  expect(send).not.toHaveBeenCalled();
  expect(host.querySelector(".plan-scope [aria-pressed=true]")?.textContent).toBe("整个项目");
  const start=host.querySelector<HTMLButtonElement>(".plan-assist select + button")!;
  await act(async()=>{start.click();start.click();});
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(gitWork.id,expect.objectContaining({room:"codex",mode:"room",access_mode:"read",plan_scope:"project",include_cross_room_notes:false}));
  expect(host.querySelector(".plan-assist")?.textContent).toContain("交付");
  await act(async()=>host.querySelector<HTMLButtonElement>(".plan-assist button")!.click());
  expect(document.querySelector<HTMLInputElement>(".plan-dialog input")?.value).toBe("交付");
  expect(update).not.toHaveBeenCalled();
  await act(async()=>document.querySelector<HTMLButtonElement>(".plan-dialog .plan-primary")!.click());
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0]![0].action).toMatchObject({kind:"define",goal:"交付",steps:[{title:"检查"}]});
});

it("previews an imported plan and discards it without any dispatch or write",async()=>{
  const blank:TaskPlan={work_id:gitWork.id,revision:0,version:0,goal:"",steps:[],history:[],evidence:[]};
  vi.spyOn(api,"taskPlan").mockResolvedValue(blank);
  const update=vi.spyOn(api,"updateTaskPlan");
  const send=vi.spyOn(api,"sendMessage");
  await openTaskTree();
  const data={kind:"define",goal:"项目全程",steps:Array.from({length:12},(_,i)=>({
    id:String(i),title:"步骤"+i,criteria:"可验证",depends_on:i?[String(i-1)]:[]
  }))};
  const input=host.querySelector<HTMLInputElement>('.plan-start input[type=file]')!;
  const choose=async(text:string)=>{
    Object.defineProperty(input,"files",{configurable:true,value:[{size:text.length,text:async()=>text}]});
    await act(async()=>{input.dispatchEvent(new Event("change",{bubbles:true}));});
  };
  await choose('{"kind":"archive"}');
  expect(host.querySelector(".plan-start [role=alert]")).not.toBeNull();
  await choose(JSON.stringify(data));
  expect(document.querySelectorAll(".plan-editor li")).toHaveLength(12);
  expect(document.querySelectorAll(".plan-editor input:checked")).toHaveLength(11);
  await act(async()=>document.querySelector<HTMLButtonElement>(".plan-dialog header button")!.click());
  expect(send).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it("shows a separate timed recommendation, paused question and explicit human receipt",async()=>{
  const card:Message={...sampleMsg,choices_json:JSON.stringify([{id:"a",label:"列表"},{id:"b",label:"网格"}]),
    decision_card:{question:"如何显示？",mode:"suggestion",state:"waiting",deadline:Date.now()+180000,recommended:"a",reason:"更紧凑"}};
  vi.mocked(api.listMessages).mockResolvedValue([card]);
  const paused:Message={...card,decision_card:{...card.decision_card!,deadline:null,state:"paused"}};
  const pause=vi.spyOn(api,"respondCard").mockResolvedValue(paused);
  const choose=vi.spyOn(api,"choose").mockResolvedValue({...paused,chosen_choice_id:"b",decision_card:{...paused.decision_card!,state:"human"}});
  await act(async()=>root.render(<App/>));
  const panel=host.querySelector(".decision-panel")!;
  expect(panel.textContent).toContain("后 AI 采用推荐项");
  expect(panel.textContent).toContain("更紧凑");
  expect(choose).not.toHaveBeenCalled();
  await act(async()=>panel.querySelector<HTMLButtonElement>("header button")!.click());
  expect(pause).toHaveBeenCalledWith(card.work_id,card.id,undefined);
  expect(panel.textContent).toContain("已暂缓");
  await act(async()=>panel.querySelectorAll<HTMLButtonElement>(".decision-options button")[1]!.click());
  expect(choose).toHaveBeenCalledWith(card.work_id,card.id,"b");
  expect(panel.textContent).toContain("人类已答复");
  expect(panel.querySelector("input")).toBeNull();
});

it("layers interleaved branches by prerequisites and routes long links outside intermediate rows",()=>{
  const steps:TaskPlan["steps"]=[[],[],["2"],["1"],["3","4","1"]].map((depends_on,i)=>({
    id:String(i+1),title:"Step "+i,criteria:"",depends_on,verdict:"accepted",note:"",run_ids:[],
  }));
  const graph=dependencyRows(steps);
  expect(graph.rows).toEqual([[0,1],[3,2],[4]]);
  expect(graph.nodes[4]?.parents).toEqual([2,3,0]);
  expect(dependencyPath(graph,0,4)).toContain(" V");
  expect(dependencyPath(graph,2,4)).not.toContain(" V");
  expect(dependencyRows(steps.map(s=>({...s,depends_on:[]}))).rows).toEqual([[0,1,2,3,4]]);
});

it("sets ordinary chat visibility for this plan without opening a dialog or starting a run",async()=>{
  let plan:TaskPlan={work_id:gitWork.id,revision:3,version:1,goal:"自查",history:[],evidence:[],
    steps:[{id:"s",title:"检查",criteria:"通过",depends_on:[],verdict:"open",note:"",run_ids:[]}]};
  vi.spyOn(api,"taskPlan").mockImplementation(async()=>plan);
  const save=vi.spyOn(api,"setChatChecks").mockImplementation(async({mode})=>plan={...plan,chat_checks:mode});
  await openTaskTree();
  const select=document.querySelector<HTMLSelectElement>(".plan-chat-checks select")!;
  expect(select.value).toBe("visible");
  await act(async()=>{select.value="ready";select.dispatchEvent(new Event("change",{bubbles:true}));});
  expect(save).toHaveBeenCalledWith({work_id:gitWork.id,revision:3,previous:null,mode:"ready"});
  expect(select.value).toBe("ready");
  expect(document.querySelector(".plan-dialog")).toBeNull();
});

it("requires selection and explicit start for full access, and labels the active batch",async()=>{
  vi.mocked(api.listWorks).mockResolvedValue([{...gitWork,write_policy:"full_access"}]);
  const plan:TaskPlan={work_id:gitWork.id,revision:1,version:1,goal:"测试",history:[],evidence:[],
    steps:[{id:"a",title:"交付",criteria:"",depends_on:[],verdict:"open",note:"",run_ids:[]}]};
  let current=plan;
  vi.spyOn(api,"taskPlan").mockImplementation(async()=>current);
  const start=vi.spyOn(api,"startPlanExecution").mockImplementation(async({room,agent_id,stages,access_mode})=>
    current={...plan,execution:{id:"grant",index:0,state:"running",room,agent_id,stages,access_mode}});
  await openTaskTree();
  await act(async()=>button("按任务树执行").click());
  const dialog=document.querySelector(".plan-setup")!;
  const access=dialog.querySelectorAll("select")[1]!;
  expect(access.value).toBe("read");
  expect(access.querySelector("option[value=full_access]")?.hasAttribute("disabled")).toBe(false);
  await act(async()=>{access.value="full_access";access.dispatchEvent(new Event("change",{bubbles:true}));});
  expect(dialog.textContent).toContain("修改工作区外的文件");
  expect(start).not.toHaveBeenCalled();
  const launch=dialog.querySelector<HTMLButtonElement>(".plan-primary")!;
  expect(launch.textContent).toContain("以完全权限开始执行");
  await act(async()=>launch.click());
  expect(start).toHaveBeenCalledWith(expect.objectContaining({access_mode:"full_access",confirmed:true,expected_root:gitWork.root_path}));
  expect(document.querySelector(".plan-execution")?.textContent).toContain("完全权限");
});

it("sends a bounded, read-only plan grant only after explicit consent and revokes it by id",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:1,version:1,goal:"自查",history:[],evidence:[],
    steps:["a","b","c"].map((id,i,keys)=>({id,title:id,criteria:"",depends_on:i?[keys[i-1]!]:[],verdict:"open",note:"",run_ids:[]}))};
  let current=plan;
  vi.spyOn(api,"taskPlan").mockImplementation(async()=>current);
  const start=vi.spyOn(api,"startPlanExecution").mockImplementation(async({room,agent_id,stages,access_mode})=>
    current={...plan,execution:{id:"grant",index:0,state:"running",room,agent_id,stages,access_mode}});
  const stop=vi.spyOn(api,"stopPlanExecution").mockImplementation(async()=>current=plan);
  await openTaskTree();
  await act(async()=>button("按任务树执行").click());
  const dialog=document.querySelector(".plan-setup")!;
  const selectAll=[...dialog.querySelectorAll("button")].find(b=>b.textContent==="全选可执行步骤")!;
  expect(dialog.querySelector("option[value=full_access]")?.hasAttribute("disabled")).toBe(true);
  const inputs=()=>dialog.querySelectorAll<HTMLInputElement>(".plan-stages li>label:first-child input");
  const gates=()=>dialog.querySelectorAll<HTMLInputElement>(".plan-gate input");
  expect(inputs()[0]!.checked).toBe(true);
  expect(inputs()[1]!.checked).toBe(false);
  await act(async()=>selectAll.click());
  expect([...gates()].map(x=>x.checked)).toEqual([true,true]);
  await act(async()=>gates()[0]!.click());
  await act(async()=>inputs()[1]!.click());
  expect(inputs()[2]!.checked).toBe(false);
  expect(inputs()[2]!.disabled).toBe(true);
  await act(async()=>selectAll.click());
  expect(gates()[0]!.checked).toBe(true);
  await act(async()=>gates()[0]!.click());
  expect(start).not.toHaveBeenCalled();
  await act(async()=>dialog.querySelector<HTMLButtonElement>(".plan-primary")!.click());
  expect(start).toHaveBeenCalledWith({confirmed:true,room:"codex",agent_id:"codex",access_mode:"read",
    expected_root:gitWork.root_path,work_id:gitWork.id,revision:1,request_id:expect.any(String),
    stages:[{step_id:"a",wait_for_review:false},{step_id:"b",wait_for_review:true},{step_id:"c",wait_for_review:true}]});
  await act(async()=>button("停止执行").click());
  expect(stop).toHaveBeenCalledWith({work_id:gitWork.id,execution_id:"grant"});
});

it("shows both checks, and only human verification can release a selected gate",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:2,version:1,goal:"检查",history:[],
    evidence:[{id:sampleRun.id,at:1000,reply_id:2,agent_id:"codex",room:"codex",status:"completed"}],
    steps:[{id:"a",title:"交付",criteria:"",depends_on:[],verdict:"open",note:"",run_ids:[sampleRun.id],
      ai_done:{run_id:sampleRun.id,at:1000,note:"三条样例已验证",wait_for_review:true}},
      {id:"b",title:"汇总",criteria:"",depends_on:["a"],verdict:"open",note:"",run_ids:[]}],
    execution:{id:"grant",index:0,state:"waiting",room:"codex",agent_id:"codex",access_mode:"read",
      stages:[{step_id:"a",wait_for_review:true},{step_id:"b",wait_for_review:true}]}};
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  const update=vi.spyOn(api,"updateTaskPlan").mockResolvedValue({...plan,revision:3});
  await openTaskTree();
  expect(host.querySelectorAll(".plan-marks [data-ai-done=true]")).toHaveLength(1);
  expect(host.querySelectorAll(".plan-check input:checked")).toHaveLength(0);
  expect(host.querySelector(".plan-execution")?.textContent).toContain("核验后自动执行第 2 步");
  expect(update).not.toHaveBeenCalled();
  await act(async()=>host.querySelector<HTMLInputElement>(".plan-check input")!.click());
  expect(update.mock.calls[0]?.[0].action).toEqual({kind:"accept",step_id:"a",note:""});
});

it("ticks an unlinked step once and protects downstream decisions on undo",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:3,version:1,goal:"自查",history:[],evidence:[],
    steps:["a","b"].map((id,i)=>({id,title:id,criteria:"",depends_on:i?["a"]:[],verdict:"open",note:"",run_ids:[]}))};
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  const update=vi.spyOn(api,"updateTaskPlan").mockResolvedValueOnce({...plan,revision:4,
    steps:plan.steps.map(s=>({...s,verdict:s.id==="a"?"accepted":"open"}))})
    .mockResolvedValueOnce({...plan,revision:5,steps:plan.steps.map(s=>({...s,verdict:"accepted"}))})
    .mockResolvedValueOnce({...plan,revision:6});
  await openTaskTree();
  const checks=()=>host.querySelectorAll<HTMLInputElement>(".plan-check input");
  expect(checks()).toHaveLength(1);
  await act(async()=>checks()[0]!.click());
  expect(update.mock.calls[0]?.[0].action).toEqual({kind:"manual_complete",step_id:"a",note:""});
  expect(checks()[0]!.checked).toBe(true);
  await act(async()=>checks()[1]!.click());
  expect(host.querySelector(".work-plan-progress")?.textContent).toContain("2/2");
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  await act(async()=>checks()[0]!.click());
  expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("b"));
  expect(update).toHaveBeenCalledTimes(2);
  await act(async()=>checks()[0]!.click());
  expect(update.mock.calls[2]?.[0].action).toEqual({kind:"reopen",step_id:"a"});
  expect(checks()).toHaveLength(1);
  expect(checks()[0]!.checked).toBe(false);
});

it("collapses public updates while keeping decisions visible and copying only the reply",async()=>{
  const copy=vi.fn().mockResolvedValue(undefined);
  const old=Object.getOwnPropertyDescriptor(navigator,"clipboard");
  Object.defineProperty(navigator,"clipboard",{value:{writeText:copy},configurable:true});
  try {
    vi.mocked(api.listMessages).mockResolvedValue([{...sampleMsg,work_progress:["步骤一","步骤二"],
      choices_json:JSON.stringify([{id:"a",label:"列表"},{id:"b",label:"网格"}]),
      decision_card:{question:"选择哪个？",mode:"required",state:"waiting",deadline:null}}]);
    await act(async()=>root.render(<App/>));
    const progress=host.querySelector<HTMLDetailsElement>("[data-work-progress]")!;
    expect(progress.open).toBe(false);
    expect(host.querySelector(".decision-panel")?.closest("details")).toBeNull();
    await act(async()=>progress.querySelector("summary")!.click());
    expect(progress.open).toBe(true);
    expect(progress.querySelectorAll("li")).toHaveLength(2);
    await act(async()=>host.querySelector<HTMLButtonElement>('button[title="复制全文"]')!.click());
    expect(copy).toHaveBeenCalledWith(sampleMsg.content_md);
  } finally {
    if(old) Object.defineProperty(navigator,"clipboard",old);
    else Reflect.deleteProperty(navigator,"clipboard");
  }
});

it("fits wide parallel levels without changing the underlying edges",()=>{
  const steps:TaskPlan["steps"]=Array.from({length:8},(_,i)=>({
    id:String(i),title:"Step "+i,criteria:"",depends_on:i===6?["0","1","4"]:i===7?["2","6"]:[],
    verdict:"open",note:"",run_ids:[],
  }));
  const graph=dependencyRows(steps);
  expect(fitDependencyRows(graph,648)).toBe(graph);
  expect(fitDependencyRows(graph,540).rows).toEqual([[0,1,2],[3,4,5],[6],[7]]);
  for(const width of [105,203,305,430,647,688]) {
    const fitted=fitDependencyRows(graph,width);
    expect(fitted.rows.flat()).toEqual(graph.rows.flat());
    expect(fitted.nodes.map(n=>n.parents)).toEqual(graph.nodes.map(n=>n.parents));
    fitted.rows.forEach((row,depth)=>{
      expect(row.length).toBeLessThanOrEqual(Math.max(1,Math.floor(width/108)));
      row.forEach(i=>{
        expect(fitted.nodes[i]!.depth).toBe(depth);
        for(const parent of fitted.nodes[i]!.parents) {
          expect(fitted.nodes[parent]!.depth).toBeLessThan(depth);
          expect(dependencyPath(fitted,parent,i)).not.toMatch(/NaN|undefined/);
        }
      });
    });
  }
  expect(graph.rows[0]).toHaveLength(6);
});

it("sizes the task tree independently and preserves the preferred width across window changes",async()=>{
  const original=window.innerWidth;
  const viewport=async(value:number)=>act(async()=>{
    Object.defineProperty(window,"innerWidth",{configurable:true,value});
    window.dispatchEvent(new Event("resize"));
  });
  const plan:TaskPlan={work_id:gitWork.id,revision:1,version:1,goal:"六条分支",history:[],evidence:[],
    steps:Array.from({length:6},(_,i)=>({id:String(i),title:"任务"+i,criteria:"",depends_on:[],verdict:"open",note:"",run_ids:[]}))};
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  try {
    await viewport(1440);
    await openTaskTree();
    const handle=host.querySelector<HTMLElement>('[data-resize-handle="board"]')!;
    const width=()=>Number(handle.getAttribute("aria-valuenow"));
    const key=async(key:string)=>act(async()=>{handle.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true}));});
    expect(width()).toBeGreaterThan(648);
    await key("ArrowRight");
    const preferred=width();
    await viewport(1024);
    expect(width()).toBeLessThanOrEqual(1024-248-420);
    await viewport(1920);
    expect(width()).toBe(preferred);
    await act(async()=>host.querySelector<HTMLButtonElement>('[data-drawer-tab="timeline"]')!.click());
    expect(width()).toBe(352);
    await act(async()=>host.querySelector<HTMLButtonElement>('[data-drawer-tab="tree"]')!.click());
    expect(width()).toBe(preferred);
    await key("End");
    expect(width()).toBe(Number(handle.getAttribute("aria-valuemax")));
    expect(width()).toBeGreaterThan(1100);
    await key("Home");
    expect(width()).toBe(240);
    await act(async()=>{handle.dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));});
    expect(width()).toBeGreaterThan(648);
  } finally { await viewport(original); }
});

it("prepares a batch request without sending, sharing notes or silently changing the selected plan",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:15,version:1,goal:"交付",history:[],evidence:[],
    steps:["组装","核对"].map(title=>({id:title,title,criteria:"测试",depends_on:[],verdict:"open",note:"PRIVATE",run_ids:[]}))};
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  const update=vi.spyOn(api,"updateTaskPlan");
  await openTaskTree();
  await act(async()=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent?.includes("给 AI 看任务树"))!.click());
  const panel=document.querySelector(".plan-context")!;
  const field=Array.from(panel.querySelectorAll("label")).find(b=>b.textContent?.includes("批量检查并打勾"))!;
  expect(panel.querySelector("pre")?.textContent).not.toContain("MyAI Tasks");
  await act(async()=>field.querySelector("input")!.click());
  expect(panel.querySelector("pre")?.textContent).toContain("[MyAI Tasks r15 #1,2]");
  await act(async()=>panel.querySelector<HTMLButtonElement>("footer button")!.click());
  expect(Array.from(host.querySelectorAll("textarea")).some(el=>el.value.includes("[MyAI Tasks r15 #1,2]") && !el.value.includes("PRIVATE"))).toBe(true);
  expect(update).not.toHaveBeenCalled();
});

it("opens dependent deliveries only with explicit permission and submits individual review gates",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:15,version:1,goal:"交付",history:[],evidence:[],
    proposals:[{message_id:2,run_id:sampleRun.id,agent_id:"codex",room:"main",revision:15,at:1000,status:"pending",
      proposal:{kind:"batch_complete",items:[{step:1,reason:"证据一"},{step:2,reason:"证据二"}]}}],
    steps:["组装","核对"].map((title,i)=>({id:title,title,criteria:"检查",depends_on:i?["组装"]:[],verdict:"open",note:"",run_ids:[]}))};
  vi.mocked(api.listMessages).mockResolvedValue([{...sampleMsg,has_plan_proposal:true}]);
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  const resolve=vi.spyOn(api,"resolvePlanProposal").mockResolvedValue({...plan,revision:17,proposals:[]});
  await act(async()=>root.render(<App/>));
  await act(async()=>host.querySelector<HTMLButtonElement>(".message-proposal")!.click());
  const dialog=document.querySelector(".plan-dialog")!;
  const rows=dialog.querySelectorAll(".plan-delivery-review");
  expect(rows).toHaveLength(2);
  expect(rows[1].querySelector("input")!.disabled).toBe(true);
  const allow=rows[0].querySelectorAll("input")[1]!;
  expect(allow.checked).toBe(false);
  await act(async()=>allow.click());
  expect(rows[1].querySelector("input")!.disabled).toBe(false);
  expect(dialog.textContent).toContain("2/2");
  expect(resolve).not.toHaveBeenCalled();
  await act(async()=>dialog.querySelector<HTMLButtonElement>(".plan-primary")!.click());
  expect(resolve).toHaveBeenCalledWith({work_id:gitWork.id,revision:15,message_id:2,decision:"approve",
    approvals:[{step:1,wait_for_review:false},{step:2,wait_for_review:true}]});
});
it("shows a proposal via the original reply and sends only the selected decision",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:3,version:1,goal:"交付",history:[],evidence:[],
    proposals:[{message_id:2,run_id:sampleRun.id,agent_id:"codex",room:"codex",revision:3,at:1000,status:"pending",
      proposal:{kind:"edit",step:1,title:"修订范围",criteria:"新要求",reason:"新依据"}}],
    steps:[{id:"s",title:"原范围",criteria:"旧要求",depends_on:[],verdict:"open",note:"",run_ids:[]}]};
  vi.mocked(api.listMessages).mockResolvedValue([{...sampleMsg,has_plan_proposal:true}]);
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  const resolve=vi.spyOn(api,"resolvePlanProposal").mockResolvedValue({...plan,revision:4,proposals:[]});
  const update=vi.spyOn(api,"updateTaskPlan");
  await act(async()=>root.render(<App/>));
  await act(async()=>host.querySelector<HTMLButtonElement>(".message-proposal")!.click());
  expect(resolve).not.toHaveBeenCalled();
  const dialog=document.querySelector(".plan-dialog")!;
  expect(dialog.textContent).toMatch(/原范围.*旧要求.*修订范围.*新要求.*新依据/);
  const approve=dialog.querySelector<HTMLButtonElement>(".plan-primary")!;
  await act(async()=>{approve.click();approve.click();});
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resolve).toHaveBeenCalledWith({work_id:gitWork.id,revision:3,message_id:2,decision:"approve"});
  expect(update).not.toHaveBeenCalled();
});

it("recovers a previous draft, remembers partial edits, and never creates a plan without a click",async()=>{
  const records=new Map<string,string>();
  vi.stubGlobal("localStorage",{
    getItem:(key:string)=>records.get(key)??null,
    setItem:(key:string,value:string)=>records.set(key,value),
    removeItem:(key:string)=>records.delete(key),
  });
  const plan:TaskPlan={work_id:gitWork.id,revision:0,version:0,goal:"",history:[],evidence:[],steps:[]};
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  vi.spyOn(api,"planDrafts").mockResolvedValue([{run_id:"draft",agent_id:"codex",at:1000,legacy:true,size:123}]);
  const load=vi.spyOn(api,"draftResult").mockResolvedValue({status:"completed",error:null,
    content:JSON.stringify({kind:"define",goal:"待完善",steps:[{id:"a",title:"提取",criteria:"",depends_on:[]}]})});
  const update=vi.spyOn(api,"updateTaskPlan");
  const send=vi.spyOn(api,"sendMessage");
  await openTaskTree();
  const click=(text:string)=>act(async()=>Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(b=>b.textContent===text)!.click());
  await click("历史草稿");
  expect(load).not.toHaveBeenCalled();
  await act(async()=>document.querySelector<HTMLButtonElement>(".draft-record")!.click());
  await click("继续编辑");
  const goal=document.querySelector<HTMLInputElement>(".plan-dialog input")!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(goal,"未完成的新目标");
    goal.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await click("取消");
  await click("继续上次编辑");
  expect(document.querySelector<HTMLInputElement>(".plan-dialog input")!.value).toBe("未完成的新目标");
  expect(update).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("keeps a running task and the previous reply on the same day axis in focus",async()=>{
  const trace={root:"msg:1",relation:"request" as const,parent:null,related:[],title:"",reply_id:2,decision:null,
    started:1100,input_count:1,notes_count:0,supplements:[]};
  const past:Run={...sampleRun,id:"past",trace};
  const now:Run={...sampleRun,id:"current",started_at:3000,ended_at:null,status:"running",
    trace:{...trace,root:"msg:2",started:3100,reply_id:null}};
  const old:Run={...sampleRun,id:"yesterday",started_at:1,ended_at:100,trace:{...trace,root:"msg:0",reply_id:6}};
  for (const r of [past,now]) {
    r.started_at+=86400000;
    if(r.ended_at) r.ended_at+=86400000;
    r.trace!.started!+=86400000;
  }
  vi.mocked(api.listRuns).mockResolvedValue({runs:[now,past,old],total:3,has_more:false});
  await openTaskTree("timeline");
  expect(host.querySelectorAll("details.activity-day")).toHaveLength(2);
  expect(host.querySelectorAll("details.activity-day[open]")).toHaveLength(1);
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-filter="focus"]')!.click());
  expect(host.querySelectorAll(".activity-date")).toHaveLength(1);
  expect(host.querySelectorAll(".activity-day > .activity-group")).toHaveLength(2);
  expect(host.querySelectorAll(".activity-flow")).toHaveLength(1);
});

it("limits phone previews to this work's public replies, open questions and public plan details",()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:1,version:1,goal:"交付",history:[],evidence:[],
    steps:[{id:"s",title:"核对",criteria:"表格",depends_on:[],verdict:"open",note:"PRIVATE",run_ids:[]},
      {id:"next",title:"发布",criteria:"",depends_on:["s"],verdict:"open",note:"",run_ids:[]}],
    proposals:[{message_id:3,run_id:"solo",agent_id:"codex",room:"codex",revision:1,at:1000,status:"pending",
      proposal:{kind:"complete",step:1,reason:"PRIVATE"}},
      {message_id:2,run_id:sampleRun.id,agent_id:"codex",room:"main",revision:1,at:1000,status:"pending",
      proposal:{kind:"complete",step:1,reason:"公开依据"}}]};
  const run:Run={...sampleRun,room:"main",envelope_snapshot:"PRIVATE",trace:{
    root:"msg:1",relation:"request",parent:null,related:[],title:"PRIVATE",reply_id:2,decision:"pending",
    started:1100,input_count:1,notes_count:0,supplements:[]}};
  const runs:Run[]=[run,{...run,id:"solo",room:"codex"},{...run,id:"other",work_id:"another"},
    {...run,id:"blind",blind_group_id:"blind"},{...run,id:"draft",input_msg_range:"plan:project"},
    {...run,id:"former",agent_id:"other"}];
  const groups=groupActivity(runs.map(r=>({id:r.id,kind:"run",ts:2000,run:r})));
  const msg:Message={...sampleMsg,room:"main",content_md:"公开回复\nPRIVATE"};
  const view=phoneView(gitWork,plan,groups,new Map([[2,msg]]),[codexAgent]);
  expect(view.steps.map(s=>s.state)).toEqual(["open","waiting"]);
  expect(view.events.map(e=>e.text)).toEqual(["公开回复"]);
  expect(view.requests).toContainEqual(expect.objectContaining({reply:1,revision:1,step:0,title:expect.stringContaining("建议标记 AI 完成 · 第 1 步")}));
  expect(view.requests.map(r=>r.detail)).toContain("公开回复");
  expect(JSON.stringify(view)).not.toContain("公开依据");
  expect(JSON.stringify(view)).not.toContain("PRIVATE");
  expect(phoneView(gitWork,plan,groups,new Map([[2,{...msg,work_id:"wrong"}]]),[]).events[0]?.text).toBe("");
  expect(phoneView(gitWork,plan,groups,new Map([[2,{...msg,source_restricted:true}]]),[]).events[0]?.text).toBe("");
  expect(()=>phoneView(gitWork,{...plan,work_id:"wrong"},groups,new Map(),[])).toThrow();
});

it("previews additions with their prerequisites and preserves the existing plan until save",async()=>{
  const plan:TaskPlan={work_id:gitWork.id,revision:2,version:1,goal:"原目标",history:[],evidence:[],
    steps:[{id:"a",title:"保留",criteria:"",depends_on:[],verdict:"accepted",note:"",run_ids:[]}]};
  vi.spyOn(api,"taskPlan").mockResolvedValue(plan);
  vi.spyOn(api,"planDrafts").mockResolvedValue([{run_id:"old",at:1,agent_id:"codex",legacy:false,size:200,step_count:2}]);
  vi.spyOn(api,"draftResult").mockResolvedValue({status:"completed",error:null,content:JSON.stringify({
    kind:"define",goal:"旧目标",steps:[{id:"a",title:"收集",criteria:"",depends_on:[]},{id:"b",title:"分析",criteria:"",depends_on:["a"]}],
  })});
  const save=vi.spyOn(api,"updateTaskPlan").mockResolvedValue({...plan,revision:3});
  await openTaskTree();
  await act(async()=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent==="历史草稿")!.click());
  expect(document.querySelector(".draft-record")?.textContent).toContain("2 步");
  const click=(s:string)=>act(async()=>document.querySelector<HTMLElement>(s)!.click());
  await click(".draft-record");
  await click(".draft-step:last-of-type input");
  expect(document.querySelectorAll(".draft-step input:checked")).toHaveLength(2);
  await click(".plan-records .plan-primary");
  expect(save).not.toHaveBeenCalled();
  await click(".plan-dialog .plan-primary");
  const action=save.mock.calls[0]![0].action;
  expect(action.kind).toBe("define");
  if(action.kind==="define"){
    expect(action.goal).toBe("原目标");
    expect(action.steps.map(s=>s.title)).toEqual(["保留","收集","分析"]);
    expect(action.steps[0]!.id).toBe("a");
    expect(action.steps[1]!.id).not.toBe("a");
    expect(action.steps[2]!.depends_on).toEqual([action.steps[1]!.id]);
  }
});

it("surfaces interim replies for supplemented turns only and keeps side chat separate",async()=>{
  vi.mocked(api.listMessages).mockResolvedValue([
    {...sampleMsg,id:1,run_id:null,sender_kind:"human",sender_id:"human",content_md:"追问",
      steering:{status:"accepted",run_id:"r1",agent_id:"codex"}},
    {...sampleMsg,run_id:"r1",work_progress:["途中答复"]},
    {...sampleMsg,id:3,run_id:"r2",work_progress:["其他进度"]}
  ]);
  const ask=vi.spyOn(api,"sideQuestion").mockResolvedValue({answer:"旁聊答复",context_count:1});
  await act(async()=>root.render(<App/>));
  const progress=host.querySelectorAll<HTMLDetailsElement>("[data-work-progress]");
  expect(Array.from(progress,p=>p.open)).toEqual([true,false]);
  const draft=host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  const type=(el:HTMLTextAreaElement,text:string)=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(el,text);
    el.dispatchEvent(new Event("input",{bubbles:true}));
  };
  await act(async()=>type(draft,"保留草稿"));
  await act(async()=>host.querySelector<HTMLButtonElement>(".side-open")!.click());
  const input=document.querySelector<HTMLTextAreaElement>(".side-chat textarea")!;
  await act(async()=>type(input,"旁聊问题"));
  await act(async()=>document.querySelector<HTMLButtonElement>(".side-chat button[type=submit]")!.click());
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({agent_id:"codex",room:"codex",question:"旁聊问题"}),expect.anything());
  expect(document.querySelector(".side-log")?.textContent).toContain("旁聊答复");
  expect(draft.value).toBe("保留草稿");
  expect(host.textContent).not.toContain("旁聊答复");
});

it("falls back to an eligible read-only member in SideChat when preferred cannot enforce read-only",async()=>{
  const { SideChat } = await import("../src/components/SideChat.tsx");
  const agents: AgentInfo[] = [
    { ...codexAgent, agent_id:"gemini", label:"哈基咪", driver:"gemini", capabilities:{...codexAgent.capabilities, canEnforceReadOnly:false} },
    codexAgent,
  ];
  await act(async()=>root.render(
    <SideChat workId="w" room="main" agents={agents} preferred="gemini" initial="" mini={false} setMini={()=>{}} close={()=>{}} />
  ));
  const select=document.querySelector<HTMLSelectElement>(".side-chat select")!;
  expect(select.value).toBe("codex");
  expect(document.querySelector(".side-chat")?.textContent).not.toContain("不能保证只读");
});
