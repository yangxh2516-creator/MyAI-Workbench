import {it,expect} from "vitest";
import {activityRank,needsAction,summarizeRows,type WorkBrief} from "../src/lib/dailyBrief.ts";

function row(id:string):WorkBrief{
  return {work_id:id,title:id,active:[],decisions:0,board:0,suggestions:0,recovery:0,
    usage:{runs:0,reported_runs:0,complete_runs:0,cost_runs:0},
    plan:{revision:1,total:0,done:0,accepted:[],ready:[],waiting:0,paused:0,check:0,returned:0},
    results:{completed:0,failed:0,limited:0,stopped:0,changes:0,interrupted:0},reviews:[],recent:[]};
}
it("separates work occupancy and day's results without counting cached input twice",()=>{
  const a=row("A"),b=row("B");
  a.usage={...a.usage,runs:2,reported_runs:1,complete_runs:1,input_tokens:200,output_tokens:70,cached_input_tokens:40};
  b.usage={...b.usage,runs:1,reported_runs:1,complete_runs:1,input_tokens:4,output_tokens:6};
  a.active=[{agent_id:"codex",running:1,queued:1}];b.active=[{agent_id:"codex",running:0,queued:2}];
  b.decisions=2;a.suggestions=1;a.board=1;b.results.completed=3;a.plan.accepted=[{id:"step",number:1,title:"work"}];
  const total=summarizeRows([a,b]);
  expect(total).toMatchObject({tokens:280,reported:true,partial:true,done:1,completed:3,pending:4,running:1,queued:3});
  expect(total.people.get("codex")).toEqual({works:["A","B"],running:1,queued:3});
  expect(summarizeRows([row("C")]).reported).toBe(false);
});
it("brings active work and unresolved blockers to the top",()=>{
  const w=row("W");expect(activityRank(w)).toBe(0);
  w.plan.ready.push({id:"step",number:1,title:"work"});expect(activityRank(w)).toBe(1);
  w.reviews.push({verdict:"approved",total:1});expect(activityRank(w)).toBe(2);
  expect(needsAction(w)).toBe(false);
  w.plan.check=1;expect(activityRank(w)).toBe(3);
  w.active.push({agent_id:"codex",running:1,queued:0});expect(activityRank(w)).toBe(4);
});
