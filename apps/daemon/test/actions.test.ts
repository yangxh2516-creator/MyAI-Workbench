import { expect, it } from "vitest";
import { parseActions } from "../src/orchestrator/actions.ts";
const block = (s: string) => "\n```myai-action\n" + s + "\n```";
const choices = [{ id: "yes", label: "确认" }];
it("parses only the last trailing action", () => {
  const previous = "答复" + block("invalid");
  const action = { choices, blackboard_proposals: [{ column_kind: "role_division", content: "分工" }],
    pushback: { reason: "违反红线", choices } };
  expect(parseActions(previous + block(JSON.stringify(action)))).toEqual({ text: previous, action });
  const middle = previous + "\n后文";
  expect(parseActions(middle)).toEqual({ text: middle });
});
it("leaves fenced Markdown examples alone", () => {
  const text = "````markdown" + block(JSON.stringify({ choices })) + "\n````";
  expect(parseActions(text)).toEqual({ text });
});
it.each(["broken", '{"choices":[]}', '{"unknown":true}'])("retains invalid payload %s", json => {
  const text = "原文" + block(json);
  expect(parseActions(text)).toEqual({ text, error: expect.any(String) });
});
it("parses trailing untagged myai-action fallback blocks but ignores explicit text fences", () => {
  const untagged = '回复正文\n```\nmyai-action\nchat_memory_add: "用户偏好简洁风格"\n```';
  expect(parseActions(untagged)).toEqual({
    text: "回复正文",
    action: { chat_memory_add: ["用户偏好简洁风格"] },
  });
  const taggedText = '示例说明\n```text\nmyai-action\nchat_memory_add: "不应写入"\n```';
  expect(parseActions(taggedText)).toEqual({ text: taggedText });
  const middle = '前文\n```\nmyai-action\nchat_memory_add: "示例"\n```\n后文';
  expect(parseActions(middle)).toEqual({ text: middle });
});
it("parses ask_peer requests cleanly", () => {
  const ask = { ask_peer: { target: "gemini", reason: "需要视觉配色复核", question: "请看这套方案的对比度" } };
  expect(parseActions("我先完成了代码部分" + block(JSON.stringify(ask)))).toEqual({
    text: "我先完成了代码部分",
    action: ask,
  });
});
