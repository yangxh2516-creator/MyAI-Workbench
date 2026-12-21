import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const ignored = new Set([".git", "node_modules", "dist", "release", ".next", "__pycache__"]);

export function sensitiveWorkspaceName(name:string) {
  const lower = name.toLowerCase();
  if (lower === ".env.example" || lower === ".env.sample") return false;
  return [".claude",".codex",".myai-codex",".gemini","secrets.json",".npmrc",".git-credentials"].includes(lower) || lower.endsWith(".pfx") || lower === ".ssh" || lower === ".env" || lower.startsWith(".env.") ||
    /\.(pem|key|p12)$/.test(lower) || /^(id_rsa|id_ed25519)/.test(lower);
}

export async function projectFiles(rootPath: string | null): Promise<string[]> {
  if (!rootPath) return [];
  const root = await realpath(rootPath);
  const pending = [root];
  const files: string[] = [];
  while (pending.length && files.length < 2000) {
    const dir = pending.pop()!;
    try {
      // Recheck queued directories in case one was replaced by a link.
      const resolved = await realpath(dir);
      if (relative(dir, resolved) !== "") continue;
      for await (const entry of await opendir(resolved)) {
        if (entry.isSymbolicLink() || ignored.has(entry.name.toLowerCase()) || sensitiveWorkspaceName(entry.name)) continue;
        const path = join(resolved, entry.name);
        const rel = relative(root, path);
        if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) continue;
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile()) files.push(rel.split(sep).join("/"));
        if (files.length === 2000) break;
      }
    } catch (error) {
      if (dir === root || !["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return files.sort();
}

const PREVIEW_LIMIT = 128 * 1024;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  // Trim up to 3 trailing bytes if truncation split a multi-byte UTF-8 sequence.
  let end = buf.length;
  for (let back = 1; back <= Math.min(3, buf.length); back++) {
    const byte = buf[buf.length - back]!;
    if ((byte & 0x80) === 0) break; // ASCII byte
    if ((byte & 0xc0) === 0xc0) {
      // Found leading byte of a multi-byte sequence
      const expectedLen =
        (byte & 0xe0) === 0xc0 ? 2 :
        (byte & 0xf0) === 0xe0 ? 3 :
        (byte & 0xf8) === 0xf0 ? 4 : 1;
      if (back < expectedLen) end = buf.length - back;
      break;
    }
  }
  return buf.subarray(0, end);
}

export async function readProjectFilePreview(rootPath: string | null, relPath: string) {
  if (!rootPath) throw new Error("当前工作未绑定项目目录");
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (!segments.length || segments.some((s) => s === "." || s === ".." || ignored.has(s.toLowerCase()) || sensitiveWorkspaceName(s))) {
    throw new Error("不允许预览该文件路径");
  }
  const root = await realpath(rootPath);
  const candidate = resolve(root, ...segments);
  const rel = relative(root, candidate);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
    throw new Error("文件路径超出工作目录范围");
  }
  const linkInfo = await lstat(candidate, { bigint: true });
  if (!linkInfo.isFile()) throw new Error("目标不是普通文件");
  const realTarget = await realpath(candidate);
  const realRel = relative(root, realTarget);
  if (isAbsolute(realRel) || realRel === ".." || realRel.startsWith(".." + sep)) {
    throw new Error("文件路径超出工作目录范围");
  }
  const realSegments = realRel.split(sep).filter(Boolean);
  if (!realSegments.length || realSegments.some((s) => ignored.has(s.toLowerCase()) || sensitiveWorkspaceName(s))) {
    throw new Error("不允许预览该文件路径");
  }
  const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  const handle = await open(candidate, flags);
  try {
    const fdInfo = await handle.stat({ bigint: true });
    if (!fdInfo.isFile() || fdInfo.dev !== linkInfo.dev || fdInfo.ino !== linkInfo.ino) {
      throw new Error("文件在读取期间发生变化");
    }
    const buf = Buffer.allocUnsafe(PREVIEW_LIMIT + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const truncated = total > PREVIEW_LIMIT;
    const rawSlice = buf.subarray(0, Math.min(total, PREVIEW_LIMIT));
    if (rawSlice.includes(0)) {
      return { path: segments.join("/"), content: "", truncated, binary: true };
    }
    const safeSlice = truncated ? trimIncompleteUtf8Tail(rawSlice) : rawSlice;
    try {
      const content = strictUtf8.decode(safeSlice);
      return { path: segments.join("/"), content, truncated, binary: false };
    } catch {
      return { path: segments.join("/"), content: "", truncated, binary: true };
    }
  } finally {
    await handle.close().catch(() => {});
  }
}
