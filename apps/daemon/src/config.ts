import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { EffortSchema } from "@myai/shared/capabilities";
import { type ApiRequest, ModelSchema, ApiBaseUrlSchema, LocalCommandSchema, AgentIdSchema, DriverKindSchema } from "@myai/shared/contracts";

const nonempty = z.string().trim().min(1);
const windowsPath = nonempty.regex(/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/, "请填写 Windows 绝对路径");
const remotePath = nonempty.startsWith("/", "SSH command 或映射目录必须为以 / 开头的远端绝对路径");
export const PathMappingSchema = z.strictObject({ win: windowsPath, remote: remotePath });
const agentBase = z.strictObject({
  idleTimeoutMs: z.int().nonnegative().max(2147483647).optional(),
  label: nonempty, allowWorkspaceFiles:z.boolean().optional(), allowClientPlugins:z.boolean().optional(), allowAutoParticipate: z.boolean().optional(), driver: DriverKindSchema, enabled: z.boolean().default(true), defaultModel: nonempty.optional(), models: z.array(ModelSchema.extend({ id: nonempty })).optional(), defaultEffort: EffortSchema.optional(),
  pathMap: z.array(PathMappingSchema).optional(),
});
const api = agentBase.extend({
  driver: z.literal("openai-api"), command: z.never().optional(),
  apiKeyEnv: nonempty.regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  transport: z.strictObject({kind: z.literal("api"), baseUrl: ApiBaseUrlSchema}),
});
const local = agentBase.extend({
  transport: z.strictObject({ kind: z.literal("local") }), command: LocalCommandSchema,
});
const ssh = agentBase.extend({
  transport: z.strictObject({ kind: z.literal("ssh"), target: nonempty, remoteScript: nonempty, remoteScratchDir: nonempty }),
  command: remotePath,
});

// Select the schema by transport before validating the command so errors describe
// the selected transport and retain their original field paths.
const agent = z.looseObject({
  transport: z.looseObject({ kind: z.enum(["local", "ssh", "api"]) }),
}).transform((value, ctx) => {
  const schema = value.transport.kind === "local" ? local : value.transport.kind === "ssh" ? ssh : api;
  if (schema !== api && value.driver === "openai-api") {
    ctx.addIssue({ code: "custom", message: "openai-api 需要 api transport" });
    return z.NEVER;
  }
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  for (const { path, message } of result.error.issues) {
    ctx.addIssue({ code: "custom", path, message });
  }
  return z.NEVER;
});

export const ConfigSchema = z.strictObject({
  server: z.strictObject({ host: z.literal("127.0.0.1"), port: z.int().min(1).max(65535) }),
  dataDir: nonempty,
  scratchDir: nonempty.optional(),
  agents: z.record(AgentIdSchema, agent).refine(v => Object.keys(v).length > 0, "至少配置 1 个 agent"),
}).transform(config => ({ ...config, scratchDir: config.scratchDir ?? (process.platform === "win32" ? win32.join(config.dataDir, "works") : join(config.dataDir, "works")) }));
export type Config = z.infer<typeof ConfigSchema> & { configFile?:string };

export type AgentConfig = Config["agents"][string];
export function customConfig(input: ApiRequest<"createAgent">): AgentConfig {
  const fields = {label:input.label,defaultModel:input.defaultModel,enabled:true};
  if (input.driver === "openai-api") {
    return {...fields,driver:input.driver,transport:{kind:"api",baseUrl:input.baseUrl}};
  }
  if ("transport" in input) {
    return {
      ...fields,
      driver: "claude",
      transport: {
        kind: "ssh",
        target: input.sshTarget,
        remoteScript: input.remoteScript,
        remoteScratchDir: input.remoteScratchDir,
      },
      command: input.remoteCommand,
      ...(input.pathMap?.length ? { pathMap: input.pathMap } : {}),
    };
  }
  return {...fields,driver:input.driver,transport:{kind:"local"},command:input.command};
}
export function reservedAgent(config:Config,id:string,driver?:string) {
  if (Object.hasOwn(config.agents,id)) return true;
  if (id === "claude" && driver === "claude") return false;
  return ["claude","codex","gemini","deepseek","kimi"].includes(id);
}
export function keyOptional(agent: AgentConfig) {
  return agent.transport.kind === "api" && ["127.0.0.1","localhost"].includes(new URL(agent.transport.baseUrl).hostname);
}
export function addPresets(config: Config) {
  for (const [id,label,baseUrl,defaultModel,apiKeyEnv] of [
    ["deepseek","DeepSeek","https://api.deepseek.com","deepseek-flash","DEEPSEEK_API_KEY"],
    ["kimi","Kimi","https://api.moonshot.cn/v1","moonshot-v1-auto","MOONSHOT_API_KEY"],
  ]) {
    config.agents[id] ??= api.parse({label,driver:"openai-api",enabled:false,transport:{kind:"api",baseUrl},defaultModel,apiKeyEnv});
  }
}

/** Daemon and standalone Vite resolve relative configuration paths from the workspace root. */
export async function loadRuntimeConfig(configPath = process.env.MYAI_CONFIG, override = process.env.MYAI_DAEMON_URL) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const config = await loadConfig(resolve(root, configPath || "config.json"));
  if (override) {
    const url = new URL(override);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.port === "0") {
      throw new Error("MYAI_DAEMON_URL 必须为本机回环 HTTP 服务地址");
    }
    config.server = { host: "127.0.0.1", port: Number(url.port || 80) };
  }
  return config;
}

export async function loadConfig(path: string | URL = "config.json"): Promise<Config> {
  const json = await readFile(path, "utf8");
  const result = ConfigSchema.safeParse(JSON.parse(json.replace(/^\uFEFF/, "")));
  if (!result.success) throw new Error(String(path) + "\n" + z.prettifyError(result.error));
  const configFile = resolve(path instanceof URL ? fileURLToPath(path) : path);
  const fromConfig = (p:string) => (isAbsolute(p) || win32.isAbsolute(p)) ? p : resolve(dirname(configFile),...p.split(/[\\/]/));
  return {...result.data,configFile,dataDir:fromConfig(result.data.dataDir),scratchDir:fromConfig(result.data.scratchDir)};
}
