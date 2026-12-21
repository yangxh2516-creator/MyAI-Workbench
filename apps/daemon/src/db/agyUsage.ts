import type {DatabaseSync,SQLInputValue} from "node:sqlite";
import {RunUsageSchema,type RunUsage} from "@myai/shared/contracts";

const fields=["input_tokens","cached_input_tokens","output_tokens","reasoning_tokens"] as const;

// Only differences of comparable snapshots are meaningful. Context size is a
// gauge for the last model call, and a price is not a token counter.
function difference(current:RunUsage,previous:RunUsage):RunUsage|undefined{
  const result:RunUsage={};
  for(const field of fields){
    const now=current[field],before=previous[field];
    if(now===undefined && before===undefined)continue;
    if(now===undefined || before===undefined || now<before)return;
    result[field]=now-before;
  }
  if(result.input_tokens===undefined || result.input_tokens<(result.cached_input_tokens??0) ||
     result.input_tokens<(current.context_tokens??0))return;
  return result;
}

// Call in run order. Legacy workers emitted init only on startup and
// turn_started on reuse. Never infer continuity merely from adjacent rows.
export function agyReadings(db:DatabaseSync){
  const ref=db.prepare(`SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.ref') END AS ref
    FROM run_events WHERE run_id=? AND event_kind='session_ref' ORDER BY seq DESC LIMIT 1`);
  const warm=db.prepare("SELECT 1 FROM run_events WHERE run_id=? AND event_kind='turn_started' LIMIT 1");
  const sessions=new Map<string,string>();
  const counters=new Map<string,RunUsage>();
  return (row:Record<string,SQLInputValue>,usage:RunUsage)=>{
    const channel=JSON.stringify([row.work_id,row.room,row.agent_id]);
    const isolated=row.blind_group_id!=null || String(row.input_msg_range??"").startsWith("plan:");
    const id=ref.get(row.id!)?.ref;
    let session:string|undefined;
    if(typeof id==="string" && id){
      session=JSON.stringify([channel,id]);
      if(!isolated)sessions.set(channel,session);
    }else if(!isolated && warm.get(row.id!)){
      session=sessions.get(channel);
    }else if(!isolated)sessions.delete(channel);
    if(!session || usage.input_tokens===undefined)return;
    const previous=counters.get(session);
    counters.set(session,usage);
    return previous && difference(usage,previous);
  };
}

// Only needed for resumed CLI results which did not supply complete step
// frames. Use the original event, never subtract an already normalized turn.
export function agyFallback(db:DatabaseSync,run:string,total:RunUsage){
  const read=agyReadings(db);
  const rows=db.prepare(`SELECT r.id,r.work_id,r.room,r.agent_id,r.blind_group_id,r.input_msg_range,r.usage_json,
    (SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.agyTotal') END
      FROM run_events WHERE run_id=r.id AND event_kind='usage' ORDER BY seq DESC LIMIT 1) AS raw
    FROM runs r JOIN runs target ON target.id=? AND r.work_id=target.work_id AND r.room=target.room
      AND r.agent_id=target.agent_id WHERE r.status<>'merged' AND r.started_at<=target.started_at
    ORDER BY r.started_at,r.rowid`).iterate(run);
  for(const row of rows){
    if(row.id===run)return read(row,total);
    const usage=RunUsageSchema.strip().safeParse(JSON.parse(String(row.raw??row.usage_json)));
    read(row,usage.success && !usage.data.usage_scope?usage.data:{});
  }
}
