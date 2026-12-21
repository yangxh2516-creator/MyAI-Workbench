// @vitest-environment jsdom
import {friendlyRunErrorHint} from "../src/components/ChatPane.tsx";
import {RoomContextUsage,WorkUsageBar} from "../src/components/WorkUsageBar.tsx";
import type {Run} from "@myai/shared/contracts";
import {act} from "react";
import {createRoot} from "react-dom/client";
import {afterEach,it,expect,vi} from "vitest";
import type {UsageHistory,UsageTotals} from "@myai/shared/contracts";
import {UsageCenter} from "../src/components/UsageCenter.tsx";
import {amount,recent} from "../src/components/UsageTrend.tsx";
import {api} from "../src/lib/api.ts";

const empty:UsageTotals={runs:0,reported_runs:0,complete_runs:0,cost_runs:0};
function data(n:number):UsageHistory{
  const total={...empty,runs:1,reported_runs:1,complete_runs:1,input_tokens:n,output_tokens:0};
  return {as_of:1,total,agents:[],works:[],models:[],days:[{date:"2026-05-01",...empty},{date:"2026-05-02",...total}]};
}
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
it("distinguishes empty, unknown and partial counts",()=>{
  expect(amount(empty)).toBe("0");
  expect(amount({...empty,runs:1})).toBe("—");
  expect(amount({...empty,runs:1,reported_runs:1,output_tokens:12})).toBe("≥ 12");
  expect(recent({...empty,runs:1,last_hour_incomplete:true})).toBe("—");
  expect(recent({...empty,last_hour_incomplete:true,last_hour_tokens:42})).toBe("≥ 42");
});
it("drops a late history response after switching scope and supports keyboard date selection",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div");document.body.append(host);
  const root=createRoot(host);
  let finish!:(h:UsageHistory)=>void;
  const old=new Promise<UsageHistory>(resolve=>{finish=resolve;});
  const history=vi.spyOn(api,"usageHistory").mockReturnValueOnce(old).mockResolvedValue(data(123));
  try{
    await act(async()=>root.render(<UsageCenter active="A" agents={[]} onRefresh={async()=>{}}
      roomContext={<RoomContextUsage run={{usage_json:'{"context_tokens":930,"context_window":1000}'} as Run} label="Codex" reset={false}/>}/>));
    expect(host.querySelector("[data-room-context]")?.textContent).toContain("93%");
    expect(host.querySelector("[data-room-context]")?.textContent).not.toContain("估算");
    const scope=host.querySelector("select")!;
    await act(async()=>{scope.value="main";scope.dispatchEvent(new Event("change",{bubbles:true}));});
    expect(history).toHaveBeenLastCalledWith(7,"A",true);
    expect(host.querySelector("[data-room-context]")).toBeNull();
    await act(async()=>finish(data(998877)));
    expect(host.textContent).not.toContain("998,877");
    expect(host.querySelector(".ut-metrics strong")?.textContent).toBe("123");
    const days=host.querySelectorAll("button[title]");
    const latest=host.querySelector<HTMLButtonElement>(".ut-chart button[aria-pressed=true]")!;
    await act(async()=>{latest.focus();latest.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));});
    expect(host.querySelector(".ut-chart button")?.getAttribute("aria-pressed")).toBe("true");
    expect(days.length).toBeGreaterThan(1);
  }finally{
    await act(async()=>root.unmount());host.remove();
  }
});

it("keeps the footer quiet until compaction actually runs and labels estimates in details",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div");
  const root=createRoot(host);
  const open=vi.fn();
  try{
    const render=(active:boolean)=>act(async()=>root.render(<WorkUsageBar rows={null} compacting={active} onOpen={open}/>));
    await render(false);
    expect(host.textContent).not.toMatch(/上下文|压缩|交接|%/);
    host.querySelector("button")!.click();
    expect(open).toHaveBeenCalledOnce();
    await render(true);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("正在整理上下文");
    await render(false);
    expect(host.querySelector('[role="status"]')).toBeNull();
    const run={usage_json:'{"input_tokens":390000}',agent_id:"codex"} as Run;
    await act(async()=>root.render(<RoomContextUsage run={run} label="Codex" reset={false}/>));
    expect(host.textContent).toContain("估算");
    await act(async()=>root.render(<RoomContextUsage run={run} label="Codex" reset/>));
    expect(host.textContent).not.toContain("%");
  }finally{await act(async()=>root.unmount());}
});

it("only offers a handoff on a context failure, never on an ordinary percentage",()=>{
  expect(friendlyRunErrorHint("context_length_exceeded","zh-CN")).toContain("/compact");
  expect(friendlyRunErrorHint("Prompt is too long","en")).toContain("/compact");
  expect(friendlyRunErrorHint("context usage: 99%","zh-CN")).toBeNull();
});
