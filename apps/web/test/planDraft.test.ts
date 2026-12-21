import { it, expect } from "vitest";
import { draftPrompt,readDraft } from "../src/lib/planDraft.ts";

const first={id:"a",title:"Inspect",criteria:"Tests pass",depends_on:[]};
const plan={kind:"define",goal:"Ship",steps:[first,{...first,id:"b",depends_on:["a"]}]};
it("validates and remaps draft IDs and their dependencies",()=>{
  const draft=readDraft("\x60\x60\x60json\n"+JSON.stringify(plan)+"\n\x60\x60\x60")!;
  expect(draft.steps[0]!.id).not.toBe("a");
  expect(draft.steps[1]!.depends_on).toEqual([draft.steps[0]!.id]);
});
it("rejects unsupported actions, invalid dependencies, extra fields and oversized drafts",()=>{
  for(const item of [{kind:"archive"},{...plan,steps:[...plan.steps].reverse()},{...plan,steps:[first,first]},
    {...plan,steps:[{...first,verdict:"accepted"}]},{...plan,steps:Array.from({length:25},(_,i)=>({...first,id:String(i)}))}])
    expect(readDraft(JSON.stringify(item))).toBeUndefined();
  expect(readDraft("invalid")).toBeUndefined();
});

it("distinguishes the remaining roadmap from the recent topic and accepts more than eight steps",()=>{
  expect(draftPrompt(false,"project","只整理改进项")).toMatch(/整个项目[\s\S]*只整理改进项/);
  expect(draftPrompt(false,"recent")).toContain("只整理近期讨论");
  const big={...plan,steps:Array.from({length:24},(_,i)=>({...first,id:String(i)}))};
  expect(readDraft(JSON.stringify(big))?.steps).toHaveLength(24);
});
