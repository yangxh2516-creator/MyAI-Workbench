import type {
  ApiRequest,
  ApiResponse,
  BlackboardItem,
  GlobalSettings,
  Ledger,
  Message,
  Run,
  RunSnapshot,
  SlashCommand,
  WebSocketEvent,
  Work,
  Workflow,
} from "@myai/shared/contracts";

export type AgentInfo = ApiResponse<"listAgents">[number];
export type AgentDiagnostic = ApiResponse<"diagnoseAgent">;
export type AgentQuotaSummary = ApiResponse<"agentQuotas">["agents"][number];
export type AgentHealth = ApiResponse<"health">["agents"][number];
export type AgentId = AgentInfo["agent_id"];
export type AgentPersona = ApiResponse<"getPersona">;
export type AgentMemory = ApiResponse<"listMemories">[number];
export type CreateAgentPayload = ApiRequest<"createAgent">;
export type UpdateAgentPayload = Omit<ApiRequest<"updateAgent">, "agent_id">;
export type ModelOption = ApiResponse<"listModels">[number];
export type UsageSummary = ApiResponse<"usageSummary">;
export type UsageRow = UsageSummary["global"][number];
export type AuthInfo = AgentInfo["auth"];
export type WorkMode = Work["work_mode"];
export type { GlobalSettings, Ledger, RunSnapshot, SlashCommand, Workflow };
export type RoomId = Message["room"];
export type SendMessagePayload = ApiRequest<"sendMessage"> extends infer T
  ? T extends unknown
    ? Omit<T, "work_id">
    : never
  : never;

const storageKey = "myai.session.token";
export const sessionExpiredMessage = "会话已失效，请使用本次服务的启动链接重新打开 MyAI。 / Reopen MyAI using the current launch link.";
let sessionToken:string|undefined;
export async function exchangeBootstrap() {
  const code = new URLSearchParams(location.hash.slice(1)).get("bootstrap");
  if (!code) {
    sessionToken = window.sessionStorage.getItem(storageKey) ?? undefined;
    return;
  }
  window.sessionStorage.removeItem(storageKey);
  sessionToken = undefined;
  history.replaceState(null,"",location.pathname+location.search);
  const res = await fetch("/api/auth/exchange",{method:"POST",redirect:"error",headers:{"content-type":"application/json"},body:JSON.stringify({code})});
  if (!res.ok) throw new Error("启动链接已失效，请重新启动 MyAI。 / Restart MyAI for a fresh launch link.");
  const {token} = await res.json();
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) throw new Error(sessionExpiredMessage);
  window.sessionStorage.setItem(storageKey,token);
  sessionToken = token;
}

export class SnapshotConflict extends Error {
  constructor(message:string, readonly files:string[], readonly hash:string) { super(message); }
}

async function fetchResponse(url: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (sessionToken) headers.set("X-MyAI-Token",sessionToken);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(url, { ...init, headers, redirect:"error" });
  if (response.status === 401 && sessionToken && headers.get("X-MyAI-Token") === sessionToken) {
    sessionToken = undefined;
    window.sessionStorage.removeItem(storageKey);
    window.dispatchEvent(new Event("myai-session-expired"));
    throw new Error(sessionExpiredMessage);
  }
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const message = payload && typeof payload === "object" && "error" in payload
      ? String((payload as { error: unknown }).error)
      : `HTTP ${response.status}`;
    if (response.status === 409 && payload && typeof payload === "object" && "state_hash" in payload && typeof payload.state_hash === "string"
      && "changed_files" in payload && Array.isArray(payload.changed_files) && payload.changed_files.every(f=>typeof f==="string"))
      throw new SnapshotConflict(message,payload.changed_files,payload.state_hash);
    throw new Error(message);
  }
  return response;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchResponse(url, init);
  const text = await response.text();
  return (text ? JSON.parse(text) : null) as T;
}

const reviewUrl=(work:string,id?:string)=>"/api/works/"+encodeURIComponent(work)+"/reviews"+(id ? "/"+encodeURIComponent(id):"");
const notesPath=(work:string,room:RoomId)=>"/api/works/"+encodeURIComponent(work)+"/rooms/"+encodeURIComponent(room)+"/notes";

export const api = {
  planAttempt:(work:string,id:string)=>request<ApiResponse<"planAttempt">>(
    "/api/works/"+encodeURIComponent(work)+"/task-plan/attempts/"+encodeURIComponent(id)),
  phoneStatus:()=>request<ApiResponse<"phoneStatus">>("/api/phone"),
  phoneInvite:(input:ApiRequest<"phoneInvite">)=>request<ApiResponse<"phoneInvite">>(
    "/api/phone/invite",{method:"POST",body:JSON.stringify(input)}),
  phoneManage:(input:ApiRequest<"phoneManage">)=>request<ApiResponse<"phoneManage">>(
    "/api/phone/manage",{method:"POST",body:JSON.stringify(input)}),
  phoneStop:()=>request<ApiResponse<"phoneStop">>("/api/phone/stop",{method:"POST",body:"{}"}),
  planDrafts:(work:string)=>request<ApiResponse<"planDrafts">>("/api/works/"+encodeURIComponent(work)+"/task-plan/drafts"),
  resolvePlanProposal:({work_id,...input}:ApiRequest<"resolvePlanProposal">)=>request<ApiResponse<"resolvePlanProposal">>(
    "/api/works/"+encodeURIComponent(work_id)+"/task-plan/proposals/resolve",{method:"POST",body:JSON.stringify(input)}),
  taskPlan:(work:string)=>request<ApiResponse<"taskPlan">>("/api/works/"+encodeURIComponent(work)+"/task-plan"),
  setChatChecks:({work_id,...input}:ApiRequest<"setChatChecks">)=>request<ApiResponse<"setChatChecks">>(
    "/api/works/"+encodeURIComponent(work_id)+"/task-plan/chat-checks",{method:"POST",body:JSON.stringify(input)}),
  startPlanExecution:({work_id,...input}:ApiRequest<"startPlanExecution">)=>request<ApiResponse<"startPlanExecution">>(
    "/api/works/"+encodeURIComponent(work_id)+"/task-plan/execute",{method:"POST",body:JSON.stringify(input)}),
  stopPlanExecution:({work_id,...input}:ApiRequest<"stopPlanExecution">)=>request<ApiResponse<"stopPlanExecution">>(
    "/api/works/"+encodeURIComponent(work_id)+"/task-plan/stop",{method:"POST",body:JSON.stringify(input)}),
  controlPlanExecution:({work_id,...input}:ApiRequest<"controlPlanExecution">)=>request<ApiResponse<"controlPlanExecution">>(
    "/api/works/"+encodeURIComponent(work_id)+"/task-plan/control",{method:"POST",body:JSON.stringify(input)}),
  updateTaskPlan:({work_id,...input}:ApiRequest<"updateTaskPlan">)=>request<ApiResponse<"updateTaskPlan">>(
    "/api/works/"+encodeURIComponent(work_id)+"/task-plan",{method:"POST",body:JSON.stringify(input)}),
  listReviews:(work:string)=>request<ApiResponse<"listReviews">>(reviewUrl(work)),
  createReview:({work_id,...input}:ApiRequest<"createReview">)=>request<ApiResponse<"createReview">>(reviewUrl(work_id),{method:"POST",body:JSON.stringify(input)}),
  retryReview:(work:string,id:string)=>request<ApiResponse<"retryReview">>(reviewUrl(work,id)+"/retry",{method:"POST"}),
  amendReview:({work_id,review_id,...input}:ApiRequest<"amendReview">)=>request<ApiResponse<"amendReview">>(reviewUrl(work_id,review_id),{method:"PATCH",body:JSON.stringify(input)}),
  runReviewCheck:(work:string,id:string,command:string)=>request<ApiResponse<"runReviewCheck">>(reviewUrl(work,id)+"/run-check",{method:"POST",body:JSON.stringify({command,confirmed:true})}),
  onboarding: () => request<ApiResponse<"onboarding">>("/api/system/onboarding"),
  pickFolder: (initial_path?: string) =>
    request<ApiResponse<"pickFolder">>("/api/system/pick-folder", {
      method: "POST",
      body: JSON.stringify(initial_path ? { initial_path } : {}),
    }),
  migrateDataDir: (target_dir: string) =>
    request<ApiResponse<"migrateDataDir">>("/api/system/migrate-data-dir", {
      method: "POST",
      body: JSON.stringify({ target_dir }),
    }),
  revealPath: (path: string, work_id?: string) =>
    request<ApiResponse<"revealPath">>("/api/system/reveal-path", {
      method: "POST",
      body: JSON.stringify(work_id ? { path, work_id } : { path }),
    }),
  createDir: (path: string) =>
    request<ApiResponse<"createDir">>("/api/system/mkdir", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  listRecovery:(work:string)=>request<ApiResponse<"listRecovery">>("/api/works/"+encodeURIComponent(work)+"/recovery"),
  checkRecovery:({work_id,run_id,...input}:import("@myai/shared/contracts").ApiRequest<"checkRecovery">)=>
    request<ApiResponse<"checkRecovery">>("/api/works/"+encodeURIComponent(work_id)+"/recovery/"+encodeURIComponent(run_id),
      {method:"PUT",body:JSON.stringify(input)}),
  dailyBrief:(date?:string)=>request<ApiResponse<"dailyBrief">>("/api/daily-brief"+(date?"?date="+encodeURIComponent(date):"")),
  listInbox: () => request<ApiResponse<"listInbox">>("/api/inbox"),
  agentQuotas: (opts?: { force?: boolean; agent_id?: AgentId }) => {
    const q = new URLSearchParams();
    if (opts?.force) q.set("force", "1");
    if (opts?.agent_id) q.set("agent_id", opts.agent_id);
    const qs = q.toString();
    return request<ApiResponse<"agentQuotas">>("/api/agents/quotas" + (qs ? "?" + qs : ""));
  },
  listSkills: () => request<ApiResponse<"listSkills">>("/api/skills"),
  discoverSkills: () => request<ApiResponse<"discoverSkills">>("/api/skills/discover"),
  saveSkill: (body:ApiRequest<"saveSkill">) => request<ApiResponse<"saveSkill">>("/api/skills",{method:"POST",body:JSON.stringify(body)}),
  enableSkill: ({id,...patch}:ApiRequest<"enableSkill">) => request<ApiResponse<"enableSkill">>("/api/skills/"+encodeURIComponent(id),{method:"PUT",body:JSON.stringify(patch)}),
  deleteSkill: (id:string) => request<null>("/api/skills/"+encodeURIComponent(id),{method:"DELETE"}),
  listWorkflows: () => request<Workflow[]>("/api/workflows"),
  saveWorkflow: (body: ApiRequest<"saveWorkflow">) => request<Workflow>("/api/workflows", { method: "POST", body: JSON.stringify(body) }),
  deleteWorkflow: (id: string) => request<null>("/api/workflows/" + encodeURIComponent(id), { method: "DELETE" }),
  listSlashCommands: () => request<SlashCommand[]>("/api/slash-commands"),
  saveSlashCommand: (body: ApiRequest<"saveSlashCommand">) => request<SlashCommand>("/api/slash-commands", { method: "POST", body: JSON.stringify(body) }),
  deleteSlashCommand: (id: string) => request<null>("/api/slash-commands/" + encodeURIComponent(id), { method: "DELETE" }),
  health: () => request<ApiResponse<"health">>("/api/health"),
  listAgents: () => request<ApiResponse<"listAgents">>("/api/config/agents"),
  createAgent: (body: CreateAgentPayload) =>
    request<AgentInfo>("/api/config/agents", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteAgent: (agentId: AgentId) =>
    request<null>(`/api/config/agents/${encodeURIComponent(agentId)}`, {
      method: "DELETE",
    }),
  getPersona: (agentId: AgentId) =>
    request<AgentPersona>(`/api/config/agents/${encodeURIComponent(agentId)}/persona`),
  updatePersona: (agentId: AgentId, body: Partial<AgentPersona>) =>
    request<AgentPersona>(`/api/config/agents/${encodeURIComponent(agentId)}/persona`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  listMemories: (agentId: AgentId) =>
    request<AgentMemory[]>(`/api/config/agents/${encodeURIComponent(agentId)}/memories`),
  addMemory: (agentId: AgentId, content: string) =>
    request<AgentMemory>(`/api/config/agents/${encodeURIComponent(agentId)}/memories`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
  deleteMemory: (agentId: AgentId, memoryId: string) =>
    request<null>(
      `/api/config/agents/${encodeURIComponent(agentId)}/memories/${encodeURIComponent(memoryId)}`,
      { method: "DELETE" },
    ),
  getSettings: () => request<GlobalSettings>("/api/config/settings"),
  updateSettings: (body: ApiRequest<"updateSettings">) =>
    request<GlobalSettings>("/api/config/settings", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  updateAgent: (agentId: AgentId, body: UpdateAgentPayload) =>
    request<AgentInfo>(`/api/config/agents/${encodeURIComponent(agentId)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  listModels: (agentId: AgentId) =>
    request<ModelOption[]>(`/api/config/agents/${encodeURIComponent(agentId)}/models`),
  syncModels: (agentId: AgentId) =>
    request<ModelOption[]>(`/api/config/agents/${encodeURIComponent(agentId)}/models/sync`, {
      method: "POST",
    }),
  getSecret: (agentId: AgentId) =>
    request<AuthInfo>(`/api/config/agents/${encodeURIComponent(agentId)}/secret`),
  setSecret: (agentId: AgentId, apiKey: string) =>
    request<AuthInfo>(`/api/config/agents/${encodeURIComponent(agentId)}/secret`, {
      method: "PUT",
      body: JSON.stringify({ apiKey }),
    }),
  deleteSecret: (agentId: AgentId) =>
    request<AuthInfo>(`/api/config/agents/${encodeURIComponent(agentId)}/secret`, {
      method: "DELETE",
    }),
  launchLogin: (agentId: AgentId, mode?: "login" | "switch" | "interactive") =>
    request<ApiResponse<"launchLogin">>(`/api/config/agents/${encodeURIComponent(agentId)}/launch-login`, {
      method: "POST",
      ...(mode ? { body: JSON.stringify({ mode }) } : {}),
    }),
  diagnoseAgent: (agentId: AgentId) =>
    request<AgentDiagnostic>(`/api/config/agents/${encodeURIComponent(agentId)}/diagnose`),
  usageHistory: (days:7|14|30,workId?:string|null,publicOnly=false) =>
    request<ApiResponse<"usageHistory">>("/api/usage/history?days="+days+(publicOnly?"&scope=roundtable":"")+(workId?"&work_id="+encodeURIComponent(workId):"")),
  usageSummary: (workId?: string | null) =>
    request<UsageSummary>(
      workId ? `/api/usage/summary?work_id=${encodeURIComponent(workId)}` : "/api/usage/summary",
    ),
  listWorks: () => request<Work[]>("/api/works"),
  createWork: (body: ApiRequest<"createWork">) =>
    request<Work>("/api/works", { method: "POST", body: JSON.stringify(body) }),
  forkWork: (workId: string, body: Omit<ApiRequest<"forkWork">, "work_id">) =>
    request<Work>(`/api/works/${encodeURIComponent(workId)}/fork`, { method: "POST", body: JSON.stringify(body) }),
  updateWork: (workId: string, changes: ApiRequest<"updateWork">["changes"]) =>
    request<Work>(`/api/works/${encodeURIComponent(workId)}`, {
      method: "PATCH",
      body: JSON.stringify({ changes }),
    }),
  deleteWork: (workId: string) =>
    request<null>(`/api/works/${encodeURIComponent(workId)}`, { method: "DELETE" }),
  listFiles: (workId: string) => request<string[]>(`/api/works/${encodeURIComponent(workId)}/files`),
  readFilePreview: (workId: string, filePath: string) =>
    request<ApiResponse<"readFilePreview">>(
      `/api/works/${encodeURIComponent(workId)}/file-content?path=${encodeURIComponent(filePath)}`,
    ),
  draftResult: (workId:string,runId:string) =>
    request<{status:string;error:string|null;content:string|null}>(
      `/api/works/${encodeURIComponent(workId)}/runs/${encodeURIComponent(runId)}/draft`),
  listMessages: (workId: string, room: RoomId, sinceMsgId = 0) =>
    request<Message[]>(
      `/api/works/${encodeURIComponent(workId)}/messages?room=${encodeURIComponent(room)}&since_msg_id=${sinceMsgId}`,
    ),
  uploadAttachment: (workId: string, body: Omit<ApiRequest<"uploadAttachment">, "work_id">) =>
    request<ApiResponse<"uploadAttachment">>(`/api/works/${encodeURIComponent(workId)}/attachments`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  extractDocument: (workId: string, body: Omit<ApiRequest<"extractDocument">, "work_id">) =>
    request<ApiResponse<"extractDocument">>(`/api/works/${encodeURIComponent(workId)}/documents/extract`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getAttachment: (workId: string, attachmentId: string) =>
    request<ApiResponse<"getAttachment">>(
      `/api/works/${encodeURIComponent(workId)}/attachments/${encodeURIComponent(attachmentId)}`,
    ),
  sideQuestion: ({work_id,...body}: ApiRequest<"sideQuestion">, signal:AbortSignal) =>
    request<ApiResponse<"sideQuestion">>(`/api/works/${encodeURIComponent(work_id)}/side-question`, {
      method:"POST", body:JSON.stringify(body), signal,
    }),
  steerRun: ({ work_id, run_id, ...body }: ApiRequest<"steerRun">) =>
    request<ApiResponse<"steerRun">>(`/api/works/${encodeURIComponent(work_id)}/runs/${encodeURIComponent(run_id)}/steer`, {
      method: "POST", body: JSON.stringify(body),
    }),
  sendMessage: (workId: string, body: SendMessagePayload) =>
    request<ApiResponse<"sendMessage">>(`/api/works/${encodeURIComponent(workId)}/messages`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  retractMessage: (workId: string, room: RoomId, messageId: number, confirmation?: string) =>
    request<ApiResponse<"retractMessage">>(`/api/works/${encodeURIComponent(workId)}/messages/${messageId}/retract`, {
      method: "POST",
      body: JSON.stringify({ room, confirmation }),
    }),
  previewCompactRoom: (workId: string, room: RoomId) =>
    request<ApiResponse<"previewCompactRoom">>(`/api/works/${encodeURIComponent(workId)}/compact/preview`, {
      method: "POST", body: JSON.stringify({ room }),
    }),
  estimateHandoff: ({work_id,...body}: ApiRequest<"estimateHandoff">, signal:AbortSignal) =>
    request<ApiResponse<"estimateHandoff">>(`/api/works/${encodeURIComponent(work_id)}/compact/estimate`,
      {method:"POST",body:JSON.stringify(body),signal}),
  inspectHandoff: ({work_id,...body}: ApiRequest<"inspectHandoff">, signal:AbortSignal) =>
    request<ApiResponse<"inspectHandoff">>(`/api/works/${encodeURIComponent(work_id)}/compact/material`,
      {method:"POST",body:JSON.stringify(body),signal}),
  generateHandoff: ({work_id,...body}: ApiRequest<"generateHandoff">, signal:AbortSignal) =>
    request<ApiResponse<"generateHandoff">>(`/api/works/${encodeURIComponent(work_id)}/compact/draft`,
      {method:"POST",body:JSON.stringify(body),signal}),
  handoffProgress: (workId:string, digest:string, signal:AbortSignal) =>
    request<ApiResponse<"handoffProgress">>(`/api/works/${encodeURIComponent(workId)}/compact/progress?digest=${digest}`,{signal}),
  compactRoom: (workId: string, room: RoomId, summary?: string, revision?: string, smart?: ApiRequest<"compactRoom">["smart"]) =>
    request<ApiResponse<"compactRoom">>(`/api/works/${encodeURIComponent(workId)}/compact`, {
      method: "POST",
      body: JSON.stringify({ room, summary, revision, smart }),
    }),
  setHumanQueue: (workId: string, clientId: string, pending: boolean) =>
    request<ApiResponse<"setHumanQueue">>(`/api/works/${encodeURIComponent(workId)}/human-queue`, {
      method: "POST",
      body: JSON.stringify({ client_id: clientId, pending }),
    }),
  captureScreenshot: (workId: string) =>
    request<ApiResponse<"captureScreenshot">>(`/api/works/${encodeURIComponent(workId)}/capture-screenshot`, {
      method: "POST",
      body: "{}",
    }),
  decisionReminder:(workId:string,id:number,hidden:boolean)=>
    request<Message>("/api/works/"+encodeURIComponent(workId)+"/messages/"+id+"/reminder",{
      method:"POST",body:JSON.stringify({hidden}),
    }),
  respondCard:(workId:string,id:number,answer?:string)=>
    request<Message>("/api/works/"+encodeURIComponent(workId)+"/messages/"+id+"/respond",{
      method:"POST",body:JSON.stringify({answer}),
    }),
  choose: (workId: string, messageId: number, choiceId: string) =>
    request<ApiResponse<"choose">>(`/api/works/${encodeURIComponent(workId)}/messages/${messageId}/choose`, {
      method: "POST",
      body: JSON.stringify({ choice_id: choiceId }),
    }),
  quote: (workId: string, sourceMsgIds: number[], targets: AgentId[], excerpt?: string) =>
    request<ApiResponse<"quote">>(`/api/works/${encodeURIComponent(workId)}/quote`, {
      method: "POST",
      body: JSON.stringify({
        source_msg_ids: sourceMsgIds,
        targets,
        ...(excerpt !== undefined ? { excerpt } : {}),
      }),
    }),
  projectNotes:(work:string,room:RoomId)=>request<ApiResponse<"projectNotes">>(notesPath(work,room)),
  saveProjectNote:({work_id,room,note_id,...fields}:ApiRequest<"saveProjectNote">)=>
    request<ApiResponse<"saveProjectNote">>(notesPath(work_id,room)+"/"+encodeURIComponent(note_id),
      {method:"PUT",body:JSON.stringify(fields)}),
  removeProjectNote:({work_id,room,note_id,revision}:ApiRequest<"removeProjectNote">)=>
    request<null>(notesPath(work_id,room)+"/"+encodeURIComponent(note_id),
      {method:"DELETE",body:JSON.stringify({revision})}),
  listBoard: (workId: string) =>
    request<BlackboardItem[]>(`/api/works/${encodeURIComponent(workId)}/board`),
  createBoardItem: (workId: string, column_kind: BlackboardItem["column_kind"], content: string) =>
    request<BlackboardItem>(`/api/works/${encodeURIComponent(workId)}/board`, {
      method: "POST",
      body: JSON.stringify({ column_kind, content }),
    }),
  updateBoardItem: (
    workId: string,
    itemId: string,
    changes: ApiRequest<"updateBoardItem">["changes"],
  ) =>
    request<BlackboardItem>(`/api/works/${encodeURIComponent(workId)}/board/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      body: JSON.stringify({ changes }),
    }),
  deleteBoardItem: (workId: string, itemId: string) =>
    request<null>(`/api/works/${encodeURIComponent(workId)}/board/${encodeURIComponent(itemId)}`, {
      method: "DELETE",
    }),
  reviewProposal: (workId: string, itemId: string, decision: "confirm" | "reject") =>
    request<BlackboardItem>(
      `/api/works/${encodeURIComponent(workId)}/board/${encodeURIComponent(itemId)}/review`,
      { method: "POST", body: JSON.stringify({ decision }) },
    ),
  reconsiderBoardItem: (workId: string, itemId: string) =>
    request<BlackboardItem>(
      `/api/works/${encodeURIComponent(workId)}/board/${encodeURIComponent(itemId)}/reconsider`,
      { method: "POST" },
    ),
  draftBoard: (workId: string, agentId: AgentId) =>
    request<Run>(`/api/works/${encodeURIComponent(workId)}/board/draft`, {
      method: "POST",
      body: JSON.stringify({ agent_id: agentId }),
    }),
  listBlindGroups: (workId: string) =>
    request<ApiResponse<"listBlindGroups">>(`/api/works/${encodeURIComponent(workId)}/blind`),
  editProof:(workId:string,groupId:string,index:number,override?:string)=>
    request<null>(`/api/works/${encodeURIComponent(workId)}/blind/${encodeURIComponent(groupId)}/proof`,
      {method:"POST",body:JSON.stringify(override===undefined?{index,withdraw:true}:{index,override})}),
  publishBlind: (workId: string, groupId: string,cross=false) =>
    request<null>(`/api/works/${encodeURIComponent(workId)}/blind/${encodeURIComponent(groupId)}/publish`, { method: "POST",...(cross && {body:JSON.stringify({cross_check:true})}) }),
  retryBlind: (workId: string, runId: string, published: boolean) =>
    request<Run>(`/api/works/${encodeURIComponent(workId)}/runs/${encodeURIComponent(runId)}/retry-blind`,
      { method: "POST", body: JSON.stringify({ after_publication: published }) }),
  listRuns: (workId: string, options?: { limit?: number; offset?: number }) => {
    const params = new URLSearchParams();
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    if (options?.offset !== undefined) params.set("offset", String(options.offset));
    const qs = params.toString();
    return request<ApiResponse<"listRuns">>(
      `/api/works/${encodeURIComponent(workId)}/runs${qs ? "?" + qs : ""}`,
    );
  },
  runInputs: (workId: string, runId: string) =>
    request<ApiResponse<"runInputs">>(`/api/works/${encodeURIComponent(workId)}/runs/${encodeURIComponent(runId)}/inputs`),
  stopRun: (workId: string, runId: string) =>
    request<Run>(`/api/works/${encodeURIComponent(workId)}/runs/${encodeURIComponent(runId)}/stop`, {
      method: "POST",
    }),
  listSnapshots: (workId: string) =>
    request<RunSnapshot[]>(`/api/works/${encodeURIComponent(workId)}/snapshots`),
  snapshotDiff: (workId: string, runId: string) =>
    request<ApiResponse<"snapshotDiff">>(
      `/api/works/${encodeURIComponent(workId)}/snapshots/${encodeURIComponent(runId)}/diff`,
    ),
  restoreSnapshot: (workId: string, runId: string, hash?: string) =>
    request<ApiResponse<"restoreSnapshot">>(
      `/api/works/${encodeURIComponent(workId)}/snapshots/${encodeURIComponent(runId)}/restore`,
      { method: "POST", body:hash ? JSON.stringify({force_state_hash:hash}) : undefined },
    ),
  undoSnapshot: (workId: string, runId: string, hash?: string) =>
    request<ApiResponse<"undoSnapshot">>(
      `/api/works/${encodeURIComponent(workId)}/snapshots/${encodeURIComponent(runId)}/undo`,
      { method: "POST", body:hash ? JSON.stringify({force_state_hash:hash}) : undefined },
    ),
  pinSnapshot: (workId: string, runId: string, pinned: boolean) =>
    request<ApiResponse<"pinSnapshot">>(
      `/api/works/${encodeURIComponent(workId)}/snapshots/${encodeURIComponent(runId)}/pin`,
      { method: "POST", body: JSON.stringify({ pinned }) },
    ),
  getLedgerJson: (workId: string) =>
    request<Ledger>(`/api/works/${encodeURIComponent(workId)}/ledger?format=json`),
  getLedgerMarkdown: async (workId: string, signal?: AbortSignal) =>
    (await fetchResponse(`/api/works/${encodeURIComponent(workId)}/ledger?format=md`, { signal })).text(),
};

export function connectSocket(
  onEvent: (event: WebSocketEvent) => void,
  onStatus: (connected: boolean) => void,
) {
  let socket: WebSocket | null = null;
  let closed = false;
  let timer: number | undefined;
  let attempt = 0;

  const open = () => {
    if (closed) return;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(`${protocol}//${window.location.host}/ws`,sessionToken ? ["myai."+sessionToken] : []);
    socket.onopen = () => {
      attempt = 0;
      onStatus(true);
    };
    socket.onmessage = (evt) => {
      try {
        onEvent(JSON.parse(String(evt.data)) as WebSocketEvent);
      } catch {
        // Ignore malformed socket frames.
      }
    };
    socket.onclose = () => {
      onStatus(false);
      if (!closed) {
        const delay = Math.min(4000, 400 * 2 ** Math.min(attempt++, 4));
        timer = window.setTimeout(open, delay);
      }
    };
    socket.onerror = () => {
      socket?.close();
    };
  };

  open();
  return () => {
    closed = true;
    if (timer !== undefined) window.clearTimeout(timer);
    socket?.close();
  };
}
