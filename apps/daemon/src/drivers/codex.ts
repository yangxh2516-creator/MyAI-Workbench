import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { usageEvents } from "./usage.ts";
import type { ProviderCapabilities } from "@myai/shared/capabilities";
import { LocalDriver, childEnv, localCommand, object, problem, type Decoder } from "./spawn.ts";
import { SessionInvalidError, type DriverEvent, type TurnInput } from "./types.ts";

const WARM_IDLE_MS = 15 * 60 * 1000;
const WRITER_LOCK_RETRIES_MS = [250, 500, 1000, 1500] as const;

function isActiveWriterError(err: unknown): boolean {
  return /already has an active writer/i.test(err instanceof Error ? err.message : String(err));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

type RpcNotification = { method: string; params: Record<string, unknown> };

class WarmCodexAppServer {
  readonly child: ChildProcessWithoutNullStreams;
  dead = false;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  readonly activeThreads = new Map<string, (n: RpcNotification) => void>();
  private nextId = 1;
  private readonly pendingRpc = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private pendingBuf = "";
  private readonly utf8 = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  stderr = "";
  private readonly killTree: (pid: number) => Promise<void>;
  private stopping: Promise<void> | undefined;
  readonly ready: Promise<void>;

  constructor(
    file: string,
    args: string[],
    env: Record<string, string | undefined>,
    killTree: (pid: number) => Promise<void>,
  ) {
    this.killTree = killTree;
    this.child = spawn(file, args, {
      env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: "pipe",
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      const parts = (this.pendingBuf + this.utf8.write(chunk)).split("\n");
      this.pendingBuf = parts.pop()!;
      for (const raw of parts) this.handleLine(raw.replace(/\r$/, ""));
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += this.stderrDecoder.write(chunk);
      if (this.stderr.length > 4096) this.stderr = this.stderr.slice(-4096);
    });
    const onEnd = () => {
      const rest = this.pendingBuf + this.utf8.end();
      this.pendingBuf = "";
      if (rest) this.handleLine(rest.replace(/\r$/, ""));
      this.dead = true;
      if (this.idleTimer) clearTimeout(this.idleTimer);
      const err = new Error(this.stderr.trim() || "Codex app-server 常驻进程意外退出");
      for (const p of this.pendingRpc.values()) p.reject(err);
      this.pendingRpc.clear();
      for (const cb of this.activeThreads.values()) cb({ method: "__closed", params: { message: err.message } });
    };
    this.child.on("close", onEnd);
    this.child.on("error", onEnd);
    this.ready = this.handshake();
  }

  private async handshake() {
    await this.request("initialize", {
      clientInfo: { name: "myai", version: "0.1.0" },
      capabilities: null,
    }, 15000);
    this.notify("initialized");
  }

  private handleLine(line: string) {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = object(JSON.parse(line));
    } catch {
      return;
    }
    if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
      const entry = this.pendingRpc.get(msg.id);
      if (!entry) return;
      this.pendingRpc.delete(msg.id);
      if (msg.error) {
        const e = object(msg.error);
        entry.reject(new Error(String(e.message || JSON.stringify(msg.error))));
      } else {
        entry.resolve(object(msg.result));
      }
      return;
    }
    if (typeof msg.method === "string") {
      const params = object(msg.params);
      const tid = typeof params.threadId === "string" ? params.threadId : null;
      if (tid) {
        const listener = this.activeThreads.get(tid);
        if (listener) listener({ method: msg.method, params });
      }
    }
  }

  notify(method: string, params?: Record<string, unknown>) {
    if (this.dead) return;
    const body = params ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };
    this.child.stdin.write(JSON.stringify(body) + "\n");
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<Record<string, unknown>> {
    if (this.dead) return Promise.reject(new Error("Codex app-server 已退出"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(id)) reject(new Error(`Codex app-server ${method} 超时`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async kill() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.stopping) return this.stopping;
    this.dead = true;
    this.stopping = (async () => {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      try { this.child.stdin.destroy(); } catch { /* ignore */ }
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

export class CodexDriver extends LocalDriver {
  private readonly threadInputTotals = new Map<string, number>();
  private readonly appServers = new Map<string, WarmCodexAppServer>();
  private readonly allServers = new Set<WarmCodexAppServer>();
  readonly capabilities: ProviderCapabilities = { allowAutoParticipate: true, canAccessLocalFiles: true, authKind: "local_cli", canSelectModelPerTurn: true, supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    canResumeSession: true, supportsPerTurnSystemPrompt: false, canEnforceReadOnly: true, canStopMidTurn: true, reportsUsageLimitResetAt: false };

  async dispose() {
    const servers = [...new Set([...this.allServers, ...this.appServers.values()])];
    this.appServers.clear();
    await Promise.allSettled(servers.map((s) => s.kill().finally(() => this.allServers.delete(s))));
  }

  private async acquireAppServer(): Promise<WarmCodexAppServer> {
    const key = "default";
    const existing = this.appServers.get(key);
    if (existing && !existing.dead) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      await existing.ready;
      return existing;
    }
    const args = ["app-server", "--stdio", "-c", 'approval_policy="never"', "-c", 'web_search="live"'];
    const call = localCommand(this.command, args);
    const server = new WarmCodexAppServer(call.file, call.args, childEnv(this.apiKeyEnvs), (pid) => this.killWindowsTree(pid));
    this.allServers.add(server);
    this.appServers.set(key, server);
    server.child.once("close", () => {
      this.allServers.delete(server);
      if (this.appServers.get(key) === server) this.appServers.delete(key);
    });
    try {
      await server.ready;
      return server;
    } catch (err) {
      if (this.appServers.get(key) === server) this.appServers.delete(key);
      await server.kill();
      throw err;
    }
  }

  override async *runTurn(turn: TurnInput): AsyncGenerator<DriverEvent> {
    if (!turn.warmProcess || turn.frozenMaterialsOnly) {
      yield* super.runTurn(turn);
      return;
    }
    let server: WarmCodexAppServer;
    try {
      server = await this.acquireAppServer();
    } catch {
      // Graceful fallback to one-shot codex exec if app-server is unavailable.
      yield* super.runTurn(turn);
      return;
    }
    if (turn.cwd) await mkdir(turn.cwd, { recursive: true });
    const fullWrite = turn.accessMode === "write" && !turn.frozenMaterialsOnly && turn.fullAccess === true;
    const sandbox = turn.accessMode === "read" ? "read-only" : fullWrite ? "danger-full-access" : "workspace-write";
    let threadId: string;
    let reportedModel: string | null = null;
    if (turn.sessionRef) {
      let res: Record<string, unknown> | null = null;
      let lastErr: unknown;
      for (let attempt = 0; attempt <= WRITER_LOCK_RETRIES_MS.length; attempt++) {
        try {
          res = await server.request("thread/resume", {
            threadId: turn.sessionRef,
            cwd: turn.cwd,
            approvalPolicy: "never",
            sandbox,
            ...(turn.model ? { model: turn.model } : {}),
          });
          lastErr = undefined;
          break;
        } catch (err) {
          lastErr = err;
          if (!isActiveWriterError(err) || attempt === WRITER_LOCK_RETRIES_MS.length || server.dead) {
            break;
          }
          await sleep(WRITER_LOCK_RETRIES_MS[attempt]!);
        }
      }
      if (!res) {
        if (lastErr instanceof SessionInvalidError) throw lastErr;
        if (isActiveWriterError(lastErr)) {
          throw new Error(lastErr instanceof Error ? lastErr.message : String(lastErr));
        }
        throw new SessionInvalidError(lastErr instanceof Error ? lastErr.message : String(lastErr), { safeToRetryWrite: true });
      }
      const thread = object(res.thread);
      threadId = typeof thread.id === "string" ? thread.id : turn.sessionRef;
      if (threadId !== turn.sessionRef) throw new SessionInvalidError("Codex 未恢复指定会话", { safeToRetryWrite: true });
      if (typeof res.model === "string" && res.model.trim()) reportedModel = res.model;
    } else {
      const res = await server.request("thread/start", {
        cwd: turn.cwd,
        approvalPolicy: "never",
        sandbox,
        ephemeral: false,
        ...(turn.model ? { model: turn.model } : {}),
      });
      const thread = object(res.thread);
      if (typeof thread.id !== "string" || !thread.id) throw new Error("Codex app-server 未返回会话 ID");
      threadId = thread.id;
      if (typeof res.model === "string" && res.model.trim()) reportedModel = res.model;
    }
    if (reportedModel) yield { kind: "actual_model", model: reportedModel };
    yield { kind: "session_ref", ref: threadId };

    const queue: RpcNotification[] = [];
    let waiter: ((n: RpcNotification) => void) | null = null;
    const push = (n: RpcNotification) => {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(n);
      } else {
        queue.push(n);
      }
    };
    const nextNotification = (timeoutMs: number): Promise<RpcNotification> => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (waiter === onItem) waiter = null;
          reject(new Error("AI 响应超时"));
        }, timeoutMs);
        timer.unref?.();
        const onItem = (n: RpcNotification) => {
          clearTimeout(timer);
          resolve(n);
        };
        waiter = onItem;
      });
    };

    server.activeThreads.set(threadId, push);
    let activeTurnId: string | null = null;
    let stoppedByUser = false;
    const activeEntry = {
      ready: false,
      stop: async () => {
        stoppedByUser = true;
        if (activeTurnId && !server.dead) {
          try { await server.request("turn/interrupt", { threadId, turnId: activeTurnId }, 5000); } catch { /* ignore */ }
          // Give app-server a brief window to emit turn/completed and release the thread writer lock.
          await sleep(250);
        }
        push({ method: "__stopped", params: {} });
      },
    };
    this.active.set(turn.runId, activeEntry);

    try {
      const sandboxPolicy =
        turn.accessMode === "read"
          ? { type: "readOnly", networkAccess: false }
          : fullWrite
            ? { type: "dangerFullAccess" }
            : {
                type: "workspaceWrite",
                writableRoots: turn.frozenMaterialsOnly ? [] : (turn.extraWorkspaceDirs ?? []),
                networkAccess: false,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              };
      let started: Record<string, unknown> | null = null;
      let startErr: unknown;
      for (let attempt = 0; attempt <= WRITER_LOCK_RETRIES_MS.length; attempt++) {
        try {
          started = await server.request("turn/start", {
            threadId,
            input: [{ type: "text", text: turn.prompt, text_elements: [] }],
            cwd: turn.cwd,
            approvalPolicy: "never",
            sandboxPolicy,
            ...(turn.model ? { model: turn.model } : {}),
            ...(turn.effort ? { effort: turn.effort } : {}),
          });
          startErr = undefined;
          break;
        } catch (err) {
          startErr = err;
          if (!isActiveWriterError(err) || attempt === WRITER_LOCK_RETRIES_MS.length || server.dead || stoppedByUser) {
            break;
          }
          await sleep(WRITER_LOCK_RETRIES_MS[attempt]!);
        }
      }
      if (!started) throw startErr;
      const turnObj = object(started.turn);
      activeTurnId = typeof turnObj.id === "string" ? turnObj.id : null;
      activeEntry.ready = true;
      yield { kind: "turn_started" };

      let streamedDelta = false;
      let lastTokenUsage: Record<string, unknown> | null = null;
      let done = false;
      while (!done) {
        const n = await nextNotification(this.idleTimeoutMs);
        if (n.method === "__stopped") break;
        if (n.method === "__closed") {
          if (!stoppedByUser) throw new Error(String(n.params.message || "Codex app-server 连接中断"));
          break;
        }
        if (n.method === "item/agentMessage/delta" && typeof n.params.delta === "string") {
          streamedDelta = true;
          yield { kind: "text_delta", text: n.params.delta };
        } else if (
          (n.method === "item/reasoning/summaryTextDelta" || n.method === "item/reasoning/textDelta") &&
          typeof n.params.delta === "string"
        ) {
          yield { kind: "reasoning", text: n.params.delta };
        } else if (n.method === "item/started" || n.method === "item/completed") {
          const item = object(n.params.item);
          const itemType = String(item.type ?? "");
          if (itemType === "agentMessage" && n.method === "item/completed" && typeof item.text === "string") {
            if (!streamedDelta) yield { kind: "text_delta", text: item.text };
            else yield { kind: "message_break" };
            streamedDelta = false;
          } else if (["commandExecution", "fileChange", "mcpToolCall", "webSearch"].includes(itemType)) {
            yield { kind: n.method === "item/started" ? "tool_call" : "tool_result", text: JSON.stringify(item) };
            const output = String(item.aggregatedOutput || object(item.error).message || "");
            if (/blocked by policy|permission denied/i.test(output)) {
              yield { kind: "permission_denied", text: output };
            }
          }
        } else if (n.method === "thread/tokenUsage/updated") {
          lastTokenUsage = object(n.params.tokenUsage);
        } else if (n.method === "error" && !n.params.willRetry) {
          const errObj = object(n.params.error);
          yield problem(String(errObj.message || JSON.stringify(n.params)), !!turn.sessionRef);
        } else if (n.method === "turn/completed") {
          const completedTurn = object(n.params.turn);
          if (lastTokenUsage) {
            const total = object(lastTokenUsage.total);
            const last = object(lastTokenUsage.last);
            const ctxWin =
              typeof lastTokenUsage.modelContextWindow === "number" && lastTokenUsage.modelContextWindow > 0
                ? lastTokenUsage.modelContextWindow
                : undefined;
            const ctxTokens =
              typeof last.inputTokens === "number" && last.inputTokens > 0
                ? last.inputTokens
                : undefined;
            yield* usageEvents(
              {
                input_tokens: total.inputTokens,
                cached_input_tokens: total.cachedInputTokens,
                output_tokens: total.outputTokens,
                reasoning_output_tokens: total.reasoningOutputTokens,
              },
              undefined,
              {
                ...(ctxTokens ? { context_tokens: ctxTokens } : {}),
                ...(ctxWin ? { context_window: ctxWin } : {}),
              },
            );
          }
          const status = String(completedTurn.status ?? "");
          if (status === "failed") {
            const errObj = object(completedTurn.error);
            yield problem(String(errObj.message || "Codex failed"), !!turn.sessionRef);
          }
          done = true;
        }
      }
    } finally {
      this.active.delete(turn.runId);
      server.activeThreads.delete(threadId);
      if (!server.dead && server.activeThreads.size === 0) {
        server.idleTimer = setTimeout(() => {
          if (server.activeThreads.size === 0) {
            void server.kill();
          }
        }, WARM_IDLE_MS);
        server.idleTimer.unref?.();
      }
    }
  }

  invocation(turn: TurnInput) {
    const fullWrite = turn.accessMode === "write" && !turn.frozenMaterialsOnly && turn.fullAccess === true;
    const sandbox = turn.accessMode === "read" ? "read-only" : fullWrite ? "danger-full-access" : "workspace-write";
    const useClientPlugins = turn.accessMode === "write" && turn.allowClientPlugins === true;
    const args = ["exec", ...(useClientPlugins ? [] : ["--ignore-user-config", "--ignore-rules"]), "--sandbox", sandbox,
      "-c", 'approval_policy="never"', "-c", "sandbox_mode=" + JSON.stringify(sandbox)];
    if (turn.frozenMaterialsOnly) {
      args.push("--ephemeral", "--disable", "shell_tool", "--disable", "unified_exec", "-c", 'web_search="disabled"');
      for (const image of turn.images ?? []) args.push("--image", image.path);
    } else {
      args.push("-c", 'web_search="live"');
    }
    if (!turn.frozenMaterialsOnly && turn.extraWorkspaceDirs?.length) {
      for (const dir of turn.extraWorkspaceDirs) {
        if (dir && dir !== turn.cwd) args.push("--add-dir", dir);
      }
    }
    if (turn.effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(turn.effort));
    if (turn.model) args.push("--model", turn.model);
    if (turn.sessionRef) args.push("resume");
    args.push("--json", "--skip-git-repo-check");
    if (turn.sessionRef) args.push(turn.sessionRef);
    args.push("-");
    return { ...localCommand(this.command, args), cwd: turn.cwd, stdin: turn.prompt };
  }

  decoder(turn: TurnInput): Decoder {
    let hadText = false;
    let toolSteps = 0;
    let threadId: string | null = turn.sessionRef ?? null;
    const threadInputTotals = this.threadInputTotals;
    return { ready: false, terminal: false, parse(f) {
      const events: DriverEvent[] = [];
      if (f.type === "thread.started" && typeof f.thread_id === "string") {
        threadId = f.thread_id;
        if (typeof f.model === "string" && f.model.trim()) events.push({ kind: "actual_model", model: f.model });
        if (turn.sessionRef && turn.sessionRef !== f.thread_id) throw new SessionInvalidError("Codex 未恢复指定会话");
        events.push({ kind: "session_ref", ref: f.thread_id });
      }
      if (f.type === "turn.started") { this.ready = true; events.push({ kind: "turn_started" }); }
      if (f.type === "item.started" || f.type === "item.completed") {
        const item = object(f.item);
        if (item.type === "agent_message" && f.type === "item.completed" && typeof item.text === "string") {
          if (hadText) events.push({ kind: "message_break" });
          events.push({ kind: "text_delta", text: item.text }); hadText = true;
        } else if (item.type === "reasoning") {
          events.push({ kind: "reasoning", text: typeof item.text === "string" ? item.text : "" });
        } else if (["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(String(item.type))) {
          if (f.type === "item.completed") toolSteps += 1;
          events.push({ kind: f.type === "item.started" ? "tool_call" : "tool_result", text: JSON.stringify(item) });
          if (/blocked by policy|permission denied/i.test(String(item.aggregated_output || object(item.error).message || "")))
            events.push({ kind: "permission_denied", text: String(item.aggregated_output || object(item.error).message) });
        }
      }
      // Nonterminal error frames can announce a transport reconnect.
      if (f.type === "turn.failed" || (f.type === "error" && !/reconnecting/i.test(String(f.message)))) {
        events.push(problem(String(object(f.error).message || f.message || "Codex failed"), !!turn.sessionRef));
      }
      if (f.type === "turn.completed") {
        const u = object(f.usage);
        const rawInput =
          typeof u.input_tokens === "number" && u.input_tokens > 0 && Number.isSafeInteger(u.input_tokens)
            ? u.input_tokens
            : null;
        let estContextTokens: number | undefined;
        if (rawInput !== null) {
          const prevTotal = threadId ? (threadInputTotals.get(threadId) ?? 0) : 0;
          if (!turn.sessionRef || prevTotal > 0) {
            const turnDelta = rawInput >= prevTotal ? rawInput - prevTotal : rawInput;
            if (turnDelta > 0) {
              estContextTokens = Math.max(1, Math.round(turnDelta / (toolSteps + 1)));
            }
          }
          if (threadId) threadInputTotals.set(threadId, rawInput);
        }
        events.push(...usageEvents(f.usage, undefined, estContextTokens ? { context_tokens: estContextTokens } : undefined));
        this.terminal = true;
      }
      return events;
    } };
  }
}
