import { Reviews } from "./orchestrator/reviews.ts";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { checkWorkspace } from "./workspace-policy.ts";
import { projectFiles, readProjectFilePreview } from "./project-files.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { readFile, realpath, stat, unlink } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { migrateDataDirectory, MigrationWriteGate } from "./migrate-data-dir.ts";
import { probeAgentNetwork } from "./network-probe.ts";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { ApiContracts, CustomAgentSchema, type ApiOperation, type ApiRequest, type ApiResponse, type Message, type WebSocketEvent } from "@myai/shared/contracts";
import { en } from "@myai/shared/i18n/en";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { apiKeyEnvs, exec } from "./drivers/spawn.ts";
import { dropSnapshotRefs, gitKeyNames, SnapshotConflict, snapshotDiff } from "./orchestrator/git-snapshots.ts";
import { AgentSettings } from "./settings.ts";
import { LoginWindows } from "./login.ts";
import { ModelCatalog } from "./models.ts";
import { providerFromConfig } from "./drivers/index.ts";
import { customConfig, reservedAgent, keyOptional, type Config } from "./config.ts";
import { Skills } from "./skills.ts";
import { SlashCommands } from "./slashCommands.ts";
import { Workflows } from "./workflows.ts";
import { clearForkPendingMarker, copyWorkAttachments, extractAttachmentIds, purgeWorkAttachmentContainer, readAttachment, saveAttachment, stageDeleteWorkAttachments, type StagedAttachmentDelete } from "./attachments.ts";
import { extractDocumentFromBase64 } from "./documents.ts";
import { diagnoseAgent, fetchAgentQuota, type AgentQuotaSummary } from "./diagnostics.ts";
import { onboarding } from "./onboarding.ts";
import { Store, StoreConflict, StoreNotFound } from "./db/store.ts";
import type { AgentId, DriverAdapter } from "./drivers/types.ts";
import type { Runner, Ticket } from "./orchestrator/runner.ts";

type Drivers = Partial<Record<AgentId, DriverAdapter>>;
interface Dependencies { config: Config; store: Store; runner: Runner; drivers: Drivers; staticDir?: string }
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
interface Route {
  method: string;
  segments: string[];
  invoke(input: Record<string, unknown>): Promise<unknown>;
}

async function readBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, `请求体超过 ${Math.round(maxBytes / (1024 * 1024))} MiB`);
    chunks.push(chunk);
  }
  if (!size) return {};
  if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") throw new HttpError(415, "请使用 application/json");
  try { return z.record(z.string(), z.unknown()).parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { throw new HttpError(400, "请求体必须是 JSON 对象"); }
}

function combine(input: Record<string, unknown>, key: string, value: unknown) {
  if (Object.hasOwn(input, key) && input[key] !== value) throw new HttpError(400, "冲突参数：" + key);
  input[key] = value;
}

const MAC_BUNDLE_RE = /\.(?:app|bundle|framework|plugin|prefpane|saver|kext|xpc|pkg)$/i;

export function buildRevealCommand(
  resolved: string,
  isDir: boolean,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "win32") {
    return { command: "explorer.exe", args: isDir ? [resolved] : ["/select,", resolved] };
  }
  if (platform === "darwin") {
    const revealAsFile = !isDir || MAC_BUNDLE_RE.test(resolved);
    return { command: "open", args: revealAsFile ? ["-R", resolved] : [resolved] };
  }
  return { command: "xdg-open", args: [isDir ? resolved : resolve(resolved, "..")] };
}

function isWithinDirectory(candidate: string, base: string, platform: NodeJS.Platform = process.platform): boolean {
  const normBase = platform === "win32" ? base.toLowerCase() : base;
  const normCand = platform === "win32" ? candidate.toLowerCase() : candidate;
  const baseWithSep = normBase.endsWith(sep) ? normBase : normBase + sep;
  return normCand === normBase || normCand.startsWith(baseWithSep);
}

export function createServer({ config, store, runner, drivers, staticDir }: Dependencies) {
  const token = randomBytes(32).toString("hex");
  let bootstrapCode = randomBytes(32).toString("hex");
  function matches(input:unknown,secret:string) {
    return typeof input === "string" && /^[0-9a-f]{64}$/.test(input) && secret.length === 64 &&
      timingSafeEqual(Buffer.from(input),Buffer.from(secret));
  }
  function authorized(req:IncomingMessage,ws=false) {
    return matches(req.headers["x-myai-token"],token) ||
      matches(req.headers.authorization?.match(/^Bearer ([a-f0-9]+)$/i)?.[1],token) ||
      (ws && matches(req.headers["sec-websocket-protocol"]?.match(/^myai\.([a-f0-9]+)$/)?.[1],token));
  }
  const webRoot = staticDir && existsSync(staticDir) ? realpathSync.native(staticDir) : null;
  const withinWebRoot = (candidate: string) => {
    if (!webRoot) return false;
    const norm = process.platform === "win32" ? (s: string) => s.toLowerCase() : (s: string) => s;
    const root = norm(webRoot);
    const target = norm(candidate);
    return target === root || target.startsWith(root + sep);
  };
  const { host, port } = config.server;
  if (host !== "127.0.0.1") throw new Error("服务仅可绑定 127.0.0.1");
  const settings = new AgentSettings(config);
  const login = new LoginWindows(config);
  const catalog = new ModelCatalog();
  const ids = () => Object.keys(config.agents);
  let registry = settings.registry();
  for (const id of ids()) if (!drivers[id]) throw new Error(id + " 缺少驱动");
  function capabilitiesFor(id: string) {
    const defaults = drivers[id]!.capabilities;
    return { ...defaults, allowAutoParticipate: config.agents[id].allowAutoParticipate ?? defaults.allowAutoParticipate };
  }
  for (const id of ids()) runner.configureParticipation(id, config.agents[id].label, config.agents[id].allowAutoParticipate);
  const reachable = new Map<AgentId, boolean | null>();
  let refreshing: Promise<ApiResponse<"health">> | undefined;
  function health() {
    if (refreshing) return refreshing;
    const pending = Promise.all(ids().map(async agent_id => {
      const driver = drivers[agent_id]!;
      const ssh = config.agents[agent_id]!.transport.kind === "ssh";
      let state: Awaited<ReturnType<DriverAdapter["health"]>>;
      const [driverResult, netResult] = await Promise.all([
        driver.health().catch(() => ({ commandAvailable: false, filesReachable: ssh ? false : null, sshConnected: false })),
        probeAgentNetwork(config.agents[agent_id]!).catch(() => ({ network_ok: null, network_error: null })),
      ]);
      state = driverResult;
      if (drivers[agent_id] !== driver) return undefined;
      reachable.set(agent_id, state.filesReachable);
      return { agent_id, auth_status: config.agents[agent_id].transport.kind === "api" && !keyOptional(config.agents[agent_id]) && !settings.credential(agent_id).key ? "missing_key" as const : store.authStatus(agent_id), last_error: store.recentRunError(agent_id), network_ok: netResult.network_ok, network_error: netResult.network_error, command_available: state.commandAvailable, ssh_connected: ssh ? state.sshConnected ?? false : null,
        files_reachable: state.filesReachable, capabilities: capabilitiesFor(agent_id),
        orphan_processes: (state.orphanProcesses ?? []).map(p => ({ run_id: p.runId, pid: p.pid })) };
    })).then(rows => ({ agents:rows.filter(row => row !== undefined), data_dir: config.dataDir })).finally(() => { if (refreshing === pending) refreshing = undefined; });
    refreshing = pending;
    return refreshing;
  }

  function ensureEnabled(agent: string) {
    if (!Object.hasOwn(config.agents, agent) || config.agents[agent]?.enabled === false || !drivers[agent])
      throw new HttpError(422, "该 AI 未启用或未配置");
  }

  function validateRoot(root:string | null | undefined) {
    try { checkWorkspace(root,config); } catch { throw new HttpError(422,"工作目录与 MyAI 配置或数据目录重叠，或路径无法验证"); }
  }
  function check(work: string, agent: AgentId) {
    validateRoot(store.getWork(work)?.root_path);
    ensureEnabled(agent);
    if (!store.getWork(work)?.members.includes(agent)) throw new HttpError(422, "该 AI 未加入当前工作");
    if (store.getWork(work)?.root_path && reachable.get(agent) === false)
      throw new HttpError(409, config.agents[agent].label + " 文件不通，无法在绑定项目目录的工作中执行");
  }

  const ws = new WebSocketServer({ noServer: true, maxPayload: 16384 });
  function broadcast(event: WebSocketEvent) {
    const data = JSON.stringify(event);
    for (const client of ws.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (client.bufferedAmount > 1024 * 1024) client.terminate();
      else client.send(data, error => { if (error) client.terminate(); });
    }
  }
  const off = [store.subscribe(broadcast), runner.subscribe(broadcast), runner.guardDispatch(check,validateRoot)];
  const routes: Route[] = [];
  function route<K extends ApiOperation>(method: string, path: string, op: K,
    fn: (input: ApiRequest<K>) => ApiResponse<K> | Promise<ApiResponse<K>>) {
    routes.push({ method, segments: path.split("/"), async invoke(raw) {
      const { request, response } = ApiContracts[op];
      const input = request.parse(raw) as ApiRequest<K>;
      if ("work_id" in input && input.work_id && !store.getWork(input.work_id)) throw new StoreNotFound("工作不存在");
      const result = await fn(input);
      const validated = response.safeParse(result);
      if (!validated.success) throw new HttpError(500, "服务响应与契约不一致");
      return validated.data;
    } });
  }
  const skills = new Skills(config.dataDir);
  const slashCommands = new SlashCommands(config.dataDir);
  const workflows = new Workflows(config.dataDir);
  runner.setAttachmentDir(config.dataDir);
  route("GET","/api/system/onboarding","onboarding", async () => ({ ...(await onboarding()), data_dir: config.dataDir }));
  route("POST","/api/system/pick-folder","pickFolder", async ({ initial_path }) => {
    if (process.platform === "darwin") {
      const appleScript = [
        "on run argv",
        "  set promptText to \"选择当前项目的工作目录 / Select workspace folder\"",
        "  set defaultLoc to missing value",
        "  if (count of argv) > 0 and (item 1 of argv) is not \"\" then",
        "    try",
        "      set defaultLoc to POSIX file (item 1 of argv) as alias",
        "    on error",
        "      set defaultLoc to missing value",
        "    end try",
        "  end if",
        "  if defaultLoc is not missing value then",
        "    return POSIX path of (choose folder with prompt promptText default location defaultLoc)",
        "  else",
        "    return POSIX path of (choose folder with prompt promptText)",
        "  end if",
        "end run",
      ].join("\n");
      try {
        const res = await exec("osascript", ["-e", appleScript, "--", initial_path ?? ""], { timeout: 120_000 });
        const picked = res.stdout.trim().replace(/\/+$/, "") || (res.stdout.trim() === "/" ? "/" : "");
        return { path: picked || null };
      } catch {
        return { path: null };
      }
    }
    if (process.platform !== "win32") return { path: null };
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "$owner = New-Object System.Windows.Forms.Form",
      "$owner.TopMost = $true",
      "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dlg.Description = '选择当前项目的工作目录 / Select workspace folder'",
      "$dlg.ShowNewFolderButton = $true",
      "if ($env:MYAI_PICK_INITIAL -and (Test-Path -LiteralPath $env:MYAI_PICK_INITIAL)) { $dlg.SelectedPath = $env:MYAI_PICK_INITIAL }",
      "if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }",
      "$dlg.Dispose(); $owner.Dispose()",
    ].join("; ");
    try {
      const res = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
        timeout: 120_000,
        windowsHide: true,
        env: { ...process.env, MYAI_PICK_INITIAL: initial_path ?? "" },
      });
      const picked = res.stdout.trim();
      return { path: picked || null };
    } catch {
      return { path: null };
    }
  });
  route("GET", "/api/system/active-runs", "activeRuns", () => store.activeRunCounts());
  route("POST", "/api/system/reveal-path", "revealPath", ({ path: rawInput, work_id }) => {
    let raw = rawInput.trim();
    if (!raw) throw new HttpError(400, "路径不能为空");
    if (/^file:\/\//i.test(raw)) {
      let u: URL;
      try { u = new URL(raw); } catch { throw new HttpError(400, "无效的文件链接"); }
      if (u.hostname && u.hostname.toLowerCase() !== "localhost") {
        throw new HttpError(400, "不允许打开远程或网络共享路径");
      }
      raw = decodeURIComponent(u.pathname);
      if (process.platform === "win32" && /^\/[A-Za-z]:/.test(raw)) raw = raw.slice(1);
    }
    raw = raw.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:(\d+)(?::\d+)?$/, "");
    if (/^\\\\/.test(raw) || /^\/\//.test(raw)) {
      throw new HttpError(400, "不允许打开远程或网络共享路径");
    }
    const isAbs = process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(raw) : raw.startsWith("/");
    let resolved: string | null = null;
    if (isAbs) {
      resolved = resolve(raw);
    } else if (work_id) {
      const workRow = store.getWork(work_id);
      const candidates = [workRow?.root_path, ...(workRow?.extra_roots ?? [])].filter((r): r is string => Boolean(r));
      for (const base of candidates) {
        const baseAbs = resolve(base);
        const attempt = resolve(baseAbs, raw);
        if (!isWithinDirectory(attempt, baseAbs) || !existsSync(attempt)) continue;
        try {
          const baseReal = realpathSync.native(baseAbs);
          const attemptReal = realpathSync.native(attempt);
          if (isWithinDirectory(attemptReal, baseReal)) {
            resolved = attemptReal;
            break;
          }
        } catch {
          // Ignore unreadable or broken symlink targets
        }
      }
    }
    if (!resolved || !existsSync(resolved)) {
      throw new HttpError(404, "本机未找到该文件或文件夹");
    }
    const info = statSync(resolved);
    if (process.env.VITEST !== "true") {
      const cmd = buildRevealCommand(resolved, info.isDirectory());
      spawn(cmd.command, cmd.args, {
        detached: true,
        stdio: "ignore",
      }).unref();
    }
    return { revealed: resolved };
  });
  route("POST", "/api/system/mkdir", "createDir", ({ path: rawInput }) => {
    const raw = rawInput.trim();
    if (!raw || raw.includes("\0")) throw new HttpError(400, "目录路径无效");
    if (/^\\\\/.test(raw) || /^\/\//.test(raw)) {
      throw new HttpError(400, "不允许创建远程或网络共享目录");
    }
    const isAbs = process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(raw) : raw.startsWith("/");
    if (!isAbs) throw new HttpError(400, "请输入完整的绝对路径");
    if (raw.split(/[\\/]+/).some((seg) => seg === "..")) {
      throw new HttpError(400, "路径中不能包含 ..");
    }
    const targetPath = resolve(raw);
    if (existsSync(targetPath)) {
      if (!statSync(targetPath).isDirectory()) {
        throw new HttpError(409, "该路径已存在且是文件，无法创建目录");
      }
      return { path: targetPath, created: false };
    }
    mkdirSync(targetPath, { recursive: true });
    return { path: targetPath, created: true };
  });
  route("GET", "/api/inbox", "listInbox", () => store.listInbox());
  const migrationGate = new MigrationWriteGate();
  route("POST", "/api/system/migrate-data-dir", "migrateDataDir", async ({ target_dir }) => {
    try {
      await migrationGate.beginMigration();
    } catch (err) {
      const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 409;
      throw new HttpError(status, err instanceof Error ? err.message : String(err));
    }
    try {
      if (runner.hasActiveJobs() || store.hasAnyActiveRun()) {
        throw new HttpError(409, "当前仍有运行中的任务，请等待完成或停止后再迁移数据目录");
      }
      const migrated = await migrateDataDirectory({
        sourceDir: config.dataDir,
        targetDir: target_dir,
        configFile: config.configFile ?? "",
        checkpoint: () => store.checkpoint(),
      });
      migrationGate.markMigrated();
      const relaunching = Boolean(process.connected && typeof process.send === "function");
      if (relaunching) {
        const timer = setTimeout(() => {
          try { process.send?.({ type: "relaunch" }); } catch { /* ignore */ }
        }, 250);
        timer.unref?.();
      }
      return { ...migrated, relaunching, config_updated: true };
    } catch (err) {
      migrationGate.abortMigration();
      if (err instanceof HttpError) throw err;
      const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 500;
      throw new HttpError(status, err instanceof Error ? err.message : String(err));
    }
  });
  route("GET","/api/skills","listSkills", () => skills.list());
  route("GET","/api/skills/discover","discoverSkills", () => skills.discover());
  route("POST","/api/skills","saveSkill", input => skills.save(input));
  route("PUT","/api/skills/:id","enableSkill", input => skills.enable(input));
  route("DELETE","/api/skills/:id","deleteSkill", ({id}) => skills.remove(id));
  route("GET","/api/workflows","listWorkflows", () => workflows.list());
  route("POST","/api/workflows","saveWorkflow", input => workflows.save(input));
  route("DELETE","/api/workflows/:id","deleteWorkflow", ({id}) => workflows.remove(id));
  route("GET","/api/slash-commands","listSlashCommands", () => slashCommands.list());
  route("POST","/api/slash-commands","saveSlashCommand", input => slashCommands.save(input));
  route("DELETE","/api/slash-commands/:id","deleteSlashCommand", ({id}) => slashCommands.remove(id));
  const works = "/api/works", work = works + "/:work_id", board = work + "/board";
  const runs = (tickets: Ticket[]) => tickets.map(t => store.getRun(t.id)!);
  function roundtable(message: Message, options?: Parameters<Runner["roundtable"]>[1], targets?: AgentId[]) {
    const batch = runner.roundtable(message, options, targets);
    batch.done.catch(error => console.error("圆桌运行异常", error));
    return batch.tickets;
  }

  route("GET", "/api/health", "health", health);
  function configured(id: string) {
    if (!Object.hasOwn(config.agents,id)) throw new StoreNotFound("AI 未配置");
    return config.agents[id];
  }
  function agentInfo(agent_id: string, hasWorkspace = true): ApiResponse<"listAgents">[number] {
    const agent = configured(agent_id);
    const capabilities = capabilitiesFor(agent_id);
    const {key,source} = settings.credential(agent_id);
    const api = agent.transport.kind === "api";
    if (api && !hasWorkspace) capabilities.canAccessLocalFiles = false;
    const supportsClientPlugins = agent.driver === "codex" || agent.driver === "claude";
    const trust = settings.trust(agent_id);
    return {agent_id, trusted:trust.trusted, endpoint_fingerprint:trust.fingerprint, endpoint_label:trust.label, ...(api && {allow_workspace_files:agent.allowWorkspaceFiles !== false}), ...(supportsClientPlugins && {allow_client_plugins:agent.allowClientPlugins === true}), is_custom:registry.agents.some(entry => entry.agent_id === agent_id), label:agent.label, driver:agent.driver, enabled:agent.enabled, capabilities,
      default_model:agent.defaultModel ?? null, default_effort:agent.defaultEffort && capabilities.supportedEfforts.includes(agent.defaultEffort) ? agent.defaultEffort : null,
      remote_host_hint:agent.transport.kind === "api" ? new URL(agent.transport.baseUrl).host : null,
      auth:{kind:capabilities.authKind,configured:!api || !!key || keyOptional(agent),source,
        masked_hint:key ? "••••" + (key.length >= 12 ? key.slice(-4) : "") : null}};
  }
  function listAgents({work_id}:ApiRequest<"listAgents">) {
    const hasWorkspace = !work_id || !!store.getWork(work_id)?.root_path;
    return ids().map(id => agentInfo(id,hasWorkspace));
  }
  route("GET", "/api/agents", "listAgents", listAgents);
  route("GET", "/api/config/agents", "listAgents", listAgents);
  route("GET", "/api/config/agents/:agent_id/models", "listModels", ({agent_id}) =>
    catalog.list(agent_id,configured(agent_id),settings.credential(agent_id).key,false,apiKeyEnvs(config)));
  route("GET","/api/config/settings","getSettings", () => settings.global());
  route("PUT","/api/config/settings","updateSettings", input => settings.updateGlobal(input));
  route("POST","/api/config/agents/:agent_id/models/sync","syncModels", ({agent_id}) => {
    const agent = configured(agent_id);
    return catalog.sync(agent_id,config,settings.credential(agent_id).key, models => {
      if (config.agents[agent_id] !== agent) throw new StoreConflict("引擎已变更");
      settings.update({agent_id,models});
    });
  });
  const agentRoute = "/api/config/agents/:agent_id";
  route("POST","/api/config/agents","createAgent",input => {
    const id = input.agent_id;
    if (reservedAgent(config,id,input.driver) && !registry.hiddenAgents.includes(id)) throw new StoreConflict("引擎 ID 已被占用");
    const {apiKey,...fields} = input.driver === "openai-api" ? input : {...input,apiKey:undefined};
    const entries = [...registry.agents,CustomAgentSchema.parse(fields)];
    const agent = customConfig(input);
    config.agents[id] = agent;
    try {
      const provider = providerFromConfig(config,id,settings);
      settings.clearOverrides(id);
      if (agent.transport.kind === "api") settings.setSecret(id,apiKey);
      const next = {agents:entries, hiddenAgents:registry.hiddenAgents.filter(hidden => hidden !== id),
        replacedStatic:registry.hiddenAgents.includes(id) ? [...registry.replacedStatic,id] : registry.replacedStatic};
      try { settings.saveRegistry(next); }
      catch (error) { if (apiKey) settings.setSecret(id); throw error; }
      registry = next;
      drivers[id] = provider.adapter;
      runner.setProvider(id,provider);
      refreshing = undefined;
    } catch (error) { delete config.agents[id]; throw error; }
    return agentInfo(id);
  });
  route("DELETE",agentRoute,"deleteAgent",async ({agent_id:id}) => {
    const agent = configured(id);
    const isCustom = registry.agents.some(entry => entry.agent_id === id);
    if (store.hasActiveAgentRun(id)) throw new StoreConflict("引擎有活跃运行");
    const hide = !isCustom || registry.replacedStatic.includes(id);
    const next = {agents:registry.agents.filter(entry => entry.agent_id !== id),
      hiddenAgents:hide ? [...registry.hiddenAgents,id] : registry.hiddenAgents,
      replacedStatic:registry.replacedStatic.filter(replaced => replaced !== id)};
    const clearSecret = isCustom && agent.transport.kind === "api";
    const previousKey = clearSecret ? settings.credential(id).key : undefined;
    store.transaction(() => {
      if (isCustom) store.clearAgentState(id);
      else store.clearAgentSessions(id);
      if (clearSecret) settings.setSecret(id);
      try { settings.saveRegistry(next); }
      catch (error) { if (previousKey) settings.setSecret(id,previousKey); throw error; }
    });
    const oldDriver = Object.hasOwn(drivers, id) ? drivers[id] : undefined;
    registry = next;
    runner.setProvider(id);
    delete drivers[id];
    delete config.agents[id];
    reachable.delete(id);
    refreshing = undefined;
    await oldDriver?.dispose?.();
    return null;
  });
  route("GET",agentRoute+"/persona","getPersona",({agent_id}) => { configured(agent_id); return settings.persona(agent_id); });
  route("PUT",agentRoute+"/persona","updatePersona",input => { configured(input.agent_id); return settings.updatePersona(input); });
  route("GET",agentRoute+"/memories","listMemories",({agent_id}) => { configured(agent_id); return store.listMemories(agent_id); });
  route("POST",agentRoute+"/memories","addMemory",({agent_id,content}) => { configured(agent_id); return store.addMemory(agent_id,content); });
  route("DELETE",agentRoute+"/memories/:memory_id","deleteMemory",({agent_id,memory_id}) => {
    configured(agent_id); store.deleteMemory(agent_id,memory_id); return null;
  });
  const QUOTA_TTL_MS = 5 * 60_000;
  const quotaCache = new Map<string, AgentQuotaSummary>();
  const quotaInFlight = new Map<string, { epoch: number; promise: Promise<AgentQuotaSummary> }>();
  const quotaEpoch = new Map<string, number>();
  function invalidateQuota(agent_id: string) {
    quotaEpoch.set(agent_id, (quotaEpoch.get(agent_id) ?? 0) + 1);
    quotaCache.delete(agent_id);
    quotaInFlight.delete(agent_id);
  }
  route("PUT", agentRoute,"updateAgent", input => {
    configured(input.agent_id);
    if (input.defaultEffort && !drivers[input.agent_id]!.capabilities.supportedEfforts.includes(input.defaultEffort))
      throw new HttpError(422, "驱动不支持所选推理档位");
    settings.update(input);
    invalidateQuota(input.agent_id);
    const agent = config.agents[input.agent_id];
    runner.configureParticipation(input.agent_id, agent.label, agent.allowAutoParticipate);
    return agentInfo(input.agent_id);
  });
  route("GET",agentRoute+"/secret","getSecret",({agent_id}) => agentInfo(agent_id).auth);
  route("PUT",agentRoute+"/secret","setSecret",({agent_id,apiKey}) => {
    configured(agent_id);
    settings.setSecret(agent_id,apiKey);
    store.markAuthVerified(agent_id);
    invalidateQuota(agent_id);
    refreshing = undefined;
    return agentInfo(agent_id).auth;
  });
  route("DELETE",agentRoute+"/secret","deleteSecret",({agent_id}) => {
    configured(agent_id);
    settings.setSecret(agent_id);
    invalidateQuota(agent_id);
    return agentInfo(agent_id).auth;
  });
  route("POST",agentRoute+"/launch-login","launchLogin",async ({agent_id, mode}) => {
    configured(agent_id);
    await login.open(agent_id, mode);
    return {opened:true};
  });
  function latestResetAt(agent_id: string): string | null {
    const row = store.usageSummary().find(r => r.agent_id === agent_id);
    const r = row?.usage.resetAt;
    return r && Number.isFinite(Date.parse(r)) && Date.parse(r) > Date.now() ? r : null;
  }
  function loadAgentQuota(agent_id: string, force = false): Promise<AgentQuotaSummary> {
    const now = Date.now();
    const epoch = quotaEpoch.get(agent_id) ?? 0;
    const cached = quotaCache.get(agent_id);
    if (!force && cached && now - cached.checked_at < QUOTA_TTL_MS) {
      const reset_at = latestResetAt(agent_id);
      return Promise.resolve(reset_at === cached.reset_at ? cached : { ...cached, reset_at });
    }
    const existing = quotaInFlight.get(agent_id);
    if (existing && existing.epoch === epoch) return existing.promise;
    const promise = fetchAgentQuota(agent_id, config, configured(agent_id), settings, latestResetAt(agent_id))
      .then((res) => {
        if ((quotaEpoch.get(agent_id) ?? 0) === epoch) quotaCache.set(agent_id, res);
        return res;
      })
      .finally(() => {
        if (quotaInFlight.get(agent_id)?.promise === promise) quotaInFlight.delete(agent_id);
      });
    quotaInFlight.set(agent_id, { epoch, promise });
    return promise;
  }
  route("GET", "/api/agents/quotas", "agentQuotas", async ({ force, agent_id }) => {
    const refresh = force === "1" || force === "true";
    const targetIds = agent_id ? [agent_id] : ids();
    for (const id of targetIds) configured(id);
    const agents = await Promise.all(targetIds.map((id) => loadAgentQuota(id, refresh)));
    return { agents };
  });
  route("GET",agentRoute+"/diagnose","diagnoseAgent",async ({agent_id}) => {
    const agent = configured(agent_id);
    const epoch = quotaEpoch.get(agent_id) ?? 0;
    const report = await diagnoseAgent(agent_id, config, agent, drivers[agent_id]!, settings);
    if ((quotaEpoch.get(agent_id) ?? 0) === epoch) {
      quotaCache.set(agent_id, {
        agent_id,
        quotas: report.quotas,
        quota_note: report.quota_note,
        reset_at: latestResetAt(agent_id),
        checked_at: Date.now(),
      });
      const verified = agent.transport.kind === "api"
        ? report.checks.some(c => c.id === "connectivity" && c.status === "ok")
        : report.checks.some(c => c.id === "auth" && c.status === "ok");
      if (verified) {
        store.markAuthVerified(agent_id);
        refreshing = undefined;
      }
    }
    return report;
  });
  route("GET", "/api/usage/summary", "usageSummary", ({work_id}) => ({
    global:store.usageSummary(), work:work_id ? store.usageSummary(work_id) : null,
  }));
  route("GET", works, "listWorks", () => store.listWorks());
  route("POST", works, "createWork", input => {
    const members = input.members ?? ids().filter(id => config.agents[id]?.enabled !== false);
    if (!members.length) throw new HttpError(422, "至少选择一名已启用的 AI");
    members.forEach(ensureEnabled);
    const prefs = settings.global();
    const effectiveRoot = input.root_path === undefined ? (prefs.defaultRootPath || null) : input.root_path;
    validateRoot(effectiveRoot);
    const cleanedExtra = input.extra_roots
      ? [...new Set(input.extra_roots.map(d => d.trim()).filter(d => d && d !== effectiveRoot))]
      : [];
    cleanedExtra.forEach(d => validateRoot(d));
    const created = store.createWork({root_path:effectiveRoot, rigor_level:prefs.defaultRigorLevel,
      language_mode:prefs.defaultLanguageMode, ...input, extra_roots: cleanedExtra, members});
    for (const rule of prefs.defaultBoardRules ?? []) {
      try {
        store.createBoardItem({
          work_id: created.id,
          column_kind: rule.column_kind,
          content: rule.content,
          source_sender_id: "human",
        });
      } catch { /* ignore if board capacity is exceeded */ }
    }
    return store.getWork(created.id) ?? created;

  });
  route("POST", work + "/fork", "forkWork", ({work_id, room, upto_msg_id, title}) => {
    const t = settings.global().uiLanguage === "en" ? en : zhCN;
    validateRoot(store.getWork(work_id)?.root_path);
    let createdForkId: string | null = null;
    let forked: ReturnType<Store["forkWork"]>;
    try {
      forked = store.transaction(() => {
        const next = store.forkWork(work_id, room, upto_msg_id, title, t.forkTitleSuffix);
        createdForkId = next.id;
        const referencedIds = [...new Set(store.listMessages(next.id, room).flatMap(m => extractAttachmentIds(m.content_md)))];
        if (referencedIds.length > 0) {
          copyWorkAttachments(config.dataDir, work_id, next.id, referencedIds);
        }
        return next;
      });
    } catch (err) {
      if (createdForkId) {
        try { purgeWorkAttachmentContainer(config.dataDir, createdForkId); } catch { /* Startup reconciliation will clean .fork-pending dir. */ }
      }
      throw err;
    }
    clearForkPendingMarker(config.dataDir, forked.id);
    return forked;
  });
  route("GET", work, "getWork", input => store.getWork(input.work_id)!);
  route("PATCH", work, "updateWork", input => {
    const current = store.getWork(input.work_id)!;
    const nextRoot = input.changes.root_path !== undefined ? input.changes.root_path : current.root_path;
    validateRoot(input.changes.root_path);
    const changes = { ...input.changes };
    if (changes.extra_roots !== undefined) {
      const cleaned = [...new Set(changes.extra_roots.map(d => d.trim()).filter(d => d && d !== nextRoot))];
      cleaned.forEach(d => validateRoot(d));
      changes.extra_roots = cleaned;
    }
    input.changes.members?.filter(id => !current.members.includes(id)).forEach(ensureEnabled);
    return store.updateWork(input.work_id, changes);
  });
  route("DELETE", work, "deleteWork", async input => {
    const snapshots = store.snapshotRows(input.work_id);
    let staged: StagedAttachmentDelete | null = null;
    try {
      store.transaction(() => {
        store.deleteWork(input.work_id);
        staged = stageDeleteWorkAttachments(config.dataDir, input.work_id);
      });
    } catch (err) {
      try { (staged as StagedAttachmentDelete | null)?.rollback(); } catch { /* Keep backup intact for startup recovery. */ }
      throw err;
    }
    // SQLite COMMIT already succeeded: clean backup best-effort without ever rolling back or failing the delete.
    try { (staged as StagedAttachmentDelete | null)?.commit(); } catch { /* Startup reconciliation will sweep leftover backup. */ }
    for (const s of snapshots) await dropSnapshotRefs(s,validateRoot);
    return null;
  });
  route("GET", work + "/files", "listFiles", ({work_id}) => {
    const root = store.getWork(work_id)!.root_path; validateRoot(root); return projectFiles(root);
  });
  route("GET", work + "/file-content", "readFilePreview", ({ work_id, path }) => {
    const root = store.getWork(work_id)!.root_path;
    validateRoot(root);
    return readProjectFilePreview(root, path);
  });
  route("GET", work + "/messages", "listMessages", input => store.listMessages(input.work_id, input.room, input.since_msg_id));
  route("POST", work + "/compact", "compactRoom", input => store.compactRoom(input.work_id, input.room, input.summary));
  route("POST", work + "/human-queue", "setHumanQueue", input => {
    runner.setHumanQueuePending(input.work_id, input.client_id, input.pending);
    return null;
  });
  route("POST", work + "/messages/:message_id/retract", "retractMessage", input =>
    store.retractMessage(input.work_id, input.room, input.message_id));
  route("POST", work + "/attachments", "uploadAttachment", input => {
    const saved = saveAttachment(config.dataDir, input.work_id, input);
    return { id: saved.id, name: saved.name, mime: saved.mime, size: saved.size };
  });
  route("POST", work + "/capture-screenshot", "captureScreenshot", async ({ work_id }) => {
    if (!store.getWork(work_id)) throw new StoreNotFound("工作不存在");
    const tmpPath = join(tmpdir(), `myai-shot-${randomUUID()}.png`);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filename = `screenshot-${stamp}.png`;
    try {
      if (process.platform === "darwin") {
        try {
          await exec("screencapture", ["-i", "-x", "-t", "png", tmpPath], { timeout: 60_000 });
        } catch {
          return { cancelled: true };
        }
      } else if (process.platform === "win32") {
        const script = [
          "Add-Type -AssemblyName System.Windows.Forms",
          "Add-Type -AssemblyName System.Drawing",
          "Add-Type -Name MyAiClip -Namespace Win32 -MemberDefinition '[DllImport(\"user32.dll\")] public static extern uint GetClipboardSequenceNumber(); [DllImport(\"user32.dll\")] public static extern IntPtr GetClipboardOwner(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);'",
          "function Test-ClipFromSnip {",
          "  $h = [Win32.MyAiClip]::GetClipboardOwner()",
          "  if ($h -eq [IntPtr]::Zero) { return $false }",
          "  [uint32]$ownerPid = 0",
          "  [void][Win32.MyAiClip]::GetWindowThreadProcessId($h, [ref]$ownerPid)",
          "  if ($ownerPid -eq 0) { return $false }",
          "  $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue",
          "  if ($null -eq $proc) { return $false }",
          "  return $proc.ProcessName -match '^(ScreenClippingHost|SnippingTool|ShellExperienceHost)$'",
          "}",
          "$seqBefore = [Win32.MyAiClip]::GetClipboardSequenceNumber()",
          "Start-Process 'ms-screenclip:'",
          "$deadline = (Get-Date).AddSeconds(45)",
          "$sawHost = $false",
          "while ((Get-Date) -lt $deadline) {",
          "  Start-Sleep -Milliseconds 120",
          "  $hostRunning = $null -ne (Get-Process -Name ScreenClippingHost,SnippingTool -ErrorAction SilentlyContinue | Select-Object -First 1)",
          "  if ($hostRunning) { $sawHost = $true }",
          "  $seqNow = [Win32.MyAiClip]::GetClipboardSequenceNumber()",
          "  if ($sawHost -and $seqNow -ne $seqBefore) {",
          "    if ([System.Windows.Forms.Clipboard]::ContainsImage() -and (Test-ClipFromSnip)) {",
          "      $img = [System.Windows.Forms.Clipboard]::GetImage()",
          "      if ($null -ne $img) { try { $img.Save($env:MYAI_SHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $img.Dispose() }; break }",
          "    }",
          "    $seqBefore = $seqNow",
          "  }",
          "  if ($sawHost -and -not $hostRunning) {",
          "    Start-Sleep -Milliseconds 400",
          "    if ([Win32.MyAiClip]::GetClipboardSequenceNumber() -ne $seqBefore -and [System.Windows.Forms.Clipboard]::ContainsImage() -and (Test-ClipFromSnip)) {",
          "      $img = [System.Windows.Forms.Clipboard]::GetImage()",
          "      if ($null -ne $img) { try { $img.Save($env:MYAI_SHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $img.Dispose() } }",
          "    }",
          "    break",
          "  }",
          "}",
        ].join("\n");
        try {
          await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
            timeout: 55_000,
            windowsHide: true,
            env: { ...process.env, MYAI_SHOT_PATH: tmpPath },
          });
        } catch {
          return { cancelled: true };
        }
      } else {
        return { cancelled: true };
      }

      if (!existsSync(tmpPath)) return { cancelled: true };
      const buf = await readFile(tmpPath);
      if (!buf.length) return { cancelled: true };
      const saved = saveAttachment(config.dataDir, work_id, {
        name: filename,
        mime: "image/png",
        data_base64: buf.toString("base64"),
      });
      return { cancelled: false, attachment: { id: saved.id, name: saved.name, mime: saved.mime, size: saved.size } };
    } finally {
      await unlink(tmpPath).catch(() => {});
    }
  });
  route("GET", work + "/attachments/:attachment_id", "getAttachment", ({ work_id, attachment_id }) => {
    const loaded = readAttachment(config.dataDir, work_id, attachment_id);
    if (!loaded) throw new StoreNotFound("附件不存在");
    return { id: loaded.id, mime: loaded.mime, data_url: loaded.dataUrl };
  });
  route("POST", work + "/documents/extract", "extractDocument", async ({ name, data_base64 }) => {
    try {
      return await extractDocumentFromBase64(name, data_base64);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });
  route("POST", work + "/messages", "sendMessage", input => store.transaction(() => {
    const { work_id, content_md, intent, effort_level, model_slug } = input;
    if (input.mode === "blind") {
      input.targets.forEach(agent => check(work_id, agent));
      const tickets = runner.blind(work_id, input.targets, content_md, { intent, effort_level, model_slug,
        deliveryRunId: input.delivery_run_id, allowUnenforcedRead: input.allow_unenforced_read });
      const batch = runs(tickets);
      return { messages: batch.map(r => store.getMessage(work_id, r.trigger_msg_id!)), runs: batch };
    }
    if (input.mode === "main" && store.getWork(work_id)!.members.length < 2)
      throw new HttpError(422,"单成员工作的历史圆桌只读");
    const explicitTargets = input.mode === "main" ? input.targets : undefined;
    if (explicitTargets) explicitTargets.forEach(agent => check(work_id, agent));
    const room = input.mode === "room" ? input.room : "main";
    const quotedMsgId = input.mode === "room" ? input.quoted_msg_id : undefined;
    if (quotedMsgId !== undefined) {
      const source = store.getMessage(work_id, quotedMsgId);
      store.assertBlindPublished(work_id, source.run_id);
      if (!runner.canRecipientSeeMessage(work_id, room, room, quotedMsgId)) {
        throw new StoreConflict("目标成员无权查看该消息所依赖的受限事实卡");
      }
    }
    const message = store.addMessage({ work_id, room, sender_id: "human", sender_kind: "human", content_md,
      ...(quotedMsgId !== undefined ? { quoted_msg_id: quotedMsgId } : {}),
      intent: intent ?? "normal", mentions_json: JSON.stringify(explicitTargets ?? runner.mentions(work_id,content_md)) });
    const options = { access_mode: input.access_mode ?? "read" as const,
      ...(input.mode === "main" && input.dispatch_mode && { dispatch_mode: input.dispatch_mode }),
      ...(input.include_cross_room_notes !== undefined && { includeCrossRoomNotes: input.include_cross_room_notes }),
      ...(input.mode === "room" && input.supplement_main_msg_ids?.length && { supplementMainMsgIds: input.supplement_main_msg_ids }),
      ...(model_slug && { model_slug }), ...(effort_level && { effort_level }) };
    const tickets = room === "main" ? roundtable(message, options, explicitTargets)
      : [runner.dispatch({ work_id, room, agent_id: room, trigger_msg_id: message.id, ...options })];
    return { messages: [message], runs: runs(tickets) };
  }));
  route("POST", work + "/messages/:message_id/choose", "choose", input => store.transaction(() => {
    const { work_id } = input;
    const preCard = store.getMessage(work_id, input.message_id);
    if (preCard.room === "main" && store.getWork(work_id)!.members.length < 2)
      throw new HttpError(422,"单成员工作的历史圆桌只读");
    const preAgent = preCard.room === "main" ? preCard.sender_id : preCard.room;
    if (preAgent === "system" || preAgent === "human") throw new HttpError(422, "按钮卡没有目标 AI");
    const sourceRun = preCard.run_id ? store.getRun(preCard.run_id) : undefined;
    const isGenuinePermCard = Boolean(
      preCard.sender_kind === "agent" &&
      sourceRun &&
      store.hasPermissionDeniedEvent(sourceRun.id),
    );
    const isGenuineAskPeer = Boolean(
      preCard.sender_kind === "agent" &&
      sourceRun &&
      store.hasStructuredAskPeer(sourceRun.id),
    );
    const askPeerSoloTarget = isGenuineAskPeer && input.choice_id.startsWith("ask_peer_approve_solo:")
      ? input.choice_id.slice("ask_peer_approve_solo:".length)
      : null;
    const askPeerMainTarget = isGenuineAskPeer && input.choice_id.startsWith("ask_peer_approve_main:")
      ? input.choice_id.slice("ask_peer_approve_main:".length)
      : (isGenuineAskPeer && input.choice_id.startsWith("ask_peer_approve:")
          ? input.choice_id.slice("ask_peer_approve:".length)
          : null);
    if (askPeerSoloTarget || askPeerMainTarget) {
      const target = (askPeerSoloTarget ?? askPeerMainTarget)!;
      const destRoom: Message["room"] = askPeerSoloTarget ? target : "main";
      if (!store.hasStructuredAskPeer(sourceRun!.id, target)) throw new HttpError(422, "求助目标与原申请不匹配");
      const currentWork = store.getWork(work_id)!;
      if (!currentWork.members.includes(target)) throw new HttpError(422, "求助目标未加入当前工作");
      check(work_id, target);
      if (askPeerMainTarget && currentWork.members.length < 2) throw new HttpError(422, "单成员工作的历史圆桌只读");
      if (!runner.canRecipientSeeMessage(work_id, destRoom, target, preCard.id)) {
        throw new StoreConflict("目标房间包含无权查看受限事实卡的成员，无法派发求助");
      }
    }

    const { choice, message } = store.choose(work_id, input.message_id, input.choice_id);
    const agent = preAgent;
    const isKeepReadOnly = isGenuinePermCard && choice.id === "perm_keep_readonly";
    const isRetryOnce = isGenuinePermCard && sourceRun?.trigger_msg_id != null && choice.id === `perm_retry_once:${sourceRun.trigger_msg_id}`;
    const isRetryWork = isGenuinePermCard && sourceRun?.trigger_msg_id != null && choice.id === `perm_retry_work:${sourceRun.trigger_msg_id}`;

    if (isKeepReadOnly) {
      store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
        intent: "decision", content_md: (message.room === "main" ? "@" + agent + " " : "") + choice.label });
      return message;
    }

    const isAskPeerReject = isGenuineAskPeer && choice.id === "ask_peer_reject";
    if (isAskPeerReject) {
      store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
        intent: "decision", content_md: choice.label });
      return message;
    }
    if (askPeerSoloTarget || askPeerMainTarget) {
      const target = (askPeerSoloTarget ?? askPeerMainTarget)!;
      store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
        intent: "decision", content_md: choice.label });
      const t = settings.global().uiLanguage === "en" ? en : zhCN;
      const sourceLabel = t.quoteSource
        .replace("{id}", String(message.id))
        .replace("{room}", () => config.agents[message.room]?.label ?? message.room);
      const chars = Array.from(message.content_md);
      const body = chars.length > 6000
        ? chars.slice(0, 6000).join("") + "\n" + t.quoteTruncated.replace("{count}", String(chars.length))
        : message.content_md;
      const destRoom = askPeerSoloTarget ? target : "main";
      const forwarded = store.addMessage({
        work_id,
        room: destRoom,
        intent: "quote",
        sender_kind: "human",
        sender_id: "human",
        quoted_msg_id: message.id,
        mentions_json: JSON.stringify([target]),
        content_md: `> [${sourceLabel}]\n${body}`,
      });
      runner.dispatch({ work_id, room: destRoom, agent_id: target, trigger_msg_id: forwarded.id, access_mode: "read" });
      return { ...message, navigate_room: destRoom };
    }

    if (isRetryOnce || isRetryWork) {
      if (isRetryWork) {
        store.updateWork(work_id, { write_policy: "full_access" });
      }
      const hasAgentOutput = store.hasAgentOutputEvent(sourceRun!.id);
      let nextPrompt = "";
      if (hasAgentOutput) {
        nextPrompt = (message.room === "main" ? "@" + agent + " " : "") + "权限已放行，请直接基于当前会话上下文接着刚才被权限拦截的步骤继续完成（无需重复已完成部分）。";
      } else {
        let origContent = "";
        if (sourceRun?.trigger_msg_id != null) {
          try { origContent = store.getMessage(work_id, sourceRun.trigger_msg_id).content_md; } catch { /* ignore */ }
        }
        nextPrompt = origContent || ((message.room === "main" ? "@" + agent + " " : "") + choice.label);
      }
      const decision = store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
        intent: "decision", content_md: nextPrompt, mentions_json: JSON.stringify([agent]) });
      const retryOptions = { access_mode: "write" as const, oneShotFullAccess: isRetryOnce };
      // In main, allow read-only roundtable relays (runner forces access_mode="read" & oneShotFullAccess=false on relays).
      if (message.room === "main") roundtable(decision, retryOptions, [agent]);
      else runner.dispatch({ work_id, room: message.room, agent_id: agent, trigger_msg_id: decision.id, ...retryOptions });
      return message;
    }

    const decision = store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
      intent: "decision", content_md: (message.room === "main" ? "@" + agent + " " : "") + choice.label });
    if (message.room === "main") roundtable(decision, {}, [agent]);
    else runner.dispatch({ work_id, room: message.room, agent_id: agent, trigger_msg_id: decision.id });
    return message;
  }));
  route("GET", work + "/blind", "listBlindGroups", ({ work_id }) => store.listBlindGroups(work_id));
  route("POST", work + "/blind/:group_id/publish", "publishBlind", ({ work_id, group_id }) => runner.publishBlind(work_id, group_id));
  route("POST", work + "/runs/:run_id/retry-blind", "retryBlind", ({ work_id, run_id, after_publication }) =>
    store.getRun(runner.retryBlind(work_id, run_id, after_publication).id)!);
  route("POST", work + "/quote", "quote", input => store.transaction(() => {
    const { work_id, targets, source_msg_ids } = input;
    targets.forEach(agent => check(work_id, agent));
    if (store.getWork(work_id)!.members.length < 2) throw new HttpError(422,"单成员工作的历史圆桌只读");
    if (new Set(source_msg_ids).size !== source_msg_ids.length) throw new HttpError(400, "源消息 ID 重复");
    const t = settings.global().uiLanguage === "en" ? en : zhCN;
    const messages = source_msg_ids.map(id => {
      const source = store.getMessage(work_id, id);
      store.assertBlindPublished(work_id, source.run_id);
      if (source.room === "main") throw new HttpError(422, "只能引用单间消息");
      const chars = Array.from(source.content_md);
      const label = config.agents[source.room]?.label ?? source.room;
      const body = chars.length > 6000 ? chars.slice(0, 6000).join("") + "\n" + t.quoteTruncated.replace("{count}", String(chars.length)) : source.content_md;
      const sourceLabel = t.quoteSource.replace("{id}", String(id)).replace("{room}", () => label);
      return store.addMessage({ work_id, room: "main", intent: "quote", sender_kind: "human", sender_id: "human",
        content_md: "> [" + sourceLabel + "]\n" + body, quoted_msg_id: id });
    });
    return { messages, runs: runs(roundtable(messages.at(-1)!, {}, targets)) };
  }));
  route("GET", board, "listBoard", input => store.listBoardItems(input.work_id));
  route("POST", board, "createBoardItem", input => store.createBoardItem({ ...input, source_sender_id: "human" }));
  route("PATCH", board + "/:item_id", "updateBoardItem", input => store.updateBoardItem(input.work_id, input.item_id, input.changes));
  route("DELETE", board + "/:item_id", "deleteBoardItem", input => { store.deleteBoardItem(input.work_id, input.item_id); return null; });
  route("POST", board + "/:item_id/review", "reviewProposal", input => store.reviewProposal(input.work_id, input.item_id, input.decision));
  route("POST", board + "/:item_id/reconsider", "reconsiderBoardItem", input => store.reconsiderBoardItem(input.work_id, input.item_id));
  route("POST", board + "/draft", "draftBoard", ({ work_id, agent_id }) => store.transaction(() => {
    const prompt = '请起草 3–6 条初版小黑板建议，每条不超过 120 字。回复末尾用 myai-action 围栏提交 JSON，形如 {"blackboard_proposals":[{"column_kind":"goal_redline","content":"…"}]}。三栏可用 goal_redline、role_division、lessons_learned。';
    const message = store.addMessage({ work_id, room: agent_id, sender_id: "human", sender_kind: "human", content_md: prompt });
    const ticket = runner.dispatch({ work_id, room: agent_id, agent_id, access_mode: "read", boardDraft: true, trigger_msg_id: message.id });
    return store.getRun(ticket.id)!;
  }));
  const reviews=new Reviews(config,store,runner);
  const reviewPath=work+"/reviews";
  route("GET",reviewPath,"listReviews",async ({work_id})=>({current_head:await reviews.currentHead(work_id),reviews:store.reviews(work_id),pending_decisions:store.pendingDecisions(work_id)}));
  route("POST",reviewPath,"createReview",input=>{ ensureEnabled(input.reviewer_agent_id); return reviews.create(input); });
  route("POST",reviewPath+"/:review_id/retry","retryReview",input=>reviews.retry(input.work_id,input.review_id));
  route("POST",reviewPath+"/:review_id/run-check","runReviewCheck",input=>reviews.check(input));
  route("PATCH",reviewPath+"/:review_id","amendReview",input=>reviews.amend(input));
  route("GET", work + "/snapshots", "listSnapshots", ({work_id}) => store.listSnapshots(work_id));
  route("GET", work + "/snapshots/:run_id/diff", "snapshotDiff", ({work_id,run_id}) =>
    snapshotDiff(store.getSnapshot(work_id,run_id)));
  route("POST", work + "/snapshots/:run_id/restore", "restoreSnapshot", ({work_id,run_id,force_state_hash}) => {
    validateRoot(store.getSnapshot(work_id,run_id).root_path);
    return runner.restoreSnapshot(work_id,run_id,force_state_hash);
  });
  route("POST", work + "/snapshots/:run_id/undo", "undoSnapshot", ({work_id,run_id,force_state_hash}) => {
    validateRoot(store.getSnapshot(work_id,run_id).root_path);
    return runner.restoreSnapshot(work_id,run_id,force_state_hash,true);
  });
  route("POST", work + "/snapshots/:run_id/pin", "pinSnapshot", ({ work_id, run_id, pinned }) =>
    store.setSnapshotPinned(work_id, run_id, pinned));
  route("GET", work + "/ledger", "ledger", ({work_id, format}) => {
    const ledger = store.ledger(work_id);
    if (format !== "md") return ledger;
    const block = (value: unknown) => JSON.stringify(value, null, 2).split("\n").map(line => "    " + line).join("\n");
    return ["# 工作审计账本", block(ledger.work), ...ledger.timeline.map(entry =>
      "## " + (entry.at === null ? "历史时间未知" : new Date(entry.at).toISOString()) + " · " +
      (entry.type === "message" ? entry.message.intent : entry.type) + "\n\n" + block(entry))].join("\n\n");
  });
  route("GET", work + "/runs", "listRuns", input => store.listRuns(input.work_id));
  route("POST", work + "/runs/:run_id/stop", "stopRun", async input => {
    const r = store.getRun(input.run_id);
    if (r?.work_id !== input.work_id) throw new StoreNotFound("运行不存在");
    const stopped = await runner.stopAndWait(r.id);
    if (!stopped) throw new HttpError(409, r.ended_at === null ? "运行尚未就绪或不支持中断，稍后可停止" : "运行已结束");
    return stopped;
  });

  let closing = false;
  let listeningPort:number;
  function local(req: IncomingMessage) {
    const hosts = ["127.0.0.1", "localhost"].map(name => name + ":" + listeningPort);
    return hosts.includes(req.headers.host ?? "") && (!req.headers.origin || req.headers.origin === "http://" + req.headers.host);
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (closing) throw new HttpError(503, "服务正在关闭");
    if (!local(req)) throw new HttpError(403, "仅接受本机同源请求");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.split("/").map(decodeURIComponent);
    if (url.pathname === "/api/auth/exchange" && req.method === "POST") {
      const {code} = await readBody(req);
      if (!matches(code,bootstrapCode)) throw new HttpError(401,"启动码无效或已使用");
      bootstrapCode = "";
      res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"});
      res.end(JSON.stringify({token}));
      return;
    }
    if (path[1] === "api" && !authorized(req)) throw new HttpError(401,"需要本次启动凭证");
    if (req.method === "POST" && url.pathname === "/api/system/focus") {
      res.writeHead(204);
      res.end();
      return;
    }
    const matched = routes.find(r => r.method === req.method && path.length === r.segments.length &&
      r.segments.every((seg, i) => seg.startsWith(":") || seg === path[i]));
    if (!matched) {
      if (webRoot && (req.method === "GET" || req.method === "HEAD") && !url.pathname.startsWith("/api/") && url.pathname !== "/ws") {
        const decodedPath = decodeURIComponent(url.pathname);
        if (decodedPath.includes("\0")) throw new HttpError(403, "非法路径");
        const rel = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
        const candidate = resolve(webRoot, rel);
        if (!withinWebRoot(candidate)) throw new HttpError(403, "非法路径");
        let resolvedFile: string | null = null;
        try {
          if ((await stat(candidate)).isFile()) {
            const real = await realpath(candidate);
            if (!withinWebRoot(real)) throw new HttpError(403, "非法路径");
            resolvedFile = real;
          }
        } catch (err) {
          if (err instanceof HttpError) throw err;
        }
        if (!resolvedFile) {
          const fallback = resolve(webRoot, "index.html");
          try {
            if ((await stat(fallback)).isFile()) {
              const realFallback = await realpath(fallback);
              if (!withinWebRoot(realFallback)) throw new HttpError(403, "非法路径");
              resolvedFile = realFallback;
            }
          } catch (err) {
            if (err instanceof HttpError) throw err;
          }
        }
        if (resolvedFile) {
          const content = await readFile(resolvedFile);
          const mime = MIME_TYPES[extname(resolvedFile).toLowerCase()] ?? "application/octet-stream";
          res.writeHead(200, { "Content-Type": mime, "Cache-Control": resolvedFile.endsWith(sep + "index.html") ? "no-store" : "public, max-age=31536000, immutable" });
          res.end(req.method === "HEAD" ? undefined : content);
          return;
        }
      }
      throw new HttpError(404, "接口不存在");
    }
    const isTrackedMutation =
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      matched.segments.join("/") !== "/api/system/migrate-data-dir";
    let releaseMutation: (() => void) | null = null;
    if (isTrackedMutation) {
      try {
        releaseMutation = migrationGate.enterMutation();
      } catch (err) {
        const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 409;
        throw new HttpError(status, err instanceof Error ? err.message : String(err));
      }
    }
    try {
      if ((matched.segments.includes("secret") || (req.method === "POST" && matched.segments.join("/") === "/api/config/agents")) && url.search) throw new HttpError(400,"密钥接口仅接受正文参数");
      const maxBody = req.method === "POST" && matched.segments.at(-1) === "extract"
        ? 15 * 1024 * 1024
        : req.method === "POST" && matched.segments.at(-1) === "attachments"
          ? 8 * 1024 * 1024
          : 2 * 1024 * 1024;
      const input = await readBody(req, maxBody);
      for (const [key, value] of url.searchParams) combine(input, key,
        key === "since_msg_id" && /^\d+$/.test(value) ? Number(value) : value);
      matched.segments.forEach((segment, i) => {
        if (segment.startsWith(":")) combine(input, segment.slice(1), segment === ":message_id" ? Number(path[i]) : path[i]);
      });
      const result = await gitKeyNames.run(apiKeyEnvs(config),()=>matched.invoke(input));
      if (matched.segments.at(-1) === "ledger" && typeof result === "string") {
        res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store" });
        res.end(result);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(result));
    } finally {
      releaseMutation?.();
    }
  }
  const http = createHttpServer((req, res) => {
    res.setHeader("X-Frame-Options","DENY");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://"+host+":"+listeningPort+" ws://localhost:"+listeningPort+"; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    handle(req, res).catch(error => {
      const status = error instanceof HttpError ? error.status : error instanceof StoreConflict ? 409 :
        error instanceof StoreNotFound ? 404 : error instanceof z.ZodError || error instanceof URIError ? 400 :
        error instanceof Error && !("code" in error) ? 422 : 500;
      if (status === 500) console.error(error);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ...(error instanceof SnapshotConflict ? {changed_files:error.changed_files,state_hash:error.state_hash} : {}), error: status === 500 ? "服务内部错误" : error.message }));
    });
  });
  http.on("upgrade", (req, socket, head) => {
    if (!local(req)) return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    if (closing || req.url !== "/ws") return socket.destroy();
    if (!authorized(req,true)) return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    ws.handleUpgrade(req, socket, head, client => {
      client.on("error", () => client.terminate());
      ws.emit("connection", client, req);
    });
  });
  let shutdown: Promise<void> | undefined;
  return {
    token, get bootstrapCode() {return bootstrapCode;},
    async listen(ephemeralFallback = process.connected === true): Promise<AddressInfo> {
      // Explicit health requests perform SSH connectivity checks. Startup never launches a CLI.
      return new Promise((resolve, reject) => {
        const onListening = () => {
          http.off("error", onError);
          const address = http.address() as AddressInfo;
          listeningPort = address.port;
          resolve(address);
        };
        const onError = (err: NodeJS.ErrnoException) => {
          if (ephemeralFallback && port !== 0 && err.code === "EADDRINUSE") {
            ephemeralFallback = false;
            http.listen(0, host);
            return;
          }
          http.off("listening", onListening);
          reject(err);
        };
        http.once("listening", onListening);
        http.on("error", onError);
        http.listen(port, host);
      });
    },
    close() {
      return shutdown ??= (async () => {
        closing = true;
        for (const client of ws.clients) client.terminate();
        ws.close();
        const drained = new Promise<void>(resolve => http.close(() => resolve()));
        http.closeIdleConnections?.();
        await drained;
        await runner.shutdown();
        off.forEach(unsubscribe => unsubscribe());
      })();
    },
  };
}
