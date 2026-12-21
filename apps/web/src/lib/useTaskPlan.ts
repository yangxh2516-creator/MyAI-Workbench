import { useEffect, useRef, useState } from "react";
import type { ApprovalSteps, PlanAction, PlanExecution, Run, TaskPlan } from "@myai/shared/contracts";
import { api } from "./api.ts";

import { keepEditor } from "./planRecovery.ts";
import type { PlanDraft } from "./planDraft.ts";

export type PlanScreen = {kind:"edit";draft?:PlanDraft} | {kind:"context"} | {kind:"execute"} | {kind:"rehearsal"} | {kind:"drafts"} | {kind:"proposals";id?:number} | {kind:"history"} | {kind:"step";id:string} | {kind:"attach";run:Run};
type Selection=Pick<PlanExecution,"room"|"agent_id"|"access_mode"|"stages"> & {expected_root:string|null};

export function useTaskPlan(work:string, epoch:number, en:boolean) {
  const [data,setData] = useState<TaskPlan>();
  const [loadFailed,setLoadFailed] = useState(false);
  const [tries,setTries] = useState(0);
  const [dialog,setDialog] = useState<{screen:PlanScreen; base:TaskPlan}>();
  const [error,setError] = useState("");
  const [saving,setSaving] = useState(false);
  const lock = useRef(false);
  const request = useRef<{key:string;id:string}|undefined>(undefined);
  const generation = useRef(0);
  // The parent is keyed by work ID. A slower refresh may never replace a
  // newer response, including a retraction with the same plan revision.
  useEffect(()=>{
    let active=true;
    const seq=++generation.current;
    void (async()=>{
      try {
        const state=await api.taskPlan(work);
        if (!active || generation.current!==seq || state.work_id!==work) return;
        setData(prev=>prev && prev.revision>state.revision ? prev : state);
        setLoadFailed(false);
      } catch {
        if (active && generation.current===seq) setLoadFailed(true);
      }
    })();
    return ()=>{active=false;};
  },[work,epoch,tries]);
  const retry=()=>setTries(n=>n+1);
  function open(screen:PlanScreen) {
    if (!data || lock.current) return;
    setError("");
    setDialog({screen,base:data});
  }
  function close() {
    if (!lock.current) setDialog(undefined);
  }
  function toggle(step:TaskPlan["steps"][number]) {
    if (!data || dialog || loadFailed || lock.current) return;
    if (step.verdict==="accepted") {
      const affected = new Set([step.id]);
      for (const s of data.steps) if (s.depends_on.some(id=>affected.has(id))) affected.add(s.id);
      const changed = data.steps.filter(s=>s.id!==step.id && affected.has(s.id) && (s.verdict!=="open" || s.ai_done));
      if (step.ai_done?.wait_for_review!==false && changed.length && !window.confirm((en ? "Reopen these dependent steps too? " : "同时重置以下后续步骤的完成和核验状态？")+changed.map(s=>s.title).join(" / "))) return;
      return save({kind:"reopen",step_id:step.id},undefined,data);
    }
    return save({kind:step.run_ids.length?"accept":"manual_complete",step_id:step.id,note:""},undefined,data);
  }
  async function save(action:PlanAction, stayOnStep?:string, base=dialog?.base) {
    if (!base || lock.current || base.revision!==data?.revision) return;
    lock.current=true;
    setSaving(true);
    setError("");
    try {
      const revision=base.revision;
      const key=JSON.stringify([revision,action]);
      if (request.current?.key!==key) request.current={key,id:crypto.randomUUID()};
      const next=await api.updateTaskPlan({work_id:work,revision,request_id:request.current.id,action});
      if (next.work_id!==work) throw Error(en?"Wrong project":"工作不匹配");
      setData(prev=>prev && prev.revision>next.revision ? prev : next);
      setLoadFailed(false);
      if (action.kind==="define" || action.kind==="archive") keepEditor(base);
      setDialog(stayOnStep ? {screen:{kind:"step",id:stayOnStep},base:next} : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : en?"Could not save":"保存失败");
      retry();
    } finally {
      lock.current=false;
      setSaving(false);
    }
  }
  async function resolve(message_id:number,decision:"approve"|"reject",approvals?:ApprovalSteps) {
    if (lock.current || !data || data.revision!==dialog?.base.revision) return;
    lock.current=true;
    setSaving(true);
    setError("");
    try {
      const next=await api.resolvePlanProposal({work_id:work,revision:data.revision,message_id,decision,...(approvals && {approvals})});
      if (next.work_id!==work) throw Error(en?"Wrong project":"工作不匹配");
      setData(prev=>prev && prev.revision>next.revision ? prev : next);
      setDialog(undefined);
    } catch(e) {
      setError(e instanceof Error ? e.message : en?"Decision failed":"处理失败，请重新打开");
      retry();
    } finally {lock.current=false;setSaving(false);}
  }
  async function execution(choice:Selection|string|{control_id:string;action:"pause"|"resume"}) {
    if (!data || lock.current) return;
    if (typeof choice!=="string" && (loadFailed || !("control_id" in choice) &&
        (dialog?.screen.kind!=="execute" || data.revision!==dialog.base.revision))) return;
    lock.current=true;
    setSaving(true);
    setError("");
    try {
      const key=JSON.stringify([data.revision,choice]);
      if (request.current?.key!==key) request.current={key,id:crypto.randomUUID()};
      const next=typeof choice==="string" ? await api.stopPlanExecution({work_id:work,execution_id:choice}) :
        "control_id" in choice ? await api.controlPlanExecution({...choice,work_id:work}) :
        await api.startPlanExecution({...choice,work_id:work,revision:data.revision,request_id:request.current.id,confirmed:true});
      if (next.work_id!==work) throw Error(en?"Wrong project":"工作不匹配");
      setData(prev=>prev && prev.revision>next.revision ? prev : next);
      setDialog(undefined);
      request.current=undefined;
    } catch (e) {
      setError(e instanceof Error ? e.message : en?"Unable to update execution":"操作失败，请刷新执行状态");
    } finally {lock.current=false;setSaving(false);retry();}
  }
  async function setChatChecks(mode:NonNullable<TaskPlan["chat_checks"]>) {
    if(!data || data.work_id!==work || dialog || loadFailed || lock.current)return;
    lock.current=true;
    setSaving(true);
    setError("");
    try {
      const next=await api.setChatChecks({work_id:work,revision:data.revision,previous:data.chat_checks_id??null,mode});
      if(next.work_id!==work)throw Error(en?"Wrong project":"工作不匹配");
      setData(prev=>prev && prev.revision>next.revision?prev:next);
    } catch(e) {
      setError(e instanceof Error?e.message:en?"Could not save":"保存失败");
    } finally {lock.current=false;setSaving(false);retry();}
  }
  return {data,dialog,open,close,save,toggle,error,saving,retry,loadFailed,resolve,execution,setChatChecks};
}
export type PlanModel = ReturnType<typeof useTaskPlan>;
