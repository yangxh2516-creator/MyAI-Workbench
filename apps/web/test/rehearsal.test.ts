import {describe,it,expect} from "vitest";
import {advance,assignments,demoExercise,fromPlan,observedLimit,usedSteps} from "../src/lib/rehearsal.ts";

describe("personal conductor rehearsal",()=>{
  it("forks, needs an independent review then a separate verdict before a join",()=>{
    const initial=demoExercise(false);
    let e=advance(initial,"start");
    expect(initial.items.every(i=>i.status==="todo")).toBe(true);
    expect(e.items.map(i=>i.owner)).toEqual(["a","b",undefined]);
    e=advance(e,"deliver");
    expect(new Set(e.items.slice(0,2).map(i=>i.reviewer)).size).toBe(2);
    expect(e.items.slice(0,2).every(i=>i.reviewer&&i.reviewer!==i.owner)).toBe(true);
    expect(advance(e,"accept").items).toEqual(e.items);
    e=advance(e,"pass");
    expect(assignments(e).size).toBe(0);
    e=advance(e,"accept","1");
    expect(assignments(e).size).toBe(0);
    e=advance(e,"accept","2");
    expect([...assignments(e)]).toEqual([["3","c"]]);
    e=advance(advance(advance(advance(e,"start"),"deliver"),"pass"),"accept");
    expect(e.items.every(i=>i.status==="done")).toBe(true);
    expect(usedSteps(e)).toBe(3);
    expect(e.events).toHaveLength(12);
  });
  it("never double-books a member or allows one to review their own work, even under load",()=>{
    for(let actors=1;actors<=3;actors++){
      const e=demoExercise(false);
      e.items.push(...Array.from({length:15},(_,n)=>({...e.items[0]!,id:"more"+n})));
      e.budget=18;e.people=e.people.slice(0,actors);
      let state=e;
      for(let wave=0;wave<50&&!state.items.every(i=>i.status==="done");wave++){
        state=advance(state,"start");
        state=advance(state,"deliver");
        const busy=state.items.filter(i=>i.status==="review"&&i.reviewer);
        expect(new Set(busy.map(i=>i.reviewer)).size).toBe(busy.length);
        expect(busy.every(i=>i.owner!==i.reviewer)).toBe(true);
        for(const i of state.items.filter(i=>i.hold==="noPeer")){
          expect(actors).toBe(1);
          state=advance(state,"manual",i.id);
        }
        state=advance(advance(state,"pass"),"accept");
      }
      expect(state.items.every(i=>i.status==="done")).toBe(true);
    }
  });
  it("stops just the affected branch after a failure and rework rejection; honors the step budget",()=>{
    let e=advance(demoExercise(false),"start");
    e=advance(e,"fail","1");e=advance(e,"start");
    expect(usedSteps(e)).toBe(3);
    e=advance(e,"deliver");e=advance(e,"fail","1");
    expect(e.items[0]).toMatchObject({hold:"twice",failures:2,attempts:2});
    e=advance(advance(e,"pass"),"accept");
    expect(e.items[1]?.status).toBe("done");
    expect(assignments({...e,budget:4}).size).toBe(0);
    e=advance(e,"resume","1");
    expect(assignments(e).size).toBe(0);
    expect(assignments({...e,budget:4}).size).toBe(1);
    expect(e.events.filter(i=>i.step==="1").map(i=>i.type)).toEqual(["assigned","failed","assigned","review","blocked","resume"]);
  });
  it("never retries an unknown outcome, escalates a scope request or treats a timeout as a decision",()=>{
    let e=advance(demoExercise(false),"start");
    e=advance(e,"unknown","1");e=advance(e,"scope","2");
    const frozen=JSON.stringify(e);
    for(const action of ["start","pass","deliver","resume","manual","accept"] as const)e=advance(e,action);
    expect(JSON.stringify(e)).toBe(frozen);
    e=advance(e,"recover","1");
    expect(e.items[0]).toMatchObject({status:"review",attempts:1});
    expect(e.items[1]?.hold).toBe("scope");
    e=advance(e,"resume","2");
    expect(e.items[1]?.status).toBe("todo");
  });
  it("considers specialty, then available budget; excludes disabled or exhausted members",()=>{
    const e=demoExercise(false);
    e.people[0]!.remaining=0;e.people[1]!.enabled=false;e.people[2]!.remaining=null;
    expect([...assignments(e)]).toEqual([["1","c"]]);
    e.people[1]!.enabled=true;e.items[1]!.focus="general";e.items[0]!.focus="general";
    expect([...assignments(e)]).toEqual([["1","b"],["2","c"]]);
  });
  it("ignores stale, invalid or reset readings and distinguishes zero from unknown",()=>{
    const now=Date.now();
    const report={agent_id:"demo",quota_note:null,reset_at:null,checked_at:now,quotas:[
      {label:"x",value:"0%",reset_at:new Date(now-200).toISOString()},
      {label:"y",value:"95%",reset_at:null},{label:"z",value:"51.5%",reset_at:null},
      {label:"a",value:"12.3 USD",reset_at:null},{label:"b",value:"300%",reset_at:null},
    ]};
    expect(observedLimit(report,now)).toBe(51.5);
    expect(observedLimit({...report,reset_at:new Date(now+1_000).toISOString()},now)).toBe(0);
    expect(observedLimit(report,now+900000)).toBeNull();
    report.quotas.push({label:"limit",value:"已限额",reset_at:null});
    expect(observedLimit(report,now)).toBe(0);
    expect(observedLimit(undefined,now)).toBeNull();
  });
  it("uses a detached copy and protects completed, paused and already linked work",()=>{
    const plan={goal:"fixture",steps:["accepted","open","open","returned"].map((verdict,n)=>({
      verdict:verdict as "accepted"|"open"|"returned",title:"实现",id:String(n),
      depends_on:n?["0"]:[],criteria:"check",paused:n===1,run_ids:n>=2?["r"]:[],note:""
    }))};
    const e=fromPlan(plan,demoExercise(false).people);
    expect(e.items[0]?.locked).toBe(true);
    expect(e.items.map(i=>i.hold)).toEqual([undefined,"paused","evidence",undefined]);
    expect([...assignments(e).keys()]).toEqual(["3"]);
    e.items[3]!.depends_on.push("1");
    expect(plan.steps[3]!.depends_on).toEqual(["0"]);
    expect(assignments(e).size).toBe(0);
  });
});
