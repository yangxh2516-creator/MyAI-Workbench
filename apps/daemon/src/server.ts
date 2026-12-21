import {PhoneGateway,type ReaderNetwork} from "./phone/gateway.ts";
import {collaboration} from "./phone/collaboration.ts";
import {dayKey} from "@myai/shared/daily";
import {live,phoneView,phoneUsage,visibleExcerpt,type PhoneUsage} from "@myai/shared/phone";
import {folderBasename,protectText} from "./phone/projection.ts";
import { Reviews } from "./orchestrator/reviews.ts";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { checkWorkspace } from "./workspace-policy.ts";
import { projectFiles, readProjectFilePreview } from "./project-files.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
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
import { syncCodexApiAuth } from "./codex-home.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { CodexAuthController } from "./orchestrator/codexAuth.ts";
import { PlanExecutions } from "./orchestrator/planExecution.ts";
import { SideQuestions } from "./orchestrator/sideQuestions.ts";
import { SmartHandoffs } from "./orchestrator/smartHandoff.ts";
import { LoginWindows } from "./login.ts";
import { resolveEfforts } from "@myai/shared/capabilities";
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
import { formatAskPeerForward, type Runner, type Ticket } from "./orchestrator/runner.ts";

type Drivers = Partial<Record<AgentId, DriverAdapter>>;
interface Dependencies { config: Config; store: Store; runner: Runner; drivers: Drivers; staticDir?: string; readerNetwork?:ReaderNetwork }
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest":"application/manifest+json",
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
  invoke(input: Record<string, unknown>, signal:AbortSignal): Promise<unknown>;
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

function findRelativeInSubdirs(baseAbs: string, baseReal: string, rel: string, maxDepth = 3, maxDirs = 200): string | null {
  const SKIP = new Set([".git", "node_modules", ".venv", "venv", "dist", "__pycache__", ".next", ".nuxt"]);
  const queue: { dir: string; depth: number }[] = [{ dir: baseAbs, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < maxDirs) {
    const { dir, depth } = queue.shift()!;
    if (depth >= maxDepth) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP.has(entry.name)) continue;
      const subDir = join(dir, entry.name);
      visited += 1;
      const attempt = resolve(subDir, rel);
      if (isWithinDirectory(attempt, baseAbs) && existsSync(attempt)) {
        try {
          const attemptReal = realpathSync.native(attempt);
          if (isWithinDirectory(attemptReal, baseReal)) return attemptReal;
        } catch {
          /* ignore broken symlink */
        }
      }
      if (depth + 1 < maxDepth && visited < maxDirs) {
        queue.push({ dir: subDir, depth: depth + 1 });
      }
    }
  }
  return null;
}

function isWithinDirectory(candidate: string, base: string, platform: NodeJS.Platform = process.platform): boolean {
  const normBase = platform === "win32" ? base.toLowerCase() : base;
  const normCand = platform === "win32" ? candidate.toLowerCase() : candidate;
  const baseWithSep = normBase.endsWith(sep) ? normBase : normBase + sep;
  return normCand === normBase || normCand.startsWith(baseWithSep);
}

export function createServer({ config, store, runner, drivers, staticDir, readerNetwork }: Dependencies) {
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
  const codexAuth = new CodexAuthController(store, settings);
  runner.setCodexAuth(codexAuth);
  const sides = new SideQuestions(store, runner);
  const handoffs = new SmartHandoffs(store, runner, config);
  const login = new LoginWindows(config);
  const catalog = new ModelCatalog();
  const ids = () => Object.keys(config.agents);
  let registry = settings.registry();
  for (const id of ids()) if (!drivers[id]) throw new Error(id + " 缺少驱动");
  function capabilitiesFor(id: string) {
    const defaults = drivers[id]!.capabilities;
    const agent = config.agents[id];
    const supportedEfforts = agent.transport.kind === "local"
      ? [...resolveEfforts(agent.driver, agent.models, agent.defaultModel, defaults.supportedEfforts)]
      : defaults.supportedEfforts;
    return { ...defaults, supportedEfforts, allowAutoParticipate: config.agents[id].allowAutoParticipate ?? defaults.allowAutoParticipate };
  }
  function configureParticipation(id: string) {
    const agent = config.agents[id];
    runner.configureParticipation(id, agent.label, agent.allowAutoParticipate, settings.previousNames(id), agent.driver);
  }
  for (const id of ids()) configureParticipation(id);
  const reachable = new Map<AgentId, boolean | null>();
  let refreshing: Promise<ApiResponse<"health">> | undefined;
  function health() {
    if (refreshing) return refreshing;
    const pending = Promise.all(ids().map(async agent_id => {
      const driver = drivers[agent_id]!;
      const ssh = config.agents[agent_id]!.transport.kind === "ssh";
      let state: Awaited<ReturnType<DriverAdapter["health"]>>;
      const agent = config.agents[agent_id]!;
      const [driverResult, netResult, login] = await Promise.all([
        driver.health().catch(() => ({ commandAvailable: false, filesReachable: ssh ? false : null, sshConnected: false })),
        probeAgentNetwork(agent).catch(() => ({ network_ok: null, network_error: null })),
        agent.enabled ? driver.loginStatus?.() : undefined,
      ]);
      state = driverResult;
      if (drivers[agent_id] !== driver) return undefined;
      reachable.set(agent_id, state.filesReachable);
      const previous = store.authStatus(agent_id);
      const cred = agent.transport.kind === "api" ? settings.credential(agent_id) : undefined;
      const auth_status = cred && (cred.storage === "locked" || (!keyOptional(agent) && !cred.key))
        ? "missing_key" as const
        : login === "ok" && previous === "expired" ? previous : login ?? previous;
      const recentError = store.recentRunError(agent_id);
      const last_error = login === "ok" && /401 Unauthorized: Missing bearer or basic authentication/i.test(recentError ?? "")
        ? null : recentError;
      return { agent_id, auth_status, last_error, network_ok: netResult.network_ok, network_error: netResult.network_error, command_available: state.commandAvailable, ssh_connected: ssh ? state.sshConnected ?? false : null,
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
  const executions=new PlanExecutions(store,runner,config,(work_id,revision)=>{
    broadcast({type:"task_plan_changed",work_id,revision});
    phone.notify(work_id);
  });
  const off = [store.subscribe(broadcast), runner.subscribe(broadcast), runner.guardDispatch(check,validateRoot)];
  const routes: Route[] = [];
  function route<K extends ApiOperation>(method: string, path: string, op: K,
    fn: (input: ApiRequest<K>, signal: AbortSignal) => ApiResponse<K> | Promise<ApiResponse<K>>) {
    routes.push({ method, segments: path.split("/"), async invoke(raw, signal) {
      const { request, response } = ApiContracts[op];
      const input = request.parse(raw) as ApiRequest<K>;
      if ("work_id" in input && input.work_id && !store.getWork(input.work_id)) throw new StoreNotFound("工作不存在");
      const result = await fn(input, signal);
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
  route("GET", "/api/system/active-runs", "activeRuns", () => {
    const counts = store.activeRunCounts();
    return {...counts,active_count:counts.active_count + handoffs.size + sides.size};
  });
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
    } else {
      if (/%[0-9a-fA-F]{2}/.test(raw)) {
        try { raw = decodeURIComponent(raw); } catch { /* keep raw literal */ }
      }
      if (process.platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(raw)) {
        raw = raw.slice(1);
      }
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
      const validBases: { baseAbs: string; baseReal: string }[] = [];
      for (const base of candidates) {
        const baseAbs = resolve(base);
        try {
          validBases.push({ baseAbs, baseReal: realpathSync.native(baseAbs) });
        } catch {
          /* ignore unreadable base */
        }
      }
      // Pass 1: exact top-level match across all bound roots (root_path + extra_roots)
      for (const { baseAbs, baseReal } of validBases) {
        const attempt = resolve(baseAbs, raw);
        if (!isWithinDirectory(attempt, baseAbs) || !existsSync(attempt)) continue;
        try {
          const attemptReal = realpathSync.native(attempt);
          if (isWithinDirectory(attemptReal, baseReal)) {
            resolved = attemptReal;
            break;
          }
        } catch {
          // Ignore unreadable or broken symlink targets
        }
      }
      // Pass 2: bounded nested subdirectory fallback only when no bound root matched directly
      if (!resolved && !raw.split(/[\\/]+/).some((seg) => seg === "..")) {
        for (const { baseAbs, baseReal } of validBases) {
          const nested = findRelativeInSubdirs(baseAbs, baseReal, raw);
          if (nested) {
            resolved = nested;
            break;
          }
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
  route("GET","/api/daily-brief","dailyBrief",({date})=>{
    const now=Date.now();
    if(date&&date>dayKey(new Date(now)))throw new HttpError(400,"日期不能晚于今天");
    return store.dailyBrief(date,now);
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
      await phone.stop();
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
    const {key,source,storage} = settings.credential(agent_id);
    const api = agent.transport.kind === "api";
    if (api && !hasWorkspace) capabilities.canAccessLocalFiles = false;
    const supportsClientPlugins = agent.driver === "codex" || agent.driver === "claude";
    const trust = settings.trust(agent_id);
    return {agent_id, mention_aliases:runner.mentionAliases(agent_id), trusted:trust.trusted, endpoint_fingerprint:trust.fingerprint, endpoint_label:trust.label, ...(agent.transport.kind === "local" && typeof agent.command === "string" && agent.command.trim() ? { command: agent.command } : {}), ...(api && {allow_workspace_files:agent.allowWorkspaceFiles !== false}), ...(supportsClientPlugins && {allow_client_plugins:agent.allowClientPlugins === true}), is_custom:registry.agents.some(entry => entry.agent_id === agent_id), label:agent.label, driver:agent.driver, enabled:agent.enabled, capabilities,
      default_model:agent.defaultModel ?? null, default_effort:agent.defaultEffort && capabilities.supportedEfforts.includes(agent.defaultEffort) ? agent.defaultEffort : null,
      remote_host_hint:agent.transport.kind === "api" ? new URL(agent.transport.baseUrl).host : null,
      auth:{kind:capabilities.authKind,configured:!api || !!key || (storage !== "locked" && keyOptional(agent)),source,
        ...(api ? {storage,can_protect:process.platform === "win32"} : {}),
        masked_hint:key ? "••••" + (key.length >= 12 ? key.slice(-4) : "") : null},
      ...(agent.transport.kind === "local" && agent.driver === "codex" ? { codex_auth: codexAuth.status(agent_id) } : {})};
  }
  function listAgents({work_id}:ApiRequest<"listAgents">) {
    const hasWorkspace = !work_id || !!store.getWork(work_id)?.root_path;
    return ids().map(id => agentInfo(id,hasWorkspace));
  }
  route("GET", "/api/agents", "listAgents", listAgents);
  route("GET", "/api/config/agents", "listAgents", listAgents);
  route("GET", "/api/config/agents/:agent_id/models", "listModels", ({agent_id}) =>
    catalog.list(agent_id,configured(agent_id),settings.apiKey(agent_id),false,apiKeyEnvs(config)));
  route("GET","/api/config/settings","getSettings", () => settings.global());
  route("PUT","/api/config/settings","updateSettings", input => {
    const saved=settings.updateGlobal(input);
    if(input.autoSuggestions===false) store.transaction(()=>{
      for(const {work,id} of store.timedCards(Number.MAX_SAFE_INTEGER))
        if(store.getMessage(work,id).decision_card?.mode==="suggestion") store.pauseCard(work,id);
    });
    return saved;
  });
  route("POST","/api/config/agents/:agent_id/models/sync","syncModels", ({agent_id}) => {
    const agent = configured(agent_id);
    return catalog.sync(agent_id,config,settings.apiKey(agent_id), models => {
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
      const undoSecret = agent.transport.kind === "api" ? settings.setSecret(id,apiKey) : undefined;
      const next = {agents:entries, hiddenAgents:registry.hiddenAgents.filter(hidden => hidden !== id),
        replacedStatic:registry.hiddenAgents.includes(id) ? [...registry.replacedStatic,id] : registry.replacedStatic};
      try { settings.saveRegistry(next); }
      catch (error) { undoSecret?.(); throw error; }
      registry = next;
      drivers[id] = provider.adapter;
      runner.setProvider(id,provider);
      configureParticipation(id);
      refreshing = undefined;
    } catch (error) { delete config.agents[id]; throw error; }
    return agentInfo(id);
  });
  route("DELETE",agentRoute,"deleteAgent",async ({agent_id:id}) => {
    const agent = configured(id);
    const isCustom = registry.agents.some(entry => entry.agent_id === id);
    if ((sides.busy(id) || handoffs.busy(id)) || store.hasActiveAgentRun(id)) throw new StoreConflict("引擎有活跃运行");
    const hide = !isCustom || registry.replacedStatic.includes(id);
    const next = {agents:registry.agents.filter(entry => entry.agent_id !== id),
      hiddenAgents:hide ? [...registry.hiddenAgents,id] : registry.hiddenAgents,
      replacedStatic:registry.replacedStatic.filter(replaced => replaced !== id)};
    const clearSecret = isCustom && agent.transport.kind === "api";
    store.transaction(() => {
      if (isCustom) store.clearAgentState(id);
      else store.clearAgentSessions(id);
      const undoSecret = clearSecret ? settings.setSecret(id) : undefined;
      try { settings.saveRegistry(next); }
      catch (error) { undoSecret?.(); throw error; }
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
  // All control routes are behind the existing loopback token. The second
  // listener has no reference to the desktop router, token or runner.
  // A subscriber may poll while many turns are streaming. Recompute the
  // projection on usage changes or clock rollover, never on each heartbeat.
  const phoneReports=new Map<string,{at:number;report:PhoneUsage}>();
  function readPhoneReport(work:NonNullable<ReturnType<typeof store.getWork>>) {
    const old=phoneReports.get(work.id);
    const now=Date.now();
    if(old && now>=old.at && now-old.at<60_000 && new Date(old.at).getDate()===new Date(now).getDate())return old.report;
    const report=phoneUsage(store.usageHistory(work.id,7,now,true),work.members);
    if(phoneReports.size>=12)phoneReports.clear();
    phoneReports.set(work.id,{report,at:now});
    return report;
  }
  const reviews=new Reviews(config,store,runner);
  function phoneData(workId:string,roundtable:boolean,opts?:{solo?:boolean;allowWeak?:boolean}) {
    const work=store.getWork(workId);
    if(!work)return;
    const plan=store.taskPlan(work.id);
    const suggestions=plan.proposals?.filter(p=>p.room==="main" && p.status==="pending").map(p=>p.message_id);
    const activity=store.publicActivity(work.id,roundtable,suggestions);
    const soloActivity=opts?.solo ? store.soloRoomActivity(work.id,work.members) : undefined;
    const labels=work.members.map(agent_id=>({agent_id,label:config.agents[agent_id]?.label??agent_id}));
    const allowWeak=!!opts?.allowWeak;
    return {work,plan,activity,soloActivity,labels,actions:()=>collaboration({store,runner,executions,reviews,
      enabled:agent=>!!config.agents[agent]?.enabled && (allowWeak || !!drivers[agent]?.capabilities.canEnforceReadOnly),
      weakReadOnly:agent=>!drivers[agent]?.capabilities.canEnforceReadOnly,
      roundtable,
      solo:!!opts?.solo,
      allowWeakReadOnly:allowWeak,
      soloActivity,
      answer:answerCard,
      choose:chooseCard},work,plan,activity,labels)};
  }
  const phone=new PhoneGateway({
    submit:async(work,input,grant)=>{
      const data=phoneData(work,grant.roundtable,{solo:grant.solo,allowWeak:grant.allowWeak});
      if(!data)throw Error("work unavailable");
      try {return await data.actions().submit(input);}
      catch(error) {
        if(error instanceof StoreConflict || error instanceof StoreNotFound)throw error;
        return "unknown";
      }
    },
    control:(work,input)=>{
      try {return executions.phoneView(executions.control(work,input,true));}
      catch(error){if(error instanceof StoreConflict)return null;throw error;}
    },
    startPlan:(workId,{launch,member,steps,write,allowWeak})=>{
      try {
        const work=store.getWork(workId);
        if(!work)return null;
        const plan=store.taskPlan(workId);
        const target=launch.members[member];
        if(!target)return null;
        if(write && !launch.canWrite)return null;
        const sorted=[...steps].sort((a,b)=>a-b);
        const stages=sorted.map(i=>{
          const item=launch.steps[i];
          if(!item)throw new StoreConflict("所选步骤已失效");
          return {step_id:item.id,wait_for_review:true};
        });
        const started=executions.start({
          work_id:workId,
          revision:plan.revision,
          request_id:launch.launch_id,
          expected_root:work.root_path,
          agent_id:target.id,
          room:"main",
          access_mode:write ? "write" : "read",
          confirmed:true,
          stages,
        },{allowWeakReadOnly:allowWeak});
        return executions.phoneView(started);
      } catch(error){if(error instanceof StoreConflict)return null;throw error;}
    },
    onActivity:event=>{if(!event.active)phoneReports.clear();broadcast(event);},
    exists:work=>!!store.getWork(work),
    project:scope=>{
      const allowWeak=!!scope.allow_weak_readonly;
      const data=phoneData(scope.work_id,scope.roundtable,{solo:scope.solo,allowWeak});
      if(!data)return;
      const {work,plan,labels,activity:{groups,messages},soloActivity}=data;
      const quotas=scope.quota?new Map(work.members.flatMap(id=>{
        const base=quotaCache.get(id)??{agent_id:id,checked_at:0,quotas:[],reset_at:null,quota_note:null};
        const liveQuota=withObservation(base);
        return liveQuota.checked_at?[[id,liveQuota] as const]:[];
      })):undefined;
      const view=phoneView(work,plan,groups,messages,labels,quotas,scope.roundtable);
      const folder=folderBasename(work.root_path);
      const canCollab=Boolean(scope.collaborate && (scope.roundtable || scope.solo));
      const collab=canCollab ? data.actions().view : undefined;
      const pendingOf=(actions?:{kind:string}[])=>actions?.filter(a=>a.kind==="answer" || a.kind==="approval" || a.kind==="proposal").length ?? 0;
      const authWorks=(scope.work_ids?.length ? scope.work_ids : [scope.work_id])
        .map(id=>store.getWork(id)).filter((w):w is NonNullable<typeof w>=>!!w);
      const works=authWorks.length>1 ? authWorks.map(w=>{
        const wf=folderBasename(w.root_path);
        const pending=w.id===work.id
          ? pendingOf(collab?.actions)
          : (canCollab ? pendingOf(phoneData(w.id,scope.roundtable,{solo:scope.solo,allowWeak})?.actions().view.actions) : 0);
        return {id:w.id,title:w.title,...(wf?{folder:wf}:{}),active:w.id===work.id,...(pending>0?{pending}:{})};
      }) : undefined;
      const solo_rooms=soloActivity ? soloActivity.map(({agent,runs,messages:soloMsgs})=>({
        agent,
        name:config.agents[agent]?.label??agent,
        active:runs.some(live),
        events:runs.map(r=>({at:r.ended_at??r.started_at,agent:r.agent_id,status:r.status,
          ...(r.error_text==="daemon_restart"?{interrupted:true as const}:{}),
          text:visibleExcerpt(r,soloMsgs.get(r.trace?.reply_id??-1))})),
      })) : undefined;
      const execution=scope.control ? executions.phoneView(plan) : undefined;
      const launch=scope.control ? (execution ? null : executions.phoneLaunch(work,plan,labels,id=>{
        const enabled=!!config.agents[id]?.enabled;
        const strict=!!drivers[id]?.capabilities.canEnforceReadOnly;
        return {ok:enabled && (allowWeak || strict),weak:!strict};
      })) : undefined;
      return {...protectText({...view,work_id:work.id,...(folder?{folder}:{}),...(works?{works}:{}),...(solo_rooms?{solo_rooms}:{}),
          ...(launch!==undefined?{launch}:{})}),
        ...(scope.quota?{usage:readPhoneReport(work)}:{}),
        ...(collab?{collaboration:collab}:{}),
        ...(scope.control?{execution}:{}),
        scope:{roundtable:scope.roundtable,quota:scope.quota,...(scope.solo?{solo:true}:{}),...(allowWeak?{allow_weak_readonly:true}:{})}};
    },
  },webRoot,readerNetwork);
  off.push(store.subscribe(event=>{
    if(event.type==="usage_changed" || event.type==="run_status")phoneReports.delete(event.work_id);
    if(event.type==="new_message" || event.type==="message_updated") phone.notify(event.message.work_id);
    else if(event.type==="task_plan_changed" || event.type==="run_status" || event.type==="usage_changed" || event.type==="review_changed") phone.notify(event.work_id);
  }));
  route("GET","/api/phone","phoneStatus",()=>phone.status());
  route("POST","/api/phone/invite","phoneInvite",input=>phone.invite(input));
  route("POST","/api/phone/manage","phoneManage",input=>phone.manage(input));
  route("POST","/api/phone/stop","phoneStop",async()=>{await phone.stop();return phone.status();});
  const quotaInFlight = new Map<string, { epoch: number; promise: Promise<AgentQuotaSummary> }>();
  const quotaEpoch = new Map<string, number>();
  function invalidateQuota(agent_id: string) {
    quotaEpoch.set(agent_id, (quotaEpoch.get(agent_id) ?? 0) + 1);
    runner.claudeQuotas.clear(agent_id);
    quotaCache.delete(agent_id);
    quotaInFlight.delete(agent_id);
  }
  route("PUT", agentRoute,"updateAgent", async input => {
    configured(input.agent_id);
    if ((sides.busy(input.agent_id) || handoffs.busy(input.agent_id))) throw new StoreConflict("请先停止正在进行的旁聊或 AI 整理");
    const currentAgent = config.agents[input.agent_id];
    if (input.command !== undefined) {
      if (currentAgent.transport.kind !== "local") {
        throw new HttpError(400, "仅本地 CLI 引擎支持修改命令路径");
      }
      if (store.hasActiveRunsForAgent(input.agent_id)) {
        throw new StoreConflict("该引擎有正在运行的任务，请等待完成后再更改命令路径");
      }
    }
    // Editing a label must neither erase nor invent CLI-reported levels.
    if (input.models && currentAgent.transport.kind === "local") {
      const previous = currentAgent.models;
      input.models = input.models.map(({id, label}) => {
        const efforts = currentAgent.driver === "codex"
          ? previous?.find(m => m.id === id)?.efforts : previous?.[0]?.efforts;
        return efforts ? {id, label, efforts} : {id, label};
      });
    }
    if (input.defaultEffort) {
      const model = input.defaultModel === undefined ? currentAgent.defaultModel : input.defaultModel;
      const base = drivers[input.agent_id]!.capabilities.supportedEfforts;
      const supported = currentAgent.transport.kind === "local"
        ? resolveEfforts(currentAgent.driver, input.models ?? currentAgent.models, model, base) : base;
      if (!supported.includes(input.defaultEffort))
        throw new HttpError(422, "当前模型不支持所选推理档位，请同步模型后重试");
    }
    const commandChanged = input.command !== undefined && currentAgent.transport.kind === "local" && currentAgent.command !== input.command;
    settings.update(input);
    if (currentAgent.transport.kind === "local" && currentAgent.driver === "codex" &&
        (input.resumeCodexApi || input.codexAuth?.budget_reset_at !== undefined || input.codexAuth?.api_budget_usd !== undefined)) {
      codexAuth.clearApiPause(input.agent_id);
    }
    invalidateQuota(input.agent_id);
    if (commandChanged) {
      const oldDriver = drivers[input.agent_id];
      const nextProvider = providerFromConfig(config, input.agent_id, settings);
      drivers[input.agent_id] = nextProvider.adapter;
      runner.setProvider(input.agent_id, nextProvider);
      refreshing = undefined;
      void oldDriver?.dispose?.().catch(() => {});
    }
    configureParticipation(input.agent_id);
    return agentInfo(input.agent_id);
  });
  route("GET",agentRoute+"/secret","getSecret",({agent_id}) => agentInfo(agent_id).auth);
  route("PUT",agentRoute+"/secret","setSecret",({agent_id,apiKey}) => {
    configured(agent_id);
    if ((sides.busy(agent_id) || handoffs.busy(agent_id))) throw new StoreConflict("请先停止正在进行的旁聊或 AI 整理");
    settings.setSecret(agent_id,apiKey);
    const agent = config.agents[agent_id];
    if (agent.transport.kind === "local" && agent.driver === "codex") {
      syncCodexApiAuth(apiKey);
      codexAuth.clearApiPause(agent_id);
      const drv = drivers[agent_id];
      if (drv instanceof CodexDriver) void drv.disposeChannel("api").catch(() => {});
    }
    store.markAuthVerified(agent_id);
    invalidateQuota(agent_id);
    refreshing = undefined;
    return agentInfo(agent_id).auth;
  });
  route("DELETE",agentRoute+"/secret","deleteSecret",({agent_id}) => {
    configured(agent_id);
    if ((sides.busy(agent_id) || handoffs.busy(agent_id))) throw new StoreConflict("请先停止正在进行的旁聊或 AI 整理");
    settings.setSecret(agent_id);
    const agent = config.agents[agent_id];
    if (agent.transport.kind === "local" && agent.driver === "codex") {
      syncCodexApiAuth();
      codexAuth.clearApiPause(agent_id);
      const drv = drivers[agent_id];
      if (drv instanceof CodexDriver) void drv.disposeChannel("api").catch(() => {});
    }
    invalidateQuota(agent_id);
    return agentInfo(agent_id).auth;
  });
  route("POST",agentRoute+"/launch-login","launchLogin",async ({agent_id, mode}) => {
    configured(agent_id);
    await login.open(agent_id, mode);
    invalidateQuota(agent_id);
    return {opened:true};
  });
  function latestResetAt(agent_id: string): string | null {
    const r = store.latestUsageReset(agent_id);
    return r && Number.isFinite(Date.parse(r)) && Date.parse(r) > Date.now() ? r : null;
  }
  function withObservation(base:AgentQuotaSummary) {
    const a=config.agents[base.agent_id];
    return a?.enabled && a.driver==="claude" ? runner.claudeQuotas.merge(base) : base;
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
    const agents = await Promise.all(targetIds.map(async id=>{
      const base=await loadAgentQuota(id,refresh);
      return withObservation(base);
    }));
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
      if(!verified && agent.driver==="claude")runner.claudeQuotas.clear(agent_id);
      if (verified) {
        const observed=withObservation(quotaCache.get(agent_id)!);
        report.quotas=observed.quotas;
        report.quota_note=observed.quota_note;
        store.markAuthVerified(agent_id);
        refreshing = undefined;
      }
    }
    return report;
  });
  route("GET","/api/usage/history","usageHistory",({work_id,days,scope})=>
    store.usageHistory(work_id,Number(days) as 7|14|30,Date.now(),scope==="roundtable"));
  route("GET", "/api/usage/summary", "usageSummary", ({work_id}) => store.usageSummaries(work_id));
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
  route("POST", work + "/fork", "forkWork", ({work_id, room, upto_msg_id, title, include_solo_rooms}) => {
    const t = settings.global().uiLanguage === "en" ? en : zhCN;
    validateRoot(store.getWork(work_id)?.root_path);
    let createdForkId: string | null = null;
    let forked: ReturnType<Store["forkWork"]>;
    try {
      forked = store.transaction(() => {
        const next = store.forkWork(work_id, room, upto_msg_id, title, t.forkTitleSuffix, include_solo_rooms);
        createdForkId = next.id;
        const copiedRooms = [...new Set([room, ...(include_solo_rooms ?? []).filter((id) => next.members.includes(id))])];
        const referencedIds = [...new Set(
          copiedRooms.flatMap((r) => store.listMessages(next.id, r).flatMap((m) => extractAttachmentIds(m.content_md))),
        )];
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
    const updated=store.updateWork(input.work_id, changes);
    phoneReports.delete(input.work_id);
    phone.notify(input.work_id);
    return updated;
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
    phoneReports.delete(input.work_id);
    phone.removeWork(input.work_id);
    // SQLite COMMIT already succeeded: clean backup best-effort without ever rolling back or failing the delete.
    executions.remove(input.work_id);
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
  route("GET", work + "/messages", "listMessages", input => store.listTranscript(input.work_id, input.room, input.since_msg_id));
  route("POST", work + "/compact/preview", "previewCompactRoom", input => store.previewCompactRoom(input.work_id, input.room));
  route("POST", work + "/compact/estimate", "estimateHandoff", input => handoffs.estimate(input));
  route("POST", work + "/compact/material", "inspectHandoff", input => {
    const {chunks} = handoffs.validate(input);
    const content = chunks[input.part - 1];
    if (content === undefined) throw new StoreConflict("不存在这段材料，请重新核对范围");
    return {content,total:chunks.length};
  });
  route("POST", work + "/compact/draft", "generateHandoff", (input, signal) => handoffs.generate(input, signal));
  route("GET", work + "/compact/progress", "handoffProgress", input => handoffs.progress(input.work_id,input.digest));
  route("POST", work + "/compact", "compactRoom", input => {
    const {work_id, room, smart, summary, revision} = input;
    if (smart) handoffs.validate({work_id,room,revision:revision!,...smart});
    return store.compactRoom(work_id,room,summary,revision,smart?.agent_id);
  });
  route("POST", work + "/human-queue", "setHumanQueue", input => {
    runner.setHumanQueuePending(input.work_id, input.client_id, input.pending);
    return null;
  });
  route("POST", work + "/messages/:message_id/retract", "retractMessage", input => {
    const result=store.retractMessage(input.work_id, input.room, input.message_id, input.confirmation);
    if (result.deleted_count) executions.evidenceChanged(input.work_id);
    return result;
  });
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
        deepCheck:input.deep_check,deliveryRunId: input.delivery_run_id, allowUnenforcedRead: input.allow_unenforced_read });
      const batch = runs(tickets);
      return { messages: batch.map(r => store.getMessage(work_id, r.trigger_msg_id!)), runs: batch };
    }
    if (input.mode === "main" && store.getWork(work_id)!.members.length < 2)
      throw new HttpError(422,"单成员工作的历史圆桌只读");
    const explicitTargets = input.mode === "main" ? input.targets : undefined;
    if (explicitTargets) explicitTargets.forEach(agent => check(work_id, agent));
    const room = input.mode === "room" ? input.room : "main";
    const quotedMsgId = input.mode === "room" ? input.quoted_msg_id : undefined;
    const planScope = input.mode==="room" ? input.plan_scope : undefined;
    if (input.mode==="room" && planScope && (input.access_mode!=="read" || quotedMsgId!==undefined ||
        input.supplement_main_msg_ids?.length || !input.include_cross_room_notes && store.getWork(work_id)!.members.length>1))
      throw new HttpError(422,"计划起草仅支持只读模式，且不能混用引用或手动补充。多成员工作须明确选择圆桌来源。");
    if (quotedMsgId !== undefined) {
      const source = store.getMessage(work_id, quotedMsgId);
      store.assertBlindPublished(work_id, source.run_id);
      if (!runner.canRecipientSeeMessage(work_id, room, room, quotedMsgId)) {
        throw new StoreConflict("目标成员无权查看该消息所依赖的受限事实卡");
      }
    }
    if (planScope) {
      const ticket=runner.dispatch({work_id,room,agent_id:room,planScope,planPrompt:content_md,
        access_mode:"read",includeCrossRoomNotes:input.include_cross_room_notes,
        ...(model_slug && {model_slug}),...(effort_level && {effort_level})});
      return {messages:[],runs:runs([ticket])};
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
      : [runner.dispatch({ work_id, room, agent_id: room, trigger_msg_id: message.id, planScope, ...options })];
    return { messages: [message], runs: runs(tickets) };
  }));
  // Only the daemon may request an automatic answer. Never route a timer
  // through approval buttons or treat assistant-generated text as a human turn.
  function answerCard(work_id:string,id:number,response:{choice:string}|{answer:string}|{automatic:true},phone=false) {
    const card=store.getMessage(work_id,id);
    const q=card.decision_card;
    if(!q || card.chosen_choice_id || card.sender_kind!=="agent" || !card.run_id)
      throw new StoreConflict("询问已处理或不存在");
    const agent=card.sender_id;
    const source=store.getRun(card.run_id);
    const automatic="automatic" in response;
    if(automatic && (q.mode!=="suggestion" || q.state!=="waiting" || !q.recommended || !q.deadline ||
        q.deadline>Date.now() || !settings.global().autoSuggestions || store.newerInput(card)))
      return store.pauseCard(work_id,id);
    if(source?.status!=="completed" || source.agent_id!==agent || source.blind_group_id ||
        (card.room==="main" && store.getWork(work_id)!.members.length<2) ||
        !runner.canRecipientSeeMessage(work_id,card.room,agent,id))
      throw new StoreConflict("当前房间无法继续这次询问");
    check(work_id,agent);
    const choiceId="choice" in response ? response.choice : automatic ? q.recommended! : "__custom_answer__";
    const {choice,message}=store.choose(work_id,id,choiceId,"choice" in response ? undefined : response);
    const decision=store.addMessage({work_id,room:card.room,intent:"decision",quoted_msg_id:id,
      sender_id:automatic?"system":"human",sender_kind:automatic?"system":"human",
      content_md:automatic ? "【AI 超时自主选择，非人类授权】"+q.question+" → "+choice.label+"。推荐理由："+q.reason+"。仅只读继续，不得执行需授权操作。"
        : choice.label});
    const access_mode=automatic || (phone && store.getWork(work_id)?.write_policy!=="workspace_write") ? "read" : runner.humanAnswerAccess(card,source);
    const origin={parent:card.run_id,relation:"decision" as const};
    // Only the original member receives the answer. Its reply can start a
    // normal desktop relay. Timers and phone grants stay single-recipient.
    if(card.room==="main" && !automatic && !phone) roundtable(decision,{access_mode,origin},[agent]);
    else runner.dispatch({work_id,room:card.room,agent_id:agent,access_mode,trigger_msg_id:decision.id,
      ...(phone?{phone:true,includeCrossRoomNotes:false}:{}),automaticDecision:automatic,origin});
    return message;
  }

  route("POST",work+"/messages/:message_id/reminder","decisionReminder",input=>
    store.setDecisionReminder(input.work_id,input.message_id,input.hidden));
  route("POST",work+"/messages/:message_id/respond","respondCard",input=>store.transaction(()=>
    input.answer ? answerCard(input.work_id,input.message_id,{answer:input.answer}) :
      store.pauseCard(input.work_id,input.message_id)));
  function chooseCard(work_id: string, message_id: number, choice_id: string, opts?: { phone?: boolean; allowWeak?: boolean }) {
    const preCard = store.getMessage(work_id, message_id);
    if (preCard.room === "main" && store.getWork(work_id)!.members.length < 2)
      throw new HttpError(422,"单成员工作的历史圆桌只读");
    if(preCard.decision_card) return answerCard(work_id,preCard.id,{choice:choice_id},!!opts?.phone);
    const preAgent = preCard.room === "main" ? preCard.sender_id : preCard.room;
    if (preAgent === "system" || preAgent === "human") throw new HttpError(422, "按钮卡没有目标 AI");
    const sourceRun = preCard.run_id ? store.getRun(preCard.run_id) : undefined;
    const isGenuinePermCard = Boolean(
      preCard.sender_kind === "agent" &&
      sourceRun &&
      store.hasPermissionDeniedEvent(sourceRun.id),
    );
    if (opts?.phone && (isGenuinePermCard || choice_id.startsWith("perm_"))) {
      throw new StoreConflict("权限提权请在电脑端处理");
    }
    const structuredAskPeer = preCard.sender_kind === "agent" && sourceRun
      ? store.getStructuredAskPeer(sourceRun.id,preCard.id)
      : null;
    const isGenuineAskPeer = Boolean(structuredAskPeer);
    const structuredHandoff = preCard.sender_kind === "agent" && sourceRun && preCard.room !== "main"
      ? store.getStructuredHandoff(sourceRun.id,preCard.id)
      : null;
    const isGenuineHandoff = Boolean(structuredHandoff);
    const askPeerSoloTarget = isGenuineAskPeer && choice_id.startsWith("ask_peer_approve_solo:")
      ? choice_id.slice("ask_peer_approve_solo:".length)
      : null;
    const askPeerMainTarget = isGenuineAskPeer && choice_id.startsWith("ask_peer_approve_main:")
      ? choice_id.slice("ask_peer_approve_main:".length)
      : (isGenuineAskPeer && choice_id.startsWith("ask_peer_approve:")
          ? choice_id.slice("ask_peer_approve:".length)
          : null);
    const isHandoffApprove = isGenuineHandoff && (choice_id === "handoff_approve_main" || choice_id === "handoff_approve_main_quiet");
    if (opts?.phone && !askPeerSoloTarget && !askPeerMainTarget && !isHandoffApprove && choice_id !== "ask_peer_reject" && choice_id !== "handoff_reject") {
      throw new StoreConflict("当前操作仅支持在电脑端处理");
    }
    if (askPeerSoloTarget || askPeerMainTarget) {
      const target = (askPeerSoloTarget ?? askPeerMainTarget)!;
      const destRoom: Message["room"] = askPeerSoloTarget ? target : "main";
      if (!structuredAskPeer || structuredAskPeer.target !== target) throw new HttpError(422, "求助目标与原申请不匹配");
      const currentWork = store.getWork(work_id)!;
      if (!currentWork.members.includes(target)) throw new HttpError(422, "求助目标未加入当前工作");
      check(work_id, target);
      if (askPeerMainTarget && preCard.room === "main") throw new HttpError(422, "当前已在公共圆桌，请选择派到对方单间");
      if (askPeerMainTarget && currentWork.members.length < 2) throw new HttpError(422, "单成员工作的历史圆桌只读");
      if (opts?.phone) {
        const phoneMode = currentWork.write_policy === "workspace_write" && runner.workDefaultAccess(work_id, target) === "write" ? "write" : "read";
        runner.planAccess(work_id, destRoom, target, phoneMode, false, !!opts.allowWeak);
      }
      if (!runner.canRecipientSeeMessage(work_id, destRoom, target, preCard.id)) {
        throw new StoreConflict("目标房间包含无权查看受限事实卡的成员，无法派发求助");
      }
    }
    if (isHandoffApprove) {
      const currentWork = store.getWork(work_id)!;
      if (currentWork.members.length < 2) throw new HttpError(422, "单成员工作的历史圆桌只读");
      if (!runner.canRecipientSeeMessage(work_id, "main", preCard.sender_id, preCard.id)) {
        throw new StoreConflict("公共圆桌包含无权查看受限事实卡的成员，无法同步该摘要");
      }
    }

    if(sourceRun&&(choice_id.startsWith("perm_retry_")||choice_id.startsWith("ask_peer_approve_")||choice_id.startsWith("handoff_approve_")))
      store.requireChecked(sourceRun);
    const { choice, message } = store.choose(work_id, message_id, choice_id);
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
    const isHandoffReject = isGenuineHandoff && choice.id === "handoff_reject";
    if (isAskPeerReject || isHandoffReject) {
      store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
        intent: "decision", content_md: choice.label });
      return message;
    }
    if (isHandoffApprove && structuredHandoff) {
      store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
        intent: "decision", content_md: choice.label });
      const t = settings.global().uiLanguage === "en" ? en : zhCN;
      const sourceLabel = t.quoteSource
        .replace("{id}", String(message.id))
        .replace("{room}", () => config.agents[message.room]?.label ?? message.room);
      const summary = runner.normalizeFromAgent(message.sender_id, structuredHandoff.summary).trim();
      const excerptRaw = structuredHandoff.excerpt
        ? runner.normalizeFromAgent(message.sender_id, structuredHandoff.excerpt).trim()
        : "";
      const excerptBlock = excerptRaw
        ? (() => {
            const maxTicks = Math.max(2, ...(excerptRaw.match(/`+/g) ?? []).map((s) => s.length));
            const fence = "`".repeat(maxTicks + 1);
            return `\n\n[附带文档：单间原文摘录（来自 #${store.transcriptNumbers(work_id, message.room).get(message.id) ?? message.id} · 共 ${[...excerptRaw].length} 字）]\n${fence}text\n${excerptRaw}\n${fence}`;
          })()
        : "";
      const currentWork = store.getWork(work_id)!;
      const validTargets = choice.id === "handoff_approve_main"
        ? [...new Set(structuredHandoff.targets ?? [])].filter((id) => {
            if (id === message.sender_id || !currentWork.members.includes(id)) return false;
            try {
              check(work_id, id);
              if (opts?.phone) runner.planAccess(work_id, "main", id, "read", false, !!opts.allowWeak);
              return true;
            } catch { return false; }
          })
        : [];
      const posted = store.addMessage({
        work_id,
        room: "main",
        intent: "handoff",
        sender_kind: "human",
        sender_id: "human",
        quoted_msg_id: message.id,
        ...(validTargets.length ? { mentions_json: JSON.stringify(validTargets) } : {}),
        content_md: `> [${sourceLabel}]\n${summary}${excerptBlock}`,
      });
      if (validTargets.length > 0) {
        const allowWrite = !opts?.phone || currentWork.write_policy === "workspace_write";
        const access_mode = allowWrite && validTargets.some((id) => runner.workDefaultAccess(work_id, id) === "write") ? "write" : "read";
        roundtable(posted, { access_mode, ...(opts?.phone ? { phone: true, includeCrossRoomNotes: false } : {}) }, validTargets);
      }
      return { ...message, navigate_room: "main" };
    }
    if (askPeerSoloTarget || askPeerMainTarget) {
      const target = (askPeerSoloTarget ?? askPeerMainTarget)!;
      store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
        intent: "decision", content_md: choice.label });
      const t = settings.global().uiLanguage === "en" ? en : zhCN;
      const sourceLabel = message.room === "main"
        ? t.quoteSourceMain
            .replace("{id}", String(message.id))
            .replace("{sender}", () => config.agents[message.sender_id]?.label ?? message.sender_id)
        : t.quoteSource
            .replace("{id}", String(message.id))
            .replace("{room}", () => config.agents[message.room]?.label ?? message.room);
      const distilled = formatAskPeerForward({
        reason: runner.normalizeFromAgent(message.sender_id, structuredAskPeer!.reason),
        question: runner.normalizeFromAgent(message.sender_id, structuredAskPeer!.question),
      });
      const chars = Array.from(distilled);
      const body = chars.length > 6000
        ? chars.slice(0, 6000).join("") + "\n" + t.quoteTruncated.replace("{count}", String(chars.length))
        : distilled;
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
      const currentWork = store.getWork(work_id)!;
      const access_mode = opts?.phone && currentWork.write_policy !== "workspace_write"
        ? "read"
        : runner.workDefaultAccess(work_id, target);
      const phoneOpts = opts?.phone ? { phone: true as const, includeCrossRoomNotes: false } : {};
      if (destRoom === "main") roundtable(forwarded, { access_mode, ...phoneOpts }, [target]);
      else runner.dispatch({ work_id, room: destRoom, agent_id: target, trigger_msg_id: forwarded.id, access_mode, ...phoneOpts });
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
      const retryOptions = { access_mode: "write" as const, oneShotFullAccess: isRetryOnce,
        origin: { parent: sourceRun!.id, relation: "retry" as const } };
      // Relays follow the work policy and never inherit the one-shot grant.
      if (message.room === "main") roundtable(decision, retryOptions, [agent]);
      else runner.dispatch({ work_id, room: message.room, agent_id: agent, trigger_msg_id: decision.id, ...retryOptions });
      return message;
    }

    const decision = store.addMessage({ work_id, room: message.room, sender_id: "human", sender_kind: "human",
      intent: "decision", content_md: (message.room === "main" ? "@" + agent + " " : "") + choice.label });
    const origin = { parent: sourceRun?.id ?? null, relation: "decision" as const };
    // Legacy ordinary choices follow the same policy. Reserved controls
    // must go through their verified branches above, even on older cards.
    const access_mode = isGenuinePermCard || isGenuineAskPeer || isGenuineHandoff || /^(perm_|ask_peer_|handoff_)/.test(choice.id)
      ? "read" : runner.humanAnswerAccess(preCard, sourceRun);
    if (message.room === "main") roundtable(decision, {origin, access_mode}, [agent]);
    else runner.dispatch({ work_id, room: message.room, agent_id: agent, trigger_msg_id: decision.id, origin, access_mode });
    return message;
  }

  route("POST", work + "/messages/:message_id/choose", "choose", input => store.transaction(() =>
    chooseCard(input.work_id, input.message_id, input.choice_id)));
  route("GET", work + "/blind", "listBlindGroups", ({ work_id }) => store.listBlindGroups(work_id));
  route("POST", work + "/blind/:group_id/publish", "publishBlind", ({ work_id, group_id,cross_check }) => runner.publishBlind(work_id, group_id,cross_check));
  route("POST",work+"/blind/:group_id/proof","editProof",input=>
    store.editProof(input.work_id,input.group_id,input.index,input.override,input.withdraw));
  route("POST", work + "/runs/:run_id/retry-blind", "retryBlind", ({ work_id, run_id, after_publication }) =>
    store.getRun(runner.retryBlind(work_id, run_id, after_publication).id)!);
  route("POST", work + "/quote", "quote", input => store.transaction(() => {
    const { work_id, targets, source_msg_ids, excerpt } = input;
    targets.forEach(agent => check(work_id, agent));
    if (store.getWork(work_id)!.members.length < 2) throw new HttpError(422,"单成员工作的历史圆桌只读");
    if (new Set(source_msg_ids).size !== source_msg_ids.length) throw new HttpError(400, "源消息 ID 重复");
    if (excerpt !== undefined && source_msg_ids.length !== 1) throw new HttpError(400, "节选引用仅支持单条源消息");
    const t = settings.global().uiLanguage === "en" ? en : zhCN;
    const messages = source_msg_ids.map(id => {
      const source = store.getMessage(work_id, id);
      store.assertBlindPublished(work_id, source.run_id);
      if (source.room === "main") throw new HttpError(422, "只能引用单间消息");
      const rawBody = excerpt ?? source.content_md;
      const chars = Array.from(rawBody);
      const label = config.agents[source.room]?.label ?? source.room;
      const body = chars.length > 6000 ? chars.slice(0, 6000).join("") + "\n" + t.quoteTruncated.replace("{count}", String(chars.length)) : rawBody;
      const sourceLabel = t.quoteSource.replace("{id}", String(id)).replace("{room}", () => label);
      return store.addMessage({ work_id, room: "main", intent: "quote", sender_kind: "human", sender_id: "human",
        content_md: "> [" + sourceLabel + "]\n" + body, quoted_msg_id: id });
    });
    if (targets.length === 0) return { messages, runs: [] };
    const access_mode = targets.some(agent => runner.workDefaultAccess(work_id, agent) === "write") ? "write" : "read";
    return { messages, runs: runs(roundtable(messages.at(-1)!, { access_mode }, targets)) };
  }));
  const notes=work+"/rooms/:room/notes";
  route("GET",notes,"projectNotes",input=>store.projectNotes(input));
  route("PUT",notes+"/:note_id","saveProjectNote",input=>store.saveProjectNote(input));
  route("DELETE",notes+"/:note_id","removeProjectNote",input=>{store.removeProjectNote(input);return null;});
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
  route("GET", work + "/runs", "listRuns", input => {
    const page = store.listRunsPage(input.work_id, { limit: input.limit, offset: input.offset });
    store.attachRunTraces(input.work_id, page.runs);
    for (const run of page.runs) {
      const display=runner.liveDisplay(run);
      if(display) run.live_display=display;
      if(!runner.canSteer(run)) continue;
      run.steerable = true;
      if (runner.canSteerImages(run)) run.steer_images=true;
    }
    return page;
  });
  route("GET",work+"/recovery","listRecovery",({work_id})=>store.listRecovery(work_id));
  route("PUT",work+"/recovery/:run_id","checkRecovery",input=>{
    const result=store.checkRecovery(input);
    if(result.room==="main")phone.notify(input.work_id);
    return result;
  });
  route("GET", work + "/runs/:run_id/draft", "draftResult", input=>store.draftResult(input.work_id,input.run_id));
  route("GET", work + "/runs/:run_id/inputs", "runInputs", input => store.runInputs(input.work_id, input.run_id));
  route("GET", work + "/task-plan/attempts/:run_id", "planAttempt", input => store.planAttempt(input.work_id,input.run_id));
  route("GET", work + "/task-plan/drafts", "planDrafts", input=>store.planDrafts(input.work_id));
  route("POST",work + "/task-plan/proposals/resolve","resolvePlanProposal",input=>executions.afterUpdate(store.resolvePlanProposal(input)));
  route("GET", work + "/task-plan", "taskPlan", input => executions.view(store.taskPlan(input.work_id)));
  route("POST",work+"/task-plan/chat-checks","setChatChecks",input=>executions.view(store.setChatChecks(input)));
  route("POST", work + "/task-plan/execute", "startPlanExecution", input => executions.start(input));
  route("POST", work + "/task-plan/stop", "stopPlanExecution", input => executions.stop(input));
  route("POST", work + "/task-plan/control", "controlPlanExecution", input => executions.control(input.work_id,input));
  route("POST", work + "/task-plan", "updateTaskPlan", input => executions.afterUpdate(store.updateTaskPlan(input)));
  route("POST", work + "/side-question", "sideQuestion", (input,signal)=>{
    ensureEnabled(input.agent_id);
    return sides.ask(input,signal);
  });
  route("POST", work + "/runs/:run_id/steer", "steerRun", input => runner.steerRun(input));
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
        (key === "since_msg_id" || key === "limit" || key === "offset") && /^\d+$/.test(value) ? Number(value) : value);
      matched.segments.forEach((segment, i) => {
        if (segment.startsWith(":")) combine(input, segment.slice(1), segment === ":message_id" ? Number(path[i]) : path[i]);
      });
      if (closing || res.destroyed) throw new HttpError(503, "连接已关闭");
      const controller = new AbortController();
      res.once("close", () => { if (!res.writableEnded) controller.abort(); });
      const result = await gitKeyNames.run(apiKeyEnvs(config),()=>matched.invoke(input,controller.signal));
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
      if (res.destroyed) return;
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
      const activity=phone.activity();
      if(activity.active) client.send(JSON.stringify(activity));
    });
  });
  let shutdown: Promise<void> | undefined;
  let timer:ReturnType<typeof setInterval>|undefined;
  function settleDecisions() {
    if(closing) return;
    for(const {work,id} of store.timedCards(Date.now())) {
      try {store.transaction(()=>answerCard(work,id,{automatic:true}));}
      catch {
        // Keep the original question actionable if membership, fact visibility
        // or provider availability changed while the user was away.
        if(!store.getMessage(work,id).chosen_choice_id) store.pauseCard(work,id);
      }
    }
  }
  return {
    token, get bootstrapCode() {return bootstrapCode;},
    async listen(ephemeralFallback = process.connected === true): Promise<AddressInfo> {
      // Explicit health requests perform SSH connectivity checks. Startup never launches a CLI.
      return new Promise((resolve, reject) => {
        const onListening = () => {
          http.off("error", onError);
          const address = http.address() as AddressInfo;
          listeningPort = address.port;
          timer=setInterval(settleDecisions,1000);
          timer.unref();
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
        executions.close();
        sides.stop();
        handoffs.stop();
        clearInterval(timer);
        await phone.shutdown();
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
