import { describe, expect, it } from "vitest";
import { en } from "@myai/shared/i18n/en";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import type { z } from "zod";
import { ProviderCapabilitiesSchema } from "../src/capabilities.ts";
import {
  GlobalSettingsSchema, AgentIdSchema, ApiContracts, BlackboardItemSchema, MessageSchema, MyAiActionSchema, RunEventSchema, RunSchema,
  WebSocketEventSchema, WorkAgentSessionSchema, WorkSchema, type ApiOperation,
} from "../src/contracts.ts";

const key = { work_id: "w" };
const aiSelection = {...key,room:"main",agent_id:"codex",include_board:false,include_plan:false,revision:"a".repeat(64)};
const digest = "b".repeat(64);
const noteKey={...key,room:"main",note_id:"c987c9f4-262f-4d50-a724-1170352e6950",revision:1};
const note={...noteKey,category:"decision",content:"决定",reason:"原因",source_msg_id:1} as const;
const noteRow={...note,source_status:"available",created_at:1,updated_at:1} as const;
const item = { ...key, item_id: "b" };
const location = { ...key, room: "main", agent_id: "claude" };
const work = { work_mode:"standard", members: ["claude"], id: "w", title: "讨论", root_path: null, rigor_level: "L1", language_mode: "auto", board_version: 0, created_at: 1, updated_at: 1 };
const message = {
  ...key, id: 1, room: "main", sender_id: "human", sender_kind: "human", intent: "normal",
  content_md: "你好", mentions_json: "[]", choices_json: null, chosen_choice_id: null,
  quoted_msg_id: null, run_id: null, created_at: 1,
};
const proposal = { column_kind: "goal_redline", content: "只读" };
const board = {
  ...key, ...proposal, short_no: 1, id: "b", source_sender_id: "claude", evidence_msg_id: null,
  status: "proposed", introduced_in_version: 0, updated_at: 1,
};
const session = {
  ...location, provider_session_ref: null, cwd: null, last_seen_msg_id: 0,
  last_injected_board_version: 0, turns_since_full_board: 0, updated_at: 1,
};
const run = {
  ...location, id: "r", trigger_msg_id: 1, blind_group_id: null, access_mode: "read", board_version: 0,
  prompt_sha256: null, actual_model_id: null, input_msg_range: null, prompt_upto_msg_id: 1, model_slug: null, effort_level: null, envelope_snapshot: "", status: "queued",
  error_text: null, usage_json: "{}", started_at: 1, ended_at: null,
};
const raw = { id: 1, run_id: "r", seq: 1, event_kind: "raw", payload_json: JSON.stringify("原始行"), created_at: 1 };

describe("SQLite records", () => {
  it.each<[string, z.ZodType, object, object]>([
    ["works", WorkSchema, work, { rigor_level: "L9" }],
    ["messages", MessageSchema, message, { mentions_json: "{}" }],
    ["blackboard_items", BlackboardItemSchema, board, { status: "pending" }],
    ["work_agent_sessions", WorkAgentSessionSchema, session, { turns_since_full_board: -1 }],
    ["runs", RunSchema, run, { envelope_snapshot: null }],
    ["run_events", RunEventSchema, raw, { payload_json: "not JSON" }],
  ])("%s validates a full row", (_, schema, row, invalid) => {
    expect(schema.parse(row)).toEqual(row);
    expect(schema.safeParse({ ...row, ...invalid }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
  });
});

const capabilities = {
  authKind:"local_cli", allowAutoParticipate: true, canAccessLocalFiles:true, canSelectModelPerTurn: true, supportedEfforts: ["medium"], canResumeSession: false,
  supportsPerTurnSystemPrompt: false, canEnforceReadOnly: false, canStopMidTurn: true, reportsUsageLimitResetAt: false,
};
const dispatch = { messages: [message], runs: [run] };
const sampleAgent = { is_custom:false, agent_id: "claude", label: "Claude", enabled:true, driver:"claude", default_model:null, default_effort:null, remote_host_hint:null, auth:{kind:"local_cli",source:"cli",configured:true,masked_hint:null}, capabilities };
const review = {id:"r",work_id:"A",source_run_id:null,source_msg_id:1,author_agent_id:"claude",reviewer_agent_id:"codex",review_run_id:null,
  focus_notes:"",target_ref:null,changed_files_json:"[]",env_check_status:"unverified",env_check_detail:"",env_checked_head:null,env_worktree_clean:null,
  verdict:"pending",verdict_summary:"",same_vendor_warning:false,evidence_json:"[]",history_json:"[]",retract_reason:null,retracted_by:null,retracted_at:null,created_at:0,updated_at:0};
const sampleLocalCommand = process.platform === "win32" ? "C:/bin/claude.exe" : "/usr/local/bin/claude";
const idleReader={addresses:[],tls_dir:"home",certificate:null,problem:null,origin:null,address:null,invite:null,devices:[]};
const examples: Record<ApiOperation, [object, unknown]> = {
  phoneStatus:[{},idleReader],
  phoneInvite:[{...key,address:"192.168.1.10",port:8443,roundtable:false,quota:false},
    {status:idleReader,link:"https://192.168.1.10:8443/#pair=example"}],
  phoneManage:[{id:"pending",action:"approve"},idleReader],
  phoneStop:[{},idleReader],
  listReviews:[key,{reviews:[],current_head:null,pending_decisions:[]}],createReview:[{...key,source_msg_id:1,reviewer_agent_id:"codex"},review],
  retryReview:[{...key,review_id:"r"},review],amendReview:[{...key,review_id:"r",action:"retract",reason:"reason"},review],
  runReviewCheck:[{...key,review_id:"r",command:"git status --porcelain",confirmed:true},review],
  createAgent:[{agent_id:"writer",driver:"claude",label:"Writer",command:sampleLocalCommand},{...sampleAgent,agent_id:"writer",is_custom:true}],
  deleteAgent:[{agent_id:"writer"},null],
  onboarding:[{}, {tools:[]}], listSkills:[{}, []], discoverSkills:[{}, []], deleteSkill:[{id:"review"}, null],
  saveSkill:[{id:"review",name:"Review",description:"",content_md:"Review"}, {id:"review",name:"Review",description:"",content_md:"Review",enabled_global:false,enabled_agents:[]}],
  enableSkill:[{id:"review",enabled_global:true}, {id:"review",name:"Review",description:"",content_md:"Review",enabled_global:true,enabled_agents:[]}],
  listWorkflows:[{}, []],
  saveWorkflow:[{id:"flow-1",name:"Flow",description:"",steps:[{title:"Step 1",agent_id:"codex",prompt_template:"{topic}",access_mode:"read"}]},{id:"flow-1",name:"Flow",description:"",steps:[{title:"Step 1",agent_id:"codex",prompt_template:"{topic}",access_mode:"read"}]}],
  deleteWorkflow:[{id:"flow-1"}, null],
  listSlashCommands:[{}, []],
  saveSlashCommand:[{trigger:"polish",description:"润色",template:"请润色：{input}"},{id:"polish",trigger:"polish",description:"润色",template:"请润色：{input}",updated_at:1}],
  deleteSlashCommand:[{id:"polish"}, null],
  listAgents: [{}, [sampleAgent]],
  getPersona:[{agent_id:"claude"},{enabled:false,persona:"",chattiness:"balanced"}],
  updatePersona:[{agent_id:"claude",enabled:true},{enabled:true,persona:"",chattiness:"balanced"}],
  listMemories:[{agent_id:"claude"},[]],
  addMemory:[{agent_id:"claude",content:"memo"},{id:"m",agent_id:"claude",content:"memo",source_work_id:null,created_at:1,updated_at:1}],
  deleteMemory:[{agent_id:"claude",memory_id:"m"},null],
  updateAgent:[{agent_id:"claude",enabled:false},sampleAgent],
  getSecret:[{agent_id:"claude"},sampleAgent.auth],
  setSecret:[{agent_id:"deepseek",apiKey:"example"},sampleAgent.auth],
  deleteSecret:[{agent_id:"deepseek"},sampleAgent.auth],
  launchLogin:[{agent_id:"claude"},{opened:true}],
  diagnoseAgent:[{agent_id:"claude"},{agent_id:"claude",overall:"ok",account:{summary:"local",switch_hint:null,can_switch_in_terminal:true},quotas:[],quota_note:null,checks:[]}],
  agentQuotas:[{force:"1",agent_id:"deepseek"},{agents:[{agent_id:"deepseek",quotas:[{label:"DeepSeek 余额 (CNY)",value:"5.26 CNY",reset_at:null}],quota_note:null,reset_at:null,checked_at:1}]}],
  pickFolder:[{initial_path:"C:\\workspace"},{path:"C:\\workspace\\demo"}],
  migrateDataDir:[{target_dir:"D:\\MyAI-Data"},{old_dir:"C:\\Users\\demo\\AppData\\Roaming\\MyAI\\data",new_dir:"D:\\MyAI-Data",relaunching:true,config_updated:true}],
  activeRuns:[{},{active_count:2,write_count:1}],
  revealPath:[{path:"C:\\workspace\\demo",work_id:"w"},{revealed:"C:\\workspace\\demo"}],
  createDir:[{path:"C:\\workspace\\new-project"},{path:"C:\\workspace\\new-project",created:true}],
  listRecovery:[key,[]],
  checkRecovery:[{...key,run_id:"r",revision:0,decision:"checked"},
    {run_id:"r",agent_id:"codex",room:"main",access_mode:"read",phase:"running",decision:"checked",revision:1,
      started_at:1,interrupted_at:2,checked_at:3,trigger:null,reply:null,changes:null,has_snapshot:false,blind:false}],
  dailyBrief:[{date:"2026-11-19"},{date:"2026-11-19",today:"2026-11-20",as_of:1,works:[]}],
  listInbox:[{},{items:[{id:"proposal:p1",kind:"proposal",work_id:"w",work_title:"Demo",room:"main",agent_id:"codex",title:"待审批黑板提案",detail:"保持绿灯",created_at:1}]}],
  getSettings:[{}, {...GlobalSettingsSchema.parse({}),uiTheme:"light",uiLanguage:"zh-CN",defaultRootPath:null,defaultRigorLevel:"L1",defaultLanguageMode:"auto",maxRelayHops:3,chatMaxResponders:2}],
  updateSettings:[{maxRelayHops:4},{...GlobalSettingsSchema.parse({}),uiTheme:"light",uiLanguage:"zh-CN",defaultRootPath:null,defaultRigorLevel:"L1",defaultLanguageMode:"auto",maxRelayHops:4,chatMaxResponders:2}],
  syncModels:[{agent_id:"gemini"},[]],
  usageHistory:[{days:"7"},{as_of:1,total:{runs:0,reported_runs:0,complete_runs:0,cost_runs:0},days:[],works:[],agents:[],models:[]}],
  listModels:[{agent_id:"claude"},[]], usageSummary:[{},{global:[],work:null}],
  forkWork: [{ ...key, room: "main", upto_msg_id: 1 }, work],
  listFiles: [key, ["src/App.tsx"]],
  readFilePreview: [{ ...key, path: "src/App.tsx" }, { path: "src/App.tsx", content: "export {}", truncated: false, binary: false }],
  listWorks: [{}, [work]], getWork: [key, work], createWork: [{ title: "讨论" }, work],
  updateWork: [{ ...key, changes: { language_mode: "en" } }, work], deleteWork: [key, null],
  listMessages: [{ ...key, room: "main", since_msg_id: 0 }, [message]],
  uploadAttachment: [{ ...key, name: "shot.png", mime: "image/png", data_base64: "iVBORw0KGgo=" }, { id: "11111111-1111-1111-1111-111111111111.png", name: "shot.png", mime: "image/png", size: 8 }],
  getAttachment: [{ ...key, attachment_id: "11111111-1111-1111-1111-111111111111.png" }, { id: "11111111-1111-1111-1111-111111111111.png", mime: "image/png", data_url: "data:image/png;base64,iVBORw0KGgo=" }],
  extractDocument: [{ ...key, name: "paper.md", data_base64: "IyBIZWxsbw==" }, { name: "paper.md", kind: "markdown", text: "# Hello", chars: 7, truncated: false }],
  sendMessage: [{ ...key, mode: "main", content_md: "讨论" }, dispatch],
  retractMessage: [{ ...key, room: "codex", message_id: 1 }, { content_md: "讨论", deleted_count: 2 }],
  choose: [{ ...key, message_id: 1, choice_id: "a" }, message],
  quote: [{ ...key, source_msg_ids: [1, 2], targets: ["codex", "claude"] }, dispatch],
  estimateHandoff: [aiSelection,{digest,model:null,destination:"CLI",messages:2,previous:false,characters:120,calls:1,board_items:0,steps:0}],
  inspectHandoff: [{...aiSelection,digest,part:1},{content:"[human #1] 请按计划执行",total:1}],
  generateHandoff: [{...aiSelection,digest,confirmed:true},{summary:"交接正文",calls:1,human_sources:[3],manual_only:[]}],
  handoffProgress: [{...key,digest},{current:1,total:2}],
  previewCompactRoom: [{ ...key, room: "main" }, { summary: "保留进度", revision: "a".repeat(64), compacted_count: 3 }],
  compactRoom: [{ ...key, room: "main", summary: "保留进度" }, { message, compacted_count: 3 }],
  setHumanQueue: [{ ...key, client_id: "win-1", pending: true }, null],
  captureScreenshot: [key, { cancelled: true }],
  projectNotes:[{...key,room:"main"},[noteRow]],saveProjectNote:[note,noteRow],removeProjectNote:[noteKey,null],
  listBoard: [key, [board]], createBoardItem: [{ ...key, ...proposal }, board],
  updateBoardItem: [{ ...item, changes: { content: "修改" } }, board], deleteBoardItem: [item, null],
  reviewProposal: [{ ...item, decision: "confirm" }, board], reconsiderBoardItem: [item, board], draftBoard: [{ ...key, agent_id: "codex" }, run],
  listSnapshots: [key, []],
  snapshotDiff: [{...key,run_id:"r"}, {diff:"",truncated:false}],
  restoreSnapshot: [{...key,run_id:"r"}, {backup_ref:"ref"}],
  undoSnapshot: [{...key,run_id:"r"}, {backup_ref:"ref"}],
  pinSnapshot: [{ ...key, run_id: "r", pinned: true }, { run_id: "r", work_id: "w", root_path: "C:/repo", base_head: null, pre_tree_ref: "pre", post_tree_ref: "post", changed_files_json: "[]", diff_summary: "", backup_ref: null, pruned_at: null, pinned: 1, created_at: 1 }],
  ledger: [key, {work, timeline: []}],
  listBlindGroups: [key, []],
  retryBlind: [{ ...key, run_id: "r" }, run],
  editProof: [{...key,group_id:"g",index:0,override:"A"},null],
  publishBlind: [{ ...key, group_id: "g" }, null],
  listRuns: [key, { runs: [run], total: 1, has_more: false }],
  planDrafts:[key,[{run_id:"r",agent_id:"codex",size:90,at:1,legacy:false}]],
  resolvePlanProposal:[{...key,message_id:1,revision:1,decision:"approve"},{...key,revision:2,version:1,goal:"",steps:[],evidence:[],history:[]}],
  planAttempt: [{...key,run_id:"r"},{trigger:null,started:null,queued:0,usage:{},error:null,snapshot:null,reviews:[]}],
  taskPlan: [key, {...key,revision:0, version:0, goal:"",steps:[],evidence:[],history:[]}],
  setChatChecks:[{...key,revision:1,previous:null,mode:"ready"},
    {...key,revision:1,version:1,goal:"检查",steps:[],evidence:[],history:[],chat_checks:"ready"}],
  startPlanExecution:[{...key,room:"main",agent_id:"codex",revision:1,request_id:"run",access_mode:"read",expected_root:null,confirmed:true,
    stages:[{step_id:"s1",wait_for_review:true}]},{...key,revision:1,version:1,goal:"测试",steps:[],evidence:[],history:[]}],
  stopPlanExecution:[{...key,execution_id:"exec"},{...key,revision:1,version:1,goal:"测试",steps:[],evidence:[],history:[]}],
  controlPlanExecution:[{...key,control_id:"123e4567-e89b-42d3-a456-426614174001",action:"pause"},{...key,revision:1,version:1,goal:"测试",steps:[],evidence:[],history:[]}],
  updateTaskPlan: [{...key,revision:1,request_id:"q",action:{kind:"archive"}},
    {...key,revision:2,version:1,goal:"",steps:[],evidence:[],history:[{revision:2,version:1,at:1,action:{kind:"archive"}}]}],
  draftResult:[{...key,run_id:run.id},{status:"completed",error:null,content:"draft"}],
  respondCard:[{...key,message_id:1,answer:"try this"},message],
  decisionReminder:[{...key,message_id:1,hidden:true},{...message,reminder_hidden:true}],
  runInputs: [{ ...key, run_id: run.id }, { room_ids: [1], notes_ids: [], notes_room: null }],
  sideQuestion: [{...key,room:"main",agent_id:"codex",question:"进度？",include_recent:true,history:[]},{answer:"准备中",context_count:1}],
  steerRun: [{ ...key, room: "main", run_id: "r", request_id: "req", content_md: "补充" },
    { ...message, steering: { run_id: "r", agent_id: "codex", status: "accepted" } }],
  stopRun: [{ ...key, run_id: "r" }, run],
  health: [{}, { agents: [{ agent_id: "claude", auth_status:"unknown", command_available: true, ssh_connected: true, files_reachable: false, capabilities }] }],
};
it.each(Object.keys(examples) as ApiOperation[])("%s checks both sides of the API", op => {
  const { request, response } = ApiContracts[op];
  const [input, output] = examples[op];
  expect(request.parse(input)).toEqual(input);
  expect(response.parse(output)).toEqual(output);
  expect(request.safeParse({ ...input, unrecognized: 1 }).success).toBe(false);
  expect(response.safeParse(false).success).toBe(false);
});
it("validates distinct blind targets and read access", () => {
  const schema = ApiContracts.sendMessage.request;
  const blind = { ...key, mode: "blind", content_md: "讨论", targets: ["codex", "claude"] };
  expect(schema.parse(blind)).toEqual(blind);
  for (const change of [{ access_mode: "write" }, { targets: ["codex", "codex"] }, { targets: ["codex"] }]) {
    expect(schema.safeParse({ ...blind, ...change }).success).toBe(false);
  }
});
it("validates capability fields and effort values", () => {
  expect(ProviderCapabilitiesSchema.parse(capabilities)).toEqual(capabilities);
  expect(ProviderCapabilitiesSchema.safeParse({ ...capabilities, supportedEfforts: ["low", "medium", "high", "xhigh", "max"] }).success).toBe(true);
  expect(ProviderCapabilitiesSchema.safeParse({ ...capabilities, supportedEfforts: ["future-v2"] }).success).toBe(true);
  for (const bad of ["", "--flag", "two words", "x".repeat(65), 42])
    expect(ProviderCapabilitiesSchema.safeParse({ ...capabilities, supportedEfforts: [bad] }).success).toBe(false);
});
it("validates the three discriminated WebSocket payloads", () => {
  const where = { ...key, room: "main", run_id: "r" };
  for (const event of [
    { ...where, type: "run_status", status: "running" },
    { ...where, type: "text_delta", seq: 1, text: "答" },
    { ...where, type: "run_activity", kind: "tool_call", label: "读取文件", detail: "App.tsx" },
    { type: "new_message", message },
  ]) {
    expect(WebSocketEventSchema.parse(event)).toEqual(event);
    expect(WebSocketEventSchema.safeParse({ type: event.type }).success).toBe(false);
  }
});
it("validates standalone and combined actions and rejects AI-supplied board status", () => {
  const choices = [{ id: "a", label: "继续" }];
  const pushback = { reason: "与红线冲突", choices };
  for (const action of [{ choices }, { pushback }, { blackboard_proposals: [proposal] },
    { choices, pushback, blackboard_proposals: [proposal] }]) {
    expect(MyAiActionSchema.parse(action)).toEqual(action);
  }
  for (const invalid of [{}, { choices: [] }, { choices: [choices[0], choices[0]] },
    { pushback: { reason: "" } }, { blackboard_proposals: [{ ...proposal, status: "active" }] }]) {
    expect(MyAiActionSchema.safeParse(invalid).success).toBe(false);
  }
});
it("separates room ownership from main mentions", () => {
  const schema = ApiContracts.sendMessage.request;
  const body = { work_id: "w", content_md: "讨论" };
  expect(schema.safeParse({ ...body, mode: "room", room: "codex" }).success).toBe(true);
  for (const invalid of [{ mode: "room", room: "main" }, { mode: "main", agent_id: "claude" }, { mode: "single" }]) {
    expect(schema.safeParse({ ...body, ...invalid }).success).toBe(false);
  }
});

it("rejects protocol and Windows device names", () => {
  for (const id of ["main","all","human","system","con","aux","prn","nul","com1","lpt9","A","a/b"])
    expect(AgentIdSchema.safeParse(id).success).toBe(false);
  expect(AgentIdSchema.parse("kimi-pro")).toBe("kimi-pro");
});

it("validates work modes, agent handoffs and the Unicode summary limit",()=>{
  for(const work_mode of ["standard","chat","autonomous"])
    expect(ApiContracts.createWork.request.safeParse({title:"T",work_mode}).success).toBe(true);
  expect(ApiContracts.updateWork.request.safeParse({...key,changes:{work_mode:"invalid"}}).success).toBe(false);
  const valid = {handoff_to_main:{summary:"😀".repeat(1200),excerpt:"文".repeat(1500),targets:["gemini-api"],need_human:true}};
  expect(MyAiActionSchema.safeParse(valid).success).toBe(true);
  expect(MyAiActionSchema.safeParse({handoff_to_main:{summary:"😀".repeat(1201)}}).success).toBe(false);
  expect(MyAiActionSchema.safeParse({handoff_to_main:{summary:"ok",excerpt:"文".repeat(1501)}}).success).toBe(false);
  expect(MessageSchema.safeParse({...message,intent:"handoff"}).success).toBe(true);
  expect(ApiContracts.sendMessage.request.safeParse({...key,mode:"main",content_md:"x",intent:"handoff"}).success).toBe(false);
});

it("defaults legacy preferences to Chinese and publishes complete English translations", () => {
  expect(GlobalSettingsSchema.parse({})).toMatchObject({uiTheme:"light", uiAccent:"terracotta", uiFont:"system", uiCustomFont:"",
    uiFontSize:"md", uiChatWidth:"standard", showAuditBadges:true, sendShortcut:"enter", desktopNotifications:false, allowWriteBash:true});
  expect(GlobalSettingsSchema.safeParse({maxRelayHops:50, chatMaxResponders:10, uiTheme:"system"}).success).toBe(true);
  expect(GlobalSettingsSchema.safeParse({chatMaxResponders:11}).success).toBe(false);
  expect(GlobalSettingsSchema.parse({}).uiLanguage).toBe("zh-CN");
  expect(GlobalSettingsSchema.parse({uiLanguage:"en"}).uiLanguage).toBe("en");
  expect(Object.keys(en).sort()).toEqual(Object.keys(zhCN).sort());
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    expect(en[key].trim()).not.toBe("");
    expect(en[key].match(/\{\w+\}/g)).toEqual(zhCN[key].match(/\{\w+\}/g));
  }
});

it("uses a generic project path in both dictionaries",()=> {
  for (const dictionary of [zhCN,en]) expect(dictionary.rootPathPlaceholder).toContain("C:\\Projects\\my-app");
});
