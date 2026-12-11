import type { Message } from "@myai/shared/contracts";

function tokens(text: string) {
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/g));
  for (const run of text.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = Array.from(run);
    for (let i = 1; i < chars.length; i++) words.add(chars[i - 1]! + chars[i]!);
  }
  return words;
}

export function selectChatMemories(recentFirst: readonly { content: string }[], messages: Message[], trigger: number | null) {
  const context = trigger === null ? messages.slice(-2) : messages.filter(m => m.id <= trigger).slice(-3);
  const query = tokens(context.map(m => m.content_md).join("\n"));
  return recentFirst.map(({content}) => {
    let score = 0;
    for (const term of tokens(content)) if (query.has(term)) score++;
    return { content, score };
  }).sort((a, b) => b.score - a.score).slice(0, 10).map(m => m.content);
}
