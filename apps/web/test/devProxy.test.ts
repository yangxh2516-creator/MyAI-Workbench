import { createServer as httpServer, get } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer as viteServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { devServerOptions } from "../vite.config.ts";

const browserOrigin = "http://127.0.0.1:5173";
let dir: string, proxy: ViteDevServer | undefined, frontend: string, backend: string;
let requests = 0;
const upstream = httpServer((req, res) => {
  requests++;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ instance: "custom-port", origin: req.headers.origin }));
});
upstream.on("upgrade", (req, socket) => {
  requests++;
  // A recognizable response verifies the upgrade reached this specific backend.
  socket.end("HTTP/1.1 200 OK\r\nX-Backend-Origin: " + req.headers.origin + "\r\nContent-Length: 0\r\n\r\n");
});

function wsHandshake(origin: string) {
  return new Promise<{ status?: number; forwarded?: string | string[] }>((resolve, reject) => {
    const req = get(frontend + "/ws", { headers: { origin, connection: "Upgrade", upgrade: "websocket" } }, res => {
      res.resume();
      resolve({ status: res.statusCode, forwarded: res.headers["x-backend-origin"] });
    });
    req.on("error", reject);
  });
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "myai-dev-proxy-"));
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as AddressInfo).port;
  backend = "http://127.0.0.1:" + port;
  const file = join(dir, "config.json");
  await writeFile(file, JSON.stringify({
    server: { host: "127.0.0.1", port },
    dataDir: dir,
    agents: { test: { label: "Proxy test", driver: "openai-api", transport: { kind: "api", baseUrl: backend } } },
  }));
  const options = await devServerOptions(file, "");
  proxy = await viteServer({ configFile: false, root: dir, appType: "custom",
    optimizeDeps: { noDiscovery: true }, server: { ...options, port: 0, hmr: false } });
  await proxy.listen();
  frontend = "http://127.0.0.1:" + (proxy.httpServer!.address() as AddressInfo).port;
});
afterAll(async () => {
  await proxy?.close();
  await new Promise<void>(resolve => upstream.close(() => resolve()));
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("forwards HTTP and WS with the custom backend origin", async () => {
  const res = await fetch(frontend + "/api/config/agents", { headers: { origin: browserOrigin } });
  expect(await res.json()).toEqual({ instance: "custom-port", origin: backend });
  expect(await wsHandshake(browserOrigin)).toEqual({ status: 200, forwarded: backend });
});

it("rejects external HTTP and WS origins before contacting the backend", async () => {
  const before = requests;
  const origin = "https://untrusted.invalid";
  expect((await fetch(frontend + "/api/config/agents", { headers: { origin } })).status).toBe(403);
  expect((await wsHandshake(origin)).status).toBe(403);
  expect(requests).toBe(before);
});

it("uses the explicit daemon address ahead of the file port for both proxy targets", async () => {
  const options = await devServerOptions(join(dir, "config.json"), "http://127.0.0.1:41234");
  expect(options.proxy?.["/api"]).toMatchObject({ target: "http://127.0.0.1:41234" });
  expect(options.proxy?.["/ws"]).toMatchObject({ target: "ws://127.0.0.1:41234" });
});
