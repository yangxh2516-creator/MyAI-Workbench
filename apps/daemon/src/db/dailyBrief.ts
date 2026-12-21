import {roomNumbers} from "./roomNumbers.ts";
import {pendingPlanUpdates} from "./pending.ts";
import type {DatabaseSync} from "node:sqlite";
import {dailySteps,localDay} from "@myai/shared/daily";
import type {DailyBrief,PlanRecord,UsageHistory} from "@myai/shared/contracts";
import {pendingRecovery} from "./recovery.ts";
import {projectPlan} from "./taskPlan.ts";

type Row=DailyBrief["works"][number];

// This is only reachable from the authenticated desktop. No message text,
// file names, account data, pending-question contents or run prompts leave SQL.
export function buildBrief(db:DatabaseSync,now:number,day:string|undefined,
  consumption:(asOf:number)=>UsageHistory):DailyBrief{
  const {date,today,from,until}=localDay(now,day);
  const rows=new Map<string,Row>();
  const totals=new Map(consumption(until-1).works.map(({work_id,title,...usage})=>[work_id,usage]));
  for(const w of db.prepare("SELECT id,title FROM works ORDER BY updated_at DESC,id").iterate()){
    const work_id=String(w.id);
    rows.set(work_id,{work_id,title:String(w.title),active:[],decisions:0,board:0,suggestions:0,recovery:0,
      usage:totals.get(work_id)??{runs:0,reported_runs:0,complete_runs:0,cost_runs:0},
      plan:{revision:0,total:0,done:0,accepted:[],ready:[],waiting:0,paused:0,check:0,returned:0},
      results:{completed:0,failed:0,limited:0,stopped:0,changes:0,interrupted:0},reviews:[],recent:[]});
  }
  for(const r of db.prepare(`SELECT work_id,agent_id,SUM(status='queued') AS queued,
      SUM(status IN ('starting','running')) AS running FROM runs
    WHERE status IN ('queued','starting','running') AND ended_at IS NULL
    GROUP BY work_id,agent_id ORDER BY work_id,agent_id`).iterate()){
    rows.get(String(r.work_id))?.active.push({agent_id:String(r.agent_id),running:Number(r.running),queued:Number(r.queued)});
  }
  for(const [kind,query] of [
    ["recovery",pendingRecovery],
    ["decisions","SELECT work_id,count(*) AS n FROM messages WHERE chosen_choice_id IS NULL AND json_array_length(choices_json)>0 AND NOT EXISTS(SELECT 1 FROM hidden_reminders h WHERE h.message_id=messages.id) GROUP BY work_id"],
    ["board","SELECT work_id,count(*) AS n FROM blackboard_items WHERE status='proposed' GROUP BY work_id"],
    ["suggestions","SELECT work_id,count(*) AS n FROM ("+pendingPlanUpdates+") GROUP BY work_id"],
  ] as const){
    for(const r of db.prepare(query).iterate()){
      const w=rows.get(String(r.work_id));
      if(w)w[kind]=Number(r.n);
    }
  }

  // Replay entries through the last event of this local day. An acceptance
  // invalidated on the same day is excluded by the resulting step verdict.
  const events=db.prepare(`SELECT revision,created_at,action_json FROM task_plan_events
    WHERE work_id=? AND created_at<? ORDER BY revision`);
  for(const w of rows.values()){
    const list=events.all(w.work_id,until);
    if(!list.length)continue;
    const plan=projectPlan(w.work_id,list.map(r=>({revision:Number(r.revision),at:Number(r.created_at),
      action:JSON.parse(String(r.action_json)) as PlanRecord})));
    const s=dailySteps(plan,from,until);
    const step=(index:number)=>({id:plan.steps[index]!.id,number:index+1,title:plan.steps[index]!.title});
    w.plan={revision:plan.revision,total:plan.steps.length,done:s.done,accepted:s.accepted.map(step),ready:s.ready.map(step),
      waiting:s.waiting.length,paused:s.paused.length,check:s.check.length,returned:s.returned.length};
  }
  for(const r of db.prepare(`SELECT work_id,verdict,count(*) AS n FROM delivery_reviews
    WHERE updated_at>=? AND updated_at<? GROUP BY work_id,verdict ORDER BY work_id,verdict`).iterate(from,until)){
    rows.get(String(r.work_id))?.reviews.push({verdict:r.verdict as Row["reviews"][number]["verdict"],total:Number(r.n)});
  }
  // Usages above are grouped by start time, deliveries by completion time.
  // Prefer an original agent reply with a verified work/room/author match.
  const delivered=db.prepare(`SELECT r.work_id,r.agent_id,r.room,r.status,r.ended_at,r.error_text IS 'daemon_restart' AS interrupted,
      coalesce((SELECT m.id FROM messages m WHERE m.run_id=r.id AND m.work_id=r.work_id AND m.room=r.room
        AND m.sender_kind='agent' AND m.sender_id=r.agent_id ORDER BY m.id DESC LIMIT 1),t.id) AS message,
      coalesce(json_array_length(s.changed_files_json),0) AS changes,v.verdict
    FROM runs r LEFT JOIN messages t ON t.id=r.trigger_msg_id AND t.work_id=r.work_id AND t.room=r.room
    LEFT JOIN run_snapshots s ON s.run_id=r.id AND s.work_id=r.work_id
    LEFT JOIN delivery_reviews v ON v.review_run_id=r.id AND v.work_id=r.work_id
    WHERE r.ended_at>=? AND r.ended_at<? AND r.status IN ('completed','failed','stopped','usage_limit')
    ORDER BY r.ended_at DESC,r.rowid DESC`);
  for(const r of delivered.iterate(from,until)){
    const w=rows.get(String(r.work_id));if(!w)continue;
    const status=r.status as "completed"|"failed"|"stopped"|"usage_limit";
    w.results[r.interrupted?"interrupted":status==="usage_limit"?"limited":status]++;
    w.results.changes+=Number(r.changes);
    if(w.recent.length<8)w.recent.push({agent_id:String(r.agent_id),room:String(r.room),status,at:Number(r.ended_at),
      message:r.message==null?null:Number(r.message),interrupted:!!r.interrupted,changes:Number(r.changes),review:r.verdict as Row["recent"][number]["review"]});
  }
  const works=[...rows.values()];
  const numbers=roomNumbers(db,works.flatMap(w=>w.recent.flatMap(r=>r.message?
    [{work_id:w.work_id,room:r.room,id:r.message}]:[])));
  for(const work of works) for(const r of work.recent) if(r.message) r.display_no=numbers.get(r.message);
  return {date,today,as_of:now,works};
}
