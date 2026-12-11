import type { Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { projectFiles, sensitiveWorkspaceName } from "../project-files.ts";

const readLimit = 32 * 1024;
const editLimit = 4 * 1024 * 1024;
const path = z.string().min(1).max(4096);
const schemas = {
  list_files:z.strictObject({}),
  read_file:z.strictObject({path,start_line:z.int().positive().optional(),end_line:z.int().positive().optional()}),
  grep_files:z.strictObject({query:z.string().min(1).max(1024)}),
  write_file:z.strictObject({path,content:z.string()}),
  edit_file:z.strictObject({path,old_string:z.string().min(1),new_string:z.string()}),
};
const descriptions = {
  list_files:"List project files using relative paths (extra attached roots appear under @extra/<n>/...).",
  read_file:"Read UTF-8 text by inclusive 1-based line range (up to 32 KiB).",
  grep_files:"Find a literal string in project text files (up to 4 MiB each, first 50 matching lines).",
  write_file:"Create or replace a UTF-8 file in the workspace.",
  edit_file:"Replace an exact string occurring once in a UTF-8 file.",
};
export function workspaceTools(write:boolean) {
  return (Object.keys(schemas) as (keyof typeof schemas)[])
    .filter(name => write || (name !== "write_file" && name !== "edit_file"))
    .map(name => ({type:"function",function:{name,description:descriptions[name],parameters:z.toJSONSchema(schemas[name],{target:"draft-7"})}}));
}

function missing(e:unknown) { return (e as NodeJS.ErrnoException).code === "ENOENT"; }
async function verifyCanonical(path:string) {
  if (relative(path,await realpath(path)) !== "") throw new Error("Workspace path changed");
}
async function fileState(path:string) {
  try { return await lstat(path); }
  catch (err) { if (!missing(err)) throw err; }
}
async function target(root:string, input:string, create:boolean) {
  const parts = input.replaceAll("\\","/").split("/");
  if (parts.some(part => sensitiveWorkspaceName(part) || !part || part === "." || part === ".." || /[<>:"|?*\x00-\x1f]|[ .]$/.test(part) ||
      /^(?:\.git|con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) throw new Error("Invalid workspace path");
  let current = root;
  // Pin the canonical root and validate each component, including junctions.
  for (const [i,part] of parts.entries()) {
    current = join(current,part);
    const last = i === parts.length-1;
    let stat;
    try { stat = await lstat(current); }
    catch (err) {
      if (!missing(err) || !create) throw err;
      await verifyCanonical(dirname(current));
      if (last) return current;
      await mkdir(current);
      stat = await lstat(current);
    }
    if (stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) throw new Error("Unsafe workspace path");
    await verifyCanonical(current);
  }
  return current;
}
async function openText(root:string,input:string) {
  const file = await target(root,input,false);
  const handle = await open(file,"r");
  try {
    const held = await handle.stat();
    const checked = await lstat(await target(root,input,false));
    if (!held.isFile() || held.dev !== checked.dev || held.ino !== checked.ino) throw new Error("Workspace file changed");
    return handle;
  } catch (err) { await handle.close(); throw err; }
}

function resolveScopedRoot(root: string, extraRoots: readonly (string | null)[], rawInput: string): { baseRoot: string; relPath: string } {
  const normalized = rawInput.replaceAll("\\", "/");
  if (normalized === "@extra" || normalized.startsWith("@extra/")) {
    const m = /^@extra\/([1-9]\d*)\/(.+)$/.exec(normalized);
    if (!m) throw new Error("Invalid workspace path");
    const idx = Number(m[1]) - 1;
    const extra = extraRoots[idx];
    if (!extra) throw new Error("Invalid workspace path");
    return { baseRoot: extra, relPath: m[2]! };
  }
  return { baseRoot: root, relPath: rawInput };
}

export async function executeWorkspaceTool(root:string, write:boolean, name:string, args:unknown, signal:AbortSignal, extraRoots:readonly (string | null)[] = []) {
  signal.throwIfAborted();
  if (!isAbsolute(root) || relative(root,await realpath(root)) !== "") throw new Error("Workspace root changed");
  for (const extra of extraRoots) {
    if (!extra) continue;
    if (!isAbsolute(extra) || relative(extra, await realpath(extra)) !== "") throw new Error("Workspace root changed");
  }
  if (name === "list_files") {
    schemas.list_files.parse(args);
    const files = [...(await projectFiles(root))];
    for (const [idx, extra] of extraRoots.entries()) {
      if (!extra) continue;
      signal.throwIfAborted();
      const extraFiles = await projectFiles(extra);
      for (const f of extraFiles) files.push(`@extra/${idx + 1}/${f}`);
    }
    return JSON.stringify(files);
  }
  if (name === "read_file") {
    const {path,start_line=1,end_line=Infinity} = schemas.read_file.parse(args);
    if (start_line > end_line) throw new Error("Invalid line range");
    const scoped = resolveScopedRoot(root, extraRoots, path);
    const handle = await openText(scoped.baseRoot, scoped.relPath);
    try {
      let line = 1, size = 0;
      const chunks:Buffer[] = [];
      while (true) {
        signal.throwIfAborted();
        const buffer = Buffer.allocUnsafe(readLimit);
        const {bytesRead} = await handle.read(buffer);
        if (!bytesRead) break;
        const chunk = buffer.subarray(0,bytesRead);
        let pos = 0;
        while (pos < chunk.length && line <= end_line && size < readLimit) {
          const lf = chunk.indexOf(10,pos);
          const end = lf < 0 ? chunk.length : lf+1;
          if (line >= start_line) {
            const slice = chunk.subarray(pos, Math.min(end,pos+readLimit-size));
            chunks.push(slice); size += slice.length;
          }
          if (lf >= 0) line++;
          pos = end;
        }
        if (size === readLimit || line > end_line) break;
      }
      // Streaming decode omits a partial UTF-8 character at the byte boundary.
      return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks),{stream:size === readLimit});
    } finally { await handle.close(); }
  }
  if (name === "grep_files") {
    const {query} = schemas.grep_files.parse(args);
    const hits: {path:string;line:number;text:string}[] = [];
    const rootPairs: { dir: string; prefix: string }[] = [
      { dir: root, prefix: "" },
      ...extraRoots.flatMap((dir, idx) => (dir ? [{ dir, prefix: `@extra/${idx + 1}/` }] : [])),
    ];
    for (const { dir, prefix } of rootPairs) {
      for (const path of await projectFiles(dir)) {
        signal.throwIfAborted();
        const handle = await openText(dir,path).catch(() => null);
        if (!handle) continue;
        try {
          if ((await handle.stat()).size > editLimit) continue;
          const data = await handle.readFile({signal});
          if (data.includes(0)) continue;
          const lines = data.toString("utf8").split(/\r?\n/);
          for (const [i,line] of lines.entries()) {
            const at = line.indexOf(query);
            if (at < 0) continue;
            hits.push({path: `${prefix}${path}`,line:i+1,text:line.slice(Math.max(0,at-80),at+240)});
            if (hits.length === 50) return JSON.stringify(hits);
          }
        } finally { await handle.close(); }
      }
    }
    return JSON.stringify(hits);
  }
  if (!write || (name !== "write_file" && name !== "edit_file")) throw new Error("Tool unavailable in this mode");
  const rawRequested = path.parse((args as {path?:unknown})?.path);
  const scoped = resolveScopedRoot(root, extraRoots, rawRequested);
  const requested = scoped.relPath.replaceAll("\\","/").toLowerCase();
  if (requested.split("/").includes(".mcp.json") || ("/"+requested).includes("/.vscode/tasks.json/") || ("/"+requested).endsWith("/.vscode/tasks.json"))
    throw new Error("Protected workspace configuration");
  let content:string;
  let readVersion:Stats | undefined;
  if (name === "edit_file") {
    const edit = schemas.edit_file.parse(args);
    const handle = await openText(scoped.baseRoot, scoped.relPath);
    try {
      readVersion = await handle.stat();
      if (readVersion.size > editLimit) throw new Error("File too large to edit");
      const text = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await handle.readFile({signal}));
      const index = text.indexOf(edit.old_string);
      if (index < 0 || text.indexOf(edit.old_string,index+1) >= 0) throw new Error("Expected one exact match");
      content = text.slice(0,index)+edit.new_string+text.slice(index+edit.old_string.length);
    } finally { await handle.close(); }
  } else {
    const doc = schemas.write_file.parse(args);
    content = doc.content;
  }
  const file = await target(scoped.baseRoot, scoped.relPath, name === "write_file");
  const temp = join(dirname(file),".myai-"+randomUUID());
  const previous = readVersion ?? await fileState(file);
  const handle = await open(temp,"wx",previous?.mode ?? 0o666);
  let committed = false;
  try {
    try {
      await verifyCanonical(temp);
      await handle.writeFile(content,{signal});
    } finally { await handle.close(); }
    await verifyCanonical(dirname(file));
    const current = await fileState(file);
    if (current?.dev !== previous?.dev || current?.ino !== previous?.ino || current?.ctimeMs !== previous?.ctimeMs)
      throw new Error("Workspace file changed before save");
    signal.throwIfAborted();
    await rename(temp,file);
    committed = true;
  } finally {
    if (!committed) {
      await verifyCanonical(dirname(temp));
      await unlink(temp).catch(err => { if (!missing(err)) throw err; });
    }
  }
  return "OK";
}
