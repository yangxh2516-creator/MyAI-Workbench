import { z } from "zod";

// A CLI effort is one opaque identifier. Only advertised levels may be dispatched.
export const EffortSchema = z.string().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export type Effort = z.infer<typeof EffortSchema>;
export const legacyCodexEfforts = ["low","medium","high","xhigh","max"];

// Codex advertises per model. Local Claude and Antigravity advertise CLI-wide.
export function resolveEfforts(driver: string, models: readonly { id: string; efforts?: readonly Effort[] }[] | undefined,
  model: string | null | undefined, fallback: readonly Effort[]): readonly Effort[] {
  if (driver === "codex") return models?.find(m => m.id === model)?.efforts ?? legacyCodexEfforts;
  if (driver === "claude" || driver === "gemini") return models?.[0]?.efforts ?? fallback;
  return fallback;
}

export const ProviderCapabilitiesSchema = z.strictObject({
  allowAutoParticipate: z.boolean(),
  canAccessLocalFiles: z.boolean(),
  authKind: z.enum(["local_cli","ssh_cli","api_key"]),
  canSelectModelPerTurn: z.boolean(),
  supportedEfforts: z.array(EffortSchema),
  canResumeSession: z.boolean(),
  supportsPerTurnSystemPrompt: z.boolean(),
  canEnforceReadOnly: z.boolean(),
  canStopMidTurn: z.boolean(),
  reportsUsageLimitResetAt: z.boolean(),
});

export interface ProviderCapabilities extends z.infer<typeof ProviderCapabilitiesSchema> {}
