export interface PathMapping {
  win: string;
  remote: string;
}

type Direction = "toRemote" | "toWindows";

function slash(path: string) {
  return path.replaceAll("\\", "/");
}

function roots(mapping: PathMapping, direction: Direction) {
  const win = slash(mapping.win).replace(/\/+$/, "");
  const remote = mapping.remote.replace(/\/+$/, "");
  return direction === "toRemote" ? { from: win, to: remote } : { from: remote, to: win };
}

function convert(path: string, mappings: readonly PathMapping[], direction: Direction) {
  const windows = direction === "toRemote";
  const normalized = windows ? slash(path) : path;
  const candidates = mappings.map(mapping => roots(mapping, direction)).sort((a, b) => b.from.length - a.from.length);
  for (const { from, to } of candidates) {
    const prefix = normalized.slice(0, from.length);
    if (windows ? prefix.toLowerCase() !== from.toLowerCase() : prefix !== from) continue;
    const rest = normalized.slice(from.length);
    if (rest && !rest.startsWith("/")) continue;
    if (!rest && windows && /^[a-z]:$/i.test(normalized)) continue; // Drive-relative, e.g. F:
    const joined = to + rest || "/";
    if (windows) return joined;
    return (/^[a-z]:$/i.test(joined) ? joined + "/" : joined).replaceAll("/", "\\");
  }
}

export function toRemotePath(path: string, mappings: readonly PathMapping[]) {
  return convert(path, mappings, "toRemote") ?? path;
}

export function toWindowsPath(path: string, mappings: readonly PathMapping[]) {
  return convert(path, mappings, "toWindows") ?? path;
}

export function requireRemotePath(rootPath: string, mappings: readonly PathMapping[], agentLabel?: string) {
  const result = convert(rootPath, mappings, "toRemote");
  if (result === undefined) {
    const who = agentLabel?.trim() || "远端引擎";
    throw new Error(
      `${who} 尚未启动。MyAI 找不到 ${rootPath} 对应的远端目录，请检查当前 ${who} 引擎的 SSH 路径映射，然后重试。`,
    );
  }
  return result;
}

// Quoted paths may contain whitespace. Bare paths end at whitespace or prose delimiters.
// Match whole absolute tokens so an unmapped path cannot be rewritten halfway through.
export function mapPathsInText(text: string, mappings: readonly PathMapping[], direction: Direction) {
  const start = direction === "toRemote" ? String.raw`(?:[a-zA-Z]:[\\/]|[\\/]{2})` : "/";
  const boundary = String.raw`(?<![^\s(\[{=,;：，。；、（【‘“'\x22\x60])`;
  const bare = String.raw`[^\s<>\x22'\x60,;()\[\]{}，。；、（）【】“”‘’]*`;
  const token = new RegExp(`${boundary}(?:([\x22'\x60])(${start}[^\r\n]*?)\\1|(${start}${bare}))`, "gu");
  return text.replace(token, (original, quote: string | undefined, quoted: string | undefined, plain: string) => {
    const path = quoted ?? plain;
    const mapped = convert(path, mappings, direction);
    return mapped === undefined ? original : (quote ?? "") + mapped + (quote ?? "");
  });
}
