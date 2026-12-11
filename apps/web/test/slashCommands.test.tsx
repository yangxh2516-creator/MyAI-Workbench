// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { I18nProvider } from "../src/lib/i18n.tsx";
import { en } from "@myai/shared/i18n/en";
import { ChatPane } from "../src/components/ChatPane.tsx";
import { Composer } from "../src/components/Composer.tsx";
import { api, type AgentInfo } from "../src/lib/api.ts";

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
    canSelectModelPerTurn: true,
    supportedEfforts: ["low", "medium", "high"],
    canResumeSession: true,
    supportsPerTurnSystemPrompt: true,
    canEnforceReadOnly: true,
    canStopMidTurn: true,
    reportsUsageLimitResetAt: false,
  },
};

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = vi.fn();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

describe("Phase A: Slash command palette & room-local message numbering", () => {
  it("opens slash command palette on /, filters commands, executes on Enter, and closes on Escape", async () => {
    const onOpenLedger = vi.fn();
    const onToggleBoard = vi.fn();
    const onSend = vi.fn(async () => true);

    await act(async () => {
      root!.render(
        <Composer
          workRootPath={null}
          room="codex"
          agents={[codexAgent]}
          healthMap={new Map()}
          sending={false}
          isReadOnlyMain={false}
          onSend={onSend}
          onOpenLedger={onOpenLedger}
          onToggleBoard={onToggleBoard}
        />,
      );
    });

    const textarea = host!.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    await act(async () => {
      setTextareaValue(textarea, "/led");
    });

    const listbox = host!.querySelector('[role="listbox"]');
    expect(listbox).toBeTruthy();
    expect(listbox!.textContent).toContain("/ledger");
    expect(listbox!.textContent).toContain(zhCN.slashCmdLedger);

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onOpenLedger).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea.value).toBe("");

    await act(async () => {
      setTextareaValue(textarea, "/");
    });
    expect(host!.querySelector('[role="listbox"]')).toBeTruthy();

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(textarea.value).toBe("");
    expect(host!.querySelector('[role="listbox"]')).toBeNull();
  });

  it("preserves IME keys and unmatched drafts, and shares option activation across inputs", async () => {
    const board = vi.fn();
    const ledger = vi.fn();
    const send = vi.fn(async () => true);
    const render = (available = true) => act(async () => {
      root!.render(<I18nProvider lang="en"><Composer workRootPath={null} room="codex"
        agents={available ? [codexAgent] : []} healthMap={new Map()}
        sending={false} isReadOnlyMain={false} onSend={send} onToggleBoard={board}
        onOpenLedger={ledger} /></I18nProvider>);
    });
    await render();
    const input = host!.querySelector("textarea")!;
    const type = (value: string) => act(async () => setTextareaValue(input, value));
    const press = async (key: string, isComposing = false) => {
      const event = new KeyboardEvent("keydown", { key, isComposing, bubbles: true, cancelable: true });
      await act(async () => { input.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    await type("/");
    expect(host!.textContent).toContain(en.slashTitle);
    expect(host!.textContent).toContain(en.slashKeys);
    for (const key of ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]) {
      expect(await press(key, true)).toBe(false);
      expect(input.value).toBe("/");
      expect(host!.querySelector('[aria-selected="true"]')?.textContent).toContain("/board");
    }
    await press("ArrowDown");
    await press("Tab");
    expect(ledger).toHaveBeenCalledTimes(1);
    await type("/board");
    const option = host!.querySelector<HTMLButtonElement>('[role="option"]')!;
    option.dispatchEvent(new MouseEvent("mousedown", { button: 2, bubbles: true }));
    expect(board).not.toHaveBeenCalled();
    option.focus();
    await act(async () => option.click()); // native button activation dispatches click
    expect(board).toHaveBeenCalledTimes(1);
    await type("/unknown");
    expect(await press("Escape")).toBe(false);
    expect(input.value).toBe("/unknown");
    await press("Enter");
    expect(send).not.toHaveBeenCalled();
    const forceSendBtn = Array.from(host!.querySelectorAll("button")).find((b) => b.textContent?.includes("仍作为普通消息发送"));
    expect(forceSendBtn).toBeTruthy();
    await act(async () => forceSendBtn!.click());
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_md: "/unknown" }));
    await type("/board");
    await render(false);
    expect(input.disabled).toBe(true);
    expect(host!.querySelector('[role="listbox"]')).toBeNull();
    await press("Enter");
    expect(board).toHaveBeenCalledTimes(1);
  });

  it("displays room-local #1/#2 numbering while preserving global audit ID in tooltip", async () => {
    const messages: Message[] = [
      {
        id: 44,
        work_id: "w1",
        room: "codex",
        sender_id: "human",
        sender_kind: "human",
        intent: "normal",
        content_md: "hello",
        mentions_json: "[]",
        choices_json: null,
        chosen_choice_id: null,
        quoted_msg_id: null,
        run_id: null,
        created_at: 1000,
      },
      {
        id: 45,
        work_id: "w1",
        room: "codex",
        sender_id: "codex",
        sender_kind: "agent",
        intent: "normal",
        content_md: "hi there",
        mentions_json: "[]",
        choices_json: null,
        chosen_choice_id: null,
        quoted_msg_id: null,
        run_id: "r1",
        created_at: 2000,
      },
    ];
    messages.splice(1, 0, { ...messages[0]!, id: 46, sender_id: "system", sender_kind: "system" });
    messages[2] = { ...messages[2]!, id: 57, run_audit: {
      actual_model_id: null, prompt_sha256: null, input_msg_range: "#44..#57",
    } };

    const renderChat = (showAuditBadges: boolean) => act(async () => {
      root!.render(
        <ChatPane showAuditBadges={showAuditBadges}
          workRootPath={null}
          room="codex"
          messages={messages}
          activeRuns={[]}
          failedRuns={[]}
          streamBuffers={new Map()}
          notices={[]}
          agents={[codexAgent]}
          memberAgents={[codexAgent]}
          canQuoteToMain={false}
          healthMap={new Map()}
          selectedQuoteIds={[]}
          onToggleQuoteId={() => {}}
          onClearQuoteIds={() => {}}
          onChoose={async () => {}}
          onStopRun={async () => {}}
          onQuoteToMain={async () => true}
        />,
      );
    });

    await renderChat(true);
    const firstBadge = host!.querySelector(`[title="${zhCN.globalMsgIdTooltipPrefix}44"]`);
    const secondBadge = host!.querySelector(`[title="${zhCN.globalMsgIdTooltipPrefix}57"]`);
    expect(firstBadge?.textContent).toBe("#1");
    expect(secondBadge?.textContent).toBe("#2");
    expect(host!.textContent).toContain("消息 #44..#57");
    await renderChat(false);
    expect(host!.textContent).not.toContain("消息 #44..#57");
    expect(secondBadge?.textContent).toBe("#2");
  });
});

it("completes members before fuzzy project files at the caret and leaves IME and Esc drafts alone", async () => {
  const files = vi.spyOn(api,"listFiles").mockResolvedValue(["apps/web/src/App.tsx"]);
  const send = vi.fn(async () => true);
  await act(async () => root!.render(<Composer workId="w" workRootPath="F:/repo" room="codex"
    agents={[codexAgent]} healthMap={new Map()} sending={false} isReadOnlyMain={false} onSend={send} />));
  const input = host!.querySelector("textarea")!;
  const press = async (key: string, isComposing = false) => {
    const event = new KeyboardEvent("keydown",{ key, isComposing, bubbles:true, cancelable:true });
    await act(async () => { input.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  await act(async () => setTextareaValue(input,"inspect @"));
  expect(files).toHaveBeenCalledWith("w");
  expect([...host!.querySelectorAll('[role="option"]')].map(el => el.textContent)).toEqual(["@codex","@apps/web/src/App.tsx"]);
  expect(await press("Enter", true)).toBe(false);
  await press("Escape");
  expect(input.value).toBe("inspect @");
  expect(host!.querySelector('[role="listbox"]')).toBeNull();
  await act(async () => {
    input.focus();
    setTextareaValue(input,"inspect @wsa later");
  });
  await act(async () => {
    input.setSelectionRange(12,12);
    input.dispatchEvent(new Event("select", {bubbles:true}));
    input.dispatchEvent(new KeyboardEvent("keyup", {bubbles:true}));
  });
  expect(host!.querySelector('[role="option"]')?.textContent).toBe("@apps/web/src/App.tsx");
  await press("Tab");
  expect(input.value).toBe("inspect `@apps/web/src/App.tsx` later");
  expect(send).not.toHaveBeenCalled();
});

it("requires Ctrl+Enter for the alternate send shortcut", async () => {
  const send = vi.fn(async () => true);
  await act(async () => root!.render(<Composer sendShortcut="ctrl_enter" workRootPath={null} room="codex"
    agents={[codexAgent]} healthMap={new Map()} sending={false} isReadOnlyMain={false} onSend={send} />));
  const input = host!.querySelector("textarea")!;
  await act(async () => setTextareaValue(input, "hello"));
  const press = (options: KeyboardEventInit) => act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, ...options}));
  });
  await press({});
  await press({ctrlKey:true, isComposing:true});
  expect(send).not.toHaveBeenCalled();
  expect(host!.querySelector("button[title='" + zhCN.sendCtrlEnter + "']")).toBeTruthy();
  await press({ctrlKey:true});
  expect(send).toHaveBeenCalledTimes(1);
});
