import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

function listeningOrigin(message: unknown) {
  if (!message || typeof message !== "object" || !("type" in message) || message.type !== "listening") return;
  if (!("origin" in message) || typeof message.origin !== "string") throw new Error("Invalid daemon handshake");
  const url = new URL(message.origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.origin !== message.origin || url.port === "0")
    throw new Error("Invalid daemon origin");
  if (!("token" in message) || typeof message.token !== "string" || !/^[a-f0-9]{64}$/.test(message.token)) throw new Error("Invalid daemon token");
  return {origin:url.origin,token:message.token};
}

export function launchDaemon(executable: string, root: string, config: string, onRelaunch?: () => void) {
  const child = spawn(executable, ["--experimental-sqlite", "--conditions=myai-runtime",
    join(root,"apps","daemon","dist","index.js"), config], {
    cwd: root, env: {...process.env, ELECTRON_RUN_AS_NODE: "1", MYAI_ELECTRON_IPC: "1"},
    stdio: ["ignore","ignore","pipe","ipc"], windowsHide: true,
  });
  let diagnostic = "";
  child.stderr?.on("data", chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-2048); });
  // Windows can emit exit without close after the parent disconnects IPC.
  const exited = new Promise<void>(resolve => {
    child.once("exit", () => resolve());
    child.once("close", () => resolve());
  });
  const ready = new Promise<{origin:string;token:string}>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Daemon startup timed out")), 30000);
    const cleanup = () => { clearTimeout(timeout); child.off("message", onMessage); };
    const onMessage = (message: unknown) => {
      try {
        const origin = listeningOrigin(message);
        if (origin) { cleanup(); resolve(origin); }
      } catch (error) { cleanup(); reject(error); }
    };
    child.on("message", onMessage);
    if (onRelaunch) {
      child.on("message", (message: unknown) => {
        if (message && typeof message === "object" && "type" in message && message.type === "relaunch") {
          onRelaunch();
        }
      });
    }
    child.once("error", err => { cleanup(); reject(err); });
    child.once("exit", code => { cleanup(); reject(new Error(diagnostic.trim() || "Daemon exited: " + code)); });
  });
  let shutdown: Promise<void> | undefined;
  async function stop() {
    if (child.connected) child.disconnect();
    // Disconnect lets the daemon drain requests and stop its drivers first.
    let timer: NodeJS.Timeout | undefined;
    try {
      const ended = await Promise.race([exited.then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 30000); })]);
      if (!ended && child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") {
          await promisify(execFile)("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {windowsHide:true})
            .catch(error => { if (child.exitCode === null && child.signalCode === null) throw error; });
        } else child.kill("SIGKILL");
      }
      await exited;
    } finally { clearTimeout(timer); }
  }
  return {ready, exited, stop: () => shutdown ??= stop()};
}
