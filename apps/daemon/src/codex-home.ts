import { exec, localCommand, type LocalCommand } from "./drivers/spawn.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";

// One persistent profile per OS user, independent of desktop and of movable workspaces.
export function codexHome() {
  const path = process.env.MYAI_CODEX_HOME || join(homedir(), ".myai-codex");
  if (!isAbsolute(path)) throw new Error("MYAI_CODEX_HOME must be an absolute path");
  return normalize(path);
}

// Separate profile for API-key billing so ChatGPT subscription login and threads stay untouched.
export function codexApiHome() {
  const path = process.env.MYAI_CODEX_API_HOME || join(homedir(), ".myai-codex-api");
  if (!isAbsolute(path)) throw new Error("MYAI_CODEX_API_HOME must be an absolute path");
  return normalize(path);
}

function cleanCodexEnv(base: NodeJS.ProcessEnv, home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env = { ...base };
  // Windows environment names are case-insensitive. Do not inherit a separate
  // desktop SQLite directory or stray OPENAI_API_KEY into subscription mode.
  for (const key of Object.keys(env)) {
    if (/^(?:CODEX_(?:HOME|SQLITE_HOME|THREAD_ID)|OPENAI_API_KEY)$/i.test(key)) delete env[key];
  }
  return { ...env, CODEX_HOME: home };
}

export function codexEnv(base: NodeJS.ProcessEnv) {
  return cleanCodexEnv(base, codexHome());
}

export function syncCodexApiAuth(apiKey?: string) {
  const home = codexApiHome();
  const authPath = join(home, "auth.json");
  if (!apiKey) {
    try { unlinkSync(authPath); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return;
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const temp = authPath + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: apiKey }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, authPath);
  } finally {
    try { unlinkSync(temp); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

export function codexApiEnv(base: NodeJS.ProcessEnv, apiKey: string) {
  syncCodexApiAuth(apiKey);
  return cleanCodexEnv(base, codexApiHome());
}

// CLI versions may report a signed-out profile on stderr with exit code 1.
export async function codexLogin(command: LocalCommand, env: NodeJS.ProcessEnv) {
  const call = localCommand(command, ["login", "status"]);
  const signedOut = /not logged in|logged out|unauthenticated/i;
  const result = await exec(call.file, call.args, { timeout: 5000, windowsHide: true, env })
    .catch((err: { stdout?: string; stderr?: string }) => {
      if (signedOut.test([err.stdout, err.stderr].join(" "))) return { stdout: "Not logged in", stderr: "" };
      throw err;
    });
  const lines = [result.stdout, result.stderr].join("\n").split(/\r?\n/);
  if (lines.some(line => signedOut.test(line))) return { status: "logged_out", line: "Not logged in" } as const;
  const line = lines.find(line => /^\s*(?:logged in|api key configured)\b/i.test(line));
  if (!line) throw new Error("Unrecognized Codex login status");
  return { status: "ok", line } as const;
}
