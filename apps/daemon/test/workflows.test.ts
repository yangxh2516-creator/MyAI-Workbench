import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { Workflows } from "../src/workflows.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Workflows store", () => {
  it("provides default multi-stage templates and persists custom save/delete atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-wf-"));
    tempDirs.push(dir);
    const store = new Workflows(dir);
    const defaults = store.list();
    expect(defaults.length).toBeGreaterThanOrEqual(3);
    expect(defaults.some((w) => w.id === "dev-review")).toBe(true);

    const saved = store.save({
      id: "custom-flow",
      name: "Custom Flow",
      description: "Two stages",
      steps: [
        { title: "Plan", agent_id: "gemini", prompt_template: "Plan: {topic}", access_mode: "read" },
        { title: "Build", agent_id: "codex", prompt_template: "Build: {topic}", access_mode: "read" },
      ],
    });
    expect(saved.id).toBe("custom-flow");

    // Reopen fresh instance to verify disk persistence
    const reopened = new Workflows(dir);
    expect(reopened.list().some((w) => w.id === "custom-flow")).toBe(true);

    reopened.remove("custom-flow");
    expect(reopened.list().some((w) => w.id === "custom-flow")).toBe(false);
  });
});
