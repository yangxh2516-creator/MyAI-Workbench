import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Store } from "../src/db/store.ts";
import { buildEnvelope } from "../src/orchestrator/envelope.ts";
import type { Message, Run } from "@myai/shared/contracts";

let dir: string;
let file: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "myai-store-"));
  file = join(dir, "store.db");
  store = new Store(file);
  for (const id of ["A", "B"]) store.createWork({ id, title: id });
});

it("allocates durable per-work rule numbers and rejects oversized content and activation overflow atomically", () => {
  const rules = Array.from({ length: 8 }, () => store.createBoardItem({ ...item, content: "😀".repeat(120) }));
  expect(rules.map(r => r.short_no)).toEqual([1,2,3,4,5,6,7,8]);
  expect(store.createBoardItem({ ...item, work_id: "B" }).short_no).toBe(1);
  expect(() => store.createBoardItem(item)).toThrow(/合并或归档/);
  expect(() => store.updateBoardItem("A", rules[0].id, { content: "😀".repeat(121) })).toThrow(/120/);
  expect(() => store.createBoardItem({ ...item, source_sender_id: "codex", content: "字".repeat(121) })).toThrow(/120/);
  const p = store.createBoardItem({ ...item, source_sender_id: "codex" });
  expect(p.short_no).toBe(9);
  expect(() => store.reviewProposal("A", p.id, "confirm")).toThrow(/合并或归档/);
  expect(store.getWork("A")?.board_version).toBe(8);
  store.archiveBoardItem("A", rules[0].id);
  expect(store.reviewProposal("A", p.id, "confirm").short_no).toBe(9);
  store.deleteBoardItem("A", p.id);
  expect(store.createBoardItem(item).short_no).toBe(9);
});

it("migrates earlier blackboards and change history, including previously deleted rules", () => {
  const kept = store.createBoardItem(item);
  const gone = store.createBoardItem(item);
  store.deleteBoardItem("A", gone.id);
  store.close();
  const old = new DatabaseSync(file);
  try {
    old.exec("DROP INDEX idx_board_number; ALTER TABLE blackboard_items DROP COLUMN short_no; ALTER TABLE works DROP COLUMN last_rule_no");
    old.prepare("UPDATE works SET board_changes=? WHERE id='A'").run(JSON.stringify([
      { version: 1, id: kept.id, kind: "新增" }, { version: 2, id: gone.id, kind: "新增" }, { version: 3, id: gone.id, kind: "归档" },
    ]));
  } finally { old.close(); }
  store = new Store(file);
  expect(store.listBoardItems("A")[0].short_no).toBe(1);
  expect(store.boardChanges("A").map(c => c.short_no)).toEqual([1,2,2]);
  expect(store.createBoardItem(item).short_no).toBe(3);
});

it.each(["queued", "starting", "running"] as const)("protects a work with a %s run", status => {
  const r = run();
  store.updateRunStatus(r.id, status);
  expect(() => store.deleteWork("A")).toThrow(/未结束/);
  expect(store.getWork("A")).toBeDefined();
  expect(store.deleteWork("B")).toBe(true);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const key = { work_id: "A", room: "claude", agent_id: "claude" } as const;
const other = { ...key, work_id: "B" };
const codex = { ...key, room: "codex", agent_id: "codex" } as const;
const main = { ...key, room: "main" } as const;
const item = { work_id: "A", column_kind: "goal_redline", content: "只读", source_sender_id: "human" } as const;
function message(room: Message["room"], work_id = "A") {
  return store.addMessage({ work_id, room, sender_id: "human", sender_kind: "human", content_md: "测试" });
}
function run(location: Pick<Run, "work_id" | "room" | "agent_id"> = key, prompt: number | null = null) {
  return store.createRun({ ...location, envelope_snapshot: "", prompt_upto_msg_id: prompt });
}

it("initializes the thirteen tables, message index, WAL and enforced foreign keys", () => {
  const reader = new DatabaseSync(file);
  try {
    expect(reader.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(reader.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()).toHaveLength(13);
    expect(reader.prepare("PRAGMA index_info('idx_messages_room')").all().map(r => r.name)).toEqual(["work_id", "room", "id"]);
  } finally { reader.close(); }
  expect(() => message("main", "missing")).toThrow(/FOREIGN KEY/);
});

it("isolates work data and cascades deletion only inside the deleted work", () => {
  for (const location of [key, other]) {
    const work = location.work_id;
    store.saveSession(location, { provider_session_ref: work });
    store.createBoardItem({ ...item, work_id: work, content: work });
    const trigger = message("claude", work);
    const r = store.createRun({ ...location, envelope_snapshot: "", trigger_msg_id: trigger.id });
    store.addMessage({ work_id: work, room: "claude", sender_kind: "agent", sender_id: "claude", content_md: work, run_id: r.id });
    store.addRunEvent({ run_id: r.id, seq: 1, event_kind: "raw", payload_json: '"原始行"' });
  }
  expect(store.listWorks()).toHaveLength(2);
  expect(store.getSession(key)?.provider_session_ref).toBe("A");
  expect(store.getSession(other)?.provider_session_ref).toBe("B");
  expect(store.listBoardItems("A").map(i => i.content)).toEqual(["A"]);
  const id = store.listMessages("A", "claude")[1].run_id!;
  expect(store.listRunEvents(id)[0].payload_json).toBe('"原始行"');
  expect(() => store.deleteWork("A")).toThrow(/运行/);
  store.updateRunStatus(id, "stopped");
  expect(store.deleteWork("A")).toBe(true);
  expect(store.listRunEvents(id)).toEqual([]);
  expect(store.getRun(id)).toBeUndefined();
  expect(store.getSession(key)).toBeUndefined();
  expect(store.listBoardItems("B").map(i => i.content)).toEqual(["B"]);
  expect(store.listMessages("B", "claude")).toHaveLength(2);
});

it("queries strictly after the cursor and isolates rooms and agents on the roundtable", () => {
  for (const location of [key, codex, main]) {
    const first = message(location.room);
    const second = message(location.room);
    message(location.room, "B");
    expect(store.listMessages("A", location.room, first.id)).toEqual([second]);
    store.updateRunStatus(run(location, first.id).id, "completed");
    expect(store.getSession(location)?.last_seen_msg_id).toBe(first.id);
  }
  expect(store.getSession({ ...main, agent_id: "codex" })).toBeUndefined();
  expect(store.getSession(key)?.last_seen_msg_id).toBe(1);
  expect(store.getSession(codex)?.last_seen_msg_id).toBe(4);
  expect(() => run(key, message("main").id)).toThrow(/房间/);
});

it("advances only upon completion up to the frozen prompt, never backtracks on retry or stale runs", () => {
  store.saveSession(key, { provider_session_ref: "session" });
  const older = message("claude");
  const frozen = message("claude");
  const staleRun = run(key, older.id);
  for (const status of ["stopped", "failed", "usage_limit"] as const) {
    const r = run(key, frozen.id);
    store.updateRunStatus(r.id, status);
    expect(store.getSession(key)?.last_seen_msg_id).toBe(0);
    expect(() => store.updateRunStatus(r.id, "completed")).toThrow();
  }
  const success = run(key, frozen.id);
  store.updateRunStatus(success.id, "running");
  const late = message("claude");
  store.updateRunStatus(success.id, "completed");
  store.updateRunStatus(success.id, "completed");
  store.updateRunStatus(staleRun.id, "completed");
  store.saveSession(key, { cwd: "/tmp/project" });
  expect(store.getSession(key)).toMatchObject({ last_seen_msg_id: frozen.id, provider_session_ref: "session" });
  expect(store.listMessages("A", "claude", frozen.id)).toEqual([late]);
});

it("rolls back run completion when writing its session cursor fails", () => {
  const r = run(key, message("claude").id);
  const connection = new DatabaseSync(file);
  try {
    connection.exec(`CREATE TRIGGER fail_cursor BEFORE INSERT ON work_agent_sessions
      BEGIN SELECT RAISE(ABORT, 'cursor write failed'); END;`);
    expect(() => store.updateRunStatus(r.id, "completed")).toThrow(/cursor write failed/);
    expect(store.getRun(r.id)).toMatchObject({ status: "queued", ended_at: null });
    expect(store.getSession(key)).toBeUndefined();
  } finally { connection.close(); }
});

it("requires a non-null envelope and permits the empty L0 snapshot", () => {
  store.updateWork("A", { rigor_level: "L0" });
  expect(store.getRun(run().id)?.envelope_snapshot).toBe("");
  expect(() => store.createRun({ ...key, envelope_snapshot: null as unknown as string })).toThrow();
});

it("preserves live runs on open and recovers them only when explicitly requested", () => {
  const statuses: Run["status"][] = ["queued", "starting", "running", "stopped", "completed", "failed", "usage_limit"];
  const ids = statuses.map(status => {
    const r = run();
    return store.updateRunStatus(r.id, status).id;
  });
  store.close();
  store = new Store(file);
  expect(ids.map(id => store.getRun(id)?.status)).toEqual(statuses);
  expect(store.recoverInterruptedRuns()).toBe(3);
  for (const [i, id] of ids.entries()) {
    expect(store.getRun(id)).toMatchObject(i < 3 ? { status: "failed", error_text: "daemon_restart", ended_at: expect.any(Number) }
      : { status: statuses[i], error_text: null });
  }
  expect(store.recoverInterruptedRuns()).toBe(0);
});

it("invalidates all this work's references on an actual root change", () => {
  for (const location of [key, main, codex, other]) store.saveSession(location, { provider_session_ref: "ref", cwd: "/old" });
  store.updateWork("A", { title: "改名", root_path: null });
  expect(store.getSession(key)?.provider_session_ref).toBe("ref");
  store.updateWork("A", { root_path: "C:/workspace/demo-project" });
  expect(store.getSession(key)?.provider_session_ref).toBeNull();
  expect(store.getSession(main)?.provider_session_ref).toBeNull();
  expect(store.getSession(codex)?.provider_session_ref).toBeNull();
  expect(store.getSession(other)?.provider_session_ref).toBe("ref");
  store.saveSession(key, { provider_session_ref: "next" });
  store.updateWork("A", { root_path: "C:/workspace/demo-project" });
  expect(store.getSession(key)?.provider_session_ref).toBe("next");
  store.updateWork("A", { root_path: null });
  expect(store.getSession(key)?.provider_session_ref).toBeNull();
});

it("versions active board changes atomically including rollback after an insert failure", () => {
  const version = () => store.getWork("A")?.board_version;
  const a = store.createBoardItem(item);
  expect(a.introduced_in_version).toBe(1);
  expect(() => store.createBoardItem({ ...item, id: a.id })).toThrow(/UNIQUE/);
  expect(version()).toBe(1);
  store.updateBoardItem("A", a.id, { content: "新规则" });
  store.updateBoardItem("A", a.id, { content: "新规则" });
  expect(version()).toBe(2);
  const proposal = { ...item, source_sender_id: "claude" } as const;
  const p = store.createBoardItem(proposal);
  store.reviewProposal("A", store.createBoardItem(proposal).id, "reject");
  expect(version()).toBe(2);
  expect(store.reviewProposal("A", p.id, "confirm")).toMatchObject({ status: "active", introduced_in_version: 3 });
  expect(() => store.reviewProposal("A", p.id, "confirm")).toThrow();
  expect(store.archiveBoardItem("A", p.id).status).toBe("archived");
  store.deleteBoardItem("A", p.id);
  expect(version()).toBe(4);
  store.deleteBoardItem("A", a.id);
  expect(version()).toBe(5);
  expect(store.getWork("B")?.board_version).toBe(0);
});

it("holds blind proposals until all group runs settle, independently of evidence and other works", () => {
  const group = "g";
  const runs = [key, codex, other].map(k => store.createRun({ ...k, envelope_snapshot: "", blind_group_id: group }));
  const p = store.createBoardItem({ ...item, source_sender_id: "claude" }, group);
  expect(store.listBlindProposals("A", group)).toEqual([p]);
  expect(store.listBlindProposals("B", group)).toEqual([]);
  store.updateRunStatus(runs[0].id, "completed");
  expect(store.listBoardItems("A")).toEqual([]);
  expect(() => store.reviewProposal("A", p.id, "confirm")).toThrow(/尚未结束/);
  store.updateRunStatus(runs[1].id, "stopped");
  expect(store.listBoardItems("A")).toEqual([p]);
  expect(store.getWork("A")?.board_version).toBe(0);
});

it("backfills historical contributors before applying constructor fallback", () => {
  store.addMessage({work_id:"A",room:"main",sender_kind:"agent",sender_id:"old-agent",content_md:"历史",created_at:1});
  store.createRun({work_id:"A",room:"main",agent_id:"coder",envelope_snapshot:""});
  store.close();
  const old = new DatabaseSync(file);
  old.exec("ALTER TABLE works DROP COLUMN members_json");
  old.close();
  store = new Store(file, ["fallback"]);
  expect(store.getWork("A")?.members).toEqual(["old-agent","coder"]);
  expect(store.getWork("B")?.members).toEqual(["fallback"]);
  const session = {work_id:"A",room:"main",agent_id:"old-agent"};
  store.saveSession(session,{provider_session_ref:"previous"});
  expect(() => store.updateWork("A",{members:["old-agent"]})).toThrow(/运行/);
  store.updateWork("A",{members:["coder"]});
  store.updateWork("A",{members:["coder","old-agent"]});
  expect(store.getSession(session)?.provider_session_ref).toBeNull();
});

it("migrates old works to standard and preserves mode across repeated opens",()=>{
  store.close();
  const old = new DatabaseSync(file);
  old.exec("ALTER TABLE works DROP COLUMN work_mode");
  old.close();
  store = new Store(file);
  expect(store.getWork("A")?.work_mode).toBe("standard");
  const session = {work_id:"A",room:"main",agent_id:"claude"};
  store.saveSession(session,{provider_session_ref:"old-mode"});
  store.updateWork("A",{work_mode:"chat"});
  expect(store.getSession(session)?.provider_session_ref).toBeNull();
  store.close();
  store = new Store(file);
  expect(store.getWork("A")?.work_mode).toBe("chat");
  expect(store.getWork("B")?.work_mode).toBe("standard");
});

it("keeps message audit fields after the run leaves the recent runs window", () => {
  const first = run();
  store.setRunPrompt(first.id,"",null,0,"a".repeat(64),"#1");
  store.setActualModel(first.id,"resolved");
  const msg = store.addMessage({work_id:"A",room:"claude",sender_id:"claude",sender_kind:"agent",run_id:first.id,content_md:"done"});
  store.updateRunStatus(first.id,"completed");
  for (let i = 0; i < 55; i++) store.updateRunStatus(run().id,"completed");
  expect(store.listRuns("A").map(r => r.id)).not.toContain(first.id);
  expect(msg.run_audit).toEqual({actual_model_id:"resolved",input_msg_range:"#1",prompt_sha256:"a".repeat(64)});
  expect(store.listMessages("A","claude")).toEqual([msg]);
  expect(store.getMessage("A",msg.id)).toEqual(msg);
});

it("counts only reported output with positive elapsed run time toward throughput", () => {
  const db = new DatabaseSync(file);
  try {
    for (const [output, end] of [[100, 3000], [50, null], [70, 1000], [null, 9000]] as const) {
      const r = store.createRun({work_id:"A",room:"codex",agent_id:"codex",envelope_snapshot:""});
      db.prepare("UPDATE runs SET started_at=1000,ended_at=?,usage_json=? WHERE id=?")
        .run(end, JSON.stringify(output === null ? {} : {output_tokens:output}), r.id);
    }
    expect(store.usageSummary("A")[0]).toMatchObject({runs:4,usage:{output_tokens:220},
      timing:{output_tokens:100,duration_ms:2000}});
  } finally { db.close(); }
});

it("U32: tracks evidence provenance (self vs cited) and reconsider removes rule from subsequent envelopes while keeping frozen snapshot", () => {
  const humanMsg = store.addMessage({ work_id: "A", room: "main", sender_kind: "human", sender_id: "human", content_md: "测试失败日志" });
  const agentMsg = store.addMessage({ work_id: "A", room: "claude", sender_kind: "agent", sender_id: "claude", content_md: "我建议加一条规则" });

  // Cited external evidence vs self-cited proposal evidence
  const cited = store.createBoardItem({
    work_id: "A",
    column_kind: "lessons_learned",
    content: "外层事务失败不回滚磁盘",
    source_sender_id: "claude",
    evidence_msg_id: humanMsg.id,
  });
  const selfCited = store.createBoardItem({
    work_id: "A",
    column_kind: "lessons_learned",
    content: "单方自述规则",
    source_sender_id: "claude",
    evidence_msg_id: agentMsg.id,
  });
  expect(cited).toMatchObject({ evidence_room: "main", evidence_kind: "cited", decided_at: null });
  expect(selfCited).toMatchObject({ evidence_room: "claude", evidence_kind: "self", decided_at: null });

  // Confirm cited rule -> active with decided_at & board_version=1
  const active = store.reviewProposal("A", cited.id, "confirm");
  expect(active.status).toBe("active");
  expect(active.decided_at).toBeTypeOf("number");
  expect(store.getWork("A")?.board_version).toBe(1);

  // Freeze a blind snapshot BEFORE reconsidering
  const frozenBefore = {
    work: store.getWork("A")!,
    items: store.listBoardItems("A"),
    changes: store.boardChanges("A"),
  };

  // Reconsider active rule -> status='reconsider', board_version=2, keeps original decided_at & evidence
  const reconsidered = store.reconsiderBoardItem("A", active.id);
  expect(reconsidered).toMatchObject({
    status: "reconsider",
    decided_at: active.decided_at,
    evidence_msg_id: humanMsg.id,
    evidence_room: "main",
    evidence_kind: "cited",
  });
  expect(store.getWork("A")?.board_version).toBe(2);
  expect(store.boardChanges("A").at(-1)?.kind).toBe("复议");
  expect(() => store.reconsiderBoardItem("A", active.id)).toThrow(/只能复议生效条目/);

  // Frozen blind snapshot still sees the rule; next turn's live board does NOT
  const frozenEnv = buildEnvelope(frozenBefore, "claude", false, undefined, true);
  expect(frozenEnv.suffix).toContain("外层事务失败不回滚磁盘");
  const liveAfter = {
    work: store.getWork("A")!,
    items: store.listBoardItems("A"),
    changes: store.boardChanges("A"),
  };
  const liveEnv = buildEnvelope(liveAfter, "main", false, undefined, true);
  expect(liveEnv.suffix).not.toContain("外层事务失败不回滚磁盘");
  expect(liveEnv.suffix).toContain("黑板 v2");

  // Restore reconsidered rule -> active again, board_version=3, kind='恢复'
  const restored = store.reviewProposal("A", active.id, "confirm");
  expect(restored.status).toBe("active");
  expect(store.getWork("A")?.board_version).toBe(3);
  expect(store.boardChanges("A").at(-1)?.kind).toBe("恢复");

  // Reconsider again, then archive via reject -> archived without bumping version again
  store.reconsiderBoardItem("A", active.id);
  expect(store.getWork("A")?.board_version).toBe(4);
  const archived = store.reviewProposal("A", active.id, "reject");
  expect(archived.status).toBe("archived");
  expect(store.getWork("A")?.board_version).toBe(4);
});

it("U34: persists fork source provenance (work, room, message) across reopens", () => {
  const m = store.addMessage({ work_id: "A", room: "claude", sender_kind: "human", sender_id: "human", content_md: "分叉起点" });
  const forked = store.forkWork("A", "claude", m.id, "分支工作", " (分叉)");
  expect(forked).toMatchObject({
    fork_source_work_id: "A",
    fork_source_room: "claude",
    fork_source_msg_id: m.id,
  });
  store.close();
  store = new Store(file);
  expect(store.getWork(forked.id)).toMatchObject({
    fork_source_work_id: "A",
    fork_source_room: "claude",
    fork_source_msg_id: m.id,
  });
});

it("U42: clears stale expired authStatus when markAuthVerified is recorded and persists across reopens", () => {
  const failed = store.createRun({ work_id: "A", room: "main", agent_id: "deepseek", envelope_snapshot: "" });
  store.updateRunStatus(failed.id, "failed", { error_text: "HTTP 401 authentication failed" });
  expect(store.authStatus("deepseek")).toBe("expired");
  store.markAuthVerified("deepseek");
  expect(store.authStatus("deepseek")).toBe("ok");
  store.close();
  store = new Store(file);
  expect(store.authStatus("deepseek")).toBe("ok");
});

it("renumbers remaining blackboard rules sequentially after deleting an earlier rule", () => {
  const r1 = store.createBoardItem({ work_id: "A", column_kind: "lessons_learned", content: "规则一", source_sender_id: "human" });
  const r2 = store.createBoardItem({ work_id: "A", column_kind: "lessons_learned", content: "规则二", source_sender_id: "human" });
  expect([r1.short_no, r2.short_no]).toEqual([1, 2]);
  store.deleteBoardItem("A", r1.id);
  const afterDelete = store.listBoardItems("A");
  expect(afterDelete.map((i) => ({ id: i.id, short_no: i.short_no }))).toEqual([{ id: r2.id, short_no: 1 }]);
  const rNext = store.createBoardItem({ work_id: "A", column_kind: "goal_redline", content: "规则三", source_sender_id: "human" });
  expect(rNext.short_no).toBe(2);
});
