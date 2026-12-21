import { RoomEngineSettings } from "../src/components/RoomEngineSettings.tsx";
import { GlobalSettingsSchema } from "@myai/shared/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Message, Run } from "@myai/shared/contracts";
import { zhCN } from "@myai/shared/i18n/zh-CN";
import type { AgentInfo } from "../src/lib/api.ts";
import { formatNumber } from "../src/lib/agentTheme.ts";
import { ChatPane } from "../src/components/ChatPane.tsx";
import { EngineDrawer } from "../src/components/EngineDrawer.tsx";
import { RoomTabs } from "../src/components/RoomTabs.tsx";
import { SettingsCenter } from "../src/components/SettingsCenter.tsx";

const AGENT: AgentInfo = {
  agent_id: "codex",
  label: "Codex",
  driver: "codex",
  enabled: true,
  default_model: null,
  default_effort: "medium",
  is_custom:false, remote_host_hint: null,
  auth: { kind: "local_cli", configured: true, source: "cli", masked_hint: null },
  capabilities: {
    allowAutoParticipate: true, canAccessLocalFiles: true,
    authKind: "local_cli",
    canSelectModelPerTurn: true,
    supportedEfforts: ["low", "medium", "high"],
    canResumeSession: true,
    supportsPerTurnSystemPrompt: false,
    canEnforceReadOnly: true,
    canStopMidTurn: true,
    reportsUsageLimitResetAt: false,
  },
};

const CHOICE_MSG: Message = {
  id: 1,
  work_id: "w1",
  room: "main",
  sender_id: "codex",
  sender_kind: "agent",
  intent: "proposal",
  content_md: "请选择方案",
  mentions_json: "[]",
  choices_json: JSON.stringify([{ id: "opt-a", label: "采用方案 A" }]),
  chosen_choice_id: null,
  quoted_msg_id: null,
  run_id: "r1",
  created_at: 1,
};

describe("T9 UI component guards", () => {
  it("keeps distinct borders for finished replies, human messages and pushback", () => {
    const reply = { ...CHOICE_MSG, intent: "normal" as const, choices_json: null };
    const messages: Message[] = [
      reply,
      { ...reply, id: 2, sender_id: "gemini" },
      { ...reply, id: 3, sender_id: "human", sender_kind: "human", run_id: null },
      { ...reply, id: 4, intent: "pushback" },
    ];
    const html = renderToStaticMarkup(
      <ChatPane workRootPath={null} room="main" messages={messages} activeRuns={[]} failedRuns={[]}
        streamBuffers={new Map()} notices={[]} agents={[AGENT]} memberAgents={[AGENT]} canQuoteToMain={false}
        healthMap={new Map()} selectedQuoteIds={[]} onToggleQuoteId={() => {}} onClearQuoteIds={() => {}}
        onChoose={async () => {}} onStopRun={async () => {}} onQuoteToMain={async () => true} />
    );
    expect(html).toContain("var(--agent-codex-border)");
    expect(html).toContain("var(--agent-gemini-border)");
    expect(html).toContain("border-[var(--user-bubble-border)]");
    expect(html).toContain("border-[var(--status-warn-border)]");
  });

  it("uses verified historical input numbers and preserves the original audit tooltip", () => {
    const reply: Message = {...CHOICE_MSG, choices_json:null, content_md:"旧引用 #205", run_audit:{
      actual_model_id:null,prompt_sha256:null,input_msg_range:"#203..#206",display_input_range:"#198、#200、#201"
    }};
    const html = renderToStaticMarkup(
      <ChatPane workRootPath={null} room="main" messages={[reply]} activeRuns={[]} failedRuns={[]}
        streamBuffers={new Map()} notices={[]} agents={[AGENT]} memberAgents={[AGENT]} canQuoteToMain={false}
        healthMap={new Map()} selectedQuoteIds={[]} onToggleQuoteId={() => {}} onClearQuoteIds={() => {}}
        onChoose={async () => {}} onStopRun={async () => {}} onQuoteToMain={async () => true} />
    );
    expect(html).toContain("#198、#200、#201");
    expect(html).toContain("正文可能含旧编号");
    expect(html).toContain("#203..#206");
    expect(html).toContain("旧引用 #205");
  });

  it("keeps live progress and ignores step examples in fenced code", () => {
    const active = { id:"r1",room:"main",agent_id:"codex",work_id:"w1",started_at:1,status:"running" } as Run;
    const text = "[STEP done] 校验\n[STEP doing] 修改\n[STEP todo] 测试\n~~~\n[STEP done] 示例\n~~~";
    const html = renderToStaticMarkup(
      <ChatPane workRootPath={null} room="main" messages={[]} activeRuns={[active]} failedRuns={[]}
        streamBuffers={new Map([["r1",text]])} notices={[]} agents={[AGENT]} memberAgents={[AGENT]} canQuoteToMain={false}
        healthMap={new Map()} selectedQuoteIds={[]} onToggleQuoteId={() => {}} onClearQuoteIds={() => {}}
        onChoose={async () => {}} onStopRun={async () => {}} onQuoteToMain={async () => true} />
    );
    expect(html).toContain("步骤进度 1/3");
    expect(html).toContain("◐");
    expect(html).toContain("[STEP done] 示例");
  });

  it("reveals a target outside the recent chat page for evidence jumps", () => {
    const html = renderToStaticMarkup(
      <ChatPane
        workRootPath={null}
        room="main"
        locateId="message-3" messages={Array.from({length: 60}, (_, i) => ({...CHOICE_MSG, id: i+1}))}
        activeRuns={[]}
        failedRuns={[]}
        streamBuffers={new Map()}
        notices={[]}
        agents={[AGENT]}
        memberAgents={[AGENT]}
        canQuoteToMain={false}
        isReadOnlyMain={true}
        healthMap={new Map()}
        selectedQuoteIds={[]}
        onToggleQuoteId={() => {}}
        onClearQuoteIds={() => {}}
        onChoose={async () => {}}
        onStopRun={async () => {}}
        onQuoteToMain={async () => true}
      />,
    );
    expect(html).toContain('id="message-3"');
    expect(html).toContain('id="message-60"');
  });

  it("disables decision choice buttons in historical read-only main room", () => {
    const html = renderToStaticMarkup(
      <ChatPane
        workRootPath={null}
        room="main"
        messages={[CHOICE_MSG]}
        activeRuns={[]}
        failedRuns={[]}
        streamBuffers={new Map()}
        notices={[]}
        agents={[AGENT]}
        memberAgents={[AGENT]}
        canQuoteToMain={false}
        isReadOnlyMain={true}
        healthMap={new Map()}
        selectedQuoteIds={[]}
        onToggleQuoteId={() => {}}
        onClearQuoteIds={() => {}}
        onChoose={async () => {}}
        onStopRun={async () => {}}
        onQuoteToMain={async () => true}
      />,
    );
    expect(html).toContain("采用方案 A");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>采用方案 A<\/button>/);
  });

  it("U31 attaches progress, retry, publish and supplement actions to the original blind prompt", () => {
    const prompt: Message = { ...CHOICE_MSG, room: "codex", sender_kind: "human", sender_id: "human", run_id: null };
    const render = (published: boolean, status: "failed" | "running") => renderToStaticMarkup(
      <ChatPane workRootPath={null} room="codex" messages={[prompt]} activeRuns={[]} failedRuns={[]}
        streamBuffers={new Map()} notices={[]} agents={[AGENT]} memberAgents={[AGENT]} canQuoteToMain
        healthMap={new Map()} selectedQuoteIds={[]} onToggleQuoteId={() => {}} onClearQuoteIds={() => {}}
        onChoose={async () => {}} onStopRun={async () => {}} onQuoteToMain={async () => true}
        onBlindAction={async () => {}} blindGroups={[{ id: "group", published, members: [
          { agent_id: "codex", trigger_msg_id: prompt.id, latest_run_id: "a", status },
          { agent_id: "claude", trigger_msg_id: 2, latest_run_id: "b", status: "completed" },
        ] }]} />);
    expect(render(false, "running")).toContain(zhCN.blindProgress + " 1/2");
    expect(render(false, "running")).not.toContain(zhCN.blindPublish);
    expect(render(false, "failed")).toContain(zhCN.blindPublish);
    expect(render(false, "failed")).toContain(zhCN.blindRetry);
    expect(render(true, "failed")).toContain(zhCN.blindSupplement);
    expect(render(true, "failed")).not.toContain(zhCN.blindRetry);
  });

  it("hides solo quote controls when work has fewer than 2 members", () => {
    const soloMsg: Message = { ...CHOICE_MSG, room: "codex", choices_json: null };
    const html = renderToStaticMarkup(
      <ChatPane
        workRootPath={null}
        room="codex"
        messages={[soloMsg]}
        activeRuns={[]}
        failedRuns={[]}
        streamBuffers={new Map()}
        notices={[]}
        agents={[AGENT]}
        memberAgents={[AGENT]}
        canQuoteToMain={false}
        isReadOnlyMain={false}
        healthMap={new Map()}
        selectedQuoteIds={[]}
        onToggleQuoteId={() => {}}
        onClearQuoteIds={() => {}}
        onChoose={async () => {}}
        onStopRun={async () => {}}
        onQuoteToMain={async () => true}
      />,
    );
    expect(html).not.toContain(zhCN.quoteToMain);
    expect(html).not.toContain(zhCN.quoteModeEnter);
  });

  it("renders em-dash for unreported token counts instead of 0", () => {
    expect(formatNumber(undefined, "en")).toBe("—");
    expect(formatNumber(0, "en")).toBe("0");

    const html = renderToStaticMarkup(
      <EngineDrawer
        agent={AGENT}
        models={[]}
        globalUsage={{ agent_id: "codex", runs: 1, usage: {} }}
        hasActiveWork={false}
        onClose={() => {}}
        onRefreshHealth={async () => {}}
        onUpdateAgent={async () => {}}
        onSaveSecret={async () => {}}
        onDeleteSecret={async () => {}}
        onLaunchLogin={async () => {}}
      />,
    );
    expect(html).toContain("—");
    expect(html).not.toMatch(/font-mono font-medium[^>]*>0<\/div>/);
  });

  it("renders handoff badge in ChatPane and manual-only badge for agy in chat/autonomous mode", () => {
    const handoffMsg: Message = { ...CHOICE_MSG, intent: "handoff", choices_json: null };
    const chatHtml = renderToStaticMarkup(
      <ChatPane
        workRootPath={null}
        room="main"
        messages={[handoffMsg]}
        activeRuns={[]}
        failedRuns={[]}
        streamBuffers={new Map()}
        notices={[]}
        agents={[AGENT]}
        memberAgents={[AGENT]}
        canQuoteToMain={true}
        workMode="autonomous"
        healthMap={new Map()}
        selectedQuoteIds={[]}
        onToggleQuoteId={() => {}}
        onClearQuoteIds={() => {}}
        onChoose={async () => {}}
        onStopRun={async () => {}}
        onQuoteToMain={async () => true}
      />,
    );
    expect(chatHtml).toContain(zhCN.handoffBadge);

    const agyAgent: AgentInfo = {
      ...AGENT,
      agent_id: "gemini",
      label: "Gemini",
      driver: "gemini",
      capabilities: { ...AGENT.capabilities, allowAutoParticipate: false },
    };
    const tabsHtml = renderToStaticMarkup(
      <RoomTabs onSaveRoot={async () => {}}
        work={{
          id: "w1",
          title: "闲聊",
          root_path: null,
          rigor_level: "L1",
          work_mode: "chat",
          language_mode: "auto",
          board_version: 0,
          members: ["codex", "gemini"],
          created_at: 1,
          updated_at: 1,
        }}
        activeRoom="main"
        allAgents={[AGENT, agyAgent]}
        healthMap={new Map()}
        runningRooms={new Set()}
        wsConnected={true}
        boardOpen={false}
        pendingProposalCount={0}
        mainHasHistory={false}
        onSelectRoom={() => {}}
        onToggleRigor={() => {}}
        onChangeWorkMode={() => {}}
        onToggleBoard={() => {}}
        onUpdateMembers={async () => {}}
      />,
    );
    expect(tabsHtml).toContain(zhCN.manualMentionOnlyBadge);

    const settingsHtml = renderToStaticMarkup(
      <SettingsCenter
        initialTab="engines"
        initialAgentId="gemini"
        agents={[AGENT, agyAgent]}
        savingModelAgents={new Set()}
        modelCatalogs={
          new Map([
            ["gemini", { status: "ready", models: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }] }],
          ])
        }
        healthMap={
          new Map([
            [
              "gemini",
              {
                agent_id: "gemini",
                command_available: true,
                ssh_connected: null,
                auth_status: "expired",
                files_reachable: true,
                capabilities: agyAgent.capabilities,
              },
            ],
          ])
        }
        globalSettings={{
          ...GlobalSettingsSchema.parse({}),
          defaultRootPath: null,
          defaultRigorLevel: "L1",
          defaultLanguageMode: "auto",
          uiTheme: "light",
          uiLanguage: "zh-CN",
          maxRelayHops: 3,
          chatMaxResponders: 2,
        }}
        usageSummary={{ global: [], work: null, workId: null }}
        activeWorkId={null}
        onClose={() => {}}
        savingSettings={false}
        settingsError={null}
        onSaveGlobalSettings={async () => true}
        onUpdateAgent={async () => {}}
        onSyncModels={async () => {}}
        onReloadModels={async () => {}}
        onSaveSecret={async () => {}}
        onDeleteSecret={async () => {}}
        onLaunchLogin={async () => {}}
        onRefreshHealth={async () => {}}
        onRefreshUsage={async () => {}}
      />,
    );
    expect(settingsHtml).toContain(zhCN.syncModelsBtn);
    expect(settingsHtml).toContain("Gemini 4 Neon (High)");
    expect(settingsHtml).toContain(zhCN.agyTosNotice);
    expect(settingsHtml).toContain(zhCN.authExpired);
    expect(settingsHtml).toContain(zhCN.online);
  });
});

it("shows only supported Codex effort choices for the current work model", () => {
  const agent: AgentInfo = {...AGENT, default_model:"astra", default_effort:"persistent",
    capabilities:{...AGENT.capabilities,supportedEfforts:["max","ultra","persistent"]}};
  const render = (model:string) => renderToStaticMarkup(<RoomEngineSettings agent={agent}
    workOverride={{model}} onUpdate={async()=>{}}
    models={[{id:"astra",label:"Astra",efforts:["max","ultra","persistent","future-v2","constructor"]},
      {id:"sol",label:"Sol",efforts:["max","ultra"]},{id:"legacy",label:"Legacy"}]} />);
  expect(render("astra")).toContain('value="persistent"');
  expect(render("astra")).toContain('value="future-v2">future-v2</option>');
  expect(render("astra")).toContain('value="constructor">constructor</option>');
  expect(render("sol")).not.toContain("future-v2");
  expect(render("sol")).toContain('value="ultra"');
  expect(render("sol")).not.toContain("Persistent");
  expect(render("legacy")).not.toContain('value="ultra"');
});

it("shows message date, weekday and time in ChatPane and omits prompt hash from message headers", async () => {
  const { formatMessageTime } = await import("../src/components/ChatPane.tsx");
  const sampleTs = new Date(2026, 11, 16, 20, 54, 10).getTime();
  const sameYearNow = new Date(2026, 11, 16, 21, 0, 0);
  const nextYearNow = new Date(2027, 0, 1, 9, 0, 0);
  expect(formatMessageTime(sampleTs, "zh-CN", sameYearNow)?.label).toBe("12月16日 周三 20:54");
  expect(formatMessageTime(sampleTs, "zh-CN", nextYearNow)?.label).toBe("2026年12月16日 周三 20:54");
  expect(formatMessageTime(sampleTs, "en", sameYearNow)?.label).toBe("Wed, Dec 16 20:54");

  const hash = "a".repeat(64);
  const msgWithAudit: Message = {
    ...CHOICE_MSG,
    id: 77,
    choices_json: null,
    created_at: sampleTs,
    run_id: "r-audit",
    run_audit: {
      actual_model_id: "gpt-5.4",
      input_msg_range: "[上下文清单：本轮包含房间消息 #1..#2，共 2 条]",
      prompt_sha256: hash,
    },
  };
  const html = renderToStaticMarkup(
    <ChatPane
      showAuditBadges
      workRootPath={null}
      room="main"
      messages={[msgWithAudit]}
      activeRuns={[]}
      failedRuns={[]}
      streamBuffers={new Map()}
      notices={[]}
      agents={[AGENT]}
      memberAgents={[AGENT]}
      canQuoteToMain={false}
      healthMap={new Map()}
      selectedQuoteIds={[]}
      onToggleQuoteId={() => {}}
      onClearQuoteIds={() => {}}
      onChoose={async () => {}}
      onStopRun={async () => {}}
      onQuoteToMain={async () => true}
    />,
  );
  expect(html).toContain("12月16日 周三 20:54");
  expect(html).toContain("gpt-5.4");
  expect(html).toContain("消息 #1..#2");
  expect(html).not.toContain(zhCN.ledgerPromptHashLabel);
  expect(html).not.toContain(hash.slice(0, 12));
});
