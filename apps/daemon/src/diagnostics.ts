import { codexEnv, codexLogin } from "./codex-home.ts";
import { spawn } from "node:child_process";
import { z } from "zod";
import type { ApiResponse } from "@myai/shared/contracts";
import { keyOptional, type AgentConfig, type Config } from "./config.ts";
import { apiKeyEnvs, childEnv, exec, localCommand } from "./drivers/spawn.ts";
import type { DriverAdapter } from "./drivers/types.ts";
import type { AgentSettings } from "./settings.ts";

export type AgentDiagnostic = ApiResponse<"diagnoseAgent">;
export type AgentQuotaSummary = ApiResponse<"agentQuotas">["agents"][number];
type CheckItem = AgentDiagnostic["checks"][number];
type QuotaItem = AgentDiagnostic["quotas"][number];

const numericAmount = z.union([
  z.number().finite(),
  z.string().regex(/^-?\d+(?:\.\d{1,6})?$/),
]);

const deepseekBalanceSchema = z.object({
  is_available: z.boolean().optional(),
  balance_infos: z.array(z.object({
    currency: z.string().regex(/^[A-Z]{2,8}$/),
    total_balance: numericAmount,
    granted_balance: numericAmount.optional(),
    topped_up_balance: numericAmount.optional(),
  })).optional(),
});

const moonshotBalanceSchema = z.object({
  data: z.object({
    available_balance: z.number(),
    voucher_balance: z.number().optional(),
    cash_balance: z.number().optional(),
  }).optional(),
});

function maskHint(key?: string) {
  return key ? "••••" + (key.length >= 12 ? key.slice(-4) : "") : null;
}

export function sanitizeDiagnosticText(raw: string, secret?: string): string {
  const mask = secret?.includes("*") ? "•••" : "***";
  let clean = raw.replace(/\s+/g, " ").trim();
  if (secret && secret.length >= 1) {
    clean = clean.split(secret).join(mask);
    const trimmed = secret.trim();
    if (trimmed.length >= 1 && trimmed !== secret) clean = clean.split(trimmed).join(mask);
  }
  clean = clean
    .replace(/\bBearer\s+\S+/gi, `Bearer ${mask}`)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, mask)
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|token|secret|password)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;}{\]]+)/gi,
      `$1${mask}`,
    );
  return clean.slice(0, 200);
}

function sanitizeReport(report: AgentDiagnostic, secret?: string): AgentDiagnostic {
  const s = (v: string) => sanitizeDiagnosticText(v, secret);
  const sn = (v: string | null) => (v === null ? null : s(v));
  return {
    ...report,
    account: {
      summary: sn(report.account.summary),
      switch_hint: sn(report.account.switch_hint),
      can_switch_in_terminal: report.account.can_switch_in_terminal,
    },
    quotas: report.quotas.map((q) => ({
      label: s(q.label),
      value: s(q.value),
      reset_at: sn(q.reset_at),
    })),
    quota_note: sn(report.quota_note),
    checks: report.checks.map((c) => ({
      ...c,
      label: s(c.label),
      detail: s(c.detail),
    })),
  };
}

export function parseClaudeAuthStatus(stdout: string): { loggedIn: boolean; subscription?: string } | null {
  const m = /"loggedIn"\s*:\s*(true|false)/.exec(stdout);
  if (!m) return null;
  const sub = /"subscriptionType"\s*:\s*"([^"]{1,40})"/.exec(stdout)?.[1];
  return { loggedIn: m[1] === "true", subscription: sub };
}

function posixQuote(s: string) {
  return "'" + s.replaceAll("'", "'\\''") + "'";
}

function remoteScriptToken(path: string) {
  return path.startsWith("~/") ? "$HOME/" + posixQuote(path.slice(2)) : posixQuote(path);
}

const codexRateWindowSchema = z.object({
  usedPercent: z.number().finite().min(0).max(100),
  windowDurationMins: z.number().finite().positive().optional(),
  resetsAt: z.number().finite().positive().nullable().optional(),
});

const codexRateLimitsResultSchema = z.object({
  rateLimits: z.object({
    primary: codexRateWindowSchema.nullable().optional(),
    secondary: codexRateWindowSchema.nullable().optional(),
  }).nullable().optional(),
});

export function parseCodexRateLimits(payload: unknown): QuotaItem[] {
  const parsed = codexRateLimitsResultSchema.safeParse(payload);
  if (!parsed.success || !parsed.data.rateLimits) return [];
  const quotas: QuotaItem[] = [];
  const windows = [parsed.data.rateLimits.primary, parsed.data.rateLimits.secondary];
  for (const win of windows) {
    if (!win) continue;
    const mins = win.windowDurationMins;
    const windowLabel = typeof mins === "number"
      ? (mins === 300
        ? "5 小时剩余"
        : mins < 1440
          ? `${Math.max(1, Math.round(mins / 60))} 小时剩余`
          : mins >= 7 * 1440
            ? "周额度剩余"
            : `${Math.max(1, Math.round(mins / 1440))} 天剩余`)
      : "周期剩余";
    const remaining = Math.max(0, Math.min(100, Math.round(100 - win.usedPercent)));
    const resetAt = typeof win.resetsAt === "number" && win.resetsAt > 1_000_000_000
      ? new Date(win.resetsAt * 1000).toISOString()
      : null;
    quotas.push({
      label: `Codex · ${windowLabel}`,
      value: `${remaining}%`,
      reset_at: resetAt,
    });
  }
  return quotas;
}

async function fetchCodexRateLimits(command: NonNullable<AgentConfig["command"]>, stripEnv: string[]): Promise<QuotaItem[]> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    let requested = false;
    const call = localCommand(command, ["app-server"]);
    const child = spawn(call.file, call.args, {
      shell: false,
      windowsHide: true,
      env: codexEnv(childEnv(stripEnv)),
      stdio: ["pipe", "pipe", "ignore"],
    });
    const finish = (items: QuotaItem[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      resolve(items);
    };
    const timer = setTimeout(() => finish([]), 6000);
    const requestLimits = () => {
      if (requested || settled) return;
      requested = true;
      try {
        child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");
        child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }) + "\n");
      } catch {
        finish([]);
      }
    };
    child.on("error", () => finish([]));
    child.on("close", () => finish([]));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
          if (msg.id === 1) {
            requestLimits();
          } else if (msg.id === 2) {
            finish(msg.result ? parseCodexRateLimits(msg.result) : []);
            return;
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
    });
    try {
      child.stdin?.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "myai", version: "0.1.0" } },
      }) + "\n");
    } catch {
      finish([]);
    }
  });
}

export function parseAgyUsageTsv(stdout: string): QuotaItem[] {
  const quotas: QuotaItem[] = [];
  const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
  for (const line of stdout.split(/\r?\n/)) {
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 3 || !cols[0] || !cols[1] || !cols[2]) continue;
    const [group, windowName, pct, resetRaw] = cols;
    if (!/^\d{1,3}(?:\.\d{1,2})?%$/.test(pct)) continue;
    if (/[\\/]/.test(group) || /[\\/]/.test(windowName)) continue;
    const windowLabel = /five hour/i.test(windowName)
      ? "5 小时剩余"
      : /weekly/i.test(windowName)
        ? "周额度剩余"
        : windowName;
    const resetAt = resetRaw && !resetRaw.startsWith("1970-01-01") && isoRe.test(resetRaw) ? resetRaw : null;
    quotas.push({
      label: `${group} · ${windowLabel}`,
      value: pct,
      reset_at: resetAt,
    });
  }
  return quotas;
}

async function fetchDeepSeekBalance(key: string): Promise<QuotaItem[]> {
  try {
    const res = await fetch("https://api.deepseek.com/user/balance", {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const parsed = deepseekBalanceSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.balance_infos?.length) return [];
    return parsed.data.balance_infos.map((info) => {
      const details: string[] = [];
      if (info.topped_up_balance !== undefined) details.push(`充值 ${info.topped_up_balance}`);
      if (info.granted_balance !== undefined) details.push(`赠送 ${info.granted_balance}`);
      return {
        label: `DeepSeek 余额 (${info.currency})`,
        value: `${info.total_balance} ${info.currency}${details.length ? `（${details.join(" / ")}）` : ""}`,
        reset_at: null,
      };
    });
  } catch {
    return [];
  }
}

async function fetchMoonshotBalance(origin: string, key: string): Promise<QuotaItem[]> {
  try {
    const res = await fetch(origin + "/v1/users/me/balance", {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const parsed = moonshotBalanceSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.data) return [];
    const d = parsed.data.data;
    const parts: string[] = [];
    if (d.cash_balance !== undefined) parts.push(`现金 ${d.cash_balance.toFixed(2)}`);
    if (d.voucher_balance !== undefined) parts.push(`代金券 ${d.voucher_balance.toFixed(2)}`);
    return [{
      label: "Kimi / Moonshot 可用余额",
      value: `${d.available_balance.toFixed(2)}${parts.length ? `（${parts.join(" / ")}）` : ""}`,
      reset_at: null,
    }];
  } catch {
    return [];
  }
}

export async function diagnoseAgent(
  id: string,
  config: Config,
  agent: AgentConfig,
  driver: DriverAdapter,
  settings: AgentSettings,
): Promise<AgentDiagnostic> {
  const checks: CheckItem[] = [];
  const quotas: QuotaItem[] = [];
  let quotaNote: string | null = null;
  let accountSummary: string | null = null;
  let switchHint: string | null = null;
  let canSwitchInTerminal = false;
  const stripEnv = apiKeyEnvs(config);
  let activeSecret: string | undefined;

  if (agent.enabled) {
    checks.push({
      id: "enabled",
      label: "引擎开关",
      status: "ok",
      detail: "已启用，可参与对话和模型同步。",
      fix_action: null,
    });
  } else {
    checks.push({
      id: "enabled",
      label: "引擎开关",
      status: "error",
      detail: "当前处于「已停用」状态。即使已保存密钥，也必须先启用开关才能使用。",
      fix_action: "enable",
    });
  }

  if (agent.transport.kind === "api") {
    const url = new URL(agent.transport.baseUrl);
    checks.push({
      id: "endpoint",
      label: "API 地址",
      status: "ok",
      detail: `目标接口：${url.origin}${url.pathname.replace(/\/+$/, "") || ""}`,
      fix_action: null,
    });
    const cred = settings.credential(id);
    activeSecret = cred.key;
    const optional = cred.storage !== "locked" && keyOptional(agent);
    if (cred.key) {
      const envName = "apiKeyEnv" in agent ? agent.apiKeyEnv : undefined;
      accountSummary = cred.source === "env"
        ? `环境变量 ${envName ?? "API_KEY"}（${maskHint(cred.key)}）`
        : `${cred.storage === "dpapi" ? "Windows 账户保护的密钥" : "本地明文密钥"}（${maskHint(cred.key)}）`;
      switchHint = "如需更换账号或密钥，直接在下方粘贴新的 API Key 并保存即可。";
      checks.push({
        id: "auth",
        label: "API 密钥",
        status: "ok",
        detail: `已检测到 ${accountSummary}。`,
        fix_action: null,
      });
    } else if (cred.storage === "locked") {
      accountSummary = "无法解锁密钥";
      checks.push({
        id:"auth", label:"API 密钥", status:"error", fix_action:"set_key",
        detail:"请使用原 Windows 账户重启，或重新输入并保存密钥。",
      });
    } else if (optional) {
      accountSummary = "本机服务（免密钥）";
      checks.push({
        id: "auth",
        label: "API 密钥",
        status: "ok",
        detail: "本机回环地址支持免密钥调用。",
        fix_action: null,
      });
    } else {
      accountSummary = "未配置 API 密钥";
      checks.push({
        id: "auth",
        label: "API 密钥",
        status: "error",
        detail: "未保存 API Key，请在下方粘贴有效密钥并点击「保存密钥」。",
        fix_action: "set_key",
      });
    }

    if (cred.key || optional) {
      const modelsUrl = agent.transport.baseUrl.replace(/\/+$/, "") + "/models";
      try {
        const res = await fetch(modelsUrl, {
          headers: cred.key ? { Authorization: "Bearer " + cred.key } : {},
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => {});
          checks.push({
            id: "connectivity",
            label: "接口鉴权与连通性",
            status: "error",
            detail: `鉴权失败（HTTP ${res.status}）：请确认密钥是否有效、未过期且与当前接口地址匹配。`,
            fix_action: "set_key",
          });
        } else if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          checks.push({
            id: "connectivity",
            label: "接口鉴权与连通性",
            status: "warn",
            detail: `拉取模型列表返回 HTTP ${res.status}，请检查网络、代理或服务商状态。`,
            fix_action: null,
          });
        } else {
          const payload = (await res.json().catch(() => null)) as { data?: unknown } | null;
          if (!payload || !Array.isArray(payload.data)) {
            checks.push({
              id: "connectivity",
              label: "接口鉴权与连通性",
              status: "warn",
              detail: "接口返回 HTTP 200，但模型列表 JSON 格式不符合 OpenAI 规范，请核对 API 基础地址。",
              fix_action: null,
            });
          } else {
            const liveIds = payload.data
              .map((m) => (m && typeof m === "object" && "id" in m && typeof m.id === "string" ? m.id.trim() : ""))
              .filter(Boolean);
            if (payload.data.length > 0 && liveIds.length === 0) {
              checks.push({
                id: "connectivity",
                label: "接口鉴权与连通性",
                status: "warn",
                detail: "接口返回了非标准的模型列表条目（缺少有效模型 ID），请核对 API 基础地址。",
                fix_action: null,
              });
            } else {
              checks.push({
                id: "connectivity",
                label: "接口鉴权与连通性",
                status: "ok",
                detail: liveIds.length
                  ? `连接与鉴权正常，接口返回 ${liveIds.length} 个可用模型。`
                  : "连接与鉴权正常（返回空模型列表）。",
                fix_action: null,
              });
              if (agent.defaultModel && liveIds.length && !liveIds.includes(agent.defaultModel)) {
                checks.push({
                  id: "default_model",
                  label: "默认模型校验",
                  status: "warn",
                  detail: `当前默认模型「${agent.defaultModel}」不在最新模型列表（如 ${liveIds.slice(0, 3).join("、")}）中，建议同步模型并重新选择。`,
                  fix_action: "sync_models",
                });
              } else {
                checks.push({
                  id: "default_model",
                  label: "默认模型校验",
                  status: "ok",
                  detail: agent.defaultModel ? `当前默认模型：${agent.defaultModel}` : "将使用服务端推荐默认模型。",
                  fix_action: null,
                });
              }
            }
          }
        }
      } catch {
        checks.push({
          id: "connectivity",
          label: "接口鉴权与连通性",
          status: "error",
          detail: "无法连接到 API 接口（超时或网络错误），请检查本机网络与代理设置。",
          fix_action: null,
        });
      }

      if (cred.key && url.origin === "https://api.deepseek.com") {
        quotas.push(...(await fetchDeepSeekBalance(cred.key)));
      } else if (cred.key && (url.origin === "https://api.moonshot.cn" || url.origin === "https://api.moonshot.ai")) {
        quotas.push(...(await fetchMoonshotBalance(url.origin, cred.key)));
      }
    }
  } else {
    const health = await driver.health().catch(() => ({
      commandAvailable: false,
      filesReachable: null,
      sshConnected: false,
    }));
    if (agent.transport.kind === "ssh") {
      const hasPathMap = Boolean(agent.pathMap?.length);
      checks.push({
        id: "endpoint",
        label: "SSH 通道与远端命令",
        status: health.sshConnected && health.commandAvailable ? "ok" : "error",
        detail: !health.sshConnected
          ? `SSH 无法连接到目标主机「${agent.transport.target}」，请检查虚拟机是否开机以及 ~/.ssh/config 免密配置。若无需虚拟机隔离，可删除此自定义引擎后重新添加，并选择「本机 CLI」直接使用。`
          : !health.commandAvailable
            ? `SSH 已连上，但远端路径「${agent.command}」不可执行，请核对远端 CLI 安装路径。`
            : `SSH 主机「${agent.transport.target}」连通，远端命令可执行。`,
        fix_action: null,
      });
      if (health.sshConnected && health.commandAvailable && hasPathMap && health.filesReachable === false) {
        checks.push({
          id: "path_map",
          label: "共享目录映射",
          status: "error",
          detail: "已配置共享目录映射，但远端读写探测失败，请检查虚拟机挂载路径与远端脚本权限。",
          fix_action: null,
        });
      }
    } else {
      checks.push({
        id: "endpoint",
        label: "本机 CLI 命令",
        status: health.commandAvailable ? "ok" : "error",
        detail: health.commandAvailable
          ? "已找到本机可执行命令。"
          : "未找到或无法执行该 CLI 命令，请确认客户端已安装且路径有效。",
        fix_action: null,
      });
    }

    if (agent.driver === "codex" && agent.transport.kind === "local" && health.commandAvailable) {
      canSwitchInTerminal = true;
      switchHint = "点击「切换账号」将打开终端执行 codex logout 并重新登录新账号。";
      try {
        const [res, codexQuotas] = await Promise.all([
          codexLogin(agent.command, codexEnv(childEnv(stripEnv))),
          fetchCodexRateLimits(agent.command, stripEnv),
        ]);
        quotas.push(...codexQuotas);
        if (!codexQuotas.length) {
          quotaNote = "点击打开原生终端输入 /status 查 5h/周限额";
        }
        const loggedOut = res.status === "logged_out";
        const codexDual = settings.codexAuth(id);
        const codexApiCred = settings.codexApiCredential(id);
        if (codexApiCred.key) activeSecret = codexApiCred.key;
        if (loggedOut && !codexApiCred.key) quotaNote = "请先在 MyAI 中登录 Codex";
        accountSummary = sanitizeDiagnosticText(res.line);
        checks.push({
          id: "auth",
          label: "会员账号登录状态",
          status: loggedOut ? (codexApiCred.key && codexDual.mode !== "subscription" ? "warn" : "error") : "ok",
          detail: loggedOut
            ? (codexApiCred.key && codexDual.mode !== "subscription"
                ? "MyAI 的 Codex 会员目录尚未登录，当前仅 API 通道可用。"
                : "MyAI 的 Codex 独立目录尚未登录，请点击「一键打开登录终端」。")
            : `当前登录：${accountSummary}`,
          fix_action: loggedOut ? "launch_login" : null,
        });
        if (codexDual.mode !== "subscription" || codexApiCred.key || codexApiCred.storage === "locked") {
          const modeLabel: Record<typeof codexDual.mode, string> = {
            subscription: "仅会员",
            api_first: "API 优先",
            subscription_first: "会员优先",
            api_only: "仅 API",
          };
          const effectiveLimit = Math.max(0, codexDual.api_budget_usd - codexDual.api_reserve_usd);
          checks.push({
            id: "codex_dual_auth",
            label: "Codex 双通道策略",
            status: codexApiCred.storage === "locked" ? "error" : codexApiCred.key ? "ok" : "warn",
            detail: codexApiCred.storage === "locked"
              ? `模式：${modeLabel[codexDual.mode]} · API 密钥已锁定，请使用原账户重启或重新保存。`
              : codexApiCred.key
              ? `模式：${modeLabel[codexDual.mode]} · 独立 API 密钥已配置，可用消费上限 $${effectiveLimit.toFixed(2)}（预算 $${codexDual.api_budget_usd.toFixed(2)}，预留 $${codexDual.api_reserve_usd.toFixed(2)}）。`
              : `模式：${modeLabel[codexDual.mode]} · 尚未配置独立 API 密钥。`,
            fix_action: null,
          });
        }
      } catch {
        quotaNote = "点击打开原生终端输入 /status 查 5h/周限额";
        accountSummary = "未能读取登录状态";
        checks.push({
          id: "auth",
          label: "账号登录状态",
          status: "warn",
          detail: "查询 codex login status 失败，请点击「一键打开登录终端」确认登录状态。",
          fix_action: "launch_login",
        });
      }
    } else if (agent.driver === "gemini" && agent.transport.kind === "local" && health.commandAvailable) {
      switchHint = "Antigravity CLI 账号与本机 Antigravity 客户端绑定，如需换号请在 Antigravity 中切换账号后重新诊断。";
      try {
        const call = localCommand(agent.command, ["usage"]);
        const res = await exec(call.file, call.args, { timeout: 20000, windowsHide: true, env: childEnv(stripEnv) });
        const parsedQuotas = parseAgyUsageTsv(res.stdout);
        quotas.push(...parsedQuotas);
        accountSummary = "已通过本机 Antigravity 登录";
        checks.push({
          id: "auth",
          label: "账号登录与额度",
          status: "ok",
          detail: parsedQuotas.length
            ? `Antigravity 登录有效，已通过官方 agy usage 获取 ${parsedQuotas.length} 项额度状态。`
            : "Antigravity CLI 响应正常。",
          fix_action: null,
        });
      } catch {
        accountSummary = "登录状态未确认";
        checks.push({
          id: "auth",
          label: "账号登录与额度",
          status: "warn",
          detail: "调用 agy usage 未成功，请确认已在 Antigravity 登录并保持网络通畅。",
          fix_action: "launch_login",
        });
      }
    } else if (agent.driver === "claude") {
      canSwitchInTerminal = true;
      accountSummary = agent.transport.kind === "ssh"
        ? `SSH 隔离环境（${agent.transport.target}）`
        : "本机 Claude CLI";
      switchHint = "点击「一键打开登录终端」运行 claude auth login 即可登录或切换账号。";
      quotaNote = "Claude 5h/周订阅额度请在 Claude 终端内运行 /usage 查看；若触发限额，MyAI 也会自动展示官方返回的重置时间。";
      if (health.commandAvailable) {
        const isSsh = agent.transport.kind === "ssh";
        const hasPathMap = Boolean(agent.pathMap?.length);
        const mappingOk = !isSsh || (!hasPathMap && health.filesReachable === null) || health.filesReachable === true;
        let authProbe: { loggedIn: boolean; subscription?: string } | null = null;
        if (mappingOk) {
          try {
            if (agent.transport.kind === "ssh" && typeof agent.command === "string") {
              const probeId = `diag-${Date.now().toString(36)}`;
              const encoded = [agent.transport.remoteScratchDir, agent.command, "auth", "status"]
                .map((v) => posixQuote(Buffer.from(v).toString("base64")));
              const remoteCmd = [remoteScriptToken(agent.transport.remoteScript), probeId, ...encoded].join(" ");
              const sshArgs = [
                "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
                "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "--", agent.transport.target, remoteCmd,
              ];
              const sshBin = process.platform === "win32" ? "ssh.exe" : "ssh";
              const res = await exec(sshBin, sshArgs, { timeout: 12000, windowsHide: true, env: childEnv(stripEnv) });
              authProbe = parseClaudeAuthStatus(res.stdout + "\n" + res.stderr);
            } else {
              const call = localCommand(agent.command, ["auth", "status"]);
              const res = await exec(call.file, call.args, { timeout: 20000, windowsHide: true, env: childEnv(stripEnv) });
              authProbe = parseClaudeAuthStatus(res.stdout + "\n" + res.stderr);
            }
          } catch {
            authProbe = null;
          }
        }
        if (!mappingOk) {
          checks.push({
            id: "auth",
            label: "隔离通道与登录态",
            status: "error",
            detail: "SSH 通道已连通，但目录映射或远端脚本探测未通过，无法确认隔离通道就绪。",
            fix_action: null,
          });
        } else if (authProbe?.loggedIn === true) {
          const sub = authProbe.subscription ? `（${authProbe.subscription}）` : "";
          accountSummary = agent.transport.kind === "ssh"
            ? `SSH 隔离环境（${agent.transport.target}）· 已登录${sub}`
            : `本机 Claude CLI · 已登录${sub}`;
          checks.push({
            id: "auth",
            label: "隔离通道与登录态",
            status: "ok",
            detail: isSsh
              ? (hasPathMap
                  ? `SSH 通道、目录映射与 Claude 登录态均已就绪${sub}。`
                  : `SSH 纯对话通道（零宿主机目录暴露）与 Claude 登录态均已就绪${sub}。`)
              : `本机 Claude CLI 与登录态均已就绪${sub}（只读模式已锁定工具白名单并禁用用户 hooks）。`,
            fix_action: null,
          });
        } else if (authProbe?.loggedIn === false) {
          checks.push({
            id: "auth",
            label: "隔离通道与登录态",
            status: "error",
            detail: "Claude 尚未登录或 OAuth 登录已过期，请点击「打开登录终端」运行 claude auth login。",
            fix_action: "launch_login",
          });
        } else {
          checks.push({
            id: "auth",
            label: "隔离通道与登录态",
            status: "warn",
            detail: isSsh
              ? (hasPathMap
                  ? "SSH 通道与目录映射就绪；未能读取 Claude 登录态，请在终端确认（若对话提示未登录请点右侧按钮）。"
                  : "SSH 纯对话通道就绪（零宿主机目录暴露）；未能读取 Claude 登录态，请在终端确认。")
              : "本机 Claude CLI 可执行（只读模式已锁定工具白名单并禁用用户 hooks）；未能读取登录态，请在终端确认。",
            fix_action: "launch_login",
          });
        }
      }
    }
  }

  const overall = checks.some((c) => c.status === "error")
    ? "error"
    : checks.some((c) => c.status === "warn")
      ? "warn"
      : "ok";

  return sanitizeReport({
    agent_id: id,
    overall,
    account: {
      summary: accountSummary,
      switch_hint: switchHint,
      can_switch_in_terminal: canSwitchInTerminal,
    },
    quotas,
    quota_note: quotaNote,
    checks,
  }, activeSecret);
}

export async function fetchAgentQuota(
  id: string,
  config: Config,
  agent: AgentConfig,
  settings: AgentSettings,
  resetAt: string | null = null,
): Promise<AgentQuotaSummary> {
  const checkedAt = Date.now();
  const quotas: QuotaItem[] = [];
  let quotaNote: string | null = null;
  let activeSecret: string | undefined;
  const stripEnv = apiKeyEnvs(config);
  const activeReset = resetAt && Number.isFinite(Date.parse(resetAt)) && Date.parse(resetAt) > checkedAt ? resetAt : null;

  if (!agent.enabled) {
    return { agent_id: id, quotas: [], quota_note: null, reset_at: activeReset, checked_at: checkedAt };
  }

  if (agent.transport.kind === "api") {
    const cred = settings.credential(id);
    activeSecret = cred.key;
    try {
      const url = new URL(agent.transport.baseUrl);
      if (cred.key && url.origin === "https://api.deepseek.com") {
        quotas.push(...(await fetchDeepSeekBalance(cred.key)));
        if (!quotas.length) quotaNote = "暂未能读取 DeepSeek 余额";
      } else if (cred.key && (url.origin === "https://api.moonshot.cn" || url.origin === "https://api.moonshot.ai")) {
        quotas.push(...(await fetchMoonshotBalance(url.origin, cred.key)));
        if (!quotas.length) quotaNote = "暂未能读取 Kimi 余额";
      } else if (cred.storage === "locked") {
        quotaNote = "无法解锁密钥";
      } else if (!cred.key && !keyOptional(agent)) {
        quotaNote = "未配置 API 密钥";
      } else {
        quotaNote = "按量计费 · 余额请在服务商后台查看";
      }
    } catch {
      quotaNote = "按量计费 · 余额请在服务商后台查看";
    }
  } else if (agent.driver === "gemini" && agent.transport.kind === "local") {
    try {
      const call = localCommand(agent.command, ["usage"]);
      const res = await exec(call.file, call.args, { timeout: 20000, windowsHide: true, env: childEnv(stripEnv) });
      quotas.push(...parseAgyUsageTsv(res.stdout));
      if (!quotas.length) quotaNote = "请在小窗口或终端运行 agy usage 查询";
    } catch {
      quotaNote = "请在小窗口或终端运行 agy usage 查询";
    }
  } else if (agent.driver === "codex" && agent.transport.kind === "local" && agent.command) {
    try {
      quotas.push(...(await fetchCodexRateLimits(agent.command, stripEnv)));
      if (!quotas.length) quotaNote = "点击打开原生终端输入 /status 查 5h/周限额";
    } catch {
      quotaNote = "点击打开原生终端输入 /status 查 5h/周限额";
    }
  } else if (agent.driver === "codex") {
    quotaNote = "点击打开原生终端输入 /status 查 5h/周限额";
  } else if (agent.driver === "claude") {
    quotaNote = "尚无有效的 Claude 额度回执。可在原生终端输入 /usage 查看。";
  }

  const s = (v: string) => sanitizeDiagnosticText(v, activeSecret);
  return {
    agent_id: id,
    quotas: quotas.map((q) => ({ label: s(q.label), value: s(q.value), reset_at: q.reset_at ? s(q.reset_at) : null })),
    quota_note: quotaNote ? s(quotaNote) : null,
    reset_at: activeReset,
    checked_at: checkedAt,
  };
}
