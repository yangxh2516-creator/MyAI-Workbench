import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { readProjectFilePreview } from "../src/project-files.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readProjectFilePreview security and bounds", () => {
  it("reads normal UTF-8 files, marks binary files, truncates large files, and blocks traversal/secrets", async () => {
    const root = mkdtempSync(join(tmpdir(), "myai-preview-"));
    tempDirs.push(root);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "hello.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(join(root, "src", "big.txt"), "a".repeat(140 * 1024), "utf8");
    writeFileSync(join(root, "src", "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    writeFileSync(join(root, ".env"), "SECRET=123\n", "utf8");

    const ok = await readProjectFilePreview(root, "src/hello.ts");
    expect(ok).toEqual({ path: "src/hello.ts", content: "export const x = 1;\n", truncated: false, binary: false });

    const big = await readProjectFilePreview(root, "src/big.txt");
    expect(big.truncated).toBe(true);
    expect(big.content.length).toBe(128 * 1024);

    const bin = await readProjectFilePreview(root, "src/bin.dat");
    expect(bin.binary).toBe(true);
    expect(bin.content).toBe("");

    await expect(readProjectFilePreview(root, ".env")).rejects.toThrow("不允许预览该文件路径");
    await expect(readProjectFilePreview(root, "../outside.txt")).rejects.toThrow("不允许预览该文件路径");

    // In-root symlink/junction pointing to .git must still be blocked after realpath resolution
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "config"), "[core]\n", "utf8");
    symlinkSync(join(root, ".git"), join(root, "src", "git-alias"), process.platform === "win32" ? "junction" : "dir");
    await expect(readProjectFilePreview(root, "src/git-alias/config")).rejects.toThrow("不允许预览该文件路径");

    // Non-NUL invalid UTF-8 bytes must be treated as binary
    writeFileSync(join(root, "src", "bad-utf8.dat"), Buffer.from([0xff, 0xfe, 0x80, 0x81]));
    const badUtf8 = await readProjectFilePreview(root, "src/bad-utf8.dat");
    expect(badUtf8.binary).toBe(true);
    expect(badUtf8.content).toBe("");

    // Multi-byte UTF-8 truncation at 128 KiB must not emit replacement char U+FFFD
    writeFileSync(join(root, "src", "cn-big.txt"), "汉".repeat(50000), "utf8");
    const cnBig = await readProjectFilePreview(root, "src/cn-big.txt");
    expect(cnBig.truncated).toBe(true);
    expect(cnBig.binary).toBe(false);
    expect(cnBig.content).not.toContain("\uFFFD");
  });
});
