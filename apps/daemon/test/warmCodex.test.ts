import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexDriver } from "../src/drivers/codex.ts";
import type { DriverEvent } from "../src/drivers/types.ts";

async function collect(gen: AsyncIterable<DriverEvent>) {
  const out: DriverEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("CodexDriver persistent warm app-server", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeFakeCodex(dir: string) {
    const script = join(dir, "fake-codex.mjs");
    writeFileSync(
      script,
      `
import readline from "node:readline";
const isAppServer = process.argv.includes("app-server");
if (!isAppServer) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => { buf += c; });
  process.stdin.on("end", () => {
    console.log(JSON.stringify({ type: "thread.started", thread_id: "exec-thread-1", model: "gpt-test" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "EXEC_PID=" + process.pid + " " + buf.trim() } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } }));
  });
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let resumeAttempts = 0;
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } }));
    } else if (msg.method === "thread/start") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "app-thread-1" }, model: "gpt-6.2-sol" } }));
    } else if (msg.method === "thread/resume") {
      resumeAttempts++;
      if (msg.params.threadId === "busy-once-thread" && resumeAttempts === 1) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "thread busy-once-thread already has an active writer" } }));
        return;
      }
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId }, model: "gpt-6.2-sol" } }));
    } else if (msg.method === "turn/start") {
      const tid = msg.params.threadId;
      const text = msg.params.input?.[0]?.text ?? "";
      const sandboxType = msg.params.sandboxPolicy?.type ?? "";
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1", status: "inProgress", items: [] } } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: tid, turnId: "turn-1", itemId: "i1", delta: "APP_PID=" + process.pid + " SANDBOX=" + sandboxType + " " + text } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: tid, turnId: "turn-1", tokenUsage: { total: { totalTokens: 50000, inputTokens: 48000, cachedInputTokens: 40000, cacheWriteInputTokens: 0, outputTokens: 2000, reasoningOutputTokens: 100 }, last: { totalTokens: 12000, inputTokens: 11500, cachedInputTokens: 9000, cacheWriteInputTokens: 0, outputTokens: 500, reasoningOutputTokens: 50 }, modelContextWindow: 400000 } } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: "turn-1", status: "completed", items: [], error: null } } }));
    }
  });
}
`,
      "utf8",
    );
    return { node: script };
  }

  it("reuses a single warm app-server PID across turns, reports true last context_tokens, switches sandbox per turn, and bypasses on blind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-warm-codex-"));
    dirs.push(dir);
    const cwd = join(dir, "work");
    const driver = new CodexDriver(makeFakeCodex(dir));
    try {
      const ev1 = await collect(
        driver.runTurn({
          runId: "c1",
          cwd,
          accessMode: "read",
          warmProcess: true,
          sessionRef: null,
          systemPrompt: "",
          model: null,
          effort: null,
          prompt: "turn-one",
        }),
      );
      const t1 = ev1.flatMap((e) => (e.kind === "text_delta" ? [e.text] : [])).join("");
      const pid1 = /APP_PID=(\d+)/.exec(t1)?.[1];
      expect(pid1).toBeTruthy();
      expect(t1).toContain("SANDBOX=readOnly");
      const usage1 = ev1.find((e) => e.kind === "usage");
      expect(usage1 && usage1.kind === "usage" ? usage1.usage.context_tokens : null).toBe(11500);
      expect(usage1 && usage1.kind === "usage" ? usage1.usage.context_window : null).toBe(400000);

      // Turn 2: resume with write access + allowClientPlugins -> MUST reuse exact same single app-server PID and switch sandboxPolicy!
      const ev2 = await collect(
        driver.runTurn({
          runId: "c2",
          cwd,
          accessMode: "write",
          allowClientPlugins: true,
          warmProcess: true,
          sessionRef: "app-thread-1",
          systemPrompt: "",
          model: null,
          effort: null,
          prompt: "turn-two",
        }),
      );
      const t2 = ev2.flatMap((e) => (e.kind === "text_delta" ? [e.text] : [])).join("");
      const pid2 = /APP_PID=(\d+)/.exec(t2)?.[1];
      expect(pid2).toBe(pid1);
      expect(t2).toContain("SANDBOX=workspaceWrite");

      // Turn 2a: fullAccess write turn -> MUST switch sandboxPolicy to dangerFullAccess on same warm server!
      const ev2a = await collect(
        driver.runTurn({
          runId: "c2a",
          cwd,
          accessMode: "write",
          fullAccess: true,
          warmProcess: true,
          sessionRef: "app-thread-1",
          systemPrompt: "",
          model: null,
          effort: null,
          prompt: "turn-full-access",
        }),
      );
      const t2a = ev2a.flatMap((e) => (e.kind === "text_delta" ? [e.text] : [])).join("");
      expect(/APP_PID=(\d+)/.exec(t2a)?.[1]).toBe(pid1);
      expect(t2a).toContain("SANDBOX=dangerFullAccess");

      // Turn 2b: transient "already has an active writer" error -> MUST retry cleanly and succeed!
      const ev2b = await collect(
        driver.runTurn({
          runId: "c2b",
          cwd,
          accessMode: "read",
          warmProcess: true,
          sessionRef: "busy-once-thread",
          systemPrompt: "",
          model: null,
          effort: null,
          prompt: "retry-ok",
        }),
      );
      const t2b = ev2b.flatMap((e) => (e.kind === "text_delta" ? [e.text] : [])).join("");
      expect(t2b).toContain("retry-ok");

      // Turn 3: blind mode (frozenMaterialsOnly) -> MUST bypass warm app-server and use clean one-shot codex exec!
      const ev3 = await collect(
        driver.runTurn({
          runId: "c3",
          cwd,
          accessMode: "read",
          warmProcess: true,
          frozenMaterialsOnly: true,
          sessionRef: null,
          systemPrompt: "",
          model: null,
          effort: null,
          prompt: "blind-q",
        }),
      );
      const t3 = ev3.flatMap((e) => (e.kind === "text_delta" ? [e.text] : [])).join("");
      expect(t3).toContain("EXEC_PID=");
    } finally {
      await driver.dispose();
    }
  }, 20_000);
});
