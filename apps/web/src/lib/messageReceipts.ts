import type { Message, Run } from "@myai/shared/contracts";
import { live } from "./activityGraph.ts";

export const receiptLabels={
  merged:["已合并回复","Answered together"],
  included:["已纳入输入","In prompt"],
  queued:["排队中","Queued"],
  preparing:["准备中","Preparing"],
  earlier:["仍在上一轮","On previous turn"],
  excluded:["未纳入输入","Outside prompt"],
  unknown:["未确认","Unconfirmed"],
} as const;
type State=keyof typeof receiptLabels;

// Only the recorded input manifest proves inclusion. A dispatch, root, or
// prompt upper bound alone never establishes that a message was supplied.
export function messageReceipts(messages:readonly Message[],runs:readonly Run[]) {
  const result=new Map<number,Map<string,State>>();
  const human=new Map(messages.filter(m=>m.sender_kind==="human").map(m=>[m.id,m]));
  const latest=[...human.values()].at(-1);
  const ordered=runs.filter(r=>!r.blind_group_id && !r.input_msg_range?.startsWith("plan:"))
    .sort((a,b)=>a.started_at-b.started_at);
  for (const run of ordered) {
    const trace=run.trace, inputs=trace?.human_inputs;
    const direct=run.trigger_msg_id;
    const root=trace?.relation==="relay" && trace.root.startsWith("msg:") ? Number(trace.root.slice(4)) : null;
    const relevant=new Set([direct,root,...(inputs ?? [])]);
    if (latest && live(run) && run.status==="running" && run.started_at<=latest.created_at &&
        direct!=null && direct<latest.id) relevant.add(latest.id);
    for (const id of relevant) {
      const m=id && human.get(id);
      if (!m || m.work_id!==run.work_id || m.room!==run.room || m.steering?.agent_id===run.agent_id) continue;
      const states=result.get(m.id) ?? new Map<string,State>();
      const included=inputs?.includes(m.id);
      const previous=id!==direct && id!==root && !included;
      if (previous && (states.has(run.agent_id) || trace?.started==null || trace.started>m.created_at)) continue;
      const state:State=run.status==="merged" ? "merged" : previous ? "earlier" : run.status==="queued" ? "queued" :
        run.status==="starting" ? "preparing" : included ? "included" : inputs ? "excluded" : "unknown";
      states.set(run.agent_id,state);
      result.set(m.id,states);
    }
  }
  return result;
}
