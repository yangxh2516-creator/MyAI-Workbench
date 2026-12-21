CREATE TABLE IF NOT EXISTS works (
  work_mode TEXT NOT NULL DEFAULT 'standard',
  members_json TEXT NOT NULL DEFAULT '[]',
  last_rule_no INTEGER NOT NULL DEFAULT 0,
  board_changes TEXT NOT NULL DEFAULT '[]', -- 按版本记录生效条目变化（含物理删除）
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  root_path TEXT,                       -- Windows 路径；可为 NULL（纯讨论模式）
  extra_roots_json TEXT NOT NULL DEFAULT '[]', -- 附加工作目录列表（支持多文件夹/跨盘）
  agent_overrides_json TEXT NOT NULL DEFAULT '{}', -- 按工作独立的引擎模型与思考强度覆盖
  rigor_level TEXT NOT NULL DEFAULT 'L1',        -- 'L0'(快问，不注入黑板) | 'L1'(常规，注入黑板)
  language_mode TEXT NOT NULL DEFAULT 'auto',    -- 'auto' | 'zh-CN' | 'en'
  max_relay_hops INTEGER,                        -- 单工作覆盖：NULL=跟随全局
  chat_max_responders INTEGER,                   -- 单工作覆盖：NULL=跟随全局
  write_policy TEXT NOT NULL DEFAULT 'read_only',-- 'read_only' | 'workspace_write' | 'full_access'
  auto_approve_peer_ask INTEGER NOT NULL DEFAULT 0, -- 1=自动按推荐去向批准定向求助
  board_version INTEGER NOT NULL DEFAULT 0,
  fork_source_work_id TEXT,             -- 分叉来源工作 ID（可选）
  fork_source_room TEXT,                -- 分叉来源房间（可选）
  fork_source_msg_id INTEGER,           -- 分叉来源消息 ID（可选）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  room TEXT NOT NULL DEFAULT 'main',    -- 'main'(公共圆桌) | <agent_id>（该 Agent 的独立单间）
  sender_id TEXT NOT NULL,              -- 'human' | <agent_id> | 'system'
  sender_kind TEXT NOT NULL,            -- 'human' | 'agent' | 'system'
  intent TEXT NOT NULL DEFAULT 'normal',         -- 'normal' | 'redline' | 'proposal' | 'red_team' | 'pushback' | 'decision' | 'quote'
  content_md TEXT NOT NULL,             -- 展示用文本（已做远端→Windows 路径回写）；原始输出保存在 run_events
  fact_hashes TEXT,
  progress_json TEXT,                   -- 公开进度，独立于正式答复
  fork_delivery TEXT,                   -- 分叉时复制的交付摘要，与原工作运行独立
  mentions_json TEXT NOT NULL DEFAULT '[]',
  choices_json TEXT,                    -- 可选点选按钮 [{"id":"a","label":"..."}]
  chosen_choice_id TEXT,
  quoted_msg_id INTEGER REFERENCES messages(id), -- intent='quote' 时指向被引用的单间源消息
  run_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(work_id, room, id);
CREATE INDEX IF NOT EXISTS idx_messages_run_reply ON messages(run_id,id) WHERE sender_kind='agent';

-- Notes are curated by the user in one work and room. Withdrawing the
-- source disables quotation without deleting a separately written note.
CREATE TABLE IF NOT EXISTS project_notes (
  note_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  room TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  reason TEXT NOT NULL,
  source_msg_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  linked INTEGER NOT NULL CHECK(linked IN(0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_notes_room ON project_notes(work_id,room,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_notes_source ON project_notes(source_msg_id);

CREATE TABLE IF NOT EXISTS blackboard_items (
  short_no INTEGER NOT NULL,
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  column_kind TEXT NOT NULL,            -- 'goal_redline' | 'role_division' | 'lessons_learned'
  content TEXT NOT NULL,
  source_sender_id TEXT NOT NULL,
  blind_group_id TEXT,                   -- 提议来源组；证据消息可以是另一条消息
  evidence_msg_id INTEGER,
  status TEXT NOT NULL DEFAULT 'active',         -- 'proposed' | 'active' | 'archived' | 'reconsider'
  introduced_in_version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  decided_at INTEGER,                    -- 最近一次拍板生效时间（复议期间保留）
  evidence_room TEXT,                    -- 依据消息所在房间
  evidence_kind TEXT                     -- 'self'（提案方自述）| 'cited'（引用他人消息）| NULL
);

-- 按 (work_id, room, agent_id) 三元组隔离会话：
-- 保证不同工作不串记忆，且公共圆桌的对质过程不污染各自单间的底层会话。
CREATE TABLE IF NOT EXISTS work_agent_sessions (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  room TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  provider_session_ref TEXT,            -- 各 CLI 原生 session_id / thread_id；NULL 表示下一轮新建
  cwd TEXT,                             -- v2：创建该会话时 Agent 侧实际使用的工作目录（Claude 续聊必须同目录）
  last_seen_msg_id INTEGER NOT NULL DEFAULT 0,   -- 该 Agent 在该房间成功扫描的最大消息 ID
  last_injected_board_version INTEGER NOT NULL DEFAULT 0,
  turns_since_full_board INTEGER NOT NULL DEFAULT 0, -- v2：距上次完整注入黑板的轮数（§4.4）
  notes_digest TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (work_id, room, agent_id)
);

CREATE TABLE IF NOT EXISTS session_fact_policy (
  work_id TEXT NOT NULL, room TEXT NOT NULL, agent_id TEXT NOT NULL, signature TEXT NOT NULL,
  PRIMARY KEY (work_id, room, agent_id),
  FOREIGN KEY (work_id, room, agent_id) REFERENCES work_agent_sessions ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS blind_groups (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  board_text TEXT NOT NULL,
  goal_text TEXT,
  board_version INTEGER NOT NULL,
  delivery_ref TEXT,
  attachment_hashes TEXT NOT NULL,
  allow_unenforced INTEGER NOT NULL,
  published_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_blind_groups_work ON blind_groups(work_id);

CREATE TABLE IF NOT EXISTS run_fact_inputs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL, fact_hashes TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  room TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  trigger_msg_id INTEGER REFERENCES messages(id),
  blind_group_id TEXT,                  -- v2：背靠背派发组 ID；同组运行互不可见、共用同一黑板版本
  blind_phase TEXT,                     -- NULL for ordinary and legacy runs
  access_mode TEXT NOT NULL DEFAULT 'read', -- v2：'read' | 'write'，由驱动映射为 CLI 原生权限参数
  board_version INTEGER NOT NULL DEFAULT 0, -- v2：本次注入的黑板版本
  prompt_upto_msg_id INTEGER,           -- v2：本次扫描到的最大消息 ID（成功后写回游标）
  model_slug TEXT,
  effort_level TEXT,                    -- 'low' | 'medium' | 'high'
  envelope_snapshot TEXT NOT NULL,      -- 本次实际注入的置顶信封原文；L0 时存空字符串 ''
  status TEXT NOT NULL,                 -- 'queued' | 'starting' | 'running' | 'completed' | 'merged' | 'stopped' | 'failed' | 'usage_limit'
  error_text TEXT,
  usage_json TEXT NOT NULL DEFAULT '{}',
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

-- Keep only the latest room result, starting at upgrade. Never replay old runs into the inbox.
CREATE TABLE IF NOT EXISTS inbox_room_results (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  room TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  PRIMARY KEY(work_id,room)
);
CREATE INDEX IF NOT EXISTS idx_live_room ON runs(work_id,room) WHERE ended_at IS NULL;

-- A check records the human's observation only. It never replays a run.
CREATE TABLE IF NOT EXISTS run_recovery (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK (phase IN ('unknown','queued','starting','running')),
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','has_result','no_result','checked')),
  revision INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_restart_work ON runs(work_id) WHERE status='failed' AND error_text='daemon_restart';

-- Locate the exact request in the original run, even for repeated targets.
CREATE TABLE IF NOT EXISTS dispatch_cards (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 7)
);

-- Only validated dispatch edges. No text, prompts or paths are duplicated here.
CREATE TABLE IF NOT EXISTS run_traces (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  root TEXT NOT NULL, relation TEXT NOT NULL, parent TEXT,
  started INTEGER, manifest TEXT, related TEXT NOT NULL DEFAULT '[]'
);

-- The plan is local to this work. Only explicit human actions enter its
-- journal. A version changes with the definition, a revision with each action.
CREATE TABLE IF NOT EXISTS task_plan_events (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  action_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(work_id,revision),
  UNIQUE(work_id,request_id)
);
-- Separate from the event journal so changing disclosure never advances
-- the plan, invalidates pending proposals or stops an active execution.
CREATE TABLE IF NOT EXISTS plan_chat_checks (
  work_id TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('visible','ready','off')),
  change_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plan_proposals (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  proposal_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS plan_proposals_work ON plan_proposals(work_id,revision);
CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  event_kind TEXT NOT NULL,             -- 'raw' | 'context_compaction' | 'turn_started' | 'warning' | 'message_break' | 'final_text' | 'text_delta' | 'tool_call' | 'tool_result' | 'permission_denied' | 'error' | 'usage_limit' | 'session_ref'
  payload_json TEXT NOT NULL,           -- 'raw' 保存未解析的原始行，便于排查与补录 fixture
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_group ON blackboard_items(work_id, blind_group_id, status);
CREATE INDEX IF NOT EXISTS idx_runs_reset ON runs(agent_id,started_at DESC) WHERE instr(usage_json,'"resetAt"')>0;
CREATE INDEX IF NOT EXISTS idx_runs_group ON runs(work_id, blind_group_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_events_seq ON run_events(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_run_session_ref ON run_events(run_id, seq) WHERE event_kind='session_ref';

CREATE TABLE IF NOT EXISTS agent_memories (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 200),
  fact_hashes TEXT,
  source_work_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(agent_id, content)
);

CREATE TABLE IF NOT EXISTS agent_auth_resets (
  agent_id TEXT PRIMARY KEY,
  verified_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS run_snapshots (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  root_path TEXT NOT NULL, base_head TEXT, pre_tree_ref TEXT NOT NULL, post_tree_ref TEXT,
  changed_files_json TEXT NOT NULL DEFAULT '[]', diff_summary TEXT NOT NULL DEFAULT '',
  backup_ref TEXT, pruned_at INTEGER, pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_work ON run_snapshots(work_id,created_at DESC);

CREATE TABLE IF NOT EXISTS delivery_reviews (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  source_run_id TEXT, source_msg_id INTEGER, author_agent_id TEXT, reviewer_agent_id TEXT NOT NULL, review_run_id TEXT UNIQUE,
  focus_notes TEXT NOT NULL, target_ref TEXT, target_base_head TEXT, changed_files_json TEXT NOT NULL, env_check_status TEXT NOT NULL,
  env_check_detail TEXT NOT NULL, env_checked_head TEXT, env_worktree_clean INTEGER, verdict TEXT NOT NULL,
  verdict_summary TEXT NOT NULL, same_vendor_warning INTEGER NOT NULL, evidence_json TEXT NOT NULL, history_json TEXT NOT NULL,
  retract_reason TEXT, retracted_by TEXT, retracted_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_reviews_work ON delivery_reviews(work_id,updated_at DESC);

-- Inputs appended after the prompt was frozen. Keep the original run id for
-- audit even if a later retraction removes the run's reply.
CREATE TABLE IF NOT EXISTS turn_supplements (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','unknown'))
);
CREATE INDEX IF NOT EXISTS supplements_by_run ON turn_supplements(run_id, message_id);

CREATE TABLE IF NOT EXISTS plan_drafts (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  result TEXT
);
CREATE TABLE IF NOT EXISTS legacy_draft_messages (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS decision_cards (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  card TEXT NOT NULL,
  due INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decision_due ON decision_cards(due) WHERE due IS NOT NULL;
CREATE TABLE IF NOT EXISTS hidden_reminders (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
);
