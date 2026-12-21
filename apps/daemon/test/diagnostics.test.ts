import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addPresets, loadConfig } from "../src/config.ts";
import { diagnoseAgent, parseAgyUsageTsv, parseClaudeAuthStatus } from "../src/diagnostics.ts";
import { AgentSettings } from "../src/settings.ts";
import { CodexDriver } from "../src/drivers/codex.ts";
import { LocalClaudeDriver } from "../src/drivers/claude.ts";
import type { DriverAdapter } from "../src/drivers/types.ts";

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("checks the isolated Codex profile and distinguishes sign-out from probe failures", async () => {
  const home = mkdtempSync(join(tmpdir(), "myai-status-"));
  tempDirs.push(home);
  vi.stubEnv("MYAI_CODEX_HOME", home);
  const node = join(home, "status.cjs");
  const driver = new CodexDriver({ node });
  writeFileSync(node, `if (process.env.CODEX_HOME !== __dirname || process.argv.slice(2).join(" ") !== "login status") process.exit(2);
    console.error("Not logged in"); process.exit(1);`);
  expect(await driver.loginStatus()).toBe("logged_out");
  writeFileSync(node, 'console.error("Logged in using ChatGPT")');
  expect(await driver.loginStatus()).toBe("ok");
  writeFileSync(node, 'console.error("error"); process.exit(1)');
  expect(await driver.loginStatus()).toBe("unknown");
});

const stubDriver: DriverAdapter = {
  capabilities: {
    allowAutoParticipate: true,
    canAccessLocalFiles: false,
    authKind: "api_key",
    canSelectModelPerTurn: true,
    supportedEfforts: [],
    canResumeSession: false,
    supportsPerTurnSystemPrompt: true,
    canEnforceReadOnly: true,
    canStopMidTurn: true,
    reportsUsageLimitResetAt: false,
  },
  async *runTurn() {},
  async stopTurn() {},
  async health() { return { commandAvailable: true, filesReachable: null }; },
};

describe("engine diagnostics, official quotas, and client plugins gating", () => {
  it("parses official agy usage TSV and strips epoch placeholder reset timestamps", () => {
    const tsv = [
      "Gemini Models\tWeekly Limit Remaining\t30%\t2026-12-10T02:45:37Z",
      "Gemini Models\tFive Hour Limit Remaining\t23%\t2026-12-03T17:45:37Z",
      "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    ].join("\n");
    expect(parseAgyUsageTsv(tsv)).toEqual([
      { label: "Gemini Models · 周额度剩余", value: "30%", reset_at: "2026-12-10T02:45:37Z" },
      { label: "Gemini Models · 5 小时剩余", value: "23%", reset_at: "2026-12-03T17:45:37Z" },
      { label: "Claude and GPT models · 5 小时剩余", value: "100%", reset_at: null },
    ]);
  });

  it("parses Claude auth status JSON even with preceding wrapper output", () => {
    const loggedInOut = '{"ok": true, "reason": "guard ok"}\n{\n  "loggedIn": true,\n  "subscriptionType": "pro"\n}';
    expect(parseClaudeAuthStatus(loggedInOut)).toEqual({ loggedIn: true, subscription: "pro" });
    expect(parseClaudeAuthStatus('{"loggedIn": false}')).toEqual({ loggedIn: false, subscription: undefined });
    expect(parseClaudeAuthStatus("plain warning without json")).toBeNull();
  });

  it("rejects non-numeric balance or filesystem path strings from upstream quota responses", async () => {
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    const dataDir = mkdtempSync(join(tmpdir(), "myai-diag-"));
    tempDirs.push(dataDir);
    config.dataDir = dataDir;
    addPresets(config);
    config.agents.deepseek.enabled = true;
    const settings = new AgentSettings(config);
    settings.setSecret("deepseek", "sk-test-secret-1234567890");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "deepseek-chat" }] });
      if (url.endsWith("/user/balance")) {
        return Response.json({
          is_available: true,
          balance_infos: [{ currency: "CNY", total_balance: "C:\\secret\\path.txt" }],
        });
      }
      return new Response("not found", { status: 404 });
    }));
    const report = await diagnoseAgent("deepseek", config, config.agents.deepseek, stubDriver, settings);
    expect(report.quotas).toEqual([]);
    expect(JSON.stringify(report)).not.toContain("secret\\path.txt");
  });

  it("reports disabled state with enable fix action and fetches DeepSeek balance when enabled", async () => {
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    const dataDir = mkdtempSync(join(tmpdir(), "myai-diag-"));
    tempDirs.push(dataDir);
    config.dataDir = dataDir;
    addPresets(config);
    const settings = new AgentSettings(config);
    const secret = "sk-test-secret-1234567890";
    settings.setSecret("deepseek", secret);

    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("/models")) {
        return Response.json({ data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] });
      }
      if (url.endsWith("/user/balance")) {
        return Response.json({
          is_available: true,
          balance_infos: [{ currency: "CNY", total_balance: "110.00", topped_up_balance: "100.00", granted_balance: "10.00" }],
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);

    const report = await diagnoseAgent("deepseek", config, config.agents.deepseek, stubDriver, settings);
    expect(report.overall).toBe("error");
    expect(report.checks.find((c) => c.id === "enabled")).toMatchObject({ status: "error", fix_action: "enable" });
    expect(report.quotas).toEqual([
      { label: "DeepSeek 余额 (CNY)", value: "110.00 CNY（充值 100.00 / 赠送 10.00）", reset_at: null },
    ]);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("only enables client plugins/MCPs in write mode and always keeps read-only mode isolated", () => {
    const codex = new CodexDriver("C:\\codex.exe");
    const baseTurn = {
      runId: "r1",
      cwd: "C:\\work",
      sessionRef: null,
      prompt: "hi",
      systemPrompt: "",
      model: null,
      effort: null,
    };
    const codexRead = codex.invocation({ ...baseTurn, accessMode: "read", allowClientPlugins: true });
    expect(codexRead.args).toContain("--ignore-user-config");
    expect(codexRead.args).toContain("--ignore-rules");
    const codexWriteOff = codex.invocation({ ...baseTurn, accessMode: "write", allowClientPlugins: false });
    expect(codexWriteOff.args).toContain("--ignore-user-config");
    const codexWriteOn = codex.invocation({ ...baseTurn, accessMode: "write", allowClientPlugins: true });
    expect(codexWriteOn.args).not.toContain("--ignore-user-config");
    expect(codexWriteOn.args).not.toContain("--ignore-rules");

    const claude = new LocalClaudeDriver("C:\\claude.exe");
    const claudeRead = claude.invocation({ ...baseTurn, accessMode: "read", allowClientPlugins: true });
    expect(claudeRead.args).toContain("--strict-mcp-config");
    expect(claudeRead.args.slice(claudeRead.args.indexOf("--setting-sources"), claudeRead.args.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", ""]);
    expect(claudeRead.args.slice(claudeRead.args.indexOf("--settings"), claudeRead.args.indexOf("--settings") + 2)).toEqual(["--settings", '{"disableAllHooks":true}']);
    const claudeWriteOff = claude.invocation({ ...baseTurn, accessMode: "write", allowClientPlugins: false });
    expect(claudeWriteOff.args).toContain("--strict-mcp-config");
    expect(claudeWriteOff.args.slice(claudeWriteOff.args.indexOf("--setting-sources"), claudeWriteOff.args.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", "user"]);
    expect(claudeWriteOff.args).toContain("--settings");
    const claudeWriteOn = claude.invocation({ ...baseTurn, accessMode: "write", allowClientPlugins: true });
    expect(claudeWriteOn.args).not.toContain("--strict-mcp-config");
    expect(claudeWriteOn.args).not.toContain("--settings");
  });

  it("sanitizes echoed secrets across all diagnostic fields, validates HTTP 200 JSON, and flags SSH pathMap failure", async () => {
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    const dataDir = mkdtempSync(join(tmpdir(), "myai-diag-sec-"));
    tempDirs.push(dataDir);
    config.dataDir = dataDir;
    addPresets(config);
    const settings = new AgentSettings(config);
    const secret = "sk-echoed-secret-999999";
    settings.setSecret("deepseek", secret);
    settings.update({ agent_id: "deepseek", enabled: true });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/models")) {
          return Response.json({ data: [{ id: `model-with-${secret}` }] });
        }
        if (url.endsWith("/user/balance")) {
          return Response.json({
            is_available: true,
            balance_infos: [{ currency: `CNY-${secret}`, total_balance: `Bearer ${secret}`, topped_up_balance: "1", granted_balance: "0" }],
          });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const report = await diagnoseAgent("deepseek", config, config.agents.deepseek, stubDriver, settings);
    expect(JSON.stringify(report)).not.toContain(secret);

    // Invalid JSON on HTTP 200 /models must not be reported as ok
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/models")) return new Response("<html>proxy login</html>", { status: 200 });
        return new Response("not found", { status: 404 });
      }),
    );
    const badJsonReport = await diagnoseAgent("deepseek", config, config.agents.deepseek, stubDriver, settings);
    expect(badJsonReport.checks.find((c) => c.id === "connectivity")?.status).toBe("warn");

    // Claude SSH with configured pathMap whose filesReachable probe failed must report error
    const sshDriver: DriverAdapter = {
      ...stubDriver,
      capabilities: { ...stubDriver.capabilities, authKind: "ssh_cli" },
      async health() { return { commandAvailable: true, sshConnected: true, filesReachable: false }; },
    };
    const sshAgent = {
      label: "Claude",
      driver: "claude" as const,
      command: "/usr/local/bin/claude",
      enabled: true,
      pathMap: [{ win: "F:/proj", remote: "/home/dev/proj" }],
      transport: { kind: "ssh" as const, target: "vm", remoteScript: "~/r.sh", remoteScratchDir: "~/s" },
    };
    const sshReport = await diagnoseAgent("claude", config, sshAgent, sshDriver, settings);
    expect(sshReport.checks.find((c) => c.id === "path_map")?.status).toBe("error");
    expect(sshReport.overall).toBe("error");
  });
});
