import type { DecisionCard, GlobalSettings, MyAiAction } from "@myai/shared/contracts";

type Preferences=Partial<Pick<GlobalSettings,"autoSuggestions"|"importantMinutes"|"suggestionMinutes">>;

// This is a conservative downgrade, never an authorization check. Timed answers
// can only start one read-only continuation with no executable actions.
const sensitive=/删除|清空|覆盖|销毁|移除|丢弃|重置|回滚|发布|上线|部署|开源|上传|推送|外发|发送|分享|公开|付费|付款|支付|购买|扣费|转账|订阅|授权|提权|权限|凭据|隐私|密码|密钥|不可逆|审批|确认执行|派单|@|delete|remove|wipe|discard|overwrite|reset|revert|publish|deploy|release|upload|push|send|share|public|pay|purchase|billing|charge|subscribe|permission|access|secret|password|token|credential|grant|authoriz|approv|elevat|sudo|irreversible|destructive/i;

export function decisionCard(action:MyAiAction|undefined, body:string, prefs:Preferences, now=Date.now()):DecisionCard|undefined {
  const q=action?.question, options=action?.choices;
  if(!q || !options?.length || Object.keys(action!).some(k=>k!=="question" && k!=="choices")) return;
  const recommended=options.find(c=>c.id===q.recommended)?.id;
  const risky=sensitive.test([body,q.question,q.reason,...options.flatMap(c=>[c.id,c.label])].join("\n").normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/g,""));
  const mode=risky || (q.mode==="suggestion" && (!q.topic || !recommended || !q.reason)) ? "required" : q.mode;
  const minutes=mode==="important" ? prefs.importantMinutes ?? 15 :
    mode==="suggestion" && prefs.autoSuggestions!==false ? prefs.suggestionMinutes ?? 3 : null;
  return {...q,recommended,mode,state:"waiting",deadline:minutes ? now+minutes*60000 : null};
}
