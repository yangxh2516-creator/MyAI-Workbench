// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, Run } from "@myai/shared/contracts";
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

describe("Composer clipboard files",()=>{
  async function setup(){
    const send=vi.fn(async()=>true);
    const extract=vi.spyOn(api,"extractDocument").mockImplementation(async(_id,{name})=>
      ({name,kind:"text" as const,text:"hello",chars:5,truncated:false}));
    const upload=vi.spyOn(api,"uploadAttachment").mockImplementation(async(_id,{name,mime})=>
      ({name,mime,id:"image-1",size:5}));
    await act(async()=>root!.render(<Composer workId="w" workRootPath={null} room="main" agents={[codexAgent]}
      healthMap={new Map()} sending={false} isReadOnlyMain={false} onSend={send}/>));
    const input=host!.querySelector("textarea")!;
    const paste=(files:File[],items:File[],text="")=>{
      const event=new Event("paste",{bubbles:true,cancelable:true});
      Object.defineProperty(event,"clipboardData",{value:{files,getData:()=>text,
        items:items.map(file=>({kind:"file",type:file.type,getAsFile:()=>file}))}});
      input.dispatchEvent(event);
      return event.defaultPrevented;
    };
    return {input,send,extract,upload,paste};
  }

  it("pastes Explorer files once, even when items and a path are also provided",async()=>{
    const {input,send,extract,upload,paste}=await setup();
    const files=[new File(["hello"],"说明.md"),new File(["hello"],"测试.pdf",{type:"application/pdf"}),
      new File(["image"],"图.png",{type:"image/png"})];
    await act(async()=>setTextareaValue(input,"保留草稿"));
    await act(async()=>{
      expect(paste(files,files,"C:\\work\\说明.md")).toBe(true);
      await vi.waitFor(()=>expect(upload).toHaveBeenCalledTimes(1));
    });
    expect(extract.mock.calls.map(([work,f])=>[work,f.name])).toEqual([["w","说明.md"],["w","测试.pdf"]]);
    expect(input.value).toBe("保留草稿");
    expect(send).not.toHaveBeenCalled();
  });
  it("imports a single clipboard file without items and leaves copied paths as plain text",async()=>{
    const {extract,upload,paste}=await setup();
    await act(async()=>{
      expect(paste([],[],"C:\\work\\计划.docx")).toBe(false);
      expect(paste([new File(["doc"],"计划.docx")],[])).toBe(true);
      await vi.waitFor(()=>expect(extract).toHaveBeenCalledTimes(1));
    });
    expect(extract.mock.calls[0]![1].name).toBe("计划.docx");
    expect(host!.textContent).toContain("计划.docx");
    expect(upload).not.toHaveBeenCalled();
  });
  it("uses items when files is empty, keeps screenshots and text, and limits each file type separately",async()=>{
    const {extract,upload,paste}=await setup();
    await act(async()=>{
      expect(paste([],[],"plain text")).toBe(false);
      expect(paste([],[],"a".repeat(601))).toBe(true);
    });
    expect(host!.querySelector("[data-pasted-card]")).toBeTruthy();
    await act(async()=>{
      const docs=Array.from({length:4},(_,i)=>new File(["txt"],i+".txt"));
      expect(paste([],[...docs,new File(["png"],"screenshot.png",{type:"image/png"})])).toBe(true);
      await vi.waitFor(()=>expect(upload).toHaveBeenCalledTimes(1));
    });
    expect(extract).toHaveBeenCalledTimes(3);
    expect(host!.textContent).toContain("4 份文档");
  });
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

it("completes current and prior member names without a project, using IDs and preserving the following message", async () => {
  const files = vi.spyOn(api,"listFiles").mockResolvedValue([]);
  const send = vi.fn(async () => true);
  const agents = [
    {...codexAgent, label:"Gemini", mention_aliases:[]},
    {...codexAgent, agent_id:"gemini", label:"哈基咪", mention_aliases:["哈基咪","antigravity","旧昵称"]},
  ];
  await act(async () => root!.render(<Composer workId="w" workRootPath={null} room="main"
    agents={agents} healthMap={new Map()} sending={false} isReadOnlyMain={false} onSend={send} />));
  const input = host!.querySelector("textarea")!;
  for (const query of ["哈基","antig","旧昵称","gemini"]) {
    await act(async () => setTextareaValue(input,"请@"+query));
    const first = host!.querySelector('[role="option"]')! as HTMLButtonElement;
    expect(first.textContent).toContain("@gemini");
    expect(first.textContent).toContain("哈基咪");
    await act(async () => first.click());
    expect(input.value).toBe("请@gemini ");
  }
  await act(async () => { input.focus(); setTextareaValue(input,"请@哈基，复核"); });
  await act(async () => {
    input.setSelectionRange(4,4);
    input.dispatchEvent(new KeyboardEvent("keyup", {bubbles:true}));
  });
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown",{key:"Tab",bubbles:true})); });
  expect(input.value).toBe("请@gemini，复核");
  expect(files).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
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

it.each(["main", "codex"])("steers a single live %s target and keeps Alt+Enter for the queue", async room => {
  const send = vi.fn(async () => true);
  const steer = vi.fn(async () => true).mockResolvedValueOnce(false);
  const queue = vi.fn();
  const run = { id: "live", room, agent_id: "codex", status: "running", steerable: true, access_mode: "read" } as Run;
  const render = async (roomRuns: Run[]) => act(async () => root!.render(<Composer workRootPath={null} room={room}
    agents={[codexAgent]} healthMap={new Map()} sending={false} isReadOnlyMain={false} onSend={send}
    hasActiveRuns roomRuns={roomRuns} onSteer={steer} onQueueMessage={queue} />));
  await render([run]);
  const input = host!.querySelector("textarea")!;
  const type = (value: string) => act(async () => setTextareaValue(input, value));
  const enter = (altKey = false) => act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, altKey }));
  });
  await type("keep this");
  expect(host!.textContent).toContain(zhCN.steerNow);
  await enter();
  expect(input.value).toBe("keep this");
  await enter();
  expect(steer).toHaveBeenCalledWith("live", "keep this", expect.any(String));
  expect(steer.mock.calls[0]).toEqual(steer.mock.calls[1]);
  expect(input.value).toBe("");
  await type("later");
  await enter(true);
  expect(queue).toHaveBeenCalledTimes(1);
  if (room === "main") {
    await render([run, { ...run, id: "other", agent_id: "claude" }]);
    await type("ambiguous");
    expect(host!.textContent).toContain(zhCN.steerChoose);
    expect(host!.querySelector("button[title='" + zhCN.sendEnter + "']")?.textContent).toContain(zhCN.queueSendBtn);
    await type("@all broadcast");
    expect(host!.textContent).not.toContain(zhCN.steerNow);
    await type("@codex keep this");
    expect(host!.textContent).toContain(zhCN.steerNow);
  }
  await render([{ ...run, steerable: undefined }]);
  await type("ordinary queue");
  await enter();
  expect(queue).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
  expect(steer).toHaveBeenCalledTimes(2);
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
