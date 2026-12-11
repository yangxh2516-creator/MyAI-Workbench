import { spawn } from "node:child_process";
import { Skills } from "./skills.ts";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { customConfig, reservedAgent, addPresets, loadRuntimeConfig, type Config } from "./config.ts";
import { AgentSettings } from "./settings.ts";
import { reconcileWorkAttachmentsOnStartup } from "./attachments.ts";
import { Store } from "./db/store.ts";
import { providersFromConfig } from "./drivers/index.ts";
import { Runner } from "./orchestrator/runner.ts";
import { createServer } from "./server.ts";

export async function startDaemon(input: Config, ephemeralPortFallback = process.env.MYAI_ELECTRON_IPC === "1") {
  const config = structuredClone(input);
  addPresets(config);
  const settings = new AgentSettings(config);
  await mkdir(config.dataDir, { recursive: true });
  // A separate SQLite file holds an OS-backed lock without blocking writes to the work database.
  // Closing the connection (including a process crash) releases it. The file itself stays in place.
  const lock = new DatabaseSync(join(config.dataDir, "daemon-lock.sqlite"));
  let store: Store | undefined;
  let service: ReturnType<typeof createServer> | undefined;
  const closeResources = async () => {
    try { await service?.close(); }
    finally { try { store?.close(); } finally { lock.close(); } }
  };
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const registry = settings.registry();
    for (const id of registry.hiddenAgents) delete config.agents[id];
    for (const entry of registry.agents) {
      if (reservedAgent(config,entry.agent_id,entry.driver) && !registry.replacedStatic.includes(entry.agent_id)) throw new Error("自定义引擎 ID 与现有配置冲突：" + entry.agent_id);
      config.agents[entry.agent_id] = customConfig(entry);
    }
    settings.applySaved();
    const providers = providersFromConfig(config,settings);
    store = new Store(join(config.dataDir, "myai.sqlite"), Object.keys(input.agents));
    reconcileWorkAttachmentsOnStartup(config.dataDir, new Set(store.listWorks().map((w) => w.id)));
    const skills = new Skills(config.dataDir);
    const runner = new Runner(store, providers, () => settings.global(), id => settings.persona(id), id => skills.prefix(id));
    const drivers = Object.fromEntries(Object.entries(providers).map(([id, provider]) => [id, provider.adapter]));
    const here = dirname(fileURLToPath(import.meta.url));
    service = createServer({ config, store, runner, drivers, staticDir: resolve(here, "../..", "web", "dist") });
    const address = await service.listen(ephemeralPortFallback);
    store.recoverInterruptedRuns();
    let shutdown: Promise<void> | undefined;
    return { address, token:service.token, bootstrapCode:service.bootstrapCode, close: () => shutdown ??= closeResources() };
  } catch (error) {
    await closeResources();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const starting = loadRuntimeConfig(process.argv[2]).then(startDaemon);
  let stopping = false;
  const stop = () => {
    stopping = true;
    void starting.then(daemon => daemon.close()).catch(error => { console.error(error); process.exitCode = 1; });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (process.send) process.once("disconnect", stop);
  const { address, token, bootstrapCode } = await starting;
  if (!stopping) {
    const origin = "http://" + address.address + ":" + address.port;
    const launchUrl = origin+"/#bootstrap="+bootstrapCode;
    if (!process.connected) {
      console.log("MyAI " + launchUrl);
      if (process.env.MYAI_OPEN_BROWSER === "1" && (await fetch(origin)).ok) {
        if (process.platform === "win32") {
          spawn("explorer.exe",[launchUrl],{windowsHide:true,detached:true,stdio:"ignore"}).unref();
        } else if (process.platform === "darwin") {
          spawn("open",[launchUrl],{detached:true,stdio:"ignore"}).unref();
        }
      }
    }
    if (process.connected) process.send?.({ type: "listening", origin, token, bootstrapCode }, error => { if (error) stop(); });
  }
}
