import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Store } from "../src/db/store.ts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { MockDriver } from "../src/drivers/mock.ts";
import { LocalClaudeDriver } from "../src/drivers/claude.ts";
import { GeminiDriver } from "../src/drivers/gemini.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { saveAttachment } from "../src/attachments.ts";
import { buildContext } from "../src/orchestrator/context.ts";
import type { Message } from "@myai/shared/contracts";

let db: Store;
let a: MockDriver;
let b: MockDriver;
let runner: Runner;
const first = { work_id: "w", room: "claude", agent_id: "claude" } as const;
const second = { work_id: "w", room: "codex", agent_id: "codex" } as const;
const delta = (text: string) => ({ kind: "text_delta", text } as const);
const raw = (text: string) => ({ kind: "raw", text } as const);
const ref = (ref: string) => ({ kind: "session_ref", ref } as const);
const send = (room: Message["room"], content_md: string) => db.addMessage({ work_id: "w", room, sender_kind: "human", sender_id: "human", content_md });
const block = (s: string) => "\n```myai-action\n" + s + "\n```";
beforeEach(() => {
  db = new Store(":memory:");
  db.createWork({ id: "w", title: "工作", members: ["codex","claude","gemini"] });
  a = new MockDriver();
  b = new MockDriver({ supportsPerTurnSystemPrompt: false });
  runner = new Runner(db, { codex: { adapter: b, label: "B", scratchDir: "F:/data/works" }, claude: { adapter: a, label: "A", scratchDir: "F:/data/works" } });
});
afterEach(() => db.close());

it.each(["session", "write", "roundtable"])("serializes competing runs by %s and supports cancellation", async kind => {
  const main = kind === "roundtable";
  const initial = { ...first, room: main ? "main" as const : first.room,
    access_mode: kind === "write" ? "write" as const : "read" as const };
  const next = kind === "session" ? initial : { ...second, room: main ? "main" as const : second.room, access_mode: initial.access_mode };
  a.enqueue(raw("init"), "wait_for_stop");
  const held = runner.dispatch(initial);
  const queued = runner.dispatch(next);
  await vi.waitFor(() => expect(db.getRun(held.id)?.status).toBe("running"));
  expect(db.getRun(queued.id)?.status).toBe("queued");
  expect(await runner.stopTurn(held.id)).toBe(true);
  expect((await held.done).run.status).toBe("stopped");
  expect((await queued.done).run.status).toBe("completed");
});

it("freezes blind content and version, runs reads concurrently, and releases proposed actions only after settlement", async () => {
  const prior = { work_id: "w", source_sender_id: "human", column_kind: "goal_redline", content: "原规则" } as const;
  db.createBoardItem(prior);
  const choices = [{ id: "a", label: "继续" }];
  a.enqueue(delta("答复" + block(JSON.stringify({ choices, blackboard_proposals: [{ column_kind: "role_division", content: "独立提议" }] }))));
  b.enqueue(raw("init"), "wait_for_stop");
  const [left, right] = runner.blind("w", ["claude", "codex"], "问题");
  db.createBoardItem({ ...prior, content: "后来的规则" });
  const result = await left.done;
  await vi.waitFor(() => expect(db.getRun(right.id)?.status).toBe("running"));
  expect(result.message).toMatchObject({ content_md: "答复", choices_json: JSON.stringify(choices) });
  expect(result.run.blind_group_id).toBeTruthy();
  for (const r of [result.run, db.getRun(right.id)!]) {
    expect(r).toMatchObject({ blind_group_id: result.run.blind_group_id, board_version: 1, access_mode: "read" });
    expect(r.envelope_snapshot).toContain("原规则");
    expect(r.envelope_snapshot).not.toContain("后来的规则");
  }
  expect(a.calls[0].accessMode).toBe("read");
  expect(b.calls[0].prompt).not.toMatch(/答复|独立提议/);
  expect(db.listBoardItems("w").some(i => i.status === "proposed")).toBe(false);
  expect(db.listBlindProposals("w", result.run.blind_group_id!)).toHaveLength(1);
  await runner.stopTurn(right.id);
  await right.done;
  expect(db.listBoardItems("w").at(-1)?.status).toBe("proposed");
});

it("U31 starts both reviewers clean and withholds earlier and same-round canaries", async () => {
  a.enqueue(ref("private-A"), delta("CANARY_OLD_A"));
  await runner.dispatch({ ...first, trigger_msg_id: send("claude", "CANARY_OLD_A").id }).done;
  // Hold B in a normal turn so its blind input is prepared after A has submitted.
  b.enqueue("wait_for_stop");
  const hold = runner.dispatch(second);
  await vi.waitFor(() => expect(db.getRun(hold.id)?.status).toBe("running"));
  a.enqueue(delta("CANARY_ROUND_A"));
  const jobs = runner.blind("w", ["claude", "codex"], "same question");
  send("codex", "AFTER_TRIGGER");
  await jobs[0].done;
  await runner.stopAndWait(hold.id);
  await jobs[1].done;
  const [alice, bob] = [a.calls.at(-1)!, b.calls.at(-1)!];
  expect([alice.sessionRef, bob.sessionRef]).toEqual([null, null]);
  expect(alice.prompt).toBe(bob.prompt);
  expect(alice.systemPrompt).toBe(bob.systemPrompt);
  expect(JSON.stringify([bob.prompt, bob.systemPrompt, bob.sessionRef])).not.toMatch(/CANARY_OLD_A|CANARY_ROUND_A|AFTER_TRIGGER/);
  expect(alice.prompt).toContain("same question");
});

it("U31 never reads or mutates either private session, including completion cursors", async () => {
  for (const [key, driver] of [[first, a], [second, b]] as const) {
    driver.enqueue(ref("private-" + key.agent_id), delta("private"));
    await runner.dispatch({ ...key, trigger_msg_id: send(key.room, "normal").id }).done;
    driver.enqueue(ref("discard-" + key.agent_id), delta("blind"));
  }
  const before = [db.getSession(first), db.getSession(second)];
  const reads = vi.spyOn(db, "getSession");
  const writes = vi.spyOn(db, "saveSession");
  await Promise.all(runner.blind("w", ["claude", "codex"], "Q").map(t => t.done));
  expect(reads).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
  expect([db.getSession(first), db.getSession(second)]).toEqual(before);
  await runner.dispatch(first).done;
  expect(a.calls.at(-1)?.sessionRef).toBe("private-claude");
});

it("U31 seals proposals, answers and handoffs while another reviewer is queued or running", async () => {
  db.updateWork("w", { work_mode: "autonomous" });
  b.enqueue("wait_for_stop");
  const hold = runner.dispatch(second);
  await vi.waitFor(() => expect(db.getRun(hold.id)?.status).toBe("running"));
  a.enqueue(delta("SEALED_ANSWER" + block(JSON.stringify({
    blackboard_proposals: [{ column_kind: "role_division", content: "SEALED_PROPOSAL" }],
    handoff_to_main: { summary: "SEALED_HANDOFF", targets: ["codex"] },
  }))));
  b.enqueue("wait_for_stop");
  const [left, right] = runner.blind("w", ["claude", "codex"], "Q");
  const result = await left.done;
  const group = result.run.blind_group_id!;
  expect(db.listBlindProposals("w", group)).toHaveLength(1);
  expect(db.listBoardItems("w")).toEqual([]);
  expect(() => db.publishBlind("w", group)).toThrow(/进行/);
  expect(() => db.assertBlindPublished("w", result.message!.run_id)).toThrow(/公开/);
  expect(() => db.forkWork("w", "claude", result.message!.id, undefined, "fork")).toThrow(/公开/);
  await runner.stopAndWait(hold.id);
  await vi.waitFor(() => expect(db.getRun(right.id)?.status).toBe("running"));
  expect(b.calls.at(-1)?.prompt).not.toMatch(/SEALED_/);
  expect(db.listMessages("w", "main")).toEqual([]);
  expect(db.listBoardItems("w")).toEqual([]);
  await runner.stopAndWait(right.id);
  expect(db.listBoardItems("w")[0].content).toBe("SEALED_PROPOSAL");
});

it("U31 replays a frozen question, board and delivery ref after restart, then labels supplements", async () => {
  const dir = mkdtempSync(join(tmpdir(), "myai-blind-"));
  db.close();
  const file = join(dir, "work.sqlite");
  db = new Store(file);
  const providers = { claude: { label: "A", scratchDir: dir, adapter: a }, codex: { label: "B", scratchDir: dir, adapter: b } };
  try {
    db.createWork({ id: "w", title: "review", members: ["claude", "codex"] });
    runner = new Runner(db, providers);
    const rule = { work_id: "w", source_sender_id: "human", column_kind: "goal_redline" as const, content: "FROZEN_RULE" };
    db.createBoardItem(rule);
    const delivery = db.createRun({ ...first, envelope_snapshot: "" });
    db.updateRunStatus(delivery.id, "completed");
    const tree = "c".repeat(40);
    db.startSnapshot({ run_id: delivery.id, work_id: "w", root_path: dir, base_head: null, pre_tree_ref: tree,
      post_tree_ref: tree, changed_files_json: "[]", diff_summary: "PRIVATE_DELIVERY", backup_ref: null, created_at: 1 });
    a.enqueue(delta("first A"));
    b.enqueue(new Error("timeout"));
    const [left, right] = await Promise.all(runner.blind("w", ["claude", "codex"], "original", { deliveryRunId: delivery.id }).map(t => t.done));
    expect(right.run.status).toBe("failed");
    expect(b.calls[0].prompt).toContain(tree);
    expect(b.calls[0].prompt).not.toContain("PRIVATE_DELIVERY");
    db.close();
    db = new Store(file);
    runner = new Runner(db, providers);
    db.createBoardItem({ ...rule, content: "LATER_RULE" });
    send("codex", "LATER_MESSAGE");
    b.enqueue(delta("first B"));
    const retry = runner.retryBlind("w", right.run.id);
    expect(() => runner.retryBlind("w", right.run.id)).toThrow();
    const recovered = await retry.done;
    expect(recovered.run).toMatchObject({ status: "completed", blind_phase: "independent", trigger_msg_id: right.run.trigger_msg_id,
      board_version: 1, prompt_sha256: right.run.prompt_sha256 });
    expect(b.calls[1].prompt).toBe(b.calls[0].prompt);
    const group = left.run.blind_group_id!;
    db.publishBlind("w", group);
    db.publishBlind("w", group);
    expect(db.listMessages("w", "main").map(m => m.quoted_msg_id)).toEqual([left.run.trigger_msg_id, left.message!.id, recovered.message!.id]);
    expect(() => runner.retryBlind("w", recovered.run.id, false)).toThrow(/公开/);
    b.enqueue(delta("late"));
    const supplement = await runner.retryBlind("w", recovered.run.id, true).done;
    expect(supplement.run).toMatchObject({ blind_phase: "supplement", prompt_sha256: right.run.prompt_sha256 });
    expect(supplement.message?.content_md).toContain("公开后补答");
    expect(db.listMessages("w", "main")).toHaveLength(3);
  } finally {
    db.close();
    db = new Store(":memory:");
    rmSync(dir, { recursive: true, force: true });
  }
});

it("routes @all in configured order and feeds the previous speaker's reply to the next", async () => {
  b.enqueue(delta("先发言"));
  a.enqueue(delta("后发言 @codex"));
  b.enqueue(delta("结束"));
  const results = await runner.routeMessage(send("main", "@all"));
  expect(results.map(r => r.run.agent_id)).toEqual(["codex", "claude", "codex"]);
  expect(a.calls[0].prompt).toContain("先发言");
});

it("resumes incrementally, then rebuilds on invalid ref using the frozen same-room context", async () => {
  send("main", "不能泄露");
  send("claude", "第一轮");
  a.enqueue(ref("old"), delta("自己的答案"));
  await runner.dispatch({ ...first, includeCrossRoomNotes: false }).done;
  const trigger = send("claude", "第二轮");
  a.enqueue("invalid_session");
  a.enqueue(ref("new"), delta("重建成功"));
  const r = await runner.dispatch({ ...first, trigger_msg_id: trigger.id, includeCrossRoomNotes: false }).done;
  expect(a.calls[1]).toMatchObject({ sessionRef: "old" });
  expect(a.calls[1].prompt).not.toContain("自己的答案");
  expect(a.calls[2].sessionRef).toBeNull();
  expect(a.calls[2].prompt).toContain("自己的答案");
  expect(a.calls[2].prompt).not.toContain("不能泄露");
  expect(db.getSession(first)).toMatchObject({ provider_session_ref: "new", last_seen_msg_id: trigger.id });
  expect(db.listMessages("w", "claude").some(m => m.sender_kind === "system" && m.content_md.includes("会话已重建"))).toBe(true);
  expect(r.run.status).toBe("completed");
});

it("bounds rebuilt history to 96,000 characters while preserving the current question", () => {
  send("claude", "oldest"); send("claude", "字".repeat(100000));
  const trigger = send("claude", "当前问题");
  const { prompt, upto } = buildContext(db.listMessages("w", "claude"), "claude", 0, true, trigger.id);
  expect(prompt.split("\n")[1]).toHaveLength(96000);
  expect(prompt).not.toContain("oldest");
  expect(prompt).toContain("当前问题");
  expect(upto).toBe(trigger.id);
});

it("compacts room history with a checkpoint, resets sessions, and scopes rebuilt context from the checkpoint", () => {
  const first = send("claude", "早期铺垫消息");
  db.saveSession({ work_id: "w", room: "claude", agent_id: "claude" }, { provider_session_ref: "sess-old", cwd: "F:/proj" });
  const compacted = db.compactRoom("w", "claude", "保留核心进度：已完成 API 迁移");
  expect(compacted.compacted_count).toBe(1);
  expect(compacted.message.sender_kind).toBe("system");
  expect(compacted.message.content_md).toContain("[上下文压缩检查点]");
  expect(compacted.message.content_md).toContain("保留核心进度：已完成 API 迁移");
  expect(db.getSession({ work_id: "w", room: "claude", agent_id: "claude" })?.provider_session_ref).toBeNull();
  const next = send("claude", "压缩后的新问题");
  const rebuilt = buildContext(db.listMessages("w", "claude"), "claude", 0, true, next.id);
  expect(rebuilt.prompt).not.toContain("早期铺垫消息");
  expect(rebuilt.prompt).toContain("保留核心进度：已完成 API 迁移");
  expect(rebuilt.prompt).toContain("压缩后的新问题");
  expect(first.id).toBeLessThan(compacted.message.id);
});

it("maps outgoing and incoming paths and preserves raw events and damaged action replies", async () => {
  const win = "C:\\workspace\\demo-project";
  db.updateWork("w", { root_path: win });
  runner = new Runner(db, { claude: { adapter: a, label: "A", remoteScratchDir: "/works", pathMap: [{ win, remote: "/project" }] } });
  send("claude", "打开 " + win + "\\a.md");
  const reply = "见 /project/a.md" + block("broken");
  a.enqueue(raw(reply), { kind: "permission_denied", text: "write" }, delta(reply));
  const r = await runner.dispatch(first).done;
  expect(a.calls[0].cwd).toBe("/project");
  expect(a.calls[0].prompt).toContain("/project/a.md");
  expect(r.message?.content_md).toBe("见 " + win + "\\a.md" + block("broken"));
  const events = db.listRunEvents(r.run.id);
  expect(JSON.parse(events[0].payload_json)).toBe(reply);
  expect(events.map(e => e.event_kind)).toEqual(["raw", "permission_denied", "text_delta", "error"]);
});

it("replays a room-scoped permission notice after a successful turn without disclosing driver paths", async () => {
  const beforeDisconnect = send("claude", "检查文件");
  a.enqueue({ kind: "permission_denied", text: "write denied: /private/user/file.txt" }, delta("已完成其余检查"));
  const { run } = await runner.dispatch(first).done;
  expect(run.status).toBe("completed");
  const missed = db.listMessages("w", "claude", beforeDisconnect.id);
  expect(missed.map(m => m.sender_kind)).toEqual(["system", "agent"]);
  expect(missed[0]).toMatchObject({ run_id: run.id, content_md: "A · " + zhCN.permissionDeniedNotice });
  expect(missed[0].content_md).not.toContain("/private");
  expect(db.listMessages("w", "main")).toHaveLength(0);
});

it("executes independent reads while a sibling read is still suspended", async () => {
  a.enqueue(raw("init"), "wait_for_stop");
  const held = runner.dispatch(first);
  await vi.waitFor(() => expect(db.getRun(held.id)?.status).toBe("running"));
  try {
    expect((await runner.dispatch(second).done).run.status).toBe("completed");
    expect(db.getRun(held.id)?.status).toBe("running");
  } finally { await runner.stopTurn(held.id); await held.done; }
});

it("keeps incapable drivers stateless, rebuilding their own replies on every turn", async () => {
  a = new MockDriver({ canResumeSession: false });
  runner = new Runner(db, { claude: { label: "A", scratchDir: "F:/data/works", adapter: a } });
  send("claude", "问题");
  a.enqueue(ref("unused"), delta("第一答"));
  await runner.dispatch(first).done;
  await runner.dispatch(first).done;
  expect(db.listMessages("w", "claude").filter(m => m.sender_kind === "system")).toEqual([]);
  expect(a.calls[1].sessionRef).toBeNull();
  expect(a.calls[1].prompt).toContain("第一答");
  expect(db.getSession(first)?.provider_session_ref).toBeNull();
});

it("switches from L0 to full inline instructions and then sends the exact saved reminder", async () => {
  db.updateWork("w", { rigor_level: "L0" });
  send("codex", "你好");
  const l0 = await runner.dispatch(second).done;
  expect(l0.run.envelope_snapshot).toBe("");
  db.updateWork("w", { rigor_level: "L1" });
  for (let i = 0; i < 2; i++) { send("codex", "继续"); await runner.dispatch(second).done; }
  expect(b.calls[1].systemPrompt).toBe("");
  expect(b.calls[1].prompt).toContain("角色与分工");
  expect(b.calls[2].prompt).toMatch(/黑板 v0 未变化，继续遵守$/);
  expect(db.getRun(b.calls[2].runId)?.envelope_snapshot).toContain("黑板 v0 未变化，继续遵守");
});

it("rolls back a blind batch when read-only access needs a human decision", async () => {
  b = new MockDriver({ canEnforceReadOnly: false });
  runner = new Runner(db, { claude: { label: "A", scratchDir: "F:/data/works", adapter: a }, codex: { label: "B", scratchDir: "F:/data/works", adapter: b } });
  expect(() => runner.blind("w", ["claude", "codex"], "问题")).toThrow(/无法保证只读/);
  expect(db.listMessages("w", "claude")).toEqual([]);
  expect(a.calls).toHaveLength(0);
  const batch = runner.blind("w", ["claude", "codex"], "问题", true);
  await Promise.all(batch.map(ticket => ticket.done));
  expect(b.calls[0].accessMode).toBe("read");
});

it("sets usage_limit without advancing the cursor", async () => {
  send("claude", "问");
  a.enqueue({ kind: "usage_limit", text: "quota", resetAt: "tomorrow" });
  const result = await runner.dispatch(first).done;
  expect(result.run).toMatchObject({ status: "usage_limit", usage_json: '{"resetAt":"tomorrow"}' });
  expect(db.getSession(first)).toBeUndefined();
});

it("deduplicates pending mentions and records the actual relay trigger; ignores code and reports missing agents", async () => {
  b.enqueue(delta("再请 @claude，示例 `@gemini`"));
  a.enqueue(delta("请 @codex"));
  b.enqueue(delta("结束"));
  const human = send("main", "@all @gemini @gemini\n~~~ts\n@codex\n~~~");
  const turns = await runner.routeMessage(human);
  expect(turns.map(t => t.run.agent_id)).toEqual(["codex", "claude", "codex"]);
  expect(turns.map(t => t.run.trigger_msg_id)).toEqual([human.id, human.id, turns[1].message!.id]);
  expect(db.listMessages("w", "main").filter(m => m.sender_kind === "system").map(m => m.content_md)).toEqual(["gemini 未配置"]);
  expect(await runner.routeMessage(send("main", "``@codex``\n```md\n@claude\n```"))).toEqual([]);
});

it("reads a normal run's board on dequeue, uses the local scratch directory and keeps long rules intact", async () => {
  a.enqueue("wait_for_stop");
  const held = runner.dispatch(first);
  const next = runner.dispatch(first);
  await vi.waitFor(() => expect(db.getRun(held.id)?.status).toBe("running"));
  for (let i = 0; i < 8; i++) db.createBoardItem({ work_id: "w", source_sender_id: "human",
    column_kind: "goal_redline", content: "界".repeat(120) });
  await runner.stopTurn(held.id);
  await held.done;
  const { run } = await next.done;
  expect(run.board_version).toBe(8);
  expect(run.envelope_snapshot).toContain("R8 " + "界".repeat(120));
  expect(a.calls[1].cwd).toBe("F:\\data\\works\\w\\room-claude");
});

it("uses remote scratch and negotiates blind turn options separately for each target", async () => {
  b = new MockDriver({ canSelectModelPerTurn: false, supportedEfforts: [] });
  runner = new Runner(db, { claude: { label: "A", adapter: a, remoteScratchDir: "/remote/work" },
    codex: { label: "B", adapter: b, scratchDir: "F:/works" } });
  const jobs = runner.blind("w", ["claude","codex"], "问题", { model_slug: "model", effort_level: "high" });
  await Promise.all(jobs.map(job => job.done));
  expect(a.calls[0]).toMatchObject({ cwd: "/remote/work/w/room-blind-" + jobs[0].id, model: "model", effort: "high" });
  expect(db.listMessages("w", "codex")[0]).toMatchObject({ sender_kind: "system", content_md: expect.stringContaining("模型和推理档位") });
  expect(b.calls[0]).toMatchObject({ cwd: "F:\\works\\w\\room-blind-" + jobs[1].id, model: null, effort: null });
});

it("joins top-level delta segments and only falls back in the absence of deltas", async () => {
  const final = { kind: "final_text", text: "兜底" } as const;
  a.enqueue(delta("一"), delta("二"), { kind: "message_break" }, delta("三"), final);
  a.enqueue(final);
  a.enqueue(delta(""), final);
  for (const expected of ["一二\n\n三", "兜底", ""]) {
    expect((await runner.dispatch(first).done).message?.content_md).toBe(expected);
  }
});

it.each(["stopped", "usage_limit", "failed"] as const)("settles buffered session refs on %s without advancing a cursor", async status => {
  send("claude", "问题");
  a.enqueue(ref("candidate"), status === "stopped" ? "wait_for_stop" :
    status === "failed" ? new Error("driver failed") : { kind: "usage_limit", text: "quota" });
  const job = runner.dispatch(first);
  if (status === "stopped") {
    await vi.waitFor(() => expect(db.getRun(job.id)?.status).toBe("running"));
    expect(db.getSession(first)).toBeUndefined();
    await runner.stopTurn(job.id);
  }
  expect((await job.done).run.status).toBe(status);
  expect(db.getSession(first)?.provider_session_ref).toBe(status === "failed" ? undefined : "candidate");
  expect(db.getSession(first)?.last_seen_msg_id ?? 0).toBe(0);
  expect(a.activeTurns).toBe(0);
});

it.each(["root", "cwd"])("discards buffered refs after a concurrent %s change", async change => {
  a.enqueue(ref("stale"), "wait_for_stop");
  const job = runner.dispatch(first);
  await vi.waitFor(() => expect(db.getRun(job.id)?.status).toBe("running"));
  if (change === "root") db.updateWork("w", { root_path: "F:/new" });
  else db.saveSession(first, { cwd: "F:/new", provider_session_ref: "replacement" });
  await runner.stopTurn(job.id);
  expect((await job.done).run.status).toBe("stopped");
  expect(db.getSession(first)?.provider_session_ref).toBe(change === "root" ? undefined : "replacement");
});

it("drops the failed attempt's candidate on retry and excludes system notices even during rebuild", async () => {
  db.saveSession(first, { cwd: "F:\\data\\works\\w\\room-claude", provider_session_ref: "expired" });
  a.enqueue(ref("discard"), "invalid_session");
  a.enqueue({ kind: "usage_limit", text: "quota" });
  await runner.dispatch(first).done;
  expect(db.getSession(first)?.provider_session_ref).toBeNull();
  const msgs = db.listMessages("w", "claude");
  expect(msgs.filter(m => m.sender_kind === "system")).toHaveLength(1);
  expect(buildContext(msgs, "claude", 0, false, null)).toMatchObject({ prompt: expect.stringContaining("共 0 条"), upto: msgs[0].id });
  const own = db.addMessage({ room: "claude", work_id: "w", sender_id: "claude", sender_kind: "agent", content_md: "自身" });
  for (const rebuild of [true, false]) {
    const context = buildContext([...msgs, own], "claude", 0, rebuild, null);
    expect(context.prompt).not.toContain("会话已重建");
    expect(context.upto).toBe(own.id);
    expect(context.prompt.includes("自身")).toBe(rebuild);
  }
});

it("releases mock resources on explicit consumer break and return", async () => {
  const input = { runId: "mock", cwd: "F:/w", sessionRef: null, prompt: "问题", systemPrompt: "", accessMode: "read", model: null, effort: null } as const;
  for (const exit of ["break", "return"]) {
    a.enqueue(raw("init"), "wait_for_stop");
    const stream = a.runTurn(input);
    if (exit === "break") {
      for await (const _ of stream) { expect(a.activeTurns).toBe(1); break; }
    } else {
      await stream.next();
      expect(a.activeTurns).toBe(1);
      await stream.return(undefined);
    }
    expect(a.activeTurns).toBe(0);
  }
});

it("filters human and relay mentions and limits broadcasts to the work", async () => {
  db.updateWork("w", { members: ["codex"] });
  b.enqueue(delta("@claude"));
  await runner.routeMessage(send("main", "@all @claude @removed"));
  expect(db.listRuns("w").map(r => r.agent_id)).toEqual(["codex"]);
  expect(db.listMessages("w","main").filter(m => m.sender_kind === "system").map(m => m.content_md))
    .toEqual(["A 未加入当前工作","removed 未配置","A 未加入当前工作"]);
});
it("bounds incremental history including the omission marker", () => {
  const rows = Array.from({length: 5}, (_, i) => send("main", String(i).repeat(40000)));
  const context = buildContext(rows,"codex",0,false,null);
  expect(context.prompt.length).toBeLessThanOrEqual(96000);
  expect(context.prompt).toMatch(/\n（中间省略 3 条较早消息）/);
  expect(context.prompt.endsWith("4".repeat(40000))).toBe(true);
});

function modeRunner(mode:"chat"|"autonomous"|"standard", limit = 1) {
  const manual = new MockDriver({allowAutoParticipate:false});
  const spare = new MockDriver();
  const provider = (adapter:MockDriver,label:string) => ({adapter,label,scratchDir:"F:/scratch"});
  runner = new Runner(db,{
    codex:provider(b,"B"),claude:provider(a,"A"),agy:provider(manual,"Manual"),spare:provider(spare,"Spare"),
    disabled:{...provider(spare,"Disabled"),enabled:()=>false},
  },()=>({chatMaxResponders:limit,maxRelayHops:limit}));
  db.updateWork("w",{work_mode:mode,members:["agy","disabled","codex","claude","spare"]});
  return {manual,spare};
}

it("counts only visible chat replies, hides streamed split SKIP, and stops before launching the next member",async () => {
  const {manual,spare} = modeRunner("chat");
  const streamed:string[] = [];
  runner.subscribe(event => { if(event.type==="text_delta") streamed.push(event.text); });
  b.enqueue(delta("  [SK"),delta("IP]  "));
  a.enqueue(delta("answer @agy @codex"));
  const batch = runner.roundtable(send("main","hello"));
  expect(batch.tickets).toHaveLength(1);
  expect(db.listRuns("w")).toHaveLength(1);
  const results = await batch.done;
  expect(results.map(r=>[r.run.agent_id,r.run.status])).toEqual([["codex","completed"],["claude","completed"]]);
  expect(db.listRunEvents(results[0].run.id).filter(e=>e.event_kind==="text_delta")).toHaveLength(2);
  expect(streamed.join("")).toBe("answer @agy @codex");
  expect(db.listMessages("w","main").filter(m=>m.sender_kind==="agent").map(m=>m.sender_id)).toEqual(["claude"]);
  expect(spare.calls).toHaveLength(0);
  expect(manual.calls).toHaveLength(0);
  expect(b.calls[0].prompt).toContain("[SKIP]");
  await runner.routeMessage(send("main","@agy"));
  expect(manual.calls).toHaveLength(1);
  await runner.routeMessage(send("main","@unknown"));
  expect(b.calls).toHaveLength(1);
});
it("keeps direct names distinct from chat broadcasts for manual-only drivers",async()=>{
  const {manual} = modeRunner("chat");
  await runner.routeMessage(send("main","@all"));
  expect(manual.calls).toHaveLength(0);
  expect(a.calls).toHaveLength(1);
  // Explicitly addressed chat turns must not instruct the AI to [SKIP]
  expect(a.calls[0].prompt).not.toContain("只回复 [SKIP]");
  await runner.routeMessage(send("main","@all @agy"));
  expect(manual.calls).toHaveLength(1);
  expect(manual.calls[0].prompt).not.toContain("只回复 [SKIP]");
});

it("follows work.members order sequentially so later AIs read earlier replies", async () => {
  db.updateWork("w", { work_mode: "standard", members: ["codex", "claude"] });
  b.enqueue(delta("first-from-codex"));
  a.enqueue(delta("second-from-claude"));
  await runner.routeMessage(send("main", "@all go"));
  expect(a.calls[0].prompt).toContain("first-from-codex");

  db.updateWork("w", { members: ["claude", "codex"] });
  a.enqueue(delta("first-from-claude-now"));
  b.enqueue(delta("second-from-codex-now"));
  await runner.routeMessage(send("main", "@all round2"));
  expect(b.calls[1].prompt).toContain("first-from-claude-now");
});

function submit(summary:string, targets?:string[], need_human?:boolean) {
  a.enqueue(delta("private draft"+block(JSON.stringify({handoff_to_main:{summary,targets,need_human}}))));
  return runner.dispatch(first).done;
}

it("publishes only the summary, filters targets, and stops the autonomous chain at the configured hop budget",async()=>{
  modeRunner("autonomous");
  b.enqueue(delta("@claude please review"));
  await submit("milestone",["codex","codex","disabled","absent"]);
  await vi.waitFor(()=>expect(db.listMessages("w","main").at(-1)?.content_md).toContain("跳数上限"));
  const main = db.listMessages("w","main");
  expect(main[0]).toMatchObject({sender_kind:"agent",intent:"handoff",content_md:"> [来自 A 单间自主递交]\nmilestone"});
  expect(main.map(m=>m.content_md).join("")).not.toContain("private draft");
  expect(b.calls[0].prompt).toContain("milestone");
  expect(b.calls[0].prompt).not.toContain("private draft");
  expect(a.calls[0].systemPrompt).toContain("私有单间");
  expect(a.calls[0].systemPrompt).toContain("codex");
  expect(db.listRuns("w")).toHaveLength(2);
});
it("requires human confirmation for mixed manual targets and never routes mentions embedded in a summary",async()=>{
  const {manual} = modeRunner("autonomous");
  const onEvent = vi.fn();
  runner.subscribe(onEvent);
  await submit("@codex FYI");
  await submit("@codex review",["codex"],true);
  expect(onEvent).toHaveBeenCalledWith({type:"decision_needed",work_id:"w",message_id:db.listMessages("w","main").at(-1)!.id});
  await submit("mixed",["codex","agy"]);
  const main = db.listMessages("w","main");
  expect(main.filter(m=>m.intent==="handoff")).toHaveLength(3);
  expect(main.at(-1)?.content_md).toContain("请人类确认");
  expect(b.calls).toHaveLength(0);
  expect(manual.calls).toHaveLength(0);
});
it("keeps standard and blind private drafts out of the public room",async()=>{
  modeRunner("standard");
  await submit("standard draft",["codex"]);
  db.updateWork("w",{work_mode:"autonomous"});
  a.enqueue(delta(block(JSON.stringify({handoff_to_main:{summary:"blind draft",targets:["codex"]}}))));
  await Promise.all(runner.blind("w",["codex","claude"],"blind").map(t=>t.done));
  expect(db.listMessages("w","main")).toEqual([]);
});
it("isolates the relay budgets of simultaneous human turns",async()=>{
  modeRunner("standard");
  b.enqueue(delta("@claude")); b.enqueue(delta("@claude"));
  a.enqueue(delta("@codex")); a.enqueue(delta("@codex"));
  const chains = await Promise.all([runner.routeMessage(send("main","@codex")), runner.routeMessage(send("main","@codex"))]);
  expect(chains.map(results=>results.map(r=>r.run.agent_id))).toEqual([["codex","claude"],["codex","claude"]]);
});

it("keeps chat-mode blind runs private and treats SKIP as a normal blind answer",async()=>{
  modeRunner("chat");
  const streamed:string[] = [];
  runner.subscribe(e=>{if(e.type==="text_delta") streamed.push(e.text);});
  a.enqueue(delta(block(JSON.stringify({handoff_to_main:{summary:"private"}}))));
  b.enqueue(delta("[SKIP]"));
  const results = await Promise.all(runner.blind("w",["claude","codex"],"independent").map(t=>t.done));
  expect(results[1].message?.content_md).toBe("[SKIP]");
  expect(results.every(r=>r.run.room !== "main" && !r.run.envelope_snapshot.includes("[SKIP]"))).toBe(true);
  expect(streamed.join("")).not.toMatch(/myai-action|private/);
  expect(db.listMessages("w","main")).toEqual([]);
});

it.each(["standard","autonomous","chat","disabled"] as const)("isolates chat persona and memory in %s", async mode => {
  db.updateWork("w",{work_mode:mode === "disabled" ? "chat" : mode});
  for (let i=0;i<32;i++) db.addMemory("claude","memory-"+i);
  expect(db.listMemories("claude")).toHaveLength(32);
  const read = vi.spyOn(db,"listMemories");
  runner = new Runner(db,{claude:{adapter:a,label:"A",scratchDir:"F:/scratch"}},undefined,
    () => ({enabled:mode !== "disabled",persona:"persona-marker",chattiness:"quiet"}));
  a.enqueue(delta("ok"+block(JSON.stringify({chat_memory_add:["new","new"]}))));
  const result = await runner.dispatch(first).done;
  expect(result.run.status).toBe("completed");
  expect(read).toHaveBeenCalledTimes(mode === "chat" ? 1 : 0);
  expect(result.run.envelope_snapshot).not.toContain("[SKIP]");
  expect(result.run.envelope_snapshot.includes("persona-marker")).toBe(mode !== "disabled");
  expect(result.run.envelope_snapshot.includes("memory-31")).toBe(mode === "chat");
  expect(result.run.envelope_snapshot).not.toContain("memory-21");
  expect(db.listMemories("claude").filter(m=>m.content === "new")).toHaveLength(mode === "chat" ? 1 : 0);
});

it("keeps a private canary out of another blind recipient's final input", async () => {
  const secret = "仅A可见-77a0f690";
  send("claude", secret);
  b.enqueue({kind:"actual_model",model:"resolved-B"});
  const jobs = runner.blind("w", ["claude","codex"], "独立核验", {model_slug:"alias"});
  const [, result] = await Promise.all(jobs.map(job => job.done));
  const {systemPrompt, prompt, cwd} = b.calls[0];
  expect(a.calls[0].prompt).not.toContain(secret);
  expect(buildContext(db.listMessages("w","codex"),"codex",0,true,null).prompt).not.toContain(secret);
  expect(systemPrompt + "\n" + prompt).not.toContain(secret);
  expect(result.run.input_msg_range).toBe("#" + result.run.trigger_msg_id);
  expect(prompt).toBe(a.calls[0].prompt);
  expect(result.run).toMatchObject({actual_model_id:"resolved-B", model_slug:"alias",
    prompt_sha256:createHash("sha256").update(systemPrompt + "\n" + prompt).digest("hex")});
  await runner.dispatch({...second,room:"main"}).done;
  expect(new Set([cwd, a.calls[0].cwd, b.calls[1].cwd]).size).toBe(3);
});

it("retrieves older Chinese and English matches before filling ten slots by recency", async () => {
  db.updateWork("w", { work_mode: "chat" });
  db.addMemory("claude", "obsolete");
  db.addMemory("claude", "松鼠喜欢坚果");
  db.addMemory("claude", "Use SQLite for persistence");
  for (let i = 0; i < 198; i++) db.addMemory("claude", "unrelated-" + i);
  expect(db.listMemories("claude")).toHaveLength(200);
  expect(db.listMemories("claude").at(-1)?.content).toBe("松鼠喜欢坚果");
  send("claude", "松鼠过冬");
  send("claude", "more context");
  const trigger = send("claude", "SQLITE storage");
  runner = new Runner(db, { claude: { adapter: a, label: "A", scratchDir: "F:/scratch" } }, undefined,
    () => ({ enabled: true, persona: "", chattiness: "balanced" }));
  const result = await runner.dispatch({ ...first, trigger_msg_id: trigger.id }).done;
  expect(result.run.status).toBe("completed");
  const selected = JSON.parse(result.run.envelope_snapshot.match(/相关记忆：(\[[^\n]*\])/)![1]);
  expect(selected).toEqual(["Use SQLite for persistence", "松鼠喜欢坚果",
    ...Array.from({ length: 8 }, (_, i) => "unrelated-" + (197 - i))]);
});

it("keeps the system prefix stable and appends the current board after the conversation", async () => {
  send("claude","conversation-marker");
  await runner.dispatch(first).done;
  db.createBoardItem({work_id:"w", source_sender_id:"human", column_kind:"lessons_learned", content:"board-marker"});
  send("claude","new-marker");
  await runner.dispatch(first).done;
  const [before, after] = a.calls;
  expect(after.systemPrompt).toBe(before.systemPrompt);
  expect(after.systemPrompt).toContain("pushback");
  expect(after.prompt.indexOf("new-marker")).toBeLessThan(after.prompt.indexOf("本次变更"));
  expect(after.prompt.endsWith("board-marker")).toBe(true);
  expect(db.getRun(after.runId)?.prompt_sha256).toBe(createHash("sha256").update(after.systemPrompt+"\n"+after.prompt).digest("hex"));
});

it("never delegates human write authority through an agent mention",async () => {
  a.enqueue(delta("请 @codex 复核"));
  b.enqueue(delta("收到"));
  const results = await runner.roundtable(send("main","@claude 执行"),{access_mode:"write"}).done;
  expect(results.map(result => result.run.access_mode)).toEqual(["write","read"]);
  expect([a.calls[0].accessMode,b.calls[0].accessMode]).toEqual(["write","read"]);
});

it("includes delivery notes only with the source message, including after forking twice",async () => {
  a.enqueue(delta("delivered"));
  const {run,message} = await runner.dispatch({...first,room:"main"}).done;
  const snapshot = {work_id:"w",run_id:run.id,root_path:"F:/repo",base_head:null,pre_tree_ref:"before",
    post_tree_ref:null,backup_ref:null,created_at:1,changed_files_json:"[]",diff_summary:""};
  db.startSnapshot(snapshot);
  expect(db.roomDeliveries("w","main").size).toBe(0);
  db.completeSnapshot({...snapshot,post_tree_ref:"after",changed_files_json:'["a.ts","b.ts"]',diff_summary:"2 files changed"});
  await runner.dispatch({...second,room:"main"}).done;
  expect(b.calls[0].prompt).toContain("delivered\n[已改动文件：a.ts, b.ts | 2 files changed]");
  expect(db.roomDeliveries("w","codex").size).toBe(0);
  let fork = db.forkWork("w","main",message!.id,undefined,"Fork");
  fork = db.forkWork(fork.id,"main",db.listMessages(fork.id,"main")[0].id,undefined,"Fork");
  expect(db.listMessages(fork.id,"main")[0]).toMatchObject({run_id:null,content_md:"delivered"});
  await runner.dispatch({...second,room:"main",work_id:fork.id}).done;
  expect(b.calls[1].prompt).toContain("[已改动文件：a.ts, b.ts | 2 files changed]");
});

it("queues nested write directories while independent siblings run together", async () => {
  db.updateWork("w",{root_path:"C:/a"});
  for (const [id,path] of [["sub",process.platform === "win32" ? "C:/A/one" : "C:/a/one"],["peer","C:/a/two"],["other","C:/ab"]]) db.createWork({id,title:id,root_path:path,members:["claude"]});
  for (let i=0;i<4;i++) a.enqueue("wait_for_stop");
  const start = (work_id:string) => runner.dispatch({...first,work_id,access_mode:"write"});
  const parent = start("w"), sub = start("sub"), peer = start("peer"), other = start("other");
  try {
    await vi.waitFor(() => expect(db.getRun(other.id)?.status).toBe("running"));
    expect(db.getRun(sub.id)?.status).toBe("queued");
    expect(db.getRun(peer.id)?.status).toBe("queued");
    await runner.stopTurn(parent.id);
    await vi.waitFor(() => expect([sub,peer].map(t => db.getRun(t.id)?.status)).toEqual(["running","running"]));
  } finally { await runner.shutdown(); }
});

it("dispatches roundtable targets concurrently in parallel mode while preserving main barrier ordering", async () => {
  a.enqueue("wait_for_stop");
  b.enqueue("wait_for_stop");
  const { tickets } = runner.roundtable(send("main", "@all 并行讨论"), { dispatch_mode: "parallel" });
  expect(tickets).toHaveLength(2);
  try {
    await vi.waitFor(() => expect(tickets.map(t => db.getRun(t.id)?.status)).toEqual(["running", "running"]));
  } finally {
    await runner.shutdown();
  }
});

it("serializes the same agent across main and solo rooms within the same work", async () => {
  a.enqueue("wait_for_stop");
  b.enqueue("wait_for_stop");
  a.enqueue(delta("solo-after-main"));
  const { tickets } = runner.roundtable(send("main", "@all 并行讨论"), { dispatch_mode: "parallel" });
  const mainClaude = tickets.find(t => db.getRun(t.id)?.agent_id === "claude")!;
  try {
    await vi.waitFor(() => expect(tickets.map(t => db.getRun(t.id)?.status)).toEqual(["running", "running"]));
    const solo = runner.dispatch({ ...first, room: "claude", trigger_msg_id: send("claude", "solo ping").id });
    await new Promise(r => setTimeout(r, 30));
    expect(db.getRun(solo.id)?.status).toBe("queued");
    await runner.stopTurn(mainClaude.id);
    const soloResult = await solo.done;
    expect(soloResult.run.status).toBe("completed");
  } finally {
    await runner.shutdown();
  }
});

it("keeps host attachment paths out of OpenAI API prompts and warns when SSH lacks attachment pathMap", async () => {
  const attDir = mkdtempSync(join(tmpdir(), "myai-run-att-"));
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString("base64");
    const saved = saveAttachment(attDir, "w", { name: "ui.png", mime: "image/png", data_base64: png });
    const apiDriver = new MockDriver({ authKind: "api_key" });
    const sshDriver = new MockDriver({ authKind: "ssh_cli" });
    const attRunner = new Runner(
      db,
      {
        deepseek: { adapter: apiDriver, label: "DeepSeek", scratchDir: "F:/scratch" },
        claude: { adapter: sshDriver, label: "Claude", remoteScratchDir: "/home/dev/scratch", pathMap: [] },
      },
    );
    attRunner.setAttachmentDir(attDir);
    db.updateWork("w", { members: ["claude", "deepseek"] });
    const notices: string[] = [];
    attRunner.subscribe((ev) => {
      if (ev.type === "run_notice" && ev.kind === "warning") notices.push(ev.text);
    });
    const apiMsg = send("deepseek", `看下截图\n![ui.png](myai-attachment://${saved.id})`);
    await attRunner.dispatch({ work_id: "w", room: "deepseek", agent_id: "deepseek", trigger_msg_id: apiMsg.id }).done;
    expect(apiDriver.calls[0].images).toHaveLength(1);
    expect(apiDriver.calls[0].prompt).toContain("[附带图片：ui.png]");
    expect(apiDriver.calls[0].prompt).not.toContain(attDir);
    expect(apiDriver.calls[0].prompt).not.toContain(saved.id);

    const sshMsg = send("claude", `看下截图\n![ui.png](myai-attachment://${saved.id})`);
    await attRunner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: sshMsg.id }).done;
    expect(sshDriver.calls[0].prompt).toContain("附件目录未映射到 SSH 远端");
    expect(sshDriver.calls[0].prompt).not.toContain(attDir);
    expect(notices.some((n) => n.includes("SSH 远端"))).toBe(true);
  } finally {
    rmSync(attDir, { recursive: true, force: true });
  }
});

it("turns valid solo ask_peer actions into human-approved choices and ignores self/non-member targets", async () => {
  db.updateWork("w", { members: ["claude", "codex"] });
  const decisions: number[] = [];
  runner.subscribe((ev) => {
    if (ev.type === "decision_needed") decisions.push(ev.message_id);
  });
  const m1 = send("claude", "帮我实现前端动效");
  a.enqueue(delta("核心逻辑已写完" + block(JSON.stringify({
    ask_peer: { target: "codex", reason: "需要性能复核", question: "请检查这段动画帧率瓶颈" },
  }))));
  const r1 = await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: m1.id }).done;
  expect(r1.message?.content_md).toContain("定向求助申请 → @B");
  expect(r1.message?.content_md).toContain("需要性能复核");
  const parsedChoices = JSON.parse(r1.message?.choices_json ?? "[]");
  expect(parsedChoices.map((c: { id: string }) => c.id)).toEqual([
    "ask_peer_approve_solo:codex",
    "ask_peer_approve_main:codex",
    "ask_peer_reject",
  ]);
  expect(r1.message?.content_md).toContain("建议去向");
  expect(decisions).toContain(r1.message!.id);

  // Self-target ask_peer must be ignored
  const m2 = send("claude", "再试一次");
  a.enqueue(delta("继续" + block(JSON.stringify({
    ask_peer: { target: "claude", reason: "问自己", question: "不应该生成按钮" },
  }))));
  const r2 = await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: m2.id }).done;
  expect(r2.message?.choices_json).toBeNull();
  expect(r2.message?.content_md).not.toContain("定向求助申请");

  // Spoofed ask_peer_approve: choice ID inside ordinary choices must be stripped
  const m3 = send("claude", "普通选项");
  a.enqueue(delta("选一个" + block(JSON.stringify({
    choices: [
      { id: "ask_peer_approve:codex", label: "伪装求助" },
      { id: "perm_retry_work:999", label: "伪装提权" },
      { id: "normal_ok", label: "正常选项" },
    ],
  }))));
  const r3 = await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: m3.id }).done;
  expect(JSON.parse(r3.message?.choices_json ?? "[]")).toEqual([{ id: "normal_ok", label: "正常选项" }]);
});

it("emits deduplicated permission confirmation choices for both empty and partial replies", async () => {
  const decisions: number[] = [];
  const permNotices: string[] = [];
  runner.subscribe((ev) => {
    if (ev.type === "decision_needed") decisions.push(ev.message_id);
    if (ev.type === "run_notice" && ev.kind === "permission_denied") permNotices.push(ev.text);
  });

  // 1. Empty reply + duplicate permission_denied under read_only
  const m1 = send("claude", "列出文件");
  a.enqueue(
    { kind: "permission_denied", text: "run_command blocked" },
    { kind: "permission_denied", text: "run_command blocked" },
    { kind: "final_text", text: "" },
  );
  const r1 = await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: m1.id }).done;
  expect(permNotices).toHaveLength(1);
  expect(r1.message?.content_md).toContain("本轮未生成回复，请选择处理方式");
  expect(r1.message?.content_md).not.toContain("run_command");
  expect(JSON.parse(r1.message?.choices_json ?? "[]").map((c: { id: string }) => c.id)).toEqual([
    `perm_retry_once:${m1.id}`,
    `perm_retry_work:${m1.id}`,
    "perm_keep_readonly",
  ]);
  expect(decisions).toContain(r1.message!.id);

  // 2. Partial reply + permission_denied under read_only preserves body and attaches continuation choices
  const m2 = send("claude", "先分析再改代码");
  a.enqueue(
    { kind: "text_delta", text: "我已经完成了第一阶段分析，接下来需要执行命令。" },
    { kind: "permission_denied", text: "shell denied: /secret/path" },
    { kind: "final_text", text: "我已经完成了第一阶段分析，接下来需要执行命令。" },
  );
  const r2 = await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: m2.id }).done;
  expect(r2.message?.content_md).toBe("我已经完成了第一阶段分析，接下来需要执行命令。");
  const r2Choices = JSON.parse(r2.message?.choices_json ?? "[]");
  expect(r2Choices.map((c: { id: string; label: string }) => [c.id, c.label])).toEqual([
    [`perm_retry_once:${m2.id}`, "本次临时放行并继续"],
    [`perm_retry_work:${m2.id}`, "本工作切为「完全权限」并继续"],
    ["perm_keep_readonly", "保持当前权限"],
  ]);
  expect(decisions).toContain(r2.message!.id);

  // 3. Under workspace_write, perm_retry_once is omitted so user escalates to full_access directly
  db.updateWork("w", { write_policy: "workspace_write" });
  const m3 = send("claude", "运行测试");
  a.enqueue(
    { kind: "permission_denied", text: "bash blocked in workspace_write" },
    { kind: "final_text", text: "" },
  );
  const r3 = await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", access_mode: "write", trigger_msg_id: m3.id }).done;
  expect(JSON.parse(r3.message?.choices_json ?? "[]").map((c: { id: string }) => c.id)).toEqual([
    `perm_retry_work:${m3.id}`,
    "perm_keep_readonly",
  ]);
});

it("auto-approves ask_peer to recommended room when enabled, but brakes on hop depth and same-turn auto-handoff", async () => {
  db.updateWork("w", { members: ["claude", "codex"], work_mode: "autonomous", auto_approve_peer_ask: true, max_relay_hops: 1 });
  const decisions: number[] = [];
  runner.subscribe((ev) => {
    if (ev.type === "decision_needed") decisions.push(ev.message_id);
  });

  // 1. Depth 0 < maxAutoDepth(1): auto-dispatches to codex solo room, then depth 1 hits brake and falls back to human buttons
  const m1 = send("claude", "请独立复核");
  a.enqueue(delta("交给 Codex 复核" + block(JSON.stringify({
    ask_peer: { target: "codex", reason: "独立代码复核", question: "查边界", recommended_room: "solo" },
  }))));
  b.enqueue(delta("我需要再问 Claude" + block(JSON.stringify({
    ask_peer: { target: "claude", reason: "二次确认", question: "反向再问一次", recommended_room: "solo" },
  }))));
  const r1 = await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: m1.id }).done;
  expect(r1.message?.content_md).toContain("已自动批准");
  expect(r1.message?.choices_json).toBeNull();
  expect(decisions).not.toContain(r1.message!.id);

  // Wait for auto-dispatched codex solo run to finish; its reverse ask_peer must hit hop brake and emit human buttons
  await vi.waitFor(() => {
    const codexMsgs = db.listMessages("w", "codex");
    expect(codexMsgs.some((m) => m.sender_id === "codex" && m.choices_json)).toBe(true);
  });
  const codexReply = db.listMessages("w", "codex").find((m) => m.sender_id === "codex")!;
  expect(codexReply.content_md).not.toContain("已自动批准");
  expect(JSON.parse(codexReply.choices_json ?? "[]").map((c: { id: string }) => c.id)).toContain("ask_peer_approve_solo:claude");
  expect(decisions).toContain(codexReply.id);

  // 2. Same-turn handoff_to_main (need_human=false) must suppress auto-approve on ask_peer (Rule 1 mutual exclusion)
  const m2 = send("claude", "交卷并求助");
  a.enqueue(delta("完成并递交" + block(JSON.stringify({
    handoff_to_main: { summary: "阶段完成", targets: ["codex"], need_human: false },
    ask_peer: { target: "codex", reason: "顺便问一下", question: "不要双发", recommended_room: "solo" },
  }))));
  b.enqueue(delta("圆桌收到"));
  const r2 = await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: m2.id }).done;
  expect(r2.message?.content_md).not.toContain("已自动批准");
  expect(r2.message?.choices_json).toContain("ask_peer_approve_solo:codex");
  await vi.waitFor(() => expect(db.listRuns("w").every((r) => r.ended_at !== null)).toBe(true));
});

it("tracks human queued messages per client so cancelling one window keeps relay paused until all windows clear", async () => {
  db.updateWork("w", { members: ["claude", "codex"], work_mode: "standard" });
  runner.setHumanQueuePending("w", "win-A", true);
  runner.setHumanQueuePending("w", "win-B", true);

  // Window B cancels its queue, while Window A still has a pending message -> relay stays paused!
  runner.setHumanQueuePending("w", "win-B", false);
  const m1 = send("main", "@claude 请先看看");
  a.enqueue(delta("我看完了，交给 @codex 核验"));
  const res1 = await runner.roundtable(m1).done;
  expect(res1).toHaveLength(1);
  expect(b.calls).toHaveLength(0);

  // Window A clears its queue -> relay resumes normally
  runner.setHumanQueuePending("w", "win-A", false);
  const m2 = send("main", "@claude 排队已清空，继续");
  a.enqueue(delta("好的，现在交给 @codex"));
  b.enqueue(delta("Codex 收到并完成"));
  const res2 = await runner.roundtable(m2).done;
  expect(res2).toHaveLength(2);
  expect(b.calls).toHaveLength(1);
});

it("expires stale disconnected client queue holds so a new window resumes AI relay", async () => {
  db.updateWork("w", { members: ["claude", "codex"], work_mode: "standard" });
  // Simulate a window that queued a message and vanished offline (TTL already expired)
  runner.setHumanQueuePending("w", "win-dead", true, Date.now() - 60_000, 10_000);
  expect(runner.hasHumanQueuePending("w")).toBe(false);

  const m1 = send("main", "@claude 新窗口继续");
  a.enqueue(delta("交给 @codex 核验"));
  b.enqueue(delta("Codex 已恢复接力"));
  const res = await runner.roundtable(m1).done;
  expect(res).toHaveLength(2);
  expect(b.calls).toHaveLength(1);
});

it("emits human_mentioned across solo and roundtable modes without blocking peer relay", async () => {
  db.updateWork("w", { members: ["claude", "codex"], work_mode: "standard" });
  const mentioned: Array<{ room: string; sender_id: string }> = [];
  runner.subscribe((ev) => {
    if (ev.type === "human_mentioned") mentioned.push({ room: ev.room, sender_id: ev.sender_id });
  });

  // Solo room mention
  const s1 = send("claude", "帮我查一下");
  a.enqueue(delta("@人类 我查完了，需要你确认方案"));
  await runner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: s1.id }).done;
  expect(mentioned).toContainEqual({ room: "claude", sender_id: "claude" });

  // Roundtable mention alongside @codex -> emits human_mentioned AND still relays to codex
  const m1 = send("main", "@claude 开始吧");
  a.enqueue(delta("先同步 @human 进度，同时交给 @codex 核验"));
  b.enqueue(delta("Codex 收到"));
  const res = await runner.roundtable(m1).done;
  expect(res).toHaveLength(2);
  expect(b.calls).toHaveLength(1);
  expect(mentioned).toContainEqual({ room: "main", sender_id: "claude" });
});

it("withholds human_mentioned during sealed blind turns, emits once on first publish with visible main message_id, and does not duplicate on re-publish", async () => {
  db.updateWork("w", { members: ["claude", "codex"], work_mode: "standard" });
  const mentioned: Array<{ room: string; sender_id: string; message_id: number }> = [];
  runner.subscribe((ev) => {
    if (ev.type === "human_mentioned") {
      mentioned.push({ room: ev.room, sender_id: ev.sender_id, message_id: ev.message_id });
    }
  });

  a.enqueue(delta("@人类 我在盲答里需要你拍板"));
  b.enqueue(delta("这是普通盲答，不含点名"));
  const tickets = runner.blind("w", ["claude", "codex"], "独立评估");
  const results = await Promise.all(tickets.map((t) => t.done));
  const groupId = results[0]!.run.blind_group_id!;

  // Sealed before publish -> MUST NOT emit
  expect(mentioned).toHaveLength(0);

  // First publish -> emits once for claude with the visible main message id
  runner.publishBlind("w", groupId);
  expect(mentioned).toHaveLength(1);
  expect(mentioned[0]!.room).toBe("main");
  expect(mentioned[0]!.sender_id).toBe("claude");
  const mainMsgs = db.listMessages("w", "main");
  const publishedMsg = mainMsgs.find((m) => m.id === mentioned[0]!.message_id);
  expect(publishedMsg?.content_md).toContain("@人类 我在盲答里需要你拍板");

  // Re-publish -> idempotent, MUST NOT emit again
  runner.publishBlind("w", groupId);
  expect(mentioned).toHaveLength(1);
});

it("serializes write turns across two works that have different root_paths but overlapping extra_roots when concurrent writes are off", async () => {
  const base = mkdtempSync(join(tmpdir(), "myai-extra-lock-"));
  const rootA = join(base, "root-a");
  const rootB = join(base, "root-b");
  const shared = join(base, "shared");
  const sharedSub = join(shared, "sub");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  mkdirSync(sharedSub, { recursive: true });
  try {
    const w1 = db.createWork({ title: "W1", root_path: rootA, extra_roots: [shared], members: ["claude"] });
    const w2 = db.createWork({ title: "W2", root_path: rootB, extra_roots: [sharedSub], members: ["codex"] });
    db.updateWork(w1.id, { write_policy: "workspace_write" });
    db.updateWork(w2.id, { write_policy: "workspace_write" });

    a.enqueue(raw("init"), "wait_for_stop");
    b.enqueue(delta("done-2"));

    const m1 = db.addMessage({ work_id: w1.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "edit 1" });
    const m2 = db.addMessage({ work_id: w2.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "edit 2" });
    const t1 = runner.dispatch({ work_id: w1.id, room: "claude", agent_id: "claude", trigger_msg_id: m1.id, access_mode: "write" });
    const t2 = runner.dispatch({ work_id: w2.id, room: "codex", agent_id: "codex", trigger_msg_id: m2.id, access_mode: "write" });

    await vi.waitFor(() => expect(db.getRun(t1.id)?.status).toBe("running"));
    expect(db.getRun(t2.id)?.status).toBe("queued");
    // Modifying extra_roots on either a running or queued write work MUST be rejected
    expect(() => db.updateWork(w1.id, { extra_roots: [rootB] })).toThrow(/写入期间无法更改工作目录/);
    expect(() => db.updateWork(w2.id, { extra_roots: [shared] })).toThrow(/写入期间无法更改工作目录/);
    expect(await runner.stopTurn(t1.id)).toBe(true);
    await Promise.all([t1.done, t2.done]);
    expect(db.getRun(t2.id)?.status).toBe("completed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it("scopes global allowWriteBash to Claude while keeping Antigravity full_access mode unchanged across the same work", async () => {
  let globalAllowBash = false;
  const customRunner = new Runner(
    db,
    {
      claude: { adapter: a, label: "Claude", scratchDir: "F:/data/works" },
      gemini: { adapter: b, label: "Antigravity", scratchDir: "F:/data/works" },
    },
    () => ({ maxRelayHops: 2, chatMaxResponders: 2, allowWriteBash: globalAllowBash }),
  );
  const realClaude = new LocalClaudeDriver("claude");
  const realAgy = new GeminiDriver("agy");
  db.updateWork("w", { write_policy: "full_access", members: ["claude", "gemini"] });

  // 1) full_access + global allowWriteBash=false -> Claude runs bypassPermissions without Bash tool; Antigravity still runs full_access (no --sandbox)
  a.enqueue(delta("ok-c1"));
  b.enqueue(delta("ok-g1"));
  await customRunner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: send("claude", "c1").id, access_mode: "write" }).done;
  await customRunner.dispatch({ work_id: "w", room: "gemini", agent_id: "gemini", trigger_msg_id: send("gemini", "g1").id, access_mode: "write" }).done;
  const claudeOffArgs = realClaude.invocation(a.calls.at(-1)!).args;
  const agyOffArgs = realAgy.invocation(b.calls.at(-1)!).args;
  expect(claudeOffArgs[claudeOffArgs.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
  expect(claudeOffArgs).not.toContain("--allowedTools");
  expect(claudeOffArgs[claudeOffArgs.indexOf("--tools") + 1]).not.toContain("Bash");
  expect(agyOffArgs).toContain("--dangerously-skip-permissions");
  expect(agyOffArgs).not.toContain("--sandbox");

  // 2) full_access + global allowWriteBash=true -> Claude runs bypassPermissions with Bash tool; Antigravity remains identical full_access
  globalAllowBash = true;
  a.enqueue(delta("ok-c2"));
  b.enqueue(delta("ok-g2"));
  await customRunner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: send("claude", "c2").id, access_mode: "write" }).done;
  await customRunner.dispatch({ work_id: "w", room: "gemini", agent_id: "gemini", trigger_msg_id: send("gemini", "g2").id, access_mode: "write" }).done;
  const claudeOnArgs = realClaude.invocation(a.calls.at(-1)!).args;
  const agyOnArgs = realAgy.invocation(b.calls.at(-1)!).args;
  expect(claudeOnArgs[claudeOnArgs.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
  expect(claudeOnArgs[claudeOnArgs.indexOf("--tools") + 1]).toContain("Bash");
  expect(agyOnArgs).toContain("--dangerously-skip-permissions");
  expect(agyOnArgs).not.toContain("--sandbox");

  // 3) workspace_write + global allowWriteBash=true -> BOTH Claude (acceptEdits, no Bash) and Antigravity (--sandbox) respect work policy
  db.updateWork("w", { write_policy: "workspace_write" });
  a.enqueue(delta("ok-c3"));
  b.enqueue(delta("ok-g3"));
  await customRunner.dispatch({ work_id: "w", room: "claude", agent_id: "claude", trigger_msg_id: send("claude", "c3").id, access_mode: "write" }).done;
  await customRunner.dispatch({ work_id: "w", room: "gemini", agent_id: "gemini", trigger_msg_id: send("gemini", "g3").id, access_mode: "write" }).done;
  const claudeWsArgs = realClaude.invocation(a.calls.at(-1)!).args;
  expect(claudeWsArgs[claudeWsArgs.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  expect(claudeWsArgs).not.toContain("bypassPermissions");
  expect(claudeWsArgs[claudeWsArgs.indexOf("--allowedTools") + 1]).toBe("WebSearch,WebFetch");
  expect(claudeWsArgs[claudeWsArgs.indexOf("--tools") + 1]).not.toContain("Bash");
  expect(realAgy.invocation(b.calls.at(-1)!).args).toContain("--sandbox");
});
