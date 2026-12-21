import { mentionNames, mentionsHuman, type MentionIndex } from "@myai/shared/mentions";
import type { Message } from "@myai/shared/contracts";
import type { AgentId } from "../drivers/types.ts";

export class Router {
  constructor(
    private readonly order: readonly AgentId[],
    private readonly aliases: MentionIndex = new Map(),
  ) {}

  names(text: string) {
    return [...mentionNames(text, this.aliases)];
  }

  aliasesFor(id: string) {
    return [...this.aliases].filter(([name, target]) => target === id && name !== id).map(([name]) => name);
  }

  resolvesTo(name: string, id: string) {
    return this.aliases.get(name.toLowerCase()) === id;
  }

  ambiguous(name: string) {
    return this.aliases.get(name) === null;
  }

  mentions(text: string, allowed = this.order) {
    return [...new Set(this.names(text).flatMap(id => id === "all" ? allowed : allowed.includes(id) ? [id] : []))];
  }

  mentionsHuman(text: string): boolean {
    return mentionsHuman(text);
  }

  route(message: Pick<Message, "room" | "work_id" | "sender_id" | "sender_kind" | "content_md">, pending: readonly AgentId[] = [], allowed = this.order) {
    if (message.room !== "main" || message.sender_kind === "system") return [];
    const targets = this.mentions(message.content_md, allowed).filter(agent => agent !== message.sender_id && !pending.includes(agent));
    return targets;
  }
}
