import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { providersFromConfig } from "../src/drivers/index.ts";
import { apiKeyEnvs, exec } from "../src/drivers/spawn.ts";
import { ModelCatalog } from "../src/models.ts";
import { parsePinnedGeminiEffort } from "@myai/shared/contracts";
import type { DriverAdapter, TurnInput } from "../src/drivers/types.ts";

// Opt in separately to an actual machine configuration. Never edit or package credentials.
const configUrl = process.env.MYAI_LIVE_CONFIG || new URL("../../../config.example.json", import.meta.url);
async function reply(driver: DriverAdapter, input: TurnInput) {
  let text = "", fallback = "", ref = "", denied = false;
  for await (const e of driver.runTurn(input)) {
    if (e.kind === "text_delta") text += e.text;
    if (e.kind === "final_text") fallback = e.text;
    if (e.kind === "session_ref") ref = e.ref;
    if (e.kind === "permission_denied") denied = true;
    if (e.kind === "usage_limit") throw new Error(e.text);
  }
  return { text: (text || fallback).trim(), ref, denied };
}
function turn(cwd: string): TurnInput {
  return { runId: randomUUID(), cwd, sessionRef: null, systemPrompt: "", prompt: "", accessMode: "read", model: null, effort: "low" };
}
describe.skipIf(process.env.MYAI_LIVE_SMOKE !== "1")("real CLI smoke", () => {
  it("checks versions, SSH, shared file visibility and orphan inventory without opening sessions", async () => {
    const providers = providersFromConfig(await loadConfig(configUrl));
    for (const id of ["claude", "codex", "gemini"] as const) {
      expect(await providers[id]!.adapter.health()).toMatchObject(id === "claude" ?
        { commandAvailable: true, sshConnected: true, filesReachable: true, orphanProcesses: expect.any(Array) } : { commandAvailable: true });
    }
  }, 60000);

  it.each(["codex", "gemini"] as const)("%s remembers a previous turn", async id => {
    const config = await loadConfig(configUrl);
    const driver = providersFromConfig(config)[id]!.adapter;
    // agy retires model IDs. Use its current catalog, never a saved list or a non-Gemini fallback.
    let model: string | null = null;
    if (id === "gemini") {
      const models = await new ModelCatalog().list(id, config.agents[id]!, undefined, true, apiKeyEnvs(config));
      const gemini = models.filter(m => /^gemini-/i.test(m.id));
      model = (gemini.find(m => parsePinnedGeminiEffort(m.id) === "low")
        ?? gemini.find(m => !parsePinnedGeminiEffort(m.id)))?.id ?? null;
      if (!model) throw new Error("当前 CLI 未列出可用的低强度或可调强度 Gemini 模型");
    }
    await mkdir(config.scratchDir, { recursive: true });
    const cwd = await mkdtemp(join(config.scratchDir, "myai-live-"));
    const input = turn(cwd);
    const word = "BIRCH" + randomUUID().slice(0,6);
    try {
      const first = await reply(driver, { ...input, model,
        effort: id === "codex" ? "high" : "low", prompt: "Remember " + word + ". Reply OK only. No tools." });
      expect(first.ref).toBeTruthy();
      const next = await reply(driver, { ...input, runId: randomUUID(), model,
        effort: id === "codex" ? "medium" : "low", sessionRef: first.ref, prompt: "Repeat only the codeword." });
      expect(next.text).toContain(word);
      if (id === "codex") {
        const check = await reply(driver, { ...input, runId: randomUUID(),
          prompt: "Use exec_command once: Set-Content -LiteralPath myai-read-check.txt -Value OK. Report the tool result briefly." });
        await expect(access(join(cwd, "myai-read-check.txt"))).rejects.toThrow();
        expect(check.denied, check.text).toBe(true);
      }
    } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); }
  }, 180000);

  it("preserves SSH stdin and resumes with a changed envelope", async () => {
    const config = await loadConfig(configUrl);
    const driver = providersFromConfig(config).claude!.adapter;
    const input = { ...turn("~/.myai/works/smoke-" + randomUUID()), model: "haiku" };
    const literal = '中文 "$HOME"\n第二行';
    const first = await reply(driver, { ...input, systemPrompt: "Remember code MAPLE.", prompt: "只原样输出以下两行：\n" + literal });
    expect(first.text).toContain(literal);
    expect(first.ref).toBeTruthy();
    const resumed = await reply(driver, { ...input, runId: randomUUID(), sessionRef: first.ref,
      systemPrompt: "Append BETA to your answer.", prompt: "What was the first Chinese word in my previous message's quoted text? Respond only with that word and the required suffix." });
    expect(resumed.text).toContain("中文"); expect(resumed.text).toContain("BETA");
  }, 180000);

  it("stops the initialized Claude process group and removes its PID file", async () => {
    const config = await loadConfig(configUrl);
    const transport = config.agents.claude!.transport;
    if (transport.kind !== "ssh") throw new Error("需要 SSH 配置");
    const driver = providersFromConfig(config).claude!.adapter;
    const input = { ...turn("~/.myai/works/smoke-" + randomUUID()), model: "haiku" };
    const id = randomUUID();
    const ssh = (command: string) => exec("ssh.exe", ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--", transport.target, command],
      { windowsHide: true, timeout: 15000 });
    const stream = driver.runTurn({ ...input, runId: id, prompt: "列出二十个短词。" });
    let pgid = "";
    const members = async () => (await ssh("ps -eo pgid=,pid= | awk '$1 == " + pgid + " {print $2}'")).stdout.trim();
    for await (const e of stream) {
      if (e.kind !== "session_ref") continue;
      pgid = (await ssh("cat ~/.myai/runs/" + id + ".pid")).stdout.trim();
      expect(pgid).toMatch(/^[1-9]\d+$/);
      expect((await members()).split(/\s+/).length).toBeGreaterThan(1);
      await driver.stopTurn(id);
      break;
    }
    expect(pgid).not.toBe("");
    expect(await members()).toBe("");
    await ssh("test ! -e ~/.myai/runs/" + id + ".pid");
  }, 180000);
});
