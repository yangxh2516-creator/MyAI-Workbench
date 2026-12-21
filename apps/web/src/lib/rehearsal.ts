import {inferFocus,type Advice} from "./modelAdvice.ts";
import type {TaskPlan} from "@myai/shared/contracts";
import type {AgentQuotaSummary} from "./api.ts";

// A deterministic, local exercise. Nothing in this module can run a task,
// save a verdict, change a permission or talk to a model.
export type Focus = "general" | "research" | "build" | "verify";
export type Player = {
  id:string; name:string; focus:Focus; remaining:number|null; enabled:boolean; advice?:Advice;
};
export type ExerciseItem = Pick<TaskPlan["steps"][number],"id"|"title"|"criteria"|"depends_on"> & {
  focus:Focus;
  status:"todo"|"doing"|"review"|"waiting"|"done"|"hold";
  locked?:boolean;
  canContinue?:boolean;
  hold?:"paused"|"evidence"|"unknown"|"scope"|"twice"|"noPeer";
  owner?:string;
  reviewer?:string;
  failures:number;
  attempts:number;
};
type Event = {
  step:string;attempt:number;owner?:string;reviewer?:string;
  type:"assigned"|"review"|"noPeer"|"passed"|"failed"|"blocked"|"accepted"|"scope"|"unknown"|"resume"|"recovered"|"manual";
};
export type Exercise = {
  goal:string;items:ExerciseItem[];people:Player[];budget:number;events:Event[];
};

export function observedLimit(report:AgentQuotaSummary|undefined,now:number):number|null{
  if(!report || report.checked_at>now)return null;
  if(report.reset_at&&Date.parse(report.reset_at)>now)return 0;
  if(now-report.checked_at>=900_000)return null;
  const readings=report.quotas.flatMap(r=>{
    if(r.reset_at && !(Date.parse(r.reset_at)>now))return [];
    if(r.value==="已限额")return [0];
    if(!/^\d{1,3}(\.\d+)?%$/.test(r.value))return [];
    const value=parseFloat(r.value);
    return value<=100?[value]:[];
  });
  return readings.length?Math.min(...readings):null;
}

export function fromPlan(plan:Pick<TaskPlan,"steps"|"goal">,people:Player[]):Exercise {
  const items=plan.steps.map<ExerciseItem>(s=>{
    const locked=s.verdict==="accepted";
    const delivered=!!s.ai_done && !s.paused && !locked;
    const hold=locked || delivered?undefined:s.paused?"paused":s.verdict==="open"&&s.run_ids.length?"evidence":undefined;
    return {id:s.id,title:s.title,criteria:s.criteria,depends_on:[...s.depends_on],
      focus:inferFocus(s.title),status:locked?"done":delivered?"waiting":hold?"hold":"todo",locked,hold,
      ...(delivered && !s.ai_done!.wait_for_review && {canContinue:true}),attempts:0,failures:0};
  });
  return {goal:plan.goal,items,people,budget:Math.max(1,items.filter(i=>!i.locked).length),events:[]};
}

export function demoExercise(en:boolean):Exercise {
  const people:Player[]=[
    {id:"a",name:en?"Mira":"小岚",focus:"research",remaining:63,enabled:true},
    {id:"b",name:en?"Kai":"小衡",focus:"build",remaining:88,enabled:true},
    {id:"c",name:en?"Jo":"阿乔",focus:"verify",remaining:52,enabled:true},
  ];
  return fromPlan({goal:en?"Prepare an offline reading demo":"准备一份离线阅读演示",steps:[
    {id:"1",title:en?"Research the offline flow":"调研离线使用场景",criteria:en?"List three scenarios.":"列出三种断网场景和预期提示。",depends_on:[]},
    {id:"2",title:en?"Build a sample page":"实现示例页面",criteria:en?"Use sample data only.":"用示例数据展示最近一次同步时间。",depends_on:[]},
    {id:"3",title:en?"Test the two results together":"合并场景并验证演示",criteria:en?"Check all three scenarios.":"逐项验证场景，记录结果和遗留问题。",depends_on:["1","2"]},
  ].map(x=>({...x,run_ids:[],verdict:"open" as const,note:""}))},people);
}

export function dependenciesMet(items:ExerciseItem[],item:ExerciseItem) {
  return item.depends_on.every(id=>items.some(s=>s.id===id && (s.status==="done" || s.canContinue && s.status==="waiting")));
}

function available(people:Player[],used:Set<string>,focus:Focus) {
  const score=(p:Player)=>(focus!=="general"&&p.focus===focus?200:0)+(p.remaining??-1)+
    (p.advice?.options[focus].weight??0);
  return people.filter(p=>p.enabled && !p.advice?.blocked && p.remaining!==0 && !used.has(p.id)).sort((a,b)=>score(b)-score(a))[0];
}

export function usedSteps(e:Exercise){return e.items.reduce((n,i)=>n+i.attempts,0);}
export function assignments(e:Exercise) {
  const free=e.budget-usedSteps(e);
  const picks=new Map<string,string>();
  if(!Number.isSafeInteger(free)||free<=0)return picks;
  const busy=new Set<string>();
  for(const i of e.items) {
    if(i.status==="doing"&&i.owner)busy.add(i.owner);
    if(i.status==="review"&&i.reviewer)busy.add(i.reviewer);
  }
  const ready=e.items.filter(i=>i.status==="todo"&&dependenciesMet(e.items,i));
  // Pair specialists first so a general step cannot monopolise the only match.
  for(const match of [true,false])for(const i of ready){
    if(picks.size>=free||picks.has(i.id))continue;
    const candidate=available(e.people,busy,i.focus);
    if(!candidate || (match&&(i.focus==="general"||candidate.focus!==i.focus)))continue;
    busy.add(candidate.id);
    picks.set(i.id,candidate.id);
  }
  return picks;
}

type Action="start"|"deliver"|"pass"|"accept"|"fail"|"scope"|"unknown"|"resume"|"recover"|"manual";
export function advance(e:Exercise,action:Action,key?:string):Exercise {
  const picks=assignments(e);
  const events=e.events.slice();
  const busy=new Set<string>();
  for(const i of e.items) {
    if(i.status==="review"&&i.reviewer)busy.add(i.reviewer);
    if(i.status==="doing"&&i.owner&&(action!=="deliver"||(key&&key!==i.id)))busy.add(i.owner);
  }
  const items=e.items.map(item=>{
    if(item.locked||item.status==="done"||(key&&item.id!==key)||!dependenciesMet(e.items,item))return item;
    const i={...item};
    function log(type:Event["type"]){
      events.push({type,step:i.id,attempt:i.attempts,owner:i.owner,reviewer:i.reviewer});
    }
    if(action==="start"&&picks.has(i.id)){
      i.status="doing";i.owner=picks.get(i.id);i.reviewer=undefined;i.attempts++;log("assigned");
    }else if((action==="deliver"&&i.status==="doing")||
      (action==="recover"&&i.status==="hold"&&i.hold==="unknown")){
      if(action==="recover")log("recovered");
      const peer=available(e.people,new Set([...busy,i.owner!]),"verify");
      if(peer){
        busy.add(peer.id);i.reviewer=peer.id;i.status="review";i.hold=undefined;log("review");
      }else{
        // A busy peer is temporary. Keep delivered work waiting for that slot.
        if(e.people.some(p=>p.id!==i.owner&&p.enabled&&!p.advice?.blocked&&p.remaining!==0)){
          i.status="review";i.reviewer=undefined;i.hold=undefined;
        }else{
          i.status="hold";i.hold="noPeer";log("noPeer");
        }
      }
    }else if(action==="pass"&&i.status==="review"&&i.reviewer&&i.owner!==i.reviewer){
      i.status="waiting";log("passed");
    }else if(action==="accept"&&i.status==="waiting"){
      i.status="done";log("accepted");
    }else if(action==="fail"&&key&&(i.status==="doing"||i.status==="waiting"||(i.status==="review"&&i.reviewer))){
      i.failures++;
      if(i.failures>=2){i.status="hold";i.hold="twice";log("blocked");}
      else {i.status="todo";log("failed");}
    }else if(key&&(action==="scope"||action==="unknown")&&i.status==="doing"){
      i.status="hold";i.hold=action;log(action);
    }else if(key&&action==="resume"&&i.status==="hold"&&i.hold!=="noPeer"){
      i.status="todo";i.hold=undefined;i.failures=0;log("resume");
    }else if(key&&action==="manual"&&i.status==="hold"&&(i.hold==="noPeer"||i.hold==="evidence")){
      i.status="done";i.hold=undefined;log("manual");
    }
    return i;
  });
  // Only assign waiting reviews after completed reviews released their slots.
  const occupied=new Set<string>();
  for(const i of items){
    if(i.status==="doing"&&i.owner)occupied.add(i.owner);
    if(i.status==="review"&&i.reviewer)occupied.add(i.reviewer);
  }
  const updated=items.map(i=>{
    if(i.status!=="review"||i.reviewer)return i;
    const peer=available(e.people,new Set([...occupied,i.owner!]),"verify");
    if(!peer)return i;
    occupied.add(peer.id);
    events.push({step:i.id,attempt:i.attempts,owner:i.owner,reviewer:peer.id,type:"review"});
    return {...i,reviewer:peer.id};
  });
  return {...e,items:updated,events};
}
