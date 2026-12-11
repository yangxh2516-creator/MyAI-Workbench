import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SKIP_ROOT_MIGRATE_NAMES = new Set([
  "daemon-lock.sqlite",
  "daemon-lock.sqlite-wal",
  "daemon-lock.sqlite-shm",
  "myai.sqlite-wal",
  "myai.sqlite-shm",
]);

const SKIP_ROOT_TMP_RE =
  /^(?:settings\.json|config\.json)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;

function shouldSkipSourcePath(srcReal: string, fullPath: string): boolean {
  const rel = relative(srcReal, fullPath);
  if (!rel || rel.includes(sep) || rel.includes("/")) return false;
  return SKIP_ROOT_MIGRATE_NAMES.has(rel) || SKIP_ROOT_TMP_RE.test(rel);
}

function isSameOrInside(rel: string): boolean {
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

async function countFilesRecursive(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += await countFilesRecursive(full);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

export class MigrationWriteGate {
  private state: "idle" | "migrating" | "migrated" = "idle";
  private inFlight = 0;
  private drainWaiters: Array<() => void> = [];

  get currentState() {
    return this.state;
  }

  enterMutation(): () => void {
    if (this.state !== "idle") {
      throw Object.assign(new Error("数据目录正在迁移或等待重启，已暂停写入，请重启完成后再操作"), { status: 409 });
    }
    this.inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight -= 1;
      if (this.inFlight === 0) {
        while (this.drainWaiters.length > 0) {
          this.drainWaiters.shift()!();
        }
      }
    };
  }

  async beginMigration(): Promise<void> {
    if (this.state !== "idle") {
      throw Object.assign(new Error("数据目录正在迁移或已迁移待重启，请勿重复操作"), { status: 409 });
    }
    this.state = "migrating";
    if (this.inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }
  }

  markMigrated(): void {
    this.state = "migrated";
  }

  abortMigration(): void {
    if (this.state === "migrating") {
      this.state = "idle";
    }
  }
}

export interface MigrateDataDirOptions {
  sourceDir: string;
  targetDir: string;
  configFile: string;
  checkpoint: () => void;
  copyFn?: typeof cp;
  writeConfigFn?: (configFile: string, content: string) => Promise<void>;
}

export interface MigrateDataDirResult {
  old_dir: string;
  new_dir: string;
}

async function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolveHash(hash.digest("hex")));
    stream.on("error", rejectHash);
  });
}

interface MigratedEntryManifest {
  files: Array<{ rel: string; size: number; sha256: string }>;
  symlinks: Array<{ rel: string; target: string }>;
  dirs: string[];
}

async function snapshotEntryManifest(rootDir: string, relPath: string): Promise<MigratedEntryManifest> {
  const manifest: MigratedEntryManifest = { files: [], symlinks: [], dirs: [] };
  const fullPath = join(rootDir, relPath);
  const st = await lstat(fullPath);
  if (st.isSymbolicLink()) {
    manifest.symlinks.push({ rel: relPath, target: await readlink(fullPath) });
    return manifest;
  }
  if (st.isFile()) {
    manifest.files.push({ rel: relPath, size: st.size, sha256: await hashFileSha256(fullPath) });
    return manifest;
  }
  if (st.isDirectory()) {
    manifest.dirs.push(relPath);
    const entries = await readdir(fullPath, { withFileTypes: true });
    for (const entry of entries) {
      const child = await snapshotEntryManifest(rootDir, join(relPath, entry.name));
      manifest.files.push(...child.files);
      manifest.symlinks.push(...child.symlinks);
      manifest.dirs.push(...child.dirs);
    }
  }
  return manifest;
}

async function rollbackMovedManifest(dstReal: string, manifest: MigratedEntryManifest): Promise<void> {
  // 1. Only delete regular files that still match the exact migrated size & SHA-256
  for (const item of manifest.files) {
    const fullPath = join(dstReal, item.rel);
    try {
      const st = await lstat(fullPath);
      if (!st.isFile() || st.size !== item.size) continue;
      const currentHash = await hashFileSha256(fullPath);
      if (currentHash === item.sha256) {
        await unlink(fullPath);
      }
    } catch {
      // Ignore missing or concurrently modified paths
    }
  }
  // 2. Only delete symlinks that still point to the exact migrated target
  for (const item of manifest.symlinks) {
    const fullPath = join(dstReal, item.rel);
    try {
      const st = await lstat(fullPath);
      if (!st.isSymbolicLink()) continue;
      if ((await readlink(fullPath)) === item.target) {
        await unlink(fullPath);
      }
    } catch {
      // Ignore missing paths
    }
  }
  // 3. Remove migrated directories deepest-first using non-recursive rmdir (empty dirs only)
  const dirsDeepestFirst = [...manifest.dirs].sort((a, b) => b.split(sep).length - a.split(sep).length || b.length - a.length);
  for (const relDir of dirsDeepestFirst) {
    await rmdir(join(dstReal, relDir)).catch(() => {});
  }
}

async function atomicWriteConfig(configFile: string, content: string): Promise<void> {
  const tmpCfg = configFile + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmpCfg, content, "utf8");
    await rename(tmpCfg, configFile);
  } catch (err) {
    await rm(tmpCfg, { force: true }).catch(() => {});
    throw err;
  }
}

export async function migrateDataDirectory(opts: MigrateDataDirOptions): Promise<MigrateDataDirResult> {
  const rawTarget = opts.targetDir.trim();
  if (!rawTarget || /[\x00-\x1f]/.test(rawTarget) || !isAbsolute(rawTarget)) {
    throw Object.assign(new Error("请选择有效的绝对目录路径"), { status: 422 });
  }
  if (!opts.configFile || !existsSync(opts.configFile)) {
    throw Object.assign(new Error("当前启动方式未绑定配置文件，无法自动更新 dataDir"), { status: 422 });
  }

  const srcReal = existsSync(opts.sourceDir) ? realpathSync.native(opts.sourceDir) : resolve(opts.sourceDir);
  const resolvedTarget = resolve(rawTarget);
  const norm = process.platform === "win32" ? (s: string) => s.toLowerCase() : (s: string) => s;

  if (
    isSameOrInside(relative(norm(srcReal), norm(resolvedTarget))) ||
    isSameOrInside(relative(norm(resolvedTarget), norm(srcReal)))
  ) {
    throw Object.assign(new Error("目标目录不能与当前数据目录相同或互为父子目录"), { status: 422 });
  }

  let createdTargetDir = false;
  if (existsSync(resolvedTarget)) {
    const existing = await readdir(resolvedTarget);
    if (existing.length > 0) {
      throw Object.assign(new Error("目标目录非空，请选择空目录或新建文件夹以避免覆盖已有文件"), { status: 409 });
    }
  } else {
    await mkdir(resolvedTarget, { recursive: true });
    createdTargetDir = true;
  }

  const dstReal = realpathSync.native(resolvedTarget);
  if (
    isSameOrInside(relative(norm(srcReal), norm(dstReal))) ||
    isSameOrInside(relative(norm(dstReal), norm(srcReal)))
  ) {
    if (createdTargetDir) await rmdir(dstReal).catch(() => {});
    throw Object.assign(new Error("目标目录不能与当前数据目录相同或互为父子目录"), { status: 422 });
  }

  const stageDir = join(dirname(dstReal), `.myai-migrate-${randomUUID()}`);
  const copyImpl = opts.copyFn ?? cp;
  const writeConfigImpl = opts.writeConfigFn ?? atomicWriteConfig;
  const movedManifest: MigratedEntryManifest = { files: [], symlinks: [], dirs: [] };

  try {
    opts.checkpoint();
    await copyImpl(srcReal, stageDir, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter: (srcPath) => !shouldSkipSourcePath(srcReal, srcPath),
    });

    // Verify copied SQLite integrity & attachment file count before moving into target
    const stagedDb = join(stageDir, "myai.sqlite");
    if (existsSync(join(srcReal, "myai.sqlite"))) {
      if (!existsSync(stagedDb)) {
        throw new Error("迁移校验失败：目标目录缺少 myai.sqlite");
      }
      const checkDb = new DatabaseSync(stagedDb, { readOnly: true });
      try {
        const res = checkDb.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
        const val = res ? Object.values(res)[0] : undefined;
        if (val !== "ok") {
          throw new Error(`迁移校验失败：数据库完整性检查异常 (${String(val)})`);
        }
      } finally {
        checkDb.close();
      }
    }
    const srcWorksCount = await countFilesRecursive(join(srcReal, "works"));
    const dstWorksCount = await countFilesRecursive(join(stageDir, "works"));
    if (srcWorksCount !== dstWorksCount) {
      throw new Error(`迁移校验失败：附件文件数量不一致（源 ${srcWorksCount} / 目标 ${dstWorksCount}）`);
    }

    // Re-check target is still clear of any conflicting entries before moving
    const stagedEntries = await readdir(stageDir);
    for (const name of stagedEntries) {
      if (existsSync(join(dstReal, name))) {
        throw Object.assign(new Error(`目标目录已出现同名条目 ${name}，已中止迁移以避免覆盖`), { status: 409 });
      }
    }

    // Snapshot per-entry file hashes before moving into target so rollback can verify content unchanged
    const entryManifests = new Map<string, MigratedEntryManifest>();
    for (const name of stagedEntries) {
      entryManifests.set(name, await snapshotEntryManifest(stageDir, name));
    }

    // Move staged entries into target directory and record each moved entry's manifest for surgical rollback
    for (const name of stagedEntries) {
      await rename(join(stageDir, name), join(dstReal, name));
      const m = entryManifests.get(name)!;
      movedManifest.files.push(...m.files);
      movedManifest.symlinks.push(...m.symlinks);
      movedManifest.dirs.push(...m.dirs);
    }
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});

    // Atomically update config.json dataDir
    const rawCfg = JSON.parse(await readFile(opts.configFile, "utf8")) as Record<string, unknown>;
    rawCfg.dataDir = dstReal;
    if (typeof rawCfg.scratchDir === "string") {
      const scratchRel = relative(norm(srcReal), norm(resolve(rawCfg.scratchDir)));
      if (isSameOrInside(scratchRel)) {
        delete rawCfg.scratchDir;
      }
    }
    await writeConfigImpl(opts.configFile, JSON.stringify(rawCfg, null, 2) + "\n");

    return { old_dir: srcReal, new_dir: dstReal };
  } catch (err) {
    // Surgical rollback: ONLY remove unchanged files created by this migration and empty directories
    await rollbackMovedManifest(dstReal, movedManifest);
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    if (createdTargetDir) {
      // Non-recursive rmdir only removes the folder if it is still empty, preserving any user files
      await rmdir(dstReal).catch(() => {});
    }
    throw err;
  }
}
