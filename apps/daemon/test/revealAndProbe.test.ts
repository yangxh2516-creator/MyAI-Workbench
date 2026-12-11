import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/db/store.ts";
import { probeViaSocks5Proxy } from "../src/network-probe.ts";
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
});
