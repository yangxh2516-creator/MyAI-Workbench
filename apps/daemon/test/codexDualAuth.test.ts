import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/db/store.ts";
import { MockDriver } from "../src/drivers/mock.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { CodexAuthController, estimateCodexCostUsd } from "../src/orchestrator/codexAuth.ts";
import { codexApiEnv, codexApiHome, codexEnv, syncCodexApiAuth } from "../src/codex-home.ts";
import { createServer } from "../src/server.ts";
import { addPresets, loadConfig } from "../src/config.ts";
import type { TurnInput } from "../src/drivers/types.ts";

class RecordingCodexDriver extends MockDriver {
  readonly seenTurns: TurnInput[] = [];

  override async *runTurn(input: TurnInput) {
    this.seenTurns.push(input);
    yield* super.runTurn(input);
  }
}

let dir: string;
let db: Store;
let codex: RecordingCodexDriver;
let claude: MockDriver;
let runner: Runner;
let service: ReturnType<typeof createServer>;
let url: string;
let prevApiHome: string | undefined;
let prevSubHome: string | undefined;
let prevOpenAiKey: string | undefined;

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, {
    method,
    headers: {
      "X-MyAI-Token": service.token,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: res.status === 204 ? null : await res.json() };
}

async function dispatchRun(input: Parameters<Runner["dispatch"]>[0]) {
  return (await runner.dispatch(input).done).run;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "myai-codex-dual-"));
  prevApiHome = process.env.MYAI_CODEX_API_HOME;
  prevSubHome = process.env.MYAI_CODEX_HOME;
  prevOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.MYAI_CODEX_API_HOME = join(dir, "codex-api-home");
  process.env.MYAI_CODEX_HOME = join(dir, "codex-sub-home");
  delete process.env.OPENAI_API_KEY;

  const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
  config.dataDir = join(dir, "private");
  mkdirSync(config.dataDir, { recursive: true });
  addPresets(config);
  config.server.port = 0;

  db = new Store(join(dir, "test.sqlite"));
  codex = new RecordingCodexDriver();
  claude = new MockDriver();
  const apiDriver = new MockDriver({ authKind: "api_key", canAccessLocalFiles: false, supportedEfforts: [] });

  runner = new Runner(
    db,
    {
      codex: { adapter: codex, driver: "codex", sessionPrefix: "myai-codex-v1:", label: "Codex", scratchDir: dir },
      claude: { adapter: claude, driver: "claude", label: "Claude", scratchDir: dir },
      deepseek: { adapter: apiDriver, driver: "openai_compatible", label: "DeepSeek", scratchDir: dir, enabled: () => false },
    },
    () => ({ maxRelayHops: 2, chatMaxResponders: 2 }),
  );
  service = createServer({ config, store: db, runner, drivers: { codex, claude, gemini: claude, deepseek: apiDriver, kimi: apiDriver } });
  const address = await service.listen();
  url = "http://" + address.address + ":" + address.port;
});

afterEach(async () => {
  await service?.close();
  db?.close();
  if (prevApiHome === undefined) delete process.env.MYAI_CODEX_API_HOME;
  else process.env.MYAI_CODEX_API_HOME = prevApiHome;
  if (prevSubHome === undefined) delete process.env.MYAI_CODEX_HOME;
  else process.env.MYAI_CODEX_HOME = prevSubHome;
  if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = prevOpenAiKey;
  rmSync(dir, { recursive: true, force: true });
});

describe("codex-home isolation and cost estimator", () => {
  it("isolates subscription and API homes and strips OPENAI_API_KEY from subscription env", () => {
    const apiHome = codexApiHome();
    expect(apiHome).toBe(join(dir, "codex-api-home"));

    const subEnv = codexEnv({ PATH: "/bin", OPENAI_API_KEY: "sk-leak-test" }) as NodeJS.ProcessEnv;
    expect(subEnv.CODEX_HOME).toBe(join(dir, "codex-sub-home"));
    expect(subEnv.OPENAI_API_KEY).toBeUndefined();

    syncCodexApiAuth("sk-demo-1234567890abcd");
    const authFile = join(apiHome, "auth.json");
    expect(existsSync(authFile)).toBe(true);
    const parsed = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, string>;
    expect(parsed.auth_mode).toBe("apikey");
    expect(parsed.OPENAI_API_KEY).toBe("sk-demo-1234567890abcd");
    expect(existsSync(join(dir, "codex-sub-home", "auth.json"))).toBe(false);

    const apiEnv = codexApiEnv({ PATH: "/bin", OPENAI_API_KEY: "sk-stray" }, "sk-demo-1234567890abcd") as NodeJS.ProcessEnv;
    expect(apiEnv.CODEX_HOME).toBe(apiHome);
    // API key is persisted to isolated auth.json and scrubbed from child env so shell tools don't inherit it
    expect(apiEnv.OPENAI_API_KEY).toBeUndefined();

    syncCodexApiAuth(undefined);
    expect(existsSync(authFile)).toBe(false);
  });

  it("estimates Codex USD cost conservatively and prefers exact cost_usd", () => {
    expect(estimateCodexCostUsd({ cost_usd: 1.25, input_tokens: 1000, output_tokens: 1000 }, "gpt-5.4")).toBe(1.25);
    expect(estimateCodexCostUsd({}, "gpt-5.4")).toBeNull();
    // 1M non-cached input ($2.5) + 1M cached input ($0.25) + 1M output ($15) = $17.75
    expect(
      estimateCodexCostUsd(
        { input_tokens: 2_000_000, cached_input_tokens: 1_000_000, output_tokens: 1_000_000 },
        "gpt-5.4",
      ),
    ).toBeCloseTo(17.75, 4);
  });
});

describe("Codex dual-auth server routes and Runner switching", () => {
  it("stores encrypted API key for codex without leaking plaintext, syncs isolated auth.json, and rejects claude secret", async () => {
    const key = "sk-proj-secret-test-9876543210";
    const putCodex = await api("PUT", "/api/config/agents/codex/secret", { apiKey: key });
    expect(putCodex.status).toBe(200);
    expect(putCodex.data.configured).toBe(true);
    expect(JSON.stringify(putCodex.data)).not.toContain(key);
    expect(existsSync(join(codexApiHome(), "auth.json"))).toBe(true);

    const listRes = await api("GET", "/api/agents");
    expect(listRes.status).toBe(200);
    const codexInfo = (listRes.data as Array<Record<string, unknown>>).find((a) => a.agent_id === "codex") as Record<string, unknown>;
    expect(JSON.stringify(codexInfo)).not.toContain(key);
    const codexAuth = codexInfo.codex_auth as Record<string, unknown>;
    expect(codexAuth.api_key_configured).toBe(true);
    expect(codexAuth.api_key_source).toBe("secret");
    expect(codexAuth.api_key_masked).toBe("••••3210");

    // Non-Codex local CLI still rejects secret storage
    const putClaude = await api("PUT", "/api/config/agents/claude/secret", { apiKey: key });
    expect(putClaude.status).toBe(422);

    // Deleting codex API key cleans up isolated auth.json
    const delCodex = await api("DELETE", "/api/config/agents/codex/secret");
    expect(delCodex.status).toBe(200);
    expect(existsSync(join(codexApiHome(), "auth.json"))).toBe(false);
  });

  it("api_first uses API channel with isolated session prefix, then falls back to subscription at safety cap without spamming notices", async () => {
    const key = "sk-proj-budget-test-1234567890";
    expect((await api("PUT", "/api/config/agents/codex/secret", { apiKey: key })).status).toBe(200);
    const cfgRes = await api("PUT", "/api/config/agents/codex", {
      codexAuth: { mode: "api_first", api_budget_usd: 10, api_reserve_usd: 2, pause_on_unknown_usage: true },
    });
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.data.codex_auth.active_channel).toBe("api");
    expect(cfgRes.data.codex_auth.api_effective_limit_usd).toBe(8);

    const work = db.createWork({ title: "CodexApiFirst", members: ["codex"] });

    // Turn 1: runs on API channel, spends $8.50 (> $8.00 effective limit)
    const m1 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "第一步" });
    codex.enqueue(
      { kind: "session_ref", ref: "api-thread-1" },
      { kind: "text_delta", text: "API 通道完成第一步" },
      { kind: "usage", usage: { input_tokens: 1000, output_tokens: 500, cost_usd: 8.5 } },
    );
    const r1 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m1.id });
    expect(r1.status).toBe("completed");
    expect(codex.seenTurns[0]?.authChannel).toBe("api");
    expect(db.getSession({ work_id: work.id, room: "codex", agent_id: "codex" })?.provider_session_ref).toBe("myai-codex-api-v1:api-thread-1");

    // Turn 2: budget cap hit -> automatically switches to subscription and drops API thread ref
    const m2 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "第二步" });
    codex.enqueue(
      { kind: "session_ref", ref: "sub-thread-2" },
      { kind: "text_delta", text: "会员通道接力完成第二步" },
      { kind: "usage", usage: { input_tokens: 800, output_tokens: 200 } },
    );
    const r2 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m2.id });
    expect(r2.status).toBe("completed");
    expect(codex.seenTurns[1]?.authChannel).toBe("subscription");
    expect(codex.seenTurns[1]?.sessionRef).toBeNull();
    expect(db.getSession({ work_id: work.id, room: "codex", agent_id: "codex" })?.provider_session_ref).toBe("myai-codex-v1:sub-thread-2");

    // Turn 3: stays on subscription, resumes sub-thread-2, and does NOT spam duplicate fallback system message
    const m3 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "第三步" });
    codex.enqueue({ kind: "text_delta", text: "继续会员通道" });
    const r3 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m3.id });
    expect(r3.status).toBe("completed");
    expect(codex.seenTurns[2]?.authChannel).toBe("subscription");
    expect(codex.seenTurns[2]?.sessionRef).toBe("sub-thread-2");

    const sysNotices = db.listMessages(work.id, "codex").filter((m) => m.sender_kind === "system" && m.content_md.includes("安全上限"));
    expect(sysNotices).toHaveLength(1);

    // Resetting budget period re-enables API channel
    const resetRes = await api("PUT", "/api/config/agents/codex", {
      codexAuth: { budget_reset_at: Date.now() + 50 },
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.data.codex_auth.active_channel).toBe("api");
    expect(resetRes.data.codex_auth.api_spent_usd).toBe(0);
  });

  it("temporarily routes TPM to subscription, honors retry time and keeps billing pauses separate", () => {
    const ctrl = new CodexAuthController(db, {
      codexAuth: () => ({ mode: "api_first", api_budget_usd: 20, api_reserve_usd: 2, budget_reset_at: 0 }),
      codexApiCredential: () => ({ key: "sk-test" }),
    } as never);
    const now = Date.now();
    ctrl.noteApiLimit("codex", "429 Rate limit reached on tokens per min (TPM). Please try again in 1m2.5s.", undefined, now);
    expect(ctrl.canFailover("codex","api",now)?.notice).toContain("临时限速");
    expect(ctrl.status("codex",now).api_paused_reason).toBeNull();
    expect(ctrl.resolveChannel("codex",now+62499).channel).toBe("subscription");
    expect(ctrl.resolveChannel("codex",now+62500).channel).toBe("api");
    ctrl.noteApiLimit("codex","429 rate_limit_exceeded",new Date(now+90000).toISOString(),now);
    expect(ctrl.resolveChannel("codex",now+89999).channel).toBe("subscription");
    expect(ctrl.resolveChannel("codex",now+90000).channel).toBe("api");
    ctrl.noteApiLimit("codex","429 insufficient_quota",undefined,now);
    expect(ctrl.resolveChannel("codex",now+86400000).channel).toBe("subscription");
  });

  it("routes a clean TPM failure once, without requiring manual API resume",async()=>{
    await api("PUT","/api/config/agents/codex/secret",{apiKey:"sk-proj-tpm-test-1234567890"});
    await api("PUT","/api/config/agents/codex",{codexAuth:{mode:"api_first"}});
    const work=db.createWork({title:"TPM",members:["codex"]});
    const m=db.addMessage({work_id:work.id,room:"codex",sender_kind:"human",sender_id:"human",content_md:"限速切换"});
    codex.enqueue({kind:"usage_limit",text:"Rate limit reached for tokens per min (TPM). Please try again in 10s."});
    codex.enqueue({kind:"text_delta",text:"会员接手"});
    const run=await dispatchRun({work_id:work.id,room:"codex",agent_id:"codex",trigger_msg_id:m.id});
    expect(run.status).toBe("completed");
    expect(codex.seenTurns.map(t=>t.authChannel)).toEqual(["api","subscription"]);
    const notice=db.listMessages(work.id,"codex").find(m=>m.sender_kind==="system")!;
    expect(notice.content_md).toContain("临时限速");
    expect(notice.content_md).not.toContain("额度不足");
  });

  it("keeps API-only throttling temporary and never replays a tool call",async()=>{
    await api("PUT","/api/config/agents/codex/secret",{apiKey:"sk-proj-tpm-test-1234567890"});
    await api("PUT","/api/config/agents/codex",{codexAuth:{mode:"api_only"}});
    const work=db.createWork({title:"TPM",members:["codex"]});
    const m=db.addMessage({work_id:work.id,room:"codex",sender_kind:"human",sender_id:"human",content_md:"只用 API"});
    codex.enqueue({kind:"tool_call",text:"write"},{kind:"usage_limit",text:"429 TPM"});
    const run=await dispatchRun({work_id:work.id,room:"codex",agent_id:"codex",trigger_msg_id:m.id});
    expect(run.status).toBe("usage_limit");
    expect(db.getRun(run.id)?.error_text).toContain("临时限速");
    expect(codex.seenTurns.map(t=>t.authChannel)).toEqual(["api"]);
  });

  it("api_first fails over mid-turn on usage_limit when no side effects occurred, but never replays after side effects", async () => {
    expect((await api("PUT", "/api/config/agents/codex/secret", { apiKey: "sk-proj-failover-1234567890" })).status).toBe(200);
    expect((await api("PUT", "/api/config/agents/codex", { codexAuth: { mode: "api_first" } })).status).toBe(200);
    const work = db.createWork({ title: "Failover", members: ["codex"] });

    // Case A: clean usage_limit before any tool_call or text -> auto-failover within the same run
    const m1 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "自动切流测试" });
    codex.enqueue({ kind: "usage_limit", text: "You exceeded your current quota (insufficient_quota)." });
    codex.enqueue({ kind: "text_delta", text: "切回会员并成功完成" });
    const r1 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m1.id });
    expect(r1.status).toBe("completed");
    expect(codex.seenTurns.map((t) => t.authChannel)).toEqual(["api", "subscription"]);

    // Resume API pause, then Case B: tool_call happened BEFORE usage_limit -> must NOT auto-replay write turn
    expect((await api("PUT", "/api/config/agents/codex", { resumeCodexApi: true })).status).toBe(200);
    const m2 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "带副作用切流测试" });
    codex.enqueue(
      { kind: "tool_call", text: "edit_file foo.ts" },
      { kind: "usage_limit", text: "billing_hard_limit_reached" },
    );
    const r2 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m2.id });
    expect(r2.status).toBe("usage_limit");
    expect(codex.seenTurns).toHaveLength(3); // No replay!

    // Next turn automatically falls back to subscription because API is now paused
    const m3 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "继续下一轮" });
    codex.enqueue({ kind: "text_delta", text: "已由会员模式接手" });
    const r3 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m3.id });
    expect(r3.status).toBe("completed");
    expect(codex.seenTurns[3]?.authChannel).toBe("subscription");
  });

  it("pauses API channel on unknown usage when guardrail is enabled and resumes via resumeCodexApi", async () => {
    expect((await api("PUT", "/api/config/agents/codex/secret", { apiKey: "sk-proj-unknown-1234567890" })).status).toBe(200);
    expect((await api("PUT", "/api/config/agents/codex", {
      codexAuth: { mode: "api_first", pause_on_unknown_usage: true },
    })).status).toBe(200);

    const work = db.createWork({ title: "UnknownUsage", members: ["codex"] });
    const m1 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "无回执测试" });
    // Reply WITHOUT any usage event
    codex.enqueue({ kind: "text_delta", text: "完成但没有返回用量" });
    const r1 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m1.id });
    expect(r1.status).toBe("completed");

    // Next turn falls back to subscription because API was paused for missing receipt
    const m2 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "第二轮" });
    codex.enqueue({ kind: "text_delta", text: "会员接手" });
    await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m2.id });
    expect(codex.seenTurns.map((t) => t.authChannel)).toEqual(["api", "subscription"]);

    // Manual resume re-activates API
    const resumed = await api("PUT", "/api/config/agents/codex", { resumeCodexApi: true });
    expect(resumed.status).toBe(200);
    expect(resumed.data.codex_auth.active_channel).toBe("api");
    expect(resumed.data.codex_auth.api_paused_reason).toBeNull();
  });

  it("subscription_first fails over to API on subscription limit and returns after resetAt; api_only pauses at cap", async () => {
    expect((await api("PUT", "/api/config/agents/codex/secret", { apiKey: "sk-proj-subfirst-1234567890" })).status).toBe(200);
    expect((await api("PUT", "/api/config/agents/codex", {
      codexAuth: { mode: "subscription_first", api_budget_usd: 20, api_reserve_usd: 2 },
    })).status).toBe(200);

    const work = db.createWork({ title: "SubFirst", members: ["codex"] });
    const futureReset = new Date(Date.now() + 60_000).toISOString();
    const m1 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "会员优先测试" });
    codex.enqueue({ kind: "usage_limit", text: "rate limit", resetAt: futureReset });
    codex.enqueue(
      { kind: "text_delta", text: "API 临时顶上" },
      { kind: "usage", usage: { input_tokens: 100, output_tokens: 100, cost_usd: 1.0 } },
    );
    const r1 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m1.id });
    expect(r1.status).toBe("completed");
    expect(codex.seenTurns.map((t) => t.authChannel)).toEqual(["subscription", "api"]);

    // Verify CodexAuthController returns to subscription once resetAt has elapsed
    const ctrl = new CodexAuthController(db, {
      codexAuth: () => ({ mode: "subscription_first", api_budget_usd: 20, api_reserve_usd: 2, pause_on_unknown_usage: true, budget_reset_at: 0 }),
      codexApiCredential: () => ({ key: "sk-test", source: "secret" }),
    } as never);
    expect(ctrl.resolveChannel("codex", Date.now()).channel).toBe("api");
    expect(ctrl.resolveChannel("codex", Date.parse(futureReset) + 1000).channel).toBe("subscription");

    // api_only pauses at safety limit instead of falling back to subscription
    expect((await api("PUT", "/api/config/agents/codex", {
      codexAuth: { mode: "api_only", api_budget_usd: 2, api_reserve_usd: 1.5 }, // effective limit $0.50 < $1.00 spent
    })).status).toBe(200);
    const m2 = db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "仅 API 达上限" });
    const r2 = await dispatchRun({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: m2.id });
    expect(r2.status).toBe("usage_limit");
    expect(r2.error_text).toContain("仅 API");
    expect(codex.seenTurns).toHaveLength(2); // Driver was never invoked!
  });
});
