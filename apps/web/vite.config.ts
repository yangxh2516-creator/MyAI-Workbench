import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions, type ServerOptions } from "vite";
import { loadRuntimeConfig } from "../daemon/src/config.ts";

const DEV_PORT = 5173;
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${DEV_PORT}`, `http://localhost:${DEV_PORT}`]);

function isTrustedOrigin(origin: string | undefined): boolean {
  return !origin || ALLOWED_ORIGINS.has(origin);
}

// Vite calls bypass before opening an upstream socket, including for WS upgrades.
// Returning a path after ending the response tells Vite to skip this proxy.
const devOriginGuard: NonNullable<ProxyOptions["bypass"]> = (req, res) => {
  if (isTrustedOrigin(req.headers.origin)) return;
  if (res) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "仅接受本机开发源请求" }));
  } else {
    req.socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  }
  return req.url ?? "/";
};

export async function devServerOptions(configPath?: string, override?: string): Promise<ServerOptions> {
  const { server } = await loadRuntimeConfig(configPath, override);
  const origin = "http://" + server.host + ":" + server.port;
  return {
    host: "127.0.0.1",
    port: DEV_PORT,
    strictPort: true,
    headers:{"X-Frame-Options":"DENY","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"},
    proxy: {
      "/api": {
        target: origin,
        changeOrigin: true,
        bypass: devOriginGuard,
        configure(proxy) {
          proxy.on("proxyReq", (outgoing, req) => {
            if (isTrustedOrigin(req.headers.origin)) outgoing.setHeader("origin", origin);
          });
        },
      },
      "/ws": {
        target: origin.replace(/^http:/, "ws:"),
        ws: true,
        changeOrigin: true,
        bypass: devOriginGuard,
        configure(proxy) {
          proxy.on("proxyReqWs", (outgoing, req) => {
            if (isTrustedOrigin(req.headers.origin)) outgoing.setHeader("origin", origin);
          });
        },
      },
    },
  };
}

export default defineConfig(async ({ command, mode }) => ({
  plugins: [react(), tailwindcss()],
  // The packaged daemon allows local fonts only, including small KaTeX glyph sets.
  build: { rollupOptions:{input:{app:"index.html",mobile:"mobile/index.html"}}, assetsInlineLimit: (file: string) => file.endsWith(".woff2") ? false : undefined },
  server: command === "serve" && mode !== "test" ? await devServerOptions() : undefined,
}));
