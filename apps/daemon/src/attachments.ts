import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { AttachmentIdSchema, type AttachmentMime } from "@myai/shared/contracts";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const EXT_BY_MIME: Record<AttachmentMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
const MIME_BY_EXT: Record<string, AttachmentMime> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function matchesMagic(buf: Buffer, mime: AttachmentMime): boolean {
  if (buf.length < 12) return false;
  if (mime === "image/png") {
    return buf.subarray(0, 8).equals(PNG_SIG);
  }
  if (mime === "image/jpeg") {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === "image/gif") {
    const hdr = buf.subarray(0, 6).toString("ascii");
    return hdr === "GIF87a" || hdr === "GIF89a";
  }
  if (mime === "image/webp") {
    return buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
  }
  return false;
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

function resolveSafeAttachmentDir(dataDir: string, workId: string, create: boolean): string | null {
  if (!workId || /[\\/:]/.test(workId) || workId === "." || workId === "..") {
    throw new Error("无效的工作 ID");
  }
  if (create) mkdirSync(dataDir, { recursive: true });
  const baseStat = lstatSync(dataDir, { throwIfNoEntry: false });
  if (!baseStat) return null;
  const realBase = realpathSync(dataDir);
  let current = realBase;
  for (const segment of ["works", workId, "attachments"]) {
    const next = join(current, segment);
    let stat = lstatSync(next, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return null;
      mkdirSync(next);
      stat = lstatSync(next);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("附件目录路径无效或存在符号链接");
    }
    const realNext = realpathSync(next);
    if (!isWithin(realBase, realNext)) {
      throw new Error("附件目录超出允许的数据范围");
    }
    current = realNext;
  }
  return current;
}

export function ensureAttachmentDir(dataDir: string, workId: string): string | null {
  try {
    return resolveSafeAttachmentDir(dataDir, workId, true);
  } catch {
    return null;
  }
}

export function saveAttachment(
  dataDir: string,
  workId: string,
  input: { name: string; mime: AttachmentMime; data_base64: string },
) {
  const cleanB64 = input.data_base64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const buf = Buffer.from(cleanB64, "base64");
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) {
    throw new Error("图片大小必须在 1 字节至 5 MiB 之间");
  }
  if (!matchesMagic(buf, input.mime)) {
    throw new Error("图片内容与声明格式不匹配");
  }
  const dir = resolveSafeAttachmentDir(dataDir, workId, true)!;
  const id = `${randomUUID()}.${EXT_BY_MIME[input.mime]}`;
  const fullPath = join(dir, id);
  writeFileSync(fullPath, buf, { flag: "wx" });
  return { id, name: input.name.trim() || id, mime: input.mime, size: buf.length, path: fullPath };
}

export function readAttachmentPath(dataDir: string, workId: string, attachmentId: string) {
  if (!AttachmentIdSchema.safeParse(attachmentId).success) return null;
  let dir: string | null;
  try { dir = resolveSafeAttachmentDir(dataDir, workId, false); } catch { return null; }
  if (!dir) return null;
  const fullPath = join(dir, attachmentId);
  const stat = lstatSync(fullPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_IMAGE_BYTES) return null;
  const realFile = realpathSync(fullPath);
  if (!isWithin(dir, realFile)) return null;
  const ext = attachmentId.split(".").pop()!;
  const mime = MIME_BY_EXT[ext];
  if (!mime) return null;
  return { id: attachmentId, path: realFile, mime };
}

export function readAttachment(dataDir: string, workId: string, attachmentId: string) {
  const meta = readAttachmentPath(dataDir, workId, attachmentId);
  if (!meta) return null;
  const buf = readFileSync(meta.path);
  return {
    ...meta,
    dataUrl: `data:${meta.mime};base64,${buf.toString("base64")}`,
  };
}

const FORK_PENDING_MARKER = ".fork-pending";
const BACKUP_READY_MARKER = ".backup-ready";
const RESTORE_TMP_PREFIX = ".restore-";

function sameWorkId(a: string, b: string) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sha256Hex(buf: Buffer) {
  return createHash("sha256").update(buf).digest("hex");
}

function restoreBytesAtomically(verifiedBytes: Buffer, dstFile: string, expectedSha256?: string) {
  const existingStat = lstatSync(dstFile, { throwIfNoEntry: false });
  if (existingStat && !existingStat.isSymbolicLink() && existingStat.isFile() && existingStat.size === verifiedBytes.length) {
    if (readFileSync(dstFile).equals(verifiedBytes)) {
      return;
    }
  }
  const tmpFile = `${dstFile}${RESTORE_TMP_PREFIX}${randomUUID()}`;
  try {
    writeFileSync(tmpFile, verifiedBytes, { flag: "wx" });
    if (expectedSha256) {
      const staged = readFileSync(tmpFile);
      if (staged.length !== verifiedBytes.length || sha256Hex(staged) !== expectedSha256) {
        throw new Error("临时恢复文件校验失败");
      }
    }
    renameSync(tmpFile, dstFile);
  } catch (err) {
    try { rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function copyWorkAttachments(
  dataDir: string,
  sourceWorkId: string,
  targetWorkId: string,
  requiredIds: readonly string[],
) {
  const uniqueIds = [...new Set(requiredIds)];
  if (!uniqueIds.length) return;
  const resolved = uniqueIds.map((id) => {
    const meta = readAttachmentPath(dataDir, sourceWorkId, id);
    if (!meta) throw new Error("分叉引用的图片附件不存在或无法读取：" + id);
    return meta;
  });
  const dstDir = resolveSafeAttachmentDir(dataDir, targetWorkId, true)!;
  const markerPath = join(realpathSync(dataDir), "works", targetWorkId, FORK_PENDING_MARKER);
  try {
    writeFileSync(markerPath, targetWorkId, "utf8");
    for (const meta of resolved) {
      copyFileSync(meta.path, join(dstDir, meta.id));
    }
  } catch (err) {
    purgeWorkAttachmentContainer(dataDir, targetWorkId);
    throw err;
  }
}

export function clearForkPendingMarker(dataDir: string, workId: string) {
  if (!workId || /[\\/:]/.test(workId) || workId === "." || workId === "..") return;
  if (!existsSync(dataDir)) return;
  const markerPath = join(realpathSync(dataDir), "works", workId, FORK_PENDING_MARKER);
  try { rmSync(markerPath, { force: true }); } catch { /* ignore */ }
}

export function purgeWorkAttachmentContainer(dataDir: string, workId: string) {
  if (!workId || /[\\/:]/.test(workId) || workId === "." || workId === "..") return;
  if (!existsSync(dataDir)) return;
  const realBase = realpathSync(dataDir);
  const worksDir = join(realBase, "works");
  if (!existsSync(worksDir)) return;
  const workDir = join(worksDir, workId);
  const stat = lstatSync(workDir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
  // Remove attachments and all other children BEFORE removing .fork-pending so partial failure keeps ownership marker intact.
  for (const entry of readdirSync(workDir, { withFileTypes: true })) {
    if (entry.name === FORK_PENDING_MARKER) continue;
    rmSync(join(workDir, entry.name), { recursive: true, force: false });
  }
  const markerPath = join(workDir, FORK_PENDING_MARKER);
  if (lstatSync(markerPath, { throwIfNoEntry: false })) {
    rmSync(markerPath, { force: false });
  }
  rmSync(workDir, { recursive: true, force: false });
}

export interface StagedAttachmentDelete {
  commit(): void;
  rollback(): void;
}

interface BackupManifest {
  workId: string;
  files: Array<{ name: string; size: number; sha256: string }>;
}

function readBackupManifest(backupDir: string, expectedWorkId: string): { present: boolean; manifest: BackupManifest | null } {
  const markerPath = join(backupDir, BACKUP_READY_MARKER);
  const stat = lstatSync(markerPath, { throwIfNoEntry: false });
  if (!stat) return { present: false, manifest: null };
  if (stat.isSymbolicLink() || !stat.isFile()) return { present: true, manifest: null };
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as BackupManifest;
    if (!parsed || typeof parsed.workId !== "string" || !sameWorkId(parsed.workId, expectedWorkId) || !Array.isArray(parsed.files)) {
      return { present: true, manifest: null };
    }
    for (const item of parsed.files) {
      if (
        !item ||
        typeof item.name !== "string" ||
        !AttachmentIdSchema.safeParse(item.name).success ||
        typeof item.size !== "number" ||
        !Number.isSafeInteger(item.size) ||
        item.size < 0 ||
        typeof item.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(item.sha256)
      ) {
        return { present: true, manifest: null };
      }
    }
    return { present: true, manifest: parsed };
  } catch {
    return { present: true, manifest: null };
  }
}

function verifyAndRestoreFromManifest(backupDir: string, manifest: BackupManifest, attDir: string) {
  const realBackup = realpathSync(backupDir);
  const verifiedFiles = manifest.files.map((item) => {
    if (!AttachmentIdSchema.safeParse(item.name).success) {
      throw new Error("备份清单包含非法附件名：" + item.name);
    }
    const src = join(realBackup, item.name);
    const stat = lstatSync(src, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error("备份文件缺失或类型非法：" + item.name);
    }
    const realSrc = realpathSync(src);
    if (!isWithin(realBackup, realSrc)) {
      throw new Error("备份文件路径越界：" + item.name);
    }
    const buf = readFileSync(realSrc);
    if (buf.length !== item.size || sha256Hex(buf) !== item.sha256) {
      throw new Error("备份文件完整性校验失败：" + item.name);
    }
    return { name: item.name, bytes: buf, sha256: item.sha256 };
  });
  mkdirSync(attDir, { recursive: true });
  const realAtt = realpathSync(attDir);
  for (const file of verifiedFiles) {
    const dst = join(realAtt, file.name);
    if (!isWithin(realAtt, dst)) {
      throw new Error("目标附件路径越界：" + file.name);
    }
    restoreBytesAtomically(file.bytes, dst, file.sha256);
  }
  for (const leftover of readdirSync(realAtt, { withFileTypes: true })) {
    if (leftover.isFile() && leftover.name.includes(RESTORE_TMP_PREFIX)) {
      try { rmSync(join(realAtt, leftover.name), { force: true }); } catch { /* ignore */ }
    }
  }
  rmSync(backupDir, { recursive: true, force: true });
}

function isValidAttachmentBuffer(buf: Buffer, fileName: string): boolean {
  if (!AttachmentIdSchema.safeParse(fileName).success) return false;
  const ext = fileName.split(".").pop()!;
  const mime = MIME_BY_EXT[ext];
  if (!mime || buf.length === 0 || buf.length > MAX_IMAGE_BYTES) return false;
  return matchesMagic(buf, mime);
}

export function stageDeleteWorkAttachments(dataDir: string, workId: string): StagedAttachmentDelete {
  const attDir = resolveSafeAttachmentDir(dataDir, workId, false);
  if (!attDir) {
    return { commit() {}, rollback() {} };
  }
  const realBase = realpathSync(dataDir);
  const worksDir = join(realBase, "works");
  const backupDir = join(worksDir, `.del-backup-${workId}-${randomUUID()}`);
  mkdirSync(backupDir, { recursive: true });
  const manifestFiles: BackupManifest["files"] = [];
  const manifest: BackupManifest = { workId, files: manifestFiles };
  try {
    for (const entry of readdirSync(attDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile() || !AttachmentIdSchema.safeParse(entry.name).success) {
        throw new Error("附件目录包含非法条目");
      }
      const srcPath = join(attDir, entry.name);
      const dstPath = join(backupDir, entry.name);
      const bytes = readFileSync(srcPath);
      writeFileSync(dstPath, bytes, { flag: "wx" });
      manifestFiles.push({ name: entry.name, size: bytes.length, sha256: sha256Hex(bytes) });
    }
    // Atomically write .backup-ready ONLY after every attachment file is completely written.
    const readyTmp = join(backupDir, `${BACKUP_READY_MARKER}.${randomUUID()}`);
    writeFileSync(readyTmp, JSON.stringify(manifest), { flag: "wx" });
    renameSync(readyTmp, join(backupDir, BACKUP_READY_MARKER));
  } catch (err) {
    rmSync(backupDir, { recursive: true, force: true });
    throw err;
  }

  const restoreVerified = () => {
    verifyAndRestoreFromManifest(backupDir, manifest, attDir);
  };

  try {
    rmSync(attDir, { recursive: true, force: false });
    const workContainer = join(worksDir, workId);
    try {
      rmSync(workContainer, { recursive: false });
    } catch {
      /* ignore non-empty work dir */
    }
  } catch (err) {
    try { restoreVerified(); } catch { /* Keep backupDir intact on disk if verification/restore fails. */ }
    throw err;
  }

  return {
    commit() {
      rmSync(backupDir, { recursive: true, force: true });
    },
    rollback() {
      restoreVerified();
    },
  };
}

const BACKUP_PREFIX = ".del-backup-";
const BACKUP_UUID_SUFFIX_LEN = 37; // "-" + 36-char UUID

export function reconcileWorkAttachmentsOnStartup(dataDir: string, existingWorkIds: ReadonlySet<string>) {
  if (!existsSync(dataDir)) return;
  const realBase = realpathSync(dataDir);
  const worksDir = join(realBase, "works");
  const worksStat = lstatSync(worksDir, { throwIfNoEntry: false });
  if (!worksStat || worksStat.isSymbolicLink() || !worksStat.isDirectory()) return;

  const caseInsensitive = process.platform === "win32";
  const normalizedExisting = caseInsensitive
    ? new Set([...existingWorkIds].map((id) => id.toLowerCase()))
    : existingWorkIds;
  const hasWork = (id: string) => (caseInsensitive ? normalizedExisting.has(id.toLowerCase()) : existingWorkIds.has(id));

  for (const entry of readdirSync(worksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const fullPath = join(worksDir, entry.name);
    if (entry.name.startsWith(BACKUP_PREFIX) && entry.name.length > BACKUP_PREFIX.length + BACKUP_UUID_SUFFIX_LEN) {
      const workId = entry.name.slice(BACKUP_PREFIX.length, -BACKUP_UUID_SUFFIX_LEN);
      if (hasWork(workId)) {
        const { present: markerPresent, manifest } = readBackupManifest(fullPath, workId);
        if (manifest) {
          // Valid U28+ manifest -> verify all files (ID, path, size, sha256) and atomically restore, then remove backup.
          try {
            const attDir = resolveSafeAttachmentDir(dataDir, workId, true);
            if (attDir) {
              verifyAndRestoreFromManifest(fullPath, manifest, attDir);
            }
          } catch {
            /* Keep backup intact if verification or recovery fails so no data is lost. */
          }
          continue;
        }
        if (markerPresent) {
          // .backup-ready exists on disk but is corrupt/unreadable -> keep backup intact without touching originals.
          continue;
        }
        // No .backup-ready marker: could be either (a) U28 interrupted mid-backup (originals still intact),
        // or (b) legacy U27 crash backup (originals already removed).
        try {
          const backupFiles = readdirSync(fullPath, { withFileTypes: true }).filter(
            (e) => !e.name.startsWith(BACKUP_READY_MARKER),
          );
          if (backupFiles.some((e) => e.isSymbolicLink() || !e.isFile() || !AttachmentIdSchema.safeParse(e.name).success)) {
            continue;
          }
          const existingAttDir = resolveSafeAttachmentDir(dataDir, workId, false);
          const entries = backupFiles.map((f) => {
            const bakBuf = readFileSync(join(fullPath, f.name));
            const bakValid = isValidAttachmentBuffer(bakBuf, f.name);
            let origBuf: Buffer | null = null;
            let origValid = false;
            if (existingAttDir) {
              const orig = join(existingAttDir, f.name);
              const origStat = lstatSync(orig, { throwIfNoEntry: false });
              if (origStat && !origStat.isSymbolicLink() && origStat.isFile()) {
                origBuf = readFileSync(orig);
                origValid = isValidAttachmentBuffer(origBuf, f.name);
              }
            }
            return { name: f.name, bakBuf, bakValid, origBuf, origValid };
          });
          // Only discard backup without restoring when EVERY original is valid AND either
          // byte-identical to backup or strictly longer with backup as a byte-for-byte prefix (interrupted U28 copy).
          const allOriginalsProvenIntact =
            existingAttDir !== null &&
            entries.every(
              (e) =>
                e.origBuf !== null &&
                e.origValid &&
                (e.origBuf.equals(e.bakBuf) ||
                  (e.origBuf.length > e.bakBuf.length && e.origBuf.subarray(0, e.bakBuf.length).equals(e.bakBuf))),
            );
          if (allOriginalsProvenIntact) {
            rmSync(fullPath, { recursive: true, force: true });
            continue;
          }
          // Legacy U27 recovery: only restore & delete backup when ALL backup files are valid images AND
          // every original is missing, invalid, identical, or a strict byte-for-byte truncated prefix of backup.
          // When both have valid headers with diverging bodies (ambiguous without manifest), preserve backup untouched.
          const canSafelyRestoreAll =
            entries.length > 0 &&
            entries.every(
              (e) =>
                e.bakValid &&
                (e.origBuf === null ||
                  !e.origValid ||
                  e.origBuf.equals(e.bakBuf) ||
                  (e.bakBuf.length > e.origBuf.length && e.bakBuf.subarray(0, e.origBuf.length).equals(e.origBuf))),
            );
          if (canSafelyRestoreAll) {
            const attDir = resolveSafeAttachmentDir(dataDir, workId, true);
            if (attDir) {
              const realAtt = realpathSync(attDir);
              for (const e of entries) {
                const dst = join(realAtt, e.name);
                if (!e.origBuf || !e.origBuf.equals(e.bakBuf)) {
                  restoreBytesAtomically(e.bakBuf, dst, sha256Hex(e.bakBuf));
                }
              }
              rmSync(fullPath, { recursive: true, force: true });
            }
          }
          // Otherwise keep backup intact on disk (never destroy the only remaining copy).
        } catch {
          /* Keep backup intact on any recovery error. */
        }
      } else {
        // Delete committed -> clean up leftover backup directory.
        try { rmSync(fullPath, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      continue;
    }
    if (!entry.name.startsWith(".")) {
      const forkMarker = join(fullPath, FORK_PENDING_MARKER);
      const markerStat = lstatSync(forkMarker, { throwIfNoEntry: false });
      if (markerStat && markerStat.isFile() && !markerStat.isSymbolicLink()) {
        let markerOwner = "";
        try { markerOwner = readFileSync(forkMarker, "utf8").trim(); } catch { continue; }
        if (!markerOwner || !sameWorkId(markerOwner, entry.name)) {
          // Marker belongs to a different work (e.g. copied into manual-archive) -> never delete this directory.
          continue;
        }
        if (!hasWork(entry.name)) {
          // Proven uncommitted/failed fork directory owned by entry.name -> safe to purge (keeping marker until attachments are gone).
          try { purgeWorkAttachmentContainer(dataDir, entry.name); } catch { /* ignore */ }
        } else {
          // Fork actually committed before crash -> clear pending marker.
          try { rmSync(forkMarker, { force: true }); } catch { /* ignore */ }
        }
      }
    }
  }
}

export function deleteWorkAttachments(dataDir: string, workId: string) {
  const staged = stageDeleteWorkAttachments(dataDir, workId);
  staged.commit();
}

const ATTACHMENT_LINK_RE = /!\[([^\]]*)\]\(myai-attachment:\/\/([a-f0-9-]{36}\.(?:png|jpg|webp|gif))\)/g;

export function extractAttachmentIds(markdown: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const m of markdown.matchAll(ATTACHMENT_LINK_RE)) {
    const id = m[2];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function replaceAttachmentLinks(
  markdown: string,
  replacer: (id: string, alt: string) => string,
): string {
  return markdown.replace(ATTACHMENT_LINK_RE, (_full, alt: string, id: string) => replacer(id, alt));
}
