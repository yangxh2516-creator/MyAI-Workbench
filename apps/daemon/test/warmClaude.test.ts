import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalClaudeDriver } from "../src/drivers/claude.ts";
import type { DriverEvent } from "../src/drivers/types.ts";

async function collect(gen: AsyncIterable<DriverEvent>) {
  const out: DriverEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("LocalClaudeDriver warm persistent worker", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeFakeClaude(dir: string) {
    const script = join(dir, "fake-claude.mjs");
    writeFileSync(
      script,
      `
import readline from "node:readline";
const isStreamInput = process.argv.includes("--input-format") && process.argv.includes("stream-json");
const sid = "claude-sess-1";
if (!isStreamInput) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => { buf += c; });
  process.stdin.on("end", () => {
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid, tools: [] }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "PID=" + process.pid + " ONESHOT=" + buf.trim() }));
  });
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let sentInit = false;
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (!sentInit) {
      sentInit = true;
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid, tools: [] }));
    }
    const text = typeof msg.message?.content === "string" ? msg.message.content : "";
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "PID=" + process.pid + " WARM=" + text }));
  });
}
`,
      "utf8",
    );
    return { node: script };
  }

  it("reuses the same PID across compatible turns, restarts on permission change, bypasses on blind, and cleans up on dispose()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-warm-claude-"));
    dirs.push(dir);
    const cwd = join(dir, "work");
    const cmd = makeFakeClaude(dir);
    const driver = new LocalClaudeDriver(cmd);
    try {
      // Turn 1: cold start warm worker
      const ev1 = await collect(
        driver.runTurn({
          runId: "r1",
          cwd,
          accessMode: "read",
          warmProcess: true,
          sessionRef: null,
          systemPrompt: "",
          model: null,
          effort: null,
          prompt: "hello-1",
        }),
      );
      const text1 = ev1.find((e) => e.kind === "final_text")?.text ?? "";
      const pid1 = /PID=(\d+)/.exec(text1)?.[1];
      expect(pid1).toBeTruthy();

      // Turn 2: same room, sessionRef, accessMode -> MUST reuse exact same PID!
      const ev2 = await collect(
        driver.runTurn({
          runId: "r2",
          cwd,
          accessMode: "read",
          warmProcess: true,
          sessionRef: "claude-sess-1",
          systemPrompt: "",
          model: null,
          effort: null,
          prompt: "hello-2",
        }),
      );
      const text2 = ev2.find((e) => e.kind === "final_text")?.text ?? "";
      const pid2 = /PID=(\d+)/.exec(text2)?.[1];
      expect(pid2).toBe(pid1);

      // Turn 3: permission change (read -> write) -> MUST start a fresh worker with a new PID!
      const ev3 = await collect(
        driver.runTurn({
          runId: "r3",
          cwd,
          accessMode: "write",
          warmProcess: true,
          sessionRef: "claude-sess-1",
          systemPrompt: "",
          model: null,
          effort: null,
          prompt: "hello-3",
        }),
      );
      const text3 = ev3.find((e) => e.kind === "final_text")?.text ?? "";
      const pid3 = /PID=(\d+)/.exec(text3)?.[1];
      expect(pid3).toBeTruthy();
      expect(pid3).not.toBe(pid1);

      // Turn 4: frozenMaterialsOnly (真盲评) -> MUST use clean one-shot process (NOT warm worker)
      const ev4 = await collect(
        driver.runTurn({
          runId: "r4",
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
      const text4 = ev4.find((e) => e.kind === "final_text")?.text ?? "";
      expect(text4).toContain("ONESHOT=");
    } finally {
      await driver.dispose();
    }
  }, 20_000);
});
