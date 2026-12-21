import { KeyStorageHint } from "./KeyStorageHint.tsx";
import { CodexDualAuthCard } from "./CodexDualAuthCard.tsx";
import { FactCardsSchema } from "@myai/shared/contracts";
import { SkillsPanel } from "./SkillsPanel.tsx";
import { SlashCommandsPanel } from "./SlashCommandsPanel.tsx";
import { WorkflowsPanel } from "./WorkflowsPanel.tsx";
import { requestDesktopPermission } from "../lib/desktopNotifications.ts";
import { AgentAvatar } from "./AgentAvatar.tsx";
import { effortLabel, modelEfforts, pinnedModelEffortLabel } from "./RoomEngineSettings.tsx";
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Info,
  KeyRound,
  Palette,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  Sliders,
  Stethoscope,
  Terminal,
  Trash2,
  Workflow as WorkflowIcon,
  X,
  XCircle,
} from "lucide-react";
import { getDictionary, useLang, useT, type UiLanguage } from "../lib/i18n.tsx";
import {
  api,
  type AgentDiagnostic,
  type AgentHealth,
  type AgentId,
  type AgentInfo,
  type CreateAgentPayload,
  type GlobalSettings,
  type ModelOption,
  type UpdateAgentPayload,
  type UsageRow,
  type UsageSummary,
} from "../lib/api.ts";
import { agentColors, formatCostUsd, formatNumber, formatResetAt } from "../lib/agentTheme.ts";
import { AddEngineForm, type PresetKey } from "./AddEngineForm.tsx";
import {IslandSettings} from "../island/IslandSettings.tsx";
import {UsageCenter} from "./UsageCenter.tsx";
import { ChatSoulPanel } from "./ChatSoulPanel.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";

export type SettingsTab = "general" | "appearance" | "skills" | "slash" | "workflows" | "engines" | "collab" | "usage" | "about";

export interface ModelCatalogEntry {
  status: "loading" | "ready" | "error";
  models: ModelOption[];
}

function FactEditor({cards, saving, save}: {cards: GlobalSettings["factCards"]; saving:boolean;
  save:(cards:GlobalSettings["factCards"]) => Promise<void>}) {
  const t = useT();
  const [draft,setDraft] = useState(cards);
  const count = draft.reduce((n,card) => n + [...card.text.trim()].length,0);
  const valid = FactCardsSchema.safeParse(draft);
  return <details className="space-y-2">
    <summary className="cursor-pointer">{t.factCards}</summary>
    <p className="text-xs text-[var(--text-muted)]">{t.factHint} {t.factRecall}</p>
    <fieldset disabled={saving} className="space-y-2">
      {draft.map((card,index) => <div key={index} className="flex flex-wrap items-center gap-2">
        <input className="min-w-0 flex-1 rounded border px-2 py-1" aria-label={t.factCards + " " + (index+1)}
          value={card.text} onChange={e => setDraft(draft.map((v,i) => i === index ? {...v,text:e.target.value} : v))} />
        <select aria-label={t.factCards + " " + (index+1) + " · " + t.factTrusted} value={card.visibility}
          onChange={e => setDraft(draft.map((v,i) => i === index ? {...v,visibility:e.target.value === "public" ? "public" : "trusted_only"} : v))}>
          <option value="trusted_only">{t.factTrusted}</option><option value="public">{t.factPublic}</option>
        </select>
        <button type="button" onClick={() => setDraft(draft.filter((_,i) => i !== index))}>{t.factRemove}</button>
      </div>)}
      <div className="flex items-center gap-3">
        <button type="button" disabled={draft.length >= 10} onClick={() => setDraft([...draft,{text:"",visibility:"trusted_only"}])}>{t.factAdd}</button>
        <span className="text-xs">{count}/400</span>
        <button type="button" disabled={!valid.success || JSON.stringify(cards) === JSON.stringify(valid.data)}
          onClick={() => valid.success && void save(valid.data)}>{t.factSave}</button>
      </div>
    </fieldset>
  </details>;
}

interface SettingsCenterProps {
  engineOnly?: boolean;
  onOpenGlobal?: () => void;
  initialTab: SettingsTab;
  usageIntent?:number;
  roomContext?:React.ReactNode;
  initialAgentId: AgentId | null;
  agents: readonly AgentInfo[];
  savingModelAgents: ReadonlySet<AgentId>;
  modelCatalogs: ReadonlyMap<AgentId, ModelCatalogEntry>;
  healthMap: ReadonlyMap<AgentId, AgentHealth>;
  refreshingHealth?: boolean;
  globalSettings: GlobalSettings;
  dataDir?: string | null;
  quotaMap?:ReadonlyMap<AgentId,import("../lib/api.ts").AgentQuotaSummary>;
  usageSummary: (UsageSummary & { workId: string | null }) | null;
  activeWorkId: string | null;
  onCheckEnvironment?: () => void;
  onClose: () => void;
  savingSettings: boolean;
  settingsError: string | null;
  onSaveGlobalSettings: (patch: Partial<GlobalSettings>) => Promise<boolean>;
  onUpdateAgent: (agentId: AgentId, body: UpdateAgentPayload) => Promise<void>;
  onSyncModels: (agentId: AgentId) => Promise<void>;
  onReloadModels: (agentId: AgentId) => Promise<void>;
  onCreateAgent?: (payload: CreateAgentPayload) => Promise<AgentInfo>;
  onDeleteAgent?: (agentId: AgentId) => Promise<void>;
  onSaveSecret: (agentId: AgentId, apiKey: string) => Promise<void>;
  onDeleteSecret: (agentId: AgentId) => Promise<void>;
  onLaunchLogin: (agentId: AgentId, mode?: "login" | "switch" | "interactive") => Promise<void>;
  onRefreshHealth: () => Promise<void>;
  onRefreshUsage: () => Promise<void>;
  onSlashCatalogChanged?: () => void;
  onOpenGuide?: () => void;
}

function UsageMiniCard({ title, row }: { title: string; row?: UsageRow }) {
  const t = useT();
  const lang = useLang();
  if (!row) {
    return (
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
        <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">{title}</div>
        <div className="mt-1 text-[12px] text-[var(--text-muted)]">{t.usageNoData}</div>
      </div>
    );
  }
  const cost = formatCostUsd(row.usage.cost_usd, lang);
  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
      <div className="mb-2 flex items-center justify-between text-[11.5px] font-semibold text-[var(--text-primary)]">
        <span>{title}</span>
        <span className="font-mono text-[var(--text-muted)]">
          {formatNumber(row.runs, lang)} {t.usageRuns}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 text-[11.5px]">
        <div>
          <div className="text-[var(--text-muted)]">{t.usageInputTokens}</div>
          <div className="font-mono font-medium text-[var(--text-primary)]">
            {formatNumber(row.usage.input_tokens, lang)}
          </div>
        </div>
        <div>
          <div className="text-[var(--text-muted)]">{t.usageOutputTokens}</div>
          <div className="font-mono font-medium text-[var(--text-primary)]">
            {formatNumber(row.usage.output_tokens, lang)}
          </div>
        </div>
        <div>
          <div className="text-[var(--text-muted)]">{t.usageCachedTokens}</div>
          <div className="font-mono font-medium text-[var(--text-primary)]">
            {formatNumber(row.usage.cached_input_tokens, lang)}
          </div>
        </div>
        {cost && (
          <div>
            <div className="text-[var(--text-muted)]">{t.usageCostUsd}</div>
            <div className="font-mono font-medium text-[var(--text-primary)]">{cost}</div>
          </div>
        )}
      </div>
      {row.usage.resetAt && (
        <div className="mt-2 rounded bg-[var(--status-warn-bg)] px-2 py-1 text-[11px] text-[var(--status-warn)]">
          {t.usageResetAt}：{formatResetAt(row.usage.resetAt, lang)}
        </div>
      )}
    </div>
  );
}

export function SettingsCenter({
  engineOnly = false,
  onOpenGlobal,
  initialTab,
  usageIntent,
  roomContext,
  initialAgentId,
  agents,
  modelCatalogs,
  savingModelAgents,
  healthMap,
  refreshingHealth = false,
  globalSettings,
  dataDir,
  usageSummary,
  quotaMap,
  activeWorkId,
  onCheckEnvironment,
  onClose,
  savingSettings,
  settingsError,
  onSaveGlobalSettings,
  onUpdateAgent,
  onSyncModels,
  onReloadModels,
  onCreateAgent,
  onDeleteAgent,
  onSaveSecret,
  onDeleteSecret,
  onLaunchLogin,
  onRefreshHealth,
  onRefreshUsage,
  onSlashCatalogChanged,
  onOpenGuide,
}: SettingsCenterProps) {
  const t = useT();
  const lang = useLang();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  useEffect(()=>{if(usageIntent)setTab("usage");},[usageIntent]);
  const [selectedAgentId, setSelectedAgentId] = useState<AgentId | null>(
    initialAgentId ?? agents[0]?.agent_id ?? null,
  );
  const [addingEngine, setAddingEngine] = useState(false);
  const [addEnginePreset, setAddEnginePreset] = useState<PresetKey | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [syncingModels, setSyncingModels] = useState(false);
  const [pendingDeleteAgent, setPendingDeleteAgent] = useState<AgentInfo | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [pickingDataDir, setPickingDataDir] = useState(false);
  const [pendingMigrateDir, setPendingMigrateDir] = useState<string | null>(null);
  const [migratingDataDir, setMigratingDataDir] = useState(false);
  const [migrateStatus, setMigrateStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Local drafts for General & Collab settings
  const [defaultRootPath, setDefaultRootPath] = useState(globalSettings.defaultRootPath ?? "");
  const [defaultRigorLevel, setDefaultRigorLevel] = useState(globalSettings.defaultRigorLevel);
  const [defaultLanguageMode, setDefaultLanguageMode] = useState(globalSettings.defaultLanguageMode);
  const [maxRelayHops, setMaxRelayHops] = useState(globalSettings.maxRelayHops);
  const [chatMaxResponders, setChatMaxResponders] = useState(globalSettings.chatMaxResponders);

  // Local drafts for Engine Detail
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagnostic, setDiagnostic] = useState<AgentDiagnostic | null>(null);

  useEffect(() => {
    setDefaultRootPath(globalSettings.defaultRootPath ?? "");
  }, [globalSettings.defaultRootPath]);

  useEffect(() => {
    setDefaultRigorLevel(globalSettings.defaultRigorLevel);
  }, [globalSettings.defaultRigorLevel]);

  useEffect(() => {
    setDefaultLanguageMode(globalSettings.defaultLanguageMode);
  }, [globalSettings.defaultLanguageMode]);

  useEffect(() => {
    setMaxRelayHops(globalSettings.maxRelayHops);
  }, [globalSettings.maxRelayHops]);

  useEffect(() => {
    setChatMaxResponders(globalSettings.chatMaxResponders);
  }, [globalSettings.chatMaxResponders]);

  useEffect(() => {
    setApiKeyInput("");
    setDiagnostic(null);
    setFeedback(null);
  }, [selectedAgentId, tab, addingEngine]);

  const selectedAgent =
    (selectedAgentId ? agents.find((a) => a.agent_id === selectedAgentId) : null) ?? agents[0] ?? null;

  const [displayName, setDisplayName] = useState("");
  useEffect(() => setDisplayName(selectedAgent?.label ?? ""), [selectedAgent?.agent_id, selectedAgent?.label]);
  const [cliCommand, setCliCommand] = useState("");
  useEffect(() => setCliCommand(selectedAgent?.command ?? ""), [selectedAgent?.agent_id, selectedAgent?.command]);

  const runDiagnose = async (agentId: AgentId) => {
    setDiagnosing(true);
    setFeedback(null);
    try {
      const report = await api.diagnoseAgent(agentId);
      setDiagnostic(report);
      void onRefreshHealth();
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setDiagnosing(false);
    }
  };

  const runAction = async (fn: () => Promise<void>, okMsg?: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await fn();
      if (okMsg) setFeedback({ kind: "ok", text: okMsg });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const saveSettings = async (patch: Partial<GlobalSettings>) => {
    setFeedback(null);
    if (await onSaveGlobalSettings(patch)) {
      setFeedback({kind: "ok", text: getDictionary(patch.uiLanguage ?? globalSettings.uiLanguage).settingsSavedNotice});
    }
  };

  function choice<K extends "uiTheme" | "uiAccent" | "uiFont" | "uiFontSize" | "uiChatWidth" | "sendShortcut">(
    key: K, label: string, options: Record<GlobalSettings[K], string>,
  ) {
    return <label className="flex items-center justify-between gap-4">
      {label}
      <select disabled={busy || savingSettings} value={globalSettings[key]}
        className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2 py-1"
        onChange={event => void saveSettings({[key]: event.target.value})}>
        {Object.entries<string>(options).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
    </label>;
  }

  function toggle(key: "autoSuggestions" | "allowWriteBash" | "warmCliProcesses" | "allowConcurrentWrites" | "desktopNotifications" | "showAuditBadges", label: string) {
    return <label className="flex items-center gap-2">
      <input type="checkbox" checked={globalSettings[key]} disabled={busy || savingSettings}
        onChange={event => {
          const checked = event.target.checked;
          if (key === "desktopNotifications" && checked) requestDesktopPermission();
          void saveSettings({[key]: checked});
        }} />
      {label}
    </label>;
  }

  const navItems: Array<{ key: SettingsTab; label: string; Icon: typeof Sliders }> = [
    { key: "general", label: t.settingsNavGeneral, Icon: Sliders },
    { key: "skills", label:t.skillsTab, Icon:Terminal },
    { key: "workflows", label: t.workflowsTab, Icon: WorkflowIcon },
    { key: "slash", label: "斜杠命令", Icon: Terminal },
    { key: "appearance", label: t.appearance, Icon: Palette },
    { key: "engines", label: t.settingsNavEngines, Icon: Cpu },
    { key: "collab", label: t.settingsNavCollab, Icon: Shield },
    { key: "usage", label: t.settingsNavUsage, Icon: BarChart3 },
    { key: "about", label: t.settingsNavAbout, Icon: Info },
  ];

  const selectedCatalog = selectedAgent ? modelCatalogs.get(selectedAgent.agent_id) : undefined;
  const modelsStatus = selectedCatalog?.status ?? "loading";
  const savingModels = selectedAgent !== null && savingModelAgents.has(selectedAgent.agent_id);
  const modelsReady = modelsStatus === "ready" && !savingModels;
  const selectedModels = selectedCatalog?.models ?? [];
  const efforts = selectedAgent ? modelEfforts(selectedAgent, selectedModels, selectedAgent.default_model) : [];
  const selectedHealth = selectedAgent ? healthMap.get(selectedAgent.agent_id) : undefined;
  const globalRows = usageSummary?.global ?? [];
  const workRows = usageSummary?.workId === activeWorkId ? usageSummary?.work ?? [] : [];

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/25 p-5 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="flex h-[84vh] w-full max-w-[920px] overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-[0_20px_60px_rgba(15,23,42,0.18)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Left Navigation Column */}
        {!engineOnly && <nav className="flex w-[224px] shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
          <div className="mb-3 flex items-center justify-between px-2 pt-1">
            <span className="text-[14px] font-semibold text-[var(--text-primary)]">
              {t.globalSettings}
            </span>
          </div>

          <div className="space-y-0.5">
            {navItems.map(({ key, label, Icon }) => {
              const active = tab === key;
              return (
                <div key={key}>
                  <button
                    type="button"
                    onClick={() => setTab(key)}
                    className={`flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium transition ${
                      active
                        ? "bg-[var(--bg-card)] text-[var(--text-primary)] shadow-[0_1px_2px_rgba(16,24,40,0.06)] ring-1 ring-[var(--border-hairline)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span>{label}</span>
                  </button>

                  {/* Sub-list of engines directly under "引擎与模型" */}
                  {key === "engines" && (
                    <div className="mt-1 mb-1.5 space-y-0.5 pl-4">
                      {onCreateAgent && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setTab("engines");
                              setAddEnginePreset(undefined);
                              setAddingEngine(true);
                            }}
                            className={`mt-1 flex w-full cursor-pointer items-center gap-1.5 rounded-md border border-dashed px-2 py-1.5 text-left text-[11.5px] font-medium transition ${
                              tab === "engines" && addingEngine && addEnginePreset !== "claude_safe"
                                ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                                : "border-[var(--border-strong)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            <Plus className="h-3 w-3 shrink-0" />
                            <span>{t.addEngineBtn}</span>
                          </button>
                          {!agents.some((a) => a.agent_id === "claude") && (
                            <button
                              type="button"
                              onClick={() => {
                                setTab("engines");
                                setAddEnginePreset("claude_safe");
                                setAddingEngine(true);
                              }}
                              className={`mt-1 flex w-full cursor-pointer items-center gap-1.5 rounded-md border border-dashed px-2 py-1.5 text-left text-[11.5px] font-medium transition ${
                                tab === "engines" && addingEngine && addEnginePreset === "claude_safe"
                                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                                  : "border-[var(--status-ok-border)] bg-[var(--status-ok-bg)]/50 text-[var(--status-ok)] hover:bg-[var(--status-ok-bg)]"
                              }`}
                            >
                              <Shield className="h-3 w-3 shrink-0" />
                              <span className="truncate">{t.claudeSafeConnectBtn}</span>
                            </button>
                          )}
                        </>
                      )}
                      {agents.map((agent) => {
                        const colors = agentColors(agent.agent_id);
                        const isSelected = tab === "engines" && selectedAgent?.agent_id === agent.agent_id;
                        return (
                          <button
                            key={agent.agent_id}
                            type="button"
                            onClick={() => {
                              setTab("engines");
                              setAddingEngine(false);
                              setSelectedAgentId(agent.agent_id);
                            }}
                            className={`flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-left text-[12px] transition ${
                              isSelected && !addingEngine
                                ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent-primary)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                className="h-1.5 w-1.5 shrink-0 rounded-full"
                                style={{ backgroundColor: agent.enabled ? colors.dot : "#cbd5e1" }}
                              />
                              <AgentAvatar id={agent.agent_id} label={agent.label} />
                              <span className="truncate">{agent.label}</span>
                            </div>
                            {!agent.enabled && (
                              <span className="text-[10px] text-[var(--text-muted)]">
                                {t.engineDisabled}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </nav>}

        {/* Right Detail Column */}
        <div className="flex min-w-0 flex-1 flex-col bg-[var(--bg-card)]">
          <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-6 py-4">
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              {tab === "engines" && addingEngine
                ? t.addEngineTitle
                : tab === "engines" && selectedAgent
                  ? `${t.settingsNavEngines} · ${selectedAgent.label}`
                  : navItems.find((n) => n.key === tab)?.label}
            </h2>
            {engineOnly && <button type="button" className="ml-auto mr-3 text-xs" onClick={onOpenGlobal}>{t.openGlobalSettings}</button>}
            <button
              type="button"
              onClick={onClose}
              title={t.close}
              className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
            {settingsError && (
              <div role="alert" className="rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-2 text-[var(--status-err)]">
                {settingsError}
              </div>
            )}
            {feedback && (
              <div
                className={`rounded-lg border px-3.5 py-2 text-[12.5px] ${
                  feedback.kind === "ok"
                    ? "border-[#a7f3d0] bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                    : "border-[var(--status-err-border)] bg-[var(--status-err-bg)] text-[var(--status-err)]"
                }`}
              >
                {feedback.text}
              </div>
            )}

            {tab === "skills" && <SkillsPanel agents={agents} onChanged={onSlashCatalogChanged} />}
            {tab === "slash" && <SlashCommandsPanel onChanged={onSlashCatalogChanged} />}
            {tab === "workflows" && <WorkflowsPanel agents={agents} />}
            {tab === "appearance" && (
              <div className="max-w-[560px] space-y-4">
                {choice("uiTheme", t.themeLabel, {light:t.themeLight, dark:t.themeDark, system:t.themeSystem})}
                {choice("uiAccent", t.accentLabel, {terracotta:t.terracotta, pine:t.pine, cobalt:t.cobalt, ink:t.ink})}
                {choice("uiFont", t.fontLabel, {system:t.fontSystem, inter:"Inter", yahei:t.fontYahei, serif:t.fontSerif, mono:t.fontMono, custom:t.fontCustom})}
                {globalSettings.uiFont === "custom" && <label className="flex items-center justify-between">
                  {t.fontName}
                  <input key={globalSettings.uiCustomFont} defaultValue={globalSettings.uiCustomFont} maxLength={120} disabled={savingSettings}
                    className="rounded-lg border border-[var(--border-hairline)] px-2 py-1"
                    onBlur={event => {
                      const name = event.target.value.trim();
                      if (name !== globalSettings.uiCustomFont) void saveSettings({uiCustomFont:name});
                    }}
                    onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }} />
                </label>}
                {choice("uiFontSize", t.fontSizeLabel, {sm:t.sizeSmall, md:t.sizeMedium, lg:t.sizeLarge})}
                {choice("uiChatWidth", t.chatWidthLabel, {narrow:t.widthNarrow, standard:t.widthStandard, wide:t.widthWide})}
                {toggle("showAuditBadges", t.auditToggle)}
                <IslandSettings options={globalSettings.desktopIsland} en={lang==="en"} disabled={busy||savingSettings}
                  save={desktopIsland=>void saveSettings({desktopIsland})}/>
              </div>
            )}

            {/* TAB 1: General Preferences */}
            {tab === "general" && (
              <div className="max-w-[560px] space-y-4">
                <button type="button" className="rounded border px-3 py-1" onClick={onCheckEnvironment}>{t.checkEnvironment}</button>
                {choice("sendShortcut", t.shortcutLabel, {enter:t.sendEnter, ctrl_enter:t.sendCtrlEnter})}
                {toggle("desktopNotifications", t.notifyToggle)}
                <FactEditor key={JSON.stringify(globalSettings.factCards)} cards={globalSettings.factCards ?? []} saving={savingSettings}
                  save={factCards => saveSettings({factCards})} />
                {dataDir && (
                  <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{t.localDataDirTitle}</div>
                      <button
                        type="button"
                        data-migrate-datadir-btn
                        disabled={pickingDataDir || migratingDataDir}
                        onClick={async () => {
                          setMigrateStatus(null);
                          setPickingDataDir(true);
                          try {
                            const picked = await api.pickFolder(dataDir);
                            if (picked.path) setPendingMigrateDir(picked.path);
                          } catch (err) {
                            setMigrateStatus({ kind: "err", text: err instanceof Error ? err.message : String(err) });
                          } finally {
                            setPickingDataDir(false);
                          }
                        }}
                        className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      >
                        {pickingDataDir ? (lang === "en" ? "Selecting..." : "选择中…") : (lang === "en" ? "Change & Migrate" : "更改并迁移")}
                      </button>
                    </div>
                    <div className="mt-1 break-all rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] select-all">
                      {dataDir}
                    </div>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
                      {t.localDataDirHint}
                    </p>
                    {pendingMigrateDir && (
                      <div className="mt-2 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)]/50 p-2.5 text-[11.5px] text-[var(--text-primary)]">
                        <div className="font-medium">
                          {lang === "en" ? "Confirm migration target:" : "确认迁移到新目录："}
                        </div>
                        <div className="mt-1 break-all font-mono text-[11px]">{pendingMigrateDir}</div>
                        <div className="mt-1 text-[11px] text-[var(--text-secondary)]">
                          {lang === "en"
                            ? "Will safely copy data/, update config.json, keep the original folder as backup, and relaunch MyAI."
                            : "将安全拷贝数据、更新 config.json 并自动重启 MyAI（原目录完整保留作备份，确认无误前绝不删除）。"}
                        </div>
                        <div className="mt-2 flex items-center justify-end gap-2">
                          <button
                            type="button"
                            disabled={migratingDataDir}
                            onClick={() => setPendingMigrateDir(null)}
                            className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                          >
                            {t.cancel}
                          </button>
                          <button
                            type="button"
                            data-migrate-datadir-confirm
                            disabled={migratingDataDir}
                            onClick={async () => {
                              setMigratingDataDir(true);
                              setMigrateStatus(null);
                              try {
                                const res = await api.migrateDataDir(pendingMigrateDir);
                                setPendingMigrateDir(null);
                                setMigrateStatus({
                                  kind: "ok",
                                  text: res.relaunching
                                    ? (lang === "en"
                                        ? `Migrated to ${res.new_dir}. Relaunching MyAI...`
                                        : `已安全迁移至 ${res.new_dir}，正在自动重启 MyAI…`)
                                    : (lang === "en"
                                        ? `Migrated to ${res.new_dir}. Please restart MyAI to take effect (original folder kept as backup).`
                                        : `已安全迁移至 ${res.new_dir}，请重启 MyAI 生效（原目录已保留作备份）。`),
                                });
                              } catch (err) {
                                setMigrateStatus({ kind: "err", text: err instanceof Error ? err.message : String(err) });
                              } finally {
                                setMigratingDataDir(false);
                              }
                            }}
                            className="cursor-pointer rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--on-primary)] hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
                          >
                            {migratingDataDir ? (lang === "en" ? "Migrating..." : "迁移中…") : (lang === "en" ? "Migrate & Restart" : "确认迁移并重启")}
                          </button>
                        </div>
                      </div>
                    )}
                    {migrateStatus && (
                      <div
                        role={migrateStatus.kind === "err" ? "alert" : "status"}
                        className={`mt-2 rounded-lg px-2.5 py-1.5 text-[11.5px] ${
                          migrateStatus.kind === "err"
                            ? "bg-[var(--status-err-bg)] text-[var(--status-err)]"
                            : "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                        }`}
                      >
                        {migrateStatus.text}
                      </div>
                    )}
                  </div>
                )}
                <div>
                  <label className="mb-1.5 block text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {t.uiLanguageLabel}
                  </label>
                  <div className="flex gap-2">
                    {(["zh-CN", "en"] as const).map((langOption: UiLanguage) => {
                      const active = globalSettings.uiLanguage === langOption;
                      return (
                        <button
                          key={langOption}
                          type="button"
                          disabled={busy || savingSettings}
                          onClick={() => {
                            if (active) return;
                            void saveSettings({ uiLanguage: langOption });
                          }}
                          className={`flex-1 cursor-pointer rounded-lg border px-3 py-2 text-center text-[12.5px] font-semibold transition disabled:opacity-50 ${
                            active
                              ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                              : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                          }`}
                        >
                          {langOption === "zh-CN" ? t.uiLanguageZh : t.uiLanguageEn}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label className="mb-1.5 block text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {t.defaultRootPathLabel}
                  </label>
                  <input
                    type="text"
                    value={defaultRootPath}
                    onChange={(e) => setDefaultRootPath(e.target.value)}
                    placeholder={t.rootPathPlaceholder}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {t.defaultRigorLabel}
                  </label>
                  <div className="flex gap-2">
                    {(["L1", "L0"] as const).map((level) => (
                      <button
                        key={level}
                        type="button"
                        onClick={() => setDefaultRigorLevel(level)}
                        className={`flex-1 cursor-pointer rounded-lg border px-3 py-2 text-left transition ${
                          defaultRigorLevel === level
                            ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                            : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                        }`}
                      >
                        <div className="text-[12.5px] font-semibold">
                          {level === "L1" ? t.rigorL1 : t.rigorL0}
                        </div>
                        <div className="mt-0.5 text-[11px] opacity-80">
                          {level === "L1" ? t.rigorL1Hint : t.rigorL0Hint}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="mb-1.5 block text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {t.defaultLanguageLabel}
                  </label>
                  <select
                    value={defaultLanguageMode}
                    onChange={(e) => setDefaultLanguageMode(e.target.value as GlobalSettings["defaultLanguageMode"])}
                    className="w-full cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 py-2 text-[12.5px] text-[var(--text-primary)] outline-none"
                  >
                    <option value="auto">{t.languageAuto}</option>
                    <option value="zh-CN">{t.languageZhCN}</option>
                    <option value="en">{t.languageEn}</option>
                  </select>
                </div>

                <div className="pt-2">
                  <button
                    type="button"
                    disabled={busy || savingSettings}
                    onClick={() =>
                      void saveSettings({
                        defaultRootPath: defaultRootPath.trim() || null,
                        defaultRigorLevel,
                        defaultLanguageMode,
                      })
                    }
                    className="cursor-pointer rounded-lg bg-[var(--text-primary)] px-4 py-2 text-[12.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-50"
                  >
                    {t.save}
                  </button>
                </div>
              </div>
            )}

            {/* TAB 2A: Add Custom Engine Wizard */}
            {tab === "engines" && addingEngine && onCreateAgent && (
              <AddEngineForm
                key={addEnginePreset ?? "default"}
                busy={busy}
                initialPreset={addEnginePreset}
                onCancel={() => {
                  setAddingEngine(false);
                  setAddEnginePreset(undefined);
                }}
                onSubmit={async (payload) => {
                  await runAction(async () => {
                    const created = await onCreateAgent(payload);
                    setAddingEngine(false);
                    setAddEnginePreset(undefined);
                    setSelectedAgentId(created.agent_id);
                  }, t.engineCreatedNotice);
                }}
              />
            )}

            {/* TAB 2B: Engine & Models Detail */}
            {tab === "engines" && !addingEngine && selectedAgent && (
              <div className="space-y-4">
                {/* Status & Enable Header */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{
                        backgroundColor: selectedAgent.enabled
                          ? agentColors(selectedAgent.agent_id).dot
                          : "#cbd5e1",
                      }}
                    />
                    <AgentAvatar id={selectedAgent.agent_id} label={selectedAgent.label} />
                    <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      {selectedAgent.label}
                    </span>
                    <span className="rounded bg-[var(--bg-card)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] ring-1 ring-[var(--border-hairline)]">
                      {selectedAgent.driver}
                    </span>
                    {selectedAgent.is_custom && (
                      <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)]">
                        {t.customEngineBadge}
                      </span>
                    )}
                    <span
                      className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                        !selectedHealth && refreshingHealth
                          ? "bg-[var(--bg-card)] text-[var(--text-muted)] ring-1 ring-[var(--border-hairline)]"
                          : selectedHealth?.command_available
                            ? "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                            : "bg-[var(--bg-card)] text-[var(--text-muted)] ring-1 ring-[var(--border-hairline)]"
                      }`}
                    >
                      {!selectedHealth && refreshingHealth
                        ? t.checking
                        : selectedHealth?.command_available
                          ? (selectedHealth.last_error
                              ? (/timed out|timeout|econnrefused|enotfound|etimedout|fetch failed|network|socket|proxy|connection|unreachable/i.test(selectedHealth.last_error)
                                  ? t.engineConnError
                                  : t.engineRunError)
                              : t.online)
                          : t.offline}
                    </span>
                    {selectedHealth?.last_error && (
                      <span
                        title={selectedHealth.last_error}
                        className="max-w-[240px] truncate rounded bg-[var(--status-err-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-err)]"
                      >
                        {selectedHealth.last_error}
                      </span>
                    )}
                    {selectedHealth && (
                      <span
                        className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                          ["expired", "logged_out"].includes(selectedHealth.auth_status)
                            ? "bg-[var(--status-err-bg)] text-[var(--status-err)]"
                            : selectedHealth.auth_status === "missing_key"
                              ? "bg-[var(--status-warn-bg)] text-[var(--status-warn)]"
                              : selectedHealth.auth_status === "ok"
                                ? "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                                : "bg-[var(--bg-card)] text-[var(--text-muted)] ring-1 ring-[var(--border-hairline)]"
                        }`}
                      >
                        {["expired", "logged_out"].includes(selectedHealth.auth_status)
                          ? (selectedHealth.auth_status === "logged_out" ? t.authLoggedOut : t.authExpired)
                          : selectedHealth.auth_status === "missing_key"
                            ? t.authMissingKey
                            : selectedHealth.auth_status === "ok"
                              ? t.authOk
                              : t.authUnknown}
                      </span>
                    )}
                    {selectedHealth?.ssh_connected !== null && selectedHealth?.ssh_connected !== undefined && (
                      <span className="rounded bg-[var(--bg-card)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                        {selectedHealth.ssh_connected ? t.sshConnected : t.sshDisconnected}
                      </span>
                    )}
                    {selectedHealth?.files_reachable === false && (
                      <span className="rounded bg-[var(--status-err-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-err)]">
                        {t.filesUnreachable}
                      </span>
                    )}
                    {!selectedAgent.capabilities.canEnforceReadOnly && <span>{t.nonStrictReadonlyBadge}</span>}
                    {!selectedAgent.capabilities.canAccessLocalFiles && (
                      <span className="rounded bg-[var(--bg-card)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                        {t.chatOnlyBadge}
                      </span>
                    )}
                    {!selectedAgent.capabilities.allowAutoParticipate && (
                      <span
                        title={t.manualMentionOnlyHint}
                        className="rounded bg-[var(--status-warn-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-warn)]"
                      >
                        {t.manualMentionOnlyBadge}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(() =>
                          onUpdateAgent(selectedAgent.agent_id, { enabled: !selectedAgent.enabled }),
                        )
                      }
                      className={`cursor-pointer rounded-lg border px-3 py-1 text-[12px] font-medium transition disabled:opacity-50 ${
                        selectedAgent.enabled
                          ? "border-[var(--border-strong)] bg-[var(--bg-card)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                          : "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                      }`}
                    >
                      {selectedAgent.enabled ? t.engineEnabled : t.engineDisabled}
                    </button>
                    <button
                      type="button"
                      disabled={busy || diagnosing}
                      onClick={() => void runDiagnose(selectedAgent.agent_id)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                    >
                      <Stethoscope className={`h-3.5 w-3.5 ${diagnosing ? "animate-pulse" : ""}`} />
                      <span>{diagnosing ? t.diagnosing : t.diagnoseBtn}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runAction(onRefreshHealth)}
                      title={t.recheckHealth}
                      className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
                    </button>
                  </div>
                </div>

                {/* Diagnostic, Account & Official Quota Report */}
                {diagnostic && diagnostic.agent_id === selectedAgent.agent_id && (
                  <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                        <Stethoscope className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                        <span>{t.diagnoseTitle}</span>
                      </div>
                      <button
                        type="button"
                        disabled={diagnosing}
                        onClick={() => void runDiagnose(selectedAgent.agent_id)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                      >
                        <RefreshCw className={`h-3 w-3 ${diagnosing ? "animate-spin" : ""}`} />
                        <span>{t.refresh}</span>
                      </button>
                    </div>

                    {diagnostic.account.summary && (
                      <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-2 text-[12px]">
                        <div className="text-[11px] text-[var(--text-muted)]">{t.diagnoseAccountLabel}</div>
                        <div className="mt-0.5 font-medium text-[var(--text-primary)]">{diagnostic.account.summary}</div>
                        {diagnostic.account.switch_hint && (
                          <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">{diagnostic.account.switch_hint}</div>
                        )}
                      </div>
                    )}

                    {(diagnostic.quotas.length > 0 || diagnostic.quota_note) && (
                      <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-2 text-[12px]">
                        <div className="mb-1 text-[11px] text-[var(--text-muted)]">{t.diagnoseQuotaLabel}</div>
                        {diagnostic.quotas.length > 0 && (
                          <div className="grid gap-1.5 sm:grid-cols-2">
                            {diagnostic.quotas.map((q) => (
                              <div key={q.label} className="rounded-md bg-[var(--bg-sidebar)] px-2.5 py-1.5">
                                <div className="text-[11px] text-[var(--text-secondary)]">{q.label}</div>
                                <div className="font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">{q.value}</div>
                                {q.reset_at && (
                                  <div className="text-[10.5px] text-[var(--text-muted)]">
                                    {formatResetAt(q.reset_at, lang)}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        {diagnostic.quota_note && (
                          <p className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{diagnostic.quota_note}</p>
                        )}
                      </div>
                    )}

                    <div className="space-y-1.5">
                      {diagnostic.checks.map((item) => (
                        <div
                          key={item.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-2 text-[12px]"
                        >
                          <div className="flex min-w-0 items-start gap-2">
                            {item.status === "ok" ? (
                              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                            ) : item.status === "warn" ? (
                              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
                            ) : (
                              <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-err)]" />
                            )}
                            <div className="min-w-0">
                              <span className="font-medium text-[var(--text-primary)]">{item.label}：</span>
                              <span className="text-[var(--text-secondary)]">{item.detail}</span>
                            </div>
                          </div>
                          {item.fix_action === "enable" && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                void runAction(async () => {
                                  await onUpdateAgent(selectedAgent.agent_id, { enabled: true });
                                  await runDiagnose(selectedAgent.agent_id);
                                })
                              }
                              className="cursor-pointer rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--on-primary)] hover:opacity-90"
                            >
                              {t.diagnoseFixEnable}
                            </button>
                          )}
                          {item.fix_action === "sync_models" && (
                            <button
                              type="button"
                              disabled={busy || syncingModels}
                              onClick={() => {
                                setSyncingModels(true);
                                void runAction(async () => {
                                  await onSyncModels(selectedAgent.agent_id);
                                  await runDiagnose(selectedAgent.agent_id);
                                }, t.modelsSyncedNotice).finally(() => setSyncingModels(false));
                              }}
                              className="cursor-pointer rounded-md border border-[var(--border-strong)] bg-[var(--bg-sidebar)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                            >
                              {t.diagnoseFixSync}
                            </button>
                          )}
                          {item.fix_action === "launch_login" && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void runAction(() => onLaunchLogin(selectedAgent.agent_id), t.loginLaunchedNotice)}
                              className="cursor-pointer rounded-md border border-[var(--border-strong)] bg-[var(--bg-sidebar)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                            >
                              {t.diagnoseFixLogin}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Notices */}
                {selectedAgent.remote_host_hint && (
                  <div className="flex items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--accent-soft)] px-3.5 py-2.5 text-[12px] text-[var(--accent-primary)]">
                    <Info className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                      {t.remoteDataNoticePrefix}
                      <strong className="font-mono">{selectedAgent.remote_host_hint}</strong>
                      {t.remoteDataNoticeSuffix}
                    </span>
                  </div>
                )}

                {selectedAgent.driver === "gemini" && (
                  <div className="flex items-start gap-2 rounded-xl border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] px-3.5 py-2.5 text-[12px] text-[var(--status-warn)]">
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{t.agyTosNotice}</span>
                  </div>
                )}

                <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] p-3 text-sm">
                  <form className="flex items-center gap-2" onSubmit={event => {
                    event.preventDefault();
                    if (displayName.trim() && !busy) void runAction(() => onUpdateAgent(selectedAgent.agent_id, { label: displayName.trim() }));
                  }}>
                    <label>{t.displayName} <input value={displayName} onChange={event => setDisplayName(event.target.value)}
                      className="rounded border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-1" /></label>
                    <button disabled={busy || !displayName.trim() || displayName.trim() === selectedAgent.label}>{t.save}</button>
                  </form>
                  <p className="break-words text-xs text-[var(--text-secondary)]">
                    {lang === "en" ? "Permanent mention" : "固定点名"} <code>@{selectedAgent.agent_id}</code>
                    {!!selectedAgent.mention_aliases?.length && <>
                      {" · "}{lang === "en" ? "Also accepts" : "也可使用"} {selectedAgent.mention_aliases.map(name => "@" + name).join("  ")}
                    </>}
                  </p>
                  {selectedAgent.driver === "codex" && selectedAgent.command !== undefined && (
                    <p className="text-xs text-[var(--text-secondary)]">
                      {lang === "en"
                        ? "MyAI keeps Codex sessions in ~/.myai-codex. Sign in here once. Older chats resume from MyAI history."
                        : "MyAI 将 Codex 会话独立保存在 ~/.myai-codex。首次使用请在此登录一次。旧对话会从 MyAI 聊天记录恢复。"}
                    </p>
                  )}
                  {selectedAgent.command !== undefined && (
                    <form
                      className="flex flex-wrap items-center gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const next = cliCommand.trim();
                        if (next && !busy && next !== selectedAgent.command) {
                          void runAction(
                            () => onUpdateAgent(selectedAgent.agent_id, { command: next }),
                            lang === "en" ? "CLI command path updated" : "CLI 命令路径已更新并立即生效",
                          );
                        }
                      }}
                    >
                      <label className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="shrink-0">{lang === "en" ? "CLI Command" : "CLI 命令路径"}</span>
                        <input
                          data-agent-command-input
                          value={cliCommand}
                          onChange={(event) => setCliCommand(event.target.value)}
                          placeholder="codex"
                          className="min-w-0 flex-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-1 font-mono text-[12px]"
                        />
                      </label>
                      <button
                        type="submit"
                        data-save-agent-command
                        disabled={busy || !cliCommand.trim() || cliCommand.trim() === selectedAgent.command}
                        className="cursor-pointer rounded border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1 text-[12px] font-medium hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                      >
                        {t.save}
                      </button>
                    </form>
                  )}
                  <label className="flex flex-wrap items-center gap-2">
                    <input type="checkbox" checked={selectedAgent.trusted === true} disabled={busy || !selectedAgent.endpoint_fingerprint}
                      onChange={e => {
                        const trustFingerprint = e.target.checked ? selectedAgent.endpoint_fingerprint : null;
                        void runAction(() => onUpdateAgent(selectedAgent.agent_id,{trustFingerprint}));
                      }} />
                    {t.trustEndpoint} <small className="break-all">{selectedAgent.endpoint_label}</small>
                  </label>
                  <p className="-mt-1.5 pl-6 text-[11px] leading-relaxed text-[var(--text-muted)]">
                    {t.trustEndpointHint}
                  </p>
                  {selectedAgent.driver === "openai-api" && <label className="flex items-center gap-2">
                    <input type="checkbox" disabled={busy} checked={selectedAgent.allow_workspace_files ?? selectedAgent.capabilities.canAccessLocalFiles}
                      onChange={event => {
                        const allowWorkspaceFiles = event.target.checked;
                        void runAction(() => onUpdateAgent(selectedAgent.agent_id,{allowWorkspaceFiles}));
                      }}/>
                    {t.allowWorkspaceFiles}
                  </label>}
                  {(selectedAgent.driver === "codex" || selectedAgent.driver === "claude") && <label className="flex items-center gap-2">
                    <input type="checkbox" disabled={busy} checked={selectedAgent.allow_client_plugins === true}
                      onChange={event => {
                        const allowClientPlugins = event.target.checked;
                        void runAction(() => onUpdateAgent(selectedAgent.agent_id,{allowClientPlugins}));
                      }}/>
                    {t.allowClientPlugins}
                  </label>}
                  <label className="flex items-center gap-2"><input type="checkbox" disabled={busy}
                    checked={selectedAgent.capabilities.allowAutoParticipate} onChange={event => {
                      const allowAutoParticipate = event.target.checked;
                      void runAction(() => onUpdateAgent(selectedAgent.agent_id, { allowAutoParticipate }));
                    }} />{t.autoParticipation}</label>
                </div>
                {/* Models & Default Effort Section */}
                <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                      {t.customModelsLabel} ({selectedModels.length})
                    </span>
                    <button
                      type="button"
                      disabled={busy || savingModels || syncingModels}
                      onClick={() => {
                        setSyncingModels(true);
                        void runAction(
                          () => onSyncModels(selectedAgent.agent_id),
                          t.modelsSyncedNotice,
                        ).finally(() => setSyncingModels(false));
                      }}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${syncingModels ? "animate-spin" : ""}`} />
                      <span>{syncingModels ? t.syncingModels : t.syncModelsBtn}</span>
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                        {t.defaultModelLabel}
                      </label>
                      <select
                        disabled={busy || savingModels}
                        value={selectedAgent.default_model ?? ""}
                        onChange={(e) =>
                          void runAction(() =>
                            onUpdateAgent(selectedAgent.agent_id, {
                              defaultModel: e.target.value || null,
                              ...(selectedAgent.default_effort && !modelEfforts(selectedAgent, selectedModels, e.target.value || null)
                                .includes(selectedAgent.default_effort) && {defaultEffort: null}),
                            }),
                          )
                        }
                        className="w-full cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] outline-none"
                      >
                        <option value="">{t.modelDefault}</option>
                        {selectedAgent.default_model && !selectedModels.some((m) => m.id === selectedAgent.default_model) && (
                          <option value={selectedAgent.default_model}>
                            {modelsReady ? `${selectedAgent.default_model} (${t.staleModelTag})` : selectedAgent.default_model}
                          </option>
                        )}
                        {selectedModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                      {modelsReady && selectedAgent.default_model && !selectedModels.some((m) => m.id === selectedAgent.default_model) && (
                        <p className="mt-1 text-[11.5px] text-[var(--status-warn)]">{t.staleModelHint}</p>
                      )}
                    </div>

                    {efforts.length > 0 && (() => {
                      const pinnedEffort = pinnedModelEffortLabel(selectedAgent.agent_id, selectedAgent.default_model);
                      return (
                        <div>
                          <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                            {t.defaultEffortLabel}
                          </label>
                          <select
                            disabled={busy || savingModels || Boolean(pinnedEffort)}
                            title={pinnedEffort ? `当前模型已内置思考档位（${pinnedEffort}），运行时将按模型内置档位执行` : undefined}
                            value={pinnedEffort ? "__pinned__" : (selectedAgent.default_effort && efforts.includes(selectedAgent.default_effort) ? selectedAgent.default_effort : "")}
                            onChange={(e) =>
                              void runAction(() =>
                                onUpdateAgent(selectedAgent.agent_id, {
                                  defaultEffort: e.target.value
                                    ? (e.target.value as NonNullable<AgentInfo["default_effort"]>)
                                    : null,
                                }),
                              )
                            }
                            className="w-full cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] outline-none disabled:cursor-not-allowed disabled:opacity-55"
                          >
                            {pinnedEffort ? (
                              <option value="__pinned__">{`随模型内置 (${pinnedEffort})`}</option>
                            ) : (
                              <>
                                <option value="">{t.effortDefault}</option>
                                {efforts.map((lv) => (
                                  <option key={lv} value={lv}>
                                    {effortLabel(lv, t)}
                                  </option>
                                ))}
                              </>
                            )}
                          </select>
                        </div>
                      );
                    })()}
                  </div>

                  {/* Model Catalog Load State Banner */}
                  {modelsStatus === "loading" && (
                    <div className="rounded-lg bg-[var(--bg-sidebar)] px-3 py-2 text-[11.5px] text-[var(--text-muted)]">
                      {t.modelsLoading}
                    </div>
                  )}
                  {modelsStatus === "error" && (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-2 text-[11.5px] text-[var(--status-err)]">
                      <span>{t.modelsLoadFailed}</span>
                      <button
                        type="button"
                        disabled={busy || savingModels}
                        onClick={() => void runAction(() => onReloadModels(selectedAgent.agent_id))}
                        className="cursor-pointer rounded border border-[var(--status-err-border)] bg-[var(--bg-card)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-err)] hover:bg-[var(--status-err-bg)]"
                      >
                        {t.retry}
                      </button>
                    </div>
                  )}

                  <p className="text-[11.5px] text-[var(--text-muted)]">{t.modelsReadOnlyHint}</p>
                </div>

                {/* Auth / Login Section */}
                <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-4">
                  {selectedAgent.capabilities.authKind === "api_key" ? (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                          <KeyRound className="h-3.5 w-3.5" />
                          <span>API Key</span>
                        </div>
                        <span className="font-mono text-[11.5px] text-[var(--text-muted)]">
                          {selectedAgent.auth.masked_hint ?? "—"}
                        </span>
                      </div>
                      <KeyStorageHint auth={selectedAgent.auth} />
                      <div className="flex gap-2">
                        <input
                          type="password"
                          value={apiKeyInput}
                          onChange={(e) => setApiKeyInput(e.target.value)}
                          placeholder={t.apiKeyPlaceholder}
                          autoComplete="off"
                          className="flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
                        />
                        <button
                          type="button"
                          disabled={busy || selectedAgent.auth.source !== "secret"}
                          onClick={() =>
                            void runAction(() => onDeleteSecret(selectedAgent.agent_id), t.keyClearedNotice)
                          }
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--status-err)] hover:text-[var(--status-err)] disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>{t.clearKey}</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy || !apiKeyInput.trim()}
                          onClick={() => {
                            const wasDisabled = !selectedAgent.enabled;
                            void runAction(async () => {
                              await onSaveSecret(selectedAgent.agent_id, apiKeyInput.trim());
                              setApiKeyInput("");
                            }, wasDisabled ? t.keySavedAndEnabledNotice : t.keySavedNotice);
                          }}
                          className="cursor-pointer rounded-lg bg-[var(--text-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-40"
                        >
                          {t.saveKey}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                          <Terminal className="h-3.5 w-3.5" />
                          <span>{t.launchLoginBtn}</span>
                        </div>
                        {diagnostic?.agent_id === selectedAgent.agent_id && diagnostic.account.summary && (
                          <span className="rounded-md bg-[var(--bg-sidebar)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
                            {diagnostic.account.summary}
                          </span>
                        )}
                      </div>
                      <p className="text-[11.5px] text-[var(--text-muted)]">
                        {selectedAgent.capabilities.authKind === "ssh_cli"
                          ? t.loginGuideSshCli
                          : t.loginGuideLocalCli}
                      </p>
                      {diagnostic?.agent_id === selectedAgent.agent_id && diagnostic.account.switch_hint && (
                        <p className="text-[11.5px] text-[var(--text-secondary)]">
                          {diagnostic.account.switch_hint}
                        </p>
                      )}
                      {selectedHealth?.files_reachable === false && (
                        <div className="flex items-center gap-1.5 rounded-lg bg-[var(--status-err-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-err)]">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          <span>{t.filesUnreachableBlock}</span>
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void runAction(
                              () => onLaunchLogin(selectedAgent.agent_id, "login"),
                              t.loginLaunchedNotice,
                            )
                          }
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--text-primary)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-50"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          <span>{busy ? t.launchingLogin : t.launchLoginBtn}</span>
                        </button>
                        {(selectedAgent.driver === "codex" || selectedAgent.driver === "claude") && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void runAction(
                                () => onLaunchLogin(selectedAgent.agent_id, "switch"),
                                t.switchAccountLaunchedNotice,
                              )
                            }
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-card)] px-3 py-2 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            <span>{t.switchAccountBtn}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Codex Dual Quota & Auto-Switch */}
                {selectedAgent.codex_auth && (
                  <CodexDualAuthCard
                    agentId={selectedAgent.agent_id}
                    status={selectedAgent.codex_auth}
                    busy={busy}
                    onUpdateAgent={onUpdateAgent}
                    onSaveSecret={onSaveSecret}
                    onDeleteSecret={onDeleteSecret}
                    runAction={runAction}
                  />
                )}

                {/* Chat Soul & Memories (T15 · chat mode only) */}
                <ChatSoulPanel key={selectedAgent.agent_id} agentId={selectedAgent.agent_id} />

                {/* Usage */}
                {!engineOnly && <div className="grid grid-cols-2 gap-3">
                  {activeWorkId && (
                    <UsageMiniCard
                      title={t.usageCurrentWork}
                      row={workRows.find((r) => r.agent_id === selectedAgent.agent_id)}
                    />
                  )}
                  <UsageMiniCard
                    title={t.usageGlobalTotal}
                    row={globalRows.find((r) => r.agent_id === selectedAgent.agent_id)}
                  />
                </div>}

                {/* Delete Custom Engine (T17) */}
                {onDeleteAgent && (
                  <div className="flex justify-end border-t border-[var(--border-hairline)] pt-3">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setPendingDeleteAgent(selectedAgent)}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--status-err-border)] bg-[var(--status-err-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--status-err)] hover:opacity-90 disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>{t.deleteCustomEngineBtn}</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* TAB 3: Collaboration & Safety */}
            {tab === "collab" && (
              <div className="max-w-[560px] space-y-5">
                {toggle("allowWriteBash", t.bashToggle)}
                {toggle("warmCliProcesses", t.warmCliToggle)}
                <fieldset className="space-y-2 border-y border-[var(--border-hairline)] py-4">
                  <legend className="font-medium">{lang==="en"?"Decision timers":"询问与计时"}</legend>
                  {toggle("autoSuggestions",lang==="en"?"Let AI choose low-risk recommendations on timeout":"普通建议超时后，由 AI 采用推荐项")}
                  {(["suggestionMinutes","importantMinutes"] as const).map(key=>
                    <label className="flex flex-wrap items-center gap-2 text-sm" key={key}>
                      {key==="suggestionMinutes" ? (lang==="en"?"Auto-select after":"普通建议自动选择") :
                        (lang==="en"?"Pause important decisions after":"重要决策暂缓")}
                      <input type="number" min={1} max={1440} step={1} key={globalSettings[key]}
                        className="w-20 rounded-md border border-[var(--border-strong)] px-2 py-1"
                        disabled={busy || savingSettings || key==="suggestionMinutes"&&!globalSettings.autoSuggestions}
                        defaultValue={globalSettings[key]} onKeyDown={e=>{if(e.key==="Enter") e.currentTarget.blur();}}
                        onBlur={e=>{
                          const value=e.target.valueAsNumber;
                          if(!Number.isInteger(value)||value<1||value>1440) e.target.value=String(globalSettings[key]);
                          else if(value!==globalSettings[key]) void saveSettings({[key]:value});
                        }}/>
                      {lang==="en"?"minutes":"分钟后"}
                    </label>)}
                  <p className="text-xs leading-relaxed text-[var(--text-muted)]">{lang==="en"
                    ?"New times apply to future questions. Turning off auto-select pauses open suggestions. Required confirmations never expire. A continuation uses quota."
                    :"时长适用于新询问。关闭自动选择会暂停已有建议。必须确认的事项一直等你回复。自动选择后只读续接一次，会消耗额度。"}</p>
                </fieldset>
                <div className="space-y-1">
                  {toggle("allowConcurrentWrites", t.concurrentWritesToggle)}
                  <p className="pl-5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">{t.concurrentWritesHint}</p>
                </div>

                <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)]/50 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {globalSettings.uiLanguage === "en" ? "Default Blackboard Rules for New Works" : "新建工作默认黑板规则"}
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)]">
                      {(globalSettings.defaultBoardRules ?? []).length}/12
                    </span>
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                    {globalSettings.uiLanguage === "en"
                      ? "Automatically added to every newly created work (still editable and deletable per work). Click the pin icon on any blackboard rule to toggle."
                      : "新建工作时自动带入这些黑板规则（在各工作中仍可自由编辑或删除）。也可在任意黑板规则上点图钉图标一键设为默认。"}
                  </p>
                  {(globalSettings.defaultBoardRules ?? []).length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[var(--border-strong)] px-3 py-2 text-[11.5px] text-[var(--text-muted)]">
                      {globalSettings.uiLanguage === "en" ? "No default rules yet." : "暂无默认规则。"}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {(globalSettings.defaultBoardRules ?? []).map((rule, idx) => {
                        const colLabel =
                          rule.column_kind === "goal_redline"
                            ? t.goalRedline
                            : rule.column_kind === "role_division"
                              ? t.roleDivision
                              : t.lessonsLearned;
                        return (
                          <div
                            key={`${rule.column_kind}:${idx}`}
                            className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-2 text-[12px]"
                          >
                            <div className="min-w-0 flex-1">
                              <span className="mr-1.5 inline-block rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                                {colLabel}
                              </span>
                              <span className="break-words text-[var(--text-primary)]">{rule.content}</span>
                            </div>
                            <button
                              type="button"
                              disabled={busy || savingSettings}
                              onClick={() => {
                                const next = (globalSettings.defaultBoardRules ?? []).filter((_, i) => i !== idx);
                                void saveSettings({ defaultBoardRules: next });
                              }}
                              className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-[var(--status-err)] hover:bg-[var(--status-err-bg)] disabled:opacity-50"
                            >
                              {t.delete}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
                <div>
                  <label className="mb-1 block text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {t.maxRelayHopsLabel}：{maxRelayHops}
                  </label>
                  <p className="mb-2 text-[11.5px] text-[var(--text-muted)]">{t.maxRelayHopsHint}</p>
                  <input
                    type="range"
                    min={1}
                    max={50}
                    value={maxRelayHops}
                    onChange={(e) => setMaxRelayHops(Number(e.target.value))}
                    className="w-full cursor-pointer accent-[var(--accent-primary)]"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {t.chatMaxRespondersLabel}：{chatMaxResponders}
                  </label>
                  <p className="mb-2 text-[11.5px] text-[var(--text-muted)]">{t.chatMaxRespondersHint}</p>
                  <input
                    type="range"
                    min={1}
                    max={10}
                    value={chatMaxResponders}
                    onChange={(e) => setChatMaxResponders(Number(e.target.value))}
                    className="w-full cursor-pointer accent-[var(--accent-primary)]"
                  />
                </div>

                <div>
                  <button
                    type="button"
                    disabled={busy || savingSettings}
                    onClick={() =>
                      void saveSettings({ maxRelayHops, chatMaxResponders })
                    }
                    className="cursor-pointer rounded-lg bg-[var(--text-primary)] px-4 py-2 text-[12.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:opacity-50"
                  >
                    {t.save}
                  </button>
                </div>

                <div className="rounded-xl border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] p-3.5 text-[12px] text-[var(--status-warn)]">
                  {t.aboutComplianceDesc}
                </div>
              </div>
            )}

            {/* TAB 4: Usage & Quota */}
            {tab === "usage" && (
              <div className="space-y-4">
                <UsageCenter roomContext={roomContext} key={activeWorkId} active={activeWorkId} agents={agents} quotas={quotaMap}
                  openTerminal={id=>void runAction(()=>onLaunchLogin(id,"interactive"))}
                  onRefresh={onRefreshUsage} revision={usageSummary}/>
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {t.usageSectionTitle} · {t.usageGlobalTotal}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runAction(onRefreshUsage)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                  >
                    <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
                    <span>{t.refresh}</span>
                  </button>
                </div>

                {globalRows.length === 0 ? (
                  <div className="rounded-xl border border-[var(--border-hairline)] py-6 text-center text-[12.5px] text-[var(--text-muted)]">
                    {t.usageNoData}
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-[var(--border-hairline)]">
                    <table className="w-full text-left text-[12px]">
                      <thead className="bg-[var(--bg-sidebar)]">
                        <tr className="border-b border-[var(--border-hairline)] text-[11px] text-[var(--text-muted)]">
                          <th className="px-3 py-2 font-medium">{t.engineStatus}</th>
                          <th className="px-3 py-2 font-medium">{t.usageRuns}</th>
                          <th className="px-3 py-2 font-medium">{t.usageInputTokens}</th>
                          <th className="px-3 py-2 font-medium">{t.usageCachedTokens}</th>
                          <th className="px-3 py-2 font-medium">{t.usageOutputTokens}</th>
                          <th className="px-3 py-2 font-medium">{t.usageCostUsd}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-hairline)]">
                        {globalRows.map((row) => {
                          const info = agents.find((a) => a.agent_id === row.agent_id);
                          const cost = formatCostUsd(row.usage.cost_usd, lang);
                          return (
                            <tr key={row.agent_id} className="text-[var(--text-primary)]">
                              <td className="px-3 py-2 font-medium">{info?.label ?? row.agent_id}</td>
                              <td className="px-3 py-2 font-mono">{formatNumber(row.runs, lang)}</td>
                              <td className="px-3 py-2 font-mono">{formatNumber(row.usage.input_tokens, lang)}</td>
                              <td className="px-3 py-2 font-mono">{formatNumber(row.usage.cached_input_tokens, lang)}</td>
                              <td className="px-3 py-2 font-mono">{formatNumber(row.usage.output_tokens, lang)}</td>
                              <td className="px-3 py-2 font-mono text-[var(--text-secondary)]">
                                {cost ?? "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {/* TAB 5: About & Boundaries */}
            {tab === "about" && (
              <div className="max-w-[560px] space-y-3 text-[13px] leading-relaxed text-[var(--text-secondary)]">
                <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-4">
                  <div className="font-semibold text-[var(--text-primary)]">
                    {t.appName} · {t.appSubtitle}
                  </div>
                  <p className="mt-1.5 text-[12.5px]">{t.aboutLocalFirstDesc}</p>
                  <div className="mt-3 border-t border-[var(--border-hairline)] pt-3">
                    <h3 className="font-semibold text-[var(--text-primary)]">
                      {lang === "en" ? "What’s new in v0.2.1" : "第二版新功能 · v0.2.1"}
                    </h3>
                    <ul className="mt-2 list-disc space-y-1.5 pl-4">
                      { (lang === "en" ? [
                        "Click a member avatar to switch models for this work or open a private room.",
                        "Open the task tree to check AI deliveries, verify steps or pair a phone.",
                        "In Appearance, enable the desktop island to see pending decisions across works.",
                        "In blind mode, opt into deep verification for this turn. A second round requires confirmation and uses more quota.",
                      ] : [
                        "点消息头像，切换本工作的模型、提及成员或进入单间。",
                        "打开任务树，查看 AI 的交付依据、逐项核验，或通过「手机连接」扫码配对。",
                        "在「外观」开启桌面灵动岛，展开「各工作」和「待办」查看谁在等你。",
                        "盲答中可选「深度验证 · 仅本次」。第二轮需另行确认，会额外消耗额度。",
                      ]).map(item => <li key={item}>{item}</li>)}
                    </ul>
                  </div>
                  {onOpenGuide && (
                    <button
                      type="button"
                      onClick={onOpenGuide}
                      className="mt-3 inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-primary)] transition hover:bg-[var(--accent-soft)]"
                    >
                      <span>{lang === "en" ? "Open full guide (Chinese)" : "查看完整用法说明与新版操作指南"}</span>
                    </button>
                  )}
                </div>
                <div className="rounded-xl border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] p-4 text-[12.5px] text-[var(--status-warn)]">
                  {t.aboutComplianceDesc}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={pendingDeleteAgent !== null}
        title={t.deleteCustomEngineBtn}
        message={t.confirmDeleteEngine}
        confirmLabel={t.delete}
        cancelLabel={t.cancel}
        danger
        onCancel={() => setPendingDeleteAgent(null)}
        onConfirm={() => {
          const target = pendingDeleteAgent;
          setPendingDeleteAgent(null);
          if (!target || !onDeleteAgent) return;
          void runAction(async () => {
            const removedId = target.agent_id;
            await onDeleteAgent(removedId);
            if (engineOnly) { onClose(); return; }
            const fallback = agents.find((a) => a.agent_id !== removedId)?.agent_id ?? null;
            setSelectedAgentId(fallback);
          }, t.engineDeletedNotice);
        }}
      />
    </div>
  );
}
