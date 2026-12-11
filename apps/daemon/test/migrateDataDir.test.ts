import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Store } from "../src/db/store.ts";
import { migrateDataDirectory, MigrationWriteGate } from "../src/migrate-data-dir.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

it("protects non-empty targets, cleans up on copy failure for clean retry, and preserves chats & attachments", async () => {
  const base = await mkdtemp(join(tmpdir(), "myai-migrate-test-"));
  tempDirs.push(base);
  const srcDir = join(base, "old-data");
  const cfgFile = join(base, "config.json");
  await mkdir(join(srcDir, "works", "w1", "attachments"), { recursive: true });
  await writeFile(join(srcDir, "works", "w1", "attachments", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  await writeFile(cfgFile, JSON.stringify({ server: { host: "127.0.0.1", port: 8300 }, dataDir: srcDir, agents: {} }, null, 2));

  const store = new Store(join(srcDir, "myai.sqlite"), ["claude", "codex"]);
  try {
    store.createWork({ id: "w1", title: "迁移测试工作", members: ["claude", "codex"] });
    store.addMessage({
      work_id: "w1",
      room: "main",
      sender_id: "human",
      sender_kind: "human",
      content_md: "迁移前的重要聊天记录",
    });

    // 1. Non-empty target (even without myai.sqlite) MUST be rejected without overwriting existing files
    const occupied = join(base, "occupied");
    await mkdir(occupied, { recursive: true });
    await writeFile(join(occupied, "existing.txt"), "keep-me", "utf8");
    await expect(
      migrateDataDirectory({
        sourceDir: srcDir,
        targetDir: occupied,
        configFile: cfgFile,
        checkpoint: () => store.checkpoint(),
      }),
    ).rejects.toThrow(/非空/);
    expect(await readFile(join(occupied, "existing.txt"), "utf8")).toBe("keep-me");

    // 2. Simulated copy failure cleans up staging & newly created target so retry succeeds cleanly
    const target = join(base, "new-data");
    await expect(
      migrateDataDirectory({
        sourceDir: srcDir,
        targetDir: target,
        configFile: cfgFile,
        checkpoint: () => store.checkpoint(),
        copyFn: (async () => {
          throw new Error("simulated disk full");
        }) as unknown as typeof import("node:fs/promises").cp,
      }),
    ).rejects.toThrow(/simulated disk full/);
    expect(existsSync(target)).toBe(false);
    const leftoverStaging = (await readdir(base)).filter((n) => n.startsWith(".myai-migrate-"));
    expect(leftoverStaging).toEqual([]);

    // 3. Retry succeeds: config.json updated, old dir preserved, new DB & attachments intact
    const res = await migrateDataDirectory({
      sourceDir: srcDir,
      targetDir: target,
      configFile: cfgFile,
      checkpoint: () => store.checkpoint(),
    });
    expect(existsSync(join(srcDir, "myai.sqlite"))).toBe(true);
    const updatedCfg = JSON.parse(await readFile(cfgFile, "utf8")) as { dataDir: string };
    expect(updatedCfg.dataDir).toBe(res.new_dir);

    const migratedStore = new Store(join(res.new_dir, "myai.sqlite"), ["claude", "codex"]);
    try {
      const msgs = migratedStore.listMessages("w1", "main");
      expect(msgs.some((m) => m.content_md === "迁移前的重要聊天记录")).toBe(true);
    } finally {
      migratedStore.close();
    }
    const attBytes = await readFile(join(res.new_dir, "works", "w1", "attachments", "shot.png"));
    expect(Array.from(attBytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  } finally {
    store.close();
  }
});

it("rolls back only unchanged migrated files when config write fails and preserves root additions, nested works additions, and user-modified files", async () => {
  const base = await mkdtemp(join(tmpdir(), "myai-migrate-rollback-"));
  tempDirs.push(base);
  const srcDir = join(base, "old-data");
  const target = join(base, "new-data");
  const cfgFile = join(base, "config.json");
  await mkdir(join(srcDir, "works", "w1"), { recursive: true });
  await writeFile(join(srcDir, "works", "w1", "note.txt"), "hello", "utf8");
  await writeFile(join(srcDir, "works", "w1", "editable.txt"), "original-content", "utf8");
  const originalCfg = JSON.stringify({ server: { host: "127.0.0.1", port: 8300 }, dataDir: srcDir, agents: {} }, null, 2);
  await writeFile(cfgFile, originalCfg, "utf8");

  const store = new Store(join(srcDir, "myai.sqlite"), ["claude"]);
  try {
    store.createWork({ id: "w1", title: "回滚测试", members: ["claude"] });
    await expect(
      migrateDataDirectory({
        sourceDir: srcDir,
        targetDir: target,
        configFile: cfgFile,
        checkpoint: () => store.checkpoint(),
        writeConfigFn: async () => {
          // Files have already been moved into target; simulate concurrent user activity before config write fails:
          // 1) new file in target root, 2) new file inside works/, 3) user edits a migrated file in place
          expect(existsSync(join(target, "myai.sqlite"))).toBe(true);
          await writeFile(join(target, "user-added.txt"), "do-not-delete", "utf8");
          await writeFile(join(target, "works", "w1", "user-in-works.txt"), "keep-nested-user-file", "utf8");
          await writeFile(join(target, "works", "w1", "editable.txt"), "user-modified-content", "utf8");
          throw new Error("simulated config write failure");
        },
      }),
    ).rejects.toThrow(/simulated config write failure/);

    // Unchanged migrated files MUST be surgically removed
    expect(existsSync(join(target, "myai.sqlite"))).toBe(false);
    expect(existsSync(join(target, "works", "w1", "note.txt"))).toBe(false);
    // Root-level user addition MUST remain intact
    expect(await readFile(join(target, "user-added.txt"), "utf8")).toBe("do-not-delete");
    // Nested addition inside works/ MUST remain intact (works/ not recursively deleted)
    expect(await readFile(join(target, "works", "w1", "user-in-works.txt"), "utf8")).toBe("keep-nested-user-file");
    // Migrated file modified by user after move MUST remain intact with user's edits
    expect(await readFile(join(target, "works", "w1", "editable.txt"), "utf8")).toBe("user-modified-content");
    // Original config.json and source directory remain untouched
    expect(await readFile(cfgFile, "utf8")).toBe(originalCfg);
    expect(await readFile(join(srcDir, "works", "w1", "editable.txt"), "utf8")).toBe("original-content");
  } finally {
    store.close();
  }
});

it("drains already-accepted in-flight mutations before checkpointing and blocks new writes once migration begins", async () => {
  const base = await mkdtemp(join(tmpdir(), "myai-migrate-inflight-"));
  tempDirs.push(base);
  const srcDir = join(base, "old-data");
  const target = join(base, "new-data");
  const cfgFile = join(base, "config.json");
  await mkdir(srcDir, { recursive: true });
  await writeFile(cfgFile, JSON.stringify({ server: { host: "127.0.0.1", port: 8300 }, dataDir: srcDir, agents: {} }, null, 2));

  const store = new Store(join(srcDir, "myai.sqlite"), ["claude"]);
  const gate = new MigrationWriteGate();
  try {
    store.createWork({ id: "w1", title: "在途写入测试", members: ["claude"] });

    // 1. Accept a mutation BEFORE migration starts (simulating async body read)
    const releaseInFlight = gate.enterMutation();
    let migrationStartedCheckpoint = false;

    // 2. Start migration -> must block new mutations immediately, and wait for in-flight mutation before checkpoint
    const migrationPromise = (async () => {
      await gate.beginMigration();
      try {
        const res = await migrateDataDirectory({
          sourceDir: srcDir,
          targetDir: target,
          configFile: cfgFile,
          checkpoint: () => {
            migrationStartedCheckpoint = true;
            store.checkpoint();
          },
        });
        gate.markMigrated();
        return res;
      } catch (err) {
        gate.abortMigration();
        throw err;
      }
    })();

    // Give microtasks a chance to settle: checkpoint MUST NOT have run yet!
    await Promise.resolve();
    await Promise.resolve();
    expect(migrationStartedCheckpoint).toBe(false);
    expect(() => gate.enterMutation()).toThrow(/暂停写入/);

    // 3. Complete the already-accepted in-flight mutation -> writes message to DB, then releases gate
    store.addMessage({
      work_id: "w1",
      room: "main",
      sender_id: "human",
      sender_kind: "human",
      content_md: "在途写入的最后一条消息",
    });
    releaseInFlight();

    const res = await migrationPromise;
    expect(migrationStartedCheckpoint).toBe(true);
    // After migration completes, new writes remain blocked until restart
    expect(() => gate.enterMutation()).toThrow(/暂停写入/);

    // Verify the migrated DB contains the in-flight message
    const migratedStore = new Store(join(res.new_dir, "myai.sqlite"), ["claude"]);
    try {
      const msgs = migratedStore.listMessages("w1", "main");
      expect(msgs.some((m) => m.content_md === "在途写入的最后一条消息")).toBe(true);
    } finally {
      migratedStore.close();
    }
  } finally {
    store.close();
  }
});

it("preserves user work files named *.tmp or myai.sqlite-wal while skipping only root-level MyAI lock/WAL/temp files", async () => {
  const base = await mkdtemp(join(tmpdir(), "myai-migrate-workfiles-"));
  tempDirs.push(base);
  const srcDir = join(base, "old-data");
  const target = join(base, "new-data");
  const cfgFile = join(base, "config.json");
  const roomDir = join(srcDir, "works", "w1", "room-main");
  await mkdir(roomDir, { recursive: true });
  await writeFile(join(roomDir, "notes.txt"), "room notes content", "utf8");
  await writeFile(join(roomDir, "draft.tmp"), "unsaved draft bytes", "utf8");
  await writeFile(join(roomDir, "myai.sqlite-wal"), "user file with sqlite-wal name", "utf8");
  // Root-level user files/dirs that resemble temp or migrate prefixes MUST still be preserved
  await writeFile(join(srcDir, "control.txt"), "root control", "utf8");
  await writeFile(join(srcDir, "settings.json.a.tmp"), "user root tmp", "utf8");
  await mkdir(join(srcDir, ".myai-migrate-notes"), { recursive: true });
  await writeFile(join(srcDir, ".myai-migrate-notes", "memo.txt"), "user migrate notes", "utf8");
  // Root-level MyAI-owned lock / WAL / full-UUID temp files should still be skipped
  await writeFile(join(srcDir, "daemon-lock.sqlite"), "lock-placeholder", "utf8");
  await writeFile(join(srcDir, "settings.json.12345678-abcd-ef01-2345-6789abcdef01.tmp"), "tmp-settings", "utf8");
  await writeFile(cfgFile, JSON.stringify({ server: { host: "127.0.0.1", port: 8300 }, dataDir: srcDir, agents: {} }, null, 2));

  const store = new Store(join(srcDir, "myai.sqlite"), ["claude"]);
  try {
    store.createWork({ id: "w1", title: "工作文件完整迁移测试", members: ["claude"] });
    const res = await migrateDataDirectory({
      sourceDir: srcDir,
      targetDir: target,
      configFile: cfgFile,
      checkpoint: () => store.checkpoint(),
    });

    const migratedRoomDir = join(res.new_dir, "works", "w1", "room-main");
    expect(await readFile(join(migratedRoomDir, "notes.txt"), "utf8")).toBe("room notes content");
    expect(await readFile(join(migratedRoomDir, "draft.tmp"), "utf8")).toBe("unsaved draft bytes");
    expect(await readFile(join(migratedRoomDir, "myai.sqlite-wal"), "utf8")).toBe("user file with sqlite-wal name");
    expect(await readFile(join(res.new_dir, "control.txt"), "utf8")).toBe("root control");
    expect(await readFile(join(res.new_dir, "settings.json.a.tmp"), "utf8")).toBe("user root tmp");
    expect(await readFile(join(res.new_dir, ".myai-migrate-notes", "memo.txt"), "utf8")).toBe("user migrate notes");
    expect(existsSync(join(res.new_dir, "daemon-lock.sqlite"))).toBe(false);
    expect(existsSync(join(res.new_dir, "settings.json.12345678-abcd-ef01-2345-6789abcdef01.tmp"))).toBe(false);
  } finally {
    store.close();
  }
});
