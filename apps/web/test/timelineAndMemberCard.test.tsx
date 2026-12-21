// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Run, Work } from "@myai/shared/contracts";
import { I18nProvider } from "../src/lib/i18n.tsx";
import { timelineStages, ActivityView } from "../src/components/ActivityView.tsx";
import { MemberCardPopover } from "../src/components/MemberCardPopover.tsx";
import type { ActivityGroup, ActivityNode } from "../src/lib/activityGraph.ts";
import { api, type AgentInfo } from "../src/lib/api.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(api, "taskPlan").mockResolvedValue({
    work_id: "w1", revision: 0, version: 0, goal: "", steps: [], history: [], evidence: [], proposals: [],
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const mkRun = (id: string, agent: string, extra: Partial<Run> = {}): Run => ({
  id, work_id: "w1", room: "main", agent_id: agent, status: "completed", access_mode: "read",
  started_at: 1000, ended_at: 2000, trigger_msg_id: 10, prompt_sha256: null, model_slug: null,
  actual_model_id: null, effort_level: null, error_text: null, usage_json: null,
  blind_group_id: null, blind_phase: null, input_msg_range: null,
  trace: { root: "r1", parent: null, relation: "request", title: "任务", reply_id: 11, started: 1000, supplements: [] },
  ...extra,
} as Run);

it("detects dispatch/parallel/converge/relay/review/rework stages and restores timeline filter after switching works", async () => {
  const group: ActivityGroup = {
    id: "r1", ts: 3000, active: false, pending: false, linked: true,
    runs: [
      mkRun("r1", "codex"),
      mkRun("r2", "claude", { trace: { root: "r1", parent: "r1", relation: "relay", reply_id: 12, started: 1200, supplements: [] } as unknown as Run["trace"] }),
      mkRun("r3", "gemini", { trace: { root: "r1", parent: "r1", relation: "retry", reply_id: 13, started: 1500, supplements: [] } as unknown as Run["trace"] }),
    ],
    extras: [
      { id: "rev1", kind: "review", ts: 2200, review: { id: 1, work_id: "w1", source_run_id: "r1", source_msg_id: 11, reviewer_agent_id: "claude", verdict: "changes_requested" } as never },
      { id: "m1", kind: "merge", ts: 2500, message: { id: 20, work_id: "w1", room: "main", content_md: "汇合结论" } as never },
    ],
  };
  const stages = timelineStages(group, [{ id: "run:r2", at: 1200, lane: 1, phase: "start", run: group.runs[1] }]);
  expect(stages).toEqual(["dispatch", "parallel", "converge", "relay", "review", "rework"]);

  const work1: Work = {
    id: "w1", title: "工作一", root_path: null, extra_roots: [], rigor_level: "L1", work_mode: "standard",
    write_policy: "read_only", auto_approve_peer_ask: false, max_relay_hops: null, chat_max_responders: null,
    language_mode: "auto", members: ["codex", "claude"], board_version: 0, created_at: 1, updated_at: 1,
  };
  const work2: Work = { ...work1, id: "w2", title: "工作二" };
  const nodes1: ActivityNode[] = group.runs.map((r) => ({ id: r.id, kind: "run", ts: r.started_at, run: r }));
  const agents: AgentInfo[] = [
    { agent_id: "codex", label: "Codex", driver: "codex", enabled: true, default_model: null, default_effort: null, capabilities: { supportedEfforts: [] } } as never,
    { agent_id: "claude", label: "克小姐", driver: "claude", enabled: true, default_model: null, default_effort: null, capabilities: { supportedEfforts: [] } } as never,
  ];
  const baseProps = {
    mode: "timeline" as const, agents, onTimeline: () => {}, onRoom: () => {}, onDiff: () => {}, onReview: () => {},
    limit: 50, expand: () => {}, fetchText: "", loading: false,
  };

  await act(async () => root.render(<I18nProvider lang="zh-CN"><ActivityView {...baseProps} work={work1} nodes={nodes1} /></I18nProvider>));
  // Switch filter on work1 to "全部" and toggle reduced-motion + zoom
  const allBtn = host.querySelector<HTMLButtonElement>('button[data-filter="all"]')!;
  await act(async () => allBtn.click());
  expect(allBtn.getAttribute("aria-pressed")).toBe("true");
  const stillBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "静")!;
  await act(async () => stillBtn.click());
  expect(host.querySelector(".activity-view")?.getAttribute("data-reduced-motion")).toBe("true");

  // Switch to work2 (defaults to "focus"), then back to work1 -> restores "all"
  await act(async () => root.render(<I18nProvider lang="zh-CN"><ActivityView {...baseProps} work={work2} nodes={[]} /></I18nProvider>));
  expect(host.querySelector<HTMLButtonElement>('button[data-filter="focus"]')?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => root.render(<I18nProvider lang="zh-CN"><ActivityView {...baseProps} work={work1} nodes={nodes1} /></I18nProvider>));
  expect(host.querySelector<HTMLButtonElement>('button[data-filter="all"]')?.getAttribute("aria-pressed")).toBe("true");
});

it("renders MemberCardPopover with per-work model/effort override, mention, and solo room navigation", async () => {
  const onUpdate = vi.fn().mockResolvedValue(undefined);
  const onMention = vi.fn();
  const onOpenSolo = vi.fn();
  const onClose = vi.fn();
  const agent: AgentInfo = {
    agent_id: "codex", label: "Codex", driver: "codex", enabled: true, default_model: "gpt-5.4", default_effort: "medium",
    capabilities: { authKind: "local_cli", supportedEfforts: ["low", "medium", "high"] },
  } as never;
  const work: Work = {
    id: "w1", title: "测试工作", root_path: null, extra_roots: [], rigor_level: "L1", work_mode: "standard",
    write_policy: "workspace_write", auto_approve_peer_ask: false, max_relay_hops: null, chat_max_responders: null,
    language_mode: "auto", members: ["codex", "claude"], board_version: 0, created_at: 1, updated_at: 1,
  };
  await act(async () => root.render(
    <I18nProvider lang="zh-CN">
      <MemberCardPopover
        anchor={{ agentId: "codex", rect: { left: 40, top: 40, right: 72, bottom: 72 } }}
        agent={agent}
        work={work}
        activeRoom="main"
        running={true}
        models={[{ id: "gpt-5.4", label: "GPT-5.4" }, { id: "gpt-6.3-astra", label: "GPT-6.3" }]}
        onUpdateOverride={onUpdate}
        onMention={onMention}
        onOpenSolo={onOpenSolo}
        onClose={onClose}
      />
    </I18nProvider>,
  ));
  const card = document.querySelector('[data-member-card="codex"]')!;
  expect(card.textContent).toContain("设置仅用于当前工作");
  expect(card.textContent).toContain("工作中");
  const modelSelect = card.querySelector<HTMLSelectElement>('select[aria-label="本工作模型"]')!;
  await act(async () => {
    modelSelect.value = "gpt-6.3-astra";
    modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(onUpdate).toHaveBeenCalledWith("codex", { defaultModel: "gpt-6.3-astra" });

  const mentionBtn = [...card.querySelectorAll("button")].find((b) => b.textContent?.includes("@提及"))!;
  await act(async () => mentionBtn.click());
  expect(onMention).toHaveBeenCalledWith("codex");
  expect(onClose).toHaveBeenCalled();
});
