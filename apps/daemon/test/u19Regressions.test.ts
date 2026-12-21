import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDaemon } from "../src/index.ts";
import { addPresets, loadConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db/store.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { GeminiDriver } from "../src/drivers/gemini.ts";
import { MockDriver } from "../src/drivers/mock.ts";
import { createServer } from "../src/server.ts";
import { Workflows } from "../src/workflows.ts";
import { diagnoseAgent } from "../src/diagnostics.ts";
import { AgentSettings } from "../src/settings.ts";
import type { DriverAdapter } from "../src/drivers/types.ts";

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString("base64");

function makeBaseConfig(dataDir: string): Config {
  return {
    server: { host: "127.0.0.1", port: 0 },
    dataDir,
    scratchDir: join(dataDir, "scratch"),
    agents: {
      deepseek: {
        label: "DeepSeek",
        enabled: true,
        driver: "openai-api",
        transport: { kind: "api", baseUrl: "https://api.deepseek.com" },
        defaultModel: "deepseek-flash",
        apiKeyEnv: "DEEPSEEK_API_KEY",
      },
    },
  };
}

describe("U19 regression suite (startup compatibility, fork scope, explicit targets, Gemini shutdown, diagnostics, workflows)", () => {
  it("starts cleanly with legacy SSH pathMap containing spaces (P1-1)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "myai-u19-legacy-"));
    tempDirs.push(dataDir);
    writeFileSync(
      join(dataDir, "custom-agents.json"),
      JSON.stringify({
        agents: [
          {
            agent_id: "claude",
            label: "Claude",
            driver: "claude",
            transport: "ssh",
            sshTarget: "dev-box",
            remoteCommand: "/opt/bin/claude",
            remoteScript: "~/myai-runner.sh",
            remoteScratchDir: "~/myai-scratch",
            pathMap: [
              { win: "F:\\Team Files", remote: "/srv/Team Files" },
              { win: "F:\\Team's Files", remote: "/srv/Team's Files" },
            ],
          },
        ],
        hiddenAgents: [],
        replacedStatic: [],
      }),
      "utf8",
    );

    const daemon = await startDaemon(makeBaseConfig(dataDir));
    try {
      const res = await fetch(`http://${daemon.address.address}:${daemon.address.port}/api/config/agents`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<{ agent_id: string }>;
      expect(list.some((a) => a.agent_id === "claude")).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  it("registers default claude SSH via HTTP and survives restart without conflict (P1-2)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "myai-u19-restart-"));
    tempDirs.push(dataDir);
    const cfg = makeBaseConfig(dataDir);

    const first = await startDaemon(cfg);
    try {
      const res = await fetch(`http://${first.address.address}:${first.address.port}/api/config/agents`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${first.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          agent_id: "claude",
          label: "Claude",
          driver: "claude",
          transport: "ssh",
          sshTarget: "dev-box",
          remoteCommand: "/usr/local/bin/claude",
          remoteScript: "~/myai-runner.sh",
          remoteScratchDir: "~/myai-scratch",
        }),
      });
      expect(res.status).toBe(200);
    } finally {
      await first.close();
    }

    const second = await startDaemon(cfg);
    try {
      const res = await fetch(`http://${second.address.address}:${second.address.port}/api/config/agents`, {
        headers: { Authorization: `Bearer ${second.token}` },
      });
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<{ agent_id: string }>;
      expect(list.some((a) => a.agent_id === "claude")).toBe(true);

      // P1-1 Crash recovery on startup: simulate mid-delete crash backup + orphaned fork dir, then restart daemon
      const createRes = await fetch(`http://${second.address.address}:${second.address.port}/api/works`, {
        method: "POST",
        headers: { Authorization: `Bearer ${second.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "重启恢复工作", members: ["deepseek"] }),
      });
      const createdWork = (await createRes.json()) as { id: string };
      const up = (await (await fetch(`http://${second.address.address}:${second.address.port}/api/works/${createdWork.id}/attachments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${second.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "recover.png", mime: "image/png", data_base64: SAMPLE_PNG }),
      })).json()) as { id: string };
      // P1-1 & P1-2 Crash recovery on startup:
      //  - complete backup (.backup-ready) atomically overwrites partial 4-byte corrupted restore target
      //  - incomplete backup (no .backup-ready, 4 bytes) is discarded WITHOUT overwriting intact 16-byte original
      //  - .fork-pending orphaned fork dir owned by itself is purged
      //  - manual-archive/notes.txt EVEN WITH a copied foreign .fork-pending marker is preserved
      //  - case-changed live work dir on Windows is preserved
      const pngBytes = Buffer.from(SAMPLE_PNG, "base64");
      const pngSha = createHash("sha256").update(pngBytes).digest("hex");
      const origFile = join(dataDir, "works", createdWork.id, "attachments", up.id);
      const crashBackup = join(dataDir, "works", `.del-backup-${createdWork.id}-11111111-1111-1111-1111-111111111111`);
      mkdirSync(crashBackup, { recursive: true });
      writeFileSync(join(crashBackup, up.id), pngBytes);
      writeFileSync(
        join(crashBackup, ".backup-ready"),
        JSON.stringify({ workId: createdWork.id, files: [{ name: up.id, size: pngBytes.length, sha256: pngSha }] }),
        "utf8",
      );
      // Simulate interrupted restore leaving only 4 corrupt bytes on disk
      writeFileSync(origFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Also create a second work whose backup creation was interrupted at 4 bytes (NO .backup-ready) while original is intact
      const intactWork = (await (await fetch(`http://${second.address.address}:${second.address.port}/api/works`, {
        method: "POST",
        headers: { Authorization: `Bearer ${second.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "未完成备份保护", members: ["deepseek"] }),
      })).json()) as { id: string };
      const intactUp = (await (await fetch(`http://${second.address.address}:${second.address.port}/api/works/${intactWork.id}/attachments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${second.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "intact.png", mime: "image/png", data_base64: SAMPLE_PNG }),
      })).json()) as { id: string };
      const incompleteBackup = join(dataDir, "works", `.del-backup-${intactWork.id}-22222222-2222-2222-2222-222222222222`);
      mkdirSync(incompleteBackup, { recursive: true });
      writeFileSync(join(incompleteBackup, intactUp.id), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const orphanForkDir = join(dataDir, "works", "orphan-fork-work-id");
      mkdirSync(join(orphanForkDir, "attachments"), { recursive: true });
      writeFileSync(join(orphanForkDir, ".fork-pending"), "orphan-fork-work-id", "utf8");
      writeFileSync(join(orphanForkDir, "attachments", up.id), pngBytes);

      const manualArchiveDir = join(dataDir, "works", "manual-archive");
      mkdirSync(manualArchiveDir, { recursive: true });
      writeFileSync(join(manualArchiveDir, "notes.txt"), "keep-me", "utf8");
      // Foreign .fork-pending marker copied from another work must NOT cause manual-archive to be deleted!
      writeFileSync(join(manualArchiveDir, ".fork-pending"), createdWork.id, "utf8");

      if (process.platform === "win32") {
        const workDirPath = join(dataDir, "works", createdWork.id);
        const tmpUpper = join(dataDir, "works", createdWork.id + "-tmpcase");
        renameSync(workDirPath, tmpUpper);
        renameSync(tmpUpper, join(dataDir, "works", createdWork.id.toUpperCase()));
      }
      await second.close();

      const third = await startDaemon(cfg);
      try {
        const getAtt = await fetch(`http://${third.address.address}:${third.address.port}/api/works/${createdWork.id}/attachments/${up.id}`, {
          headers: { Authorization: `Bearer ${third.token}` },
        });
        expect(getAtt.status).toBe(200);
        const body = (await getAtt.json()) as { data_url: string };
        expect(body.data_url).toBe(`data:image/png;base64,${SAMPLE_PNG}`);

        // Incomplete backup must NOT overwrite the intact 16-byte original!
        const getIntact = await fetch(`http://${third.address.address}:${third.address.port}/api/works/${intactWork.id}/attachments/${intactUp.id}`, {
          headers: { Authorization: `Bearer ${third.token}` },
        });
        expect(getIntact.status).toBe(200);
        expect(((await getIntact.json()) as { data_url: string }).data_url).toBe(`data:image/png;base64,${SAMPLE_PNG}`);

        expect(existsSync(crashBackup)).toBe(false);
        expect(existsSync(incompleteBackup)).toBe(false);
        expect(existsSync(orphanForkDir)).toBe(false);
        expect(existsSync(join(manualArchiveDir, "notes.txt"))).toBe(true);
      } finally {
        await third.close();
      }
      return;
    } finally {
      await second.close();
    }
  });

  it("copies only cutoff-referenced attachments on fork, rolls back missing attachment forks, and honors explicit main targets (P1-3 & P1-6)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "myai-u19-fork-"));
    tempDirs.push(dataDir);
    const cfg: Config = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir,
      scratchDir: join(dataDir, "scratch"),
      agents: {
        codex: { label: "Codex", enabled: true, driver: "codex", transport: { kind: "local" }, command: "C:\\codex.exe" },
        claude: { label: "Claude", enabled: true, driver: "claude", transport: { kind: "local" }, command: "C:\\claude.exe" },
      },
    };
    const codex = new MockDriver();
    const claude = new MockDriver();
    const store = new Store(join(dataDir, "myai.sqlite"), ["codex", "claude"]);
    const runner = new Runner(store, {
      codex: { adapter: codex, label: "Codex", scratchDir: join(dataDir, "scratch") },
      claude: { adapter: claude, label: "Claude", scratchDir: join(dataDir, "scratch") },
    });
    const service = createServer({ config: cfg, store, runner, drivers: { codex, claude } });
    const addr = await service.listen(true);
    const base = `http://${addr.address}:${addr.port}`;
    const headers = { Authorization: `Bearer ${service.token}`, "Content-Type": "application/json" };

    try {
      const workRes = await fetch(`${base}/api/works`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "分叉测试", members: ["codex", "claude"] }),
      });
      const work = (await workRes.json()) as { id: string };

      // Upload image 1 (referenced in msg 1) and image 2 (uploaded later, unreferenced in msg 1)
      const up1 = (await (await fetch(`${base}/api/works/${work.id}/attachments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "keep.png", mime: "image/png", data_base64: SAMPLE_PNG }),
      })).json()) as { id: string };

      const m1 = (await (await fetch(`${base}/api/works/${work.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "main",
          content_md: `前缀纯文本\n![keep.png](myai-attachment://${up1.id})`,
          targets: ["codex"],
        }),
      })).json()) as { messages: Array<{ id: number }>; runs: Array<{ agent_id: string }> };

      // Upload extra unreferenced image after cutoff
      const up2 = (await (await fetch(`${base}/api/works/${work.id}/attachments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "extra.png", mime: "image/png", data_base64: SAMPLE_PNG }),
      })).json()) as { id: string };

      // Also test P1-6: explicit targets=["codex"] with "@claude" in topic must NOT dispatch claude!
      const targeted = (await (await fetch(`${base}/api/works/${work.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "main",
          content_md: "@codex [流水线 · 阶段 1/2] 整理 @claude 的反馈",
          targets: ["codex"],
        }),
      })).json()) as { runs: Array<{ agent_id: string }> };
      expect(targeted.runs.map((r) => r.agent_id)).toEqual(["codex"]);

      // Fork at msg 1 -> must copy ONLY up1.id, NEVER up2.id
      const forkRes = await fetch(`${base}/api/works/${work.id}/fork`, {
        method: "POST",
        headers,
        body: JSON.stringify({ room: "main", upto_msg_id: m1.messages[0]!.id }),
      });
      expect(forkRes.status).toBe(200);
      const forked = (await forkRes.json()) as { id: string };
      const forkedAttDir = join(dataDir, "works", forked.id, "attachments");
      expect(readdirSync(forkedAttDir)).toEqual([up1.id]);

      // Delete source up1 on disk -> forking msg 1 must fail AND not leave a broken work behind
      rmSync(join(dataDir, "works", work.id, "attachments", up1.id));
      const worksBefore = store.listWorks().length;
      const brokenForkRes = await fetch(`${base}/api/works/${work.id}/fork`, {
        method: "POST",
        headers,
        body: JSON.stringify({ room: "main", upto_msg_id: m1.messages[0]!.id }),
      });
      expect(brokenForkRes.status).toBeGreaterThanOrEqual(400);
      expect(store.listWorks().length).toBe(worksBefore);
      expect(existsSync(join(dataDir, "works", forked.id, "attachments", up2.id))).toBe(false);

      // P2-1: if attachment directory deletion fails (e.g. symlink/invalid parent or locked entry), DELETE /api/works/:id rolls back DB delete
      const badWorkRes = await fetch(`${base}/api/works`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "删除回滚测试", members: ["codex", "claude"] }),
      });
      const badWork = (await badWorkRes.json()) as { id: string };
      mkdirSync(join(dataDir, "works", badWork.id), { recursive: true });
      // Replace attachments dir with a file so resolveSafeAttachmentDir throws during deleteWorkAttachments
      writeFileSync(join(dataDir, "works", badWork.id, "attachments"), "not-a-dir", "utf8");
      const delRes = await fetch(`${base}/api/works/${badWork.id}`, { method: "DELETE", headers });
      expect(delRes.status).toBeGreaterThanOrEqual(400);
      expect(store.getWork(badWork.id)).toBeDefined();
      rmSync(join(dataDir, "works", badWork.id, "attachments"), { force: true });
      const delOkRes = await fetch(`${base}/api/works/${badWork.id}`, { method: "DELETE", headers });
      expect(delOkRes.status).toBe(200);
      expect(store.getWork(badWork.id)).toBeUndefined();

      // P1-1 Fault Injection A: outer SQLite COMMIT failure during forkWork cleans up forked attachment dir
      const commitWork = (await (await fetch(`${base}/api/works`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "事务故障注入", members: ["codex", "claude"] }),
      })).json()) as { id: string };
      const cAtt1 = (await (await fetch(`${base}/api/works/${commitWork.id}/attachments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "c1.png", mime: "image/png", data_base64: SAMPLE_PNG }),
      })).json()) as { id: string };
      const cAtt2 = (await (await fetch(`${base}/api/works/${commitWork.id}/attachments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "c2.png", mime: "image/png", data_base64: SAMPLE_PNG }),
      })).json()) as { id: string };
      const cMsg = (await (await fetch(`${base}/api/works/${commitWork.id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "main",
          content_md: `两张图\n![c1](myai-attachment://${cAtt1.id})\n![c2](myai-attachment://${cAtt2.id})`,
          targets: ["codex"],
        }),
      })).json()) as { messages: Array<{ id: number }> };

      const rawDb = (store as unknown as { db: { exec: (sql: string) => void } }).db;
      const origExec = rawDb.exec.bind(rawDb);
      const worksDirsBeforeFork = new Set(readdirSync(join(dataDir, "works")));
      let failNextCommit = true;
      vi.spyOn(rawDb, "exec").mockImplementation((sql: string) => {
        if (failNextCommit && sql === "COMMIT") {
          failNextCommit = false;
          throw new Error("simulated SQLite COMMIT failure");
        }
        return origExec(sql);
      });
      const worksCountBeforeCommitFail = store.listWorks().length;
      const failedCommitFork = await fetch(`${base}/api/works/${commitWork.id}/fork`, {
        method: "POST",
        headers,
        body: JSON.stringify({ room: "main", upto_msg_id: cMsg.messages[0]!.id }),
      });
      expect(failedCommitFork.status).toBeGreaterThanOrEqual(400);
      expect(store.listWorks().length).toBe(worksCountBeforeCommitFail);
      expect(new Set(readdirSync(join(dataDir, "works")))).toEqual(worksDirsBeforeFork);

      // P1-1 Fault Injection B: outer SQLite COMMIT failure during deleteWork restores both attachments
      failNextCommit = true;
      const failedCommitDel = await fetch(`${base}/api/works/${commitWork.id}`, { method: "DELETE", headers });
      expect(failedCommitDel.status).toBeGreaterThanOrEqual(400);
      expect(store.getWork(commitWork.id)).toBeDefined();
      expect((await fetch(`${base}/api/works/${commitWork.id}/attachments/${cAtt1.id}`, { headers })).status).toBe(200);
      expect((await fetch(`${base}/api/works/${commitWork.id}/attachments/${cAtt2.id}`, { headers })).status).toBe(200);
      vi.mocked(rawDb.exec).mockRestore();

      // P1-1 Fault Injection C (Windows read-only second file): partial delete failure restores the first file too
      const sortedIds = [cAtt1.id, cAtt2.id].sort();
      const secondFilePath = join(dataDir, "works", commitWork.id, "attachments", sortedIds[1]!);
      chmodSync(secondFilePath, 0o444);
      try {
        const partialDel = await fetch(`${base}/api/works/${commitWork.id}`, { method: "DELETE", headers });
        if (partialDel.status >= 400) {
          expect(store.getWork(commitWork.id)).toBeDefined();
          expect((await fetch(`${base}/api/works/${commitWork.id}/attachments/${sortedIds[0]!}`, { headers })).status).toBe(200);
          expect((await fetch(`${base}/api/works/${commitWork.id}/attachments/${sortedIds[1]!}`, { headers })).status).toBe(200);
        }
      } finally {
        if (existsSync(secondFilePath)) chmodSync(secondFilePath, 0o666);
      }
    } finally {
      await service.close();
      store.close();
    }
  });

  it("disposes warm Gemini child after provider removal + shutdown, and never reuses workers without session_ref (P1-7)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-u19-gemini-"));
    tempDirs.push(dir);
    const scriptWithInit = join(dir, "agy-init.mjs");
    writeFileSync(
      scriptWithInit,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-" + process.pid }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", step_index: 1, text_delta: "pid=" + process.pid } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "pid=" + process.pid } }) + "\\n");
});
`,
      "utf8",
    );
    const scriptNoInit = join(dir, "agy-no-init.mjs");
    writeFileSync(
      scriptNoInit,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", step_index: 1, text_delta: "pid=" + process.pid } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "pid=" + process.pid } }) + "\\n");
});
`,
      "utf8",
    );

    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    // Part A: remove provider while idle warm worker is alive, then call runner.shutdown()
    const store = new Store(join(dir, "db.sqlite"), ["gemini"]);
    const gemini = new GeminiDriver({ node: scriptWithInit });
    const runner = new Runner(
      store,
      { gemini: { adapter: gemini, label: "Gemini", scratchDir: join(dir, "scratch") } },
      () => ({ maxRelayHops: 2, chatMaxResponders: 1, warmCliProcesses: true }),
    );
    try {
      const work = store.createWork({ title: "warm", members: ["gemini"] });
      const msg = store.addMessage({ work_id: work.id, room: "gemini", sender_kind: "human", sender_id: "human", content_md: "hi" });
      const res = await runner.dispatch({ work_id: work.id, room: "gemini", agent_id: "gemini", trigger_msg_id: msg.id }).done;
      const pid = Number(/pid=(\d+)/.exec(res.message?.content_md ?? "")?.[1] ?? 0);
      expect(pid).toBeGreaterThan(0);

      // Remove provider from runner and shut down -> warm process MUST be terminated
      runner.setProvider("gemini");
      await runner.shutdown();
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 3000 });
    } finally {
      await runner.shutdown();
      store.close();
    }

    // Part B: missing init conversation_id (both SUCCESS and FAILED with session error) must reject unconfirmed replies, NEVER replay write turns, clear old sessionRef, and reap child PIDs
    const toggleFlag = join(dir, "omit-init.flag");
    const pidLog = join(dir, "pids.log");
    const scriptToggleInit = join(dir, "agy-toggle-init.mjs");
    writeFileSync(
      scriptToggleInit,
      `
import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const mode = fs.existsSync(${JSON.stringify(toggleFlag)}) ? fs.readFileSync(${JSON.stringify(toggleFlag)}, "utf8").trim() : "ok";
  if (mode === "ok") {
    process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-known-1" }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", step_index: 1, text_delta: "CONFIRMED_REPLY" } }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "CONFIRMED_REPLY" } }) + "\\n");
  } else if (mode === "failed-session") {
    process.stdout.write(JSON.stringify({ event: "result", result: { status: "FAILED", error: "could not finalize: session metadata missing" } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", step_index: 1, text_delta: "UNCONFIRMED_REPLY" } }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "UNCONFIRMED_REPLY" } }) + "\\n");
  }
});
`,
      "utf8",
    );

    const store2 = new Store(join(dir, "db2.sqlite"), ["gemini"]);
    const toggleDriver = new GeminiDriver({ node: scriptToggleInit });
    const runner2 = new Runner(
      store2,
      { gemini: { adapter: toggleDriver, label: "Gemini", scratchDir: join(dir, "scratch2") } },
      () => ({ maxRelayHops: 2, chatMaxResponders: 1, warmCliProcesses: false }),
    );
    try {
      const work2 = store2.createWork({ title: "resume-guard", members: ["gemini"] });
      const m1 = store2.addMessage({ work_id: work2.id, room: "gemini", sender_kind: "human", sender_id: "human", content_md: "turn 1" });
      const r1 = await runner2.dispatch({ work_id: work2.id, room: "gemini", agent_id: "gemini", trigger_msg_id: m1.id }).done;
      expect(r1.run.status).toBe("completed");
      expect(store2.getSession(r1.run)?.provider_session_ref).toBe("conv-known-1");

      // Test 1: omit init + FAILED("session metadata missing") in WRITE mode -> MUST NOT replay!
      writeFileSync(toggleFlag, "failed-session", "utf8");
      const m2 = store2.addMessage({ work_id: work2.id, room: "gemini", sender_kind: "human", sender_id: "human", content_md: "turn 2 write" });
      const r2 = await runner2.dispatch({ work_id: work2.id, room: "gemini", agent_id: "gemini", access_mode: "write", trigger_msg_id: m2.id }).done;
      expect(r2.run.status).toBe("failed");
      expect(store2.getSession(r2.run)?.provider_session_ref).toBeNull();

      // Test 2: re-establish session, then omit init + SUCCESS in WRITE mode -> MUST NOT replay!
      rmSync(toggleFlag, { force: true });
      const m3 = store2.addMessage({ work_id: work2.id, room: "gemini", sender_kind: "human", sender_id: "human", content_md: "turn 3" });
      const r3 = await runner2.dispatch({ work_id: work2.id, room: "gemini", agent_id: "gemini", trigger_msg_id: m3.id }).done;
      expect(r3.run.status).toBe("completed");
      writeFileSync(toggleFlag, "success-no-init", "utf8");
      const m4 = store2.addMessage({ work_id: work2.id, room: "gemini", sender_kind: "human", sender_id: "human", content_md: "turn 4 write" });
      const r4 = await runner2.dispatch({ work_id: work2.id, room: "gemini", agent_id: "gemini", access_mode: "write", trigger_msg_id: m4.id }).done;
      expect(r4.run.status).toBe("failed");
      expect(store2.getSession(r4.run)?.provider_session_ref).toBeNull();
      expect(store2.listMessages(work2.id, "gemini").some((m) => m.content_md.includes("UNCONFIRMED_REPLY"))).toBe(false);

      await runner2.shutdown();
      const spawnedPids = (existsSync(pidLog) ? String(await import("node:fs").then(f => f.readFileSync(pidLog, "utf8"))) : "")
        .trim()
        .split(/\r?\n/)
        .map(Number)
        .filter((n) => n > 0);
      // Exactly 4 invocations (m1, m2, m3, m4) — ZERO write replays!
      expect(spawnedPids).toHaveLength(4);
      // Windows may take longer to finish process-tree cleanup under parallel test load.
      await vi.waitFor(() => expect(spawnedPids.filter(isAlive)).toEqual([]), { timeout: 3000 });
    } finally {
      await runner2.shutdown();
      store2.close();
    }
  }, 20_000);

  it("warns when /models returns non-empty data with no valid IDs and allocates unique IDs on create_only workflow collisions (P2-3 & P2-5)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-u19-p2-"));
    tempDirs.push(dir);

    // P2-5: server-side create_only collision protection
    const wfStore = new Workflows(dir);
    const first = wfStore.save({
      id: "team-run",
      name: "Team Run",
      description: "",
      steps: [{ title: "s1", agent_id: "codex", prompt_template: "{topic}", access_mode: "read" }],
      create_only: true,
    });
    const second = wfStore.save({
      id: "team-run",
      name: "Team-Run",
      description: "",
      steps: [{ title: "s1", agent_id: "claude", prompt_template: "{topic}", access_mode: "read" }],
      create_only: true,
    });
    expect(first.id).toBe("team-run");
    expect(second.id).toBe("team-run-2");
    expect(wfStore.list().filter((w) => w.id === "team-run" || w.id === "team-run-2")).toHaveLength(2);

    // P2-3: /models with malformed entries (non-empty data, 0 valid string ids)
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    config.dataDir = dir;
    addPresets(config);
    const settings = new AgentSettings(config);
    settings.setSecret("deepseek", "sk-valid-key-123456");
    settings.update({ agent_id: "deepseek", enabled: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/models")) return Response.json({ data: [{ invalid: 123 }, { id: "   " }] });
        return new Response("not found", { status: 404 });
      }),
    );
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
    const report = await diagnoseAgent("deepseek", config, config.agents.deepseek, stubDriver, settings);
    expect(report.checks.find((c) => c.id === "connectivity")?.status).toBe("warn");
  });
});
