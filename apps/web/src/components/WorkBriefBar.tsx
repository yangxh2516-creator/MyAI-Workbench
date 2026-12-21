import { reviewBaseHead } from "@myai/shared/contracts";
import { X } from "lucide-react";
import type { ApiResponse, BlackboardItem, Review, RunSnapshot } from "@myai/shared/contracts";
import type { AgentInfo } from "../lib/api.ts";
import { useT } from "../lib/i18n.tsx";
import { verdictLabel } from "./DeliveryReview.tsx";

type Decision=ApiResponse<"listReviews">["pending_decisions"][number];
interface Props {
  reviews:Review[];head:string|null;decisions:Decision[];proposals:BlackboardItem[];snapshots:RunSnapshot[];agents:AgentInfo[];
  onDiff:(id:string)=>void;onReview:(r:Review)=>void;onDecision:(d:Decision)=>void;onBoard:(id:string)=>void;
  onHideDecision?:(id:number)=>void;
}
export function WorkBriefBar({reviews,head,decisions,proposals,snapshots,agents,onDiff,onReview,onDecision,onBoard,onHideDecision}:Props) {
  const t=useT();
  const delivery=snapshots.find(s=>s.post_tree_ref && JSON.parse(s.changed_files_json).length);
  const latest=reviews.find(r=>r.verdict!=="retracted" && r.verdict!=="superseded");
  const tasks:{id:string;title:string;hint:string;open:()=>void;messageId?:number}[]=[
    ...reviews.filter(r=>r.verdict==="needs_reconfirm").map(r=>({id:r.id,title:t.revReconfirm+" · "+(r.verdict_summary || r.reviewer_agent_id),hint:t.briefReview,open:()=>onReview(r)})),
    ...decisions.map(d=>({id:"msg-"+d.id,title:d.summary || t.decision+" #"+d.id,hint:t.briefChoice,open:()=>onDecision(d),messageId:d.id})),
    ...proposals.filter(p=>p.status==="proposed").map(p=>({id:p.id,title:p.content,hint:t.briefBoard,open:()=>onBoard(p.id)})),
  ].slice(0,3);
  if (!delivery && !latest && !tasks.length) return null;
  return <section className="work-brief">
    {delivery && <div><strong>{t.briefDelivery}</strong><button type="button" disabled={delivery.pruned_at!=null} onClick={()=>onDiff(delivery.run_id)}>
      {delivery.diff_summary || JSON.parse(delivery.changed_files_json).join(", ")}{delivery.pruned_at!=null && " · "+t.snapshotPruned}</button></div>}
    {latest && <div><strong>{t.briefReviewer}</strong><button type="button" onClick={()=>onReview(latest)}>
      {agents.find(a=>a.agent_id===latest.reviewer_agent_id)?.label ?? latest.reviewer_agent_id} · {verdictLabel(latest,t)}
      {latest.target_ref && head && head!==reviewBaseHead(latest) && " · "+t.oldTarget}</button></div>}
    {tasks.length>0 && <div><strong>{t.briefDecide}</strong><ul>{tasks.map(task=><li key={task.id} data-brief-task="">
      <button type="button" onClick={task.open} title={task.title}><span>{task.title}</span><small>{task.hint}</small></button>
      {task.messageId!=null && onHideDecision && <button type="button" className="brief-dismiss" title={t.hideDecision}
        aria-label={t.hideDecision+" · "+task.title.slice(0,40)} onClick={()=>onHideDecision(task.messageId!)}>
        <X size={16} aria-hidden="true"/>
      </button>}
    </li>)}</ul></div>}
  </section>;
}
