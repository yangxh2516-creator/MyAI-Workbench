import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildInitialPackagedConfig, isValidLocalExeCommand } from "../src/config-init.ts";
import { navigation } from "../src/navigation.ts";

let root: string;
let activeApp: EventEmitter & {quit: () => void};
const oldSignals = new Map<NodeJS.Signals, Function[]>();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(),"myai-desktop-"));
  await mkdir(join(root,"apps","daemon","dist"),{recursive:true});
  for (const sig of ["SIGINT","SIGTERM"] as const) oldSignals.set(sig,process.listeners(sig));
  vi.resetModules();
});
afterEach(async () => {
  for (const [sig,old] of oldSignals) {
    for (const listener of process.listeners(sig)) if (!old.includes(listener)) process.removeListener(sig,listener);
  }
  vi.unstubAllGlobals();
  await rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:50});
});

async function boot(origin: string, ownsLock=true) {
  const entry = join(root,"apps","daemon","dist","index.js");
  await writeFile(entry,`
    const fs = require("node:fs");
    fs.writeFileSync("flags.json",JSON.stringify({args:process.execArgv,asNode:process.env.ELECTRON_RUN_AS_NODE}));
    process.once("disconnect",() => { setTimeout(() => fs.writeFileSync("closed","drained"),40); });
    process.on("message",()=>{});
    process.send({type:"starting"});
    setTimeout(() => process.send({type:"listening",token:"a".repeat(64),origin:${JSON.stringify(origin)}}),100);
  `);
  let finished = false;
  const events = new EventEmitter();
  const app = Object.assign(events,{isPackaged:false,requestSingleInstanceLock:()=>ownsLock,getLocale:() => "zh-CN",getAppPath:()=>join(root,"apps","desktop"),
    whenReady:async () => {},quit() {
      let prevented = false;
      events.emit("before-quit",{preventDefault:() => {prevented=true;}});
      if (!prevented) finished=true;
    }});
  activeApp = app;
  const contents = Object.assign(new EventEmitter(),{setWindowOpenHandler:vi.fn(),session:{webRequest:{onBeforeSendHeaders:vi.fn(),onCompleted:vi.fn()}}});
  const load = vi.fn();
  const error = vi.fn();
  const external = vi.fn().mockResolvedValue(undefined);
  const win = {hide:vi.fn(),show:vi.fn(),focus:vi.fn(),isMinimized:() => false,isFocused:() => false};
  let instance:Window;
  let windowOptions: Record<string, unknown> | undefined;
  const tray = Object.assign(new EventEmitter(),{setImage:vi.fn(),setContextMenu:vi.fn(),setToolTip:vi.fn(),destroy:vi.fn()});
  const menus = vi.fn((items: {label:string;click:() => void}[]) => items);
  const socket = {onmessage:undefined as undefined | ((e:{data:string}) => void), close:vi.fn()};
  vi.stubGlobal("WebSocket", class { constructor() { return socket; } });
  class Window extends EventEmitter {
    constructor(options?: Record<string, unknown>) { super(); windowOptions = options; instance=this; Object.assign(this,win); }
    webContents = contents;
    loadURL = load;
  }
  vi.doMock("electron",()=>({app,ipcMain:new EventEmitter(),Tray:class {constructor(){return tray;}}, Menu:{buildFromTemplate:menus},nativeImage:{createFromBitmap:(b:Buffer)=>b},BrowserWindow:Window,shell:{openExternal:external},dialog:{showErrorBox:error}}));
  await import("../src/main.ts");
  return {load,contents,external,error,win,getWindow:() => instance,getWindowOptions:() => windowOptions,tray,menus,socket,finished:()=>finished};
}

it.each(["window-all-closed","before-quit","SIGINT","SIGTERM"])("waits for IPC and drains the child on %s", async path => {
  const origin = "http://127.0.0.1:8134";
  const shell = await boot(origin);
  try {
    expect(shell.load).not.toHaveBeenCalled();
    await vi.waitFor(()=>expect(shell.load).toHaveBeenCalledWith(origin), {timeout:5000});
    const flags = JSON.parse(await readFile(join(root,"flags.json"),"utf8"));
    expect(flags).toEqual({args:["--experimental-sqlite","--conditions=myai-runtime"],asNode:"1"});
    const popup = shell.contents.setWindowOpenHandler.mock.calls[0][0];
    expect(popup({url:"file:///C:/private"})).toEqual({action:"deny"});
    expect(shell.external).not.toHaveBeenCalled();
    expect(popup({url:"https://example.org/"})).toEqual({action:"deny"});
    expect(shell.external).toHaveBeenCalledWith("https://example.org/");
    if (path === "SIGINT" || path === "SIGTERM") {
      const handler = process.listeners(path).find(f => !oldSignals.get(path)!.includes(f))!;
      handler(path);
    } else if (path === "before-quit") activeApp.quit();
    else activeApp.emit(path);
    expect(shell.finished()).toBe(false);
  } finally {
    activeApp.quit();
    await vi.waitFor(()=>expect(shell.finished()).toBe(true), {timeout:4000});
  }
  expect(await readFile(join(root,"closed"),"utf8")).toBe("drained");
});

it("rejects a non-loopback handshake and shuts down before creating a window",async () => {
  const shell = await boot("https://example.org");
  await vi.waitFor(()=>expect(shell.finished()).toBe(true), {timeout:4000});
  expect(shell.load).not.toHaveBeenCalled();
  expect(shell.error).toHaveBeenCalled();
  expect(await readFile(join(root,"closed"),"utf8")).toBe("drained");
});

it("accepts only same-origin HTTP navigation and safe web links", () => {
  const origin = "http://127.0.0.1:8134";
  expect(navigation(origin+"/room",origin)).toBe("local");
  expect(navigation("https://example.org/path",origin)).toBe("external");
  for (const url of ["javascript:alert(1)","data:text/html,test","file:///C:/private","https://a:b@example.org"])
    expect(navigation(url,origin)).toBe("deny");
});

it("hides on close, flags unattended choices and failures, restores focus and drains on tray quit",async () => {
  const shell = await boot("http://127.0.0.1:8134");
  try {
    await vi.waitFor(() => expect(shell.load).toHaveBeenCalled(), {timeout:5000});
    expect(Buffer.isBuffer(shell.getWindowOptions()?.icon)).toBe(true);
    expect((shell.getWindowOptions()?.icon as Buffer).byteLength).toBe(64 * 64 * 4);
    const preventDefault = vi.fn();
    shell.getWindow().emit("close",{preventDefault});
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(shell.win.hide).toHaveBeenCalledOnce();
    const frame = (event:object) => shell.socket.onmessage!({data:JSON.stringify(event)});
    for (const event of [
      {type:"new_message",message:{id:1,choices_json:'[{"id":"yes"}]'}},
      {type:"decision_needed",message_id:2},
      {type:"run_status",run_id:"r",status:"failed"},
      {type:"run_notice",run_id:"r",kind:"usage_limit"},
    ]) {
      frame(event);
      expect(shell.tray.setToolTip.mock.lastCall?.[0]).toContain("待确认");
      shell.tray.emit("click");
      expect(shell.tray.setToolTip).toHaveBeenLastCalledWith("MyAI");
    }
    expect(shell.win.focus).toHaveBeenCalled();
    shell.menus.mock.calls[0][0][1].click();
    await vi.waitFor(() => expect(shell.finished()).toBe(true), {timeout:5000});
    expect(shell.tray.destroy).toHaveBeenCalledOnce();
    expect(shell.socket.close).toHaveBeenCalledOnce();
    expect(await readFile(join(root,"closed"),"utf8")).toBe("drained");
  } finally { activeApp.quit(); }
});

it("wakes the primary window before readiness and again from the tray",async () => {
  const shell = await boot("http://127.0.0.1:8134");
  try {
    activeApp.emit("second-instance");
    await vi.waitFor(()=>expect(shell.load).toHaveBeenCalled(), {timeout:5000});
    expect(shell.win.focus).toHaveBeenCalledOnce();
    activeApp.emit("second-instance");
    expect(shell.win.show).toHaveBeenCalledTimes(2);
  } finally { activeApp.quit(); await vi.waitFor(()=>expect(shell.finished()).toBe(true), {timeout:5000}); }
});
it("quits the second instance before launching a daemon",async () => {
  const shell = await boot("http://127.0.0.1:8134",false);
  try { expect(shell.finished()).toBe(true); expect(shell.load).not.toHaveBeenCalled(); }
  finally { activeApp.quit(); }
});

it("only includes schema-valid .exe binaries in initial packaged config and skips .cmd/.bat shims", async () => {
  const shimDir = join(root, "shims");
  const realDir = join(root, "bin");
  const unsafeDir = join(root, "bad&dir");
  await mkdir(shimDir, { recursive: true });
  await mkdir(realDir, { recursive: true });
  await mkdir(unsafeDir, { recursive: true });
  for (const name of ["codex.cmd", "codex.bat", "codex.com", "agy.cmd"]) {
    await writeFile(join(shimDir, name), "@echo off\r\n");
  }
  await writeFile(join(realDir, "codex.exe"), "MZ");
  await writeFile(join(unsafeDir, "agy.exe"), "MZ");

  expect(isValidLocalExeCommand("C:\\tools\\codex.exe", "win32")).toBe(true);
  expect(isValidLocalExeCommand("C:\\tools\\codex.cmd", "win32")).toBe(false);
  expect(isValidLocalExeCommand("C:\\tools\\codex.bat", "win32")).toBe(false);
  expect(isValidLocalExeCommand("C:\\tools\\codex.com", "win32")).toBe(false);
  expect(isValidLocalExeCommand("C:\\bad&dir\\agy.exe", "win32")).toBe(false);
  expect(isValidLocalExeCommand("/opt/homebrew/bin/codex", "darwin")).toBe(true);
  expect(isValidLocalExeCommand("C:\\tools\\codex.exe", "darwin")).toBe(false);

  const cfg = await buildInitialPackagedConfig(join(root, "profile"), [shimDir, unsafeDir, realDir].join(";"));
  expect(cfg.agents).toHaveProperty("deepseek");
  expect((cfg.agents as Record<string, { defaultModel?: string }>).deepseek?.defaultModel).toBe("deepseek-flash");
  if (process.platform === "win32") {
    expect((cfg.agents as Record<string, { command?: string }>).codex?.command).toBe(join(realDir, "codex.exe"));
    expect((cfg.agents as Record<string, unknown>).gemini).toBeUndefined();
  }
  const onlyShims = await buildInitialPackagedConfig(join(root, "profile"), shimDir);
  expect(Object.keys(onlyShims.agents)).toEqual(["deepseek"]);
});

it("resolves packaged app root and userData config when daemon lives directly under appPath even if app.isPackaged is false", async () => {
  const packagedApp = join(root, "Contents", "Resources", "app");
  const userData = join(root, "user-data");
  await mkdir(join(packagedApp, "apps", "daemon", "dist"), { recursive: true });
  await writeFile(
    join(packagedApp, "apps", "daemon", "dist", "index.js"),
    `
      const fs = require("node:fs");
      fs.writeFileSync("boot-config.txt", process.argv[2] || "");
      process.once("disconnect", () => process.exit(0));
      process.on("message", () => {});
      process.send({ type: "listening", token: "a".repeat(64), origin: "http://127.0.0.1:8139" });
    `,
  );
  let finished = false;
  const events = new EventEmitter();
  const app = Object.assign(events, {
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    getLocale: () => "zh-CN",
    getAppPath: () => packagedApp,
    getPath: (name: string) => (name === "userData" ? userData : root),
    whenReady: async () => {},
    quit() {
      let prevented = false;
      events.emit("before-quit", { preventDefault: () => { prevented = true; } });
      if (!prevented) finished = true;
    },
  });
  activeApp = app;
  const load = vi.fn();
  const contents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    session: { webRequest: { onBeforeSendHeaders: vi.fn(), onCompleted: vi.fn() } },
  });
  const tray = Object.assign(new EventEmitter(), { setImage: vi.fn(), setContextMenu: vi.fn(), setToolTip: vi.fn(), destroy: vi.fn() });
  const socket = { onmessage: undefined as undefined | ((e: { data: string }) => void), close: vi.fn() };
  vi.stubGlobal("WebSocket", class { constructor() { return socket; } });
  class Window extends EventEmitter {
    webContents = contents;
    loadURL = load;
    hide = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    isMinimized = () => false;
    isFocused = () => false;
  }
  vi.doMock("electron", () => ({
    app,ipcMain:new EventEmitter(),
    Tray: class { constructor() { return tray; } },
    Menu: { buildFromTemplate: vi.fn((items) => items) },
    nativeImage: { createFromBitmap: (b: Buffer) => b },
    BrowserWindow: Window,
    shell: { openExternal: vi.fn() },
    dialog: { showErrorBox: vi.fn() },
  }));
  try {
    await import("../src/main.ts");
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith("http://127.0.0.1:8139"), { timeout: 5000 });
    const cfgPath = (await readFile(join(packagedApp, "boot-config.txt"), "utf8")).trim();
    expect(cfgPath).toBe(join(userData, "config.json"));
  } finally {
    activeApp.quit();
    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 5000 });
  }
});

it("confirms before quitting when active write runs are in progress", async () => {
  const root = await mkdtemp(join(tmpdir(), "myai-desktop-quit-confirm-"));
  const packagedApp = join(root, "app");
  const userData = join(root, "user-data");
  await mkdir(join(packagedApp, "apps", "daemon", "dist"), { recursive: true });
  await writeFile(
    join(packagedApp, "apps", "daemon", "dist", "index.js"),
    `
      process.once("disconnect", () => process.exit(0));
      process.on("message", () => {});
      process.send({ type: "listening", token: "b".repeat(64), origin: "http://127.0.0.1:8140" });
    `,
  );
  let finished = false;
  const events = new EventEmitter();
  const app = Object.assign(events, {
    isPackaged: true,
    requestSingleInstanceLock: () => true,
    getLocale: () => "zh-CN",
    getAppPath: () => packagedApp,
    getPath: (name: string) => (name === "userData" ? userData : root),
    whenReady: async () => {},
    quit() {
      let prevented = false;
      events.emit("before-quit", { preventDefault: () => { prevented = true; } });
      if (!prevented) finished = true;
    },
  });
  activeApp = app;
  const load = vi.fn();
  const contents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    session: { webRequest: { onBeforeSendHeaders: vi.fn(), onCompleted: vi.fn() } },
  });
  const tray = Object.assign(new EventEmitter(), { setImage: vi.fn(), setContextMenu: vi.fn(), setToolTip: vi.fn(), destroy: vi.fn() });
  const socket = { onmessage: undefined as undefined | ((e: { data: string }) => void), close: vi.fn() };
  vi.stubGlobal("WebSocket", class { constructor() { return socket; } });
  const fetchSpy = vi.fn(async () => ({
    ok: true,
    json: async () => ({ active_count: 2, write_count: 1 }),
  }));
  vi.stubGlobal("fetch", fetchSpy);
  const showMessageBox = vi.fn()
    .mockResolvedValueOnce({ response: 0 })
    .mockResolvedValueOnce({ response: 1 });
  class Window extends EventEmitter {
    webContents = contents;
    loadURL = load;
    hide = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    isMinimized = () => false;
    isFocused = () => false;
    isDestroyed = () => false;
  }
  vi.doMock("electron", () => ({
    app,ipcMain:new EventEmitter(),
    Tray: class { constructor() { return tray; } },
    Menu: { buildFromTemplate: vi.fn((items) => items) },
    nativeImage: { createFromBitmap: (b: Buffer) => b },
    BrowserWindow: Window,
    shell: { openExternal: vi.fn() },
    dialog: { showErrorBox: vi.fn(), showMessageBox },
  }));
  try {
    await import("../src/main.ts");
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith("http://127.0.0.1:8140"), { timeout: 5000 });

    // First quit attempt: user cancels -> stays running
    app.quit();
    await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1), { timeout: 5000 });
    const opts = showMessageBox.mock.calls[0]![1] as { message: string };
    expect(opts.message).toContain("2 个 AI 任务");
    expect(opts.message).toContain("1 个可写任务");
    expect(finished).toBe(false);

    // Second quit attempt: user confirms -> stops daemon and quits
    app.quit();
    await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2), { timeout: 5000 });
    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 5000 });
  } finally {
    vi.unstubAllGlobals();
    if (!finished) {
      app.quit();
      await vi.waitFor(() => expect(finished).toBe(true), { timeout: 5000 });
    }
  }
});
