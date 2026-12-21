import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { Skills } from "../src/skills.ts";
import { GeminiDriver } from "../src/drivers/gemini.ts";
import { customConfig, reservedAgent, loadConfig } from "../src/config.ts";
import { ApiContracts } from "@myai/shared/contracts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("skill discovery, warm GeminiDriver worker reuse, and Claude SSH onboarding", () => {
  it("discovers SKILL.md files from local roots and marks installed ones", () => {
    const root = mkdtempSync(join(tmpdir(), "myai-skills-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const extRoot = join(root, "ext");
    mkdirSync(join(extRoot, "code-review"), { recursive: true });
    writeFileSync(
      join(extRoot, "code-review", "SKILL.md"),
      "---\nname: Code Review\ndescription: Strict checklist\n---\nCheck edge cases.",
      "utf8",
    );
    mkdirSync(join(extRoot, "Plain_Skill"), { recursive: true });
    writeFileSync(join(extRoot, "Plain_Skill", "SKILL.md"), "Always write concise answers.", "utf8");

    const skills = new Skills(dataDir);
    const first = skills.discover([{ label: "~/.agents/skills", dir: extRoot }]);
    expect(first).toEqual([
      {
        id: "code-review",
        name: "Code Review",
        description: "Strict checklist",
        content_md: "Check edge cases.",
        source: "~/.agents/skills",
        installed: false,
      },
      {
        id: "plain_skill",
        name: "Plain_Skill",
        description: "",
        content_md: "Always write concise answers.",
        source: "~/.agents/skills",
        installed: false,
      },
    ]);

    skills.save({ id: "code-review", name: "Code Review", description: "Strict checklist", content_md: "Check edge cases." });
    const second = skills.discover([{ label: "~/.agents/skills", dir: extRoot }]);
    expect(second.find((s) => s.id === "code-review")?.installed).toBe(true);
    expect(second.find((s) => s.id === "plain_skill")?.installed).toBe(false);

    // Non-ASCII folder names and duplicate normalized IDs across roots are preserved cleanly
    const extRoot2 = join(root, "ext2");
    mkdirSync(join(extRoot, "中文技能"), { recursive: true });
    writeFileSync(join(extRoot, "中文技能", "SKILL.md"), "用于中文目录测试。", "utf8");
    mkdirSync(join(extRoot2, "code-review"), { recursive: true });
    writeFileSync(join(extRoot2, "code-review", "SKILL.md"), "Second root review checklist.", "utf8");
    const combined = skills.discover([
      { label: "~/.agents/skills", dir: extRoot },
      { label: "~/.codex/skills", dir: extRoot2 },
    ]);
    expect(combined.some((s) => s.name === "中文技能" && s.id.startsWith("skill-"))).toBe(true);
    const secondRootItem = combined.find((s) => s.source === "~/.codex/skills");
    expect(secondRootItem).toBeDefined();
    expect(secondRootItem!.id).toMatch(/^code-review-[a-f0-9]{6}$/);
    expect(secondRootItem!.installed).toBe(false);

    // Removing the first source must NOT flip the second source into installed or steal the first's ID
    const afterFirstRemoved = skills.discover([{ label: "~/.codex/skills", dir: extRoot2 }]);
    expect(afterFirstRemoved).toHaveLength(1);
    expect(afterFirstRemoved[0]!.id).toBe(secondRootItem!.id);
    expect(afterFirstRemoved[0]!.installed).toBe(false);

    // Reverse case: only the second source's skill is installed, then the uninstalled first source is removed
    skills.remove("code-review");
    skills.save({
      id: secondRootItem!.id,
      name: secondRootItem!.name,
      description: secondRootItem!.description,
      content_md: secondRootItem!.content_md,
    });
    const onlySecondAfterInstall = skills.discover([{ label: "~/.codex/skills", dir: extRoot2 }]);
    expect(onlySecondAfterInstall).toHaveLength(1);
    expect(onlySecondAfterInstall[0]!.id).toBe(secondRootItem!.id);
    expect(onlySecondAfterInstall[0]!.installed).toBe(true);

    // Updating the body of that installed second-source skill must still keep its source-tagged ID and installed status
    writeFileSync(join(extRoot2, "code-review", "SKILL.md"), "Updated second root review checklist v2.", "utf8");
    const afterBodyUpdate = skills.discover([{ label: "~/.codex/skills", dir: extRoot2 }]);
    expect(afterBodyUpdate).toHaveLength(1);
    expect(afterBodyUpdate[0]!.id).toBe(secondRootItem!.id);
    expect(afterBodyUpdate[0]!.installed).toBe(true);

    // Single-source skill imported with source metadata also preserves its base ID when updated to v2
    const singleRoot = join(root, "single");
    mkdirSync(join(singleRoot, "lint-rule"), { recursive: true });
    writeFileSync(join(singleRoot, "lint-rule", "SKILL.md"), "Lint v1.", "utf8");
    const singleDisc1 = skills.discover([{ label: "~/.agents/skills", dir: singleRoot }]);
    expect(singleDisc1[0]).toMatchObject({ id: "lint-rule", installed: false });
    skills.save({
      id: singleDisc1[0]!.id,
      name: singleDisc1[0]!.name,
      description: singleDisc1[0]!.description,
      content_md: singleDisc1[0]!.content_md,
      source: singleDisc1[0]!.source,
    });
    writeFileSync(join(singleRoot, "lint-rule", "SKILL.md"), "Lint v2 updated.", "utf8");
    const singleDisc2 = skills.discover([{ label: "~/.agents/skills", dir: singleRoot }]);
    expect(singleDisc2[0]).toMatchObject({ id: "lint-rule", installed: true, content_md: "Lint v2 updated." });

    // Legacy single-source skill saved WITHOUT source metadata: first discover at v1 backfills source,
    // so subsequent v1 -> v2 edit preserves its base ID and enabled state
    mkdirSync(join(singleRoot, "legacy-review"), { recursive: true });
    writeFileSync(join(singleRoot, "legacy-review", "SKILL.md"), "Legacy v1.", "utf8");
    skills.save({ id: "legacy-review", name: "Legacy Review", description: "old", content_md: "Legacy v1." });
    skills.enable({ id: "legacy-review", enabled_global: true });
    const legacyDisc1 = skills.discover([{ label: "~/.agents/skills", dir: singleRoot }]);
    expect(legacyDisc1.find((s) => s.id === "legacy-review")?.installed).toBe(true);
    writeFileSync(join(singleRoot, "legacy-review", "SKILL.md"), "Legacy v2.", "utf8");
    const legacyDisc2 = skills.discover([{ label: "~/.agents/skills", dir: singleRoot }]);
    expect(legacyDisc2.find((s) => s.id === "legacy-review")).toMatchObject({
      id: "legacy-review",
      installed: true,
      content_md: "Legacy v2.",
    });
    expect(skills.list().find((s) => s.id === "legacy-review")?.enabled_global).toBe(true);

    // Legacy 32 KiB skill (at exact size ceiling) backfills source into skills-config.json without exceeding 32 KiB
    const maxBody = "x".repeat(32 * 1024 - 64);
    mkdirSync(join(singleRoot, "max-legacy"), { recursive: true });
    writeFileSync(join(singleRoot, "max-legacy", "SKILL.md"), maxBody, "utf8");
    skills.save({ id: "max-legacy", name: "Max Legacy", description: "d", content_md: maxBody });
    skills.enable({ id: "max-legacy", enabled_global: true });
    const maxDisc1 = skills.discover([{ label: "~/.agents/skills", dir: singleRoot }]);
    expect(maxDisc1.find((s) => s.id === "max-legacy")?.installed).toBe(true);
    writeFileSync(join(singleRoot, "max-legacy", "SKILL.md"), "Short v2.", "utf8");
    const maxDisc2 = skills.discover([{ label: "~/.agents/skills", dir: singleRoot }]);
    expect(maxDisc2.find((s) => s.id === "max-legacy")).toMatchObject({
      id: "max-legacy",
      installed: true,
      content_md: "Short v2.",
    });
    expect(skills.list().find((s) => s.id === "max-legacy")?.enabled_global).toBe(true);

    // U29 P2-1: If skills-config.json write fails during save(), SKILL.md must remain untouched with legacy source intact
    const cfgFailData = join(root, "cfg-fail-data");
    const legacyDir = join(cfgFailData, "skills", "legacy-fm");
    mkdirSync(legacyDir, { recursive: true });
    const legacyMd = "---\nname: Legacy FM\ndescription: d\nsource: ~/.agents/skills\n---\nLegacy body v1.";
    writeFileSync(join(legacyDir, "SKILL.md"), legacyMd, "utf8");
    // Make skills-config.json readable ({}) so activation() succeeds, then read-only so writeAtomic(this.config) fails
    const cfgFailSkills = new Skills(cfgFailData);
    const cfgPath = join(cfgFailData, "skills-config.json");
    writeFileSync(cfgPath, "{}", "utf8");
    chmodSync(cfgPath, 0o444);
    try {
      expect(() =>
        cfgFailSkills.save({
          id: "legacy-fm",
          name: "Legacy FM",
          description: "d",
          content_md: "Updated body v2.",
        }),
      ).toThrow();
      expect(readFileSync(join(legacyDir, "SKILL.md"), "utf8")).toBe(legacyMd);
    } finally {
      chmodSync(cfgPath, 0o666);
    }

    // U30: Exact filesystem rollback of skills-config.json when SKILL.md write fails
    const mdFailData = join(root, "md-fail-data");
    const mdFailDir = join(mdFailData, "skills", "legacy-fm");
    mkdirSync(mdFailDir, { recursive: true });
    const mdFailPath = join(mdFailDir, "SKILL.md");
    writeFileSync(mdFailPath, legacyMd, "utf8");
    const mdFailCfgPath = join(mdFailData, "skills-config.json");
    const mdFailSkills = new Skills(mdFailData);
    chmodSync(mdFailPath, 0o444);
    try {
      // Subcase 1: skills-config.json did not exist beforehand -> must NOT exist after rollback
      expect(() =>
        mdFailSkills.save({ id: "legacy-fm", name: "Legacy FM", description: "d", content_md: "v2" }),
      ).toThrow();
      expect(existsSync(mdFailCfgPath)).toBe(false);

      // Subcase 2: skills-config.json existed with custom formatting -> exact bytes preserved after rollback
      const prettyCfg = '{\n  "other": {\n    "enabled_global": false,\n    "enabled_agents": []\n  }\n}\n';
      writeFileSync(mdFailCfgPath, prettyCfg, "utf8");
      expect(() =>
        mdFailSkills.save({ id: "legacy-fm", name: "Legacy FM", description: "d", content_md: "v2" }),
      ).toThrow();
      expect(readFileSync(mdFailCfgPath, "utf8")).toBe(prettyCfg);
    } finally {
      chmodSync(mdFailPath, 0o666);
    }
  });

  it.each([
    { label: "resumes the matching Gemini worker", session: "conv-1" },
    { label: "U31 starts a new Gemini worker for a blind turn even with a warm worker at the same cwd", session: null },
  ])("$label", async ({ session }) => {
    const dir = mkdtempSync(join(tmpdir(), "myai-warm-"));
    tempDirs.push(dir);
    const script = join(dir, "fake-agy.mjs");
    writeFileSync(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let turn = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  turn++;
  if (turn === 1) {
    process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-1", init: { model: "fake-m" } }) + "\\n");
  }
  const msg = JSON.parse(line).message.content;
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", step_index: turn, text_delta: "pid=" + process.pid + " turn=" + turn + " " + msg } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "pid=" + process.pid + " turn=" + turn } }) + "\\n");
});
`,
      "utf8",
    );

    const driver = new GeminiDriver({ node: script });
    try {
      const collect = async (runId: string, prompt: string, sessionRef: string | null) => {
        const events = [];
        for await (const ev of driver.runTurn({
          runId,
          cwd: dir,
          sessionRef,
          prompt,
          systemPrompt: "",
          accessMode: "read",
          model: null,
          effort: null,
          warmProcess: true,
        })) {
          events.push(ev);
        }
        return events;
      };
      const first = await collect("r1", "hello", null);
      const sessionEv = first.find((e) => e.kind === "session_ref");
      expect(sessionEv && "ref" in sessionEv ? sessionEv.ref : null).toBe("conv-1");
      const firstText = first.find((e) => e.kind === "text_delta");
      const firstPid = firstText && "text" in firstText ? /pid=(\d+)/.exec(firstText.text)?.[1] : null;
      expect(firstPid).toBeTruthy();

      const second = await collect("r2", "again", session);
      if(session)expect(second).toContainEqual({kind:"session_ref",ref:session});
      const secondText = second.find((e) => e.kind === "text_delta");
      const secondPid = secondText && "text" in secondText ? /pid=(\d+)/.exec(secondText.text)?.[1] : null;
      expect(secondPid).toBeTruthy();
      expect(secondPid === firstPid).toBe(session !== null);
      expect(secondText && "text" in secondText ? secondText.text : "").toContain(session ? "turn=2" : "turn=1");
    } finally {
      await driver.dispose();
    }
  }, 30000); // Replacing and disposing a worker can each take the Windows tree-stop timeout.

  it("leaves zero surviving child processes after overlapping concurrent warm GeminiDriver turns and dispose()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-warm-race-"));
    tempDirs.push(dir);
    const script = join(dir, "slow-agy.mjs");
    writeFileSync(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-" + process.pid, init: { model: "fake-m" } }) + "\\n");
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", step_index: 1, text_delta: "pid=" + process.pid } }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "pid=" + process.pid } }) + "\\n");
  }, 80);
});
`,
      "utf8",
    );

    const driver = new GeminiDriver({ node: script });
    const runOne = async (runId: string) => {
      let pid = 0;
      for await (const ev of driver.runTurn({
        runId,
        cwd: dir,
        sessionRef: null,
        prompt: "hi",
        systemPrompt: "",
        accessMode: "read",
        model: null,
        effort: null,
        warmProcess: true,
      })) {
        if (ev.kind === "text_delta") {
          const m = /pid=(\d+)/.exec(ev.text);
          if (m) pid = Number(m[1]);
        }
      }
      return pid;
    };
    const [pid1, pid2] = await Promise.all([runOne("r-race-1"), runOne("r-race-2")]);
    expect(pid1).toBeGreaterThan(0);
    expect(pid2).toBeGreaterThan(0);
    expect(pid1).not.toBe(pid2);

    await driver.dispose();
    // Wait briefly for OS process table teardown, then verify both PIDs are dead
    await new Promise((r) => setTimeout(r, 150));
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(isAlive(pid1)).toBe(false);
    expect(isAlive(pid2)).toBe(false);
  });

  it("allows onboarding Claude via SSH isolation without host directory exposure when claude is absent", async () => {
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    delete config.agents.claude;
    expect(reservedAgent(config, "claude", "claude")).toBe(false);
    expect(reservedAgent(config, "claude", "openai-api")).toBe(true);

    const payload = ApiContracts.createAgent.request.parse({
      agent_id: "claude",
      label: "Claude",
      driver: "claude",
      transport: "ssh",
      sshTarget: "claude-vm",
      remoteCommand: "/usr/local/bin/claude",
      remoteScript: "~/myai-runner.sh",
      remoteScratchDir: "~/myai-scratch",
    });
    const built = customConfig(payload);
    expect(built).toMatchObject({
      driver: "claude",
      enabled: true,
      command: "/usr/local/bin/claude",
      transport: {
        kind: "ssh",
        target: "claude-vm",
        remoteScript: "~/myai-runner.sh",
        remoteScratchDir: "~/myai-scratch",
      },
    });
    expect("pathMap" in built ? built.pathMap : undefined).toBeUndefined();
    expect(
      ApiContracts.createAgent.request.safeParse({
        agent_id: "claude",
        label: "Claude",
        driver: "claude",
        transport: "ssh",
        sshTarget: "claude-vm",
        remoteCommand: "/usr/local/bin/claude",
        remoteScript: "~/myai-runner.sh",
        remoteScratchDir: "/home/dev/has space",
      }).success,
    ).toBe(false);
  });
});
