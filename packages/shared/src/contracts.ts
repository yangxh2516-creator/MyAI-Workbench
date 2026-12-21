import {reportSchema} from "./proofs.ts";
export * from "./proofs.ts";
import { z } from "zod";
import { EffortSchema, ProviderCapabilitiesSchema } from "./capabilities.ts";

const id = z.string().min(1);
const count = z.int().nonnegative();
const msgId = z.int().positive();
const text = z.string().trim().min(1);
export const AgentIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{1,23}$/, "非法的 Agent ID")
  .refine(id => !/^(main|all|human|system|con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id), "保留标识符不可作为 Agent ID");
export const DriverKindSchema = z.enum(["claude", "codex", "gemini", "openai-api"]);
const room = z.union([z.literal("main"), AgentIdSchema]);
const sender = z.union([z.enum(["human", "system"]), AgentIdSchema]);
const rigor = z.enum(["L0", "L1"]);
export const WorkModeSchema = z.enum(["standard","chat","autonomous"]);
export const WritePolicySchema = z.enum(["read_only", "workspace_write", "full_access"]);
export type WritePolicy = z.infer<typeof WritePolicySchema>;
export const GEMINI_PINNED_EFFORT_RE = /-(minimal|low|medium|high|xhigh|max)$/i;
export type PinnedGeminiEffort = "minimal" | z.infer<typeof EffortSchema>;
export function parsePinnedGeminiEffort(model?: string | null): PinnedGeminiEffort | null {
  const m = model?.trim().match(GEMINI_PINNED_EFFORT_RE);
  return m ? (m[1]!.toLowerCase() as PinnedGeminiEffort) : null;
}
const language = z.enum(["auto", "zh-CN", "en"]);
const humanIntent = z.enum(["normal", "redline", "proposal", "red_team", "decision"]);
const intent = z.union([humanIntent, z.enum(["quote", "pushback", "handoff"])]);
const column = z.enum(["goal_redline", "role_division", "lessons_learned"]);
const access = z.enum(["read", "write"]);
const runStatus = z.enum(["queued", "starting", "running", "completed", "merged", "stopped", "failed", "usage_limit"]);
export const ChoiceSchema = z.strictObject({ id, label: text });
const choices = z.array(ChoiceSchema).nonempty().refine(
  items => new Set(items.map(item => item.id)).size === items.length, "按钮 ID 必须唯一",
);
export const BoardContentSchema = text.refine(s => [...s].length <= 120, "条目限 120 字，请合并或归档规则");
export const DefaultBoardRuleSchema = z.strictObject({ column_kind: column, content: BoardContentSchema });
export type DefaultBoardRule = z.infer<typeof DefaultBoardRuleSchema>;
const proposal = z.strictObject({ column_kind: column, content: BoardContentSchema, evidence_msg_id: msgId.optional() });

const personaFields = z.strictObject({ enabled: z.boolean(), persona: z.string().trim().refine(s => [...s].length <= 500),
  chattiness: z.enum(["quiet","balanced","active"]) });
export const AgentPersonaSchema = personaFields.extend({ enabled: personaFields.shape.enabled.default(false),
  persona: personaFields.shape.persona.default(""), chattiness: personaFields.shape.chattiness.default("balanced") });
export type AgentPersona = z.infer<typeof AgentPersonaSchema>;
const memoryContent = text.refine(s => [...s].length <= 200, "记忆限 200 字");
export const MAX_AGENT_MEMORIES = 200;
export const AgentMemorySchema = z.strictObject({ id, agent_id: AgentIdSchema, content: memoryContent,
  source_work_id: id.nullable(), created_at: count, updated_at: count });

const QuestionSchema = z.strictObject({
  mode:z.enum(["suggestion","important","required"]),
  question:text.max(400), recommended:id.max(64).optional(), reason:text.max(400).optional(),
  topic:z.enum(["layout","implementation","testing"]).optional(),
});
export const DecisionCardSchema=QuestionSchema.extend({
  deadline:count.nullable(), state:z.enum(["waiting","paused","human","automatic"]),
  answer:z.string().max(4000).optional(), decided_at:count.optional(),
});
export type DecisionCard=z.infer<typeof DecisionCardSchema>;

const proposalStep=z.int().min(1).max(50);
const delivery=z.strictObject({step:proposalStep,reason:text.max(400)});
const ordered=(items:{step:number}[])=>items.every((v,i)=>!i || items[i-1]!.step<v.step);
const approvalSteps=z.array(z.strictObject({step:proposalStep,wait_for_review:z.boolean()})).min(1).max(50).refine(ordered);
export type ApprovalSteps=z.infer<typeof approvalSteps>;
const updateFields={title:text.max(120),criteria:z.string().trim().max(300),reason:text.max(400)};
export const PlanProposalSchema=z.discriminatedUnion("kind",[
  delivery.extend({kind:z.literal("complete")}),
  z.strictObject({kind:z.literal("batch_complete"),items:z.array(delivery).min(1).max(50).refine(ordered)}),
  z.strictObject({kind:z.literal("edit"),step:proposalStep,...updateFields}),
  z.strictObject({kind:z.literal("add"),...updateFields}),
]);
export type PlanProposal=z.infer<typeof PlanProposalSchema>;

export const MyAiActionSchema = z.strictObject({
  review_verdict: z.strictObject({verdict:z.enum(["approved","changes_requested"]),summary:text.max(4000),evidence_ids:z.array(id).max(64).optional()}).optional(),
  chat_memory_add: z.array(memoryContent).max(2).optional(),
  handoff_to_main: z.strictObject({
    summary: text.refine(s => [...s].length <= 1200, "递交摘要限 1200 字"),
    excerpt: text.refine(s => [...s].length <= 1500, "附带原文摘录限 1500 字").optional(),
    targets: z.array(AgentIdSchema).optional(), need_human: z.boolean().optional(),
  }).optional(),
  ask_peer: z.strictObject({
    target: AgentIdSchema,
    reason: text.refine(s => [...s].length <= 300, "求助理由限 300 字"),
    question: text.refine(s => [...s].length <= 2400, "求助问题限 2400 字"),
    recommended_room: z.enum(["solo", "main"]).optional(),
  }).optional(),
  plan_proposal:PlanProposalSchema.optional(),
  plan_delivery:z.array(z.strictObject({step:proposalStep,title:text.max(120),
    delivery:text.max(180),verification:text.max(180)})).min(1).max(8).refine(ordered).optional(),
  blackboard_proposals: z.array(proposal).nonempty().optional(),
  question: QuestionSchema.optional(),
  choices: choices.optional(),
  pushback: z.strictObject({ reason: text, choices }).optional(),
}).refine(v=>!(v.plan_proposal || v.plan_delivery) || Object.keys(v).length===1,"任务建议必须独立提交")
  .refine(value => Object.values(value).some(Boolean), "动作块至少需要一个动作");
export type MyAiAction = z.infer<typeof MyAiActionSchema>;

// Keep SQLite's TEXT representation while checking the serialized payload.
function jsonText(schema: z.ZodType) {
  return z.string().refine(value => {
    try {
      return schema.safeParse(JSON.parse(value)).success;
    } catch {
      return false;
    }
  }, "JSON 字段格式不正确");
}

export const EvidenceSchema = z.strictObject({
  id, provenance:z.enum(["system_exec","ai_tool","reported"]), label:text, status:z.enum(["valid","retracted"]),
  env:id.optional(), commit:id.nullable().optional(), command:id.optional(), started_at:count.optional(), ended_at:count.optional(),
  timed_out:z.boolean().optional(), exit_code:z.int().nullable().optional(), output_sha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  source_groups:z.record(z.string(),z.string()).optional(),receipt_ids:z.array(id).optional(),
  detail:z.string().optional(), retract_reason:id.optional(), retracted_by:id.optional(), retracted_at:count.optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;
export const ReviewSchema = z.strictObject({
  id,work_id:id,source_run_id:id.nullable(),source_msg_id:msgId.nullable(),author_agent_id:AgentIdSchema.nullable(),
  reviewer_agent_id:AgentIdSchema,review_run_id:id.nullable(),focus_notes:z.string(),target_ref:id.nullable(),target_base_head:id.nullable().optional(),changed_files_json:jsonText(z.array(id)),
  env_check_status:z.enum(["verified","waiting_env","unverified"]),env_check_detail:z.string(),env_checked_head:id.nullable(),env_worktree_clean:z.boolean().nullable(),
  verdict:z.enum(["pending","approved","changes_requested","waiting_env","needs_reconfirm","retracted","superseded"]),
  verdict_summary:z.string(),same_vendor_warning:z.boolean(),evidence_json:jsonText(z.array(EvidenceSchema)),history_json:jsonText(z.array(z.json())),
  retract_reason:id.nullable(),retracted_by:id.nullable(),retracted_at:count.nullable(),created_at:count,updated_at:count,
});
export type Review = z.infer<typeof ReviewSchema>;
// Undefined is the legacy wire format. Null is meaningful for an unborn Git branch.
export function reviewBaseHead(review:Review) {
  return review.target_base_head===undefined ? review.target_ref : review.target_base_head;
}

export const WorkAgentOverrideSchema = z.strictObject({
  model: z.string().trim().min(1).max(160).nullable().optional(),
  effort: EffortSchema.nullable().optional(),
});
export type WorkAgentOverride = z.infer<typeof WorkAgentOverrideSchema>;

export const WorkSchema = z.strictObject({
  work_mode: WorkModeSchema, members: z.array(AgentIdSchema).min(1).refine(ids => new Set(ids).size === ids.length), id, title: text, root_path: id.nullable(),
  extra_roots: z.array(id).max(16).optional(),
  agent_overrides: z.record(AgentIdSchema, WorkAgentOverrideSchema).optional(),
  rigor_level: rigor, language_mode: language,
  max_relay_hops: z.int().min(1).max(50).nullable().optional(),
  chat_max_responders: z.int().min(1).max(10).nullable().optional(),
  write_policy: WritePolicySchema.optional(),
  auto_approve_peer_ask: z.boolean().optional(),
  board_version: count, created_at: count, updated_at: count,
  fork_source_work_id: id.nullable().optional(),
  fork_source_room: room.nullable().optional(),
  fork_source_msg_id: msgId.nullable().optional(),
});
const runAuditFields = {
  prompt_sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(), actual_model_id: id.nullable(), input_msg_range: id.nullable(),
};
export const MessageSchema = z.strictObject({
  id: msgId, work_id: id, room, sender_id: sender, sender_kind: z.enum(["human", "agent", "system"]),
  intent, content_md: z.string(), mentions_json: jsonText(z.array(z.union([AgentIdSchema, z.literal("all")]))),
  has_plan_proposal:z.literal(true).optional(),
  source_restricted:z.literal(true).optional(),
  decision_card:DecisionCardSchema.optional(),
  reminder_hidden:z.literal(true).optional(),
  work_progress:z.array(z.string()).optional(),
  choices_json: jsonText(z.array(ChoiceSchema)).nullable(), chosen_choice_id: id.nullable(),
  run_audit: z.strictObject({ ...runAuditFields, display_input_range: id.optional(), legacy_success_output: z.literal(true).optional() }).optional(),
  steering: z.strictObject({
    run_id: id, agent_id: AgentIdSchema, status: z.enum(["pending", "accepted", "unknown"]),
  }).optional(),
  quoted_msg_id: msgId.nullable(), run_id: id.nullable(), created_at: count,
});
export const BlackboardItemSchema = z.strictObject({
  id, short_no: z.int().positive(), work_id: id, column_kind: column, content: text, source_sender_id: sender,
  evidence_msg_id: msgId.nullable(), status: z.enum(["proposed", "active", "archived", "reconsider"]),
  introduced_in_version: count, updated_at: count,
  // When the item was last confirmed into the active board (kept while under reconsideration).
  decided_at: count.nullable().optional(),
  // Room holding the evidence message, and whether it was written by the proposer itself ("self") or someone else ("cited").
  evidence_room: room.nullable().optional(),
  evidence_kind: z.enum(["self", "cited"]).nullable().optional(),
});
export const WorkAgentSessionSchema = z.strictObject({
  work_id: id, room, agent_id: AgentIdSchema, provider_session_ref: id.nullable(),
  cwd: id.nullable(), last_seen_msg_id: count, last_injected_board_version: count,
  turns_since_full_board: count, updated_at: count, notes_digest: z.string().nullable().optional(),
});
export const RunUsageSchema = z.strictObject({
  usage_scope: z.literal("turn").optional(),
  auth_channel: z.enum(["subscription", "api"]).optional(),
  // Total provider input, including tokens read from or written to its prompt cache.
  input_tokens: count.optional(), cached_input_tokens: count.optional(), output_tokens: count.optional(),
  reasoning_tokens: count.optional(), context_tokens: count.optional(), context_window: count.optional(),
  cost_usd: z.number().nonnegative().optional(), estimated_cost_usd: z.number().nonnegative().optional(),
  resetAt: id.optional(), subscription_reset_at: id.optional(),
});
export type RunUsage = z.infer<typeof RunUsageSchema>;
export const CodexAuthModeSchema = z.enum(["subscription", "api_first", "subscription_first", "api_only"]);
export type CodexAuthMode = z.infer<typeof CodexAuthModeSchema>;
const codexAuthFields = {
  mode: CodexAuthModeSchema,
  api_budget_usd: z.number().min(0).max(10000),
  api_reserve_usd: z.number().min(0).max(1000),
  pause_on_unknown_usage: z.boolean(),
  budget_reset_at: count,
};
export const CodexAuthPatchSchema = z.strictObject(codexAuthFields).partial();
export const CodexAuthConfigSchema = z.strictObject({
  mode: codexAuthFields.mode.default("subscription"),
  api_budget_usd: codexAuthFields.api_budget_usd.default(25),
  api_reserve_usd: codexAuthFields.api_reserve_usd.default(2),
  pause_on_unknown_usage: codexAuthFields.pause_on_unknown_usage.default(true),
  budget_reset_at: codexAuthFields.budget_reset_at.default(0),
});
export type CodexAuthConfig = z.infer<typeof CodexAuthConfigSchema>;
export const CodexAuthStatusSchema = z.strictObject({
  config: CodexAuthConfigSchema,
  active_channel: z.enum(["subscription", "api", "paused"]),
  fallback_reason: z.string().nullable(),
  api_key_configured: z.boolean(),
  api_key_source: z.enum(["secret", "env", "none"]),
  api_key_storage: z.enum(["plain", "dpapi", "locked"]).optional(),
  api_key_masked: z.string().nullable(),
  api_can_protect: z.boolean().optional(),
  api_spent_usd: z.number().nonnegative(),
  api_effective_limit_usd: z.number().nonnegative(),
  api_runs: count,
  api_paused_reason: z.string().nullable(),
  subscription_reset_at: id.nullable(),
  api_home: z.string().optional(),
});
export type CodexAuthStatus = z.infer<typeof CodexAuthStatusSchema>;
const agentKey = z.strictObject({ agent_id: AgentIdSchema });
export const ModelSchema = z.strictObject({ id, label: text, efforts: z.array(EffortSchema).optional() });
export const AuthSchema = z.strictObject({ kind: ProviderCapabilitiesSchema.shape.authKind, configured: z.boolean(),
  source: z.enum(["env","secret","cli","none"]), masked_hint: z.string().nullable(),
  storage:z.enum(["plain","dpapi","locked"]).optional(), can_protect:z.boolean().optional() });
export const AgentSettingsPatchSchema = z.strictObject({
  allowWorkspaceFiles:z.boolean().optional(),
  allowClientPlugins:z.boolean().optional(),
  label: text.optional(), allowAutoParticipate: z.boolean().optional(),
  command: text.optional(),
  enabled: z.boolean().optional(), defaultModel: text.nullable().optional(),
  defaultEffort: EffortSchema.nullable().optional(),
  models: z.array(ModelSchema).refine(models => new Set(models.map(m => m.id)).size === models.length, "模型 ID 必须唯一").optional(),
  codexAuth: CodexAuthPatchSchema.optional(),
});
export const FactCardsSchema = z.array(z.strictObject({
  text: z.string().trim().min(1).refine(value => [...value].length <= 80, "每条事实最多 80 字"),
  visibility: z.enum(["trusted_only", "public"]).default("trusted_only"),
})).max(10, "事实卡最多 10 条").refine(cards => cards.reduce((n, card) => n + [...card.text].length, 0) <= 400,
  "事实卡合计最多 400 字");
export type FactCard = z.output<typeof FactCardsSchema>[number];
const endpointDigest = z.string().regex(/^[0-9a-f]{64}$/);
const preferenceFields = z.strictObject({
  factCards: FactCardsSchema,
  onboardingCompleted: z.boolean(),
  uiAccent: z.enum(["terracotta","pine","cobalt","ink"]),
  uiFont: z.enum(["system","inter","yahei","serif","mono","custom"]),
  uiCustomFont: z.string().max(120),
  uiFontSize: z.enum(["sm","md","lg"]),
  uiChatWidth: z.enum(["narrow","standard","wide"]),
  showAuditBadges: z.boolean(),
  sendShortcut: z.enum(["enter","ctrl_enter"]),
  desktopNotifications: z.boolean(),
  desktopIsland:z.strictObject({mode:z.enum(["off","live","demo"]),motion:z.boolean(),eco:z.boolean()}).optional(),
  allowWriteBash: z.boolean(),
  autoSuggestions:z.boolean(),
  suggestionMinutes:z.int().min(1).max(1440),
  importantMinutes:z.int().min(1).max(1440),
  warmCliProcesses: z.boolean(),
  allowConcurrentWrites: z.boolean(),
  defaultBoardRules: z.array(DefaultBoardRuleSchema).max(12),
  uiTheme: z.enum(["light","dark","system"]),
  uiLanguage: z.enum(["zh-CN","en"]),
  defaultRootPath: z.string().trim().nullable(), defaultRigorLevel: rigor, defaultLanguageMode: language,
  maxRelayHops: z.int().min(1).max(50), chatMaxResponders: z.int().min(1).max(10),
});
export const GlobalSettingsSchema = preferenceFields.extend({
  factCards: FactCardsSchema.default([]),
  onboardingCompleted: preferenceFields.shape.onboardingCompleted.default(false),
  uiAccent: preferenceFields.shape.uiAccent.default("terracotta"),
  uiFont: preferenceFields.shape.uiFont.default("system"),
  uiCustomFont: preferenceFields.shape.uiCustomFont.default(""),
  uiFontSize: preferenceFields.shape.uiFontSize.default("md"),
  uiChatWidth: preferenceFields.shape.uiChatWidth.default("standard"),
  showAuditBadges: preferenceFields.shape.showAuditBadges.default(true),
  sendShortcut: preferenceFields.shape.sendShortcut.default("enter"),
  desktopNotifications: preferenceFields.shape.desktopNotifications.default(false),
  allowWriteBash: preferenceFields.shape.allowWriteBash.default(true),
  autoSuggestions:preferenceFields.shape.autoSuggestions.default(true),
  suggestionMinutes:preferenceFields.shape.suggestionMinutes.default(3),
  importantMinutes:preferenceFields.shape.importantMinutes.default(15),
  warmCliProcesses: preferenceFields.shape.warmCliProcesses.default(true),
  allowConcurrentWrites: preferenceFields.shape.allowConcurrentWrites.default(false),
  defaultBoardRules: preferenceFields.shape.defaultBoardRules.default([]),
  uiTheme: preferenceFields.shape.uiTheme.default("light"),
  uiLanguage: preferenceFields.shape.uiLanguage.default("zh-CN"),
  defaultRootPath: preferenceFields.shape.defaultRootPath.default(null), defaultRigorLevel: rigor.default("L1"),
  defaultLanguageMode: language.default("auto"), maxRelayHops: preferenceFields.shape.maxRelayHops.default(3),
  chatMaxResponders: preferenceFields.shape.chatMaxResponders.default(2),
});
export type GlobalSettings = z.infer<typeof GlobalSettingsSchema>;
const windowsPath = text.regex(/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/, "请填写 Windows 绝对路径");
const posixAbsPath = text.regex(/^\/(?!\/)[^\x00-\x1f\\]+$/, "请填写绝对路径");
const isValidPosixCommand = (value: string) =>
  posixAbsPath.safeParse(value).success && !/\.(?:cmd|bat)$/i.test(value) && !value.split("/").includes("..");
const isValidWindowsExeCommand = (value: string) =>
  windowsPath.safeParse(value).success && /\.exe$/i.test(value) && !value.startsWith("//");
const hostPlatform = typeof process !== "undefined" ? process.platform : null;
export function isValidLocalCommandForPlatform(value: string, platform: NodeJS.Platform | null = hostPlatform): boolean {
  if (/[&|<>^%!"\x00-\x1f]/.test(value)) return false;
  if (platform === "win32") return isValidWindowsExeCommand(value);
  if (platform !== null) return isValidPosixCommand(value);
  return isValidWindowsExeCommand(value) || isValidPosixCommand(value);
}
export function isValidNodeEntryForPlatform(value: string, platform: NodeJS.Platform | null = hostPlatform): boolean {
  if (/[&|<>^%!"\x00-\x1f]/.test(value) || !/\.[cm]?js$/i.test(value)) return false;
  if (platform === "win32") return windowsPath.safeParse(value).success && !value.startsWith("//");
  if (platform !== null) return isValidPosixCommand(value);
  return (windowsPath.safeParse(value).success && !value.startsWith("//")) || isValidPosixCommand(value);
}
export const LocalCommandSchema = z.union([
  z.string().trim().superRefine((value, ctx) => {
    if (!isValidLocalCommandForPlatform(value)) {
      ctx.addIssue({ code: "custom", message: '本机 command 请改用 .exe 绝对路径（macOS/Linux 为 / 开头绝对路径）或 { "node": "<入口js>" }（入口须为绝对路径），不支持 .cmd/.bat' });
    }
  }),
  z.strictObject({
    node: text.superRefine((value, ctx) => {
      if (!isValidNodeEntryForPlatform(value)) {
        ctx.addIssue({ code: "custom", message: "node 入口须为 JS 文件绝对路径" });
      }
    }),
  }),
]).refine(command => !/[&|<>^%!"\x00-\x1f]/.test(typeof command === "string" ? command : command.node), "命令路径含不支持的字符");

export const ApiBaseUrlSchema = z.url().refine(value => {
    if (!URL.canParse(value)) return false;
    const u = new URL(value);
    return !u.username && !u.password && !u.search && !u.hash && (u.protocol === "https:" ||
      (u.protocol === "http:" && ["localhost","127.0.0.1"].includes(u.hostname)));
  }, "API 地址必须使用 HTTPS 或本机回环 HTTP");
const apiKey = z.string().trim().min(1).max(8192).regex(/^[!-~]+$/);
const registration = agentKey.extend({label:text,defaultModel:text.optional()});
const remotePosixPath = text.startsWith("/", "远端路径必须以 / 开头").refine(s => !/[\0\r\n]/.test(s), "远端路径含非法控制字符");
const remoteCommandStrict = text.regex(/^\/[\w./-]+$/, "远端命令路径必须以 / 开头且不含空格或特殊字符");
const remoteScriptPath = text.regex(/^(?:~\/|\/)[\w./-]+$/, "远端路径格式无效");
const sshPathMapping = z.strictObject({ win: windowsPath, remote: remotePosixPath });
const customApi = registration.extend({driver:z.literal("openai-api"),baseUrl:ApiBaseUrlSchema});
const customClaudeSsh = registration.extend({
  driver: z.literal("claude"),
  transport: z.literal("ssh"),
  sshTarget: text.regex(/^[\w.@-]+$/, "SSH 目标格式无效"),
  remoteCommand: remotePosixPath,
  remoteScript: remoteScriptPath,
  remoteScratchDir: remoteScriptPath,
  pathMap: z.array(sshPathMapping).optional(),
});
const createClaudeSsh = customClaudeSsh.extend({ remoteCommand: remoteCommandStrict });
const customCli = registration.extend({driver:z.enum(["claude","codex","gemini"]),command:LocalCommandSchema});
export const CustomAgentSchema = z.union([customApi, customClaudeSsh, customCli]);
const createAgent = z.union([customApi.extend({apiKey:apiKey.optional()}), createClaudeSsh, customCli]);
const agentInfo = agentKey.extend({ mention_aliases: z.array(text).optional(), trusted: z.boolean().optional(), endpoint_fingerprint: endpointDigest.optional(), endpoint_label: text.optional(), command: text.optional(), allow_workspace_files:z.boolean().optional(), allow_client_plugins:z.boolean().optional(), is_custom: z.boolean(), label: text, driver: DriverKindSchema, enabled: z.boolean(),
  default_model: id.nullable(), default_effort: EffortSchema.nullable(), capabilities: ProviderCapabilitiesSchema,
  remote_host_hint: id.nullable(), auth: AuthSchema, codex_auth: CodexAuthStatusSchema.optional() });
const diagnosticCheck = z.strictObject({
  id: text,
  label: text,
  status: z.enum(["ok", "warn", "error"]),
  detail: text,
  fix_action: z.enum(["enable", "sync_models", "launch_login", "set_key"]).nullable(),
});
const diagnosticQuota = z.strictObject({
  label: text,
  value: text,
  reset_at: text.nullable(),
});
const agentDiagnostic = z.strictObject({
  agent_id: AgentIdSchema,
  overall: z.enum(["ok", "warn", "error"]),
  account: z.strictObject({
    summary: text.nullable(),
    switch_hint: text.nullable(),
    can_switch_in_terminal: z.boolean(),
  }),
  quotas: z.array(diagnosticQuota),
  quota_note: text.nullable(),
  checks: z.array(diagnosticCheck),
});
const agentQuotaSummary = z.strictObject({
  agent_id: AgentIdSchema,
  quotas: z.array(diagnosticQuota),
  quota_note: text.nullable(),
  reset_at: text.nullable(),
  checked_at: count,
});
// Keep unknown counters absent. A run with reported zero has different
// semantics from a provider which did not supply numbers.
const usageTotals=z.strictObject({
  runs:count,reported_runs:count,complete_runs:count,cost_runs:count,
  input_tokens:count.optional(),output_tokens:count.optional(),cached_input_tokens:count.optional(),
  cost_usd:z.number().nonnegative().optional(),last_hour_tokens:count.optional(),last_hour_incomplete:z.boolean().optional(),
});
const usageHistory=z.strictObject({
  as_of:count,total:usageTotals,
  days:z.array(usageTotals.extend({date:z.iso.date()})).max(30),
  works:z.array(usageTotals.extend({work_id:id,title:id})),
  agents:z.array(usageTotals.extend({agent_id:AgentIdSchema})),
  models:z.array(usageTotals.extend({agent_id:AgentIdSchema,model:id.nullable(),actual:z.boolean()})),
});
export type UsageHistory=z.infer<typeof usageHistory>;
const recoveryDecision=z.enum(["pending","has_result","no_result","checked"]);
const recoveryItem=z.strictObject({
  run_id:id,agent_id:AgentIdSchema,room,access_mode:access,
  phase:z.enum(["unknown","queued","starting","running"]),decision:recoveryDecision,revision:count,
  started_at:count,interrupted_at:count,checked_at:count.nullable(),trigger:msgId.nullable(),
  reply:msgId.nullable(),changes:count.nullable(),has_snapshot:z.boolean(),blind:z.boolean(),
});
export type RecoveryItem=z.infer<typeof recoveryItem>;
const briefStep=z.strictObject({id,number:msgId,title:text});
const dailyBrief=z.strictObject({
  date:z.iso.date(),today:z.iso.date(),as_of:count,
  works:z.array(z.strictObject({
    work_id:id,title:id,
    active:z.array(agentKey.extend({running:count,queued:count})),
    decisions:count,board:count,suggestions:count,recovery:count,
    plan:z.strictObject({revision:count,total:count,done:count,accepted:z.array(briefStep),ready:z.array(briefStep),
      waiting:count,paused:count,check:count,returned:count}),
    results:z.strictObject({completed:count,failed:count,limited:count,stopped:count,changes:count,interrupted:count}),
    reviews:z.array(z.strictObject({verdict:ReviewSchema.shape.verdict,total:count})),
    usage:usageTotals,
    recent:z.array(z.strictObject({room,agent_id:AgentIdSchema,at:count,status:runStatus,
      message:msgId.nullable(),display_no:msgId.optional(),changes:count,interrupted:z.boolean(),review:ReviewSchema.shape.verdict.nullable()})).max(8),
  })),
});
export type DailyBrief=z.infer<typeof dailyBrief>;
export type UsageTotals=z.infer<typeof usageTotals>;
const usageRows = z.array(agentKey.extend({ runs: count, timing: z.strictObject({ output_tokens: count, duration_ms: count }).optional(), usage: RunUsageSchema }));
const RunTraceSchema = z.strictObject({
  root: id,
  relation: z.enum(["request", "relay", "quote", "review", "retry", "decision", "blind", "supplement", "history"]),
  parent: id.nullable(),
  related: z.array(id),
  title: z.string(),
  reply_id: msgId.nullable(),
  decision: z.enum(["pending", "chosen"]).nullable(),
  started: count.nullable(),
  permission_request:z.literal(true).optional(),
  human_inputs:z.array(msgId).optional(),
  input_count: count.nullable(),
  notes_count: count.nullable(),
  supplements: z.array(z.strictObject({ id: msgId, at: count, status: z.enum(["pending","accepted","unknown"]) })),
});
export type RunTrace = z.infer<typeof RunTraceSchema>;
const liveActivity=z.strictObject({kind:z.enum(["tool_call","tool_result","reasoning"]),label:z.string(),detail:z.string().optional()});
const liveDisplay=z.strictObject({
  compacting:z.boolean().optional(),
  seq:count, at:count, text:z.string(), progress:z.array(z.string()), activities:z.array(liveActivity),
});
export type LiveDisplay=z.infer<typeof liveDisplay>;
export const RunSchema = z.strictObject({
  id, work_id: id, room, agent_id: AgentIdSchema, trigger_msg_id: msgId.nullable(),
  blind_group_id: id.nullable(), blind_phase: z.enum(["independent", "supplement"]).nullable().optional(), access_mode: access, board_version: count, prompt_upto_msg_id: count.nullable(),
  ...runAuditFields,
  // Transient. Only the live driver can confirm a turn accepts input.
  steerable: z.literal(true).optional(),
  steer_images: z.literal(true).optional(),
  live_display:liveDisplay.optional(),
  trace: RunTraceSchema.optional(),
  model_slug: id.nullable(), effort_level: EffortSchema.nullable(), envelope_snapshot: z.string(),
  status: runStatus, error_text: z.string().nullable(), usage_json: jsonText(RunUsageSchema.strip()),
  started_at: count, ended_at: count.nullable(),
});
const BoardRevisionSchema = z.strictObject({
  version: count, short_no: count, kind: z.enum(["新增", "修改", "归档", "复议", "恢复"]), id,
  created_at: count.optional(), content: z.string().optional(), column_kind: BlackboardItemSchema.shape.column_kind.optional(),
});
export const RunSnapshotSchema = z.strictObject({
  run_id: id, work_id: id, root_path: id, base_head: id.nullable(), pre_tree_ref: id,
  pruned_at: count.nullable().optional(), pinned: z.int().min(0).max(1).optional(),
  post_tree_ref: id.nullable(), changed_files_json: jsonText(z.array(id)), diff_summary: z.string(),
  backup_ref: id.nullable(), created_at: count,
});
export type RunSnapshot = z.infer<typeof RunSnapshotSchema>;
export const LedgerEntrySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("board"), at: count.nullable(), revision: BoardRevisionSchema }),
  z.strictObject({ type: z.literal("run"), at: count, run: RunSchema.extend({run_id: id, requested_model: id.nullable()}) }),
  z.strictObject({ type: z.literal("message"), at: count, message: MessageSchema }),
]);
export const LedgerSchema = z.strictObject({ work: WorkSchema, timeline: z.array(LedgerEntrySchema) });
export type Ledger = z.infer<typeof LedgerSchema>;
export const RunEventSchema = z.strictObject({
  id: msgId, run_id: id, seq: count,
  event_kind: z.enum(["context_compaction", "actual_model", "reasoning", "usage", "raw", "turn_started", "warning", "message_break", "final_text", "text_delta", "tool_call", "tool_result", "permission_denied", "error", "usage_limit", "session_ref"]),
  payload_json: jsonText(z.json()), created_at: count,
});

export type Work = z.infer<typeof WorkSchema>;
export type Message = z.infer<typeof MessageSchema>;
export type BlackboardItem = z.infer<typeof BlackboardItemSchema>;
export type WorkAgentSession = z.infer<typeof WorkAgentSessionSchema>;
export type Run = z.infer<typeof RunSchema>;
export type RunEvent = z.infer<typeof RunEventSchema>;

const workKey = z.strictObject({ work_id: id });
const projectRoom=workKey.extend({room});
const noteBody=z.strictObject({
  category:z.enum(["goal","preference","decision","lesson","rule","todo"]),
  content:text.max(600),reason:z.string().trim().max(600),source_msg_id:msgId.nullable(),
});
const noteIdentity=projectRoom.extend({note_id:z.uuid(),revision:msgId});
const projectNote=noteIdentity.extend(noteBody.shape).extend({
  source_status:z.enum(["manual","available","withdrawn"]),created_at:count,updated_at:count,
});
export type ProjectNote=z.infer<typeof projectNote>;
const stepKey = z.string().regex(/^[a-zA-Z0-9_-]{1,72}$/);
const planStep = z.strictObject({
  id: stepKey, title: text.max(120), criteria: z.string().trim().max(300),
  depends_on: z.array(stepKey).max(49),
});
const orderedSteps = z.array(planStep).min(1).max(50).refine(steps => {
  // A dependency must point to a distinct preceding step. This also rules out cycles.
  const seen = new Set<string>();
  for (const step of steps) {
    if (seen.has(step.id) || step.depends_on.some(key => !seen.has(key)) ||
        new Set(step.depends_on).size !== step.depends_on.length) return false;
    seen.add(step.id);
  }
  return true;
}, "步骤标识须唯一，依赖只能指向前面的步骤");
export const aiCheckRequest = {
  zh:"请检查所选步骤。有交付和验证依据就直接标记 AI 完成，不代我核验或放行后续。",
  en:"Check the selected steps. Mark AI done with delivery and verification evidence only. Leave verification and release to me."
} as const;
export const PlanActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({kind:z.literal("define"),goal:text.max(180),steps:orderedSteps}),
  z.strictObject({kind:z.literal("link"),step_id:stepKey,run_id:id.max(128)}),
  z.strictObject({kind:z.literal("unlink"),step_id:stepKey,run_id:id.max(128)}),
  z.strictObject({kind:z.literal("manual_complete"),step_id:stepKey,note:z.string().trim().max(500)}),
  z.strictObject({kind:z.literal("pause"),step_id:stepKey}),
  z.strictObject({kind:z.literal("resume"),step_id:stepKey}),
  z.strictObject({kind:z.literal("reopen"),step_id:stepKey}),
  z.strictObject({kind:z.literal("allow_next"),step_id:stepKey}),
  z.strictObject({kind:z.literal("accept"),step_id:stepKey,note:z.string().trim().max(500)}),
  z.strictObject({kind:z.literal("return"),step_id:stepKey,note:text.max(500)}),
  z.strictObject({kind:z.literal("archive")}),
]);
export type PlanAction = z.infer<typeof PlanActionSchema>;
// The public update route only accepts PlanActionSchema. An AI completion is
// journalled by the daemon for the exact run it dispatched, never by the UI.
const reportAction=z.strictObject({kind:z.literal("ai_complete"),step_id:stepKey,run_id:id,
  note:text.max(400),wait_for_review:z.boolean()});
const planStage=z.strictObject({step_id:stepKey,wait_for_review:z.boolean()});
const stages=z.array(planStage).min(1).max(50);
// A plan grant is independent of the read/write flag stored on each run.
const planAccess=access.or(z.literal("full_access"));
const execution=z.strictObject({
  id,agent_id:AgentIdSchema,room,access_mode:planAccess,stages,
  state:z.enum(["running","waiting","paused","stopped","finished"]),
  control_id:z.uuid().optional(),hold:z.boolean().optional(),
  index:count,run_id:id.optional(),reason:z.string().optional(),
});
export type PlanExecution=z.infer<typeof execution>;
// History previews and the editor must accept exactly the same draft format.
export const MAX_DRAFT_STEPS=24;
export function parsePlanDraft(text:string) {
  if(text.length>32000) return;
  try {
    const block=text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const result=PlanActionSchema.safeParse(JSON.parse(block?.[1] ?? text.trim()));
    if (!result.success || result.data.kind!=="define" || result.data.steps.length>MAX_DRAFT_STEPS) return;
    return result.data;
  } catch {return;}
}
const chatChecks=z.enum(["visible","ready","off"]);
const planState = workKey.extend({
  chat_checks:chatChecks.optional(),chat_checks_id:z.uuid().optional(),
  revision:count, version:count, goal:z.string(),
  steps:z.array(planStep.extend({
    run_ids:z.array(id), paused:z.boolean().optional(), verdict:z.enum(["open","accepted","returned"]), note:z.string(),
    ai_done:reportAction.omit({kind:true,step_id:true}).extend({at:count}).optional(),
  })),
  evidence:z.array(z.strictObject({
    id, room, agent_id:AgentIdSchema, reply_id:msgId.nullable(), status:runStatus, at:count,
  })),
  proposals:z.array(z.strictObject({
    message_id:msgId,run_id:id,agent_id:AgentIdSchema,room,revision:count,at:count,
    proposal:PlanProposalSchema,status:z.enum(["pending","approved","rejected","stale"]),
  })).optional(),
  history:z.array(z.strictObject({revision:count,version:count,at:count,action:z.union([PlanActionSchema,reportAction])})),
  execution:execution.optional(),
});
export type TaskPlan = z.infer<typeof planState>;
export type PlanRecord = TaskPlan["history"][number]["action"];
export { planAllowsNext } from "./planStatus.ts";
const itemKey = workKey.extend({ item_id: id });
const editableWork = WorkSchema.pick({
  work_mode: true, members: true, title: true, root_path: true, extra_roots: true, agent_overrides: true, rigor_level: true, language_mode: true,
  max_relay_hops: true, chat_max_responders: true, write_policy: true, auto_approve_peer_ask: true,
});
const turn = {
  content_md: text, intent: humanIntent.optional(), model_slug: id.optional(), effort_level: EffortSchema.optional(),
};
const agents = z.array(AgentIdSchema).refine(ids => new Set(ids).size === ids.length, "目标 AI 不可重复");
const send = z.discriminatedUnion("mode", [
  workKey.extend({ ...turn, mode: z.literal("room"), room: AgentIdSchema, plan_scope: z.enum(["project","recent"]).optional(), access_mode: access.optional(), quoted_msg_id: msgId.optional(), include_cross_room_notes: z.boolean().optional(), supplement_main_msg_ids: z.array(msgId).max(200).optional() }),
  workKey.extend({ ...turn, mode: z.literal("main"), access_mode: access.optional(), dispatch_mode: z.enum(["serial", "parallel"]).optional(), targets: agents.min(1).optional(), include_cross_room_notes: z.boolean().optional() }),
  workKey.extend({ ...turn, mode: z.literal("blind"), deep_check:z.boolean().optional(), delivery_run_id: id.optional(), targets: agents.min(2), allow_unenforced_read: z.boolean().optional(), access_mode: z.literal("read").optional() }),
]);
const dispatch = z.strictObject({ messages: z.array(MessageSchema), runs: z.array(RunSchema) });
const boardEdit = proposal.pick({ column_kind: true, content: true });
const health = z.strictObject({
  agent_id: AgentIdSchema, command_available: z.boolean(), ssh_connected: z.boolean().nullable(),
  orphan_processes: z.array(z.strictObject({ run_id: id, pid: z.int().positive() })).optional(),
  auth_status: z.enum(["ok","missing_key","expired","logged_out","unknown"]),
  last_error: z.string().nullable().optional(),
  network_ok: z.boolean().nullable().optional(),
  network_error: z.string().nullable().optional(),
  files_reachable: z.boolean().nullable(), capabilities: ProviderCapabilitiesSchema,
});

// Each request includes its route/query identifiers, even for operations without a body.
export const SkillIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
export const SlashCommandTriggerSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
export const SlashCommandSchema = z.strictObject({
  id: SkillIdSchema,
  trigger: SlashCommandTriggerSchema,
  description: z.string().max(160),
  template: text.max(8000),
  updated_at: count,
});
export type SlashCommand = z.infer<typeof SlashCommandSchema>;
export const WorkflowStepSchema = z.strictObject({
  title: text.max(80),
  agent_id: AgentIdSchema,
  prompt_template: text.max(4000),
  access_mode: access.default("read"),
});
export const WorkflowSchema = z.strictObject({
  id: SkillIdSchema,
  name: text.max(60),
  description: z.string().max(400),
  steps: z.array(WorkflowStepSchema).min(1).max(8),
});
export type Workflow = z.infer<typeof WorkflowSchema>;
export const AttachmentIdSchema = z.string().regex(/^[a-f0-9-]{36}\.(?:png|jpg|webp|gif)$/);
export const AttachmentMimeSchema = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export type AttachmentMime = z.infer<typeof AttachmentMimeSchema>;
const skillKey = z.strictObject({id:SkillIdSchema});
export const SkillDocumentSchema = skillKey.extend({name:text, description:z.string(), content_md:z.string(), slash_command:SlashCommandTriggerSchema.nullable().optional()});
export const SkillActivationSchema = z.strictObject({enabled_global:z.boolean(), enabled_agents:z.array(AgentIdSchema)});
const skill = SkillDocumentSchema.extend(SkillActivationSchema.shape);
const tool = z.strictObject({id:z.enum(["claude","codex","agy","git","ssh"]), name:text, available:z.boolean(), path:text.nullable()});
const reviewKey = workKey.extend({review_id:id});
export const CheckCommandSchema = z.string().regex(/^(git diff --stat|git status --porcelain|pnpm --filter (?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]* run typecheck)$/);
const phoneScope=workKey.extend({
  work_ids:z.array(id).min(1).max(20).refine(ids=>new Set(ids).size===ids.length,"共享项目不可重复").optional(),
  roundtable:z.boolean(),
  solo:z.boolean().optional(),
  allow_weak_readonly:z.boolean().optional(),
  quota:z.boolean(),
});
const phoneInvite=phoneScope.extend({id,expires_at:count});
const phoneDevice=phoneInvite.extend({
  control:z.boolean().optional(),
  collaborate:z.boolean().optional(),
  name:text,state:z.enum(["pending","approved"]),code:z.string().nullable(),last_seen:count,
});
const phoneStatus=z.strictObject({
  addresses:z.array(z.strictObject({address:z.ipv4(),label:text})),
  tls_dir:text,certificate:z.string().nullable(),problem:z.string().nullable(),
  origin:z.string().nullable(),address:z.string().nullable(),invite:phoneInvite.nullable(),devices:z.array(phoneDevice),
});
export type PhoneScope=z.infer<typeof phoneScope>;
export type PhoneStatus=z.infer<typeof phoneStatus>;
const handoffOptions = agentKey.extend({ include_board: z.boolean(), include_plan: z.boolean() });
const handoffRequest = workKey.extend({ room, revision: endpointDigest, ...handoffOptions.shape });
const handoffScope = handoffOptions.extend({ digest: endpointDigest });
export type HandoffScope = z.infer<typeof handoffScope>;

export const ApiContracts = {
  phoneStatus:{request:z.strictObject({}),response:phoneStatus},
  phoneInvite:{request:phoneScope.extend({address:z.ipv4(),port:z.int().min(1024).max(65535)}),
    response:z.strictObject({status:phoneStatus,link:text})},
  phoneManage:{request:z.strictObject({id,action:z.enum(["cancel","approve","approve_control","approve_chat","approve_both","revoke"])}),response:phoneStatus},
  phoneStop:{request:z.strictObject({}),response:phoneStatus},
  listReviews:{request:workKey,response:z.strictObject({reviews:z.array(ReviewSchema),current_head:id.nullable(),pending_decisions:z.array(z.strictObject({id:msgId,room,summary:z.string()}))})},
  createReview:{request:workKey.extend({source_run_id:id.optional(),source_msg_id:msgId.optional(),reviewer_agent_id:AgentIdSchema,
    focus_notes:z.string().max(4000).optional(),target_ref:z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),system_check_command:CheckCommandSchema.optional()}).refine(v=>v.source_run_id || v.source_msg_id),response:ReviewSchema},
  retryReview:{request:reviewKey,response:ReviewSchema},
  runReviewCheck:{request:reviewKey.extend({command:CheckCommandSchema,confirmed:z.literal(true)}),response:ReviewSchema},
  amendReview:{request:z.discriminatedUnion("action",[
    reviewKey.extend({action:z.literal("retract"),reason:text.max(4000)}),
    reviewKey.extend({action:z.literal("retract_evidence"),evidence_id:id,reason:text.max(4000)}),
    reviewKey.extend({action:z.literal("regroup"),evidence_id:id,index:z.number().int().min(0).max(5),group:z.string().trim().max(160)}),
    reviewKey.extend({action:z.literal("report"),detail:text.max(4000)}),
    reviewKey.extend({action:z.literal("correct"),verdict:z.enum(["approved","changes_requested","superseded"]),evidence_ids:z.array(id).max(64).optional(),reason:text.max(4000)}),
  ]),response:ReviewSchema},
  onboarding: {request:z.strictObject({}), response:z.strictObject({tools:z.array(tool), data_dir:z.string().optional()})},
  listSkills: {request:z.strictObject({}), response:z.array(skill)},
  discoverSkills: {request:z.strictObject({}), response:z.array(SkillDocumentSchema.extend({source:text, installed:z.boolean()}))},
  saveSkill: {request:SkillDocumentSchema.extend({source:z.string().trim().min(1).max(200).optional()}), response:skill},
  enableSkill: {request:skillKey.extend(SkillActivationSchema.partial().shape).refine(v => Object.keys(v).length > 1), response:skill},
  deleteSkill: {request:skillKey, response:z.null()},
  listWorkflows: { request: z.strictObject({}), response: z.array(WorkflowSchema) },
  saveWorkflow: { request: WorkflowSchema.extend({ create_only: z.boolean().optional() }), response: WorkflowSchema },
  deleteWorkflow: { request: skillKey, response: z.null() },
  listSlashCommands: { request: z.strictObject({}), response: z.array(SlashCommandSchema) },
  saveSlashCommand: { request: z.strictObject({ id: SkillIdSchema.optional(), trigger: SlashCommandTriggerSchema, description: z.string().max(160), template: text.max(8000) }), response: SlashCommandSchema },
  deleteSlashCommand: { request: skillKey, response: z.null() },
  createAgent: {request:createAgent,response:agentInfo},
  deleteAgent: {request:agentKey,response:z.null()},
  listAgents: { request: z.strictObject({work_id:id.optional()}), response: z.array(agentInfo) },
  getPersona: { request: agentKey, response: AgentPersonaSchema },
  updatePersona: { request: agentKey.extend(personaFields.partial().shape).refine(v => Object.keys(v).length > 1), response: AgentPersonaSchema },
  listMemories: { request: agentKey, response: z.array(AgentMemorySchema) },
  addMemory: { request: agentKey.extend({content: memoryContent}), response: AgentMemorySchema },
  deleteMemory: { request: agentKey.extend({memory_id: id}), response: z.null() },
  getSettings: { request: z.strictObject({}), response: GlobalSettingsSchema },
  updateSettings: { request: preferenceFields.partial().refine(v => Object.keys(v).length > 0), response: GlobalSettingsSchema },
  syncModels: { request: agentKey, response: z.array(ModelSchema) },
  updateAgent: { request: agentKey.extend({ ...AgentSettingsPatchSchema.shape, trustFingerprint: endpointDigest.nullable().optional(), resumeCodexApi: z.literal(true).optional() })
    .refine(v => Object.keys(v).length > 1), response:agentInfo },
  getSecret: { request:agentKey, response:AuthSchema },
  setSecret: { request:agentKey.extend({ apiKey }), response:AuthSchema },
  deleteSecret: { request:agentKey, response:AuthSchema },
  launchLogin: { request:agentKey.extend({ mode: z.enum(["login", "switch", "interactive"]).optional() }), response:z.strictObject({ opened:z.literal(true) }) },
  diagnoseAgent: { request: agentKey, response: agentDiagnostic },
  agentQuotas: { request: z.strictObject({ force: z.enum(["1", "true"]).optional(), agent_id: AgentIdSchema.optional() }), response: z.strictObject({ agents: z.array(agentQuotaSummary) }) },
  pickFolder: { request: z.strictObject({ initial_path: z.string().max(1000).optional() }), response: z.strictObject({ path: z.string().nullable() }) },
  migrateDataDir: {
    request: z.strictObject({ target_dir: text }),
    response: z.strictObject({ old_dir: text, new_dir: text, relaunching: z.boolean(), config_updated: z.boolean() }),
  },
  activeRuns: {
    request: z.strictObject({}),
    response: z.strictObject({ active_count: z.number().int().nonnegative(), write_count: z.number().int().nonnegative() }),
  },
  revealPath: {
    request: z.strictObject({ path: text, work_id: id.optional() }),
    response: z.strictObject({ revealed: text }),
  },
  createDir: {
    request: z.strictObject({ path: text }),
    response: z.strictObject({ path: text, created: z.boolean() }),
  },
  listRecovery:{request:workKey,response:z.array(recoveryItem)},
  checkRecovery:{request:workKey.extend({run_id:id,revision:count,decision:recoveryDecision}),response:recoveryItem},
  dailyBrief:{request:z.strictObject({date:z.iso.date().optional()}),response:dailyBrief},
  listInbox: {
    request: z.strictObject({}),
    response: z.strictObject({
      items: z.array(
        z.strictObject({
          id: z.string(),
          kind: z.enum(["running", "completed", "stopped", "failed", "decision", "proposal","recovery","plan"]),
          message_id:msgId.optional(),
          display_no:msgId.optional(),
          board_id:z.string().optional(),
          plan_change:z.strictObject({operation:z.enum(["complete","batch_complete","edit","add"]),revision:z.number().int().positive(),
            step:proposalStep.nullable()}).optional(),
          work_id: id,
          work_title: z.string(),
          room: z.string(),
          agent_id: z.string().nullable(),
          title: z.string(),
          detail: z.string(),
          created_at: z.number(),
        }),
      ),
    }),
  },
  listModels: { request: agentKey, response: z.array(ModelSchema) },
  usageHistory:{request:workKey.partial().extend({days:z.enum(["7","14","30"]),scope:z.literal("roundtable").optional()}).refine(q=>!q.scope||!!q.work_id),response:usageHistory},
  usageSummary: { request: workKey.partial(), response: z.strictObject({ global: usageRows, work: usageRows.nullable() }) },
  listWorks: { request: z.strictObject({}), response: z.array(WorkSchema) },
  getWork: { request: workKey, response: WorkSchema },
  createWork: { request: editableWork.partial().required({ title: true }), response: WorkSchema },
  forkWork: {
    request: workKey.extend({
      room,
      upto_msg_id: msgId,
      title: WorkSchema.shape.title.optional(),
      include_solo_rooms: z.array(AgentIdSchema).max(24).optional(),
    }),
    response: WorkSchema,
  },
  updateWork: { request: workKey.extend({ changes: editableWork.extend({ member_order: agents }).partial().refine(v => Object.keys(v).length > 0 && !(v.members && v.member_order)) }), response: WorkSchema },
  deleteWork: { request: workKey, response: z.null() },
  listFiles: { request: workKey, response: z.array(z.string()).max(2000) },
  readFilePreview: {
    request: workKey.extend({ path: text.max(500) }),
    response: z.strictObject({ path: text, content: z.string(), truncated: z.boolean(), binary: z.boolean() }),
  },
  listMessages: { request: workKey.extend({ room, since_msg_id: count.optional() }), response: z.array(MessageSchema) },
  uploadAttachment: {
    request: workKey.extend({ name: text.max(180), mime: AttachmentMimeSchema, data_base64: z.string().min(4).max(7_200_000) }),
    response: z.strictObject({ id: AttachmentIdSchema, name: text, mime: AttachmentMimeSchema, size: count }),
  },
  getAttachment: {
    request: workKey.extend({ attachment_id: AttachmentIdSchema }),
    response: z.strictObject({ id: AttachmentIdSchema, mime: AttachmentMimeSchema, data_url: z.string() }),
  },
  captureScreenshot: {
    request: workKey,
    response: z.strictObject({
      cancelled: z.boolean(),
      attachment: z.strictObject({ id: AttachmentIdSchema, name: text, mime: AttachmentMimeSchema, size: count }).optional(),
    }),
  },
  extractDocument: {
    request: workKey.extend({ name: text.max(180), data_base64: z.string().min(4).max(14_000_000) }),
    response: z.strictObject({
      name: text,
      kind: z.enum(["markdown", "text", "docx", "pdf", "pptx"]),
      text: z.string(),
      chars: count,
      truncated: z.boolean(),
    }),
  },
  listBlindGroups: { request: workKey, response: z.array(z.strictObject({
    id, published: z.boolean(), deep_round:z.number().optional(), report:reportSchema.optional(), members: z.array(z.strictObject({
      agent_id: AgentIdSchema, trigger_msg_id: msgId, latest_run_id: id, status: runStatus,
    })),
  })) },
  retryBlind: { request: workKey.extend({ run_id: id, after_publication: z.boolean().optional() }), response: RunSchema },
  editProof:{request:workKey.extend({group_id:id,index:z.number().int().nonnegative(),override:z.string().trim().max(160).optional(),withdraw:z.literal(true).optional()}),response:z.null()},
  publishBlind: { request: workKey.extend({ group_id: id, cross_check:z.boolean().optional() }), response: z.null() },
  sendMessage: { request: send, response: dispatch },
  sideQuestion: {
    request: workKey.extend({room,agent_id:AgentIdSchema,question:z.string().trim().min(1).max(4000),
      include_recent:z.boolean(), history:z.array(z.strictObject({
        question:z.string().max(4000), answer:z.string().max(6000)
      })).max(2)}),
    response: z.strictObject({answer:z.string().min(1).max(24000), context_count:count}),
  },
  steerRun: {
    request: workKey.extend({ room, run_id: id, request_id: id.max(128), content_md: text.max(32000),
      image_ids:z.array(AttachmentIdSchema).min(1).max(4).optional() }),
    response: MessageSchema,
  },
  previewCompactRoom: { request: workKey.extend({ room }), response: z.strictObject({
    summary: z.string().max(8000), revision: z.string(), compacted_count: count,
  }) },
  estimateHandoff: {request:handoffRequest, response:z.strictObject({
    digest:endpointDigest, model:text.nullable(), destination:text, messages:count, previous:z.boolean(),
    characters:count, calls:count, board_items:count, steps:count, saved:count.optional(), parallel:z.boolean().optional(),
  })},
  inspectHandoff: {request:handoffRequest.extend({digest:endpointDigest,part:z.number().int().min(1).max(64)}),
    response:z.strictObject({content:z.string().max(28_000),total:count})},
  generateHandoff: {request:handoffRequest.extend({digest:endpointDigest, confirmed:z.literal(true),
      saved:count.optional(), parallel:z.boolean().optional(), retry_once:z.boolean().optional()}),
    response:z.strictObject({summary:text.max(8000), calls:count, human_sources:z.array(msgId), manual_only:z.array(msgId),
      input_tokens:count.optional(),output_tokens:count.optional()})},
  handoffProgress: {request:workKey.extend({digest:endpointDigest}), response:z.strictObject({current:count,total:count})},
  compactRoom: { request: workKey.extend({ room, summary: z.string().trim().max(8000).optional(),
    revision: z.string().length(64).optional(), smart:handoffScope.optional() })
    .refine(input => !input.smart || !!(input.revision && input.summary)),
    response: z.strictObject({ message: MessageSchema, compacted_count: count }) },
  setHumanQueue: { request: workKey.extend({ client_id: id, pending: z.boolean() }), response: z.null() },
  retractMessage: {
    request: workKey.extend({ room, message_id: msgId, confirmation: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
    response: z.strictObject({ content_md: z.string(), deleted_count: count,
      preview: z.strictObject({ token: id, additional: count, replies: count }).optional() }),
  },
  respondCard:{request:workKey.extend({message_id:msgId,answer:z.string().trim().min(1).max(4000).optional()}),response:MessageSchema},
  decisionReminder:{request:workKey.extend({message_id:msgId,hidden:z.boolean()}),response:MessageSchema},
  choose: { request: workKey.extend({ message_id: msgId, choice_id: id }), response: MessageSchema.extend({ navigate_room: room.optional() }) },
  quote: { request: workKey.extend({ source_msg_ids: z.array(msgId).nonempty(), targets: agents, excerpt: z.string().trim().min(1).max(6000).optional() }), response: dispatch },
  projectNotes:{request:projectRoom,response:z.array(projectNote)},
  saveProjectNote:{request:noteIdentity.extend({revision:count,...noteBody.shape}),response:projectNote},
  removeProjectNote:{request:noteIdentity,response:z.null()},
  listBoard: { request: workKey, response: z.array(BlackboardItemSchema) },
  createBoardItem: { request: workKey.extend(boardEdit.shape), response: BlackboardItemSchema },
  updateBoardItem: { request: itemKey.extend({ changes: boardEdit.partial().refine(v => Object.keys(v).length > 0) }), response: BlackboardItemSchema },
  deleteBoardItem: { request: itemKey, response: z.null() },
  reviewProposal: { request: itemKey.extend({ decision: z.enum(["confirm", "reject"]) }), response: BlackboardItemSchema },
  reconsiderBoardItem: { request: itemKey, response: BlackboardItemSchema },
  draftBoard: { request: workKey.extend({ agent_id: AgentIdSchema }), response: RunSchema },
  listSnapshots: { request: workKey, response: z.array(RunSnapshotSchema) },
  snapshotDiff: { request: workKey.extend({run_id:id}), response: z.strictObject({diff:z.string(), truncated:z.boolean()}) },
  restoreSnapshot: { request: workKey.extend({run_id:id,force_state_hash:z.string().regex(/^[a-f0-9]{64}$/).optional()}), response: z.strictObject({backup_ref:id}) },
  undoSnapshot: { request: workKey.extend({run_id:id,force_state_hash:z.string().regex(/^[a-f0-9]{64}$/).optional()}), response: z.strictObject({backup_ref:id}) },
  pinSnapshot: { request: workKey.extend({ run_id: id, pinned: z.boolean() }), response: RunSnapshotSchema },
  ledger: { request: workKey.extend({format: z.enum(["json", "md"]).optional()}), response: z.union([LedgerSchema, z.string()]) },
  listRuns: {
    request: workKey.extend({
      limit: z.number().int().min(1).max(500).optional(),
      offset: count.optional(),
    }),
    response: z.strictObject({
      runs: z.array(RunSchema),
      total: count,
      has_more: z.boolean(),
    }),
  },
  taskPlan: {request:workKey,response:planState},
  setChatChecks:{request:workKey.extend({revision:count,previous:z.uuid().nullable(),mode:chatChecks}),response:planState},
  startPlanExecution:{request:workKey.extend({room,revision:count,request_id:id.max(128),agent_id:AgentIdSchema,
    access_mode:planAccess,expected_root:id.nullable(),stages,confirmed:z.literal(true)}),response:planState},
  stopPlanExecution:{request:workKey.extend({execution_id:id}),response:planState},
  controlPlanExecution:{request:workKey.extend({control_id:z.uuid(),action:z.enum(["pause","resume"])}),response:planState},
  resolvePlanProposal:{request:workKey.extend({message_id:msgId,revision:count,decision:z.enum(["approve","reject"]),
    approvals:approvalSteps.optional()}),response:planState},
  planDrafts:{request:workKey,response:z.array(z.strictObject({
    run_id:id,at:count,agent_id:AgentIdSchema,legacy:z.boolean(),size:count,step_count:count.optional(),
  }))},
  updateTaskPlan: {request:workKey.extend({
    revision:count,request_id:id.max(128),action:PlanActionSchema,
  }), response:planState},
  draftResult:{request:workKey.extend({run_id:id}),response:z.strictObject({status:z.string(),error:z.string().nullable(),content:z.string().nullable()})},
  planAttempt: { request: workKey.extend({run_id:id}), response:z.strictObject({
    trigger:z.strictObject({id:msgId,sender_id:sender,sender_kind:MessageSchema.shape.sender_kind}).nullable(),
    started:count.nullable(), queued:count, usage:RunUsageSchema, error:z.string().nullable(),
    reply_files:z.array(id).optional(),recovery:recoveryDecision.optional(),
    snapshot:z.strictObject({files:z.array(id),summary:z.string(),pruned:z.boolean()}).nullable(),
    reviews:z.array(ReviewSchema.pick({reviewer_agent_id:true,verdict:true,updated_at:true})),
  }) },
  runInputs: { request: workKey.extend({ run_id: id }), response: z.strictObject({
    room_ids: z.array(msgId), notes_ids: z.array(msgId), notes_room: room.nullable(),
    unavailable: z.array(msgId).optional(),
  }).nullable() },
  stopRun: { request: workKey.extend({ run_id: id }), response: RunSchema },
  health: { request: z.strictObject({}), response: z.strictObject({ agents: z.array(health), data_dir: z.string().optional() }) },
} as const;
export type ApiOperation = keyof typeof ApiContracts;
export type ApiRequest<K extends ApiOperation> = z.infer<(typeof ApiContracts)[K]["request"]>;
export type ApiResponse<K extends ApiOperation> = z.infer<(typeof ApiContracts)[K]["response"]>;

const runLocation = workKey.extend({ room, run_id: id });
export const WebSocketEventSchema = z.discriminatedUnion("type", [
  z.strictObject({type:z.literal("phone_activity"),work_id:id.nullable(),active:z.boolean(),approved:count,pending:count,controllers:count.optional(),collaborators:count.optional()}),
  workKey.extend({type:z.literal("task_plan_changed"),revision:count}),
  workKey.extend({type:z.literal("review_changed")}),
  workKey.extend({type:z.literal("decision_needed"), message_id:msgId}),
  workKey.extend({ type: z.literal("human_mentioned"), room, message_id: msgId, sender_id: text, sender_label: text }),
  runLocation.extend({ type: z.literal("run_status"), status: runStatus, blind_group_id: id.optional() }),
  runLocation.extend({type:z.literal("context_compaction"),active:z.boolean(),seq:count,at:count.optional()}),
  runLocation.extend({type:z.literal("run_progress"),text:z.string(),seq:count,at:count.optional()}),
  runLocation.extend({ type: z.literal("text_delta"), seq: count, text: z.string(),at:count.optional() }),
  workKey.extend({ type: z.literal("usage_changed") }),
  workKey.extend({ type: z.literal("board_changed") }),
  runLocation.extend({ type: z.literal("run_notice"), kind: z.enum(["warning", "error", "permission_denied", "usage_limit"]), text: z.string() }),
  runLocation.extend({ type: z.literal("run_activity"),...liveActivity.shape,seq:count.optional(),at:count.optional() }),
  runLocation.extend({ type: z.literal("supplement_loaded"), message_ids: z.array(msgId) }),
  z.strictObject({ type: z.literal("message_updated"), message: MessageSchema }),
  z.strictObject({ type: z.literal("new_message"), message: MessageSchema }),
]);
export type WebSocketEvent = z.infer<typeof WebSocketEventSchema>;
