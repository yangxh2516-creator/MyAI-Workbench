import type {DailyBrief} from "@myai/shared/contracts";
export type WorkBrief=DailyBrief["works"][number];

export function summarizeRows(rows:readonly WorkBrief[]){
  const people=new Map<string,{running:number;queued:number;works:string[]}>();
  const summary={running:0,queued:0,pending:0,done:0,completed:0,tokens:0,partial:false,reported:false,people};
  for(const w of rows){
    summary.pending+=w.decisions+w.board+w.suggestions+w.recovery;
    summary.done+=w.plan.accepted.length;
    summary.completed+=w.results.completed;
    summary.tokens+=(w.usage.input_tokens??0)+(w.usage.output_tokens??0);
    if(w.usage.reported_runs)summary.reported=true;
    if(w.usage.complete_runs<w.usage.runs)summary.partial=true;
    for(const p of w.active){
      const item=people.get(p.agent_id)??{running:0,queued:0,works:[]};
      item.works.push(w.work_id);
      item.running+=p.running;item.queued+=p.queued;
      summary.running+=p.running;summary.queued+=p.queued;
      people.set(p.agent_id,item);
    }
  }
  return summary;
}

export function needsAction(w:WorkBrief) {
  return !!(w.recovery||w.decisions||w.board||w.suggestions||w.plan.returned||w.plan.paused||w.plan.check||
    w.results.failed||w.results.limited||w.reviews.some(v=>["changes_requested","waiting_env","needs_reconfirm"].includes(v.verdict)));
}

export function activityRank(w:WorkBrief){
  if(w.active.length)return 4;
  if(needsAction(w))return 3;
  if(w.plan.accepted.length||w.recent.length||w.reviews.length||w.usage.runs)return 2;
  if(w.plan.ready.length)return 1;
  return 0;
}
