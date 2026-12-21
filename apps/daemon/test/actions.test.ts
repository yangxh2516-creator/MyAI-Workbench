import { expect, it } from "vitest";
import { parseActions } from "../src/orchestrator/actions.ts";
const block = (s: string) => "\n```myai-action\n" + s + "\n```";
const choices = [{ id: "yes", label: "确认" }];
it.each(["important", "required", "suggestion"])("recovers a custom topic in a standalone %s card without automatic approval", mode => {
  const question = { mode, topic: "qc_scope", question: "核查范围？", recommended: "yes", reason: "统一标准" };
  const raw = (extra = {}) => "核查" + block(JSON.stringify({question, choices, ...extra}));
  const parsed = parseActions(raw());
  expect(parsed.text).toBe("核查");
  expect(parsed.action?.question?.mode).toBe(mode === "suggestion" ? "required" : mode);
  expect(parsed.action?.question).not.toHaveProperty("topic");
  expect(parsed.action?.choices).toEqual(choices);
  expect(parseActions(raw({ chat_memory_add: ["ignore"] })).action).toBeUndefined();
  expect(parseActions(raw({ choices: [null] })).action).toBeUndefined();
});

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

it("normalizes flat action/type envelopes for handoff_to_main and ask_peer while still rejecting unknown fields", () => {
  const flatHandoff = { action: "handoff_to_main", targets: ["claude"], summary: "6 张图件已完成重绘" };
  expect(parseActions("全部零报错跑通。" + block(JSON.stringify(flatHandoff)))).toEqual({
    text: "全部零报错跑通。",
    action: { handoff_to_main: { targets: ["claude"], summary: "6 张图件已完成重绘" } },
  });

  const flatAsk = { type: "ask_peer", target: "codex", reason: "独立复核", question: "检查脚本 SHA" };
  expect(parseActions("请复核。" + block(JSON.stringify(flatAsk)))).toEqual({
    text: "请复核。",
    action: { ask_peer: { target: "codex", reason: "独立复核", question: "检查脚本 SHA" } },
  });

  // Unknown extra field or non-whitelisted flat action is still rejected
  const badFlat = { action: "handoff_to_main", summary: "ok", evil: true };
  expect(parseActions("原文" + block(JSON.stringify(badFlat))).error).toBeDefined();
  const disallowedFlat = { action: "plan_delivery", items: [] };
  expect(parseActions("原文" + block(JSON.stringify(disallowedFlat))).error).toBeDefined();
});

it("strips leading @ from ask_peer.target and handoff_to_main.targets", () => {
  const ask = { ask_peer: { target: "@codex", reason: "单间计算", question: "执行 C1V 稳压验证" } };
  expect(parseActions("提交派单" + block(JSON.stringify(ask)))).toEqual({
    text: "提交派单",
    action: { ask_peer: { target: "codex", reason: "单间计算", question: "执行 C1V 稳压验证" } },
  });
  const handoff = { action: "handoff_to_main", targets: ["@claude", " @codex "], summary: "已完成" };
  expect(parseActions("完成" + block(JSON.stringify(handoff)))).toEqual({
    text: "完成",
    action: { handoff_to_main: { targets: ["claude", "codex"], summary: "已完成" } },
  });
});

it("parses multiple transfer fences and arrays without accepting other action types",()=>{
  const one={target:"codex",reason:"复核",question:"检查"};
  const fence=(v:unknown)=>"\n```myai-action\n"+JSON.stringify(v)+"\n```";
  expect(parseActions("正文"+fence({ask_peer:one})+fence({handoff_to_main:{summary:"公开"}}))).toMatchObject({
    text:"正文",dispatches:[{ask_peer:one},{handoff_to_main:{summary:"公开"}}]});
  expect(parseActions(fence({ask_peer:[one,one]})).dispatches).toHaveLength(2);
  expect(parseActions(fence({ask_peer:Array(9).fill(one)})).error).toBeTruthy();
  expect(parseActions(fence({dispatches:[{ask_peer:one},{chat_memory_add:["test"]}]})).error).toBeTruthy();
});

it("recovers a valid explicit myai-action fence even when closing prose follows it", () => {
  const ask = { ask_peer: { target: "codex", reason: "启动 Stage4 计算", question: "跑四间距并补体相重复" } };
  const reply = "你同意的那张 Stage4 卡放在下面，批准后就开跑：" + block(JSON.stringify(ask)) + "\n\n汇报时间你定，告诉我一声我就去单间做 PPT。";
  expect(parseActions(reply)).toEqual({
    text: "你同意的那张 Stage4 卡放在下面，批准后就开跑：\n\n汇报时间你定，告诉我一声我就去单间做 PPT。",
    action: ask,
  });

  // Adjacent transfer fences followed by closing prose also merge cleanly
  const ask2 = { ask_peer: { target: "claude", reason: "复核", question: "检查指标" } };
  const multi = "准备了两张卡：" + block(JSON.stringify(ask)) + block(JSON.stringify(ask2)) + "\n\n批准后立刻执行。";
  expect(parseActions(multi)).toEqual({
    text: "准备了两张卡：\n\n批准后立刻执行。",
    dispatches: [ask, ask2],
  });
});
