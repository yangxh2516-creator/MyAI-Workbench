import {numberRoom} from "./roomNumbers.ts";
import {dailySteps,localDay} from "./daily.ts";
import type { ApiResponse, Message,Run,TaskPlan,Work,UsageHistory } from "./contracts.ts";
import {planAllowsNext} from "./planStatus.ts";

type AgentQuotaSummary=ApiResponse<"agentQuotas">["agents"][number];
type Label={agent_id:string;label:string};
const agentDisplayName=(id:string,agents:readonly Label[])=>agents.find(a=>a.agent_id===id)?.label??id;
export type PhoneRun=Pick<Run,"id"|"work_id"|"room"|"agent_id"|"blind_group_id"|"input_msg_range"|"status"|"started_at"|"ended_at"> & {
  error_text?:string|null;
  trace?:Pick<NonNullable<Run["trace"]>,"decision"|"reply_id"|"permission_request">;
};
export type PhoneReply=Pick<Message,"id"|"work_id"|"room"|"sender_kind"|"sender_id"|"quoted_msg_id"|"run_id"|"content_md"|"source_restricted">;
export const live = (r:Pick<Run,"status">) => ["queued","starting","running"].includes(r.status);

export function visibleExcerpt(run:PhoneRun, msg?:PhoneReply) {
  if(!msg || msg.source_restricted || run.blind_group_id || msg.room!==run.room || msg.work_id!==run.work_id ||
    msg.id!==run.trace?.reply_id || msg.run_id!==run.id || msg.sender_kind!=="agent" ||
    msg.sender_id!==run.agent_id || msg.quoted_msg_id || run.status!=="completed") return "";
  const first=msg.content_md.slice(0,1200).split(/\r?\n/).find(line=>line.trim())?.trim() ?? "";
  if(/^(?:[>{<]|~~~|\x60\x60\x60|!\[|\[STEP|\[tool|data:)/i.test(first)) return "";
  return first.replace(/^#+\s*/,"").replace(/\*\*|__|\x60/g,"").replace(/\[([^\]]+)\]\([^)]+\)/g,"$1").slice(0,110);
}

export type PhonePatch={cursor:string;full:boolean;view:Partial<PhoneView>};
export type PhoneStep=Pick<TaskPlan["steps"][number],"id"|"title"|"criteria"|"depends_on"> & {
  state:"done"|"paused"|"waiting"|"open"|"returned"|"review";agent?:string;
  // Only the two public plan flags. Never serialize a private report or its run ID.
  ai?:"gate"|"continue";
  verdict?:{kind:"accept"|"manual_complete"|"return";at:number;revision:number};
  delivery?:{at:number;agent:string;reply:number|null;status:Run["status"];text:string;interrupted?:true}[];
};
export type PhoneUsage=Pick<UsageHistory,"days"|"agents"|"total">;
export function phoneUsage({days,agents,total}:UsageHistory,members:readonly string[]):PhoneUsage {
  return {days,total,agents:agents.filter(row=>members.includes(row.agent_id))};
}
export type PhoneCommand=
  | {control_id:string;action:"pause"|"resume"|"stop"}
  | {launch_id:string;action:"start";member:number;steps:number[];write?:boolean};
export type PhonePlanLaunch={
  launch_id:string;canWrite:boolean;
  members:{id:string;name:string;weakReadOnly?:boolean}[];
  steps:{index:number;id:string;title:string;depends_on:string[];ready:boolean}[];
};
export type PhoneAction={
  key:string;kind:"message"|"roundtable_message"|"solo_message"|"supplement"|"answer"|"approval"|"proposal"|"return"|"review";
  title:string;detail:string;options?:string[];multi?:boolean;mode?:"suggestion"|"important"|"required";
  recommended?:number;deadline?:number;reply?:number;step?:number;write?:boolean;weakReadOnly?:boolean;solo?:boolean;
};
export type PhoneSubmission={ticket:string;key:string;option?:number;targets?:number[];text?:string};
export type PhoneReceipt="queued"|"accepted"|"unknown"|"saved";
export type PhoneExecution={
  control_id:string;step:number;state:"running"|"waiting"|"paused"|"finished"|"stopped";
  hold:boolean;canPause:boolean;write:boolean;stopping:boolean;fullAccess?:boolean;
};
export type PhoneSoloRoom={
  agent:string;name:string;active:boolean;
  events:{at:number;agent:string;status:Run["status"];text:string;interrupted?:true}[];
};
export type PhoneView={
  work_id?:string;
  folder?:string;
  works?:{id:string;title:string;folder?:string;active:boolean;pending?:number}[];
  collaboration?:{ticket:string;actions:PhoneAction[];decisions:string[]};
  // Absent on read-only devices. Null explicitly clears a previous batch on a delta.
  execution?:PhoneExecution|null;
  launch?:PhonePlanLaunch|null;
  solo_rooms?:PhoneSoloRoom[];
  usage?:PhoneUsage;
  today?:{date:string;from:number;accepted:number[]};
  title:string;goal:string;steps:PhoneStep[];revision?:number;version?:number;
  scope?:{roundtable:boolean;quota:boolean;solo?:boolean;allow_weak_readonly?:boolean};
  members:{id:string;name:string;active:boolean;quota:string[];quota_at?:number;resets?:(string|null)[];limited_until?:string|null}[];
  events:{at:number;agent:string;status:Run["status"];text:string;interrupted?:true}[];
  requests:{title:string;detail:string;step?:number;at?:number;reply?:number;revision?:number}[];
  limitedActivity?:true;
};

// Share a single projection between the local preview and the HTTPS reader.
// No prompts, raw runs, solo replies, blind
// material, file paths from snapshots or provider credentials are forwarded.
export function phoneView(work:Work,plan:TaskPlan,groups:readonly {runs:PhoneRun[];olderPermissions?:Set<string>;unchecked?:Map<string,number>;limited?:boolean;numbers?:ReadonlyMap<number,number>}[],messages:ReadonlyMap<number,PhoneReply>,
  agents:readonly Label[],quotas?:ReadonlyMap<string,AgentQuotaSummary>,roundtable=true,now=Date.now()):PhoneView {
  if (work.id!==plan.work_id) throw new Error("Plan belongs to another work");
  const runs=groups.flatMap(g=>g.runs).filter(r=>r.work_id===work.id && r.room==="main" &&
    !r.blind_group_id && !r.input_msg_range?.startsWith("plan:") && work.members.includes(r.agent_id))
    .sort((a,b)=>(b.ended_at??b.started_at)-(a.ended_at??a.started_at));
  const flag=(r:PhoneRun)=>r.error_text==="daemon_restart"?{interrupted:true as const}:{};
  const publicRuns=new Map(runs.map(r=>[r.id,r]));
  // The server projects sparse excerpts, so supply room numbers from SQLite.
  // Local preview has the full active conversation or none of this room.
  const numbers=groups.find(g=>g.numbers)?.numbers??numberRoom(messages.values(),work.id,"main").numbers;
  const evidence=new Map(plan.evidence.filter(e=>e.room==="main" && publicRuns.get(e.id)?.agent_id===e.agent_id).map(e=>[e.id,e]));
  const decisions=new Map<string,PhoneStep["verdict"]>();
  for(const {action,at,revision} of plan.history){
    if(action.kind==="archive")decisions.clear();
    if(action.kind==="accept" || action.kind==="manual_complete" || action.kind==="return")
      decisions.set(action.step_id,{kind:action.kind,at,revision});
  }
  const permitted=new Set(plan.steps.filter(planAllowsNext).map(s=>s.id));
  const steps:PhoneStep[]=plan.steps.map(s=>({
    id:s.id,title:s.title,criteria:s.criteria,depends_on:s.depends_on,
    ai:s.ai_done ? (s.ai_done.wait_for_review?"gate":"continue") : undefined,
    agent:evidence.get(s.run_ids.at(-1)??"")?.agent_id,
    verdict:s.verdict==="open"?undefined:decisions.get(s.id),
    delivery:roundtable?s.run_ids.flatMap(id=>{
      const item=evidence.get(id);
      if(!item)return [];
      const message=messages.get(item.reply_id??-1);
      const text=visibleExcerpt(publicRuns.get(id)!,message);
      return [{...flag(publicRuns.get(id)!),at:item.at,agent:item.agent_id,status:item.status,reply:text?numbers.get(item.reply_id??-1)??null:null,text}];
    }).slice(-5):undefined,
    state:s.verdict==="accepted"?"done":s.paused?"paused":s.verdict==="returned"?"returned":
      s.ai_done?"review":s.depends_on.every(id=>permitted.has(id))?"open":"waiting",
  }));
  const requests:PhoneView["requests"]=[];
  // Pending suggestions may contain unapproved free text or copied material.
  // Only send the operation and its version. Review the proposed changes on the desktop.
  for(const item of plan.proposals??[]) if (roundtable && item.room==="main" && item.status==="pending" &&
      item.revision===plan.revision && work.members.includes(item.agent_id)) {
    const p=item.proposal;
    const action=p.kind==="batch_complete"?"批量标记 AI 完成 · "+p.items.length+" 步":
      p.kind==="add"?"新增步骤":(p.kind==="complete"?"标记 AI 完成 · ":"修改")+"第 "+p.step+" 步";
    requests.push({title:agentDisplayName(item.agent_id,agents)+" 建议"+action,
      detail:"请在电脑的「待处理」核对依据和修改内容。",at:item.at,reply:numbers.get(item.message_id),revision:item.revision,
      step:p.kind==="add"||p.kind==="batch_complete"?undefined:p.step-1});
  }
  const older=new Set(groups.flatMap(g=>[...(g.olderPermissions??[])]));
  for (const r of runs) if (roundtable && r.trace?.decision==="pending" && !older.has(r.id)) {
    requests.push({title:agentDisplayName(r.agent_id,agents)+(r.trace.permission_request?" 请求授权":" 等你确认"),
      at:r.ended_at??r.started_at,reply:numbers.get(r.trace.reply_id??-1),
      detail:visibleExcerpt(r,messages.get(r.trace.reply_id??-1))||"请回到电脑查看完整请求。"});
  }
  const unchecked=roundtable ? groups.reduce((n,g)=>n+work.members.reduce((m,id)=>m+(g.unchecked?.get(id)??0),0),0) : 0;
  if (unchecked) requests.push({title:"重启后待核对",detail:unchecked+" 次圆桌运行中断。请在电脑核对已有结果，系统没有自动重试。"});
  steps.forEach((s,i)=>{if(s.state==="returned")requests.push({title:s.title,detail:"已退回，等待补交或重新验收。",
    at:s.verdict?.at,revision:s.verdict?.revision,step:i});});
  steps.forEach((s,i)=>{
    if(s.state==="review") requests.push({
      title:"第 "+(i+1)+" 步待核验 · "+s.title,step:i,
      detail:s.ai==="gate"?"AI 已完成。请在电脑核验，依赖这一步的任务需等待。":"AI 已完成。后续任务可先推进，请在电脑核验。",
    });
  });
  requests.sort((a,b)=>(b.at??0)-(a.at??0));
  const {date,from,until}=localDay(now);
  return {title:work.title,goal:plan.goal,steps,requests,revision:plan.revision,version:plan.version,
    ...(roundtable && groups.some(g=>g.limited) && {limitedActivity:true as const}),
    today:{date,from,accepted:dailySteps(plan,from,until).accepted},
    members:work.members.map(id=>({id,name:agentDisplayName(id,agents),active:runs.some(r=>live(r)&&r.agent_id===id),
      quota:quotas?.get(id)?.quotas.map(q=>q.label+" · "+q.value)??[],
      quota_at:quotas?.get(id)?.checked_at,resets:quotas?.get(id)?.quotas.map(q=>q.reset_at),
      limited_until:quotas?.get(id)?.reset_at})),
    events:(roundtable ? runs.slice(0,40) : []).map(r=>({at:r.ended_at??r.started_at,agent:r.agent_id,status:r.status,
      ...flag(r),text:visibleExcerpt(r,messages.get(r.trace?.reply_id??-1))})),
  };
}
