import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { providerFromConfig } from "../src/drivers/index.ts";
import { Store } from "../src/db/store.ts";
import { AgentSettings } from "../src/settings.ts";
import { probeViaHttpProxy, probeViaSocks5Proxy } from "../src/network-probe.ts";
import { Runner } from "../src/orchestrator/runner.ts";
import { buildRevealCommand, createServer } from "../src/server.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("buildRevealCommand and reveal-path symlink boundary", () => {
  it("reveals macOS .app/.pkg bundles in Finder via open -R instead of launching them", () => {
    expect(buildRevealCommand("/Applications/MyAI.app", true, "darwin")).toEqual({
      command: "open",
      args: ["-R", "/Applications/MyAI.app"],
    });
    expect(buildRevealCommand("/tmp/Installer.pkg", true, "darwin")).toEqual({
      command: "open",
      args: ["-R", "/tmp/Installer.pkg"],
    });
    expect(buildRevealCommand("/Users/me/project", true, "darwin")).toEqual({
      command: "open",
      args: ["/Users/me/project"],
    });
    expect(buildRevealCommand("/Users/me/project/README.md", false, "darwin")).toEqual({
      command: "open",
      args: ["-R", "/Users/me/project/README.md"],
    });
    expect(buildRevealCommand("C:\\Work\\file.txt", false, "win32")).toEqual({
      command: "explorer.exe",
      args: ["/select,", "C:\\Work\\file.txt"],
    });
  });

  it("rejects relative reveal-path symlinks escaping the work root while allowing normal workspace files", async () => {
    const base = mkdtempSync(join(tmpdir(), "myai-reveal-"));
    tempDirs.push(base);
    const workRoot = join(base, "work");
    const outside = join(base, "outside");
    mkdirSync(workRoot, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(workRoot, "inside.txt"), "ok", "utf8");
    writeFileSync(join(outside, "secret.txt"), "secret", "utf8");
    symlinkSync(outside, join(workRoot, "escape-link"), process.platform === "win32" ? "junction" : "dir");

    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    config.agents = {};
    config.dataDir = dataDir;
    config.server.port = 0;
    const store = new Store(join(dataDir, "myai.sqlite"));
    const runner = new Runner(store, {});
    const service = createServer({ config, store, runner, drivers: {}, staticDir: dataDir });
    try {
      const addr = await service.listen(false);
      const work = store.createWork({ title: "reveal-test", root_path: workRoot, members: ["claude"] });
      const post = (path: string) =>
        fetch(`http://127.0.0.1:${addr.port}/api/system/reveal-path`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-MyAI-Token": service.token },
          body: JSON.stringify({ path, work_id: work.id }),
        });

      const okRes = await post("inside.txt");
      expect(okRes.status).toBe(200);
      await okRes.text();

      const escRes = await post("escape-link/secret.txt");
      expect(escRes.status).toBe(404);
      await escRes.text();

      // Nested relative path fallback (up to 3 levels) + percent-encoded Chinese + Windows leading slash
      const nestedDir = join(workRoot, "paper", "_给欢哥看");
      mkdirSync(nestedDir, { recursive: true });
      const nestedFile = join(nestedDir, "复核表.xlsx");
      writeFileSync(nestedFile, "xlsx-placeholder", "utf8");
      const nestedRes = await post("_给欢哥看\\复核表.xlsx");
      expect(nestedRes.status).toBe(200);
      await nestedRes.text();

      const encodedRes = await post(`${encodeURIComponent("_给欢哥看")}/${encodeURIComponent("复核表.xlsx")}`);
      expect(encodedRes.status).toBe(200);
      await encodedRes.text();

      if (process.platform === "win32") {
        const leadingSlash = "/" + nestedFile.replace(/\\/g, "/");
        const slashRes = await post(leadingSlash);
        expect(slashRes.status).toBe(200);
        await slashRes.text();
      }

      // Exact top-level match in extra_roots must take priority over an archived nested copy in root_path
      const extraRoot = join(base, "extra-root");
      const extraTargetDir = join(extraRoot, "_给欢哥看");
      mkdirSync(extraTargetDir, { recursive: true });
      const extraExactFile = join(extraTargetDir, "复核表.xlsx");
      writeFileSync(extraExactFile, "latest-in-extra", "utf8");
      store.updateWork(work.id, { extra_roots: [extraRoot] });
      const priorityRes = await post("_给欢哥看\\复核表.xlsx");
      expect(priorityRes.status).toBe(200);
      const priorityJson = (await priorityRes.json()) as { revealed: string };
      expect(priorityJson.revealed.toLowerCase()).toBe(realpathSync.native(extraExactFile).toLowerCase());
    } finally {
      await service.close();
      store.close();
    }
  });

  it("updates local CLI agent command path, revokes stale trust, and rejects command updates on API agents", async () => {
    const base = mkdtempSync(join(tmpdir(), "myai-cmd-update-"));
    tempDirs.push(base);
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
    config.dataDir = dataDir;
    config.server.port = 0;
    config.agents = {
      codex: { label: "Codex", driver: "codex", transport: { kind: "local" }, command: "codex-old", enabled: true },
      deepseek: { label: "DeepSeek", driver: "openai-api", transport: { kind: "api", baseUrl: "https://api.deepseek.com/v1" }, enabled: true },
    };
    const store = new Store(join(dataDir, "myai.sqlite"), ["codex", "deepseek"]);
    const settings = new AgentSettings(config);
    const codexProv = providerFromConfig(config, "codex", settings);
    const dsProv = providerFromConfig(config, "deepseek", settings);
    const runner = new Runner(store, { codex: codexProv, deepseek: dsProv });
    const service = createServer({ config, store, runner, drivers: { codex: codexProv.adapter, deepseek: dsProv.adapter }, staticDir: dataDir });
    try {
      const addr = await service.listen(false);
      const put = (agentId: string, body: Record<string, unknown>) =>
        fetch(`http://127.0.0.1:${addr.port}/api/config/agents/${agentId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-MyAI-Token": service.token },
          body: JSON.stringify(body),
        });
      const listRes = await fetch(`http://127.0.0.1:${addr.port}/api/agents`, { headers: { "X-MyAI-Token": service.token } });
      const initialAgents = (await listRes.json()) as { agent_id: string; command?: string; endpoint_fingerprint?: string; trusted?: boolean }[];
      const oldCodex = initialAgents.find((a) => a.agent_id === "codex")!;
      expect(oldCodex.command).toBe("codex-old");

      // Trust the old endpoint first
      const trustRes = await put("codex", { trustFingerprint: oldCodex.endpoint_fingerprint });
      expect(trustRes.status).toBe(200);
      expect(((await trustRes.json()) as { trusted?: boolean }).trusted).toBe(true);

      // Update CLI command -> command updates and stale trust must be revoked
      const updateRes = await put("codex", { command: "C:\\tools\\codex-new.cmd" });
      expect(updateRes.status).toBe(200);
      const updated = (await updateRes.json()) as { command?: string; endpoint_fingerprint?: string; trusted?: boolean };
      expect(updated.command).toBe("C:\\tools\\codex-new.cmd");
      expect(updated.endpoint_fingerprint).not.toBe(oldCodex.endpoint_fingerprint);
      expect(updated.trusted).toBe(false);

      // API agent must reject command update with 400
      const apiRes = await put("deepseek", { command: "should-fail" });
      expect(apiRes.status).toBe(400);
      await apiRes.text();
    } finally {
      await service.close();
      store.close();
    }
  });
});

describe("probeViaSocks5Proxy", () => {
  const startMockSocks = (connectReplyCode: number) =>
    new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
      const srv = net.createServer((sock) => {
        let stage = 0;
        sock.on("data", (chunk) => {
          if (stage === 0 && chunk.length >= 3 && chunk[0] === 0x05) {
            stage = 1;
            sock.write(Buffer.from([0x05, 0x00]));
          } else if (stage === 1 && chunk.length >= 7 && chunk[0] === 0x05 && chunk[1] === 0x01) {
            stage = 2;
            sock.write(Buffer.from([0x05, connectReplyCode, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          }
        });
      });
      srv.listen(0, "127.0.0.1", () => {
        const { port } = srv.address() as net.AddressInfo;
        resolve({
          port,
          close: () => new Promise<void>((r) => srv.close(() => r())),
        });
      });
    });

  it("returns false when local SOCKS5 proxy is alive but upstream CONNECT fails, and true on 0x00", async () => {
    const deadUpstream = await startMockSocks(0x04); // Host unreachable
    const okUpstream = await startMockSocks(0x00); // Succeeded
    try {
      const target = { protocol: "https:" as const, host: "api.anthropic.com", port: 443 };
      expect(await probeViaSocks5Proxy({ kind: "socks", host: "127.0.0.1", port: deadUpstream.port }, target, 1500)).toBe(false);
      expect(await probeViaSocks5Proxy({ kind: "socks", host: "127.0.0.1", port: okUpstream.port }, target, 1500)).toBe(true);
    } finally {
      await deadUpstream.close();
      await okUpstream.close();
    }
  });

  it("sends Proxy-Authorization on HTTP proxy probes and completes TLS before auth on HTTPS proxies", async () => {
    const authSrv = net.createServer((sock) => {
      sock.once("data", (chunk) => {
        const req = chunk.toString("latin1");
        if (req.includes("Proxy-Authorization: Basic dXNlcjpwYXNz\r\n")) {
          sock.end("HTTP/1.1 200 Connection Established\r\n\r\n");
        } else {
          sock.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        }
      });
    });
    await new Promise<void>((resolve) => authSrv.listen(0, "127.0.0.1", resolve));
    const authPort = (authSrv.address() as net.AddressInfo).port;

    let tlsFirstChunk = Buffer.alloc(0);
    const fakeTlsSrv = net.createServer((sock) => {
      sock.once("data", (chunk) => {
        tlsFirstChunk = Buffer.from(chunk);
        sock.destroy();
      });
    });
    await new Promise<void>((resolve) => fakeTlsSrv.listen(0, "127.0.0.1", resolve));
    const tlsPort = (fakeTlsSrv.address() as net.AddressInfo).port;

    try {
      const target = { protocol: "https:" as const, host: "api.example.com", port: 443 };
      expect(await probeViaHttpProxy({ kind: "http", host: "127.0.0.1", port: authPort, authHeader: "Basic dXNlcjpwYXNz" }, target, 1000)).toBe(true);
      expect(await probeViaHttpProxy({ kind: "http", host: "127.0.0.1", port: authPort }, target, 1000)).toBe(false);
      expect(await probeViaHttpProxy({ kind: "http", host: "127.0.0.1", port: tlsPort, tls: true, authHeader: "Basic dXNlcjpwYXNz" }, target, 1000)).toBe(false);
      expect(tlsFirstChunk.length).toBeGreaterThan(0);
      expect(tlsFirstChunk[0]).toBe(0x16);
      expect(tlsFirstChunk.toString("latin1")).not.toContain("Proxy-Authorization");
    } finally {
      await new Promise<void>((resolve) => authSrv.close(() => resolve()));
      await new Promise<void>((resolve) => fakeTlsSrv.close(() => resolve()));
    }
  });
});
