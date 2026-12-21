import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ClaudeDriver, LocalClaudeDriver } from "../src/drivers/claude.ts";
import { CodexDriver } from "../src/drivers/codex.ts";
import { GeminiDriver } from "../src/drivers/gemini.ts";
import { problem, type ProcessDriver } from "../src/drivers/spawn.ts";
import { SessionInvalidError, type TurnInput } from "../src/drivers/types.ts";

const turn: TurnInput = { runId: "test", cwd: "/tmp/test", prompt: "你好", systemPrompt: "信封", model: null,
  effort: "low", accessMode: "read", sessionRef: null };
const claude = new ClaudeDriver({ target: "vm", remoteScript: "/script", command: "/claude", pathMap: [] });
const codex = new CodexDriver("codex.exe"), agy = new GeminiDriver("agy.exe");
function replay(driver: ProcessDriver, file: string, input = turn) {
  const decoder = driver.decoder(input);
  const events = readFileSync(new URL("./fixtures/" + file + ".jsonl", import.meta.url), "utf8").trim().split(/\r?\n/)
    .flatMap(line => decoder.parse(JSON.parse(line)));
  expect(decoder.terminal).toBe(true);
  return events;
}
describe("recorded wire protocols", () => {
  it("counts only new agy steps across the captured conversation, including cached reads once",()=>{
    const first=replay(agy,"gemini/new-session");
    const session=first.find(e=>e.kind==="session_ref")!;
    const second=replay(agy,"gemini/resume",{...turn,sessionRef:session.ref});
    const usage=[first,second].map(events=>events.find(e=>e.kind==="usage")!.usage);
    const totals=usage.map(u=>u.input_tokens!+u.output_tokens!);
    expect(totals).toEqual([10821,11830]);
    expect(totals[0]!+totals[1]!).toBe(22651);
    expect(usage[1]).toMatchObject({input_tokens:11826,cached_input_tokens:8780,output_tokens:4,
      context_tokens:11826,usage_scope:"turn"});
    expect(replay(agy,"gemini/read-denied").find(e=>e.kind==="usage")?.usage)
      .toMatchObject({input_tokens:21984,cached_input_tokens:8796,output_tokens:314,context_tokens:11144});
  });
  it("deduplicates repeated step frames and keeps the last context size across tools",()=>{
    const d=agy.decoder({...turn,sessionRef:"s"});
    d.parse({event:"init",conversation_id:"s"});
    for(const i of [4,4,6]){
      d.parse({event:"step_update",step_update:{step_index:i,step_type:"agent_response",state:"DONE",
        usage:{input_tokens:i,cache_read_tokens:5,output_tokens:3,thinking_tokens:1}}});
    }
    const event=d.parse({event:"result",result:{status:"SUCCESS",usage:{input_tokens:1000,output_tokens:40}}})
      .find(e=>e.kind==="usage");
    expect(event).toMatchObject({usage:{usage_scope:"turn",input_tokens:20,cached_input_tokens:10,
      output_tokens:6,reasoning_tokens:2,context_tokens:11},agyTotal:{input_tokens:1000,output_tokens:40}});
  });

  it("only treats refused or failed Codex tools as permission diagnostics", () => {
    const decoder = codex.decoder(turn);
    const parse = (item: object, type = "item.completed") => decoder.parse({type, item: {type:"command_execution", ...item}})
      .filter(e => e.kind === "permission_denied");
    const source = 'if (/blocked by policy|permission denied/i.test(output)) {';
    expect(parse({status:"completed", exit_code:0, aggregated_output:source})).toEqual([]);
    expect(parse({status:"completed", exit_code:0, aggregated_output:"Permission denied"})).toEqual([]);
    expect(parse({status:"failed", exit_code:1, aggregated_output:source})).toEqual([]);
    expect(parse({status:"failed", exit_code:1, aggregated_output:"Permission denied"}, "item.started")).toEqual([]);
    expect(parse({status:"failed", exit_code:1, aggregated_output:"cat: file: Permission denied"}))
      .toMatchObject([{kind:"permission_denied",operation:"command"}]);
    expect(parse({type:"file_change",status:"declined"})).toMatchObject([{operation:"file"}]);
    expect(parse({type:"mcp_tool_call",error:{message:"Access is denied."}})).toMatchObject([{operation:"tool"}]);
    expect(parse({status:"failed", exit_code:1, aggregated_output:"file not found"})).toEqual([]);
  });
  it.each([true, false])("gates Claude write-mode Bash (%s)", allowWriteBash => {
    const args = claude.invocation({...turn, accessMode:"write", allowWriteBash}).args.at(-1)!;
    const decoded = [...args.matchAll(/'([A-Za-z0-9+/=]+)'/g)].map(m => Buffer.from(m[1],"base64").toString());
    expect(decoded).toContain("--setting-sources");
    expect(decoded[decoded.indexOf("--setting-sources")+1]).toBe("user");
    expect(decoded[decoded.indexOf("--tools")+1]).toBe("Read,Grep,Glob,Edit,Write"+(allowWriteBash ? ",Bash" : "")+",WebSearch,WebFetch");
    expect(decoded[decoded.indexOf("--permission-mode")+1]).toBe("acceptEdits");
    expect(decoded).toContain("--allowedTools");
    expect(decoded[decoded.indexOf("--allowedTools")+1]).toBe(allowWriteBash ? "Bash,WebSearch,WebFetch" : "WebSearch,WebFetch");
  });
  it("U31 sends frozen images without giving Claude or Codex a normal project session", () => {
    const image = { id: "figure", path: "F:/images/figure.png", mime: "image/png", dataUrl: "data:image/png;base64,YQ==" };
    const input = { ...turn, frozenMaterialsOnly: true, images: [image] };
    const invocation = claude.invocation(input);
    const args = [...invocation.args.at(-1)!.matchAll(/'([A-Za-z0-9+/=]*)'/g)].map(m => Buffer.from(m[1], "base64").toString());
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--no-session-persistence");
    expect(JSON.parse(invocation.stdin).message.content[1].source.data).toBe("YQ==");
    expect(() => claude.decoder(input).parse({ type: "system", subtype: "init", tools: ["Read"] })).toThrow(/盲答/);
    const flags = codex.invocation(input).args;
    expect(flags).toContain("--ephemeral");
    expect(flags.slice(flags.indexOf("--image"), flags.indexOf("--image") + 2)).toEqual(["--image", image.path]);
    expect(flags).not.toContain("resume");
  });
  it("supports agy effort levels and omits conflicting --effort when model pins effort", () => {
    expect(agy.capabilities.supportedEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    const {args} = agy.invocation({...turn,model:"gemini-4-neon",effort:"xhigh"});
    expect(args).toContain("gemini-4-neon");
    expect(args).toContain("--effort");
    expect(args[args.indexOf("--effort")+1]).toBe("xhigh");
    expect(agy.invocation({...turn,model:"gemini-4-neon-high",effort:"medium"}).args).not.toContain("--effort");
    expect(agy.invocation({...turn,model:"gemini-4-neon-high",effort:null}).args).not.toContain("--effort");
    const initEvents = agy.decoder(turn).parse({ event: "init", conversation_id: "c1", init: { model: "gemini-4-neon-high" } });
    expect(initEvents).toContainEqual({ kind: "actual_model", model: "gemini-4-neon-high" });
    const readArgs = agy.invocation({ ...turn, accessMode: "read", allowWriteBash: false }).args;
    expect(readArgs).toContain("--sandbox");
    expect(readArgs[readArgs.indexOf("--mode") + 1]).toBe("plan");
    const wsWriteArgs = agy.invocation({ ...turn, accessMode: "write", allowWriteBash: false }).args;
    expect(wsWriteArgs).toContain("--sandbox");
    expect(wsWriteArgs[wsWriteArgs.indexOf("--mode") + 1]).toBe("auto");
    expect(wsWriteArgs).not.toContain("--dangerously-skip-permissions");
    const fullWriteArgs = agy.invocation({ ...turn, accessMode: "write", allowWriteBash: true }).args;
    expect(fullWriteArgs).not.toContain("--sandbox");
    expect(fullWriteArgs[fullWriteArgs.indexOf("--mode") + 1]).toBe("auto");
    expect(fullWriteArgs).toContain("--dangerously-skip-permissions");
    const sandboxImgArgs = agy.invocation({
      ...turn,
      accessMode: "read",
      extraReadableDirs: ["/data/works/w1/attachments"],
      images: [{ id: "1.png", path: "/data/works/w1/attachments/1.png", mime: "image/png", dataUrl: "data:image/png;base64," }],
    }).args;
    expect(sandboxImgArgs).toContain("--add-dir");
    expect(sandboxImgArgs.filter((a) => a === "--add-dir")).toHaveLength(1);
    expect(sandboxImgArgs[sandboxImgArgs.indexOf("--add-dir") + 1]).toBe("/data/works/w1/attachments");
    const blindImgArgs = agy.invocation({
      ...turn,
      accessMode: "read",
      frozenMaterialsOnly: true,
      extraReadableDirs: ["/data/works/w1/attachments"],
      images: [{ id: "1.png", path: "/data/works/w1/attachments/1.png", mime: "image/png", dataUrl: "data:image/png;base64," }],
    }).args;
    expect(blindImgArgs).not.toContain("--add-dir");
    expect(blindImgArgs).not.toContain("/data/works/w1/attachments");
    expect(agy.invocation({ ...turn, accessMode: "write", allowWriteBash: true, extraReadableDirs: ["/data/works/w1/attachments"] }).args)
      .not.toContain("--add-dir");
  });
  it.each(["new-session", "resume-snapshot-default-STALE", "resume-snapshot-off"])("decodes Claude %s", file => {
    const events = replay(claude, "claude/" + file);
    expect(events.filter(e => e.kind === "session_ref")).toHaveLength(2);
    expect(events.some(e => e.kind === "text_delta")).toBe(true);
    expect(events.some(e => e.kind === "final_text")).toBe(true);
  });
  it("keeps tool results and top-level text boundaries", () => {
    const events = replay(claude, "claude/multi-text-blocks-and-tool");
    for (const kind of ["tool_call", "tool_result", "message_break", "final_text"])
      expect(events.some(e => e.kind === kind)).toBe(true);
    expect(claude.decoder(turn).parse({ type: "assistant", parent_tool_use_id: "child", message: { content: [{ type: "text", text: "nested" }] } })).toEqual([]);
    expect(replay(claude, "claude/permission-denied", { ...turn, accessMode: "write" }).some(e => e.kind === "permission_denied")).toBe(true);
  });
  it("enforces isolation on init and on tool use, and only warns about pending connectors", () => {
    const decoder = claude.decoder(turn);
    expect(decoder.parse({ type: "system", subtype: "init", mcp_servers: [{}] })[0].kind).toBe("warning");
    expect(() => decoder.parse({ type: "system", subtype: "init", tools: ["mcp__bad"] })).toThrow(/只读隔离失效/);
    expect(() => decoder.parse({ type: "assistant", parent_tool_use_id: "nested", message: { content: [{ type: "tool_use", name: "mcp__bad" }] } })).toThrow(/只读隔离失效/);
  });
  it("always disables prompt snapshots and falls back to stdin above the encoded budget", () => {
    for (const sessionRef of [null, "ref"]) {
      const command = claude.invocation({ ...turn, sessionRef }).args.at(-1)!;
      const args = [...command.matchAll(/'([A-Za-z0-9+/=]+)'/g)].map(m => Buffer.from(m[1], "base64").toString());
      expect(args.slice(args.indexOf("--system-prompt-snapshot"), args.indexOf("--system-prompt-snapshot")+2)).toEqual(["--system-prompt-snapshot", "off"]);
      for (const arg of ["--strict-mcp-config", "Read,Grep,Glob,WebSearch,WebFetch", "--permission-prompts", "none", "--append-system-prompt", "信封"])
        expect(args).toContain(arg);
      expect(command).not.toContain(turn.prompt);
    }
    const systemPrompt = "字".repeat(5000);
    const invocation = claude.invocation({ ...turn, systemPrompt });
    expect(invocation.stdin).toBe(systemPrompt + "\n" + turn.prompt);
    expect(invocation.args.at(-1)).not.toContain(Buffer.from("--append-system-prompt").toString("base64"));
  });
  it.each([["codex", codex], ["gemini", agy]] as const)("%s new/resume and read probe", (folder, driver) => {
    for (const [file, text] of [["new-session", "OK"], ["resume", "MAPLE37"]]) {
      const input = folder === "codex" && file === "resume"
        ? { ...turn, sessionRef: "00000000-0000-4000-8000-000000000001" }
        : turn;
      const events = replay(driver, folder + "/" + file, input);
      expect(events.find(e => e.kind === "session_ref")).toBeDefined();
      expect(events.flatMap(e => e.kind === "text_delta" ? [e.text] : []).join("")).toContain(text);
    }
    const events = replay(driver, folder + "/read-denied");
    if (driver === agy) expect(events.some(e => e.kind === "permission_denied")).toBe(true);
    else expect(events.some(e => e.kind === "text_delta" && e.text.includes("DENIED"))).toBe(true);
  });
  it("reads only known Claude windows and treats missing utilization as unknown",()=>{
    const parser=claude.decoder(turn);
    const result=parser.parse({type:"rate_limit_event",rate_limit_info:{status:"allowed",resetsAt:1800000000,rateLimitType:"five_hour",
      secret:"PRIVATE",unifiedWindows:{seven_day:{status:"allowed_warning",utilization:0.81,resetsAt:1800000001}}}});
    expect(result).toEqual([{kind:"claude_quota",windows:[
      {window:"five_hour",remaining:undefined,reset:new Date(1800000000000).toISOString(),limited:false},
      {window:"seven_day",remaining:19,reset:new Date(1800000001000).toISOString(),limited:false}]}]);
    expect(parser.parse({type:"rate_limit_event",rate_limit_info:{status:"allowed",utilization:81,resetsAt:1e30,rateLimitType:"five_hour"}})).toEqual([]);
  });
  it("maps explicit limit errors, reset timestamps and silently replaced agy sessions", () => {
    expect(claude.decoder(turn).parse({ type: "rate_limit_event", rate_limit_info: {status:"rejected", resetsAt: 100} }))
      .toEqual([{ kind: "usage_limit", text:"rate limit", resetAt:new Date(100000).toISOString() }]);
    expect(codex.decoder(turn).parse({ type: "turn.failed", error:{ message:"429 quota" } })[0].kind).toBe("usage_limit");
    expect(agy.decoder(turn).parse({event:"result", result:{status:"ERROR", message:"quota exceeded"}})[0].kind).toBe("usage_limit");
    expect(() => agy.decoder({ ...turn, sessionRef:"missing" }).parse({event:"init",conversation_id:"replacement"})).toThrow(/未恢复/);
    expect(() => problem("thread/resume failed: no rollout found for thread id 00000000-0000-4000-8000-000000000000 (code -32600)", true))
      .toThrow(SessionInvalidError);
  });
});

it("normalizes terminal fixture usage without inferring costs", () => {
  for (const [driver,fixture] of [[claude,"claude"],[codex,"codex"],[agy,"gemini"]] as const) {
    const usage = replay(driver,fixture+"/new-session").find(e => e.kind === "usage")?.usage;
    expect(usage?.output_tokens).toBeGreaterThan(0);
    expect(usage?.cached_input_tokens).toBeDefined();
    if (driver === claude) expect(usage?.input_tokens).toBe(2 + 2465 + 658);
    expect(usage?.cost_usd !== undefined).toBe(driver === claude);
  }
  const geminiMulti = replay(agy, "gemini/read-denied").find(e => e.kind === "usage")?.usage;
  expect(geminiMulti?.context_tokens).toBe(2348 + 8796);
  const claudeMulti = replay(claude, "claude/multi-text-blocks-and-tool").find(e => e.kind === "usage")?.usage;
  expect(claudeMulti?.context_tokens).toBe(2 + 3662 + 4191);
  expect(claudeMulti?.context_window).toBe(1_000_000);
});

it("restricts automatic participation by adapter rather than configured agent id",()=>{
  expect(agy.capabilities.allowAutoParticipate).toBe(false);
  expect(claude.capabilities.allowAutoParticipate).toBe(true);
  expect(codex.capabilities.allowAutoParticipate).toBe(true);
});

it("scopes Claude write-mode Bash toggle and includes WebSearch/WebFetch in non-blind modes", () => {
  const localClaude = new LocalClaudeDriver("claude");
  const readOnly = localClaude.invocation({ ...turn, accessMode: "read" });
  expect(readOnly.args[readOnly.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,WebSearch,WebFetch");
  expect(readOnly.args[readOnly.args.indexOf("--allowedTools") + 1]).toBe("WebSearch,WebFetch");

  const withBash = localClaude.invocation({ ...turn, accessMode: "write", allowWriteBash: true });
  expect(withBash.args).toContain("--permission-mode");
  expect(withBash.args[withBash.args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  expect(withBash.args).not.toContain("bypassPermissions");
  expect(withBash.args).toContain("--allowedTools");
  expect(withBash.args[withBash.args.indexOf("--allowedTools") + 1]).toBe("Bash,WebSearch,WebFetch");
  expect(withBash.args[withBash.args.indexOf("--tools") + 1]).toContain("Bash");
  expect(withBash.args[withBash.args.indexOf("--tools") + 1]).toContain("WebSearch,WebFetch");

  const withoutBash = localClaude.invocation({ ...turn, accessMode: "write", allowWriteBash: false });
  expect(withoutBash.args[withoutBash.args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  expect(withoutBash.args).not.toContain("bypassPermissions");
  expect(withoutBash.args[withoutBash.args.indexOf("--allowedTools") + 1]).toBe("WebSearch,WebFetch");
  expect(withoutBash.args[withoutBash.args.indexOf("--tools") + 1]).not.toContain("Bash");
  expect(withoutBash.args[withoutBash.args.indexOf("--tools") + 1]).toContain("WebSearch,WebFetch");

  const fullWithBash = localClaude.invocation({ ...turn, accessMode: "write", fullAccess: true, allowWriteBash: true });
  expect(fullWithBash.args[fullWithBash.args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
  expect(fullWithBash.args[fullWithBash.args.indexOf("--tools") + 1]).toContain("Bash");
  expect(fullWithBash.args[fullWithBash.args.indexOf("--tools") + 1]).toContain("WebSearch,WebFetch");

  const fullWithoutBash = localClaude.invocation({ ...turn, accessMode: "write", fullAccess: true, allowWriteBash: false });
  expect(fullWithoutBash.args[fullWithoutBash.args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
  expect(fullWithoutBash.args[fullWithoutBash.args.indexOf("--tools") + 1]).not.toContain("Bash");
  expect(fullWithoutBash.args[fullWithoutBash.args.indexOf("--tools") + 1]).toContain("WebSearch,WebFetch");

  const blindFull = localClaude.invocation({ ...turn, accessMode: "write", fullAccess: true, frozenMaterialsOnly: true });
  expect(blindFull.args[blindFull.args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  expect(blindFull.args).not.toContain("bypassPermissions");
  expect(blindFull.args).not.toContain("--allowedTools");
  expect(blindFull.args[blindFull.args.indexOf("--tools") + 1]).toBe("");
});

it("maps Codex fullAccess, live web_search, and read-mode extra dirs while keeping blind turns isolated", () => {
  const wsArgs = codex.invocation({ ...turn, accessMode: "write", fullAccess: false }).args;
  expect(wsArgs[wsArgs.indexOf("--sandbox") + 1]).toBe("workspace-write");
  expect(wsArgs).toContain('web_search="live"');
  const fullArgs = codex.invocation({ ...turn, accessMode: "write", fullAccess: true }).args;
  expect(fullArgs[fullArgs.indexOf("--sandbox") + 1]).toBe("danger-full-access");
  expect(fullArgs).toContain('web_search="live"');
  const readExtraArgs = codex.invocation({ ...turn, accessMode: "read", extraWorkspaceDirs: ["F:/extra-dir"] }).args;
  expect(readExtraArgs).toContain("--add-dir");
  expect(readExtraArgs[readExtraArgs.indexOf("--add-dir") + 1]).toBe("F:/extra-dir");
  expect(readExtraArgs).toContain('web_search="live"');
  const blindArgs = codex.invocation({ ...turn, accessMode: "write", fullAccess: true, frozenMaterialsOnly: true, extraWorkspaceDirs: ["F:/extra-dir"] }).args;
  expect(blindArgs[blindArgs.indexOf("--sandbox") + 1]).toBe("workspace-write");
  expect(blindArgs).toContain('web_search="disabled"');
  expect(blindArgs).not.toContain('web_search="live"');
  expect(blindArgs).not.toContain("--add-dir");

  const agyBlindArgs = agy.invocation({ ...turn, accessMode: "write", fullAccess: true, frozenMaterialsOnly: true }).args;
  expect(agyBlindArgs).toContain("--sandbox");
  expect(agyBlindArgs).not.toContain("--dangerously-skip-permissions");
});

it.each(["ultra", "persistent", "future-v2"] as const)("passes Codex %s to exec without changing the sandbox", effort => {
  const args = codex.invocation({...turn, model:"gpt-6.3-astra", effort}).args;
  expect(args).toContain("model_reasoning_effort=" + JSON.stringify(effort));
  expect(args).toContain("read-only");
  expect(agy.capabilities.supportedEfforts).not.toContain(effort);
});

it("keeps Codex public phase markers on exec message boundaries",()=>{
  const decoder=codex.decoder(turn);
  for(const phase of ["commentary","final_answer",undefined]) {
    const events=decoder.parse({type:"item.completed",item:{type:"agent_message",phase,text:"public"}});
    expect(events).toEqual([{kind:"text_delta",text:"public",...(phase==="commentary"?{phase}:{})},{kind:"message_break",phase:phase??"codex_unspecified"}]);
  }
});

it("only treats explicit engine compaction signals as live context work",()=>{
  const c=codex.decoder(turn),a=claude.decoder(turn);
  expect(c.parse({type:"item.started",item:{type:"context_compaction"}})).toContainEqual({kind:"context_compaction",active:true});
  expect(c.parse({type:"item.completed",item:{type:"context_compaction"}})).toContainEqual({kind:"context_compaction",active:false});
  expect(a.parse({type:"system",subtype:"status",status:"compacting"})).toContainEqual({kind:"context_compaction",active:true});
  expect(a.parse({type:"system",subtype:"compact_boundary"})).toContainEqual({kind:"context_compaction",active:false});
  expect(a.parse({type:"system",subtype:"status",status:null})).toContainEqual({kind:"context_compaction",active:false});
  expect(a.parse({type:"system",subtype:"status",status:"other"})).toEqual([]);
});
