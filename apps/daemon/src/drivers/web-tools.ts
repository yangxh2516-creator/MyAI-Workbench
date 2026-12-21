import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import net, { isIP } from "node:net";
import tls from "node:tls";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveProxyFor, type ProxyConfig } from "../network-probe.ts";

const exec = promisify(execFile);

const MAX_FETCH_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 16_000;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10_000;

export const fetchWebpageSchema = z.strictObject({
  url: z.string().min(8).max(2048),
});

export const searchWebSchema = z.strictObject({
  query: z.string().min(1).max(400),
});

export const readAttachmentImageSchema = z.strictObject({
  attachment_id: z.string().min(1).max(256),
});

export function apiExtraTools(options: { allowWebFetch: boolean; allowAttachmentRead: boolean }) {
  const tools: {
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[] = [];
  if (options.allowWebFetch) {
    tools.push({
      type: "function",
      function: {
        name: "search_web",
        description:
          "Search the public web by keyword and return up to 8 results (title, url, snippet). Use fetch_webpage to read full page content.",
        parameters: z.toJSONSchema(searchWebSchema, { target: "draft-7" }) as Record<string, unknown>,
      },
    });
    tools.push({
      type: "function",
      function: {
        name: "fetch_webpage",
        description:
          "Fetch a public HTTP/HTTPS webpage and return its extracted plain text (up to 16000 chars). Private/local/intranet addresses are blocked.",
        parameters: z.toJSONSchema(fetchWebpageSchema, { target: "draft-7" }) as Record<string, unknown>,
      },
    });
  }
  if (options.allowAttachmentRead) {
    tools.push({
      type: "function",
      function: {
        name: "read_attachment_image",
        description:
          "Load a historical image attachment from this room by its attachment_id (listed in [历史图片附件：...]) to inspect its contents or extracted text.",
        parameters: z.toJSONSchema(readAttachmentImageSchema, { target: "draft-7" }) as Record<string, unknown>,
      },
    });
  }
  return tools;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const lower = ip.trim().toLowerCase();
  if (!lower) return true;
  if (lower.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(lower.slice(7));
  }
  const kind = isIP(lower);
  if (kind === 4) {
    const parts = lower.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (kind === 6) {
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA
    if (/^fe[89ab]/.test(lower)) return true; // link-local
    if (lower.startsWith("ff")) return true; // multicast
    return false;
  }
  return true;
}

export interface PinnedPublicTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export type HostResolver = (host: string) => Promise<readonly { address: string; family?: number }[]>;

export interface PinnedHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  truncatedBytes: boolean;
}

export type PinnedRequester = (target: PinnedPublicTarget, signal: AbortSignal) => Promise<PinnedHttpResponse>;

export async function resolveAndPinPublicUrl(
  rawUrl: string,
  resolver: HostResolver = (host) => lookup(host, { all: true }),
): Promise<PinnedPublicTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are allowed");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Local or private hostnames are not allowed");
  }
  const ipKind = isIP(host);
  if (ipKind === 4 || ipKind === 6) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("Private or loopback IP addresses are not allowed");
    }
    return { url: parsed, address: host, family: ipKind };
  }
  const records = await resolver(host);
  if (!records.length) {
    throw new Error("Unable to resolve hostname");
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error("Hostname resolves to a private or reserved IP address");
    }
  }
  const primary = records[0]!;
  const family = (primary.family === 6 || isIP(primary.address) === 6 ? 6 : 4) as 4 | 6;
  return { url: parsed, address: primary.address, family };
}

export async function validatePublicUrl(rawUrl: string): Promise<URL> {
  return (await resolveAndPinPublicUrl(rawUrl)).url;
}

export type ProxyResolver = (target: { protocol: "http:" | "https:"; host: string; port: number }) => Promise<ProxyConfig | null>;

function encodeIpv6Bytes(ip: string): Buffer | null {
  const clean = ip.replace(/^\[|\]$/g, "").toLowerCase();
  const [leftRaw, rightRaw, extra] = clean.split("::");
  if (extra !== undefined) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (tok.includes(".")) {
        const octets = tok.split(".").map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push(((octets[0]! << 8) | octets[1]!), ((octets[2]! << 8) | octets[3]!));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parsePart(leftRaw ?? "");
  const right = rightRaw !== undefined ? parsePart(rightRaw) : [];
  if (!left || !right) return null;
  const totalGroups = left.length + right.length;
  if (rightRaw === undefined ? totalGroups !== 8 : totalGroups > 8) return null;
  const zeros = rightRaw === undefined ? 0 : 8 - totalGroups;
  const groups = [...left, ...new Array<number>(zeros).fill(0), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(groups[i]!, i * 2);
  return buf;
}

function openHttpProxyTunnel(
  proxy: ProxyConfig,
  destIp: string,
  destFamily: 4 | 6,
  destPort: number,
  signal: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }
    let settled = false;
    let headerBuf = Buffer.alloc(0);
    const proxyServername = isIP(proxy.host.replace(/^\[|\]$/g, "")) ? undefined : proxy.host;
    const socket: net.Socket = proxy.tls
      ? tls.connect({ host: proxy.host, port: proxy.port, ...(proxyServername ? { servername: proxyServername } : {}) })
      : net.connect({ host: proxy.host, port: proxy.port });
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { socket.destroy(); } catch { /* ignore */ }
      rejectPromise(err);
    };
    const onAbort = () => fail(signal.reason instanceof Error ? signal.reason : new Error("Proxy tunnel aborted"));
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("HTTP proxy closed before CONNECT completed"));
    const onData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf("\r\n\r\n");
      if (idx === -1) {
        if (headerBuf.length > 16_384) fail(new Error("HTTP proxy CONNECT header too large"));
        return;
      }
      const head = headerBuf.subarray(0, idx).toString("latin1");
      const firstLine = head.split("\r\n")[0] ?? "";
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(firstLine)) {
        fail(new Error(`HTTP proxy CONNECT rejected (${firstLine || "unknown"})`));
        return;
      }
      const leftover = headerBuf.subarray(idx + 4);
      settled = true;
      cleanup();
      if (leftover.length > 0) socket.unshift(leftover);
      resolvePromise(socket);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("data", onData);
    const readyEvent = proxy.tls ? "secureConnect" : "connect";
    socket.once(readyEvent, () => {
      const pinnedAuthority = destFamily === 6 ? `[${destIp}]:${destPort}` : `${destIp}:${destPort}`;
      const authLine = proxy.authHeader ? `Proxy-Authorization: ${proxy.authHeader}\r\n` : "";
      socket.write(`CONNECT ${pinnedAuthority} HTTP/1.1\r\nHost: ${pinnedAuthority}\r\n${authLine}\r\n`);
    });
  });
}

function openSocks5ProxyTunnel(
  proxy: ProxyConfig,
  destIp: string,
  destFamily: 4 | 6,
  destPort: number,
  signal: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }
    let addrPayload: Buffer;
    let atypByte: number;
    if (destFamily === 4) {
      const octets = destIp.split(".").map(Number);
      if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        rejectPromise(new Error("Invalid IPv4 address for SOCKS5 proxy"));
        return;
      }
      atypByte = 0x01;
      addrPayload = Buffer.from(octets);
    } else {
      const v6 = encodeIpv6Bytes(destIp);
      if (!v6) {
        rejectPromise(new Error("Invalid IPv6 address for SOCKS5 proxy"));
        return;
      }
      atypByte = 0x04;
      addrPayload = v6;
    }
    let settled = false;
    let stage: 0 | 1 = 0;
    let buf = Buffer.alloc(0);
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { socket.destroy(); } catch { /* ignore */ }
      rejectPromise(err);
    };
    const onAbort = () => fail(signal.reason instanceof Error ? signal.reason : new Error("SOCKS5 tunnel aborted"));
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("SOCKS5 proxy closed before CONNECT completed"));
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error("SOCKS5 proxy authentication unsupported"));
          return;
        }
        buf = buf.subarray(2);
        stage = 1;
        const req = Buffer.alloc(4 + addrPayload.length + 2);
        req[0] = 0x05;
        req[1] = 0x01; // CONNECT
        req[2] = 0x00;
        req[3] = atypByte;
        addrPayload.copy(req, 4);
        req.writeUInt16BE(destPort, 4 + addrPayload.length);
        socket.write(req);
        if (buf.length === 0) return;
      }
      if (stage === 1) {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error(`SOCKS5 proxy CONNECT failed (code ${buf[1] ?? -1})`));
          return;
        }
        const atyp = buf[3];
        let needed = 0;
        if (atyp === 0x01) needed = 4 + 4 + 2;
        else if (atyp === 0x04) needed = 4 + 16 + 2;
        else if (atyp === 0x03) {
          if (buf.length < 5) return;
          needed = 4 + 1 + buf[4]! + 2;
        } else {
          fail(new Error("SOCKS5 proxy returned invalid address type"));
          return;
        }
        if (buf.length < needed) return;
        const leftover = buf.subarray(needed);
        settled = true;
        cleanup();
        if (leftover.length > 0) socket.unshift(leftover);
        resolvePromise(socket);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("data", onData);
    socket.once("connect", () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
  });
}

export function formatWebToolError(err: unknown): string {
  if (!(err instanceof Error)) return "Web request failed";
  const msg = err.message || "";
  if (err.name === "TimeoutError" || /timed?\s*out|ETIMEDOUT/i.test(msg)) {
    return "Web request timed out";
  }
  if (/HTTP proxy|SOCKS5 proxy/i.test(msg)) {
    return "Web request rejected by proxy";
  }
  const httpStatus = /\(HTTP\s+(\d{3})\)/.exec(msg);
  if (httpStatus) {
    return `Web request failed (HTTP ${httpStatus[1]})`;
  }
  if (
    /^(Invalid URL|Only http:\/\/|URLs with embedded credentials|Local or private hostnames|Private or loopback IP|Unable to resolve hostname|Hostname resolves to a private|Too many (?:search )?redirects|Redirect .* missing Location|Unsupported content-type|Web search is disabled|Web fetch is disabled)/i.test(
      msg,
    )
  ) {
    return msg;
  }
  return "Web request connection failed";
}

export function createPinnedRequester(resolveProxy: ProxyResolver = resolveProxyFor): PinnedRequester {
  return async (target: PinnedPublicTarget, signal: AbortSignal): Promise<PinnedHttpResponse> => {
    const isHttps = target.url.protocol === "https:";
    const port = target.url.port ? Number(target.url.port) : isHttps ? 443 : 80;
    const hostname = target.url.hostname.replace(/^\[|\]$/g, "");
    const pinnedAuthority =
      target.family === 6
        ? `[${target.address}]${target.url.port ? `:${target.url.port}` : ""}`
        : `${target.address}${target.url.port ? `:${target.url.port}` : ""}`;
    const pinnedAbsoluteUrl = `${target.url.protocol}//${pinnedAuthority}${target.url.pathname}${target.url.search}`;
    const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
    const headers: Record<string, string> = {
      Host: target.url.host,
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,text/plain,application/json,text/markdown;q=0.9,*/*;q=0.5",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      "Accept-Encoding": "identity",
    };
    const proxy = await resolveProxy({ protocol: isHttps ? "https:" : "http:", host: hostname, port });
    let tunnelSocket: net.Socket | tls.TLSSocket | null = null;
    if (proxy) {
      if (proxy.kind === "socks") {
        const rawSock = await openSocks5ProxyTunnel(proxy, target.address, target.family, port, reqSignal);
        tunnelSocket = isHttps
          ? tls.connect({ socket: rawSock, servername: hostname })
          : rawSock;
      } else if (isHttps) {
        const rawSock = await openHttpProxyTunnel(proxy, target.address, target.family, port, reqSignal);
        tunnelSocket = tls.connect({ socket: rawSock, servername: hostname });
      }
    }

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const finishErr = (err: unknown) => {
        if (settled) return;
        settled = true;
        if (tunnelSocket) {
          try { tunnelSocket.destroy(); } catch { /* ignore */ }
        }
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      };
      let req: ClientRequest;
      if (tunnelSocket) {
        const sock = tunnelSocket;
        req = isHttps
          ? httpsRequest({
              method: "GET",
              path: target.url.pathname + target.url.search,
              headers,
              createConnection: () => sock,
              signal: reqSignal,
            })
          : httpRequest({
              method: "GET",
              path: target.url.pathname + target.url.search,
              headers,
              createConnection: () => sock,
              signal: reqSignal,
            });
      } else if (proxy && proxy.kind === "http" && !isHttps) {
        const proxyReqOpts = {
          host: proxy.host,
          port: proxy.port,
          method: "GET",
          path: pinnedAbsoluteUrl,
          headers: {
            ...headers,
            ...(proxy.authHeader ? { "Proxy-Authorization": proxy.authHeader } : {}),
          },
          agent: false,
          signal: reqSignal,
        };
        const proxyServername = isIP(proxy.host.replace(/^\[|\]$/g, "")) ? undefined : proxy.host;
        req = proxy.tls
          ? httpsRequest({ ...proxyReqOpts, ...(proxyServername ? { servername: proxyServername } : {}) })
          : httpRequest(proxyReqOpts);
      } else {
        req = isHttps
          ? httpsRequest({
              host: target.address,
              family: target.family,
              port,
              method: "GET",
              path: target.url.pathname + target.url.search,
              headers,
              servername: hostname,
              signal: reqSignal,
            })
          : httpRequest({
              host: target.address,
              family: target.family,
              port,
              method: "GET",
              path: target.url.pathname + target.url.search,
              headers,
              signal: reqSignal,
            });
      }
      req.on("error", finishErr);
      req.on("response", (res) => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          res.resume();
          if (!settled) {
            settled = true;
            resolvePromise({ status, headers: res.headers, body: Buffer.alloc(0), truncatedBytes: false });
          }
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let truncatedBytes = false;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (total + buf.byteLength > MAX_FETCH_BYTES) {
            chunks.push(buf.subarray(0, MAX_FETCH_BYTES - total));
            total = MAX_FETCH_BYTES;
            truncatedBytes = true;
            res.destroy();
            if (!settled) {
              settled = true;
              resolvePromise({ status, headers: res.headers, body: Buffer.concat(chunks, total), truncatedBytes });
            }
            return;
          }
          chunks.push(buf);
          total += buf.byteLength;
        });
        res.on("end", () => {
          if (!settled) {
            settled = true;
            resolvePromise({ status, headers: res.headers, body: Buffer.concat(chunks, total), truncatedBytes });
          }
        });
        res.on("error", (err) => {
          if (!truncatedBytes) finishErr(err);
        });
      });
      req.end();
    });
  };
}

const defaultPinnedRequest = createPinnedRequester();

export function extractTextFromHtml(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const decode = (s: string) =>
    s
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&#(\d+);/g, (_m, n) => {
        const code = Number(n);
        return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
      });
  const title = titleMatch ? decode(titleMatch[1]!.replace(/\s+/g, " ").trim()) : "";
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|template|title)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|br|hr)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decode(cleaned)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return { title, text };
}

export function parseSearchResultsHtml(html: string, maxResults = 8): { title: string; url: string; snippet: string }[] {
  const decode = (s: string) =>
    s
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&#(\d+);/g, (_m, n) => {
        const code = Number(n);
        return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
      })
      .replace(/\s+/g, " ")
      .trim();

  const unwrapUrl = (rawHref: string): string => {
    const cleaned = decode(rawHref).trim();
    const withProto = cleaned.startsWith("//") ? `https:${cleaned}` : cleaned;
    try {
      const u = new URL(withProto, "https://html.duckduckgo.com");
      const uddg = u.searchParams.get("uddg");
      if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
      return /^https?:\/\//i.test(u.toString()) ? u.toString() : "";
    } catch {
      return "";
    }
  };

  const results: { title: string; url: string; snippet: string }[] = [];
  const linkRe = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const matches: { href: string; title: string; index: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html))) {
    matches.push({ href: m[1] ?? "", title: decode(m[2] ?? ""), index: m.index });
  }
  for (let i = 0; i < matches.length && results.length < maxResults; i++) {
    const cur = matches[i]!;
    const nextIdx = matches[i + 1]?.index ?? html.length;
    const block = html.slice(cur.index, Math.min(nextIdx, cur.index + 3000));
    const snipMatch = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(block);
    const url = unwrapUrl(cur.href);
    if (!url || !cur.title) continue;
    results.push({
      title: cur.title,
      url,
      snippet: snipMatch ? decode(snipMatch[1] ?? "") : "",
    });
  }
  return results;
}

export function parseBingSearchResultsHtml(html: string, maxResults = 8): { title: string; url: string; snippet: string }[] {
  const decode = (s: string) =>
    s
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&#(\d+);/g, (_m, n) => {
        const code = Number(n);
        return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
      })
      .replace(/\s+/g, " ")
      .trim();

  const unwrapBingUrl = (rawHref: string): string => {
    const cleaned = decode(rawHref).trim();
    if (!/^https?:\/\//i.test(cleaned)) return "";
    try {
      const u = new URL(cleaned);
      if (u.hostname.endsWith("bing.com") && u.pathname.startsWith("/ck/")) {
        const enc = u.searchParams.get("u");
        if (enc && enc.startsWith("a1")) {
          const b64 = enc.slice(2).replace(/-/g, "+").replace(/_/g, "/");
          const decoded = Buffer.from(b64, "base64").toString("utf8");
          if (/^https?:\/\//i.test(decoded)) return decoded;
        }
      }
      return u.toString();
    } catch {
      return "";
    }
  };

  const results: { title: string; url: string; snippet: string }[] = [];
  const blockRe = /<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) && results.length < maxResults) {
    const block = m[1] ?? "";
    const linkMatch = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(block);
    if (!linkMatch) continue;
    const url = unwrapBingUrl(linkMatch[1] ?? "");
    const title = decode(linkMatch[2] ?? "");
    if (!url || !title) continue;
    const pMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    results.push({
      title,
      url,
      snippet: pMatch ? decode(pMatch[1] ?? "") : "",
    });
  }
  return results;
}

async function fetchSearchHtml(
  initialUrl: string,
  signal: AbortSignal,
  resolveHost: HostResolver | undefined,
  doRequest: PinnedRequester,
): Promise<string> {
  let target = await resolveAndPinPublicUrl(initialUrl, resolveHost);
  let response: PinnedHttpResponse | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    signal.throwIfAborted();
    response = await doRequest(target, signal);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const rawLoc = response.headers.location;
      const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      if (!location) throw new Error(`Search redirect (HTTP ${response.status}) missing Location header`);
      if (hop === MAX_REDIRECTS) throw new Error("Too many search redirects");
      target = await resolveAndPinPublicUrl(new URL(location, target.url).toString(), resolveHost);
      continue;
    }
    break;
  }
  if (!response || response.status < 200 || response.status >= 300) {
    throw new Error(`Web search failed (HTTP ${response?.status ?? 0})`);
  }
  return response.body.toString("utf8");
}

export async function searchWeb(
  rawQuery: string,
  signal: AbortSignal,
  deps?: { resolve?: HostResolver; request?: PinnedRequester; resolveProxy?: ProxyResolver },
): Promise<string> {
  const { query } = searchWebSchema.parse({ query: rawQuery });
  const trimmed = query.trim();
  const resolveHost = deps?.resolve;
  const doRequest = deps?.request ?? (deps?.resolveProxy ? createPinnedRequester(deps.resolveProxy) : defaultPinnedRequest);
  const providers: { name: string; url: string; parse: (html: string, max: number) => { title: string; url: string; snippet: string }[] }[] = [
    {
      name: "duckduckgo",
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(trimmed)}`,
      parse: parseSearchResultsHtml,
    },
    {
      name: "bing",
      url: `https://cn.bing.com/search?q=${encodeURIComponent(trimmed)}`,
      parse: parseBingSearchResultsHtml,
    },
  ];
  let lastError: Error | null = null;
  for (const provider of providers) {
    signal.throwIfAborted();
    try {
      const html = await fetchSearchHtml(provider.url, signal, resolveHost, doRequest);
      const results = provider.parse(html, 8);
      if (results.length > 0) {
        return JSON.stringify({ query: trimmed, engine: provider.name, results });
      }
    } catch (err) {
      signal.throwIfAborted();
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (lastError) throw lastError;
  return JSON.stringify({
    query: trimmed,
    results: [],
    note: "未检索到结果，可尝试更换英文/中文关键词或直接提供网址使用 fetch_webpage",
  });
}

export async function fetchWebpage(
  rawUrl: string,
  signal: AbortSignal,
  deps?: { resolve?: HostResolver; request?: PinnedRequester; resolveProxy?: ProxyResolver },
): Promise<string> {
  const parsedArgs = fetchWebpageSchema.parse({ url: rawUrl });
  const resolveHost = deps?.resolve;
  const doRequest = deps?.request ?? (deps?.resolveProxy ? createPinnedRequester(deps.resolveProxy) : defaultPinnedRequest);
  let target = await resolveAndPinPublicUrl(parsedArgs.url, resolveHost);
  let response: PinnedHttpResponse | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    signal.throwIfAborted();
    response = await doRequest(target, signal);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const rawLoc = response.headers.location;
      const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      if (!location) throw new Error(`Redirect (HTTP ${response.status}) missing Location header`);
      if (hop === MAX_REDIRECTS) throw new Error("Too many redirects");
      target = await resolveAndPinPublicUrl(new URL(location, target.url).toString(), resolveHost);
      continue;
    }
    break;
  }
  if (!response) throw new Error("No response received");
  if (response.status < 200 || response.status >= 300) {
    return JSON.stringify({ url: target.url.toString(), status: response.status, error: `HTTP ${response.status}` });
  }
  const rawCt = response.headers["content-type"];
  const contentType = (Array.isArray(rawCt) ? rawCt[0] : rawCt ?? "text/plain").toLowerCase();
  const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
  const isText =
    isHtml ||
    contentType.startsWith("text/") ||
    contentType.includes("json") ||
    contentType.includes("xml") ||
    contentType.includes("javascript");
  if (!isText) {
    return JSON.stringify({
      url: target.url.toString(),
      status: response.status,
      error: `Unsupported content-type: ${contentType}`,
    });
  }
  const rawText = response.body.toString("utf8");
  let title = "";
  let text = rawText;
  if (isHtml) {
    const extracted = extractTextFromHtml(rawText);
    title = extracted.title;
    text = extracted.text;
  }
  const truncated = response.truncatedBytes || text.length > MAX_TEXT_CHARS;
  const clipped = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) + "\n…（已截断）" : text;
  return JSON.stringify({
    url: target.url.toString(),
    status: response.status,
    ...(title ? { title } : {}),
    truncated,
    content: clipped,
  });
}

export function isTextOnlyApiModel(baseUrl: string, model: string): boolean {
  const lowerUrl = baseUrl.toLowerCase();
  const lowerModel = model.toLowerCase();
  if (lowerUrl.includes("api.deepseek.com")) {
    return !/vl|vision|omni/i.test(lowerModel);
  }
  if (/^deepseek-(?:chat|reasoner|coder|v3|r1)/i.test(lowerModel)) {
    return true;
  }
  return false;
}

const ocrCache = new Map<string, string | null>();
const MAX_OCR_CACHE = 64;

export async function extractImageTextOcr(imagePath: string, signal?: AbortSignal): Promise<string | null> {
  if (!imagePath) return null;
  if (ocrCache.has(imagePath)) return ocrCache.get(imagePath) ?? null;
  if (process.platform !== "win32" || process.env.VITEST) {
    return null;
  }
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Runtime.WindowsRuntime",
    "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    "function Await($WinRtTask, $ResultType) { $asTask = $asTaskGeneric.MakeGenericMethod($ResultType); $netTask = $asTask.Invoke($null, @($WinRtTask)); $netTask.Wait(-1) | Out-Null; $netTask.Result }",
    "[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null",
    "[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null",
    "[Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null",
    "$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:MYAI_OCR_PATH)) ([Windows.Storage.StorageFile])",
    "$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])",
    "$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])",
    "$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])",
    "$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()",
    "if ($null -eq $engine) { exit 0 }",
    "$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Write-Output $result.Text",
  ].join("; ");
  try {
    const { stdout } = await exec(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      {
        timeout: 8000,
        windowsHide: true,
        signal,
        env: { ...process.env, MYAI_OCR_PATH: imagePath },
        maxBuffer: 1024 * 1024,
      },
    );
    const cleaned = stdout.trim();
    const result = cleaned ? cleaned.slice(0, 8000) : null;
    if (ocrCache.size >= MAX_OCR_CACHE) {
      const oldest = ocrCache.keys().next().value;
      if (oldest !== undefined) ocrCache.delete(oldest);
    }
    ocrCache.set(imagePath, result);
    return result;
  } catch {
    return null;
  }
}
