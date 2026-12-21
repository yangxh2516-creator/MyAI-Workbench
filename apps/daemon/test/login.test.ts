import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import { expect,it,vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { codexHome } from "../src/codex-home.ts";
import { LoginWindows } from "../src/login.ts";

it.runIf(process.platform === "win32")("keeps a Program Files (x86) executable in one login argument", async () => {
  const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
  const file = String.raw`C:\Program Files (x86)\OpenAI\codex.exe`;
  config.agents.codex.command = file;
  const child = new EventEmitter();
  const launch = vi.fn(() => child);
  const windows = new LoginWindows(config, launch as unknown as typeof spawn);
  const opening = windows.open("codex");
  child.emit("exit", 0);
  await opening;
  expect(launch).toHaveBeenCalledWith("cmd.exe", ["/d", "/s", "/c", "start", "", file, "login"],
    expect.objectContaining({ shell: false, env: expect.objectContaining({ CODEX_HOME: codexHome() }) }));
});

it.runIf(process.platform === "win32")("launches fixed arguments once per agent during cooldown",async () => {
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  const child = new EventEmitter();
  const launch = vi.fn(() => child);
  const windows = new LoginWindows(config,launch as unknown as typeof spawn);
  const opening = windows.open("codex");
  await expect(windows.open("codex")).rejects.toThrow("登录窗口已打开");
  child.emit("exit",0);
  await opening;
  expect(launch).toHaveBeenCalledWith("cmd.exe",["/d","/s","/c","start","",config.agents.codex.command,"login"],
    expect.objectContaining({shell:false}));
  await expect(windows.open("codex")).rejects.toThrow("登录窗口已打开");
});
