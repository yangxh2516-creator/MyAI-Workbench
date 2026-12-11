import { describe, expect, it } from "vitest";
import { summarizeActivity } from "../src/orchestrator/activity.ts";

describe("summarizeActivity", () => {
  it("formats Gemini tool_info frames cleanly", () => {
    const res = summarizeActivity(
      "tool_call",
      JSON.stringify({ name: "read_file", parameters: { Path: "C:/workspace/demo/apps/web/src/App.tsx" } }),
    );
    expect(res).toEqual({ kind: "tool_call", label: "读取文件", detail: "src/App.tsx" });
  });

  it("formats Claude tool_use and Codex command_execution frames", () => {
    expect(
      summarizeActivity("tool_call", JSON.stringify({ type: "tool_use", name: "Bash", input: { command: "pnpm test" } })),
    ).toEqual({ kind: "tool_call", label: "执行命令", detail: "pnpm test" });

    expect(
      summarizeActivity("tool_call", JSON.stringify({ type: "command_execution", command: "git status" })),
    ).toEqual({ kind: "tool_call", label: "执行命令", detail: "git status" });
  });

  it("redacts detail in blind mode for reasoning and tool_call", () => {
    expect(summarizeActivity("reasoning", "secret chain of thought", true)).toEqual({
      kind: "reasoning",
      label: "思考中",
    });
    expect(
      summarizeActivity("tool_call", JSON.stringify({ name: "read_file", parameters: { Path: "secret.txt" } }), true),
    ).toEqual({ kind: "tool_call", label: "读取文件" });
  });
});
