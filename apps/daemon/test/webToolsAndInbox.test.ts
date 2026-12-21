import { describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { saveAttachment } from "../src/attachments.ts";
import { extractDocumentFromBase64 } from "../src/documents.ts";
import { Store } from "../src/db/store.ts";
import { buildEnvelope } from "../src/orchestrator/envelope.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { SessionInvalidError, type DriverAdapter, type TurnInput } from "../src/drivers/types.ts";
import {
  extractTextFromHtml,
  fetchWebpage,
  formatWebToolError,
  isPrivateOrReservedIp,
  isTextOnlyApiModel,
  searchWeb,
  validatePublicUrl,
  type PinnedPublicTarget,
} from "../src/drivers/web-tools.ts";
import { executeWorkspaceTool } from "../src/drivers/workspace-files.ts";

describe("API web tools, skill placement, and global inbox", () => {
  it("blocks private, loopback, metadata, and non-HTTP URLs in validatePublicUrl", async () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);

    for (const bad of [
      "file:///etc/passwd",
      "http://localhost:8080/",
      "http://127.0.0.1/admin",
      "http://169.254.169.254/latest/meta-data/",
      "https://user:pass@example.com/",
    ]) {
      await expect(validatePublicUrl(bad)).rejects.toThrow();
    }
  });

  it("extracts readable text and title from HTML while stripping scripts and styles", () => {
    const out = extractTextFromHtml(
      "<html><head><title>Pricing &amp; Plans</title><style>.x{color:red}</style></head>" +
        "<body><script>alert(1)</script><h1>Plan A</h1><p>120 CNY / month</p></body></html>",
    );
    expect(out.title).toBe("Pricing & Plans");
    expect(out.text).toContain("Plan A");
    expect(out.text).toContain("120 CNY / month");
    expect(out.text).not.toContain("alert(1)");
    expect(out.text).not.toContain("color:red");
  });

  it("detects text-only API models vs vision-capable models", () => {
    expect(isTextOnlyApiModel("https://api.deepseek.com/v1", "deepseek-chat")).toBe(true);
    expect(isTextOnlyApiModel("https://api.deepseek.com/v1", "deepseek-reasoner")).toBe(true);
    expect(isTextOnlyApiModel("https://api.moonshot.cn/v1", "kimi-k2.5")).toBe(false);
    expect(isTextOnlyApiModel("https://api.openai.com/v1", "gpt-4o")).toBe(false);
  });

  it("places injected skills at the end of prefix instead of line 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-skill-order-"));
    const db = new Store(join(dir, "db.sqlite"));
    try {
      const work = db.createWork({ title: "Test Work", members: ["codex"] });
      const env = buildEnvelope(
        { work, items: [], changes: [] },
        "main",
        true,
        undefined,
        true,
        true,
        true,
        undefined,
        "Skill: vivid-illustration-skill\n# Body",
      );
      expect(env.prefix).toContain("Skill: vivid-illustration-skill");
      expect(env.prefix.startsWith("Skill: vivid-illustration-skill")).toBe(false);
      expect(env.prefix.trimEnd().endsWith("# Body")).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks SessionInvalidError safeToRetryWrite only when explicitly requested", () => {
    expect(new SessionInvalidError("bad").safeToRetryWrite).toBe(false);
    expect(new SessionInvalidError("no rollout", { safeToRetryWrite: true }).safeToRetryWrite).toBe(true);
  });

  it("keeps active runs out of pending decisions and proposals in store.listInbox()", () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-inbox-"));
    const db = new Store(join(dir, "db.sqlite"));
    try {
      const work = db.createWork({ title: "Inbox Demo", members: ["codex"] });
      db.createBoardItem({
        work_id: work.id,
        column_kind: "goal_redline",
        content: "Keep tests green",
        source_sender_id: "codex",
      });
      db.addMessage({
        work_id: work.id,
        room: "main",
        sender_kind: "agent",
        sender_id: "codex",
        content_md: "Choose A or B",
        choices_json: JSON.stringify([{ id: "a", label: "Option A" }]),
      });
      const start = () => db.createRun({ work_id:work.id, room:"main", agent_id:"codex", envelope_snapshot:"" });
      const run = start();
      const kinds = () => db.listInbox().items.map(i=>i.kind).sort();
      for (const status of ["queued","starting","running"] as const) {
        if (status !== "queued") db.updateRunStatus(run.id,status);
        expect(kinds()).toEqual(["decision","proposal"]);
      }
      const peer = start();
      db.updateRunStatus(run.id,"stopped");
      expect(kinds()).toEqual(["decision","proposal"]);
      db.updateRunStatus(peer.id,"stopped");
      expect(kinds()).toEqual(["decision","proposal","stopped"]);
      const next=start();
      expect(kinds()).toEqual(["decision","proposal"]);
      const reply=db.addMessage({work_id:work.id,room:"main",sender_kind:"agent",sender_id:"codex",
        run_id:next.id,content_md:"Result not exposed to the inbox"});
      db.updateRunStatus(next.id,"completed");
      expect(kinds()).toEqual(["completed","decision","proposal"]);
      const inbox = db.listInbox();
      expect(inbox.items.find(i=>i.kind==="completed")?.message_id).toBe(reply.id);
      expect(JSON.stringify(inbox)).not.toContain("Result not exposed");
      expect(inbox.items.some((i) => i.kind === "proposal" && i.work_id === work.id)).toBe(true);
      expect(inbox.items.some((i) => i.kind === "decision" && i.work_id === work.id)).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pins the validated public IP on initial fetch and every redirect hop, blocking private redirects", async () => {
    const seenTargets: PinnedPublicTarget[] = [];
    const resolve = async (host: string) => {
      if (host === "public-a.example") return [{ address: "93.184.216.34", family: 4 }];
      if (host === "public-b.example") return [{ address: "93.184.216.35", family: 4 }];
      if (host === "rebind.example") return [{ address: "127.0.0.1", family: 4 }];
      return [];
    };
    const resJson = await fetchWebpage("https://public-a.example/start", new AbortController().signal, {
      resolve,
      request: async (target) => {
        seenTargets.push(target);
        if (target.url.hostname === "public-a.example") {
          return {
            status: 302,
            headers: { location: "https://public-b.example/final" },
            body: Buffer.alloc(0),
            truncatedBytes: false,
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: Buffer.from("<title>OK</title><p>hello</p>"),
          truncatedBytes: false,
        };
      },
    });
    expect(seenTargets.map((t) => `${t.url.hostname}@${t.address}`)).toEqual([
      "public-a.example@93.184.216.34",
      "public-b.example@93.184.216.35",
    ]);
    expect(JSON.parse(resJson)).toMatchObject({ url: "https://public-b.example/final", status: 200, title: "OK", content: "hello" });

    let calledSecondHop = false;
    await expect(
      fetchWebpage("https://public-a.example/redir-private", new AbortController().signal, {
        resolve,
        request: async (target) => {
          if (target.url.hostname === "public-a.example") {
            return {
              status: 302,
              headers: { location: "https://rebind.example/secret" },
              body: Buffer.alloc(0),
              truncatedBytes: false,
            };
          }
          calledSecondHop = true;
          return { status: 200, headers: {}, body: Buffer.from("should never run"), truncatedBytes: false };
        },
      }),
    ).rejects.toThrow(/private|reserved/i);
    expect(calledSecondHop).toBe(false);
  });

  it("isolates historical image attachment allowlists between solo rooms in the same work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-room-att-iso-"));
    const db = new Store(join(dir, "db.sqlite"), ["deepseek", "kimi"]);
    try {
      const work = db.createWork({ title: "Isolation", members: ["deepseek", "kimi"] });
      const samplePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const attRoomA = saveAttachment(dir, work.id, { name: "room-a.png", mime: "image/png", data_base64: samplePng });
      const attRoomB = saveAttachment(dir, work.id, { name: "room-b.png", mime: "image/png", data_base64: samplePng });

      // Room A (deepseek solo) has attRoomA in its history, followed by a plain follow-up turn
      db.addMessage({
        work_id: work.id,
        room: "deepseek",
        sender_kind: "human",
        sender_id: "human",
        content_md: `Room A pic ![room-a.png](myai-attachment://${attRoomA.id})`,
      });
      db.addMessage({
        work_id: work.id,
        room: "deepseek",
        sender_kind: "human",
        sender_id: "human",
        content_md: "Follow up in deepseek solo room without new image",
      });
      // Another room (kimi solo) has attRoomB; main room also has a cross-room note mentioning attRoomB
      db.addMessage({
        work_id: work.id,
        room: "kimi",
        sender_kind: "human",
        sender_id: "human",
        content_md: `Room B pic ![room-b.png](myai-attachment://${attRoomB.id})`,
      });
      db.addMessage({
        work_id: work.id,
        room: "main",
        sender_kind: "human",
        sender_id: "human",
        content_md: `Main room note ![room-b.png](myai-attachment://${attRoomB.id})`,
      });

      let capturedInput: TurnInput | null = null;
      const fakeApi: DriverAdapter = {
        capabilities: {
          authKind: "api_key",
          allowAutoParticipate: true,
          canAccessLocalFiles: false,
          canSelectModelPerTurn: true,
          supportedEfforts: [],
          canResumeSession: false,
          supportsPerTurnSystemPrompt: true,
          canEnforceReadOnly: true,
          canStopMidTurn: true,
          reportsUsageLimitResetAt: false,
        },
        health: async () => ({ commandAvailable: true, filesReachable: null }),
        stopTurn: async () => {},
        async *runTurn(input) {
          capturedInput = input;
          yield { kind: "turn_started" };
          yield { kind: "final_text", text: "ok" };
        },
      };

      const runner = new Runner(db, {
        deepseek: { label: "DeepSeek", adapter: fakeApi, scratchDir: dir },
        kimi: { label: "Kimi", adapter: fakeApi, scratchDir: dir },
      });
      runner.setAttachmentDir(dir);

      const { run } = await runner.dispatch({ work_id: work.id, room: "deepseek", agent_id: "deepseek" }).done;
      expect(run.status).toBe("completed");
      const allowedIds = (capturedInput as TurnInput | null)?.historyAttachments?.map((a) => a.id) ?? [];
      expect(allowedIds).toContain(attRoomA.id);
      expect(allowedIds).not.toContain(attRoomB.id);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts ordered slides and speaker notes from .pptx archives and rejects legacy .ppt", async () => {
    const buildZip = (files: Record<string, string>) => {
      const localParts: Buffer[] = [];
      const centralParts: Buffer[] = [];
      let offset = 0;
      for (const [name, content] of Object.entries(files)) {
        const nameBuf = Buffer.from(name, "utf8");
        const raw = Buffer.from(content, "utf8");
        const comp = deflateRawSync(raw);
        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(8, 8);
        local.writeUInt32LE(comp.length, 18);
        local.writeUInt32LE(raw.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(local, 30);
        localParts.push(local, comp);

        const cd = Buffer.alloc(46 + nameBuf.length);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(8, 10);
        cd.writeUInt32LE(comp.length, 20);
        cd.writeUInt32LE(raw.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);
        nameBuf.copy(cd, 46);
        centralParts.push(cd);
        offset += local.length + comp.length;
      }
      const cdBuf = Buffer.concat(centralParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(centralParts.length, 8);
      eocd.writeUInt16LE(centralParts.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, cdBuf, eocd]);
    };

    const zipBuf = buildZip({
      "ppt/presentation.xml":
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide1.xml": "<p:sld><a:p><a:t>结束页</a:t></a:p></p:sld>",
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
      "ppt/slides/slide2.xml": "<p:sld><a:p><a:t>开场 &amp; 背景</a:t></a:p></p:sld>",
      "ppt/slides/_rels/slide2.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
      "ppt/notesSlides/notesSlide1.xml": "<p:notes><a:p><a:t>仅开场页备注</a:t></a:p></p:notes>",
    });
    const doc = await extractDocumentFromBase64("deck.pptx", zipBuf.toString("base64"));
    expect(doc.kind).toBe("pptx");
    const slide1Idx = doc.text.indexOf("## Slide 1");
    const slide2Idx = doc.text.indexOf("## Slide 2");
    expect(slide1Idx).toBeGreaterThanOrEqual(0);
    expect(slide2Idx).toBeGreaterThan(slide1Idx);
    const slide1Section = doc.text.slice(slide1Idx, slide2Idx);
    const slide2Section = doc.text.slice(slide2Idx);
    expect(slide1Section).toContain("开场 & 背景");
    expect(slide1Section).toContain("仅开场页备注");
    expect(slide2Section).toContain("结束页");
    expect(slide2Section).not.toContain("仅开场页备注");

    // Also verify XML namespace-prefixed <ns0:Relationship> tags in .rels files
    const prefixedZip = buildZip({
      "ppt/presentation.xml":
        '<ns0:presentation xmlns:ns0="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:ns1="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><ns0:sldIdLst><ns0:sldId id="256" ns1:id="rId2"/><ns0:sldId id="257" ns1:id="rId1"/></ns0:sldIdLst></ns0:presentation>',
      "ppt/_rels/presentation.xml.rels":
        '<ns0:Relationships xmlns:ns0="http://schemas.openxmlformats.org/package/2006/relationships"><ns0:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><ns0:Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></ns0:Relationships>',
      "ppt/slides/slide1.xml": "<ns0:sld><ns1:p><ns1:t>结束</ns1:t></ns1:p></ns0:sld>",
      "ppt/slides/_rels/slide1.xml.rels":
        '<ns0:Relationships xmlns:ns0="http://schemas.openxmlformats.org/package/2006/relationships"></ns0:Relationships>',
      "ppt/slides/slide2.xml": "<ns0:sld><ns1:p><ns1:t>开场</ns1:t></ns1:p></ns0:sld>",
      "ppt/slides/_rels/slide2.xml.rels":
        '<ns0:Relationships xmlns:ns0="http://schemas.openxmlformats.org/package/2006/relationships"><ns0:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></ns0:Relationships>',
      "ppt/notesSlides/notesSlide1.xml": "<ns0:notes><ns1:p><ns1:t>开场备注</ns1:t></ns1:p></ns0:notes>",
    });
    const prefixedDoc = await extractDocumentFromBase64("prefixed.pptx", prefixedZip.toString("base64"));
    const p1Idx = prefixedDoc.text.indexOf("## Slide 1");
    const p2Idx = prefixedDoc.text.indexOf("## Slide 2");
    expect(p1Idx).toBeGreaterThanOrEqual(0);
    expect(p2Idx).toBeGreaterThan(p1Idx);
    const p1Section = prefixedDoc.text.slice(p1Idx, p2Idx);
    const p2Section = prefixedDoc.text.slice(p2Idx);
    expect(p1Section).toContain("开场");
    expect(p1Section).toContain("开场备注");
    expect(p2Section).toContain("结束");
    expect(p2Section).not.toContain("开场备注");

    await expect(extractDocumentFromBase64("old.ppt", Buffer.from("dummy").toString("base64"))).rejects.toThrow(/\.pptx/);
  });

  it("isolates per-work agent model and effort overrides without affecting other works", async () => {
    const dir = mkdtempSync(join(tmpdir(), "myai-work-override-"));
    const db = new Store(join(dir, "db.sqlite"), ["codex"]);
    try {
      const workA = db.createWork({ title: "Heavy Research", members: ["codex"] });
      const workB = db.createWork({ title: "Quick Chat", members: ["codex"] });
      db.updateWork(workA.id, { agent_overrides: { codex: { model: "gpt-5.4-pro", effort: "high" } } });

      const seen: { model: string | null; effort: string | null }[] = [];
      const fakeDriver: DriverAdapter = {
        capabilities: {
          authKind: "local_cli",
          allowAutoParticipate: true,
          canAccessLocalFiles: false,
          canSelectModelPerTurn: true,
          supportedEfforts: ["low", "medium", "high"],
          canResumeSession: false,
          supportsPerTurnSystemPrompt: true,
          canEnforceReadOnly: true,
          canStopMidTurn: true,
          reportsUsageLimitResetAt: false,
        },
        health: async () => ({ commandAvailable: true, filesReachable: null }),
        stopTurn: async () => {},
        async *runTurn(input) {
          seen.push({ model: input.model, effort: input.effort });
          yield { kind: "turn_started" };
          yield { kind: "final_text", text: "ok" };
        },
      };

      const runner = new Runner(db, {
        codex: {
          label: "Codex",
          adapter: fakeDriver,
          scratchDir: dir,
          defaultModel: () => "gpt-5.3-codex",
          defaultEffort: () => "low",
        },
      });
      await runner.dispatch({ work_id: workA.id, room: "codex", agent_id: "codex" }).done;
      await runner.dispatch({ work_id: workB.id, room: "codex", agent_id: "codex" }).done;
      expect(seen).toEqual([
        { model: "gpt-5.4-pro", effort: "high" },
        { model: "gpt-5.3-codex", effort: "low" },
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports keyword web search via pinned public requests and unwraps DDG result URLs", async () => {
    const pinnedHosts: string[] = [];
    const html = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Forca.dev%2F&amp;rut=abc">Orca - Agent IDE</a>
        <a class="result__snippet">Orchestrate multiple coding agents locally.</a>
      </div>
    `;
    const out = await searchWeb("Orca AI IDE", new AbortController().signal, {
      resolve: async () => [{ address: "52.142.124.215", family: 4 }],
      request: async (target) => {
        pinnedHosts.push(`${target.address}:${target.url.hostname}`);
        return { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(html, "utf8"), truncatedBytes: false };
      },
    });
    const parsed = JSON.parse(out) as { query: string; results: { title: string; url: string; snippet: string }[] };
    expect(pinnedHosts).toEqual(["52.142.124.215:html.duckduckgo.com"]);
    expect(parsed.query).toBe("Orca AI IDE");
    expect(parsed.results).toEqual([
      { title: "Orca - Agent IDE", url: "https://orca.dev/", snippet: "Orchestrate multiple coding agents locally." },
    ]);
  });

  it("allows API workspace tools to list, grep, read, and edit attached extra roots while rejecting invalid extra indexes", async () => {
    const mainDir = realpathSync.native(mkdtempSync(join(tmpdir(), "myai-api-main-")));
    const extraDir = realpathSync.native(mkdtempSync(join(tmpdir(), "myai-api-extra-")));
    try {
      writeFileSync(join(mainDir, "main.txt"), "primary hello\n");
      writeFileSync(join(extraDir, "notes.txt"), "extra secret-token\n");
      const signal = new AbortController().signal;
      const listed = JSON.parse(await executeWorkspaceTool(mainDir, false, "list_files", {}, signal, [extraDir])) as string[];
      expect(listed).toEqual(["main.txt", "@extra/1/notes.txt"]);
      const read = await executeWorkspaceTool(mainDir, false, "read_file", { path: "@extra/1/notes.txt" }, signal, [extraDir]);
      expect(read).toContain("extra secret-token");
      const hits = JSON.parse(await executeWorkspaceTool(mainDir, false, "grep_files", { query: "secret-token" }, signal, [extraDir])) as { path: string }[];
      expect(hits).toHaveLength(1);
      expect(hits[0]?.path).toBe("@extra/1/notes.txt");
      await executeWorkspaceTool(mainDir, true, "edit_file", { path: "@extra/1/notes.txt", old_string: "secret-token", new_string: "updated" }, signal, [extraDir]);
      expect(await executeWorkspaceTool(mainDir, false, "read_file", { path: "@extra/1/notes.txt" }, signal, [extraDir])).toContain("updated");
      await expect(executeWorkspaceTool(mainDir, false, "read_file", { path: "@extra/2/notes.txt" }, signal, [extraDir])).rejects.toThrow(/Invalid workspace path/);

      // Preserve stable @extra/<n> numbering when an earlier extra root is offline (null slot)
      const listedWithOfflineFirst = JSON.parse(await executeWorkspaceTool(mainDir, false, "list_files", {}, signal, [null, extraDir])) as string[];
      expect(listedWithOfflineFirst).toEqual(["main.txt", "@extra/2/notes.txt"]);
      expect(await executeWorkspaceTool(mainDir, false, "read_file", { path: "@extra/2/notes.txt" }, signal, [null, extraDir])).toContain("updated");
      await expect(executeWorkspaceTool(mainDir, false, "read_file", { path: "@extra/1/notes.txt" }, signal, [null, extraDir])).rejects.toThrow(/Invalid workspace path/);
    } finally {
      rmSync(mainDir, { recursive: true, force: true });
      rmSync(extraDir, { recursive: true, force: true });
    }
  });

  it("passes extra_roots through Runner to API engines in read/write modes while isolating blind and disabled-files turns", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "myai-api-runner-extra-")));
    const mainDir = realpathSync.native(mkdtempSync(join(base, "main-")));
    const extraDir = realpathSync.native(mkdtempSync(join(base, "extra-")));
    const offlineDir = join(base, "offline-missing-dir");
    const db = new Store(join(base, "db.sqlite"), ["api_ok", "api_nofiles"]);
    try {
      const work = db.createWork({
        title: "API Extra Roots",
        root_path: mainDir,
        extra_roots: [offlineDir, extraDir],
        write_policy: "workspace_write",
        members: ["api_ok", "api_nofiles"],
      });
      const seenOk: { mode: string; extra: readonly string[] | undefined; blind: boolean }[] = [];
      const seenNoFiles: { extra: readonly string[] | undefined }[] = [];
      const makeApiDriver = (canAccessLocalFiles: boolean, record: (input: TurnInput) => void): DriverAdapter => ({
        capabilities: {
          authKind: "api_key",
          allowAutoParticipate: true,
          canAccessLocalFiles,
          canSelectModelPerTurn: true,
          supportedEfforts: [],
          canResumeSession: false,
          supportsPerTurnSystemPrompt: true,
          canEnforceReadOnly: true,
          canStopMidTurn: true,
          reportsUsageLimitResetAt: false,
        },
        health: async () => ({ commandAvailable: true, filesReachable: null }),
        stopTurn: async () => {},
        async *runTurn(input) {
          record(input);
          yield { kind: "turn_started" };
          yield { kind: "final_text", text: "ok" };
        },
      });
      const runner = new Runner(db, {
        api_ok: {
          label: "DeepSeek",
          adapter: makeApiDriver(true, (i) => seenOk.push({ mode: i.accessMode, extra: i.extraWorkspaceDirs, blind: Boolean(i.frozenMaterialsOnly) })),
          scratchDir: base,
        },
        api_nofiles: {
          label: "NoFilesAPI",
          adapter: makeApiDriver(false, (i) => seenNoFiles.push({ extra: i.extraWorkspaceDirs })),
          scratchDir: base,
        },
      });

      await runner.dispatch({ work_id: work.id, room: "api_ok", agent_id: "api_ok", access_mode: "read" }).done;
      await runner.dispatch({ work_id: work.id, room: "api_ok", agent_id: "api_ok", access_mode: "write" }).done;
      await runner.dispatch({ work_id: work.id, room: "api_nofiles", agent_id: "api_nofiles", access_mode: "read" }).done;
      const blindRuns = runner.blind(work.id, ["api_ok", "api_nofiles"], "盲评问题");
      await Promise.all(blindRuns.map((r) => r.done));

      expect(seenOk).toEqual([
        { mode: "read", extra: [offlineDir, extraDir], blind: false },
        { mode: "write", extra: [offlineDir, extraDir], blind: false },
        { mode: "read", extra: undefined, blind: true },
      ]);
      expect(seenNoFiles).toEqual([{ extra: undefined }, { extra: undefined }]);
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("falls back to Bing search when DuckDuckGo fails and unwraps Bing click URLs", async () => {
    const encodedTarget = "a1" + Buffer.from("https://github.com/example/dsh-fish", "utf8").toString("base64url");
    const bingHtml = `
      <html><body><ol id="b_results">
        <li class="b_algo">
          <h2><a href="https://cn.bing.com/ck/a?u=${encodedTarget}">dsh-fish · GitHub</a></h2>
          <p>Multi-layer memory plugin for DSH.</p>
        </li>
      </ol></body></html>`;
    const attemptedHosts: string[] = [];
    const out = await searchWeb("dsh-fish", new AbortController().signal, {
      resolve: async () => [{ address: "204.79.197.200", family: 4 }],
      request: async (target) => {
        attemptedHosts.push(target.url.hostname);
        if (target.url.hostname === "html.duckduckgo.com") {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        }
        return { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(bingHtml, "utf8"), truncatedBytes: false };
      },
    });
    const parsed = JSON.parse(out) as { engine: string; results: { title: string; url: string; snippet: string }[] };
    expect(attemptedHosts).toEqual(["html.duckduckgo.com", "cn.bing.com"]);
    expect(parsed.engine).toBe("bing");
    expect(parsed.results).toEqual([
      {
        title: "dsh-fish · GitHub",
        url: "https://github.com/example/dsh-fish",
        snippet: "Multi-layer memory plugin for DSH.",
      },
    ]);
  });

  it("routes fetchWebpage through HTTP, HTTPS-CONNECT, and SOCKS5 proxies using pinned public IPs while keeping TLS/Host and blocking private targets", async () => {
    const httpProxyHits: { url: string; host: string | undefined }[] = [];
    const httpProxy = http.createServer((req, res) => {
      httpProxyHits.push({ url: req.url ?? "", host: req.headers.host });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><head><title>Via HTTP Proxy</title></head><body><p>Hello from HTTP proxy</p></body></html>");
    });
    const connectAuthorities: string[] = [];
    httpProxy.on("connect", (req, clientSocket) => {
      connectAuthorities.push(req.url ?? "");
      clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    await new Promise<void>((resolve) => httpProxy.listen(0, "127.0.0.1", resolve));
    const httpPort = (httpProxy.address() as net.AddressInfo).port;

    const socksTargets: string[] = [];
    const socksProxy = net.createServer((sock) => {
      let stage = 0;
      sock.on("data", (chunk) => {
        if (stage === 0 && chunk[0] === 0x05) {
          stage = 1;
          sock.write(Buffer.from([0x05, 0x00]));
        } else if (stage === 1 && chunk[0] === 0x05 && chunk[1] === 0x01 && chunk[3] === 0x01) {
          stage = 2;
          const ip = `${chunk[4]}.${chunk[5]}.${chunk[6]}.${chunk[7]}`;
          const port = chunk.readUInt16BE(8);
          socksTargets.push(`${ip}:${port}`);
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        } else if (stage === 2) {
          stage = 3;
          const body = "<html><head><title>Via SOCKS5</title></head><body><p>Hello from SOCKS5</p></body></html>";
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
        }
      });
    });
    await new Promise<void>((resolve) => socksProxy.listen(0, "127.0.0.1", resolve));
    const socksPort = (socksProxy.address() as net.AddressInfo).port;

    // Plain TCP listener pretending to be an https:// proxy — must receive TLS ClientHello (0x16), NEVER plaintext auth!
    let tlsProxyFirstChunk = Buffer.alloc(0);
    const fakeTlsProxy = net.createServer((sock) => {
      sock.once("data", (chunk) => {
        tlsProxyFirstChunk = Buffer.from(chunk);
        sock.destroy();
      });
    });
    await new Promise<void>((resolve) => fakeTlsProxy.listen(0, "127.0.0.1", resolve));
    const tlsProxyPort = (fakeTlsProxy.address() as net.AddressInfo).port;

    try {
      const publicResolve = async () => [{ address: "93.184.216.34", family: 4 }];
      const viaHttp = JSON.parse(
        await fetchWebpage("http://example.com/guide", new AbortController().signal, {
          resolve: publicResolve,
          resolveProxy: async () => ({ kind: "http", host: "127.0.0.1", port: httpPort }),
        }),
      ) as { title: string; content: string };
      expect(httpProxyHits).toEqual([{ url: "http://93.184.216.34/guide", host: "example.com" }]);
      expect(viaHttp.title).toBe("Via HTTP Proxy");
      expect(viaHttp.content).toContain("Hello from HTTP proxy");

      // HTTPS target over HTTP CONNECT proxy must send pinned IP (93.184.216.34:443), not hostname
      await expect(
        fetchWebpage("https://example.com/secure", new AbortController().signal, {
          resolve: publicResolve,
          resolveProxy: async () => ({ kind: "http", host: "127.0.0.1", port: httpPort }),
        }),
      ).rejects.toThrow(/HTTP proxy CONNECT rejected/i);
      expect(connectAuthorities).toEqual(["93.184.216.34:443"]);

      // SOCKS5 proxy must receive ATYP=0x01 pinned IPv4 (93.184.216.34:80), not domain name
      const viaSocks = JSON.parse(
        await fetchWebpage("http://example.org/docs", new AbortController().signal, {
          resolve: publicResolve,
          resolveProxy: async () => ({ kind: "socks", host: "127.0.0.1", port: socksPort }),
        }),
      ) as { title: string; content: string };
      expect(socksTargets).toEqual(["93.184.216.34:80"]);
      expect(viaSocks.title).toBe("Via SOCKS5");
      expect(viaSocks.content).toContain("Hello from SOCKS5");

      // https:// proxy must start TLS handshake before sending Proxy-Authorization
      await expect(
        fetchWebpage("https://example.com/secret", new AbortController().signal, {
          resolve: publicResolve,
          resolveProxy: async () => ({
            kind: "http",
            host: "127.0.0.1",
            port: tlsProxyPort,
            tls: true,
            authHeader: "Basic c2VjcmV0OnBhc3M=",
          }),
        }),
      ).rejects.toThrow();
      expect(tlsProxyFirstChunk.length).toBeGreaterThan(0);
      expect(tlsProxyFirstChunk[0]).toBe(0x16); // TLS Handshake record
      expect(tlsProxyFirstChunk.toString("latin1")).not.toContain("Proxy-Authorization");
      expect(tlsProxyFirstChunk.toString("latin1")).not.toContain("c2VjcmV0OnBhc3M=");

      // Private targets must still be rejected BEFORE touching any proxy
      await expect(
        fetchWebpage("http://127.0.0.1/secret", new AbortController().signal, {
          resolveProxy: async () => ({ kind: "http", host: "127.0.0.1", port: httpPort }),
        }),
      ).rejects.toThrow(/Private or loopback/i);
      expect(httpProxyHits).toHaveLength(1);

      // Web tool errors must be sanitized and never leak local proxy addresses
      expect(formatWebToolError(new Error("connect ECONNREFUSED 127.0.0.1:7897"))).toBe("Web request connection failed");
      expect(formatWebToolError(new Error("HTTP proxy CONNECT rejected (HTTP/1.1 407)"))).toBe("Web request rejected by proxy");
      expect(formatWebToolError(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }))).toBe("Web request timed out");
      expect(formatWebToolError(new Error("Web fetch failed (HTTP 412)"))).toBe("Web request failed (HTTP 412)");
    } finally {
      await new Promise<void>((resolve) => httpProxy.close(() => resolve()));
      await new Promise<void>((resolve) => socksProxy.close(() => resolve()));
      await new Promise<void>((resolve) => fakeTlsProxy.close(() => resolve()));
    }
  });
});
