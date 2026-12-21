import { resolveEfforts } from "@myai/shared/capabilities";
import { checkWorkspace } from "../workspace-policy.ts";
import { ProcessDriver, apiKeyEnvs } from "./spawn.ts";
import { fallbackModels } from "../models.ts";
import { AgentSettings } from "../settings.ts";
import { OpenAiDriver } from "./openai.ts";
import type { Config } from "../config.ts";
import type { Provider } from "../orchestrator/runner.ts";
import { LocalClaudeDriver, ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { GeminiDriver } from "./gemini.ts";
import type { AgentId } from "./types.ts";

export function providerFromConfig(config:Config, id:string, settings:AgentSettings) {
  const agent = config.agents[id];
  let provider: Provider;
  const transport = agent.transport;
  if (transport.kind === "api") {
    provider = {label:agent.label,scratchDir:config.scratchDir,enabled:()=>agent.enabled,adapter:
      new OpenAiDriver(agent,()=>settings.apiKey(id),root => checkWorkspace(root,config))};
  } else if (agent.driver === "claude" && transport.kind === "ssh" && typeof agent.command === "string") {
    provider = { enabled: () => agent.enabled, label: agent.label, remoteScratchDir: transport.remoteScratchDir, pathMap: agent.pathMap,
      adapter: new ClaudeDriver({ ...transport, command: agent.command, pathMap: agent.pathMap ?? [] }) };
  } else if (transport.kind === "local" && agent.command) {
    provider = { enabled: () => agent.enabled, label: agent.label, scratchDir: config.scratchDir,
      adapter: agent.driver === "claude" ? new LocalClaudeDriver(agent.command)
        : agent.driver === "codex" ? new CodexDriver(agent.command, () => settings.codexApiKey(id))
        : new GeminiDriver(agent.command) };
  } else throw new Error("不支持的驱动传输组合：" + agent.driver + "/" + transport.kind);
  if (provider.adapter instanceof CodexDriver) {
    provider.sessionPrefix = "myai-codex-v1:";
  }
  if (transport.kind === "local") {
    provider.modelEfforts = model => resolveEfforts(agent.driver, config.agents[id].models, model,
      provider.adapter.capabilities.supportedEfforts);
  }
  provider.factTrust = () => settings.trust(id);
  provider.defaultModel = () => config.agents[id].defaultModel ?? (config.agents[id].driver === "openai-api" ? fallbackModels(id,config.agents[id])[0]?.id : undefined);
  provider.defaultEffort = () => config.agents[id].defaultEffort;
  provider.allowClientPlugins = () => config.agents[id].allowClientPlugins === true;
  if (provider.adapter instanceof ProcessDriver) {
    provider.adapter.apiKeyEnvs = apiKeyEnvs(config);
    if (agent.idleTimeoutMs !== undefined) provider.adapter.idleTimeoutMs = agent.idleTimeoutMs;
  }
  return provider;
}

export function providersFromConfig(config: Config, settings = new AgentSettings(config)): Record<AgentId,Provider> {
  return Object.fromEntries(Object.keys(config.agents).map(id => [id,providerFromConfig(config,id,settings)]));
}
