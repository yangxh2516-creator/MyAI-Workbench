import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

const WINDOWS_ABS_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;
const POSIX_ABS_PATH = /^\/(?!\/)[^\x00-\x1f\\]+$/;
const UNSAFE_CMD_CHARS = /[&|<>^%!"\x00-\x1f]/;

/** Matches @myai/shared LocalCommandSchema for local string executables. */
export function isValidLocalExeCommand(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (UNSAFE_CMD_CHARS.test(trimmed)) return false;
  if (platform === "win32") {
    return WINDOWS_ABS_PATH.test(trimmed) && /\.exe$/i.test(trimmed);
  }
  return POSIX_ABS_PATH.test(trimmed) && !/\.(?:cmd|bat)$/i.test(trimmed) && !trimmed.split("/").includes("..");
}

function standardCliDirs(name: string, platform: NodeJS.Platform = process.platform): string[] {
  const home = homedir();
  if (platform !== "win32") {
    return [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      join(home, ".local", "bin"),
      join(home, ".npm-global", "bin"),
    ];
  }
  const localAppData = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const extra: string[] = [join(home, ".local", "bin")];
  if (name === "codex") extra.push(join(localAppData, "Programs", "OpenAI", "Codex", "bin"));
  if (name === "claude") extra.push(join(localAppData, "Programs", "claude"));
  if (name === "agy") extra.push(join(localAppData, "Programs", "Antigravity"));
  return extra;
}

export async function findValidExeOnPath(
  name: string,
  pathEnv?: string,
): Promise<string | null> {
  if (process.platform !== "win32" && process.platform !== "darwin") return null;
  const fromPath = (pathEnv ?? process.env.PATH ?? "")
    .split(delimiter)
    .map(d => d.replace(/^"|"$/g, "").trim())
    .filter(Boolean);
  const dirs = [...fromPath, ...(pathEnv === undefined ? standardCliDirs(name) : [])].filter(isAbsolute);
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const dir of dirs) {
    const candidate = join(dir, name + suffix);
    if (!isValidLocalExeCommand(candidate)) continue;
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { /* skip missing or non-executable candidate */ }
  }
  return null;
}

export async function buildInitialPackagedConfig(profile: string, pathEnv?: string) {
  const [claudeCmd, codexCmd, agyCmd] = await Promise.all([
    findValidExeOnPath("claude", pathEnv),
    findValidExeOnPath("codex", pathEnv),
    findValidExeOnPath("agy", pathEnv),
  ]);
  const agents: Record<string, unknown> = {
    ...(claudeCmd ? { claude: { label: "Claude", driver: "claude", transport: { kind: "local" }, command: claudeCmd } } : {}),
    ...(codexCmd ? { codex: { label: "Codex", driver: "codex", transport: { kind: "local" }, command: codexCmd } } : {}),
    ...(agyCmd ? { gemini: { label: "Gemini", driver: "gemini", transport: { kind: "local" }, command: agyCmd } } : {}),
    deepseek: {
      label: "DeepSeek",
      driver: "openai-api",
      transport: { kind: "api", baseUrl: "https://api.deepseek.com" },
      defaultModel: "deepseek-flash",
      apiKeyEnv: "DEEPSEEK_API_KEY",
    },
  };
  return { server: { host: "127.0.0.1", port: 8300 }, dataDir: join(profile, "data"), agents };
}
