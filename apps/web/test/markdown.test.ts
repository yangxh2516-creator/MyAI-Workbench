import { describe, expect, it } from "vitest";
import { parseMarkdownBlocks } from "../src/lib/markdown.tsx";

describe("parseMarkdownBlocks", () => {
  it("terminates cleanly on incomplete streaming headings without hanging", () => {
    for (const partial of ["# ", "## ", "### ", "##   ", "# \n第二行", "第一行\n## "]) {
      const blocks = parseMarkdownBlocks(partial);
      expect(blocks.length).toBeGreaterThan(0);
    }
    expect(parseMarkdownBlocks("## ")).toEqual([{ type: "paragraph", lines: ["## "] }]);
    expect(parseMarkdownBlocks("## 标题")).toEqual([{ type: "heading", level: 2, text: "标题" }]);
  });

  it("parses open and closed fenced code blocks during streaming", () => {
    const openFence = parseMarkdownBlocks("```ts\nconst x = 1;");
    expect(openFence).toEqual([{ type: "code", lang: "ts", code: "const x = 1;" }]);

    const closedFence = parseMarkdownBlocks("```json\n{\"a\":1}\n```\n正文");
    expect(closedFence).toEqual([
      { type: "code", lang: "json", code: "{\"a\":1}" },
      { type: "paragraph", lines: ["正文"] },
    ]);
  });

  it("parses headings, quotes, lists, and paragraphs cleanly", () => {
    const blocks = parseMarkdownBlocks("# 概要\n> 引用一\n> 引用二\n- 项一\n- 项二\n普通段落");
    expect(blocks).toEqual([
      { type: "heading", level: 1, text: "概要" },
      { type: "quote", lines: ["引用一", "引用二"] },
      { type: "list", items: ["项一", "项二"] },
      { type: "paragraph", lines: ["普通段落"] },
    ]);
  });
});

it("renders tables, ordered lists and only absolute HTTP links",async () => {
  const {renderToStaticMarkup} = await import("react-dom/server");
  const {createElement} = await import("react");
  const {MarkdownContent} = await import("../src/lib/markdown.tsx");
  const html = renderToStaticMarkup(createElement(MarkdownContent,{text:"Intro\n| A | B |\n|---|---|\n| x | y |\n3. [site](https://example.org)\n4. [local](file:///x)"}));
  expect(html).toContain("<table");
  expect(html).toContain('<ol start="3"');
  expect(html).toContain('href="https://example.org/"');
  expect(html).not.toContain('href="file:');
});
