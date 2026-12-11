import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createReadStream } from "node:fs";
import { readlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { canonicalPath } from "../workspace-policy.ts";
import { childEnv } from "../drivers/spawn.ts";

export const gitKeyNames = new AsyncLocalStorage<readonly string[]>();
import { copyFile, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { RunSnapshot } from "@myai/shared/contracts";
import { StoreConflict } from "../db/store.ts";

const exec = promisify(execFile);
const limit = 100 * 1024;
const options = ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
  "-c", "user.name=MyAI snapshot", "-c", "user.email=snapshot@localhost"];

export function directoryKey(root: string) {
  const path = canonicalPath(root);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function git(root: string, args: string[], index?: string, maxBuffer = 32 * 1024 * 1024) {
  const env = {...childEnv(gitKeyNames.getStore() ?? []), LC_ALL:"C"} as NodeJS.ProcessEnv;
  for (const name of ["GIT_DIR","GIT_COMMON_DIR","GIT_WORK_TREE","GIT_INDEX_FILE","GIT_OBJECT_DIRECTORY","GIT_ALTERNATE_OBJECT_DIRECTORIES"])
    delete env[name];
  if (index) env.GIT_INDEX_FILE = index;
  return exec("git", [...options, ...args], { cwd: root, windowsHide: true, timeout: 120000,
    env, encoding: "buffer", maxBuffer });
}
const oid = (out: Buffer) => {
  const ref = out.toString().trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref)) throw new Error("Git 快照引用无效");
  return ref;
};
async function temporaryIndex<T>(fn: (index:string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(),"myai-index-"));
  try { return await fn(join(dir,"index")); }
  finally { await rm(dir,{recursive:true,force:true}); }
}

export async function isWorkTree(root: string) {
  try { return (await git(root, ["rev-parse","--is-inside-work-tree"])).stdout.toString().trim() === "true"; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || /not a git repository/i.test(String(error))) return false;
    throw error;
  }
}

const largeFileLimit = 20 * 1024 * 1024;
function names(bytes:Buffer) { return bytes.toString().split("\0").filter(Boolean); }

// Stage only enumerated paths, with literal NUL-delimited names and a private index.
export async function capture(root: string, excluded:readonly string[] = [], baseline?:string) {
  return temporaryIndex(async index => {
    const actualIndex = (await git(root, ["rev-parse","--path-format=absolute","--git-path","index"])).stdout.toString().trimEnd();
    try { await copyFile(actualIndex,index); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let head: string | null = null;
    try { head = oid((await git(root, ["rev-parse","--verify","--quiet","HEAD"])).stdout); }
    catch (error) { if ((error as {code?:number}).code !== 1) throw error; }

    const changes = names((await git(root,["ls-files","--modified","--others","--exclude-standard","-z","--","."],index)).stdout);
    const staged = names((await git(root,["diff","--cached","--no-renames","--relative","--name-only","-z","--","."],index)).stdout);
    const skipped = new Set(excluded);
    const changed = new Set(changes);
    const add:string[] = [], update:string[] = [];
    for (const name of new Set([...changes,...staged])) {
      if (skipped.has(name)) continue;
      const stat = await lstat(join(root,name)).catch(err => {
        if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
        return null;
      });
      if (stat?.isFile() && stat.size > largeFileLimit) skipped.add(name);
      else if (changed.has(name)) (stat?.isDirectory() || !stat ? update : add).push(name);
    }
    async function pathsCommand(args:string[], paths:string[]) {
      if (!paths.length) return;
      const pathFile = join(dirname(index),"paths");
      await writeFile(pathFile,paths.join("\0")+"\0");
      await git(root,[...args,"--pathspec-from-file="+pathFile,"--pathspec-file-nul"],index);
    }
    // stash create also hashes tracked working-tree changes. Only use it after
    // preflight and only when the scan covered the entire repository.
    const topLevel = !(await git(root,["rev-parse","--show-prefix"])).stdout.toString().trim();
    const stash = head && !skipped.size && topLevel ? (await git(root,["stash","create"],index)).stdout : null;
    const tracked = stash?.length ? oid(stash) : head;
    await pathsCommand(["add","-u"],update);
    await pathsCommand(["add"],add);
    if (skipped.size) {
      // Keep excluded paths identical on both sides, including small→large
      // transitions. Otherwise restore could overwrite bytes we never saved.
      const source = baseline ?? head;
      const divergent = names((await git(root,["diff","--cached","--relative","--no-renames","--name-only","-z",
        ...(source ? [source] : []),"--","."],index)).stdout).filter(name => skipped.has(name));
      await pathsCommand(source ? ["restore","--staged","--source="+source] : ["rm","--cached","-f"],divergent);
    }
    const tree = oid((await git(root, ["write-tree"],index)).stdout);
    const ref = tracked && tree === oid((await git(root, ["rev-parse",tracked+"^{tree}"])).stdout)
      ? tracked : oid((await git(root, ["commit-tree",tree,...(tracked ? ["-p",tracked] : []),"-m","MyAI working tree snapshot"])).stdout);
    return {ref, head, skipped:[...skipped]};
  });
}

function diffArgs(s: RunSnapshot, flags: string[]) {
  if (!s.post_tree_ref) throw new StoreConflict("快照尚未完成");
  return ["diff","--no-ext-diff","--no-textconv","--no-renames","--relative",...flags,s.pre_tree_ref,s.post_tree_ref,"--","."];
}

export async function finishSnapshot(s: RunSnapshot, skippedBefore:readonly string[] = []) {
  const {ref,skipped} = await capture(s.root_path,skippedBefore,s.pre_tree_ref);
  const finished = {...s,post_tree_ref:ref};
  const names = (await git(s.root_path,diffArgs(finished,["--name-only","-z"]))).stdout.toString();
  const summary = (await git(s.root_path,diffArgs(finished,["--shortstat"]))).stdout.toString().trim();
  return {...finished,changed_files_json:JSON.stringify(names.split("\0").filter(Boolean)),diff_summary:(summary || "0 files changed") + (skipped.length ? " (skipped " + skipped.length + " large file" + (skipped.length === 1 ? "" : "s") + " >20 MiB)" : "")};
}

export async function snapshotDiff(s: RunSnapshot) {
  if (s.pruned_at != null) throw new StoreConflict("仅保留改动摘要");
  let bytes: Buffer;
  let truncated = false;
  try {
    bytes = (await git(s.root_path,diffArgs(s,["--no-color"]),undefined,limit)).stdout;
  } catch (error) {
    const e = error as {code:string;stdout:Buffer};
    if (e.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || !e.stdout?.length) throw error;
    bytes = e.stdout.subarray(0,limit);
    truncated = true;
  }
  // Invalid source bytes may expand to three-byte replacement characters.
  const utf8 = Buffer.from(new TextDecoder().decode(bytes,{stream:truncated}));
  return {diff:new TextDecoder().decode(utf8.subarray(0,limit),{stream:true}),truncated:truncated || utf8.length > limit};
}

export async function pinSnapshot(s: Pick<RunSnapshot,"run_id"|"root_path">, role:"pre"|"post"|"backup", ref:string|null) {
  if (!/^[a-zA-Z0-9_-]+$/.test(s.run_id)) throw new Error("Invalid snapshot ID");
  const name = "refs/myai/snapshots/"+s.run_id+"/"+role;
  await git(s.root_path,["update-ref",...(ref ? [name,ref] : ["-d",name])]);
}

export async function dropSnapshotRefs(s: RunSnapshot,validate:(root:string)=>void) {
  try {
    validate(s.root_path);
    for (const role of ["pre","post","backup"] as const) await pinSnapshot(s,role,null);
  } catch (error) {
    console.warn("Could not clean up Git snapshot refs for run",s.run_id,error instanceof Error ? error.message : String(error));
  }
}

export class SnapshotConflict extends StoreConflict {
  constructor(readonly changed_files:string[], readonly state_hash:string) { super("文件状态已变化，请确认当前版本"); }
}

export async function verifySnapshotState(s:RunSnapshot,current:string,expected:string,force?:string) {
  const paths:string[] = JSON.parse(s.changed_files_json);
  async function entries(ref:string) {
    return new Map(names((await git(s.root_path,["ls-tree","-rz",ref,"--","."])).stdout).map(entry => {
      const tab = entry.indexOf("\t");
      return [entry.slice(tab+1),entry.slice(0,tab)];
    }));
  }
  const actual = await entries(current), prior = await entries(expected);
  const digest = createHash("sha256").update(JSON.stringify([s.run_id,expected,paths.map(p=>[p,actual.get(p)])]));
  for (const path of paths) {
    const file = resolve(s.root_path,path);
    const stat = await lstat(file).catch(e=>{ if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e; });
    if (stat?.isFile()) {
      const bytes = createHash("sha256");
      for await (const chunk of createReadStream(file)) bytes.update(chunk);
      digest.update(bytes.digest());
    } else if (stat?.isSymbolicLink()) digest.update(await readlink(file));
  }
  const hash = digest.digest("hex");
  const changed = paths.filter(p=>actual.get(p)!==prior.get(p));
  if ((force && hash !== force) || (changed.length && !force)) throw new SnapshotConflict(changed,hash);
}

export async function restoreFiles(s: RunSnapshot, backup: string) {
  if (!s.post_tree_ref) throw new StoreConflict("快照尚未完成");
  const paths: string[] = JSON.parse(s.changed_files_json);
  if (!paths.length) return;
  const root = resolve(s.root_path);
  const backedUp = new Set((await git(root,["ls-tree","-r","--name-only","-z",backup,"--","."])).stdout.toString().split("\0"));
  for (const name of paths) {
    const target = resolve(root,name);
    const rel = relative(root,target);
    const invalidPart = name.split(/[\\/]/).some(part => !part || part === ".." || part === "." || part.toLowerCase() === ".git");
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || isAbsolute(name) || invalidPart)
      throw new StoreConflict("快照路径无效");
    for (let path = target; path !== root; path = dirname(path)) {
      const info = await lstat(path).catch(error => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return null;
      });
      if (path === target && info?.isDirectory() || path !== target && info && !info.isDirectory())
        throw new StoreConflict("路径类型已变化，请手动检查：" + name);
      if (path === target && info && !backedUp.has(name))
        throw new StoreConflict("当前文件未进入备份：" + name);
    }
  }
  // The post index lets restore remove run-created files even when untracked in the real index.
  await temporaryIndex(async index => {
    await git(root,["read-tree",s.post_tree_ref!],index);
    const pathFile = join(dirname(index),"paths");
    const source = new Set(names((await git(root,["ls-tree","-r","--name-only","-z",s.pre_tree_ref,"--","."])).stdout));
    const present = paths.filter(p=>source.has(p) || backedUp.has(p));
    if (!present.length) return;
    await writeFile(pathFile,present.join("\0")+"\0");
    await git(root,["restore","--worktree","--source="+s.pre_tree_ref,"--pathspec-from-file="+pathFile,"--pathspec-file-nul"],index);
  });
}
