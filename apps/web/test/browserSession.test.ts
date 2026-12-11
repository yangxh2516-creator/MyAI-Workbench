// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

afterEach(()=>{sessionStorage.clear();vi.unstubAllGlobals();vi.resetModules();});

it("keeps the browser credential on reload and removes it after a 401",async () => {
  const token = "a".repeat(64);
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({token}))
    .mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(new Response(null,{status:401}));
  vi.stubGlobal("fetch",fetcher);
  history.replaceState(null,"","/#bootstrap=code");
  await (await import("../src/lib/api.ts")).exchangeBootstrap();
  expect(location.hash).toBe("");
  vi.resetModules();
  const {exchangeBootstrap,api} = await import("../src/lib/api.ts");
  await exchangeBootstrap();
  await api.listWorks();
  expect(new Headers(fetcher.mock.calls[1][1]?.headers).get("X-MyAI-Token")).toBe(token);
  const notice = vi.fn();
  window.addEventListener("myai-session-expired",notice,{once:true});
  await expect(api.listWorks()).rejects.toThrow(/启动链接/);
  expect(sessionStorage.length).toBe(0);
  expect(notice).toHaveBeenCalledOnce();
});
