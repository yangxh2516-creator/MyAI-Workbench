import type { GlobalSettings, WebSocketEvent } from "@myai/shared/contracts";
import { getDictionary } from "./i18n.tsx";

export async function requestDesktopPermission() {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      await Notification.requestPermission();
    }
  } catch {
    // System policy can disable notifications even when the API exists.
  }
}

export function notifyDesktop(event: WebSocketEvent, settings: GlobalSettings) {
  if (!settings.desktopNotifications || !document.hidden || typeof Notification === "undefined") return;
  try {
    if (Notification.permission !== "granted") return;
    const t = getDictionary(settings.uiLanguage);
    let body: string;
    let tag: string;
    if (event.type === "human_mentioned") {
      body = settings.uiLanguage === "en" ? `${event.sender_label} mentioned you` : `${event.sender_label} @了你`;
      tag = "mention-" + event.message_id;
    } else if (event.type === "new_message" && JSON.parse(event.message.choices_json ?? "[]").length > 0) {
      body = t.notifyChoices;
      tag = "choice-" + event.message.id;
    } else if (event.type === "run_notice" && event.kind === "usage_limit") {
      body = t.usageLimit;
      tag = event.run_id;
    } else if (event.type === "run_status" && ["usage_limit", "completed", "failed"].includes(event.status)) {
      body = event.status === "completed" ? t.statusCompleted : event.status === "failed" ? t.statusFailed : t.usageLimit;
      tag = event.run_id;
    } else return;
    const notification = new Notification(t.appName, { body, tag });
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
