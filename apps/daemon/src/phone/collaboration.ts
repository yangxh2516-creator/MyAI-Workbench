import {createHmac,randomBytes,randomUUID} from "node:crypto";
import {ChoiceSchema,planAllowsNext,type TaskPlan,type Work} from "@myai/shared/contracts";
import type {PhoneAction,PhoneRun,PhoneSubmission,PhoneReceipt} from "@myai/shared/phone";
import {StoreConflict,type Store} from "../db/store.ts";
import type {Runner} from "../orchestrator/runner.ts";
import type {PlanExecutions} from "../orchestrator/planExecution.ts";
import type {Reviews} from "../orchestrator/reviews.ts";
import {clean} from "./projection.ts";

const key=randomBytes(32);
type Execute=(input:PhoneSubmission)=>PhoneReceipt|Promise<PhoneReceipt>;
type Context={
  store:Store; runner:Runner; executions:PlanExecutions; reviews:Reviews;
  enabled:(id:string)=>boolean;
  weakReadOnly?:(id:string)=>boolean;
  roundtable?:boolean;
  solo?:boolean;
  allowWeakReadOnly?:boolean;
  soloActivity?:ReturnType<Store["soloRoomActivity"]>;
  answer:(work:string,id:number,response:{choice:string}|{answer:string},phone:true)=>unknown;
  choose?:(work:string,id:number,choiceId:string,opts:{phone:true;allowWeak:boolean})=>unknown;
};
function text(input:PhoneSubmission,max=2000) {
  if (!input.text || input.text.length>max) throw Error("invalid input");
  return input.text;
}
const visible=(s:string)=>s===clean(s) && !/myai-attachment:|data:.*base64/i.test(s);
const safePayload=(s:string)=>!/myai-attachment:|data:.*base64/i.test(s);
const allowedApprovalChoice=(id:string)=>
  /^(ask_peer_approve_solo:|ask_peer_approve_main:|ask_peer_approve:|ask_peer_reject$|handoff_approve_main$|handoff_approve_main_quiet$|handoff_reject$)/.test(id);

// Build from the same public projection used for sync. Rebuild on submit so
// the phone can never name a work, run, member, revision or permission itself.
export function collaboration(ctx:Context,work:Work,plan:TaskPlan,
    activity:ReturnType<Store["publicActivity"]>,labels:{agent_id:string;label:string}[]) {
  const {store,runner,executions,reviews}=ctx;
  const actions:PhoneAction[]=[],decisions:string[]=[];
  const handlers=new Map<string,Execute>();
  const id=work.id;
  const label=(agent:string)=>clean(labels.find(l=>l.agent_id===agent)?.label??agent);
  const allowRoundtable=ctx.roundtable!==false;
  const allowSolo=!!ctx.solo;
  const allowWeak=!!ctx.allowWeakReadOnly;
  const isWeak=(agent:string)=>!!ctx.weakReadOnly?.(agent);
  const allowed=(agent:string)=>work.members.length>=2 && work.members.includes(agent) && ctx.enabled(agent);
  const soloAllowed=(agent:string)=>work.members.includes(agent) && ctx.enabled(agent);
  const add=(target:unknown,item:Omit<PhoneAction,"key">,handler:Execute)=>{
    const token=createHmac("sha256",key).update(JSON.stringify([id,work.title,work.write_policy,work.members,work.root_path,
      work.extra_roots,work.board_version,work.agent_overrides,allowSolo,allowWeak,target,item])).digest("base64url");
    handlers.set(token,handler);
    actions.push({...item,key:token});
  };
  const {runs,numbers}=activity.groups[0]!;
  const publicRuns=new Map(runs.filter(r=>r.room==="main" && !r.blind_group_id && r.work_id===id &&
    work.members.includes(r.agent_id) && r.status==="completed" && r.trace?.reply_id &&
    activity.messages.has(r.trace.reply_id)).map(r=>[r.id,r]));
  const reply=(runId:string)=>numbers.get(publicRuns.get(runId)?.trace?.reply_id??-1);
  const roundtableMembers=allowRoundtable ? work.members.filter(allowed) : [];
  for(const agent of roundtableMembers) {
    const weak=isWeak(agent);
    add(agent,{kind:"message",title:label(agent),...(weak?{weakReadOnly:true}:{}),
      detail:weak?"发送一条新的圆桌消息给此成员（非强只读引擎，可能改动工作区文件）。":"发送一条新的圆桌消息，只读调用此成员。"},input=>{
      runner.planAccess(id,"main",agent,"read",false,allowWeak);
      return store.transaction(()=>{
        const message=store.addMessage({work_id:id,room:"main",sender_kind:"human",sender_id:"human",
          content_md:text(input),mentions_json:JSON.stringify([agent]),intent:"normal"});
        runner.dispatch({work_id:id,room:"main",agent_id:agent,trigger_msg_id:message.id,access_mode:"read",
          includeCrossRoomNotes:false,phone:true});
        return "queued" as const;
      });
    });
  }
  if (roundtableMembers.length>=2) {
    add(["roundtable_multi",roundtableMembers],{kind:"roundtable_message",title:"公共圆桌 · 自选 @ 成员",multi:true,
      options:roundtableMembers.map(m=>label(m)+(isWeak(m)?"（非强只读）":"")),
      detail:"在公共圆桌发消息并同时 @ 所选多位成员，按选择顺序依次回复。"},input=>{
      const picks=input.targets;
      if (!picks?.length) throw Error("missing targets");
      const chosen=picks.map(i=>roundtableMembers[i]).filter((m):m is string=>!!m);
      if (chosen.length!==picks.length) throw Error("invalid targets");
      for (const agent of chosen) runner.planAccess(id,"main",agent,"read",false,allowWeak);
      const raw=text(input);
      const prefix=chosen.map(m=>"@"+m).join(" ");
      const content_md=chosen.every(m=>new RegExp(`@${m}(?:\\b|$)`,"i").test(raw)) ? raw : `${prefix} ${raw}`;
      const message=store.addMessage({work_id:id,room:"main",sender_kind:"human",sender_id:"human",
        content_md,mentions_json:JSON.stringify(chosen),intent:"normal"});
      runner.roundtable(message,{access_mode:"read",includeCrossRoomNotes:false,phone:true},chosen);
      return "queued" as const;
    });
  }
  if (allowSolo) {
    for (const agent of work.members.filter(soloAllowed)) {
      const weak=isWeak(agent);
      add(["solo",agent],{kind:"solo_message",title:label(agent)+" 单间",...(weak?{weakReadOnly:true}:{}),
        detail:weak?"发送消息到该成员私有单间（非强只读引擎，可能改动工作区文件）。":"发送消息到该成员私有单间（仅他可见，只读调用）。"},input=>{
        runner.planAccess(id,agent,agent,"read",false,allowWeak);
        return store.transaction(()=>{
          const message=store.addMessage({work_id:id,room:agent,sender_kind:"human",sender_id:"human",
            content_md:text(input),intent:"normal"});
          runner.dispatch({work_id:id,room:agent,agent_id:agent,trigger_msg_id:message.id,access_mode:"read",
            includeCrossRoomNotes:false,phone:true});
          return "queued" as const;
        });
      });
    }
  }
  let pending=0;
  const scanCards=(runList:Iterable<PhoneRun>,room:string,roomNums:ReadonlyMap<number,number>)=>{
    for(const r of runList) {
      if(!r.trace?.reply_id || r.trace.permission_request)continue;
      const batch=store.phoneDispatchNumbers(id,room,r.id);
      if(!batch.size && !r.trace.decision)continue;
      const refs=batch.size ? batch : new Map([[r.trace.reply_id,roomNums.get(r.trace.reply_id) ?? r.trace.reply_id]]);
      for(const [cardId,num] of refs) {
        const card=store.getMessage(id,cardId);
        if(card.chosen_choice_id ? decisions.length>=10 : pending>=20)continue;
        if(card.source_restricted || card.quoted_msg_id || card.reminder_hidden || card.room!==room ||
            card.sender_id!==r.agent_id || card.run_id!==r.id)continue;
        const roomTitle=room==="main" ? label(r.agent_id) : label(r.agent_id)+" 单间";
        const roomTag=room==="main" ? "#"+num : label(r.agent_id)+"单间 #"+num;
        const q=card.decision_card;
        if(q) {
          if(!visible(q.question))continue;
          const choices=ChoiceSchema.array().parse(JSON.parse(card.choices_json??"[]"));
          if(choices.length>30 || choices.some(c=>!visible(c.label) || c.label.length>300 ||
            /^(perm_|ask_peer_|handoff_|__)/.test(c.id)))continue;
          if(card.chosen_choice_id) {
            const choice=q.answer??choices.find(c=>c.id===card.chosen_choice_id)?.label;
            if(choice)decisions.push(roomTag+" "+(q.state==="automatic"?"超时只读":"人类回复")+" · "+clean(choice).slice(0,120));
            continue;
          }
          const canRun=room==="main" ? allowed(r.agent_id) : soloAllowed(r.agent_id);
          if(!canRun || (q.state!=="waiting" && q.state!=="paused"))continue;
          const source=store.getRun(r.id);
          if(!source)continue;
          pending++;
          const write=work.write_policy==="workspace_write" && runner.humanAnswerAccess(card,source)==="write";
          const weak=isWeak(r.agent_id);
          add([room,card.id,q.state,choices.map(c=>c.id)],{kind:"answer",title:roomTitle+" · 询问 #"+num,
            reply:num,mode:q.mode,deadline:q.deadline??undefined,write,...(weak?{weakReadOnly:true}:{}),...(room!=="main"?{solo:true}:{}),
            detail:q.question+(q.reason?"\n推荐理由："+clean(q.reason):""),
            options:choices.map(c=>c.label),recommended:choices.findIndex(c=>c.id===q.recommended)},input=>{
              runner.planAccess(id,room,r.agent_id,write?"write":"read",false,allowWeak);
              const choice=input.option===undefined?undefined:choices[input.option];
              store.transaction(()=>ctx.answer(id,card.id,choice?{choice:choice.id}:{answer:text(input)},true));
              return "queued";
            });
          continue;
        }
        if(!ctx.choose)continue;
        const askPeer=store.getStructuredAskPeer(r.id,card.id);
        const handoff=!askPeer && room!=="main" && allowRoundtable ? store.getStructuredHandoff(r.id,card.id) : null;
        if(!askPeer && !handoff)continue;
        const choices=ChoiceSchema.array().parse(JSON.parse(card.choices_json??"[]"));
        if(!choices.length || choices.length>10 || choices.some(c=>!allowedApprovalChoice(c.id) || c.label.length>300 || !safePayload(c.label)))continue;
        if(card.chosen_choice_id) {
          const chosen=choices.find(c=>c.id===card.chosen_choice_id)?.label;
          if(chosen)decisions.push(roomTag+" "+(askPeer?"派单审批":"发到圆桌")+" · "+clean(chosen).slice(0,120));
          continue;
        }
        if(askPeer) {
          if(!ctx.enabled(askPeer.target))continue;
          if(room==="main" ? !allowed(r.agent_id) : !soloAllowed(r.agent_id))continue;
        } else if(!soloAllowed(r.agent_id) || work.members.length<2)continue;
        const detail=askPeer
          ? `目标：@${label(askPeer.target)}\n理由：${clean(askPeer.reason)}\n任务：${clean(askPeer.question).slice(0,800)}`
          : `摘要：${clean(handoff!.summary).slice(0,800)}`;
        if(!detail.trim() || !safePayload(detail))continue;
        pending++;
        const recIdx=choices.findIndex(c=>c.label.includes("推荐"));
        const write=askPeer
          ? work.write_policy==="workspace_write" && runner.workDefaultAccess(id,askPeer.target)==="write"
          : work.write_policy==="workspace_write";
        const weak=askPeer ? isWeak(askPeer.target) : false;
        add([room,"approval",card.id,choices.map(c=>c.id)],{kind:"approval",
          title:askPeer ? `${roomTitle} · 派单审批 #${num}` : `${roomTitle} · 发到圆桌 #${num}`,
          reply:num,detail,options:choices.map(c=>clean(c.label)),
          ...(recIdx>=0?{recommended:recIdx}:{}),write,...(weak?{weakReadOnly:true}:{}),...(room!=="main"?{solo:true}:{})},input=>{
            if(input.option===undefined || !choices[input.option]) throw Error("invalid option");
            const chosen=choices[input.option]!;
            store.transaction(()=>ctx.choose!(id,card.id,chosen.id,{phone:true,allowWeak}));
            return "queued";
          });
      }
    }
  };
  if (allowRoundtable) {
    for(const r of runs) {
      if(r.status!=="running" || !allowed(r.agent_id))continue;
      const run=store.getRun(r.id);
      if(!run || run.room!=="main" || run.blind_group_id || !runner.canSteerFromPhone(run) ||
         (run.access_mode==="write" && work.write_policy!=="workspace_write"))continue;
      add(run.id,{kind:"supplement",title:label(r.agent_id)+" · 补充当前要求",write:run.access_mode==="write",
        detail:"仅发给正在运行的这一轮，不能送达时不会另开任务。"},async input=>{
        const result=await runner.steerRun({work_id:id,room:"main",run_id:r.id,request_id:randomUUID(),content_md:text(input)});
        return result.steering?.status==="accepted"?"accepted":"unknown";
      });
    }
    scanCards(publicRuns.values(),"main",numbers);
  }
  if (allowSolo && ctx.soloActivity) {
    for (const roomData of ctx.soloActivity) {
      const soloRuns=roomData.runs.filter(r=>r.room===roomData.agent && !r.blind_group_id && r.work_id===id &&
        work.members.includes(r.agent_id) && r.status==="completed" && r.trace?.reply_id);
      scanCards(soloRuns,roomData.agent,roomData.numbers);
    }
  }
  if (!allowRoundtable) {
    return {view:{actions,decisions,ticket:""},submit(input:PhoneSubmission) {
      const handler=handlers.get(input.key);
      if (!handler)throw new StoreConflict("expired action");
      return handler(input);
    }};
  }
  const active=store.planExecutionActive(id);
  for(const item of plan.proposals??[]) {
    if(item.room!=="main" || publicRuns.get(item.run_id)?.trace?.reply_id!==item.message_id)continue;
    if(item.status==="approved" || item.status==="rejected"){
      if(decisions.length<8) decisions.push("#"+reply(item.run_id)+" 计划建议 · "+(item.status==="approved"?"已同意":"已拒绝"));
      continue;
    }
    if(item.status!=="pending" || item.revision!==plan.revision || active)continue;
    const p=item.proposal;
    const reports=p.kind==="batch_complete"?p.items:p.kind==="complete"?[p]:undefined;
    // A dependent chain requires a separate human choice about each gate.
    if(reports?.some(r=>plan.steps[r.step-1]?.depends_on.some(parent=>
      !plan.steps.some(s=>s.id===parent && planAllowsNext(s)))))continue;
    const detail=p.kind==="add" || p.kind==="edit" ?
      (p.kind==="add"?"新增":"修改第 "+p.step+" 步")+" · "+p.title+"\n"+p.criteria+"\n"+p.reason :
      reports!.map(i=>"第 "+i.step+" 步 · "+plan.steps[i.step-1]?.title+"\n"+i.reason).join("\n");
    if(!visible(detail) || detail.length>4000 || (p.kind==="edit" && plan.steps[p.step-1]?.run_ids.length))continue;
    add([item.message_id,plan.revision,p],{kind:"proposal",title:label(item.agent_id)+" · 计划审批 #"+reply(item.run_id),
      reply:reply(item.run_id),detail:detail+(reports?"\n仅记录 AI 完成，保留人类核验。":"\n同意将保存新版计划。"),
      options:["同意建议","拒绝建议"]},input=>{
        if(input.option!==0 && input.option!==1)throw Error("invalid option");
        executions.afterUpdate(store.resolvePlanProposal({work_id:id,revision:plan.revision,message_id:item.message_id,
          decision:input.option===0?"approve":"reject",...(input.option===0 && reports?
            {approvals:reports.map(r=>({step:r.step,wait_for_review:true}))}:{})}));
        return "saved";
      });
  }
  plan.steps.forEach((step,i)=>{
    if(active || !step.ai_done || step.verdict!=="open" || !publicRuns.has(step.ai_done.run_id))return;
    const n=reply(step.ai_done.run_id);
    add([step.id,plan.revision,step.ai_done.run_id],{kind:"return",step:i,title:"退回第 "+(i+1)+" 步",
      detail:clean(step.title)+" · 圆桌 #"+n+"\n退回会清除本步及相关后续完成状态。"},input=>{
        executions.afterUpdate(store.updateTaskPlan({work_id:id,revision:plan.revision,request_id:randomUUID(),
          action:{kind:"return",step_id:step.id,note:text(input,500)}}));
        return "saved";
      });
  });
  const targets=store.phoneReviewTargets(id);
  for(const review of targets) {
    const run=publicRuns.get(String(review.source_run_id));
    if(!run || (review.source_msg_id!==null && review.source_msg_id!==run.trace?.reply_id))continue;
    if(targets.some(t=>t!==review && t.source_run_id===review.source_run_id))continue;
    const n=reply(run.id);
    if(review.verdict==="changes_requested") {
      if(decisions.length<12) decisions.push("#"+n+" 复核 · 需要修改");
      continue;
    }
    add([review.id,review.updated_at,review.verdict],{kind:"review",title:"退回复核 · 圆桌 #"+n,
      detail:label(run.agent_id)+" · "+clean(activity.messages.get(run.trace!.reply_id!)!.content_md).slice(0,120)+
        "\n将复核结论改为需要修改。不会自动派单。"},input=>{
        reviews.amend({work_id:id,review_id:String(review.id),action:"correct",verdict:"changes_requested",reason:text(input)});
        return "saved";
      });
  }
  return {view:{actions,decisions,ticket:""},submit(input:PhoneSubmission) {
    const handler=handlers.get(input.key);
    if (!handler)throw new StoreConflict("expired action");
    return handler(input);
  }};
}
