import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isValidLocalCommandForPlatform, isValidNodeEntryForPlatform } from "@myai/shared/contracts";
import { AgentSettings } from "../src/settings.ts";
import { ConfigSchema, loadConfig } from "../src/config.ts";

const example = new URL("../../../config.example.json", import.meta.url);
it("loads the supplied SSH and local executable configuration", async () => {
  const config = await loadConfig(example);
  expect(config.agents.claude!.transport.kind).toBe("ssh");
  expect(config.agents.codex!.command).toMatch(/\.exe$/);
  expect(config.agents.gemini!.command).toMatch(/agy\.exe$/);
});
it.each([
  ["codex", "C:\\bin\\tool.cmd", /\.exe.*"node"/],
  ["codex", "C:\\bin\\TOOL.BAT", /\.exe.*"node"/],
  ["codex", "relative.exe", /绝对路径/],
  ["gemini", { node: "relative.js" }, /绝对路径/],
  ["claude", "claude", /以 \/ 开头/],
  ["claude", "~/bin/claude", /以 \/ 开头/],
] as const)("rejects invalid command for %s (%j)", async (agent, command, hint) => {
  const dir = await mkdtemp(join(tmpdir(), "myai-config-"));
  try {
    const config = JSON.parse(await readFile(example, "utf8"));
    config.agents[agent].command = command;
    const filename = join(dir, "config.json");
    await writeFile(filename, JSON.stringify(config));
    await expect(loadConfig(filename)).rejects.toThrow(hint);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("resolves the local scratch directory and accepts any nonempty subset of agents", async () => {
  const sample = JSON.parse(await readFile(example, "utf8"));
  delete sample.scratchDir;
  const one = { ...sample, agents: { codex: sample.agents.codex } };
  expect(ConfigSchema.parse(one).scratchDir).toBe(sample.dataDir + "\\works");
  expect(ConfigSchema.parse({ ...one, scratchDir: "F:/custom" }).scratchDir).toBe("F:/custom");
  expect(() => ConfigSchema.parse({ ...sample, agents: {} })).toThrow(/至少配置/);
});

it("accepts only TLS or loopback HTTP origins without embedded credentials",async () => {
  const config = JSON.parse(await readFile(example,"utf8"));
  const check = (baseUrl:string) => ConfigSchema.safeParse({...config,agents:{
    "kimi-pro":{driver:"openai-api",label:"Kimi",transport:{kind:"api",baseUrl}},
  }}).success;
  for (const url of ["file:///tmp/x","http://example.org","https://user:pass@example.org","invalid"])
    expect(check(url)).toBe(false);
  expect(check("http://127.0.0.1:8000/v1")).toBe(true);
});

it("enforces host-platform local command rules without cross-platform bypasses", async () => {
  expect(isValidLocalCommandForPlatform("C:\\bin\\claude.exe", "win32")).toBe(true);
  expect(isValidLocalCommandForPlatform("/opt/homebrew/bin/claude", "win32")).toBe(false);
  expect(isValidLocalCommandForPlatform("//server/share/tool.exe", "win32")).toBe(false);
  expect(isValidLocalCommandForPlatform("C:\\bin\\tool.cmd", "win32")).toBe(false);

  expect(isValidLocalCommandForPlatform("/opt/homebrew/bin/claude", "darwin")).toBe(true);
  expect(isValidLocalCommandForPlatform("C:\\bin\\claude.exe", "darwin")).toBe(false);
  expect(isValidLocalCommandForPlatform("/opt/homebrew/../bin/claude", "darwin")).toBe(false);
  expect(isValidLocalCommandForPlatform("//unc/share", "darwin")).toBe(false);
  expect(isValidLocalCommandForPlatform("/usr/bin/tool.cmd", "darwin")).toBe(false);
  expect(isValidLocalCommandForPlatform("/usr/bin/a&b", "darwin")).toBe(false);

  expect(isValidNodeEntryForPlatform("/usr/local/lib/codex/index.mjs", "darwin")).toBe(true);
  expect(isValidNodeEntryForPlatform("/usr/local/lib/codex/index.mjs", "win32")).toBe(false);
  expect(isValidNodeEntryForPlatform("C:\\codex\\index.mjs", "win32")).toBe(true);
  expect(isValidNodeEntryForPlatform("C:\\codex\\index.mjs", "darwin")).toBe(false);
});

it("reopens legacy and updated UI language preferences from the configured data directory", async () => {
  const dir = await mkdtemp(join(tmpdir(),"myai-ui-language-"));
  try {
    const config = {...await loadConfig(example),dataDir:dir};
    await writeFile(join(dir,"settings.json"),JSON.stringify({defaultLanguageMode:"en"}));
    const settings = new AgentSettings(config);
    expect(settings.global()).toMatchObject({uiLanguage:"zh-CN",defaultLanguageMode:"en"});
    settings.updateGlobal({uiLanguage:"en"});
    expect(new AgentSettings(config).global().uiLanguage).toBe("en");
  } finally { await rm(dir,{recursive:true,force:true}); }
});
