import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { z } from "zod";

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

function defaultPinnedRequest(target: PinnedPublicTarget, signal: AbortSignal): Promise<PinnedHttpResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const isHttps = target.url.protocol === "https:";
    const port = target.url.port ? Number(target.url.port) : isHttps ? 443 : 80;
    const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
    const headers: Record<string, string> = {
      Host: target.url.host,
      "User-Agent": "MyAI-Agent/1.0 (Local Assistant)",
      Accept: "text/html,application/xhtml+xml,text/plain,application/json,text/markdown;q=0.9,*/*;q=0.5",
      "Accept-Encoding": "identity",
    };
    let settled = false;
    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      rejectPromise(err instanceof Error ? err : new Error(String(err)));
    };
    const req = isHttps
      ? httpsRequest({
          host: target.address,
          family: target.family,
          port,
          method: "GET",
          path: target.url.pathname + target.url.search,
          headers,
          servername: target.url.hostname.replace(/^\[|\]$/g, ""),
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
}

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

export async function searchWeb(
  rawQuery: string,
  signal: AbortSignal,
  deps?: { resolve?: HostResolver; request?: PinnedRequester },
): Promise<string> {
  const { query } = searchWebSchema.parse({ query: rawQuery });
  const resolveHost = deps?.resolve;
  const doRequest = deps?.request ?? defaultPinnedRequest;
  let target = await resolveAndPinPublicUrl(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query.trim())}`,
    resolveHost,
  );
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
  const html = response.body.toString("utf8");
  const results = parseSearchResultsHtml(html, 8);
  return JSON.stringify({
    query: query.trim(),
    results,
    ...(results.length === 0 ? { note: "未检索到结果，可尝试更换英文/中文关键词或直接提供网址使用 fetch_webpage" } : {}),
  });
}

export async function fetchWebpage(
  rawUrl: string,
  signal: AbortSignal,
  deps?: { resolve?: HostResolver; request?: PinnedRequester },
): Promise<string> {
  const parsedArgs = fetchWebpageSchema.parse({ url: rawUrl });
  const resolveHost = deps?.resolve;
  const doRequest = deps?.request ?? defaultPinnedRequest;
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
