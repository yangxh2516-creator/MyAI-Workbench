import { Fragment, useState, type ReactNode } from "react";
import { useT } from "./i18n.tsx";

export type MarkdownBlock =
  | { type: "code"; lang: string; code: string }
  | { type: "quote"; lines: string[] }
  | { type: "heading"; level: number; text: string }
  | { type: "ordered"; start:number; items:string[] }
  | { type: "table"; header:string[]; rows:string[][] }
  | { type: "list"; items: string[] }
  | { type: "paragraph"; lines: string[] };

const FENCE_RE = /^ {0,3}```([^\r\n]*)$/;
const FENCE_END_RE = /^ {0,3}```\s*$/;
const QUOTE_RE = /^>\s?/;
const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const LIST_RE = /^\s*[-*•]\s+/;

const ORDERED_RE = /^\s*(\d{1,9})[.)]\s+/;
const cells = (line:string) => line.trim().replace(/^\||\|$/g,"").split("|").map(cell=>cell.trim());
function isTable(line:string,next="") {
  if (!line.includes("|") || !next.includes("|")) return false;
  const separator = cells(next);
  return separator.length === cells(line).length && separator.every(cell=>/^:?-{3,}:?$/.test(cell));
}

function isBlockStart(line: string,next?:string): boolean {
  return FENCE_RE.test(line) || QUOTE_RE.test(line) || HEADING_RE.test(line) || LIST_RE.test(line) || ORDERED_RE.test(line) || isTable(line,next);
}

export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = text.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const lang = fence[1].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !FENCE_END_RE.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        quoteLines.push(lines[i].replace(QUOTE_RE, ""));
        i++;
      }
      blocks.push({ type: "quote", lines: quoteLines });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }

    if (isTable(line,lines[i+1])) {
      const header = cells(line);
      const rows:string[][] = [];
      i+=2;
      while (i<lines.length && lines[i].includes("|") && !isBlockStart(lines[i],lines[i+1])) rows.push(cells(lines[i++]));
      blocks.push({type:"table",header,rows});
      continue;
    }
    if (ORDERED_RE.test(line)) {
      const start = Number(ORDERED_RE.exec(line)![1]);
      const items:string[] = [];
      while (i<lines.length && ORDERED_RE.test(lines[i])) items.push(lines[i++].replace(ORDERED_RE,""));
      blocks.push({type:"ordered",start,items});
      continue;
    }
    if (LIST_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && LIST_RE.test(lines[i])) {
        items.push(lines[i].replace(LIST_RE, ""));
        i++;
      }
      blocks.push({ type: "list", items });
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i],lines[i+1])) {
      para.push(lines[i]);
      i++;
    }
    // Guarantee forward progress even on unexpected edge lines.
    if (para.length === 0) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ type: "paragraph", lines: para });
  }

  return blocks;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)]">
      <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 py-1 text-[11px] text-[var(--text-muted)]">
        <span className="font-mono">{lang || t.plainText}</span>
        <button
          type="button"
          onClick={copy}
          className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          {copied ? t.copied : t.copyCode}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-[12.5px] leading-relaxed text-[var(--text-primary)]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

interface InlineOptions {
  onRevealPath?: (rawPath: string) => void;
  hasWorkRoot?: boolean;
}

function isLocalPathDestination(raw: string, hasWorkRoot: boolean): boolean {
  const s = raw.trim();
  if (!s || /^https?:\/\//i.test(s) || /^mailto:/i.test(s) || /^\\\\/.test(s)) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^[A-Za-z]:[\\/][^<>|"?*\r\n]+$/.test(s)) return true;
  if (hasWorkRoot && !/\s/.test(s) && !s.startsWith("-") && !s.startsWith("@")) {
    const clean = s.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
    if (/^[A-Za-z0-9_.\u4e00-\u9fff-]+[\\/][A-Za-z0-9_.\u4e00-\u9fff\\/ -]*$/.test(clean)) return true;
    if (/^[A-Za-z0-9_\u4e00-\u9fff-]+\.(?:md|txt|json|ts|tsx|js|jsx|mjs|py|csv|xlsx|docx|ppt|pptx|pdf|html|css|svg|png|jpg|jpeg|zip|yml|yaml|sql|sh|bat)$/i.test(clean)) return true;
  }
  return false;
}

function renderInline(text: string, opts?: InlineOptions): ReactNode[] {
  const tokens = text.split(/(\[[^\]\n]+\]\([^\s()]+\)|`[^`\n]+`|\*\*[^*\n]+\*\*|@[a-zA-Z0-9_-]+)/g);
  return tokens.map((token, idx) => {
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
    if (link) {
      const dest = link[2]!;
      if (opts?.onRevealPath && isLocalPathDestination(dest, Boolean(opts.hasWorkRoot))) {
        return (
          <button
            key={idx}
            type="button"
            title="点击在文件夹中定位（不直接运行）"
            onClick={(e) => {
              e.stopPropagation();
              opts.onRevealPath?.(dest);
            }}
            className="inline cursor-pointer break-all text-left underline decoration-[var(--accent-primary)]/60 underline-offset-2 hover:text-[var(--accent-primary)]"
          >
            {link[1]}
          </button>
        );
      }
      try {
        const url = new URL(dest);
        if (["http:","https:"].includes(url.protocol))
          return <a key={idx} className="underline" href={url.href} target="_blank" rel="noopener noreferrer">{link[1]}</a>;
      } catch { /* Keep malformed destinations as ordinary text. */ }
      return <Fragment key={idx}>{token}</Fragment>;
    }
    if (token.startsWith("`") && token.endsWith("`") && token.length >= 2) {
      const inner = token.slice(1, -1);
      if (opts?.onRevealPath && isLocalPathDestination(inner, Boolean(opts.hasWorkRoot))) {
        return (
          <button
            key={idx}
            type="button"
            title="点击在文件夹中定位（不直接运行）"
            onClick={(e) => {
              e.stopPropagation();
              opts.onRevealPath?.(inner);
            }}
            className="inline cursor-pointer break-all rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-left font-mono text-[12.5px] text-[var(--text-primary)] underline decoration-dotted decoration-[var(--accent-primary)]/50 underline-offset-2 transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent-primary)]"
          >
            {inner}
          </button>
        );
      }
      return (
        <code
          key={idx}
          className="break-all rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--text-primary)]"
        >
          {inner}
        </code>
      );
    }
    if (token.startsWith("**") && token.endsWith("**") && token.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-[var(--text-primary)]">
          {token.slice(2, -2)}
        </strong>
      );
    }
    if (/^@[a-z][a-z0-9_-]{1,23}$/i.test(token)) {
      const lower = token.slice(1).toLowerCase();
      const style =
        lower === "claude"
          ? "bg-[var(--agent-claude-bg)] text-[var(--agent-claude)]"
          : lower === "codex"
            ? "bg-[var(--agent-codex-bg)] text-[var(--agent-codex)]"
            : lower === "gemini"
              ? "bg-[var(--agent-gemini-bg)] text-[var(--agent-gemini)]"
              : lower === "deepseek"
                ? "bg-[#eef2ff] text-[#4338ca]"
                : lower === "kimi"
                  ? "bg-[#fffbeb] text-[#b45309]"
                  : "bg-[var(--bg-subtle)] text-[var(--text-primary)]";
      return (
        <span key={idx} className={`inline-block rounded px-1.5 py-0.2 font-medium ${style}`}>
          {token}
        </span>
      );
    }
    return <Fragment key={idx}>{token}</Fragment>;
  });
}

function QuoteBlock({ lines, inlineOpts }: { lines: string[]; inlineOpts?: InlineOptions }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const raw = lines.join("\n");
  const copy = () => {
    navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="group/quote relative my-2.5">
      <blockquote className="rounded-r-lg border-l-2 border-[var(--border-strong)] bg-[var(--bg-sidebar)] px-3.5 py-2 pr-14 text-[13.5px] text-[var(--text-secondary)]">
        {lines.map((ql, lineIdx) => (
          <div key={lineIdx} className="whitespace-pre-wrap">
            {renderInline(ql, inlineOpts)}
          </div>
        ))}
      </blockquote>
      <button
        type="button"
        data-copy-quote
        onClick={(e) => {
          e.stopPropagation();
          copy();
        }}
        title={t.copyCode}
        className="absolute right-2 top-2 cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)]/90 px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] opacity-75 shadow-sm transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] group-hover/quote:opacity-100"
      >
        {copied ? t.copied : "复制"}
      </button>
    </div>
  );
}

function TableBlock({ header, rows, inlineOpts }: { header: string[]; rows: string[][]; inlineOpts?: InlineOptions }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const md = [
      "| " + header.join(" | ") + " |",
      "| " + header.map(() => "---").join(" | ") + " |",
      ...rows.map((row) => "| " + header.map((_, c) => row[c] ?? "").join(" | ") + " |"),
    ].join("\n");
    navigator.clipboard?.writeText(md).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="group/table relative my-2">
      <div className="mb-1 flex justify-end">
        <button
          type="button"
          data-copy-table
          onClick={(e) => {
            e.stopPropagation();
            copy();
          }}
          className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          {copied ? t.copied : "复制表格"}
        </button>
      </div>
      <div className="overflow-x-auto">
        <table className="text-left">
          <thead>
            <tr>
              {header.map((cell, i) => (
                <th key={i} scope="col" className="border p-1">
                  {renderInline(cell, inlineOpts)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                {header.map((_, c) => (
                  <td key={c} className="border p-1">
                    {renderInline(row[c] ?? "", inlineOpts)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function MarkdownContent({
  text,
  onRevealPath,
  hasWorkRoot,
}: {
  text: string;
  onRevealPath?: (rawPath: string) => void;
  hasWorkRoot?: boolean;
}) {
  const blocks = parseMarkdownBlocks(text);
  const inlineOpts = onRevealPath ? { onRevealPath, hasWorkRoot } : undefined;
  return (
    <div className="text-[14.5px] leading-[1.72] text-[var(--text-primary)]">
      {blocks.map((block, idx) => {
        if (block.type === "code") {
          return <CodeBlock key={idx} lang={block.lang} code={block.code} />;
        }
        if (block.type === "quote") {
          return <QuoteBlock key={idx} lines={block.lines} inlineOpts={inlineOpts} />;
        }
        if (block.type === "heading") {
          const cls =
            block.level === 1
              ? "mt-3.5 mb-1.5 text-[16px] font-semibold"
              : block.level === 2
                ? "mt-3 mb-1 text-[15px] font-semibold"
                : "mt-2.5 mb-1 text-[14.5px] font-semibold";
          return (
            <div key={idx} className={cls}>
              {renderInline(block.text, inlineOpts)}
            </div>
          );
        }
        if (block.type === "table") {
          return <TableBlock key={idx} header={block.header} rows={block.rows} inlineOpts={inlineOpts} />;
        }
        if (block.type === "ordered") return <ol start={block.start} key={idx} className="my-1.5 list-decimal space-y-1 pl-5">
          {block.items.map((item,i)=><li key={i}>{renderInline(item, inlineOpts)}</li>)}
        </ol>;
        if (block.type === "list") {
          return (
            <ul key={idx} className="my-1.5 list-disc space-y-1 pl-5">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx} className="whitespace-pre-wrap">
                  {renderInline(item, inlineOpts)}
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={idx} className="my-1.5 whitespace-pre-wrap break-words">
            {block.lines.map((pl, lineIdx) => (
              <Fragment key={lineIdx}>
                {lineIdx > 0 && <br />}
                {renderInline(pl, inlineOpts)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
