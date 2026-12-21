import {expect,it} from "vitest";
import {LiveDisplayBuffer} from "../src/lib/liveDisplay.ts";

it("joins a restored progress snapshot with overlapping fragments once, and refuses stale or cross-work data",()=>{
  const buffer=new LiveDisplayBuffer();
  const where={work_id:"w",room:"main",run_id:"r"};
  const run={work_id:"w",room:"main",id:"r",status:"running" as const,ended_at:null,blind_group_id:null,live_display:{
    seq:5,at:100,text:"A",progress:["已核对"],activities:[],
  }};
  buffer.begin("w");
  buffer.push({...where,type:"text_delta",seq:5,text:"A"});
  buffer.push({...where,type:"text_delta",seq:6,text:"B",at:120});
  buffer.hydrate([run],new Map());
  buffer.hydrate([run],new Map());
  expect(buffer.view().text.get("r")).toBe("AB");
  expect(buffer.view().progress.get("r")).toEqual(["已核对"]);
  expect(buffer.view().lastAt.get("r")).toBe(120);
  buffer.begin("other",true);
  buffer.hydrate([run],new Map());
  buffer.push({...where,type:"text_delta",seq:7,text:"C"});
  expect(buffer.view().text.size).toBe(0);
  buffer.begin("w",true);
  buffer.hydrate([run],new Map());
  expect(buffer.view().progress.get("r")).toEqual(["已核对"]);
  buffer.push({...where,type:"run_progress",seq:7,text:"新进度"});
  expect(buffer.view().progress.get("r")).toEqual(["已核对","新进度"]);
  expect(buffer.view().text.get("r")).toBe("");
  buffer.hydrate([run],new Map([["r","completed"]]));
  expect(buffer.view().progress.size).toBe(0);
});

it("restores a compaction signal, drops it on end, and ignores late and cross-work updates",()=>{
  const buffer=new LiveDisplayBuffer();
  const e={work_id:"w",room:"main",run_id:"r",type:"context_compaction" as const,seq:7,active:true};
  buffer.begin("w");
  buffer.hydrate([{work_id:"w",room:"main",id:"r",status:"running",ended_at:null,blind_group_id:null,
    live_display:{seq:7,at:10,compacting:true,text:"already here",activities:[],progress:[]}}],new Map());
  expect(buffer.view().compacting.has("r")).toBe(true);
  buffer.push({...e,seq:8,active:false});
  buffer.push(e);
  buffer.push({...e,work_id:"other",seq:10});
  expect(buffer.view().compacting.size).toBe(0);
  expect(buffer.view().text.get("r")).toBe("already here");
  buffer.push({...e,seq:9});
  buffer.end("r");
  expect(buffer.view().compacting.size).toBe(0);
});
