// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, Work } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import type { AgentInfo } from "../src/lib/api.ts";
import { ChatPane } from "../src/components/ChatPane.tsx";
import { RoomTabs } from "../src/components/RoomTabs.tsx";
import { Sidebar } from "../src/components/Sidebar.tsx";
import { MarkdownContent } from "../src/lib/markdown.tsx";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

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

describe("QuoteBlock one-click roundtable sync and solo forward", () => {
  it("sends or forwards ONLY the quote block text and hides dispatch buttons on system headers", async () => {
    const onSendToMain = vi.fn(async (_raw: string) => true);
    const onForwardToSolo = vi.fn((_raw: string, _target: string) => {});

    const md = [
      "这里是很长的单间正文，不应该被转发出去。",
      "",
      "> [来自 克小姐 单间 · 全局 #10]",
      "",
      "**圆桌同步（请代发）：**",
      "",
      "> v2.2 已交付：正文与 SI 组装稿已就绪。",
      "> 独立复验指定 Codex。",
    ].join("\n");

    await act(async () => {
      root.render(
        <MarkdownContent
          text={md}
          quoteActions={{
            onSendToMain,
            soloTargets: [{ id: "codex", label: "Codex" }],
            onForwardToSolo,
          }}
        />,
      );
    });

    // Only the real summary quote block gets dispatch buttons, NOT the system provenance quote
    const sendMainBtns = host.querySelectorAll("[data-quote-to-main]");
    expect(sendMainBtns).toHaveLength(1);
    const toSoloBtns = host.querySelectorAll("[data-quote-to-solo]");
    expect(toSoloBtns).toHaveLength(1);

    await act(async () => {
      (sendMainBtns[0] as HTMLButtonElement).click();
    });
    expect(onSendToMain).toHaveBeenCalledTimes(1);
    expect(onSendToMain).toHaveBeenCalledWith("v2.2 已交付：正文与 SI 组装稿已就绪。\n独立复验指定 Codex。");

    await act(async () => {
      (toSoloBtns[0] as HTMLButtonElement).click();
    });
    const codexTarget = host.querySelector('[data-quote-to-solo-target="codex"]') as HTMLButtonElement;
    expect(codexTarget).toBeTruthy();
    await act(async () => {
      codexTarget.click();
    });
    expect(onForwardToSolo).toHaveBeenCalledTimes(1);
    expect(onForwardToSolo).toHaveBeenCalledWith(
      "v2.2 已交付：正文与 SI 组装稿已就绪。\n独立复验指定 Codex。",
      "codex",
    );
  });

  it("allows quoting solo messages to roundtable with zero targets (quote-only without dispatching)", async () => {
    const agent: AgentInfo = {
      agent_id: "codex",
      label: "Codex",
      driver: "codex",
      enabled: true,
      default_model: null,
      default_effort: null,
      is_custom: false,
      remote_host_hint: null,
      auth: { kind: "local_cli", source: "cli", configured: true, masked_hint: null },
      capabilities: {
        allowAutoParticipate: true,
        canAccessLocalFiles: true,
        authKind: "local_cli",
        canSelectModelPerTurn: true,
        supportedEfforts: ["medium"],
        canResumeSession: true,
        supportsPerTurnSystemPrompt: true,
        canEnforceReadOnly: true,
        canStopMidTurn: true,
        reportsUsageLimitResetAt: false,
      },
    };
    const soloMsg: Message = {
      id: 42,
      work_id: "w1",
      room: "codex",
      sender_kind: "agent",
      sender_id: "codex",
      intent: "normal",
      content_md: "单间调研结论",
      mentions_json: "[]",
      quoted_msg_id: null,
      run_id: null,
      choices_json: "[]",
      chosen_choice_id: null,
      created_at: 1,
    };
    const onQuoteToMain = vi.fn(async () => true);
    const renderPane = (healthMap = new Map()) =>
      act(async () => {
        root.render(
          <ChatPane
            workRootPath={null}
            room="codex"
            messages={[soloMsg]}
            activeRuns={[]}
            failedRuns={[]}
            streamBuffers={new Map()}
            notices={[]}
            agents={[agent]}
            memberAgents={[agent]}
            canQuoteToMain={true}
            healthMap={healthMap}
            selectedQuoteIds={[42]}
            onToggleQuoteId={() => {}}
            onClearQuoteIds={() => {}}
            onChoose={async () => {}}
            onStopRun={async () => {}}
            onQuoteToMain={onQuoteToMain}
          />,
        );
      });

    await renderPane();
    const findBtn = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(label));
    const quoteOnlyBtn = findBtn(zhCN.quoteNoDispatch);
    expect(quoteOnlyBtn).toBeTruthy();
    await act(async () => {
      quoteOnlyBtn!.click();
    });
    // Refreshing healthMap after manually clearing targets must not re-select members.
    await renderPane(new Map());
    const submitBtn = findBtn(zhCN.quoteSendOnly);
    expect(submitBtn).toBeTruthy();
    expect(submitBtn!.disabled).toBe(false);
    await act(async () => {
      submitBtn!.click();
    });
    expect(onQuoteToMain).toHaveBeenCalledWith([42], []);
  });

  it("renders sidebar collapse button in Sidebar and expand button in RoomTabs when collapsed", async () => {
    const onCollapse = vi.fn();
    const onExpand = vi.fn();
    const work: Work = {
      id: "w1",
      title: "测试工作",
      root_path: null,
      extra_roots: [],
      members: ["codex", "claude"],
      work_mode: "standard",
      rigor_level: "L1",
      language_mode: "auto",
      write_policy: "read_only",
      auto_approve_peer_ask: false,
      board_version: 0,
      created_at: 1,
      updated_at: 1,
    };
    await act(async () => {
      root.render(
        <div>
          <Sidebar
            works={[work]}
            activeWorkId="w1"
            runningWorkIds={new Set()}
            agents={[]}
            healthMap={new Map()}
            refreshingHealth={false}
            globalSettings={{
              uiLanguage: "zh-CN",
              defaultRootPath: null,
              defaultRigorLevel: "L1",
              maxRelayHops: 3,
              chatMaxResponders: 2,
              desktopNotifications: true,
              autoUpdateCheck: false,
              showAuditBadges: false,
              theme: "light",
              fontScale: "md",
            } as unknown as Parameters<typeof Sidebar>[0]["globalSettings"]}
            onSelectWork={() => {}}
            onCreateWork={async () => {}}
            onDeleteWork={async () => {}}
            onRefreshHealth={() => {}}
            onOpenSettings={() => {}}
            onSelectEngine={() => {}}
            onToggleCollapse={onCollapse}
          />
          <RoomTabs
            work={work}
            activeRoom="main"
            allAgents={[]}
            healthMap={new Map()}
            runningRooms={new Set()}
            wsConnected={true}
            boardOpen={false}
            pendingProposalCount={0}
            mainHasHistory={false}
            sidebarCollapsed={true}
            onToggleSidebar={onExpand}
            onSaveRoot={async () => {}}
            onSelectRoom={() => {}}
            onToggleRigor={() => {}}
            onChangeWorkMode={() => {}}
            onToggleBoard={() => {}}
            onUpdateMembers={async () => {}}
          />
        </div>,
      );
    });
    const collapseBtn = host.querySelector('[data-toggle-sidebar="collapse"]') as HTMLButtonElement | null;
    const expandBtn = host.querySelector('[data-toggle-sidebar="expand"]') as HTMLButtonElement | null;
    expect(collapseBtn).toBeTruthy();
    expect(expandBtn).toBeTruthy();
    await act(async () => {
      collapseBtn!.click();
      expandBtn!.click();
    });
    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(onExpand).toHaveBeenCalledTimes(1);
  });
});
