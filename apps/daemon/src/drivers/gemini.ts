import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parsePinnedGeminiEffort, type RunUsage } from "@myai/shared/contracts";
import { usageEvents } from "./usage.ts";
import type { ProviderCapabilities } from "@myai/shared/capabilities";
import { LocalDriver, childEnv, localCommand, object, array, problem, type Decoder } from "./spawn.ts";
import { SessionInvalidError, SessionUnconfirmedError, type DriverEvent, type TurnInput } from "./types.ts";

const WARM_IDLE_MS = 15 * 60 * 1000;
const MAX_WARM_WORKERS = 4;
function modelPinsEffort(model?: string | null) {
  return parsePinnedGeminiEffort(model) !== null;
}

class WarmAgyWorker {
  readonly child: ChildProcessWithoutNullStreams;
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
  private readonly killTree: (pid: number) => Promise<void>;
  private stopping: Promise<void> | undefined;

  constructor(
    file: string,
    args: string[],
    cwd: string,
    env: Record<string, string | undefined>,
    killTree: (pid: number) => Promise<void>,
  ) {
    this.killTree = killTree;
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

export class GeminiDriver extends LocalDriver {
  readonly capabilities: ProviderCapabilities = { allowAutoParticipate: false, canAccessLocalFiles: true, authKind: "local_cli", canSelectModelPerTurn: true, supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    canResumeSession: true, supportsPerTurnSystemPrompt: false, canEnforceReadOnly: false, canStopMidTurn: true, reportsUsageLimitResetAt: false };
  // Antigravity CLI (`agy`) truncates the tail of oversized single-turn user prompts (~185 KB UTF-8),
  // which would silently drop the newest triggering message. Keep total prompts well below that cliff.
  readonly maxPromptBytes = 110 * 1024;
  private readonly warmPool = new Map<string, WarmAgyWorker>();
  private readonly allWorkers = new Set<WarmAgyWorker>();

  private addDirsForTurn(turn: TurnInput, fullWrite: boolean): string[] {
    if (turn.frozenMaterialsOnly) return [];
    const dirs = [
      ...(turn.extraWorkspaceDirs ?? []),
      ...(fullWrite ? [] : [...(turn.extraReadableDirs ?? []), ...(turn.images ?? []).map((img) => dirname(img.path))]),
    ];
    return [...new Set(dirs.filter((d) => d && d !== "." && d !== turn.cwd))];
  }

  invocation(turn: TurnInput) {
    const fullWrite = turn.accessMode === "write" && !turn.frozenMaterialsOnly && (turn.fullAccess ?? turn.allowWriteBash !== false);
    const args = ["--print=", "--input-format", "stream-json", "--output-format", "stream-json",
      "--disable-slash-commands"];
    if (fullWrite) {
      args.push("--mode", "auto", "--dangerously-skip-permissions");
    } else {
      args.push("--sandbox", "--mode", turn.accessMode === "read" ? "plan" : "auto");
    }
    for (const dir of this.addDirsForTurn(turn, fullWrite)) {
      args.push("--add-dir", dir);
    }
    if (turn.sessionRef) args.push("--conversation", turn.sessionRef);
    if (turn.model) args.push("--model", turn.model);
    if (turn.effort && !modelPinsEffort(turn.model)) args.push("--effort", turn.effort);
    const prompt = turn.frozenMaterialsOnly && turn.images?.length
      ? [turn.prompt, ...turn.images.map(img => img.id + " = " + img.path)].join("\n") : turn.prompt;
    const stdin = JSON.stringify({ event: "user", message: { role: "user", content: prompt } }) + "\n";
    return { ...localCommand(this.command, args), cwd: turn.cwd, stdin };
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
    if (!turn.warmProcess) {
      yield* super.runTurn(turn);
      return;
    }
    const call = this.invocation(turn);
    if (call.cwd) await mkdir(call.cwd, { recursive: true });
    const effectiveEffort = modelPinsEffort(turn.model) ? "" : (turn.effort ?? "");
    const fullWrite = turn.accessMode === "write" && !turn.frozenMaterialsOnly && (turn.fullAccess ?? turn.allowWriteBash !== false);
    const extraDirs = this.addDirsForTurn(turn, fullWrite);
    const baseKey = JSON.stringify([turn.cwd, turn.accessMode, fullWrite, turn.model ?? "", effectiveEffort, extraDirs]);
    const lookupKey = turn.sessionRef ? `${baseKey}\0${turn.sessionRef}` : null;
    const existing = lookupKey ? this.warmPool.get(lookupKey) : undefined;
    const compatible =
      existing &&
      !existing.busy &&
      !existing.dead &&
      existing.initialized &&
      turn.sessionRef !== null &&
      existing.sessionRef === turn.sessionRef;
    let worker: WarmAgyWorker;
    let activePoolKey: string | null = null;
    if (compatible && lookupKey) {
      worker = existing;
      activePoolKey = lookupKey;
      this.warmPool.delete(lookupKey);
      this.warmPool.set(lookupKey, worker);
    } else {
      if (existing && !existing.busy && lookupKey) {
        this.warmPool.delete(lookupKey);
        await existing.kill();
      }
      worker = new WarmAgyWorker(
        call.file,
        call.args,
        call.cwd ?? turn.cwd,
        childEnv(this.apiKeyEnvs),
        (pid) => this.killWindowsTree(pid),
      );
      this.allWorkers.add(worker);
      worker.child.once("close", () => this.allWorkers.delete(worker));
    }

    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = undefined;
    }
    worker.busy = true;
    const parser = this.decoder(turn);
    if (worker.initialized) parser.ready = true;
    let stoppedByUser = false;
    let completed = false;
    let confirmedSessionRef: string | null = worker.initialized ? worker.sessionRef : null;
    const activeEntry = {
      ready: parser.ready,
      stop: async () => {
        stoppedByUser = true;
        if (activePoolKey && this.warmPool.get(activePoolKey) === worker) this.warmPool.delete(activePoolKey);
        await worker!.kill();
      },
    };
    this.active.set(turn.runId, activeEntry);

    try {
      // A stop that arrived before the entry existed; finally discards the worker.
      if (this.takePendingStop(turn.runId)) return;
      worker.child.stdin.write(call.stdin);
      if (worker.initialized) {
        yield { kind: "turn_started" };
        // A reused worker does not repeat init. Keep the confirmed identity on each run.
        if (confirmedSessionRef) yield { kind:"session_ref", ref:confirmedSessionRef };
      }
      while (!parser.terminal) {
        const line = await worker.nextLine(this.idleTimeoutMs);
        if (line === null) {
          if (stoppedByUser) break;
          if (/rejected: blocked by policy|permission denied/i.test(worker.stderr)) {
            yield { kind: "permission_denied", text: worker.stderr };
            break;
          }
          throw new Error(worker.stderr.trim() || "Antigravity 常驻进程意外退出");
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
      this.active.delete(turn.runId);
      worker.busy = false;
      const validSession =
        confirmedSessionRef !== null &&
        (turn.sessionRef === null || confirmedSessionRef === turn.sessionRef);
      if (!completed || worker.dead || !validSession || !confirmedSessionRef) {
        if (activePoolKey && this.warmPool.get(activePoolKey) === worker) this.warmPool.delete(activePoolKey);
        await worker.kill();
        this.allWorkers.delete(worker);
      } else {
        const storeKey = `${baseKey}\0${confirmedSessionRef}`;
        if (activePoolKey && activePoolKey !== storeKey && this.warmPool.get(activePoolKey) === worker) {
          this.warmPool.delete(activePoolKey);
        }
        const prev = this.warmPool.get(storeKey);
        if (prev && prev !== worker && !prev.busy) {
          this.warmPool.delete(storeKey);
          void prev.kill().finally(() => this.allWorkers.delete(prev));
        }
        this.warmPool.delete(storeKey);
        this.warmPool.set(storeKey, worker);
        if (this.warmPool.size > MAX_WARM_WORKERS) {
          for (const [oldKey, oldWorker] of this.warmPool.entries()) {
            if (oldWorker !== worker && !oldWorker.busy) {
              this.warmPool.delete(oldKey);
              void oldWorker.kill().finally(() => this.allWorkers.delete(oldWorker));
              if (this.warmPool.size <= MAX_WARM_WORKERS) break;
            }
          }
        }
        const current = worker;
        current.idleTimer = setTimeout(() => {
          if (!current.busy && this.warmPool.get(storeKey) === current) {
            this.warmPool.delete(storeKey);
            void current.kill().finally(() => this.allWorkers.delete(current));
          }
        }, WARM_IDLE_MS);
        current.idleTimer.unref?.();
      }
    }
  }

  decoder(turn: TurnInput): Decoder {
    let previousStep: unknown;
    let lastStepContextTokens: number | undefined;
    // result.usage is conversation-wide. A step can be streamed more than once.
    const steps=new Map<number,RunUsage>();
    let incomplete=false;
    const ensureSessionConfirmed = (ready: boolean) => {
      if (ready) return;
      throw new SessionUnconfirmedError(
        turn.sessionRef ? "agy 未确认恢复指定会话（缺少 init）" : "agy 未返回会话初始化帧 (init)",
      );
    };
    return { ready: false, terminal: false, parse(f) {
      const events: DriverEvent[] = [];
      if (f.event === "init" && typeof f.conversation_id === "string") {
        const initModel = typeof f.model === "string" && f.model.trim()
          ? f.model
          : typeof object(f.init).model === "string" && String(object(f.init).model).trim()
            ? String(object(f.init).model)
            : "";
        if (initModel) events.push({ kind: "actual_model", model: initModel });
        this.ready = true;
        if (turn.sessionRef && turn.sessionRef !== f.conversation_id) throw new SessionInvalidError("agy 未恢复指定会话");
        events.push({ kind: "session_ref", ref: f.conversation_id });
      }
      if (f.event === "step_update") {
        ensureSessionConfirmed(this.ready);
        const step = object(f.step_update);
        const stepUsage = object(step.usage);
        if(step.state==="DONE" && (step.step_type==="agent_response" || step.usage)){
          const reading=usageEvents(stepUsage)[0];
          const index=step.step_index;
          if(typeof index==="number" && Number.isSafeInteger(index) && index>=0 && reading?.kind==="usage" &&
              reading.usage.input_tokens!==undefined && reading.usage.output_tokens!==undefined){
            steps.set(index,reading.usage);
          } else incomplete=true;
        }
        if (typeof stepUsage.input_tokens === "number" && Number.isSafeInteger(stepUsage.input_tokens) && stepUsage.input_tokens >= 0) {
          const cached = typeof stepUsage.cache_read_tokens === "number" && Number.isSafeInteger(stepUsage.cache_read_tokens) && stepUsage.cache_read_tokens >= 0
            ? stepUsage.cache_read_tokens : 0;
          const totalStepIn = stepUsage.input_tokens + cached;
          if (totalStepIn > 0) lastStepContextTokens = totalStepIn;
        }
        if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
          if (previousStep !== undefined && previousStep !== step.step_index) events.push({ kind: "message_break" });
          events.push({ kind: "text_delta", text: step.text_delta }); previousStep = step.step_index;
        }
        if (step.step_type === "thinking" || step.step_type === "reasoning" || step.step_type === "thought") {
          const text = typeof step.text_delta === "string" ? step.text_delta : (typeof step.text === "string" ? step.text : "");
          events.push({ kind: "reasoning", text });
        }
        if (step.step_type === "tool") {
          events.push({ kind: step.state === "ACTIVE" ? "tool_call" : "tool_result", text: JSON.stringify(step.tool_info) });
          const reason = object(object(step.tool_info).error).message;
          if (typeof reason === "string" && /permission|denied/i.test(reason)) events.push({ kind: "permission_denied", text: reason });
        }
      }
      if (f.event === "error") {
        const rawErr = JSON.stringify(f.error ?? f);
        if (/permission|denied/i.test(rawErr)) events.push({ kind: "permission_denied", text: rawErr });
        else events.push(problem(rawErr, !!turn.sessionRef));
      }
      if (f.event === "result") {
        const result = object(f.result);
        if (result.status === "SUCCESS" || (turn.accessMode === "write" && !this.ready)) {
          ensureSessionConfirmed(this.ready);
        }
        const totals=usageEvents(result.usage)[0];
        const total=totals?.kind==="usage"?totals.usage:undefined;
        const usage:RunUsage={};
        if(lastStepContextTokens)usage.context_tokens=lastStepContextTokens;
        if(total?.cost_usd!==undefined)usage.cost_usd=total.cost_usd;
        if(!turn.sessionRef && total && (!steps.size || (total.input_tokens!==undefined && total.output_tokens!==undefined))){
          Object.assign(usage,total,{usage_scope:"turn"});
        }else if(steps.size && !incomplete){
          for(const key of ["input_tokens","cached_input_tokens","output_tokens","reasoning_tokens"] as const){
            const values=[...steps.values()].map(s=>s[key]);
            if(values.every(n=>n!==undefined)){
              const sum=values.reduce((a,b)=>a+b,0);
              if(Number.isSafeInteger(sum))usage[key]=sum;
            }
          }
          usage.usage_scope="turn";
        }
        // A resumed result without complete steps needs the previous persisted reading.
        if(total || Object.keys(usage).length)events.push({kind:"usage",usage,...(total?{agyTotal:total}:{})});
        this.terminal = true;
        const denials = array(result.denied_actions);
        for (const denial of denials) events.push({ kind: "permission_denied", text: JSON.stringify(denial) });
        const rawResult = JSON.stringify(result);
        const rawErrField = JSON.stringify(result.error ?? result.message ?? "");
        const isPermissionFailure = denials.length > 0 || (result.status !== "SUCCESS" && /permission|denied/i.test(rawErrField));
        if (result.status !== "SUCCESS") {
          if (isPermissionFailure) {
            if (denials.length === 0) events.push({ kind: "permission_denied", text: rawErrField });
            if (typeof result.response === "string" && result.response) events.push({ kind: "final_text", text: result.response });
          } else {
            events.push(problem(rawResult, !!turn.sessionRef));
          }
        } else if (typeof result.response === "string") {
          events.push({ kind: "final_text", text: result.response });
        }
      }
      return events;
    } };
  }
}
