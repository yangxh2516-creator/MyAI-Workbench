import {describe,it,expect,vi} from "vitest";
import {phoneView,type PhoneView} from "@myai/shared/phone";
import {PhoneSessions} from "../src/phone/sessions.ts";
import {privateAddress} from "../src/phone/network.ts";
import {Store} from "../src/db/store.ts";

const scope={work_id:"one",roundtable:false,quota:false};
const initial:PhoneView={title:"测试",goal:"核对",steps:[],events:[],requests:[],members:[]};
describe("read-only pairing",()=>{
  it("consumes only once, expires unconfirmed pairs, and never computes data before approval",()=>{
    let now=0;
    const registry=new PhoneSessions(()=>now);
    const project=vi.fn(()=>initial);
    const old=registry.invite(scope);
    const token=registry.invite(scope);
    expect(registry.pair(old,"wrong")).toBeUndefined();
    expect(registry.pair("bad","bad")).toBeUndefined();
    const first=registry.pair(token,"A")!;
    expect(registry.pair(token,"B")).toBeUndefined();
    expect(registry.status().devices[0]!.code).toBe(first.code);
    expect(JSON.stringify(registry.status())).not.toContain(first.cookie);
    expect(registry.sync(first.cookie,"",project)).toBe("pending");
    expect(registry.sync(token,"",project)).toBe("closed");
    const id=registry.status().devices[0]!.id;
    now+=120000;
    expect(()=>registry.manage(id,"approve")).toThrow();
    expect(registry.sync(first.cookie,"",project)).toBe("closed");
    const late=registry.invite(scope);
    now+=120001;
    expect(registry.pair(late,"late")).toBeUndefined();
    expect(project).not.toHaveBeenCalled();
  });

  it("requires public sharing and binds one-time tickets to a device even when another phone sees the same action",()=>{
    const registry=new PhoneSessions();
    const bind=(roundtable:boolean)=>{
      const pair=registry.pair(registry.invite({...scope,roundtable}),"phone")!;
      return {...pair,id:registry.status().devices.at(-1)!.id};
    };
    const hidden=bind(false);
    expect(()=>registry.manage(hidden.id,"approve_both")).toThrow();
    registry.manage(hidden.id,"revoke");
    const a=bind(true),b=bind(true);
    registry.manage(a.id,"approve_both");
    registry.manage(b.id,"approve_chat");
    const project=()=>({...initial,collaboration:{ticket:"",decisions:[],actions:[
      {key:"key",kind:"message" as const,title:"one",detail:"test"}]}});
    const snap=registry.sync(a.cookie,"",project);
    if(typeof snap==="string")throw Error();
    const ticket=snap.view.collaboration!.ticket;
    registry.sync(b.cookie,"",project);
    expect(registry.consume(b.cookie,ticket,"key")).toBe(false);
    expect(registry.consume(a.cookie,ticket,"other")).toBe(false);
    expect(registry.consume(a.cookie,ticket,"key")).toBe(scope.work_id);
    expect(registry.consume(a.cookie,ticket,"key")).toBe(false);
  });

  it("returns a snapshot, deltas and a full recovery on cursor mismatch; revokes only one waiter",()=>{
    let now=0;
    const registry=new PhoneSessions(()=>now);
    const make=(work_id:string)=>{
      const ticket=registry.invite({...scope,work_id});
      const pair=registry.pair(ticket,work_id)!;
      const peer=registry.status().devices.at(-1)!;
      registry.manage(peer.id,"approve");
      expect(()=>registry.manage(peer.id,"approve")).toThrow();
      return {...pair,id:peer.id};
    };
    const a=make("one"),b=make("two");
    const project=vi.fn((grant:typeof scope)=>({...initial,title:grant.work_id}));
    const get=(cookie:string,cursor="")=>{
      const result=registry.sync(cookie,cursor,project);
      if(typeof result==="string") throw Error(result);
      return result;
    };
    const first=get(a.cookie);
    expect(first).toMatchObject({full:true,view:{...initial,title:"one"}});
    expect(get(b.cookie,first.cursor)).toMatchObject({full:true,view:{title:"two"}});
    expect(get(a.cookie,first.cursor)).toEqual({cursor:first.cursor,full:false,view:{}});
    project.mockImplementation(grant=>({...initial,title:grant.work_id,goal:"changed"}));
    const next=get(a.cookie,first.cursor);
    expect(next).toEqual({cursor:expect.any(String),full:false,view:{goal:"changed"}});
    expect(get(a.cookie,first.cursor).full).toBe(true);
    const wa=vi.fn(),wb=vi.fn();
    registry.wait(a.cookie,wa);
    registry.wait(b.cookie,wb);
    registry.manage(a.id,"revoke");
    expect(wa).toHaveBeenCalledWith("closed");
    expect(wb).not.toHaveBeenCalled();
    expect(registry.sync(a.cookie,next.cursor,project)).toBe("closed");
    registry.changed("two");
    expect(wb).toHaveBeenCalledWith("refresh");
    expect(get(b.cookie).view.title).toBe("two");
    now+=8*3600000;
    expect(registry.sync(b.cookie,"",project)).toBe("closed");
  });

  it("rejects unassigned, loopback, multicast and public endpoint classes",()=>{
    for(const ip of ["127.0.0.1","0.0.0.0","172.32.0.1","100.128.0.1","100.63.0.1","8.8.8.8","224.0.0.1","::1","bad"])
      expect(privateAddress(ip)).toBe(false);
    for(const ip of ["192.168.1.8","172.16.0.1","172.31.9.7","10.0.0.4","100.64.0.1","100.127.255.254"])
      expect(privateAddress(ip)).toBe(true);
  });

  it("separates AI delivery from human verification without sharing report details or private runs",()=>{
    const db=new Store(":memory:");
    try {
      const work=db.createWork({id:"p",title:"测试"});
      const plan=db.taskPlan(work.id);
      plan.steps=["gate","continue","both","manual","paused","blocked","ready"].map(id=>({
        id,title:id,criteria:"",note:"PRIVATE human note",run_ids:[],
        depends_on:id==="blocked"?["gate"]:id==="ready"?["continue"]:[],
        verdict:id==="both"||id==="manual"?"accepted":"open",paused:id==="paused"?true:undefined,
        ai_done:["gate","continue","both","paused"].includes(id)?
          {run_id:"PRIVATE run",note:"PRIVATE report",at:12,wait_for_review:id!=="continue"}:undefined,
      }));
      for (const shared of [false,true]){
        const view=phoneView(work,plan,[],new Map(),[],undefined,shared);
        expect(view.steps.map(s=>s.state)).toEqual(["review","review","done","done","paused","waiting","open"]);
        expect(view.steps.map(s=>s.ai)).toEqual(["gate","continue","gate",undefined,"gate",undefined,undefined]);
        expect(view.requests.map(r=>r.step)).toEqual([0,1]);
        expect(view.requests[0]?.detail).toContain("需等待");
        expect(view.requests[1]?.detail).toContain("可先推进");
        expect(JSON.stringify(view)).not.toContain("PRIVATE");
      }
    } finally {db.close();}
  });

  it("projects only authorized sections and hides solo, blind, quoted, draft and other-work text",()=>{
    const db=new Store(":memory:");
    try {
      const work=db.createWork({id:"one",title:"标题",members:["codex"]});
      db.createWork({id:"two",title:"私人工作",members:["codex"]});
      function run(kind:string) {
        const work_id=kind==="other"?"two":"one";
        const room=kind==="solo"?"codex":"main";
        const source=db.addMessage({work_id,room,sender_kind:"human",sender_id:"human",content_md:"PRIVATE"});
        const job=db.createRun({work_id,room,agent_id:"codex",trigger_msg_id:source.id,envelope_snapshot:"PRIVATE",
          input_msg_range:kind==="draft"?"plan:project":"#1",blind_group_id:kind==="blind"?"g":null});
        db.addMessage({work_id,room,run_id:job.id,sender_kind:"agent",sender_id:"codex",
          quoted_msg_id:kind==="quote"?source.id:null,content_md:kind==="ok"?"公开摘要\nPRIVATE"+"A".repeat(6000):"PRIVATE"});
        db.updateRunStatus(job.id,"completed");
      }
      for(const kind of ["ok","other","solo","blind","draft","quote"]) run(kind);
      const plan=db.taskPlan("one");
      const {groups,messages}=db.publicActivity("one",true);
      expect(groups[0]!.runs.every(r=>!("envelope_snapshot" in r || "usage_json" in r))).toBe(true);
      expect([...messages.values()].map(r=>r.content_md.length)).toEqual([1200]);
      const open=phoneView(work,plan,groups,messages,[]);
      expect(open.events.map(e=>e.text).filter(Boolean)).toEqual(["公开摘要"]);
      expect(JSON.stringify(open)).not.toContain("PRIVATE");
      const visible=groups[0]!.runs.find(r=>r.trace?.reply_id && messages.get(r.trace.reply_id)?.content_md.startsWith("公开"))!;
      const blind=db.listRuns(work.id).find(r=>!!r.blind_group_id)!;
      const approved={...plan,version:1,revision:3,steps:[{id:"a",title:"目标",criteria:"",depends_on:[],
        verdict:"accepted" as const,note:"PRIVATE",run_ids:[visible.id,blind.id]}],
        history:[{at:42,version:1,revision:3,action:{kind:"accept" as const,step_id:"a",note:"PRIVATE"}}],
        evidence:[visible,blind].map(r=>({id:r.id,room:"main",agent_id:"codex",status:r.status,at:44,reply_id:r.trace?.reply_id??null}))};
      const shared=phoneView(work,approved,groups,messages,[]);
      expect(shared.steps[0]?.delivery).toEqual([expect.objectContaining({text:"公开摘要"})]);
      expect(shared.steps[0]?.verdict).toEqual({kind:"accept",at:42,revision:3});
      expect(JSON.stringify(shared)).not.toContain("PRIVATE");
      const privateView=phoneView(work,approved,groups,messages,[],undefined,false,100);
      expect(privateView.today?.accepted).toEqual([0]);
      expect(phoneView(work,approved,groups,messages,[],undefined,false,172800000).today?.accepted).toEqual([]);
      expect(privateView.steps[0]?.delivery).toBeUndefined();
      expect(privateView.events).toHaveLength(0);
      expect(JSON.stringify(privateView)).not.toContain("公开摘要");
      expect(db.publicActivity("one",false).messages.size).toBe(0);
    } finally{db.close();}
  });
});

it("shows only current public suggestions and counts only unchecked public restarts",()=>{
  const db=new Store(":memory:");
  try{
    const work=db.createWork({id:"one",title:"工作",members:["codex"]});
    db.createWork({id:"other",title:"其他工作",members:["codex"]});
    const plan=db.updateTaskPlan({work_id:work.id,revision:0,request_id:"init",action:{kind:"define",
      goal:"计划",steps:[{id:"aa",title:"第一步",criteria:"检查",depends_on:[]}]}});
    function job(room="main",work_id=work.id,agent_id="codex",fields={}) {
      return db.createRun({work_id,room,agent_id,envelope_snapshot:"PRIVATE",...fields});
    }
    function suggest(room:string, agent_id:string){
      const r=job(room,work.id,agent_id);
      const msg=db.addMessage({work_id:work.id,room,run_id:r.id,sender_kind:"agent",sender_id:agent_id,content_md:"已提交"});
      db.updateRunStatus(r.id,"completed");
      expect(db.proposePlan(msg,plan.revision,{kind:"add",title:"PRIVATE",reason:"PRIVATE",criteria:"PRIVATE"})).toBe(true);
      return msg.id;
    }
    db.addMessage({work_id:work.id,room:"codex",sender_kind:"human",sender_id:"human",content_md:"PRIVATE"});
    db.addMessage({work_id:"other",room:"main",sender_kind:"human",sender_id:"human",content_md:"PRIVATE"});
    db.addMessage({work_id:work.id,room:"main",sender_kind:"system",sender_id:"system",content_md:"PRIVATE"});
    const id=suggest("main","codex");
    expect(id).toBeGreaterThan(1);
    suggest("codex","codex");
    suggest("main","former");
    const interrupted=job();
    job("codex"); job("main","other"); job("main",work.id,"former");
    job("main",work.id,"codex",{input_msg_range:"plan:project"});
    job("main",work.id,"codex",{blind_group_id:"g"});
    db.recoverInterruptedRuns();
    function project(share=true) {
      const {groups,messages}=db.publicActivity(work.id,share);
      return phoneView(work,db.taskPlan(work.id),groups,messages,[],undefined,share);
    }
    const view=project();
    expect(view.requests).toHaveLength(2);
    expect(view.requests[0]).toMatchObject({reply:1,revision:1,title:"codex 建议新增步骤"});
    expect(db.listInbox().items.find(i=>i.message_id===id)?.display_no).toBe(1);
    const delivery=db.dailyBrief().works.find(w=>w.work_id===work.id)!.recent.find(r=>r.message===id)!;
    expect(delivery).toMatchObject({message:id,display_no:1,room:"main"});
    expect(view.requests[1]!.detail).toMatch(/^1 次圆桌运行中断/);
    expect(JSON.stringify(view)).not.toContain("PRIVATE");
    expect(project(false).requests).toEqual([]);
    db.checkRecovery({work_id:work.id,run_id:interrupted.id,revision:0,decision:"checked"});
    expect(project().requests).toHaveLength(1);
    db.resolvePlanProposal({work_id:work.id,message_id:id,decision:"reject",revision:1});
    expect(project().requests).toHaveLength(0);
  }finally{db.close();}
});
