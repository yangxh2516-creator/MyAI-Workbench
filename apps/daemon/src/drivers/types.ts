import type { ProviderCapabilities } from "@myai/shared/capabilities";
import type { Run, RunUsage } from "@myai/shared/contracts";

export type AgentId = Run["agent_id"];
export interface TurnInput {
  runId: string;
  cwd: string;
  workspaceRoot?: string | null;
  sessionRef: string | null;
  prompt: string;
  systemPrompt: string;
  allowWriteBash?: boolean;
  fullAccess?: boolean;
  allowClientPlugins?: boolean;
  warmProcess?: boolean;
  collectGeneratedImages?: boolean;
  frozenMaterialsOnly?: boolean;
  extraReadableDirs?: string[];
  extraWorkspaceDirs?: string[];
  images?: { id: string; path: string; mime: string; dataUrl: string }[];
  historyAttachments?: { id: string; label: string; path: string; mime: string }[];
  accessMode: Run["access_mode"];
  authChannel?: "subscription" | "api";
  model: Run["model_slug"];
  effort: Run["effort_level"];
}
export type DriverEvent =
  | { kind: "actual_model"; model: string }
  | { kind: "turn_started" }
  | { kind: "context_compaction"; active: boolean }
  | { kind: "warning"; text: string }
  | { kind: "reasoning" | "raw" | "tool_call" | "tool_result"; text: string }
  | { kind: "text_delta"; text:string; phase?:"commentary" }
  | { kind: "permission_denied"; text: string; operation?: "command" | "file" | "tool" | "search" }
  | { kind: "message_break"; phase?: "commentary" | "final_answer" | "codex_unspecified" }
  | { kind: "final_text"; text: string }
  | { kind: "session_ref"; ref: string }
  // Transient only. Never persist the payload in run events or broadcast it.
  | { kind: "generated_image"; data: string | null }
  | { kind: "usage"; usage: RunUsage; agyTotal?: RunUsage }
  | { kind:"claude_quota"; windows:import("./claudeQuota.ts").ClaudeWindow[] }
  | { kind: "usage_limit"; text: string; resetAt?: string };

export class SessionInvalidError extends Error {
  readonly safeToRetryWrite: boolean;
  constructor(message: string, options?: { safeToRetryWrite?: boolean }) {
    super(message);
    this.safeToRetryWrite = options?.safeToRetryWrite === true;
  }
}
export class SessionUnconfirmedError extends Error {}
export interface DriverAdapter {
  readonly capabilities: ProviderCapabilities;
  acceptsSystemPrompt?(prompt: string): boolean;
  isTurnReady?(runId: string): boolean;
  canSteer?(runId: string): boolean;
  readonly supportsImageSteering?: boolean;
  steerTurn?(runId: string, text: string, imagePaths?:readonly string[]): Promise<void>;
  /** Keep the spec's Early Stop rule: refuse stop until the turn is ready (SSH remote process groups). */
  readonly stopsOnlyWhenReady?: boolean;
  /** Optional single-turn UTF-8 byte ceiling so MyAI trims older history before a CLI truncates the tail. */
  readonly maxPromptBytes?: number;
  /** A consumer may break/return early. The generator must clean up its entire child process tree in finally. */
  runTurn(input: TurnInput): AsyncIterable<DriverEvent>;
  stopTurn(runId: string): Promise<void>;
  dispose?(): Promise<void>;
  loginStatus?(): Promise<"ok" | "logged_out" | "unknown">;
  health(): Promise<{ commandAvailable: boolean; filesReachable: boolean | null; sshConnected?: boolean;
    orphanProcesses?: { runId: string; pid: number }[] }>;
}
