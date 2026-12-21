import type { TaskPlan } from "./contracts.ts";

// Proceeding early does not count as human verification.
export function planAllowsNext(step:TaskPlan["steps"][number]) {
  return !step.paused && (step.verdict==="accepted" || step.verdict==="open" && step.ai_done?.wait_for_review===false);
}
