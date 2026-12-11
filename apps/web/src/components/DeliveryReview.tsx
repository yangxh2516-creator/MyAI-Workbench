import { reviewBaseHead } from "@myai/shared/contracts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Evidence, Review } from "@myai/shared/contracts";
import type { Dictionary } from "@myai/shared/i18n/zh-CN";
import { api, type AgentInfo } from "../lib/api.ts";
import { useT, useLang } from "../lib/i18n.tsx";
import { AgentAvatar } from "./AgentAvatar.tsx";

export function verdictLabel(r:Review,t:Dictionary) {
  return {pending:t.revPending,approved:t.revApproved,changes_requested:t.revChanges,waiting_env:t.revWaiting,
    needs_reconfirm:t.revReconfirm,retracted:t.revRetracted,superseded:t.revSuperseded}[r.verdict];
}
export function ReviewDialog({title,children,onClose}:{title:string;children:ReactNode;onClose:()=>void}) {
  const t=useT();
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{ const dialog=ref.current!; if (dialog.showModal) dialog.showModal(); else dialog.open=true;
    return ()=>{ if (dialog.close) dialog.close(); }; },[]);
  return <dialog ref={ref} aria-label={title} className="review-dialog" onCancel={e=>{e.preventDefault();onClose();}}>
    <header><h2>{title}</h2><button type="button" aria-label={t.close} onClick={onClose}>×</button></header>
    <div className="p-4">{children}</div>
  </dialog>;
}
function useOperation(onSaved:(r:Review)=>void) {
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const live=useRef(true);
  useEffect(()=>{live.current=true;return ()=>{live.current=false;};},[]);
  async function run(fn:()=>Promise<Review>) {
    if (lock.current) return;
    lock.current=true;setBusy(true);setError("");
    try { const review=await fn(); if(live.current) onSaved(review); }
    catch(e){if(live.current) setError(e instanceof Error ? e.message:String(e));}
    finally { lock.current=false;if(live.current) setBusy(false); }
  }
  return {run,busy,error};
}

export function RequestReview({agents,author,work,message,onClose,onSaved}:{agents:readonly AgentInfo[];author:string;work:string;message:number;
  onClose:()=>void;onSaved:(r:Review)=>void}) {
  const t=useT();
  const candidates=agents.filter(a=>a.enabled && a.agent_id!==author);
  const [id,choose]=useState(candidates[0]?.agent_id ?? "");
  const [focus,setFocus]=useState("");
  const selected=candidates.find(a=>a.agent_id===id);
  const same=selected && agents.find(a=>a.agent_id===author)?.driver===selected.driver;
  const op=useOperation(onSaved);
  return <ReviewDialog title={t.askReview} onClose={onClose}>
    <form className="review-form" onSubmit={e=>{e.preventDefault();if(selected) void op.run(()=>api.createReview({work_id:work,source_msg_id:message,reviewer_agent_id:id,focus_notes:focus}));}}>
      <p className="font-mono text-xs">{t.reviewSource} · {author} · {t.auditNumberLabel} #{message}</p>
      <label>{t.reviewerLabel}<select value={id} onChange={e=>choose(e.target.value)}>
        {candidates.map(a=><option key={a.agent_id} value={a.agent_id}>{a.label}</option>)}</select></label>
      {!selected && <p>{t.noReviewer}</p>}{same && <p className="text-[var(--status-warn)]">{t.sameDriverReview}</p>}
      <label>{t.reviewFocus}<textarea rows={3} maxLength={4000} value={focus} onChange={e=>setFocus(e.target.value)}/></label>
      {op.error && <p role="alert">{op.error}</p>}
      <button className="review-button" type="submit" disabled={!selected || op.busy}>{op.busy?t.reviewBusy:t.askReview}</button>
    </form>
  </ReviewDialog>;
}

export function ReviewCard({review:r,head,agents,bound,onSaved,expanded=false}:{review:Review;head:string|null;agents:readonly AgentInfo[];
  bound:boolean|string;onSaved:(r:Review)=>void;expanded?:boolean}) {
  const t=useT(),lang=useLang();
  const [open,setOpen]=useState(expanded);
  const [withdraw,setWithdraw]=useState<{id?:string}|null>(null);
  const [reason,setReason]=useState("");
  const [preset,setPreset]=useState("git status --porcelain");
  const [pkg,setPkg]=useState("");
  const [confirm,setConfirm]=useState<string|null>(null);
  const op=useOperation(saved=>{setWithdraw(null);setConfirm(null);setReason("");onSaved(saved);});
  const label=agents.find(a=>a.agent_id===r.reviewer_agent_id)?.label ?? r.reviewer_agent_id;
  const valid=r.env_check_status==="verified", waiting=r.env_check_status==="waiting_env";
  const evidence:Evidence[]=JSON.parse(r.evidence_json);
  const command=preset==="pnpm" ? "pnpm --filter "+pkg.trim()+" run typecheck":preset;
  const closed=r.verdict==="retracted" || r.verdict==="superseded";
  const retract=(id?:string)=>{setWithdraw({id});setReason("");};
  return <section className="review-card" aria-label={t.reviewScope} onClick={e=>e.stopPropagation()}>
    <div className="flex flex-wrap items-center gap-2">
      <AgentAvatar id={r.reviewer_agent_id} label={label}/><strong>{label}</strong>
      <span className={valid?"review-ok":waiting?"review-error":"review-chip"} title={r.env_check_detail}>
        {valid?t.envVerified:waiting?t.revWaiting:t.envUnverified}{r.env_checked_head && " · "+r.env_checked_head.slice(0,7)}
      </span>
      <span className="review-chip">{verdictLabel(r,t)}</span>
      {r.target_ref && head && reviewBaseHead(r)!==head && <span className="review-error">{t.oldTarget}</span>}
      {r.same_vendor_warning && <span>{t.sameDriverReview}</span>}
      <button type="button" aria-expanded={open} className="ml-auto underline" onClick={()=>setOpen(!open)}>{t.reviewDetails}</button>
    </div>
    {waiting && <p className="text-[var(--status-err)]">{r.env_check_detail}</p>}
    {r.verdict_summary && <p className="whitespace-pre-wrap">{r.verdict_summary}</p>}
    {r.retract_reason && <p>{t.revRetracted} · {r.retract_reason}</p>}
    {open && <div className="mt-2 grid gap-2 border-t border-[var(--border-hairline)] pt-2">
      {r.target_ref && <code>{t.reviewTarget} · {r.target_ref}</code>}
      {r.focus_notes && <p>{t.reviewFocus} · {r.focus_notes}</p>}
      {!evidence.length && <p>{t.reviewEmptyEvidence}</p>}
      {evidence.map(e=><div key={e.id} className="review-evidence">
        <strong>{{system_exec:t.sysEvidence,ai_tool:t.aiEvidence,reported:t.reportedEvidence}[e.provenance]}</strong>
        <span className="ml-2">{e.status==="valid"?t.reviewEvidenceValid:t.revRetracted}</span>
        <p>{e.label}</p>
        {e.env && <p>{t.reviewRoot} · {e.env}</p>}{e.commit && <code>{e.commit}</code>}
        {e.command && <pre>{e.command}</pre>}
        {e.detail && e.detail!==e.label && <pre>{e.detail}</pre>}
        {e.started_at!=null && <p>{t.reviewRunTime} · {new Date(e.started_at).toLocaleString(lang)} – {e.ended_at!=null && new Date(e.ended_at).toLocaleString(lang)}</p>}
        {e.provenance==="system_exec" && <p>{t.reviewExit} · {e.exit_code ?? "—"}　{t.reviewTimeout} · {e.timed_out?t.reviewYes:t.reviewNo}</p>}
        {e.output_sha256 && <code>{t.reviewOutput} · {e.output_sha256}</code>}
        {e.status==="retracted" ? <p>{e.retract_reason} · {e.retracted_by==="human" ? t.reviewHuman : e.retracted_by} · {e.retracted_at && new Date(e.retracted_at).toLocaleString(lang)}</p> :
          <button type="button" className="underline" disabled={op.busy} onClick={()=>retract(e.id)}>{t.withdrawEvidence}</button>}
      </div>)}
      <details><summary>{t.reviewHistory}</summary><pre>{JSON.stringify(JSON.parse(r.history_json),null,2)}</pre></details>
      {!closed && <div className="flex flex-wrap gap-2">
        {(["waiting_env","needs_reconfirm"].includes(r.verdict) || (r.verdict==="pending" && evidence.some(e=>e.provenance==="reported"))) && <button className="review-button" disabled={op.busy} onClick={()=>void op.run(()=>api.retryReview(r.work_id,r.id))}>{t.reviewRetry}</button>}
        <button className="review-button" disabled={op.busy} onClick={()=>retract()}>{t.withdrawReview}</button>
      </div>}
      {withdraw && <form className="review-form" onSubmit={e=>{e.preventDefault();if(reason.trim()) void op.run(()=>api.amendReview({work_id:r.work_id,review_id:r.id,reason,
        ...(withdraw.id ? {action:"retract_evidence",evidence_id:withdraw.id}:{action:"retract"})}));}}>
        <label>{t.reviewReason}<input autoFocus required maxLength={4000} value={reason} onChange={e=>setReason(e.target.value)}/></label>
        <div><button className="review-button" disabled={op.busy || !reason.trim()}>{t.confirm}</button> <button type="button" onClick={()=>setWithdraw(null)}>{t.cancel}</button></div>
      </form>}
      {!!bound && !closed && <div className="review-form">
        <label>{t.reviewCommand}<select value={preset} onChange={e=>{setPreset(e.target.value);setConfirm(null);}}>
          <option>git status --porcelain</option><option>git diff --stat</option><option value="pnpm">pnpm typecheck</option></select></label>
        {preset==="pnpm" && <label>{t.reviewCheckPkg}<input value={pkg} placeholder="@myai/web" onChange={e=>{setPkg(e.target.value);setConfirm(null);}}/></label>}
        {confirm ? <div><p>{t.checkConfirm}</p><pre>{typeof bound==="string" && bound+"\n"}{confirm}</pre>
          <button className="review-button" disabled={op.busy} onClick={()=>void op.run(()=>api.runReviewCheck(r.work_id,r.id,confirm))}>{t.confirm}</button>
          <button type="button" className="ml-2" onClick={()=>setConfirm(null)}>{t.cancel}</button></div> :
          <button className="review-button" disabled={op.busy || (preset==="pnpm" && !/^(?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.trim()))} onClick={()=>setConfirm(command)}>{t.checkSystem}</button>}
      </div>}
      {op.busy && <span role="status">{t.reviewBusy}</span>}{op.error && <p role="alert">{op.error}</p>}
    </div>}
  </section>;
}
