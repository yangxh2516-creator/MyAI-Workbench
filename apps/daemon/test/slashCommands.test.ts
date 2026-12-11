import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCodexRateLimits } from "../src/diagnostics.ts";
import { SlashCommands } from "../src/slashCommands.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("SlashCommands store & Codex rate limit parser", () => {
  it("saves, lists, updates, rejects reserved/duplicate triggers, and deletes custom slash commands", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-slash-"));
    tempDirs.push(dir);
    const store = new SlashCommands(dir);
    expect(store.list()).toEqual([]);

    const saved = store.save({ trigger: "polish", description: "润色文本", template: "请润色：\n{input}" });
    expect(saved.id).toBe("polish");
    expect(store.list()).toHaveLength(1);

    expect(() => store.save({ trigger: "usage", description: "冲突", template: "hi" })).toThrow(/内置命令/);
    expect(() => store.save({ trigger: "polish", description: "重复新增", template: "second" })).toThrow(/已存在/);
    expect(() => store.save({ id: "other", trigger: "polish", description: "重复", template: "hi" })).toThrow(/已存在/);
    expect(store.list()[0]?.template).toBe("请润色：\n{input}");

    const updated = store.save({ id: saved.id, trigger: "polish", description: "精简润色", template: "精简：{input}" });
    expect(updated.description).toBe("精简润色");
    expect(store.list()).toHaveLength(1);

    store.remove(saved.id);
    expect(store.list()).toEqual([]);
  });

  it("parses Codex app-server rateLimits windows into remaining percentages", () => {
    const items = parseCodexRateLimits({
      rateLimits: {
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796888350 },
        secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797400000 },
      },
    });
    expect(items).toEqual([
      { label: "Codex · 5 小时剩余", value: "75%", reset_at: new Date(1796888350 * 1000).toISOString() },
      { label: "Codex · 周额度剩余", value: "60%", reset_at: new Date(1797400000 * 1000).toISOString() },
    ]);
    const daily = parseCodexRateLimits({
      rateLimits: {
        primary: { usedPercent: 10, windowDurationMins: 1440, resetsAt: null },
      },
    });
    expect(daily).toEqual([{ label: "Codex · 1 天剩余", value: "90%", reset_at: null }]);
  });
});
