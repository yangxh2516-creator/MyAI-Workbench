import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const build = spawnSync(pnpmCmd, ["-r", "--filter", "@myai/daemon...", "build"], {
  cwd: root, stdio: "inherit", shell: process.platform === "win32",
});
if (build.status !== 0) process.exit(build.status ?? 1);

const webDir = join(root, "apps/web");
const require = createRequire(join(webDir, "package.json"));
const vite = join(dirname(require.resolve("vite/package.json")), "bin/vite.js");
const daemon = spawn(process.execPath,
  ["--experimental-sqlite", "--conditions=myai-runtime", "apps/daemon/dist/index.js"],
  { cwd: root, stdio: ["inherit", "inherit", "inherit", "ipc"] });
let web;
let exiting = false;
function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  process.exitCode = code;
  if (daemon.connected) daemon.disconnect();
  if (web && web.exitCode === null) web.kill();
}

daemon.once("message", ({ type, origin, bootstrapCode }) => {
  if (exiting || type !== "listening") return;
  console.log("MyAI development URL: http://127.0.0.1:5173/#bootstrap="+bootstrapCode);
  web = spawn(process.execPath, [vite], {
    cwd: webDir, stdio: "inherit", env: { ...process.env, MYAI_DAEMON_URL: origin },
  });
  web.once("exit", code => shutdown(code ?? 0));
  web.once("error", error => { console.error(error); shutdown(1); });
});
daemon.once("exit", code => shutdown(code ?? 0));
daemon.once("error", error => { console.error(error); shutdown(1); });
process.once("SIGINT", () => shutdown());
process.once("SIGTERM", () => shutdown());
