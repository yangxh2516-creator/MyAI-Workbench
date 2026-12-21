import {aiCheckRequest,type TaskPlan} from "@myai/shared/contracts";
import type { PlanDraft } from "./planDraft.ts";

// A partially edited draft may have empty fields. It cannot be submitted
// without passing the normal plan validation and revision check.
const key=(id:string)=>"myai.plan.editor.v1."+id;
export function recoverEditor(base:TaskPlan):PlanDraft|undefined {
  try {
    const cached=JSON.parse(window.localStorage.getItem(key(base.work_id)) ?? "null");
    if (!cached || cached.revision!==base.revision || cached.work!==base.work_id) return;
    const draft:PlanDraft=cached.draft;
    if (draft.kind!=="define" || typeof draft.goal!=="string" || draft.goal.length>180 ||
        !Array.isArray(draft.steps) || !draft.steps.length || draft.steps.length>50) return;
    const seen=new Set<string>();
    for (const s of draft.steps) {
      if (typeof s.id!=="string" || !/^[a-zA-Z0-9_-]{1,72}$/.test(s.id) || seen.has(s.id) ||
          typeof s.title!=="string" || s.title.length>120 || typeof s.criteria!=="string" || s.criteria.length>300 ||
          !Array.isArray(s.depends_on) || s.depends_on.some(id=>!seen.has(id))) return;
      seen.add(s.id);
    }
    return draft;
  } catch {return;}
}
export function forgetEditor(work:string) {
  try {window.localStorage.removeItem(key(work));return true;}
  catch {return false;}
}
export function keepEditor(base:TaskPlan,draft?:PlanDraft) {
  try {
    if (draft) window.localStorage.setItem(key(base.work_id),JSON.stringify({work:base.work_id,revision:base.revision,draft}));
    else if (recoverEditor(base)) return forgetEditor(base.work_id);
    return true;
  } catch {return false;}
}
export function proposalRequest(plan:TaskPlan,step:number,en:boolean) {
  const item=plan.steps[step-1];
  const request=item
    ? [en?aiCheckRequest.en:aiCheckRequest.zh,
      ...[item.title,item.criteria].filter(Boolean).map(line=>line.replace(/^/gm,"> "))]
    : [en?"Propose one new step based on our discussion.":"请根据讨论建议新增一个步骤。"];
  return ["[MyAI Task r"+plan.revision+" #"+step+"]",...request].filter(Boolean).join("\n").replaceAll("@","@ ");
}
