import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Config } from "./config.ts";

export function canonicalPath(path:string):string {
  const absolute = resolve(path);
  try { return realpathSync.native(absolute); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    if (lstatSync(absolute,{throwIfNoEntry:false})) throw new Error("无效的链接路径");
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonicalPath(parent),basename(absolute));
  }
}
export function containsPath(parent:string,child:string) {
  const rel = relative(parent,child);
  return rel !== ".." && !rel.startsWith(".."+sep) && !isAbsolute(rel);
}
export function overlap(a:string,b:string) { return containsPath(a,b) || containsPath(b,a); }
export function checkWorkspace(root:string | null | undefined,config:Config) {
  if (!root) return;
  const path = canonicalPath(root);
  const protectedPaths = [canonicalPath(config.dataDir)];
  if (config.configFile) protectedPaths.push(canonicalPath(dirname(config.configFile)),dirname(canonicalPath(config.configFile)));
  if (protectedPaths.some(p => overlap(p,path))) throw new Error("工作目录与 MyAI 配置或数据目录重叠");
}
