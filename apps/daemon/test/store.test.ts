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

it("migrates pre-trace runs without inventing a parent, clock or receipt", () => {
  const trigger = message("claude");
  const old = store.createRun({...key,trigger_msg_id:trigger.id,envelope_snapshot:""});
  store.updateRunStatus(old.id,"completed");
  store.close();
  const db = new DatabaseSync(file);
  try { db.exec("DROP TABLE run_traces"); } finally { db.close(); }
  store = new Store(file);
  const runs = store.listRuns("A");
  store.attachRunTraces("A",runs);
  expect(runs[0].trace).toMatchObject({
    relation:"history",root:"run:"+old.id,parent:null,started:null,input_count:null,title:"",related:[],
  });
  expect(store.runInputs("A",old.id)).toBeNull();
});

it("separates simultaneous replies included in a prompt from its actual dispatcher", () => {
  const trigger = message("main");
  const request = {...main, trigger_msg_id:trigger.id,envelope_snapshot:""};
  const a = store.createRun(request);
  const b = store.createRun({...request,agent_id:"codex"});
  const unrelated = store.createRun({...request,trigger_msg_id:message("main").id});
  const answer = (r:Run)=>store.addMessage({work_id:"A",room:"main",run_id:r.id,
    sender_kind:"agent",sender_id:r.agent_id,content_md:"回答"}).id;
  const ids = [answer(a),answer(b),answer(unrelated)];
  const child = store.createRun({...request,trigger_msg_id:ids[1]});
  store.setRunPrompt(child.id,"",ids[2],0,"a".repeat(64),"range",{room_ids:ids,notes_ids:[],notes_room:null});
  const page = store.listRuns("A");
  store.attachRunTraces("A",page);
  expect(page.find(r=>r.id===child.id)?.trace).toMatchObject({
    relation:"relay", parent:b.id, root:"msg:"+trigger.id, related:[a.id], input_count:3,
  });
  const sub = store.beginSupplement(child,"request-id","追加");
  store.finishSupplement("A",sub.id,"accepted");
  store.attachRunTraces("A",page);
  expect(page.find(r=>r.id===child.id)?.trace?.supplements).toEqual([{id:sub.id,status:"accepted",at:sub.created_at}]);
  const wrong = run(other);
  expect(()=>store.createRun(request,{relation:"decision",parent:wrong.id})).toThrow(/上游运行/);
  expect(store.listRuns("A")).toHaveLength(4);
  store.updateRunStatus(child.id,"completed");
  store.setRunPrompt(child.id,"",null,0,"b".repeat(64),"range");
  expect(store.runInputs("A",child.id)?.room_ids).toEqual(ids);
});

it("keeps the IDs of retracted notes without retaining text or blocking retraction", () => {
  const note = message("codex");
  const r = run(main);
  store.setRunPrompt(r.id,"",null,0,"a".repeat(64),"range",{room_ids:[],notes_ids:[note.id],notes_room:"codex"});
  store.updateRunStatus(r.id,"completed");
  const preview = store.retractMessage("A","codex",note.id);
  if (preview.preview) store.retractMessage("A","codex",note.id,preview.preview.token);
  expect(store.runInputs("A",r.id)).toEqual({room_ids:[],notes_ids:[note.id],notes_room:"codex",unavailable:[note.id]});
});

it("keeps closed reminders out of daily counts across restarts and ties them to the original message",()=>{
  const legacy=store.addMessage({work_id:"A",room:"main",sender_kind:"agent",sender_id:"codex",content_md:"旧问题",
    choices_json:JSON.stringify([{id:"a",label:"继续"},{id:"b",label:"暂缓"}])});
  const count=()=>store.dailyBrief().works.find(w=>w.work_id==="A")?.decisions??0;
  expect(count()).toBe(1);
  store.setDecisionReminder("A",legacy.id,true);
  store.close();
  store=new Store(file);
  expect(count()).toBe(0);
  expect(store.getMessage("A",legacy.id)).toMatchObject({reminder_hidden:true,chosen_choice_id:null});
  expect(()=>store.setDecisionReminder("B",legacy.id,false)).toThrow();
  store.setDecisionReminder("A",legacy.id,false);
  expect(count()).toBe(1);
  store.setDecisionReminder("A",legacy.id,true);
  store.deleteWork("A");
  const reader=new DatabaseSync(file);
  try { expect(reader.prepare("SELECT count(*) AS n FROM hidden_reminders").get()?.n).toBe(0); }
  finally {reader.close();}
});

it("initializes the core tables, message index, WAL and enforced foreign keys", () => {
  const reader = new DatabaseSync(file);
  try {
    expect(reader.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    const tables=reader.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    expect(tables).toHaveLength(26);
    expect(reader.prepare("PRAGMA foreign_key_list('dispatch_cards')").get()).toMatchObject({table:"messages",on_delete:"CASCADE"});
    expect(tables).toContainEqual({name:"inbox_room_results"});
    expect(tables).toContainEqual({name:"plan_chat_checks"});
    expect(tables).toContainEqual({name:"hidden_reminders"});
    expect(reader.prepare("PRAGMA foreign_key_list('hidden_reminders')").all()).toContainEqual(
      expect.objectContaining({table:"messages",on_delete:"CASCADE"}));
    expect(tables).toContainEqual({name:"project_notes"});
    expect(reader.prepare("PRAGMA foreign_key_list('plan_proposals')").all()).toEqual(expect.arrayContaining([
      expect.objectContaining({table:"works",on_delete:"CASCADE"}),
      expect.objectContaining({table:"messages",on_delete:"CASCADE"}),
    ]));
    expect(reader.prepare("PRAGMA foreign_key_list('run_traces')").get()).toMatchObject({table:"runs",on_delete:"CASCADE"});
    expect(reader.prepare("PRAGMA index_info('supplements_by_run')").all().map(r => r.name)).toEqual(["run_id", "message_id"]);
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

it("uses the stored input manifest to display legacy numbers without changing original audit data", () => {
  const notice = () => store.addMessage({work_id:"A",room:"claude",sender_id:"system",sender_kind:"system",content_md:"notice"});
  notice();
  const a = message("claude");
  message("claude");
  notice();
  const b = message("claude");
  const r = run();
  store.setRunPrompt(r.id,"",b.id,0,"a".repeat(64),"#2..#5",{room_ids:[a.id,b.id],notes_room:null,notes_ids:[]});
  const m = store.addMessage({work_id:"A",room:"claude",sender_id:"claude",sender_kind:"agent",run_id:r.id,content_md:"原文 #5"});
  for (const since of [0,b.id]) {
    const row = store.listTranscript("A","claude",since).at(-1)!;
    expect(row.content_md).toBe("原文 #5");
    expect(row.run_audit).toMatchObject({input_msg_range:"#2..#5",display_input_range:"#1、#3"});
  }
  expect(store.getMessage("A",m.id).run_audit).not.toHaveProperty("display_input_range");
});

it("keeps message audit fields after the run leaves the recent runs window", () => {
  const first = run();
  store.setRunPrompt(first.id,"",null,0,"a".repeat(64),"#1");
  store.setActualModel(first.id,"resolved");
  const msg = store.addMessage({work_id:"A",room:"claude",sender_id:"claude",sender_kind:"agent",run_id:first.id,content_md:"done"});
  store.updateRunStatus(first.id,"completed");
  for (let i = 0; i < 55; i++) store.updateRunStatus(run().id,"completed");
  expect(store.listRuns("A")).toHaveLength(56);
  expect(store.listRuns("A", 50).map(r => r.id)).not.toContain(first.id);
  expect(msg.run_audit).toEqual({actual_model_id:"resolved",input_msg_range:"#1",prompt_sha256:"a".repeat(64)});
  expect(store.listMessages("A","claude")).toEqual([msg]);
  expect(store.getMessage("A",msg.id)).toEqual(msg);
});

it("annotates old successful-output warnings only with matching evidence for every denial", () => {
  const run = store.createRun({work_id:"A",room:"main",agent_id:"codex",envelope_snapshot:""});
  const warning = store.addMessage({work_id:"A",room:"main",sender_kind:"system",sender_id:"system",run_id:run.id,
    content_md:"Codex · 权限被拒绝：当前运行权限不允许执行请求的操作。"});
  const read = () => store.listMessages("A","main")[0]!;
  const text = "source code with permission denied in a regexp";
  const emit = (seq:number, event_kind:"tool_result" | "permission_denied", value:string) => store.addRunEvent({
    run_id:run.id,seq,event_kind,payload_json:JSON.stringify({kind:event_kind,text:value}),
  });
  expect(read().run_audit?.legacy_success_output).toBeUndefined();
  emit(1,"tool_result",JSON.stringify({type:"commandExecution",status:"completed",exitCode:0,aggregatedOutput:text}));
  emit(2,"permission_denied",text);
  expect(read().run_audit?.legacy_success_output).toBe(true);
  expect(read().content_md).toBe(warning.content_md);
  expect(store.getMessage("A",warning.id)).toEqual(warning);
  emit(3,"tool_result",JSON.stringify({type:"commandExecution",status:"failed",exitCode:1,aggregatedOutput:text}));
  emit(4,"permission_denied",text);
  expect(read().run_audit?.legacy_success_output).toBeUndefined();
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

it("keeps old draft transcripts but excludes only matching turns and invalidates stale native sessions once",()=>{
  const key={work_id:"A",room:"codex",agent_id:"codex"};
  const human=(content_md:string)=>store.addMessage({work_id:"A",room:key.room,sender_id:"human",sender_kind:"human",content_md});
  const note=human("根据当前讨论与黑板起草任务计划，这只是普通对话");
  const trigger=human('根据当前讨论与黑板起草任务计划，只提炼目标、可交付的步骤、前置依赖和可验证的验收标准。\n{"kind":"define","goal":"…","steps":[{"id":"a","title":"…","criteria":"…","depends_on":[]}]}');
  const run=store.createRun({...key,trigger_msg_id:trigger.id,envelope_snapshot:""});
  store.addMessage({work_id:"A",room:key.room,sender_kind:"agent",sender_id:"codex",content_md:"legacy result",run_id:run.id});
  const main={...key,room:"main"};
  for(const k of [key,main]) store.saveSession(k,{provider_session_ref:"stale",cwd:"F:/test"});
  store.close();
  store=new Store(file);
  expect(store.listMessages("A","codex")).toHaveLength(3);
  expect(store.visibleFactHistory("A","codex",[]).map(m=>m.id)).toEqual([note.id]);
  for(const k of [key,main]) expect(store.getSession(k)?.provider_session_ref).toBeNull();
  store.saveSession(key,{provider_session_ref:"clean",cwd:"F:/test"});
  store.close();
  store=new Store(file);
  expect(store.getSession(key)?.provider_session_ref).toBe("clean");
});

it("upgrades pre-progress conversations without rewriting messages and reopens the journal",()=>{
  const msg=store.addMessage({work_id:"A",room:"main",sender_kind:"human",sender_id:"human",content_md:"原来的正文"});
  store.close();
  const old=new DatabaseSync(file);
  try {old.exec("ALTER TABLE messages DROP COLUMN progress_json");} finally {old.close();}
  store=new Store(file);
  expect(store.listMessages("A","main")).toEqual([msg]);
  store.addMessage({work_id:"A",room:"main",sender_kind:"agent",sender_id:"codex",
    content_md:"结果",work_progress:["开始检查","检查完毕"]});
  store.close();store=new Store(file);
  expect(store.listMessages("A","main",msg.id)).toMatchObject([{content_md:"结果",work_progress:["开始检查","检查完毕"]}]);
});

it("only attributes same-room human inputs from the saved manifest, including the relay root",()=>{
  const start=message("main");
  const a=store.createRun({...main,trigger_msg_id:start.id,envelope_snapshot:""});
  const answer=store.addMessage({work_id:"A",room:"main",run_id:a.id,sender_kind:"agent",sender_id:a.agent_id,content_md:"回答"});
  const relay=store.createRun({...main,trigger_msg_id:answer.id,envelope_snapshot:""});
  const extra=message("main"),otherRoom=message("codex");
  store.setRunPrompt(relay.id,"",extra.id,0,"b".repeat(64),"range",{
    room_ids:[start.id,answer.id,otherRoom.id,extra.id],notes_ids:[],notes_room:null});
  const runs=store.listRuns("A");
  store.attachRunTraces("A",runs);
  expect(runs.find(r=>r.id===a.id)?.trace?.human_inputs).toBeUndefined();
  expect(runs.find(r=>r.id===relay.id)?.trace?.human_inputs).toEqual([start.id,extra.id]);
});

it("counts local days, observed models, partial usage and one-hour spend without re-adding cache or reasoning",()=>{
  const sql=new DatabaseSync(file);
  const now=new Date(2026,0,1,0,15).getTime();
  function insert(offset:number,usage:object,room="main",work_id="A",actual:string|null=null,range:string|null=null){
    const run=store.createRun({work_id,room,agent_id:"codex",envelope_snapshot:"",model_slug:"requested"});
    sql.prepare("UPDATE runs SET started_at=?,usage_json=?,actual_model_id=?,input_msg_range=? WHERE id=?")
      .run(now-offset*60000,JSON.stringify(usage),actual,range,run.id);
    return run.id;
  }
  try{
    insert(60,{input_tokens:12,output_tokens:9,cached_input_tokens:5,reasoning_tokens:1,cost_usd:0.05},"main","A","seen");
    insert(30,{output_tokens:8});
    insert(10,{input_tokens:0,output_tokens:0});
    insert(8,{});
    insert(7,{output_tokens:400},"codex");
    insert(6,{output_tokens:700},"main","A",null,"plan:project");
    insert(5,{output_tokens:800},"main","B");
    insert(8*1440,{output_tokens:900});
    const shared=store.usageHistory("A",7,now,true);
    expect(shared.total).toEqual({runs:4,reported_runs:3,complete_runs:2,cost_runs:1,cost_usd:0.05,
      input_tokens:12,output_tokens:17,cached_input_tokens:5,last_hour_tokens:8,last_hour_incomplete:true});
    expect(shared.days).toHaveLength(7);
    expect(shared.days.at(-1)).toMatchObject({date:"2026-01-01",runs:2,output_tokens:0});
    expect(shared.days.at(-2)).toMatchObject({date:"2025-12-31",runs:2,output_tokens:17});
    expect(shared.models[0]).toMatchObject({model:"seen",actual:true,runs:1});
    expect(shared.models[1]).toMatchObject({model:"requested",actual:false,runs:3});
    expect(store.usageHistory("A",7,now).total.output_tokens).toBe(1117);
    expect(store.usageHistory(undefined,7,now).total.output_tokens).toBe(1917);
    expect(store.usageHistory(undefined,14,now).works.map(w=>w.output_tokens)).toEqual([2017,800]);
    expect(()=>store.usageHistory(undefined,7,now,true)).toThrow();
  }finally{sql.close();}
});
it("corrects legacy agy totals across a window and a warm turn without rewriting raw runs",()=>{
  const sql=new DatabaseSync(file),now=Date.now();
  try{
    function sample(minutes:number,ref:string|undefined,input:number,cache:number,output:number,room="main",work_id="A",turn=false){
      const r=store.createRun({work_id,room,agent_id:"gemini",envelope_snapshot:""});
      const usage={input_tokens:input,cached_input_tokens:cache,output_tokens:output,reasoning_tokens:output-1,context_tokens:5,
        ...(turn?{usage_scope:"turn"}:{})};
      sql.prepare("UPDATE runs SET started_at=?,usage_json=? WHERE id=?").run(now-minutes*60000,JSON.stringify(usage),r.id);
      if(ref!==undefined)store.addRunEvent({run_id:r.id,seq:1,event_kind:ref?"session_ref":"turn_started",
        payload_json:JSON.stringify(ref?{ref}:{kind:"turn_started"})});
      return r.id;
    }
    sample(8*1440,"one",10820,0,1);
    const old=sample(25,"one",22646,8780,5);
    sample(20,"",22746,8870,12);
    const history=store.usageHistory("A",7,now);
    expect(history.total).toMatchObject({runs:2,input_tokens:11926,cached_input_tokens:8870,output_tokens:11,last_hour_tokens:11937});
    expect(store.usageHistory("A",7,now,true).total).toEqual(history.total);
    expect(store.usageSummary("A")[0]!.usage).toMatchObject({input_tokens:22746,output_tokens:12,reasoning_tokens:11});
    expect(JSON.parse(store.getRun(old)!.usage_json).input_tokens).toBe(22646);
    sample(15,"two",23000,8920,13);
    sample(14,"one",22846,8900,14);
    sample(13,"one",26000,9050,15,"gemini");
    sample(12,"one",29000,9960,16,"main","B");
    sample(11,"one",40,25,1);
    sample(10,"one",80,40,2);
    sample(9,"one",150,65,3,"main","A",true);
    sample(8,undefined,350,75,4);
    expect(store.usageHistory("A",7,now).total.input_tokens).toBe(11926+23000+100+26000+80+150+350);
    expect(store.usageHistory("B",7,now).total.input_tokens).toBe(29000);
  }finally{sql.close();}
});

it("recovers missing agy step frames from persisted session totals, even after restart",()=>{
  function run(ref:string,input:number,output:number,measured?:number){
    const r=store.createRun({work_id:"A",room:"main",agent_id:"custom-agy",envelope_snapshot:""});
    const agyTotal={input_tokens:input,output_tokens:output};
    const usage=measured===undefined?{context_tokens:10}:{usage_scope:"turn" as const,input_tokens:measured,output_tokens:1};
    store.addRunEvent({run_id:r.id,seq:1,event_kind:"session_ref",payload_json:JSON.stringify({ref})});
    store.addRunEvent({run_id:r.id,seq:2,event_kind:"usage",payload_json:JSON.stringify({kind:"usage",agyTotal,usage})});
    store.recordUsage(r.id,usage,agyTotal);
    return JSON.parse(store.getRun(r.id)!.usage_json);
  }
  run("s",250,30,20);
  store.close();
  store=new Store(file);
  expect(run("s",320,40)).toMatchObject({input_tokens:70,output_tokens:10,usage_scope:"turn",context_tokens:10});
  expect(run("s",350,45)).toMatchObject({input_tokens:30,output_tokens:5});
  expect(run("missing",45000,90)).not.toHaveProperty("input_tokens");
  expect(run("s",10,1)).not.toHaveProperty("input_tokens");
  expect(run("s",40,3)).toMatchObject({input_tokens:30,output_tokens:2});
  expect(store.usageSummary("A")[0]!.usage.input_tokens).toBe(150);
});

it("uses the preceding warm session reading even when it is outside the requested history",()=>{
  const sql=new DatabaseSync(file);
  const now=Date.now();
  try{
    for(const [days,input] of [[10,400],[2,425]] as const){
      const r=store.createRun({work_id:"A",room:"main",agent_id:"codex",envelope_snapshot:""});
      store.addRunEvent({run_id:r.id,seq:0,event_kind:"session_ref",payload_json:JSON.stringify({ref:"warm"})});
      sql.prepare("UPDATE runs SET started_at=?,usage_json=? WHERE id=?")
        .run(now-days*86400000,JSON.stringify({input_tokens:input,context_window:4096}),r.id);
    }
    expect(store.usageHistory("A",7,now).total).toMatchObject({runs:1,input_tokens:25});
    expect(store.usageSummary("A")[0]!.usage.input_tokens).toBe(425);
  }finally{sql.close();}
});

it("persists curated notes per work and room, prevents silent revival and retains a withdrawn-source warning",()=>{
  const message=store.addMessage({work_id:"A",room:"main",sender_kind:"human",sender_id:"human",content_md:"原始决定"});
  const key={work_id:"A",room:"main",note_id:"a85455a7-2366-4872-9f85-9768cec48c59"};
  const seed={...key,revision:0,content:"仅用本机数据",reason:"项目约定",category:"rule" as const,source_msg_id:message.id};
  expect(()=>store.saveProjectNote({...seed,work_id:"B"})).toThrow(/本房间/);
  expect(()=>store.saveProjectNote({...seed,room:"codex"})).toThrow(/本房间/);
  const saved=store.saveProjectNote(seed);
  expect(saved).toMatchObject({revision:1,source_status:"available"});
  expect(()=>store.saveProjectNote(seed)).toThrow(/已存在/);
  expect(store.projectNotes({work_id:"A",room:"claude"})).toEqual([]);
  expect(store.projectNotes({work_id:"B",room:"main"})).toEqual([]);
  expect(()=>store.removeProjectNote({...key,room:"codex",revision:1})).toThrow();
  expect(()=>store.saveProjectNote({...seed,room:"claude",source_msg_id:null,revision:1})).toThrow();
  const revised=store.saveProjectNote({...seed,content:"更正后的要求",revision:1});
  expect(revised.revision).toBe(2);
  expect(()=>store.saveProjectNote({...seed,revision:1})).toThrow();
  expect(()=>store.removeProjectNote({...key,revision:1})).toThrow();
  store.close();store=new Store(file);
  expect(store.projectNotes(key)).toEqual([revised]);
  expect(store.retractMessage("A","main",message.id)).toMatchObject({deleted_count:1});
  const [lost]=store.projectNotes(key);
  expect(lost).toMatchObject({source_msg_id:null,source_status:"withdrawn",content:"更正后的要求"});
  expect(()=>store.saveProjectNote({...seed,revision:2})).toThrow();
  store.removeProjectNote({...key,revision:lost!.revision});
  expect(()=>store.saveProjectNote({...seed,revision:lost!.revision,source_msg_id:null})).toThrow();
  store.close();store=new Store(file);
  expect(store.projectNotes(key)).toEqual([]);
});
it("marks blind and draft sources on delivery and replay and refuses them as note sources",()=>{
  for(const flags of [{blind_group_id:"g"},{input_msg_range:"plan:project"}]){
    const run=store.createRun({work_id:"A",room:"main",agent_id:"codex",envelope_snapshot:"",...flags});
    const msg=store.addMessage({work_id:"A",room:"main",sender_kind:"agent",sender_id:"codex",run_id:run.id,content_md:"受限"});
    expect(msg.source_restricted).toBe(true);
    expect(store.getMessage("A",msg.id).source_restricted).toBe(true);
    expect(()=>store.saveProjectNote({work_id:"A",room:"main",note_id:"00000000-0000-4000-a000-000000000002",
      revision:0,category:"rule",content:"测试",reason:"",source_msg_id:msg.id})).toThrow(/只能关联/);
  }
});
it("never forks project notes with a source message or keeps notes after deleting a work",()=>{
  const msg=store.addMessage({work_id:"A",room:"codex",sender_kind:"human",sender_id:"human",content_md:"一条消息"});
  const row={work_id:"A",room:"codex",note_id:"00000000-0000-4000-a000-000000000001",revision:0,
    category:"decision" as const,content:"决定",reason:"",source_msg_id:msg.id};
  store.saveProjectNote(row);
  const fork=store.forkWork("A","codex",msg.id,undefined,"分叉");
  expect(store.projectNotes({work_id:fork.id,room:"codex"})).toEqual([]);
  store.deleteWork("A");
  store.createWork({id:"A",title:"重建"});
  expect(store.projectNotes(row)).toEqual([]);
});

it("summarizes runs by finish and usage by start, with scoped references and independent live occupancy",()=>{
  const sql=new DatabaseSync(file);
  const now=+new Date(2025,0,1,0,15);
  try{
    const trigger=store.addMessage({work_id:"A",room:"main",sender_kind:"human",sender_id:"human",content_md:"private prompt"});
    const old=store.createRun({work_id:"A",room:"main",agent_id:"codex",envelope_snapshot:"SECRET",trigger_msg_id:trigger.id});
    sql.prepare("UPDATE runs SET started_at=?,ended_at=?,status='completed',usage_json=? WHERE id=?")
      .run(now-3600000,now-12000,'{"output_tokens":452}',old.id);
    sql.prepare("INSERT INTO run_snapshots(run_id,work_id,root_path,base_head,pre_tree_ref,changed_files_json,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(old.id,"A","PRIVATE_PATH","a","b",'["private.file","another.file"]',now-11999);
    for(const work_id of ["A","B"]){
      const r=store.createRun({work_id,room:"main",agent_id:"codex",envelope_snapshot:"SECRET"});
      sql.prepare("UPDATE runs SET status=?,started_at=? WHERE id=?").run(work_id==="A"?"running":"queued",now-2000,r.id);
    }
    const bad=store.createRun({work_id:"B",room:"codex",agent_id:"codex",envelope_snapshot:"SECRET"});
    sql.prepare("UPDATE runs SET status='usage_limit',started_at=?,ended_at=?,error_text='PRIVATE_ERROR' WHERE id=?")
      .run(now-11000,now-10000,bad.id);
    store.createBoardItem({...item,source_sender_id:"codex"});
    const current=store.dailyBrief(undefined,now);
    expect(JSON.stringify(current)).not.toMatch(/private|SECRET/i);
    const a=current.works.find(w=>w.work_id==="A")!,b=current.works.find(w=>w.work_id==="B")!;
    expect(a).toMatchObject({board:1,active:[{agent_id:"codex",running:1,queued:0}],
      results:{changes:2,completed:1},recent:[{message:trigger.id,changes:2}],usage:{runs:1,reported_runs:0}});
    expect(b).toMatchObject({board:0,active:[{agent_id:"codex",running:0,queued:1}],results:{limited:1,changes:0}});
    const prior=store.dailyBrief("2024-12-31",now).works.find(w=>w.work_id==="A")!;
    expect(prior.usage.output_tokens).toBe(452);
    expect(prior.results.completed).toBe(0);
    expect(prior.active).toEqual(a.active);
  }finally{sql.close();}
});

it("replays the correct end-of-day plan and excludes reopened or invalidated acceptances",()=>{
  const now=+new Date(2025,0,1,0,15);
  const sql=new DatabaseSync(file);
  try{
    const step={id:"a",title:"first task",criteria:"private criteria",depends_on:[]};
    const insert=sql.prepare("INSERT INTO task_plan_events (work_id,revision,request_id,action_json,created_at) VALUES ('A',?,?,?,?)");
    insert.run(1,"r1",JSON.stringify({kind:"define",goal:"W",steps:[step,{...step,id:"b",depends_on:["a"]}]}),now-3600000);
    insert.run(2,"r2",JSON.stringify({kind:"manual_complete",step_id:"a",note:"private note"}),now-3000000);
    insert.run(3,"r3",JSON.stringify({kind:"manual_complete",step_id:"b",note:"private note"}),now-2000);
    insert.run(4,"r4",JSON.stringify({kind:"reopen",step_id:"a"}),now-1000);
    const prior=store.dailyBrief("2024-12-31",now).works.find(w=>w.work_id==="A")!;
    expect(prior.plan).toMatchObject({done:1,total:2,accepted:[{number:1}],ready:[{number:2}]});
    const current=store.dailyBrief(undefined,now).works.find(w=>w.work_id==="A")!;
    expect(current.plan).toMatchObject({done:0,total:2,accepted:[],ready:[{number:1}],waiting:1});
    expect(JSON.stringify([prior,current])).not.toContain("private");
  }finally{sql.close();}
});

it("uses the latest reported reset, including expired ones, and keeps work usage separate in one traversal",()=>{
  const sql=new DatabaseSync(file);
  try{
    const seed=(work_id:string,ts:number,usage:object)=>{
      const row=store.createRun({work_id,room:"main",agent_id:"codex",envelope_snapshot:""});
      sql.prepare("UPDATE runs SET started_at=?, usage_json=? WHERE id=?").run(ts,JSON.stringify(usage),row.id);
    };
    seed("A",1,{input_tokens:12,resetAt:"2030-01-01T00:00:00Z"});
    seed("B",2,{output_tokens:4,resetAt:"2020-02-02T00:00:00Z"});
    seed("A",3,{input_tokens:13});
    expect(store.latestUsageReset("codex")).toBe("2020-02-02T00:00:00Z");
    expect(store.latestUsageReset("gemini")).toBeNull();
    expect(store.usageSummaries("A")).toMatchObject({global:[{runs:3,usage:{input_tokens:25,output_tokens:4}}],
      work:[{runs:2,usage:{input_tokens:25,resetAt:"2030-01-01T00:00:00Z"}}]});
    expect(store.usageSummaries("B").work?.[0]?.usage.input_tokens).toBeUndefined();
    expect(store.usageSummaries().work).toBeNull();
    expect(store.usageSummaries("unknown").work).toEqual([]);
  }finally{sql.close();}
});

it("keeps interrupted work apart from failures, records a human check once, and never dispatches or grants access",()=>{
  const source=store.addMessage({work_id:"A",room:"codex",sender_kind:"human",sender_id:"human",content_md:"private materials"});
  const r=store.createRun({work_id:"A",room:"codex",agent_id:"codex",envelope_snapshot:"SECRET",trigger_msg_id:source.id,access_mode:"write"});
  store.updateRunStatus(r.id,"running");
  const queued=store.createRun({work_id:"B",room:"main",agent_id:"codex",envelope_snapshot:"SECRET"});
  expect(store.recoverInterruptedRuns()).toBe(2);
  expect(store.recoverInterruptedRuns()).toBe(0);
  const seed={work_id:"A",run_id:r.id,revision:0,decision:"has_result" as const};
  const list=store.listRecovery("A");
  expect(list).toMatchObject([{phase:"running",access_mode:"write",decision:"pending",revision:0,trigger:source.id,changes:null}]);
  expect(JSON.stringify(list)).not.toMatch(/SECRET|private/);
  expect(store.listRecovery("B")).toMatchObject([{phase:"queued",run_id:queued.id}]);
  expect(()=>store.checkRecovery({...seed,work_id:"B"})).toThrow();
  expect(()=>store.requireChecked(store.getRun(r.id)!)).toThrow(/中断/);
  expect(store.listInbox().items.filter(i=>i.kind==="recovery")).toHaveLength(2);
  expect(store.listInbox().items.filter(i=>i.kind==="failed")).toHaveLength(0);
  const daily=store.dailyBrief().works.find(w=>w.work_id==="A")!;
  expect(daily).toMatchObject({recovery:1,results:{failed:0,interrupted:1}});
  const updated=store.checkRecovery(seed);
  expect(updated).toMatchObject({revision:1,decision:"has_result",checked_at:expect.any(Number)});
  expect(store.checkRecovery(seed)).toEqual(updated);
  expect(()=>store.checkRecovery({...seed,decision:"no_result"})).toThrow(/刷新/);
  expect(()=>store.requireChecked(store.getRun(r.id)!)).not.toThrow();
  expect(store.listInbox().items.filter(i=>i.kind==="recovery")).toMatchObject([{work_id:"B"}]);
  store.close();store=new Store(file);
  expect(store.listRecovery("A")).toEqual([updated]);
  expect(store.checkRecovery({...seed,revision:1,decision:"pending"})).toMatchObject({revision:2,decision:"pending",checked_at:null});
  expect(()=>store.requireChecked(store.getRun(r.id)!)).toThrow();
  expect(store.listRuns("A")).toHaveLength(1);
  expect(store.taskPlan("A").revision).toBe(0);
  expect(store.getWork("A")?.write_policy).toBe("read_only");
});

it("keeps legacy interrupted records recognizable, hides blind output and does not invent evidence",()=>{
  const old=store.createRun({work_id:"A",room:"main",agent_id:"codex",blind_group_id:"secret",envelope_snapshot:""});
  store.addMessage({work_id:"A",room:"main",run_id:old.id,sender_kind:"agent",sender_id:"codex",content_md:"blind secret"});
  store.updateRunStatus(old.id,"failed",{error_text:"daemon_restart"});
  const good=run();store.updateRunStatus(good.id,"completed");
  expect(store.listRecovery("A")).toMatchObject([{phase:"unknown",reply:null,blind:true,has_snapshot:false,decision:"pending"}]);
  expect(store.listInbox().items.some(i=>i.kind==="recovery")).toBe(true);
  expect(()=>store.checkRecovery({work_id:"A",run_id:good.id,revision:0,decision:"checked"})).toThrow();
  expect(store.checkRecovery({work_id:"A",run_id:old.id,revision:0,decision:"checked"})).toMatchObject({phase:"unknown",revision:1});
});

it("forks roundtable with selected solo room history while skipping unpublished blind messages and unselected rooms",()=>{
  store.updateWork("A",{members:["codex","claude"]});
  const mMain=store.addMessage({work_id:"A",room:"main",sender_kind:"human",sender_id:"human",content_md:"圆桌背景"});
  // Normal solo messages in codex (including one created after mMain) and claude
  store.addMessage({work_id:"A",room:"codex",sender_kind:"human",sender_id:"human",content_md:"Codex 单间任务"});
  store.addMessage({work_id:"A",room:"codex",sender_kind:"agent",sender_id:"codex",content_md:"Codex 单间结论"});
  store.addMessage({work_id:"A",room:"claude",sender_kind:"human",sender_id:"human",content_md:"克小姐单间私有"});
  // Unpublished blind group in codex solo room must be skipped
  const blindGroupId="bg-unpublished-1";
  store.createBlindGroup("A",blindGroupId,{question:"盲答提问",board_text:"",goal_text:null,board_version:0,delivery_ref:null,attachment_hashes:"[]",allow_unenforced:0});
  const blindTrigger=store.addMessage({work_id:"A",room:"codex",sender_kind:"human",sender_id:"human",content_md:"盲答提问"});
  const blindRun=store.createRun({work_id:"A",room:"codex",agent_id:"codex",blind_group_id:blindGroupId,trigger_msg_id:blindTrigger.id,envelope_snapshot:""});
  store.addMessage({work_id:"A",room:"codex",sender_kind:"agent",sender_id:"codex",run_id:blindRun.id,content_md:"未公开盲答内容"});

  const forked=store.forkWork("A","main",mMain.id,"带单间分支","分叉",["codex"]);
  expect(store.listMessages(forked.id,"main").map(m=>m.content_md)).toEqual(["圆桌背景"]);
  expect(store.listMessages(forked.id,"codex").map(m=>m.content_md)).toEqual(["Codex 单间任务","Codex 单间结论"]);
  expect(store.listMessages(forked.id,"claude")).toEqual([]);
});
