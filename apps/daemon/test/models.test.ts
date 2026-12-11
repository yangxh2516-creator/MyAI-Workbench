import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSettings } from "../src/settings.ts";
import { afterEach,expect,it,vi } from "vitest";
import { ModelCatalog, envCredential } from "../src/models.ts";
import { addPresets,loadConfig } from "../src/config.ts";

afterEach(() => vi.unstubAllGlobals());
it("uses only config for CLI lists and caches authenticated API lists for five minutes", async () => {
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  addPresets(config);
  const catalog = new ModelCatalog();
  const fetcher = vi.fn().mockResolvedValue(Response.json({data:[{id:"online"}]}));
  vi.stubGlobal("fetch",fetcher);
  const {codex,deepseek} = config.agents;
  codex.models = [{id:"local",label:"Local"}];
  expect(await catalog.list("codex",codex)).toEqual(codex.models);
  expect(await catalog.list("deepseek",deepseek)).toContainEqual({id:"deepseek-flash",label:"deepseek-flash"});
  expect(fetcher).not.toHaveBeenCalled();
  for(let i=0;i<2;i++) expect(await catalog.list("deepseek",deepseek,"example")).toEqual([{id:"online",label:"online"}]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][1].redirect).toBe("error");
  fetcher.mockRejectedValue(new Error("offline"));
  expect(await catalog.list("deepseek",deepseek,"rotated")).toHaveLength(2);
});

it("binds preset environment credentials to the official host", async () => {
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  addPresets(config);
  const agent = config.agents.deepseek;
  vi.stubEnv("DEEPSEEK_API_KEY","example");
  try {
    expect(envCredential(agent)).toBe("example");
    if (agent.transport.kind === "api") agent.transport.baseUrl = "https://example.org";
    expect(envCredential(agent)).toBeUndefined();
  } finally {vi.unstubAllEnvs();}
});

it("manually executes models with stripped credentials and persists a deduplicated TSV list",async () => {
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  addPresets(config);
  config.dataDir = await mkdtemp(join(tmpdir(),"myai-sync-"));
  const command = join(config.dataDir,"list.cjs");
  const settings = new AgentSettings(config);
  const catalog = new ModelCatalog();
  const persist = (models:{id:string;label:string}[]) => settings.update({agent_id:"gemini",models});
  try {
    config.agents.gemini.command = {node:command};
    vi.stubEnv("GEMINI_API_KEY","example");
    const fixture = [
      'if (process.argv[2] !== "models" || process.env.GEMINI_API_KEY) process.exit(2);',
      'console.log("header"); console.log("neon\\tNeon High"); console.log("neon\\tDuplicate");',
    ];
    await writeFile(command,fixture.join("\n"));
    expect(await catalog.sync("gemini",config,undefined,persist)).toEqual([{id:"neon",label:"Neon High"}]);
    await writeFile(command,'console.log("invalid")');
    await expect(catalog.sync("gemini",config,undefined,persist)).rejects.toThrow();
    delete config.agents.gemini.models;
    settings.applySaved();
    expect(config.agents.gemini.models).toEqual([{id:"neon",label:"Neon High"}]);
  } finally {vi.unstubAllEnvs();await rm(config.dataDir,{recursive:true,force:true});}
});
it("force-refreshes the API cache without discarding its last good result on failure",async () => {
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  addPresets(config);
  const catalog = new ModelCatalog();
  const fetcher = vi.fn();
  vi.stubGlobal("fetch",fetcher);
  for(const id of ["old","new"]) fetcher.mockResolvedValueOnce(Response.json({data:[{id}]}));
  expect(config.agents["gemini-api"]).toBeUndefined();
  const agent = config.agents["gemini-api"] = {label:"My Gemini",driver:"openai-api",enabled:false,
    transport:{kind:"api",baseUrl:"https://generativelanguage.googleapis.com/v1beta/openai/"}};
  addPresets(config);
  expect(config.agents["gemini-api"]).toBe(agent);
  expect(agent.enabled).toBe(false);
  await catalog.list("gemini-api",agent,"test");
  expect(await catalog.sync("gemini-api",config,"test",vi.fn())).toEqual([{id:"new",label:"new"}]);
  fetcher.mockRejectedValueOnce(new Error("offline"));
  await expect(catalog.sync("gemini-api",config,"test",vi.fn())).rejects.toThrow();
  fetcher.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
  await expect(catalog.sync("gemini-api",config,"test",vi.fn())).rejects.toThrow("鉴权失败（HTTP 401）");
  expect(await catalog.list("gemini-api",agent,"test")).toEqual([{id:"new",label:"new"}]);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("keeps a customized authenticated API list until a successful explicit sync",async()=>{
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  addPresets(config);
  const agent = config.agents.deepseek;
  const catalog = new ModelCatalog();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({data:[{id:"cached"}]}))
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json({data:[{id:"fresh"}]}));
  vi.stubGlobal("fetch",fetcher);
  const persist = (models:{id:string;label:string}[]) => { agent.models = models; };
  await catalog.list("deepseek",agent,"key");
  agent.models = [{id:"custom",label:"My custom model"}];
  expect(await catalog.list("deepseek",agent,"key")).toEqual(agent.models);
  await expect(catalog.sync("deepseek",config,"key",persist)).rejects.toThrow();
  expect(agent.models[0].id).toBe("custom");
  await catalog.sync("deepseek",config,"key",persist);
  expect(await catalog.list("deepseek",agent,"key")).toEqual([{id:"fresh",label:"fresh"}]);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("reads visible Codex models from CODEX_HOME/models_cache.json and drops hidden models on re-sync", async () => {
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  addPresets(config);
  const codexHome = await mkdtemp(join(tmpdir(),"myai-codex-home-"));
  vi.stubEnv("CODEX_HOME", codexHome);
  try {
    await writeFile(join(codexHome, "models_cache.json"), JSON.stringify({
      models: [
        { slug: "model-a", display_name: "Model A", visibility: "list" },
        { slug: "model-b", display_name: "Model B", visibility: "list" },
        { slug: "internal-hidden", display_name: "Hidden", visibility: "hide" },
        { slug: "model-a", display_name: "Duplicate", visibility: "list" },
      ],
    }));
    const catalog = new ModelCatalog();
    delete config.agents.codex.models;
    const first = [
      { id: "model-a", label: "Model A" },
      { id: "model-b", label: "Model B" },
    ];
    expect(await catalog.list("codex", config.agents.codex)).toEqual(first);
    const persist = (models: { id: string; label: string }[]) => { config.agents.codex.models = models; };
    expect(await catalog.sync("codex", config, undefined, persist)).toEqual(first);

    // Hide model-a in official cache; re-sync must NOT keep stale model-a around.
    await writeFile(join(codexHome, "models_cache.json"), JSON.stringify({
      models: [
        { slug: "model-a", display_name: "Model A", visibility: "hide" },
        { slug: "model-b", display_name: "Model B", visibility: "list" },
      ],
    }));
    const second = [{ id: "model-b", label: "Model B" }];
    expect(await catalog.sync("codex", config, undefined, persist)).toEqual(second);
    expect(config.agents.codex.models).toEqual(second);

    // Hide the last remaining visible model; re-sync must persist [] and not fall back to stale model-b.
    await writeFile(join(codexHome, "models_cache.json"), JSON.stringify({
      models: [
        { slug: "model-a", display_name: "Model A", visibility: "hide" },
        { slug: "model-b", display_name: "Model B", visibility: "hide" },
      ],
    }));
    expect(await catalog.sync("codex", config, undefined, persist)).toEqual([]);
    expect(config.agents.codex.models).toEqual([]);

    // Oversized > 4 MiB cache must be rejected cleanly.
    delete config.agents.codex.models;
    await writeFile(join(codexHome, "models_cache.json"), "x".repeat(4 * 1024 * 1024 + 1));
    expect(await catalog.list("codex", config.agents.codex)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await rm(codexHome, { recursive: true, force: true });
  }
});

it("auto-discovers local gemini CLI models on list() with caching", async () => {
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  addPresets(config);
  config.dataDir = await mkdtemp(join(tmpdir(),"myai-gemini-list-"));
  const command = join(config.dataDir,"list.cjs");
  const catalog = new ModelCatalog();
  try {
    config.agents.gemini.command = {node:command};
    delete config.agents.gemini.models;
    await writeFile(command, 'console.log("gemini-4-neon-high\\tGemini 4 Neon (High)");');
    const expected = [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }];
    expect(await catalog.list("gemini", config.agents.gemini)).toEqual(expected);
    // Second call uses in-memory TTL cache even if script output changes.
    await writeFile(command, 'console.log("gemini-4-new\\tGemini 4 New");');
    expect(await catalog.list("gemini", config.agents.gemini)).toEqual(expected);
    // Explicit sync refreshes live list immediately.
    expect(await catalog.sync("gemini", config, undefined, vi.fn())).toEqual([{ id: "gemini-4-new", label: "Gemini 4 New" }]);
  } finally {
    await rm(config.dataDir, { recursive: true, force: true });
  }
});
