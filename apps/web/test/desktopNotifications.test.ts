// @vitest-environment jsdom
import { GlobalSettingsSchema, type WebSocketEvent } from "@myai/shared/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyDesktop, resetDesktopNotifications } from "../src/lib/desktopNotifications.ts";

const baseSettings = GlobalSettingsSchema.parse({ desktopNotifications: true, uiLanguage: "zh-CN" });

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
}

describe("desktopNotifications relay suppression", () => {
  const sent: Array<{ title: string; body?: string; tag?: string }> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    sent.length = 0;
    resetDesktopNotifications();
    setHidden(true);
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        sent.push({ title, body: options?.body, tag: options?.tag });
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
  });

  afterEach(() => {
    resetDesktopNotifications();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("suppresses intermediate relay completion popups and emits once when the whole work settles", () => {
    const r1Queued: WebSocketEvent = { type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "queued" };
    const r1Done: WebSocketEvent = { type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "completed" };
    const r2Queued: WebSocketEvent = { type: "run_status", work_id: "w1", room: "main", run_id: "r2", status: "starting" };
    const r2Done: WebSocketEvent = { type: "run_status", work_id: "w1", room: "main", run_id: "r2", status: "completed" };

    notifyDesktop(r1Queued, baseSettings);
    notifyDesktop(r1Done, baseSettings);
    vi.advanceTimersByTime(100);
    // Agent B immediately picks up the relay within the debounce window.
    notifyDesktop(r2Queued, baseSettings);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(0);

    // Once Agent B finishes and no further relay starts, emit exactly one completion popup.
    notifyDesktop(r2Done, baseSettings);
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(600);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ body: "已完成", tag: "work-done-w1" });
  });

  it("does not pop while another agent in the same work is still running, even if started while visible", () => {
    setHidden(false);
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "running" }, baseSettings);
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r2", status: "running" }, baseSettings);

    // User switches window to background mid-discussion.
    setHidden(true);
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "completed" }, baseSettings);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(0);

    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r2", status: "completed" }, baseSettings);
    vi.advanceTimersByTime(600);
    expect(sent).toHaveLength(1);
    expect(sent[0].tag).toBe("work-done-w1");
  });

  it("notifies immediately on @human or failed runs and cancels redundant trailing completion popups", () => {
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "running" }, baseSettings);
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "completed" }, baseSettings);
    notifyDesktop({ type: "human_mentioned", work_id: "w1", room: "main", message_id: 99, sender_id: "codex", sender_label: "Codex" }, baseSettings);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ body: "Codex @了你", tag: "mention-99" });

    // Trailing generic completion popup must be suppressed after @human already alerted.
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);

    // Failed run notifies immediately even if another run is active.
    notifyDesktop({ type: "run_status", work_id: "w2", room: "main", run_id: "r2", status: "running" }, baseSettings);
    notifyDesktop({ type: "run_status", work_id: "w2", room: "main", run_id: "r3", status: "failed" }, baseSettings);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ body: "失败", tag: "r3" });
  });

  it("emits only the choices popup when new_message(choices) arrives before run_status(completed), while keeping normal completion popups on the next relay", () => {
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "running" }, baseSettings);
    notifyDesktop(
      {
        type: "new_message",
        message: {
          id: 501,
          work_id: "w1",
          room: "main",
          sender_kind: "agent",
          sender_id: "codex",
          intent: "normal",
          content_md: "请选择方案",
          mentions_json: "[]",
          choices_json: JSON.stringify([{ id: "a", label: "方案 A" }]),
          chosen_choice_id: null,
          quoted_msg_id: null,
          run_id: "r1",
          created_at: Date.now(),
        },
      },
      baseSettings,
    );
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "completed" }, baseSettings);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ tag: "choice-501" });

    // Even after the debounce window, no redundant "已完成" popup is emitted for r1.
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);

    // Next normal relay in the same work still emits a single "已完成" popup once settled.
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r2", status: "queued" }, baseSettings);
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r2", status: "completed" }, baseSettings);
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r3", status: "queued" }, baseSettings);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);

    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r3", status: "completed" }, baseSettings);
    vi.advanceTimersByTime(600);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ body: "已完成", tag: "work-done-w1" });
  });

  it("cancels pending completion popup if user returns to the window before debounce fires", () => {
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "running" }, baseSettings);
    notifyDesktop({ type: "run_status", work_id: "w1", room: "main", run_id: "r1", status: "completed" }, baseSettings);
    setHidden(false);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(0);
  });
});
