// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { App } from "../src/App.tsx";
import * as apiModule from "../src/lib/api.ts";
import type { Work } from "@myai/shared/contracts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeWork(id: string, title: string, write_policy: Work["write_policy"] = "read_only"): Work {
  return {
    id,
    title,
    root_path: "F:\\demo",
    rigor_level: "L1",
    language_mode: "auto",
    work_mode: "standard",
    write_policy,
    max_relay_hops: null,
    chat_max_responders: null,
    members: ["claude", "codex"],
    board_version: 0,
    fork_source_work_id: null,
    fork_source_room: null,
    fork_source_msg_id: null,
    created_at: 1000,
    updated_at: 1000,
  };
}

class MockWebSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    setTimeout(() => this.onopen?.(), 0);
  }
  close() {
    this.readyState = 3;
  }
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

describe("permission policy race & send ordering", () => {
  beforeEach(() => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const store = new Map<string, string>([["myai:onboarded", "1"]]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    });
    vi.spyOn(apiModule.api, "onboarding").mockResolvedValue({ tools: [] });
    vi.spyOn(apiModule.api, "getSettings").mockResolvedValue({
      global: {
        uiFontSize: "md",
        uiChatWidth: "standard",
        showAuditBadges: true,
        sendShortcut: "enter",
        desktopNotifications: false,
        allowWriteBash: true,
        warmCliProcesses: false,
        uiTheme: "light",
        uiLanguage: "zh-CN",
        defaultRootPath: null,
        defaultRigorLevel: "L1",
        defaultLanguageMode: "auto",
        maxRelayHops: 3,
        chatMaxResponders: 2,
      },
      agents: {
        claude: { label: "Claude", enabled: true, transport: "local" },
        codex: { label: "Codex", enabled: true, transport: "local" },
      },
    } as never);
    vi.spyOn(apiModule.api, "health").mockResolvedValue({
      ok: true,
      agents: [
        {
          agent_id: "claude",
          label: "Claude",
          enabled: true,
          status: "ready",
          auth_kind: "cli",
          configured: true,
          capabilities: { canEnforceReadOnly: true, canStopMidTurn: true, canResumeSession: true, supportsPerTurnSystemPrompt: true, supportsImages: true, canAccessLocalFiles: true, canSelectModelPerTurn: true, supportedEfforts: [] },
        },
        {
          agent_id: "codex",
          label: "Codex",
          enabled: true,
          status: "ready",
          auth_kind: "cli",
          configured: true,
          capabilities: { canEnforceReadOnly: true, canStopMidTurn: true, canResumeSession: true, supportsPerTurnSystemPrompt: true, supportsImages: true, canAccessLocalFiles: true, canSelectModelPerTurn: true, supportedEfforts: [] },
        },
      ],
    } as never);
    vi.spyOn(apiModule.api, "listModels").mockResolvedValue([]);
    vi.spyOn(apiModule.api, "listSkills").mockResolvedValue([]);
    vi.spyOn(apiModule.api, "listWorkflows").mockResolvedValue([]);
    vi.spyOn(apiModule.api, "listSlashCommands").mockResolvedValue([]);
    vi.spyOn(apiModule.api, "listMessages").mockResolvedValue([]);
    vi.spyOn(apiModule.api, "listRuns").mockResolvedValue({ runs: [], total: 0, has_more: false });
    vi.spyOn(apiModule.api, "listBoard").mockResolvedValue([]);
    vi.spyOn(apiModule.api, "listBlindGroups").mockResolvedValue([]);
    vi.spyOn(apiModule.api, "listReviews").mockResolvedValue({ reviews: [], current_head: null, pending_decisions: [] });
    vi.spyOn(apiModule.api, "agentQuotas").mockResolvedValue({ agents: [] });
    vi.spyOn(apiModule.api, "usageSummary").mockResolvedValue({ global: [], work: [] });
    vi.spyOn(apiModule.api, "listFiles").mockResolvedValue([]);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    host?.remove();
    host = null;
    vi.restoreAllMocks();
  });

  it("P1#1: serializes write_policy PATCHes so server order matches click order and rolls back to true persisted policy on second failure", async () => {
    const work = makeWork("w1", "权限测试", "read_only");
    vi.spyOn(apiModule.api, "listWorks").mockResolvedValue([work]);

    const patch1 = deferred<Work>();
    const patch2 = deferred<Work>();
    const patch3 = deferred<Work>();
    const updateCalls: Array<Record<string, unknown>> = [];
    vi.spyOn(apiModule.api, "updateWork").mockImplementation((_id, changes) => {
      updateCalls.push(changes as Record<string, unknown>);
      if (updateCalls.length === 1) return patch1.promise;
      if (updateCalls.length === 2) return patch2.promise;
      return patch3.promise;
    });
    const sendSpy = vi.spyOn(apiModule.api, "sendMessage").mockResolvedValue({ messages: [], runs: [] });

    await act(async () => {
      root!.render(<App />);
    });
    await flush();

    const getTrigger = () => host!.querySelector<HTMLButtonElement>("[data-permission-trigger]")!;
    const clickOption = (label: string) => {
      const btn = [...host!.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
      expect(btn).toBeTruthy();
      btn!.click();
    };

    expect(getTrigger().textContent).toContain("仅可查看");

    // 1. Click full_access (PATCH #1 in flight), then immediately click workspace_write:
    // PATCH #2 must NOT be sent until PATCH #1 settles (strictly serialized)!
    await act(async () => { getTrigger().click(); });
    await act(async () => { clickOption("完全权限"); });
    expect(updateCalls).toEqual([{ write_policy: "full_access" }]);

    await act(async () => { getTrigger().click(); });
    await act(async () => { clickOption("工作区内修改"); });
    await flush(2);
    expect(updateCalls).toEqual([{ write_policy: "full_access" }]);

    // Resolve PATCH #1 (full_access is now persisted in SQLite) -> PATCH #2 now fires
    await act(async () => { patch1.resolve({ ...work, write_policy: "full_access", updated_at: 1500 }); });
    await flush(3);
    expect(updateCalls).toEqual([{ write_policy: "full_access" }, { write_policy: "workspace_write" }]);

    // Reject PATCH #2 -> UI must roll back to 完全权限 (true persisted state), NOT stale 仅可查看!
    await act(async () => { patch2.reject(new Error("save failed")); });
    await flush(3);
    expect(getTrigger().textContent).toContain("完全权限");

    // 2. Click workspace_write (PATCH #3 pending) and immediately press Send -> sendMessage waits for PATCH #3!
    await act(async () => { getTrigger().click(); });
    await act(async () => { clickOption("工作区内修改"); });
    await flush(2);
    expect(updateCalls).toHaveLength(3);

    const textarea = host!.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      setTextareaValue(textarea, "立即发送测试");
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush(3);
    expect(sendSpy).not.toHaveBeenCalled();

    await act(async () => { patch3.resolve({ ...work, write_policy: "workspace_write", updated_at: 3000 }); });
    await flush(5);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][1]).toMatchObject({ access_mode: "write", content_md: "立即发送测试" });
  });
});
