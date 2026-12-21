import type { IslandActionItem,IslandMember,IslandState,IslandWorkSummary } from "../../../packages/shared/src/island-types.d.ts";
type Rect={x:number;y:number;width:number;height:number};
const memberId=(s:unknown):s is string=>typeof s==="string" && /^[a-z][a-z0-9_-]{1,23}$/.test(s);
const uuid=(s:unknown):s is string=>typeof s==="string" && /^[a-f0-9-]{36}$/.test(s);
const label=(s:unknown,max=32)=>typeof s==="string"?s.replace(/[\p{Cc}\p{Cf}]/gu,"").slice(0,max).trim():"";
const count=(n:unknown,max=999)=>Number.isSafeInteger(n) && (n as number)>0?Math.min(max,n as number):0;
const status=(s:unknown):s is IslandMember["status"]=>s==="idle"||s==="working"||s==="waiting"||s==="done"||s==="attention";
export function islandState(input:unknown):IslandState|undefined {
  if(!input || typeof input!=="object")return;
  const v=input as Partial<IslandState>;
  if(v.mode!=="demo" && v.mode!=="off" && v.mode!=="live")return;
  if(!Array.isArray(v.members)||v.members.length>16)return;
  const members:IslandMember[]=[];
  for(const m of v.members){
    if(!m || !memberId(m.id) || !status(m.status) || members.some(item=>item.id===m.id))return;
    members.push({id:m.id,label:label(m.label)||m.id,status:m.status,
      ...(m.quotaKind && ["claude","five_hour","week","limited"].includes(m.quotaKind)?{quotaKind:m.quotaKind}:{}),
      percent:typeof m.percent==="number" && m.percent>=0 && m.percent<=100 ? m.percent:null,
      reset:Number.isSafeInteger(m.reset) && m.reset!>0 && m.reset!<8640000000000000?m.reset:null});
  }
  const liveOnline=v.mode==="live" && v.online===true;
  const known=(id?:string)=>members.some(m=>m.id===id);
  const picker=liveOnline && Array.isArray(v.picker)
    ? v.picker.filter(p=>p && uuid(p.token))
      .map(p=>({token:p.token,title:label(p.title),current:p.current===true})) : undefined;
  const worksSummary:IslandWorkSummary[]|undefined=liveOnline && Array.isArray(v.worksSummary)
    ? v.worksSummary.filter(w=>w && uuid(w.token)).slice(0,20).map(w=>({
        token:w.token,title:label(w.title,36),current:w.current===true,
        running:count(w.running,99),pending:count(w.pending,999),reviews:count(w.reviews,99),
      })) : undefined;
  const items:IslandActionItem[]|undefined=liveOnline && Array.isArray(v.items)
    ? v.items.filter(item=>item && uuid(item.token) && uuid(item.workToken) &&
        (item.kind==="question" || item.kind==="sensitive" || item.kind==="review")).slice(0,24).map(item=>{
        const options=item.kind==="question" && Array.isArray(item.options)
          ? item.options.slice(0,8).map(o=>label(o,64)).filter(Boolean) : undefined;
        const rec=options && Number.isSafeInteger(item.recommended) && item.recommended!>=0 && item.recommended!<options.length
          ? item.recommended : undefined;
        return {
          token:item.token,workToken:item.workToken,workTitle:label(item.workTitle,36),
          ...(memberId(item.agentId)?{agentId:item.agentId}:{}),
          agentLabel:label(item.agentLabel,28),roomLabel:label(item.roomLabel,28),
          kind:item.kind,
          ...(item.mode==="suggestion"||item.mode==="important"||item.mode==="required"?{mode:item.mode}:{}),
          ...(item.scope==="read"||item.scope==="write"?{scope:item.scope}:{}),
          title:label(item.title,140),
          ...(options?.length?{options}:{}),
          ...(rec!==undefined?{recommended:rec}:{}),
          ...(item.kind==="question" && item.allowText===true?{allowText:true}:{}),
        };
      }) : undefined;
  const busyToken=liveOnline && uuid(v.busyToken)?v.busyToken:undefined;
  const feedback=liveOnline && typeof v.feedback==="string"?label(v.feedback,60)||undefined:undefined;
  const flow=v.flow==="blind"?"blind":v.flow==="relay" && known(v.from) && known(v.to) && v.from!==v.to?"relay":"ordinary";
  return {mode:v.mode,en:v.en===true,motion:v.motion===true,eco:v.eco===true,online:v.online===true,
    pending:count(v.pending,999),
    workNumber:liveOnline && Number.isSafeInteger(v.workNumber) &&
      v.workNumber!>0 && v.workNumber!<100000?v.workNumber:undefined,
    reviews:liveOnline?count(v.reviews,50):0,
    flow,members,...(picker?{picker}:{}),...(worksSummary?{worksSummary}:{}),...(items?{items}:{}),
    ...(busyToken?{busyToken}:{}),...(feedback?{feedback}:{}),...(flow==="relay"?{from:v.from,to:v.to}:{})};
}
export function panelSize(expanded:boolean) {
  return expanded?{width:336,height:348}:{width:216,height:54};
}
const clamp=(n:number,min:number,max:number)=>Math.max(min,Math.min(max,Math.round(n)));
export function fit(rect:Rect,area:Rect,snap=false):Rect{
  const width=Math.min(area.width,rect.width),height=Math.min(area.height,rect.height);
  const right=area.x+area.width-width,bottom=area.y+area.height-height;
  let x=clamp(rect.x,area.x,right),y=clamp(rect.y,area.y,bottom);
  if(snap){
    if(x-area.x<=24)x=area.x;else if(right-x<=24)x=right;
    if(y-area.y<=24)y=area.y;else if(bottom-y<=24)y=bottom;
  }
  return {x,y,width,height};
}
export function panelBounds(compact:Rect,expanded:boolean,area:Rect){
  const size=panelSize(expanded);
  return fit({x:compact.x+(compact.width-size.width)/2,y:compact.y,...size},area);
}

export function compactAnchor(rect:Rect,area:Rect) {
  const size=panelSize(false);
  const right=area.x+area.width,bottom=area.y+area.height;
  const x=rect.x===area.x?area.x:rect.x+rect.width===right?right-size.width:rect.x+(rect.width-size.width)/2;
  return fit({x,y:rect.y+rect.height===bottom?bottom-size.height:rect.y,...size},area);
}
