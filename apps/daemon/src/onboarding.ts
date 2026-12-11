import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export async function onboarding(env = process.env) {
  const dirs = (env.PATH ?? "").split(delimiter).map(dir => dir.replace(/^"|"$/g, "")).filter(isAbsolute);
  const extensions = process.platform === "win32" ? [".exe",".com",".cmd",".bat"] : [""];
  const tools = await Promise.all((["claude","codex","agy","git","ssh"] as const).map(async id => {
    const name = {claude:"Claude CLI", codex:"Codex CLI", agy:"Antigravity CLI", git:"Git", ssh:"SSH"}[id];
    for (const dir of dirs) for (const ext of extensions) {
      const path = join(dir, id + ext);
      try {
        if (!(await stat(path)).isFile()) continue;
        await access(path, constants.X_OK);
        return {id, name, available:true, path};
      } catch { /* Continue searching PATH. */ }
    }
    return {id, name, available:false, path:null};
  }));
  return {tools};
}
