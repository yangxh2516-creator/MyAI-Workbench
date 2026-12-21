import {extractProofs,reportSchema,type ProofReport} from "@myai/shared/contracts";
import {roomNumbers} from "./roomNumbers.ts";
import {pendingPlanUpdates} from "./pending.ts";
import type {PhoneReply,PhoneRun} from "@myai/shared/phone";
import {pendingRecovery,recoveryItems} from "./recovery.ts";
import { buildBrief } from "./dailyBrief.ts";
import { summarizeHistory } from "./usageHistory.ts";
import { agyFallback, agyReadings } from "./agyUsage.ts";
import { ReplyParts } from "../orchestrator/replyParts.ts";
import { AUTO_HANDOFF, draftHandoff } from "../orchestrator/handoff.ts";
import { ReviewSchema,type Review, type Evidence } from "@myai/shared/contracts";
import { deliveryNote, transcriptNumbers } from "../orchestrator/context.ts";
import { parseActions } from "../orchestrator/actions.ts";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { checkPlanEvidence, planConflict, projectPlan } from "./taskPlan.ts";
import {
  MAX_AGENT_MEMORIES, RunSnapshotSchema, type RunSnapshot, type Ledger, AgentMemorySchema, type WebSocketEvent, type RunUsage, RunUsageSchema, AgentIdSchema, ChoiceSchema, BoardContentSchema, BlackboardItemSchema, MessageSchema, RunEventSchema, RunSchema, WorkAgentSessionSchema, WorkSchema,
  type BlackboardItem, type Message, type Run, type RunEvent, type Work, type WorkAgentSession, type RunTrace, type ApiResponse,
  parsePlanDraft, PlanProposalSchema, type PlanProposal, PlanActionSchema, type PlanRecord, type TaskPlan, type ApiRequest, planAllowsNext,
} from "@myai/shared/contracts";

type WorkFields = Pick<Work, "work_mode" | "members" | "title" | "root_path" | "extra_roots" | "agent_overrides" | "rigor_level" | "language_mode" | "max_relay_hops" | "chat_max_responders" | "write_policy" | "auto_approve_peer_ask">;
type SessionKey = Pick<Run, "work_id" | "room" | "agent_id">;
type SessionFields = Omit<WorkAgentSession, keyof SessionKey | "last_seen_msg_id" | "updated_at">;
type NewMessage = Pick<Message, "work_id" | "room" | "sender_kind" | "sender_id" | "content_md"> &
  Partial<Omit<Message, "id" | "run_audit" | "steering">>;
type NewRun = SessionKey & Pick<Run, "envelope_snapshot"> &
  Partial<Pick<Run, "id" | "trigger_msg_id" | "blind_group_id" | "blind_phase" | "access_mode" | "board_version" |
    "input_msg_range" | "prompt_upto_msg_id" | "model_slug" | "effort_level">>;
type BoardFields = Pick<BlackboardItem, "column_kind" | "content">;
type NewItem = BoardFields & Pick<BlackboardItem, "work_id" | "source_sender_id"> &
  Partial<Pick<BlackboardItem, "id" | "evidence_msg_id">>;
const live = "('queued','starting','running')";
const boardColumns = Object.keys(BlackboardItemSchema.shape).join(", ");
const workColumns = Object.keys(WorkSchema.shape).filter(k => k !== "members" && k !== "extra_roots" && k !== "agent_overrides").concat("members_json", "extra_roots_json", "agent_overrides_json").join(", ");
export interface BoardChange {
  version: number;
  short_no: number;
  created_at?: number;
  content?: string;
  column_kind?: BlackboardItem["column_kind"];
  kind: "新增" | "修改" | "归档" | "复议" | "恢复";
  id: string;
}
const memoryColumns = Object.keys(AgentMemorySchema.shape).join(", ");
const factsVisible = `(fact_hashes IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(fact_hashes) h
  WHERE h.value NOT IN (SELECT value FROM json_each(?))))`;

export type RunOrigin = { parent: string | null; relation: "decision" | "review" | "retry" | "supplement" };
const phoneRunSchema=RunSchema.pick({id:true,work_id:true,room:true,agent_id:true,blind_group_id:true,
  input_msg_range:true,status:true,started_at:true,ended_at:true,error_text:true});
const newRunSchema = RunSchema.omit({ steerable: true, steer_images:true, live_display:true, trace: true });
const messageInput = MessageSchema.omit({ source_restricted:true, has_plan_proposal:true,decision_card:true,reminder_hidden:true, id: true, run_audit: true, steering: true });
const notesProjection=`SELECT n.note_id,n.work_id,n.room,n.revision,n.category,n.content,n.reason,n.source_msg_id,
  n.created_at,n.updated_at,CASE WHEN n.linked=0 THEN 'manual' WHEN n.source_msg_id IS NULL THEN 'withdrawn'
    ELSE 'available' END AS source_status FROM project_notes n WHERE n.work_id=? AND n.room=?`;
const messageWithAudit = `SELECT m.*, r.blind_group_id IS NOT NULL AS blind_source, dc.card AS decision_data, r.actual_model_id, r.input_msg_range, r.prompt_sha256,
    hr.message_id AS hidden_reminder,pp.message_id AS plan_proposal_id,ts.run_id AS steer_run, ts.agent_id AS steer_agent, ts.status AS steer_status
  FROM messages m LEFT JOIN runs r ON m.run_id=r.id AND m.work_id=r.work_id AND m.room=r.room
  LEFT JOIN decision_cards dc ON dc.message_id=m.id
  LEFT JOIN hidden_reminders hr ON hr.message_id=m.id
  LEFT JOIN plan_proposals pp ON pp.work_id=m.work_id AND pp.message_id=m.id
  LEFT JOIN turn_supplements ts ON ts.message_id=m.id`;

const deliveryJoin = `LEFT JOIN run_snapshots s ON s.run_id=m.run_id AND s.work_id=m.work_id AND s.post_tree_ref IS NOT NULL`;
const deliveryText = "coalesce(m.fork_delivery,delivery_note(s.changed_files_json,s.diff_summary))";

function readMessage({blind_source,plan_proposal_id,progress_json,decision_data,hidden_reminder,steer_run, steer_agent, steer_status, fact_hashes: _facts, fork_delivery: _inherited, actual_model_id, input_msg_range, prompt_sha256, ...row}: Record<string, unknown>) {
  return MessageSchema.parse({...row,
    ...(plan_proposal_id!=null && {has_plan_proposal:true}),
    ...((blind_source||_facts!=null||_inherited!=null||String(input_msg_range).startsWith("plan:")) && {source_restricted:true}),
    ...(typeof progress_json==="string" && {work_progress:JSON.parse(progress_json)}),
    ...(typeof decision_data==="string" && {decision_card:JSON.parse(decision_data)}),
    ...(hidden_reminder!=null && {reminder_hidden:true}),
    ...(typeof steer_run === "string" && { steering: { run_id: steer_run, agent_id: steer_agent, status: steer_status } }),
    ...(typeof row.run_id === "string" && {
    run_audit: {actual_model_id, input_msg_range, prompt_sha256},
  })});
}
const eventInput = RunEventSchema.omit({ id: true });

function checkRoom({ room, agent_id }: SessionKey) {
  if (room !== "main" && room !== agent_id) throw new Error("单间与目标 AI 不匹配");
}

function readWork({members_json, extra_roots_json, agent_overrides_json, auto_approve_peer_ask, ...row}: Record<string, unknown>) {
  let extraRoots: string[] = [];
  if (typeof extra_roots_json === "string" && extra_roots_json.trim()) {
    try {
      const parsed = JSON.parse(extra_roots_json);
      if (Array.isArray(parsed)) extraRoots = parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    } catch { /* ignore malformed legacy value */ }
  }
  let agentOverrides: Record<string, { model?: string | null; effort?: string | null }> = {};
  if (typeof agent_overrides_json === "string" && agent_overrides_json.trim()) {
    try {
      const parsed = JSON.parse(agent_overrides_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        agentOverrides = parsed as Record<string, { model?: string | null; effort?: string | null }>;
      }
    } catch { /* ignore malformed legacy value */ }
  }
  return WorkSchema.parse({
    ...row,
    auto_approve_peer_ask: Boolean(auto_approve_peer_ask),
    members: JSON.parse(String(members_json)),
    extra_roots: extraRoots,
    agent_overrides: agentOverrides,
  });
}

export interface BlindMaterials {
  proof_mode?:string | null;
  proof_report?:string | null;
  question: string;
  board_text: string;
  goal_text: string | null;
  board_version: number;
  delivery_ref: string | null;
  attachment_hashes: string;
  allow_unenforced: number;
}

export class StoreConflict extends Error {}
export class StoreNotFound extends Error {}

export class Store {
  // Live executions are kept in memory and do not belong in the plan journal.
  planExecutionActive:(work:string)=>boolean=()=>false;
  private readonly listeners = new Set<(event: WebSocketEvent) => void>();
  private pending: WebSocketEvent[] = [];
  subscribe(listener: (event: WebSocketEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(event: WebSocketEvent) {
    if (this.transactionDepth) this.pending.push(event);
    else for (const listener of this.listeners) listener(event);
  }

  private readonly db: DatabaseSync;

  /** Schema initialization only. The listening daemon owns restart recovery. */
  constructor(filename: string, private readonly fallbackAgentIds: readonly string[] = ["claude", "codex", "gemini"]) {
    this.db = new DatabaseSync(filename);
    try {
      this.db.function("delivery_note",{deterministic:true},(files,summary) =>
        typeof files === "string" && typeof summary === "string" ? deliveryNote(files,summary) : null);
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      this.transaction(() => {
        this.db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
        if (!this.db.prepare("PRAGMA table_info(work_agent_sessions)").all().some(col => col.name === "notes_digest"))
          this.db.exec("ALTER TABLE work_agent_sessions ADD COLUMN notes_digest TEXT");
        if (!this.db.prepare("PRAGMA table_info(works)").all().some(col => col.name === "board_changes")) {
          this.db.exec("ALTER TABLE works ADD COLUMN board_changes TEXT NOT NULL DEFAULT '[]'");
        }
        if (!this.db.prepare("PRAGMA table_info(works)").all().some(col => col.name === "work_mode")) {
          this.db.exec("ALTER TABLE works ADD COLUMN work_mode TEXT NOT NULL DEFAULT 'standard'");
        }
        if (!this.db.prepare("PRAGMA table_info(works)").all().some(col => col.name === "members_json")) {
          this.db.exec("ALTER TABLE works ADD COLUMN members_json TEXT NOT NULL DEFAULT '[]'");
          const history = this.db.prepare(`SELECT agent_id FROM (
            SELECT agent_id,started_at AS at,rowid AS sequence FROM runs WHERE work_id=?
            UNION ALL SELECT sender_id,created_at,id FROM messages WHERE work_id=? AND sender_kind='agent'
          ) ORDER BY at,sequence,agent_id`);
          const update = this.db.prepare("UPDATE works SET members_json=? WHERE id=?");
          for (const { id } of this.db.prepare("SELECT id FROM works").all()) {
            const members = [...new Set(history.all(id,id).map(row => String(row.agent_id)).filter(id => AgentIdSchema.safeParse(id).success))];
            update.run(JSON.stringify(members.length ? members : this.defaultMembers()), id);
          }
        }
        if (!this.db.prepare("PRAGMA table_info(blackboard_items)").all().some(col => col.name === "short_no")) {
          this.migrateRuleNumbers();
        }
        if (!this.db.prepare("PRAGMA table_info(agent_memories)").all().some(col => col.name === "fact_hashes"))
          this.db.exec("ALTER TABLE agent_memories ADD COLUMN fact_hashes TEXT");
        if (!this.db.prepare("PRAGMA table_info(messages)").all().some(col => col.name === "fact_hashes"))
          this.db.exec("ALTER TABLE messages ADD COLUMN fact_hashes TEXT");
        if (!this.db.prepare("PRAGMA table_info(messages)").all().some(col => col.name === "fork_delivery"))
          this.db.exec("ALTER TABLE messages ADD COLUMN fork_delivery TEXT");
        if (!this.db.prepare("PRAGMA table_info(messages)").all().some(col => col.name === "progress_json"))
          this.db.exec("ALTER TABLE messages ADD COLUMN progress_json TEXT");
        if (!this.db.prepare("PRAGMA table_info(run_snapshots)").all().some(col=>col.name === "pruned_at"))
          this.db.exec("ALTER TABLE run_snapshots ADD COLUMN pruned_at INTEGER");
        if (!this.db.prepare("PRAGMA table_info(run_snapshots)").all().some(col=>col.name === "pinned"))
          this.db.exec("ALTER TABLE run_snapshots ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
        if (!this.db.prepare("PRAGMA table_info(delivery_reviews)").all().some(col=>col.name==="target_base_head")) {
          this.db.exec("ALTER TABLE delivery_reviews ADD COLUMN target_base_head TEXT");
          this.db.exec("UPDATE delivery_reviews SET target_base_head=target_ref");
          this.db.exec(`UPDATE delivery_reviews AS r SET target_base_head=s.base_head FROM run_snapshots AS s
            WHERE r.source_run_id=s.run_id AND r.work_id=s.work_id AND r.target_ref=s.post_tree_ref
            AND NOT (r.env_check_status='verified' AND r.env_checked_head IS r.target_ref)`);
        }
        for(const column of ["proof_mode","proof_report"])
          if(!this.db.prepare("PRAGMA table_info(blind_groups)").all().some(c=>c.name===column))
            this.db.exec("ALTER TABLE blind_groups ADD COLUMN "+column+" TEXT");
        if (!this.db.prepare("PRAGMA table_info(blind_groups)").all().some(col => col.name === "goal_text"))
          this.db.exec("ALTER TABLE blind_groups ADD COLUMN goal_text TEXT");
        const columns = this.db.prepare("PRAGMA table_info(runs)").all();
        for (const name of ["prompt_sha256", "actual_model_id", "input_msg_range", "blind_phase"]) {
          if (!columns.some(col => col.name === name)) this.db.exec("ALTER TABLE runs ADD COLUMN " + name + " TEXT");
        }
        // Legacy planners used ordinary chat turns. Preserve the transcript but
        // rebuild any affected native thread once, including cross-room notes.
        const imported = this.db.prepare(`INSERT OR IGNORE INTO legacy_draft_messages
          SELECT m.id FROM messages m WHERE m.room!='main' AND m.sender_kind='human' AND (
            (m.content_md LIKE '[MyAI Plan]%' AND EXISTS(SELECT 1 FROM runs r WHERE r.trigger_msg_id=m.id AND r.input_msg_range LIKE 'plan:%'))
            OR ((m.content_md LIKE '根据当前讨论与黑板起草任务计划，只提炼目标、可交付的步骤%' OR
                 m.content_md LIKE 'Draft a plan from the current discussion and board. Only include actionable goals%')
              AND m.content_md LIKE '%{"kind":"define","goal":"…","steps":[{"id":"a","title":"…","criteria":"…","depends_on":[]}]}'))`).run();
        if (imported.changes) this.db.exec(`
          INSERT OR IGNORE INTO legacy_draft_messages SELECT m.id FROM messages m
            JOIN runs r ON r.id=m.run_id JOIN legacy_draft_messages x ON x.message_id=r.trigger_msg_id;
          UPDATE work_agent_sessions SET provider_session_ref=NULL, notes_digest=NULL, last_seen_msg_id=0
            WHERE EXISTS (SELECT 1 FROM messages m JOIN legacy_draft_messages x ON x.message_id=m.id
              WHERE m.work_id=work_agent_sessions.work_id AND m.room=work_agent_sessions.agent_id);`);
        const workCols = this.db.prepare("PRAGMA table_info(works)").all();
        if (!workCols.some(col => col.name === "fork_source_work_id")) {
          this.db.exec("ALTER TABLE works ADD COLUMN fork_source_work_id TEXT");
          this.db.exec("ALTER TABLE works ADD COLUMN fork_source_room TEXT");
          this.db.exec("ALTER TABLE works ADD COLUMN fork_source_msg_id INTEGER");
        }
        if (!workCols.some(col => col.name === "max_relay_hops")) {
          this.db.exec("ALTER TABLE works ADD COLUMN max_relay_hops INTEGER");
        }
        if (!workCols.some(col => col.name === "chat_max_responders")) {
          this.db.exec("ALTER TABLE works ADD COLUMN chat_max_responders INTEGER");
        }
        if (!workCols.some(col => col.name === "write_policy")) {
          this.db.exec("ALTER TABLE works ADD COLUMN write_policy TEXT NOT NULL DEFAULT 'read_only'");
        }
        if (!workCols.some(col => col.name === "auto_approve_peer_ask")) {
          this.db.exec("ALTER TABLE works ADD COLUMN auto_approve_peer_ask INTEGER NOT NULL DEFAULT 0");
        }
        if (!workCols.some(col => col.name === "extra_roots_json")) {
          this.db.exec("ALTER TABLE works ADD COLUMN extra_roots_json TEXT NOT NULL DEFAULT '[]'");
        }
        if (!workCols.some(col => col.name === "agent_overrides_json")) {
          this.db.exec("ALTER TABLE works ADD COLUMN agent_overrides_json TEXT NOT NULL DEFAULT '{}'");
        }
        const boardCols = this.db.prepare("PRAGMA table_info(blackboard_items)").all();
        if (!boardCols.some(col => col.name === "decided_at")) {
          this.db.exec("ALTER TABLE blackboard_items ADD COLUMN decided_at INTEGER");
          this.db.exec("UPDATE blackboard_items SET decided_at=updated_at WHERE status='active'");
        }
        if (!boardCols.some(col => col.name === "evidence_room")) {
          this.db.exec("ALTER TABLE blackboard_items ADD COLUMN evidence_room TEXT");
          this.db.exec("ALTER TABLE blackboard_items ADD COLUMN evidence_kind TEXT");
          this.db.exec(`UPDATE blackboard_items AS b SET evidence_room=m.room,
            evidence_kind=CASE WHEN m.sender_id=b.source_sender_id THEN 'self' ELSE 'cited' END
            FROM messages AS m WHERE m.id=b.evidence_msg_id AND m.work_id=b.work_id`);
        }
        // Backfill fact_hashes on legacy U34 review prompt messages so revoking reviewer trust hides them in solo history.
        this.backfillReviewPromptFacts();
        // Backfill quoted_msg_id/fact_hashes on legacy forwarded roundtable messages and legacy /compact checkpoints.
        this.backfillLegacyForwardAndCompactFacts();
        this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_board_number ON blackboard_items(work_id,short_no)");
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrateRuleNumbers() {
    this.db.exec("ALTER TABLE works ADD COLUMN last_rule_no INTEGER NOT NULL DEFAULT 0");
    this.db.exec("ALTER TABLE blackboard_items ADD COLUMN short_no INTEGER NOT NULL DEFAULT 0");
    for (const work of this.listWorks()) {
      const numbers = new Map<string, number>();
      const numberFor = (id: string) => {
        if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
        return numbers.get(id)!;
      };
      const rows = this.db.prepare("SELECT id FROM blackboard_items WHERE work_id=? ORDER BY rowid").all(work.id);
      for (const row of rows) {
        this.db.prepare("UPDATE blackboard_items SET short_no=? WHERE id=?").run(numberFor(String(row.id)), row.id);
      }
      const changes = this.boardChanges(work.id).map(c => ({ ...c, short_no: numberFor(c.id) }));
      this.db.prepare("UPDATE works SET last_rule_no=?,board_changes=? WHERE id=?")
        .run(numbers.size, JSON.stringify(changes), work.id);
    }
  }

  close() { this.db.close(); }

  checkpoint() {
    const row = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    if (row && (Number(row.busy ?? 0) !== 0 || Number(row.log ?? 0) !== Number(row.checkpointed ?? 0))) {
      throw new StoreConflict("数据库仍有未落盘事务，请稍后重试迁移");
    }
  }

  hasAnyActiveRun(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE status IN ('queued','starting','running') LIMIT 1").get());
  }

  activeRunCounts(): { active_count: number; write_count: number } {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS active_count, COALESCE(SUM(CASE WHEN access_mode = 'write' THEN 1 ELSE 0 END), 0) AS write_count FROM runs WHERE status IN ('queued','starting','running') AND ended_at IS NULL",
      )
      .get() as { active_count?: number; write_count?: number } | undefined;
    return {
      active_count: Number(row?.active_count ?? 0),
      write_count: Number(row?.write_count ?? 0),
    };
  }

  hasActiveRunsForAgent(agentId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM runs WHERE agent_id=? AND status IN ('queued','starting','running') AND ended_at IS NULL LIMIT 1")
        .get(agentId),
    );
  }

  listInbox() {
    const items:ApiResponse<"listInbox">["items"] = [];
    const failedRuns = this.db
      .prepare(
        `SELECT r.id, r.work_id, w.title AS work_title, r.room, r.agent_id, r.status, r.error_text, COALESCE(r.ended_at, r.started_at) AS ts
         FROM runs r JOIN works w ON w.id = r.work_id
         WHERE r.status IN ('failed','usage_limit') AND r.error_text IS NOT 'daemon_restart'
           AND NOT EXISTS (
             SELECT 1 FROM runs r2
             WHERE r2.work_id = r.work_id AND r2.room = r.room AND r2.agent_id = r.agent_id
               AND r2.started_at > r.started_at AND r2.status IN ('completed','running','starting','queued')
           )
         ORDER BY ts DESC LIMIT 15`,
      )
      .all() as { id: string; work_id: string; work_title: string; room: string; agent_id: string; status: string; error_text: string | null; ts: number }[];
    for (const r of failedRuns) {
      items.push({
        id: "fail:" + r.id,
        kind: "failed",
        work_id: r.work_id,
        work_title: r.work_title,
        room: r.room,
        agent_id: r.agent_id,
        title: r.status !== "usage_limit" ? "执行失败" :
          r.error_text?.startsWith("Codex API 临时限速") ? "API 临时限速" : "触及额度限制",
        detail: (r.error_text ?? "").slice(0, 120),
        created_at: r.ts,
      });
    }
    const decisions = this.db
      .prepare(
        `SELECT m.id, m.work_id, w.title AS work_title, m.room, m.sender_id,
          coalesce(json_extract(dc.card,'$.question'),m.content_md) AS content_md,m.created_at
         FROM messages m JOIN works w ON w.id=m.work_id LEFT JOIN decision_cards dc ON dc.message_id=m.id
         WHERE m.choices_json IS NOT NULL AND m.choices_json != '[]' AND m.chosen_choice_id IS NULL
           AND NOT EXISTS(SELECT 1 FROM hidden_reminders h WHERE h.message_id=m.id)
           AND NOT EXISTS(
             SELECT 1 FROM runs br JOIN blind_groups bg ON bg.id=br.blind_group_id AND bg.work_id=br.work_id
             WHERE br.id=m.run_id AND bg.published_at IS NULL
           )
         ORDER BY m.created_at DESC`,
      )
      .all() as { id: number; work_id: string; work_title: string; room: string; sender_id: string; content_md: string; created_at: number }[];
    for (const d of decisions) {
      items.push({
        id: "decision:" + d.id, message_id:d.id,
        kind: "decision",
        work_id: d.work_id,
        work_title: d.work_title,
        room: d.room,
        agent_id: d.sender_id,
        title: "等待人类拍板",
        detail: d.content_md.replace(/\s+/g, " ").trim().slice(0, 120),
        created_at: d.created_at,
      });
    }
    const proposals = this.db
      .prepare(
        `SELECT b.id, b.work_id, w.title AS work_title, b.source_sender_id, b.content, b.updated_at
         FROM blackboard_items b JOIN works w ON w.id = b.work_id
         WHERE b.status = 'proposed'
         ORDER BY b.updated_at DESC`,
      )
      .all() as { id: string; work_id: string; work_title: string; source_sender_id: string; content: string; updated_at: number }[];
    for (const p of proposals) {
      items.push({
        id: "proposal:" + p.id, board_id:p.id,
        kind: "proposal",
        work_id: p.work_id,
        work_title: p.work_title,
        room: "main",
        agent_id: p.source_sender_id,
        title: "待审批黑板提案",
        detail: p.content.replace(/\s+/g, " ").trim().slice(0, 120),
        created_at: p.updated_at,
      });
    }
    for(const row of this.db.prepare("SELECT p.*,w.title FROM ("+pendingPlanUpdates+") p JOIN works w ON w.id=p.work_id").iterate()) {
      const operation=row.operation;
      if (operation!=="add" && operation!=="edit" && operation!=="complete" && operation!=="batch_complete") continue;
      const revision=Number(row.revision), step=operation==="add"||operation==="batch_complete"?null:Number(row.step);
      const action=operation==="batch_complete"?"批量申请 AI 完成":operation==="add"?"新增步骤":(operation==="complete"?"申请 AI 完成 · ":"修改")+"第 "+step+" 步";
      items.push({
        id:"plan:"+row.message_id,kind:"plan",work_id:String(row.work_id),work_title:String(row.title),
        room:String(row.room),agent_id:String(row.agent_id),message_id:Number(row.message_id),
        plan_change:{operation,revision,step},title:"任务树更新建议",detail:action+" · r"+revision,
        created_at:Number(row.created_at),
      });
    }
    for(const row of this.db.prepare("SELECT p.*,w.title FROM ("+pendingRecovery+") p JOIN works w ON w.id=p.work_id").iterate()){
      items.push({id:"recovery:"+row.work_id,kind:"recovery",work_id:String(row.work_id),work_title:String(row.title),
        room:"main",agent_id:null,title:"重启后待核对",detail:row.n+" 次运行中断，请先检查已有结果，系统没有自动重试。",
        created_at:Number(row.at)});
    }
    // A prompt or plan card already represents its reply. Do not count a second
    // completion for it, or surface partial results while peers are still working.
    const pendingMessages = new Set(items.map(i => i.message_id));
    const results = this.db.prepare(`SELECT r.id,r.work_id,w.title,r.room,r.agent_id,r.status,r.ended_at,
        m.id AS message_id, m.choices_json
      FROM inbox_room_results i JOIN runs r ON r.id=i.run_id JOIN works w ON w.id=r.work_id
      LEFT JOIN messages m ON m.id=(SELECT max(id) FROM messages
        WHERE run_id=r.id AND sender_kind='agent' AND work_id=r.work_id AND room=r.room)
      WHERE NOT EXISTS (SELECT 1 FROM runs live WHERE live.work_id=i.work_id AND live.room=i.room
        AND live.ended_at IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM blind_groups bg
          WHERE bg.id=r.blind_group_id AND bg.work_id=r.work_id AND bg.published_at IS NULL
        )`);
    for (const row of results.iterate()) {
      const stopped = row.status === "stopped";
      const message = row.message_id == null ? undefined : Number(row.message_id);
      if (!stopped && (!message || pendingMessages.has(message) || (row.choices_json && row.choices_json !== "[]"))) continue;
      items.push({
        id:"result:"+row.id, kind:stopped ? "stopped" : "completed", work_id:String(row.work_id),
        work_title:String(row.title), room:String(row.room), agent_id:String(row.agent_id),
        ...(message && {message_id:message}), title:stopped ? "已停止" : "已完成",
        detail:stopped ? "运行已停止，查看进度" : "有新回复，点击查看", created_at:Number(row.ended_at),
      });
    }
    const numbers=roomNumbers(this.db,items.flatMap(item=>item.message_id?
      [{work_id:item.work_id,room:item.room,id:item.message_id}]:[]));
    for (const item of items) if (item.message_id) item.display_no=numbers.get(item.message_id);
    items.sort((a, b) => b.created_at - a.created_at);
    return { items };
  }

  private transactionDepth = 0;

  transaction<T>(body: () => T): T {
    const checkpoint = this.pending.length;
    const nested = this.transactionDepth > 0;
    this.db.exec(nested ? "SAVEPOINT nested_write" : "BEGIN IMMEDIATE");
    this.transactionDepth++;
    try {
      const result = body();
      this.db.exec(nested ? "RELEASE nested_write" : "COMMIT");
      return result;
    } catch (error) {
      this.pending.length = checkpoint;
      this.db.exec(nested ? "ROLLBACK TO nested_write; RELEASE nested_write" : "ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth--;
      if (!nested) for (const event of this.pending.splice(0)) this.publish(event);
    }
  }

  // Only schema-validated field names and internal table names reach this helper.
  private insert(table: string, row: Record<string, SQLInputValue>) {
    const fields = Object.keys(row);
    return this.db.prepare(`INSERT INTO ${table} (${fields.join(",")}) VALUES (${fields.map(() => "?").join(",")})`)
      .run(...Object.values(row));
  }

  hasActiveAgentRun(agent:string) {
    return !!this.db.prepare("SELECT 1 FROM runs WHERE agent_id=? AND status IN " + live + " LIMIT 1").get(agent);
  }
  clearAgentState(agent:string) {
    this.db.prepare("DELETE FROM agent_memories WHERE agent_id=?").run(agent);
    this.clearAgentSessions(agent);
  }
  clearAgentSessions(agent: string) {
    this.db.prepare("DELETE FROM work_agent_sessions WHERE agent_id=?").run(agent);
  }
  listMemories(agent: string, limit = MAX_AGENT_MEMORIES, visibleHashes?: string[]) {
    const filter = visibleHashes ? " AND " + factsVisible : "";
    return this.db.prepare(`SELECT ${memoryColumns} FROM agent_memories WHERE agent_id=?${filter} ORDER BY created_at DESC,rowid DESC LIMIT ?`)
      .all(agent,...(visibleHashes ? [JSON.stringify(visibleHashes)] : []),limit).map(row => AgentMemorySchema.parse(row));
  }
  addMemory(agent: string, content: string, source: string | null = null, hashes: string[] = []) {
    const now = Date.now();
    const memory = AgentMemorySchema.parse({id:randomUUID(),agent_id:agent,content,source_work_id:source,created_at:now,updated_at:now});
    return this.transaction(() => {
      const existing = this.db.prepare(`SELECT ${memoryColumns} FROM agent_memories WHERE agent_id=? AND content=?`).get(agent,memory.content);
      if (existing) return AgentMemorySchema.parse(existing);
      this.insert("agent_memories", {...memory,fact_hashes:hashes.length ? JSON.stringify(hashes) : null});
      this.db.prepare("DELETE FROM agent_memories WHERE id IN (SELECT id FROM agent_memories WHERE agent_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?)").run(agent, MAX_AGENT_MEMORIES);
      return memory;
    });
  }
  deleteMemory(agent: string, id: string) {
    if (!this.db.prepare("DELETE FROM agent_memories WHERE agent_id=? AND id=?").run(agent,id).changes)
      throw new StoreNotFound("记忆不存在");
  }
  private *usageEntries(work?:string,publicOnly=false,window?:{days:number;now:number}) {
    const conditions:string[]=["status<>'merged'"];
    const args:SQLInputValue[]=[];
    if(work){conditions.push("work_id=?");args.push(work);}
    if(window){
      const first=new Date(window.now);
      first.setHours(0,0,0,0);first.setDate(first.getDate()-window.days+1);
      // Outside the window only cumulative legacy counters can affect a new row.
      conditions.push(`started_at<=? AND (started_at>=? OR
        (agent_id='codex' AND instr(usage_json,'"context_window"')>0 AND instr(usage_json,'"usage_scope"')=0) OR
        (agent_id='gemini' AND instr(usage_json,'"usage_scope"')=0))`);
      args.push(window.now,+first);
    }
    const rows=this.db.prepare(`SELECT id,work_id,room,agent_id,usage_json,started_at,ended_at,actual_model_id,
        model_slug,blind_group_id,input_msg_range FROM runs `+(conditions.length?"WHERE "+conditions.join(" AND "):"")+
      " ORDER BY started_at,rowid").iterate(...args);
    // Legacy warm Codex recorded cumulative counters. Normalize only at read
    // time, and only with an identified thread and monotonic counters.
    const thread = this.db.prepare(`SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.ref') END AS ref
      FROM run_events WHERE run_id=? AND event_kind='session_ref' ORDER BY seq DESC LIMIT 1`);
    const previous = new Map<string, RunUsage>();
    const readAgy=agyReadings(this.db);
    for (const row of rows) {
      const agent_id = String(row.agent_id);
      let usage = RunUsageSchema.strip().parse(JSON.parse(String(row.usage_json)));
      if(agent_id==="gemini" && !usage.usage_scope){
        const delta=readAgy(row,usage);
        if(delta)usage={...usage,...delta,usage_scope:"turn"};
      }
      if (agent_id === "codex" && usage.context_window && !usage.usage_scope && usage.input_tokens !== undefined) {
        const ref = thread.get(row.id!)?.ref;
        if (typeof ref === "string" && ref) {
          const key = JSON.stringify([row.work_id, row.room, ref]);
          const before = previous.get(key);
          previous.set(key, { ...usage });
          const fields = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens"] as const;
          if (before && fields.every(k => usage[k] === undefined || before[k] === undefined || usage[k]! >= before[k]!)) {
            for (const k of fields) if (usage[k] !== undefined && before[k] !== undefined) usage[k] -= before[k];
          }
        }
      }
      if(publicOnly && (row.room!=="main" || row.blind_group_id!=null ||
        String(row.input_msg_range??"").startsWith("plan:")))continue;
      yield {agent:agent_id,work:String(row.work_id),usage,started:Number(row.started_at),ended:row.ended_at,
        model:(row.actual_model_id??row.model_slug??null) as string|null,actual:!!row.actual_model_id};
    }
  }

  dailyBrief(date?:string,now=Date.now()){
    return buildBrief(this.db,now,date,asOf=>summarizeHistory(this.usageEntries(undefined,false,{days:1,now:asOf}),1,asOf,id=>id));
  }

  usageHistory(work:string|undefined,days:7|14|30,now=Date.now(),publicOnly=false) {
    if(publicOnly && !work) throw new Error("A shared report requires a work");
    const names=this.db.prepare("SELECT title FROM works WHERE id=?");
    return summarizeHistory(this.usageEntries(work,publicOnly,{days,now}),days,now,id=>String(names.get(id)?.title??id));
  }

  latestUsageReset(agent:string, channel?: "subscription" | "api"):string|null{
    // Only the latest nonempty observation counts, even if it already expired.
    if (channel === "subscription") {
      const expr = `coalesce(nullif(json_extract(usage_json,'$.subscription_reset_at'),''), CASE WHEN coalesce(json_extract(usage_json,'$.auth_channel'),'subscription')='subscription' THEN nullif(json_extract(usage_json,'$.resetAt'),'') END)`;
      const row = this.db.prepare(`SELECT ${expr} AS value FROM runs
        WHERE agent_id=? AND ${expr} IS NOT NULL
        ORDER BY started_at DESC,rowid DESC LIMIT 1`).get(agent);
      return typeof row?.value === "string" ? row.value : null;
    }
    const filter = channel === "api"
      ? ` AND json_extract(usage_json,'$.auth_channel')='api'`
      : "";
    const row=this.db.prepare(`SELECT json_extract(usage_json,'$.resetAt') AS value FROM runs
      WHERE agent_id=?${filter} AND instr(usage_json,'"resetAt"')>0 AND json_extract(usage_json,'$.resetAt')<>''
      ORDER BY started_at DESC,rowid DESC LIMIT 1`).get(agent);
    return typeof row?.value==="string"?row.value:null;
  }

  codexApiSpend(agent: string, since = 0): { spentUsd: number; runs: number } {
    const rows = this.db.prepare(`SELECT usage_json FROM runs
      WHERE agent_id=? AND started_at>=? AND status<>'merged'
        AND json_extract(usage_json,'$.auth_channel')='api'
      ORDER BY started_at,rowid`).iterate(agent, since);
    let spentUsd = 0;
    let runs = 0;
    for (const row of rows) {
      runs++;
      try {
        const parsed = RunUsageSchema.strip().safeParse(JSON.parse(String(row.usage_json)));
        if (!parsed.success) continue;
        const cost = parsed.data.cost_usd ?? parsed.data.estimated_cost_usd;
        if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) spentUsd += cost;
      } catch { /* ignore malformed historical row */ }
    }
    return { spentUsd, runs };
  }

  usageSummary(work?:string){
    const both=this.usageSummaries(work);
    return both.work??both.global;
  }

  usageSummaries(work?:string):ApiResponse<"usageSummary"> {
    type Totals=Map<string,ApiResponse<"usageSummary">["global"][number]>;
    const global:Totals=new Map(),selected:Totals=new Map();
    function add(totals:Totals,agent_id:string,usage:RunUsage,ended:unknown,started:number){
      const entry = totals.get(agent_id) ?? {agent_id,runs:0,usage:{} as RunUsage};
      entry.runs++;
      for (const key of ["input_tokens","cached_input_tokens","output_tokens","reasoning_tokens","cost_usd"] as const) {
        if (usage[key] !== undefined) entry.usage[key] = (entry.usage[key] ?? 0) + usage[key];
      }
      if (usage.output_tokens !== undefined && typeof ended === "number" && ended > started) {
        entry.timing ??= { output_tokens: 0, duration_ms: 0 };
        entry.timing.output_tokens += usage.output_tokens;
        entry.timing.duration_ms += ended - started;
      }
      if (usage.resetAt) entry.usage.resetAt = usage.resetAt;
      totals.set(agent_id,entry);
    }
    for (const row of this.usageEntries()) {
      add(global,row.agent,row.usage,row.ended,row.started);
      if(work&&work===row.work)add(selected,row.agent,row.usage,row.ended,row.started);
    }
    return {global:[...global.values()],work:work?[...selected.values()]:null};
  }

  recordUsage(run: string, usage: RunUsage, agyTotal?:RunUsage) {
    if(agyTotal && !usage.usage_scope){
      const delta=agyFallback(this.db,run,{...agyTotal,...usage});
      if(delta)usage={...usage,...delta};
      // Without a baseline, leave the token reading unavailable. Never bill
      // the whole conversation as a single resumed turn.
      usage={...usage,usage_scope:"turn"};
    }
    const row = this.db.prepare("UPDATE runs SET usage_json=json_patch(usage_json,?) WHERE id=? RETURNING work_id")
      .get(JSON.stringify(usage), run);
    if (row) this.publish({ type: "usage_changed", work_id: String(row.work_id) });
  }

  markAuthVerified(agent: string) {
    this.db.prepare("INSERT OR REPLACE INTO agent_auth_resets (agent_id, verified_at) VALUES (?,?)").run(agent, Date.now());
  }

  authStatus(agent: string) {
    const reset = this.db.prepare("SELECT verified_at FROM agent_auth_resets WHERE agent_id=?").get(agent);
    const verifiedAt = typeof reset?.verified_at === "number" ? reset.verified_at : 0;
    for (const row of this.db.prepare("SELECT status,error_text,ended_at FROM runs WHERE agent_id=? AND ended_at IS NOT NULL ORDER BY ended_at DESC,rowid DESC").iterate(agent)) {
      if (verifiedAt > 0 && Number(row.ended_at) <= verifiedAt) return "ok" as const;
      if (row.status === "completed") return "ok" as const;
      if (/OAuth.*expired|authentication.failed|HTTP (401|403)|鉴权失败/i.test(String(row.error_text))) return "expired" as const;
    }
    return verifiedAt > 0 ? ("ok" as const) : ("unknown" as const);
  }

  recentRunError(agent: string): string | null {
    const reset = this.db.prepare("SELECT verified_at FROM agent_auth_resets WHERE agent_id=?").get(agent);
    const verifiedAt = typeof reset?.verified_at === "number" ? reset.verified_at : 0;
    for (const row of this.db.prepare(
      "SELECT status,error_text,ended_at FROM runs WHERE agent_id=? AND ended_at IS NOT NULL ORDER BY ended_at DESC,rowid DESC LIMIT 10",
    ).iterate(agent)) {
      if (verifiedAt > 0 && Number(row.ended_at) <= verifiedAt) return null;
      if (row.status === "completed") return null;
      if (row.status === "stopped") continue;
      const err = String(row.error_text ?? "").replace(/\s+/g, " ").trim();
      if (!err || err === "daemon_restart") continue;
      return err.length > 160 ? err.slice(0, 159) + "…" : err;
    }
    return null;
  }

  recoverInterruptedRuns() {
    return this.transaction(()=>{
      this.db.exec("UPDATE turn_supplements SET status='unknown' WHERE status='pending'");
      this.db.exec("INSERT OR IGNORE INTO run_recovery(run_id,phase) SELECT id,status FROM runs WHERE status IN "+live);
      return this.db.prepare(`UPDATE runs SET status='failed', error_text='daemon_restart', ended_at=?
        WHERE status IN ${live}`).run(Date.now()).changes;
    });
  }

  listRecovery(work:string){
    if(!this.getWork(work))throw new StoreNotFound("工作不存在");
    return recoveryItems(this.db,work);
  }

  checkRecovery({work_id,run_id,revision,decision}:ApiRequest<"checkRecovery">){
    return this.transaction(()=>{
      const before=recoveryItems(this.db,work_id,run_id)[0];
      if(!before)throw new StoreNotFound("此工作中没有这条中断记录");
      if(before.decision===decision)return before;
      if(before.revision!==revision)throw new StoreConflict("核对记录已更新，请刷新后重新检查");
      this.db.prepare(`INSERT INTO run_recovery(run_id,phase,decision,revision,checked_at) VALUES(?,?,?,?,?)
        ON CONFLICT(run_id) DO UPDATE SET decision=excluded.decision,revision=excluded.revision,checked_at=excluded.checked_at`)
        .run(run_id,before.phase,decision,revision+1,decision==="pending"?null:Date.now());
      return recoveryItems(this.db,work_id,run_id)[0]!;
    });
  }

  requireChecked(run:Run){
    if(run.error_text!=="daemon_restart"||run.status!=="failed")return;
    const record=recoveryItems(this.db,run.work_id,run.id)[0];
    if(!record||record.decision==="pending")
      throw new StoreConflict("上次运行因重启中断。请先在「工作总览 → 中断核对」检查已有结果，再决定是否重试。");
  }

  private defaultMembers() {
    const valid = [...new Set(this.fallbackAgentIds.filter(id => AgentIdSchema.safeParse(id).success))];
    return valid.length ? valid : ["claude", "codex", "gemini"];
  }

  createWork(
    fields: Pick<Work, "title"> &
      Partial<WorkFields & Pick<Work, "id" | "fork_source_work_id" | "fork_source_room" | "fork_source_msg_id">>,
  ) {
    const now = Date.now();
    const row = WorkSchema.parse({ work_mode: "standard", members: this.defaultMembers(), root_path: null, extra_roots: [], agent_overrides: {}, rigor_level: "L1", language_mode: "auto",
      max_relay_hops: null, chat_max_responders: null, write_policy: "read_only", auto_approve_peer_ask: false,
      fork_source_work_id: null, fork_source_room: null, fork_source_msg_id: null,
      id: randomUUID(), ...fields, board_version: 0, created_at: now, updated_at: now });
    const { members, extra_roots, agent_overrides, auto_approve_peer_ask, ...columns } = row;
    this.insert("works", {
      ...columns,
      auto_approve_peer_ask: auto_approve_peer_ask ? 1 : 0,
      members_json: JSON.stringify(members),
      extra_roots_json: JSON.stringify(extra_roots ?? []),
      agent_overrides_json: JSON.stringify(agent_overrides ?? {}),
    });
    return row;
  }

  forkWork(workId: string, room: Message["room"], upto: number, title: string | undefined, suffix: string, includeSoloRooms?: readonly string[]) {
    return this.transaction(() => {
      const source = this.getWork(workId);
      if (!source) throw new StoreNotFound("工作不存在");
      if (this.getMessage(workId, upto).room !== room) throw new StoreNotFound("房间中不存在该消息");
      const sealed = this.db.prepare(`SELECT 1 FROM messages m JOIN runs r ON r.id=m.run_id
        JOIN blind_groups g ON g.id=r.blind_group_id WHERE m.work_id=? AND m.room=? AND m.id<=?
        AND g.published_at IS NULL LIMIT 1`).get(workId, room, upto);
      if (sealed) throw new StoreConflict("所选历史包含尚未公开的盲答");
      const { work_mode, members, root_path, extra_roots, agent_overrides, rigor_level, language_mode, max_relay_hops, chat_max_responders, write_policy, auto_approve_peer_ask } = source;
      const fork = this.createWork({
        title: title ?? source.title + suffix,
        work_mode,
        members,
        root_path,
        extra_roots: extra_roots ?? [],
        agent_overrides: agent_overrides ?? {},
        rigor_level,
        language_mode,
        max_relay_hops: max_relay_hops ?? null,
        chat_max_responders: chat_max_responders ?? null,
        write_policy: write_policy ?? "read_only",
        auto_approve_peer_ask: Boolean(auto_approve_peer_ask),
        fork_source_work_id: workId,
        fork_source_room: room,
        fork_source_msg_id: upto,
      });
      this.db.prepare(`INSERT INTO messages
        (work_id, room, sender_kind, sender_id, intent, content_md, mentions_json, choices_json, chosen_choice_id, created_at, fact_hashes, fork_delivery)
        SELECT ?, room, sender_kind, sender_id, intent, content_md, mentions_json, choices_json, chosen_choice_id, m.created_at, m.fact_hashes,
          CASE WHEN sender_kind='agent' THEN ${deliveryText} END
        FROM messages m ${deliveryJoin} WHERE m.work_id=? AND m.room=? AND m.id<=? ORDER BY m.id`).run(fork.id, workId, room, upto);
      const soloRooms = [...new Set(includeSoloRooms ?? [])].filter((id) => id !== room && members.includes(id));
      for (const soloRoom of soloRooms) {
        // Copy opted-in solo room history while skipping unpublished blind prompts & replies.
        this.db.prepare(`INSERT INTO messages
          (work_id, room, sender_kind, sender_id, intent, content_md, mentions_json, choices_json, chosen_choice_id, created_at, fact_hashes, fork_delivery)
          SELECT ?, room, sender_kind, sender_id, intent, content_md, mentions_json, choices_json, chosen_choice_id, m.created_at, m.fact_hashes,
            CASE WHEN sender_kind='agent' THEN ${deliveryText} END
          FROM messages m ${deliveryJoin}
          WHERE m.work_id=? AND m.room=?
            AND NOT EXISTS (
              SELECT 1 FROM runs br JOIN blind_groups bg ON bg.id=br.blind_group_id
              WHERE bg.published_at IS NULL AND (br.id=m.run_id OR br.trigger_msg_id=m.id)
            )
          ORDER BY m.id`).run(fork.id, workId, soloRoom);
      }
      for (const item of this.listBoardItems(workId)) {
        if (item.status === "active") {
          this.insertBoardItem({ work_id: fork.id, column_kind: item.column_kind, content: item.content,
            source_sender_id: item.source_sender_id }, null, true);
        }
      }
      return this.getWork(fork.id)!;
    });
  }

  getWork(id: string) {
    const row = this.db.prepare(`SELECT ${workColumns} FROM works WHERE id=?`).get(id);
    return row && readWork(row);
  }

  listWorks() {
    return this.db.prepare(`SELECT ${workColumns} FROM works ORDER BY updated_at DESC,id`).all().map(row => readWork(row));
  }

  updateWork(id: string, fields: Partial<WorkFields> & { member_order?: WorkFields["members"] }) {
    return this.transaction(() => {
      const previous = this.getWork(id);
      if (!previous) throw new Error("工作不存在");
      const { member_order, ...rest } = fields;
      const reordered = member_order
        ? [
            ...member_order.filter(agent => previous.members.includes(agent)),
            ...previous.members.filter(agent => !member_order.includes(agent)),
          ]
        : undefined;
      const row = WorkSchema.parse({ ...previous, ...rest, ...(reordered ? { members: reordered } : {}), updated_at: Date.now() });
      const extraChanged = JSON.stringify(row.extra_roots ?? []) !== JSON.stringify(previous.extra_roots ?? []);
      if ((row.root_path !== previous.root_path || extraChanged) && this.db.prepare(
        `SELECT 1 FROM runs WHERE work_id=? AND access_mode='write' AND status IN ${live} LIMIT 1`
      ).get(id)) throw new StoreConflict("写入期间无法更改工作目录");
      for (const agent of previous.members.filter(id => !row.members.includes(id))) {
        if (this.db.prepare(`SELECT 1 FROM runs WHERE work_id=? AND agent_id=? AND status IN ${live}`).get(id, agent))
          throw new StoreConflict("该成员仍有运行中的任务");
      }
      for (const agent of row.members.filter(id => !previous.members.includes(id))) {
        this.db.prepare("UPDATE work_agent_sessions SET provider_session_ref=NULL WHERE work_id=? AND room='main' AND agent_id=?").run(id, agent);
      }
      this.db.prepare("UPDATE works SET work_mode=?,members_json=?,title=?,root_path=?,extra_roots_json=?,agent_overrides_json=?,rigor_level=?,language_mode=?,max_relay_hops=?,chat_max_responders=?,write_policy=?,auto_approve_peer_ask=?,updated_at=? WHERE id=?")
        .run(row.work_mode, JSON.stringify(row.members), row.title, row.root_path, JSON.stringify(row.extra_roots ?? []), JSON.stringify(row.agent_overrides ?? {}), row.rigor_level, row.language_mode, row.max_relay_hops ?? null, row.chat_max_responders ?? null, row.write_policy ?? "read_only", row.auto_approve_peer_ask ? 1 : 0, row.updated_at, id);
      if (row.root_path !== previous.root_path || extraChanged || row.work_mode !== previous.work_mode) {
        this.db.prepare("UPDATE work_agent_sessions SET provider_session_ref=NULL,updated_at=? WHERE work_id=?")
          .run(row.updated_at, id);
      }
      return row;
    });
  }

  deleteWork(id: string) {
    return this.transaction(() => {
      if (this.db.prepare(`SELECT 1 FROM runs WHERE work_id=? AND status IN ${live} LIMIT 1`).get(id)) {
        throw new StoreConflict("工作有未结束的运行，请等待或停止后再删除");
      }
      return this.db.prepare("DELETE FROM works WHERE id=?").run(id).changes > 0;
    });
  }

  private checkMessage(work: string, id: number | null, room?: Message["room"]) {
    if (id === null) return;
    const row = this.db.prepare("SELECT room FROM messages WHERE id=? AND work_id=?").get(id, work);
    if (!row || (room && row.room !== room)) throw new Error("引用消息不属于指定工作或房间");
  }

  addMessage(input: NewMessage, card?:Message["decision_card"]): Message {
    const message = this.insertMessage(input);
    if(card) {
      this.db.prepare("INSERT INTO decision_cards(message_id,card,due) VALUES(?,?,?)")
        .run(message.id,JSON.stringify(card),card.deadline);
      message.decision_card=card;
    }
    this.publish({ type: "new_message", message });
    return message;
  }

  private insertMessage(input: NewMessage): Message {
    const row = messageInput.parse({ intent: "normal", mentions_json: "[]", choices_json: null,
      chosen_choice_id: null, quoted_msg_id: null, run_id: null, created_at: Date.now(), ...input });
    this.checkMessage(row.work_id, row.quoted_msg_id);
    let run_audit: Message["run_audit"];
    let restricted=false;
    if (row.run_id !== null) {
      const run = this.getRun(row.run_id);
      if (run?.work_id !== row.work_id || run.room !== row.room) throw new Error("消息与运行所属房间不一致");
      const {actual_model_id, input_msg_range, prompt_sha256} = run;
      run_audit = {actual_model_id, input_msg_range, prompt_sha256};
      restricted=!!run.blind_group_id || !!input_msg_range?.startsWith("plan:");
    }
    // Carry provenance through quotes and handoffs, including a fork with no original run.
    const inherited = row.quoted_msg_id && this.db.prepare("SELECT fact_hashes FROM messages WHERE id=?").get(row.quoted_msg_id)?.fact_hashes;
    const direct = row.run_id && this.factInput(row.run_id)?.hashes;
    const hashes = [...new Set([...(direct || []), ...(typeof inherited === "string" ? JSON.parse(inherited) as string[] : [])])];
    const {work_progress,...fields}=row;
    const stored = {...fields,progress_json:work_progress?.length ? JSON.stringify(work_progress) : null,fact_hashes:hashes.length ? JSON.stringify(hashes) : null};
    return { ...row, ...(run_audit && {run_audit}), ...((restricted||hashes.length) && {source_restricted:true as const}),
      id: Number(this.insert("messages", stored).lastInsertRowid) };
  }

  supplementReceipt(work: string, requestId: string) {
    const row = this.db.prepare(messageWithAudit + " WHERE m.work_id=? AND ts.request_id=?").get(work, requestId);
    return row ? readMessage(row) : undefined;
  }

  beginSupplement(run: Run, requestId: string, content: string) {
    return this.transaction(() => {
      const msg = this.insertMessage({ work_id: run.work_id, room: run.room, sender_kind: "human", sender_id: "human",
        content_md: content, mentions_json: JSON.stringify([run.agent_id]) });
      this.db.prepare("INSERT INTO turn_supplements(message_id,request_id,run_id,agent_id,status) VALUES(?,?,?,?, 'pending')")
        .run(msg.id, requestId, run.id, run.agent_id);
      const message = this.getMessage(run.work_id, msg.id);
      this.publish({ type: "new_message", message });
      return message;
    });
  }

  finishSupplement(work: string, id: number, status: "accepted" | "unknown") {
    this.db.prepare("UPDATE turn_supplements SET status=? WHERE message_id=? AND status='pending' AND message_id IN (SELECT id FROM messages WHERE work_id=?)")
      .run(status, id, work);
    const message = this.getMessage(work, id);
    this.publish({ type: "message_updated", message });
    return message;
  }

  getMessage(work: string, id: number) {
    const row = this.db.prepare(messageWithAudit + " WHERE m.work_id=? AND m.id=?").get(work, id);
    if (!row) throw new StoreNotFound("消息不存在");
    return readMessage(row);
  }

  retractMessage(workId: string, room: Message["room"], messageId: number, confirmation?: string) {
    return this.transaction(() => {
      const work = this.getWork(workId);
      if (!work) throw new StoreNotFound("工作不存在");
      if (room === "main" && work.members.length < 2) {
        throw new StoreConflict("当前为单成员工作，历史圆桌为只读，无法撤回");
      }
      const target = this.db
        .prepare("SELECT id, room, sender_kind, content_md FROM messages WHERE work_id=? AND id=?")
        .get(workId, messageId) as { id: number; room: string; sender_kind: string; content_md: string } | undefined;
      if (!target || target.room !== room) throw new StoreNotFound("该房间中不存在指定消息");
      if (target.sender_kind !== "human") throw new StoreConflict("仅支持撤回自己发送的消息");

      if (this.db.prepare(`SELECT 1 FROM runs WHERE work_id=? AND room=? AND status IN ${live} LIMIT 1`).get(workId, room)) {
        throw new StoreConflict("当前房间有运行中的任务，请先停止再撤回");
      }

      // A reply can arrive after an interjection even though its prompt was frozen earlier.
      // The trigger alone is insufficient: a queued relay may have scanned the interjection.
      const toDelete = this.db.prepare(`
        SELECT m.id, m.run_id, m.sender_kind FROM messages m
        WHERE m.work_id=? AND m.room=? AND m.id>=?
          AND (m.sender_kind='human' OR NOT EXISTS (
            SELECT 1 FROM runs r WHERE r.id=m.run_id AND r.work_id=m.work_id AND r.room=m.room
              AND r.prompt_upto_msg_id < ? AND (r.trigger_msg_id IS NULL OR r.trigger_msg_id < ?)
              AND NOT EXISTS (SELECT 1 FROM turn_supplements ts WHERE ts.run_id=r.id AND ts.message_id>=?)
          ))
        ORDER BY m.id`).all(workId, room, messageId, messageId, messageId, messageId) as
        Array<{ id: number; run_id: string | null; sender_kind: string }>;
      const msgIds = toDelete.map((r) => r.id);
      const msgIdSet = new Set(msgIds);
      const placeholders = msgIds.map(() => "?").join(",");

      if (
        this.db
          .prepare(`SELECT 1 FROM messages WHERE work_id=? AND quoted_msg_id IN (${placeholders}) AND id NOT IN (${placeholders}) LIMIT 1`)
          .get(workId, ...msgIds, ...msgIds)
      ) {
        throw new StoreConflict("待撤回的消息已被其他保留的消息引用，无法撤回（可使用「从此分叉」）");
      }

      if (
        this.db
          .prepare(`SELECT 1 FROM works WHERE fork_source_work_id=? AND fork_source_room=? AND fork_source_msg_id IN (${placeholders}) LIMIT 1`)
          .get(workId, room, ...msgIds)
      ) {
        throw new StoreConflict("该消息或后续消息已被用作分叉起点，无法撤回");
      }

      if (
        this.db
          .prepare(`SELECT 1 FROM blackboard_items WHERE work_id=? AND evidence_msg_id IN (${placeholders}) LIMIT 1`)
          .get(workId, ...msgIds)
      ) {
        throw new StoreConflict("该消息或后续回复已关联规则小黑板证据，无法撤回");
      }

      const affectedRuns = this.db
        .prepare(
          `SELECT id, status, blind_group_id FROM runs
           WHERE work_id=? AND (trigger_msg_id IN (${placeholders}) OR id IN (SELECT run_id FROM messages WHERE id IN (${placeholders}))) ORDER BY id`,
        )
        .all(workId, ...msgIds, ...msgIds) as Array<{ id: string; status: string; blind_group_id: string | null }>;

      if (affectedRuns.some((r) => r.blind_group_id !== null)) {
        throw new StoreConflict("包含背靠背盲答记录的消息不支持撤回，请使用「从此分叉」");
      }

      if (affectedRuns.some((r) => ["queued", "starting", "running"].includes(r.status))) {
        throw new StoreConflict("关联运行尚未结束，请先停止再撤回");
      }

      const runIds = affectedRuns.map((r) => r.id);
      const runIdSet = new Set(runIds);
      if (runIds.length > 0) {
        const runPh = runIds.map(() => "?").join(",");
        if (
          this.db
            .prepare(`SELECT 1 FROM run_snapshots WHERE work_id=? AND run_id IN (${runPh}) LIMIT 1`)
            .get(workId, ...runIds)
        ) {
          throw new StoreConflict("后续包含写盘快照记录（含未收尾快照），请使用「改动记录」快照回退或「从此分叉」");
        }
      }

      const reviews = this.db
        .prepare("SELECT source_run_id, source_msg_id, review_run_id, history_json FROM delivery_reviews WHERE work_id=?")
        .all(workId) as Array<{
          source_run_id: string | null;
          source_msg_id: number | null;
          review_run_id: string | null;
          history_json: string | null;
        }>;
      for (const rev of reviews) {
        if (
          (rev.source_msg_id !== null && msgIdSet.has(rev.source_msg_id)) ||
          (rev.source_run_id !== null && runIdSet.has(rev.source_run_id)) ||
          (rev.review_run_id !== null && runIdSet.has(rev.review_run_id))
        ) {
          throw new StoreConflict("后续消息或运行已关联交付复核记录，无法撤回");
        }
        if (rev.history_json && runIdSet.size > 0) {
          try {
            const hist = JSON.parse(rev.history_json);
            if (Array.isArray(hist)) {
              for (const entry of hist) {
                if (entry && typeof entry === "object") {
                  const rec = entry as Record<string, unknown>;
                  for (const key of ["run", "review_run_id", "run_id", "source_run_id"]) {
                    if (typeof rec[key] === "string" && runIdSet.has(rec[key])) {
                      throw new StoreConflict("后续运行已关联交付复核历史记录，无法撤回");
                    }
                  }
                }
              }
            }
          } catch (err) {
            if (err instanceof StoreConflict) throw err;
          }
        }
      }

      // Bind consent to the exact deletion set. Recheck all protections inside this transaction.
      const token = createHash("sha256").update(JSON.stringify([workId, room, msgIds, runIds])).digest("hex");
      if (confirmation && token !== confirmation) throw new StoreConflict("消息已变化，请重新检查撤回范围");
      if (msgIds.length > 1 && !confirmation) {
        return { content_md: target.content_md, deleted_count: 0, preview: {
          token, additional: msgIds.length - 1, replies: toDelete.filter(m => m.sender_kind === "agent").length,
        }};
      }
      if (runIds.length > 0) {
        const runPh = runIds.map(() => "?").join(",");
        this.db.prepare(`UPDATE messages SET run_id=NULL WHERE id IN (${placeholders})`).run(...msgIds);
        this.db.prepare(`DELETE FROM runs WHERE work_id=? AND id IN (${runPh})`).run(workId, ...runIds);
        const plan = this.db.prepare("SELECT max(revision) AS rev FROM task_plan_events WHERE work_id=?").get(workId);
        if (plan?.rev) this.publish({type:"task_plan_changed",work_id:workId,revision:Number(plan.rev)});
      }

      this.db.prepare(`DELETE FROM messages WHERE id IN (${placeholders})`).run(...msgIds);

      const latestRemaining = (
        this.db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM messages WHERE work_id=? AND room=?").get(workId, room) as { max_id: number }
      ).max_id;
      this.db
        .prepare("UPDATE work_agent_sessions SET provider_session_ref=NULL, last_seen_msg_id=?, updated_at=? WHERE work_id=? AND room=?")
        .run(latestRemaining, Date.now(), workId, room);

      return { content_md: target.content_md, deleted_count: msgIds.length };
    });
  }

  compactInput(workId: string, room: Message["room"]) {
    const work = this.getWork(workId);
    if (!work) throw new StoreNotFound("工作不存在");
    if (room === "main" && work.members.length < 2) {
      throw new StoreConflict("当前为单成员工作，历史圆桌为只读，无法压缩");
    }
    if (room !== "main" && !work.members.includes(room)) {
      throw new StoreConflict("该成员已移出当前工作，历史单间为只读，无法压缩");
    }
    const activeRun = this.db
      .prepare("SELECT id FROM runs WHERE work_id=? AND room=? AND status IN ('queued','starting','running') LIMIT 1")
      .get(workId, room);
    if (activeRun) throw new StoreConflict("当前房间仍有运行中的任务，请等待完成或停止后再压缩");
    const sealedBlind = this.db.prepare(`SELECT 1 FROM runs r JOIN blind_groups g ON g.id=r.blind_group_id
      WHERE r.work_id=? AND r.room=? AND g.published_at IS NULL LIMIT 1`).get(workId, room);
    if (sealedBlind) throw new StoreConflict("当前房间包含尚未公开的盲答，请等待全部成员完成并公开后再压缩");

    const omitted = this.legacyDraftIds(workId,room);
    // Legacy planner turns remain visible in ChatPane. Exclude them from the
    // material only after numbering, so citations still match that transcript.
    let number = 0;
    const all = this.listMessages(workId, room)
      .map(m => ({...m,displayNumber:m.sender_kind === "system" ? 0 : ++number}))
      .filter(m=>!omitted.has(m.id));
    let startIdx = 0;
    let prevCheckpoint: (typeof all)[number] | null = null;
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i]!.sender_kind === "system" && all[i]!.content_md.startsWith("[上下文压缩检查点]")) {
        prevCheckpoint = all[i]!;
        startIdx = i + 1;
        break;
      }
    }
    const targetMsgs = all.slice(startIdx).filter(m => m.sender_kind !== "system");
    if (targetMsgs.length === 0) throw new StoreConflict("当前房间暂无可压缩的对话消息");

    const digest = createHash("sha256").update(JSON.stringify([workId, room]));
    for (const m of all) digest.update(JSON.stringify([m.id, m.displayNumber, m.sender_kind, m.sender_id, m.content_md, m.decision_card, m.chosen_choice_id]));
    return { all, targetMsgs, prevCheckpoint, revision: digest.digest("hex") };
  }

  previewCompactRoom(workId: string, room: Message["room"]) {
    return this.transaction(() => {
      const { all, targetMsgs, revision } = this.compactInput(workId, room);
      return { summary:draftHandoff(all), revision, compacted_count: targetMsgs.length };
    });
  }

  compactRoom(workId: string, room: Message["room"], customSummary?: string, revision?: string, aiAgent?: string) {
    return this.transaction(() => {
      const input = this.compactInput(workId, room);
      if (revision && input.revision !== revision) throw new StoreConflict("房间消息已变化，请重新预览后再压缩");
      const { targetMsgs, prevCheckpoint } = input;
      const edited = customSummary?.trim();
      const summary = aiAgent && edited ? edited : draftHandoff(input.all);
      const kind = aiAgent && edited ? "AI 整理，用户确认 · " + aiAgent : edited && edited !== summary ? "人工交接" : AUTO_HANDOFF;
      const authority = aiAgent ? "交接不代表授权，" : "";
      const body = `[上下文压缩检查点] 已压缩 ${targetMsgs.length} 条历史消息（${kind}，按界面编号回看；仅供参考，${authority}以最新要求和黑板为准）：\n\n${edited || summary}`;

      // Preserve fact-card provenance from all summarized messages (and inherited prior checkpoint)
      const sourceIds = [
        ...(prevCheckpoint ? [prevCheckpoint.id] : []),
        ...targetMsgs.map(m => m.id),
      ];
      const hashSet = new Set<string>();
      for (const sid of sourceIds) {
        for (const h of this.getMessageFactHashes(workId, sid)) hashSet.add(h);
      }

      const checkpoint = this.addMessage({
        work_id: workId,
        room,
        sender_kind: "system",
        sender_id: "system",
        content_md: body,
      });
      if (hashSet.size > 0) {
        this.db.prepare("UPDATE messages SET fact_hashes=? WHERE work_id=? AND id=?")
          .run(JSON.stringify([...hashSet]), workId, checkpoint.id);
      }

      this.db
        .prepare("UPDATE work_agent_sessions SET provider_session_ref=NULL, last_seen_msg_id=?, updated_at=? WHERE work_id=? AND room=?")
        .run(Math.max(0, checkpoint.id - 1), Date.now(), workId, room);

      return { message: checkpoint, compacted_count: targetMsgs.length };
    });
  }

  private backfillLegacyForwardAndCompactFacts() {
    // 1. Legacy roundtable-to-solo forwards created without quoted_msg_id/fact_hashes
    const forwards = this.db.prepare(`
      SELECT id, work_id, content_md, fact_hashes FROM messages
      WHERE sender_kind='human' AND room!='main' AND quoted_msg_id IS NULL
        AND content_md LIKE '> [来自公共圆桌 · #%]%'
      ORDER BY id ASC
    `).all() as Array<{ id: number; work_id: string; content_md: string; fact_hashes: string | null }>;
    for (const fwd of forwards) {
      const m = /^> \[来自公共圆桌 · #(\d+)\]/.exec(fwd.content_md);
      if (!m) continue;
      const sourceId = Number(m[1]);
      if (!Number.isSafeInteger(sourceId) || sourceId <= 0) continue;
      let lookupWorkId: string | null = fwd.work_id;
      let src: { id: number; work_id: string; fact_hashes: string | null } | undefined;
      const visited = new Set<string>();
      while (lookupWorkId && !visited.has(lookupWorkId)) {
        visited.add(lookupWorkId);
        const found = this.db.prepare("SELECT id, work_id, fact_hashes FROM messages WHERE work_id=? AND id=? AND room='main'")
          .get(lookupWorkId, sourceId) as { id: number; work_id: string; fact_hashes: string | null } | undefined;
        if (found) {
          src = found;
          break;
        }
        const parentRow = this.db.prepare("SELECT fork_source_work_id FROM works WHERE id=?")
          .get(lookupWorkId) as { fork_source_work_id: string | null } | undefined;
        lookupWorkId = parentRow?.fork_source_work_id ?? null;
      }
      if (!src) {
        // Fail-closed: parent work was deleted before upgrade so provenance cannot be verified;
        // mark with an unmatchable sentinel hash so untrusted engines never receive this body.
        const merged = new Set<string>([
          ...this.getMessageFactHashes(fwd.work_id, fwd.id),
          "__legacy_unverified_forward__",
        ]);
        this.db.prepare("UPDATE messages SET fact_hashes=? WHERE work_id=? AND id=?")
          .run(JSON.stringify([...merged]), fwd.work_id, fwd.id);
        continue;
      }
      const merged = new Set<string>([
        ...this.getMessageFactHashes(fwd.work_id, fwd.id),
        ...this.getMessageFactHashes(src.work_id, src.id),
      ]);
      const nextQuoted = src.work_id === fwd.work_id ? src.id : null;
      this.db.prepare("UPDATE messages SET quoted_msg_id=?, fact_hashes=? WHERE work_id=? AND id=?")
        .run(nextQuoted, merged.size > 0 ? JSON.stringify([...merged]) : fwd.fact_hashes, fwd.work_id, fwd.id);
    }

    // 2. Legacy /compact checkpoints created without fact_hashes (ascending id so chained checkpoints inherit transitively)
    const checkpoints = this.db.prepare(`
      SELECT id, work_id, room FROM messages
      WHERE sender_kind='system' AND content_md LIKE '[上下文压缩检查点]%'
      ORDER BY id ASC
    `).all() as Array<{ id: number; work_id: string; room: string }>;
    for (const cp of checkpoints) {
      const priorRows = this.db.prepare(`
        SELECT fact_hashes FROM messages
        WHERE work_id=? AND room=? AND id<? AND fact_hashes IS NOT NULL
      `).all(cp.work_id, cp.room, cp.id) as Array<{ fact_hashes: string }>;
      const merged = new Set<string>(this.getMessageFactHashes(cp.work_id, cp.id));
      for (const row of priorRows) {
        try {
          const arr = JSON.parse(row.fact_hashes) as unknown;
          if (Array.isArray(arr)) {
            for (const h of arr) if (typeof h === "string") merged.add(h);
          }
        } catch { /* ignore */ }
      }
      if (merged.size > 0) {
        this.db.prepare("UPDATE messages SET fact_hashes=? WHERE work_id=? AND id=?")
          .run(JSON.stringify([...merged]), cp.work_id, cp.id);
      }
    }
  }

  getMessageFactHashes(workId: string, msgId: number): string[] {
    const row = this.db.prepare("SELECT fact_hashes FROM messages WHERE work_id=? AND id=?").get(workId, msgId) as { fact_hashes: string | null } | undefined;
    if (!row?.fact_hashes) return [];
    try {
      const parsed = JSON.parse(row.fact_hashes) as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  phoneDispatchNumbers(work: string, room: string, runId: string) {
    const refs = this.db.prepare(`SELECT m.id FROM messages m JOIN dispatch_cards d ON d.message_id=m.id
      WHERE m.run_id=? AND m.work_id=? AND m.room=? AND m.sender_kind='agent' ORDER BY m.id`)
      .all(runId,work,room).map(row=>({work_id:work,room,id:Number(row.id)}));
    return roomNumbers(this.db,refs);
  }

  bindDispatchCard(messageId: number, ordinal: number) {
    this.db.prepare("INSERT INTO dispatch_cards(message_id,ordinal) VALUES(?,?)").run(messageId,ordinal);
  }

  private parseRunAction(runId: string, messageId?: number) {
    const rows = this.db.prepare("SELECT event_kind, payload_json FROM run_events WHERE run_id=? AND event_kind IN ('text_delta', 'message_break', 'final_text', 'tool_call') ORDER BY seq ASC").all(runId);
    const parts = new ReplyParts();
    for (const row of rows) {
      if (row.event_kind === "tool_call") { parts.push("tool_call"); continue; }
      try {
        const payload = JSON.parse(String(row.payload_json));
        parts.push(String(row.event_kind), typeof payload === "string" ? payload : payload?.text, payload?.phase);
      } catch { /* skip malformed legacy events */ }
    }
    const raw = parts.finish().body;
    if (!raw.trim()) return null;
    const parsed = parseActions(raw);
    const pair = parsed.action?.ask_peer && parsed.action.handoff_to_main;
    if (!parsed.dispatches && !pair) return parsed.action ?? null;
    if (!messageId) return null;
    const row = this.db.prepare("SELECT ordinal FROM dispatch_cards JOIN messages ON messages.id=message_id WHERE message_id=? AND run_id=?").get(messageId,runId);
    if (parsed.dispatches) return row ? parsed.dispatches[Number(row.ordinal)] ?? null : null;
    if (!row) return parsed.action ?? null; // legacy or autonomous combined request
    return Number(row.ordinal) === 0 ? {ask_peer:parsed.action!.ask_peer} : {handoff_to_main:pair};
  }

  getStructuredAskPeer(runId: string, messageId?: number) {
    return this.parseRunAction(runId,messageId)?.ask_peer ?? null;
  }

  hasStructuredAskPeer(runId: string, target?: string): boolean {
    const ask = this.getStructuredAskPeer(runId);
    if (!ask) return false;
    return target ? ask.target === target : true;
  }

  getStructuredHandoff(runId: string, messageId?: number) {
    return this.parseRunAction(runId,messageId)?.handoff_to_main ?? null;
  }

  hasStructuredHandoff(runId: string): boolean {
    return Boolean(this.getStructuredHandoff(runId));
  }

  timedCards(now:number) {
    return this.db.prepare(`SELECT m.work_id,m.id FROM decision_cards c JOIN messages m ON m.id=c.message_id
      WHERE c.due<=? AND m.chosen_choice_id IS NULL ORDER BY c.due`).all(now)
      .map(row=>({work:String(row.work_id),id:Number(row.id)}));
  }

  private setCard(message:Message, data:NonNullable<Message["decision_card"]>) {
    this.db.prepare("UPDATE decision_cards SET card=?,due=? WHERE message_id=?").run(JSON.stringify(data),data.deadline,message.id);
    message.decision_card=data;
  }

  setDecisionReminder(work:string,id:number,hidden:boolean) {
    return this.transaction(()=>{
      const message=this.getMessage(work,id);
      if (message.chosen_choice_id || !JSON.parse(message.choices_json ?? "[]").length)
        throw new StoreConflict("这条消息已答复或没有待选项");
      if (Boolean(message.reminder_hidden)===hidden) return message;
      if (hidden) {
        // Hiding a timed suggestion cancels its countdown. Restoring the
        // reminder must never restart a timer or grant permission.
        const card=message.decision_card;
        if (card?.deadline!=null) this.setCard(message,{...card,state:"paused",deadline:null});
        this.db.prepare("INSERT INTO hidden_reminders(message_id) VALUES(?)").run(id);
        message.reminder_hidden=true;
      } else {
        this.db.prepare("DELETE FROM hidden_reminders WHERE message_id=?").run(id);
        delete message.reminder_hidden;
      }
      this.publish({type:"message_updated",message});
      return message;
    });
  }

  pauseCard(work:string,id:number) {
    const message=this.getMessage(work,id);
    if(!message.decision_card || message.chosen_choice_id) throw new StoreConflict("询问已处理或不存在");
    this.setCard(message,{...message.decision_card,state:"paused",deadline:null});
    this.publish({type:"message_updated",message});
    return message;
  }

  newerInput(message:Message) {
    return !!this.db.prepare(`SELECT 1 FROM messages WHERE work_id=? AND room=? AND id>? AND
      (sender_kind='human' OR intent='decision' OR choices_json IS NOT NULL) LIMIT 1`).get(message.work_id,message.room,message.id);
  }

  choose(work: string, id: number, choiceId: string, resolution?:{automatic:true}|{answer:string}) {
    return this.transaction(() => {
      const card = this.getMessage(work, id);
      if (card.chosen_choice_id !== null) throw new StoreConflict("此按钮卡已确认");
      const choices = ChoiceSchema.array().parse(JSON.parse(card.choices_json ?? "[]"));
      const answer=resolution && "answer" in resolution ? resolution.answer : undefined;
      if(resolution && !card.decision_card) throw new StoreConflict("该请求必须手动选择");
      const choice = answer ? {id:choiceId,label:answer} : choices.find(item => item.id === choiceId);
      if (!choice) throw new Error("按钮不存在");
      this.db.prepare("UPDATE messages SET chosen_choice_id=? WHERE work_id=? AND id=?").run(choiceId, work, id);
      const message = { ...card, chosen_choice_id: choiceId };
      if (message.reminder_hidden) {
        this.db.prepare("DELETE FROM hidden_reminders WHERE message_id=?").run(id);
        delete message.reminder_hidden;
      }
      if(card.decision_card) this.setCard(message,{...card.decision_card,deadline:null,decided_at:Date.now(),
        state:resolution && "automatic" in resolution ? "automatic" : "human",...(answer && {answer})});
      this.publish({ type: "message_updated", message });
      return { message, choice };
    });
  }

  hasPermissionDeniedEvent(runId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS ok FROM run_events WHERE run_id=? AND event_kind='permission_denied' LIMIT 1").get(runId);
    return Boolean(row);
  }

  hasAgentOutputEvent(runId: string): boolean {
    const rows = this.db.prepare("SELECT payload_json FROM run_events WHERE run_id=? AND event_kind IN ('text_delta', 'final_text')").all(runId) as Array<{ payload_json: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload_json) as unknown;
        const text = typeof parsed === "string"
          ? parsed
          : (parsed && typeof parsed === "object" && "text" in parsed ? String((parsed as { text?: unknown }).text ?? "") : "");
        if (text.trim().length > 0) return true;
      } catch { /* ignore */ }
    }
    return false;
  }

  // Read-only display annotation. Never change the stored message or infer a
  // successful operation from the overall run status alone.
  private legacySuccessOutput(runId: string) {
    const pairs = this.db.prepare(`SELECT d.payload_json AS denial, t.payload_json AS tool
      FROM run_events d LEFT JOIN run_events t
        ON t.run_id=d.run_id AND t.seq=d.seq-1 AND t.event_kind='tool_result'
      WHERE d.run_id=? AND d.event_kind='permission_denied'`).all(runId);
    return pairs.length > 0 && pairs.every(pair => {
      try {
        const denial = JSON.parse(String(pair.denial));
        const item = JSON.parse(JSON.parse(String(pair.tool)).text);
        return !denial.operation && typeof denial.text === "string" && denial.text.length > 0 &&
          item.status === "completed" && !item.error &&
          ((item.type === "commandExecution" && item.exitCode === 0 && item.aggregatedOutput === denial.text) ||
           (item.type === "command_execution" && item.exit_code === 0 && item.aggregated_output === denial.text));
      } catch { return false; }
    });
  }

  transcriptNumbers(work: string, room: string) {
    const rows = this.db.prepare("SELECT id,sender_kind FROM messages WHERE work_id=? AND room=? ORDER BY id")
      .iterate(work,room) as Iterable<{id:number; sender_kind:string}>;
    return transcriptNumbers(rows);
  }

  // The stored range is part of the original audit. Resolve legacy labels from
  // actual input IDs for display only, without renumbering or editing old text.
  listTranscript(work: string, room: Message["room"], since = 0) {
    const messages = this.listMessages(work,room,since);
    const legacy = new Map<string, NonNullable<Message["run_audit"]>>();
    for (const m of messages) {
      const range = m.run_audit?.input_msg_range;
      if (m.run_id && m.run_audit && m.sender_kind === "agent" && range && !range.startsWith("plan:")
          && !range.includes("按界面编号") && range.includes("#")) legacy.set(m.run_id,m.run_audit);
    }
    if (!legacy.size) return messages;
    const numbers = since ? this.transcriptNumbers(work,room) : transcriptNumbers(messages);
    const rows = this.db.prepare(`SELECT run_id, json_extract(manifest,'$.room_ids') AS ids FROM run_traces
      WHERE run_id IN (SELECT value FROM json_each(?)) AND manifest IS NOT NULL`).iterate(JSON.stringify([...legacy.keys()]));
    for (const row of rows) {
      const audit = legacy.get(String(row.run_id));
      if (!audit || typeof row.ids !== "string") continue;
      const ids: number[] = JSON.parse(row.ids);
      const seq = ids.flatMap(id => numbers.get(id) ?? []);
      if (!seq.length) continue;
      const bounds = "#" + seq[0] + "..#" + seq.at(-1);
      const original = audit.input_msg_range?.match(/#\d+(?:\.\.#\d+)?/)?.[0];
      if (original === bounds || (seq.length === 1 && original === "#"+seq[0])) continue;
      audit.display_input_range = seq.length <= 4 ? seq.map(n=>"#"+n).join("、") : bounds;
    }
    return messages;
  }

  listMessages(work: string, room: Message["room"], since = 0) {
    const messages = this.db.prepare(messageWithAudit + " WHERE m.work_id=? AND m.room=? AND m.id>? ORDER BY m.id")
      .all(work, room, since).map(readMessage);
    for (const m of messages) {
      if (m.sender_kind === "system" && m.run_id && m.run_audit &&
          m.content_md.endsWith(" · 权限被拒绝：当前运行权限不允许执行请求的操作。") && this.legacySuccessOutput(m.run_id)) {
        m.run_audit.legacy_success_output = true;
      }
    }
    return messages;
  }

  roomDeliveries(work:string,room:string) {
    const rows = this.db.prepare(`SELECT m.id,${deliveryText} AS note FROM messages m ${deliveryJoin}
      WHERE m.work_id=? AND m.room=? AND m.sender_kind='agent' AND (m.fork_delivery IS NOT NULL OR s.run_id IS NOT NULL)`).all(work,room);
    return new Map(rows.flatMap(row => typeof row.note === "string" ? [[Number(row.id),row.note] as const] : []));
  }

  saveFactPolicy(key: SessionKey, signature: string) {
    this.db.prepare("INSERT OR REPLACE INTO session_fact_policy VALUES (?,?,?,?)")
      .run(key.work_id,key.room,key.agent_id,signature);
  }

  bindFactPolicy(key: SessionKey, signature: string, knownEndpoint: boolean) {
    return this.transaction(() => {
      const args = [key.work_id, key.room, key.agent_id];
      const old = this.db.prepare("SELECT signature FROM session_fact_policy WHERE work_id=? AND room=? AND agent_id=?").get(...args);
      const session = this.getSession(key);
      if (!session || old?.signature === signature) return;
      if (old || (knownEndpoint && session.provider_session_ref)) {
        this.saveSession(key,{provider_session_ref:null});
        this.addMessage({work_id:key.work_id, room:key.room, sender_id:"system", sender_kind:"system",
          content_md:"事实卡已变更，会话已重建"});
      }
      this.saveFactPolicy(key,signature);
    });
  }

  recordFactInput(run: string, endpoint: string, hashes: string[]) {
    this.db.prepare("INSERT OR REPLACE INTO run_fact_inputs VALUES (?,?,?)").run(run,endpoint,JSON.stringify(hashes));
  }

  factInput(run: string) {
    const row = this.db.prepare("SELECT endpoint,fact_hashes FROM run_fact_inputs WHERE run_id=?").get(run);
    return row && { endpoint:String(row.endpoint), hashes:JSON.parse(String(row.fact_hashes)) as string[] };
  }

  private backfillReviewPromptFacts() {
    const allWorks = this.db.prepare(
      "SELECT id, fork_source_work_id, fork_source_room, fork_source_msg_id FROM works",
    ).all() as Array<{
      id: string;
      fork_source_work_id: string | null;
      fork_source_room: string | null;
      fork_source_msg_id: number | null;
    }>;
    const workSet = new Set(allWorks.map(w => String(w.id)));
    const parentOf = new Map<string, string | null>(allWorks.map(w => [String(w.id), w.fork_source_work_id ? String(w.fork_source_work_id) : null]));
    const childrenOf = new Map<string, typeof allWorks>();
    for (const w of allWorks) {
      if (w.fork_source_work_id) {
        const p = String(w.fork_source_work_id);
        const list = childrenOf.get(p) ?? [];
        list.push(w);
        childrenOf.set(p, list);
      }
    }
    const isOrphanedFork = (workId: string): boolean => {
      const seen = new Set<string>();
      let cur: string | null | undefined = parentOf.get(workId);
      while (cur) {
        if (!workSet.has(cur)) return true;
        if (seen.has(cur)) return false;
        seen.add(cur);
        cur = parentOf.get(cur);
      }
      return false;
    };

    const reviews = this.db.prepare(
      "SELECT work_id, source_msg_id, source_run_id, review_run_id, history_json FROM delivery_reviews",
    ).all();
    for (const dr of reviews) {
      const workId = String(dr.work_id);
      const hashes = new Set<string>(
        this.sourceFactHashes(
          workId,
          dr.source_msg_id != null ? Number(dr.source_msg_id) : null,
          typeof dr.source_run_id === "string" ? dr.source_run_id : null,
        ),
      );
      const runIds = new Set<string>();
      if (typeof dr.review_run_id === "string") runIds.add(dr.review_run_id);
      try {
        const history = JSON.parse(String(dr.history_json ?? "[]")) as Array<{ run?: unknown }>;
        for (const h of history) if (typeof h?.run === "string") runIds.add(h.run);
      } catch { /* ignore */ }
      if (!runIds.size) continue;
      const expectedValue = hashes.size ? JSON.stringify([...hashes]) : null;
      for (const runId of runIds) {
        const rr = this.db.prepare("SELECT trigger_msg_id FROM runs WHERE id=? AND work_id=?").get(runId, workId);
        if (rr?.trigger_msg_id == null) continue;
        const msgId = Number(rr.trigger_msg_id);
        const orig = this.db.prepare(
          "SELECT room, sender_kind, sender_id, intent, created_at, content_md, fact_hashes FROM messages WHERE id=? AND work_id=?",
        ).get(msgId, workId);
        if (!orig) continue;
        // Authoritatively reconcile this live review prompt's fact_hashes from its own verifiable delivery_reviews source.
        if ((orig.fact_hashes ?? null) !== expectedValue) {
          this.db.prepare("UPDATE messages SET fact_hashes=? WHERE id=? AND work_id=?")
            .run(expectedValue, msgId, workId);
        }
        // Propagate along the fork tree respecting each hop's exact (fork_source_room, fork_source_msg_id) cutoff
        // and 1-to-1 ordinal rank when multiple identical-millisecond messages exist before the cutoff.
        const queue: Array<{ parentWorkId: string; parentMsgId: number }> = [{ parentWorkId: workId, parentMsgId: msgId }];
        const visitedWorks = new Set<string>([workId]);
        while (queue.length) {
          const { parentWorkId, parentMsgId } = queue.shift()!;
          for (const child of childrenOf.get(parentWorkId) ?? []) {
            const childId = String(child.id);
            if (visitedWorks.has(childId)) continue;
            if (child.fork_source_room !== null && child.fork_source_room !== String(orig.room)) continue;
            if (child.fork_source_msg_id !== null && parentMsgId > Number(child.fork_source_msg_id)) continue;
            const parentMatches = this.db.prepare(
              `SELECT id FROM messages
               WHERE work_id=? AND room=? AND sender_kind=? AND sender_id=? AND intent=? AND created_at=? AND content_md=?
                 AND (? IS NULL OR id<=?)
               ORDER BY id`,
            ).all(
              parentWorkId,
              orig.room,
              orig.sender_kind,
              orig.sender_id,
              orig.intent,
              orig.created_at,
              orig.content_md,
              child.fork_source_msg_id,
              child.fork_source_msg_id,
            ).map(r => Number(r.id));
            const rank = parentMatches.indexOf(parentMsgId);
            if (rank < 0) continue;
            const childCopies = this.db.prepare(
              `SELECT id, fact_hashes FROM messages
               WHERE work_id=? AND run_id IS NULL AND room=? AND sender_kind=? AND sender_id=? AND intent=? AND created_at=? AND content_md=?
                 AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.work_id=messages.work_id AND r.trigger_msg_id=messages.id)
               ORDER BY id`,
            ).all(childId, orig.room, orig.sender_kind, orig.sender_id, orig.intent, orig.created_at, orig.content_md);
            const copy = childCopies[rank];
            if (!copy) continue;
            const copyMsgId = Number(copy.id);
            if ((copy.fact_hashes ?? null) !== expectedValue) {
              this.db.prepare("UPDATE messages SET fact_hashes=? WHERE id=? AND work_id=?")
                .run(expectedValue, copyMsgId, childId);
            }
            visitedWorks.add(childId);
            queue.push({ parentWorkId: childId, parentMsgId: copyMsgId });
          }
        }
      }
    }

    // Fail-closed: if a fork's ancestor work was deleted before upgrade, its copied legacy review prompts
    // (which have NO local runs.trigger_msg_id in this work) have unrecoverable provenance and MUST NOT enter untrusted history.
    const orphanWorks = allWorks.map(w => String(w.id)).filter(isOrphanedFork);
    if (orphanWorks.length) {
      const sentinel = JSON.stringify(["legacy_unverified_review_prompt"]);
      for (const orphanWorkId of orphanWorks) {
        this.db.prepare(
          `UPDATE messages SET fact_hashes=?
           WHERE work_id=? AND room<>'main' AND sender_kind='human' AND sender_id='human'
             AND intent='normal' AND run_id IS NULL AND quoted_msg_id IS NULL AND fact_hashes IS NULL
             AND content_md LIKE '以只读模式独立复核交付。区分实际观测与转述。%'
             AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.work_id=messages.work_id AND r.trigger_msg_id=messages.id)`,
        ).run(sentinel, orphanWorkId);
      }
    }
  }

  messageFactHashes(work: string, id: number): string[] {
    const row = this.db.prepare("SELECT fact_hashes FROM messages WHERE work_id=? AND id=?").get(work, id);
    return typeof row?.fact_hashes === "string" ? (JSON.parse(row.fact_hashes) as string[]) : [];
  }

  sourceFactHashes(work: string, sourceMsgId?: number | null, sourceRunId?: string | null): string[] {
    const hashes = new Set<string>();
    if (sourceMsgId != null) {
      for (const h of this.messageFactHashes(work, sourceMsgId)) hashes.add(h);
    }
    if (sourceRunId) {
      for (const h of this.factInput(sourceRunId)?.hashes ?? []) hashes.add(h);
      for (const row of this.db.prepare("SELECT fact_hashes FROM messages WHERE work_id=? AND run_id=? AND fact_hashes IS NOT NULL").all(work, sourceRunId)) {
        for (const h of JSON.parse(String(row.fact_hashes)) as string[]) hashes.add(h);
      }
    }
    return [...hashes];
  }

  tagMessageFactHashes(work: string, id: number, hashes: readonly string[]) {
    if (!hashes.length) return;
    const merged = [...new Set([...this.messageFactHashes(work, id), ...hashes])];
    this.db.prepare("UPDATE messages SET fact_hashes=? WHERE work_id=? AND id=?").run(JSON.stringify(merged), work, id);
  }

  private legacyDraftIds(work:string, room:string) {
    return new Set(this.db.prepare(`SELECT m.id FROM messages m JOIN legacy_draft_messages x ON x.message_id=m.id
      WHERE m.work_id=? AND m.room=?`).all(work,room).map(row=>Number(row.id)));
  }

  startDraft(run:Run,prompt:string) {
    this.db.prepare("INSERT INTO plan_drafts(run_id,prompt) VALUES(?,?)").run(run.id,prompt);
    return Number(this.db.prepare("SELECT COALESCE(MAX(id),0) AS last FROM messages WHERE work_id=?").get(run.work_id)!.last);
  }

  finishDraft(id:string,result:string) {
    this.db.prepare("UPDATE plan_drafts SET result=? WHERE run_id=?").run(result,id);
  }

  planDrafts(work:string):ApiResponse<"planDrafts"> {
    if (!this.getWork(work)) throw new StoreNotFound("工作不存在");
    const rows=this.db.prepare(`SELECT r.id AS run_id,r.ended_at AS at,r.agent_id,
      CASE WHEN d.run_id IS NULL THEN 1 ELSE 0 END AS legacy,
      length(coalesce(d.result,m.content_md)) AS size,
      substr(coalesce(d.result,m.content_md),1,32001) AS body
      FROM runs r LEFT JOIN plan_drafts d ON d.run_id=r.id
      LEFT JOIN messages m ON m.run_id=r.id AND m.work_id=r.work_id AND m.room=r.room
        AND m.sender_kind='agent' AND m.id IN (SELECT message_id FROM legacy_draft_messages)
      WHERE r.work_id=? AND r.status='completed' AND r.ended_at IS NOT NULL AND r.blind_group_id IS NULL
      AND length(coalesce(d.result,m.content_md))>0 ORDER BY r.ended_at DESC,r.rowid DESC`).all(work);
    return rows.map(r=>({
      run_id:String(r.run_id),at:Number(r.at),agent_id:String(r.agent_id),legacy:!!r.legacy,
      size:Number(r.size),step_count:parsePlanDraft(String(r.body))?.steps.length,
    }));
  }

  draftResult(work:string,id:string) {
    const row=this.db.prepare(`SELECT r.status,r.error_text,d.result FROM plan_drafts d
      JOIN runs r ON r.id=d.run_id WHERE r.work_id=? AND r.id=?`).get(work,id);
    if (!row) {
      const legacy=this.db.prepare(`SELECT m.content_md FROM legacy_draft_messages l
        JOIN messages m ON m.id=l.message_id AND m.sender_kind='agent'
        JOIN runs r ON r.id=m.run_id AND r.work_id=m.work_id AND r.room=m.room
        WHERE r.work_id=? AND r.id=? AND r.status='completed' AND r.blind_group_id IS NULL`).get(work,id);
      if (legacy) return {status:"completed",error:null,content:String(legacy.content_md)};
      throw new StoreConflict("未找到此工作的起草记录");
    }
    return {status:String(row.status),error:row.error_text as string|null,content:row.result as string|null};
  }

  visibleFactHistory(work: string, room: string, hashes: string[], excludeTriggerId?: number | null, masked?: Set<number>) {
    const jsonHashes = JSON.stringify(hashes);
    const visible = this.db.prepare(messageWithAudit + ` WHERE m.work_id=? AND m.room=? AND ${factsVisible} ORDER BY m.id`)
      .all(work, room, jsonHashes).map(readMessage);
    if (room !== "main") {
      const omitted=this.legacyDraftIds(work,room);
      return visible.filter(m=>!omitted.has(m.id));
    }
    const hidden = this.db.prepare(
      `SELECT m.id, m.work_id, m.room, m.intent, m.created_at, m.sender_id, m.sender_kind, src.sender_id AS source_sender
       FROM messages m LEFT JOIN messages src ON src.id=m.quoted_msg_id
       WHERE m.work_id=? AND m.room='main' AND m.intent IN ('quote','handoff')
         AND m.fact_hashes IS NOT NULL
         AND EXISTS (SELECT 1 FROM json_each(m.fact_hashes) h WHERE h.value NOT IN (SELECT value FROM json_each(?)))
       ORDER BY m.id`,
    ).all(work, jsonHashes);
    if (!hidden.length) return visible;
    const numbers = this.transcriptNumbers(work,room);
    const placeholders = hidden
      .filter(row => Number(row.id) !== excludeTriggerId)
      .map(row => {
        masked?.add(Number(row.id));
        const who = row.sender_kind === "agent" ? String(row.sender_id) : String(row.source_sender ?? row.sender_id);
        return MessageSchema.parse({
          id: Number(row.id),
          work_id: String(row.work_id),
          room: "main",
          sender_id: "human",
          sender_kind: "human",
          intent: String(row.intent),
          content_md: `[缺席提示：来自 ${who} 的已公开首答/递交（消息 #${numbers.get(Number(row.id))}）因包含仅限受信引擎可见的事实，本轮未向混合可信圆桌共享；请勿将剩余材料视为完整对质]`,
          mentions_json: "[]",
          choices_json: null,
          chosen_choice_id: null,
          quoted_msg_id: null,
          run_id: null,
          created_at: Number(row.created_at),
        });
      });
    return placeholders.length ? [...visible, ...placeholders].sort((a, b) => a.id - b.id) : visible;
  }

  getSession(key: SessionKey) {
    const row = this.db.prepare("SELECT * FROM work_agent_sessions WHERE work_id=? AND room=? AND agent_id=?")
      .get(key.work_id, key.room, key.agent_id);
    return row && WorkAgentSessionSchema.parse(row);
  }

  saveSession(key: SessionKey, fields: Partial<SessionFields>) {
    checkRoom(key);
    return this.transaction(() => {
      const previous = this.getSession(key);
      const row = WorkAgentSessionSchema.parse({ provider_session_ref: null, cwd: null, last_injected_board_version: 0,
        turns_since_full_board: 0, ...previous, ...fields, work_id: key.work_id, room: key.room, agent_id: key.agent_id,
        last_seen_msg_id: previous?.last_seen_msg_id ?? 0, updated_at: Date.now() });
      if (!previous) this.insert("work_agent_sessions", row);
      else this.db.prepare(`UPDATE work_agent_sessions SET provider_session_ref=?,cwd=?,last_injected_board_version=?,
        turns_since_full_board=?,notes_digest=?,updated_at=? WHERE work_id=? AND room=? AND agent_id=?`)
        .run(row.provider_session_ref, row.cwd, row.last_injected_board_version, row.turns_since_full_board,
          row.notes_digest ?? null, row.updated_at, row.work_id, row.room, row.agent_id);
      return row;
    });
  }

  createRun(input: NewRun, origin?: RunOrigin) {
    checkRoom(input);
    const row = newRunSchema.parse({ id: randomUUID(), trigger_msg_id: null, blind_group_id: null, access_mode: "read",
      board_version: this.getWork(input.work_id)?.board_version, prompt_upto_msg_id: null, model_slug: null, effort_level: null,
      prompt_sha256: null, actual_model_id: null, input_msg_range: null, ...input, status: "queued", error_text: null, usage_json: "{}", started_at: Date.now(), ended_at: null });
    this.checkMessage(row.work_id, row.trigger_msg_id, row.room);
    if (row.prompt_upto_msg_id) this.checkMessage(row.work_id, row.prompt_upto_msg_id, row.room);
    this.transaction(() => {
      this.insert("runs", row);
      this.db.prepare("DELETE FROM inbox_room_results WHERE work_id=? AND room=?").run(row.work_id,row.room);
      const trigger = row.trigger_msg_id ? this.getMessage(row.work_id, row.trigger_msg_id) : null;
      const source = trigger?.quoted_msg_id ? this.getMessage(row.work_id, trigger.quoted_msg_id) : trigger;
      const parent = origin ? origin.parent : source?.sender_kind === "agent" ? source.run_id : null;
      const preceding = parent && this.db.prepare(`SELECT r.work_id,t.root FROM runs r
        LEFT JOIN run_traces t ON t.run_id=r.id WHERE r.id=?`).get(parent);
      if (parent && (!preceding || preceding.work_id !== row.work_id || parent === row.id)) {
        throw new StoreConflict("上游运行不属于当前工作");
      }
      const relation: RunTrace["relation"] = origin?.relation ?? (row.blind_group_id ? "blind"
        : trigger?.quoted_msg_id ? "quote" : parent ? "relay" : trigger ? "request" : "history");
      const root = row.blind_group_id ? "blind:" + row.blind_group_id
        : preceding ? preceding.root ?? "run:" + parent : trigger ? "msg:" + trigger.id : "run:" + row.id;
      this.db.prepare("INSERT INTO run_traces(run_id,root,relation,parent) VALUES(?,?,?,?)")
        .run(row.id,root,relation,parent);
      this.publish({ type: "run_status", work_id: row.work_id, room: row.room, run_id: row.id, status: row.status,
        ...(row.blind_group_id && { blind_group_id: row.blind_group_id }) });
    });
    return row;
  }

  getRun(id: string) {
    const row = this.db.prepare("SELECT * FROM runs WHERE id=?").get(id);
    return row && RunSchema.parse(row);
  }

  private readReview(row:Record<string,unknown>) {
    return ReviewSchema.parse({...row,same_vendor_warning:!!row.same_vendor_warning,
      env_worktree_clean:row.env_worktree_clean === null ? null : !!row.env_worktree_clean});
  }
  pendingDecisions(work:string) {
    return this.db.prepare(`SELECT id,room,substr(coalesce(json_extract(dc.card,'$.question'),content_md),1,160) AS summary
      FROM messages m LEFT JOIN decision_cards dc ON dc.message_id=m.id
      WHERE work_id=? AND chosen_choice_id IS NULL AND json_array_length(choices_json)>0
        AND NOT EXISTS(SELECT 1 FROM hidden_reminders h WHERE h.message_id=m.id) ORDER BY id DESC LIMIT 3`)
      .all(work).map(row=>({id:Number(row.id),room:String(row.room),summary:String(row.summary)}));
  }
  reviews(work:string) {
    return this.db.prepare("SELECT * FROM delivery_reviews WHERE work_id=? ORDER BY updated_at DESC,rowid DESC").all(work).map(r=>this.readReview(r));
  }
  phoneReviewTargets(work:string) {
    // No reviewer transcript, evidence, environment or private verdict text.
    return this.db.prepare(`SELECT d.id,d.source_msg_id,d.source_run_id,d.updated_at,d.verdict
      FROM delivery_reviews d JOIN runs r ON r.work_id=d.work_id AND r.id=d.source_run_id
      WHERE d.work_id=? AND r.room='main' AND r.blind_group_id IS NULL
        AND d.verdict IN ('approved','needs_reconfirm','waiting_env','changes_requested')
      ORDER BY d.updated_at DESC,d.rowid DESC LIMIT 30`).all(work);
  }
  review(work:string,id:string) {
    const row=this.db.prepare("SELECT * FROM delivery_reviews WHERE work_id=? AND id=?").get(work,id);
    if (!row) throw new StoreNotFound("复核单不存在");
    return this.readReview(row);
  }
  saveReview(input:Review) {
    const r=ReviewSchema.parse(input);
    const row={...r,same_vendor_warning:Number(r.same_vendor_warning),env_worktree_clean:r.env_worktree_clean===null ? null : Number(r.env_worktree_clean)};
    const keys=Object.keys(row);
    this.db.prepare("INSERT INTO delivery_reviews ("+keys.join(",")+") VALUES ("+keys.map(()=>"?").join(",")+
      ") ON CONFLICT(id) DO UPDATE SET "+keys.map(k=>k+"=excluded."+k).join(",")).run(...Object.values(row));
    this.publish({type:"review_changed",work_id:r.work_id});
    return r;
  }
  revise(r:Review,patch:Partial<Review>,action:string,detail:Record<string,unknown>={}) {
    const now=Date.now();
    return this.saveReview({...r,...patch,updated_at:Math.max(now,r.updated_at+1),history_json:JSON.stringify([...JSON.parse(r.history_json),
      {at:now,action,previous:r.verdict,previous_summary:r.verdict_summary,verdict:patch.verdict ?? r.verdict,...detail}])});
  }
  recordReviewReply(run:Run,verdict:"approved"|"changes_requested"|undefined,summary:string,dependencies:string[] = []) {
    const row=this.db.prepare("SELECT * FROM delivery_reviews WHERE review_run_id=?").get(run.id);
    if (!row) return;
    const r=this.readReview(row);
    if (r.verdict !== "pending" || r.reviewer_agent_id !== run.agent_id || run.room !== run.agent_id || run.access_mode !== "read") return;
    const entry:Evidence={id:randomUUID(),status:"valid",provenance:"reported",receipt_ids:dependencies,label:summary || "No verdict",detail:summary};
    const evidence:Evidence[]=JSON.parse(r.evidence_json);
    const supported=dependencies.length>0 && !extractProofs(summary,run.agent_id,0).some(p=>p.kind==="反例") && dependencies.every(id=>evidence.some(e=>e.id===id &&
      e.status==="valid" && e.provenance==="system_exec" && e.exit_code===0 && !e.timed_out && !!e.output_sha256 &&
      (!r.target_ref || e.commit===r.env_checked_head)));
    const result=verdict==="approved" && !supported ? "needs_reconfirm" : verdict ?? "pending";
    this.revise(r,{verdict:result,verdict_summary:summary,evidence_json:JSON.stringify([...evidence,entry])},
      "review_reply",{run_id:run.id,submitted_verdict:verdict,depends_on:[entry.id,...dependencies]});
  }

  startSnapshot(snapshot: RunSnapshot) { this.insert("run_snapshots", snapshot); }

  completeSnapshot(s: RunSnapshot) {
    this.db.prepare("UPDATE run_snapshots SET post_tree_ref=?,changed_files_json=?,diff_summary=? WHERE run_id=?")
      .run(s.post_tree_ref,s.changed_files_json,s.diff_summary,s.run_id);
  }

  recordBackup(id: string, ref: string|null) {
    this.db.prepare("UPDATE run_snapshots SET backup_ref=? WHERE run_id=?").run(ref,id);
  }

  snapshotRows(work:string, expired=false) {
    const tail = expired ? ` AND pruned_at IS NULL AND pinned = 0 AND (post_tree_ref IS NOT NULL OR
      EXISTS (SELECT 1 FROM runs WHERE runs.id=run_snapshots.run_id AND runs.status NOT IN ${live}))
      ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 30` : "";
    return this.db.prepare("SELECT * FROM run_snapshots WHERE work_id=?"+tail).all(work).map(r=>RunSnapshotSchema.parse(r));
  }

  claimSnapshotForPrune(work: string, run: string): boolean {
    const res = this.db
      .prepare("UPDATE run_snapshots SET pruned_at=?,backup_ref=NULL WHERE work_id=? AND run_id=? AND pinned=0 AND pruned_at IS NULL")
      .run(Date.now(), work, run);
    return Number(res.changes) > 0;
  }

  markSnapshotPruned(run:string) {
    this.db.prepare("UPDATE run_snapshots SET pruned_at=?,backup_ref=NULL WHERE run_id=? AND pinned=0").run(Date.now(),run);
  }

  setSnapshotPinned(work: string, run: string, pinned: boolean) {
    return this.transaction(() => {
      const existing = this.getSnapshot(work, run);
      if (existing.pruned_at != null) throw new StoreConflict("已清理的快照无法钉住");
      const res = this.db
        .prepare("UPDATE run_snapshots SET pinned=? WHERE work_id=? AND run_id=? AND pruned_at IS NULL")
        .run(pinned ? 1 : 0, work, run);
      if (Number(res.changes) === 0) throw new StoreConflict("已清理的快照无法钉住");
      return this.getSnapshot(work, run);
    });
  }

  listSnapshots(work: string) {
    return this.db.prepare("SELECT * FROM run_snapshots WHERE work_id=? ORDER BY created_at DESC,rowid DESC")
      .all(work).map(row => RunSnapshotSchema.parse(row));
  }

  getSnapshot(work: string, run: string) {
    const row = this.db.prepare("SELECT * FROM run_snapshots WHERE work_id=? AND run_id=?").get(work,run);
    if (!row) throw new StoreNotFound("快照不存在");
    return RunSnapshotSchema.parse(row);
  }

  ledger(id: string): Ledger {
    const work = this.getWork(id);
    if (!work) throw new StoreNotFound("工作不存在");
    const timeline: Ledger["timeline"] = this.boardChanges(id).map(revision =>
      ({ type: "board", at: revision.created_at ?? null, revision }));
    for (const row of this.db.prepare("SELECT * FROM runs WHERE work_id=? ORDER BY started_at,rowid").all(id)) {
      const run = RunSchema.parse(row);
      timeline.push({type: "run", at: run.started_at, run: {...run, run_id: run.id, requested_model: run.model_slug}});
    }
    for (const row of this.db.prepare("SELECT * FROM messages WHERE work_id=? AND intent IN ('quote','handoff','decision') ORDER BY id").all(id)) {
      const {progress_json: _progress, fact_hashes: _facts, fork_delivery: _inherited,...messageFields} = row;
      const message = MessageSchema.parse(messageFields);
      timeline.push({type: "message", at: message.created_at, message});
    }
    timeline.sort((a,b) => (a.at ?? -1) - (b.at ?? -1));
    return {work, timeline};
  }

  createBlindGroup(work: string, group: string, materials: BlindMaterials) {
    this.insert("blind_groups", { id: group, work_id: work, ...materials });
  }

  blindGroup(work: string, group: string) {
    const row = this.db.prepare("SELECT * FROM blind_groups WHERE work_id=? AND id=?").get(work, group);
    if (!row) throw new StoreNotFound("该盲答组没有冻结材料");
    return row as unknown as BlindMaterials & { published_at: number | null };
  }

  blindRuns(work: string, group: string) {
    return this.db.prepare("SELECT * FROM runs WHERE work_id=? AND blind_group_id=? ORDER BY rowid")
      .all(work, group).map(row => RunSchema.parse(row));
  }

  listBlindGroups(work: string) {
    const rows = this.db.prepare(`SELECT g.id,g.proof_mode,g.proof_report, g.published_at, r.agent_id, r.trigger_msg_id,
      r.id AS latest_run_id, r.status FROM blind_groups g JOIN runs r ON r.blind_group_id=g.id AND r.work_id=g.work_id
      WHERE g.work_id=? AND NOT EXISTS (SELECT 1 FROM runs later WHERE later.work_id=r.work_id
        AND later.blind_group_id=r.blind_group_id AND later.agent_id=r.agent_id AND later.rowid>r.rowid)
      ORDER BY g.rowid,r.trigger_msg_id`).all(work);
    type Group = import("@myai/shared/contracts").ApiResponse<"listBlindGroups">[number];
    const groups = new Map<string, Group>();
    for (const row of rows) {
      const id = String(row.id);
      const group:Group = groups.get(id) ?? { id, published: row.published_at !== null, members: [],
        ...(row.proof_mode ? {deep_round:JSON.parse(String(row.proof_mode)).round}:{}),
        ...(row.published_at!==null && row.proof_report?{report:reportSchema.parse(JSON.parse(String(row.proof_report)))}:{}) };
      group.members.push({ agent_id: String(row.agent_id), trigger_msg_id: Number(row.trigger_msg_id),
        latest_run_id: String(row.latest_run_id), status: row.status as Run["status"] });
      groups.set(id, group);
    }
    return [...groups.values()];
  }

  editProof(work:string,group:string,index:number,override?:string,withdraw?:boolean){
    const record=this.blindGroup(work,group);
    if(!record.published_at || !record.proof_report)throw new StoreConflict("仅可修订已公开的证据");
    const report=reportSchema.parse(JSON.parse(record.proof_report));
    const row=report.rows[index];
    if(!row || row.withdrawn)throw new StoreConflict("依据已撤回或不存在");
    if(withdraw)row.withdrawn=true;
    else row.override=override||undefined;
    this.saveReport(work,group,report);
    return null;
  }

  saveReport(work:string,group:string,report:ProofReport){
    this.db.prepare("UPDATE blind_groups SET proof_report=? WHERE work_id=? AND id=? AND published_at IS NOT NULL")
      .run(JSON.stringify(report),work,group);
  }

  assertBlindPublished(work: string, runId: string | null) {
    if (!runId) return;
    const sealed = this.db.prepare(`SELECT 1 FROM runs r JOIN blind_groups g ON g.id=r.blind_group_id
      WHERE r.id=? AND g.work_id=? AND g.published_at IS NULL`).get(runId, work);
    if (sealed) throw new StoreConflict("请在首轮关闭后使用「公开到圆桌」");
  }

  publishBlindWithDetails(work: string, group: string): Array<{ message_id: number; agent_id: Run["agent_id"]; content_md: string }> {
    return this.transaction(() => {
      const material = this.blindGroup(work, group);
      if (material.published_at !== null) return [];
      if ((this.getWork(work)?.members.length ?? 0) < 2) throw new StoreConflict("单成员工作的历史圆桌只读");
      const runs = this.blindRuns(work, group);
      if (!runs.length || runs.some(r => r.ended_at === null)) throw new StoreConflict("首轮仍在进行");
      const latest = new Map(runs.map(r => [r.agent_id, r]));
      const quote = (id: number, text: string) => this.addMessage({ work_id: work, room: "main",
        sender_kind: "human", sender_id: "human", intent: "quote", quoted_msg_id: id, content_md: text });
      const missing = [...latest.values()].filter(r => r.status !== "completed").map(r => r.agent_id + " (" + r.status + ")");
      const anchor=quote(runs[0].trigger_msg_id!, ["[盲答首轮] " + material.question, ...missing.map(name => "未提交：" + name)].join("\n"));
      const published: Array<{ message_id: number; agent_id: Run["agent_id"]; content_md: string }> = [];
      for (const run of latest.values()) {
        if (run.status !== "completed") continue;
        const row = this.db.prepare("SELECT id,content_md FROM messages WHERE run_id=? AND sender_kind='agent'").get(run.id);
        if (!row) throw new StoreConflict("首答消息缺失");
        const seq = this.transcriptNumbers(work, run.room).get(Number(row.id)) ?? Number(row.id);
        const mainMsg = quote(Number(row.id), "> [" + run.agent_id + " #" + seq + "]\n" + row.content_md);
        published.push({ message_id: mainMsg.id, agent_id: run.agent_id, content_md: String(row.content_md) });
      }
      this.db.prepare("UPDATE blind_groups SET published_at=? WHERE id=? AND work_id=?").run(Date.now(), group, work);
      const mode=material.proof_mode ? JSON.parse(material.proof_mode) : null;
      const rows=published.flatMap(a=>this.getMessage(work,a.message_id).source_restricted ? [] :
        extractProofs(a.content_md,a.agent_id,a.message_id));
      if(rows.length) this.saveReport(work,group,{round:mode?.round??0,root:mode?.root??group,anchor:anchor.id,rows,
        reason:mode?.round===2 ? "已达两轮上限" : mode?"首轮已结束":"独立盲答"});
      return published;
    });
  }

  publishBlind(work: string, group: string) {
    this.publishBlindWithDetails(work, group);
    return null;
  }

  listRunsPage(work: string, options: { limit?: number; offset?: number } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 500)));
    const safeOffset = Math.max(0, Math.floor(options.offset ?? 0));
    const total = Number(
      (this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE work_id=?").get(work) as { n: number } | undefined)?.n ?? 0,
    );
    const finishedTotal = Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS n FROM runs WHERE work_id=? AND status NOT IN ${live}`)
          .get(work) as { n: number } | undefined
      )?.n ?? 0,
    );
    const finishedRows = this.db
      .prepare(`
        SELECT * FROM runs WHERE work_id=? AND status NOT IN ${live}
        ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?
      `)
      .all(work, safeLimit, safeOffset)
      .map(row => RunSchema.parse(row));
    const runs =
      safeOffset === 0
        ? this.db
            .prepare(`
              SELECT * FROM (
                SELECT *, rowid AS _rid FROM runs WHERE work_id=? AND status IN ${live}
                UNION ALL
                SELECT * FROM (
                  SELECT *, rowid AS _rid FROM runs WHERE work_id=? AND status NOT IN ${live}
                  ORDER BY started_at DESC, rowid DESC LIMIT ?
                )
              ) ORDER BY started_at DESC, _rid DESC
            `)
            .all(work, work, safeLimit)
            .map(row => {
              const { _rid: _ignored, ...rest } = row as Record<string, unknown>;
              return RunSchema.parse(rest);
            })
        : finishedRows;
    const has_more = safeOffset + finishedRows.length < finishedTotal;
    return { runs, total, has_more };
  }

  // Bound the reader query independently of unrelated solo/hidden work. Only
  // public, completed replies eligible for excerpts leave the message table.
  publicActivity(work:string,includeText:boolean,proposalIds:number[]=[]) {
    // A sync needs status and a short approved excerpt only. In particular,
    // never materialize whole prompts, trace manifests, progress or usage blobs.
    const runs:PhoneRun[]=this.db.prepare(`SELECT id,work_id,room,agent_id,blind_group_id,NULL AS input_msg_range,
      status,started_at,ended_at,CASE WHEN error_text='daemon_restart' THEN 'daemon_restart' END AS error_text
      FROM runs WHERE work_id=? AND room='main'
      AND blind_group_id IS NULL AND coalesce(input_msg_range,'') NOT LIKE 'plan:%'
      ORDER BY CASE WHEN status IN ('queued','starting','running') THEN 0 ELSE 1 END,
        coalesce(ended_at,started_at) DESC,rowid DESC LIMIT 251`).all(work).map(r=>phoneRunSchema.parse(r));
    const limited=runs.length>250;
    if(limited)runs.pop();
    const unchecked=new Map<string,number>();
    if(includeText) {
      for (const item of this.db.prepare(`SELECT r.agent_id,count(*) AS n
        FROM runs r LEFT JOIN run_recovery c ON c.run_id=r.id
        WHERE r.work_id=? AND r.room='main' AND r.blind_group_id IS NULL AND coalesce(r.input_msg_range,'') NOT LIKE 'plan:%'
          AND r.status='failed' AND r.error_text='daemon_restart' AND coalesce(c.decision,'pending')='pending'
        GROUP BY r.agent_id`).iterate(work)) unchecked.set(String(item.agent_id),Number(item.n));
    }
    const messages=new Map<number,PhoneReply>();
    const olderPermissions=new Set<string>();
    if (includeText && runs.length) {
      const byId=new Map(runs.map(r=>[r.id,r]));
      const replies=this.db.prepare(`SELECT m.id,m.run_id,m.sender_id,
        CASE WHEN m.intent='normal' AND m.fact_hashes IS NULL AND m.fork_delivery IS NULL
          AND m.quoted_msg_id IS NULL THEN substr(m.content_md,1,1200) END AS excerpt,
        json_array_length(m.choices_json)>0 AND NOT EXISTS(SELECT 1 FROM hidden_reminders h WHERE h.message_id=m.id) AS has_choices,m.chosen_choice_id,
        EXISTS(SELECT 1 FROM json_each(m.choices_json) c WHERE json_extract(c.value,'$.id') GLOB 'perm_*'
          OR json_extract(c.value,'$.id') GLOB '__retry_full*') AS permission_request
        FROM json_each(?) ids JOIN messages m ON m.id=(SELECT a.id FROM messages a
          WHERE a.run_id=ids.value AND a.work_id=? AND a.room='main' AND a.sender_kind='agent'
          ORDER BY a.id LIMIT 1)`).iterate(JSON.stringify([...byId.keys()]),work);
      for(const row of replies){
        const run=byId.get(String(row.run_id));
        if(!run || row.sender_id!==run.agent_id)continue;
        const id=Number(row.id);
        run.trace={reply_id:id,decision:row.has_choices?row.chosen_choice_id?"chosen":"pending":null,
          ...(row.permission_request&&{permission_request:true as const})};
        if(typeof row.excerpt==="string")messages.set(id,{id,work_id:work,room:"main",run_id:run.id,
          sender_kind:"agent",sender_id:run.agent_id,quoted_msg_id:null,content_md:row.excerpt});
      }
      const latest=Math.max(...runs.map(r=>r.ended_at??r.started_at));
      const day=new Date(latest).setHours(0,0,0,0);
      for (const r of runs) {
        const end=r.ended_at??r.started_at;
        if (r.trace?.permission_request && end<day && runs.some(n=>n.agent_id===r.agent_id &&
            n.status==="completed" && n.started_at>end)) olderPermissions.add(r.id);
      }
    }
    const refs=includeText?[...proposalIds,...runs.flatMap(r=>r.trace?.reply_id?[r.trace.reply_id]:[])]:[];
    const numbers=roomNumbers(this.db,refs.map(id=>({work_id:work,room:"main",id})));
    return {groups:[{runs,olderPermissions,unchecked,limited,numbers}],messages};
  }

  soloRoomActivity(work: string, members: readonly string[]) {
    return members.map((agent) => {
      const runs: PhoneRun[] = this.db.prepare(`SELECT id,work_id,room,agent_id,blind_group_id,NULL AS input_msg_range,
        status,started_at,ended_at,CASE WHEN error_text='daemon_restart' THEN 'daemon_restart' END AS error_text
        FROM runs WHERE work_id=? AND room=? AND agent_id=?
        AND blind_group_id IS NULL AND coalesce(input_msg_range,'') NOT LIKE 'plan:%'
        ORDER BY CASE WHEN status IN ('queued','starting','running') THEN 0 ELSE 1 END,
          coalesce(ended_at,started_at) DESC,rowid DESC LIMIT 15`).all(work, agent, agent).map((r) => phoneRunSchema.parse(r));
      const messages = new Map<number, PhoneReply>();
      if (runs.length) {
        const byId = new Map(runs.map((r) => [r.id, r]));
        const replies = this.db.prepare(`SELECT m.id,m.run_id,m.sender_id,m.chosen_choice_id,
          CASE WHEN m.choices_json IS NOT NULL AND m.choices_json!='[]' THEN 1 ELSE 0 END AS has_choices,
          EXISTS(SELECT 1 FROM run_events e WHERE e.run_id=m.run_id AND e.event_kind='permission_denied') AS permission_request,
          CASE WHEN m.intent='normal' AND m.fact_hashes IS NULL AND m.fork_delivery IS NULL
            AND m.quoted_msg_id IS NULL THEN substr(m.content_md,1,1200) END AS excerpt
          FROM json_each(?) ids JOIN messages m ON m.id=(SELECT a.id FROM messages a
            WHERE a.run_id=ids.value AND a.work_id=? AND a.room=? AND a.sender_kind='agent'
            ORDER BY a.id LIMIT 1)`).iterate(JSON.stringify([...byId.keys()]), work, agent);
        for (const row of replies) {
          const run = byId.get(String(row.run_id));
          if (!run || row.sender_id !== run.agent_id) continue;
          const id = Number(row.id);
          run.trace = {
            reply_id: id,
            decision: row.has_choices ? (row.chosen_choice_id ? "chosen" : "pending") : null,
            ...(row.permission_request ? { permission_request: true as const } : {}),
          };
          if (typeof row.excerpt === "string") {
            messages.set(id, { id, work_id: work, room: agent, run_id: run.id,
              sender_kind: "agent", sender_id: run.agent_id, quoted_msg_id: null, content_md: row.excerpt });
          }
        }
      }
      const refs = runs.flatMap((r) => (r.trace?.reply_id ? [{ work_id: work, room: agent, id: r.trace.reply_id }] : []));
      const numbers = roomNumbers(this.db, refs);
      return { agent, runs, messages, numbers };
    });
  }

  listRuns(work: string, limit = 500) {
    return this.listRunsPage(work, { limit, offset: 0 }).runs;
  }

  updateRunStatus(id: string, status: Run["status"], details: Partial<Pick<Run, "error_text" | "usage_json">> = {}) {
    return this.transaction(() => {
      const previous = this.getRun(id);
      if (!previous) throw new Error("运行不存在");
      if (previous.ended_at !== null) {
        if (previous.status === status) return previous;
        throw new Error("运行已结束");
      }
      const terminal = !["queued", "starting", "running"].includes(status);
      const now = Date.now();
      const row = RunSchema.parse({ ...previous, ...details, status, ended_at: terminal ? now : null });
      this.db.prepare("UPDATE runs SET status=?,ended_at=?,error_text=?,usage_json=? WHERE id=?")
        .run(status, row.ended_at, row.error_text, row.usage_json, id);
      if ((status === "completed" || status === "stopped") && (!row.blind_group_id || row.blind_phase === "supplement")) {
        this.db.prepare(`INSERT INTO inbox_room_results(work_id,room,run_id) VALUES(?,?,?)
          ON CONFLICT(work_id,room) DO UPDATE SET run_id=excluded.run_id`).run(row.work_id,row.room,id);
      }
      if (status === "running") this.db.prepare("UPDATE run_traces SET started=COALESCE(started,?) WHERE run_id=?").run(now,id);
      if (status === "completed" && !row.blind_group_id && row.prompt_upto_msg_id !== null) {
        this.db.prepare(`INSERT INTO work_agent_sessions(work_id,room,agent_id,last_seen_msg_id,updated_at)
          VALUES(?,?,?,?,?) ON CONFLICT(work_id,room,agent_id) DO UPDATE SET
          last_seen_msg_id=MAX(last_seen_msg_id,excluded.last_seen_msg_id),updated_at=excluded.updated_at`)
          .run(row.work_id, row.room, row.agent_id, row.prompt_upto_msg_id, now);
      }
      if (terminal && status!=="completed") {
        const saved=this.db.prepare("SELECT * FROM delivery_reviews WHERE review_run_id=? AND verdict='pending'").get(id);
        if (saved) this.revise(this.readReview(saved),{verdict:"needs_reconfirm",verdict_summary:row.error_text ?? status},"run_ended",{run_id:id,status});
      }
      const location = { work_id: row.work_id, room: row.room, run_id: row.id };
      this.publish({ type: "run_status", ...location, status, ...(row.blind_group_id && { blind_group_id: row.blind_group_id }) });
      if (terminal && row.blind_group_id) this.publish({ type: "board_changed", work_id: row.work_id });
      return row;
    });
  }

  addRunEvent(input: Omit<RunEvent, "id" | "created_at">) {
    const row = eventInput.parse({ ...input, created_at: Date.now() });
    return { ...row, id: Number(this.insert("run_events", row).lastInsertRowid) };
  }

  listRunEvents(runId: string) {
    return this.db.prepare("SELECT * FROM run_events WHERE run_id=? ORDER BY seq").all(runId).map(row => RunEventSchema.parse(row));
  }

  setRunPrompt(id: string, snapshot: string, upto: number | null, version: number, hash: string, range: string,
    input?: ApiResponse<"runInputs">) {
    this.transaction(() => {
      const saved = this.db.prepare("UPDATE runs SET board_version=?,envelope_snapshot=?,prompt_upto_msg_id=?,prompt_sha256=?,input_msg_range=?,actual_model_id=NULL WHERE id=? AND ended_at IS NULL")
        .run(version, snapshot, upto, hash, range, id);
      if (!saved.changes) return;
      const manifest = input ? JSON.stringify(input) : null;
      // Same-task replies present in this prompt are input evidence only.
      // Do not turn them into dispatch edges or infer dependency from time.
      this.db.prepare(`UPDATE run_traces AS current SET manifest=?, related=(
        SELECT json_group_array(DISTINCT prior.run_id)
        FROM json_each(?, '$.room_ids') i JOIN messages m ON m.id=i.value
        JOIN run_traces prior ON prior.run_id=m.run_id
        WHERE m.sender_kind='agent' AND prior.root=current.root AND prior.run_id<>current.run_id
          AND m.work_id=(SELECT work_id FROM runs WHERE id=current.run_id)
          AND prior.run_id IS NOT current.parent
      ) WHERE current.run_id=?`).run(manifest,manifest,id);
    });
  }

  runInputs(work: string, id: string): ApiResponse<"runInputs"> {
    const row = this.db.prepare(`SELECT r.room, t.manifest FROM runs r LEFT JOIN run_traces t ON r.id=t.run_id
      WHERE r.work_id=? AND r.id=?`).get(work,id);
    if (!row) throw new StoreNotFound("运行不存在");
    if (!row.manifest) return null;
    // A passive input receipt must not prevent retraction of a note. Store
    // only original IDs and resolve availability when the drawer opens.
    const data = JSON.parse(String(row.manifest)) as NonNullable<ApiResponse<"runInputs">>;
    const missing = this.db.prepare(`SELECT i.value AS id FROM json_each(?) i
      LEFT JOIN messages m ON m.id=i.value AND m.work_id=? AND m.room=?
      WHERE m.id IS NULL`);
    const unavailable = [
      ...missing.all(JSON.stringify(data.room_ids), work, row.room),
      ...(data.notes_room ? missing.all(JSON.stringify(data.notes_ids), work, data.notes_room) : []),
    ].map(m=>Number(m.id));
    return unavailable.length ? {...data, unavailable} : data;
  }

  // Hydrate just the visible page. Never send message bodies from solo rooms,
  // sealed answers, full manifests or raw tool results with the work overview.
  attachRunTraces(work: string, runs: Run[]) {
    if (!runs.length) return;
    const byId = new Map(runs.map(r => [r.id,r]));
    const ids = JSON.stringify([...byId.keys()]);
    const rows = this.db.prepare(`SELECT r.id, t.root, t.parent, t.relation, t.started, t.related,
      CASE WHEN t.manifest IS NOT NULL AND r.blind_group_id IS NULL THEN (
        SELECT json_group_array(h.id) FROM json_each(t.manifest,'$.room_ids') i
        JOIN messages h ON h.id=i.value AND h.work_id=r.work_id AND h.room=r.room
        WHERE h.sender_kind='human' AND (h.id>=r.trigger_msg_id OR (t.relation='relay' AND 'msg:'||h.id=t.root))
      ) END AS human_inputs,
      json_array_length(t.manifest,'$.room_ids') AS inputs, json_array_length(t.manifest,'$.notes_ids') AS notes,
      CASE WHEN m.room='main' AND m.sender_kind='human' AND m.intent='normal' AND m.quoted_msg_id IS NULL
        AND m.fact_hashes IS NULL AND r.blind_group_id IS NULL THEN substr(m.content_md,1,120) ELSE '' END AS title,
      reply.id AS reply, json_array_length(reply.choices_json)>0 AND NOT EXISTS(SELECT 1 FROM hidden_reminders h WHERE h.message_id=reply.id) AS has_choices, reply.chosen_choice_id,
      EXISTS(SELECT 1 FROM json_each(reply.choices_json) c WHERE json_extract(c.value,'$.id') GLOB 'perm_*'
        OR json_extract(c.value,'$.id') GLOB '__retry_full*') AS permission_request
      FROM runs r LEFT JOIN run_traces t ON t.run_id=r.id
      LEFT JOIN messages m ON m.id=r.trigger_msg_id AND m.work_id=r.work_id AND m.room=r.room
      LEFT JOIN messages reply ON reply.id=(SELECT id FROM messages a WHERE a.run_id=r.id AND a.sender_kind='agent'
        AND a.room=r.room AND a.work_id=r.work_id ORDER BY id LIMIT 1)
      WHERE r.work_id=? AND r.id IN (SELECT value FROM json_each(?))`).all(work,ids);
    for (const row of rows) {
      const run = byId.get(String(row.id))!;
      run.trace = {
        root: String(row.root ?? (run.blind_group_id ? "blind:" + run.blind_group_id : "run:" + run.id)),
        relation: (row.relation ?? "history") as RunTrace["relation"],
        parent: row.parent as string | null, started: row.started as number | null,
        related: JSON.parse(String(row.related ?? "[]")),
        ...(row.human_inputs!=null && {human_inputs:JSON.parse(String(row.human_inputs))}),
        input_count: row.inputs as number | null, notes_count: row.notes as number | null,
        title: String(row.title).replace(/\s+/g," ").trim(),
        ...(row.permission_request && {permission_request:true as const}),
        reply_id: row.reply as number | null, decision: row.has_choices ? row.chosen_choice_id ? "chosen" : "pending" : null,
        supplements: [],
      };
    }
    const extras = this.db.prepare(`SELECT s.run_id,s.message_id,s.status,m.created_at FROM turn_supplements s
      JOIN messages m ON s.message_id=m.id WHERE m.work_id=? AND s.run_id IN (SELECT value FROM json_each(?))
      ORDER BY s.message_id`).all(work,ids);
    for (const s of extras) byId.get(String(s.run_id))?.trace?.supplements.push({
      id:Number(s.message_id), at:Number(s.created_at), status:s.status as RunTrace["supplements"][number]["status"],
    });
  }

  private planEvidence(work:string, ids:string[]):TaskPlan["evidence"] {
    if (!ids.length) return [];
    return this.db.prepare(`SELECT r.id,r.room,r.agent_id,r.status,r.ended_at AS at,
      (SELECT id FROM messages a WHERE a.run_id=r.id AND a.sender_kind='agent'
        AND a.room=r.room AND a.work_id=r.work_id ORDER BY id LIMIT 1) AS reply_id
      FROM runs r LEFT JOIN blind_groups g ON g.id=r.blind_group_id AND g.work_id=r.work_id
      WHERE r.work_id=? AND r.id IN (SELECT value FROM json_each(?))
        AND r.ended_at IS NOT NULL AND r.status NOT IN ${live}
        AND (r.blind_group_id IS NULL OR g.published_at IS NOT NULL)`)
      .all(work,JSON.stringify(ids)) as TaskPlan["evidence"];
  }

  planAttempt(work:string, id:string):ApiResponse<"planAttempt"> {
    // Resolve evidence again, even for a stale dialog. No message bodies or raw prompts.
    const evidence=this.taskPlan(work).evidence.find(e=>e.id===id);
    if (!evidence) throw new StoreNotFound("运行未关联或不可用");
    const run=this.getRun(id)!;
    const trigger=this.db.prepare(`SELECT id,sender_id,sender_kind FROM messages
      WHERE work_id=? AND room=? AND id=?`).get(work,run.room,run.trigger_msg_id);
    const trace=this.db.prepare("SELECT started FROM run_traces WHERE run_id=?").get(id);
    // Attached links are claims made in a reply, distinct from observed changes.
    const reply=evidence.reply_id && this.db.prepare("SELECT content_md FROM messages WHERE work_id=? AND id=?")
      .get(work,evidence.reply_id);
    const files=new Set<string>();
    if (reply) {
      const body=String(reply.content_md).replace(/(?:\x60{3}|~{3})[\s\S]*?(?:\x60{3}|~{3}|$)/g,"");
      for (const m of body.matchAll(/\]\((?:<([^<>\r\n]+)>|([^\r\n()<>]+))\)/g)) {
        const path=(m[1] ?? m[2]!).trim();
        if (/^(?:file:\/\/|\/?[a-z]:[\\/]|\/(?!\/)|\.{1,2}[\\/])/i.test(path) ||
            /^[\w\u4e00-\u9fff./\\-]+\.[a-z0-9]{1,10}$/i.test(path)) files.add(path);
      }
    }
    const snapshot=this.db.prepare(`SELECT changed_files_json,diff_summary,pruned_at FROM run_snapshots
      WHERE work_id=? AND run_id=? AND post_tree_ref IS NOT NULL`).get(work,id);
    const reviews=this.db.prepare(`SELECT reviewer_agent_id,verdict,updated_at FROM delivery_reviews
      WHERE work_id=? AND (source_run_id=? OR (source_run_id IS NULL AND source_msg_id=?))
      ORDER BY updated_at DESC`).all(work,id,evidence.reply_id);
    type Detail=ApiResponse<"planAttempt">;
    let usage=RunUsageSchema.strip().parse(JSON.parse(run.usage_json));
    if(run.agent_id==="gemini" && !usage.usage_scope && usage.input_tokens!==undefined){
      const delta=agyFallback(this.db,id,usage);
      if(delta)usage={...usage,...delta,usage_scope:"turn"};
    }
    return {
      trigger:(trigger ?? null) as Detail["trigger"], started:(trace?.started ?? null) as number|null,
      ...(run.error_text==="daemon_restart"?{recovery:recoveryItems(this.db,work,id)[0]?.decision??"pending"}:{}),
      reply_files:[...files],queued:run.started_at,usage,error:run.error_text,
      snapshot:snapshot ? {files:JSON.parse(String(snapshot.changed_files_json)),
        summary:String(snapshot.diff_summary),pruned:snapshot.pruned_at!=null} : null,
      reviews:reviews as Detail["reviews"],
    };
  }

  setChatChecks({work_id,revision,previous,mode}:ApiRequest<"setChatChecks">) {
    return this.transaction(()=>{
      const plan=this.taskPlan(work_id);
      if(!plan.goal || plan.revision!==revision || (plan.chat_checks_id??null)!==previous)
        throw new StoreConflict("计划或自动打勾设置已变化，请刷新后重试");
      this.db.prepare(`INSERT INTO plan_chat_checks(work_id,version,mode,change_id) VALUES(?,?,?,?)
        ON CONFLICT(work_id) DO UPDATE SET version=excluded.version,mode=excluded.mode,change_id=excluded.change_id`)
        .run(work_id,plan.version,mode,randomUUID());
      this.publish({type:"task_plan_changed",work_id,revision});
      return this.taskPlan(work_id);
    });
  }

  taskPlan(work:string):TaskPlan {
    if (!this.getWork(work)) throw new StoreNotFound("工作不存在");
    const entries = this.db.prepare(`SELECT revision, action_json, created_at FROM task_plan_events
      WHERE work_id=? ORDER BY revision`).all(work);
    const plan = projectPlan(work,entries.map(e=>({
      revision:Number(e.revision), at:Number(e.created_at), action:JSON.parse(String(e.action_json)) as PlanRecord,
    })));
    const policy=this.db.prepare("SELECT version,mode,change_id FROM plan_chat_checks WHERE work_id=?").get(work);
    if(policy && plan.goal){
      plan.chat_checks=policy.mode==="off"?"off":policy.mode==="ready" && policy.version===plan.version?"ready":"visible";
      plan.chat_checks_id=String(policy.change_id);
    }
    plan.evidence = this.planEvidence(work,plan.steps.flatMap(step=>step.run_ids));
    checkPlanEvidence(plan);
    const proposals=this.db.prepare(`SELECT p.message_id,p.revision,p.proposal_json,p.status,
        m.created_at,m.room,m.run_id,r.agent_id
      FROM plan_proposals p JOIN messages m ON m.id=p.message_id AND m.work_id=p.work_id
      JOIN runs r ON r.id=m.run_id AND r.work_id=p.work_id AND m.room=r.room AND r.agent_id=m.sender_id
      WHERE p.work_id=? AND m.sender_kind='agent' AND r.status='completed' AND r.blind_group_id IS NULL
        AND coalesce(r.input_msg_range,'') NOT LIKE 'plan:%'
      ORDER BY p.message_id DESC`).all(work);
    if (proposals.length) plan.proposals=proposals.map(p=>({
      message_id:Number(p.message_id),revision:Number(p.revision),proposal:PlanProposalSchema.parse(JSON.parse(String(p.proposal_json))),
      status:p.status==="pending" && p.revision!==plan.revision ? "stale" : p.status as "approved"|"rejected"|"pending",
      run_id:String(p.run_id),room:String(p.room),agent_id:String(p.agent_id),at:Number(p.created_at),
    }));
    return plan;
  }

  hasLivePlanConflict(work:string,room:string) {
    return !!this.db.prepare(`SELECT 1 FROM runs WHERE work_id=? AND room=? AND status IN ${live} LIMIT 1`).get(work,room);
  }

  recordPlanReport(work:string,revision:number,action:Extract<PlanRecord,{kind:"ai_complete"}>,room:string,agent:string) {
    return this.savePlanReports(work,revision,[action],room,agent);
  }

  recordCheckedSteps(message:Message, revision:number, selected:number[], proposal:PlanProposal) {
    const p=PlanProposalSchema.parse(proposal);
    const plan=this.taskPlan(message.work_id);
    const run=message.run_id && this.getRun(message.run_id);
    if(!run || message.sender_kind!=="agent" || message.sender_id!==run.agent_id ||
       (p.kind!=="complete" && p.kind!=="batch_complete") ||
       this.planExecutionActive(message.work_id))
      throw new StoreConflict("无法在当前执行中补交完成记录");
    const reports=(p.kind==="complete"?[p]:p.items).map(item=>{
      const step=plan.steps[item.step-1];
      if(!step || !selected.includes(item.step)) throw new StoreConflict("超出了本轮指定的步骤");
      return {kind:"ai_complete" as const,step_id:step.id,run_id:run.id,note:item.reason,wait_for_review:true};
    });
    return this.savePlanReports(message.work_id,revision,reports,message.room,run.agent_id,message.id,true);
  }

  private savePlanReports(work:string,revision:number,reports:Extract<PlanRecord,{kind:"ai_complete"}>[],room:string,agent:string,approvedReply?:number,checkOnly=false) {
    return this.transaction(()=>{
      const plan=this.taskPlan(work);
      const run=this.getRun(reports[0]!.run_id);
      const reply=this.planEvidence(work,[reports[0]!.run_id])[0];
      if (revision!==plan.revision || !run || run.blind_group_id || run.work_id!==work ||
          run.agent_id!==agent || run.room!==room || run.status!=="completed" || !reply?.reply_id ||
          (approvedReply!==undefined && reply.reply_id!==approvedReply) ||
          run.input_msg_range?.startsWith("plan:") || this.hasPermissionDeniedEvent(run.id) ||
          plan.steps.some(s=>s.run_ids.includes(run.id)))
        throw new StoreConflict("缺少本步的有效完成依据");
      // Evidence can be recorded for a chain without granting execution permission.
      const ready=new Set(plan.steps.filter(s=>planAllowsNext(s) ||
        (checkOnly && !s.paused && s.verdict==="open" && s.ai_done)).map(s=>s.id));
      const insert=this.db.prepare("INSERT INTO task_plan_events(work_id,revision,request_id,action_json,created_at) VALUES(?,?,?,?,?)");
      let previous=-1;
      for(const action of reports){
        const index=plan.steps.findIndex(s=>s.id===action.step_id);
        const step=plan.steps[index];
        if(!step || index<=previous || step.paused || step.ai_done || (step.verdict==="accepted" && approvedReply===undefined) ||
           !step.depends_on.every(id=>ready.has(id)) || run.id!==action.run_id || !action.note.trim() || action.note.length>400)
          throw new StoreConflict("步骤、依据或前置核验条件不满足，未记录 AI 完成");
        previous=index;
        if(checkOnly || !action.wait_for_review)ready.add(step.id);
        insert.run(work,++revision,"report:"+run.id+":"+step.id,JSON.stringify(action),Date.now());
      }
      this.publish({type:"task_plan_changed",work_id:work,revision});
      return this.taskPlan(work);
    });
  }

  // Ordinary requests and edits still require the proposal workflow.
  proposePlan(message:Message,revision:number,proposal:PlanProposal) {
    const value=PlanProposalSchema.parse(proposal);
    const plan=this.taskPlan(message.work_id);
    const run=message.run_id && this.getRun(message.run_id);
    if (!run || run.work_id!==plan.work_id || run.room!==message.room || run.status!=="completed" ||
        run.blind_group_id || run.input_msg_range?.startsWith("plan:") || message.sender_kind!=="agent" || message.sender_id!==run.agent_id ||
        !plan.goal || plan.revision!==revision) return false;
    if (value.kind==="add") {
      if (plan.steps.length>=50) return false;
    } else if(value.kind==="batch_complete" || value.kind==="complete"){
      if(this.hasPermissionDeniedEvent(run.id) || plan.steps.some(s=>s.run_ids.includes(run.id))) return false;
      // A batch may propose a chain. Only the user's later decision can release a gate.
      const ready=new Set(plan.steps.filter(planAllowsNext).map(s=>s.id));
      for(const item of value.kind==="batch_complete"?value.items:[value]){
        const step=plan.steps[item.step-1];
        if(!step || step.paused || step.ai_done || !step.depends_on.every(id=>ready.has(id)))return false;
        ready.add(step.id);
      }
    } else {
      const step=plan.steps[value.step-1];
      if (!step || step.paused || step.verdict==="accepted")return false;
      if (value.title===step.title && value.criteria===step.criteria) return false;
    }
    this.db.prepare("INSERT INTO plan_proposals(message_id,work_id,revision,proposal_json) VALUES(?,?,?,?)")
      .run(message.id,message.work_id,revision,JSON.stringify(value));
    this.publish({type:"message_updated",message:this.getMessage(message.work_id,message.id)});
    this.publish({type:"task_plan_changed",work_id:message.work_id,revision});
    return true;
  }

  resolvePlanProposal({work_id,message_id,revision,decision,approvals}:ApiRequest<"resolvePlanProposal">) {
    return this.transaction(()=>{
      const plan=this.taskPlan(work_id);
      const item=plan.proposals?.find(p=>p.message_id===message_id);
      if (!item || item.status!=="pending" || revision!==item.revision || revision!==plan.revision)
        throw new StoreConflict("建议已处理或计划已变化，请刷新后核对");
      const approve=decision==="approve";
      if(approvals && (!approve || !["complete","batch_complete"].includes(item.proposal.kind)))
        throw new StoreConflict("此操作不接受完成选项");
      this.db.prepare("UPDATE plan_proposals SET status=?,decided_at=? WHERE work_id=? AND message_id=? AND status='pending'")
        .run(approve?"approved":"rejected",Date.now(),work_id,message_id);
      if (!approve) {
        this.publish({type:"task_plan_changed",work_id,revision});
        return this.taskPlan(work_id);
      }
      const p=item.proposal;
      if (p.kind==="complete" || p.kind==="batch_complete") {
        const items=p.kind==="complete"?[p]:p.items;
        const selected=approvals??(p.kind==="complete"?[{step:p.step,wait_for_review:true}]:[]);
        if(!selected.length)throw new StoreConflict("请逐项确认要记录的 AI 交付");
        const reports=selected.map(choice=>{
          const source=items.find(i=>i.step===choice.step);
          const step=plan.steps[choice.step-1];
          if(!source || !step || typeof choice.wait_for_review!=="boolean")throw new StoreConflict("选择的步骤不在本次申请内");
          return {kind:"ai_complete" as const,step_id:step.id,run_id:item.run_id,note:source.reason,wait_for_review:choice.wait_for_review};
        });
        return this.savePlanReports(work_id,revision,reports,item.room,item.agent_id,message_id);
      }
      const steps=plan.steps.map(({id,title,criteria,depends_on})=>({id,title,criteria,depends_on}));
      if (p.kind==="add") steps.push({id:randomUUID(),title:p.title,criteria:p.criteria,depends_on:[]});
      else steps[p.step-1]={...steps[p.step-1]!,title:p.title,criteria:p.criteria};
      return this.updateTaskPlan({work_id,revision,request_id:randomUUID(),action:{kind:"define",goal:plan.goal,steps}});
    });
  }

  updateTaskPlan({work_id,revision,request_id,action}:ApiRequest<"updateTaskPlan">) {
    return this.transaction(()=>{
      const current = this.taskPlan(work_id);
      const event = PlanActionSchema.parse(action);
      const payload = JSON.stringify(event);
      const prior = this.db.prepare("SELECT revision,action_json FROM task_plan_events WHERE work_id=? AND request_id=?")
        .get(work_id,request_id);
      if (prior) {
        if (prior.revision!==revision+1 || prior.action_json!==payload) throw new StoreConflict("请求编号已用于另一次操作");
        return current;
      }
      if (current.revision!==revision) throw new StoreConflict("计划已更新，请刷新并核对最新记录");
      const error = planConflict(current,event);
      if (error) throw new StoreConflict(error);
      if(event.kind==="allow_next" && this.planExecutionActive(work_id))throw new StoreConflict("请先结束当前执行");
      if (event.kind==="link" && !this.planEvidence(work_id,[event.run_id]).length) {
        throw new StoreConflict("只能关联本工作内已结束、已公开的运行");
      }
      this.db.prepare(`INSERT INTO task_plan_events(work_id,revision,request_id,action_json,created_at)
        VALUES(?,?,?,?,?)`).run(work_id,revision+1,request_id,payload,Date.now());
      this.publish({type:"task_plan_changed",work_id,revision:revision+1});
      return this.taskPlan(work_id);
    });
  }

  setActualModel(id: string, model: string) {
    this.db.prepare("UPDATE runs SET actual_model_id=? WHERE id=?").run(model, id);
  }

  boardChanges(work: string): BoardChange[] {
    const row = this.db.prepare("SELECT board_changes FROM works WHERE id=?").get(work);
    return JSON.parse(String(row?.board_changes ?? "[]"));
  }

  private checkActiveCapacity(work: string) {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM blackboard_items WHERE work_id=? AND status='active'").get(work)!;
    if (Number(row.n) >= 8) throw new Error("最多 8 条生效规则，请合并或归档条目");
  }

  private bumpBoard(work: string, id: string, shortNo: number, kind: BoardChange["kind"], fields: BoardFields) {
    const now = Date.now();
    const row = this.db.prepare(`UPDATE works SET board_version=board_version+1, updated_at=?,
      board_changes=json_insert(board_changes,'$[#]',json_object('version',board_version+1,'id',?,'short_no',?,'kind',?,'created_at',?,'column_kind',?,'content',?))
      WHERE id=? RETURNING board_version`).get(now, id, shortNo, kind, now, fields.column_kind, fields.content, work);
    if (!row) throw new Error("工作不存在");
    return Number(row.board_version);
  }

  createBoardItem(input: NewItem, group: string | null = null) {
    return this.insertBoardItem(input, group, input.source_sender_id === "human");
  }

  private insertBoardItem(input: NewItem, group: string | null, active: boolean) {
    return this.transaction(() => {
      if (group !== null && (active || !this.db.prepare("SELECT 1 FROM runs WHERE work_id=? AND agent_id=? AND blind_group_id=?")
        .get(input.work_id, input.source_sender_id, group))) throw new Error("提议与盲做组不匹配");
      BoardContentSchema.parse(input.content);
      if (active) this.checkActiveCapacity(input.work_id);
      const counter = this.db.prepare("UPDATE works SET last_rule_no=last_rule_no+1 WHERE id=? RETURNING last_rule_no").get(input.work_id);
      if (!counter) throw new Error("工作不存在");
      const shortNo = Number(counter.last_rule_no);
      const id = input.id ?? randomUUID();
      const version = active ? this.bumpBoard(input.work_id, id, shortNo, "新增", input) : this.getWork(input.work_id)?.board_version;
      const now = Date.now();
      const evidenceId = input.evidence_msg_id ?? null;
      const evidence = evidenceId === null ? undefined : this.db.prepare("SELECT room, sender_id FROM messages WHERE id=? AND work_id=?")
        .get(evidenceId, input.work_id);
      const item = BlackboardItemSchema.parse({ evidence_msg_id: null, ...input, id, short_no: shortNo,
        status: active ? "active" : "proposed", introduced_in_version: version, updated_at: now,
        decided_at: active ? now : null,
        evidence_room: evidence ? String(evidence.room) : null,
        evidence_kind: evidence ? (String(evidence.sender_id) === input.source_sender_id ? "self" : "cited") : null });
      this.checkMessage(item.work_id, item.evidence_msg_id);
      this.insert("blackboard_items", { ...item, blind_group_id: group });
      if (!group) this.publish({ type: "board_changed", work_id: input.work_id });
      return item;
    });
  }

  listBlindProposals(work: string, group: string) {
    return this.db.prepare(`SELECT ${boardColumns} FROM blackboard_items WHERE work_id=? AND blind_group_id=?
      AND status='proposed' ORDER BY rowid`).all(work, group).map(row => BlackboardItemSchema.parse(row));
  }

  private noteRoom({work_id,room}:ApiRequest<"projectNotes">) {
    const work=this.getWork(work_id);
    if(!work || (room!=="main" && !work.members.includes(room))) throw new StoreNotFound("找不到当前工作或房间。");
  }

  projectNotes(input:ApiRequest<"projectNotes">) {
    this.noteRoom(input);
    return this.db.prepare(notesProjection+" ORDER BY n.updated_at DESC,n.rowid DESC").all(input.work_id,input.room) as ApiResponse<"projectNotes">;
  }

  saveProjectNote(input:ApiRequest<"saveProjectNote">) {
    const {work_id,room,note_id,revision,content,reason,category,source_msg_id}=input;
    return this.transaction(()=>{
      this.noteRoom(input);
      if(source_msg_id!==null){
        const visible=this.db.prepare(`SELECT 1 FROM messages m LEFT JOIN runs r ON r.id=m.run_id
          WHERE m.id=? AND m.work_id=? AND m.room=? AND m.intent='normal' AND m.sender_kind IN ('agent','human')
          AND m.quoted_msg_id IS NULL AND m.fact_hashes IS NULL AND m.fork_delivery IS NULL
          AND r.blind_group_id IS NULL AND coalesce(r.input_msg_range,'') NOT LIKE 'plan:%'`).get(source_msg_id,work_id,room);
        if(!visible)throw new StoreConflict("只能关联本房间仍可见的普通消息，不可引用盲答、转引、起草或受限资料。");
      }
      const now=Date.now();
      if(revision===0){
        const created=this.db.prepare(`INSERT INTO project_notes
          (note_id,work_id,room,revision,category,content,reason,source_msg_id,linked,created_at,updated_at)
          VALUES(?,?,?,1,?,?,?,?,?,?,?) ON CONFLICT(note_id) DO NOTHING`)
          .run(note_id,work_id,room,category,content,reason,source_msg_id,Number(source_msg_id!==null),now,now);
        if(!created.changes)throw new StoreConflict("这条记忆已存在，请刷新。");
      }else{
        const result=this.db.prepare(`UPDATE project_notes SET revision=revision+1,category=?,content=?,reason=?,
          source_msg_id=?,linked=?,updated_at=? WHERE note_id=? AND work_id=? AND room=? AND revision=?`)
          .run(category,content,reason,source_msg_id,Number(source_msg_id!==null),now,note_id,work_id,room,revision);
        if(!result.changes)throw new StoreConflict("这条记忆已更改或移除，请刷新后核对。");
      }
      return this.db.prepare(notesProjection+" AND n.note_id=?").get(work_id,room,note_id) as ApiResponse<"saveProjectNote">;
    });
  }

  removeProjectNote(input:ApiRequest<"removeProjectNote">) {
    this.noteRoom(input);
    const result=this.db.prepare("DELETE FROM project_notes WHERE note_id=? AND work_id=? AND room=? AND revision=?")
      .run(input.note_id,input.work_id,input.room,input.revision);
    if(!result.changes)throw new StoreConflict("这条记忆已更改或移除，请刷新后核对。");
  }

  listBoardItems(work: string) {
    return this.db.prepare(`SELECT ${boardColumns} FROM blackboard_items b WHERE b.work_id=? AND NOT EXISTS
      (SELECT 1 FROM runs r WHERE r.work_id=b.work_id AND r.blind_group_id=b.blind_group_id AND r.blind_phase IS NOT 'supplement' AND r.status IN ${live})
      ORDER BY b.rowid`).all(work).map(row => BlackboardItemSchema.parse(row));
  }

  private requireItem(work: string, id: string) {
    const row = this.db.prepare(`SELECT ${boardColumns} FROM blackboard_items WHERE work_id=? AND id=?`).get(work, id);
    if (!row) throw new StoreNotFound("黑板条目不存在");
    return BlackboardItemSchema.parse(row);
  }

  reviewProposal(work: string, id: string, decision: "confirm" | "reject") {
    return this.transaction(() => {
      const item = this.requireItem(work, id);
      if (item.status !== "proposed" && item.status !== "reconsider") throw new StoreConflict("只能审核待确认或复议中的条目");
      const pending = this.db.prepare(`SELECT 1 FROM runs WHERE work_id=? AND status IN ${live} AND blind_phase IS NOT 'supplement' AND
        blind_group_id=(SELECT blind_group_id FROM blackboard_items WHERE id=?)`).get(work, id);
      if (pending) throw new StoreConflict("盲做组尚未结束");
      const confirm = decision === "confirm";
      const now = Date.now();
      if (confirm) {
        BoardContentSchema.parse(item.content);
        this.checkActiveCapacity(work);
        const version = this.bumpBoard(work, id, item.short_no, item.status === "reconsider" ? "恢复" : "新增", item);
        this.db.prepare("UPDATE blackboard_items SET status='active',introduced_in_version=?,updated_at=?,decided_at=? WHERE id=?")
          .run(version, now, now, id);
      } else {
        // Rejecting a reconsidered rule archives it; it already left the active board when reconsideration began.
        this.db.prepare("UPDATE blackboard_items SET status='archived',updated_at=? WHERE id=?").run(now, id);
      }
      this.publish({ type: "board_changed", work_id: work });
      return this.requireItem(work, id);
    });
  }

  /** Pull an active rule out of the effective board for re-evaluation; keeps its original decision time and evidence. */
  reconsiderBoardItem(work: string, id: string) {
    return this.transaction(() => {
      const item = this.requireItem(work, id);
      if (item.status !== "active") throw new StoreConflict("只能复议生效条目");
      this.bumpBoard(work, id, item.short_no, "复议", item);
      this.db.prepare("UPDATE blackboard_items SET status='reconsider',updated_at=? WHERE id=?").run(Date.now(), id);
      this.publish({ type: "board_changed", work_id: work });
      return this.requireItem(work, id);
    });
  }

  updateBoardItem(work: string, id: string, changes: Partial<BoardFields>) {
    return this.transaction(() => {
      const previous = this.requireItem(work, id);
      const row = BlackboardItemSchema.parse({ ...previous, ...changes, updated_at: Date.now() });
      BoardContentSchema.parse(row.content);
      if (row.content === previous.content && row.column_kind === previous.column_kind) return previous;
      if (previous.status === "active") this.bumpBoard(work, id, previous.short_no, "修改", row);
      this.db.prepare("UPDATE blackboard_items SET column_kind=?,content=?,updated_at=? WHERE id=?")
        .run(row.column_kind, row.content, row.updated_at, id);
      this.publish({ type: "board_changed", work_id: work });
      return this.requireItem(work, id);
    });
  }

  archiveBoardItem(work: string, id: string) {
    return this.transaction(() => {
      const item = this.requireItem(work, id);
      if (item.status !== "active") throw new Error("只能归档生效条目");
      this.bumpBoard(work, id, item.short_no, "归档", item);
      this.db.prepare("UPDATE blackboard_items SET status='archived',updated_at=? WHERE id=?").run(Date.now(), id);
      this.publish({ type: "board_changed", work_id: work });
      return this.requireItem(work, id);
    });
  }

  deleteBoardItem(work: string, id: string) {
    return this.transaction(() => {
      const item = this.requireItem(work, id);
      if (item.status === "active") this.bumpBoard(work, id, item.short_no, "归档", item);
      this.db.prepare("DELETE FROM blackboard_items WHERE id=?").run(id);
      const remaining = this.db
        .prepare("SELECT id FROM blackboard_items WHERE work_id=? ORDER BY short_no ASC, rowid ASC")
        .all(work) as Array<{ id: string }>;
      for (let i = 0; i < remaining.length; i++) {
        this.db.prepare("UPDATE blackboard_items SET short_no=? WHERE id=?").run(-(i + 1), remaining[i]!.id);
      }
      for (let i = 0; i < remaining.length; i++) {
        this.db.prepare("UPDATE blackboard_items SET short_no=? WHERE id=?").run(i + 1, remaining[i]!.id);
      }
      this.db.prepare("UPDATE works SET last_rule_no=? WHERE id=?").run(remaining.length, work);
      this.publish({ type: "board_changed", work_id: work });
    });
  }
}
