import { expect, it } from "vitest";
import { mentionAlias, mentionIndex, mentionNames, mentionsHuman, scanMentions } from "../src/mentions.ts";

const gemini = { agent_id: "gemini", driver: "gemini", label: "哈基咪", previous: ["小G", "旧昵称"] };
const codex = { agent_id: "codex", label: "龙妹" };
const index = mentionIndex([gemini, codex]);

it("deduplicates by stable ID and preserves offsets after quotes, code, emoji and CRLF", () => {
  const text = "🔎 \x60@龙妹\x60\r\n> @小G\r\n~~~sh\r\n@Gemini\r\n~~~\r\n请@哈基咪，@Antigravity @agy @小g @旧昵称 @gemini @龙妹。";
  expect([...mentionNames(text, index)]).toEqual(["gemini", "codex"]);
  expect(scanMentions(text, index).map(m => text.slice(m.start, m.end)))
    .toEqual(["@哈基咪", "@Antigravity", "@agy", "@小g", "@旧昵称", "@gemini", "@龙妹"]);
  expect([...mentionNames("请@codex看一下 @ 哈基咪 a@小G @@哈基咪", index)]).toEqual(["codex"]);
});

it("keeps human and broadcast tokens reserved and does not dispatch to a shorter nickname", () => {
  for (const invalid of ["人类", "你", "ALL", "Human", "system", "main", "com1", "two words", "代".repeat(25)]) {
    expect(mentionAlias(invalid)).toBeUndefined();
  }
  expect(mentionsHuman("@人类 和 @你")).toBe(true);
  expect([...mentionNames("@人类 @你 @human @ALL", index)]).toEqual(["all"]);
  expect(scanMentions("@哈基咪二号 @小Gplus @antigravity-pro", index).some(m => m.target)).toBe(false);
});

it("reserves real IDs and rejects collisions regardless of order, including old and product aliases", () => {
  const other = {agent_id: "agy", label: "Antigravity", previous: ["旧昵称", "codex", "哈基咪"]};
  for (const members of [[gemini, codex, other], [other, codex, gemini]]) {
    const map = mentionIndex(members);
    expect(scanMentions("@agy @codex @小G @旧昵称 @哈基咪 @antigravity", map).map(m => m.target))
      .toEqual(["agy", "codex", "gemini", undefined, undefined, undefined]);
  }
  expect(mentionIndex([{...gemini, driver: "openai-api"}]).has("antigravity")).toBe(false);
  expect(mentionIndex([{...gemini, mention_aliases: []}]).has("哈基咪")).toBe(false);
});
