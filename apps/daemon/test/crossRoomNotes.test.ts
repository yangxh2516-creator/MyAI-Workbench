import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@myai/shared/contracts";
import { Store } from "../src/db/store.ts";
import { MockDriver } from "../src/drivers/mock.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { buildCrossRoomNotes, buildCrossRoomNotesWithMeta, isSoloConclusion } from "../src/orchestrator/context.ts";

describe("Phase 1 cross-room notes (solo <-> main) & isolation", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "myai-crossroom-"));
    dirs.push(dir);
    const store = new Store(join(dir, "test.sqlite"));
    const work = store.createWork({ title: "cross-room", root_path: null, members: ["codex", "claude"] });
    const codex = new MockDriver();
    const claude = new MockDriver();
    const runner = new Runner(store, {
      codex: { adapter: codex, label: "Codex", scratchDir: join(dir, "codex") },
      claude: { adapter: claude, label: "Claude", scratchDir: join(dir, "claude") },
    });
    return { store, work, codex, claude, runner };
  }

  it("isolates roadmap runs from private sessions, later messages and follow-up actions",async()=>{
    const { store, work, codex, runner }=setup();
    try {
      const key={work_id:work.id,room:"codex",agent_id:"codex"};
      const msg=(room:string,content_md:string)=>store.addMessage({work_id:work.id,room,sender_kind:"human",sender_id:"human",content_md});
      const older=msg("main","用户希望长期离线使用，不能依赖云端");
      const privateMsg=msg("codex","SOLO_HISTORY_EXCLUDED");
      codex.enqueue({kind:"session_ref",ref:"private-session"},{kind:"text_delta",text:"old-answer"});
      await runner.dispatch({...key,trigger_msg_id:privateMsg.id}).done;
      const prior=store.getSession(key);
      const initial=store.listMessages(work.id,"codex");
      const job=runner.dispatch({...key,planPrompt:"[MyAI Plan] 请只给出计划",access_mode:"read",planScope:"project",includeCrossRoomNotes:true});
      msg("main","AFTER_TRIGGER");
      codex.enqueue({kind:"session_ref",ref:"not-for-reuse"},{kind:"text_delta",text:"draft\n\x60\x60\x60myai-action\n{\"blackboard_proposals\":[{\"column_kind\":\"goals\",\"content\":\"never save\"}]}\n\x60\x60\x60"});
      const result=await job.done;
      expect(result.run.status).toBe("completed");
      const turn=codex.calls.at(-1)!;
      expect(turn.prompt).toContain("长期离线使用");
      expect(turn.prompt).not.toMatch(/SOLO_HISTORY_EXCLUDED|old-answer|AFTER_TRIGGER/);
      expect(turn.prompt.trim()).toMatch(/请只给出计划$/);
      expect(turn).toMatchObject({accessMode:"read",frozenMaterialsOnly:true,fullAccess:false,warmProcess:false,sessionRef:null});
      expect(store.getSession(key)).toEqual(prior);
      expect(store.runInputs(work.id,result.run.id)).toMatchObject({room_ids:[],notes_ids:[older.id],notes_room:"main"});
      expect(store.listBoardItems(work.id)).toHaveLength(0);
      expect(store.draftResult(work.id,result.run.id).content).toBe("draft");
      codex.enqueue({kind:"text_delta",text:"done"});
      const singleResult=await runner.dispatch({...key,planPrompt:"[MyAI Plan] 单间计划",access_mode:"read",planScope:"project",includeCrossRoomNotes:false}).done;
      expect(codex.calls.at(-1)?.prompt).toContain("SOLO_HISTORY_EXCLUDED");
      expect(codex.calls.at(-1)?.prompt).not.toContain("长期离线使用");
      expect(store.listMessages(work.id,"codex")).toEqual(initial);
      expect(store.runInputs(work.id,singleResult.run.id)?.room_ids).toContain(privateMsg.id);
    } finally {store.close();}
  });

  it("skips identical automatic notes only on successful resume, resends changes and rebuilds", async () => {
    const { store, work, codex, runner } = setup();
    const note = (content_md: string) => store.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md });
    const next = async () => {
      const trigger = store.addMessage({ work_id: work.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "下一轮" });
      codex.enqueue({ kind: "session_ref", ref: "thread" }, { kind: "text_delta", text: "完成" });
      await runner.dispatch({ work_id: work.id, room: "main", agent_id: "codex", trigger_msg_id: trigger.id, includeCrossRoomNotes: true }).done;
      return codex.calls.at(-1)!.prompt;
    };
    try {
      const latestReceipt = () => store.runInputs(work.id, store.listRuns(work.id)[0]!.id);
      const a = note("SOLO_A");
      expect(await next()).toContain("SOLO_A");
      expect(latestReceipt()).toMatchObject({notes_room:"codex",notes_ids:[a.id]});
      expect(await next()).not.toContain("SOLO_A");
      expect(latestReceipt()).toMatchObject({notes_room:null,notes_ids:[]});
      const b = note("SOLO_B");
      expect(await next()).toContain("SOLO_B");
      codex.enqueue("invalid_session");
      expect(await next()).toContain("SOLO_B");
      expect(codex.calls.at(-2)?.prompt).not.toContain("SOLO_B");
      expect(latestReceipt()).toMatchObject({notes_room:"codex",notes_ids:[a.id,b.id]});
    } finally { store.close(); }
  });

  it("injects only each agent's own solo notes into main, and unconfirmed main summary into solo", async () => {
    const { store, work, codex, claude, runner } = setup();
    try {
      store.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "CODEX_PRIVATE_NOTE_ALPHA" });
      store.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "CLAUDE_PRIVATE_NOTE_BETA" });

      // 1. Enter roundtable (main) in parallel: each sees ONLY their own solo notes
      codex.enqueue({ kind: "text_delta", text: "CODEX_MAIN_REPLY" });
      claude.enqueue({ kind: "text_delta", text: "CLAUDE_MAIN_REPLY" });
      const mainMsg = store.addMessage({ work_id: work.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "@codex @claude 讨论方案" });
      await runner.roundtable(mainMsg, { dispatch_mode: "parallel" }, ["codex", "claude"]).done;

      expect(codex.calls[0]!.prompt).toContain("[本人单间近期笔记");
      expect(codex.calls[0]!.prompt).toContain("CODEX_PRIVATE_NOTE_ALPHA");
      expect(codex.calls[0]!.prompt).not.toContain("CLAUDE_PRIVATE_NOTE_BETA");

      expect(claude.calls[0]!.prompt).toContain("[本人单间近期笔记");
      expect(claude.calls[0]!.prompt).toContain("CLAUDE_PRIVATE_NOTE_BETA");
      expect(claude.calls[0]!.prompt).not.toContain("CODEX_PRIVATE_NOTE_ALPHA");

      // 2. Return to solo room: isolated from main by default!
      codex.enqueue({ kind: "text_delta", text: "CODEX_SOLO_ISOLATED" });
      const soloMsg = store.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "单间独立干活" });
      await runner.dispatch({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: soloMsg.id }).done;

      expect(codex.calls[1]!.prompt).not.toContain("CLAUDE_MAIN_REPLY");
      expect(codex.calls[1]!.prompt).not.toContain("[公共圆桌近期讨论摘要");

      // 3. Explicit manual supplement (supplementMainMsgIds): injects ONLY selected roundtable messages and emits supplement_loaded!
      const allMain = store.listMessages(work.id, "main");
      const claudeMain = allMain.find((m) => m.sender_id === "claude")!;
      const loadedEvents: Array<{ type: string; room?: string; message_ids?: number[] }> = [];
      const unsub = runner.subscribe((ev) => {
        if (ev.type === "supplement_loaded") loadedEvents.push(ev);
      });
      codex.enqueue({ kind: "text_delta", text: "CODEX_SOLO_SUPP" });
      const soloSuppMsg = store.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "带入这条圆桌发言" });
      await runner.dispatch({
        work_id: work.id,
        room: "codex",
        agent_id: "codex",
        trigger_msg_id: soloSuppMsg.id,
        supplementMainMsgIds: [claudeMain.id],
      }).done;
      unsub();
      expect(codex.calls[2]!.prompt).toContain("[用户手动补充的公共圆桌消息");
      expect(codex.calls[2]!.prompt).toContain("CLAUDE_MAIN_REPLY");
      expect(codex.calls[2]!.prompt).not.toContain("CODEX_MAIN_REPLY");
      expect(loadedEvents).toHaveLength(1);
      expect(loadedEvents[0]!.room).toBe("codex");
      expect(loadedEvents[0]!.message_ids).toEqual([claudeMain.id]);
    } finally {
      store.close();
    }
  });

  it("never injects cross-room notes during blind evaluation (真盲评)", async () => {
    const { store, work, codex, claude, runner } = setup();
    try {
      store.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "SECRET_SOLO_FOR_CODEX" });
      store.addMessage({ work_id: work.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "PRIOR_MAIN_TALK" });

      codex.enqueue({ kind: "text_delta", text: "BLIND_A" });
      claude.enqueue({ kind: "text_delta", text: "BLIND_B" });
      const tickets = runner.blind(work.id, ["codex", "claude"], "独立盲评这个问题");
      await Promise.all(tickets.map((t) => t.done));

      expect(codex.calls[0]!.prompt).not.toContain("SECRET_SOLO_FOR_CODEX");
      expect(codex.calls[0]!.prompt).not.toContain("PRIOR_MAIN_TALK");
      expect(codex.calls[0]!.prompt).not.toContain("[本人单间近期笔记");
    } finally {
      store.close();
    }
  });

  it("caps cross-room notes to budget and respects latest compact checkpoint", () => {
    const msgs: Message[] = [
      { id: 1, work_id: "w", room: "codex", sender_kind: "human", sender_id: "human", content_md: "OLD_BEFORE_COMPACT", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 1 },
      { id: 2, work_id: "w", room: "codex", sender_kind: "system", sender_id: "system", content_md: "[上下文压缩检查点] CHECKPOINT_SUMMARY", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 2 },
      { id: 3, work_id: "w", room: "codex", sender_kind: "human", sender_id: "human", content_md: "RECENT_AFTER_COMPACT", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 3 },
    ];
    const out = buildCrossRoomNotes(msgs, "solo_to_main", 500);
    expect(out).not.toContain("OLD_BEFORE_COMPACT");
    expect(out).toContain("CHECKPOINT_SUMMARY");
    expect(out).toContain("RECENT_AFTER_COMPACT");
  });

  it("prioritizes latest [阶段结论卡] in solo_to_main, drops earlier trial-and-error, and pins it ahead of new follow-ups", () => {
    const msgs: Message[] = [
      { id: 1, work_id: "w", room: "codex", sender_kind: "human", sender_id: "human", content_md: "TRIAL_AND_ERROR_NOISE_1", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 1 },
      { id: 2, work_id: "w", room: "codex", sender_kind: "agent", sender_id: "codex", content_md: "OLD_WRONG_STACKTRACE_2", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 2 },
      { id: 3, work_id: "w", room: "codex", sender_kind: "human", sender_id: "human", content_md: "请提炼阶段结论卡", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 3 },
      { id: 4, work_id: "w", room: "codex", sender_kind: "agent", sender_id: "codex", content_md: "[阶段结论卡]\n1. 已确认结论：AUTH_FIX_DONE", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 4 },
      { id: 5, work_id: "w", room: "codex", sender_kind: "human", sender_id: "human", content_md: "FOLLOWUP_NOTE_5", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 5 },
    ];
    const out = buildCrossRoomNotes(msgs, "solo_to_main", 500);
    expect(out).toContain("[本人单间阶段结论与后续笔记");
    expect(out).toContain("AUTH_FIX_DONE");
    expect(out).toContain("FOLLOWUP_NOTE_5");
    expect(out).not.toContain("TRIAL_AND_ERROR_NOISE_1");
    expect(out).not.toContain("OLD_WRONG_STACKTRACE_2");
    expect(out).not.toContain("请提炼阶段结论卡");
  });

  it("does not misclassify replies that merely mention [阶段结论卡] in body prose or non-first lines", () => {
    const msgs: Message[] = [
      { id: 1, work_id: "w", room: "codex", sender_kind: "human", sender_id: "human", content_md: "EARLIER_IMPORTANT_DISCUSSION", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 1 },
      { id: 2, work_id: "w", room: "codex", sender_kind: "agent", sender_id: "codex", content_md: "点击按钮后会生成 [阶段结论卡] 供圆桌使用", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 2 },
      { id: 3, work_id: "w", room: "codex", sender_kind: "agent", sender_id: "codex", content_md: "说明如下：\n[阶段结论卡] 只是一个标签示例", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 3 },
    ];
    expect(isSoloConclusion(msgs[1]!)).toBe(false);
    expect(isSoloConclusion(msgs[2]!)).toBe(false);
    const out = buildCrossRoomNotes(msgs, "solo_to_main", 500);
    expect(out).toContain("[本人单间近期笔记");
    expect(out).not.toContain("[本人单间阶段结论与后续笔记");
    expect(out).toContain("EARLIER_IMPORTANT_DISCUSSION");
  });

  it("reports only actually loaded supplement message IDs when budget truncates tail selections", () => {
    const huge = "A".repeat(60000);
    const msgs: Message[] = [
      { id: 10, work_id: "w", room: "main", sender_kind: "human", sender_id: "human", content_md: huge, intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 1 },
      { id: 11, work_id: "w", room: "main", sender_kind: "agent", sender_id: "codex", content_md: huge, intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 2 },
      { id: 12, work_id: "w", room: "main", sender_kind: "agent", sender_id: "claude", content_md: "TAIL_OMITTED_MSG", intent: "normal", mentions_json: "[]", quoted_msg_id: null, run_id: null, choices_json: null, chosen_choice_id: null, created_at: 3 },
    ];
    const res = buildCrossRoomNotesWithMeta(msgs, "main_to_solo", 5000, [10, 11, 12]);
    expect(res.loadedIds).toEqual([10, 11]);
    expect(res.text).toContain("共选中 3 条，本轮载入 2 条，超出预算省略 1 条");
    expect(res.text).not.toContain("TAIL_OMITTED_MSG");
  });

  it("does not emit supplement_loaded when pre-dispatch permission check rejects the turn", async () => {
    const { store, work, codex, runner } = setup();
    try {
      store.updateWork(work.id, { write_policy: "workspace_write" });
      const mainMsg = store.addMessage({ work_id: work.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "MAIN_CONTEXT_TO_SUPP" });
      const soloMsg = store.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "尝试写文件并附带圆桌" });
      const loadedEvents: Array<{ type: string; message_ids?: number[] }> = [];
      const unsub = runner.subscribe((ev) => {
        if (ev.type === "supplement_loaded") loadedEvents.push(ev);
      });
      const result = await runner.dispatch({
        work_id: work.id,
        room: "codex",
        agent_id: "codex",
        access_mode: "write",
        trigger_msg_id: soloMsg.id,
        supplementMainMsgIds: [mainMsg.id],
        reviewGuard: async () => {
          store.updateWork(work.id, { write_policy: "read_only" });
        },
      }).done;
      unsub();
      expect(result.run.status).toBe("failed");
      expect(result.run.error_text).toContain("工作权限在排队期间已降为仅可查看");
      expect(codex.calls).toHaveLength(0);
      expect(loadedEvents).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("uses configured agent display labels (e.g. Antigravity instead of gemini) in roundtable context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-label-"));
    dirs.push(dir);
    const store = new Store(join(dir, "test.sqlite"));
    try {
      const work = store.createWork({ title: "labels", root_path: null, members: ["gemini", "claude"] });
      const gemini = new MockDriver();
      const claude = new MockDriver();
      const runner = new Runner(store, {
        gemini: { adapter: gemini, label: "Antigravity", scratchDir: join(dir, "gemini") },
        claude: { adapter: claude, label: "Claude", scratchDir: join(dir, "claude") },
      });
      store.addMessage({ work_id: work.id, room: "main", sender_kind: "agent", sender_id: "gemini", content_md: "FROM_ANTIGRAVITY" });
      const trigger = store.addMessage({ work_id: work.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "@Claude 看上面" });
      claude.enqueue({ kind: "text_delta", text: "OK" });
      await runner.roundtable(trigger).done;
      expect(claude.calls[0]!.prompt).toContain("[Antigravity #1] FROM_ANTIGRAVITY");
      expect(claude.calls[0]!.prompt).not.toContain("[gemini #1]");
    } finally {
      store.close();
    }
  });
});
