import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { addPresets, loadConfig } from "../src/config.ts";
import { AgentSettings } from "../src/settings.ts";

const dirs:string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of dirs.splice(0)) rmSync(path,{recursive:true,force:true});
});

async function isolated() {
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  config.dataDir = mkdtempSync(join(tmpdir(),"myai-key-test-"));
  dirs.push(config.dataDir);
  addPresets(config);
  for (const id of ["alpha","beta"]) {
    config.agents[id] = {driver:"openai-api",label:id,enabled:true,transport:{kind:"api",baseUrl:"https://example.invalid/v1"}};
  }
  const file = join(config.dataDir,"secrets.json");
  const read = () => readFileSync(file,"utf8");
  const write = (agents:unknown) => writeFileSync(file,JSON.stringify({agents}));
  return {config, settings:new AgentSettings(config),file,read,write};
}

const origin = "https://example.invalid";
const windows = process.platform === "win32";

it("keeps legacy data unchanged until explicitly saved, then restarts and restores individual entries",async () => {
  const {config,settings,file,read,write} = await isolated();
  const key = randomUUID();
  const other = randomUUID();
  write({alpha:{apiKey:key,baseUrlOrigin:origin},beta:{apiKey:other,baseUrlOrigin:origin}});
  const before = read();
  expect(settings.credential("alpha").storage).toBe("plain");
  expect(settings.apiKey("alpha") === key && before === read()).toBe(true);
  const undo = settings.setSecret("alpha",key);
  const record = JSON.parse(read()).agents.alpha;
  expect(read().includes(other)).toBe(true);
  if (windows) {
    expect(!read().includes(key) && !!record.dpapiV1 && !("apiKey" in record)).toBe(true);
  } else {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(record.apiKey === key).toBe(true);
  }
  const resumed = new AgentSettings(config);
  expect(resumed.credential("alpha").storage).toBe(windows ? "dpapi" : "plain");
  expect(resumed.apiKey("alpha") === key).toBe(true);
  const transport = config.agents.alpha.transport;
  if (transport.kind !== "api") throw new Error("invalid test transport");
  transport.baseUrl = "https://different.invalid";
  expect(resumed.apiKey("alpha") === undefined).toBe(true);
  undo?.();
  expect(before === read()).toBe(true);
  transport.baseUrl = origin;
  expect(settings.credential("alpha").storage).toBe("plain");
  settings.setSecret("alpha");
  expect(settings.apiKey("alpha") === undefined && settings.apiKey("beta") === other).toBe(true);
},20000);

it("isolates unreadable records and avoids using or writing an environment fallback",async () => {
  const {config,settings,read,write} = await isolated();
  const env = randomUUID();
  vi.stubEnv("DEEPSEEK_API_KEY",env);
  config.agents.alpha.transport = {kind:"api",baseUrl:"http://localhost:9966/v1"};
  write({
    deepseek:{dpapiV1:"invalid%",baseUrlOrigin:"https://api.deepseek.com"},
    alpha:{dpapiV1:"",baseUrlOrigin:"http://localhost:9966"},
    beta:{apiKey:randomUUID(),baseUrlOrigin:origin},
  });
  const before = read();
  expect(settings.credential("deepseek")).toEqual({source:"secret",storage:"locked"});
  expect(() => settings.apiKey("alpha")).toThrow("无法解锁");
  expect(settings.credential("beta").storage).toBe("plain");
  const undo = settings.setSecret("deepseek");
  expect(settings.apiKey("deepseek") === env && !read().includes(env)).toBe(true);
  expect(settings.setSecret("deepseek")).toBeUndefined();
  undo?.();
  expect(before === read() && !read().includes(env)).toBe(true);
  expect(() => settings.apiKey("deepseek")).toThrow("无法解锁");
});

it("prevents credential relocation, stale cache and plaintext fallback on protection failure",async () => {
  const {config,settings,read,write} = await isolated();
  const key = randomUUID();
  settings.setSecret("alpha",key);
  const {alpha} = JSON.parse(read()).agents;
  if (windows) {
    const other = "https://different.invalid";
    config.agents.beta.transport = {kind:"api",baseUrl:other};
    write({alpha:{...alpha,baseUrlOrigin:other},beta:{...alpha,baseUrlOrigin:other}});
    config.agents.alpha.transport = {kind:"api",baseUrl:other};
    expect(settings.credential("alpha").storage).toBe("locked");
    config.agents.beta.transport = {kind:"api",baseUrl:origin};
    write({beta:alpha});
    expect(settings.credential("beta").storage).toBe("locked");
    const original = read();
    vi.stubEnv("SystemRoot",join(config.dataDir,"missing-system"));
    expect(() => settings.setSecret("beta",randomUUID())).toThrow("当前 Windows 账户");
    expect(read() === original && !read().includes(key)).toBe(true);
  } else {
    write({alpha:{dpapiV1:"YmxvYg==",baseUrlOrigin:origin}});
    expect(settings.credential("alpha").storage).toBe("locked");
  }
  write({});
  expect(settings.apiKey("alpha") === undefined).toBe(true);
},30000);
