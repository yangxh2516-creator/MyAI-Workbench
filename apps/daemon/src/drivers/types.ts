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
  frozenMaterialsOnly?: boolean;
  extraReadableDirs?: string[];
  extraWorkspaceDirs?: string[];
  images?: { id: string; path: string; mime: string; dataUrl: string }[];
  historyAttachments?: { id: string; label: string; path: string; mime: string }[];
  accessMode: Run["access_mode"];
  model: Run["model_slug"];
  effort: Run["effort_level"];
}
export type DriverEvent =
  | { kind: "actual_model"; model: string }
  | { kind: "turn_started" }
  | { kind: "warning"; text: string }
  | { kind: "reasoning" | "raw" | "text_delta" | "permission_denied" | "tool_call" | "tool_result"; text: string }
  | { kind: "message_break" }
  | { kind: "final_text"; text: string }
  | { kind: "session_ref"; ref: string }
  | { kind: "usage"; usage: RunUsage }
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
  /** A consumer may break/return early. The generator must clean up its entire child process tree in finally. */
  runTurn(input: TurnInput): AsyncIterable<DriverEvent>;
  stopTurn(runId: string): Promise<void>;
  dispose?(): Promise<void>;
  health(): Promise<{ commandAvailable: boolean; filesReachable: boolean | null; sshConnected?: boolean;
    orphanProcesses?: { runId: string; pid: number }[] }>;
}
