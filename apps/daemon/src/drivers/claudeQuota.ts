import type { ApiResponse } from "@myai/shared/contracts";

type Summary=ApiResponse<"agentQuotas">["agents"][number];
const names={five_hour:"5 小时",seven_day:"周额度",seven_day_opus:"Opus 周额度",seven_day_sonnet:"Sonnet 周额度"};
type Name=keyof typeof names;
export type ClaudeWindow={window:Name;reset:string|null;remaining?:number;limited:boolean};
const record=(x:unknown)=>typeof x==="object" && x!==null ? x as Record<string,unknown> : {};
export function resetISO(value:unknown) {
  if(typeof value!=="number" || !Number.isSafeInteger(value) || value<=0 || value>253402300799)return;
  return new Date(value*1000).toISOString();
}

// Accept only known windows and metrics from a structured CLI event. Many
// allowed events supply just a reset time. Never infer a percentage from status.
export function claudeWindows(source:unknown) {
  const rate=record(source),nested=record(rate.unifiedWindows??rate.unified_windows);
  const windows:ClaudeWindow[]=[];
  for(const window of Object.keys(names) as Name[]){
    const fallback=(rate.rateLimitType??rate.rate_limit_type)===window?rate:{};
    const detail=record(nested[window]);
    const status=detail.status??fallback.status;
    if(status!==undefined && status!=="allowed" && status!=="allowed_warning" && status!=="rejected")continue;
    const reset=resetISO(detail.resetsAt??detail.resets_at??fallback.resetsAt??fallback.resets_at)??null;
    const raw=detail.utilization??fallback.utilization;
    const used=detail.used_percentage??fallback.used_percentage;
    const remaining=typeof raw==="number" && raw>=0 && raw<=1 ? Math.round((1-raw)*1000)/10 :
      typeof used==="number" && used>=0 && used<=100 ? Math.round((100-used)*10)/10 : undefined;
    if(status===undefined && remaining===undefined)continue;
    if(!reset && remaining===undefined)continue;
    windows.push({window,reset,remaining,limited:status==="rejected"});
  }
  return windows;
}

// Ephemeral by design. Observations never survive a daemon restart, login
// change, expiration, or window reset and never enter prompts or event logs.
export class ClaudeQuotaTracker {
  private rows=new Map<string,Map<Name,ClaudeWindow & {at:number}>>();
  clear(agent:string) {this.rows.delete(agent);}
  record(agent:string,updates:ClaudeWindow[],at=Date.now()) {
    const rows=this.rows.get(agent)??new Map();
    for(const item of updates) {
      const previous=rows.get(item.window);
      // A reset-only frame cannot refresh or erase a previous numeric reading
      // for the same window. Account changes and rejections always take priority.
      if(!item.limited && item.remaining===undefined && item.reset && previous?.reset===item.reset &&
        previous.remaining!==undefined && !previous.limited && at>=previous.at && at-previous.at<15*60_000)continue;
      rows.set(item.window,{...item,at});
    }
    this.rows.set(agent,rows);
  }
  merge(base:Summary,now=Date.now()):Summary {
    const rows=this.rows.get(base.agent_id);
    if(!rows)return base;
    for(const [key,row] of rows) {
      if(now-row.at>=15*60_000 || now<row.at || (row.reset && Date.parse(row.reset)<=now))rows.delete(key);
    }
    if(!rows.size){this.clear(base.agent_id);return base;}
    const live=(Object.keys(names) as Name[]).flatMap(name=>rows.has(name)?[rows.get(name)!]:[]);
    return {...base,checked_at:Math.min(...live.map(r=>r.at)),
      quota_note:"来自 Claude 运行回执。未提供的比例请在原生终端运行 /usage 查看。",
      quotas:live.map(row=>({label:"Claude · "+names[row.window]+(row.remaining===undefined?"":"剩余"),
        value:row.remaining===undefined?(row.limited?"已限额":"未报告比例"):row.remaining+"%",reset_at:row.reset}))};
  }
}
