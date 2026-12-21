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

it("renders percent-encoded relative Markdown links, backtick paths, and leading-slash Windows links as reveal buttons", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const { MarkdownContent } = await import("../src/lib/markdown.tsx");
  const encodedDest = `${encodeURIComponent("_给欢哥看")}/${encodeURIComponent("Crossref_52条与全文v1独立复核.xlsx")}`;
  const text = `见 [编码链接](${encodedDest})、\`_给欢哥看\\Crossref_52条与全文v1独立复核.xlsx\` 和 [绝对路径](/F:/demo/report.xlsx)`;
  const html = renderToStaticMarkup(
    createElement(MarkdownContent, {
      text,
      hasWorkRoot: true,
      onRevealPath: () => {},
    }),
  );
  expect(html).toContain(">编码链接</button>");
  expect(html).toContain("_给欢哥看\\Crossref_52条与全文v1独立复核.xlsx</button>");
  expect(html).toContain(">绝对路径</button>");
});

it("renders backtick paths and local links nested inside bold **...** as reveal buttons", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const { MarkdownContent } = await import("../src/lib/markdown.tsx");
  const text = "请打开 **`F:\\DSH-fish\\正式切换指南.md`** 或 **[查看报告](/F:/demo/report.md)**。";
  const html = renderToStaticMarkup(
    createElement(MarkdownContent, {
      text,
      hasWorkRoot: true,
      onRevealPath: () => {},
    }),
  );
  expect(html).toContain("<strong");
  expect(html).toContain("F:\\DSH-fish\\正式切换指南.md</button>");
  expect(html).toContain(">查看报告</button>");
});

async function renderMath(text: string) {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const { MarkdownContent } = await import("../src/lib/markdown.tsx");
  return renderToStaticMarkup(createElement(MarkdownContent, { text }));
}

it("renders a random-intercept model and four inline symbols with Chinese labels", async () => {
  const html = await renderMath(String.raw`$$y_{ij} = \mu + u_j + e_{ij},\qquad u_j \sim N(0,\sigma^2_g),\quad e_{ij} \sim N(0,\sigma^2_e)$$

$y_{ij}$：第 j 个组的第 i 条运行
$\mu$：所有组的总平均
$u_j$：第 j 组整体偏高或偏低多少，也就是"随机截距"
$e_{ij}$`);
  expect(html.match(/class="katex-display"/g)).toHaveLength(1);
  expect(html.match(/class="katex"/g)).toHaveLength(5);
  expect(html).toContain("：所有组的总平均");
  expect(html).toContain("σ");
  expect(html).toContain("μ");
  expect(html).toContain("<msub");
});

it("renders multiline displays and alternate delimiters while streaming", async () => {
  const html = await renderMath("intro\n$$\nx^2\n+ y^2\n$$\n**\\(z\\)**\n\\[a+b\\]");
  expect(html.match(/class="katex-display"/g)).toHaveLength(2);
  expect(html.match(/class="katex"/g)).toHaveLength(3);
  expect(await renderMath("$$y_{ij} =")).not.toContain("katex");
});

it("keeps code, prices, escaped dollars and invalid TeX literal and blocks trusted commands", async () => {
  const html = await renderMath("`$x$` $5 and $10\n\\$x$ $\\badcommand$\n```tex\n$$a$$\n```");
  expect(html).not.toContain("katex");
  expect(html).toContain("$\\badcommand$");
  expect(await renderMath("$\\href{https://example.org}{x}$")).not.toContain("<a ");
});

it("recognizes angle-wrapped Windows destinations with spaces and parentheses, without running scripts",async()=>{
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {createElement}=await import("react");
  const {MarkdownContent}=await import("../src/lib/markdown.tsx");
  const text="打开 👉 [大肥鱼生图授权窗口](<F:/DSH-fish/photo-0.1.1/授权.cmd>) 和 [目录](<F:/My AI (测试)/说明.md>)";
  const html=renderToStaticMarkup(createElement(MarkdownContent,{text,onRevealPath:()=>{}}));
  expect(html).toContain(">大肥鱼生图授权窗口</button>");
  expect(html).toContain(">目录</button>");
  expect(html).not.toContain("href=");
  expect(html).toContain("不直接运行");
});

it("keeps malformed angle links and non-web protocols inert",async()=>{
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {createElement}=await import("react");
  const {MarkdownContent}=await import("../src/lib/markdown.tsx");
  const text="[未闭合](<F:/demo/授权.cmd) [脚本](<javascript:alert(1)>) [共享](<\\\\host\\demo.cmd>)";
  const html=renderToStaticMarkup(createElement(MarkdownContent,{text,onRevealPath:()=>{},hasWorkRoot:true}));
  expect(html).not.toContain("<button");
  expect(html).not.toContain("href=");
});
