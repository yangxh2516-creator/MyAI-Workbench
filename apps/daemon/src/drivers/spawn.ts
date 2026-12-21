import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { DriverAdapter, DriverEvent, TurnInput } from "./types.ts";
import { SessionInvalidError } from "./types.ts";

import type { Config } from "../config.ts";
export function apiKeyEnvs(config:Config) {
  return Object.values(config.agents).flatMap(agent => "apiKeyEnv" in agent && agent.apiKeyEnv ? [agent.apiKeyEnv] : []);
}
export function childEnv(extra:readonly string[]) {
  const omit = new Set(["DEEPSEEK_API_KEY","MOONSHOT_API_KEY","KIMI_API_KEY","GEMINI_API_KEY",...extra].map(s => s.toUpperCase()));
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !omit.has(name.toUpperCase())));
}

export const exec = promisify(execFile);
export type LocalCommand = string | { node: string };

const WINDOWS_BATCH_RE = /\.(?:cmd|bat)$/i;
const NPM_CMD_SHIM_RE = /"(?:%_prog%|%~?dp0\\node\.exe|node)"\s+"%dp0%[\\/]([^"]+)"\s+%\*/i;

function resolveWindowsNpmCmdShim(command: string): { file: string; script: string } | null {
  try {
    const info = statSync(command);
    if (!info.isFile() || info.size > 8192) return null;
    const content = readFileSync(command, "utf8");
    const match = NPM_CMD_SHIM_RE.exec(content);
    if (!match?.[1]) return null;
    const baseDir = dirname(command);
    const script = resolve(baseDir, match[1]);
    if (!existsSync(script) || !statSync(script).isFile()) return null;
    const localNode = join(baseDir, "node.exe");
    const file = existsSync(localNode) && statSync(localNode).isFile() ? localNode : process.execPath;
    return { file, script };
  } catch {
    return null;
  }
}

export function localCommand(command: LocalCommand, args: string[]) {
  if (typeof command !== "string") {
    return { file: process.execPath, args: [command.node, ...args] };
  }
  if (process.platform === "win32" && WINDOWS_BATCH_RE.test(command)) {
    const shim = resolveWindowsNpmCmdShim(command);
    if (shim) return { file: shim.file, args: [shim.script, ...args] };
    throw new Error(
      "不支持直接通过通用批处理脚本（.cmd/.bat）启动本地 CLI；请改用原生 .exe 可执行文件或标准 npm 安装生成的 .cmd 启动脚本",
    );
  }
  return { file: command, args };
}
export type Frame = Record<string, unknown>;
export function object(value: unknown): Frame {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Frame : {};
}
export function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

export async function* lines(chunks: AsyncIterable<Buffer>) {
  const utf8 = new StringDecoder("utf8");
  let pending = "";
  for await (const chunk of chunks) {
    const parts = (pending + utf8.write(chunk)).split("\n");
    pending = parts.pop()!;
    for (const line of parts) yield line.replace(/\r$/, "");
  }
  pending += utf8.end();
  if (pending) yield pending;
}

export function problem(message: string, resume: boolean): DriverEvent {
  if (/\b(?:429|TPM|RPM)\b|too many requests|insufficient_quota|billing[_ ]hard[_ ]limit|credit balance.{0,24}(?:low|exhaust|empty)|exceeded.{0,32}quota|quota.{0,32}(?:exceed|exhaust|limit)|(?:rate|usage)[ _-]?limit/i.test(message))
    return { kind: "usage_limit", text: message };
  if (resume && /(?:conversation|session|thread|rollout).{0,120}(?:not found|does not exist|missing)|no (?:conversation|session|thread|rollout) found/i.test(message))
    throw new SessionInvalidError(message);
  throw new Error(message);
}

export interface Decoder {
  ready: boolean;
  terminal: boolean;
  omitRaw?(frame: Frame): boolean;
  parse(frame: Frame): DriverEvent[];
}
interface Invocation { file: string; args: string[]; stdin: string; cwd?: string }
interface Active { ready: boolean; stop: () => Promise<void> }

export abstract class ProcessDriver implements DriverAdapter {
  // 0 disables the no-output watchdog: long tool calls (builds, scripts, training)
  // can stay silent for hours. Process exit is still detected via "close".
  idleTimeoutMs = 0;
  protected processEnv(_turn?: TurnInput): NodeJS.ProcessEnv { return childEnv(this.apiKeyEnvs); }
  apiKeyEnvs: string[] = [];
  abstract readonly capabilities: DriverAdapter["capabilities"];
  protected readonly active = new Map<string, Active>();
  // Stop requests that arrive before a turn has registered its active entry
  // (e.g. while a warm server handshakes). runTurn consumes them at its checkpoints.
  protected readonly pendingStops = new Set<string>();
  protected takePendingStop(id: string) { return this.pendingStops.delete(id); }
  abstract invocation(turn: TurnInput): Invocation;
  abstract decoder(turn: TurnInput): Decoder;
  abstract health(): ReturnType<DriverAdapter["health"]>;
  protected async stopRemote(_id: string) {}
  protected async killWindowsTree(pid: number) {
    await exec("taskkill.exe", ["/PID", String(pid), "/T", "/F"],
      { env:childEnv(this.apiKeyEnvs), windowsHide:true, timeout:10000 });
  }
  isTurnReady(id: string) { return this.active.get(id)?.ready === true; }
  // Stopping is allowed before the CLI reports ready: with the no-output watchdog
  // disabled, a CLI stuck during startup would otherwise be unstoppable.
  async stopTurn(id: string) {
    const turn = this.active.get(id);
    if (turn) await turn.stop();
    else this.pendingStops.add(id);
  }

  async *runTurn(turn: TurnInput): AsyncGenerator<DriverEvent> {
    if (this.takePendingStop(turn.runId)) return;
    const call = this.invocation(turn);
    if (call.cwd) await mkdir(call.cwd, { recursive: true });
    const parser = this.decoder(turn);
    const child = spawn(call.file, call.args, { env:this.processEnv(turn), cwd: call.cwd, shell: false, detached:process.platform !== "win32", windowsHide: true, stdio: "pipe" });
    let spawnError: Error | undefined;
    child.on("error", error => { spawnError = error; });
    const closed = new Promise<number | null>(resolve => child.once("close", resolve));
    let stderr = "";
    const diagnostics = new StringDecoder("utf8");
    let stopping: Promise<void> | undefined;
    const stopLocal = async () => {
      child.stdout.destroy();
      child.stderr.destroy();
      const hasExited = () => child.exitCode !== null || child.signalCode !== null;
      if (child.pid && (process.platform !== "win32" || !hasExited())) {
        if (process.platform === "win32") {
          try { await this.killWindowsTree(child.pid); }
          catch {
            // taskkill may fail after part of the tree has already exited.
            if (!hasExited()) {
              try { child.kill(); } catch { /* Check the actual process state below. */ }
              let timer: NodeJS.Timeout | undefined;
              try {
                await Promise.race([closed, new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })]);
              } finally { clearTimeout(timer); }
              if (!hasExited()) throw new Error("无法终止 CLI 主进程，请检查进程状态和权限");
            }
            return;
          }
        } else {
          try { process.kill(-child.pid,"SIGKILL"); }
          catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
        }
      }
      await closed;
    };
    const terminate = async () => {
      try { await this.stopRemote(turn.runId); }
      finally { await stopLocal(); }
    };
    const state = { ready: false, stop: () => stopping ??= terminate() };
    this.active.set(turn.runId, state);
    // A stop may have landed during the awaits above (mkdir) before the entry existed.
    if (this.takePendingStop(turn.runId)) void state.stop().catch(error => { spawnError = error; });
    const timeoutError = new Error("CLI 无输出超时（" + this.idleTimeoutMs + " ms）");
    let timedOut = false;
    const timer = this.idleTimeoutMs > 0 ? setTimeout(() => {
      if (stopping) return;
      timedOut = true;
      void state.stop().catch(error => { spawnError = error; });
    },this.idleTimeoutMs) : undefined;
    const activity = () => { if (!timedOut) timer?.refresh(); };
    child.stdout.on("data",activity);
    child.stderr.on("data",(bytes:Buffer) => {
      activity();
      stderr = (stderr + diagnostics.write(bytes)).slice(-4000);
    });
    child.once("close",() => clearTimeout(timer));
    let exited = false;
    let sawPermissionDenied = false;
    try {
      child.stdin.on("error", e => { if ((e as NodeJS.ErrnoException).code !== "EPIPE") spawnError = e; });
      child.stdin.end(call.stdin, "utf8");
      for await (const line of lines(child.stdout.iterator({ destroyOnReturn: false }))) {
        let frame: Frame;
        try { frame = object(JSON.parse(line)); }
        catch { yield { kind: "raw", text: line }; continue; }
        // Keep the original frame even when its decoded contents fail isolation checks.
        if (!parser.omitRaw?.(frame)) yield { kind: "raw", text: line };
        const events = parser.parse(frame);
        state.ready = parser.ready;
        for (const event of events) {
          if (event.kind === "permission_denied") sawPermissionDenied = true;
          yield event;
        }
      }
      const code = await closed;
      exited = true;
      if (timedOut) throw timeoutError;
      if (spawnError) throw spawnError;
      if (stopping) return;
      if (code !== 0) {
        if (sawPermissionDenied && parser.terminal) return;
        if (/rejected: blocked by policy|permission denied/i.test(stderr)) {
          if (!sawPermissionDenied) yield { kind: "permission_denied", text: stderr };
          return;
        }
        yield problem(stderr || "CLI exit " + code, !!turn.sessionRef);
        return;
      }
      if (/rejected: blocked by policy|permission denied/i.test(stderr)) yield { kind: "permission_denied", text: stderr };
      if (!parser.terminal) { yield problem(stderr || "CLI exited without a terminal event", !!turn.sessionRef); }
    } catch (err) {
      if (timedOut) throw timeoutError;
      // Stopping destroys stdout mid-iteration ("Premature close"); that is a requested stop, not a failure.
      if (stopping) return;
      throw err;
    } finally {
      clearTimeout(timer);
      try { if ((!exited || timedOut) && child.pid) await state.stop(); }
      finally { this.active.delete(turn.runId); this.pendingStops.delete(turn.runId); }
    }
  }
}

export abstract class LocalDriver extends ProcessDriver {
  constructor(protected readonly command: LocalCommand) { super(); }
  async health() {
    const path = typeof this.command === "string" ? this.command : this.command.node;
    const commandAvailable = await access(path).then(() => true, () => false);
    return { commandAvailable, filesReachable: null };
  }
}
