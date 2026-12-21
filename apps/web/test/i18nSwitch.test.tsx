// @vitest-environment jsdom
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Work } from "@myai/shared/contracts";
import { en } from "@myai/shared/i18n/en";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { AddEngineForm } from "../src/components/AddEngineForm.tsx";
import { ChatSoulPanel } from "../src/components/ChatSoulPanel.tsx";
import { I18nProvider } from "../src/lib/i18n.tsx";
import { formatCostUsd, formatNumber, formatResetAt } from "../src/lib/agentTheme.ts";
import { App } from "../src/App.tsx";
import { api, type AgentInfo, type GlobalSettings } from "../src/lib/api.ts";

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
    canSelectModelPerTurn: true,
    supportedEfforts: ["low", "medium", "high"],
    canResumeSession: true,
    supportsPerTurnSystemPrompt: true,
    canEnforceReadOnly: true,
    canStopMidTurn: true,
    reportsUsageLimitResetAt: false,
  },
};

const work: Work = {
  id: "w1",
  title: "Demo Work",
  root_path: null,
  rigor_level: "L1",
  language_mode: "auto",
  work_mode: "standard",
  members: ["codex"],
  board_version: 1,
  created_at: 1000,
  updated_at: 1000,
};

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setupMocks(initialLang: "zh-CN" | "en" = "zh-CN") {
  let settings: GlobalSettings = {
    ...GlobalSettingsSchema.parse({}),
    defaultRootPath: null,
    defaultRigorLevel: "L1",
    defaultLanguageMode: "auto",
    uiTheme: "light",
    uiLanguage: initialLang,
    maxRelayHops: 3,
    chatMaxResponders: 2,
  };
  vi.spyOn(api, "listAgents").mockResolvedValue([codexAgent]);
  vi.spyOn(api, "getSettings").mockImplementation(async () => ({ ...settings }));
  const updateSpy = vi.spyOn(api, "updateSettings").mockImplementation(async (patch) => {
    settings = { ...settings, ...patch };
    return { ...settings };
  });
  vi.spyOn(api, "usageSummary").mockResolvedValue({ global: [], work: [] });
  vi.spyOn(api, "listModels").mockResolvedValue([]);
  vi.spyOn(api, "listWorks").mockResolvedValue([work]);
  vi.spyOn(api, "health").mockResolvedValue({ agents: [] });
  vi.spyOn(api, "listMessages").mockResolvedValue([]);
  vi.spyOn(api, "listBoard").mockResolvedValue([]);
  vi.spyOn(api, "listBlindGroups").mockResolvedValue([]);
  vi.spyOn(api, "listRuns").mockResolvedValue({ runs: [], total: 0, has_more: false });
  return { updateSpy, initial: settings };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  try { window.localStorage?.clear?.(); } catch { /* ignore */ }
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

describe("T21 UI language switching", () => {
  it("switches UI immediately from zh-CN to en while preserving unsaved form drafts", async () => {
    const { updateSpy } = setupMocks("zh-CN");
    await act(async () => {
      root!.render(<App />);
    });
    await flush();

    expect(document.documentElement.lang).toBe("zh-CN");
    expect(host!.textContent).toContain(zhCN.newWork);
    expect(host!.textContent).toContain(zhCN.ledgerBtn);

    const settingsBtn = host!.querySelector(`button[title="${zhCN.globalSettings}"]`) as HTMLButtonElement;
    expect(settingsBtn).toBeTruthy();
    await act(async () => {
      settingsBtn.click();
    });
    await flush();

    expect(host!.textContent).toContain(zhCN.uiLanguageLabel);

    const rootInput = Array.from(host!.querySelectorAll("input")).find(
      (el) => el.placeholder === zhCN.rootPathPlaceholder,
    ) as HTMLInputElement;
    expect(rootInput).toBeTruthy();
    await act(async () => {
      setInputValue(rootInput, "F:\\DraftRepo");
    });

    await act(async () => namedButton(zhCN.appearance).click());
    const theme = Array.from(host!.querySelectorAll("select")).find(select =>
      Array.from(select.options).some(option => option.text === zhCN.themeDark))!;
    await act(async () => { theme.value = "dark"; theme.dispatchEvent(new Event("change", {bubbles:true})); });
    await act(async () => namedButton(zhCN.settingsNavGeneral).click());
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(updateSpy).toHaveBeenCalledWith({ uiTheme: "dark" });
    expect(rootInput.value).toBe("F:\\DraftRepo");
    const enBtn = Array.from(host!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === zhCN.uiLanguageEn,
    );
    expect(enBtn).toBeTruthy();
    await act(async () => {
      enBtn!.click();
    });
    await flush();

    expect(updateSpy).toHaveBeenCalledWith({ uiLanguage: "en" });
    expect(document.documentElement.lang).toBe("en");
    expect(host!.textContent).toContain(en.newWork);
    expect(host!.textContent).toContain(en.ledgerBtn);
    expect(host!.textContent).toContain(en.uiLanguageLabel);
    const updatedRootInput = Array.from(host!.querySelectorAll("input")).find(
      (el) => el.placeholder === en.rootPathPlaceholder,
    ) as HTMLInputElement;
    expect(updatedRootInput?.value).toBe("F:\\DraftRepo");
  });

  it("initializes directly in English when persisted uiLanguage is en", async () => {
    setupMocks("en");
    await act(async () => {
      root!.render(<App />);
    });
    await flush();

    expect(document.documentElement.lang).toBe("en");
    expect(host!.textContent).toContain(en.newWork);
    expect(host!.textContent).toContain(en.ledgerBtn);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return {promise, resolve, reject};
}

function namedButton(label: string) {
  const found = Array.from(host!.querySelectorAll("button")).find(b => b.textContent?.trim() === label);
  if (!found) throw new Error("Missing button: " + label);
  return found;
}

async function clickTitle(title: string) {
  const button = host!.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
  await act(async () => button.click());
}

async function openGeneral() {
  await act(async () => root!.render(<App />));
  await clickTitle(zhCN.globalSettings);
}

it("edits facts in the closed-by-default general settings section and defaults to trusted only", async () => {
  const {updateSpy} = setupMocks();
  await openGeneral();
  const fold = Array.from(host!.querySelectorAll("details")).find(el => el.querySelector("summary")?.textContent === zhCN.factCards)!;
  expect(fold.open).toBe(false);
  expect(fold.textContent).toContain(zhCN.factRecall);
  await act(async () => { fold.open = true; namedButton(zhCN.factAdd).click(); });
  expect(fold.querySelector("select")!.value).toBe("trusted_only");
  await act(async () => setInputValue(fold.querySelector("input")!, "Node 22"));
  await act(async () => namedButton(zhCN.factSave).click());
  expect(updateSpy).toHaveBeenCalledWith({factCards:[{text:"Node 22",visibility:"trusted_only"}]});
});

it("keeps the saved language when the startup GET arrives after the PUT", async () => {
  const {initial} = setupMocks();
  const read = deferred<GlobalSettings>();
  vi.mocked(api.getSettings).mockReturnValue(read.promise);
  await openGeneral();
  await act(async () => namedButton(en.uiLanguageEn).click());
  expect(document.documentElement.lang).toBe("en");
  await act(async () => read.resolve(initial));
  expect(document.documentElement.lang).toBe("en");
  expect(host!.textContent).toContain(en.settingsNavGeneral);
});

it("keeps settings writes locked across close and reopen until the PUT completes", async () => {
  const {initial, updateSpy} = setupMocks();
  const write = deferred<GlobalSettings>();
  updateSpy.mockReturnValueOnce(write.promise);
  await openGeneral();
  await act(async () => namedButton(en.uiLanguageEn).click());
  await clickTitle(zhCN.close);
  await clickTitle(zhCN.globalSettings);
  expect(namedButton(en.uiLanguageEn).disabled).toBe(true);
  expect(namedButton(zhCN.save).disabled).toBe(true);
  await act(async () => namedButton(en.uiLanguageEn).click());
  expect(updateSpy).toHaveBeenCalledTimes(1);
  await act(async () => write.resolve({...initial,uiLanguage:"en"}));
  expect(namedButton(en.save).disabled).toBe(false);
  expect(document.documentElement.lang).toBe("en");
});

it("reports a failed PUT after close, retains it on reopen, and clears it on retry", async () => {
  const {updateSpy} = setupMocks();
  const write = deferred<GlobalSettings>();
  updateSpy.mockReturnValueOnce(write.promise);
  await openGeneral();
  await act(async () => namedButton(en.uiLanguageEn).click());
  await clickTitle(zhCN.close);
  await act(async () => write.reject(new Error("settings are read-only")));
  expect(host!.querySelector('[role="alert"]')?.textContent).toBe("settings are read-only");
  await clickTitle(zhCN.globalSettings);
  expect(host!.querySelector('[role="alert"]')?.textContent).toBe("settings are read-only");
  expect(document.documentElement.lang).toBe("zh-CN");
  await act(async () => namedButton(en.uiLanguageEn).click());
  expect(document.documentElement.lang).toBe("en");
  expect(host!.textContent).not.toContain("settings are read-only");
});

it("translates the wizard steps and existing persona and memory errors without reloading them", async () => {
  const persona = vi.spyOn(api,"getPersona").mockRejectedValue(new Error("persona offline"));
  const memories = vi.spyOn(api,"listMemories").mockRejectedValue(new Error("memory offline"));
  const view = (lang:"en"|"zh-CN") => <I18nProvider lang={lang}>
    <ChatSoulPanel agentId="codex" />
    <AddEngineForm busy={false} onSubmit={async () => {}} onCancel={() => {}} />
  </I18nProvider>;
  await act(async () => root!.render(view("zh-CN")));
  expect(host!.textContent).toContain(zhCN.engineStepTemplate);
  await act(async () => root!.render(view("en")));
  expect(host!.textContent).toContain(en.engineStepTemplate);
  expect(host!.textContent).toContain(en.personaLoadErrorPrefix + "Error: persona offline");
  expect(host!.textContent).toContain(en.memoryLoadErrorPrefix + "Error: memory offline");
  await act(async () => namedButton(en.enginePresetOllama).click());
  expect(host!.textContent).toContain(en.engineStepConfigure);
  expect(persona).toHaveBeenCalledTimes(1);
  expect(memories).toHaveBeenCalledTimes(1);
});

it.each(["zh-CN","en"] as const)("formats usage in %s independently of the document language", lang => {
  document.documentElement.lang = lang === "en" ? "zh-CN" : "en";
  expect(formatNumber(1234567,lang)).toBe(new Intl.NumberFormat(lang).format(1234567));
  expect(formatCostUsd(1234.5,lang)).toBe(new Intl.NumberFormat(lang,{
    style:"currency",currency:"USD",minimumFractionDigits:4,maximumFractionDigits:4,
  }).format(1234.5));
  const reset = "2026-11-30T16:30:15Z";
  expect(formatResetAt(reset,lang)).toBe(new Date(reset).toLocaleString(lang));
  expect(formatResetAt("after quota renewal",lang)).toBe("after quota renewal");
});

it("tracks the OS theme only while following the system preference", async () => {
  const {initial} = setupMocks();
  vi.mocked(api.getSettings).mockResolvedValue({...initial, uiTheme:"system", uiAccent:"pine", uiFontSize:"lg", uiChatWidth:"wide"});
  const media = Object.assign(new EventTarget(), { matches: true });
  const remove = vi.spyOn(media, "removeEventListener");
  vi.stubGlobal("matchMedia", () => media);
  try {
    await act(async () => root!.render(<App />));
    const data = document.documentElement.dataset;
    expect(data).toMatchObject({theme:"dark", accent:"pine", size:"lg", width:"wide"});
    media.matches = false;
    media.dispatchEvent(new Event("change"));
    expect(data.theme).toBe("light");
    await act(async () => root!.unmount());
    root = null;
    expect(remove).toHaveBeenCalledWith("change", expect.any(Function));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens the quick switcher, filters by subsequence and leaves composing Enter alone", async () => {
  setupMocks();
  await act(async () => root!.render(<App />));
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true})); });
  const dialog = host!.querySelector('[role="dialog"]')!;
  const input = dialog.querySelector("input")!;
  await act(async () => setInputValue(input,"CDX"));
  expect(dialog.querySelectorAll("button")).toHaveLength(1);
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,isComposing:true})); });
  expect(dialog.isConnected).toBe(true);
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})); });
  expect(dialog.isConnected).toBe(false);
});

it("checks the environment for an empty first workspace and remembers entry", async () => {
  const {updateSpy} = setupMocks();
  vi.mocked(api.listWorks).mockResolvedValue([]);
  const scan = vi.spyOn(api,"onboarding").mockResolvedValue({tools:[{id:"git",name:"Git",available:true,path:"C:/Git/git.exe"}]});
  await act(async () => root!.render(<App />));
  expect(host!.textContent).toContain("C:/Git/git.exe");
  await act(async () => namedButton(zhCN.recheck).click());
  expect(scan).toHaveBeenCalledTimes(2);
  await act(async () => namedButton(zhCN.enterWorkspace).click());
  expect(updateSpy).toHaveBeenCalledWith({onboardingCompleted:true});
  expect(host!.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => host!.querySelector<HTMLButtonElement>('button[title="' + zhCN.globalSettings + '"]')!.click());
  await act(async () => namedButton(zhCN.checkEnvironment).click());
  expect(scan).toHaveBeenCalledTimes(3);
});

it("updates a local skill's activation and requires confirmation before deleting", async () => {
  setupMocks();
  const skill = {id:"review",name:"Review",description:"Check changes",content_md:"Check",enabled_global:false,enabled_agents:[]};
  vi.spyOn(api,"listSkills").mockResolvedValue([skill]);
  const enable = vi.spyOn(api,"enableSkill").mockResolvedValue({...skill,enabled_global:true});
  const del = vi.spyOn(api,"deleteSkill").mockResolvedValue(null);
  const confirm = vi.spyOn(window,"confirm").mockReturnValueOnce(false).mockReturnValue(true);
  await act(async () => root!.render(<App />));
  await act(async () => host!.querySelector<HTMLButtonElement>('button[title="' + zhCN.globalSettings + '"]')!.click());
  await act(async () => namedButton(zhCN.skillsTab).click());
  const card = Array.from(host!.querySelectorAll("fieldset")).find(el => el.querySelector("legend")?.textContent?.includes("Review"))!;
  await act(async () => card.querySelector("input")!.click());
  expect(enable).toHaveBeenCalledWith({id:"review",enabled_global:true});
  await act(async () => card.querySelector("button")!.click());
  expect(del).not.toHaveBeenCalled();
  await act(async () => card.querySelector("button")!.click());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(del).toHaveBeenCalledWith("review");
  expect(host!.textContent).toContain(zhCN.noSkills);
});
