import { expect, it } from "vitest";
import { Router } from "../src/orchestrator/router.ts";

it("expands mentions in order, deduplicates and ignores partial identifiers", () => {
  const router = new Router(["gemini", "claude", "codex"]);
  expect(router.mentions("@CODEX @all @claude")).toEqual(["codex", "gemini", "claude"]);
  expect(router.mentions("@claude-x a@codex @gemini2")).toEqual([]);
});
it("matches overlapping dynamic names at slug boundaries", () => {
  expect(new Router(["kimi","kimi-pro"]).mentions("@kimi-pro @kimi @kimi-pro-max")).toEqual(["kimi-pro","kimi"]);
});
it("resolves display-label aliases such as @Antigravity to their underlying agent id", () => {
  const router = new Router(["gemini", "claude", "codex"], new Map([["antigravity", "gemini"]]));
  expect(router.names("@Antigravity 请看一下")).toEqual(["gemini"]);
  expect(router.mentions("@antigravity @gemini @codex")).toEqual(["gemini", "codex"]);
});
it("ignores mentions inside blockquotes, inline code, fenced code, or with space after @", () => {
  const router = new Router(["gemini", "claude", "codex"]);
  const text = [
    "> @codex 终审 + 冒烟（示范派单）",
    "  > @claude 嵌套引用也不触发",
    "请参考 `@gemini` 或 @ codex 的说法。",
    "```md",
    "@codex 代码块里不触发",
    "```",
    "真正需要干活的是 @claude",
  ].join("\n");
  expect(router.mentions(text)).toEqual(["claude"]);
});
it("detects @human/@人类/@你 outside code and quotes without treating them as agent ids", () => {
  const router = new Router(["gemini", "claude", "codex"]);
  expect(router.mentionsHuman("请 @人类 确认一下")).toBe(true);
  expect(router.mentionsHuman("Ping @HUMAN please")).toBe(true);
  expect(router.mentionsHuman("顺便问 @你 一下")).toBe(true);
  expect(router.mentionsHuman("> @human 引用里不算\n`@人类` 代码里不算\n```\n@human\n```")).toBe(false);
  expect(router.mentionsHuman("@humans 不算")).toBe(false);
  expect(router.names("@human @人类 @codex")).toEqual(["codex"]);
});
