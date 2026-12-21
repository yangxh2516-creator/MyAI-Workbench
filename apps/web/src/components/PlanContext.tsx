import {useState} from "react";
import {aiCheckRequest,type TaskPlan} from "@myai/shared/contracts";
import {planContext,selectedSteps,type Selection} from "../lib/planContext.ts";
import {useLang} from "../lib/i18n.tsx";

export function PlanContext({base,current,room,attach}:{
  base:TaskPlan;current?:TaskPlan;room:string;attach:(text:string)=>void;
}){
  const en=useLang()==="en";
  const [picked,setPicked]=useState(()=>selectedSteps(base,"all"));
  const [criteria,includeCriteria]=useState(false);
  const [goal,includeGoal]=useState(true);
  const [batch,setBatch]=useState(false);
  const context=planContext(base,picked,criteria,goal,en,batch);
  const changed=!current || planContext(current,picked,criteria,goal,en,batch)!==context;
  const numbers=base.steps.flatMap((s,i)=>picked.has(s.id) && !s.ai_done && !s.paused?[i+1]:[]);
  const quote=batch && numbers.length ? ["[MyAI Tasks r"+base.revision+" #"+numbers.join(",")+"]",
    en?aiCheckRequest.en:aiCheckRequest.zh,context].join("\n"):context;
  const kinds:[Selection,string][]=[["all",en?"All":"全部"],["open",en?"Unfinished":"未完成"],
    ["ready",en?"Ready":"可开始"],["none",en?"Clear":"清空"]];
  return <div className="plan-records plan-context">
    <p>{en?"Add a quotation to the composer in ":"先把引用放入输入框，目标房间为 "}<strong>{room}</strong>
      {en?". Review who will receive it before sending. Messages, notes and files stay out of the quotation.":
        "。发送前请核对收件人和内容。不会自动发送，不附聊天、验收备注或文件。"}</p>
    <div className="plan-tools">{kinds.map(([key,title])=><button type="button" key={key}
      onClick={()=>setPicked(selectedSteps(base,key))}>{title}</button>)}</div>
    <div className="plan-context-list">{base.steps.map((s,i)=><label key={s.id} className="draft-step">
      <input type="checkbox" checked={picked.has(s.id)} onChange={e=>{
        const next=new Set(picked);
        if(e.target.checked)next.add(s.id);else next.delete(s.id);
        setPicked(next);
      }}/><span>{i+1}. {s.title}</span>
    </label>)}</div>
    <div className="plan-tools">
      <label><input type="checkbox" checked={goal} onChange={e=>includeGoal(e.target.checked)}/>{en?"Goal":"附目标"}</label>
      <label><input type="checkbox" checked={criteria} onChange={e=>includeCriteria(e.target.checked)}/>{en?"Criteria":"附验收标准"}</label>
      <span>{picked.size}/{base.steps.length} · {quote.length}{en?" chars":" 字符"}</span>
    </div>
    <label className="draft-step"><input type="checkbox" checked={batch} onChange={e=>setBatch(e.target.checked)}/>
      {en?"Have AI check and mark selected steps done":"由 AI 批量检查并打勾"}</label>
    {batch && <small>{numbers.length?
      (en?"Eligible steps: ":"可打勾的步骤 · ")+numbers.join("、")+(en?". Verification stays manual.":"。发送后由 AI 凭依据打勾，人类核验由你决定。"):
      en?"Select at least one unreported step.":"请选择至少一个未暂停且没有 AI 完成记录的步骤。"}</small>}
    {quote && <pre>{quote}</pre>}
    {changed && <p role="alert">{en?"The source changed. Reopen to verify.":"原计划状态有变化，请重新打开核对。"}</p>}
    <footer><button disabled={changed||!quote||(batch&&!numbers.length)} className="plan-primary" onClick={()=>attach(quote)}>
      {en?"Add to composer":"放入输入框"}</button></footer>
  </div>;
}
