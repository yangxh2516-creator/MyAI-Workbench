import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { join, posix } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { PathMapping } from "../paths.ts";
import {claudeWindows,resetISO} from "./claudeQuota.ts";
import { usageEvents } from "./usage.ts";
import type { ProviderCapabilities } from "@myai/shared/capabilities";
import { LocalDriver, localCommand, ProcessDriver, childEnv, array, object, problem, exec, type Decoder } from "./spawn.ts";
import type { DriverEvent, TurnInput } from "./types.ts";

const WARM_IDLE_MS = 15 * 60 * 1000;
const MAX_WARM_WORKERS = 4;

interface Settings { target: string; remoteScript: string; command: string; pathMap: readonly PathMapping[] }
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
function scriptPath(path: string) {
  return path.startsWith("~/") ? '"$HOME"/' + quote(path.slice(2)) : quote(path);
}

const claudeCapabilities: ProviderCapabilities = { allowAutoParticipate: true, canAccessLocalFiles: true, authKind: "ssh_cli", canSelectModelPerTurn: true, supportedEfforts: ["low","medium","high"],
    canResumeSession: true, supportsPerTurnSystemPrompt: true, canEnforceReadOnly: true, canStopMidTurn: true, reportsUsageLimitResetAt: true };
function acceptsSystemPrompt(prompt: string) { return Math.ceil(Buffer.byteLength(prompt) / 3) * 4 <= 16384; }
function claudeInput(turn: TurnInput) {
  const useClientPlugins = turn.accessMode === "write" && turn.allowClientPlugins === true;
  const settingSources = turn.accessMode === "read" ? "" : "user";
  const args = [
    "-p", "--output-format", "stream-json", "--verbose", "--system-prompt-snapshot", "off",
    "--setting-sources", settingSources,
    ...(useClientPlugins ? [] : ["--settings", JSON.stringify({ disableAllHooks: true }), "--strict-mcp-config"]),
    "--permission-prompts", "none", "--tools",
    turn.frozenMaterialsOnly
      ? ""
      : turn.accessMode === "read"
        ? "Read,Grep,Glob,WebSearch,WebFetch"
        : turn.allowWriteBash === false
          ? "Read,Grep,Glob,Edit,Write,WebSearch,WebFetch"
          : "Read,Grep,Glob,Edit,Write,Bash,WebSearch,WebFetch",
  ];
  if (turn.accessMode === "read") {
    if (!turn.frozenMaterialsOnly) {
      args.push("--allowedTools", "WebSearch,WebFetch");
    }
  } else if (turn.accessMode === "write") {
    if (!turn.frozenMaterialsOnly && turn.fullAccess === true) {
      args.push("--permission-mode", "bypassPermissions");
    } else {
      args.push("--permission-mode", "acceptEdits");
      if (!turn.frozenMaterialsOnly) {
        args.push("--allowedTools", turn.allowWriteBash !== false ? "Bash,WebSearch,WebFetch" : "WebSearch,WebFetch");
      }
    }
  }
  if (!turn.frozenMaterialsOnly && turn.extraWorkspaceDirs?.length) {
    for (const dir of turn.extraWorkspaceDirs) {
      if (dir && dir !== turn.cwd) args.push("--add-dir", dir);
    }
  }
  if (turn.model) args.push("--model", turn.model);
  if (turn.effort) args.push("--effort", turn.effort);
  if (turn.sessionRef) args.push("--resume", turn.sessionRef);
  let stdin = turn.prompt;
  if (turn.systemPrompt) {
    if (!acceptsSystemPrompt(turn.systemPrompt)) stdin = turn.systemPrompt + "\n" + stdin;
    else args.push("--append-system-prompt", turn.systemPrompt);
  }
  if (turn.frozenMaterialsOnly) {
    args.push("--no-session-persistence");
    if (turn.images?.length) {
      args.push("--input-format", "stream-json");
      stdin = JSON.stringify({ type: "user", message: { role: "user", content: [
        { type: "text", text: stdin },
        ...turn.images.map(img => ({ type: "image", source: { type: "base64", media_type: img.mime,
          data: img.dataUrl.slice(img.dataUrl.indexOf(",") + 1) } })),
      ] } }) + "\n";
    }
  }
  return {args,stdin};
}

function claudeStreamUserLine(turn: TurnInput): string {
  const content = turn.images?.length
    ? [
        { type: "text", text: turn.prompt },
        ...turn.images.map(img => ({
          type: "image",
          source: {
            type: "base64",
            media_type: img.mime,
            data: img.dataUrl.slice(img.dataUrl.indexOf(",") + 1),
          },
        })),
      ]
    : turn.prompt;
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

function claudeWarmKey(turn: TurnInput): string {
  return JSON.stringify([
    turn.cwd,
    turn.accessMode,
    !turn.frozenMaterialsOnly && turn.fullAccess === true,
    turn.allowWriteBash !== false,
    turn.accessMode === "write" && turn.allowClientPlugins === true,
    turn.model ?? "",
    turn.effort ?? "",
    turn.systemPrompt ?? "",
    turn.frozenMaterialsOnly ? [] : (turn.extraWorkspaceDirs ?? []),
  ]);
}

class WarmClaudeWorker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly remoteRunId?: string;
  busy = false;
  dead = false;
  initialized = false;
  sessionRef: string | null = null;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly lineQueue: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private pending = "";
  private readonly utf8 = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  stderr = "";
  desynced = false;
  private readonly killTree: (pid: number) => Promise<void>;
  private readonly stopRemoteHook?: () => Promise<void>;
  private stopping: Promise<void> | undefined;

  get hasBufferedLines(): boolean {
    return this.lineQueue.length > 0;
  }

  constructor(
    file: string,
    args: string[],
    cwd: string | undefined,
    env: Record<string, string | undefined>,
    killTree: (pid: number) => Promise<void>,
    remoteRunId?: string,
    stopRemoteHook?: () => Promise<void>,
  ) {
    this.killTree = killTree;
    this.remoteRunId = remoteRunId;
    this.stopRemoteHook = stopRemoteHook;
    this.child = spawn(file, args, {
      env,
      cwd,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: "pipe",
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      const parts = (this.pending + this.utf8.write(chunk)).split("\n");
      this.pending = parts.pop()!;
      for (const raw of parts) this.pushLine(raw.replace(/\r$/, ""));
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += this.stderrDecoder.write(chunk);
      if (this.stderr.length > 4096) this.stderr = this.stderr.slice(-4096);
    });
    const onEnd = () => {
      const rest = this.pending + this.utf8.end();
      this.pending = "";
      if (rest) this.pushLine(rest.replace(/\r$/, ""));
      this.dead = true;
      if (this.idleTimer) clearTimeout(this.idleTimer);
      if (this.waiter) {
        const resolve = this.waiter;
        this.waiter = null;
        resolve(null);
      }
    };
    this.child.on("close", onEnd);
    this.child.on("error", onEnd);
  }

  private pushLine(line: string) {
    if (!this.busy) {
      if (line.trim()) this.desynced = true;
      return;
    }
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(line);
    } else {
      this.lineQueue.push(line);
    }
  }

  nextLine(timeoutMs: number): Promise<string | null> {
    if (this.lineQueue.length > 0) return Promise.resolve(this.lineQueue.shift()!);
    if (this.dead) return Promise.resolve(null);
    return new Promise<string | null>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        if (this.waiter === onLine) this.waiter = null;
        reject(new Error("AI 响应超时"));
      }, timeoutMs) : undefined;
      timer?.unref?.();
      const onLine = (line: string | null) => {
        if (timer) clearTimeout(timer);
        resolve(line);
      };
      this.waiter = onLine;
    });
  }

  async kill() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.stopping) return this.stopping;
    this.dead = true;
    this.stopping = (async () => {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      try { this.child.stdin.destroy(); } catch { /* ignore */ }
      if (this.stopRemoteHook) {
        try { await this.stopRemoteHook(); } catch { /* ignore */ }
      }
      try { this.child.stdout.destroy(); } catch { /* ignore */ }
      try { this.child.stderr.destroy(); } catch { /* ignore */ }
      const hasExited = () => this.child.exitCode !== null || this.child.signalCode !== null;
      if (this.child.pid && (process.platform !== "win32" || !hasExited())) {
        if (process.platform === "win32") {
          try { await this.killTree(this.child.pid); }
          catch { if (!hasExited()) try { this.child.kill("SIGKILL"); } catch { /* ignore */ } }
        } else {
          try { process.kill(-this.child.pid, "SIGTERM"); } catch { /* ignore */ }
        }
      }
      if (!hasExited()) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          timer.unref?.();
          this.child.once("exit", () => { clearTimeout(timer); resolve(); });
        });
      }
    })();
    return this.stopping;
  }
}

async function* runWarmClaudeTurn(
  turn: TurnInput,
  pool: Map<string, WarmClaudeWorker>,
  allWorkers: Set<WarmClaudeWorker>,
  active: Map<string, { ready: boolean; stop(): Promise<void> }>,
  idleTimeoutMs: number,
  spawnWorker: () => Promise<WarmClaudeWorker>,
  takePendingStop: (runId: string) => boolean = () => false,
): AsyncGenerator<DriverEvent> {
  const baseKey = claudeWarmKey(turn);
  const lookupKey = turn.sessionRef ? `${baseKey}\0${turn.sessionRef}` : null;
  const existing = lookupKey ? pool.get(lookupKey) : undefined;
  const compatible =
    existing &&
    !existing.busy &&
    !existing.dead &&
    !existing.desynced &&
    !existing.hasBufferedLines &&
    existing.initialized &&
    turn.sessionRef !== null &&
    existing.sessionRef === turn.sessionRef;
  let worker: WarmClaudeWorker;
  let activePoolKey: string | null = null;
  if (compatible && lookupKey) {
    worker = existing;
    activePoolKey = lookupKey;
    pool.delete(lookupKey);
    pool.set(lookupKey, worker);
  } else {
    if (existing && !existing.busy && lookupKey) {
      pool.delete(lookupKey);
      await existing.kill();
    }
    worker = await spawnWorker();
    allWorkers.add(worker);
    worker.child.once("close", () => allWorkers.delete(worker));
  }

  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = undefined;
  }
  worker.busy = true;
  const parser = decodeClaude(turn);
  if (worker.initialized) parser.ready = true;
  let stoppedByUser = false;
  let completed = false;
  let confirmedSessionRef: string | null = worker.initialized ? worker.sessionRef : null;
  const activeEntry = {
    ready: parser.ready,
    stop: async () => {
      stoppedByUser = true;
      if (activePoolKey && pool.get(activePoolKey) === worker) pool.delete(activePoolKey);
      await worker!.kill();
    },
  };
  active.set(turn.runId, activeEntry);

  try {
    // A stop that arrived while the worker was being acquired; finally discards the worker.
    if (takePendingStop(turn.runId)) return;
    worker.child.stdin.write(claudeStreamUserLine(turn));
    if (worker.initialized) {
      yield { kind: "turn_started" };
    }
    while (!parser.terminal) {
      const line = await worker.nextLine(idleTimeoutMs);
      if (line === null) {
        if (stoppedByUser) break;
        throw new Error(worker.stderr.trim() || "Claude 常驻进程意外退出");
      }
      if (!line.trim()) continue;
      let frame: Record<string, unknown>;
      try {
        frame = object(JSON.parse(line));
      } catch {
        yield { kind: "raw", text: line };
        continue;
      }
      const events = parser.parse(frame);
      if (parser.ready) {
        activeEntry.ready = true;
        worker.initialized = true;
      }
      for (const ev of events) {
        if (ev.kind === "session_ref") {
          worker.sessionRef = ev.ref;
          confirmedSessionRef = ev.ref;
        }
        yield ev;
      }
    }
    completed = parser.terminal && !stoppedByUser;
  } finally {
    active.delete(turn.runId);
    worker.busy = false;
    const validSession =
      confirmedSessionRef !== null &&
      (turn.sessionRef === null || confirmedSessionRef === turn.sessionRef);
    if (!completed || worker.dead || worker.desynced || worker.hasBufferedLines || !validSession || !confirmedSessionRef) {
      if (activePoolKey && pool.get(activePoolKey) === worker) pool.delete(activePoolKey);
      await worker.kill();
    } else {
      const storeKey = `${baseKey}\0${confirmedSessionRef}`;
      if (activePoolKey && activePoolKey !== storeKey && pool.get(activePoolKey) === worker) {
        pool.delete(activePoolKey);
      }
      const prev = pool.get(storeKey);
      if (prev && prev !== worker && !prev.busy) {
        pool.delete(storeKey);
        void prev.kill();
      }
      pool.delete(storeKey);
      pool.set(storeKey, worker);
      if (pool.size > MAX_WARM_WORKERS) {
        for (const [oldKey, oldWorker] of pool.entries()) {
          if (oldWorker !== worker && !oldWorker.busy) {
            pool.delete(oldKey);
            void oldWorker.kill();
            if (pool.size <= MAX_WARM_WORKERS) break;
          }
        }
      }
      worker.idleTimer = setTimeout(() => {
        if (!worker.busy && pool.get(storeKey) === worker) {
          pool.delete(storeKey);
          void worker.kill();
        }
      }, WARM_IDLE_MS);
      worker.idleTimer.unref?.();
    }
  }
}

export class LocalClaudeDriver extends LocalDriver {
  readonly capabilities: ProviderCapabilities = {...claudeCapabilities,authKind:"local_cli"};
  private readonly warmPool = new Map<string, WarmClaudeWorker>();
  private readonly allWorkers = new Set<WarmClaudeWorker>();
  acceptsSystemPrompt = acceptsSystemPrompt;
  decoder = decodeClaude;
  invocation(turn:TurnInput) {
    const {args,stdin} = claudeInput(turn);
    return {...localCommand(this.command,args),cwd:turn.cwd,stdin};
  }
  async dispose() {
    const workers = [...new Set([...this.allWorkers, ...this.warmPool.values()])];
    this.warmPool.clear();
    await Promise.allSettled(workers.map((w) => w.kill().finally(() => this.allWorkers.delete(w))));
  }
  override async *runTurn(turn: TurnInput): AsyncGenerator<DriverEvent> {
    try { yield* this.runTurnInner(turn); }
    finally { this.pendingStops.delete(turn.runId); }
  }
  private async *runTurnInner(turn: TurnInput): AsyncGenerator<DriverEvent> {
    if (this.takePendingStop(turn.runId)) return;
    if (!turn.warmProcess || turn.frozenMaterialsOnly || (turn.systemPrompt && !acceptsSystemPrompt(turn.systemPrompt))) {
      yield* super.runTurn(turn);
      return;
    }
    yield* runWarmClaudeTurn(turn, this.warmPool, this.allWorkers, this.active, this.idleTimeoutMs, async () => {
      const { args } = claudeInput(turn);
      if (!args.includes("--input-format")) args.push("--input-format", "stream-json");
      const call = localCommand(this.command, args);
      if (turn.cwd) await mkdir(turn.cwd, { recursive: true });
      return new WarmClaudeWorker(call.file, call.args, turn.cwd, childEnv(this.apiKeyEnvs), (pid) => this.killWindowsTree(pid));
    }, (id) => this.takePendingStop(id));
  }
}

export class ClaudeDriver extends ProcessDriver {
  readonly capabilities = claudeCapabilities;
  // Over SSH, killing local ssh before the remote wrapper registers its process
  // group can orphan the remote CLI, so keep the original Early Stop gate here.
  readonly stopsOnlyWhenReady = true;
  private readonly warmPool = new Map<string, WarmClaudeWorker>();
  private readonly allWorkers = new Set<WarmClaudeWorker>();
  constructor(private readonly settings: Settings) { super(); }
  acceptsSystemPrompt = acceptsSystemPrompt;

  private ssh(command: string) {
    return ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
      "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "--", this.settings.target, command];
  }
  private control(command: string) {
    const sshBin = process.platform === "win32" ? "ssh.exe" : "ssh";
    return exec(sshBin, this.ssh(command), { env:childEnv(this.apiKeyEnvs), windowsHide: true, timeout: 20000 });
  }
  invocation(turn: TurnInput) {
    if (!/^[\w-]{1,96}$/.test(turn.runId)) throw new Error("Invalid run ID");
    const {args,stdin} = claudeInput(turn);
    const encoded = [turn.cwd, this.settings.command, ...args].map(s => quote(Buffer.from(s).toString("base64")));
    const sshBin = process.platform === "win32" ? "ssh.exe" : "ssh";
    return { file: sshBin, args: this.ssh([scriptPath(this.settings.remoteScript), turn.runId, ...encoded].join(" ")), stdin };
  }
  protected override async stopRemote(id: string) {
    await this.control(scriptPath(this.settings.remoteScript) + " --stop " + quote(id));
  }
  async dispose() {
    const workers = [...new Set([...this.allWorkers, ...this.warmPool.values()])];
    this.warmPool.clear();
    await Promise.allSettled(workers.map((w) => w.kill().finally(() => this.allWorkers.delete(w))));
  }
  override async *runTurn(turn: TurnInput): AsyncGenerator<DriverEvent> {
    try { yield* this.runTurnInner(turn); }
    finally { this.pendingStops.delete(turn.runId); }
  }
  private async *runTurnInner(turn: TurnInput): AsyncGenerator<DriverEvent> {
    if (this.takePendingStop(turn.runId)) return;
    if (!turn.warmProcess || turn.frozenMaterialsOnly || (turn.systemPrompt && !acceptsSystemPrompt(turn.systemPrompt))) {
      yield* super.runTurn(turn);
      return;
    }
    yield* runWarmClaudeTurn(turn, this.warmPool, this.allWorkers, this.active, this.idleTimeoutMs, async () => {
      const remoteRunId = "warm-" + randomUUID().slice(0, 12);
      const { args } = claudeInput(turn);
      if (!args.includes("--input-format")) args.push("--input-format", "stream-json");
      const encoded = [turn.cwd, this.settings.command, ...args].map(s => quote(Buffer.from(s).toString("base64")));
      const sshBin = process.platform === "win32" ? "ssh.exe" : "ssh";
      const sshArgs = this.ssh([scriptPath(this.settings.remoteScript), remoteRunId, ...encoded].join(" "));
      return new WarmClaudeWorker(
        sshBin,
        sshArgs,
        undefined,
        childEnv(this.apiKeyEnvs),
        (pid) => this.killWindowsTree(pid),
        remoteRunId,
        () => this.stopRemote(remoteRunId),
      );
    }, (id) => this.takePendingStop(id));
  }
  async health() {
    let sshConnected = false;
    let commandAvailable = false;
    let filesReachable: boolean | null = this.settings.pathMap.length > 0 ? false : null;
    const orphanProcesses: { runId: string; pid: number }[] = [];
    const liveWarmIds = new Set([...this.allWorkers].map((w) => w.remoteRunId).filter((id): id is string => !!id));
    try {
      await this.control("true"); sshConnected = true;
      await this.control("test -x " + quote(this.settings.command));
      const list = await this.control(scriptPath(this.settings.remoteScript) + " --list");
      commandAvailable = true;
      for (const line of list.stdout.trim().split("\n")) {
        const [runId, value] = line.split("\t");
        const pid = Number(value);
        if (Number.isSafeInteger(pid) && pid > 1 && !this.active.has(runId) && !liveWarmIds.has(runId)) orphanProcesses.push({ runId, pid });
      }
      if (this.settings.pathMap.length > 0) {
        for (const map of this.settings.pathMap) {
          const probe = ".myai-probe-" + randomUUID(), path = join(map.win, probe);
          await writeFile(path, probe, { flag: "wx" });
          try { await this.control("test -f " + quote(posix.join(map.remote, probe))); }
          finally { await unlink(path); }
        }
        filesReachable = true;
      }
    } catch { /* Return the independently established health signals. */ }
    return { commandAvailable, sshConnected, filesReachable, orphanProcesses };
  }

  decoder = decodeClaude;
}

function decodeClaude(turn: TurnInput): Decoder {
    let hasText = false;
    let lastStepContextTokens: number | undefined;
    return { ready: false, terminal: false, parse(f) {
      const events: DriverEvent[] = [];
      if (f.type === "system" && f.subtype === "init") {
        if (typeof f.model === "string" && f.model.trim()) events.push({ kind: "actual_model", model: f.model });
        this.ready = true;
        if (turn.frozenMaterialsOnly && array(f.tools).length) throw new Error("盲答会话暴露了工具");
        if (turn.accessMode === "read") {
          if (array(f.tools).some(t => String(t).startsWith("mcp__"))) throw new Error("只读隔离失效：init 暴露 MCP 工具");
          if (array(f.mcp_servers).length) events.push({ kind: "warning", text: "MCP 连接器存在，未暴露工具" });
        }
        if (typeof f.session_id === "string") events.push({ kind: "session_ref", ref: f.session_id });
      }
      if (f.type === "system" && f.subtype === "status" && (f.status==="compacting" || f.status===null)) {
        events.push({kind:"context_compaction",active:f.status==="compacting"});
      } else if (f.type==="system" && f.subtype==="compact_boundary") {
        events.push({kind:"context_compaction",active:false});
      }
      if (f.type === "system" && f.subtype === "thinking_tokens") {
        events.push({ kind: "reasoning", text: "" });
      }
      if (f.subtype === "permission_denied") events.push({ kind: "permission_denied", text: String(f.message) });
      if (f.type === "assistant" || f.type === "user") {
        if (f.type === "assistant") {
          const msgUsage = object(object(f.message).usage);
          if (typeof msgUsage.input_tokens === "number" && Number.isSafeInteger(msgUsage.input_tokens) && msgUsage.input_tokens >= 0) {
            let stepIn = msgUsage.input_tokens;
            for (const part of [msgUsage.cache_read_input_tokens, msgUsage.cache_creation_input_tokens]) {
              if (typeof part === "number" && Number.isSafeInteger(part) && part >= 0) stepIn += part;
            }
            if (stepIn > 0) lastStepContextTokens = stepIn;
          }
        }
        for (const value of array(object(f.message).content)) {
          const block = object(value);
          if (turn.frozenMaterialsOnly && block.type === "tool_use") throw new Error("盲答会话尝试调用工具");
          if (block.type === "tool_use" && turn.accessMode === "read" && String(block.name).startsWith("mcp__"))
            throw new Error("只读隔离失效：运行期间调用 MCP 工具");
          if (block.type === "thinking")
            events.push({ kind: "reasoning", text: typeof block.thinking === "string" ? block.thinking : "" });
          if (block.type === "tool_use" || block.type === "tool_result")
            events.push({ kind: block.type === "tool_use" ? "tool_call" : "tool_result", text: JSON.stringify(block) });
          if (f.type === "assistant" && f.parent_tool_use_id == null && block.type === "text" && typeof block.text === "string") {
            if (hasText) events.push({ kind: "message_break" });
            events.push({ kind: "text_delta", text: block.text }); hasText = true;
          }
        }
      }
      const rate = object(f.rate_limit_info);
      if (f.type === "rate_limit_event") {
        const windows=claudeWindows({...rate,unifiedWindows:rate.unifiedWindows??rate.unified_windows??f.rate_limits});
        if(windows.length) events.push({kind:"claude_quota",windows});
        if(rate.status==="rejected")events.push({kind:"usage_limit",text:"rate limit",resetAt:resetISO(rate.resetsAt)});
      }
      if (f.type === "result") {
        let contextWindow: number | undefined;
        for (const entry of Object.values(object(f.modelUsage))) {
          const cw = object(entry).contextWindow;
          if (typeof cw === "number" && Number.isSafeInteger(cw) && cw > 0) { contextWindow = cw; break; }
        }
        events.push(...usageEvents(f.usage, f.total_cost_usd, {
          ...(lastStepContextTokens ? { context_tokens: lastStepContextTokens } : {}),
          ...(contextWindow ? { context_window: contextWindow } : {}),
        }));
        this.terminal = true;
        if (typeof f.session_id === "string") events.push({ kind: "session_ref", ref: f.session_id });
        for (const denial of array(f.permission_denials)) events.push({ kind: "permission_denied", text: JSON.stringify(denial) });
        if (f.is_error || f.subtype !== "success") events.push(problem(String(f.result || JSON.stringify(f.errors) || f.subtype), !!turn.sessionRef));
        else if (typeof f.result === "string") events.push({ kind: "final_text", text: f.result });
      }
      return events;
    } };
  }
