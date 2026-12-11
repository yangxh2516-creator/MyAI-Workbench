import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/db/store.ts";
import { MockDriver } from "../src/drivers/mock.ts";
import { GeminiDriver } from "../src/drivers/gemini.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { summarizeActivity } from "../src/orchestrator/activity.ts";
import { createServer } from "../src/server.ts";
import { addPresets, loadConfig } from "../src/config.ts";
import { parsePinnedGeminiEffort } from "@myai/shared/contracts";

const block = (s: string) => "\n```myai-action\n" + s + "\n```";

let db: Store;
let claude: MockDriver;
let codex: MockDriver;
let gemini: MockDriver;
let runner: Runner;
let dir: string;
let dbPath: string;
let url: string;
let service: ReturnType<typeof createServer>;
let trustedAgents = new Set<string>(["claude", "codex", "gemini"]);
const secretMarker = "TRUSTED_ONLY_TOKEN_987654";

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

beforeEach(async () => {
  trustedAgents = new Set(["claude", "codex", "gemini"]);
  const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
  dir = mkdtempSync(join(tmpdir(), "myai-e877-reg-"));
  config.dataDir = join(dir, "private");
  mkdirSync(config.dataDir, { recursive: true });
  dbPath = join(dir, "test.sqlite");
  addPresets(config);
  config.server.port = 0;
  db = new Store(dbPath);
  claude = new MockDriver();
  codex = new MockDriver();
  gemini = new MockDriver();
  const apiDriver = new MockDriver({ authKind: "api_key", canAccessLocalFiles: false, supportedEfforts: [] });
  const prefs = () => ({
    maxRelayHops: 3,
    chatMaxResponders: 2,
    factCards: [{ text: `机密事实：${secretMarker}`, visibility: "trusted_only" as const }],
  });
  runner = new Runner(
    db,
    {
      claude: { adapter: claude, label: "Claude", scratchDir: dir, factTrust: () => ({ trusted: trustedAgents.has("claude"), fingerprint: "local" }) },
      codex: { adapter: codex, label: "Codex", scratchDir: dir, factTrust: () => ({ trusted: trustedAgents.has("codex"), fingerprint: "local" }) },
      gemini: { adapter: gemini, label: "Antigravity", scratchDir: dir, defaultModel: () => "gemini-4-neon-max", defaultEffort: () => "low", factTrust: () => ({ trusted: trustedAgents.has("gemini"), fingerprint: "local" }) },
      deepseek: { adapter: apiDriver, label: "DeepSeek", scratchDir: dir, enabled: () => config.agents.deepseek.enabled },
    },
    prefs,
  );
  service = createServer({ config, store: db, runner, drivers: { claude, codex, gemini, deepseek: apiDriver, kimi: apiDriver } });
  const address = await service.listen();
  url = "http://" + address.address + ":" + address.port;
});

afterEach(async () => {
  await service.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it("P1#1 + P2#1: compactRoom preserves fact_hashes across DB reopen and carries forward prior checkpoint summary", async () => {
  const work = db.createWork({ title: "CompactFacts", members: ["claude", "codex"] });
  const m1 = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "记住约束A：必须用严格类型" });
  claude.enqueue({ kind: "text_delta", text: `已确认 ${secretMarker} 与约束A` });
  await runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: m1.id }).done;

  // Compact 1
  const c1 = db.compactRoom(work.id, "claude");
  expect(db.getMessageFactHashes(work.id, c1.message.id).length).toBeGreaterThan(0);

  // Add another ordinary message and compact 2 -> must preserve prior summary constraint AND fact hashes
  db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "第二轮普通消息" });
  const c2 = db.compactRoom(work.id, "claude");
  expect(c2.message.content_md).toContain("约束A");
  expect(db.getMessageFactHashes(work.id, c2.message.id).length).toBeGreaterThan(0);

  // Revoke trust from claude, reopen SQLite, dispatch fresh turn -> untrusted claude must NOT receive secretMarker
  trustedAgents.delete("claude");
  const reopened = new Store(dbPath);
  try {
    const claude2 = new MockDriver();
    const runner2 = new Runner(
      reopened,
      { claude: { adapter: claude2, label: "Claude", scratchDir: dir, factTrust: () => ({ trusted: false, fingerprint: "local" }) } },
      () => ({
        maxRelayHops: 3,
        chatMaxResponders: 2,
        factCards: [{ text: `机密事实：${secretMarker}`, visibility: "trusted_only" as const }],
      }),
    );
    const mNext = reopened.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "继续工作" });
    claude2.enqueue({ kind: "text_delta", text: "ok" });
    await runner2.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: mNext.id }).done;
    expect(claude2.calls[0]?.sessionRef).toBeNull();
    expect(claude2.calls[0]?.prompt).not.toContain(secretMarker);
  } finally {
    reopened.close();
  }
});

it("P1#2: forwarding roundtable message to solo room via quoted_msg_id enforces fact visibility and inherits provenance", async () => {
  const work = db.createWork({ title: "ForwardFacts", members: ["claude", "codex"] });
  const m1 = db.addMessage({ work_id: work.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "@claude 总结秘密" });
  claude.enqueue({ kind: "text_delta", text: `圆桌机密回答：${secretMarker}` });
  const r1 = await runner.dispatch({ work_id: work.id, room: "main", agent_id: "claude", trigger_msg_id: m1.id }).done;
  expect(db.getMessageFactHashes(work.id, r1.message!.id).length).toBeGreaterThan(0);

  // Revoke trust from codex and attempt to forward r1.message to codex solo room -> must be rejected with 409!
  trustedAgents.delete("codex");
  const blocked = await api("POST", `/api/works/${work.id}/messages`, {
    mode: "room",
    room: "codex",
    content_md: `> [来自圆桌]\n${r1.message!.content_md}`,
    quoted_msg_id: r1.message!.id,
  });
  expect(blocked.status).toBe(409);
  expect(codex.calls).toHaveLength(0);
  expect(db.listMessages(work.id, "codex")).toHaveLength(0);

  // Re-trust codex -> forwarding succeeds and preserves quoted_msg_id + fact_hashes
  trustedAgents.add("codex");
  codex.enqueue({ kind: "text_delta", text: "收到" });
  const ok = await api("POST", `/api/works/${work.id}/messages`, {
    mode: "room",
    room: "codex",
    content_md: `> [来自圆桌]\n${r1.message!.content_md}`,
    quoted_msg_id: r1.message!.id,
  });
  expect(ok.status).toBe(200);
  const forwarded = ok.data.messages[0];
  expect(forwarded.quoted_msg_id).toBe(r1.message!.id);
  expect(db.getMessageFactHashes(work.id, forwarded.id).length).toBeGreaterThan(0);
});

it("P1#3: compactRoom rejects room containing unpublished blind answer while sibling is still running", async () => {
  const work = db.createWork({ title: "BlindCompact", members: ["claude", "codex"] });
  claude.enqueue({ kind: "text_delta", text: "Claude 未公开盲答正文" });
  codex.enqueue("wait_for_stop");
  const [tClaude, tCodex] = runner.blind(work.id, ["claude", "codex"], "独立评估", { allowUnenforcedRead: true });
  await tClaude.done;

  const res = await api("POST", `/api/works/${work.id}/compact`, { room: "claude" });
  expect(res.status).toBe(409);
  expect(db.listMessages(work.id, "claude").some((m) => m.sender_kind === "system" && m.content_md.includes("上下文压缩检查点"))).toBe(false);

  await runner.stopAndWait(tCodex.id);
});

it("P1#4 + P2#3: legacy card with ask_peer choice ID does NOT forward; untrusted recipient rejects /choose without consuming card", async () => {
  const work = db.createWork({ title: "AskPeerGuard", members: ["claude", "codex"] });
  const trig = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "旧普通卡" });
  const legacyRun = db.createRun({ work_id: work.id, room: "claude", agent_id: "claude", access_mode: "read", trigger_msg_id: trig.id, board_version: 0, envelope_snapshot: "" });
  db.addRunEvent({ run_id: legacyRun.id, seq: 1, event_kind: "final_text", payload_json: JSON.stringify("普通文本" + block(JSON.stringify({ choices: [{ id: "ask_peer_approve_solo:codex", label: "查看解释" }] }))) });
  db.updateRunStatus(legacyRun.id, "completed");
  const legacyCard = db.addMessage({
    work_id: work.id,
    room: "claude",
    sender_kind: "agent",
    sender_id: "claude",
    run_id: legacyRun.id,
    content_md: "说明文档里引用了 [定向求助申请 → @Codex] 这句示例文字",
    choices_json: JSON.stringify([{ id: "ask_peer_approve_solo:codex", label: "查看解释" }]),
  });

  claude.enqueue({ kind: "text_delta", text: "普通响应" });
  const legacyRes = await api("POST", `/api/works/${work.id}/messages/${legacyCard.id}/choose`, { choice_id: "ask_peer_approve_solo:codex" });
  expect(legacyRes.status).toBe(200);
  expect(legacyRes.data.navigate_room).toBeUndefined();
  await new Promise((r) => setTimeout(r, 40));
  expect(codex.calls).toHaveLength(0);

  // P2#3: Genuine ask_peer card with restricted fact when codex trust is revoked -> /choose returns 409 and card remains unconsumed!
  const m2 = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "发起真求助" });
  claude.enqueue({ kind: "text_delta", text: "需要复核" + block(JSON.stringify({ ask_peer: { target: "codex", reason: "复核", question: "检查", recommended_room: "solo" } })) });
  const r2 = await runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: m2.id }).done;
  trustedAgents.delete("codex");
  const rejected = await api("POST", `/api/works/${work.id}/messages/${r2.message!.id}/choose`, { choice_id: "ask_peer_approve_solo:codex" });
  expect(rejected.status).toBe(409);
  expect(db.getMessage(work.id, r2.message!.id).chosen_choice_id).toBeNull();
  expect(db.listMessages(work.id, "codex")).toHaveLength(0);
  expect(codex.calls).toHaveLength(0);
});

it("P2#2 + P2#4 + P2#5 + P2#10: read-only compact guards, need_human handoff exclusion, blind tool redaction, and gemini -max alignment", async () => {
  // P2#2: Single-member historical main & removed solo room reject /compact; single-member autonomous handoff writes 0 main messages
  const work = db.createWork({ title: "SingleMember", members: ["claude", "codex"], work_mode: "autonomous" });
  db.addMessage({ work_id: work.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "历史圆桌" });
  db.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "旧单间" });
  db.updateWork(work.id, { members: ["claude"] });
  expect((await api("POST", `/api/works/${work.id}/compact`, { room: "main" })).status).toBe(409);
  expect((await api("POST", `/api/works/${work.id}/compact`, { room: "codex" })).status).toBe(409);

  const mainCountBefore = db.listMessages(work.id, "main").length;
  const mSingle = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "尝试递交" });
  claude.enqueue({ kind: "text_delta", text: "完成" + block(JSON.stringify({ handoff_to_main: { summary: "不应写入历史圆桌", need_human: true } })) });
  await runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: mSingle.id }).done;
  expect(db.listMessages(work.id, "main").length).toBe(mainCountBefore);

  // P2#4: need_human=true handoff_to_main suppresses auto_approve_peer_ask
  const work2 = db.createWork({ title: "NeedHumanExclusion", members: ["claude", "codex"], work_mode: "autonomous", auto_approve_peer_ask: true });
  const mH = db.addMessage({ work_id: work2.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "双动作" });
  claude.enqueue({ kind: "text_delta", text: "交卷需人确认" + block(JSON.stringify({
    handoff_to_main: { summary: "请人类验收", need_human: true },
    ask_peer: { target: "codex", reason: "复核", question: "核对", recommended_room: "solo" },
  })) });
  const rH = await runner.dispatch({ work_id: work2.id, room: "claude", agent_id: "claude", trigger_msg_id: mH.id }).done;
  expect(rH.message?.content_md).not.toContain("已自动批准");
  expect(rH.message?.choices_json).toContain("ask_peer_approve_solo:codex");
  expect(codex.calls).toHaveLength(0);

  // P2#5: Blind activity redaction hides unknown project-specific tool names
  const redacted = summarizeActivity("tool_call", JSON.stringify({ name: "my_secret_internal_mcp_tool", parameters: { path: "/secret/a.ts" } }), true);
  expect(redacted.label).toBe("调用工具");
  expect(redacted.detail).toBeUndefined();

  // P2#10: Gemini -max suffix alignment across helper, driver, and runner
  expect(parsePinnedGeminiEffort("gemini-4-neon-max")).toBe("max");
  const gDriver = new GeminiDriver("C:\\bin\\agy.exe");
  const inv = gDriver.invocation({
    runId: "g1", cwd: dir, sessionRef: null, systemPrompt: "", prompt: "hi", accessMode: "read",
    model: "gemini-4-neon-max", effort: "low",
  });
  expect(inv.args).not.toContain("--effort");
  const workG = db.createWork({ title: "GemMax", members: ["gemini"] });
  const mG = db.addMessage({ work_id: workG.id, room: "gemini", sender_kind: "human", sender_id: "human", content_md: "hi" });
  gemini.enqueue({ kind: "text_delta", text: "ok" });
  const rG = await runner.dispatch({ work_id: workG.id, room: "gemini", agent_id: "gemini", trigger_msg_id: mG.id }).done;
  expect(rG.run.effort_level).toBe("max");
});

it("Upgrade P1#1 + P1#2 + P2#1 + P2#2: backfills legacy checkpoints & forwards on reopen, preserves >1450 char summary, and blocks mixed-trust main ask_peer", async () => {
  const work = db.createWork({ title: "LegacyUpgrade", members: ["claude", "codex", "gemini"], auto_approve_peer_ask: true });

  // 1. Create a restricted message in claude solo + a legacy checkpoint with fact_hashes = NULL (simulating e877ae3)
  const m1 = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "solo" });
  claude.enqueue({ kind: "text_delta", text: `包含受限内容 ${secretMarker}` });
  await runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: m1.id }).done;
  const legacyCp = db.addMessage({
    work_id: work.id,
    room: "claude",
    sender_kind: "system",
    sender_id: "system",
    content_md: `[上下文压缩检查点] 旧版摘要：${secretMarker}`,
  });
  expect(db.getMessageFactHashes(work.id, legacyCp.id)).toHaveLength(0);

  // 2. Create a restricted message in main + a legacy forward to codex solo without quoted_msg_id/fact_hashes
  const mMain = db.addMessage({ work_id: work.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "@claude 机密" });
  claude.enqueue({ kind: "text_delta", text: `圆桌受限 ${secretMarker}` });
  const rMain = await runner.dispatch({ work_id: work.id, room: "main", agent_id: "claude", trigger_msg_id: mMain.id }).done;
  const legacyFwd = db.addMessage({
    work_id: work.id,
    room: "codex",
    sender_kind: "human",
    sender_id: "human",
    content_md: `> [来自公共圆桌 · #${rMain.message!.id}]\n圆桌受限 ${secretMarker}`,
  });
  expect(legacyFwd.quoted_msg_id).toBeNull();
  expect(db.getMessageFactHashes(work.id, legacyFwd.id)).toHaveLength(0);

  // Fork from codex solo room BEFORE reopening (simulating e877ae3 fork of an un-backfilled legacy forward)
  const forked = db.forkWork(work.id, "codex", legacyFwd.id, "ForkedLegacy", " (分叉)");
  const forkedFwd = db.listMessages(forked.id, "codex").find((m) => m.content_md.includes(secretMarker))!;
  expect(forkedFwd.quoted_msg_id).toBeNull();
  expect(db.getMessageFactHashes(forked.id, forkedFwd.id)).toHaveLength(0);

  // Also test orphaned fork whose parent work was DELETED before upgrade
  const orphanParent = db.createWork({ title: "OrphanParent", members: ["claude", "codex"] });
  const mOrph = db.addMessage({ work_id: orphanParent.id, room: "main", sender_kind: "human", sender_id: "human", content_md: "@claude 机密" });
  claude.enqueue({ kind: "text_delta", text: `孤儿圆桌受限 ${secretMarker}` });
  const rOrph = await runner.dispatch({ work_id: orphanParent.id, room: "main", agent_id: "claude", trigger_msg_id: mOrph.id }).done;
  const orphanParentFwd = db.addMessage({
    work_id: orphanParent.id,
    room: "codex",
    sender_kind: "human",
    sender_id: "human",
    content_md: `> [来自公共圆桌 · #${rOrph.message!.id}]\n孤儿圆桌受限 ${secretMarker}`,
  });
  const orphanFork = db.forkWork(orphanParent.id, "codex", orphanParentFwd.id, "OrphanFork", " (孤儿分叉)");
  const orphanFwd = db.listMessages(orphanFork.id, "codex").find((m) => m.content_md.includes(secretMarker))!;
  db.deleteWork(orphanParent.id);

  // 3. Reopen SQLite -> migration must backfill parent, forked, AND fail-close orphaned legacy forward!
  const reopened = new Store(dbPath);
  try {
    expect(reopened.getMessageFactHashes(work.id, legacyCp.id).length).toBeGreaterThan(0);
    expect(reopened.getMessage(work.id, legacyFwd.id).quoted_msg_id).toBe(rMain.message!.id);
    expect(reopened.getMessageFactHashes(work.id, legacyFwd.id).length).toBeGreaterThan(0);
    expect(reopened.getMessageFactHashes(forked.id, forkedFwd.id).length).toBeGreaterThan(0);
    expect(reopened.getMessageFactHashes(orphanFork.id, orphanFwd.id)).toContain("__legacy_unverified_forward__");

    // Revoke trust from claude and codex, send unrelated messages in parent, forked, AND orphaned fork -> none receives secretMarker!
    const claude2 = new MockDriver();
    const codex2 = new MockDriver();
    const runner2 = new Runner(
      reopened,
      {
        claude: { adapter: claude2, label: "Claude", scratchDir: dir, factTrust: () => ({ trusted: false, fingerprint: "local" }) },
        codex: { adapter: codex2, label: "Codex", scratchDir: dir, factTrust: () => ({ trusted: false, fingerprint: "local" }) },
      },
      () => ({ maxRelayHops: 3, chatMaxResponders: 2, factCards: [{ text: `机密事实：${secretMarker}`, visibility: "trusted_only" as const }] }),
    );
    const u1 = reopened.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "无关续聊1" });
    claude2.enqueue({ kind: "text_delta", text: "ok1" });
    await runner2.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: u1.id }).done;
    expect(claude2.calls[0]?.prompt).not.toContain(secretMarker);

    const u2 = reopened.addMessage({ work_id: work.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "无关续聊2" });
    codex2.enqueue({ kind: "text_delta", text: "ok2" });
    await runner2.dispatch({ work_id: work.id, room: "codex", agent_id: "codex", trigger_msg_id: u2.id }).done;
    expect(codex2.calls[0]?.prompt).not.toContain(secretMarker);

    const u3 = reopened.addMessage({ work_id: forked.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "分叉无关续聊" });
    codex2.enqueue({ kind: "text_delta", text: "ok3" });
    await runner2.dispatch({ work_id: forked.id, room: "codex", agent_id: "codex", trigger_msg_id: u3.id }).done;
    expect(codex2.calls[1]?.sessionRef).toBeNull();
    expect(codex2.calls[1]?.prompt).not.toContain(secretMarker);

    const u4 = reopened.addMessage({ work_id: orphanFork.id, room: "codex", sender_kind: "human", sender_id: "human", content_md: "孤儿分叉无关续聊" });
    codex2.enqueue({ kind: "text_delta", text: "ok4" });
    await runner2.dispatch({ work_id: orphanFork.id, room: "codex", agent_id: "codex", trigger_msg_id: u4.id }).done;
    expect(codex2.calls[2]?.sessionRef).toBeNull();
    expect(codex2.calls[2]?.prompt).not.toContain(secretMarker);
  } finally {
    reopened.close();
  }

  // 4. P2#1: >1450 char first summary tail constraint is preserved across consecutive auto-compact
  const workLong = db.createWork({ title: "LongCompact", members: ["claude"] });
  db.addMessage({ work_id: workLong.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "长对话" });
  const longSummary = "前文背景。".repeat(350) + " TAIL_CONSTRAINT_AFTER_1600";
  db.compactRoom(workLong.id, "claude", longSummary);
  db.addMessage({ work_id: workLong.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "新增一条" });
  const c2 = db.compactRoom(workLong.id, "claude");
  expect(c2.message.content_md).toContain("TAIL_CONSTRAINT_AFTER_1600");

  // 5. P2#2: Mixed-trust roundtable (codex trusted, gemini untrusted) blocks ask_peer to main (both auto-approve and manual /choose)
  trustedAgents.delete("gemini");
  const mMix = db.addMessage({ work_id: work.id, room: "claude", sender_kind: "human", sender_id: "human", content_md: "圆桌求助" });
  claude.enqueue({ kind: "text_delta", text: "去圆桌讨论" + block(JSON.stringify({ ask_peer: { target: "codex", reason: "公开同步", question: "大家看看", recommended_room: "main" } })) });
  const rMix = await runner.dispatch({ work_id: work.id, room: "claude", agent_id: "claude", trigger_msg_id: mMix.id }).done;
  // Auto-approve must downgrade to human buttons because main includes untrusted gemini
  expect(rMix.message?.content_md).not.toContain("已自动批准");
  expect(rMix.message?.choices_json).toContain("ask_peer_approve_main:codex");
  // Manual /choose to main must return 409 without consuming card or writing quote
  const mainCountBefore = db.listMessages(work.id, "main").length;
  const manualRes = await api("POST", `/api/works/${work.id}/messages/${rMix.message!.id}/choose`, { choice_id: "ask_peer_approve_main:codex" });
  expect(manualRes.status).toBe(409);
  expect(db.getMessage(work.id, rMix.message!.id).chosen_choice_id).toBeNull();
  expect(db.listMessages(work.id, "main").length).toBe(mainCountBefore);
});
