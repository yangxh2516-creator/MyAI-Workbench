import { execFile } from "node:child_process";
import net from "node:net";
import tls from "node:tls";
import type { AgentConfig } from "./config.ts";

export interface NetworkProbeResult {
  network_ok: boolean | null;
  network_error: string | null;
}

interface TargetEndpoint {
  protocol: "http:" | "https:";
  host: string;
  port: number;
}

export interface ProxyConfig {
  kind: "http" | "socks";
  host: string;
  port: number;
  tls?: boolean;
  authHeader?: string;
}

const PROBE_TIMEOUT_MS = 2500;
const WIN_PROXY_CACHE_MS = 5000;

let cachedWinProxy: { at: number; enable: boolean; server: string; override: string } | null = null;

function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.startsWith("127.");
}

function resolveTarget(agent: AgentConfig): TargetEndpoint | null {
  let rawUrl: string | undefined;
  if (agent.transport.kind === "api") {
    rawUrl = agent.transport.baseUrl;
  } else if (agent.transport.kind === "local") {
    if (agent.driver === "claude") {
      rawUrl = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
    } else if (agent.driver === "codex") {
      rawUrl = process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE || "https://api.openai.com";
    } else if (agent.driver === "gemini") {
      rawUrl = process.env.GOOGLE_GEMINI_BASE_URL || "https://generativelanguage.googleapis.com";
    }
  } else {
    return null;
  }
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    if (!Number.isFinite(port) || port <= 0) return null;
    return { protocol: u.protocol, host: u.hostname, port };
  } catch {
    return null;
  }
}

function matchesBypass(host: string, bypassList: string): boolean {
  const lower = host.toLowerCase();
  const entries = bypassList
    .split(/[;,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const entry of entries) {
    if (entry === "*") return true;
    if (entry === "<local>" && !lower.includes(".")) return true;
    const clean = entry.replace(/^\*\./, ".").replace(/^\./, "");
    if (!clean) continue;
    if (lower === clean || lower.endsWith("." + clean)) return true;
  }
  return false;
}

function parseProxySpec(raw: string, scheme: "http:" | "https:"): ProxyConfig | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let selected = trimmed;
  if (trimmed.includes("=") && !trimmed.includes("://")) {
    const map = new Map<string, string>();
    for (const part of trimmed.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) map.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim());
    }
    const want = scheme === "https:" ? "https" : "http";
    selected = map.get(want) ?? map.get("http") ?? map.get("socks") ?? "";
    if (!selected) return null;
    if (map.get("socks") === selected && !selected.includes("://")) {
      selected = "socks5://" + selected;
    }
  }
  const withScheme = selected.includes("://") ? selected : "http://" + selected;
  try {
    const u = new URL(withScheme);
    const kind = u.protocol.startsWith("socks") ? "socks" : "http";
    const isHttpsProxy = u.protocol === "https:";
    const port = u.port ? Number(u.port) : kind === "socks" ? 1080 : isHttpsProxy ? 443 : 80;
    if (!u.hostname || !Number.isFinite(port) || port <= 0) return null;
    const authHeader =
      kind === "http" && (u.username || u.password)
        ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}`
        : undefined;
    return { kind, host: u.hostname, port, ...(isHttpsProxy ? { tls: true } : {}), ...(authHeader ? { authHeader } : {}) };
  } catch {
    return null;
  }
}

function readWindowsSystemProxy(): Promise<{ enable: boolean; server: string; override: string }> {
  const now = Date.now();
  if (cachedWinProxy && now - cachedWinProxy.at < WIN_PROXY_CACHE_MS) {
    return Promise.resolve({
      enable: cachedWinProxy.enable,
      server: cachedWinProxy.server,
      override: cachedWinProxy.override,
    });
  }
  return new Promise((resolve) => {
    execFile(
      "reg.exe",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { timeout: 600, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({ enable: false, server: "", override: "" });
          return;
        }
        const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/im.exec(stdout);
        const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/im.exec(stdout);
        const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+)$/im.exec(stdout);
        const result = {
          enable: enableMatch ? parseInt(enableMatch[1]!, 16) === 1 : false,
          server: serverMatch ? serverMatch[1]!.trim() : "",
          override: overrideMatch ? overrideMatch[1]!.trim() : "",
        };
        cachedWinProxy = { at: Date.now(), ...result };
        resolve(result);
      },
    );
  });
}

export async function resolveProxyFor(target: TargetEndpoint): Promise<ProxyConfig | null> {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || "";
  if (noProxy && matchesBypass(target.host, noProxy)) return null;

  const envProxy =
    target.protocol === "https:"
      ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy;
  if (envProxy) {
    return parseProxySpec(envProxy, target.protocol);
  }

  if (process.platform === "win32") {
    const win = await readWindowsSystemProxy();
    if (win.enable && win.server && !matchesBypass(target.host, win.override)) {
      return parseProxySpec(win.server, target.protocol);
    }
  }
  return null;
}

function probeDirect(target: TargetEndpoint, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const socket =
      target.protocol === "https:"
        ? tls.connect({ host: target.host, port: target.port, servername: target.host, rejectUnauthorized: false }, () => done(true))
        : net.connect({ host: target.host, port: target.port }, () => done(true));
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    socket.once("error", () => done(false));
  });
}

export function probeViaHttpProxy(proxy: ProxyConfig, target: TargetEndpoint, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const hostClean = proxy.host.replace(/^\[|\]$/g, "");
    const proxyServername = net.isIP(hostClean) ? undefined : hostClean;
    const writeConnect = () => {
      const authLine = proxy.authHeader ? `Proxy-Authorization: ${proxy.authHeader}\r\n` : "";
      socket.write(`CONNECT ${target.host}:${target.port} HTTP/1.1\r\nHost: ${target.host}:${target.port}\r\n${authLine}\r\n`);
    };
    const socket: net.Socket = proxy.tls
      ? tls.connect({ host: proxy.host, port: proxy.port, ...(proxyServername ? { servername: proxyServername } : {}) }, writeConnect)
      : net.connect({ host: proxy.host, port: proxy.port }, writeConnect);
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      if (buf.includes("\r\n")) {
        const firstLine = buf.split("\r\n")[0] ?? "";
        done(/^HTTP\/1\.[01]\s+200\b/i.test(firstLine));
      }
    });
    socket.once("error", () => done(false));
    socket.once("close", () => done(false));
  });
}

export function probeViaSocks5Proxy(proxy: ProxyConfig, target: TargetEndpoint, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let stage: "greeting" | "connect" = "greeting";
    let buf: Buffer = Buffer.alloc(0);
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const hostBuf = Buffer.from(target.host, "utf8");
    if (hostBuf.length === 0 || hostBuf.length > 255) {
      resolve(false);
      return;
    }
    const socket = net.connect({ host: proxy.host, port: proxy.port }, () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          done(false);
          return;
        }
        buf = buf.subarray(2);
        stage = "connect";
        const req = Buffer.alloc(7 + hostBuf.length);
        req[0] = 0x05;
        req[1] = 0x01; // CONNECT
        req[2] = 0x00;
        req[3] = 0x03; // DOMAINNAME
        req[4] = hostBuf.length;
        hostBuf.copy(req, 5);
        req.writeUInt16BE(target.port, 5 + hostBuf.length);
        socket.write(req);
      }
      if (stage === "connect" && buf.length >= 2) {
        done(buf[0] === 0x05 && buf[1] === 0x00);
      }
    });
    socket.once("error", () => done(false));
    socket.once("close", () => done(false));
  });
}

export async function probeAgentNetwork(agent: AgentConfig): Promise<NetworkProbeResult> {
  if (process.env.VITEST === "true" || process.env.MYAI_DISABLE_NETWORK_PROBE === "1") {
    return { network_ok: null, network_error: null };
  }
  if (agent.enabled === false) {
    return { network_ok: null, network_error: null };
  }
  const target = resolveTarget(agent);
  if (!target) return { network_ok: null, network_error: null };
  if (isLoopback(target.host)) return { network_ok: true, network_error: null };

  const proxy = await resolveProxyFor(target);
  const reachable = proxy
    ? proxy.kind === "http"
      ? await probeViaHttpProxy(proxy, target, PROBE_TIMEOUT_MS)
      : await probeViaSocks5Proxy(proxy, target, PROBE_TIMEOUT_MS)
    : await probeDirect(target, PROBE_TIMEOUT_MS);

  return reachable
    ? { network_ok: true, network_error: null }
    : {
        network_ok: false,
        network_error: `无法连接 ${target.host}，请检查网络或系统代理`,
      };
}
