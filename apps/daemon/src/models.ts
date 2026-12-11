import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { apiKeyEnvs, childEnv, exec, localCommand } from "./drivers/spawn.ts";
import { keyOptional, type Config, type AgentConfig } from "./config.ts";

const MAX_CACHE_BYTES = 4 * 1024 * 1024;

const codexCacheSchema = z.object({
  models: z.array(z.object({
    slug: z.string().trim().min(1),
    display_name: z.string().trim().min(1).optional(),
    visibility: z.string().optional(),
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

async function readCodexModelsCache(codexHome = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  const raw = await readBoundedFile(join(codexHome, "models_cache.json"));
  if (raw === null) return null;
  try {
    const parsed = codexCacheSchema.parse(JSON.parse(raw));
    const models = new Map<string, { id: string; label: string }>();
    for (const m of parsed.models) {
      if (m.visibility && m.visibility !== "list") continue;
      if (!models.has(m.slug)) models.set(m.slug, { id: m.slug, label: m.display_name || m.slug });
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
  const models = new Map<string, { id: string; label: string }>();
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
  private cache = new Map<string,{signature:string;expires:number;models:{id:string;label:string}[]}>();
  async sync(id: string, config: Config, key: string | undefined, persist: (models: {id:string;label:string}[]) => void) {
    const agent = config.agents[id];
    if (agent.driver === "gemini" && agent.transport.kind === "local" && agent.command) {
      const result = (await queryGeminiCliModels(agent, apiKeyEnvs(config)))!;
      const signature = createHash("sha256").update(JSON.stringify(["gemini", agent.command])).digest("hex");
      this.cache.set(id, { signature, expires: Date.now() + 300000, models: result });
      persist(result);
      return result;
    }
    if (agent.driver === "codex" && agent.transport.kind === "local") {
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
    return [...configured,...(presets[agent.driver] ?? []).filter(m => !configured.some(c => c.id === m)).map(m => ({id:m,label:labelForPreset(m)}))];
  }

  async list(id:string, agent:AgentConfig, key?:string, force = false, stripEnvNames: readonly string[] = []) {
    if (!force && agent.models !== undefined) return agent.models;
    if (agent.driver === "codex" && agent.transport.kind === "local") {
      const cached = await readCodexModelsCache();
      if (cached !== null) return cached;
    }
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
