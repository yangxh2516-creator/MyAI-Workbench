import {useEffect,useRef,useState} from "react";
import {reviewTarget,summarizeIsland,type IslandInput} from "./model.ts";
import {api,type RoomId} from "../lib/api.ts";
import type {Message,Work} from "@myai/shared/contracts";
type CardChoice={id:string;label:string};
import type {IslandActionItem,IslandBridge,IslandNotice,IslandPanel,IslandWorkSummary} from "../../../../packages/shared/src/island-types.d.ts";
declare global{
  interface Window {myaiIsland?:IslandBridge;myaiIslandPanel?:IslandPanel}
}
export function useIslandReviews(work:string|undefined,epoch:number){
  const [current,setCurrent]=useState<{epoch:number;target:ReturnType<typeof reviewTarget>}>();
  useEffect(()=>{
    setCurrent(undefined);
    if(!work||!window.myaiIsland)return;
    let active=true;
    void api.taskPlan(work).then(plan=>{
      if(active && plan.work_id===work)setCurrent({epoch,target:reviewTarget(plan)});
    }).catch(()=>{/* Leave normal task tree navigation available on a failed read. */});
    return ()=>{active=false;};
  },[work,epoch]);
  return current?.epoch===epoch && current.target?.jump.work===work?current.target:undefined;
}

export type IslandJumpTarget=
  | {kind:"message";workId:string;room:RoomId;messageId?:number}
  | {kind:"review";workId:string;revision:number;stepId:string}
  | {kind:"work";workId:string};

type CachedReview={count:number;jump:{work:string;revision:number;step:string};stepTitle:string};
type ResolvedItem={
  token:string;
  workId:string;
  room:RoomId;
  messageId?:number;
  review?:{revision:number;stepId:string};
  choices?:CardChoice[];
  answerable?:boolean;
  ui:IslandActionItem;
};

function workShortLabel(w:Pick<Work,"title"> & {root_path?:string|null}) {
  const leaf=w.root_path?.trim().split(/[\\/]+/).filter(Boolean).at(-1);
  if(leaf && !/^[A-Za-z]:$/.test(leaf) && leaf!==w.title) return `${leaf} · ${w.title}`.slice(0,36);
  return w.title.slice(0,36);
}

const isPendingInbox=(kind:string)=>kind==="decision"||kind==="proposal"||kind==="recovery"||kind==="plan";
const isLiveRun=(status:string)=>status==="running"||status==="queued"||status==="starting";

export function useIsland(
  input:IslandInput,
  notice:(value:IslandNotice)=>void,
  works:readonly (Pick<Work,"id"|"title"|"write_policy"> & {root_path?:string|null})[],
  select:(id:string)=>void,
  extra?:{
    planEpoch?:number;
    allAgents?:readonly {agent_id:string;label:string}[];
    onJump?:(target:IslandJumpTarget)=>void;
    onAnswered?:(workId:string,room:RoomId)=>void;
  },
){
  const [choices,setChoices]=useState<{id:string;token:string}[]>();
  const [reviewMap,setReviewMap]=useState<Map<string,CachedReview>>(()=>new Map());
  const [cardMap,setCardMap]=useState<Map<string,Message>>(()=>new Map());
  const [busyToken,setBusyToken]=useState<string>();
  const [feedback,setFeedback]=useState<string>();
  const live=input.options?.mode==="live" && input.online;
  const workTokens=useRef<Map<string,string>>(new Map());
  const itemTokens=useRef<Map<string,string>>(new Map());
  const resolvedRef=useRef<Map<string,ResolvedItem>>(new Map());
  const inFlight=useRef<Set<string>>(new Set());

  useEffect(()=>{
    if(!live){
      setChoices(undefined);
      setReviewMap(new Map());
      setCardMap(new Map());
      setBusyToken(undefined);
      setFeedback(undefined);
      workTokens.current.clear();
      itemTokens.current.clear();
      resolvedRef.current.clear();
      inFlight.current.clear();
    }
  },[live]);

  // Fetch per-work pending human review counts while island is live & online.
  const workIdsKey=works.slice(0,20).map(w=>w.id).join(",");
  useEffect(()=>{
    if(!live || !window.myaiIsland || !works.length)return;
    let active=true;
    const ids=works.slice(0,20).map(w=>w.id);
    void Promise.all(ids.map(async id=>{
      try {
        const plan=await api.taskPlan(id);
        const target=reviewTarget(plan);
        if(!target)return null;
        const stepTitle=plan.steps.find(s=>s.id===target.jump.step)?.title??"";
        return [id,{count:target.count,jump:target.jump,stepTitle}] as const;
      } catch {return null;}
    })).then(entries=>{
      if(!active)return;
      const next=new Map<string,CachedReview>();
      for(const e of entries) if(e) next.set(e[0],e[1]);
      setReviewMap(next);
    });
    return ()=>{active=false;};
  },[live,workIdsKey,extra?.planEpoch]);

  // Fetch message metadata for pending decision inbox items so ordinary questions can be answered directly.
  const decisionRefsKey=input.inbox
    .filter(item=>item.kind==="decision" && item.message_id!=null)
    .slice(0,16)
    .map(item=>`${item.work_id}:${item.room}:${item.message_id}`)
    .join("|");
  useEffect(()=>{
    if(!live || !window.myaiIsland || !decisionRefsKey) {
      setCardMap(prev=>prev.size?new Map():prev);
      return;
    }
    let active=true;
    const targets=input.inbox.filter(item=>item.kind==="decision" && item.message_id!=null).slice(0,16);
    const rooms=new Map<string,{workId:string;room:RoomId;ids:number[]}>();
    for(const item of targets){
      const k=`${item.work_id}::${item.room}`;
      const bucket=rooms.get(k)??{workId:item.work_id,room:item.room as RoomId,ids:[]};
      bucket.ids.push(item.message_id!);
      rooms.set(k,bucket);
    }
    void Promise.all([...rooms.values()].map(async ({workId,room,ids})=>{
      try {
        const minId=Math.max(0,Math.min(...ids)-1);
        const messages=await api.listMessages(workId,room,minId);
        return messages.filter(m=>ids.includes(m.id)).map(m=>[`${workId}:${m.id}`,m] as const);
      } catch {return [];}
    })).then(groups=>{
      if(!active)return;
      const next=new Map<string,Message>();
      for(const list of groups) for(const [k,m] of list) next.set(k,m);
      setCardMap(next);
    });
    return ()=>{active=false;};
  },[live,decisionRefsKey]);

  const onNotice=useRef(notice);
  onNotice.current=value=>{
    if(value==="works"){
      if(live)setChoices(works.map(w=>({id:w.id,token:crypto.randomUUID()})));
      return;
    }
    setChoices(undefined);
    if(value==="cancelWorks")return;
    if(typeof value==="object"){
      if("pick" in value){
        const fromPicker=choices?.find(w=>w.token===value.pick)?.id;
        const fromSummary=[...workTokens.current.entries()].find(([,t])=>t===value.pick)?.[0];
        const targetId=fromPicker??fromSummary;
        if(live && targetId && works.some(w=>w.id===targetId))select(targetId);
        return;
      }
      if("jump" in value){
        if(!live)return;
        const resolved=resolvedRef.current.get(value.jump);
        if(resolved && works.some(w=>w.id===resolved.workId)){
          if(resolved.review){
            extra?.onJump?.({kind:"review",workId:resolved.workId,revision:resolved.review.revision,stepId:resolved.review.stepId});
          } else {
            extra?.onJump?.({kind:"message",workId:resolved.workId,room:resolved.room,messageId:resolved.messageId});
          }
          return;
        }
        const workId=[...workTokens.current.entries()].find(([,t])=>t===value.jump)?.[0];
        if(workId && works.some(w=>w.id===workId)) extra?.onJump?.({kind:"work",workId});
        return;
      }
      if("answer" in value){
        if(!live)return;
        const {token,option,text}=value.answer;
        const resolved=resolvedRef.current.get(token);
        if(!resolved || !resolved.answerable || resolved.messageId==null || inFlight.current.has(token)) {
          setFeedback(input.en?"Request expired":"该请求已失效或已处理");
          return;
        }
        const msg=cardMap.get(`${resolved.workId}:${resolved.messageId}`);
        if(!msg || msg.chosen_choice_id || !msg.decision_card || msg.decision_card.mode==="required" ||
            msg.work_id!==resolved.workId) {
          setFeedback(input.en?"Open MyAI to confirm":"已变化，请回主窗口处理");
          return;
        }
        inFlight.current.add(token);
        setBusyToken(token);
        setFeedback(undefined);
        const submit=option!==undefined && resolved.choices?.[option]
          ? api.choose(resolved.workId,resolved.messageId,resolved.choices[option]!.id)
          : text?.trim()
            ? api.respondCard(resolved.workId,resolved.messageId,text.trim())
            : Promise.reject(new Error("invalid"));
        void submit.then(()=>{
          // Invalidate immediately so duplicate clicks cannot replay.
          resolvedRef.current.delete(token);
          itemTokens.current.delete(`msg:${resolved.workId}:${resolved.messageId}`);
          setCardMap(prev=>{const next=new Map(prev);next.delete(`${resolved.workId}:${resolved.messageId}`);return next;});
          setFeedback(input.en?"Synced to message":"已回复并同步原消息");
          extra?.onAnswered?.(resolved.workId,resolved.room);
        }).catch(()=>{
          setFeedback(input.en?"Expired or changed":"提交失败或已过期，请回主窗口查看");
          extra?.onAnswered?.(resolved.workId,resolved.room);
        }).finally(()=>{
          inFlight.current.delete(token);
          setBusyToken(prev=>prev===token?undefined:prev);
        });
        return;
      }
      return;
    }
    notice(value);
  };
  useEffect(()=>window.myaiIsland?.onNotice(value=>onNotice.current(value)),[]);
  const previous=useRef("");
  useEffect(()=>{
    if(!window.myaiIsland)return;
    const state=summarizeIsland(input);
    if(live && input.work)state.workNumber=works.findIndex(w=>w.id===input.work)+1;
    if(live && choices){
      const tokens=new Map(choices.map(w=>[w.id,w.token]));
      state.picker=works.filter(w=>tokens.has(w.id)).map(w=>({
        token:tokens.get(w.id)!,title:workShortLabel(w),current:w.id===input.work
      }));
    }
    if(live){
      const agentLabel=(id?:string)=>{
        if(!id)return input.en?"System":"系统";
        return extra?.allAgents?.find(a=>a.agent_id===id)?.label
          ?? input.agents.find(a=>a.agent_id===id)?.label
          ?? id;
      };
      const getWorkToken=(workId:string)=>{
        let t=workTokens.current.get(workId);
        if(!t){t=crypto.randomUUID();workTokens.current.set(workId,t);}
        return t;
      };
      const getItemToken=(stableKey:string)=>{
        let t=itemTokens.current.get(stableKey);
        if(!t){t=crypto.randomUUID();itemTokens.current.set(stableKey,t);}
        return t;
      };
      const visibleWorks=works.slice(0,20);
      const validWorkIds=new Set(visibleWorks.map(w=>w.id));
      for(const id of [...workTokens.current.keys()]) if(!validWorkIds.has(id)) workTokens.current.delete(id);
      const worksSummary:IslandWorkSummary[]=visibleWorks.map(w=>{
        const running=input.runs.filter(r=>r.work_id===w.id && isLiveRun(r.status) && !r.input_msg_range?.startsWith("plan:")).length;
        const pending=input.inbox.filter(i=>i.work_id===w.id && isPendingInbox(i.kind)).length;
        const reviews=w.id===input.work ? (input.reviews??reviewMap.get(w.id)?.count??0) : (reviewMap.get(w.id)?.count??0);
        return {token:getWorkToken(w.id),title:workShortLabel(w),current:w.id===input.work,running,pending,reviews};
      });
      const nextResolved=new Map<string,ResolvedItem>();
      const items:IslandActionItem[]=[];
      const seenKeys=new Set<string>();
      for(const item of input.inbox){
        if(!isPendingInbox(item.kind) || !validWorkIds.has(item.work_id))continue;
        if(items.length>=20)break;
        const w=visibleWorks.find(x=>x.id===item.work_id)!;
        const workToken=getWorkToken(w.id);
        const wTitle=workShortLabel(w);
        const stableKey=item.message_id!=null ? `msg:${w.id}:${item.message_id}` : `inbox:${item.id}`;
        seenKeys.add(stableKey);
        const token=getItemToken(stableKey);
        const roomLabel=item.room==="main"?(input.en?"Roundtable":"公共圆桌"):agentLabel(item.room)+(input.en?" Solo":" 单间");
        const msg=item.message_id!=null ? cardMap.get(`${w.id}:${item.message_id}`) : undefined;
        let parsedChoices:CardChoice[]|undefined;
        if(msg?.choices_json){
          try {parsedChoices=JSON.parse(msg.choices_json) as CardChoice[];} catch {parsedChoices=undefined;}
        }
        const q=msg?.decision_card;
        const hasReservedChoice=parsedChoices?.some(c=>/^(perm_|ask_peer_|handoff_|__)/.test(c.id))??false;
        const canDirectAnswer=Boolean(
          item.kind==="decision" && q && !msg?.chosen_choice_id && !hasReservedChoice &&
          (q.state==="waiting" || q.state==="paused") &&
          q.mode!=="required" &&
          parsedChoices && parsedChoices.length>0 && parsedChoices.length<=8,
        );
        const scope=w.write_policy==="workspace_write"||w.write_policy==="full_access"?"write" as const:"read" as const;
        const ui:IslandActionItem={
          token,workToken,workTitle:wTitle,
          ...(item.agent_id?{agentId:item.agent_id}:{}),
          agentLabel:agentLabel(item.agent_id ?? undefined),
          roomLabel,
          kind:canDirectAnswer?"question":"sensitive",
          ...(q?.mode?{mode:q.mode}:{}),
          scope,
          title:(q?.question||item.title||item.detail||"").slice(0,140),
          ...(canDirectAnswer && parsedChoices?{
            options:parsedChoices.map(c=>c.label.slice(0,64)),
            ...(q?.recommended?{recommended:parsedChoices.findIndex(c=>c.id===q.recommended)}:{}),
            allowText:true,
          }:{}),
        };
        if(ui.recommended===-1) delete ui.recommended;
        nextResolved.set(token,{
          token,workId:w.id,room:item.room as RoomId,messageId:item.message_id??undefined,
          choices:canDirectAnswer?parsedChoices:undefined,answerable:canDirectAnswer,ui,
        });
        items.push(ui);
      }
      for(const w of visibleWorks){
        const rev=reviewMap.get(w.id);
        if(!rev || !rev.count || items.length>=24)continue;
        const stableKey=`rev:${w.id}:${rev.jump.revision}:${rev.jump.step}`;
        seenKeys.add(stableKey);
        const token=getItemToken(stableKey);
        const ui:IslandActionItem={
          token,workToken:getWorkToken(w.id),workTitle:workShortLabel(w),
          agentLabel:input.en?"Task tree":"任务树",
          roomLabel:input.en?"Verification":"待核验",
          kind:"review",
          title:(rev.stepTitle||`${rev.count} 步待核验`).slice(0,140),
        };
        nextResolved.set(token,{
          token,workId:w.id,room:"main",review:{revision:rev.jump.revision,stepId:rev.jump.step},ui,
        });
        items.push(ui);
      }
      for(const k of [...itemTokens.current.keys()]) if(!seenKeys.has(k)) itemTokens.current.delete(k);
      resolvedRef.current=nextResolved;
      state.worksSummary=worksSummary;
      state.items=items;
      if(busyToken) state.busyToken=busyToken;
      if(feedback) state.feedback=feedback;
    }
    const signature=JSON.stringify(state);
    if(previous.current!==signature){
      previous.current=signature;
      window.myaiIsland.publish(state);
    }
  },[input.options,input.en,input.online,input.work,input.agents,input.runs,input.quotas,input.inbox,input.reviews,live,choices,works,reviewMap,cardMap,busyToken,feedback]);
}
