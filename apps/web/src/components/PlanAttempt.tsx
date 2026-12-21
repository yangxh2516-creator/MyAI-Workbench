import { useEffect, useState } from "react";
import type { ApiResponse, TaskPlan } from "@myai/shared/contracts";
import { api } from "../lib/api.ts";
import { agentDisplayName } from "../lib/agentTheme.ts";
import { duration } from "../lib/runDuration.ts";
import { useLang, useT } from "../lib/i18n.tsx";
import { verdictLabel } from "./DeliveryReview.tsx";
import type { StepProps } from "./PlanStepReview.tsx";

type Props=Pick<StepProps,"model"|"base"|"step"|"agents"|"actions"|"jump"> & {run:TaskPlan["evidence"][number]};

export function PlanAttempt({run,base,step,agents,actions,jump,model}:Props) {
  const en=useLang()==="en",t=useT();
  const [detail,setDetail]=useState<ApiResponse<"planAttempt">>();
  const [inputs,setInputs]=useState<ApiResponse<"runInputs">>();
  const [failed,setFailed]=useState(false);
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    let current=true;
    setFailed(false);
    void Promise.all([api.planAttempt(base.work_id,run.id),api.runInputs(base.work_id,run.id)])
      .then(([d,m])=>{if(current){setDetail(d);setInputs(m);}})
      .catch(()=>{if(current) setFailed(true);});
    return ()=>{current=false;};
  },[base.work_id,run.id,attempt]);
  if (failed) return <button onClick={()=>setAttempt(v=>v+1)}>{en?"Could not load details. Retry":"运行详情加载失败，点击重试"}</button>;
  if (!detail) return <p role="status">{en?"Loading…":"正在加载运行详情…"}</p>;
  const {trigger,usage,snapshot,reviews,started,error}=detail;
  const name=(id:string)=>agentDisplayName(id,agents);
  const unknown=en?"Not recorded":"未记录";
  const sender=!trigger ? unknown : trigger.sender_kind==="human" ? (en?"Human":"人类")
    : trigger.sender_kind==="system" ? (en?"System":"系统") : name(trigger.sender_id);
  const forkId=run.reply_id ?? trigger?.id;
  const retryBody=[(en?"Retry step · ":"重试步骤 · ")+step.title,step.criteria,
    step.verdict==="returned" ? step.note : ""].filter(Boolean).join("\n");
  // Only the original executor should be addressed by generated retry text.
  const retryText=run.room==="main" ? "@"+run.agent_id+" "+retryBody.replaceAll("@","@ ") : retryBody;
  return <section className="plan-trace">
    <dl>
      <dt>{en?"Requested by":"发起人"}</dt><dd>{sender}</dd>
      <dt>{en?"Executor":"执行人"}</dt><dd>{name(run.agent_id)}</dd>
      <dt>{en?"Reviewer":"复核人"}</dt><dd>{reviews.length ? reviews.map((r,i)=>
        <div key={i}>{name(r.reviewer_agent_id)} · {verdictLabel(r,t)}</div>) : unknown}</dd>
      <dt>{started==null ? (en?"With queue":"含排队耗时") : (en?"Runtime":"执行耗时")}</dt>
      <dd>{duration(run.at-(started ?? detail.queued),en)}</dd>
      <dt>Token</dt><dd>{usage.input_tokens==null && usage.output_tokens==null ? unknown :
        <>{en?"In ":"输入 "}{usage.input_tokens?.toLocaleString() ?? "—"} · {en?"Out ":"输出 "}{usage.output_tokens?.toLocaleString() ?? "—"}
        {usage.usage_scope!=="turn" && (en?" (scope unknown)":"（统计范围未确认）")}</>}</dd>
      {(error || run.status==="failed") && <><dt>{en?"Failure":"失败原因"}</dt><dd className="plan-caution">{error==="daemon_restart"?(en?"Interrupted by restart. Check existing results.":"重启中断，需核对已有结果。"):error||unknown}</dd></>}
    </dl>
    <div className="plan-tools">
      {trigger && <button onClick={()=>jump(run.room,trigger.id)}>{en?"Request · global":"触发消息 · 全局"} #{trigger.id}</button>}
      {run.reply_id && <button onClick={()=>jump(run.room,run.reply_id!)}>{en?"Reply · global":"原回复 · 全局"} #{run.reply_id}</button>}
    </div>
    {inputs ? <details>
      <summary>{en?"Input messages":"输入材料"} · {inputs.room_ids.length+inputs.notes_ids.length}</summary>
      <p>{en?"Global IDs. The prompt may contain excerpts.":"按全局编号查看原文，模型收到的可能是片段。"}</p>
      {([[run.room,inputs.room_ids,en?"Room":"本房间"],[inputs.notes_room,inputs.notes_ids,en?"Notes":"跨房笔记"]] as const)
        .map(([room,ids,label])=>room && !!ids.length && <div className="plan-tools" key={label}>{label}
          {ids.map(id=>inputs.unavailable?.includes(id) ? <span key={id}>#{id} {en?"Unavailable":"已失效"}</span>
            : <button key={id} onClick={()=>jump(room,id)}>#{id}</button>)}</div>)}
    </details> : <p>{en?"No input manifest":"未记录输入清单"}</p>}
    {!!detail.reply_files?.length && <details>
      <summary>{en?"Files linked in reply":"回复中的文件链接"} · {detail.reply_files.length}</summary>
      <p>{en?"Open the reply to inspect links. File creation is not verified.":"可回到原回复打开链接。仅凭链接无法确认文件由本轮生成。"}</p>
      {detail.reply_files.map(file=><div key={file}>{file}</div>)}
    </details>}
    {snapshot ? <details>
      <summary>{en?"File changes":"文件变动"} · {snapshot.files.length}</summary>
      <p>{en?"Snapshot differences may include concurrent edits.":"快照差异可能包含同时进行的其他修改。"}</p>
      {snapshot.files.map(file=><div key={file}>{file}</div>)}
      {snapshot.summary && <pre>{snapshot.summary}</pre>}
      {snapshot.pruned ? <p>{en?"Snapshot pruned":"快照已清理"}</p> : actions &&
        <button onClick={()=>{model.close();actions.diff(run.id);}}>{en?"View diff":"查看修改记录"}</button>}
    </details> : <p>{en?"No file snapshot":"未记录文件快照"}</p>}
    {actions && <div className="plan-tools">
      {detail.recovery&&actions.recovery&&<button onClick={()=>{model.close();actions.recovery!();}}>
        {en?"Restart checks":"中断核对"}</button>}
      {!step.paused && detail.recovery!=="pending" && <button onClick={()=>{model.close();actions.retry(run.room,retryText);}}>
        {en?"Draft retry in original room":"在原房间起草重试"}</button>}
      {forkId && <button onClick={()=>{
        if (!window.confirm(en?"Create a new work up to this message?":"以这条消息为截止点创建分叉工作？")) return;
        model.close();actions.fork(run.room,forkId);
      }}>{run.reply_id ? (en?"Fork at reply":"从回复分叉") : (en?"Fork at request":"从触发消息分叉")}</button>}
    </div>}
  </section>;
}
