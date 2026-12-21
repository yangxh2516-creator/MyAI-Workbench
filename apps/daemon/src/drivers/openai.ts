import type { ProviderCapabilities } from "@myai/shared/capabilities";
import { keyOptional, type AgentConfig } from "../config.ts";
import { object } from "./spawn.ts";
import { usageEvents } from "./usage.ts";
import type { DriverAdapter, DriverEvent, TurnInput } from "./types.ts";

import { readFile, realpath } from "node:fs/promises";
import type { RunUsage } from "@myai/shared/contracts";
import { apiExtraTools, extractImageTextOcr, fetchWebpage, formatWebToolError, isTextOnlyApiModel, readAttachmentImageSchema, searchWeb } from "./web-tools.ts";
import { executeWorkspaceTool, workspaceTools } from "./workspace-files.ts";

async function* frames(body:ReadableStream<Uint8Array>,idle:() => void) {
  const decoder = new TextDecoder();
  let buffer = "", data:string[] = [], dataLength = 0, finished = false, started = false;
  const maxFrame = 1024 * 1024;
  for await (const bytes of body) {
    if (started) idle();
    buffer += decoder.decode(bytes,{stream:true});
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0,newline).replace(/\r$/,"");
      buffer = buffer.slice(newline+1);
      if (line.startsWith("data:")) {
        dataLength += line.length;
        if (dataLength > maxFrame) throw new Error("API 流式帧过大");
        data.push(line.slice(5).trimStart());
        continue;
      }
      if (line || !data.length) continue;
      const payload = data.join("\n");
      data = [];
      dataLength = 0;
      if (payload.trim() === "[DONE]") return;
      let frame;
      try { frame = object(JSON.parse(payload)); } catch { throw new Error("无效的 API 流式帧"); }
      if (frame.error) throw new Error("API 流式响应报告错误");
      if (Array.isArray(frame.choices) || frame.usage) { started = true; idle(); }
      if (object(Array.isArray(frame.choices) ? frame.choices[0] : null).finish_reason) finished = true;
      yield frame;
    }
    if (buffer.length + dataLength > maxFrame) throw new Error("API 流式帧过大");
  }
  if (!finished) throw new Error("API 流在完成标记前中断");
}

const SAFE_DIAG_TOKEN = /^[A-Za-z0-9._:-]{1,64}$/;

function sanitizeErrorDetail(text: string, secret?: string): string {
  const mask = secret?.includes("*") ? "•••" : "***";
  let clean = text.replace(/\s+/g, " ").trim();
  if (secret && secret.length >= 1) {
    clean = clean.split(secret).join(mask);
    const trimmed = secret.trim();
    if (trimmed.length >= 1 && trimmed !== secret) clean = clean.split(trimmed).join(mask);
  }
  clean = clean
    .replace(/\bBearer\s+\S+/gi, `Bearer ${mask}`)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, mask)
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|token|secret|password)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;}{\]]+)/gi, `$1${mask}`);
  return clean.slice(0, 240);
}

function pickSafeIdent(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (SAFE_DIAG_TOKEN.test(trimmed)) return trimmed;
  }
  return "";
}

async function readErrorDetail(response: Response, secret?: string): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < 4096) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const take = value.subarray(0, 4096 - total);
      chunks.push(take);
      total += take.length;
    }
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => {});
  }
  const raw = Buffer.concat(chunks, total).toString("utf8").trim();
  if (!raw) return "";
  try {
    const parsed = object(JSON.parse(raw));
    const errObj = object(parsed.error);
    const code = pickSafeIdent(errObj.code) || pickSafeIdent(parsed.code);
    const type = pickSafeIdent(errObj.type) || pickSafeIdent(parsed.type);
    const param = pickSafeIdent(errObj.param) || pickSafeIdent(parsed.param);
    const msgRaw = typeof errObj.message === "string" ? errObj.message : typeof parsed.message === "string" ? parsed.message : "";
    const meta = [code || type, param ? `param=${param}` : ""].filter(Boolean).join(", ");
    const msg = msgRaw.trim();
    const combined = meta && msg ? `${meta}: ${msg}` : msg || meta;
    if (!combined) return "";
    return sanitizeErrorDetail(combined, secret);
  } catch {
    // Never echo raw non-JSON upstream bodies (e.g., proxy HTML or header dumps).
    return "";
  }
}

export class OpenAiDriver implements DriverAdapter {
  get capabilities():ProviderCapabilities { return {authKind:"api_key",allowAutoParticipate: true, canAccessLocalFiles:this.agent.allowWorkspaceFiles !== false,
    canSelectModelPerTurn:true,supportedEfforts:[],canResumeSession:false,supportsPerTurnSystemPrompt:true,
    canEnforceReadOnly:true,canStopMidTurn:true,reportsUsageLimitResetAt:false}; }
  private active = new Map<string,AbortController>();
  constructor(private readonly agent:AgentConfig, private readonly credential:()=>string|undefined, private readonly checkRoot:(root:string)=>void = () => {}) {}
  async health() { return {commandAvailable:true,filesReachable:null}; }
  async stopTurn(id:string) { this.active.get(id)?.abort(); }

  async *runTurn(turn:TurnInput):AsyncGenerator<DriverEvent> {
    const key = this.credential();
    if ((!key && !keyOptional(this.agent)) || this.agent.transport.kind !== "api") throw new Error("该 AI 缺少有效的 API 密钥");
    const model = turn.model ?? this.agent.defaultModel ?? this.agent.models?.[0]?.id;
    if (!model) throw new Error("请选择模型");
    const controller = new AbortController();
    this.active.set(turn.runId,controller);
    const timeout = () => controller.abort(new Error("API 响应超时"));
    let timer = setTimeout(timeout,60000);
    try {
      yield {kind:"turn_started"};
      const url = this.agent.transport.baseUrl.replace(/\/+$/, "") + "/chat/completions";
      const messages:Record<string,unknown>[] = [];
      if (turn.systemPrompt.trim()) messages.push({role:"system",content:turn.systemPrompt});
      const textOnlyModel = isTextOnlyApiModel(this.agent.transport.baseUrl, model);
      if (turn.images?.length) {
        if (textOnlyModel) {
          const ocrBlocks: string[] = [];
          for (const img of turn.images) {
            const text = await extractImageTextOcr(img.path, controller.signal);
            ocrBlocks.push(
              text
                ? `[图片本地 OCR 文字 · ${img.id}]\n${text}\n[/图片本地 OCR 文字]`
                : `[图片 · ${img.id}：当前模型不支持视觉输入，且本地 OCR 未提取到可读文字]`,
            );
          }
          messages.push({ role: "user", content: [turn.prompt, ...ocrBlocks].join("\n\n") });
        } else {
          messages.push({
            role: "user",
            content: [
              { type: "text", text: turn.prompt },
              ...turn.images.map(img => ({ type: "image_url", image_url: { url: img.dataUrl } })),
            ],
          });
        }
      } else {
        messages.push({role:"user",content:turn.prompt});
      }
      const root = this.capabilities.canAccessLocalFiles && turn.workspaceRoot ? await realpath(turn.workspaceRoot) : null;
      const extraRoots: (string | null)[] = [];
      if (root && this.capabilities.canAccessLocalFiles && !turn.frozenMaterialsOnly && turn.extraWorkspaceDirs?.length) {
        const seen = new Set<string>([root]);
        for (const extraDir of turn.extraWorkspaceDirs) {
          try {
            const resolvedExtra = await realpath(extraDir);
            if (!seen.has(resolvedExtra)) {
              seen.add(resolvedExtra);
              extraRoots.push(resolvedExtra);
            } else {
              extraRoots.push(null);
            }
          } catch {
            // Preserve slot index so subsequent extra roots keep stable @extra/<n> numbering.
            extraRoots.push(null);
          }
        }
      }
      const write = turn.accessMode === "write";
      const historyById = new Map((turn.historyAttachments ?? []).map((att) => [att.id, att]));
      const allowWebFetch = !turn.frozenMaterialsOnly;
      const allowAttachmentRead = !turn.frozenMaterialsOnly && historyById.size > 0;
      const total:Record<string,number> = {};
      // Preserve tool_call_id pairs, recent rounds, write receipts and errors.
      // Only successful reads can be retrieved again by the model.
      const reads: { round: number; message: { content: string } }[] = [];
      let previousHadText = false;
      for (let round=0; round<12; round++) {
        controller.signal.throwIfAborted();
        let remaining = 24_000;
        for (let i = reads.length - 1; i >= 0; i--) {
          const read = reads[i]!;
          if (round - read.round <= 3) continue;
          const text = read.message.content;
          if (text.length > remaining && text.length > 1024) {
            read.message.content = text.slice(0, 480).replace(/[\uD800-\uDBFF]$/, "") +
              "\n[… 较早的只读工具结果已缩短，核对细节请重新读取相关范围 …]\n" +
              text.slice(-320).replace(/^[\uDC00-\uDFFF]/, "");
          }
          remaining = Math.max(0, remaining - read.message.content.length);
        }
        const wsTools = root && this.capabilities.canAccessLocalFiles && !turn.frozenMaterialsOnly ? workspaceTools(write) : [];
        const extraTools = apiExtraTools({ allowWebFetch, allowAttachmentRead });
        const combinedTools = [...wsTools, ...extraTools];
        const tools = combinedTools.length > 0 ? combinedTools : undefined;
        const body = {model,stream:true,messages,...(tools && {tools})};
        const request = (includeUsage: boolean) => fetch(url, {
          method: "POST", redirect: "error", signal: controller.signal,
          headers: { ...(key && {Authorization: "Bearer " + key}), "Content-Type": "application/json" },
          body: JSON.stringify(includeUsage ? { ...body, stream_options: { include_usage: true } } : body),
        });
        let response = await request(true);
        if (response.status === 400) {
          await response.body?.cancel();
          controller.signal.throwIfAborted();
          response = await request(false);
        }
        if (response.status === 402 || response.status === 429) {
          yield {kind:"usage_limit",text:response.status === 402 ? "账户余额不足" : "请求已触及额度限制"};
          return;
        }
        if ([401,403].includes(response.status)) {
          await response.body?.cancel().catch(() => {});
          throw new Error("鉴权失败（HTTP " + response.status + "）");
        }
        if (!response.ok || !response.body) {
          const detail = await readErrorDetail(response, key);
          throw new Error("API 请求失败（HTTP " + response.status + (detail ? "：" + detail : "") + "）");
        }
        let reportedModel:string | undefined;
        let content = "", finishReason:unknown, argSize = 0;
        const calls = new Map<number,{id:string;type:"function";function:{name:string;arguments:string}}>();
        const roundUsage:RunUsage = {};
        const idle = () => { clearTimeout(timer); timer = setTimeout(timeout,120000); };
        for await (const frame of frames(response.body,idle)) {
          if (typeof frame.model === "string" && frame.model.trim() && frame.model !== reportedModel) {
            reportedModel = frame.model;
            yield {kind:"actual_model", model:reportedModel};
          }
          const choice = object(Array.isArray(frame.choices) ? frame.choices[0] : null);
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = object(choice.delta);
          if (typeof delta.reasoning_content === "string") yield {kind:"reasoning",text:delta.reasoning_content};
          if (typeof delta.content === "string" && delta.content.length) {
            if (!content && previousHadText) yield {kind:"message_break"};
            content += delta.content;
            yield {kind:"text_delta",text:delta.content};
          }
          if (Array.isArray(delta.tool_calls)) for (const fragment of delta.tool_calls) {
            const part = object(fragment), fn = object(part.function);
            if (typeof part.index !== "number" || !Number.isInteger(part.index) || part.index < 0 || part.index >= 32)
              throw new Error("Invalid tool call index");
            const call = calls.get(part.index) ?? {id:"",type:"function" as const,function:{name:"",arguments:""}};
            if (typeof part.id === "string") call.id += part.id;
            if (typeof fn.name === "string") call.function.name += fn.name;
            if (typeof fn.arguments === "string") { call.function.arguments += fn.arguments; argSize += fn.arguments.length; }
            if (argSize > 1024*1024 || call.id.length > 256 || call.function.name.length > 64) throw new Error("Tool call too large");
            calls.set(part.index,call);
          }
          for (const event of usageEvents(frame.usage)) if (event.kind === "usage") {
            Object.assign(roundUsage,event.usage);
            const cumulative: RunUsage = {...total};
            for (const [key,value] of Object.entries(roundUsage))
              if (typeof value === "number" && key !== "context_tokens" && key !== "context_window") {
                (cumulative as Record<string, number>)[key] = ((total as Record<string, number>)[key] ?? 0) + value;
              }
            if (typeof roundUsage.input_tokens === "number" && cumulative.input_tokens !== roundUsage.input_tokens) {
              cumulative.context_tokens = roundUsage.input_tokens;
            }
            yield {kind:"usage",usage:cumulative};
          }
        }
        previousHadText = content.length > 0;
        if (!calls.size) return;
        if (!tools || finishReason !== "tool_calls") throw new Error("Unexpected or incomplete tool call");
        if (round === 11) throw new Error("Tool round limit reached");
        const ordered = [...calls.entries()].sort(([a],[b]) => a-b).map(([,call]) => call);
        if (ordered.some(call => !call.id || !call.function.name) || new Set(ordered.map(call => call.id)).size !== ordered.length)
          throw new Error("Invalid tool call");
        messages.push({role:"assistant",content:content || null,tool_calls:ordered});
        const loadedVisionImages: { id: string; label: string; dataUrl: string }[] = [];
        for (const call of ordered) {
          controller.signal.throwIfAborted();
          yield {kind:"tool_call",text:call.function.name};
          let result:string;
          let success = true;
          try {
            const parsedArgs = JSON.parse(call.function.arguments || "{}");
            if (call.function.name === "search_web") {
              if (!allowWebFetch) throw new Error("Web search is disabled");
              result = await searchWeb(String((parsedArgs as { query?: unknown }).query ?? ""), controller.signal);
            } else if (call.function.name === "fetch_webpage") {
              if (!allowWebFetch) throw new Error("Web fetch is disabled");
              result = await fetchWebpage(String((parsedArgs as { url?: unknown }).url ?? ""), controller.signal);
            } else if (call.function.name === "read_attachment_image") {
              if (!allowAttachmentRead) throw new Error("Attachment reading is unavailable");
              const { attachment_id } = readAttachmentImageSchema.parse(parsedArgs);
              const att = historyById.get(attachment_id);
              if (!att) throw new Error("Attachment not found in current room history");
              const ocrText = await extractImageTextOcr(att.path, controller.signal);
              if (!textOnlyModel) {
                const bytes = await readFile(att.path);
                if (bytes.byteLength <= 10 * 1024 * 1024) {
                  loadedVisionImages.push({
                    id: att.id,
                    label: att.label,
                    dataUrl: `data:${att.mime};base64,${bytes.toString("base64")}`,
                  });
                }
              }
              result = JSON.stringify({
                attachment_id: att.id,
                label: att.label,
                visual_attached: !textOnlyModel && loadedVisionImages.some((i) => i.id === att.id),
                ...(ocrText ? { ocr_text: ocrText } : { note: textOnlyModel ? "当前模型不支持视觉输入，且本地 OCR 未提取到文字" : "图片已加载到下一条视觉消息中" }),
              });
            } else {
              if (!root || !this.capabilities.canAccessLocalFiles) throw new Error("Workspace file access disabled");
              this.checkRoot(root);
              for (const extra of extraRoots) if (extra) this.checkRoot(extra);
              result = await executeWorkspaceTool(root,write,call.function.name,parsedArgs,controller.signal,extraRoots);
            }
          } catch (err) {
            controller.signal.throwIfAborted();
            success = false;
            const isWebTool = call.function.name === "search_web" || call.function.name === "fetch_webpage";
            const msg = isWebTool
              ? formatWebToolError(err)
              : err instanceof Error && !("code" in err)
                ? err.message
                : "Tool operation denied or unavailable";
            result = JSON.stringify({ error: msg });
          }
          const message = {role:"tool",tool_call_id:call.id,content:result};
          messages.push(message);
          if (success && ["list_files", "grep_files", "read_file", "fetch_webpage", "search_web"].includes(call.function.name)) {
            reads.push({ round, message });
          }
        }
        if (loadedVisionImages.length > 0) {
          messages.push({
            role: "user",
            content: [
              { type: "text", text: `以下是你刚请求查看的历史图片附件（${loadedVisionImages.map((i) => i.label).join("、")}）：` },
              ...loadedVisionImages.map((img) => ({ type: "image_url", image_url: { url: img.dataUrl } })),
            ],
          });
        }
        for (const [key,value] of Object.entries(roundUsage))
          if (typeof value === "number") total[key] = (total[key] ?? 0)+value;
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
      this.active.delete(turn.runId);
    }
  }
}
