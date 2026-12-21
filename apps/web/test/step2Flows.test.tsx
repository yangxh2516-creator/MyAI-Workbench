// @vitest-environment jsdom
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Work } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { App } from "../src/App.tsx";
import { api, type AgentInfo, type ModelOption } from "../src/lib/api.ts";

vi.mock("../src/lib/api.ts", async (original) => ({
  ...await original<typeof import("../src/lib/api.ts")>(),
  connectSocket: () => () => {},
}));

const codexAgent: AgentInfo = {
  agent_id: "codex",
  label: "Codex",
  driver: "codex",
  enabled: true,
  default_model: "gpt-5.4",
  default_effort: "medium",
  is_custom:false, remote_host_hint: null,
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

const agyAgent: AgentInfo = {
  ...codexAgent,
  agent_id: "gemini",
  label: "Gemini",
  driver: "gemini",
  default_model: "gemini-4-neon-high",
  capabilities: {
    ...codexAgent.capabilities,
    supportedEfforts: [],
    allowAutoParticipate: false,
    canEnforceReadOnly: false,
  },
};

const chatWork: Work = {
  id: "W-CHAT",
  title: "闲聊测试",
  root_path: null,
  rigor_level: "L1",
  work_mode: "chat",
  language_mode: "auto",
  board_version: 0,
  members: ["codex", "gemini"],
  created_at: 1,
  updated_at: 1,
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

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
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(api, "listAgents").mockResolvedValue([codexAgent, agyAgent]);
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
  vi.spyOn(api, "health").mockResolvedValue({
    agents: [
      {
        agent_id: "codex",
        command_available: true,
        ssh_connected: null,
        auth_status: "ok",
        files_reachable: true,
        capabilities: codexAgent.capabilities,
      },
      {
        agent_id: "gemini",
        command_available: true,
        ssh_connected: null,
        auth_status: "expired",
        files_reachable: true,
        capabilities: agyAgent.capabilities,
      },
    ],
  });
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

it("offers Codex login instead of ready and reloads quotas after login", async () => {
  const health = await api.health();
  health.agents[0]!.auth_status = "logged_out";
  vi.mocked(api.health).mockResolvedValueOnce(health);
  const login = vi.spyOn(api, "launchLogin").mockResolvedValue({ opened: true });
  const quotas = vi.spyOn(api, "agentQuotas").mockResolvedValue({ agents: [] });
  await act(async () => root.render(<App />));
  const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>("aside button"));
  expect(buttons().find(b => b.textContent?.includes("Codex"))?.textContent).toContain(zhCN.authLoggedOut);
  await act(async () => buttons().find(b => b.textContent === zhCN.codexLoginHint)!.click());
  expect(login).toHaveBeenCalledWith("codex", "login");
  vi.mocked(api.health).mockResolvedValue({ agents: [{ ...health.agents[0]!, auth_status: "ok" }] });
  await act(async () => buttons().find(b => b.title === zhCN.refresh)!.click());
  expect(host.textContent).not.toContain(zhCN.codexLoginHint);
  expect(quotas).toHaveBeenCalledWith({ force: true, agent_id: "codex" });
});

it("blocks model editing while loading, preserves existing models after load, and clears defaultModel when removing it", async () => {
  const codexModels = deferred<ModelOption[]>();
  vi.spyOn(api, "listModels").mockImplementation((id) =>
    id === "codex" ? codexModels.promise : Promise.resolve([{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }]),
  );
  const updateAgent = vi.spyOn(api, "updateAgent").mockImplementation(async (id, body) => ({
    ...(id === "codex" ? codexAgent : agyAgent),
    ...(body.defaultModel !== undefined ? { default_model: body.defaultModel } : {}),
  }));

  await act(async () => root.render(<App />));

  // Click Codex in sidebar to open SettingsCenter on Codex
  const codexBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("aside button")).find((b) =>
    b.textContent?.includes("Codex"),
  )!;
  await act(async () => codexBtn.click());

  // While codex models are still loading, loading banner is shown and no manual add/remove controls exist
  expect(host.textContent).toContain(zhCN.modelsLoading);
  expect(host.querySelector(`input[placeholder="${zhCN.addModelIdPlaceholder}"]`)).toBeNull();
  expect(host.querySelector(`button[title="${zhCN.removeModel}"]`)).toBeNull();

  // Resolve codex models -> default model selector shows synced model cleanly
  await act(async () => {
    codexModels.resolve([{ id: "gpt-5.4", label: "GPT-5.4" }, { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" }]);
  });
  const modelSelect = Array.from(host.querySelectorAll<HTMLSelectElement>("select")).find((s) =>
    Array.from(s.options).some((o) => o.value === "gpt-5.4"),
  )!;
  expect(Array.from(modelSelect.options).map((o) => o.value)).toEqual(["", "gpt-5.4", "gpt-5.3-codex"]);
  await act(async () => {
    modelSelect.value = "gpt-5.3-codex";
    modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(updateAgent).toHaveBeenCalledWith("codex", { defaultModel: "gpt-5.3-codex" });
});

it("edits per-work model/effort overrides in the solo header without mutating global defaults and hides effort for agy", async () => {
  vi.spyOn(api, "listModels").mockResolvedValue([{ id:"other", label:"Other" }]);
  const pending = deferred<Work>();
  const updateAgent = vi.spyOn(api, "updateAgent");
  const updateWork = vi.spyOn(api, "updateWork").mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("save failed"));
  await act(async () => root.render(<App />));
  const selects = () => [...host.querySelectorAll<HTMLSelectElement>("main select")];
  const model = () => selects().find(s => s.parentElement?.textContent?.includes(zhCN.defaultModelLabel));
  const effort = () => selects().find(s => s.parentElement?.textContent?.includes(zhCN.defaultEffortLabel));
  const enterRoom = async (name: string) => {
    const tab = [...host.querySelectorAll<HTMLButtonElement>("header button")].find(b => b.textContent?.includes(name + " " + zhCN.soloSuffix))!;
    await act(async () => tab.click());
  };
  expect(model()).toBeUndefined();
  await enterRoom("Codex");
  expect(model()?.value).toBe(codexAgent.default_model);
  expect(effort()?.value).toBe("medium");
  const change = async (el: HTMLSelectElement, value: string) => act(async () => {
    el.value = value;
    el.dispatchEvent(new Event("change", {bubbles:true}));
  });
  await change(model()!, "other");
  expect(updateWork).toHaveBeenCalledWith(chatWork.id, { agent_overrides: { codex: { model: "other" } } });
  expect(updateAgent).not.toHaveBeenCalled();
  expect(effort()?.disabled).toBe(true);
  await act(async () => pending.resolve({ ...chatWork, agent_overrides: { codex: { model: "other" } } }));
  expect(model()?.value).toBe("other");
  await change(effort()!, "high");
  expect(updateWork).toHaveBeenLastCalledWith(chatWork.id, { agent_overrides: { codex: { model: "other", effort: "high" } } });
  expect(host.textContent).toContain("save failed");
  expect(effort()?.value).toBe("medium");
  await enterRoom("Gemini");
  expect(model()?.value).toBe(agyAgent.default_model);
  expect(effort()).toBeUndefined();
});

it("inherits global pinned Gemini model effort when work model override is cleared or null", async () => {
  const pinnedGemini: AgentInfo = {
    ...agyAgent,
    default_model: "gemini-4-neon-high",
    default_effort: "medium",
    capabilities: { ...agyAgent.capabilities, supportedEfforts: ["low", "medium", "high"] },
  };
  let currentWork: Work = {
    ...chatWork,
    agent_overrides: { gemini: { model: null, effort: "low" } },
  };
  vi.spyOn(api, "listAgents").mockResolvedValue([codexAgent, pinnedGemini]);
  vi.spyOn(api, "listWorks").mockResolvedValue([currentWork]);
  vi.spyOn(api, "listModels").mockResolvedValue([
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-4-flash", label: "Gemini 4 Flash" },
  ]);
  const updateWork = vi.spyOn(api, "updateWork").mockImplementation(async (_id, patch) => {
    currentWork = { ...currentWork, agent_overrides: patch.agent_overrides };
    return currentWork;
  });

  await act(async () => root.render(<App />));
  const selects = () => [...host.querySelectorAll<HTMLSelectElement>("main select")];
  const model = () => selects().find(s => s.parentElement?.textContent?.includes(zhCN.defaultModelLabel));
  const effort = () => selects().find(s => s.parentElement?.textContent?.includes(zhCN.defaultEffortLabel));
  const tab = [...host.querySelectorAll<HTMLButtonElement>("header button")].find(b => b.textContent?.includes("Gemini " + zhCN.soloSuffix))!;
  await act(async () => tab.click());

  expect(model()?.value).toBe("gemini-4-neon-high");
  expect(effort()?.disabled).toBe(true);
  expect(effort()?.value).toBe("__pinned__");

  await act(async () => {
    model()!.value = "gemini-4-flash";
    model()!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(effort()?.disabled).toBe(false);
  expect(effort()?.value).toBe("low");

  await act(async () => {
    model()!.value = "";
    model()!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(updateWork).toHaveBeenLastCalledWith(chatWork.id, { agent_overrides: { gemini: { effort: "low" } } });
  expect(model()?.value).toBe("gemini-4-neon-high");
  expect(effort()?.disabled).toBe(true);
  expect(effort()?.value).toBe("__pinned__");
});

it("supports resizing sidebar and blackboard within min/max bounds and toggling parallel dispatch", async () => {
  vi.spyOn(api, "listModels").mockResolvedValue([{ id: "base", label: "Base" }]);
  vi.spyOn(api, "updateWork").mockImplementation(async (id, changes) => ({ ...chatWork, ...changes, id } as Work));
  const send = vi.spyOn(api, "sendMessage").mockResolvedValue({ messages: [], runs: [] });
  try {
    window.localStorage?.removeItem?.("myai:sidebarWidth");
    window.localStorage?.removeItem?.("myai:boardWidth");
    window.localStorage?.removeItem?.("myai:dispatchMode");
  } catch { /* ignore */ }
  Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
  await act(async () => root.render(<App />));

  const sidebarHandle = host.querySelector<HTMLDivElement>('[data-resize-handle="sidebar"]')!;
  const sidebarAside = host.querySelector<HTMLElement>("aside")!;
  expect(sidebarAside.style.width).toBe("304px");
  await act(async () => {
    sidebarHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(sidebarAside.style.width).toBe("320px");
  await act(async () => {
    sidebarHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  expect(sidebarAside.style.width).toBe("304px");

  // Default roundtable dispatch is parallel; clicking toggles to serial and back to parallel
  const toggleBtn = host.querySelector<HTMLButtonElement>('[data-dispatch-mode]')!;
  expect(toggleBtn.getAttribute("data-dispatch-mode")).toBe("parallel");
  await act(async () => toggleBtn.click());
  expect(toggleBtn.getAttribute("data-dispatch-mode")).toBe("serial");
  await act(async () => toggleBtn.click());
  expect(toggleBtn.getAttribute("data-dispatch-mode")).toBe("parallel");
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
  await act(async () => setInputValue(textarea, "@all 快点回答"));
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(send).toHaveBeenCalledWith(
    "W-CHAT",
    expect.objectContaining({ mode: "main", dispatch_mode: "parallel", content_md: "@all 快点回答" }),
  );

  // Switch permission policy -> persists across sends without yellow warning banner
  const permBtn = host.querySelector<HTMLButtonElement>("button[data-permission-trigger]")!;
  await act(async () => permBtn.click());
  const wsWriteOpt = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find(
    (b) => b.textContent?.includes("工作区内修改"),
  )!;
  await act(async () => wsWriteOpt.click());
  expect(host.querySelector('[data-write-active="true"]')).not.toBeNull();
  expect(host.textContent).not.toContain(zhCN.writeModeActiveBanner);
  const redTeamBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === zhCN.redTeam,
  )!;
  await act(async () => redTeamBtn.click());
  expect(host.textContent).toContain(zhCN.intentRedTeamHint);
  await act(async () => setInputValue(textarea, "@codex 修改"));
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(send).toHaveBeenLastCalledWith(
    "W-CHAT",
    expect.objectContaining({ access_mode: "write", intent: "red_team" }),
  );
  expect(host.querySelector('[data-write-active="true"]')).not.toBeNull();
});

it("does not advertise a chat broadcast or model for an unknown explicit mention", async () => {
  vi.mocked(api.getSettings).mockResolvedValue({...await api.getSettings(),chatMaxResponders:4});
  vi.spyOn(api, "listModels").mockResolvedValue([{ id: "model", label: "Model" }]);
  await act(async () => root.render(<App />));
  const textarea = host.querySelector<HTMLTextAreaElement>("main textarea")!;
  const modelSelect = () => host.querySelector(`select[title="${zhCN.modelSelectTitle}"]`);
  await act(async () => setInputValue(textarea, "@retired 请看看"));
  expect(modelSelect()).toBeNull();
  expect(host.textContent).not.toContain(zhCN.chatCandidates);
  await act(async () => setInputValue(textarea, "代码里的 `@retired`"));
  expect(modelSelect()).toBeNull();
  expect(host.textContent).toContain(zhCN.chatCandidates);
  expect(host.textContent).toContain("（本轮最多回复 4 人）");
  await act(async () => setInputValue(textarea, "@codex hello"));
  expect(host.textContent).toContain(zhCN.sendingToPrefix + "Codex");
  expect(host.textContent).not.toContain(zhCN.chatCandidates);
});

it("focuses sidebar settings on one engine and reflects its workspace opt-out",async () => {
  const remote:AgentInfo = {...codexAgent,agent_id:"remote",label:"Remote",driver:"openai-api",
    capabilities:{...codexAgent.capabilities,authKind:"api_key"}};
  vi.mocked(api.listAgents).mockResolvedValue([remote,agyAgent]);
  const update = vi.spyOn(api,"updateAgent").mockResolvedValue({...remote,allow_workspace_files:false,capabilities:{...remote.capabilities,canAccessLocalFiles:false}});
  await act(async () => root.render(<App />));
  const sidebar = host.querySelector("aside")!;
  const summary = sidebar.querySelector<HTMLButtonElement>(".rail-summary")!;
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  await act(async () => summary.click());
  expect(summary.getAttribute("aria-expanded")).toBe("true");
  expect(sidebar.textContent).not.toContain(zhCN.nonStrictReadonlyBadge);
  expect(sidebar.textContent).not.toContain(zhCN.chatOnlyBadge);
  const engine = Array.from(sidebar.querySelectorAll("button")).find(b => b.textContent?.includes("Remote"))!;
  await act(async () => engine.click());
  expect(host.querySelector("nav")).toBeNull();
  const toggle = Array.from(host.querySelectorAll("label")).find(el => el.textContent?.includes(zhCN.allowWorkspaceFiles))!.querySelector("input")!;
  expect(toggle.checked).toBe(true);
  await act(async () => toggle.click());
  expect(update).toHaveBeenCalledWith("remote",{allowWorkspaceFiles:false});
  expect(sidebar.textContent).toContain(zhCN.chatOnlyBadge);
  await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === zhCN.openGlobalSettings)!.click());
  expect(host.querySelector("nav")?.textContent).toContain(zhCN.skillsTab);
});

it("searches projects and work names without overwriting folded groups or reordering results", async () => {
  const first = { ...chatWork, root_path:"/lab/AgentLab", title:"桌面界面" };
  vi.mocked(api.listWorks).mockResolvedValue([first, {...first,id:"two",title:"手机协作"},
    {...first, id:"three",root_path:"/lab/DSH",title:"实验报告"}]);
  await act(async () => root.render(<App />));
  const sidebar = host.querySelector("aside")!;
  const names = () => [...sidebar.querySelectorAll(".rail-name")].map(el=>el.textContent);
  const fold = sidebar.querySelector<HTMLButtonElement>('[data-work-group="/lab/AgentLab"] .rail-project button')!;
  const input = sidebar.querySelector<HTMLInputElement>('input[type=search]')!;
  await act(async()=>fold.click());
  expect(names()).toEqual(["实验报告"]);
  await act(async()=>setInputValue(input,"agentlab"));
  expect(names()).toEqual(["桌面界面","手机协作"]);
  expect(sidebar.querySelector("[data-work-item]")?.getAttribute("draggable")).toBe("false");
  await act(async()=>setInputValue(input,"手机"));
  expect(names()).toEqual(["手机协作"]);
  await act(async()=>setInputValue(input,"找不到"));
  expect(sidebar.querySelector('[role=status]')?.textContent).toContain("没有匹配");
  await act(async()=>input.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape",bubbles:true})));
  expect(names()).toEqual(["实验报告"]);
  const toggle = sidebar.querySelector<HTMLButtonElement>('.rail-heading button')!;
  await act(async()=>toggle.click());
  expect(names()).toEqual([]);
  await act(async()=>toggle.click());
  expect(names()).toEqual(["桌面界面","手机协作","实验报告"]);
});
