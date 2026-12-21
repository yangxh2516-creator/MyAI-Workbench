import type { Run } from "@myai/shared/contracts";
import { zhCN, type Dictionary } from "@myai/shared/i18n/zh-CN";

export function statusLabel(status: Run["status"], t: Dictionary = zhCN): string {
  switch (status) {
    case "queued": return t.statusQueued;
    case "starting": return t.statusStarting;
    case "running": return t.statusRunning;
    case "merged": return t.statusMerged;
    case "completed": return t.statusCompleted;
    case "stopped": return t.statusStopped;
    case "failed": return t.statusFailed;
    case "usage_limit": return t.statusUsageLimit;
  }
}
