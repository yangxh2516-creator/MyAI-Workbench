import { codexHome } from "./codex-home.ts";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { SkillIdSchema, SkillDocumentSchema, SkillActivationSchema, type ApiRequest, type ApiResponse } from "@myai/shared/contracts";
import { StoreConflict, StoreNotFound } from "./db/store.ts";
import { RESERVED_SLASH_TRIGGERS } from "./slashCommands.ts";

const limit = 32 * 1024;
const configEntrySchema = SkillActivationSchema.extend({
  source: z.string().trim().min(1).max(200).optional(),
});
const configSchema = z.record(SkillIdSchema, configEntrySchema);
const defaults = {enabled_global:false, enabled_agents:[]};
const toPublicFlags = (entry?: z.infer<typeof configEntrySchema>) => ({
  enabled_global: entry?.enabled_global ?? false,
  enabled_agents: entry?.enabled_agents ?? [],
});
const inspect = (path:string) => lstatSync(path, {throwIfNoEntry:false});
function writeAtomic(path:string, text:string) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, text, {flag:"wx"});
    renameSync(temp, path);
  } finally { rmSync(temp, {force:true}); }
}

export class Skills {
  private root: string;
  private config: string;
  constructor(dir:string) {
    this.root = join(dir, "skills");
    this.config = join(dir, "skills-config.json");
  }
  private activation(readOnly=false):z.infer<typeof configSchema> {
    try {
      const stat = inspect(this.config);
      if (!stat) return {};
      if (!stat.isFile()) throw new StoreConflict("Invalid skills-config.json");
      return configSchema.parse(JSON.parse(readFileSync(this.config, "utf8")));
    } catch {
      if (!readOnly) throw new StoreConflict("Cannot update unreadable or corrupt skills-config.json");
      console.warn("MyAI: skills-config.json is unreadable or corrupt; skill activation is disabled.");
      return {};
    }
  }
  private directory(id:string) {
    SkillIdSchema.parse(id);
    if (process.platform === "win32" && /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) throw new StoreConflict("Reserved directory name");
    const dir = join(this.root, id);
    for (const path of [this.root, dir]) {
      const stat = inspect(path);
      if (stat && !stat.isDirectory()) throw new StoreConflict("Invalid skill directory");
    }
    return dir;
  }
  private documentWithSource(id:string) {
    const path = join(this.directory(id), "SKILL.md");
    const stat = inspect(path);
    if (!stat?.isFile() || stat.size > limit) throw new StoreNotFound("Missing or invalid SKILL.md");
    const raw = readFileSync(path, "utf8");
    const parts = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(raw);
    if (!parts) throw new StoreConflict("Invalid SKILL.md frontmatter");
    const meta = parse(parts[1], {maxAliasCount:0});
    const source = typeof meta?.source === "string" && meta.source.trim() ? meta.source.trim() : null;
    const rawSlash = typeof meta?.slash_command === "string" ? meta.slash_command.trim().toLowerCase() : null;
    return {
      doc: SkillDocumentSchema.parse({
        id,
        name: meta?.name,
        description: meta?.description ?? "",
        content_md: parts[2],
        ...(rawSlash ? { slash_command: rawSlash } : {}),
      }),
      source,
    };
  }
  private document(id:string) {
    return this.documentWithSource(id).doc;
  }
  list(): ApiResponse<"listSkills"> {
    if (!inspect(this.root)?.isDirectory()) return [];
    const flags = this.activation(true);
    return readdirSync(this.root, {withFileTypes:true}).sort((a,b) => a.name.localeCompare(b.name)).flatMap(entry => {
      if (!entry.isDirectory() || !SkillIdSchema.safeParse(entry.name).success) return [];
      try { return [{...this.document(entry.name), ...toPublicFlags(Object.hasOwn(flags,entry.name) ? flags[entry.name] : undefined)}]; }
      catch { return []; } // A malformed local skill must not suppress other valid skills.
    });
  }
  discover(extraRoots?: { label: string; dir: string }[]): ApiResponse<"discoverSkills"> {
    const home = homedir();
    const roots = extraRoots ?? [
      { label: "~/.agents/skills", dir: join(home, ".agents", "skills") },
      { label: "MyAI Codex", dir: join(codexHome(), "skills") },
      { label: "~/.codex/skills", dir: join(home, ".codex", "skills") },
      { label: "~/.claude/skills", dir: join(home, ".claude", "skills") },
      { label: "~/.gemini/skills", dir: join(home, ".gemini", "skills") },
      { label: "~/.gemini/config/skills", dir: join(home, ".gemini", "config", "skills") },
    ];
    const flags = this.activation(true);
    const installedMetaById = new Map<string, { name: string; description: string; content_md: string; source: string | null }>();
    for (const s of this.list()) {
      const cfgSource = Object.hasOwn(flags, s.id) ? flags[s.id]?.source ?? null : null;
      try {
        const entry = this.documentWithSource(s.id);
        installedMetaById.set(s.id, {
          name: entry.doc.name,
          description: entry.doc.description,
          content_md: entry.doc.content_md,
          source: cfgSource ?? entry.source,
        });
      } catch {
        installedMetaById.set(s.id, { name: s.name, description: s.description, content_md: s.content_md, source: cfgSource });
      }
    }
    const seen = new Set<string>();
    const found: ApiResponse<"discoverSkills"> = [];
    const slugify = (raw: string) => raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 48);
    const sourceTaggedId = (base: string, sourceLabel: string) => {
      const tag = createHash("sha256").update(sourceLabel, "utf8").digest("hex").slice(0, 6);
      const tagged = base.slice(0, Math.max(1, 48 - tag.length - 1)) + "-" + tag;
      if (!seen.has(tagged) && SkillIdSchema.safeParse(tagged).success) return tagged;
      for (let i = 2; i < 1000; i += 1) {
        const suffix = "-" + tag + "-" + i;
        const candidate = base.slice(0, Math.max(1, 48 - suffix.length)) + suffix;
        if (!seen.has(candidate) && SkillIdSchema.safeParse(candidate).success) return candidate;
      }
      return null;
    };
    const resolveCandidateId = (base: string, sourceLabel: string, contentMd: string) => {
      const normalized = base.slice(0, 48);
      const tagged = sourceTaggedId(normalized, sourceLabel);
      if (tagged && !seen.has(tagged) && installedMetaById.has(tagged)) {
        return tagged;
      }
      const installed = installedMetaById.get(normalized);
      const sameRecordedSource = installed?.source !== null && installed?.source === sourceLabel;
      const differentRecordedSource = installed?.source !== null && installed?.source !== sourceLabel;
      const contentMatchesInstalled = installed !== undefined && installed.content_md.trim() === contentMd.trim();
      const collidesWithOtherInstalled =
        installed !== undefined && (differentRecordedSource || (!sameRecordedSource && !contentMatchesInstalled));
      if (!seen.has(normalized) && !collidesWithOtherInstalled && SkillIdSchema.safeParse(normalized).success) {
        return normalized;
      }
      return tagged;
    };
    for (const root of roots) {
      let rootStat;
      try { rootStat = inspect(root.dir); } catch { continue; }
      if (!rootStat?.isDirectory()) continue;
      let entries;
      try { entries = readdirSync(root.dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const skillFile = join(root.dir, entry.name, "SKILL.md");
        let stat;
        try { stat = inspect(skillFile); } catch { continue; }
        if (!stat?.isFile() || stat.size === 0 || stat.size > limit) continue;
        try {
          const raw = readFileSync(skillFile, "utf8");
          const parts = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(raw);
          let name = entry.name;
          let description = "";
          let content_md = raw.trim();
          if (parts) {
            const meta = parse(parts[1], { maxAliasCount: 0 });
            if (typeof meta?.name === "string" && meta.name.trim()) name = meta.name.trim();
            if (typeof meta?.description === "string") description = meta.description.trim();
            content_md = parts[2].trim();
          }
          const rawBase = slugify(entry.name) || slugify(name) || "skill-" + createHash("sha256").update(entry.name, "utf8").digest("hex").slice(0, 8);
          const id = resolveCandidateId(rawBase, root.label, content_md);
          if (!id) continue;
          const parsed = SkillDocumentSchema.safeParse({ id, name, description, content_md });
          if (!parsed.success) continue;
          seen.add(id);
          const expectedTag = "-" + createHash("sha256").update(root.label, "utf8").digest("hex").slice(0, 6);
          const existingInstalled = installedMetaById.get(id);
          const isInstalled =
            existingInstalled !== undefined &&
            (id.endsWith(expectedTag) ||
              existingInstalled.source === root.label ||
              existingInstalled.content_md.trim() === content_md.trim());
          // Backfill source metadata in skills-config.json (never bloating SKILL.md past 32 KiB) so v1->v2 edits keep the same ID.
          if (isInstalled && existingInstalled && existingInstalled.source === null && !id.endsWith(expectedTag)) {
            try {
              const writableFlags = this.activation(false);
              const existingEntry = Object.hasOwn(writableFlags, id) ? writableFlags[id] : undefined;
              writableFlags[id] = { ...defaults, ...existingEntry, source: root.label };
              mkdirSync(this.root, { recursive: true });
              writeAtomic(this.config, JSON.stringify(writableFlags));
              installedMetaById.set(id, { ...existingInstalled, source: root.label });
            } catch { /* ignore backfill write failure */ }
          }
          found.push({ ...parsed.data, source: root.label, installed: isInstalled });
        } catch { /* Ignore unreadable or malformed external skill. */ }
      }
    }
    return found;
  }
  prefix(agent:string) {
    return this.list().filter(s => s.enabled_global || s.enabled_agents.includes(agent))
      .map(s => "Skill: " + s.name + "\n" + s.content_md).join("\n\n").slice(0,12000);
  }
  save(doc:ApiRequest<"saveSkill">) {
    const slashCmd = doc.slash_command ?? undefined;
    if (slashCmd && RESERVED_SLASH_TRIGGERS.has(slashCmd)) {
      throw new StoreConflict(`/${slashCmd} 为内置命令，请更换技能触发词`);
    }
    const dir = this.directory(doc.id);
    const path = join(dir,"SKILL.md");
    const stat = inspect(path);
    if (stat && !stat.isFile()) throw new StoreConflict("Invalid SKILL.md");
    const frontmatter: Record<string, string> = { name: doc.name, description: doc.description };
    if (slashCmd) frontmatter.slash_command = slashCmd;
    const raw = "---\n" + stringify(frontmatter) + "---\n" + doc.content_md;
    if (Buffer.byteLength(raw) > limit) throw new StoreConflict("SKILL.md exceeds 32 KiB");
    const prevConfigStat = inspect(this.config);
    const prevConfigRaw = prevConfigStat?.isFile() ? readFileSync(this.config, "utf8") : null;
    const flags = this.activation();
    const existingEntry = Object.hasOwn(flags, doc.id) ? flags[doc.id] : undefined;
    let recordedSource = doc.source ?? existingEntry?.source;
    if (!recordedSource && stat?.isFile()) {
      try { recordedSource = this.documentWithSource(doc.id).source ?? undefined; } catch { /* ignore */ }
    }
    const needsConfigUpdate = Boolean(recordedSource && recordedSource !== existingEntry?.source);
    mkdirSync(dir, {recursive:true});
    if (needsConfigUpdate) {
      flags[doc.id] = { ...defaults, ...existingEntry, source: recordedSource };
      writeAtomic(this.config, JSON.stringify(flags));
    }
    try {
      writeAtomic(path, raw);
    } catch (err) {
      if (needsConfigUpdate) {
        try {
          if (prevConfigRaw !== null) writeAtomic(this.config, prevConfigRaw);
          else rmSync(this.config, { force: true });
        } catch { /* ignore rollback error */ }
      }
      throw err;
    }
    const { source: _source, ...cleanDoc } = doc;
    return {
      ...cleanDoc,
      ...(slashCmd ? { slash_command: slashCmd } : { slash_command: undefined }),
      ...toPublicFlags(Object.hasOwn(flags, doc.id) ? flags[doc.id] : undefined),
    };
  }
  enable({id,...patch}:ApiRequest<"enableSkill">) {
    const doc = this.document(id);
    const flags = this.activation();
    const value = {...defaults,...(Object.hasOwn(flags,id) ? flags[id] : {}),...patch};
    flags[id] = value;
    writeAtomic(this.config, JSON.stringify(flags));
    return {...doc, ...toPublicFlags(value)};
  }
  remove(id:string) {
    const dir = this.directory(id);
    if (!inspect(dir)) throw new StoreNotFound("Unknown skill");
    const flags = this.activation();
    delete flags[id];
    writeAtomic(this.config, JSON.stringify(flags));
    rmSync(dir,{recursive:true});
    return null;
  }
}
