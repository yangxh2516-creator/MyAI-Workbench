import { randomUUID } from "node:crypto";
import type { ProviderCapabilities } from "@myai/shared/capabilities";
import { SessionInvalidError, type DriverAdapter, type DriverEvent, type TurnInput } from "./types.ts";

type Step = DriverEvent | "invalid_session" | "wait_for_stop" | Error;
export class MockDriver implements DriverAdapter {
  get activeTurns() { return this.turns.size; }
  readonly calls: TurnInput[] = [];
  readonly capabilities: ProviderCapabilities;
  private readonly scripts: Step[][] = [];
  private readonly turns = new Map<string, AbortController>();

  constructor(overrides: Partial<ProviderCapabilities> = {}) {
    this.capabilities = { allowAutoParticipate: true, canAccessLocalFiles: true, authKind: "local_cli", canSelectModelPerTurn: true, supportedEfforts: ["low", "medium", "high"],
      canResumeSession: true, supportsPerTurnSystemPrompt: true, canEnforceReadOnly: true,
      canStopMidTurn: true, reportsUsageLimitResetAt: true, ...overrides };
  }

  enqueue(...steps: Step[]) { this.scripts.push(steps); }

  async *runTurn(input: TurnInput): AsyncGenerator<DriverEvent> {
    this.calls.push(input);
    const controller = new AbortController();
    this.turns.set(input.runId, controller);
    try {
      const steps = this.scripts.shift() ?? [{ kind: "session_ref", ref: input.sessionRef ?? randomUUID() }];
      for (const [index, step] of steps.entries()) {
        controller.signal.throwIfAborted();
        if (step instanceof Error) throw step;
        if (step === "invalid_session") throw new SessionInvalidError("会话不存在");
        if (step === "wait_for_stop") {
          if (index === 0) yield { kind: "raw", text: "mock/init" };
          controller.signal.throwIfAborted();
          await new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
          controller.signal.throwIfAborted();
        } else yield step;
      }
    } finally { this.turns.delete(input.runId); }
  }

  async stopTurn(id: string) { this.turns.get(id)?.abort(); }
  async health() { return { commandAvailable: true, filesReachable: true }; }
}
