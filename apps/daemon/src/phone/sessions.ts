import {createHash,randomBytes,randomInt} from "node:crypto";
import type {ApiRequest,PhoneScope,PhoneStatus} from "@myai/shared/contracts";
import type {PhoneView,PhonePatch} from "@myai/shared/phone";

const secret=()=>randomBytes(32).toString("base64url");
const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
const minutes=(n:number)=>n*60_000;
type Invite=NonNullable<PhoneStatus["invite"]>;
type Peer=PhoneStatus["devices"][number];
type Wake=(result:"refresh"|"closed")=>void;
type Session={peer:Peer; cursor?:string; last?:PhoneView; wake?:Wake};

// The pairing link never contains a work ID or a device credential. Both the
// one-use capability and subsequent cookie are kept only as in-memory hashes.
export class PhoneSessions {
  private offer?:{info:Invite;digest:string};
  private clients=new Map<string,Session>();
  constructor(private readonly clock=Date.now) {}

  private drop(digest:string) {
    const item=this.clients.get(digest);
    if (!item) return;
    this.clients.delete(digest);
    item.wake?.("closed");
  }
  prune() {
    const now=this.clock();
    if(this.offer && this.offer.info.expires_at<=now) this.offer=undefined;
    for(const [key,session] of this.clients) if(session.peer.expires_at<=now) this.drop(key);
  }
  status() {
    this.prune();
    return {invite:this.offer ? {...this.offer.info}:null,devices:[...this.clients.values()].map(s=>({...s.peer}))};
  }
  private allowedWorks(scope:Pick<PhoneScope,"work_id"|"work_ids">) {
    const list=scope.work_ids?.length ? scope.work_ids : [scope.work_id];
    return list.includes(scope.work_id) ? list : [scope.work_id,...list];
  }
  invite(scope:PhoneScope) {
    this.prune();
    if (this.clients.size>=12) throw new Error("最多同时保留 12 台设备，请先撤销不再使用的设备。");
    const token=secret();
    const work_ids=scope.work_ids?.length ? this.allowedWorks(scope) : undefined;
    this.offer={info:{work_id:scope.work_id,...(work_ids ? {work_ids} : {}),
      roundtable:scope.roundtable,
      ...(scope.solo ? {solo:true} : {}),
      ...(scope.allow_weak_readonly ? {allow_weak_readonly:true} : {}),
      quota:scope.quota,
      id:secret(),expires_at:this.clock()+minutes(2)},digest:hash(token)};
    return token;
  }
  pair(token:string,name:string) {
    this.prune();
    if(!this.offer || hash(token)!==this.offer.digest) return;
    const {info}=this.offer;
    this.offer=undefined;
    const cookie=secret();
    const peer:Peer={...info,id:secret(),name,state:"pending",last_seen:this.clock(),
      code:randomInt(1_000_000).toString().padStart(6,"0"),expires_at:this.clock()+minutes(2)};
    this.clients.set(hash(cookie),{peer});
    return {cookie,code:peer.code,expires_at:peer.expires_at};
  }
  manage(id:string,action:ApiRequest<"phoneManage">["action"]) {
    this.prune();
    if (action==="cancel" && this.offer?.info.id===id) {
      this.offer=undefined;
      return;
    }
    for (const [key,{peer}] of this.clients) if(peer.id===id) {
      if (action==="revoke") return this.drop(key);
      if (["approve","approve_control","approve_chat","approve_both"].includes(action) && peer.state==="pending") {
        if (action==="approve_chat" || action==="approve_both") {
          if (!peer.roundtable && !peer.solo) throw new Error("请先明确共享圆桌或单间内容");
          peer.collaborate=true;
        }
        if (action==="approve_control" || action==="approve_both") peer.control=true;
        peer.state="approved";
        peer.code=null;
        peer.expires_at=this.clock()+minutes(480);
        return;
      }
    }
    throw new Error("设备或邀请已失效，请刷新后重试。");
  }
  forget(work?:string) {
    if (!work) {
      this.offer=undefined;
      for (const key of [...this.clients.keys()]) this.drop(key);
      return;
    }
    if (this.offer) {
      const remaining=this.allowedWorks(this.offer.info).filter(id=>id!==work);
      if (!remaining.length) this.offer=undefined;
      else if (this.offer.info.work_id===work || this.offer.info.work_ids?.includes(work)) {
        this.offer.info.work_id=remaining[0]!;
        if (this.offer.info.work_ids) this.offer.info.work_ids=remaining;
      }
    }
    for (const [key,session] of [...this.clients]) {
      const remaining=this.allowedWorks(session.peer).filter(id=>id!==work);
      if (!remaining.length) this.drop(key);
      else if (session.peer.work_id===work || session.peer.work_ids?.includes(work)) {
        session.peer.work_id=remaining[0]!;
        if (session.peer.work_ids) session.peer.work_ids=remaining;
        session.last=undefined;
        session.cursor=undefined;
        session.wake?.("refresh");
      }
    }
  }
  logout(cookie:string) {this.drop(hash(cookie));}
  changed(work:string) {
    for(const {peer,wake} of this.clients.values()) {
      if(peer.work_id===work || this.allowedWorks(peer).includes(work)) wake?.("refresh");
    }
  }
  switchWork(cookie:string,workId:string) {
    const session=this.find(cookie);
    if (!session || session.peer.state!=="approved") return undefined;
    if (!this.allowedWorks(session.peer).includes(workId)) return false;
    if (session.peer.work_id!==workId) {
      session.peer.work_id=workId;
      session.last=undefined;
      session.cursor=undefined;
      session.wake?.("refresh");
    }
    return true;
  }
  private find(cookie:string) {
    this.prune();
    const session=this.clients.get(hash(cookie));
    if(session) session.peer.last_seen=this.clock();
    return session;
  }
  pending(cookie:string) {
    const peer=this.find(cookie)?.peer;
    if(peer?.state==="pending") return {code:peer.code,expires_at:peer.expires_at};
  }
  controller(cookie:string,nonce:string) {
    const session=this.find(cookie);
    if (session?.peer.state!=="approved" || !session.peer.control) return;
    return {work:session.peer.work_id,current:session.last?.execution?.control_id===nonce};
  }
  launcher(cookie:string,nonce:string) {
    const session=this.find(cookie);
    if (session?.peer.state!=="approved" || !session.peer.control) return;
    const launch=session.last?.launch;
    if (!launch || launch.launch_id!==nonce) return {work:session.peer.work_id,launch:undefined,allowWeak:!!session.peer.allow_weak_readonly};
    // Spend immediately so rapid duplicate taps return 409.
    session.last=undefined;
    session.cursor=undefined;
    return {work:session.peer.work_id,launch,allowWeak:!!session.peer.allow_weak_readonly};
  }
  consumeGrant(cookie:string,ticket:string,key:string) {
    const session=this.find(cookie);
    if (!session || session.peer.state!=="approved" || (!session.peer.roundtable && !session.peer.solo) || !session.peer.collaborate) return;
    const snapshot=session.last?.collaboration;
    if (!snapshot || snapshot.ticket!==ticket || !snapshot.actions.some(a=>a.key===key)) return false;
    // Spend before dispatch, including on an uncertain delivery. Force a new
    // snapshot and never replay an interrupted write on reconnect.
    session.last=undefined;
    return {work:session.peer.work_id,solo:!!session.peer.solo,allowWeak:!!session.peer.allow_weak_readonly,roundtable:session.peer.roundtable};
  }
  consume(cookie:string,ticket:string,key:string) {
    const grant=this.consumeGrant(cookie,ticket,key);
    return grant && typeof grant==="object" ? grant.work : grant;
  }
  sync(cookie:string,cursor:string,project:(scope:PhoneScope & {control?:boolean;collaborate?:boolean})=>PhoneView|undefined):PhonePatch|"closed"|"pending" {
    const session=this.find(cookie);
    if (!session) return "closed";
    if(session.peer.state!=="approved") return "pending";
    const projected=project(session.peer);
    if (!projected) {this.logout(cookie);return "closed";}
    const view={...projected};
    const previous=session.last;
    if (view.collaboration && session.peer.collaborate && (session.peer.roundtable || session.peer.solo)) {
      view.collaboration={...view.collaboration,ticket:(cursor && previous?.collaboration?.ticket)||secret()};
    } else delete view.collaboration;
    if (view.launch && session.peer.control) {
      const sameLaunch=previous?.launch &&
        JSON.stringify({...previous.launch,launch_id:""})===JSON.stringify({...view.launch,launch_id:""});
      view.launch={...view.launch,launch_id:(cursor && sameLaunch && previous.launch!.launch_id)||secret()};
    } else if (!session.peer.control) delete view.launch;
    const full=!previous || !cursor || session.cursor!==cursor;
    const diff=full ? view : Object.fromEntries(
      Object.entries(view).filter(([field,value])=>JSON.stringify(previous[field as keyof PhoneView])!==JSON.stringify(value)));
    if(full || Object.keys(diff).length) {
      session.cursor=secret();
      session.last=view;
    }
    return {full,cursor:session.cursor!,view:diff};
  }
  // Register the waiter synchronously after calculating the diff. A revoke,
  // timeout or work deletion always rechecks access before another response.
  wait(cookie:string,wake:Wake) {
    const session=this.find(cookie);
    if(!session || session.peer.state!=="approved") {wake("closed");return ()=>{};}
    if(session.wake) {wake("refresh");return ()=>{};}
    const cancel=()=>{if(session.wake===ready) session.wake=undefined;clearTimeout(timer);};
    const ready:Wake=result=>{cancel();wake(result);};
    const timer=setTimeout(()=>ready("refresh"),Math.min(12_000,Math.max(0,session.peer.expires_at-this.clock())));
    timer.unref();
    session.wake=ready;
    return cancel;
  }
}
