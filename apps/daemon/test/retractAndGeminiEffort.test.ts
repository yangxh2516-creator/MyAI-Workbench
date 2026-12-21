import { describe, expect, it } from "vitest";
import { Store } from "../src/db/store.ts";
import { GeminiDriver } from "../src/drivers/gemini.ts";

describe("GeminiDriver effort conflict guard & Store.retractMessage", () => {
  it("omits --effort when Gemini model slug already pins an effort suffix", () => {
    const driver = new GeminiDriver("C:\\bin\\agy.exe");
    const pinned = driver.invocation({
      runId: "r1",
      cwd: "C:\\work",
      sessionRef: null,
      systemPrompt: "",
      prompt: "hello",
      accessMode: "read",
      model: "gemini-4-neon-high",
      effort: "medium",
    });
    expect(pinned.args).toContain("--model");
    expect(pinned.args).toContain("gemini-4-neon-high");
    expect(pinned.args).not.toContain("--effort");

    const unpinned = driver.invocation({
      runId: "r2",
      cwd: "C:\\work",
      sessionRef: null,
      systemPrompt: "",
      prompt: "hello",
      accessMode: "read",
      model: "gemini-4-neon",
      effort: "medium",
    });
    expect(unpinned.args).toContain("--effort");
    expect(unpinned.args).toContain("medium");
  });

  it("retracts human message and subsequent failed/read-only runs, resets session ref, and blocks unsafe retracts", () => {
    const store = new Store(":memory:");
    try {
      const work = store.createWork({ title: "Retract Test", members: ["codex", "gemini"] });
      const m1 = store.addMessage({
        work_id: work.id,
        room: "gemini",
        sender_id: "human",
        sender_kind: "human",
        content_md: "first message",
      });
      const m2 = store.addMessage({
        work_id: work.id,
        room: "gemini",
        sender_id: "human",
        sender_kind: "human",
        content_md: "typo message",
      });
      const run = store.createRun({
        work_id: work.id,
        room: "gemini",
        agent_id: "gemini",
        trigger_msg_id: m2.id,
        envelope_snapshot: "{}",
      });
      store.updateRunStatus(run.id, "failed", { error_text: "boom" });
      store.saveSession(
        { work_id: work.id, room: "gemini", agent_id: "gemini" },
        { provider_session_ref: "conv-123", cwd: null, last_injected_board_version: 0, turns_since_full_board: 0 },
      );

      const retracted = store.retractMessage(work.id, "gemini", m2.id);
      expect(retracted).toEqual({ content_md: "typo message", deleted_count: 1 });
      expect(store.listMessages(work.id, "gemini").map((m) => m.id)).toEqual([m1.id]);
      expect(store.getRun(run.id)).toBeUndefined();
      const session = store.getSession({ work_id: work.id, room: "gemini", agent_id: "gemini" });
      expect(session?.provider_session_ref).toBeNull();
      expect(session?.last_seen_msg_id).toBe(m1.id);

      // Block retracting when referenced as blackboard evidence
      store.createBoardItem({
        work_id: work.id,
        column_kind: "goal_redline",
        content: "rule 1",
        source_sender_id: "human",
        evidence_msg_id: m1.id,
      });
      expect(() => store.retractMessage(work.id, "gemini", m1.id)).toThrow(/规则小黑板/);

      // Block retracting historical main when reduced to 1 member
      const mainMsg = store.addMessage({
        work_id: work.id,
        room: "main",
        sender_id: "human",
        sender_kind: "human",
        content_md: "main discussion",
      });
      store.updateWork(work.id, { members: ["codex"] });
      expect(() => store.retractMessage(work.id, "main", mainMsg.id)).toThrow(/历史圆桌为只读/);

      // Block retracting when used as fork source
      const forkSrcWork = store.createWork({ title: "Fork Parent", members: ["codex", "gemini"] });
      const fm = store.addMessage({
        work_id: forkSrcWork.id,
        room: "codex",
        sender_id: "human",
        sender_kind: "human",
        content_md: "fork origin",
      });
      store.forkWork(forkSrcWork.id, "codex", fm.id, "Child Fork", " (fork)");
      expect(() => store.retractMessage(forkSrcWork.id, "codex", fm.id)).toThrow(/分叉起点/);

      // Block retracting when an unfinished write snapshot (post_tree_ref=NULL) exists
      const snapWork = store.createWork({ title: "Snap Work", members: ["codex"] });
      const sm = store.addMessage({
        work_id: snapWork.id,
        room: "codex",
        sender_id: "human",
        sender_kind: "human",
        content_md: "write attempt",
      });
      const writeRun = store.createRun({
        work_id: snapWork.id,
        room: "codex",
        agent_id: "codex",
        trigger_msg_id: sm.id,
        access_mode: "write",
        envelope_snapshot: "{}",
      });
      store.updateRunStatus(writeRun.id, "failed", { error_text: "interrupted" });
      store.startSnapshot({
        run_id: writeRun.id,
        work_id: snapWork.id,
        root_path: "C:\\repo",
        base_head: null,
        pre_tree_ref: "refs/myai/snapshots/pre-1",
        post_tree_ref: null,
        changed_files_json: "[]",
        diff_summary: "",
        backup_ref: null,
        created_at: 1,
        pruned_at: null,
        pinned: 0,
      });
      expect(() => store.retractMessage(snapWork.id, "codex", sm.id)).toThrow(/写盘快照/);

      // Block retracting when a review execution run (review_run_id) or history_json run is affected
      const revWork = store.createWork({ title: "Review Work", members: ["codex", "gemini"] });
      const deliveryMsg = store.addMessage({
        work_id: revWork.id,
        room: "codex",
        sender_id: "codex",
        sender_kind: "agent",
        content_md: "deliverable",
      });
      const promptMsg = store.addMessage({
        work_id: revWork.id,
        room: "gemini",
        sender_id: "human",
        sender_kind: "human",
        content_md: "please review",
      });
      const reviewRun = store.createRun({
        work_id: revWork.id,
        room: "gemini",
        agent_id: "gemini",
        trigger_msg_id: promptMsg.id,
        envelope_snapshot: "{}",
      });
      store.updateRunStatus(reviewRun.id, "completed");
      store.saveReview({
        id: "rev-1",
        work_id: revWork.id,
        source_run_id: null,
        source_msg_id: deliveryMsg.id,
        author_agent_id: "codex",
        reviewer_agent_id: "gemini",
        review_run_id: reviewRun.id,
        focus_notes: "",
        target_ref: "a".repeat(64),
        target_base_head: null,
        changed_files_json: "[]",
        env_check_status: "unverified",
        env_check_detail: "",
        env_checked_head: null,
        env_worktree_clean: null,
        verdict: "approved",
        verdict_summary: "looks good",
        same_vendor_warning: false,
        evidence_json: "[]",
        history_json: "[]",
        retract_reason: null,
        retracted_by: null,
        retracted_at: null,
        created_at: 1,
        updated_at: 1,
      });
      expect(() => store.retractMessage(revWork.id, "gemini", promptMsg.id)).toThrow(/交付复核/);

      // Block retracting when referenced ONLY via history_json dispatch.run (review_run_id/source_run_id cleared)
      const histWork = store.createWork({ title: "Review Hist Work", members: ["codex", "gemini"] });
      const histPrompt = store.addMessage({
        work_id: histWork.id,
        room: "gemini",
        sender_id: "human",
        sender_kind: "human",
        content_md: "retry review prompt",
      });
      const histRun = store.createRun({
        work_id: histWork.id,
        room: "gemini",
        agent_id: "gemini",
        trigger_msg_id: histPrompt.id,
        envelope_snapshot: "{}",
      });
      store.updateRunStatus(histRun.id, "completed");
      store.saveReview({
        id: "rev-hist-only",
        work_id: histWork.id,
        source_run_id: null,
        source_msg_id: null,
        author_agent_id: "codex",
        reviewer_agent_id: "gemini",
        review_run_id: null,
        focus_notes: "",
        target_ref: "b".repeat(64),
        target_base_head: null,
        changed_files_json: "[]",
        env_check_status: "unverified",
        env_check_detail: "",
        env_checked_head: null,
        env_worktree_clean: null,
        verdict: "pending",
        verdict_summary: "",
        same_vendor_warning: false,
        evidence_json: "[]",
        history_json: JSON.stringify([{ action: "dispatch", run: histRun.id, at: 2 }]),
        retract_reason: null,
        retracted_by: null,
        retracted_at: null,
        created_at: 1,
        updated_at: 2,
      });
      expect(() => store.retractMessage(histWork.id, "gemini", histPrompt.id)).toThrow(/交付复核历史/);
    } finally {
      store.close();
    }
  });
});

it("preserves a relay answer posted after an unseen human interjection, including its run", () => {
  const db = new Store(":memory:");
  try {
    const work = db.createWork({title:"Relay",members:["claude","codex"]});
    const key = {work_id:work.id,room:"main" as const};
    const trigger = db.addMessage({...key,sender_id:"claude",sender_kind:"agent",content_md:"handoff"});
    const run = db.createRun({...key,agent_id:"codex",trigger_msg_id:trigger.id,
      prompt_upto_msg_id:trigger.id,envelope_snapshot:"{}"});
    db.updateRunStatus(run.id,"running");
    const note = db.addMessage({...key,sender_id:"human",sender_kind:"human",content_md:"resend me"});
    expect(() => db.retractMessage(work.id,"main",note.id)).toThrow();
    const answer = db.addMessage({...key,sender_id:"codex",sender_kind:"agent",run_id:run.id,content_md:"original answer"});
    db.updateRunStatus(run.id,"completed");
    expect(db.retractMessage(work.id,"main",note.id)).toEqual({content_md:"resend me",deleted_count:1});
    expect(db.listMessages(work.id,"main").map(m=>m.id)).toEqual([trigger.id,answer.id]);
    expect(db.getRun(run.id)?.status).toBe("completed");
    expect(db.getMessage(work.id,answer.id).run_id).toBe(run.id);
  } finally { db.close(); }
});

it("checks actual prompt boundaries and only accepts a current multi-message confirmation", () => {
  const db = new Store(":memory:");
  try {
    const work = db.createWork({ title:"Mixed", members:["codex","claude"] });
    const key = {work_id:work.id, room:"main" as const};
    const user = { ...key, sender_id:"human", sender_kind:"human" as const };
    const trigger = db.addMessage({...user, content_md:"first"});
    const note = db.addMessage({...user, content_md:"second"});
    const reply = (upto:number|null) => {
      const run = db.createRun({...key,agent_id:"codex",trigger_msg_id:trigger.id,
        prompt_upto_msg_id:upto,envelope_snapshot:"{}"});
      const msg = db.addMessage({...key,sender_id:"codex",sender_kind:"agent",run_id:run.id,content_md:"reply"});
      db.updateRunStatus(run.id,"completed");
      return {run,msg};
    };
    const independent = reply(trigger.id);
    const dependent = reply(note.id);
    const preview = db.retractMessage(work.id,"main",note.id);
    expect(preview).toMatchObject({deleted_count:0,preview:{additional:1,replies:1}});
    expect(db.listMessages(work.id,"main")).toHaveLength(4);
    reply(null);
    expect(() => db.retractMessage(work.id,"main",note.id,preview.preview!.token)).toThrow(/消息已变化/);
    expect(db.listMessages(work.id,"main")).toHaveLength(5);
    const next = db.retractMessage(work.id,"main",note.id);
    expect(next.preview).toMatchObject({additional:2,replies:2});
    expect(db.retractMessage(work.id,"main",note.id,next.preview!.token).deleted_count).toBe(3);
    expect(db.listMessages(work.id,"main").map(m=>m.id)).toEqual([trigger.id,independent.msg.id]);
    expect(db.getRun(independent.run.id)?.status).toBe("completed");
    expect(db.getRun(dependent.run.id)).toBeUndefined();
  } finally { db.close(); }
});
