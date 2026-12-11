import { selectChatMemories } from "./memories.ts";
import { copyFileSync, mkdirSync } from "node:fs";
import { join, posix } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import { parsePinnedGeminiEffort, type AgentPersona, GlobalSettingsSchema, type GlobalSettings, type Message, type RunSnapshot, type Run, type WebSocketEvent } from "@myai/shared/contracts";
import { overlap } from "../workspace-policy.ts";
import { pinSnapshot, dropSnapshotRefs, verifySnapshotState, capture, directoryKey, finishSnapshot, isWorkTree, restoreFiles } from "./git-snapshots.ts";
import { Store, StoreConflict, type BlindMaterials } from "../db/store.ts";
import { SessionInvalidError, SessionUnconfirmedError, type AgentId, type DriverAdapter } from "../drivers/types.ts";
import { mapPathsInText, requireRemotePath, type PathMapping } from "../paths.ts";
import { ensureAttachmentDir, extractAttachmentIds, readAttachment, readAttachmentPath, replaceAttachmentLinks } from "../attachments.ts";
import { parseActions } from "./actions.ts";
import { summarizeActivity } from "./activity.ts";
import { buildContext, buildCrossRoomNotes, buildCrossRoomNotesWithMeta } from "./context.ts";
import { boardText, goalText, buildEnvelope, type BoardSnapshot } from "./envelope.ts";
import { Router } from "./router.ts";

export type Provider = ({ scratchDir: string; remoteScratchDir?: undefined } | { remoteScratchDir: string; scratchDir?: undefined }) & {
  adapter: DriverAdapter;
  label: string;
  allowAutoParticipate?: boolean;
  defaultModel?: () => string | undefined;
  defaultEffort?: () => Run["effort_level"] | undefined;
  allowClientPlugins?: () => boolean;
  factTrust?: () => {fingerprint: string; trusted: boolean};
  enabled?: () => boolean;
  pathMap?: PathMapping[];
};

function workingDirectory(provider: Provider, root: string | null, work: string, room: string) {
  if (root) return provider.remoteScratchDir !== undefined ? requireRemotePath(root, provider.pathMap ?? [], provider.label) : root;
  if (!work || /[\\/:]/.test(work) || work === "." || work === "..") throw new Error("工作 ID 无法用作目录名");
  return provider.remoteScratchDir !== undefined ? posix.join(provider.remoteScratchDir, work, "room-" + room) : join(provider.scratchDir, work, "room-" + room);
}
export interface Dispatch {
  reviewGuard?:()=>Promise<void>;
  boardDraft?: boolean;
  work_id: string;
  room: Message["room"];
  agent_id: AgentId;
  access_mode?: Run["access_mode"];
  model_slug?: string;
  effort_level?: Run["effort_level"];
  trigger_msg_id?: number;
  oneShotFullAccess?: boolean;
  includeCrossRoomNotes?: boolean;
  supplementMainMsgIds?: number[];
  peerAskDepth?: number;
}
interface Result { run: Run; message?: Message }
export interface Ticket { id: string; done: Promise<Result> }

export class Runner {
  router: Router;
  private closing = false;
  private readonly jobs = new Map<string, Promise<Result>>();
  private readonly listeners = new Set<(event: WebSocketEvent) => void>();
  private readonly snapshotGuards = new Set<(path:string)=>void>();
  private readonly guards = new Set<(work: string, agent: AgentId) => void>();
  subscribe(listener: (event: WebSocketEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  guardDispatch(check: (work: string, agent: AgentId) => void, validateRoot:(path:string)=>void) {
    this.guards.add(check);
    this.snapshotGuards.add(validateRoot);
    return () => { this.guards.delete(check); this.snapshotGuards.delete(validateRoot); };
  }
  private check(work: string, agent: AgentId) {
    if (this.closing) throw new Error("守护进程正在关闭");
    if (!this.isEnabled(agent)) throw new Error("该 AI 未启用或未配置");
    if (!this.store.getWork(work)?.members.includes(agent)) throw new Error("该 AI 未加入当前工作");
    for (const guard of this.guards) guard(work, agent);
  }
  private isEnabled(agent: string) {
    return Object.hasOwn(this.providers, agent) && this.providers[agent]?.enabled?.() !== false;
  }
  private readonly pendingDisposals = new Set<Promise<void>>();
  async shutdown() {
    this.closing = true;
    const jobs = [...this.jobs];
    await Promise.allSettled(jobs.map(([id]) => this.stopTurn(id)));
    await Promise.allSettled(jobs.map(([, done]) => done));
    await Promise.allSettled([
      ...this.pendingDisposals,
      ...Object.values(this.providers).map(provider => provider?.adapter.dispose?.()),
    ]);
  }
  private static readonly HUMAN_QUEUE_TTL_MS = 45_000;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly stopping = new Set<string>();
  private readonly humanQueueClientsByWork = new Map<string, Map<string, number>>();
  private attachmentDataDir: string | null = null;

  setHumanQueuePending(
    workId: string,
    clientId: string,
    pending: boolean,
    now = Date.now(),
    ttlMs = Runner.HUMAN_QUEUE_TTL_MS,
  ) {
    if (pending) {
      let clients = this.humanQueueClientsByWork.get(workId);
      if (!clients) {
        clients = new Map();
        this.humanQueueClientsByWork.set(workId, clients);
      }
      clients.set(clientId, now + Math.max(1, ttlMs));
    } else {
      const clients = this.humanQueueClientsByWork.get(workId);
      if (!clients) return;
      clients.delete(clientId);
      if (clients.size === 0) this.humanQueueClientsByWork.delete(workId);
    }
  }

  hasHumanQueuePending(workId: string, now = Date.now()): boolean {
    const clients = this.humanQueueClientsByWork.get(workId);
    if (!clients) return false;
    for (const [clientId, expiresAt] of clients) {
      if (expiresAt <= now) clients.delete(clientId);
    }
    if (clients.size === 0) {
      this.humanQueueClientsByWork.delete(workId);
      return false;
    }
    return true;
  }

  clearHumanQueueWork(workId: string) {
    this.humanQueueClientsByWork.delete(workId);
  }

  hasActiveJobs(): boolean {
    return this.jobs.size > 0;
  }

  setAttachmentDir(dataDir: string) {
    this.attachmentDataDir = dataDir;
  }

  constructor(private readonly store: Store, private readonly providers: Partial<Record<AgentId, Provider>>,
    private readonly preferences: () => Pick<GlobalSettings,"maxRelayHops"|"chatMaxResponders"> & Partial<Pick<GlobalSettings,"allowWriteBash"|"warmCliProcesses"|"allowConcurrentWrites"|"factCards">> = () => GlobalSettingsSchema.parse({}),
    private readonly personaFor: (id:string) => AgentPersona | undefined = () => undefined,
    private readonly skillsFor: (id:string) => string = () => "") {
    this.router = this.buildRouter();
  }

  private buildRouter() {
    const ids = Object.keys(this.providers) as AgentId[];
    const idSet = new Set(ids);
    const aliases = new Map<string, AgentId>();
    for (const id of ids) {
      const label = this.providers[id]?.label?.trim().toLowerCase();
      if (label && label !== "all" && !idSet.has(label) && /^[a-z][a-z0-9_-]{1,23}$/.test(label) && !aliases.has(label)) {
        aliases.set(label, id);
      }
    }
    return new Router(ids, aliases);
  }

  private senderLabels(): ReadonlyMap<string, string> {
    const ids = Object.keys(this.providers) as AgentId[];
    const idSet = new Set(ids);
    const usedAliases = new Set<string>();
    const map = new Map<string, string>();
    for (const id of ids) {
      const label = this.providers[id]?.label?.trim();
      if (!label) continue;
      const lower = label.toLowerCase();
      if (lower === id) {
        map.set(id, label);
      } else if (lower !== "all" && !idSet.has(lower) && /^[a-z][a-z0-9_-]{1,23}$/.test(lower) && !usedAliases.has(lower)) {
        usedAliases.add(lower);
        map.set(id, label);
      } else {
        map.set(id, `${label} (@${id})`);
      }
    }
    return map;
  }

  configureParticipation(id: string, label: string, auto?: boolean) {
    const provider = this.providers[id];
    if (provider) {
      provider.label = label;
      provider.allowAutoParticipate = auto;
      this.router = this.buildRouter();
    }
  }

  private allowsAuto(id: string) {
    const provider = this.providers[id];
    return provider?.allowAutoParticipate ?? provider?.adapter.capabilities.allowAutoParticipate;
  }

  setProvider(id:string, provider?:Provider) {
    const previous = Object.hasOwn(this.providers, id) ? this.providers[id] : undefined;
    if (provider) this.providers[id] = provider;
    else delete this.providers[id];
    if (previous && previous.adapter !== provider?.adapter && previous.adapter.dispose) {
      const task = Promise.resolve(previous.adapter.dispose()).catch(() => {});
      this.pendingDisposals.add(task);
      void task.finally(() => this.pendingDisposals.delete(task));
    }
    this.router = this.buildRouter();
  }

  mentions(work: string, content: string) {
    const members = this.store.getWork(work)?.members ?? [];
    return this.router.mentions(content, members.filter(id => this.isEnabled(id)));
  }

  private snapshot(workId: string): BoardSnapshot {
    const work = this.store.getWork(workId);
    if (!work) throw new Error("工作不存在");
    return { work, items: this.store.listBoardItems(workId), changes: this.store.boardChanges(workId) };
  }

  private canUseFiles(agent:AgentId, work:string) {
    const caps = this.providers[agent]?.adapter.capabilities;
    return !!caps?.canAccessLocalFiles && (caps.authKind !== "api_key" || !!this.store.getWork(work)?.root_path);
  }

  assertSourceVisibleForAgent(
    workId: string,
    room: Message["room"],
    agentId: AgentId,
    sourceMsgId?: number | null,
    sourceRunId?: string | null,
  ) {
    const required = this.store.sourceFactHashes(workId, sourceMsgId, sourceRunId);
    if (!required.length) return;
    const allowed = new Set(this.factPolicy({ work_id: workId, room, agent_id: agentId }).hashes);
    if (required.some(hash => !allowed.has(hash))) {
      throw new StoreConflict("来源消息或运行包含该评审引擎无权查看的受信事实，无法交给非受信引擎复核");
    }
  }

  private factPolicy(input: Pick<Dispatch,"work_id"|"room"|"agent_id">, frozen?: {endpoint:string; hashes:string[]}) {
    const recipient = this.providers[input.agent_id]?.factTrust?.();
    const endpoint = recipient?.fingerprint ?? "";
    const trusted = recipient?.trusted && (input.room !== "main" || this.store.getWork(input.work_id)!.members
      .filter(id => id !== input.agent_id && this.isEnabled(id)).every(id => this.providers[id]?.factTrust?.().trusted));
    const allowed = (this.preferences().factCards ?? []).filter(card => card.visibility === "public" || trusted);
    const entries = allowed.map(card => ({...card, hash:createHash("sha256").update(card.text).digest("hex")}));
    const byHash = new Map(entries.map(entry => [entry.hash,entry]));
    if (frozen && ((frozen.endpoint !== endpoint && frozen.hashes.length) || frozen.hashes.some(hash => !byHash.has(hash))))
      throw new StoreConflict("盲答原材料中的事实卡已撤回或端点已变化，请重新发起盲答");
    const cards = frozen ? frozen.hashes.map(hash => byHash.get(hash)!) : entries;
    const hashes = cards.map(card => card.hash);
    const prefix = cards.length ? ["用户客观事实卡", ...cards.map(card => "• " + card.text)].join("\n") : "";
    const signature = JSON.stringify([endpoint, cards.map(card => [card.hash,card.visibility])]);
    return {endpoint,hashes,prefix,signature};
  }

  canRecipientSeeHashes(workId: string, room: Message["room"], agentId: AgentId, requiredHashes: readonly string[]): boolean {
    if (requiredHashes.length === 0) return true;
    const allowed = new Set(this.factPolicy({ work_id: workId, room, agent_id: agentId }).hashes);
    return requiredHashes.every(h => allowed.has(h));
  }

  canRecipientSeeMessage(workId: string, room: Message["room"], agentId: AgentId, messageId: number): boolean {
    const required = this.store.getMessageFactHashes(workId, messageId);
    return this.canRecipientSeeHashes(workId, room, agentId, required);
  }

  private checkFactBudget(provider: Provider, facts: string, goals: string) {
    const accepts = provider.adapter.acceptsSystemPrompt?.bind(provider.adapter);
    if (!accepts) return; // Other drivers carry the system prompt via stdin or HTTP.
    // Only system-prompt sections (fact cards + blackboard goals) share the CLI system-prompt budget;
    // the user's turn task/attachments always travel via stdin or HTTP body.
    const sections = [["事实卡", facts], ["黑板目标红线", goals]]
      .filter(([,value]) => value).map(([name,value]) => [name,mapPathsInText(value,provider.pathMap ?? [],"toRemote")]);
    const parts: string[] = [];
    for (const [name,value] of sections) {
      parts.push(value);
      if (!accepts(parts.join("\n"))) throw new StoreConflict(name + "使强制输入超出驱动预算（" +
        sections.map(([label,body]) => label + " " + Buffer.byteLength(body) + " B").join("，") + "）");
    }
  }

  private prepare(input: Dispatch, material: BlindMaterials | null, group: string | null,
    phase?: Run["blind_phase"], previous?: Run) {
    this.check(input.work_id, input.agent_id);
    const provider = this.providers[input.agent_id];
    if (!provider) throw new Error("未配置目标 AI");
    if (input.effort_level && !provider.adapter.capabilities.supportedEfforts.includes(input.effort_level))
      throw new Error("驱动不支持所选推理档位");
    if (input.model_slug && !provider.adapter.capabilities.canSelectModelPerTurn)
      throw new Error("驱动不支持单轮选择模型");
    if (input.access_mode === "write" && !this.canUseFiles(input.agent_id,input.work_id))
      throw new Error("该 AI 为纯对话接口，不支持写入本地目录");
    const frozen = previous ? this.store.factInput(previous.id) ?? { endpoint:"", hashes:[] } : undefined;
    const facts = this.factPolicy(input,frozen);
    const lines = material ? material.goal_text ?? material.board_text : goalText(this.store.listBoardItems(input.work_id));
    this.checkFactBudget(provider,facts.prefix,lines);
    const { boardDraft, reviewGuard, oneShotFullAccess, peerAskDepth, includeCrossRoomNotes, supplementMainMsgIds, ...fields } = input;
    const workOverride = this.store.getWork(input.work_id)?.agent_overrides?.[input.agent_id];
    const overrideModel = workOverride?.model ?? undefined;
    const overrideEffort =
      workOverride?.effort && provider.adapter.capabilities.supportedEfforts.includes(workOverride.effort)
        ? workOverride.effort
        : undefined;
    const resolvedModel = previous ? previous.model_slug : fields.model_slug ?? overrideModel ?? provider.defaultModel?.() ?? null;
    const pinnedGeminiEffort = input.agent_id === "gemini" ? parsePinnedGeminiEffort(resolvedModel) : null;
    const resolvedEffort: Run["effort_level"] = pinnedGeminiEffort
      ? (pinnedGeminiEffort === "minimal" ? null : pinnedGeminiEffort)
      : (previous ? previous.effort_level : fields.effort_level ?? overrideEffort ?? provider.defaultEffort?.() ?? null);
    const run = this.store.createRun({ ...fields, model_slug: resolvedModel,
      effort_level: resolvedEffort, blind_group_id: group,
      ...(material && { board_version: material.board_version, blind_phase: phase }), envelope_snapshot: "" });
    if (material) this.store.recordFactInput(run.id,facts.endpoint,facts.hashes);
    const queuedWritePolicy = this.store.getWork(input.work_id)?.write_policy ?? "read_only";
    const defaultCross = input.room === "main";
    return {
      run,
      provider,
      material,
      boardDraft,
      reviewGuard,
      previous,
      queuedWritePolicy,
      oneShotFullAccess: !!oneShotFullAccess,
      peerAskDepth: peerAskDepth ?? 0,
      includeCrossRoomNotes: includeCrossRoomNotes ?? defaultCross,
      supplementMainMsgIds: supplementMainMsgIds?.length ? [...supplementMainMsgIds] : undefined,
    };
  }

  dispatch(input: Dispatch): Ticket {
    return this.schedule(this.prepare(input, null, null));
  }

  private blindAttachments(work: string, question: string) {
    const ids = extractAttachmentIds(question);
    if (ids.length > 4) throw new StoreConflict("一次盲答最多包含四个图片附件");
    const images = ids.map(id => {
      const image = this.attachmentDataDir && readAttachment(this.attachmentDataDir, work, id);
      if (!image) throw new StoreConflict("盲答附件缺失，无法核验原材料");
      return image;
    });
    const hashes = JSON.stringify(images.map(img => [img.id, createHash("sha256").update(img.dataUrl).digest("hex")]));
    return { images, hashes };
  }

  blind(workId: string, targets: AgentId[], question: string,
    options: boolean | { intent?: Message["intent"]; allowUnenforcedRead?: boolean; deliveryRunId?: string; model_slug?: string; effort_level?: Run["effort_level"] } = {}): Ticket[] {
    if (new Set(targets).size !== targets.length || targets.length < 2) throw new Error("盲做至少需要两个不同目标");
    const settings = typeof options === "boolean" ? { allowUnenforcedRead: options } : options;
    const group = randomUUID();
    const batch = this.store.transaction(() => {
      const board = this.snapshot(workId);
      const snapshot = settings.deliveryRunId ? this.store.getSnapshot(workId, settings.deliveryRunId) : null;
      if (snapshot && (!snapshot.post_tree_ref || snapshot.pruned_at != null)) throw new StoreConflict("交付快照不可用");
      const material: BlindMaterials = {
        question, goal_text:goalText(board.items), board_version: board.work.board_version,
        board_text: "黑板 v" + board.work.board_version + "\n" + boardText(board.items),
        delivery_ref: snapshot ? snapshot.run_id + " @ " + snapshot.post_tree_ref : null,
        attachment_hashes: this.blindAttachments(workId, question).hashes, allow_unenforced: Number(!!settings.allowUnenforcedRead),
      };
      this.store.createBlindGroup(workId, group, material);
      return targets.map(agent => {
        this.check(workId, agent);
        const caps = this.providers[agent]?.adapter.capabilities;
        if (!caps) throw new Error(agent + " 未配置");
        if (!settings.allowUnenforcedRead && !caps.canEnforceReadOnly)
          throw new Error("该 AI 无法保证只读，可能通过写文件泄露答案");
        const effort = settings.effort_level && caps.supportedEfforts.includes(settings.effort_level) ? settings.effort_level : undefined;
        const model = caps.canSelectModelPerTurn ? settings.model_slug : undefined;
        const ignored = [settings.model_slug && !model && "模型", settings.effort_level && !effort && "推理档位"].filter(Boolean);
        if (ignored.length) {
          this.store.addMessage({ work_id: workId, room: agent, sender_id: "system", sender_kind: "system",
            content_md: agent + " 不支持本轮所选" + ignored.join("和") + "，已使用驱动默认值" });
        }
        const message = this.store.addMessage({ work_id: workId, room: agent, sender_id: "human",
          sender_kind: "human", intent: settings.intent ?? "normal", content_md: question });
        return this.prepare({ work_id: workId, room: agent, agent_id: agent, access_mode: "read",
          ...(model && { model_slug: model }),
          ...(effort && { effort_level: effort }),
          trigger_msg_id: message.id }, material, group, "independent");
      });
    });
    return batch.map(job => this.schedule(job));
  }

  publishBlind(workId: string, groupId: string) {
    const published = this.store.publishBlindWithDetails(workId, groupId);
    for (const ans of published) {
      if (!this.router.mentionsHuman(ans.content_md)) continue;
      for (const listener of this.listeners) {
        listener({
          type: "human_mentioned",
          work_id: workId,
          room: "main",
          message_id: ans.message_id,
          sender_id: ans.agent_id,
          sender_label: this.providers[ans.agent_id]?.label ?? ans.agent_id,
        });
      }
    }
    return null;
  }

  retryBlind(work: string, id: string, afterPublication?: boolean) {
    const job = this.store.transaction(() => {
      const old = this.store.getRun(id);
      if (old?.work_id !== work || !old.blind_group_id || !old.trigger_msg_id) throw new StoreConflict("不是该工作的盲答");
      const group = old.blind_group_id;
      const material = this.store.blindGroup(work, group);
      const published = material.published_at !== null;
      if (afterPublication !== undefined && published !== afterPublication) throw new StoreConflict("公开状态已变化，请刷新后确认补答");
      const latest = this.store.blindRuns(work, group).filter(r => r.agent_id === old.agent_id).at(-1);
      if (latest?.id !== id || old.ended_at === null || (!published && old.status === "completed"))
        throw new StoreConflict("只能重试该成员最近一次未成功的首答，或在公开后补答");
      this.check(work, old.agent_id);
      if (!material.allow_unenforced && !this.providers[old.agent_id]?.adapter.capabilities.canEnforceReadOnly)
        throw new StoreConflict("该 AI 无法保证只读");
      return this.prepare({ work_id: work, room: old.room, agent_id: old.agent_id, access_mode: "read",
        trigger_msg_id: old.trigger_msg_id, model_slug: old.model_slug ?? undefined, effort_level: old.effort_level },
        material, group, published ? "supplement" : "independent", old);
    });
    return this.schedule(job);
  }

  private notice(work_id: string, content_md: string) {
    this.store.addMessage({work_id,room:"main",sender_id:"system",sender_kind:"system",content_md});
  }

  /** Route an already persisted message, including subsequent agent mentions in FIFO order. */
  roundtable(message: Message, options: Pick<Dispatch, "effort_level" | "model_slug" | "access_mode" | "oneShotFullAccess" | "includeCrossRoomNotes"> & { dispatch_mode?: "serial" | "parallel" } = {}, targets?: AgentId[]) {
    const work = this.store.getWork(message.work_id)!;
    const prefs = this.preferences();
    const maxRelayHops = work.max_relay_hops ?? prefs.maxRelayHops;
    const chatMaxResponders = work.chat_max_responders ?? prefs.chatMaxResponders;
    const { dispatch_mode, ...dispatchOptions } = options;
    const parallel = dispatch_mode === "parallel";
    let hops = 0;
    let relayStopped = false;
    const chat = work.work_mode === "chat";
    const implicitChat = chat && message.sender_kind === "human" && !targets && !this.router.names(message.content_md).length;
    const candidates = implicitChat ? work.members.filter(id => this.isEnabled(id) &&
      this.allowsAuto(id)) : [];
    const queue: { agent: AgentId; ticket: Ticket }[] = [];
    const enqueue = (source: Message, explicit?: AgentId[]) => {
      if (source.room !== "main") return;
      const members = this.store.getWork(source.work_id)!.members;
      const allowed = members.filter(id => this.isEnabled(id));
      if (!explicit && source.sender_kind !== "system") {
        for (const agent of this.router.names(source.content_md).filter(id => id !== "all" && !allowed.includes(id))) {
          this.store.addMessage({ work_id: source.work_id, room: "main", sender_id: "system",
            sender_kind: "system", content_md: this.isEnabled(agent) ? this.providers[agent]!.label + " 未加入当前工作" : agent + " 未配置" });
        }
      }
      const pending = queue.map(entry => entry.agent);
      let agents = explicit
        ? [...new Set(explicit)].filter(id => source.sender_kind === "human" || (allowed.includes(id) && id !== source.sender_id))
        : this.router.route(source, pending, allowed);
      if (work.work_mode !== "standard" && source.sender_kind === "human" && !explicit) {
        const names = this.router.names(source.content_md);
        agents = agents.filter(id => this.allowsAuto(id) || names.includes(id));
      }
      if (source.sender_kind === "agent" && agents.length) {
        if (relayStopped) return;
        if (this.hasHumanQueuePending(source.work_id)) {
          relayStopped = true;
          this.notice(source.work_id, "检测到待发送的人类排队消息，已暂缓 AI 自动接力，将优先处理你的后续消息。");
          return;
        }
        const manual = agents.find(id => !this.allowsAuto(id));
        if (manual || hops >= maxRelayHops) {
          relayStopped = true;
          this.notice(source.work_id, (manual ? (this.providers[manual]?.label ?? manual) + " 仅允许手动点名" : "已达接力跳数上限") + "，请人类确认后继续。");
          return;
        }
        hops++;
      }
      const broadcast = !explicit && this.router.names(source.content_md).includes("all");
      const multiple = agents.length > 1;
      const workPolicy = this.store.getWork(source.work_id)?.write_policy ?? "read_only";
      const batch = this.store.transaction(() => agents.map(agent => {
        const caps = this.providers[agent]?.adapter.capabilities;
        const isRelay = source.sender_kind === "agent";
        const sharedTurn = implicitChat || broadcast || multiple || isRelay;
        const canRelayWrite = isRelay && workPolicy !== "read_only" && this.canUseFiles(agent, source.work_id);
        const readOnly = (isRelay && !canRelayWrite) || (sharedTurn && !this.canUseFiles(agent, source.work_id));
        const effort_level = sharedTurn && dispatchOptions.effort_level && !caps?.supportedEfforts.includes(dispatchOptions.effort_level)
          ? undefined : dispatchOptions.effort_level;
        const model_slug = sharedTurn && !caps?.canSelectModelPerTurn ? undefined : dispatchOptions.model_slug;
        const accessOverride = readOnly ? { access_mode: "read" as const } : canRelayWrite ? { access_mode: "write" as const } : {};
        return this.prepare({ ...dispatchOptions, ...(isRelay ? { oneShotFullAccess: false } : {}), effort_level, model_slug, ...accessOverride, work_id: source.work_id, room: "main", agent_id: agent, trigger_msg_id: source.id },null,null);
      }));
      if (parallel && batch.length > 1) {
        const scheduled = this.scheduleParallelMain(source.work_id, batch);
        for (let i = 0; i < batch.length; i++) queue.push({ agent: batch[i]!.run.agent_id, ticket: scheduled[i]! });
      } else {
        for (const job of batch) queue.push({agent:job.run.agent_id,ticket:this.schedule(job)});
      }
    };
    const nextCandidate = () => {
      const current = this.store.getWork(message.work_id);
      if (current?.work_mode !== "chat") return;
      while (candidates.length) {
        const agent = candidates.shift()!;
        if (current.members.includes(agent) && this.isEnabled(agent) && this.allowsAuto(agent)) {
          try { enqueue(message,[agent]); return; }
          catch (error) { this.notice(message.work_id,String(error)); }
        }
      }
    };
    if (implicitChat) nextCandidate();
    else enqueue(message, targets);
    const tickets = queue.map(entry => entry.ticket);
    const done = (async () => {
      const results: Result[] = [];
      let visible = 0;
      while (queue.length) {
        const result = await queue.shift()!.ticket.done;
        results.push(result);
        if (this.closing || this.store.getWork(message.work_id)?.work_mode !== work.work_mode) continue;
        if (result.message) visible++;
        try {
          if (implicitChat && visible < chatMaxResponders && result.run.status !== "stopped") nextCandidate();
          else if (!chat && result.message) enqueue(result.message);
        } catch (error) { this.notice(message.work_id,String(error)); }
      }
      return results;
    })();
    return { tickets, done };
  }

  routeMessage(message: Message) { return this.roundtable(message).done; }

  private writeKey(work: string, root: string | null) {
    return JSON.stringify(root ? ["directory-write",directoryKey(root)] : ["work-write",work]);
  }

  private writeKeys(work: string, root: string | null, extraRoots: readonly string[] = []) {
    const set = new Set<string>([this.writeKey(work, root)]);
    for (const dir of extraRoots) {
      if (dir) set.add(this.writeKey(work, dir));
    }
    return [...set];
  }

  private blockers(key:string) {
    const [kind,path] = JSON.parse(key);
    return [...this.tails].filter(([other]) => {
      if (other === key) return true;
      const [type,root] = JSON.parse(other);
      return kind === "directory-write" && type === kind && overlap(path,root);
    }).map(([,tail])=>tail);
  }

  async restoreSnapshot(work: string, run: string, force?:string, undo=false) {
    const s = this.store.getSnapshot(work,run);
    if (s.pruned_at != null) throw new StoreConflict("仅保留改动摘要");
    const key = this.writeKey(work,s.root_path);
    if (this.blockers(key).length) throw new StoreConflict("目录有待执行或正在进行的写入");
    if (!s.post_tree_ref || key !== this.writeKey(work,this.store.getWork(work)!.root_path))
      throw new StoreConflict("快照未完成或工作目录已变化");
    const restore = async () => {
      const backup = await capture(s.root_path);
      const changed: string[] = JSON.parse(s.changed_files_json);
      if (backup.skipped.some(path => changed.includes(path))) throw new StoreConflict("当前文件超过快照备份上限，无法安全恢复");
      const target = undo ? s.backup_ref : s.pre_tree_ref;
      if (!target) throw new StoreConflict("没有可撤销的回退");
      await verifySnapshotState(s,backup.ref,undo ? s.pre_tree_ref : s.post_tree_ref!,force);
      if (!undo) {
        await pinSnapshot(s,"backup",backup.ref);
        this.store.recordBackup(run,backup.ref);
      }
      await restoreFiles({...s,pre_tree_ref:target,post_tree_ref:backup.ref},backup.ref);
      if (undo) {
        this.store.recordBackup(run,null);
        await pinSnapshot(s,"backup",null);
        return {backup_ref:target};
      }
      return {backup_ref:backup.ref};
    };
    const done = restore();
    const tail = done.then(() => {}, () => {});
    this.tails.set(key,tail);
    try { return await done; }
    finally { if (this.tails.get(key) === tail) this.tails.delete(key); }
  }

  private scheduleParallelMain(workId: string, batch: ReturnType<Runner["prepare"]>[]): Ticket[] {
    const mainKey = JSON.stringify([workId, "main"]);
    const priorMain = this.blockers(mainKey);
    const tickets: Ticket[] = [];
    const batchTails: Promise<void>[] = [];
    const concurrentWrites = this.preferences().allowConcurrentWrites === true;
    for (const job of batch) {
      const { run } = job;
      const agentKey = JSON.stringify(
        concurrentWrites ? [run.work_id, "room", run.room, "agent", run.agent_id] : [run.work_id, "agent", run.agent_id],
      );
      const keys = [agentKey];
      const workRow = this.store.getWork(run.work_id)!;
      const queuedWriteKeys = run.access_mode === "write" ? this.writeKeys(run.work_id, workRow.root_path, workRow.extra_roots ?? []) : null;
      if (queuedWriteKeys && !concurrentWrites) {
        keys.push(...queuedWriteKeys);
      }
      const blockers = [...new Set([...priorMain, ...keys.flatMap(key => this.blockers(key))])];
      const done = Promise.all(blockers).then(() => {
        const currentWork = this.store.getWork(run.work_id)!;
        if (queuedWriteKeys && queuedWriteKeys.join("\0") !== this.writeKeys(run.work_id, currentWork.root_path, currentWork.extra_roots ?? []).join("\0"))
          return { run: this.store.updateRunStatus(run.id, "failed", { error_text: "工作目录在排队期间发生变化" }) };
        const currentPolicy = this.store.getWork(run.work_id)?.write_policy ?? "read_only";
        if (run.access_mode === "write" && !job.oneShotFullAccess && job.queuedWritePolicy !== "read_only" && currentPolicy === "read_only")
          return { run: this.store.updateRunStatus(run.id, "failed", { error_text: "工作权限在排队期间已降为仅可查看" }) };
        return this.execute(job);
      });
      this.jobs.set(run.id, done);
      const tail = done.then(() => {}, () => {}).finally(() => {
        this.jobs.delete(run.id);
        for (const key of keys) if (this.tails.get(key) === tail) this.tails.delete(key);
      });
      for (const key of keys) this.tails.set(key, tail);
      batchTails.push(tail);
      tickets.push({ id: run.id, done });
    }
    const groupTail = Promise.all(batchTails).then(() => {}).finally(() => {
      if (this.tails.get(mainKey) === groupTail) this.tails.delete(mainKey);
    });
    this.tails.set(mainKey, groupTail);
    return tickets;
  }

  private schedule(job: ReturnType<Runner["prepare"]>): Ticket {
    const { run } = job;
    const concurrentWrites = this.preferences().allowConcurrentWrites === true;
    const keys = [
      JSON.stringify(
        concurrentWrites ? [run.work_id, "room", run.room, "agent", run.agent_id] : [run.work_id, "agent", run.agent_id],
      ),
    ];
    if (run.room === "main") keys.push(JSON.stringify([run.work_id, "main"]));
    const workRow = this.store.getWork(run.work_id)!;
    const queuedWriteKeys = run.access_mode === "write" ? this.writeKeys(run.work_id, workRow.root_path, workRow.extra_roots ?? []) : null;
    if (queuedWriteKeys && !concurrentWrites) {
      keys.push(...queuedWriteKeys);
    }
    const done = Promise.all([...new Set(keys.flatMap(key => this.blockers(key)))]).then(() => {
      const currentWork = this.store.getWork(run.work_id)!;
      if (queuedWriteKeys && queuedWriteKeys.join("\0") !== this.writeKeys(run.work_id, currentWork.root_path, currentWork.extra_roots ?? []).join("\0"))
        return {run:this.store.updateRunStatus(run.id,"failed",{error_text:"工作目录在排队期间发生变化"})};
      const currentPolicy = this.store.getWork(run.work_id)?.write_policy ?? "read_only";
      if (run.access_mode === "write" && !job.oneShotFullAccess && job.queuedWritePolicy !== "read_only" && currentPolicy === "read_only")
        return {run:this.store.updateRunStatus(run.id,"failed",{error_text:"工作权限在排队期间已降为仅可查看"})};
      return this.execute(job);
    });
    this.jobs.set(run.id, done);
    const tail = done.then(() => {}, () => {}).finally(() => {
      this.jobs.delete(run.id);
      for (const key of keys) if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    for (const key of keys) this.tails.set(key, tail);
    return { id: run.id, done };
  }

  async stopAndWait(id: string) {
    const job = this.jobs.get(id);
    if (!await this.stopTurn(id)) return undefined;
    const current = this.store.getRun(id);
    if (current?.ended_at !== null || !job) return current;
    return (await job).run;
  }

  async stopTurn(id: string) {
    const run = this.store.getRun(id);
    if (!run || run.ended_at !== null) return false;
    if (run.status === "queued") {
      this.store.updateRunStatus(id, "stopped");
      return true;
    }
    const driver = this.providers[run.agent_id]!.adapter;
    if (run.status !== "running" || !driver.capabilities.canStopMidTurn || driver.isTurnReady?.(id) === false) return false;
    if (this.stopping.has(id)) return true;
    this.stopping.add(id);
    try { await driver.stopTurn(id); }
    catch (error) { this.stopping.delete(id); throw error; }
    return true;
  }

  private async execute({ run, provider, material, boardDraft, reviewGuard, previous, queuedWritePolicy, oneShotFullAccess, peerAskDepth, includeCrossRoomNotes, supplementMainMsgIds }: ReturnType<Runner["prepare"]>): Promise<Result> {
    const store = this.store;
    const current = store.getRun(run.id)!;
    if (current.ended_at !== null) return { run: current };
    const { adapter } = provider;
    const caps = adapter.capabilities;
    const map = provider.pathMap ?? [];
    const outgoing = (s: string) => mapPathsInText(s, map, "toRemote");
    const incoming = (s: string) => mapPathsInText(s, map, "toWindows");
    let seq = 0;
    let emittedPermDeniedNotice = false;
    let lastReasoningEmitAt = 0;
    let lastActivityKind: string | null = null;
    // Blind replies can carry staged proposals after a Markdown fence. Stream the
    // prose prefix; the committed new_message supplies the complete display text.
    let chatTurn = false;
    let skipPrefix = "";
    let probingSkip = true;
    let fencePrefix = "";
    let fenced = false;
    const displayDelta = (text: string) => {
      if (chatTurn && probingSkip) {
        skipPrefix += text;
        if ("[SKIP]".startsWith(skipPrefix.trim())) return "";
        probingSkip = false;
        text = skipPrefix;
        skipPrefix = "";
      }
      if (!run.blind_group_id) return text;
      if (fenced) return "";
      const chunk = fencePrefix + text;
      const start = chunk.indexOf("```");
      if (start >= 0) { fenced = true; return chunk.slice(0, start); }
      fencePrefix = chunk.match(/\x60{1,2}$/)?.[0] ?? "";
      return chunk.slice(0, chunk.length - fencePrefix.length);
    };
    const log = (kind: Parameters<Store["addRunEvent"]>[0]["event_kind"], payload: unknown) => {
      store.addRunEvent({ run_id: run.id, seq: ++seq, event_kind: kind, payload_json: JSON.stringify(payload) });
      const location = { work_id: run.work_id, room: run.room, run_id: run.id };
      const text = typeof payload === "object" && payload && "text" in payload ? String(payload.text) : String(payload);
      let event: WebSocketEvent;
      if (kind === "text_delta" || kind === "message_break") {
        const visible = displayDelta(kind === "message_break" ? "\n\n" : text);
        if (!visible) return;
        event = { type: "text_delta", ...location, seq, text: visible };
      }
      else if (kind === "warning" || kind === "error" || kind === "permission_denied" || kind === "usage_limit") {
        if (kind === "permission_denied") {
          if (emittedPermDeniedNotice) return;
          emittedPermDeniedNotice = true;
        }
        event = { type: "run_notice", ...location, kind, text: kind === "permission_denied" ? zhCN.permissionDeniedNotice : text };
      }
      else if (kind === "tool_call" || kind === "tool_result" || kind === "reasoning") {
        if (kind === "reasoning") {
          const now = Date.now();
          if (lastActivityKind === "reasoning" && now - lastReasoningEmitAt < 600) return;
          lastReasoningEmitAt = now;
        }
        lastActivityKind = kind;
        const summary = summarizeActivity(kind, text, Boolean(run.blind_group_id));
        event = { type: "run_activity", ...location, ...summary };
      }
      else return;
      for (const listener of this.listeners) listener(event);
    };
    let pre: RunSnapshot | undefined;
    let skippedBefore: string[] = [];
    const finalizeSnapshot = async () => {
      if (!pre) return;
      const snapshot = pre;
      pre = undefined;
      try { const finished = await finishSnapshot(snapshot,skippedBefore);
        await pinSnapshot(snapshot,"post",finished.post_tree_ref);
        store.completeSnapshot(finished);
        for (const old of store.snapshotRows(snapshot.work_id,true)) {
          if (!store.claimSnapshotForPrune(old.work_id, old.run_id)) continue;
          await dropSnapshotRefs(old,path=>{ for (const validate of this.snapshotGuards) validate(path); });
        } }
      catch (err) { log("warning","写运行快照收尾失败：" + String(err)); }
    };
    try {
      this.check(run.work_id, run.agent_id);
      store.updateRunStatus(run.id, "starting");
      let started = false;
      const board = material ? null : this.snapshot(run.work_id);
      const version = material?.board_version ?? board!.work.board_version;
      const persona = board ? this.personaFor(run.agent_id) : undefined;
      const frozenFacts = material ? store.factInput(run.id) : undefined;
      const facts = this.factPolicy(run,frozenFacts);
      const messages = material ? [store.getMessage(run.work_id, run.trigger_msg_id!)] : store.visibleFactHistory(run.work_id, run.room, facts.hashes, run.trigger_msg_id).filter(m =>
        run.room === "main" || !run.trigger_msg_id || m.id <= run.trigger_msg_id);
      const trigger = run.trigger_msg_id ? messages.find(m => m.id === run.trigger_msg_id) : undefined;
      if (run.trigger_msg_id && !trigger) throw new StoreConflict("触发消息引用了当前收件人不可见的事实卡");
      const triggerNames = trigger?.sender_kind === "human" ? this.router.names(trigger.content_md) : [];
      let triggerMentions: string[] = [];
      if (trigger?.sender_kind === "human") {
        try {
          const parsed = JSON.parse(trigger.mentions_json || "[]");
          if (Array.isArray(parsed)) triggerMentions = parsed.filter((v): v is string => typeof v === "string");
        } catch { /* ignore */ }
      }
      const explicitlyAddressed = triggerNames.includes(run.agent_id) || triggerNames.includes("all") || triggerMentions.includes(run.agent_id);
      chatTurn = !boardDraft && !run.blind_group_id && board?.work.work_mode === "chat" && run.room === "main" && !explicitlyAddressed;
      const soul = persona?.enabled ? {
        persona,
        memories: board?.work.work_mode === "chat"
          ? selectChatMemories(store.listMemories(run.agent_id,undefined,facts.hashes), messages, run.trigger_msg_id)
          : [],
      } : undefined;
      const isChatSoul = Boolean(soul && board?.work.work_mode === "chat");
      const root = material ? null : store.getWork(run.work_id)!.root_path;
      const cwd = workingDirectory(provider, root, run.work_id, material ? "blind-" + run.id : run.room);
      const attachments = material ? this.blindAttachments(run.work_id, material.question) : null;
      if (material && attachments?.hashes !== material.attachment_hashes)
        throw new StoreConflict("盲答附件已变化，无法使用原材料");
      if (root && run.access_mode === "write" && await isWorkTree(root)) {
        const capturedRoot = directoryKey(root);
        const before = await capture(capturedRoot);
        skippedBefore = before.skipped;
        pre = {run_id:run.id, work_id:run.work_id, root_path:capturedRoot, base_head:before.head,
          pre_tree_ref:before.ref, post_tree_ref:null, changed_files_json:"[]", diff_summary:"", backup_ref:null, created_at:Date.now()};
        await pinSnapshot(pre,"pre",before.ref);
        store.startSnapshot(pre);
      }
      if (!material) store.bindFactPolicy(run,facts.signature,!!facts.endpoint);
      const session = material ? undefined : store.getSession(run);
      let ref = !isChatSoul && caps.canResumeSession && session?.cwd === cwd ? session.provider_session_ref : null;
      let nextRef = ref;
      let expectedSessionCwd = session?.cwd;
      const sameLocation = () => !material && store.getWork(run.work_id)?.root_path === root &&
        store.getWork(run.work_id)?.work_mode === board?.work.work_mode &&
        workingDirectory(provider, root, run.work_id, run.room) === cwd && store.getSession(run)?.cwd === expectedSessionCwd;
      const saveRef = (fields: Parameters<Store["saveSession"]>[1] = {}) => {
        if (!sameLocation()) return;
        if (!nextRef && !Object.keys(fields).length) return;
        store.transaction(() => {
          store.saveSession(run, { ...fields, cwd, provider_session_ref: !isChatSoul && caps.canResumeSession ? nextRef : null });
          store.saveFactPolicy(run,facts.signature);
        });
      };
      const settle = (status: "stopped" | "usage_limit", details?: Partial<Pick<Run, "error_text" | "usage_json">>) =>
        store.transaction(() => { saveRef(); return { run: store.updateRunStatus(run.id, status, details) }; });
      // Freeze input once. A resume retry must not consume messages received mid-turn.
      const deliveries = material ? undefined : store.roomDeliveries(run.work_id,run.room);
      const skillText = material ? "" : this.skillsFor(run.agent_id);
      const labels = this.senderLabels();
      let supplementLoadedIds: number[] = [];
      let emittedSupplementLoaded = false;
      const crossRoomNotes =
        !material && !boardDraft
          ? run.room === "main"
            ? includeCrossRoomNotes
              ? buildCrossRoomNotes(
                  store.visibleFactHistory(run.work_id, run.agent_id, facts.hashes),
                  "solo_to_main",
                  undefined,
                  undefined,
                  labels,
                )
              : ""
            : supplementMainMsgIds?.length
              ? (() => {
                  const res = buildCrossRoomNotesWithMeta(
                    store.visibleFactHistory(run.work_id, "main", facts.hashes),
                    "main_to_solo",
                    undefined,
                    supplementMainMsgIds,
                    labels,
                  );
                  supplementLoadedIds = res.loadedIds;
                  return res.text;
                })()
              : includeCrossRoomNotes
                ? buildCrossRoomNotes(
                    store.visibleFactHistory(run.work_id, "main", facts.hashes),
                    "main_to_solo",
                    undefined,
                    undefined,
                    labels,
                  )
                : ""
          : "";
      for (;;) {
        const rebuild = !ref;
        if (rebuild && session && (session.provider_session_ref || (session.cwd !== null && session.cwd !== cwd))) {
          if (!sameLocation()) throw new Error("会话目录已变化，无法在旧目录重试");
          store.saveSession(run, { provider_session_ref: null, cwd });
          expectedSessionCwd = cwd;
          store.addMessage({ work_id: run.work_id, room: run.room, sender_kind: "system", sender_id: "system",
            content_md: provider.label + " 会话已重建，早期细节可能丢失" });
        }
        const context = material ? { prompt: material.question, upto: run.trigger_msg_id,
          inputRange: "#" + run.trigger_msg_id } : buildContext(messages, run.agent_id, session?.last_seen_msg_id ?? 0, rebuild, run.trigger_msg_id, deliveries, undefined, labels);
        let perTurn = caps.supportsPerTurnSystemPrompt;
        const assemble = (skills:string) => material ? { prefix: facts.prefix,
          suffix: [material.board_text, material.delivery_ref && "交付快照：" + material.delivery_ref].filter(Boolean).join("\n"),
          full: true } : buildEnvelope(board!, run.room, perTurn, session, rebuild,
          this.canUseFiles(run.agent_id,run.work_id), !run.blind_group_id && !boardDraft, soul, skills, chatTurn, facts.prefix);
        let envelope = assemble(skillText);
        if (perTurn && skillText && adapter.acceptsSystemPrompt && !adapter.acceptsSystemPrompt(outgoing(envelope.prefix))) {
          // Reserve the driver's command-line budget for the complete mandatory rules first.
          let lo = 0, hi = skillText.length;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (adapter.acceptsSystemPrompt(outgoing(assemble(skillText.slice(0,mid)).prefix))) lo = mid;
            else hi = mid - 1;
          }
          envelope = assemble(skillText.slice(0,lo));
        }
        if (perTurn && adapter.acceptsSystemPrompt?.(outgoing(envelope.prefix)) === false) {
          perTurn = false;
          envelope = assemble(skillText);
        }
        const prefix = outgoing(envelope.prefix);
        const suffix = material ? envelope.suffix : outgoing(envelope.suffix);
        const rawPrompt = [perTurn ? "" : prefix, material ? context.prompt : outgoing(context.prompt), crossRoomNotes ? outgoing(crossRoomNotes) : "", suffix].filter(Boolean).join("\n");
        const resolvedImages: { id: string; path: string; mime: string; dataUrl: string }[] = attachments?.images.length
          ? (material && provider.remoteScratchDir === undefined && caps.authKind !== "api_key"
              ? (() => {
                  mkdirSync(cwd, { recursive: true });
                  return attachments.images.map((img) => {
                    const isolatedPath = join(cwd, img.id);
                    copyFileSync(img.path, isolatedPath);
                    return { ...img, path: isolatedPath };
                  });
                })()
              : [...attachments.images])
          : [];
        let prompt = rawPrompt;
        let extraReadableDirs: string[] | undefined;
        const historyAttachments: { id: string; label: string; path: string; mime: string }[] = [];
        if (!material && this.attachmentDataDir) {
          const isApiDriver = caps.authKind === "api_key";
          const isSshDriver = provider.remoteScratchDir !== undefined;
          if (!isApiDriver && !isSshDriver) {
            const attDir = ensureAttachmentDir(this.attachmentDataDir, run.work_id);
            if (attDir) extraReadableDirs = [attDir];
          }
          if (isApiDriver) {
            const triggerIds = trigger ? extractAttachmentIds(trigger.content_md) : [];
            for (const attId of triggerIds.slice(0, 4)) {
              const loaded = readAttachment(this.attachmentDataDir, run.work_id, attId);
              if (loaded) resolvedImages.push(loaded);
            }
            const byId = new Set(resolvedImages.map((img) => img.id));
            const allowedRoomHistoryIds = new Set<string>();
            for (const m of messages) {
              if (m.room !== run.room) continue;
              for (const attId of extractAttachmentIds(m.content_md)) {
                allowedRoomHistoryIds.add(attId);
              }
            }
            const seenHistory = new Set<string>();
            prompt = replaceAttachmentLinks(rawPrompt, (attId, alt) => {
              const label = alt || "图片";
              if (byId.has(attId)) return `[附带图片：${label}]`;
              if (
                this.attachmentDataDir &&
                allowedRoomHistoryIds.has(attId) &&
                !seenHistory.has(attId) &&
                historyAttachments.length < 20
              ) {
                const meta = readAttachmentPath(this.attachmentDataDir, run.work_id, attId);
                if (meta) {
                  seenHistory.add(attId);
                  historyAttachments.push({ id: attId, label, path: meta.path, mime: meta.mime });
                  return `[历史图片附件：${label}（id: ${attId}，如需查看可调用 read_attachment_image）]`;
                }
              }
              return `[历史图片附件：${label}]`;
            });
          } else if (isSshDriver) {
            let unmappedAttachment = false;
            prompt = replaceAttachmentLinks(rawPrompt, (attId, alt) => {
              const label = alt || "图片";
              const meta = readAttachmentPath(this.attachmentDataDir!, run.work_id, attId);
              if (!meta) return `[图片附件：${label}（文件不可用）]`;
              try {
                const remotePath = requireRemotePath(meta.path, map);
                return `[图片附件 ${label}：${remotePath}]`;
              } catch {
                unmappedAttachment = true;
                return `[图片附件：${label}（附件目录未映射到 SSH 远端，无法直接读取）]`;
              }
            });
            if (unmappedAttachment) {
              log("warning", "图片附件目录未映射到 SSH 远端，该引擎无法直接读取图片");
            }
          } else {
            prompt = replaceAttachmentLinks(rawPrompt, (attId, alt) => {
              const label = alt || "图片";
              const meta = readAttachmentPath(this.attachmentDataDir!, run.work_id, attId);
              return meta ? `[图片附件 ${label}：${meta.path}]` : `[图片附件：${label}（文件不可用）]`;
            });
          }
        }
        const snapshot = [prefix, suffix].filter(Boolean).join("\n");
        const systemPrompt = perTurn ? prefix : "";
        const hash = createHash("sha256").update(systemPrompt + "\n" + prompt, "utf8").digest("hex");
        if (previous?.prompt_sha256 && previous.prompt_sha256 !== hash)
          throw new StoreConflict("驱动输入已变化，无法重放原材料");
        store.setRunPrompt(run.id, snapshot, context.upto, version, hash, context.inputRange);
        let reply = "";
        let finalText = "";
        let sawDelta = false;
        let separated = false;
        let usage: { error_text: string } | undefined;
        let sawPermissionDenied = false;
        try {
          await reviewGuard?.();
          if (provider !== this.providers[run.agent_id] || this.factPolicy(run,frozenFacts).signature !== facts.signature)
            throw new StoreConflict("收件人或事实卡在派发期间发生变化，请重试");
          if (!material) {
            const goals = goalText(board!.items);
            this.checkFactBudget(provider,facts.prefix,goals);
            store.recordFactInput(run.id,facts.endpoint,facts.hashes);
          }
          const workWritePolicy = store.getWork(run.work_id)?.write_policy ?? "read_only";
          if (run.access_mode === "write" && !oneShotFullAccess && queuedWritePolicy !== "read_only" && workWritePolicy === "read_only") {
            throw new StoreConflict("工作权限在排队期间已降为仅可查看");
          }
          if (!emittedSupplementLoaded && supplementLoadedIds.length > 0) {
            emittedSupplementLoaded = true;
            const loadedEvent: WebSocketEvent = {
              type: "supplement_loaded",
              work_id: run.work_id,
              room: run.room,
              run_id: run.id,
              message_ids: supplementLoadedIds,
            };
            for (const listener of this.listeners) listener(loadedEvent);
          }
          const extraWorkspaceDirs = !material && provider.remoteScratchDir === undefined && caps.canAccessLocalFiles
            ? (store.getWork(run.work_id)?.extra_roots ?? []).filter((d) => d && d !== cwd)
            : [];
          const workFullAccess = oneShotFullAccess || workWritePolicy === "full_access";
          const globalAllowWriteBash = this.preferences().allowWriteBash !== false;
          const effectiveAllowWriteBash = globalAllowWriteBash && workFullAccess;
          for await (const event of adapter.runTurn({ runId: run.id, cwd, workspaceRoot:pre?.root_path ?? root, sessionRef: ref,
            accessMode: run.access_mode, fullAccess: workFullAccess, allowWriteBash: effectiveAllowWriteBash,
            allowClientPlugins: run.access_mode === "write" && provider.allowClientPlugins?.() === true,
            frozenMaterialsOnly: !!material,
            warmProcess: !material && this.preferences().warmCliProcesses === true,
            ...(extraReadableDirs?.length ? { extraReadableDirs } : {}),
            ...(extraWorkspaceDirs.length ? { extraWorkspaceDirs } : {}),
            ...(resolvedImages.length ? { images: resolvedImages } : {}),
            ...(historyAttachments.length ? { historyAttachments } : {}),
            model: run.model_slug, effort: run.effort_level,
            systemPrompt, prompt })) {
            if (!started && (adapter.isTurnReady?.(run.id) ?? true)) {
              store.updateRunStatus(run.id, "running");
              started = true;
            }
            if (event.kind === "actual_model") store.setActualModel(run.id, event.model);
            log(event.kind, event.kind === "raw" ? event.text : event);
            if (event.kind === "permission_denied") {
              sawPermissionDenied = true;
            }
            if (event.kind === "session_ref") nextRef = event.ref;
            if (started && this.closing) this.stopping.add(run.id);
            if (this.stopping.has(run.id)) break;
            if (event.kind === "message_break") separated = true;
            if (event.kind === "final_text") finalText = event.text;
            if (event.kind === "text_delta") {
              sawDelta = true;
              if (event.text) {
                reply += (separated && reply ? "\n\n" : "") + event.text;
                separated = false;
              }
            }
            if (event.kind === "usage") store.recordUsage(run.id, event.usage);
            if (event.kind === "usage_limit") {
              if (event.resetAt) store.recordUsage(run.id,{resetAt:event.resetAt});
              usage = { error_text: event.text };
              break;
            }
          }
        } catch (error) {
          if (!this.stopping.has(run.id) && error instanceof SessionUnconfirmedError) {
            log("error", error.message);
            if (ref && sameLocation()) {
              store.saveSession(run, { provider_session_ref: null, cwd });
              expectedSessionCwd = cwd;
            }
            throw error;
          }
          if (!this.stopping.has(run.id) && ref && error instanceof SessionInvalidError) {
            log("error", error.message);
            if (run.access_mode === "write" && !error.safeToRetryWrite) {
              if (sameLocation()) {
                store.saveSession(run, { provider_session_ref: null, cwd });
                expectedSessionCwd = cwd;
              }
              throw error;
            }
            if (sameLocation()) {
              store.saveSession(run, { provider_session_ref: null, cwd });
              expectedSessionCwd = cwd;
            }
            ref = null;
            nextRef = null;
            continue;
          }
          if (!this.stopping.has(run.id)) throw error;
        }
        await finalizeSnapshot();
        if (this.stopping.has(run.id)) return settle("stopped");
        if (usage) return settle("usage_limit", usage);
        const rawReply = sawDelta ? reply : finalText;
        if (chatTurn && rawReply.trim() === "[SKIP]") {
          return store.transaction(() => {
            saveRef({last_injected_board_version:version});
            return {run:store.updateRunStatus(run.id,"completed")};
          });
        }
        await reviewGuard?.();
        const parsed = parseActions(rawReply);
        // A delivery review may submit a verdict, not schedule a handoff or change the board.
        const action = reviewGuard ? {review_verdict:parsed.action?.review_verdict} : parsed.action;
        const result = store.transaction(() => {
          if (parsed.error) log("error", parsed.error);
          const reason = action?.pushback?.reason;
          const isReservedChoice = (choiceId: string) =>
            choiceId.startsWith("ask_peer_approve:") ||
            choiceId.startsWith("ask_peer_approve_solo:") ||
            choiceId.startsWith("ask_peer_approve_main:") ||
            choiceId === "ask_peer_reject" ||
            choiceId.startsWith("perm_");
          const choices = new Map(
            (action?.choices ?? []).filter(c => !isReservedChoice(c.id)).map(choice => [choice.id, choice]),
          );
          for (const choice of action?.pushback?.choices ?? []) {
            if (!isReservedChoice(choice.id)) choices.set(choice.id, choice);
          }
          const askPeer = action?.ask_peer;
          let peerBlock = "";
          let hasPeerRequest = false;
          let autoPeerDispatch: { target: AgentId; destRoom: Message["room"] } | undefined;
          const handoff = action?.handoff_to_main;
          const currentWorkForActions = store.getWork(run.work_id);
          const hasAnyHandoff = Boolean(
            handoff && !run.blind_group_id && !boardDraft && run.room !== "main" &&
            board?.work.work_mode === "autonomous" && currentWorkForActions?.work_mode === "autonomous" &&
            currentWorkForActions.members.length >= 2,
          );
          if (askPeer && !run.blind_group_id && !boardDraft && !reviewGuard && run.room !== "main" &&
              askPeer.target !== run.agent_id && currentWorkForActions?.members.includes(askPeer.target) &&
              this.providers[askPeer.target]) {
            const targetLabel = this.providers[askPeer.target]!.label;
            const recommended: "solo" | "main" = askPeer.recommended_room
              ?? (/复核|审计|只读|独立|单间|核验|review|audit/i.test(`${askPeer.reason} ${askPeer.question}`) ? "solo" : "main");
            const destRoom: Message["room"] = recommended === "solo" ? askPeer.target : "main";
            const maxAutoDepth = Math.min(2, currentWorkForActions.max_relay_hops ?? this.preferences().maxRelayHops);
            const canAutoApprove = Boolean(
              currentWorkForActions.auto_approve_peer_ask &&
              !this.closing &&
              !hasAnyHandoff &&
              peerAskDepth < maxAutoDepth &&
              this.isEnabled(askPeer.target) &&
              this.allowsAuto(askPeer.target) &&
              this.canRecipientSeeHashes(run.work_id, destRoom, askPeer.target, facts.hashes) &&
              (recommended === "solo" || currentWorkForActions.members.length >= 2),
            );
            peerBlock = [
              `> **[定向求助申请 → @${targetLabel}]**`,
              `> **理由**：${askPeer.reason}`,
              `> **问题**：${askPeer.question}`,
              `> **建议去向**：${recommended === "solo" ? `派到 @${targetLabel} 单间（仅他可见，独立处理不污染圆桌）` : "派到公共圆桌（全员可见结果）"}`,
              ...(canAutoApprove ? [`> **已自动批准**：按本工作设置自动派往 ${recommended === "solo" ? `@${targetLabel} 单间` : "公共圆桌"}`] : []),
            ].join("\n");
            if (canAutoApprove) {
              autoPeerDispatch = { target: askPeer.target, destRoom };
            } else {
              const soloChoice = {
                id: `ask_peer_approve_solo:${askPeer.target}`,
                label: `派到 @${targetLabel} 单间（仅他可见）${recommended === "solo" ? " · 推荐" : ""}`,
              };
              const mainChoice = {
                id: `ask_peer_approve_main:${askPeer.target}`,
                label: `派到公共圆桌（全员可见）${recommended === "main" ? " · 推荐" : ""}`,
              };
              if (recommended === "solo") {
                choices.set(soloChoice.id, soloChoice);
                choices.set(mainChoice.id, mainChoice);
              } else {
                choices.set(mainChoice.id, mainChoice);
                choices.set(soloChoice.id, soloChoice);
              }
              choices.set("ask_peer_reject", {
                id: "ask_peer_reject",
                label: "暂不求助",
              });
              hasPeerRequest = true;
            }
          }
          const baseContent = [parsed.text, reason].filter(Boolean).join("\n");
          let content = incoming([baseContent, peerBlock].filter(Boolean).join("\n\n"));
          let hasPermPrompt = false;
          if (sawPermissionDenied && !run.blind_group_id && !boardDraft && !reviewGuard) {
            const currentPolicy = store.getWork(run.work_id)?.write_policy ?? "read_only";
            const alreadyFullRun = currentPolicy === "full_access" && run.access_mode === "write";
            const hasBody = Boolean(content.trim());
            if (hasBody) {
              store.addMessage({ work_id: run.work_id, room: run.room, run_id: run.id,
                sender_kind: "system", sender_id: "system", content_md: provider.label + " · " + zhCN.permissionDeniedNotice });
            } else if (alreadyFullRun) {
              content = `当前已处于「完全权限」，但底层工具仍拒绝了本轮操作，因此未生成回复。请检查工作目录路径或对应引擎的本机权限配置。`;
            } else {
              content = `${zhCN.permissionDeniedNotice}本轮未生成回复，请选择处理方式：`;
            }
            if (!alreadyFullRun) {
              if (run.trigger_msg_id) {
                if (currentPolicy === "read_only" || run.access_mode === "read") {
                  choices.set(`perm_retry_once:${run.trigger_msg_id}`, {
                    id: `perm_retry_once:${run.trigger_msg_id}`,
                    label: hasBody ? "本次临时放行并继续" : "本次临时放行并重试",
                  });
                }
                if (currentPolicy !== "full_access") {
                  choices.set(`perm_retry_work:${run.trigger_msg_id}`, {
                    id: `perm_retry_work:${run.trigger_msg_id}`,
                    label: hasBody ? "本工作切为「完全权限」并继续" : "本工作切为「完全权限」并重试",
                  });
                }
              }
              choices.set("perm_keep_readonly", {
                id: "perm_keep_readonly",
                label: "保持当前权限",
              });
              hasPermPrompt = true;
            }
          } else if (sawPermissionDenied) {
            store.addMessage({ work_id: run.work_id, room: run.room, run_id: run.id,
              sender_kind: "system", sender_id: "system", content_md: provider.label + " · " + zhCN.permissionDeniedNotice });
            if (!content.trim()) {
              content = `${zhCN.permissionDeniedNotice}本轮未生成有效回复。`;
            }
          }
          if (run.blind_group_id && !content.trim()) {
            const emptyReason = "该成员本轮未返回有效回复";
            log("error", emptyReason);
            return { run: store.updateRunStatus(run.id, "failed", { error_text: emptyReason }) };
          }
          const message = store.addMessage({ work_id: run.work_id, room: run.room, sender_id: run.agent_id,
            sender_kind: "agent", run_id: run.id, intent: reason ? "pushback" : "normal", content_md: (run.blind_phase === "supplement" ? "【公开后补答】\n" : "") + content,
            mentions_json: JSON.stringify(this.mentions(run.work_id,content)),
            choices_json: choices.size ? JSON.stringify([...choices.values()].map(c => ({ ...c, label: incoming(c.label) }))) : null });
          if (reviewGuard) store.recordReviewReply(run,action?.review_verdict?.verdict,action?.review_verdict?.summary ?? content,action?.review_verdict?.evidence_ids);
          const proposals = action?.blackboard_proposals ?? [];
          if (boardDraft && (proposals.length < 3 || proposals.length > 6 ||
              proposals.some(p => p.evidence_msg_id && !messages.some(m => m.id === p.evidence_msg_id)))) {
            const reason = "黑板起草需要 3–6 条有效建议";
            log("error", reason);
            return { message, run: store.updateRunStatus(run.id, "failed", { error_text: reason }) };
          }
          if (soul && action?.chat_memory_add && store.getWork(run.work_id)?.work_mode === "chat" && this.personaFor(run.agent_id)?.enabled)
            for (const content of new Set(action.chat_memory_add)) store.addMemory(run.agent_id,content,run.work_id,facts.hashes);
          for (const proposal of proposals) {
            const evidence = proposal.evidence_msg_id;
            if (evidence && !messages.some(m => m.id === evidence)) {
              log("error", "黑板提议引用了本房间以外或不存在的消息");
              continue;
            }
            store.createBoardItem({ ...proposal, content: incoming(proposal.content), work_id: run.work_id,
              source_sender_id: run.agent_id, evidence_msg_id: evidence ?? message.id }, run.blind_group_id);
          }
          saveRef({
            last_injected_board_version: snapshot ? version : session?.last_injected_board_version ?? 0,
            // After L0, the next L1 turn must introduce the rules even at board version zero.
            turns_since_full_board: !snapshot ? 6 : envelope.full ? 0 : (session?.turns_since_full_board ?? 0) + 1 });
          let submission: Message | undefined;
          if (hasAnyHandoff && handoff) {
            const excerptText = handoff.excerpt ? incoming(handoff.excerpt) : "";
            const excerptBlock = excerptText
              ? (() => {
                  const maxTicks = Math.max(2, ...(excerptText.match(/`+/g) ?? []).map((s) => s.length));
                  const fence = "`".repeat(maxTicks + 1);
                  return `\n\n[附带文档：单间原文摘录（来自 #${message.id} · 共 ${[...excerptText].length} 字）]\n${fence}text\n${excerptText}\n${fence}`;
                })()
              : "";
            submission = store.addMessage({work_id:run.work_id, room:"main", sender_id:run.agent_id, sender_kind:"agent",
              intent:"handoff", quoted_msg_id:message.id,
              content_md:"> [来自 " + provider.label + " 单间自主递交]\n" + incoming(handoff.summary) + excerptBlock});
          }
          return { message, submission, autoPeerDispatch, hasPeerRequest: hasPeerRequest || hasPermPrompt, run: store.updateRunStatus(run.id, "completed") };
        });
        if (result.hasPeerRequest && result.message) {
          for (const listener of this.listeners) listener({ type: "decision_needed", work_id: run.work_id, message_id: result.message.id });
        }
        const isSealedBlind = Boolean(run.blind_group_id) && run.blind_phase !== "supplement";
        if (result.message && !isSealedBlind && this.router.mentionsHuman(result.message.content_md)) {
          for (const listener of this.listeners) {
            listener({
              type: "human_mentioned",
              work_id: run.work_id,
              room: run.room,
              message_id: result.message.id,
              sender_id: run.agent_id,
              sender_label: provider.label,
            });
          }
        }
        if (!this.closing && result.autoPeerDispatch && result.message) {
          try {
            const { target, destRoom } = result.autoPeerDispatch;
            const chars = Array.from(result.message.content_md);
            const body = chars.length > 6000 ? chars.slice(0, 6000).join("") + "\n…（已截断）" : result.message.content_md;
            const forwarded = store.addMessage({
              work_id: run.work_id,
              room: destRoom,
              intent: "quote",
              sender_kind: "human",
              sender_id: "human",
              quoted_msg_id: result.message.id,
              mentions_json: JSON.stringify([target]),
              content_md: `> [来自 ${provider.label} 单间 · 全局 #${result.message.id}（自动批准定向求助）]\n${body}`,
            });
            const ticket = this.dispatch({
              work_id: run.work_id,
              room: destRoom,
              agent_id: target,
              trigger_msg_id: forwarded.id,
              access_mode: "read",
              peerAskDepth: peerAskDepth + 1,
            });
            void ticket.done.catch(error => this.notice(run.work_id, String(error)));
          } catch (error) {
            this.notice(run.work_id, String(error));
          }
        }
        const handoff = action?.handoff_to_main;
        if (result.submission && handoff?.need_human) {
          for (const listener of this.listeners) listener({type:"decision_needed",work_id:run.work_id,message_id:result.submission.id});
        }
        if (!this.closing && result.submission && !handoff?.need_human && handoff?.targets?.length) {
          try {
            const batch = this.roundtable(result.submission, {}, handoff.targets);
            void batch.done.catch(error => this.notice(run.work_id,String(error)));
          } catch (error) { this.notice(run.work_id,String(error)); }
        }
        return result;
      }
    } catch (error) {
      await finalizeSnapshot();
      const message = error instanceof Error && error.message ? error.message : String(error);
      log("error", message);
      return { run: store.updateRunStatus(run.id, "failed", { error_text: message }) };
    } finally { this.stopping.delete(run.id); }
  }
}
