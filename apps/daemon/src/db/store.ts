import { ReviewSchema,type Review, type Evidence } from "@myai/shared/contracts";
import { deliveryNote } from "../orchestrator/context.ts";
import { parseActions } from "../orchestrator/actions.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  MAX_AGENT_MEMORIES, RunSnapshotSchema, type RunSnapshot, type Ledger, AgentMemorySchema, type WebSocketEvent, type RunUsage, RunUsageSchema, AgentIdSchema, ChoiceSchema, BoardContentSchema, BlackboardItemSchema, MessageSchema, RunEventSchema, RunSchema, WorkAgentSessionSchema, WorkSchema,
  type BlackboardItem, type Message, type Run, type RunEvent, type Work, type WorkAgentSession,
} from "@myai/shared/contracts";

type WorkFields = Pick<Work, "work_mode" | "members" | "title" | "root_path" | "extra_roots" | "agent_overrides" | "rigor_level" | "language_mode" | "max_relay_hops" | "chat_max_responders" | "write_policy" | "auto_approve_peer_ask">;
type SessionKey = Pick<Run, "work_id" | "room" | "agent_id">;
type SessionFields = Omit<WorkAgentSession, keyof SessionKey | "last_seen_msg_id" | "updated_at">;
type NewMessage = Pick<Message, "work_id" | "room" | "sender_kind" | "sender_id" | "content_md"> &
  Partial<Omit<Message, "id" | "run_audit">>;
type NewRun = SessionKey & Pick<Run, "envelope_snapshot"> &
  Partial<Pick<Run, "id" | "trigger_msg_id" | "blind_group_id" | "blind_phase" | "access_mode" | "board_version" |
    "prompt_upto_msg_id" | "model_slug" | "effort_level">>;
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

const messageInput = MessageSchema.omit({ id: true, run_audit: true });
const messageWithAudit = `SELECT m.*, r.actual_model_id, r.input_msg_range, r.prompt_sha256
  FROM messages m LEFT JOIN runs r ON m.run_id=r.id AND m.work_id=r.work_id AND m.room=r.room`;

const deliveryJoin = `LEFT JOIN run_snapshots s ON s.run_id=m.run_id AND s.work_id=m.work_id AND s.post_tree_ref IS NOT NULL`;
const deliveryText = "coalesce(m.fork_delivery,delivery_note(s.changed_files_json,s.diff_summary))";

function readMessage({fact_hashes: _facts, fork_delivery: _inherited, actual_model_id, input_msg_range, prompt_sha256, ...row}: Record<string, unknown>) {
  return MessageSchema.parse({...row, ...(typeof row.run_id === "string" && {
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
        if (!this.db.prepare("PRAGMA table_info(blind_groups)").all().some(col => col.name === "goal_text"))
          this.db.exec("ALTER TABLE blind_groups ADD COLUMN goal_text TEXT");
        const columns = this.db.prepare("PRAGMA table_info(runs)").all();
        for (const name of ["prompt_sha256", "actual_model_id", "input_msg_range", "blind_phase"]) {
          if (!columns.some(col => col.name === name)) this.db.exec("ALTER TABLE runs ADD COLUMN " + name + " TEXT");
        }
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

  listInbox() {
    type InboxItem = {
      id: string;
      kind: "running" | "failed" | "decision" | "proposal";
      work_id: string;
      work_title: string;
      room: string;
      agent_id: string | null;
      title: string;
      detail: string;
      created_at: number;
    };
    const items: InboxItem[] = [];
    const activeRuns = this.db
      .prepare(
        `SELECT r.id, r.work_id, w.title AS work_title, r.room, r.agent_id, r.status, r.access_mode, r.started_at
         FROM runs r JOIN works w ON w.id = r.work_id
         WHERE r.status IN ('queued','starting','running') AND r.ended_at IS NULL
         ORDER BY r.started_at DESC LIMIT 20`,
      )
      .all() as { id: string; work_id: string; work_title: string; room: string; agent_id: string; status: string; access_mode: string; started_at: number }[];
    for (const r of activeRuns) {
      items.push({
        id: "run:" + r.id,
        kind: "running",
        work_id: r.work_id,
        work_title: r.work_title,
        room: r.room,
        agent_id: r.agent_id,
        title: r.status === "queued" ? "排队中" : "执行中",
        detail: r.access_mode === "write" ? "可写任务" : "只读任务",
        created_at: r.started_at,
      });
    }
    const failedRuns = this.db
      .prepare(
        `SELECT r.id, r.work_id, w.title AS work_title, r.room, r.agent_id, r.status, r.error_text, COALESCE(r.ended_at, r.started_at) AS ts
         FROM runs r JOIN works w ON w.id = r.work_id
         WHERE r.status IN ('failed','usage_limit')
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
        title: r.status === "usage_limit" ? "触及额度限制" : "执行失败",
        detail: (r.error_text ?? "").slice(0, 120),
        created_at: r.ts,
      });
    }
    const decisions = this.db
      .prepare(
        `SELECT m.id, m.work_id, w.title AS work_title, m.room, m.sender_id, m.content_md, m.created_at
         FROM messages m JOIN works w ON w.id = m.work_id
         WHERE m.choices_json IS NOT NULL AND m.choices_json != '[]' AND m.chosen_choice_id IS NULL
         ORDER BY m.created_at DESC LIMIT 15`,
      )
      .all() as { id: number; work_id: string; work_title: string; room: string; sender_id: string; content_md: string; created_at: number }[];
    for (const d of decisions) {
      items.push({
        id: "decision:" + d.id,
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
         ORDER BY b.updated_at DESC LIMIT 15`,
      )
      .all() as { id: string; work_id: string; work_title: string; source_sender_id: string; content: string; updated_at: number }[];
    for (const p of proposals) {
      items.push({
        id: "proposal:" + p.id,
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
  usageSummary(work?: string) {
    const rows = this.db.prepare("SELECT agent_id,usage_json,started_at,ended_at FROM runs" + (work ? " WHERE work_id=?" : "") + " ORDER BY started_at,rowid")
      .iterate(...(work ? [work] : []));
    const totals = new Map<string,{agent_id:string; runs:number; timing?: {output_tokens:number; duration_ms:number}; usage:RunUsage}>();
    for (const row of rows) {
      const agent_id = String(row.agent_id);
      const entry = totals.get(agent_id) ?? {agent_id,runs:0,usage:{} as RunUsage};
      entry.runs++;
      const usage = RunUsageSchema.strip().parse(JSON.parse(String(row.usage_json)));
      for (const key of ["input_tokens","cached_input_tokens","output_tokens","reasoning_tokens","cost_usd"] as const) {
        if (usage[key] !== undefined) entry.usage[key] = (entry.usage[key] ?? 0) + usage[key];
      }
      if (usage.output_tokens !== undefined && typeof row.ended_at === "number" && typeof row.started_at === "number" && row.ended_at > row.started_at) {
        entry.timing ??= { output_tokens: 0, duration_ms: 0 };
        entry.timing.output_tokens += usage.output_tokens;
        entry.timing.duration_ms += row.ended_at - row.started_at;
      }
      if (usage.resetAt) entry.usage.resetAt = usage.resetAt;
      totals.set(agent_id,entry);
    }
    return [...totals.values()];
  }

  recordUsage(run: string, usage: RunUsage) {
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
    return this.db.prepare(`UPDATE runs SET status='failed', error_text='daemon_restart', ended_at=?
      WHERE status IN ${live}`).run(Date.now()).changes;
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

  forkWork(workId: string, room: Message["room"], upto: number, title: string | undefined, suffix: string) {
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

  addMessage(input: NewMessage): Message {
    const row = messageInput.parse({ intent: "normal", mentions_json: "[]", choices_json: null,
      chosen_choice_id: null, quoted_msg_id: null, run_id: null, created_at: Date.now(), ...input });
    this.checkMessage(row.work_id, row.quoted_msg_id);
    let run_audit: Message["run_audit"];
    if (row.run_id !== null) {
      const run = this.getRun(row.run_id);
      if (run?.work_id !== row.work_id || run.room !== row.room) throw new Error("消息与运行所属房间不一致");
      const {actual_model_id, input_msg_range, prompt_sha256} = run;
      run_audit = {actual_model_id, input_msg_range, prompt_sha256};
    }
    // Carry provenance through quotes and handoffs, including a fork with no original run.
    const inherited = row.quoted_msg_id && this.db.prepare("SELECT fact_hashes FROM messages WHERE id=?").get(row.quoted_msg_id)?.fact_hashes;
    const direct = row.run_id && this.factInput(row.run_id)?.hashes;
    const hashes = [...new Set([...(direct || []), ...(typeof inherited === "string" ? JSON.parse(inherited) as string[] : [])])];
    const stored = {...row,fact_hashes:hashes.length ? JSON.stringify(hashes) : null};
    const message = { ...row, ...(run_audit && {run_audit}), id: Number(this.insert("messages", stored).lastInsertRowid) };
    this.publish({ type: "new_message", message });
    return message;
  }

  getMessage(work: string, id: number) {
    const row = this.db.prepare(messageWithAudit + " WHERE m.work_id=? AND m.id=?").get(work, id);
    if (!row) throw new StoreNotFound("消息不存在");
    return readMessage(row);
  }

  retractMessage(workId: string, room: Message["room"], messageId: number) {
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

      const toDelete = this.db
        .prepare("SELECT id, run_id FROM messages WHERE work_id=? AND room=? AND id>=? ORDER BY id ASC")
        .all(workId, room, messageId) as Array<{ id: number; run_id: string | null }>;
      const msgIds = toDelete.map((r) => r.id);
      const msgIdSet = new Set(msgIds);
      const placeholders = msgIds.map(() => "?").join(",");

      if (
        this.db
          .prepare(`SELECT 1 FROM messages WHERE work_id=? AND quoted_msg_id IN (${placeholders}) AND NOT (room=? AND id>=?) LIMIT 1`)
          .get(workId, ...msgIds, room, messageId)
      ) {
        throw new StoreConflict("该消息或后续回复已被引用至其他房间，无法撤回（可使用「从此分叉」）");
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
           WHERE work_id=? AND (trigger_msg_id IN (${placeholders}) OR id IN (SELECT run_id FROM messages WHERE work_id=? AND room=? AND id>=? AND run_id IS NOT NULL))`,
        )
        .all(workId, ...msgIds, workId, room, messageId) as Array<{ id: string; status: string; blind_group_id: string | null }>;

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

      if (runIds.length > 0) {
        const runPh = runIds.map(() => "?").join(",");
        this.db.prepare(`UPDATE messages SET run_id=NULL WHERE work_id=? AND room=? AND id>=?`).run(workId, room, messageId);
        this.db.prepare(`DELETE FROM runs WHERE work_id=? AND id IN (${runPh})`).run(workId, ...runIds);
      }

      this.db.prepare("DELETE FROM messages WHERE work_id=? AND room=? AND id>=?").run(workId, room, messageId);

      const latestRemaining = (
        this.db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM messages WHERE work_id=? AND room=?").get(workId, room) as { max_id: number }
      ).max_id;
      this.db
        .prepare("UPDATE work_agent_sessions SET provider_session_ref=NULL, last_seen_msg_id=?, updated_at=? WHERE work_id=? AND room=?")
        .run(latestRemaining, Date.now(), workId, room);

      return { content_md: target.content_md, deleted_count: msgIds.length };
    });
  }

  compactRoom(workId: string, room: Message["room"], customSummary?: string) {
    return this.transaction(() => {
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

      const all = this.listMessages(workId, room);
      let startIdx = 0;
      let prevCheckpoint: Message | null = null;
      for (let i = all.length - 1; i >= 0; i--) {
        if (all[i]!.sender_kind === "system" && all[i]!.content_md.startsWith("[上下文压缩检查点]")) {
          prevCheckpoint = all[i]!;
          startIdx = i + 1;
          break;
        }
      }
      const targetMsgs = all.slice(startIdx).filter(m => m.sender_kind !== "system");
      if (targetMsgs.length === 0) throw new StoreConflict("当前房间暂无可压缩的对话消息");

      const cleanSnippet = (s: string, max: number) => {
        const flat = s.replace(/```[\s\S]*?```/g, "[代码块]").replace(/\s+/g, " ").trim();
        return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
      };

      const prevSummaryLines = prevCheckpoint
        ? prevCheckpoint.content_md
            .split(/\r?\n/)
            .slice(1)
            .map(l => l.trim())
            .filter(Boolean)
            .join("\n")
            .slice(0, 8000)
        : "";

      let body: string;
      if (customSummary?.trim()) {
        body = `[上下文压缩检查点] 已压缩 ${targetMsgs.length} 条历史消息（底层会话已重置，后续将基于以下摘要继续）：\n\n${customSummary.trim()}`;
      } else {
        const lines: string[] = [
          `[上下文压缩检查点] 已压缩 ${targetMsgs.length} 条历史消息（底层会话已重置，完整记录保留在上方可随时回看）：`,
        ];
        if (prevSummaryLines) {
          lines.push("【前序压缩摘要继承】");
          lines.push(prevSummaryLines);
        }
        const firstHuman = targetMsgs.find(m => m.sender_kind === "human");
        const tail = targetMsgs.slice(-6);
        const picks = firstHuman && !tail.some(m => m.id === firstHuman.id) ? [firstHuman, ...tail] : tail;
        for (const m of picks) {
          lines.push(`- [${m.sender_id} #${m.id}] ${cleanSnippet(m.content_md, 260)}`);
        }
        body = lines.join("\n");
      }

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

  hasStructuredAskPeer(runId: string, target?: string): boolean {
    const rows = this.db.prepare("SELECT event_kind, payload_json FROM run_events WHERE run_id=? AND event_kind IN ('text_delta', 'message_break', 'final_text') ORDER BY seq ASC").all(runId) as Array<{ event_kind: string; payload_json: string }>;
    let deltaText = "";
    let finalText = "";
    let sawDelta = false;
    let separated = false;
    for (const row of rows) {
      let text = "";
      try {
        const parsed = JSON.parse(row.payload_json) as unknown;
        text = typeof parsed === "string"
          ? parsed
          : (parsed && typeof parsed === "object" && "text" in parsed ? String((parsed as { text?: unknown }).text ?? "") : "");
      } catch { /* ignore */ }
      if (row.event_kind === "message_break") separated = true;
      else if (row.event_kind === "final_text") finalText = text;
      else if (row.event_kind === "text_delta") {
        sawDelta = true;
        if (text) {
          deltaText += (separated && deltaText ? "\n\n" : "") + text;
          separated = false;
        }
      }
    }
    const raw = sawDelta ? deltaText : finalText;
    if (!raw.trim()) return false;
    const parsed = parseActions(raw);
    const ask = parsed.action?.ask_peer;
    if (!ask) return false;
    return target ? ask.target === target : true;
  }

  choose(work: string, id: number, choiceId: string) {
    return this.transaction(() => {
      const card = this.getMessage(work, id);
      if (card.chosen_choice_id !== null) throw new StoreConflict("此按钮卡已确认");
      const choices = ChoiceSchema.array().parse(JSON.parse(card.choices_json ?? "[]"));
      const choice = choices.find(item => item.id === choiceId);
      if (!choice) throw new Error("按钮不存在");
      this.db.prepare("UPDATE messages SET chosen_choice_id=? WHERE work_id=? AND id=?").run(choiceId, work, id);
      const message = { ...card, chosen_choice_id: choiceId };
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

  listMessages(work: string, room: Message["room"], since = 0) {
    return this.db.prepare(messageWithAudit + " WHERE m.work_id=? AND m.room=? AND m.id>? ORDER BY m.id")
      .all(work, room, since).map(readMessage);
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

  visibleFactHistory(work: string, room: string, hashes: string[], excludeTriggerId?: number | null) {
    const jsonHashes = JSON.stringify(hashes);
    const visible = this.db.prepare(messageWithAudit + ` WHERE m.work_id=? AND m.room=? AND ${factsVisible} ORDER BY m.id`)
      .all(work, room, jsonHashes).map(readMessage);
    if (room !== "main") return visible;
    const hidden = this.db.prepare(
      `SELECT m.id, m.work_id, m.room, m.intent, m.created_at, m.sender_id, m.sender_kind, src.sender_id AS source_sender
       FROM messages m LEFT JOIN messages src ON src.id=m.quoted_msg_id
       WHERE m.work_id=? AND m.room='main' AND m.intent IN ('quote','handoff')
         AND m.fact_hashes IS NOT NULL
         AND EXISTS (SELECT 1 FROM json_each(m.fact_hashes) h WHERE h.value NOT IN (SELECT value FROM json_each(?)))
       ORDER BY m.id`,
    ).all(work, jsonHashes);
    if (!hidden.length) return visible;
    const placeholders = hidden
      .filter(row => Number(row.id) !== excludeTriggerId)
      .map(row => {
        const who = row.sender_kind === "agent" ? String(row.sender_id) : String(row.source_sender ?? row.sender_id);
        return MessageSchema.parse({
          id: Number(row.id),
          work_id: String(row.work_id),
          room: "main",
          sender_id: "human",
          sender_kind: "human",
          intent: String(row.intent),
          content_md: `[缺席提示：来自 ${who} 的已公开首答/递交（消息 #${row.id}）因包含仅限受信引擎可见的事实，本轮未向混合可信圆桌共享；请勿将剩余材料视为完整对质]`,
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
        turns_since_full_board=?,updated_at=? WHERE work_id=? AND room=? AND agent_id=?`)
        .run(row.provider_session_ref, row.cwd, row.last_injected_board_version, row.turns_since_full_board,
          row.updated_at, row.work_id, row.room, row.agent_id);
      return row;
    });
  }

  createRun(input: NewRun) {
    checkRoom(input);
    const row = RunSchema.parse({ id: randomUUID(), trigger_msg_id: null, blind_group_id: null, access_mode: "read",
      board_version: this.getWork(input.work_id)?.board_version, prompt_upto_msg_id: null, model_slug: null, effort_level: null,
      prompt_sha256: null, actual_model_id: null, input_msg_range: null, ...input, status: "queued", error_text: null, usage_json: "{}", started_at: Date.now(), ended_at: null });
    this.checkMessage(row.work_id, row.trigger_msg_id, row.room);
    if (row.prompt_upto_msg_id) this.checkMessage(row.work_id, row.prompt_upto_msg_id, row.room);
    this.insert("runs", row);
    this.publish({ type: "run_status", work_id: row.work_id, room: row.room, run_id: row.id, status: row.status,
      ...(row.blind_group_id && { blind_group_id: row.blind_group_id }) });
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
    return this.db.prepare("SELECT id,room,substr(content_md,1,160) AS summary FROM messages WHERE work_id=? AND chosen_choice_id IS NULL AND json_array_length(choices_json)>0 ORDER BY id DESC LIMIT 3")
      .all(work).map(row=>({id:Number(row.id),room:String(row.room),summary:String(row.summary)}));
  }
  reviews(work:string) {
    return this.db.prepare("SELECT * FROM delivery_reviews WHERE work_id=? ORDER BY updated_at DESC,rowid DESC").all(work).map(r=>this.readReview(r));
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
    const entry:Evidence={id:randomUUID(),status:"valid",provenance:verdict ? "ai_tool":"reported",label:summary || "No verdict",detail:summary};
    const evidence:Evidence[]=JSON.parse(r.evidence_json);
    const supported=dependencies.every(id=>evidence.some(e=>e.id===id && e.status==="valid"));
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
      const {fact_hashes: _facts, fork_delivery: _inherited,...messageFields} = row;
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
    const rows = this.db.prepare(`SELECT g.id, g.published_at, r.agent_id, r.trigger_msg_id,
      r.id AS latest_run_id, r.status FROM blind_groups g JOIN runs r ON r.blind_group_id=g.id AND r.work_id=g.work_id
      WHERE g.work_id=? AND NOT EXISTS (SELECT 1 FROM runs later WHERE later.work_id=r.work_id
        AND later.blind_group_id=r.blind_group_id AND later.agent_id=r.agent_id AND later.rowid>r.rowid)
      ORDER BY g.rowid,r.trigger_msg_id`).all(work);
    type Group = import("@myai/shared/contracts").ApiResponse<"listBlindGroups">[number];
    const groups = new Map<string, Group>();
    for (const row of rows) {
      const id = String(row.id);
      const group = groups.get(id) ?? { id, published: row.published_at !== null, members: [] };
      group.members.push({ agent_id: String(row.agent_id), trigger_msg_id: Number(row.trigger_msg_id),
        latest_run_id: String(row.latest_run_id), status: row.status as Run["status"] });
      groups.set(id, group);
    }
    return [...groups.values()];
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
      quote(runs[0].trigger_msg_id!, ["[盲答首轮] " + material.question, ...missing.map(name => "未提交：" + name)].join("\n"));
      const published: Array<{ message_id: number; agent_id: Run["agent_id"]; content_md: string }> = [];
      for (const run of latest.values()) {
        if (run.status !== "completed") continue;
        const row = this.db.prepare("SELECT id,content_md FROM messages WHERE run_id=? AND sender_kind='agent'").get(run.id);
        if (!row) throw new StoreConflict("首答消息缺失");
        const mainMsg = quote(Number(row.id), "> [" + run.agent_id + " #" + row.id + "]\n" + row.content_md);
        published.push({ message_id: mainMsg.id, agent_id: run.agent_id, content_md: String(row.content_md) });
      }
      this.db.prepare("UPDATE blind_groups SET published_at=? WHERE id=? AND work_id=?").run(Date.now(), group, work);
      return published;
    });
  }

  publishBlind(work: string, group: string) {
    this.publishBlindWithDetails(work, group);
    return null;
  }

  listRuns(work: string) {
    return this.db.prepare(`
      SELECT * FROM (
        SELECT * FROM runs WHERE work_id=? AND status IN ${live}
        UNION ALL
        SELECT * FROM (
          SELECT * FROM runs WHERE work_id=? AND status NOT IN ${live}
          ORDER BY started_at DESC LIMIT 50
        )
      ) ORDER BY started_at DESC
    `).all(work, work).map(row => RunSchema.parse(row));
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

  setRunPrompt(id: string, snapshot: string, upto: number | null, version: number, hash: string, range: string) {
    this.db.prepare("UPDATE runs SET board_version=?,envelope_snapshot=?,prompt_upto_msg_id=?,prompt_sha256=?,input_msg_range=?,actual_model_id=NULL WHERE id=? AND ended_at IS NULL")
      .run(version, snapshot, upto, hash, range, id);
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
