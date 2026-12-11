import { z } from "zod";

export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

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
