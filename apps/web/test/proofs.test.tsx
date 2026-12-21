import {expect,it} from "vitest";
import {renderToStaticMarkup} from "react-dom/server";
import {extractProofs,proofGroups,type ProofReport} from "@myai/shared/contracts";
import {BlindProofs} from "../src/components/Proofs.tsx";

const proof=(author:string,method:string,kind="支持",suffix="")=>extractProofs(
  "依据｜"+kind+"｜版本检查｜https://example.com/paper"+suffix+"｜"+method+"｜"+author+"的结果｜仅本机｜复测",author,12)[0]!;
it("keeps each opinion while collapsing reposts, not independent runs or unknown sources",()=>{
  const original=proof("A","查原文");
  const repost=proof("B","转述","支持","?utm_source=x#1");
  const retest=proof("C","独立复测");
  const unknown=extractProofs("没找到出处","D",13)[0]!;
  const groups=proofGroups([original,repost,retest,unknown,unknown]);
  expect(groups.map(g=>g.length)).toEqual([2,1,1,1]);
  expect(proofGroups([original,{...repost,override:"独立资料"}])).toHaveLength(2);
});
it("prioritizes a single failure over agreement, then recalculates on withdrawal",()=>{
  const report:ProofReport={round:1,root:"g",anchor:1,rows:[proof("A","转述"),proof("B","查原文"),proof("C","独立复测","反例")],reason:"首轮"};
  const group={report,id:"g",published:true,members:[]};
  const html=()=>renderToStaticMarkup(<BlindProofs group={group} groups={[group]}/>);
  expect(html()).toContain("存在反例");
  expect(html().indexOf("C的结果")).toBeLessThan(html().indexOf("A的结果"));
  report.rows[2]!.withdrawn=true;
  expect(html()).not.toContain("存在反例");
  expect(html()).toContain("已撤回");
});
