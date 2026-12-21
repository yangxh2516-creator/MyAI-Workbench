// @vitest-environment jsdom
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatSoulPanel } from "../src/components/ChatSoulPanel.tsx";
import { Composer } from "../src/components/Composer.tsx";
import { ConfirmDialog } from "../src/components/ConfirmDialog.tsx";
import type { Message, Work } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { App } from "../src/App.tsx";
import { api, type AgentInfo } from "../src/lib/api.ts";

vi.mock("../src/lib/api.ts", async (original) => ({
  ...await original<typeof import("../src/lib/api.ts")>(),
  connectSocket: () => () => {},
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

const chatWork: Work = {
  id: "W-SOUL",
  title: "闲聊灵魂测试",
  root_path: null,
  rigor_level: "L1",
  work_mode: "chat",
  language_mode: "auto",
  board_version: 0,
  members: ["codex"],
  created_at: 1,
  updated_at: 1,
};

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try { window.localStorage?.clear?.(); } catch { /* ignore */ }
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.spyOn(window, "confirm").mockReturnValue(true);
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
  vi.spyOn(api, "listWorks").mockResolvedValue([chatWork]);
  vi.spyOn(api, "health").mockResolvedValue({ agents: [] });
  vi.spyOn(api, "listMessages").mockResolvedValue([]);
  vi.spyOn(api, "listBoard").mockResolvedValue([]);
  vi.spyOn(api, "listRuns").mockResolvedValue({ runs: [], total: 0, has_more: false });
  vi.spyOn(api, "usageSummary").mockResolvedValue({ global: [], work: null });
  vi.spyOn(api, "getPersona").mockResolvedValue({ enabled: false, persona: "", chattiness: "balanced" });
  vi.spyOn(api, "listMemories").mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("manages chat persona and memories in SettingsCenter (T15)", async () => {
  const updatePersona = vi.spyOn(api, "updatePersona").mockResolvedValue({
    enabled: true,
    persona: "简洁幽默",
    chattiness: "active",
  });
  const addMemory = vi.spyOn(api, "addMemory").mockResolvedValue({
    id: "m1",
    agent_id: "codex",
    content: "用户偏好简洁回复",
    source_work_id: null,
    created_at: 1,
    updated_at: 1,
  });
  vi.mocked(api.listMemories).mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      id: "m1",
      agent_id: "codex",
      content: "用户偏好简洁回复",
      source_work_id: null,
      created_at: 1,
      updated_at: 1,
    },
  ]);
  const deleteMemory = vi.spyOn(api, "deleteMemory").mockResolvedValue(null);

  await act(async () => root.render(<App />));

  // Open Codex settings
  const codexBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("aside button")).find((b) =>
    b.textContent?.includes("Codex"),
  )!;
  await act(async () => codexBtn.click());

  expect(host.textContent).toContain(zhCN.chatSoulTitle);

  // Toggle soul enabled
  const toggleBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === zhCN.chatSoulDisabled,
  )!;
  await act(async () => toggleBtn.click());
  expect(updatePersona).toHaveBeenCalledWith("codex", { enabled: true });

  // Add a memory
  const memInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.memoryInputPlaceholder}"]`)!;
  await act(async () => setInputValue(memInput, "用户偏好简洁回复"));
  const addButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
    (b) => b.textContent?.trim() === zhCN.addModelBtn,
  );
  await act(async () => addButtons.at(-1)!.click());
  expect(addMemory).toHaveBeenCalledWith("codex", "用户偏好简洁回复");
  expect(host.textContent).toContain("用户偏好简洁回复");

  // Delete that memory
  const delMemBtns = Array.from(host.querySelectorAll<HTMLButtonElement>(`button[title="${zhCN.delete}"]`));
  await act(async () => delMemBtns.at(-1)!.click());
  expect(deleteMemory).toHaveBeenCalledWith("codex", "m1");
});

it("creates and deletes a custom engine via AddEngineForm wizard (T17)", async () => {
  const createdOllama: AgentInfo = {
    agent_id: "ollama",
    is_custom: true,
    label: "Ollama",
    driver: "openai-api",
    enabled: true,
    default_model: "qwen2.5:14b",
    default_effort: null,
    remote_host_hint: "127.0.0.1:11434",
    auth: { kind: "api_key", configured: true, source: "none", masked_hint: null },
    capabilities: {
      authKind: "api_key",
      allowAutoParticipate: true,
      canAccessLocalFiles: false,
      canEnforceReadOnly: true,
      canSelectModelPerTurn: true,
      canResumeSession: false,
      canStopMidTurn: true,
      supportsPerTurnSystemPrompt: true,
      reportsUsageLimitResetAt: false,
      supportedEfforts: [],
    },
  };
  const createAgent = vi.spyOn(api, "createAgent").mockResolvedValue(createdOllama);
  const deleteAgent = vi.spyOn(api, "deleteAgent").mockResolvedValue(null);

  await act(async () => root.render(<App />));

  // Open Settings -> click "+ 添加引擎"
  const settingsBtn = host.querySelector<HTMLButtonElement>(`button[title="${zhCN.globalSettings}"]`)!;
  await act(async () => settingsBtn.click());
  const addEngineNav = Array.from(host.querySelectorAll<HTMLButtonElement>("nav button")).find((b) =>
    b.textContent?.includes(zhCN.addEngineBtn),
  )!;
  await act(async () => addEngineNav.click());

  expect(host.textContent).toContain(zhCN.addEngineTitle);
  const template = Array.from(host.querySelectorAll<HTMLButtonElement>("form button")).find(b => b.textContent === zhCN.enginePresetOllama)!;
  await act(async () => template.click());
  const modelInput = host.querySelector<HTMLInputElement>(`input[placeholder="${zhCN.engineInitialModelPlaceholder}"]`)!;
  await act(async () => setInputValue(modelInput, "qwen2.5:14b"));

  const submitBtn = host.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
  await act(async () => submitBtn.click());

  expect(createAgent).toHaveBeenCalledWith({
    agent_id: "ollama",
    label: "Ollama",
    driver: "openai-api",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5:14b",
  });
  expect(host.textContent).toContain(zhCN.customEngineBadge);
  expect(host.textContent).toContain(zhCN.deleteCustomEngineBtn);

  // Delete custom engine via ConfirmDialog (default focus on Cancel, traps Tab, restores focus on Escape)
  const delBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes(zhCN.deleteCustomEngineBtn),
  )!;
  delBtn.focus();
  await act(async () => delBtn.click());
  const dialog = host.querySelector<HTMLDialogElement>("dialog")!;
  expect(dialog).toBeTruthy();
  const cancelBtn = button(zhCN.cancel, dialog);
  const confirmBtn = button(zhCN.delete, dialog);
  expect(document.activeElement).toBe(cancelBtn);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
  });
  expect(document.activeElement).toBe(confirmBtn);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  });
  expect(document.activeElement).toBe(cancelBtn);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(host.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(delBtn);

  // Confirm delete custom engine
  await act(async () => delBtn.click());
  await act(async () => button(zhCN.delete, host.querySelector("dialog")!).click());
  expect(deleteAgent).toHaveBeenCalledWith("ollama");
  await act(async () => button(zhCN.deleteCustomEngineBtn).click());
  await act(async () => button(zhCN.delete, host.querySelector("dialog")!).click());
  expect(deleteAgent).toHaveBeenCalledWith("codex");
});

it("keeps ConfirmDialog focus on Confirm across parent re-renders with new inline callbacks", async () => {
  const onConfirm = vi.fn();
  await act(async () => {
    root.render(
      <ConfirmDialog open title="Delete" message="Sure?" confirmLabel="Confirm" cancelLabel="Cancel" danger onConfirm={onConfirm} onCancel={() => {}} />,
    );
  });
  const dialog = host.querySelector("dialog")!;
  const confirmBtn = button("Confirm", dialog);
  confirmBtn.focus();
  expect(document.activeElement).toBe(confirmBtn);
  await act(async () => {
    root.render(
      <ConfirmDialog open title="Delete" message="Sure?" confirmLabel="Confirm" cancelLabel="Cancel" danger onConfirm={onConfirm} onCancel={() => {}} />,
    );
  });
  expect(document.activeElement).toBe(confirmBtn);
});

it("does not label a saved default model as stale while model catalog loading failed", async () => {
  vi.spyOn(api, "listModels").mockRejectedValue(new Error("offline"));
  await act(async () => root.render(<App />));
  const codex = Array.from(host.querySelectorAll<HTMLButtonElement>("aside button")).find(b => b.textContent?.includes("Codex"))!;
  await act(async () => codex.click());
  expect(host.textContent).toContain(zhCN.modelsLoadFailed);
  expect(host.textContent).not.toContain(zhCN.staleModelTag);
  expect(host.textContent).not.toContain(zhCN.staleModelHint);
});

it("reorders roundtable reply queue from Composer via Alt+Arrow and blocks sending until reorder saves", async () => {
  let resolveReorder!: () => void;
  const onReorder = vi.fn().mockImplementation(() => new Promise<void>((resolve) => { resolveReorder = resolve; }));
  const onSend = vi.fn().mockResolvedValue(true);
  const geminiAgent: AgentInfo = { ...codexAgent, agent_id: "gemini", label: "Gemini", driver: "gemini" };
  await act(async () => {
    root.render(
      <Composer
        workRootPath={null}
        room="main"
        agents={[codexAgent, geminiAgent]}
        healthMap={new Map()}
        sending={false}
        isReadOnlyMain={false}
        onSend={onSend}
        onReorderMembers={onReorder}
      />,
    );
  });
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(textarea, "@all hello");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const codexChip = host.querySelector<HTMLButtonElement>('button[data-reorder-agent="codex"]')!;
  expect(codexChip.draggable).toBe(true);
  await act(async () => {
    codexChip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
  });
  expect(onReorder).toHaveBeenCalledWith(["gemini", "codex"]);

  // While reorder is still pending, Send button is disabled and Enter does NOT fire onSend
  const sendBtn = button(zhCN.send);
  expect(sendBtn.disabled).toBe(true);
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(onSend).not.toHaveBeenCalled();

  // Once reorder completes, Enter sends normally
  await act(async () => { resolveReorder(); });
  expect(button(zhCN.send).disabled).toBe(false);
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(onSend).toHaveBeenCalledTimes(1);
});

function button(label: string, scope: ParentNode = host) {
  const result = Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(b => b.textContent?.trim() === label);
  if (!result) throw new Error("找不到按钮：" + label);
  return result;
}

async function openCodex() {
  await act(async () => root.render(<App />));
  const codex = Array.from(host.querySelectorAll<HTMLButtonElement>("aside button")).find(b => b.textContent?.includes("Codex"))!;
  await act(async () => codex.click());
}

it("preserves the loaded persona and unsaved draft when memories fail and the switch changes", async () => {
  const stored = {enabled:false, persona:"服务端原文",chattiness:"balanced" as const};
  vi.mocked(api.getPersona).mockResolvedValue(stored);
  vi.mocked(api.listMemories).mockRejectedValue(new Error("offline"));
  const update = vi.spyOn(api,"updatePersona").mockResolvedValue({...stored, enabled:true});
  await openCodex();
  const input = host.querySelector<HTMLTextAreaElement>('textarea[placeholder="'+zhCN.personaPromptPlaceholder+'"]')!;
  expect(input.value).toBe(stored.persona);
  await act(async () => setInputValue(input,"编辑中的人设"));
  await act(async () => button(zhCN.chattinessActive).click());
  await act(async () => button(zhCN.chatSoulDisabled).click());
  expect(input.value).toBe("编辑中的人设");
  await act(async () => button(zhCN.save,input.parentElement!).click());
  expect(update).toHaveBeenLastCalledWith("codex",{persona:"编辑中的人设",chattiness:"active"});
});

it("locks persona writes after a read failure while memories remain available", async () => {
  vi.mocked(api.getPersona).mockRejectedValue(new Error("offline"));
  await openCodex();
  expect(button(zhCN.chatSoulDisabled).disabled).toBe(true);
  const input = host.querySelector<HTMLTextAreaElement>('textarea[placeholder="'+zhCN.personaPromptPlaceholder+'"]')!;
  expect(button(zhCN.save,input.parentElement!).disabled).toBe(true);
  expect(host.querySelector<HTMLInputElement>('input[placeholder="'+zhCN.memoryInputPlaceholder+'"]')!.disabled).toBe(false);
});

it("clears a key on origin changes and keeps it on same-origin path edits", async () => {
  const create = vi.spyOn(api,"createAgent").mockResolvedValue({...codexAgent,agent_id:"deepseek-custom",is_custom:true});
  await act(async () => root.render(<App />));
  await act(async () => host.querySelector<HTMLButtonElement>('button[title="'+zhCN.globalSettings+'"]')!.click());
  await act(async () => button(zhCN.addEngineBtn).click());
  const form = host.querySelector("form")!;
  expect(form.textContent).toContain("Antigravity CLI (agy)");
  expect(form.querySelectorAll("button")).toHaveLength(10); // nine presets and cancel
  await act(async () => button("Kimi",form).click());
  await act(async () => button("返回上一步",form).click());
  await act(async () => button("DeepSeek",form).click());
  const key = form.querySelector<HTMLInputElement>('input[type=password]')!;
  const url = form.querySelector<HTMLInputElement>('input[placeholder="'+zhCN.engineBaseUrlPlaceholder+'"]')!;
  await act(async () => setInputValue(key,"test-only"));
  await act(async () => setInputValue(url,"https://api.deepseek.com/v1"));
  expect(key.value).toBe("test-only");
  await act(async () => setInputValue(url,"https://example.org/v1"));
  expect(key.value).toBe("");
  await act(async () => button(zhCN.addEngineBtn,form).click());
  expect(create).toHaveBeenCalledWith({agent_id:"deepseek-custom",label:"DeepSeek",driver:"openai-api",baseUrl:"https://example.org/v1",defaultModel:"deepseek-flash"});
});

it("creates a work with a local-time title when the title is blank",async () => {
  const create = vi.spyOn(api,"createWork").mockResolvedValue({...chatWork,id:"new-work"});
  await act(async () => root.render(<App />));
  await act(async () => button(zhCN.newWork).click());
  const submit = host.querySelector<HTMLButtonElement>("aside form button[type=submit]")!;
  expect(submit.disabled).toBe(false);
  await act(async () => submit.click());
  expect(create).toHaveBeenCalledWith(expect.objectContaining({title:expect.stringMatching(/^新工作 \d{2}:\d{2}$/)}));
});

it("forks the last non-system message from the palette and keeps the source room", async () => {
  const entry: Message = { id: 75, work_id: chatWork.id, room: "codex", sender_id: "human", sender_kind: "human",
    intent: "normal", content_md: "selected", mentions_json: "[]", choices_json: null, chosen_choice_id: null,
    run_id: null, quoted_msg_id: null, created_at: 1 };
  vi.mocked(api.listMessages).mockImplementation(async (work, room) => work === chatWork.id && room === "codex"
    ? [entry, { ...entry, id: 76, sender_kind: "system", sender_id: "system" }] : []);
  const fork = { ...chatWork, id: "branch", members: ["codex", "claude"], title: "branched" };
  const create = vi.spyOn(api, "forkWork").mockRejectedValueOnce(new Error("fork failed"));
  let resolve!: (value: Work) => void;
  create.mockReturnValueOnce(new Promise<Work>(ok => { resolve = ok; }));
  await act(async () => root.render(<App />));
  const actions = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent === zhCN.forkHere);
  expect(actions).toHaveLength(1);
  await act(async () => actions[0].click());
  expect(host.textContent).toContain("fork failed");
  const input = host.querySelector("main textarea") as HTMLTextAreaElement;
  await act(async () => setInputValue(input, "/fork"));
  const command = host.querySelector<HTMLButtonElement>('button[role="option"]')!;
  expect(command.textContent).toContain("/fork");
  await act(async () => { command.click(); actions[0].click(); });
  expect(create).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenLastCalledWith(chatWork.id, { room: "codex", upto_msg_id: 75 });
  await act(async () => resolve(fork));
  expect(host.querySelector("h1")?.textContent).toBe("branched");
  expect(api.listMessages).toHaveBeenCalledWith("branch", "codex", 0);
});

it("exports the saved persona and all 200 memories, releasing the download URL", async () => {
  vi.mocked(api.getPersona).mockResolvedValue({ enabled: true, persona: "archivist", chattiness: "quiet" });
  const all = Array.from({ length: 200 }, (_, i) => ({ id: String(i), content: "entry-" + i,
    agent_id: "codex", source_work_id: null, created_at: i, updated_at: i }));
  vi.mocked(api.listMemories).mockResolvedValueOnce([]).mockResolvedValueOnce(all);
  const create = vi.fn((_blob: Blob) => "blob:memories");
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function(this: HTMLAnchorElement) {
    expect(this.download).toBe("codex-memories.md");
  });
  await act(async () => root.render(<ChatSoulPanel agentId="codex" />));
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === zhCN.ledgerExportMd)!;
  await act(async () => button.click());
  expect(click).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledWith("blob:memories");
  const reader = new FileReader();
  const contents = new Promise(resolve => { reader.onload = () => resolve(reader.result); });
  reader.readAsText(create.mock.calls[0][0]);
  expect(await contents).toContain("archivist");
  expect(reader.result).toContain("- entry-199");
});
