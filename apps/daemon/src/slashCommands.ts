import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SlashCommandSchema, type ApiRequest, type ApiResponse, type SlashCommand } from "@myai/shared/contracts";
import { StoreConflict, StoreNotFound } from "./db/store.ts";

export const RESERVED_SLASH_TRIGGERS = new Set([
  "board",
  "ledger",
  "snapshots",
  "blind",
  "standard",
  "chat",
  "autonomous",
  "fork",
  "settings",
  "usage",
  "status",
  "terminal",
  "export",
  "search",
  "guide",
  "help",
]);

const fileSchema = z.strictObject({
  commands: z.array(SlashCommandSchema),
});

function writeAtomic(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, text, { flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export class SlashCommands {
  private readonly file: string;

  constructor(dir: string) {
    this.file = join(dir, "slash-commands.json");
  }

  private readAll(readOnly = false): SlashCommand[] {
    try {
      const stat = lstatSync(this.file, { throwIfNoEntry: false });
      if (!stat) return [];
      if (!stat.isFile()) throw new StoreConflict("Invalid slash-commands.json");
      return fileSchema.parse(JSON.parse(readFileSync(this.file, "utf8"))).commands;
    } catch (err) {
      if (!readOnly) throw err instanceof StoreConflict ? err : new StoreConflict("Cannot read corrupt slash-commands.json");
      console.warn("MyAI: slash-commands.json is unreadable or corrupt; custom slash commands disabled.");
      return [];
    }
  }

  list(): ApiResponse<"listSlashCommands"> {
    return this.readAll(true).sort((a, b) => a.trigger.localeCompare(b.trigger));
  }

  save(input: ApiRequest<"saveSlashCommand">): ApiResponse<"saveSlashCommand"> {
    if (RESERVED_SLASH_TRIGGERS.has(input.trigger)) {
      throw new StoreConflict(`/${input.trigger} 为内置命令，请更换触发词`);
    }
    const existing = this.readAll(false);
    const isCreate = !input.id;
    const id = input.id ?? input.trigger;
    if (isCreate && existing.some((item) => item.trigger === input.trigger || item.id === id)) {
      throw new StoreConflict(`斜杠命令 /${input.trigger} 已存在`);
    }
    const dupTrigger = existing.find((item) => item.trigger === input.trigger && item.id !== id);
    if (dupTrigger) {
      throw new StoreConflict(`斜杠命令 /${input.trigger} 已存在`);
    }
    const nextItem: SlashCommand = SlashCommandSchema.parse({
      id,
      trigger: input.trigger,
      description: input.description,
      template: input.template,
      updated_at: Date.now(),
    });
    const next = existing.filter((item) => item.id !== id);
    next.push(nextItem);
    writeAtomic(this.file, JSON.stringify({ commands: next }, null, 2));
    return nextItem;
  }

  remove(id: string): null {
    const existing = this.readAll(false);
    const next = existing.filter((item) => item.id !== id);
    if (next.length === existing.length) throw new StoreNotFound("Unknown slash command");
    writeAtomic(this.file, JSON.stringify({ commands: next }, null, 2));
    return null;
  }
}
