import { inflateRawSync } from "node:zlib";
import { basename, extname } from "node:path";
import { extractText } from "unpdf";

export const MAX_DOC_BYTES = 10 * 1024 * 1024;
export const MAX_DOC_CHARS = 24_000;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_PDF_PAGES = 60;
const PDF_EXTRACT_TIMEOUT_MS = 15_000;

const TEXT_EXTENSIONS = new Set([
  ".txt", ".csv", ".tsv", ".json", ".yaml", ".yml", ".xml", ".html", ".htm",
  ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".r", ".sql",
  ".sh", ".bat", ".ps1", ".ini", ".toml", ".log", ".tex", ".bib",
]);

export type ExtractedDocument = {
  name: string;
  kind: "markdown" | "text" | "docx" | "pdf" | "pptx";
  text: string;
  chars: number;
  truncated: boolean;
};

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

function readZipEntries(buf: Buffer, match: (entryName: string) => boolean, label: string): Map<string, Buffer> {
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error(`${label} 文件格式无效或已损坏`);
  }
  let eocd = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(`${label} 缺少有效的 ZIP 目录`);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const results = new Map<string, Buffer>();
  let totalUncomp = 0;
  let pos = cdOffset;
  for (let i = 0; i < totalEntries && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const entryName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (!match(entryName)) continue;
    if (uncompSize > MAX_XML_BYTES || compSize > MAX_XML_BYTES || totalUncomp + uncompSize > MAX_XML_BYTES * 2) {
      throw new Error(`${label} 正文 XML 过大，拒绝解压`);
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`${label} 内部文件头损坏`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buf.length) throw new Error(`${label} 数据截断`);
    const slice = buf.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === 0) {
      if (slice.length > MAX_XML_BYTES || (uncompSize > 0 && slice.length !== uncompSize)) {
        throw new Error(`${label} 未压缩正文长度异常`);
      }
      data = slice;
    } else if (method === 8) {
      data = inflateRawSync(slice, { maxOutputLength: MAX_XML_BYTES });
    } else {
      throw new Error(`不支持的 ${label} 压缩方式`);
    }
    totalUncomp += data.byteLength;
    if (totalUncomp > MAX_XML_BYTES * 2) throw new Error(`${label} 解压总量超出限制`);
    results.set(entryName, data);
  }
  return results;
}

function readZipEntry(buf: Buffer, targetName: string): Buffer | null {
  return readZipEntries(buf, (name) => name === targetName, "Word (.docx)").get(targetName) ?? null;
}

function extractDrawingMlText(xml: string): string {
  const text = xml
    .replace(/<(?:[a-zA-Z_][\w.-]*:)?br[^>]*\/>/g, "\n")
    .replace(/<\/(?:[a-zA-Z_][\w.-]*:)?tr>/g, "\n")
    .replace(/<\/(?:[a-zA-Z_][\w.-]*:)?tc>/g, "\t")
    .replace(/<\/(?:[a-zA-Z_][\w.-]*:)?p>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeXmlEntities(text)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type OoxmlRel = { id: string; type: string; target: string };

function parseOoxmlRels(xml: string): OoxmlRel[] {
  const rels: OoxmlRel[] = [];
  const tagRe = /<(?:[a-zA-Z_][\w.-]*:)?Relationship\b([^>]*)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml))) {
    const attrs = m[1] ?? "";
    const id = /\bId\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    const type = /\bType\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? "";
    const target = /\bTarget\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (id && target) rels.push({ id, type, target });
  }
  return rels;
}

function resolveOoxmlTarget(basePartPath: string, target: string): string {
  const cleanTarget = target.replace(/\\/g, "/").split("#")[0]!.split("?")[0]!;
  const parts = cleanTarget.startsWith("/")
    ? cleanTarget.slice(1).split("/")
    : [...basePartPath.replace(/\\/g, "/").split("/").slice(0, -1), ...cleanTarget.split("/")];
  const out: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

function extractPptxText(buf: Buffer): { text: string; pageTruncated: boolean } {
  const rawEntries = readZipEntries(
    buf,
    (name) => {
      const norm = name.replace(/\\/g, "/").replace(/^\/+/, "");
      return (
        /^ppt\/presentation\.xml$/i.test(norm) ||
        /^ppt\/_rels\/presentation\.xml\.rels$/i.test(norm) ||
        /^ppt\/slides\/[^/]+\.xml$/i.test(norm) ||
        /^ppt\/slides\/_rels\/[^/]+\.xml\.rels$/i.test(norm) ||
        /^ppt\/notesSlides\/[^/]+\.xml$/i.test(norm)
      );
    },
    "PowerPoint (.pptx)",
  );
  const byPath = new Map<string, { path: string; xml: string }>();
  for (const [name, data] of rawEntries) {
    const norm = name.replace(/\\/g, "/").replace(/^\/+/, "");
    byPath.set(norm.toLowerCase(), { path: norm, xml: data.toString("utf8") });
  }

  const orderedSlidePaths: string[] = [];
  const presEntry = byPath.get("ppt/presentation.xml");
  const presRelsEntry = byPath.get("ppt/_rels/presentation.xml.rels");
  if (presEntry && presRelsEntry) {
    const relById = new Map<string, OoxmlRel>();
    for (const rel of parseOoxmlRels(presRelsEntry.xml)) {
      relById.set(rel.id, rel);
    }
    const seen = new Set<string>();
    const sldIdRe = /<(?:[a-zA-Z_][\w.-]*:)?sldId\b([^>]*)\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = sldIdRe.exec(presEntry.xml))) {
      const attrs = m[1] ?? "";
      const rId = /\b[a-zA-Z_][\w.-]*:id\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
      if (!rId) continue;
      const rel = relById.get(rId);
      if (!rel) continue;
      const resolved = resolveOoxmlTarget("ppt/presentation.xml", rel.target).toLowerCase();
      if (byPath.has(resolved) && !seen.has(resolved)) {
        seen.add(resolved);
        orderedSlidePaths.push(resolved);
      }
    }
  }

  if (!orderedSlidePaths.length) {
    const fallbackSlides: { key: string; num: number }[] = [];
    for (const [key] of byPath) {
      const sm = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(key);
      if (sm) fallbackSlides.push({ key, num: Number(sm[1]) });
    }
    fallbackSlides.sort((a, b) => a.num - b.num);
    for (const s of fallbackSlides) orderedSlidePaths.push(s.key);
  }

  if (!orderedSlidePaths.length) {
    throw new Error("PowerPoint (.pptx) 中未找到幻灯片正文");
  }

  const hasAnySlideRels = [...byPath.keys()].some((k) => /^ppt\/slides\/_rels\/[^/]+\.xml\.rels$/i.test(k));
  const useStrictRelsForNotes = Boolean(presEntry || hasAnySlideRels);

  const MAX_PPT_SLIDES = 100;
  const pageTruncated = orderedSlidePaths.length > MAX_PPT_SLIDES;
  const parts: string[] = [];
  for (let i = 0; i < Math.min(orderedSlidePaths.length, MAX_PPT_SLIDES); i++) {
    const slideKey = orderedSlidePaths[i]!;
    const slideEntry = byPath.get(slideKey);
    if (!slideEntry) continue;
    const body = extractDrawingMlText(slideEntry.xml);

    let noteXml: string | undefined;
    const slashIdx = slideEntry.path.lastIndexOf("/");
    const dir = slashIdx >= 0 ? slideEntry.path.slice(0, slashIdx + 1) : "";
    const file = slashIdx >= 0 ? slideEntry.path.slice(slashIdx + 1) : slideEntry.path;
    const relsKey = `${dir}_rels/${file}.rels`.toLowerCase();
    const slideRelsEntry = byPath.get(relsKey);
    if (slideRelsEntry) {
      const noteRel = parseOoxmlRels(slideRelsEntry.xml).find(
        (r) => /\/notesSlide$/i.test(r.type) || /^ppt\/notesSlides\//i.test(resolveOoxmlTarget(slideEntry.path, r.target)),
      );
      if (noteRel) {
        const noteTarget = resolveOoxmlTarget(slideEntry.path, noteRel.target).toLowerCase();
        noteXml = byPath.get(noteTarget)?.xml;
      }
    } else if (!useStrictRelsForNotes) {
      const sm = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(slideKey);
      if (sm) noteXml = byPath.get(`ppt/notesslides/notesslide${sm[1]}.xml`)?.xml;
    }

    const noteText = noteXml ? extractDrawingMlText(noteXml) : "";
    if (!body && !noteText) continue;
    const block = [`## Slide ${i + 1}`];
    if (body) block.push(body);
    if (noteText) block.push(`[演讲备注]\n${noteText}`);
    parts.push(block.join("\n"));
  }
  return { text: parts.join("\n\n").trim(), pageTruncated };
}

function extractDocxText(buf: Buffer): string {
  const xmlBuf = readZipEntry(buf, "word/document.xml");
  if (!xmlBuf) throw new Error("Word (.docx) 中未找到正文内容");
  const xml = xmlBuf.toString("utf8");
  if (!/<w:document\b/.test(xml) || !/<\/w:document>/.test(xml) || !/<w:body\b/.test(xml) || !/<\/w:body>/.test(xml)) {
    throw new Error("Word (.docx) 正文 XML 结构损坏");
  }
  const text = xml
    .replace(/<w:tab[^>]*\/>/g, "\t")
    .replace(/<w:br[^>]*\/>/g, "\n")
    .replace(/<\/w:tr>/g, "\n")
    .replace(/<\/w:tc>/g, "\t")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeXmlEntities(text)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function extractPdfText(buf: Buffer): Promise<{ text: string; pageTruncated: boolean }> {
  if (buf.length < 5 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error("PDF 文件头无效，请确认文件未损坏");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("PDF 解析超时，请精简页数后重试")), PDF_EXTRACT_TIMEOUT_MS);
  });
  let result: Awaited<ReturnType<typeof extractText>>;
  try {
    result = await Promise.race([extractText(new Uint8Array(buf), { mergePages: false }), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const pageTruncated = Array.isArray(result.text) && result.text.length > MAX_PDF_PAGES;
  const pages = Array.isArray(result.text) ? result.text.slice(0, MAX_PDF_PAGES) : [String(result.text ?? "")];
  const text = pages
    .join("\n\n")
    .replace(/\u0000/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text) {
    throw new Error("未能从 PDF 中提取到可选中文字（可能是纯扫描图片 PDF，请截图粘贴或先 OCR）");
  }
  return { text, pageTruncated };
}

export async function extractDocumentFromBase64(rawName: string, dataBase64: string): Promise<ExtractedDocument> {
  const safeName = basename(rawName.replace(/\\/g, "/")).replace(/[\r\n\0]/g, "").trim() || "document.txt";
  const ext = extname(safeName).toLowerCase();
  const buf = Buffer.from(dataBase64, "base64");
  if (!buf.length) throw new Error("文件内容为空");
  if (buf.length > MAX_DOC_BYTES) throw new Error("单个文档不能超过 10 MB");

  let kind: ExtractedDocument["kind"];
  let rawText: string;
  let pageTruncated = false;

  if (ext === ".md" || ext === ".markdown") {
    kind = "markdown";
    rawText = buf.toString("utf8").replace(/\u0000/g, "").replace(/\r\n/g, "\n").trim();
  } else if (TEXT_EXTENSIONS.has(ext)) {
    kind = "text";
    rawText = buf.toString("utf8").replace(/\u0000/g, "").replace(/\r\n/g, "\n").trim();
  } else if (ext === ".docx") {
    kind = "docx";
    rawText = extractDocxText(buf);
  } else if (ext === ".pptx") {
    kind = "pptx";
    const extracted = extractPptxText(buf);
    rawText = extracted.text;
    pageTruncated = extracted.pageTruncated;
  } else if (ext === ".pdf") {
    kind = "pdf";
    const extracted = await extractPdfText(buf);
    rawText = extracted.text;
    pageTruncated = extracted.pageTruncated;
  } else if (ext === ".doc") {
    throw new Error("暂不支持旧版 .doc 二进制格式，请在 Word 中另存为 .docx 后拖入");
  } else if (ext === ".ppt") {
    throw new Error("暂不支持旧版 .ppt 二进制格式，请在 PowerPoint / WPS 中另存为 .pptx 后拖入");
  } else {
    throw new Error(`暂不支持该文件格式（${ext || "无扩展名"}），目前支持图片、Markdown、Word (.docx)、PowerPoint (.pptx)、PDF 与常见文本/代码文件`);
  }

  if (!rawText) throw new Error("文档中未提取到有效文字内容");
  const chars = [...rawText];
  const charTruncated = chars.length > MAX_DOC_CHARS;
  const truncated = pageTruncated || charTruncated;
  const text = charTruncated ? chars.slice(0, MAX_DOC_CHARS).join("") : rawText;
  return { name: safeName, kind, text, chars: chars.length, truncated };
}
