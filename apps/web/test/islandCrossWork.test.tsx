// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Island } from "../src/island/Island.tsx";
import type { IslandCommand, IslandState } from "../../../packages/shared/src/island-types.d.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const wtA = "11111111-1111-1111-1111-111111111111";
const wtB = "22222222-2222-2222-2222-222222222222";
const qTok = "33333333-3333-3333-3333-333333333333";
const sTok = "44444444-4444-4444-4444-444444444444";

const liveState: IslandState = {
  mode: "live",
  en: false,
  motion: false,
  eco: true,
  online: true,
  pending: 2,
  reviews: 1,
  flow: "ordinary",
  members: [{ id: "codex", label: "Codex", status: "working", percent: 80, reset: null }],
  worksSummary: [
    { token: wtA, title: "Alpha · 新工作", current: true, running: 1, pending: 1, reviews: 1 },
    { token: wtB, title: "Beta · 实验", current: false, running: 0, pending: 1, reviews: 0 },
  ],
  items: [
    {
      token: qTok, workToken: wtA, workTitle: "Alpha · 新工作", agentId: "codex", agentLabel: "Codex",
      roomLabel: "公共圆桌", kind: "question", mode: "suggestion", scope: "read",
      title: "默认展示哪种视图？", options: ["列表", "网格"], recommended: 0, allowText: true,
    },
    {
      token: sTok, workToken: wtB, workTitle: "Beta · 实验", agentId: "claude", agentLabel: "克小姐",
      roomLabel: "克小姐 单间", kind: "sensitive", mode: "required", scope: "write",
      title: "是否授权修改系统配置？",
    },
  ],
};

it("hides work titles and message contents while collapsed, and shows cross-work counts + direct answers when expanded", async () => {
  const sent: IslandCommand[] = [];
  const send = vi.fn((cmd: IslandCommand) => sent.push(cmd));

  // Collapsed: no project title or question content rendered
  await act(async () => root.render(<Island state={liveState} expanded={false} send={send} />));
  expect(host.textContent).not.toContain("Alpha · 新工作");
  expect(host.textContent).not.toContain("默认展示哪种视图");
  expect(host.querySelector(".myai-island")?.getAttribute("data-motion")).toBe("false");
  expect(host.querySelector(".myai-island")?.getAttribute("data-eco")).toBe("true");

  // Expanded -> Works tab shows cross-work running/pending/reviews and supports filtering
  await act(async () => root.render(<Island state={liveState} expanded={true} send={send} />));
  const btn = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
  await act(async () => btn("各工作").click());
  expect(host.textContent).toContain("Alpha · 新工作");
  expect(host.textContent).toContain("Beta · 实验");
  expect(host.textContent).toContain("运行 1");
  expect(host.textContent).toContain("核验 1");

  // Switch to Tasks tab -> answer ordinary question directly, route sensitive item to main window
  await act(async () => btn("待办").click());
  expect(host.textContent).toContain("默认展示哪种视图？");
  expect(host.textContent).toContain("是否授权修改系统配置？");
  await act(async () => btn("列表 · 推荐").click());
  expect(sent).toContainEqual({ answer: { token: qTok, option: 0 } });

  await act(async () => btn("去主窗口确认").click());
  expect(sent).toContainEqual({ jump: sTok });

  // Busy token disables duplicate submission
  await act(async () => root.render(<Island state={{ ...liveState, busyToken: qTok }} expanded={true} send={send} />));
  expect(btn("列表 · 推荐").disabled).toBe(true);
});
