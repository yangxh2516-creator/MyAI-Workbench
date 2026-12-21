import { useState } from "react";
import { Plus, ShieldCheck } from "lucide-react";
import type { Dictionary } from "@myai/shared/i18n/zh-CN";
import { useT } from "../lib/i18n.tsx";
import type { CreateAgentPayload } from "../lib/api.ts";

interface AddEngineFormProps {
  busy: boolean;
  initialPreset?: PresetKey;
  onSubmit: (payload: CreateAgentPayload) => Promise<void>;
  onCancel: () => void;
}

export type PresetKey =
  | "claude_safe"
  | "agy"
  | "deepseek"
  | "kimi"
  | "gemini-api"
  | "ollama"
  | "openrouter"
  | "siliconflow"
  | "custom_api"
  | "custom_cli";

type ClaudeIsolationMode = "ssh" | "cage" | "local";

function getPresets(t: Dictionary): Array<{
  key: PresetKey;
  title: string;
  agentId: string;
  label: string;
  driver: "openai-api" | "claude" | "codex" | "gemini";
  baseUrl: string;
  defaultModel: string;
}> {
  return [
    {
      key: "claude_safe",
      title: t.claudeSafeConnectBtn,
      agentId: "claude",
      label: "Claude",
      driver: "claude",
      baseUrl: "",
      defaultModel: "sonnet",
    },
    {
      key: "ollama",
      title: t.enginePresetOllama,
      agentId: "ollama",
      label: "Ollama",
      driver: "openai-api",
      baseUrl: "http://127.0.0.1:11434/v1",
      defaultModel: "",
    },
    {
      key: "openrouter",
      title: t.enginePresetOpenRouter,
      agentId: "openrouter",
      label: "OpenRouter",
      driver: "openai-api",
      baseUrl: "https://openrouter.ai/api/v1",
      defaultModel: "",
    },
    {
      key: "siliconflow",
      title: t.enginePresetSiliconFlow,
      agentId: "siliconflow",
      label: t.enginePresetSiliconFlow,
      driver: "openai-api",
      baseUrl: "https://api.siliconflow.cn/v1",
      defaultModel: "",
    },
    { key: "agy", title: "Antigravity CLI (agy)", agentId: "antigravity", label: "Antigravity", driver: "gemini", baseUrl: "", defaultModel: "" },
    { key: "deepseek", title: "DeepSeek", agentId: "deepseek-custom", label: "DeepSeek", driver: "openai-api", baseUrl: "https://api.deepseek.com", defaultModel: "deepseek-flash" },
    { key: "kimi", title: "Kimi", agentId: "kimi-custom", label: "Kimi", driver: "openai-api", baseUrl: "https://api.moonshot.cn/v1", defaultModel: "moonshot-v1-auto" },
    { key: "gemini-api", title: "Gemini API", agentId: "gemini-api-custom", label: "Gemini API", driver: "openai-api", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", defaultModel: "gemini-2.5-flash" },
    {
      key: "custom_api",
      title: t.enginePresetCustomApi,
      agentId: "",
      label: "",
      driver: "openai-api",
      baseUrl: "",
      defaultModel: "",
    },
    {
      key: "custom_cli",
      title: t.enginePresetCustomCli,
      agentId: "",
      label: "",
      driver: "codex",
      baseUrl: "",
      defaultModel: "",
    },
  ];
}

export function AddEngineForm({ busy, initialPreset, onSubmit, onCancel }: AddEngineFormProps) {
  const t = useT();
  const PRESETS = getPresets(t);
  const startPreset = initialPreset ? PRESETS.find((p) => p.key === initialPreset) : undefined;
  const [editing, setEditing] = useState(Boolean(startPreset));
  const [preset, setPreset] = useState<PresetKey>(startPreset?.key ?? "ollama");
  const [agentId, setAgentId] = useState(startPreset?.agentId ?? "ollama");
  const [label, setLabel] = useState(startPreset?.label ?? "Ollama");
  const [driver, setDriver] = useState<"openai-api" | "claude" | "codex" | "gemini">(startPreset?.driver ?? "openai-api");
  const [baseUrl, setBaseUrl] = useState(startPreset?.baseUrl ?? "http://127.0.0.1:11434/v1");
  const [apiKey, setApiKey] = useState("");
  const [command, setCommand] = useState(startPreset?.key === "claude_safe" ? "claude" : startPreset?.key === "agy" ? "agy" : "");
  const [defaultModel, setDefaultModel] = useState(startPreset?.defaultModel ?? "");

  // Claude onboarding fields — default to local CLI for zero-SSH beginner experience; SSH isolation is optional.
  const [claudeMode, setClaudeMode] = useState<ClaudeIsolationMode>("local");
  const [sshTarget, setSshTarget] = useState("");
  const [remoteCommand, setRemoteCommand] = useState("/usr/local/bin/claude");
  const [remoteScript, setRemoteScript] = useState("~/myai-runner.sh");
  const [remoteScratchDir, setRemoteScratchDir] = useState("~/myai-scratch");
  const [mapWin, setMapWin] = useState("");
  const [mapRemote, setMapRemote] = useState("");

  const applyPreset = (key: PresetKey) => {
    setEditing(true);
    if (key === preset) return;
    setPreset(key);
    const found = PRESETS.find((p) => p.key === key)!;
    setAgentId(found.agentId);
    setLabel(found.label);
    setDriver(found.driver);
    setBaseUrl(found.baseUrl);
    setDefaultModel(found.defaultModel);
    setApiKey("");
    setCommand(key === "agy" ? "agy" : key === "claude_safe" ? "claude" : "");
    if (key === "claude_safe") setClaudeMode("local");
  };

  const isApi = driver === "openai-api";
  const isClaudeSsh = preset === "claude_safe" && driver === "claude" && claudeMode === "ssh";
  const canSubmit =
    editing &&
    !busy &&
    agentId.trim().length > 0 &&
    label.trim().length > 0 &&
    (isApi
      ? baseUrl.trim().length > 0
      : isClaudeSsh
        ? sshTarget.trim().length > 0 && remoteCommand.trim().startsWith("/") && remoteScript.trim().length > 0 && remoteScratchDir.trim().length > 0
        : command.trim().length > 0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    const base = {
      agent_id: agentId.trim().toLowerCase(),
      label: label.trim(),
      ...(defaultModel.trim() ? { defaultModel: defaultModel.trim() } : {}),
    };
    if (isApi) {
      await onSubmit({
        ...base,
        driver: "openai-api",
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
    } else if (isClaudeSsh) {
      const hasMap = mapWin.trim() && mapRemote.trim();
      await onSubmit({
        ...base,
        driver: "claude",
        transport: "ssh",
        sshTarget: sshTarget.trim(),
        remoteCommand: remoteCommand.trim(),
        remoteScript: remoteScript.trim(),
        remoteScratchDir: remoteScratchDir.trim(),
        ...(hasMap ? { pathMap: [{ win: mapWin.trim(), remote: mapRemote.trim() }] } : {}),
      });
    } else {
      const cmd = command.trim();
      const parsedCmd = /\.[cm]?js$/i.test(cmd) ? { node: cmd } : cmd;
      await onSubmit({
        ...base,
        driver,
        command: parsedCmd,
      });
    }
  };

  return (
    <form onSubmit={handleSubmit} className="max-w-[580px] space-y-4">
      <p className="text-[12.5px] text-[var(--text-muted)]">{t.addEngineDesc}</p>

      {!editing ? (
        <div>
          <div className="mb-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
            {t.engineStepTemplate}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                onClick={() => applyPreset(p.key)}
                className={`cursor-pointer rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition ${
                  preset === p.key
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                }`}
              >
                {p.title}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <>
          <h3 className="text-sm font-semibold">
            {preset === "claude_safe" ? t.claudeSafeConnectTitle : t.engineStepConfigure}
          </h3>

          {preset === "claude_safe" && (
            <div className="space-y-3">
              <div className="flex items-start gap-2 rounded-xl border border-[var(--status-ok-border)] bg-[var(--status-ok-bg)] px-3.5 py-2.5 text-[12px] text-[var(--status-ok)]">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t.claudeSafePromise}</span>
              </div>
              <div className="space-y-1.5">
                {(
                  [
                    { key: "ssh", title: t.claudeModeSsh, hint: t.claudeModeSshHint },
                    { key: "cage", title: t.claudeModeCage, hint: t.claudeModeCageHint },
                    { key: "local", title: t.claudeModeLocal, hint: t.claudeModeLocalHint },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setClaudeMode(opt.key)}
                    className={`block w-full cursor-pointer rounded-xl border px-3.5 py-2.5 text-left transition ${
                      claudeMode === opt.key
                        ? "border-[var(--accent-primary)] bg-[var(--accent-soft)]"
                        : "border-[var(--border-hairline)] bg-[var(--bg-card)] hover:bg-[var(--bg-subtle)]"
                    }`}
                  >
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{opt.title}</div>
                    <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{opt.hint}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                {t.engineIdLabel}
              </label>
              <input
                type="text"
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
                placeholder={t.engineIdPlaceholder}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                {t.engineLabelInput}
              </label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t.engineLabelPlaceholder}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>
          </div>

          {!isApi && preset !== "claude_safe" && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                {t.engineDriverLabel}
              </label>
              <select
                value={driver}
                onChange={(e) => setDriver(e.target.value as "claude" | "codex" | "gemini")}
                className="w-full cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-[12px] outline-none"
              >
                <option value="codex">codex</option>
                <option value="claude">claude</option>
                <option value="gemini">gemini</option>
              </select>
            </div>
          )}

          {isApi ? (
            <>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                  {t.engineBaseUrlLabel}
                </label>
                <input
                  type="text"
                  value={baseUrl}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    const origin = (url: string) => (URL.canParse(url) ? new URL(url).origin : null);
                    if (!origin(value) || origin(value) !== origin(baseUrl)) setApiKey("");
                    setBaseUrl(value);
                  }}
                  placeholder={t.engineBaseUrlPlaceholder}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                  {t.engineOptionalKeyLabel}
                </label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={t.apiKeyPlaceholder}
                  aria-describedby="new-key-storage"
                  autoComplete="off"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
                />
                <p id="new-key-storage" className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">{t.keyStorageHelp}</p>
              </div>
            </>
          ) : isClaudeSsh ? (
            <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3.5">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                    {t.claudeSshTargetLabel}
                  </label>
                  <input
                    type="text"
                    value={sshTarget}
                    onChange={(e) => setSshTarget(e.target.value)}
                    placeholder="your-ssh-host"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                    {t.claudeRemoteCmdLabel}
                  </label>
                  <input
                    type="text"
                    value={remoteCommand}
                    onChange={(e) => setRemoteCommand(e.target.value)}
                    placeholder="/usr/local/bin/claude"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                    {t.claudeRemoteScriptLabel}
                  </label>
                  <input
                    type="text"
                    value={remoteScript}
                    onChange={(e) => setRemoteScript(e.target.value)}
                    placeholder="~/myai-runner.sh"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                    {t.claudeRemoteScratchLabel}
                  </label>
                  <input
                    type="text"
                    value={remoteScratchDir}
                    onChange={(e) => setRemoteScratchDir(e.target.value)}
                    placeholder="~/myai-scratch"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>
              <div className="space-y-1.5 border-t border-[var(--border-hairline)] pt-2.5">
                <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">{t.claudePathMapHint}</div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={mapWin}
                    onChange={(e) => setMapWin(e.target.value)}
                    placeholder={t.claudePathMapWin + " (e.g. D:\\Work)"}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--accent-primary)]"
                  />
                  <input
                    type="text"
                    value={mapRemote}
                    onChange={(e) => setMapRemote(e.target.value)}
                    placeholder={t.claudePathMapRemote + " (e.g. /mnt/work)"}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                {t.engineCommandLabel}
              </label>
              <input
                type="text"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder={t.engineCommandPlaceholder}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>
          )}

          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
              {t.engineInitialModelLabel}
            </label>
            <input
              type="text"
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
              placeholder={t.engineInitialModelPlaceholder}
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          <div className="flex items-center gap-2 pt-2">
            <button
              type="submit"
              disabled={!canSubmit}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--text-primary)] px-4 py-2 text-[12.5px] font-medium text-[var(--on-primary)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t.addEngineBtn}</span>
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3.5 py-2 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
            >
              {t.backToPreviousStep}
            </button>
            <button
              type="button"
              onClick={onCancel}
              className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3.5 py-2 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
            >
              {t.cancel}
            </button>
          </div>
        </>
      )}
    </form>
  );
}
