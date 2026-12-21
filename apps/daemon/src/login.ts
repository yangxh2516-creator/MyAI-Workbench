import { codexEnv } from "./codex-home.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Config } from "./config.ts";
import { StoreConflict } from "./db/store.ts";
import { apiKeyEnvs,childEnv,localCommand } from "./drivers/spawn.ts";

export class LoginWindows {
  private locks = new Map<string,number>();
  constructor(private readonly config:Config, private readonly launch = spawn) {}
  async open(id:string, mode: "login" | "switch" | "interactive" = "login") {
    const agent = this.config.agents[id];
    if (agent.transport.kind === "api" || !agent.command) throw new Error("API 引擎请设置密钥");
    const lockKey = mode === "interactive" ? `${id}:interactive` : id;
    if ((this.locks.get(lockKey) ?? 0) > Date.now()) throw new StoreConflict(mode === "interactive" ? "终端窗口刚打开，请稍候" : "登录窗口已打开");
    const switchCodex = mode === "switch" && agent.driver === "codex" && agent.transport.kind === "local";
    const args = mode === "interactive"
      ? []
      : agent.driver === "claude" ? ["auth","login"] : agent.driver === "codex" ? ["login"] : [];
    const sshBin = process.platform === "win32" ? "ssh.exe" : "ssh";
    let call;
    if (agent.transport.kind === "ssh") {
      if (typeof agent.command !== "string" || !/^\/[\w./-]+$/.test(agent.command) || !/^[\w.@-]+$/.test(agent.transport.target))
        throw new Error("SSH 登录配置无效");
      call = {file:sshBin,args:["-t","--",agent.transport.target,agent.command,...args]};
    } else call = localCommand(agent.command,args);
    if (process.platform !== "win32" && process.platform !== "darwin") throw new Error("登录窗口需要 Windows 或 macOS");
    if ([call.file,...call.args].some(arg => /[&|<>^%!"\r\n\x00]/.test(arg))) throw new Error("登录命令含不支持的字符");
    this.locks.set(lockKey, Date.now() + (mode === "interactive" ? 3000 : 60000));
    try {
      let child;
      const base = childEnv(apiKeyEnvs(this.config));
      const env = agent.driver === "codex" ? codexEnv(base) : base;
      if (process.platform === "darwin") {
        const posixQuote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
        const logoutCall = switchCodex ? localCommand(agent.command, ["logout"]) : null;
        const primaryCmd = [call.file, ...call.args].map(posixQuote).join(" ");
        const commandLine = switchCodex && logoutCall
          ? `${[logoutCall.file, ...logoutCall.args].map(posixQuote).join(" ")} && ${primaryCmd}`
          : primaryCmd;
        // Terminal.app does not inherit osascript's environment.
        const shellLine = agent.driver === "codex"
          ? `(unset CODEX_SQLITE_HOME CODEX_THREAD_ID && export CODEX_HOME=${posixQuote(env.CODEX_HOME!)} && ${commandLine})`
          : commandLine;
        const appleScript = [
          "on run argv",
          "  tell application \"Terminal\"",
          "    activate",
          "    do script (item 1 of argv)",
          "  end tell",
          "end run",
        ].join("\n");
        child = this.launch("osascript", ["-e", appleScript, "--", shellLine], {
          shell: false, env, stdio: "ignore",
        });
      } else {
        const quoteCmd = (arg: string) => (/\s/.test(arg) ? `"${arg}"` : arg);
        const logoutCall = switchCodex ? localCommand(agent.command, ["logout"]) : null;
        const cmdArgs = switchCodex && logoutCall
          ? ["/d","/s","/c","start","","cmd.exe","/k", `${[logoutCall.file, ...logoutCall.args].map(quoteCmd).join(" ")} && ${[call.file, ...call.args].map(quoteCmd).join(" ")}`]
          : ["/d","/s","/c","start","",call.file,...call.args];
        child = this.launch("cmd.exe",cmdArgs,{
          shell:false,env,stdio:"ignore",windowsHide:true,
        });
      }
      const [code] = await once(child,"exit");
      if (code !== 0) throw new Error("无法打开登录窗口");
    } catch (err) { this.locks.delete(lockKey); throw err; }
  }
}
