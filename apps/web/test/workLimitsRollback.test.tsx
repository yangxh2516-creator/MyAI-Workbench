// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Work } from "@myai/shared/contracts";
import { I18nProvider } from "../src/lib/i18n.tsx";
import { RoomTabs } from "../src/components/RoomTabs.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  host?.remove();
  host = null;
});

function sampleWork(overrides: Partial<Work> = {}): Work {
  return {
    id: "w1",
    title: "Test Work",
    work_mode: "autonomous",
    members: ["codex", "claude"],
    root_path: null,
    rigor_level: "L1",
    language_mode: "auto",
    max_relay_hops: null,
    chat_max_responders: null,
    board_version: 0,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

describe("RoomTabs per-work limits rollback", () => {
  it("rolls back to the latest effective global limit when a save fails after global limit changed (3 -> 8 -> late fail)", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    let resolveSave!: (ok: boolean) => void;
    const onUpdateWorkLimits = vi.fn(() => new Promise<boolean>((resolve) => { resolveSave = resolve; }));

    const renderWith = async (globalMaxRelayHops: number) => {
      await act(async () => {
        root!.render(
          <I18nProvider lang="zh-CN">
            <RoomTabs
              work={sampleWork()}
              activeRoom="main"
              allAgents={[]}
              healthMap={new Map()}
              runningRooms={new Set()}
              wsConnected
              boardOpen={false}
              pendingProposalCount={0}
              mainHasHistory={false}
              globalMaxRelayHops={globalMaxRelayHops}
              globalChatMaxResponders={2}
              onUpdateWorkLimits={onUpdateWorkLimits}
              onSaveRoot={async () => {}}
              onSelectRoom={() => {}}
              onToggleRigor={() => {}}
              onChangeWorkMode={() => {}}
              onToggleBoard={() => {}}
              onUpdateMembers={async () => {}}
            />
          </I18nProvider>,
        );
      });
    };

    await renderWith(3);
    const trigger = host.querySelector<HTMLButtonElement>('button[title*="本工作专属上限设置"]')!;
    await act(async () => { trigger.click(); });

    const relaySlider = () => host!.querySelectorAll<HTMLInputElement>('input[type="range"]')[0]!;
    expect(relaySlider().value).toBe("3");

    // Change slider to 1 and start pending save
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(relaySlider(), "1");
      relaySlider().dispatchEvent(new Event("input", { bubbles: true }));
      relaySlider().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      relaySlider().dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(onUpdateWorkLimits).toHaveBeenCalledWith({ max_relay_hops: 1 });

    // While save is still pending, global maxRelayHops updates to 8
    await renderWith(8);
    expect(relaySlider().value).toBe("8");

    // Now the earlier save fails -> slider must stay at 8 (NOT revert to stale 3)
    await act(async () => {
      resolveSave(false);
      await Promise.resolve();
    });
    expect(relaySlider().value).toBe("8");
    expect(host.textContent).toContain("最大自动接力跳数：8");
    expect(host.textContent).toContain("跟随全局 (8)");
  });
});
