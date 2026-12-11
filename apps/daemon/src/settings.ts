import { readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { CustomAgentSchema, AgentPersonaSchema, AgentIdSchema, AgentSettingsPatchSchema, GlobalSettingsSchema, type ApiRequest } from "@myai/shared/contracts";
import type { AgentConfig, Config } from "./config.ts";
import { envCredential } from "./models.ts";

const secrets = z.strictObject({agents:z.record(AgentIdSchema,z.strictObject({apiKey:z.string().min(1),baseUrlOrigin:z.string()}))});
const trustRecords = z.strictObject({agents:z.record(AgentIdSchema,z.string())});

export function endpointIdentity(agent: AgentConfig) {
  const t = agent.transport;
  const command = typeof agent.command === "string" ? [agent.command] : agent.command ? [process.execPath,agent.command.node] : [];
  let address: string[] = [];
  if (t.kind === "api") address = [new URL(t.baseUrl).href.replace(/\/+$/, "")];
  if (t.kind === "ssh") address = [t.target,t.remoteScript];
  if (t.kind === "local") {
    const names = agent.driver === "claude" ? ["ANTHROPIC_BASE_URL","ANTHROPIC_VERTEX_BASE_URL","ANTHROPIC_BEDROCK_BASE_URL","CLAUDE_CODE_USE_BEDROCK","CLAUDE_CODE_USE_VERTEX","CLAUDE_CODE_USE_FOUNDRY","ANTHROPIC_FOUNDRY_BASE_URL"]
      : agent.driver === "codex" ? ["OPENAI_BASE_URL","OPENAI_API_BASE","CODEX_HOME"]
      : ["GOOGLE_GEMINI_BASE_URL","GOOGLE_VERTEX_BASE_URL","GOOGLE_GENAI_USE_VERTEXAI","CLOUD_ML_API_ENDPOINT"];
    address = names.flatMap(name => process.env[name] ? [name + "=" + process.env[name]] : []);
  }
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
    if (agent.transport.kind !== "api") throw new Error("仅 API 引擎使用密钥");
    return new URL(agent.transport.baseUrl).origin;
  }
  credential(id:string) {
    const agent = this.config.agents[id];
    if (agent.transport.kind !== "api") return {source:"cli" as const};
    const entries = load(this.path("secrets.json"),secrets).agents;
    const stored = Object.hasOwn(entries,id) ? entries[id] : undefined;
    if (stored) return stored.baseUrlOrigin === this.origin(agent) ? {key:stored.apiKey,source:"secret" as const} : {source:"none" as const};
    const key = envCredential(agent);
    return {key, source:key ? "env" as const : "none" as const};
  }
  setSecret(id:string,key?:string) {
    const origin = this.origin(this.config.agents[id]);
    const path = this.path("secrets.json");
    const data = load(path,secrets);
    if (key) data.agents[id] = {apiKey:key,baseUrlOrigin:origin};
    else delete data.agents[id];
    save(path,data);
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
  clearOverrides(id:string) {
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
  update({agent_id,trustFingerprint,...patch}:ApiRequest<"updateAgent">) {
    if (trustFingerprint !== undefined) this.setTrust(agent_id,trustFingerprint);
    if (!Object.keys(patch).length) return;
    const path = this.path("agent-settings.json");
    const data = load(path,overrides);
    data.agents[agent_id] = {...data.agents[agent_id],...patch};
    save(path,data);
    this.apply(agent_id,patch);
  }
  private apply(id:string, patch:Omit<ApiRequest<"updateAgent">,"agent_id">) {
    const agent = this.config.agents[id];
    if (patch.label !== undefined) agent.label = patch.label;
    if (patch.allowWorkspaceFiles !== undefined) agent.allowWorkspaceFiles = patch.allowWorkspaceFiles;
    if (patch.allowClientPlugins !== undefined) agent.allowClientPlugins = patch.allowClientPlugins;
    if (patch.allowAutoParticipate !== undefined) agent.allowAutoParticipate = patch.allowAutoParticipate;
    if (patch.models !== undefined) agent.models = patch.models;
    if (patch.defaultEffort !== undefined) agent.defaultEffort = patch.defaultEffort ?? undefined;
    if (patch.enabled !== undefined) agent.enabled = patch.enabled;
    if (patch.defaultModel !== undefined) agent.defaultModel = patch.defaultModel ?? undefined;
  }
}
