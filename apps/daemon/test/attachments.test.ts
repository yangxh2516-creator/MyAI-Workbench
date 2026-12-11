import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyWorkAttachments,
  deleteWorkAttachments,
  extractAttachmentIds,
  readAttachment,
  reconcileWorkAttachmentsOnStartup,
  replaceAttachmentLinks,
  saveAttachment,
  stageDeleteWorkAttachments,
} from "../src/attachments.ts";
import { OpenAiDriver } from "../src/drivers/openai.ts";
import { addPresets, loadConfig } from "../src/config.ts";

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Minimal valid 1x1 PNG header + body bytes
const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString("base64");

describe("image attachments storage, magic validation, and multimodal dispatch", () => {
  it("saves valid PNG, rejects mismatched magic bytes, and resolves markdown links", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-att-"));
    tempDirs.push(dir);

    const saved = saveAttachment(dir, "w1", {
      name: "screen.png",
      mime: "image/png",
      data_base64: `data:image/png;base64,${SAMPLE_PNG}`,
    });
    expect(saved.id).toMatch(/\.png$/);
    expect(saved.size).toBe(16);

    const loaded = readAttachment(dir, "w1", saved.id);
    expect(loaded?.mime).toBe("image/png");
    expect(loaded?.dataUrl).toBe(`data:image/png;base64,${SAMPLE_PNG}`);

    const md = `请看图\n![screen.png](myai-attachment://${saved.id})`;
    expect(extractAttachmentIds(md)).toEqual([saved.id]);
    expect(replaceAttachmentLinks(md, (id) => (id === saved.id ? loaded!.path : ""))).toContain(loaded!.path);

    // Reject fake PNG with plain text bytes
    expect(() =>
      saveAttachment(dir, "w1", {
        name: "fake.png",
        mime: "image/png",
        data_base64: Buffer.from("not-a-real-png-file").toString("base64"),
      }),
    ).toThrow("图片内容与声明格式不匹配");

    // Reject PNG that only matches the first 4 signature bytes
    expect(() =>
      saveAttachment(dir, "w1", {
        name: "half-png.png",
        mime: "image/png",
        data_base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00, 0x01]).toString("base64"),
      }),
    ).toThrow("图片内容与声明格式不匹配");

    // Fork copy & delete lifecycle (only copies requested IDs)
    copyWorkAttachments(dir, "w1", "w2", [saved.id]);
    expect(readAttachment(dir, "w2", saved.id)?.dataUrl).toBe(`data:image/png;base64,${SAMPLE_PNG}`);
    deleteWorkAttachments(dir, "w2");
    expect(readAttachment(dir, "w2", saved.id)).toBeNull();
  });

  it("rejects symlink/junction parent directories escaping the attachments root", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-att-sym-"));
    const outside = mkdtempSync(join(tmpdir(), "myai-att-out-"));
    tempDirs.push(dir, outside);
    mkdirSync(join(dir, "works", "w-link"), { recursive: true });
    symlinkSync(outside, join(dir, "works", "w-link", "attachments"), process.platform === "win32" ? "junction" : "dir");
    expect(() =>
      saveAttachment(dir, "w-link", {
        name: "screen.png",
        mime: "image/png",
        data_base64: SAMPLE_PNG,
      }),
    ).toThrow("附件目录路径无效或存在符号链接");
    expect(readAttachment(dir, "w-link", "11111111-1111-1111-1111-111111111111.png")).toBeNull();
  });

  it("sends OpenAI multimodal content array for vision models and falls back to text/OCR for text-only DeepSeek", async () => {
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    addPresets(config);
    const visionDriver = new OpenAiDriver(
      { driver: "openai-api", enabled: true, label: "Kimi", defaultModel: "kimi-k2.5", transport: { kind: "api", baseUrl: "https://api.moonshot.cn/v1" } },
      () => "sk-test-key",
    );
    let capturedBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
        const sse =
          'data: {"choices":[{"delta":{"content":"看到图片了"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const events = [];
    for await (const ev of visionDriver.runTurn({
      runId: "r-img",
      cwd: "C:\\work",
      sessionRef: null,
      prompt: "分析这张图",
      systemPrompt: "",
      accessMode: "read",
      model: "kimi-k2.5",
      effort: null,
      images: [{ id: "11111111-1111-1111-1111-111111111111.png", path: "C:\\a.png", mime: "image/png", dataUrl: `data:image/png;base64,${SAMPLE_PNG}` }],
    })) {
      events.push(ev);
    }

    expect(events.some((e) => e.kind === "text_delta" && e.text === "看到图片了")).toBe(true);
    const userMsg = (capturedBody as unknown as { messages: Array<{ role: string; content: unknown }> }).messages.find(
      (m) => m.role === "user",
    );
    expect(Array.isArray(userMsg?.content)).toBe(true);
    expect(userMsg?.content).toEqual([
      { type: "text", text: "分析这张图" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${SAMPLE_PNG}` } },
    ]);

    // Text-only DeepSeek model must not send raw image_url frames; it sends text/OCR fallback
    const deepseekDriver = new OpenAiDriver(config.agents.deepseek, () => "sk-test-key");
    capturedBody = null;
    for await (const _ev of deepseekDriver.runTurn({
      runId: "r-img-ds",
      cwd: "C:\\work",
      sessionRef: null,
      prompt: "分析这张图",
      systemPrompt: "",
      accessMode: "read",
      model: "deepseek-chat",
      effort: null,
      images: [{ id: "11111111-1111-1111-1111-111111111111.png", path: "C:\\a.png", mime: "image/png", dataUrl: `data:image/png;base64,${SAMPLE_PNG}` }],
    })) {
      /* drain */
    }
    const dsUserMsg = (capturedBody as unknown as { messages: Array<{ role: string; content: unknown }> }).messages.find(
      (m) => m.role === "user",
    );
    expect(typeof dsUserMsg?.content).toBe("string");
    expect(String(dsUserMsg?.content)).toContain("11111111-1111-1111-1111-111111111111.png");
  });

  it("U29 P1-1: recovers legacy U27 backups without .backup-ready and preserves corrupt .backup-ready backups", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-att-u29-p1-"));
    tempDirs.push(dir);

    // Case A: Legacy U27 backup (no .backup-ready), originals completely removed before SQLite commit
    const saved = saveAttachment(dir, "w-u27", {
      name: "legacy.png",
      mime: "image/png",
      data_base64: SAMPLE_PNG,
    });
    const origPath = join(dir, "works", "w-u27", "attachments", saved.id);
    const u27Backup = join(dir, "works", ".del-backup-w-u27-33333333-3333-3333-3333-333333333333");
    mkdirSync(u27Backup, { recursive: true });
    copyFileSync(origPath, join(u27Backup, saved.id));
    rmSync(join(dir, "works", "w-u27"), { recursive: true, force: true });

    reconcileWorkAttachmentsOnStartup(dir, new Set(["w-u27"]));
    expect(readAttachment(dir, "w-u27", saved.id)?.dataUrl).toBe(`data:image/png;base64,${SAMPLE_PNG}`);
    expect(existsSync(u27Backup)).toBe(false);

    // Case B: Legacy U27 backup with 4-byte truncated original -> restores full PNG and cleans backup
    const u27TruncBackup = join(dir, "works", ".del-backup-w-u27-33333333-3333-3333-3333-333333333334");
    mkdirSync(u27TruncBackup, { recursive: true });
    copyFileSync(origPath, join(u27TruncBackup, saved.id));
    writeFileSync(origPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    reconcileWorkAttachmentsOnStartup(dir, new Set(["w-u27"]));
    expect(readAttachment(dir, "w-u27", saved.id)?.dataUrl).toBe(`data:image/png;base64,${SAMPLE_PNG}`);
    expect(existsSync(u27TruncBackup)).toBe(false);

    // Case C: Corrupt .backup-ready JSON -> must preserve backup untouched (never delete last copy)
    const corruptBackup = join(dir, "works", ".del-backup-w-corrupt-44444444-4444-4444-4444-444444444444");
    mkdirSync(corruptBackup, { recursive: true });
    writeFileSync(join(corruptBackup, saved.id), Buffer.from(SAMPLE_PNG, "base64"));
    writeFileSync(join(corruptBackup, ".backup-ready"), "{corrupt-json", "utf8");

    reconcileWorkAttachmentsOnStartup(dir, new Set(["w-u27", "w-corrupt"]));
    expect(existsSync(corruptBackup)).toBe(true);
    expect(readFileSync(join(corruptBackup, saved.id))).toEqual(Buffer.from(SAMPLE_PNG, "base64"));
  });

  it("U29 P1-2 & P2-2: verifies size/sha256 on immediate rollback and rejects path traversal in manifest", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-att-u29-p2-"));
    tempDirs.push(dir);

    // P1-2: Immediate rollback refuses corrupted 4-byte backup and does not overwrite intact 16-byte original
    const saved = saveAttachment(dir, "w-imm", {
      name: "intact.png",
      mime: "image/png",
      data_base64: SAMPLE_PNG,
    });
    const staged = stageDeleteWorkAttachments(dir, "w-imm");
    const worksDir = join(dir, "works");
    const backupName = readdirSync(worksDir).find((n) => n.startsWith(".del-backup-w-imm-"))!;
    expect(backupName).toBeTruthy();
    // Corrupt the backup file to 4 bytes while an intact 16-byte original exists
    writeFileSync(join(worksDir, backupName, saved.id), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const attDir = join(worksDir, "w-imm", "attachments");
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, saved.id), Buffer.from(SAMPLE_PNG, "base64"));

    expect(() => staged.rollback()).toThrow("备份文件完整性校验失败");
    expect(readFileSync(join(attDir, saved.id))).toEqual(Buffer.from(SAMPLE_PNG, "base64"));
    expect(existsSync(join(worksDir, backupName))).toBe(true);

    // P2-2: Manifest with path traversal entry is rejected without reading/writing outside backupDir
    const outsideFile = join(worksDir, "outside.png");
    writeFileSync(outsideFile, Buffer.from(SAMPLE_PNG, "base64"));
    const travBackup = join(worksDir, ".del-backup-w-trav-55555555-5555-5555-5555-555555555555");
    mkdirSync(travBackup, { recursive: true });
    writeFileSync(
      join(travBackup, ".backup-ready"),
      JSON.stringify({
        workId: "w-trav",
        files: [{ name: "../outside.png", size: 16, sha256: "0".repeat(64) }],
      }),
      "utf8",
    );

    reconcileWorkAttachmentsOnStartup(dir, new Set(["w-trav"]));
    expect(existsSync(join(worksDir, "w-trav", "attachments"))).toBe(false);
    expect(existsSync(travBackup)).toBe(true);
  });

  it("U30 P1-1: preserves legacy U27 backup on same-length body corruption and restores 16-byte truncated PNG prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-att-u30-p1-"));
    tempDirs.push(dir);

    const fullPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(61, 0x42),
    ]);
    const fullB64 = fullPng.toString("base64");

    // Case A: Same-length body-corrupted PNG (valid header, 69 bytes) vs intact 69-byte U27 backup -> MUST preserve backup!
    const savedA = saveAttachment(dir, "w-u30-same", {
      name: "same.png",
      mime: "image/png",
      data_base64: fullB64,
    });
    const origA = join(dir, "works", "w-u30-same", "attachments", savedA.id);
    const bakA = join(dir, "works", ".del-backup-w-u30-same-66666666-6666-6666-6666-666666666666");
    mkdirSync(bakA, { recursive: true });
    copyFileSync(origA, join(bakA, savedA.id));
    const corruptedBody = Buffer.from(fullPng);
    corruptedBody[20] = 0xff;
    writeFileSync(origA, corruptedBody);

    reconcileWorkAttachmentsOnStartup(dir, new Set(["w-u30-same"]));
    expect(existsSync(bakA)).toBe(true);
    expect(readFileSync(join(bakA, savedA.id))).toEqual(fullPng);

    // Case B: 16-byte truncated PNG prefix (valid header) vs intact 69-byte U27 backup -> restores full 69 bytes & cleans backup!
    const savedB = saveAttachment(dir, "w-u30-trunc", {
      name: "trunc.png",
      mime: "image/png",
      data_base64: fullB64,
    });
    const origB = join(dir, "works", "w-u30-trunc", "attachments", savedB.id);
    const bakB = join(dir, "works", ".del-backup-w-u30-trunc-77777777-7777-7777-7777-777777777777");
    mkdirSync(bakB, { recursive: true });
    copyFileSync(origB, join(bakB, savedB.id));
    writeFileSync(origB, fullPng.subarray(0, 16));

    reconcileWorkAttachmentsOnStartup(dir, new Set(["w-u30-trunc"]));
    expect(readFileSync(origB)).toEqual(fullPng);
    expect(existsSync(bakB)).toBe(false);
  });
});
