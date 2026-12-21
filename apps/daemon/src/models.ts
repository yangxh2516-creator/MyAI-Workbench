import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { codexEnv, codexHome } from "./codex-home.ts";
import { join } from "node:path";
import { z } from "zod";
import { apiKeyEnvs, childEnv, exec, localCommand } from "./drivers/spawn.ts";
import { keyOptional, type Config, type AgentConfig } from "./config.ts";

import { EffortSchema } from "@myai/shared/capabilities";
type Model = NonNullable<AgentConfig["models"]>[number];

function effortMetadata(raw: unknown): Pick<Model, "efforts"> {
  if (!Array.isArray(raw)) return {};
  const advertised = new Set(raw.map(item => {
    if (!item || typeof item !== "object") return item;
    const entry = item as Record<string, unknown>;
    return entry.reasoningEffort ?? entry.effort;
  }));
  return { efforts: [...advertised].filter((e): e is string => EffortSchema.safeParse(e).success) };
}

async function withCliEfforts(agent: AgentConfig, models: Model[], stripEnvNames: readonly string[]): Promise<Model[]> {
  if (agent.transport.kind !== "local" || !agent.command) return models;
  try {
    const { file, args } = localCommand(agent.command, ["--help"]);
    const { stdout, stderr } = await exec(file, args, {
      timeout: 5000, windowsHide: true, env: childEnv(stripEnvNames),
    });
    // Claude wraps comma-separated choices. agy prints pipe-separated choices on stderr.
    const match = /^[ \t]*--effort[ \t]+[^\r\n(]*(?:\r?\n[ \t]+)?\(([^()\r\n]+)\)/m.exec(stdout + "\n" + stderr);
    const choices = match?.[1]?.split(/[,|]/).map(s => s.trim());
    if (choices && choices.length > 1 && choices.every(c => EffortSchema.safeParse(c).success)) {
      const efforts = [...new Set(choices)];
      return models.map(m => ({...m, efforts}));
    }
  } catch { /* Older CLIs may omit choices. */ }
  return models;
}

const MAX_CACHE_BYTES = 4 * 1024 * 1024;

const codexCacheSchema = z.object({
  models: z.array(z.object({
    slug: z.string().trim().min(1),
    display_name: z.string().trim().min(1).optional(),
    visibility: z.string().optional(),
    supported_reasoning_levels: z.unknown().optional(),
  })),
});

async function readBoundedFile(path: string, maxBytes = MAX_CACHE_BYTES): Promise<string | null> {
  let handle;
  try {
    const linkInfo = await lstat(path, { bigint: true });
    if (!linkInfo.isFile() || linkInfo.size > BigInt(maxBytes)) return null;
    const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    handle = await open(path, flags);
    const fdInfo = await handle.stat({ bigint: true });
    if (!fdInfo.isFile() || fdInfo.size > BigInt(maxBytes) || fdInfo.dev !== linkInfo.dev || fdInfo.ino !== linkInfo.ino) {
      return null;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65536);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, maxBytes + 1 - total), null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function queryCodexAppServerModels(agent: AgentConfig, stripEnvNames: readonly string[]): Promise<Model[] | null> {
  if (agent.driver !== "codex" || agent.transport.kind !== "local" || !agent.command) return null;
  const { file, args } = localCommand(agent.command, ["app-server", "--stdio"]);
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: codexEnv(childEnv(stripEnvNames)),
      });
    } catch {
      resolve(null);
      return;
    }
    const finish = (models: Model[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      resolve(models);
    };
    const timer = setTimeout(() => finish(null), 10_000);
    timer.unref?.();
    const send = (msg: Record<string, unknown>) => {
      try { child.stdin?.write(JSON.stringify(msg) + "\n"); } catch { finish(null); }
    };
    child.stdin?.on("error", () => finish(null));
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) { finish(null); return; }
          send({ jsonrpc: "2.0", id: 2, method: "model/list", params: {} });
        } else if (msg.id === 2) {
          const res = msg.result as Record<string, unknown> | undefined;
          const rawList = Array.isArray(res?.data) ? res.data : Array.isArray(res?.models) ? res.models : null;
          if (!rawList) { finish(null); return; }
          const models = new Map<string, Model>();
          for (const entry of rawList) {
            if (!entry || typeof entry !== "object") continue;
            const rec = entry as Record<string, unknown>;
            if (rec.hidden === true) continue;
            if (typeof rec.visibility === "string" && rec.visibility !== "list") continue;
            const slug = typeof rec.slug === "string" && rec.slug.trim()
              ? rec.slug.trim()
              : typeof rec.id === "string" && rec.id.trim()
                ? rec.id.trim()
                : "";
            if (!slug || models.has(slug)) continue;
            const displayName =
              typeof rec.displayName === "string" && rec.displayName.trim()
                ? rec.displayName.trim()
                : typeof rec.display_name === "string" && rec.display_name.trim()
                  ? rec.display_name.trim()
                  : slug;
            models.set(slug, { id: slug, label: displayName, ...effortMetadata(rec.supportedReasoningEfforts ?? rec.supported_reasoning_levels) });
          }
          finish(models.size > 0 ? [...models.values()] : null);
          return;
        }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "myai-sync", version: "0.1.0" }, capabilities: {} } });
  });
}

async function readCodexModelsCache() {
  const raw = await readBoundedFile(join(codexHome(), "models_cache.json"));
  if (raw === null) return null;
  try {
    const parsed = codexCacheSchema.parse(JSON.parse(raw));
    const models = new Map<string, Model>();
    for (const m of parsed.models) {
      if (m.visibility && m.visibility !== "list") continue;
      if (!models.has(m.slug)) models.set(m.slug, { id: m.slug, label: m.display_name || m.slug, ...effortMetadata(m.supported_reasoning_levels) });
    }
    return [...models.values()];
  } catch {
    return null;
  }
}

async function queryGeminiCliModels(agent: AgentConfig, stripEnvNames: readonly string[]) {
  if (agent.driver !== "gemini" || agent.transport.kind !== "local" || !agent.command) return null;
  const { file, args } = localCommand(agent.command, ["models"]);
  let output: string;
  try {
    const result = await exec(file, args, { timeout: 10000, windowsHide: true, env: childEnv(stripEnvNames) });
    output = result.stdout;
  } catch {
    throw new Error("Gemini 模型同步失败，请检查命令与登录状态");
  }
  const models = new Map<string, Model>();
  for (const line of output.split(/\r?\n/)) {
    const fields = line.split("\t").map(field => field.trim());
    if (fields.length !== 2 || !fields[0] || !fields[1] || models.has(fields[0])) continue;
    models.set(fields[0], { id: fields[0], label: fields[1] });
  }
  if (!models.size) throw new Error("Gemini 未返回可识别的模型列表");
  return [...models.values()];
}

export function envCredential(agent: AgentConfig) {
  if (agent.transport.kind !== "api" || !("apiKeyEnv" in agent) || !agent.apiKeyEnv) return undefined;
  const origin = new URL(agent.transport.baseUrl).origin;
  const name = agent.apiKeyEnv.toUpperCase();
  if (name === "GEMINI_API_KEY" && origin === "https://generativelanguage.googleapis.com" ||
      name === "DEEPSEEK_API_KEY" && origin === "https://api.deepseek.com" ||
      ["KIMI_API_KEY","MOONSHOT_API_KEY"].includes(name) && origin === "https://api.moonshot.cn")
    return process.env[agent.apiKeyEnv];
  return undefined;
}
const presets: Record<string,string[]> = {
  claude:["sonnet","opus","haiku","opusplan","sonnet[1m]"], codex:[], gemini:[],
  "gemini-api":["gemini-2.5-flash","gemini-2.5-pro"],
  deepseek:["deepseek-flash","deepseek-v4-pro"], kimi:["kimi-k2-0905-preview","moonshot-v1-auto"],
};
const presetLabels: Record<string, string> = {
  opus: "Opus（最新旗舰）",
  sonnet: "Sonnet（均衡主力）",
  haiku: "Haiku（极速轻量）",
  opusplan: "OpusPlan（Opus 规划 + Sonnet 执行）",
  "sonnet[1m]": "Sonnet [1M]（百万上下文）",
};
const labelForPreset = (modelId: string) => (Object.hasOwn(presetLabels, modelId) ? presetLabels[modelId]! : modelId);
export function fallbackModels(id:string, agent:AgentConfig) {
  const defaults = Object.hasOwn(presets, agent.driver === "openai-api" ? id : agent.driver)
    ? presets[agent.driver === "openai-api" ? id : agent.driver] : [];
  return agent.models ?? [...new Set([...(agent.defaultModel ? [agent.defaultModel] : []), ...defaults])].map(m => ({id:m,label:labelForPreset(m)}));
}
export class ModelCatalog {
  private cache = new Map<string,{signature:string;expires:number;models:Model[]}>();
  async sync(id: string, config: Config, key: string | undefined, persist: (models: Model[]) => void) {
    const agent = config.agents[id];
    if (agent.driver === "gemini" && agent.transport.kind === "local" && agent.command) {
      const strip = apiKeyEnvs(config);
      const result = await withCliEfforts(agent, (await queryGeminiCliModels(agent, strip))!, strip);
      const signature = createHash("sha256").update(JSON.stringify(["gemini", agent.command])).digest("hex");
      this.cache.set(id, { signature, expires: Date.now() + 300000, models: result });
      persist(result);
      return result;
    }
    if (agent.driver === "codex" && agent.transport.kind === "local") {
      const live = await queryCodexAppServerModels(agent, apiKeyEnvs(config));
      if (live !== null) {
        persist(live);
        return live;
      }
      const cached = await readCodexModelsCache();
      if (cached !== null) {
        persist(cached);
        return cached;
      }
    }
    if (agent.transport.kind === "api") {
      const models = await this.list(id,agent,key,true);
      persist(models);
      return models;
    }
    const configured = fallbackModels(id,agent);
    const merged: Model[] = [...configured,...(presets[agent.driver] ?? []).filter(m => !configured.some(c => c.id === m)).map(m => ({id:m,label:labelForPreset(m)}))];
    if (agent.driver === "claude" && agent.transport.kind === "local") {
      const result = await withCliEfforts(agent, merged, apiKeyEnvs(config));
      if (result !== merged) persist(result);
      return result;
    }
    return merged;
  }

  async list(id:string, agent:AgentConfig, key?:string, force = false, stripEnvNames: readonly string[] = []) {
    if (agent.driver === "codex" && agent.transport.kind === "local" &&
        (force || !agent.models || agent.models.some(m => m.efforts === undefined))) {
      const original = agent.models;
      const cached = await readCodexModelsCache();
      if (agent.models !== original) return agent.models ?? [];
      if (cached !== null) {
        if (force) return cached;
        // Upgrade old saved lists in memory without changing user labels or membership.
        const levels = new Map(cached.map(m => [m.id, m.efforts]));
        agent.models = original?.map(m => m.efforts || !levels.has(m.id) ? m : { ...m, efforts: levels.get(m.id) }) ?? cached;
        return agent.models;
      }
    }
    if (!force && agent.models !== undefined) return agent.models;
    if (agent.driver === "gemini" && agent.transport.kind === "local" && agent.command) {
      const signature = createHash("sha256").update(JSON.stringify(["gemini", agent.command])).digest("hex");
      const hit = this.cache.get(id);
      if (!force && hit?.signature === signature && hit.expires > Date.now()) return hit.models;
      try {
        const result = await queryGeminiCliModels(agent, stripEnvNames);
        if (result) {
          this.cache.set(id, { signature, expires: Date.now() + 300000, models: result });
          return result;
        }
      } catch {
        if (force) throw new Error("Gemini 模型同步失败，请检查命令与登录状态");
      }
    }
    const fallback = fallbackModels(id,agent);
    if (force && !key && !keyOptional(agent)) throw new Error("缺少模型同步所需的 API 密钥");
    if (agent.transport.kind !== "api" || (!key && !keyOptional(agent))) return fallback;
    const url = agent.transport.baseUrl.replace(/\/+$/, "") + "/models";
    const signature = createHash("sha256").update(JSON.stringify([url,key])).digest("hex");
    const hit = this.cache.get(id);
    if (!force && hit?.signature === signature && hit.expires > Date.now()) return hit.models;
    try {
      const res = await fetch(url,{headers:key ? {Authorization:"Bearer " + key} : {}, redirect:"error",signal:AbortSignal.timeout(5000)});
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 401 || res.status === 403) {
          throw new Error("API 模型同步失败：鉴权失败（HTTP " + res.status + "），请检查 API 密钥与接口地址");
        }
        throw new Error("API 模型同步失败（HTTP " + res.status + "）");
      }
      const data = z.object({data:z.array(z.object({id:z.string().trim().min(1)})).nonempty()}).parse(await res.json());
      const models = [...new Set(data.data.map(m => m.id))].map(id => ({id,label:id}));
      this.cache.set(id,{signature,expires:Date.now()+300000,models});
      return models;
    } catch (err) {
      if (force) throw err instanceof Error && err.message.startsWith("API 模型同步失败") ? err : new Error("API 模型同步失败");
      return fallback;
    }
  }
}
