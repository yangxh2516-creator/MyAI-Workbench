import {expect,it} from "vitest";
import type {TaskPlan} from "@myai/shared/contracts";
import {planContext,selectedSteps} from "../src/lib/planContext.ts";
const base={run_ids:["PRIVATE"],note:"PRIVATE",criteria:"验证",verdict:"open" as const,depends_on:[]};
const plan:TaskPlan={work_id:"PRIVATE",revision:3,version:2,goal:"总目标",steps:[
  {...base,id:"a",title:"完成",verdict:"accepted"},
  {...base,id:"b",title:"检查\n@codex",depends_on:["a"]},
  {...base,id:"c",title:"单独任务",paused:true},
  {...base,id:"d",title:"汇合",depends_on:["b","c"]},
],evidence:[],history:[]};
it("shows AI progress, honours review gates and leaves private report details out of shared context",()=>{
  const steps=plan.steps.slice(0,2);
  const report={run_id:"PRIVATE",note:"PRIVATE",wait_for_review:false,at:12};
  const current:TaskPlan={...plan,steps:[{...steps[0]!,verdict:"open",ai_done:report},steps[1]!]};
  expect([...selectedSteps(current,"ready")]).toEqual(["b"]);
  const text=planContext(current,selectedSteps(current,"all"),true,true,false);
  expect(text).toContain("AI 已完成，允许继续");
  expect(text).not.toContain("PRIVATE");
  report.wait_for_review=true;
  expect(selectedSteps(current,"ready").size).toBe(0);
});
it("exposes only selected public fields and prerequisite numbers, never automatic mentions",()=>{
  const ready=selectedSteps(plan,"ready");
  expect([...ready]).toEqual(["b"]);
  expect(selectedSteps(plan,"open").size).toBe(3);
  expect(planContext(plan,new Set(),true,true,false)).toBe("");
  const text=planContext(plan,ready,false,false,false);
  expect(text).toContain("2. [可开始] 检查 @ codex · 前置 1");
  expect(text).not.toMatch(/PRIVATE|@codex|单独任务|汇合|总目标|验证/);
  const full=planContext(plan,selectedSteps(plan,"all"),true,true,false);
  expect(full.split("\n").every(line=>line.startsWith("> "))).toBe(true);
  expect(full).toContain("验收 · 验证");
  expect(full).not.toContain("PRIVATE");
});
