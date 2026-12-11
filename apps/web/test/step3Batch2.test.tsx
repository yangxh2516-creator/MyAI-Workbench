// @vitest-environment jsdom
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message, Run, Work } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { LedgerModal } from "../src/components/LedgerModal.tsx";
import { SnapshotsDrawer } from "../src/components/SnapshotsDrawer.tsx";
import { App } from "../src/App.tsx";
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
  vi.spyOn(api, "listRuns").mockResolvedValue([sampleRun]);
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
  expect(host.textContent).toContain("gpt-5.4-live · 消息 #1..#1");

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

it("shows independent audit fields on historical messages outside the recent runs window", async () => {
  vi.mocked(api.listRuns).mockResolvedValue([]);
  const hashes = "c".repeat(64);
  vi.mocked(api.listMessages).mockResolvedValue([
    {actual_model_id:"reported-only",input_msg_range:null,prompt_sha256:null},
    {actual_model_id:null,input_msg_range:"range-only",prompt_sha256:null},
    {actual_model_id:null,input_msg_range:null,prompt_sha256:hashes},
  ].map((run_audit,i) => ({...sampleMsg,id:10+i,run_id:"old-"+i,run_audit})));
  await act(async () => root.render(<App />));
  for (const field of ["reported-only","range-only",hashes.slice(0,12)]) expect(host.textContent).toContain(field);
  expect(host.querySelector(`[title*="${hashes}"]`)).toBeTruthy();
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
