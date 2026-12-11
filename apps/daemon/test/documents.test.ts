import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { extractDocumentFromBase64, MAX_DOC_CHARS } from "../src/documents.ts";

function buildMinimalZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const comp = deflateRawSync(entry.data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, comp);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += local.length + comp.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe("document text extraction (.md, .txt, .docx, .pdf)", () => {
  it("extracts markdown and truncates cleanly beyond MAX_DOC_CHARS", async () => {
    const longMd = "# 标题\n" + "文".repeat(MAX_DOC_CHARS + 50);
    const res = await extractDocumentFromBase64("notes/paper.md", Buffer.from(longMd, "utf8").toString("base64"));
    expect(res.name).toBe("paper.md");
    expect(res.kind).toBe("markdown");
    expect(res.truncated).toBe(true);
    expect([...res.text].length).toBe(MAX_DOC_CHARS);
    expect(res.chars).toBe([...longMd].length);
  });

  it("extracts paragraphs, tabs, and entities from valid .docx archives", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>第一段 &amp; 统计口径</w:t></w:r></w:p>
          <w:p><w:r><w:t>Table 1</w:t><w:tab/><w:t>p &lt; 0.05</w:t></w:r></w:p>
        </w:body>
      </w:document>`;
    const zip = buildMinimalZip([{ name: "word/document.xml", data: Buffer.from(xml, "utf8") }]);
    const res = await extractDocumentFromBase64("sap.docx", zip.toString("base64"));
    expect(res.kind).toBe("docx");
    expect(res.text).toContain("第一段 & 统计口径");
    expect(res.text).toContain("Table 1\tp < 0.05");
    expect(res.truncated).toBe(false);
  });

  it("rejects invalid .pdf headers, legacy .doc, and unsupported formats", async () => {
    await expect(extractDocumentFromBase64("broken.pdf", Buffer.from("not-a-pdf").toString("base64"))).rejects.toThrow(/PDF/);
    await expect(extractDocumentFromBase64("old.doc", Buffer.from("binary").toString("base64"))).rejects.toThrow(/\.docx/);
    await expect(extractDocumentFromBase64("app.exe", Buffer.from("MZ").toString("base64"))).rejects.toThrow(/暂不支持/);
  });
});
