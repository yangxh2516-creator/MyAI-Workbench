import { it, expect } from "vitest";
import type {Message} from "@myai/shared/contracts";
import { planningNotes } from "../src/orchestrator/planningNotes.ts";

const msg=(id:number,content_md:string,sender_kind:Message["sender_kind"]="human")=>
  ({id,content_md,sender_kind} as Message);
const proposal="### 第一阶段：移动查看\n### 第二阶段：桌面通知\n### 第三阶段：项目记忆\n| v1.0 | 多项目调度 |";
const auto=msg(5,"[上下文压缩检查点] 本地交接摘录\n自动摘要只提到了升级","system");

it("selects a confirmed multi-stage plan through automatic compaction and a long support conversation",()=>{
  const history=[msg(1,"希望从手机查看状态，不自动发布"),msg(2,proposal,"agent"),msg(3,"同意全部"),auto,
    ...Array.from({length:650},(_,i)=>msg(10+i,"普通进展 "+i+"。".repeat(300),"agent")),
    msg(670,"暂不发布，先保留自用"),msg(671,"完成安装","agent")];
  const p=planningNotes(history,"project",new Set());
  expect(p.loadedIds).toEqual(expect.arrayContaining([1,2,3,670,671]));
  expect(p.text).toContain("多项目调度");
  expect(p.text).not.toContain("自动摘要只提到了升级");
  expect(p.text.length).toBeLessThanOrEqual(24000);
  expect(new Set(p.loadedIds).size).toBe(p.loadedIds.length);
  expect(planningNotes(history,"recent",new Set()).text).not.toContain("多项目调度");
});
it("respects edited handoffs, excludes hidden inputs, attachments, code and earlier machine drafts",()=>{
  const p=planningNotes([msg(1,proposal,"agent"),msg(2,"[上下文压缩检查点] 人工交接\n保留这一条","system"),
    msg(3,"不可见"),msg(4,"[已隐藏内容]"),auto,msg(6,"[MyAI Plan] old"),
    msg(7,'{"kind":"define","goal":"obsolete"}',"agent"),
    msg(8,"新要求\n\x60\x60\x60js\nprivate()\n\x60\x60\x60\n[图片附件 file]")],"project",new Set([3]));
  expect(p.loadedIds).toEqual([2,8]);
  expect(p.text).toMatch(/保留这一条/);
  expect(p.text).not.toMatch(/移动查看|不可见|已隐藏|private|图片附件|obsolete/);
});
it("keeps the roadmap table deep in a long reply within a strict character budget",()=>{
  const p=planningNotes([msg(1,"前言".repeat(8000)+"\n"+proposal,"agent"),msg(2,"同意全部")],"project",new Set(),1800);
  expect(p.text.length).toBeLessThanOrEqual(1800);
  expect(p.text).toContain("多项目调度");
  expect(p.loadedIds).toEqual([1,2]);
});

it("retains old human sign-off and corrections despite hundreds of later updates",()=>{
  const history=[msg(1,"希望长期保留项目记忆和远程查看能力"),msg(2,proposal,"agent"),msg(3,"好"),
    msg(4,"桌面通知已验收。移动查看改为只读，取消了外网直连。"),auto,
    ...Array.from({length:700},(_,i)=>msg(i+6,"已完成例行检查 "+i+"。".repeat(250),"agent")),
    msg(706,"还要支持多项目资源调度"),msg(707,"先别发版")];
  const project=planningNotes(history,"project",new Set());
  expect(project.loadedIds).toEqual(expect.arrayContaining([1,2,3,4,706,707]));
  expect(project.text).toContain("桌面通知已验收。移动查看改为只读，取消了外网直连。");
  expect(project.text).toContain("项目记忆");
  expect(project.text.length).toBeLessThanOrEqual(24000);
  expect(project.text.length).toBeLessThan(history.reduce((sum,m)=>sum+m.content_md.length,0)/5);
  expect(planningNotes(history,"project",new Set([4])).text).not.toContain("桌面通知已验收");
});
