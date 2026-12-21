import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FactCardsSchema, type FactCard } from "@myai/shared/contracts";
import { ConfigSchema } from "../src/config.ts";
import { Store } from "../src/db/store.ts";
import { MockDriver } from "../src/drivers/mock.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { Reviews } from "../src/orchestrator/reviews.ts";
import { AgentSettings } from "../src/settings.ts";

let db: Store;
let dir: string;
let facts: FactCard[];
let a: MockDriver, b: MockDriver;
let runner: Runner;
let trustB: boolean;
let enabledB: boolean;
let chatPersona: boolean;
let fingerprintA: string;
const privateKey = {work_id:"w",room:"alpha",agent_id:"alpha"};
const message = (room: string, content_md: string) => db.addMessage({work_id:"w",room,sender_kind:"human",sender_id:"human",content_md});
const turn = (agent_id: string, room = agent_id) => runner.dispatch({work_id:"w",room,agent_id,trigger_msg_id:message(room,"task").id}).done;
const wire = (d: MockDriver) => [d.calls.at(-1)!.systemPrompt,d.calls.at(-1)!.prompt].join("\n");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),"u33-"));
  db = new Store(join(dir,"facts.sqlite"));
  db.createWork({id:"w",title:"test",members:["alpha","beta"]});
  a = new MockDriver();
  b = new MockDriver({supportsPerTurnSystemPrompt:false});
  trustB = false;
  enabledB = true;
  chatPersona = false;
  fingerprintA = "endpoint-a";
  facts = FactCardsSchema.parse([{text:"PRIVATE_CANARY"},{text:"PUBLIC_CANARY",visibility:"public"}]);
  runner = createRunner();
});
function createRunner() {
  return new Runner(db, {
    alpha:{adapter:a,label:"A",scratchDir:dir,factTrust:() => ({fingerprint:fingerprintA,trusted:true})},
    beta:{adapter:b,label:"B",scratchDir:dir,enabled:() => enabledB,factTrust:() => ({fingerprint:"endpoint-b",trusted:trustB})},
  }, () => ({maxRelayHops:1,chatMaxResponders:1,factCards:facts}), () => ({enabled:chatPersona,persona:"",chattiness:"balanced"}));
}
afterEach(() => { db.close(); rmSync(dir,{recursive:true,force:true}); });

it("filters a shared table by all enabled members, including a silent member, in both driver channels", async () => {
  await runner.roundtable(message("main","only A"),{},["alpha"]).done;
  expect(wire(a)).toContain("PUBLIC_CANARY");
  expect(wire(a)).not.toContain("PRIVATE_CANARY");
  await runner.roundtable(message("main","both"),{},["alpha","beta"]).done;
  expect(wire(b)).not.toContain("PRIVATE_CANARY");
  trustB = true;
  await runner.roundtable(message("main","again"),{},["alpha","beta"]).done;
  expect(a.calls.at(-1)!.systemPrompt.startsWith("用户客观事实卡\n• PRIVATE_CANARY")).toBe(true);
  expect(b.calls.at(-1)!.prompt.startsWith("用户客观事实卡\n• PRIVATE_CANARY")).toBe(true);
});

it("rechecks shared history when a new untrusted member becomes enabled", async () => {
  enabledB = false;
  a.enqueue({kind:"text_delta",text:"private echo PRIVATE_CANARY"});
  await turn("alpha","main");
  expect(wire(a)).toContain("PRIVATE_CANARY");
  enabledB = true;
  await turn("beta","main");
  expect(wire(b)).not.toContain("PRIVATE_CANARY");
});

it("preserves a long mandatory task on a resumed stdin turn", async () => {
  await turn("beta");
  const task = "x".repeat(25000) + "END_OF_TASK";
  await runner.dispatch({work_id:"w",room:"beta",agent_id:"beta",trigger_msg_id:message("beta",task).id}).done;
  expect(b.calls.at(-1)!.prompt).toContain(task);
});

it("reads facts in chat and rebuilds only the affected sessions after deletion", async () => {
  db.updateWork("w",{work_mode:"chat"});
  a.enqueue({kind:"session_ref",ref:"old-a"},{kind:"text_delta",text:"echo PRIVATE_CANARY"});
  await turn("alpha");
  await turn("beta");
  const kept = db.getSession({work_id:"w",room:"beta",agent_id:"beta"})!.provider_session_ref;
  expect(wire(a)).toContain("PRIVATE_CANARY");
  db.close();
  db = new Store(join(dir,"facts.sqlite"));
  runner = createRunner();
  facts = facts.filter(f => f.visibility === "public");
  await turn("alpha");
  await turn("beta");
  expect(a.calls.at(-1)!.sessionRef).toBeNull();
  expect(wire(a)).not.toContain("PRIVATE_CANARY");
  expect(db.listMessages("w","alpha").filter(m => m.content_md === "事实卡已变更，会话已重建")).toHaveLength(1);
  expect(b.calls.at(-1)!.sessionRef).toBe(kept);
});

it("keeps facts echoed via chat memory out of a mixed-trust room", async () => {
  chatPersona = true;
  db.updateWork("w",{work_mode:"chat"});
  a.enqueue({kind:"text_delta",text:"stored\n```myai-action\n" + JSON.stringify({chat_memory_add:["echo PRIVATE_CANARY"]}) + "\n```"});
  await turn("alpha");
  expect(db.listMemories("alpha")[0].content).toContain("PRIVATE_CANARY");
  await turn("alpha","main");
  expect(wire(a)).not.toContain("PRIVATE_CANARY");
});

it("rebuilds the private session when the endpoint changes even if the visible prefix is identical", async () => {
  await turn("alpha");
  expect(db.getSession(privateKey)!.provider_session_ref).toBeTruthy();
  fingerprintA = "changed";
  await turn("alpha");
  expect(a.calls.at(-1)!.sessionRef).toBeNull();
});

it("binds explicit trust to the transport, full API path, SSH target and command", () => {
  const config = ConfigSchema.parse({server:{host:"127.0.0.1",port:8080},dataDir:dir,agents:{
    alpha:{label:"A",driver:"openai-api",transport:{kind:"api",baseUrl:"https://example.org/v1"}},
    beta:{label:"B",driver:"claude",transport:{kind:"local"},command:"F:/bin/one.exe"}}});
  const settings = new AgentSettings(config);
  const grant = (id:string) => settings.update({agent_id:id,trustFingerprint:settings.trust(id).fingerprint});
  expect(settings.trust("beta").trusted).toBe(false);
  grant("alpha"); grant("beta");
  expect(new AgentSettings(config).trust("alpha").trusted).toBe(true);
  const old = settings.trust("alpha").fingerprint;
  Object.assign(config.agents.alpha.transport,{baseUrl:"https://example.org/v2"});
  expect(settings.trust("alpha").trusted).toBe(false);
  expect(() => settings.update({agent_id:"alpha",trustFingerprint:old})).toThrow(/端点/);
  Object.assign(config.agents.alpha.transport,{baseUrl:"https://example.org/v1"});
  expect(settings.trust("alpha").trusted).toBe(false);
  Object.assign(config.agents.beta,{command:"F:/bin/two.exe"});
  expect(settings.trust("beta").trusted).toBe(false);
  grant("beta");
  Object.assign(config.agents.beta,{command:"/bin/cli",transport:{kind:"ssh",target:"host-a",remoteScript:"~/run",remoteScratchDir:"/tmp"}});
  expect(settings.trust("beta").trusted).toBe(false);
  grant("beta");
  Object.assign(config.agents.beta.transport,{target:"host-b"});
  expect(settings.trust("beta").trusted).toBe(false);
});

it("defaults missing visibility to trusted_only and enforces entry, code point and total limits", () => {
  const settings = new AgentSettings(ConfigSchema.parse({server:{host:"127.0.0.1",port:8080},dataDir:dir,
    agents:{alpha:{label:"A",driver:"codex",command:"F:/bin/cli.exe",transport:{kind:"local"}}}}));
  const card = {text:"😀".repeat(80)};
  expect(FactCardsSchema.parse([card])[0].visibility).toBe("trusted_only");
  expect(FactCardsSchema.safeParse(Array(5).fill(card)).success).toBe(true);
  for (const invalid of [[{text:"x".repeat(81)}],Array(11).fill({text:"x"}),Array(6).fill(card)])
    expect(() => settings.updateGlobal({factCards:invalid as FactCard[]})).toThrow();
  expect(settings.global().factCards).toEqual([]);
});

it("rejects an over-budget roundtable batch when mandatory system-prompt sections overflow, while allowing large user tasks via stdin", async () => {
  Object.assign(b,{acceptsSystemPrompt:(s:string) => Buffer.byteLength(s) <= 90});
  const longGoal = db.createBoardItem({work_id:"w",source_sender_id:"human",column_kind:"goal_redline",content:"x".repeat(80)});
  expect(() => runner.roundtable(message("main","short"),{},["alpha","beta"])).toThrow(/黑板目标红线.*事实卡/);
  expect(db.listRuns("w")).toHaveLength(0);
  expect(a.calls.concat(b.calls)).toHaveLength(0);

  // Removing the oversized blackboard item allows a large user task (>90 B) to dispatch normally via stdin
  db.deleteBoardItem("w", longGoal.id);
  await runner.roundtable(message("main","t".repeat(26000)),{},["alpha","beta"]).done;
  expect(b.calls).toHaveLength(1);
});

it("freezes blind cards for retries, filters each reviewer and blocks replay after withdrawal", async () => {
  a.enqueue(new Error("first"));
  const [left,right] = runner.blind("w",["alpha","beta"],"question");
  const [initial] = await Promise.all([left.done,right.done]);
  expect(wire(a)).toContain("PRIVATE_CANARY");
  expect(wire(b)).not.toContain("PRIVATE_CANARY");
  facts.push({text:"added later",visibility:"public"});
  a.enqueue(new Error("second"));
  const retry = await runner.retryBlind("w",left.id).done;
  expect(retry.run.prompt_sha256).toBe(initial.run.prompt_sha256);
  facts.shift();
  expect(() => runner.retryBlind("w",retry.run.id)).toThrow(/事实卡已撤回/);
});

it("U35 P1: blocks delivery review creation and retry when source message depends on restricted facts", async () => {
  const config = ConfigSchema.parse({
    server: { host: "127.0.0.1", port: 8080 },
    dataDir: dir,
    agents: {
      alpha: { label: "A", driver: "codex", command: "F:/bin/a.exe", transport: { kind: "local" } },
      beta: { label: "B", driver: "claude", command: "F:/bin/b.exe", transport: { kind: "local" } },
    },
  });
  const reviews = new Reviews(config, db, runner);

  // Trusted alpha produces a reply containing the restricted fact
  a.enqueue({ kind: "text_delta", text: "使用了 PRIVATE_CANARY 路径完成修复" });
  const first = await turn("alpha");
  expect(first.message).toBeDefined();

  // Untrusted beta MUST be rejected on create without ever invoking beta
  await expect(
    reviews.create({ work_id: "w", source_msg_id: first.message!.id, reviewer_agent_id: "beta" }),
  ).rejects.toThrow(/无权查看的受信事实/);
  expect(b.calls).toHaveLength(0);

  // If beta IS trusted when created, then fails and later loses trust -> retry MUST also be rejected
  trustB = true;
  b.enqueue(new Error("transient review failure"));
  const created = await reviews.create({ work_id: "w", source_msg_id: first.message!.id, reviewer_agent_id: "beta" });
  expect(created.review_run_id).toBeTruthy();
  await new Promise((r) => setTimeout(r, 40));
  const callsBeforeRevoke = b.calls.length;

  trustB = false;
  await expect(reviews.retry("w", created.id)).rejects.toThrow(/无权查看的受信事实/);
  expect(b.calls).toHaveLength(callsBeforeRevoke);
});

it("U35 P2-1: inserts explicit non-sensitive absence notice when mixed-trust roundtable omits a published blind answer", async () => {
  a.enqueue({ kind: "text_delta", text: "alpha 的保密结论 PRIVATE_CANARY" });
  b.enqueue({ kind: "text_delta", text: "beta 的普通结论" });
  const [left, right] = runner.blind("w", ["alpha", "beta"], "独立评审这道题");
  const [resA] = await Promise.all([left.done, right.done]);
  const groupId = resA.run.blind_group_id!;
  db.publishBlind("w", groupId);

  // Next mixed-trust roundtable turn in main -> beta sees its own published answer + explicit absence notice for alpha,
  // and NEVER sees alpha's restricted text or PRIVATE_CANARY
  b.enqueue({ kind: "text_delta", text: "收到，我注意到 alpha 首答未共享" });
  const debateMsg = message("main", "@beta 请对比首轮结果");
  await runner.roundtable(debateMsg, {}, ["beta"]).done;

  const betaInput = wire(b);
  expect(betaInput).toContain("beta 的普通结论");
  expect(betaInput).toContain("缺席提示");
  const debate = db.listRuns("w").find(r=>r.trigger_msg_id===debateMsg.id)!;
  const ids = db.runInputs("w",debate.id)!.room_ids;
  const published = db.listMessages("w","main");
  expect(ids).toContain(published.find(m=>m.content_md.includes("beta 的普通结论"))!.id);
  expect(ids).not.toContain(published.find(m=>m.content_md.includes("PRIVATE_CANARY"))!.id);
  expect(betaInput).toContain("alpha");
  expect(betaInput).not.toContain("PRIVATE_CANARY");
  expect(betaInput).not.toContain("alpha 的保密结论");
});

it("U36 P1-1 & P1-2: backfills fact_hashes on legacy U34 review prompts on reopen and blocks source_run_id-only reviews", async () => {
  const config = ConfigSchema.parse({
    server: { host: "127.0.0.1", port: 8080 },
    dataDir: dir,
    agents: {
      alpha: { label: "A", driver: "codex", command: "F:/bin/a.exe", transport: { kind: "local" } },
      beta: { label: "B", driver: "claude", command: "F:/bin/b.exe", transport: { kind: "local" } },
    },
  });
  const reviews = new Reviews(config, db, runner);

  // Trusted alpha produces a reply containing the restricted fact
  a.enqueue({ kind: "text_delta", text: "使用了 PRIVATE_CANARY 完成交付" });
  const first = await turn("alpha");
  expect(first.message).toBeDefined();

  // P1-2: source_run_id-only review (no source_msg_id) MUST also be rejected for untrusted beta with 0 calls
  await expect(
    reviews.create({ work_id: "w", source_run_id: first.run.id, reviewer_agent_id: "beta" }),
  ).rejects.toThrow(/无权查看的受信事实/);
  expect(b.calls).toHaveLength(0);

  // P1-1: Create a legal trusted review, let it fail, then strip fact_hashes/quoted_msg_id to simulate U34 DB
  trustB = true;
  b.enqueue(new Error("failed review run"));
  const created = await reviews.create({ work_id: "w", source_msg_id: first.message!.id, reviewer_agent_id: "beta" });
  await new Promise((r) => setTimeout(r, 40));
  const reviewRun = db.getRun(created.review_run_id!)!;
  expect(reviewRun.trigger_msg_id).toBeTypeOf("number");
  db.close();

  const raw = new DatabaseSync(join(dir, "facts.sqlite"));
  raw.prepare("UPDATE messages SET fact_hashes=NULL, quoted_msg_id=NULL WHERE id=?").run(reviewRun.trigger_msg_id!);
  raw.close();

  // Reopen with U36 Store -> backfillReviewPromptFacts restores fact_hashes on the legacy review prompt
  db = new Store(join(dir, "facts.sqlite"));
  const freshRunner = new Runner(
    db,
    {
      alpha: { adapter: a, label: "A", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: true, fingerprint: fingerprintA }) },
      beta: { adapter: b, label: "B", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: false, fingerprint: "endpoint-b" }) },
    },
    () => ({ maxRelayHops: 2, chatMaxResponders: 2, factCards: facts }),
  );
  b.calls.length = 0;
  b.enqueue({ kind: "text_delta", text: "无关单间回复" });
  const unrelatedMsg = db.addMessage({ work_id: "w", room: "beta", sender_kind: "human", sender_id: "human", content_md: "无关单间任务" });
  await freshRunner.dispatch({ work_id: "w", room: "beta", agent_id: "beta", trigger_msg_id: unrelatedMsg.id }).done;
  expect(b.calls).toHaveLength(1);
  expect(b.calls[0]!.sessionRef).toBeNull();
  expect(wire(b)).not.toContain("PRIVATE_CANARY");
});

it("U37: backfills fact_hashes on pre-upgrade forked copies of legacy review prompts", async () => {
  const config = ConfigSchema.parse({
    server: { host: "127.0.0.1", port: 8080 },
    dataDir: dir,
    agents: {
      alpha: { label: "A", driver: "codex", command: "F:/bin/a.exe", transport: { kind: "local" } },
      beta: { label: "B", driver: "claude", command: "F:/bin/b.exe", transport: { kind: "local" } },
    },
  });
  const reviews = new Reviews(config, db, runner);

  a.enqueue({ kind: "text_delta", text: "使用了 PRIVATE_CANARY 完成交付" });
  const first = await turn("alpha");

  trustB = true;
  b.enqueue(new Error("first review failure"));
  const created = await reviews.create({ work_id: "w", source_msg_id: first.message!.id, reviewer_agent_id: "beta" });
  await new Promise((r) => setTimeout(r, 40));
  b.enqueue(new Error("retry review failure"));
  await reviews.retry("w", created.id);
  await new Promise((r) => setTimeout(r, 40));

  // Simulate U34 pre-upgrade state: clear fact_hashes & quoted_msg_id on both review prompt messages, THEN fork before upgrade
  const betaMsgs = db.listMessages("w", "beta");
  const lastBetaMsg = betaMsgs.at(-1)!;
  db.close();
  const raw = new DatabaseSync(join(dir, "facts.sqlite"));
  raw.prepare("UPDATE messages SET fact_hashes=NULL, quoted_msg_id=NULL WHERE work_id='w' AND room='beta'").run();
  raw.close();

  // Reopen with raw fork (simulate U34 forkWork copying NULL fact_hashes with fork_source_work_id before U37/U38 migration runs)
  const raw2 = new DatabaseSync(join(dir, "facts.sqlite"));
  const now = Date.now();
  raw2.prepare(
    "INSERT INTO works (id,title,work_mode,members_json,rigor_level,language_mode,board_version,fork_source_work_id,fork_source_room,fork_source_msg_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run("w-fork-u34", "U34 Fork", "standard", '["alpha","beta"]', "L1", "auto", 0, "w", "beta", lastBetaMsg.id, now, now);
  raw2.prepare(
    `INSERT INTO messages (work_id,room,sender_kind,sender_id,intent,content_md,mentions_json,choices_json,chosen_choice_id,created_at,fact_hashes,fork_delivery)
     SELECT 'w-fork-u34',room,sender_kind,sender_id,intent,content_md,mentions_json,choices_json,chosen_choice_id,created_at,fact_hashes,NULL
     FROM messages WHERE work_id='w' AND room='beta' AND id<=? ORDER BY id`,
  ).run(lastBetaMsg.id);
  // Also insert an UNRELATED work with the exact same message text and millisecond timestamp -> MUST NOT be falsely tagged!
  raw2.prepare(
    "INSERT INTO works (id,title,work_mode,members_json,rigor_level,language_mode,board_version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run("w-unrelated", "Unrelated", "standard", '["alpha","beta"]', "L1", "auto", 0, now, now);
  raw2.prepare(
    `INSERT INTO messages (work_id,room,sender_kind,sender_id,intent,content_md,mentions_json,choices_json,chosen_choice_id,created_at,fact_hashes,fork_delivery)
     SELECT 'w-unrelated',room,sender_kind,sender_id,intent,content_md,mentions_json,choices_json,chosen_choice_id,created_at,NULL,NULL
     FROM messages WHERE work_id='w' AND room='beta' AND id<=? ORDER BY id`,
  ).run(lastBetaMsg.id);
  raw2.close();

  // Upgrade & reopen with U38 Store -> original AND fork descendant get fact_hashes backfilled; unrelated work untouched!
  db = new Store(join(dir, "facts.sqlite"));
  const unrelatedMsgs = db.listMessages("w-unrelated", "beta");
  expect(unrelatedMsgs.every((m) => db.messageFactHashes("w-unrelated", m.id).length === 0)).toBe(true);

  const freshRunner = new Runner(
    db,
    {
      alpha: { adapter: a, label: "A", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: true, fingerprint: fingerprintA }) },
      beta: { adapter: b, label: "B", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: false, fingerprint: "endpoint-b" }) },
    },
    () => ({ maxRelayHops: 2, chatMaxResponders: 2, factCards: facts }),
  );
  b.calls.length = 0;
  b.enqueue({ kind: "text_delta", text: "分叉单间回复" });
  const forkTask = db.addMessage({ work_id: "w-fork-u34", room: "beta", sender_kind: "human", sender_id: "human", content_md: "分叉单间无关任务" });
  await freshRunner.dispatch({ work_id: "w-fork-u34", room: "beta", agent_id: "beta", trigger_msg_id: forkTask.id }).done;
  expect(b.calls).toHaveLength(1);
  expect(wire(b)).not.toContain("PRIVATE_CANARY");
});

it("U38: fail-closes orphaned 1-hop and 2-hop forks when origin work was deleted before upgrade", async () => {
  const config = ConfigSchema.parse({
    server: { host: "127.0.0.1", port: 8080 },
    dataDir: dir,
    agents: {
      alpha: { label: "A", driver: "codex", command: "F:/bin/a.exe", transport: { kind: "local" } },
      beta: { label: "B", driver: "claude", command: "F:/bin/b.exe", transport: { kind: "local" } },
    },
  });
  const reviews = new Reviews(config, db, runner);

  a.enqueue({ kind: "text_delta", text: "使用了 PRIVATE_CANARY 完成交付" });
  const first = await turn("alpha");

  trustB = true;
  b.enqueue(new Error("first review failure"));
  const created = await reviews.create({ work_id: "w", source_msg_id: first.message!.id, reviewer_agent_id: "beta" });
  await new Promise((r) => setTimeout(r, 40));
  b.enqueue(new Error("retry review failure"));
  await reviews.retry("w", created.id);
  await new Promise((r) => setTimeout(r, 40));

  const lastBetaMsg = db.listMessages("w", "beta").at(-1)!;
  db.close();

  // Simulate U34 DB: strip fact_hashes/quoted_msg_id, create 1-hop and 2-hop forks, THEN delete origin work 'w'!
  const raw = new DatabaseSync(join(dir, "facts.sqlite"));
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.prepare("UPDATE messages SET fact_hashes=NULL, quoted_msg_id=NULL WHERE work_id='w' AND room='beta'").run();
  const now = Date.now();
  raw.prepare(
    "INSERT INTO works (id,title,work_mode,members_json,rigor_level,language_mode,board_version,fork_source_work_id,fork_source_room,fork_source_msg_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run("w-f1", "Fork 1", "standard", '["alpha","beta"]', "L1", "auto", 0, "w", "beta", lastBetaMsg.id, now, now);
  raw.prepare(
    `INSERT INTO messages (work_id,room,sender_kind,sender_id,intent,content_md,mentions_json,choices_json,chosen_choice_id,created_at,fact_hashes,fork_delivery)
     SELECT 'w-f1',room,sender_kind,sender_id,intent,content_md,mentions_json,choices_json,chosen_choice_id,created_at,NULL,NULL
     FROM messages WHERE work_id='w' AND room='beta' AND id<=? ORDER BY id`,
  ).run(lastBetaMsg.id);
  const lastF1Msg = raw.prepare("SELECT MAX(id) AS id FROM messages WHERE work_id='w-f1' AND room='beta'").get() as { id: number };
  raw.prepare(
    "INSERT INTO works (id,title,work_mode,members_json,rigor_level,language_mode,board_version,fork_source_work_id,fork_source_room,fork_source_msg_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run("w-f2", "Fork 2", "standard", '["alpha","beta"]', "L1", "auto", 0, "w-f1", "beta", lastF1Msg.id, now, now);
  raw.prepare(
    `INSERT INTO messages (work_id,room,sender_kind,sender_id,intent,content_md,mentions_json,choices_json,chosen_choice_id,created_at,fact_hashes,fork_delivery)
     SELECT 'w-f2',room,sender_kind,sender_id,intent,content_md,mentions_json,choices_json,chosen_choice_id,created_at,NULL,NULL
     FROM messages WHERE work_id='w-f1' AND room='beta' AND id<=? ORDER BY id`,
  ).run(lastF1Msg.id);
  raw.prepare("DELETE FROM works WHERE id='w'").run();
  raw.close();

  // Upgrade & reopen with U38 Store -> both orphaned forks fail-closed and NEVER leak PRIVATE_CANARY!
  db = new Store(join(dir, "facts.sqlite"));
  const freshRunner = new Runner(
    db,
    {
      alpha: { adapter: a, label: "A", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: true, fingerprint: fingerprintA }) },
      beta: { adapter: b, label: "B", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: false, fingerprint: "endpoint-b" }) },
    },
    () => ({ maxRelayHops: 2, chatMaxResponders: 2, factCards: facts }),
  );
  for (const forkId of ["w-f1", "w-f2"]) {
    b.calls.length = 0;
    b.enqueue({ kind: "text_delta", text: "孤立分叉单间回复" });
    const t = db.addMessage({ work_id: forkId, room: "beta", sender_kind: "human", sender_id: "human", content_md: "无关单间任务" });
    await freshRunner.dispatch({ work_id: forkId, room: "beta", agent_id: "beta", trigger_msg_id: t.id }).done;
    expect(b.calls).toHaveLength(1);
    expect(wire(b)).not.toContain("PRIVATE_CANARY");
  }

  // U39 P2-2: Creating a NEW public source_run_id-only review inside an orphaned fork MUST survive restart without being sealed!
  facts.length = 0;
  const pubRunner = new Runner(
    db,
    {
      alpha: { adapter: a, label: "A", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: false, fingerprint: fingerprintA }) },
      beta: { adapter: b, label: "B", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: false, fingerprint: "endpoint-b" }) },
    },
    () => ({ maxRelayHops: 2, chatMaxResponders: 2, factCards: facts }),
  );
  const pubReviews = new Reviews(config, db, pubRunner);
  a.enqueue({ kind: "text_delta", text: "公开交付内容" });
  const pubTask = db.addMessage({ work_id: "w-f1", room: "alpha", sender_kind: "human", sender_id: "human", content_md: "公开任务" });
  const pubRun = await pubRunner.dispatch({ work_id: "w-f1", room: "alpha", agent_id: "alpha", trigger_msg_id: pubTask.id }).done;
  b.enqueue({ kind: "text_delta", text: "公开复核完成" });
  const pubRev = await pubReviews.create({ work_id: "w-f1", source_run_id: pubRun.run.id, reviewer_agent_id: "beta" });
  await new Promise((r) => setTimeout(r, 40));
  const pubPromptId = db.getRun(pubRev.review_run_id!)!.trigger_msg_id!;
  expect(db.messageFactHashes("w-f1", pubPromptId)).toEqual([]);

  // Restart with U39 Store -> new public review prompt MUST stay unsealed & visible!
  db.close();
  db = new Store(join(dir, "facts.sqlite"));
  expect(db.messageFactHashes("w-f1", pubPromptId)).toEqual([]);
  expect(db.visibleFactHistory("w-f1", "beta", []).some((m) => m.id === pubPromptId)).toBe(true);
});

it("U39 P2-1: heals U37 false fact_hashes on an unrelated work using its own verifiable delivery_reviews source", async () => {
  const config = ConfigSchema.parse({
    server: { host: "127.0.0.1", port: 8080 },
    dataDir: dir,
    agents: {
      alpha: { label: "A", driver: "codex", command: "F:/bin/a.exe", transport: { kind: "local" } },
      beta: { label: "B", driver: "claude", command: "F:/bin/b.exe", transport: { kind: "local" } },
    },
  });
  db.createWork({ id: "w-b", title: "Public Work B", members: ["alpha", "beta"] });
  facts.length = 0;
  const pubRunner = new Runner(
    db,
    {
      alpha: { adapter: a, label: "A", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: false, fingerprint: fingerprintA }) },
      beta: { adapter: b, label: "B", scratchDir: join(dir, "s"), factTrust: () => ({ trusted: false, fingerprint: "endpoint-b" }) },
    },
    () => ({ maxRelayHops: 2, chatMaxResponders: 2, factCards: facts }),
  );
  const pubReviews = new Reviews(config, db, pubRunner);
  a.enqueue({ kind: "text_delta", text: "公开交付 B" });
  const msgB = db.addMessage({ work_id: "w-b", room: "alpha", sender_kind: "human", sender_id: "human", content_md: "公开任务 B" });
  const runB = await pubRunner.dispatch({ work_id: "w-b", room: "alpha", agent_id: "alpha", trigger_msg_id: msgB.id }).done;
  b.enqueue({ kind: "text_delta", text: "公开复核 B" });
  const revB = await pubReviews.create({ work_id: "w-b", source_msg_id: runB.message!.id, reviewer_agent_id: "beta" });
  await new Promise((r) => setTimeout(r, 40));
  const promptBId = db.getRun(revB.review_run_id!)!.trigger_msg_id!;
  const forkB = db.forkWork("w-b", "beta", promptBId, "Fork of B", " (fork)");
  const forkBPromptId = db.listMessages(forkB.id, "beta").find((m) => m.content_md.includes("公开交付 B"))!.id;
  db.close();

  // Simulate U37 having falsely written Work A's restricted hash onto BOTH Work B's review prompt AND its fork copy
  const raw = new DatabaseSync(join(dir, "facts.sqlite"));
  raw.prepare("UPDATE messages SET fact_hashes=? WHERE id=? AND work_id='w-b'").run(JSON.stringify(["stale_u37_hash_from_a"]), promptBId);
  raw.prepare("UPDATE messages SET fact_hashes=? WHERE id=? AND work_id=?").run(JSON.stringify(["stale_u37_hash_from_a"]), forkBPromptId, forkB.id);
  raw.close();

  // Upgrade & reopen with U40 Store -> BOTH Work B's prompt AND its fork copy are healed back to NULL and visible!
  db = new Store(join(dir, "facts.sqlite"));
  expect(db.messageFactHashes("w-b", promptBId)).toEqual([]);
  expect(db.visibleFactHistory("w-b", "beta", []).some((m) => m.id === promptBId)).toBe(true);
  expect(db.messageFactHashes(forkB.id, forkBPromptId)).toEqual([]);
  expect(db.visibleFactHistory(forkB.id, "beta", []).some((m) => m.id === forkBPromptId)).toBe(true);
});

it("U41: respects fork_source_msg_id cutoff so a restricted review after the cutoff never seals an identical-ms public fork copy before it", async () => {
  const config = ConfigSchema.parse({
    server: { host: "127.0.0.1", port: 8080 },
    dataDir: dir,
    agents: {
      alpha: { label: "A", driver: "codex", command: "F:/bin/a.exe", transport: { kind: "local" } },
      beta: { label: "B", driver: "claude", command: "F:/bin/b.exe", transport: { kind: "local" } },
    },
  });
  // First: public delivery & public review in work 'w' (no facts)
  const savedFacts = [...facts];
  facts.length = 0;
  const reviews = new Reviews(config, db, runner);
  a.enqueue({ kind: "text_delta", text: "相同交付正文" });
  const pubRun = await turn("alpha");
  trustB = true;
  b.enqueue({ kind: "text_delta", text: "公开复核完成" });
  const pubRev = await reviews.create({ work_id: "w", source_msg_id: pubRun.message!.id, reviewer_agent_id: "beta" });
  await new Promise((r) => setTimeout(r, 40));
  const pubPromptId = db.getRun(pubRev.review_run_id!)!.trigger_msg_id!;

  // Second: restricted delivery & restricted review in the SAME work 'w'
  facts.push(...savedFacts);
  a.enqueue({ kind: "text_delta", text: "相同交付正文" });
  const secRun = await turn("alpha");
  b.enqueue({ kind: "text_delta", text: "受限复核完成" });
  const secRev = await reviews.create({ work_id: "w", source_msg_id: secRun.message!.id, reviewer_agent_id: "beta" });
  await new Promise((r) => setTimeout(r, 40));
  const secPromptId = db.getRun(secRev.review_run_id!)!.trigger_msg_id!;

  // Force identical created_at millisecond & identical content_md on both prompts, then fork at pubPromptId!
  const pubPrompt = db.getMessage("w", pubPromptId);
  const secHashes = db.messageFactHashes("w", secPromptId);
  expect(secHashes.length).toBeGreaterThan(0);
  db.close();
  const raw = new DatabaseSync(join(dir, "facts.sqlite"));
  raw.prepare("UPDATE messages SET created_at=?, content_md=? WHERE id=? AND work_id='w'")
    .run(pubPrompt.created_at, pubPrompt.content_md, secPromptId);
  raw.close();

  db = new Store(join(dir, "facts.sqlite"));
  const forkBeforeSec = db.forkWork("w", "beta", pubPromptId, "Fork at public prompt", " (fork)");
  const forkCopyId = db.listMessages(forkBeforeSec.id, "beta").find((m) => m.content_md === pubPrompt.content_md)!.id;
  db.close();

  // Simulate U37 having falsely written secHashes onto BOTH pubPromptId and forkCopyId
  const raw2 = new DatabaseSync(join(dir, "facts.sqlite"));
  raw2.prepare("UPDATE messages SET fact_hashes=? WHERE id=? AND work_id='w'").run(JSON.stringify(secHashes), pubPromptId);
  raw2.prepare("UPDATE messages SET fact_hashes=? WHERE id=? AND work_id=?").run(JSON.stringify(secHashes), forkCopyId, forkBeforeSec.id);
  raw2.close();

  // Reopen with U41 Store -> pubPromptId & forkCopyId heal to NULL (visible), while secPromptId keeps secHashes!
  db = new Store(join(dir, "facts.sqlite"));
  expect(db.messageFactHashes("w", pubPromptId)).toEqual([]);
  expect(db.messageFactHashes("w", secPromptId)).toEqual(secHashes);
  expect(db.messageFactHashes(forkBeforeSec.id, forkCopyId)).toEqual([]);
  expect(db.visibleFactHistory(forkBeforeSec.id, "beta", []).some((m) => m.id === forkCopyId)).toBe(true);
});
