import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/db/store.ts";
import { CodexDriver } from "../src/drivers/codex.ts";
import type { DriverEvent } from "../src/drivers/types.ts";
import { loadConfig } from "../src/config.ts";
import { providersFromConfig } from "../src/drivers/index.ts";
import { buildContext } from "../src/orchestrator/context.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { saveAttachment } from "../src/attachments.ts";

async function collect(gen: AsyncIterable<DriverEvent>) {
  const out: DriverEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("CodexDriver persistent warm app-server", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeFakeCodex(dir: string) {
    const script = join(dir, "fake-codex.mjs");
    writeFileSync(
      script,
      `
import readline from "node:readline";
if (process.env.MYAI_CODEX_HOME && (process.env.CODEX_HOME !== process.env.MYAI_CODEX_HOME || process.env.CODEX_SQLITE_HOME)) process.exit(42);
const isAppServer = process.argv.includes("app-server");
if (!process.argv.includes("tool_output_token_limit=1600")) process.exit(2);
if (!isAppServer) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => { buf += c; });
  process.stdin.on("end", () => {
    const resumed = process.argv.includes("resume");
    console.log(JSON.stringify({ type: "thread.started", thread_id: "exec-thread-1", model: "gpt-test" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "EXEC_PID=" + process.pid + " RESUMED=" + resumed + " " + buf.trim() } }));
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
      if (msg.params?.ephemeral !== false) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "expected ephemeral=false" } }));
        return;
      }
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "app-thread-1" }, model: "gpt-6.2-sol" } }));
    } else if (msg.method === "thread/resume") {
      resumeAttempts++;
      if (msg.params.threadId === "busy-once-thread" && resumeAttempts === 1) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "thread busy-once-thread already has an active writer" } }));
        return;
      }
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId }, model: "gpt-6.2-sol" } }));
    } else if (msg.method === "turn/steer") {
      const { threadId, expectedTurnId, input } = msg.params;
      const ok = threadId === "app-thread-1" && expectedTurnId === "turn-1" && input[0].type === "text" &&
        (!input[0].text.includes("随附图片") || (input.length===2 && input[1].type==="localImage" && input[1].path.endsWith(".png")));
      const extra = input[0].text;
      if (extra !== "bad_ack") {
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", itemId: "i2", delta: "received " + extra } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } }));
      }
      setTimeout(() => console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: ok && extra !== "bad_ack" ? "turn-1" : "other" } })), 50);
    } else if (msg.method === "turn/start") {
      const tid = msg.params.threadId;
      const text = (msg.params.input?.[0]?.text ?? "") + " EFFORT=" + msg.params.effort;
      const sandboxType = msg.params.sandboxPolicy?.type ?? "";
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1", status: "inProgress", items: [] } } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: tid, turnId: "turn-1", itemId: "i1", delta: "APP_PID=" + process.pid + " SANDBOX=" + sandboxType + " " + text } }));
      if (text.includes("WAIT_FOR_STEER")) return;
      if (text.startsWith("turn-one")) {
        const emit = (method,item) => console.log(JSON.stringify({method,params:{threadId:tid,turnId:"turn-1",item}}));
        emit("item/completed",{type:"agentMessage",id:"i1",text:"already streamed",phase:"commentary"});
        const image = {type:"imageGeneration",id:"pic",status:"completed",result:"synthetic"};
        emit("item/started", {...image, id:"not-done"});
        emit("item/completed", image);
        emit("item/completed", image);
        emit("item/completed", {...image, id:"error", status:"failed"});
        console.log(JSON.stringify({method:"item/completed",params:{threadId:tid,turnId:"previous",item:{...image,id:"old"}}}));
        emit("item/started",{type:"contextCompaction",id:"context"});
        emit("item/completed",{type:"contextCompaction",id:"context"});
        emit("item/started",{type:"agentMessage",id:"i2",phase:"final_answer"});
        emit("item/completed",{type:"agentMessage",id:"i2",text:"done"});
      }
      if (text.startsWith("turn-one") || text.startsWith("turn-two")) {
        const item = { type:"commandExecution", status:"completed", exitCode:0, aggregatedOutput:"if (/blocked by policy|permission denied/i.test(output))" };
        const send = method => console.log(JSON.stringify({method,params:{threadId:tid,turnId:"turn-1",item}}));
        send("item/completed");
        if (text.startsWith("turn-two")) {
          Object.assign(item,{status:"failed",exitCode:1,aggregatedOutput:"Access is denied."});
          send("item/started");
          send("item/completed");
        }
      }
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
          collectGeneratedImages: true,
          cwd,
          accessMode: "read",
          warmProcess: true,
          sessionRef: null,
          systemPrompt: "",
          model: null,
          effort: "persistent",
          prompt: "turn-one",
        }),
      );
      expect(ev1.filter(e=>e.kind==="context_compaction").map(e=>e.active)).toEqual([true,false]);
      expect(ev1.filter(e=>e.kind==="generated_image")).toEqual([{kind:"generated_image",data:"synthetic"}]);
      expect(ev1.filter(e=>e.kind==="message_break").map(e=>e.phase)).toEqual(["commentary","final_answer"]);
      const t1 = ev1.flatMap((e) => (e.kind === "text_delta" ? [e.text] : [])).join("");
      const pid1 = /APP_PID=(\d+)/.exec(t1)?.[1];
      expect(pid1).toBeTruthy();
      expect(t1).toContain("EFFORT=persistent");
      expect(t1).toContain("SANDBOX=readOnly");
      expect(ev1.filter(e => e.kind === "permission_denied")).toHaveLength(0);
      const usage1 = ev1.find((e) => e.kind === "usage");
      expect(usage1 && usage1.kind === "usage" ? usage1.usage.context_tokens : null).toBe(11500);
      expect(usage1 && usage1.kind === "usage" ? usage1.usage.context_window : null).toBe(400000);
      expect(usage1).toMatchObject({ usage: { input_tokens: 48000 } });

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
          effort: "future-v2",
          prompt: "turn-two",
        }),
      );
      const t2 = ev2.flatMap((e) => (e.kind === "text_delta" ? [e.text] : [])).join("");
      const pid2 = /APP_PID=(\d+)/.exec(t2)?.[1];
      expect(pid2).toBe(pid1);
      expect(t2).toContain("EFFORT=future-v2");
      expect(t2).toContain("SANDBOX=workspaceWrite");
      expect(ev2.filter(e => e.kind === "permission_denied")).toMatchObject([{operation:"command"}]);
      expect(ev2.find(e => e.kind === "usage")).toMatchObject({
        usage: { input_tokens: 11500, cached_input_tokens: 9000, output_tokens: 500, reasoning_tokens: 50 },
      });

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

  it.each(["codex", "main"])("steers the running %s turn once and preserves its input boundary", async room => {
    const dir = mkdtempSync(join(tmpdir(), "myai-steer-"));
    dirs.push(dir);
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    config.dataDir = config.scratchDir = dir;
    config.agents.codex.command = makeFakeCodex(dir);
    const db = new Store(":memory:");
    const { codex } = providersFromConfig(config);
    const runner = new Runner(db, { codex }, () => ({ maxRelayHops: 2, chatMaxResponders: 2, warmCliProcesses: true }));
    const key = { work_id: "w", room, agent_id: "codex" };
    try {
      db.createWork({ id: "w", title: "Steer", members: ["codex", "claude"] });
      const ask = (content_md: string) => db.addMessage({ work_id: "w", room, sender_kind: "human", sender_id: "human", content_md });
      const start = ask("WAIT_FOR_STEER");
      const ticket = runner.dispatch({ ...key, access_mode: "read", trigger_msg_id: start.id });
      await vi.waitFor(() => expect(runner.canSteer(db.getRun(ticket.id)!)).toBe(true), { timeout: 5000 });
      runner.setAttachmentDir(dir);
      const data_base64=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]).toString("base64");
      const img=saveAttachment(dir,"w",{name:"sample",mime:"image/png",data_base64});
      const other=saveAttachment(dir,"other",{name:"sample",mime:"image/png",data_base64});
      const req = { work_id: "w", room, run_id: ticket.id, request_id: "one", content_md: "keep_the_theme" };
      expect(runner.canSteerImages(db.getRun(ticket.id)!)).toBe(true);
      const withImage=(id:string)=>({...req,content_md:req.content_md+"\n![input](myai-attachment://"+id+")",image_ids:[id]});
      await expect(runner.steerRun(withImage(other.id))).rejects.toThrow(/本工作/);
      await expect(runner.steerRun({...withImage(img.id),image_ids:[other.id]})).rejects.toThrow(/不一致/);
      expect(db.listMessages("w",room)).toHaveLength(1);
      await expect(runner.steerRun({ ...req, room: "other" })).rejects.toThrow();
      await expect(runner.steerRun({ ...req, work_id: "other" })).rejects.toThrow();
      if (room === "main") {
        for (const name of ["all", "claude"])
          await expect(runner.steerRun({ ...req, content_md: "@" + name })).rejects.toThrow();
      }
      expect(db.listMessages("w", room)).toHaveLength(1);
      const extra = await runner.steerRun({ ...req, request_id: "bad", content_md: "bad_ack" });
      expect(extra.steering?.status).toBe("unknown");
      const current=room==="main"?withImage(img.id):req;
      const sending = runner.steerRun(current);
      await expect(runner.steerRun({ ...req, request_id: "second" })).rejects.toThrow();
      const result = await ticket.done;
      const msg = await sending;
      expect(msg.steering).toEqual({ run_id: ticket.id, agent_id: "codex", status: "accepted" });
      expect(result.run.status).toBe("completed");
      expect(result.run.prompt_upto_msg_id).toBe(start.id);
      expect(result.message?.content_md).toContain("received keep_the_theme");
      expect(runner.canSteer(result.run)).toBe(false);
      expect(await runner.steerRun(current)).toEqual(msg);
      await expect(runner.steerRun({ ...req, content_md: "different" })).rejects.toThrow();
      await expect(runner.steerRun({ ...req, request_id: "late" })).rejects.toThrow();
      expect(db.listRunsPage("w").total).toBe(1);
      expect(db.listMessages("w", room).filter(m => m.steering)).toEqual([extra, msg]);
      const history = db.listMessages("w", room);
      expect(buildContext(history, "codex", start.id, false, null).prompt).not.toContain("keep_the_theme");
      expect(buildContext(history, "codex", start.id, true, null).prompt).toContain("keep_the_theme");
      expect(buildContext(history.filter(m => !m.run_id), "claude", start.id, false, null).prompt).toContain("keep_the_theme");
      const preview = db.retractMessage("w", room, msg.id);
      expect(preview).toMatchObject({ deleted_count: 0, preview: { replies: 1 } });
      expect(db.retractMessage("w", room, msg.id, preview.preview!.token).deleted_count).toBe(2);
    } finally {
      await codex.adapter.dispose?.();
      db.close();
    }
  }, 10000);

  it.each([true, false])("isolates Codex and rebuilds a legacy room once (warm=%s)", async warm => {
    const dir = mkdtempSync(join(tmpdir(), "myai-private-codex-"));
    dirs.push(dir);
    const desktop = join(dir, "desktop");
    vi.stubEnv("CODEX_HOME", desktop);
    vi.stubEnv("CODEX_SQLITE_HOME", desktop);
    vi.stubEnv("MYAI_CODEX_HOME", join(dir, "private profile"));
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    config.dataDir = dir;
    config.scratchDir = dir;
    config.agents.codex.command = makeFakeCodex(dir);
    const db = new Store(":memory:");
    const { codex } = providersFromConfig(config);
    const runner = new Runner(db, { codex }, () => ({ maxRelayHops: 2, chatMaxResponders: 2, warmCliProcesses: warm }));
    const key = { work_id: "w", room: "codex", agent_id: "codex" };
    try {
      db.createWork({ id: "w", title: "Transition", members: ["codex"] });
      const ask = (content_md: string) => db.addMessage({ work_id: "w", room: "codex", sender_kind: "human", sender_id: "human", content_md });
      ask("legacy_marker");
      db.saveSession(key, { cwd: join(dir, "w", "room-codex"), provider_session_ref: "desktop-thread" });
      const calls = vi.spyOn(codex.adapter, "runTurn");
      for (const prompt of ["first", "second"]) {
        const result = await runner.dispatch({ ...key, access_mode: "read", trigger_msg_id: ask(prompt).id }).done;
        expect(result.run.status).toBe("completed");
      }
      expect(calls.mock.calls[0][0].sessionRef).toBeNull();
      expect(calls.mock.calls[0][0].prompt).toContain("legacy_marker");
      expect(calls.mock.calls[1][0].sessionRef).toBe(warm ? "app-thread-1" : "exec-thread-1");
      expect(process.env.CODEX_HOME).toBe(desktop);
      expect(process.env.CODEX_SQLITE_HOME).toBe(desktop);
    } finally {
      await codex.adapter.dispose?.();
      db.close();
    }
  });

  it("persists and resumes one-shot codex exec sessions across turns when warmProcess is off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-oneshot-codex-"));
    dirs.push(dir);
    const db = new Store(":memory:");
    const driver = new CodexDriver(makeFakeCodex(dir));
    try {
      const runner = new Runner(
        db,
        { codex: { adapter: driver, label: "Codex", scratchDir: join(dir, "scratch") } },
        () => ({ maxRelayHops: 2, chatMaxResponders: 2, warmCliProcesses: false }),
      );
      db.createWork({ id: "w", title: "OneShot", members: ["codex"] });

      const m1 = db.addMessage({
        work_id: "w",
        room: "codex",
        sender_kind: "human",
        sender_id: "human",
        content_md: "FIRST_SECRET_TOKEN_42",
      });
      const r1 = await runner.dispatch({
        work_id: "w",
        room: "codex",
        agent_id: "codex",
        access_mode: "read",
        trigger_msg_id: m1.id,
      }).done;
      expect(r1.run.status).toBe("completed");
      expect(r1.message?.content_md).toContain("EXEC_PID=");
      expect(r1.message?.content_md).toContain("RESUMED=false");
      expect(db.getSession({ work_id: "w", room: "codex", agent_id: "codex" })?.provider_session_ref).toBe("exec-thread-1");

      // Turn 2 resumes the persisted exec-thread-1 cleanly.
      const m2 = db.addMessage({
        work_id: "w",
        room: "codex",
        sender_kind: "human",
        sender_id: "human",
        content_md: "SECOND_TURN_QUESTION",
      });
      const r2 = await runner.dispatch({
        work_id: "w",
        room: "codex",
        agent_id: "codex",
        access_mode: "read",
        trigger_msg_id: m2.id,
      }).done;
      expect(r2.run.status).toBe("completed");
      expect(r2.message?.content_md).toContain("EXEC_PID=");
      expect(r2.message?.content_md).toContain("RESUMED=true");
      expect(db.getSession({ work_id: "w", room: "codex", agent_id: "codex" })?.provider_session_ref).toBe("exec-thread-1");
      expect(r2.message?.content_md).toContain("SECOND_TURN_QUESTION");
    } finally {
      await driver.dispose();
      db.close();
    }
  }, 20_000);
});
