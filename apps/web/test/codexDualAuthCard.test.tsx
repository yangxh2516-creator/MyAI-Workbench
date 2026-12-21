// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexAuthStatus } from "@myai/shared/contracts";
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { CodexDualAuthCard } from "../src/components/CodexDualAuthCard.tsx";
import { Sidebar } from "../src/components/Sidebar.tsx";
import type { AgentHealth, AgentInfo, UpdateAgentPayload } from "../src/lib/api.ts";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function makeStatus(overrides?: Partial<CodexAuthStatus>): CodexAuthStatus {
  return {
    config: {
      mode: "api_first",
      api_budget_usd: 25,
      api_reserve_usd: 2,
      pause_on_unknown_usage: true,
      budget_reset_at: 0,
    },
    active_channel: "api",
    fallback_reason: null,
    api_key_configured: true,
    api_key_source: "secret",
    api_key_storage: "dpapi",
    api_key_masked: "••••9999",
    api_can_protect: true,
    api_spent_usd: 12.5,
    api_effective_limit_usd: 23,
    api_runs: 6,
    api_paused_reason: null,
    subscription_reset_at: null,
    api_home: "C:\\Users\\demo\\.myai-codex-api",
    ...overrides,
  };
}

function setInputValue(el: HTMLInputElement, value: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  nativeSetter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("CodexDualAuthCard", () => {
  it("renders status, spend progress, billing warning and handles mode, key, budget, reset and resume actions", async () => {
    const onUpdateAgent = vi.fn(async (_id: string, _body: UpdateAgentPayload) => {});
    const onSaveSecret = vi.fn(async (_id: string, _key: string) => {});
    const onDeleteSecret = vi.fn(async (_id: string) => {});
    const runAction = vi.fn(async (fn: () => Promise<void>) => {
      await fn();
    });

    const status = makeStatus({
      active_channel: "subscription",
      api_paused_reason: "上一轮 API 未返回用量回执，已按防超支策略暂停 API 通道",
      fallback_reason: "上一轮 API 未返回用量回执，已按防超支策略暂停 API 通道，已自动切回 Codex 会员模式。",
    });

    await act(async () => {
      root.render(
        <CodexDualAuthCard
          agentId="codex"
          status={status}
          busy={false}
          onUpdateAgent={onUpdateAgent}
          onSaveSecret={onSaveSecret}
          onDeleteSecret={onDeleteSecret}
          runAction={runAction}
        />,
      );
    });

    expect(host.textContent).toContain("双通道额度与自动切换");
    expect(host.querySelector("[data-codex-spend-summary]")?.textContent).toContain("$12.50 / $23.00");
    expect(host.textContent).toContain("关闭自动充值");
    expect(host.textContent).toContain("••••9999");

    // 1. Switch mode button
    const subFirstBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("会员优先"));
    expect(subFirstBtn).toBeTruthy();
    await act(async () => {
      subFirstBtn!.click();
    });
    expect(onUpdateAgent).toHaveBeenCalledWith("codex", { codexAuth: { mode: "subscription_first" } });

    // 2. Resume paused API channel
    const resumeBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("解除 API 暂停"));
    expect(resumeBtn).toBeTruthy();
    await act(async () => {
      resumeBtn!.click();
    });
    expect(onUpdateAgent).toHaveBeenCalledWith("codex", { resumeCodexApi: true });

    // 3. Save a new API key
    const keyInput = host.querySelector('input[type="password"]') as HTMLInputElement;
    expect(keyInput).toBeTruthy();
    await act(async () => {
      setInputValue(keyInput, "sk-proj-new-key-abcdef");
    });
    const saveKeyBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "保存密钥");
    expect(saveKeyBtn).toBeTruthy();
    await act(async () => {
      saveKeyBtn!.click();
    });
    expect(onSaveSecret).toHaveBeenCalledWith("codex", "sk-proj-new-key-abcdef");

    // 4. Delete existing API key
    const clearKeyBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("清除"));
    expect(clearKeyBtn).toBeTruthy();
    await act(async () => {
      clearKeyBtn!.click();
    });
    expect(onDeleteSecret).toHaveBeenCalledWith("codex");

    // 5. Modify budget & reserve then save guardrails
    const budgetInput = host.querySelector("[data-codex-budget-input]") as HTMLInputElement;
    const reserveInput = host.querySelector("[data-codex-reserve-input]") as HTMLInputElement;
    expect(budgetInput).toBeTruthy();
    expect(reserveInput).toBeTruthy();
    await act(async () => {
      setInputValue(budgetInput, "28");
      setInputValue(reserveInput, "3");
    });
    const saveGuardBtn = host.querySelector("[data-codex-save-budget]") as HTMLButtonElement;
    expect(saveGuardBtn.disabled).toBe(false);
    await act(async () => {
      saveGuardBtn.click();
    });
    expect(onUpdateAgent).toHaveBeenCalledWith("codex", {
      codexAuth: {
        api_budget_usd: 28,
        api_reserve_usd: 3,
        pause_on_unknown_usage: true,
      },
    });

    // 6. Reset spend period counter
    const resetBtn = host.querySelector("[data-codex-reset-budget]") as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn.click();
    });
    expect(onUpdateAgent).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({
        codexAuth: expect.objectContaining({ budget_reset_at: expect.any(Number) }),
        resumeCodexApi: true,
      }),
    );
  });

  it("shows live API channel spend in Sidebar engine status and reflects fallback transitions", async () => {
    const onSelectEngine = vi.fn();
    const baseAgent: AgentInfo = {
      agent_id: "codex",
      label: "Codex",
      driver: "codex",
      enabled: true,
      default_model: "gpt-5.4",
      default_effort: "medium",
      is_custom: false,
      remote_host_hint: null,
      auth: { kind: "local_cli", configured: true, source: "cli", masked_hint: null },
      capabilities: {
        allowAutoParticipate: true,
        canAccessLocalFiles: true,
        authKind: "local_cli",
        canSelectModelPerTurn: true,
        supportedEfforts: ["low", "medium", "high"],
        canResumeSession: true,
        supportsPerTurnSystemPrompt: false,
        canEnforceReadOnly: true,
        canStopMidTurn: true,
        reportsUsageLimitResetAt: false,
      },
      codex_auth: makeStatus({ active_channel: "api", api_spent_usd: 12.5, api_effective_limit_usd: 23 }),
    };
    const health: AgentHealth = {
      agent_id: "codex",
      command_available: true,
      auth_status: "logged_out",
      ssh_connected: null,
      files_reachable: true,
      network_ok: true,
      network_error: null,
      last_error: null,
      orphan_processes: [],
      capabilities: baseAgent.capabilities,
    };
    const settings = GlobalSettingsSchema.parse({});
    const renderSidebar = (agent: AgentInfo) => (
      <Sidebar
        works={[]}
        activeWorkId={null}
        runningWorkIds={new Set()}
        agents={[agent]}
        healthMap={new Map([["codex", health]])}
        refreshingHealth={false}
        globalSettings={settings}
        onSelectWork={() => {}}
        onCreateWork={async () => {}}
        onDeleteWork={async () => {}}
        onRenameWork={async () => {}}
        onRefreshHealth={() => {}}
        onOpenSettings={() => {}}
        onSelectEngine={onSelectEngine}
      />
    );

    await act(async () => {
      root.render(renderSidebar(baseAgent));
    });

    const apiRow = host.querySelector('[data-sidebar-codex-channel="api"]') as HTMLElement;
    expect(apiRow).toBeTruthy();
    expect(apiRow.textContent).toBe("API 通道 · 已估 $12.50/$23.00");
    // Even if subscription profile is logged_out, active API channel keeps Codex shown as online
    expect(host.textContent).not.toContain("未登录");

    await act(async () => {
      apiRow.click();
    });
    expect(onSelectEngine).toHaveBeenCalledWith("codex");

    // Fallback to subscription shows fallback badge + updated spend
    await act(async () => {
      root.render(
        renderSidebar({
          ...baseAgent,
          codex_auth: makeStatus({
            active_channel: "subscription",
            api_spent_usd: 23.1,
            api_effective_limit_usd: 23,
            fallback_reason: "API 已达安全上限，已自动切回 Codex 会员模式。",
          }),
        }),
      );
    });
    const fallbackRow = host.querySelector('[data-sidebar-codex-channel="subscription"]') as HTMLElement;
    expect(fallbackRow).toBeTruthy();
    expect(fallbackRow.textContent).toBe("会员通道（已切回）· API $23.10/$23.00");
  });
});
