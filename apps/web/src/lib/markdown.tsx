import katex from "katex";
import "katex/dist/katex.min.css";
import { memo, Fragment, useState, type ReactNode } from "react";
import { useLang, useT } from "./i18n.tsx";

export interface QuoteBlockActions {
  onSendToMain?: (rawText: string) => Promise<boolean> | Promise<void> | void;
  soloTargets?: readonly { id: string; label: string }[];
  onForwardToSolo?: (rawText: string, targetId: string) => void;
}

export type MarkdownBlock =
  | { type: "code"; lang: string; code: string }
  | { type: "math"; raw: string }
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

const displayStart = (line: string) => /^(?:\$\$|\\\[)/.test(line.trimStart());

function isBlockStart(line: string,next?:string): boolean {
  return displayStart(line) || FENCE_RE.test(line) || QUOTE_RE.test(line) || HEADING_RE.test(line) || LIST_RE.test(line) || ORDERED_RE.test(line) || isTable(line,next);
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

    if (displayStart(line)) {
      const end = line.trimStart().startsWith("$$") ? "$$" : "\\]";
      let last = i;
      // Only collect multiple lines for a standalone opener. Never consume a code fence.
      if (line.trim().length === 2) {
        last++;
        while (last < lines.length && !FENCE_RE.test(lines[last]) && !lines[last].trimEnd().endsWith(end)) last++;
      }
      if (last < lines.length && !FENCE_RE.test(lines[last]) && lines[last].trimEnd().endsWith(end)) {
        const raw = lines.slice(i, last + 1).join("\n").trim();
        if (raw.length > 4 && !raw.slice(2, -2).includes(end)) {
          blocks.push({ type: "math", raw });
          i = last + 1;
          continue;
        }
      }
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
  if (/^\/?[A-Za-z]:[\\/][^<>|"?*\r\n]+$/.test(s)) return true;
  if (hasWorkRoot && !/\s/.test(s) && !s.startsWith("-") && !s.startsWith("@")) {
    let candidate = s;
    if (/%[0-9a-fA-F]{2}/.test(candidate)) {
      try { candidate = decodeURIComponent(candidate); } catch { /* keep literal */ }
    }
    const clean = candidate.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
    if (/^[A-Za-z0-9_.\u4e00-\u9fff-]+[\\/][A-Za-z0-9_.\u4e00-\u9fff\\/ -]*$/.test(clean)) return true;
    if (/^[A-Za-z0-9_\u4e00-\u9fff-]+\.(?:md|txt|json|ts|tsx|js|jsx|mjs|py|csv|xlsx|docx|ppt|pptx|pdf|html|css|svg|png|jpg|jpeg|zip|yml|yaml|sql|sh|bat)$/i.test(clean)) return true;
  }
  return false;
}

const Formula = memo(function Formula({ raw, display }: { raw: string; display: boolean }) {
  const width = raw.startsWith("$$") || raw.startsWith("\\") ? 2 : 1;
  const source = raw.slice(width, -width).trim();
  if (!source || source.length > 12000) return <>{raw}</>;
  try {
    const html = katex.renderToString(source, {
      displayMode: display, trust: false, throwOnError: true, maxExpand: 500, maxSize: 20, strict: "ignore",
    });
    return <span className={display ? "block max-w-full overflow-x-auto" : "whitespace-nowrap"}
      dangerouslySetInnerHTML={{ __html: html }} />;
  } catch {
    return <>{raw}</>;
  }
});

// Consume code and links intact. Do not pair ordinary prices, escaped dollars or partial $$ delimiters.
const inlinePattern = /(\[[^\]\n]+\]\((?:<[^<>\r\n]+>|[^\s()<>]+)\)|`[^`\n]+`|\*\*[^*\n]+\*\*|@[a-zA-Z0-9_\p{Script=Han}-]+|(?<!\\)\\\(.+?\\\)|(?<!\\)\\\[.+?\\\]|(?<![\\$])\$\$[^$\n]+\$\$|(?<![\\$])\$(?![\s$])(?:\\[^\n]|[^\\$\n])+(?<![\s\\])\$(?![\d$]))/gu;

function renderInline(text: string, opts?: InlineOptions): ReactNode[] {
  const tokens = text.split(inlinePattern);
  return tokens.map((token, idx) => {
    if (idx % 2 === 1 && (token.startsWith("$") || token.startsWith("\\"))) {
      return <Formula key={idx} raw={token} display={token.startsWith("$$") || token.startsWith("\\[")} />;
    }
    const link = /^\[([^\]]+)\]\((?:<([^<>\r\n]+)>|([^\s()<>]+))\)$/.exec(token);
    if (link) {
      const dest = link[2] ?? link[3]!;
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
          {renderInline(token.slice(2, -2), opts)}
        </strong>
      );
    }
    if (/^@[a-z\p{Script=Han}][a-z0-9_\p{Script=Han}-]{0,23}$/iu.test(token)) {
      const lower = token.slice(1).toLowerCase();
      const style =
        lower === "claude"
          ? "bg-[var(--agent-claude-bg)] text-[var(--agent-claude)]"
          : lower === "codex"
            ? "bg-[var(--agent-codex-bg)] text-[var(--agent-codex)]"
            : ["gemini", "agy", "antigravity"].includes(lower)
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

const SYSTEM_QUOTE_RE = /^\[(?:来自 |From )|\*\*\[(?:定向求助申请|圆桌同步建议)/;

function QuoteBlock({
  lines,
  inlineOpts,
  quoteActions,
}: {
  lines: string[];
  inlineOpts?: InlineOptions;
  quoteActions?: QuoteBlockActions;
}) {
  const t = useT();
  const lang = useLang();
  const [copied, setCopied] = useState(false);
  const [sendingMain, setSendingMain] = useState(false);
  const [sentMain, setSentMain] = useState(false);
  const [soloMenuOpen, setSoloMenuOpen] = useState(false);
  const raw = lines.join("\n");
  const trimmed = raw.trim();
  const showDispatch = Boolean(trimmed) && !SYSTEM_QUOTE_RE.test(trimmed);
  const canSendMain = showDispatch && Boolean(quoteActions?.onSendToMain);
  const soloTargets = showDispatch ? (quoteActions?.soloTargets ?? []) : [];
  const canForwardSolo = showDispatch && Boolean(quoteActions?.onForwardToSolo) && soloTargets.length > 0;
  const hasToolbar = canSendMain || canForwardSolo;
  const copy = () => {
    navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  const sendMain = async () => {
    if (!quoteActions?.onSendToMain || sendingMain) return;
    setSendingMain(true);
    try {
      const result = await quoteActions.onSendToMain(trimmed);
      if (result !== false) {
        setSentMain(true);
        window.setTimeout(() => setSentMain(false), 1800);
      }
    } finally {
      setSendingMain(false);
    }
  };
  if (!hasToolbar) {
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
  return (
    <div className="group/quote relative my-2.5">
      <blockquote className="rounded-r-lg border-l-2 border-[var(--border-strong)] bg-[var(--bg-sidebar)] px-3.5 py-2 text-[13.5px] text-[var(--text-secondary)]">
        <div className="mb-1.5 flex flex-wrap items-center justify-end gap-1.5">
          {canSendMain && (
            <button
              type="button"
              data-quote-to-main
              disabled={sendingMain}
              onClick={(e) => {
                e.stopPropagation();
                void sendMain();
              }}
              title={lang === "en" ? "Send only this block to Roundtable" : "仅将本框内容一键发到公共圆桌"}
              className="cursor-pointer rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-primary)] transition hover:opacity-90 disabled:opacity-50"
            >
              {sendingMain
                ? (lang === "en" ? "Sending…" : "发送中…")
                : sentMain
                  ? (lang === "en" ? "Sent" : "已发到圆桌")
                  : (lang === "en" ? "Send to Roundtable" : "发到圆桌")}
            </button>
          )}
          {canForwardSolo && (
            <div className="relative inline-flex items-center">
              <button
                type="button"
                data-quote-to-solo
                onClick={(e) => {
                  e.stopPropagation();
                  setSoloMenuOpen((v) => !v);
                }}
                title={lang === "en" ? "Forward only this block to a solo room" : "仅将本框内容派到某成员单间"}
                className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)]/90 px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                {lang === "en" ? "To solo ▾" : "转单间 ▾"}
              </button>
              {soloMenuOpen && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="absolute right-0 top-full z-30 mt-1 flex min-w-[136px] flex-col rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] p-1 shadow-[0_8px_20px_rgba(26,24,22,0.12)]"
                >
                  {soloTargets.map((target) => (
                    <button
                      key={target.id}
                      type="button"
                      data-quote-to-solo-target={target.id}
                      onClick={() => {
                        setSoloMenuOpen(false);
                        quoteActions?.onForwardToSolo?.(trimmed, target.id);
                      }}
                      className="flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)]"
                    >
                      <span className="truncate">{lang === "en" ? `${target.label} solo` : `${target.label} 单间`}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            data-copy-quote
            onClick={(e) => {
              e.stopPropagation();
              copy();
            }}
            title={t.copyCode}
            className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)]/90 px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            {copied ? t.copied : "复制"}
          </button>
        </div>
        {lines.map((ql, lineIdx) => (
          <div key={lineIdx} className="whitespace-pre-wrap">
            {renderInline(ql, inlineOpts)}
          </div>
        ))}
      </blockquote>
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
  quoteActions,
}: {
  text: string;
  onRevealPath?: (rawPath: string) => void;
  hasWorkRoot?: boolean;
  quoteActions?: QuoteBlockActions;
}) {
  const blocks = parseMarkdownBlocks(text);
  const inlineOpts = onRevealPath ? { onRevealPath, hasWorkRoot } : undefined;
  return (
    <div className="text-[length:calc(var(--ui-font-size)+1px)] leading-[1.8] text-[var(--text-primary)]">
      {blocks.map((block, idx) => {
        if (block.type === "math") return <Formula key={idx} raw={block.raw} display />;
        if (block.type === "code") {
          return <CodeBlock key={idx} lang={block.lang} code={block.code} />;
        }
        if (block.type === "quote") {
          return <QuoteBlock key={idx} lines={block.lines} inlineOpts={inlineOpts} quoteActions={quoteActions} />;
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
