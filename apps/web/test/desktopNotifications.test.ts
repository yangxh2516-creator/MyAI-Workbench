// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { GlobalSettingsSchema, type WebSocketEvent } from "@myai/shared/contracts";
import { en } from "@myai/shared/i18n/en";
import { notifyDesktop, requestDesktopPermission } from "../src/lib/desktopNotifications.ts";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("requests permission on opt-in and limits native notices to background events", async () => {
  const settings = GlobalSettingsSchema.parse({desktopNotifications:true, uiLanguage:"en"});
  const notify = Object.assign(vi.fn(), {permission:"default", requestPermission:vi.fn()});
  vi.stubGlobal("Notification", notify);
  await requestDesktopPermission();
  expect(notify.requestPermission).toHaveBeenCalledOnce();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const event = {type:"run_status", work_id:"w", room:"main", run_id:"r", status:"completed"} as const;
  notifyDesktop(event, settings);
  notify.permission = "granted";
  notifyDesktop(event, {...settings, desktopNotifications:false});
  hidden.mockReturnValue(false);
  notifyDesktop(event, settings);
  hidden.mockReturnValue(true);
  notifyDesktop({...event, status:"running"}, settings);
  expect(notify).not.toHaveBeenCalled();
  for (const status of ["completed", "usage_limit", "failed"] as const) notifyDesktop({...event, status}, settings);
  notifyDesktop({type:"new_message", message:{id:1, choices_json:"[]"}} as WebSocketEvent, settings);
  notifyDesktop({type:"new_message", message:{id:2, choices_json:'[{"id":"yes","label":"Yes"}]'}} as WebSocketEvent, settings);
  expect(notify).toHaveBeenCalledTimes(4);
  expect(notify).toHaveBeenLastCalledWith(en.appName, {tag:"choice-2", body:en.notifyChoices});
  vi.stubGlobal("Notification", undefined);
  await requestDesktopPermission();
  expect(() => notifyDesktop(event, settings)).not.toThrow();
});
