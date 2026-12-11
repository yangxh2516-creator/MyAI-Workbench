// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/lib/i18n.tsx";
import { ImageLightbox, decodeImageDataUrlToBlob } from "../src/components/ImageLightbox.tsx";

const PNG_1X1 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("decodes PNG data URLs directly without fetch and writes to clipboard", async () => {
  const fetchSpy = vi.fn(() => {
    throw new Error("CSP blocks fetch(data:)");
  });
  vi.stubGlobal("fetch", fetchSpy);
  const write = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("ClipboardItem", class MockClipboardItem {
    items: Record<string, Blob>;
    constructor(items: Record<string, Blob>) {
      this.items = items;
    }
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { write },
  });

  const blob = decodeImageDataUrlToBlob(PNG_1X1);
  expect(blob).not.toBeNull();
  expect(blob!.type).toBe("image/png");
  expect(blob!.size).toBeGreaterThan(0);

  await act(async () =>
    root.render(
      <I18nProvider lang="zh-CN">
        <ImageLightbox image={{ url: PNG_1X1, alt: "shot.png" }} onClose={() => {}} />
      </I18nProvider>,
    ),
  );

  const copyBtn = host.querySelector<HTMLButtonElement>("[data-lightbox-copy]")!;
  await act(async () => {
    copyBtn.click();
    await Promise.resolve();
  });

  expect(fetchSpy).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[data-lightbox-error]")).toBeNull();
  expect(copyBtn.textContent).toContain("已复制");
});

it("surfaces a visible error banner when clipboard write fails", async () => {
  const write = vi.fn().mockRejectedValue(new Error("denied"));
  vi.stubGlobal("ClipboardItem", class MockClipboardItem {
    constructor(public items: Record<string, Blob>) {}
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { write },
  });

  await act(async () =>
    root.render(
      <I18nProvider lang="zh-CN">
        <ImageLightbox image={{ url: PNG_1X1, alt: "shot.png" }} onClose={() => {}} />
      </I18nProvider>,
    ),
  );

  const copyBtn = host.querySelector<HTMLButtonElement>("[data-lightbox-copy]")!;
  await act(async () => {
    copyBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  const alert = host.querySelector("[data-lightbox-error]");
  expect(alert).not.toBeNull();
  expect(alert!.textContent).toContain("复制失败");
});
