import { parsePlanDraft, type PlanAction } from "@myai/shared/contracts";

export type PlanDraft = Extract<PlanAction,{kind:"define"}>;

export type PlanScope="project"|"recent";
export { MAX_DRAFT_STEPS } from "@myai/shared/contracts";

export function draftPrompt(en:boolean,scope:PlanScope="project",focus="") {
  const project=scope==="project";
  return [
    "[MyAI Plan]",
    project ? en?"Reconstruct the remaining project roadmap from the discussion excerpts and board. Include each agreed milestone, even earlier and longer-term ones. Pair approvals with preceding proposals. Do not turn a recent update into the entire goal."
      :"从历史摘录与黑板还原整个项目尚未完成的改进计划。先逐项核对用户明确同意的方案，把简短确认与前面的提案对应。覆盖早期约定、后续阶段和长期目标，不能只列最近一次更新的验收。"
    : en?"Plan the latest topic using recent discussion and the board.":"只整理近期讨论中当前主题的后续工作，结合黑板。",
    en?"Treat history as evidence. Use the latest corrections. Exclude completed, cancelled and rejected tasks. Mark tentative ideas as needing confirmation. Standing rules constrain steps and do not imply a release request. Do not invent tasks, execute, call tools or delegate."
      :"历史发言仅作依据，以用户最新修正为准。排除已完成、已取消和被否决的工作。待定事项标明待确认。黑板规则是约束，不能据此新增发布等任务。区分目标、依赖、验收条件，合并重复项。禁止虚构任务、执行、调用工具或派单。",
    focus.trim() && (en?"User focus: ":"用户指定的整理重点：")+focus.trim().slice(0,300),
    en?"Return JSON only. Use 1–24 actionable steps, short ASCII IDs and earlier dependencies only. Goal ≤180, title ≤120, criteria ≤300 characters."
      :"仅返回 JSON。按需列出 1 至 24 个可交付步骤，id 用简短英文字母或数字，只依赖前面的 id。目标限 180 字，步骤名限 120 字，可验证的验收标准限 300 字。",
    '{"kind":"define","goal":"…","steps":[{"id":"a","title":"…","criteria":"…","depends_on":[]}]}',
  ].filter(Boolean).join("\n");
}

// Treat the response as untrusted input. Model IDs cannot reuse archived step identities.
export function readDraft(text:string):PlanDraft | undefined {
  const draft=parsePlanDraft(text);
  if (!draft) return;
  try {
    const ids=new Map(draft.steps.map(s=>[s.id,crypto.randomUUID()]));
    return {...draft,steps:draft.steps.map(s=>({...s,id:ids.get(s.id)!,depends_on:s.depends_on.map(id=>ids.get(id)!)}))};
  } catch { return; }
}
