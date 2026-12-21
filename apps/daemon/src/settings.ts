import { codexHome } from "./codex-home.ts";
import { readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { mentionAlias } from "@myai/shared/mentions";
import { CodexAuthConfigSchema, CustomAgentSchema, AgentPersonaSchema, AgentIdSchema, AgentSettingsPatchSchema, GlobalSettingsSchema, type ApiRequest, type CodexAuthConfig } from "@myai/shared/contracts";
import type { AgentConfig, Config } from "./config.ts";
import { envCredential } from "./models.ts";
import { protectKey, unprotectKey } from "./secretProtection.ts";

type Credential = { source:"env"|"none"|"secret"|"cli"; key?:string; storage?:"plain"|"dpapi"|"locked" };
const storedKey = z.union([
  z.strictObject({ apiKey:z.string().min(1), baseUrlOrigin:z.string() }),
  z.strictObject({ dpapiV1:z.string(), baseUrlOrigin:z.string() }),
]);
const secrets = z.strictObject({agents:z.record(AgentIdSchema,storedKey)});
const trustRecords = z.strictObject({agents:z.record(AgentIdSchema,z.string())});

export function endpointIdentity(agent: AgentConfig) {
  const t = agent.transport;
  const command = typeof agent.command === "string" ? [agent.command] : agent.command ? [process.execPath,agent.command.node] : [];
  let address: string[] = [];
  if (t.kind === "api") address = [new URL(t.baseUrl).href.replace(/\/+$/, "")];
  if (t.kind === "ssh") address = [t.target,t.remoteScript];
  if (t.kind === "local") {
    const names = agent.driver === "claude" ? ["ANTHROPIC_BASE_URL","ANTHROPIC_VERTEX_BASE_URL","ANTHROPIC_BEDROCK_BASE_URL","CLAUDE_CODE_USE_BEDROCK","CLAUDE_CODE_USE_VERTEX","CLAUDE_CODE_USE_FOUNDRY","ANTHROPIC_FOUNDRY_BASE_URL"]
      : agent.driver === "codex" ? ["OPENAI_BASE_URL","OPENAI_API_BASE"]
      : ["GOOGLE_GEMINI_BASE_URL","GOOGLE_VERTEX_BASE_URL","GOOGLE_GENAI_USE_VERTEXAI","CLOUD_ML_API_ENDPOINT"];
    address = names.flatMap(name => process.env[name] ? [name + "=" + process.env[name]] : []);
  }
  if (t.kind === "local" && agent.driver === "codex") address.push("CODEX_HOME=" + codexHome());
  const fingerprint = createHash("sha256").update(JSON.stringify([agent.driver,t.kind,address,command])).digest("hex");
  // CLI environment URLs can include credentials. Keep them in the digest, never echo them to the web client.
  const display = t.kind === "local" ? address.map(entry => {
    const value = entry.slice(entry.indexOf("=") + 1);
    if (!URL.canParse(value) || !/^https?:/i.test(value)) return entry.split("=")[0];
    const url = new URL(value);
    return url.origin + url.pathname;
  }) : address;
  return { fingerprint, label:[agent.driver,t.kind,...display,...command].join(" · ") };
}
const personas = z.strictObject({agents:z.record(AgentIdSchema,AgentPersonaSchema)});
// Keep the existing strict agent-settings file readable on rollback.
const mentionHistory = z.strictObject({ agents: z.record(AgentIdSchema, z.array(z.string()).max(3)) });
const overrides = z.strictObject({agents:z.record(AgentIdSchema,AgentSettingsPatchSchema)});

const customList = z.array(CustomAgentSchema);
const registrySchema = z.union([
  customList.transform(agents => ({ agents, hiddenAgents: [] as string[], replacedStatic: [] as string[] })),
  z.strictObject({ agents: customList, hiddenAgents: z.array(AgentIdSchema), replacedStatic: z.array(AgentIdSchema) }),
]);

function load<T>(path:string, schema:z.ZodType<T>, initial: unknown = {agents:{}}):T {
  let raw: string;
  try { raw = readFileSync(path,"utf8"); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return schema.parse(initial);
    throw new Error("无法读取引擎设置"); }
  try { return schema.parse(JSON.parse(raw)); } catch { throw new Error("引擎设置文件格式无效"); }
}

// Synchronous read/modify/rename runs under the daemon's exclusive dataDir lock.
function save(path:string, data:unknown) {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp,JSON.stringify(data),{mode:0o600,flag:"wx"});
    renameSync(temp,path);
  } finally { try { unlinkSync(temp); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; } }
}
export class AgentSettings {
  constructor(private readonly config:Config) {}
  private path(name:string) { return join(this.config.dataDir,name); }
  private origin(agent:AgentConfig) {
    if (agent.transport.kind === "api") return new URL(agent.transport.baseUrl).origin;
    if (agent.transport.kind === "local" && agent.driver === "codex") {
      const base = process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE;
      if (base && URL.canParse(base) && /^https?:/i.test(base)) return "codex-api://" + new URL(base).host;
      return "codex-api://api.openai.com";
    }
    throw new Error("仅 API 引擎或本地 Codex 引擎支持保存密钥");
  }
  // Health polling must not start PowerShell for every refresh. Invalidate on replacement or removal.
  private readonly unlocked = new Map<string,{origin:string; cipher:string; key?:string}>();
  private readStoredSecret(id:string, agent:AgentConfig):Credential {
    const entries = load(this.path("secrets.json"),secrets).agents;
    const stored = Object.hasOwn(entries,id) ? entries[id] : undefined;
    const origin = this.origin(agent);
    const hit = this.unlocked.get(id);
    if (hit && stored && "dpapiV1" in stored && hit.origin === origin && stored.baseUrlOrigin === origin && hit.cipher === stored.dpapiV1) {
      return hit.key ? {source:"secret",key:hit.key,storage:"dpapi"} : {source:"secret",storage:"locked"};
    }
    this.unlocked.delete(id);
    if (stored) {
      if (stored.baseUrlOrigin !== origin) return {source:"none"};
      if ("apiKey" in stored) return {key:stored.apiKey,source:"secret",storage:"plain"};
      const cipher = stored.dpapiV1;
      try {
        const key = unprotectKey(id,origin,cipher);
        this.unlocked.set(id,{origin,cipher,key});
        return {key,source:"secret",storage:"dpapi"};
      } catch {
        this.unlocked.set(id,{origin,cipher});
        return {source:"secret",storage:"locked"};
      }
    }
    if (agent.transport.kind === "api") {
      const key = envCredential(agent);
      return {key, source:key ? "env" as const : "none" as const};
    }
    return {source:"none" as const};
  }
  credential(id:string):Credential {
    const agent = this.config.agents[id];
    if (agent.transport.kind !== "api") return {source:"cli" as const};
    return this.readStoredSecret(id, agent);
  }
  codexApiCredential(id:string):Credential {
    const agent = this.config.agents[id];
    if (!agent || agent.transport.kind !== "local" || agent.driver !== "codex") return {source:"none"};
    return this.readStoredSecret(id, agent);
  }
  codexApiKey(id:string) {
    const cred = this.codexApiCredential(id);
    if (cred.storage === "locked") throw new Error("无法解锁 Codex API 密钥，请使用原 Windows 账户重启或重新保存密钥。");
    return cred.key;
  }
  codexAuth(id:string):CodexAuthConfig {
    const agent = this.config.agents[id];
    if (!agent || agent.transport.kind !== "local" || agent.driver !== "codex") {
      return CodexAuthConfigSchema.parse({});
    }
    const entries = load(this.path("agent-settings.json"), overrides).agents;
    const saved = Object.hasOwn(entries, id) ? entries[id]?.codexAuth : undefined;
    return CodexAuthConfigSchema.parse(saved ?? {});
  }
  apiKey(id:string) {
    const cred = this.credential(id);
    if (cred.storage === "locked") throw new Error("无法解锁密钥，请使用原 Windows 账户重启或重新保存密钥。");
    return cred.key;
  }
  setSecret(id:string,key?:string) {
    const origin = this.origin(this.config.agents[id]);
    const path = this.path("secrets.json");
    const previous = load(path,secrets);
    if (!key && !Object.hasOwn(previous.agents,id)) return;
    const agents = {...previous.agents};
    if (!key) delete agents[id];
    else if (process.platform === "win32") agents[id] = {dpapiV1:protectKey(id,origin,key),baseUrlOrigin:origin};
    else agents[id] = {apiKey:key,baseUrlOrigin:origin};
    save(path,{agents});
    this.unlocked.delete(id);
    const saved = agents[id];
    if (saved && "dpapiV1" in saved) this.unlocked.set(id,{origin,cipher:saved.dpapiV1,key});
    // Used only inside the same synchronous registry transaction. Never persist an env fallback.
    return () => {
      save(path,previous);
      this.unlocked.delete(id);
    };
  }
  persona(id:string) {
    const entries = load(this.path("agent-personas.json"),personas).agents;
    return AgentPersonaSchema.parse(Object.hasOwn(entries,id) ? entries[id] : {});
  }
  updatePersona({agent_id,...patch}:ApiRequest<"updatePersona">) {
    const path = this.path("agent-personas.json");
    const data = load(path,personas);
    const result = AgentPersonaSchema.parse({...data.agents[agent_id],...patch});
    data.agents[agent_id] = result;
    save(path,data);
    return result;
  }
  registry() {
    return load(this.path("custom-agents.json"), registrySchema, []);
  }
  saveRegistry(registry: z.output<typeof registrySchema>) {
    save(this.path("custom-agents.json"), registry);
  }
  trust(id: string) {
    const identity = endpointIdentity(this.config.agents[id]);
    const path = this.path("agent-trust.json");
    const data = load(path,trustRecords);
    const saved = data.agents[id];
    if (saved && saved !== identity.fingerprint) {
      delete data.agents[id];
      save(path,data);
    }
    return {...identity, trusted: saved === identity.fingerprint};
  }
  private setTrust(id: string, fingerprint: string | null) {
    const path = this.path("agent-trust.json");
    const data = load(path,trustRecords);
    if (fingerprint === null) {
      if (!Object.hasOwn(data.agents,id)) return;
      delete data.agents[id];
    } else {
      if (endpointIdentity(this.config.agents[id]).fingerprint !== fingerprint)
        throw new Error("引擎端点已变化，请刷新后重新确认");
      data.agents[id] = fingerprint;
    }
    save(path,data);
  }
  private histories?: z.infer<typeof mentionHistory>;
  private history() {
    return this.histories ??= load(this.path("mention-history.json"), mentionHistory);
  }
  previousNames(id: string): readonly string[] {
    const { agents } = this.history();
    return Object.hasOwn(agents, id) ? agents[id] : [];
  }
  private saveNames(id: string, names: string[]) {
    const agents = { ...this.history().agents };
    if (names.length) agents[id] = names;
    else delete agents[id];
    save(this.path("mention-history.json"), { agents });
    this.histories = { agents };
  }
  clearOverrides(id:string) {
    if (this.previousNames(id).length) this.saveNames(id, []);
    this.setTrust(id,null);
    const path = this.path("agent-settings.json");
    const data = load(path,overrides);
    if (Object.hasOwn(data.agents,id)) { delete data.agents[id]; save(path,data); }
    const personaPath = this.path("agent-personas.json");
    const profiles = load(personaPath,personas);
    if (Object.hasOwn(profiles.agents,id)) { delete profiles.agents[id]; save(personaPath,profiles); }
  }
  global() {
    return load(this.path("settings.json"), GlobalSettingsSchema, {});
  }
  updateGlobal(patch: ApiRequest<"updateSettings">) {
    const result = GlobalSettingsSchema.parse({...this.global(), ...patch});
    save(this.path("settings.json"), result);
    return result;
  }
  applySaved() {
    for (const id of Object.keys(this.config.agents)) this.trust(id);
    for (const [id,patch] of Object.entries(load(this.path("agent-settings.json"),overrides).agents)) {
      if (Object.hasOwn(this.config.agents,id)) this.apply(id,patch);
    }
  }
  update({agent_id,trustFingerprint,resumeCodexApi:_resume,...patch}:ApiRequest<"updateAgent">) {
    if (trustFingerprint !== undefined) this.setTrust(agent_id,trustFingerprint);
    if (!Object.keys(patch).length) return;
    const path = this.path("agent-settings.json");
    const data = load(path,overrides);
    if (patch.label !== undefined) {
      const old = mentionAlias(this.config.agents[agent_id].label);
      const next = mentionAlias(patch.label);
      const previous = this.previousNames(agent_id);
      if (old !== next && (old || previous.length)) {
        const names = [...new Set([...(old ? [old] : []), ...previous])]
          .filter(name => name !== agent_id && name !== next).slice(0, 3);
        if (names.length || previous.length) this.saveNames(agent_id, names);
      }
    }
    const mergedCodexAuth = patch.codexAuth
      ? CodexAuthConfigSchema.parse({ ...data.agents[agent_id]?.codexAuth, ...patch.codexAuth })
      : data.agents[agent_id]?.codexAuth;
    data.agents[agent_id] = {
      ...data.agents[agent_id],
      ...patch,
      ...(mergedCodexAuth !== undefined ? { codexAuth: mergedCodexAuth } : {}),
    };
    save(path,data);
    this.apply(agent_id,patch);
    if (patch.command !== undefined) this.trust(agent_id);
  }
  private apply(id:string, patch:Omit<ApiRequest<"updateAgent">,"agent_id">) {
    const agent = this.config.agents[id];
    if (patch.label !== undefined) agent.label = patch.label;
    if (patch.command !== undefined && agent.transport.kind === "local") agent.command = patch.command;
    if (patch.allowWorkspaceFiles !== undefined) agent.allowWorkspaceFiles = patch.allowWorkspaceFiles;
    if (patch.allowClientPlugins !== undefined) agent.allowClientPlugins = patch.allowClientPlugins;
    if (patch.allowAutoParticipate !== undefined) agent.allowAutoParticipate = patch.allowAutoParticipate;
    if (patch.models !== undefined) agent.models = patch.models;
    if (patch.defaultEffort !== undefined) agent.defaultEffort = patch.defaultEffort ?? undefined;
    if (patch.enabled !== undefined) agent.enabled = patch.enabled;
    if (patch.defaultModel !== undefined) agent.defaultModel = patch.defaultModel ?? undefined;
  }
}
