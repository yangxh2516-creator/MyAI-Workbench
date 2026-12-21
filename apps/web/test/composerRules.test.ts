import { describe, expect, it } from "vitest";
import type { AgentHealth, AgentId, AgentInfo, ModelOption } from "../src/lib/api.ts";
import {
  appendDroppedFilePaths,
  canSelectModel,
  canStopRunNow,
  computeModelOptions,
  computeSupportedEfforts,
  extractMainMentions,
  formatDroppedFilePath,
  isUnsupportedExtractError,
  mainMentionNames,
  findBlockedMainTargets,
  isWriteDisabledForTargets,
  resolveComposerTargets,
  resolveDefaultRoom,
  resolveLocalFilePath,
  shouldAutoOpenBoard,
  shouldPreferPastedText,
} from "../src/lib/composerRules.ts";

const makeAgent = (
  agent_id: AgentId,
  supportedEfforts: ("low" | "medium" | "high")[],
  canStopMidTurn = true,
): AgentInfo => ({
  agent_id,
  label: agent_id, driver:"codex", enabled:true, default_model:null, default_effort:null, is_custom:false, remote_host_hint:null,
  auth:{kind:"local_cli",source:"cli",configured:true,masked_hint:null},
  capabilities: {
    allowAutoParticipate: true, canAccessLocalFiles:true, authKind:"local_cli", canSelectModelPerTurn: true,
    supportedEfforts,
    canResumeSession: true,
    supportsPerTurnSystemPrompt: true,
    canEnforceReadOnly: agent_id !== "gemini",
    canStopMidTurn,
    reportsUsageLimitResetAt: false,
  },
});

const AGENTS: AgentInfo[] = [
  makeAgent("claude", ["low", "high"]),
  makeAgent("codex", ["medium"]),
  makeAgent("gemini", ["low", "medium", "high"]),
];

describe("composerRules", () => {
  it("uses server-verified aliases for explicit targets without falling back to a pinned or implicit chat turn", () => {
    const agents = [...AGENTS.slice(0,2), {...AGENTS[2], label:"哈基咪", mention_aliases:["哈基咪","antigravity","旧昵称"]}];
    const targets = (text: string) => resolveComposerTargets({isMain:true,blindMode:false,blindTargets:[],soloAgent:null,
      text,agents,workMode:"chat"}).map(a => a.agent_id);
    expect(targets("@哈基咪，@旧昵称 @ANTIGRAVITY")).toEqual(["gemini"]);
    expect(targets("@陌生人 请看")).toEqual([]);
    expect(targets("@哈基咪" + "未分隔的正文".repeat(8))).toEqual([]);
    agents[2].mention_aliases = [];
    expect(targets("@哈基咪，请看")).toEqual([]);
    expect(targets("@gemini 请看")).toEqual(["gemini"]);
  });

  it("extracts @mentions while ignoring fenced and inline code and expanding @all", () => {
    const text = "```\n@claude\n```\n请 `@codex` 看一下，然后 @gemini 处理";
    expect(extractMainMentions(text, ["claude", "codex", "gemini"])).toEqual(["gemini"]);
    expect(extractMainMentions("@all 评审这个方案", ["claude", "codex", "gemini"])).toEqual([
      "claude",
      "codex",
      "gemini",
    ]);
  });

  it("computes supported efforts strictly from the mentioned agent in main", () => {
    const singleTargets = resolveComposerTargets({
      isMain: true,
      blindMode: false,
      blindTargets: [],
      soloAgent: null,
      text: "@codex 检查单测",
      agents: AGENTS,
    });
    expect(singleTargets.map((a) => a.agent_id)).toEqual(["codex"]);
    expect(computeSupportedEfforts(singleTargets)).toEqual(["medium"]);

    const pairTargets = resolveComposerTargets({
      isMain: true,
      blindMode: false,
      blindTargets: [],
      soloAgent: null,
      text: "@claude @codex 对比方案",
      agents: AGENTS,
    });
    expect(pairTargets.map((a) => a.agent_id)).toEqual(["claude", "codex"]);
    expect(computeSupportedEfforts(pairTargets)).toEqual([]);
    expect(computeSupportedEfforts([AGENTS[0], AGENTS[2]])).toEqual(["low", "high"]);
    expect(computeSupportedEfforts(pairTargets, true)).toEqual(["low", "medium", "high"]);
  });

  it("requires model selection on every roundtable target, but only one blind target", () => {
    const limited = { ...AGENTS[1], capabilities: { ...AGENTS[1].capabilities, canSelectModelPerTurn: false } };
    expect(canSelectModel([AGENTS[0], limited], false)).toBe(false);
    expect(canSelectModel([AGENTS[0], limited], true)).toBe(true);
    expect(canSelectModel(AGENTS, false)).toBe(true);
    expect(canSelectModel([], false)).toBe(false);
  });

  it("blocks unreachable agents in bound-directory works for manual @mention and @all", () => {
    const health = new Map<AgentId, AgentHealth>([
      [
        "claude",
        {
          agent_id: "claude",
          auth_status:"unknown", command_available: true,
          ssh_connected: true,
          files_reachable: false,
          capabilities: AGENTS[0].capabilities,
        },
      ],
      [
        "codex",
        {
          agent_id: "codex",
          auth_status:"unknown", command_available: true,
          ssh_connected: null,
          files_reachable: true,
          capabilities: AGENTS[1].capabilities,
        },
      ],
      [
        "gemini",
        {
          agent_id: "gemini",
          auth_status:"unknown", command_available: true,
          ssh_connected: null,
          files_reachable: true,
          capabilities: AGENTS[2].capabilities,
        },
      ],
    ]);

    expect(
      findBlockedMainTargets("@claude 看代码", AGENTS, "C:\\workspace\\demo-project", health).map((a) => a.agent_id),
    ).toEqual(["claude"]);
    expect(
      findBlockedMainTargets("@all 看代码", AGENTS, "C:\\workspace\\demo-project", health).map((a) => a.agent_id),
    ).toEqual(["claude"]);
    expect(findBlockedMainTargets("@codex 看代码", AGENTS, "C:\\workspace\\demo-project", health)).toEqual([]);
    // Unbound works (root_path === null) do not block on files_reachable
    expect(findBlockedMainTargets("@claude 聊聊架构", AGENTS, null, health)).toEqual([]);
  });

  it("gates stop button on queued vs starting vs running + canStopMidTurn", () => {
    expect(canStopRunNow("queued", false)).toBe(true);
    expect(canStopRunNow("starting", true)).toBe(true);
    expect(canStopRunNow("starting", false)).toBe(false);
    expect(canStopRunNow("running", true)).toBe(true);
    expect(canStopRunNow("running", false)).toBe(false);
    expect(canStopRunNow("completed", true)).toBe(false);
  });

  it("matches dynamic agent IDs with longest-first prefix safety", () => {
    expect(extractMainMentions("请 @kimi-pro 和 @deepseek 看一下", ["kimi", "kimi-pro", "deepseek"])).toEqual([
      "kimi-pro",
      "deepseek",
    ]);
    expect(extractMainMentions("@all 评审", ["deepseek", "kimi"])).toEqual(["deepseek", "kimi"]);
  });

  it("computes model dropdown options using intersection for both roundtable and blind multi-target", () => {
    const modelsMap = new Map<AgentId, ModelOption[]>([
      ["claude", [{ id: "m-shared", label: "Shared" }, { id: "claude-sonnet", label: "Sonnet" }]],
      ["codex", [{ id: "m-shared", label: "Shared" }, { id: "gpt-5", label: "GPT-5" }]],
      ["deepseek", [{ id: "deepseek-chat", label: "DeepSeek Chat" }]],
      ["kimi", [{ id: "moonshot-v1-auto", label: "Kimi Auto" }]],
    ]);
    expect(computeModelOptions([AGENTS[0]], modelsMap, false).map((m) => m.id)).toEqual([
      "m-shared",
      "claude-sonnet",
    ]);
    expect(computeModelOptions([AGENTS[0], AGENTS[1]], modelsMap, false).map((m) => m.id)).toEqual(["m-shared"]);
    expect(computeModelOptions([AGENTS[0], AGENTS[1]], modelsMap, true).map((m) => m.id)).toEqual(["m-shared"]);
    const ds = makeAgent("deepseek", []);
    const km = makeAgent("kimi", []);
    expect(computeModelOptions([ds, km], modelsMap, true)).toEqual([]);
  });

  it("resolves default room, auto-board visibility, and write disabling for pure API agents", () => {
    expect(resolveDefaultRoom({ members: ["codex"] })).toBe("codex");
    expect(resolveDefaultRoom({ members: ["claude", "codex"] })).toBe("main");

    expect(shouldAutoOpenBoard({ rigor_level: "L0", members: ["claude", "codex"], board_version: 2 })).toBe(false);
    expect(shouldAutoOpenBoard({ rigor_level: "L1", members: ["codex"], board_version: 2 })).toBe(false);
    expect(shouldAutoOpenBoard({ rigor_level: "L1", members: ["claude", "codex"], board_version: 0 })).toBe(false);
    expect(shouldAutoOpenBoard({ rigor_level: "L1", members: ["claude", "codex"], board_version: 1 })).toBe(true);
    expect(shouldAutoOpenBoard({ rigor_level: "L1", members: ["claude", "codex"], board_version: 0 }, true)).toBe(true);

    const apiAgent: AgentInfo = {
      ...makeAgent("deepseek", []),
      driver: "openai-api",
      capabilities: { ...makeAgent("deepseek", []).capabilities, canAccessLocalFiles: false, authKind: "api_key" },
    };
    expect(isWriteDisabledForTargets([apiAgent])).toBe(true);
    expect(isWriteDisabledForTargets([apiAgent, AGENTS[0]])).toBe(false);
  });

  it("aligns chat and autonomous main targets with allowAutoParticipate while preserving explicit @mentions", () => {
    const agy: AgentInfo = {
      ...AGENTS[2],
      capabilities: { ...AGENTS[2].capabilities, allowAutoParticipate: false },
    };
    const members = [AGENTS[1], agy]; // codex + agy

    // Implicit broadcast in chat excludes agy
    expect(
      resolveComposerTargets({
        isMain: true,
        blindMode: false,
        blindTargets: [],
        soloAgent: null,
        text: "大家随便聊聊",
        agents: members,
        workMode: "chat",
      }).map((a) => a.agent_id),
    ).toEqual(["codex"]);

    // @all in chat/autonomous excludes agy
    expect(
      resolveComposerTargets({
        isMain: true,
        blindMode: false,
        blindTargets: [],
        soloAgent: null,
        text: "@all 看看这个",
        agents: members,
        workMode: "autonomous",
      }).map((a) => a.agent_id),
    ).toEqual(["codex"]);

    // Explicit @gemini still targets agy
    expect(
      resolveComposerTargets({
        isMain: true,
        blindMode: false,
        blindTargets: [],
        soloAgent: null,
        text: "@gemini 帮我看一下",
        agents: members,
        workMode: "chat",
      }).map((a) => a.agent_id),
    ).toEqual(["gemini"]);
  });
});

it("distinguishes valid non-member names from prose, reserved IDs and code", () => {
  const targets = (text: string) => resolveComposerTargets({
    isMain: true, blindMode: false, blindTargets: [], soloAgent: null, agents: AGENTS, workMode: "chat", text,
  });
  expect([...mainMentionNames("@RETIRED-x @com1 @main mail@domain @@name @x")]).toEqual(["retired-x"]);
  expect(targets("@RETIRED-x")).toEqual([]);
  expect(targets("@retired @codex")).toEqual([AGENTS[1]]);
  const code = ["~~~ts", "@retired", "~~~", "`@other`"].join("\n");
  expect(mainMentionNames(code).size).toBe(0);
  expect(targets(code)).toEqual(AGENTS);
});

it("prefers pasted plain text over synthetic Office/PPT clipboard images while preserving screenshots and real files", () => {
  // PowerPoint/Excel/Word copy: both plain text and synthetic image.png
  expect(shouldPreferPastedText("幻灯片标题\n正文要点", [{ name: "image.png", type: "image/png" }])).toBe(true);
  expect(shouldPreferPastedText("表格单元格", [{ name: "", type: "image/png" }])).toBe(true);
  // Screenshot or pure image copy: no plain text
  expect(shouldPreferPastedText("", [{ name: "image.png", type: "image/png" }])).toBe(false);
  expect(shouldPreferPastedText("   \n ", [{ name: "image.png", type: "image/png" }])).toBe(false);
  // Real named image or non-image document copied from Explorer
  expect(shouldPreferPastedText("photo.png", [{ name: "photo.png", type: "image/png" }])).toBe(false);
  expect(shouldPreferPastedText("report.pdf", [{ name: "report.pdf", type: "application/pdf" }])).toBe(false);
  expect(
    shouldPreferPastedText("text", [
      { name: "image.png", type: "image/png" },
      { name: "slides.pptx", type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
    ]),
  ).toBe(false);
});

it("formats and appends local file paths via desktop bridge for oversized or unsupported files", () => {
  const file = new File(["big"], "dataset.zip", { type: "application/zip" });
  expect(resolveLocalFilePath(file, { getPathForFile: () => "F:\\New folder\\dataset.zip" })).toBe("F:\\New folder\\dataset.zip");
  expect(resolveLocalFilePath(file, { getPathForFile: () => { throw new Error("nope"); } })).toBeNull();
  expect(formatDroppedFilePath("F:\\data\\big.bin")).toBe("F:\\data\\big.bin");
  expect(formatDroppedFilePath("F:\\New folder\\big file.pdf")).toBe('"F:\\New folder\\big file.pdf"');
  expect(appendDroppedFilePaths("", ["F:\\New folder\\a.zip", "F:\\b.csv", "F:\\New folder\\a.zip"])).toBe(
    '"F:\\New folder\\a.zip"\nF:\\b.csv',
  );
  expect(appendDroppedFilePaths("请分析这个文件", ["F:\\New folder\\a.zip"])).toBe(
    '请分析这个文件\n"F:\\New folder\\a.zip"',
  );
  expect(isUnsupportedExtractError("暂不支持该文件格式（.zip）")).toBe(true);
  expect(isUnsupportedExtractError("文档中未提取到有效文字内容")).toBe(true);
  expect(isUnsupportedExtractError("网络超时")).toBe(false);
});
