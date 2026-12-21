import { expect, it, onTestFinished } from "vitest";
import { Store } from "../src/db/store.ts";
import { turnCounts } from "../src/drivers/codex.ts";
import { buildContext } from "../src/orchestrator/context.ts";

let db: Store;
function setup() {
  db = new Store(":memory:");
  onTestFinished(() => db.close());
  db.createWork({ id: "w", title: "Handoff", members: ["codex", "claude"] });
  return (content_md: string, sender_kind: "human" | "agent" | "system" = "human") =>
    db.addMessage({ work_id: "w", room: "main", content_md, sender_kind,
      sender_id: sender_kind === "agent" ? "codex" : sender_kind });
}

it("previews locally with UI numbering, source anchors, constraints and bounded, non-recursive handoffs", () => {
  const send = setup();
  send("各位 能看到吗");
  send("notice", "system");
  send("最开始的目标是手机远程查看任务树");
  send("只改主仓，不要更新自用包");
  send("已完成 " + "中间".repeat(800) + " 已提交 d783fd1，等候验证。", "agent");
  for (let i = 0; i < 60; i++) send("普通进度 " + i + "\n```txt\nHUGE_OUTPUT\n```", "agent");
  send("下一步还有待确认的需求", "agent");
  send("当前问题是费用偏高");
  const key = { work_id: "w", room: "main", agent_id: "codex" };
  db.saveSession(key, { provider_session_ref: "original" });
  const p = db.previewCompactRoom("w", "main");
  expect(p.summary).toContain("[human #2] 最开始");
  expect(p.summary).toContain("不要更新自用包");
  expect(p.summary).toContain("d783fd1");
  expect(p.summary).toContain("当前问题");
  expect(p.summary).not.toMatch(/能看到吗|HUGE_OUTPUT/);
  expect(db.getSession(key)?.provider_session_ref).toBe("original");
  expect(db.listMessages("w", "main")).toHaveLength(67);
  db.compactRoom("w", "main", p.summary, p.revision);
  expect(db.getSession(key)?.provider_session_ref).toBeNull();
  for (let i = 0; i < 8; i++) {
    send("继续第 " + i + " 轮");
    const { message } = db.compactRoom("w", "main");
    expect(message.content_md.length).toBeLessThan(8150);
    expect(message.content_md.match(/手机远程查看/g)).toHaveLength(1);
    expect(message.content_md).toContain("继续第 " + i + " 轮");
  }
  const task = send("依据交接继续");
  const prompt = buildContext(db.listMessages("w", "main"), "codex", 0, true, task.id).prompt;
  expect(prompt).toContain("手机远程查看");
  expect(prompt).not.toMatch(/HUGE_OUTPUT|能看到吗/);
  expect(prompt.match(/上下文压缩检查点/g)).toHaveLength(1);
});

it("does not apply stale previews or restore discarded content across a manual checkpoint", () => {
  const send = setup();
  send("最开始的目标是 OLD_CONTENT");
  const p = db.previewCompactRoom("w", "main");
  send("最新改动");
  expect(() => db.compactRoom("w", "main", p.summary, p.revision)).toThrow(/重新预览/);
  expect(db.listMessages("w", "main")).toHaveLength(2);
  db.compactRoom("w", "main", "人工修订 FINAL");
  send("新要求");
  const next = db.previewCompactRoom("w", "main");
  expect(next.summary).toContain("人工修订 FINAL");
  expect(next.summary).not.toContain("OLD_CONTENT");
  expect(next.summary).toContain("新要求");
  expect(next.compacted_count).toBe(1);
});

it("keeps handoff and task despite oversized intervening history, including long edited notes", () => {
  const send = setup();
  send("旧消息");
  db.compactRoom("w", "main", "开头" + "a".repeat(4000) + "重要限制" + "b".repeat(2000));
  send("追加条件");
  const preview = db.previewCompactRoom("w", "main");
  expect(preview.summary).toContain("重要限制");
  expect(preview.summary).toContain("追加条件");
  db.compactRoom("w", "main");
  for (let i = 0; i < 12; i++) send("某次回复".repeat(2500), "agent");
  const trigger = send("继续当前任务");
  const { prompt } = buildContext(db.listMessages("w", "main"), "codex", 0, true, trigger.id);
  expect(prompt).toContain("重要限制");
  expect(prompt).toContain("继续当前任务");
  expect(prompt.length).toBeLessThan(96500);
});

it("counts only this turn across multiple tool/model calls after resume", () => {
  const first = { total: { inputTokens: 429455, outputTokens: 500 }, last: { inputTokens: 43493, outputTokens: 50 } };
  const last = { total: { inputTokens: 5931386, outputTokens: 1000 }, last: { inputTokens: 128492 } };
  expect(turnCounts(first, last, true)).toMatchObject({ input_tokens: 5545424, output_tokens: 550 });
  expect(turnCounts(first, last, false).input_tokens).toBe(5931386);
  expect(turnCounts({}, last, true).input_tokens).toBeUndefined();
});

it("normalizes historical Codex thread totals in usage summaries without rewriting audit records", () => {
  setup();
  function run(ref: string, input_tokens: number, scoped = false) {
    const r = db.createRun({ work_id: "w", room: "main", agent_id: "codex", envelope_snapshot: "" });
    db.addRunEvent({ run_id: r.id, seq: 1, event_kind: "session_ref", payload_json: JSON.stringify({kind:"session_ref",ref}) });
    db.recordUsage(r.id, { input_tokens, output_tokens: input_tokens / 10, context_window: 258400, ...(scoped ? { usage_scope: "turn" } : {}) });
    db.updateRunStatus(r.id, "completed");
    return r.id;
  }
  run("a", 100);
  run("b", 200);
  const last = run("a", 300);
  run("a", 400, true);
  expect(db.usageSummary("w")[0]?.usage).toMatchObject({ input_tokens: 900, output_tokens: 90 });
  expect(db.usageSummary()[0]?.usage.input_tokens).toBe(900);
  expect(JSON.parse(db.getRun(last)!.usage_json).input_tokens).toBe(300);
});
