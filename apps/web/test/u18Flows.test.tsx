// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Work } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { I18nProvider } from "../src/lib/i18n.tsx";
import { api, type AgentInfo, type Workflow } from "../src/lib/api.ts";
import { Composer, type QueuedComposerItem } from "../src/components/Composer.tsx";
import { WorkbenchDrawer } from "../src/components/WorkbenchDrawer.tsx";
import { WorkflowsPanel } from "../src/components/WorkflowsPanel.tsx";

const codex: AgentInfo = {
  agent_id: "codex",
  label: "Codex",
  driver: "codex",
  enabled: true,
  default_model: "gpt-5.4",
  default_effort: "medium",
  is_custom: false,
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
    supportedEfforts: ["medium"],
  },
};

const claude: AgentInfo = {
  ...codex,
  agent_id: "claude",
  label: "Claude",
  driver: "claude",
};

const sampleWork: Work = {
  id: "W-U18",
  title: "测试工作",
  root_path: "F:\\proj",
  rigor_level: "L1",
  work_mode: "standard",
  language_mode: "auto",
  board_version: 1,
  members: ["codex", "claude"],
  created_at: 1,
  updated_at: 1,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(api, "listFiles").mockResolvedValue(["a.txt", "b.txt"]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("enqueues workflow stages in 1->2->3 order when busy, refuses silent role substitution/write escalation, and does not enqueue tail stages when stage 1 fails", async () => {
  const wfThree: Workflow = {
    id: "tri",
    name: "三阶段协作",
    description: "",
    steps: [
      { title: "方案", agent_id: "codex", prompt_template: "step1 {topic}", access_mode: "read" },
      { title: "实现", agent_id: "claude", prompt_template: "step2 {topic}", access_mode: "write" },
      { title: "验收", agent_id: "codex", prompt_template: "step3 {topic}", access_mode: "read" },
    ],
  };
  const wfMissing: Workflow = {
    id: "missing-role",
    name: "缺席成员流水线",
    description: "",
    steps: [
      { title: "方案", agent_id: "codex", prompt_template: "s1 {topic}", access_mode: "read" },
      { title: "执行", agent_id: "gemini", prompt_template: "s2 {topic}", access_mode: "write" },
    ],
  };
  const listWfSpy = vi.spyOn(api, "listWorkflows").mockResolvedValue([wfThree, wfMissing]);

  // 1) Busy room: enqueue must be 1 -> 2 -> 3, and read-only Composer must NOT escalate stage 2 to write
  const queuedBusy: QueuedComposerItem[] = [];
  const onSendBusy = vi.fn(async () => true);
  await act(async () => {
    root.render(
      <I18nProvider lang="zh-CN">
        <Composer
          workId={sampleWork.id}
          workRootPath={sampleWork.root_path}
          room="main"
          agents={[codex, claude]}
          healthMap={new Map()}
          sending={false}
          hasActiveRuns={true}
          onQueueMessage={(item) => queuedBusy.push(item)}
          isReadOnlyMain={false}
          onSend={onSendBusy}
        />
      </I18nProvider>,
    );
  });

  const wfBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes(zhCN.workflowBtn),
  )!;
  await act(async () => wfBtn.click());
  const topicInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.workflowTopicPlaceholder}"]`)!;
  await act(async () => setInput(topicInput, "修复登录"));

  const runButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
    (b) => b.textContent?.trim() === zhCN.workflowRunBtn,
  );
  // Second workflow has absent member "gemini" -> launch button must be disabled
  expect(runButtons[0]!.disabled).toBe(false);
  expect(runButtons[1]!.disabled).toBe(true);

  await act(async () => runButtons[0]!.click());
  expect(onSendBusy).not.toHaveBeenCalled();
  expect(queuedBusy.map((q) => q.preview)).toEqual([
    "[1/3 方案] @codex",
    "[2/3 实现] @claude",
    "[3/3 验收] @codex",
  ]);
  expect(queuedBusy.every((q) => q.payload.access_mode === "read")).toBe(true);
  expect(queuedBusy.map((q) => (q.payload.mode === "main" ? q.payload.targets : undefined))).toEqual([
    ["codex"],
    ["claude"],
    ["codex"],
  ]);

  // 2) Idle room: if stage 1 send fails, stages 2 and 3 must NOT be queued; opening menu re-fetches workflows
  const queuedIdle: QueuedComposerItem[] = [];
  const onSendFail = vi.fn(async () => false);
  await act(async () => {
    root.render(
      <I18nProvider lang="zh-CN">
        <Composer
          workId={sampleWork.id}
          workRootPath={sampleWork.root_path}
          room="main"
          agents={[codex, claude]}
          healthMap={new Map()}
          sending={false}
          hasActiveRuns={false}
          onQueueMessage={(item) => queuedIdle.push(item)}
          isReadOnlyMain={false}
          onSend={onSendFail}
        />
      </I18nProvider>,
    );
  });

  await act(async () => wfBtn.click());
  expect(listWfSpy).toHaveBeenCalledTimes(2);
  const topicInput2 = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.workflowTopicPlaceholder}"]`)!;
  await act(async () => setInput(topicInput2, "失败回滚测试"));
  const runBtnIdle = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === zhCN.workflowRunBtn && !b.disabled,
  )!;
  await act(async () => runBtnIdle.click());
  expect(onSendFail).toHaveBeenCalledTimes(1);
  expect(queuedIdle).toHaveLength(0);
});

it("ignores stale out-of-order file preview responses in WorkbenchDrawer", async () => {
  const reqA = deferred<{ path: string; content: string; truncated: boolean; binary: boolean }>();
  const reqB = deferred<{ path: string; content: string; truncated: boolean; binary: boolean }>();
  vi.spyOn(api, "readFilePreview").mockImplementation((_workId, path) =>
    path === "a.txt" ? reqA.promise : reqB.promise,
  );

  await act(async () => {
    root.render(
      <I18nProvider lang="zh-CN">
        <WorkbenchDrawer
          activeTab="files"
          onChangeTab={() => {}}
          work={sampleWork}
          items={[]}
          agents={[codex, claude]}
          allAgents={[codex, claude]}
          healthMap={new Map()}
          runs={[]}
          snapshots={[]}
          reviews={[]}
          drafting={false}
          onAdd={async () => {}}
          onUpdate={async () => {}}
          onDelete={async () => {}}
          onReview={async () => {}}
          onDraft={async () => {}}
          onSelectRoom={() => {}}
          onOpenDiff={() => {}}
          onOpenReview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    );
  });

  const btnA = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("a.txt"))!;
  await act(async () => btnA.click());

  const backBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes(zhCN.filesPreviewBack),
  )!;
  await act(async () => backBtn.click());

  const btnB = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("b.txt"))!;
  await act(async () => btnB.click());

  // Resolve B first, then stale A later
  await act(async () => reqB.resolve({ path: "b.txt", content: "CONTENT B.txt", truncated: false, binary: false }));
  expect(host.textContent).toContain("b.txt");
  expect(host.textContent).toContain("CONTENT B.txt");

  await act(async () => reqA.resolve({ path: "a.txt", content: "CONTENT A.txt", truncated: false, binary: false }));
  expect(host.textContent).toContain("b.txt");
  expect(host.textContent).toContain("CONTENT B.txt");
  expect(host.textContent).not.toContain("CONTENT A.txt");
});

it("disambiguates workflow IDs when creating workflows with colliding names", async () => {
  vi.spyOn(api, "listWorkflows").mockResolvedValue([
    {
      id: "review-flow",
      name: "Review Flow",
      description: "",
      steps: [{ title: "s1", agent_id: "codex", prompt_template: "{topic}", access_mode: "read" }],
    },
  ]);
  const saveSpy = vi.spyOn(api, "saveWorkflow").mockImplementation(async (wf) => wf);

  await act(async () => {
    root.render(
      <I18nProvider lang="zh-CN">
        <WorkflowsPanel agents={[codex, claude]} />
      </I18nProvider>,
    );
  });

  const nameInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.skillName}"]`)!;
  await act(async () => setInput(nameInput, "Review Flow"));
  const form = host.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({ id: "review-flow-2", name: "Review Flow", create_only: true }));
});

it("prevents duplicate workflow submission while stage 1 is in flight and ignores stale workflow menu fetches (P1-5 & P2-5)", async () => {
  const req1 = deferred<Workflow[]>();
  const req2 = deferred<Workflow[]>();
  const wfOld: Workflow = {
    id: "old",
    name: "旧模板",
    description: "",
    steps: [{ title: "s1", agent_id: "codex", prompt_template: "{topic}", access_mode: "read" }],
  };
  const wfNew: Workflow = {
    id: "new",
    name: "新模板",
    description: "",
    steps: [
      { title: "实现", agent_id: "codex", prompt_template: "{topic}", access_mode: "write" },
      { title: "验收", agent_id: "claude", prompt_template: "{topic}", access_mode: "read" },
    ],
  };
  vi.spyOn(api, "listWorkflows").mockReturnValueOnce(req1.promise).mockReturnValueOnce(req2.promise);
  const sendPending = deferred<boolean>();
  const onSend = vi.fn(() => sendPending.promise);
  const queued: QueuedComposerItem[] = [];

  await act(async () => {
    root.render(
      <I18nProvider lang="zh-CN">
        <Composer
          workId={sampleWork.id}
          workRootPath={sampleWork.root_path}
          room="main"
          agents={[codex, claude]}
          healthMap={new Map()}
          sending={false}
          hasActiveRuns={false}
          onQueueMessage={(item) => queued.push(item)}
          isReadOnlyMain={false}
          onSend={onSend}
        />
      </I18nProvider>,
    );
  });

  const wfBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes(zhCN.workflowBtn),
  )!;
  // Open -> close -> reopen rapidly
  await act(async () => wfBtn.click());
  await act(async () => wfBtn.click());
  await act(async () => wfBtn.click());

  await act(async () => req2.resolve([wfNew]));
  expect(host.textContent).toContain("新模板");
  await act(async () => req1.resolve([wfOld]));
  expect(host.textContent).toContain("新模板");
  expect(host.textContent).not.toContain("旧模板");

  const topicInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.workflowTopicPlaceholder}"]`)!;
  await act(async () => setInput(topicInput, "避免重复写"));
  const runBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === zhCN.workflowRunBtn,
  )!;

  // Click twice while first send is still pending -> MUST only call onSend once!
  await act(async () => runBtn.click());
  expect(runBtn.disabled).toBe(true);
  await act(async () => runBtn.click());
  expect(onSend).toHaveBeenCalledTimes(1);

  await act(async () => sendPending.resolve(true));
  expect(queued).toHaveLength(1);

  // Re-opening menu hides previous list until fresh listWorkflows resolves (prevents launching deleted templates)
  const req3 = deferred<Workflow[]>();
  vi.spyOn(api, "listWorkflows").mockReturnValueOnce(req3.promise);
  await act(async () => wfBtn.click());
  expect(host.textContent).not.toContain("新模板");
  expect(
    Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter((b) => b.textContent?.trim() === zhCN.workflowRunBtn),
  ).toHaveLength(0);
  await act(async () => req3.resolve([]));
  expect(host.textContent).not.toContain("新模板");
});

it("U34: renders grouped blind-group box, merge-back node, and clickable fork origin in WorkbenchDrawer timeline", async () => {
  const jumpWork = vi.fn();
  const jumpEvidence = vi.fn();
  const selectRoom = vi.fn();
  const sourceWork = { ...sampleWork, id: "w-src", title: "原始任务" };
  const forkedWork = {
    ...sampleWork,
    id: "w-fork",
    title: "分支任务",
    fork_source_work_id: "w-src",
    fork_source_room: "claude" as const,
    fork_source_msg_id: 42,
  };
  const blindRuns = [
    {
      id: "r-b1",
      work_id: "w-fork",
      room: "codex" as const,
      agent_id: "codex" as const,
      trigger_msg_id: 1,
      blind_group_id: "g-1",
      blind_phase: "independent" as const,
      access_mode: "read" as const,
      board_version: 0,
      prompt_upto_msg_id: 1,
      model_slug: null,
      effort_level: null,
      prompt_sha256: null,
      actual_model_id: null,
      input_msg_range: null,
      envelope_snapshot: "",
      status: "completed" as const,
      error_text: null,
      usage_json: "{}",
      started_at: 1000,
      ended_at: 2000,
    },
    {
      id: "r-b2",
      work_id: "w-fork",
      room: "claude" as const,
      agent_id: "claude" as const,
      trigger_msg_id: 1,
      blind_group_id: "g-1",
      blind_phase: "supplement" as const,
      access_mode: "read" as const,
      board_version: 0,
      prompt_upto_msg_id: 1,
      model_slug: null,
      effort_level: null,
      prompt_sha256: null,
      actual_model_id: null,
      input_msg_range: null,
      envelope_snapshot: "",
      status: "completed" as const,
      error_text: null,
      usage_json: "{}",
      started_at: 1500,
      ended_at: 2500,
    },
  ];
  const mergeMsg = {
    id: 99,
    work_id: "w-fork",
    room: "main" as const,
    sender_id: "claude" as const,
    sender_kind: "agent" as const,
    intent: "handoff" as const,
    content_md: "> [来自 Claude 单间自主递交]\n已完成单间验证",
    mentions_json: "[]",
    choices_json: null,
    chosen_choice_id: null,
    quoted_msg_id: 50,
    run_id: null,
    created_at: 3000,
  };

  await act(async () => {
    root.render(
      <I18nProvider lang="zh-CN">
        <WorkbenchDrawer
          activeTab="timeline"
          onChangeTab={() => {}}
          work={forkedWork}
          works={[sourceWork, forkedWork]}
          items={[]}
          agents={[codex, claude]}
          allAgents={[codex, claude]}
          healthMap={new Map()}
          runs={blindRuns}
          blindGroups={[
            {
              id: "g-1",
              published: true,
              members: [],
            },
          ]}
          mergeMessages={[mergeMsg]}
          snapshots={[]}
          reviews={[]}
          drafting={false}
          onAdd={async () => {}}
          onUpdate={async () => {}}
          onDelete={async () => {}}
          onReview={async () => {}}
          onJumpEvidence={jumpEvidence}
          onJumpWorkMessage={jumpWork}
          onDraft={async () => {}}
          onSelectRoom={selectRoom}
          onOpenDiff={() => {}}
          onOpenReview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    );
  });

  // Blind group rendered as one grouped box with published status & supplement badge
  const blindBox = host.querySelector('[data-tree-node="blind:g-1"]');
  expect(blindBox).not.toBeNull();
  expect(blindBox?.textContent).toContain(zhCN.taskTreeBlindPublished);
  expect(blindBox?.textContent).toContain(zhCN.taskTreeBlindSupplement);

  // Merge node jumps to main message
  const mergeBtn = host.querySelector<HTMLButtonElement>('[data-tree-node="merge:99"]')!;
  expect(mergeBtn).not.toBeNull();
  await act(async () => mergeBtn.click());
  expect(jumpEvidence).toHaveBeenCalledWith("main", 99);

  // Fork origin jumps back to source work + room + message
  const forkBtn = host.querySelector<HTMLButtonElement>('[data-tree-node="fork-origin"]')!;
  expect(forkBtn.textContent).toContain("原始任务 #42");
  await act(async () => forkBtn.click());
  expect(jumpWork).toHaveBeenCalledWith("w-src", "claude", 42);
});
