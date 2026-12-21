import type { GlobalSettings, WebSocketEvent } from "@myai/shared/contracts";
import { getDictionary } from "./i18n.tsx";

const COMPLETED_DEBOUNCE_MS = 600;
const activeRunsByWork = new Map<string, Set<string>>();
const pendingCompletedByWork = new Map<string, ReturnType<typeof setTimeout>>();
const suppressedCompletedRunIds = new Set<string>();

function clearPendingCompleted(workId: string) {
  const timer = pendingCompletedByWork.get(workId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingCompletedByWork.delete(workId);
  }
}

function trackRunActivity(event: WebSocketEvent) {
  if (event.type !== "run_status") return;
  const { work_id: workId, run_id: runId, status } = event;
  if (status === "queued" || status === "starting" || status === "running") {
    let set = activeRunsByWork.get(workId);
    if (!set) {
      set = new Set();
      activeRunsByWork.set(workId, set);
    }
    set.add(runId);
    clearPendingCompleted(workId);
    return;
  }
  const set = activeRunsByWork.get(workId);
  if (set) {
    set.delete(runId);
    if (set.size === 0) activeRunsByWork.delete(workId);
  }
}

function showNotification(title: string, body: string, tag: string) {
  try {
    if (Notification.permission !== "granted") return;
    const notification = new Notification(title, { body, tag });
    notification.onclick = () => {
      try { window.focus(); } catch { /* ignore */ }
      if (typeof fetch === "function") {
        void fetch("/api/system/focus", { method: "POST" }).catch(() => {});
      }
      try { notification.close?.(); } catch { /* ignore */ }
    };
  } catch {
    // Some platforms expose the constructor but reject desktop notifications.
  }
}

export function resetDesktopNotifications() {
  for (const timer of pendingCompletedByWork.values()) clearTimeout(timer);
  pendingCompletedByWork.clear();
  activeRunsByWork.clear();
  suppressedCompletedRunIds.clear();
}

export async function requestDesktopPermission() {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      await Notification.requestPermission();
    }
  } catch {
    // System policy can disable notifications even when the API exists.
  }
}

function hasChoices(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

export function notifyDesktop(
  event: WebSocketEvent,
  settings: GlobalSettings,
  getLatestSettings?: () => GlobalSettings,
) {
  // Always track per-work active runs even while the window is visible, so switching
  // to background mid-relay still knows other agents are running.
  trackRunActivity(event);

  if (event.type === "human_mentioned") {
    clearPendingCompleted(event.work_id);
  } else if (event.type === "new_message" && hasChoices(event.message.choices_json)) {
    clearPendingCompleted(event.message.work_id);
    if (event.message.run_id) suppressedCompletedRunIds.add(event.message.run_id);
  } else if (event.type === "run_notice" && event.kind === "usage_limit") {
    clearPendingCompleted(event.work_id);
    suppressedCompletedRunIds.add(event.run_id);
  } else if (event.type === "run_status" && (event.status === "failed" || event.status === "usage_limit" || event.status === "stopped")) {
    suppressedCompletedRunIds.delete(event.run_id);
    if (event.status !== "stopped") clearPendingCompleted(event.work_id);
  }

  if (!settings.desktopNotifications || !document.hidden || typeof Notification === "undefined") {
    if (event.type === "run_status" && event.status === "completed") {
      suppressedCompletedRunIds.delete(event.run_id);
    }
    return;
  }
  try {
    if (Notification.permission !== "granted") {
      if (event.type === "run_status" && event.status === "completed") {
        suppressedCompletedRunIds.delete(event.run_id);
      }
      return;
    }
    const t = getDictionary(settings.uiLanguage);
    if (event.type === "human_mentioned") {
      const body = settings.uiLanguage === "en" ? `${event.sender_label} mentioned you` : `${event.sender_label} @了你`;
      showNotification(t.appName, body, "mention-" + event.message_id);
      return;
    }
    if (event.type === "new_message" && hasChoices(event.message.choices_json)) {
      showNotification(t.appName, t.notifyChoices, "choice-" + event.message.id);
      return;
    }
    if (event.type === "run_notice" && event.kind === "usage_limit") {
      showNotification(t.appName, t.usageLimit, event.run_id);
      return;
    }
    if (event.type === "run_status" && (event.status === "failed" || event.status === "usage_limit")) {
      const body = event.status === "failed" ? t.statusFailed : t.usageLimit;
      showNotification(t.appName, body, event.run_id);
      return;
    }
    if (event.type === "run_status" && event.status === "completed") {
      if (suppressedCompletedRunIds.delete(event.run_id)) return;
      const workId = event.work_id;
      if ((activeRunsByWork.get(workId)?.size ?? 0) > 0) return;
      clearPendingCompleted(workId);
      const timer = setTimeout(() => {
        pendingCompletedByWork.delete(workId);
        const latest = getLatestSettings ? getLatestSettings() : settings;
        if (!latest.desktopNotifications || !document.hidden || typeof Notification === "undefined") return;
        if ((activeRunsByWork.get(workId)?.size ?? 0) > 0) return;
        const latestDict = getDictionary(latest.uiLanguage);
        showNotification(latestDict.appName, latestDict.statusCompleted, "work-done-" + workId);
      }, COMPLETED_DEBOUNCE_MS);
      pendingCompletedByWork.set(workId, timer);
    }
  } catch {
    // Some platforms expose the constructor but reject desktop notifications.
  }
}
