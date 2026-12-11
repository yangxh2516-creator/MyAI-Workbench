import { AgentIdSchema, type Message } from "@myai/shared/contracts";
import type { AgentId } from "../drivers/types.ts";

function prose(text: string) {
  let fence = "";
  const lines = text.split(/\r?\n/).map(line => {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
      return "";
    }
    if (marker && !(marker[1].startsWith("\x60") && marker[2].includes("\x60"))) {
      fence = marker[1];
      return "";
    }
    if (/^ {0,3}>/.test(line)) return "";
    return line;
  });
  return lines.join("\n").replace(/(?<!\x60)(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)/g, " ");
}

export class Router {
  constructor(
    private readonly order: readonly AgentId[],
    private readonly aliases: ReadonlyMap<string, AgentId> = new Map(),
  ) {}

  names(text: string) {
    const names = [...this.order, ...this.aliases.keys(), "all"].sort((a,b) => b.length - a.length)
      .map(name => name.replace(/[.*+?^$\u007b\u007d()|[\]\\]/g, "\\$&"));
    const pattern = new RegExp("(?<![\\w@])@(" + names.join("|") + "|[a-z][a-z0-9_-]{1,23})(?![\\w-])", "gi");
    return [
      ...new Set(
        Array.from(prose(text).matchAll(pattern), m => {
          const raw = m[1].toLowerCase();
          return this.aliases.get(raw) ?? raw;
        }).filter(id => id === "all" || AgentIdSchema.safeParse(id).success),
      ),
    ];
  }
  mentions(text: string, allowed = this.order) {
    return [...new Set(this.names(text).flatMap(id => id === "all" ? allowed : allowed.includes(id) ? [id] : []))];
  }

  mentionsHuman(text: string): boolean {
    return /(?<![\w@])@(?:human|人类|你)(?![\w-])/i.test(prose(text));
  }

  route(message: Pick<Message, "room" | "work_id" | "sender_id" | "sender_kind" | "content_md">, pending: readonly AgentId[] = [], allowed = this.order) {
    if (message.room !== "main" || message.sender_kind === "system") return [];
    const targets = this.mentions(message.content_md, allowed).filter(agent => agent !== message.sender_id && !pending.includes(agent));
    return targets;
  }
}
