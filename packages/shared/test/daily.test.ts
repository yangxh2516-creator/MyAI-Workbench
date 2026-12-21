import {expect,it} from "vitest";
import {dayKey,dailySteps,localDay} from "../src/daily.ts";
import type {TaskPlan} from "../src/contracts.ts";

it("computes computer-local calendar windows with leap days, year boundaries and partial days",()=>{
  const now=+new Date(2024,2,1,0,1);
  expect(localDay(now)).toEqual({date:"2024-03-01",today:"2024-03-01",from:+new Date(2024,2,1),until:now+1});
  expect(localDay(now,"2024-02-29")).toMatchObject({from:+new Date(2024,1,29),until:+new Date(2024,2,1)});
  expect(dayKey(new Date(2024,0,0))).toBe("2023-12-31");
  expect(()=>localDay(now,"2024-03-02")).toThrow();
  expect(()=>localDay(now,"2024-02-30")).toThrow();
});
it("counts an accepted step once, excludes reopened ones and separates reasons for waiting",()=>{
  const plan:TaskPlan={work_id:"w",goal:"test",revision:3,version:1,evidence:[],
    steps:Array.from({length:7},(_,n)=>({id:String(n),title:"S"+n,criteria:"",depends_on:n===4?["3"]:[],
      run_ids:n===5?["trace"]:[],note:"",verdict:n<2?"accepted":n===2?"returned":"open",paused:n===3})),
    history:["0","1","1","3"].map((step_id,n)=>({at:n,version:1,revision:n+1,action:{kind:"manual_complete",step_id,note:""}}))};
  expect(dailySteps(plan,1,5)).toEqual({done:2,accepted:[1],ready:[6],check:[5],returned:[2],paused:[3],waiting:[4]});
});
