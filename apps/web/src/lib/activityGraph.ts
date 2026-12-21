import {live} from "@myai/shared/phone";
import type { ApiResponse, Message, Review, Run, RunSnapshot, RunTrace, TaskPlan, Work } from "@myai/shared/contracts";

type BlindGroup = ApiResponse<"listBlindGroups">[number];
export type ActivityNode =
  | { id: string; kind: "run"; ts: number; run: Run }
  | { id: string; kind: "blind_group"; ts: number; groupId: string; runs: Run[]; summary?: BlindGroup }
  | { id: string; kind: "merge"; ts: number; message: Message }
  | { id: string; kind: "child_fork"; ts: number; childWork: Work }
  | { id: string; kind: "snapshot"; ts: number; snapshot: RunSnapshot }
  | { id:string; kind:"plan_decision"; ts:number; source:string; version:number; title:string; accepted:boolean; note:string }
  | { id: string; kind: "review"; ts: number; review: Review };

type Extra = Exclude<ActivityNode, {kind:"run" | "blind_group"}>;
export type ActivityGroup = {
  id: string;
  ts: number;
  runs: Run[];
  extras: Extra[];
  blind?: Extract<ActivityNode,{kind:"blind_group"}>;
  active: boolean;
  pending: boolean;
  olderPermissions?:Set<string>;
  recentFailure?:boolean;
  linked: boolean;
};
export {live};

// A supplement can be acknowledged long before a new run-status event.
// Decisions can close a task without starting another run at all.
export function applyActivityMessage(runs: Run[], msg: Message): Run[] {
  const id = msg.steering?.run_id ?? msg.run_id;
  if (!id) return runs;
  const index = runs.findIndex(r=>r.work_id===msg.work_id && r.room===msg.room && r.id===id);
  const run = runs[index];
  if (!run?.trace) return runs;
  const trace = {...run.trace};
  if (msg.steering) {
    const old = trace.supplements.find(s=>s.id===msg.id);
    if (old && (old.status===msg.steering.status || old.status!=="pending")) return runs;
    trace.supplements = [...trace.supplements.filter(s=>s.id!==msg.id),
      {id:msg.id, at:msg.created_at, status:msg.steering.status}].sort((a,b)=>a.id-b.id);
  } else if (msg.sender_kind==="agent" && msg.choices_json && msg.choices_json!=="[]" &&
             trace.decision!=="chosen" && (!trace.reply_id || trace.reply_id===msg.id)) {
    trace.reply_id=msg.id;
    trace.decision=msg.chosen_choice_id ? "chosen" : msg.reminder_hidden ? null : "pending";
  } else return runs;
  const next = runs.slice();
  next[index] = {...run, trace};
  return next;
}

// A delayed HTTP page cannot undo a confirmed receipt or reopen a decision.
export function reconcileActivity(run: Run, previous?: Run, stale=false): Run {
  const old = previous?.trace;
  if (!old || previous?.work_id!==run.work_id || previous.id!==run.id) return run;
  if (!run.trace) return {...run, trace:old};
  const trace = {...run.trace};
  if (old.decision==="chosen" || !trace.reply_id && !trace.decision ||
      stale && old.reply_id && old.reply_id===trace.reply_id && trace.decision!=="chosen") trace.decision=old.decision;
  if (trace.human_inputs==null && old.human_inputs && (!run.prompt_sha256 || run.prompt_sha256===previous.prompt_sha256)) {
    trace.human_inputs=old.human_inputs;
  }
  trace.reply_id ??= old.reply_id;
  trace.started ??= old.started;
  if (old.supplements.length) {
    const notes = new Map(trace.supplements.map(s=>[s.id,s]));
    for (const note of old.supplements) {
      const newer=notes.get(note.id);
      if (!newer || newer.status==="pending") notes.set(note.id,note);
    }
    trace.supplements=[...notes.values()].sort((a,b)=>a.id-b.id);
  }
  return {...run, trace};
}

function sourceId(n: Extra) {
  if (n.kind === "plan_decision") return n.source;
  if (n.kind === "snapshot") return n.snapshot.run_id;
  if (n.kind === "review") return n.review.review_run_id ?? n.review.source_run_id;
  return null;
}

function sourceReply(n: Extra) {
  if (n.kind === "merge") return n.message.quoted_msg_id;
  if (n.kind === "child_fork") return n.childWork.fork_source_msg_id;
  return n.kind === "review" ? n.review.source_msg_id : null;
}

// Only durable identities establish ownership. A partial page can omit an
// ancestor or a delivery. Keep an orphan visible until its own run is loaded.
export function groupActivity(nodes: readonly ActivityNode[], plan?:TaskPlan, includeDecisions=true) {
  const groups = new Map<string, ActivityGroup>();
  const byRun = new Map<string, ActivityGroup>();
  const byReply = new Map<number, ActivityGroup>();
  function ensure(id:string, ts:number) {
    let group = groups.get(id);
    if (!group) {
      group = {id,ts,runs:[],extras:[],active:false,pending:false,linked:false};
      groups.set(id,group);
    }
    group.ts = Math.max(group.ts, ts);
    return group;
  }
  const newestByMember=new Map<string,number>();
  const key=(r:Run)=>JSON.stringify([r.work_id,r.room,r.agent_id]);
  let latest=0;
  for (const n of nodes) {
    if(n.kind!=="run") continue;
    const r=n.run;
    if (r.input_msg_range?.startsWith("plan:")) continue;
    latest=Math.max(latest,r.ended_at ?? r.started_at);
    if (r.status==="completed") newestByMember.set(key(r),Math.max(newestByMember.get(key(r))??0,r.started_at));
  }
  const dayStart=new Date(latest).setHours(0,0,0,0);
  for (const n of nodes) {
    if (n.kind !== "run" && n.kind !== "blind_group") continue;
    const group = ensure(n.kind === "run" ? n.run.trace?.root ?? n.id : n.id, n.ts);
    if (n.kind === "blind_group") group.blind = n;
    for (const r of n.kind === "run" ? [n.run] : n.runs) {
      group.runs.push(r);
      byRun.set(r.id,group);
      if (r.trace?.reply_id) byReply.set(r.trace.reply_id,group);
      group.active ||= live(r);
      if (r.trace?.decision==="pending" && (!r.blind_group_id || group.blind?.summary?.published)) {
        const ended=r.ended_at ?? r.started_at;
        if (r.trace.permission_request && ended<dayStart && (newestByMember.get(key(r))??0)>ended)
          (group.olderPermissions ??= new Set()).add(r.id);
        else group.pending=true;
      }
      group.linked ||= !!r.trace?.parent;
      group.ts = Math.max(group.ts,r.ended_at ?? r.started_at);
    }
    if (group.blind) group.pending ||= !!group.blind.summary && !group.blind.summary.published && !group.active;
  }
  for (const n of nodes) {
    if (n.kind === "run" || n.kind === "blind_group") continue;
    const source = sourceId(n);
    const reply = sourceReply(n);
    const group = (source && byRun.get(source)) || (reply && byReply.get(reply))
      || (n.kind === "review" && n.review.source_run_id && byRun.get(n.review.source_run_id)) || ensure(n.id,n.ts);
    group.extras.push(n);
    group.ts = Math.max(group.ts,n.ts);
    group.linked ||= n.kind === "merge" || n.kind === "review" || n.kind === "child_fork";
    group.pending ||= n.kind === "review" && ["changes_requested","needs_reconfirm","waiting_env"].includes(n.review.verdict);
  }
  if (plan) {
    // Only the latest attempt on a currently actionable step needs attention.
    const evidence = new Map(plan.evidence.map(e=>[e.id,e]));
    for (const step of plan.steps) {
      const latest = step.run_ids.at(-1);
      const group = latest && byRun.get(latest);
      if (!latest || !group || step.paused || step.verdict==="accepted") continue;
      const ready = step.depends_on.every(id=>plan.steps.some(s=>s.id===id && s.verdict==="accepted"));
      if (step.verdict==="returned" || (ready && evidence.has(latest))) group.pending=true;
    }
    if (includeDecisions) {
      // Resolve against the definition and evidence at decision time. Later
      // links, edits and archives must never move a past return to a retry.
      let steps = new Map<string,{title:string; ids:string[]}>();
      for (const {revision,version,at,action} of plan.history) {
        if (action.kind==="define") {
          steps = new Map(action.steps.map(s=>[s.id,{title:s.title,ids:steps.get(s.id)?.ids ?? []}]));
        } else if (action.kind==="archive") steps.clear();
        else {
          const state = steps.get(action.step_id);
          if (!state) continue;
          if (action.kind==="link") state.ids.push(action.run_id);
          else if (action.kind==="unlink") state.ids=state.ids.filter(id=>id!==action.run_id);
          else if (action.kind==="accept" || action.kind==="return") {
            const source=state.ids.at(-1);
            const group=source && byRun.get(source);
            if (!source || !group) continue;
            group.extras.push({id:"plan:"+revision,kind:"plan_decision",ts:at,source,version,title:state.title,
              accepted:action.kind==="accept",note:action.note});
            group.ts=Math.max(group.ts,at);
          }
        }
      }
    }
  }
  for (const group of groups.values()) {
    group.runs.sort((a,b) => a.started_at - b.started_at);
    group.linked ||= group.runs.length > 1;
    const retried=new Set(group.runs.filter(r=>r.status==="completed" && r.trace?.relation==="retry").map(r=>r.trace!.parent));
    group.recentFailure=group.runs.some(r=>(r.status==="failed" || r.status==="usage_limit") &&
      (r.ended_at ?? r.started_at)>=dayStart && !retried.has(r.id));
  }
  return [...groups.values()].sort((a,b) => b.ts-a.ts);
}

export const hasFailure = (group:ActivityGroup) =>
  group.runs.some(r=>r.status==="failed" || r.status==="usage_limit");

export function needsAttention(group:ActivityGroup) {
  return group.pending || (group.recentFailure ?? hasFailure(group)) || group.runs.some(r=>
    (!r.blind_group_id || group.blind?.summary?.published) &&
    r.trace?.supplements.some(s=>s.status!=="accepted"));
}

// Keep the last exchange for context, even in a single-member work.
// Routine individual turns and standalone diffs remain searchable under All.
export const latestReplyGroup = (groups:ActivityGroup[]) =>
  groups.find(g=>g.runs.some(r=>r.status==="completed" && r.trace?.reply_id));

export function highlights(groups:ActivityGroup[]) {
  const lastReply=latestReplyGroup(groups);
  const dayStart=new Date(groups[0]?.ts??0).setHours(0,0,0,0);
  return groups.filter((g,i)=>i===0 || g===lastReply || g.active || needsAttention(g) ||
    (i<6 && g.ts>=dayStart && (g.blind || g.linked || g.extras.some(e=>e.kind!=="snapshot"))));
}

// Apply the display budget after grouping and filtering. A page boundary
// must not separate a reply from a loaded handoff, snapshot or review.
export function pageActivity(groups: ActivityGroup[], limit: number) {
  let shown = 0, total = 0;
  const visible: ActivityGroup[] = [];
  for (const group of groups) {
    const count = group.runs.length + group.extras.length - (group.blind ? group.blind.runs.length - 1 : 0);
    if (total < limit || group.active) {
      visible.push(group);
      shown += count;
    }
    total += count;
  }
  visible.sort((a,b) => Number(b.active)-Number(a.active));
  return {visible, shown, total};
}

export type ActivityRow = {
  id:string;
  at:number;
  lane:number;
  from?:string;
  inputs?:Run[];
  run?:Run;
  extra?:Extra;
  combined?:boolean;
  phase:"request" | "start" | "result" | "decision" | "supplement" | "extra";
  note?:RunTrace["supplements"][number];
};

export function graphRows(group: ActivityGroup, mode: "timeline" | "tree") {
  const timeline = mode === "timeline";
  const rows: ActivityRow[] = [];
  const {runs} = group;
  const byId = new Map(runs.map(r=>[r.id,r]));
  const byReply = new Map(runs.filter(r => r.trace?.reply_id).map(r=>[r.trace!.reply_id,r]));
  const roots = runs.filter(r=>!r.trace?.parent);
  const shared = group.blind || roots.some(r=>r.trace?.relation === "request");
  if (shared && roots.length) rows.push({id:"origin",phase:"request",at:roots[0]!.started_at,lane:0});
  const children = new Map<string,string[]>();
  for (const r of runs) {
    const key = r.trace?.parent ?? "origin";
    const list = children.get(key) ?? [];
    list.push(r.id);
    children.set(key,list);
  }
  const lanes = new Map<string,number>();
  const hasResult = (r:Run) => timeline && r.ended_at != null && r.trace?.started != null;
  const end = (r:Run) => hasResult(r) ? "result:"+r.id : "run:"+r.id;
  for (const r of runs) {
    const parent = r.trace?.parent ? byId.get(r.trace.parent) : undefined;
    const siblings = children.get(r.trace?.parent ?? "origin")!;
    const branch = siblings.indexOf(r.id);
    const lane = Math.min(3, parent ? (lanes.get(parent.id) ?? 0) + (siblings.length > 1 ? 1+branch : 1)
      : shared && siblings.length > 1 ? branch+1 : 0);
    lanes.set(r.id,lane);
    const id = "run:"+r.id;
    const from = parent ? end(parent) : shared && !r.trace?.parent ? "origin" : undefined;
    // A prompt can contain prior replies from many rounds. Only draw a
    // convergence for direct siblings of the dispatcher that are on this page.
    const inputs = parent ? (r.trace?.related ?? []).map(id=>byId.get(id))
      .filter((other): other is Run => !!other && other.id!==parent.id && other.id!==r.id &&
        other.trace?.parent === parent.trace?.parent && !!other.trace?.reply_id &&
        other.ended_at != null && other.ended_at <= (r.trace?.started ?? r.started_at)) : [];
    rows.push({id,at:r.trace?.started ?? r.started_at,phase:"start",lane,run:r,from,inputs});
    let last = id;
    if (timeline) {
      for (const note of r.trace?.supplements ?? []) {
        const sid = "note:"+note.id;
        rows.push({id:sid,at:note.at,phase:"supplement",lane,run:r,from:last,note});
        last = sid;
      }
      if (hasResult(r)) rows.push({id:end(r),at:r.ended_at!,phase:"result",lane,run:r,from:last});
    }
    if (r.trace?.decision && (!r.blind_group_id || group.blind?.summary?.published)) {
      rows.push({id:"decision:"+r.id,at:r.ended_at ?? r.started_at,phase:"decision",lane,run:r,from:end(r)});
    }
  }
  for (const extra of group.extras) {
    const parent = byId.get(sourceId(extra) ?? "") ?? byReply.get(sourceReply(extra) ?? null) ??
      (extra.kind === "review" ? byId.get(extra.review.source_run_id ?? "") : undefined);
    const at = Math.max(extra.ts, parent?.ended_at ?? parent?.trace?.started ?? 0);
    rows.push({id:extra.id,at,phase:"extra",lane:parent ? lanes.get(parent.id) ?? 0 : 0,
      from:parent ? end(parent) : undefined,extra});
  }
  if (timeline) return rows.sort((a,b)=>a.at-b.at);
  // Depth-first ordering keeps evidence next to the step that produced it.
  const next = new Map<string,ActivityRow[]>();
  for (const row of rows) {
    const key = row.from ?? "";
    const list = next.get(key) ?? [];
    list.push(row);
    next.set(key,list);
  }
  const ordered: ActivityRow[] = [];
  const stack = [...(next.get("") ?? [])].reverse();
  while (stack.length) {
    const row = stack.pop()!;
    ordered.push(row);
    stack.push(...[...(next.get(row.id) ?? [])].reverse());
  }
  return ordered;
}

// Combine only direct start → reply pairs. Supplement receipts and their
// edges stay intact. Children still point to the original result ID.
export function conciseRows(rows:ActivityRow[]) {
  const starts=new Map(rows.filter(r=>r.phase==="start").map(r=>[r.id,r]));
  const paired=new Set(rows.filter(r=>r.phase==="result" && r.from && starts.has(r.from)).map(r=>r.from!));
  return rows.filter(r=>!paired.has(r.id)).map(r=>{
    const start=r.phase==="result" && r.from && starts.get(r.from);
    return start ? {...r,from:start.from,inputs:start.inputs,combined:true} : r;
  });
}

// Only use replies already visible in the current room. Never hydrate hidden
// messages, quoted blocks, tool payloads or unpublished blind answers here.
export { visibleExcerpt } from "@myai/shared/phone";
