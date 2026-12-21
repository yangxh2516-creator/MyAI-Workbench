// @vitest-environment jsdom
import {act} from "react";
import {createRoot,type Root} from "react-dom/client";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {Reader} from "../src/mobile/reader.tsx";
import {PhoneSharing} from "../src/mobile/PhoneSharing.tsx";
import {api} from "../src/lib/api.ts";
import type {PhoneStatus} from "@myai/shared/contracts";

const snapshot={full:true,cursor:"v1",view:{title:"已授权工作",goal:"",steps:[],members:[],requests:[],events:[]}};
const ok=(data:unknown)=>({status:200,ok:true,json:async()=>data});
let host:HTMLDivElement,root:Root;
const fetcher=vi.fn();
beforeEach(()=>{
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("fetch",fetcher.mockReset());
  const storage=new Map<string,string>();
  vi.stubGlobal("localStorage",{
    getItem:(key:string)=>storage.get(key)??null,
    setItem:(key:string,value:string)=>storage.set(key,value),
    removeItem:(key:string)=>storage.delete(key),
  });
  vi.spyOn(document,"hidden","get").mockReturnValue(false);
  host=document.createElement("div");
  root=createRoot(host);
});
afterEach(()=>{
  act(()=>root.unmount());
  vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();
});

it.each(["approve","approve_control","approve_chat","approve_both"])("requires separate desktop consent for %s",async action=>{
  const roundtable=action==="approve_both" || action==="approve_chat";
  const device={work_id:"A",name:"phone",quota:false,roundtable,id:"device",state:"pending" as const,
    code:"321098",expires_at:Date.now()+60000,last_seen:Date.now()};
  const status:PhoneStatus={origin:"https://example.invalid",address:"127.0.0.1",addresses:[],
    certificate:null,tls_dir:"",problem:null,invite:null,devices:[device]};
  vi.spyOn(api,"phoneStatus").mockResolvedValue(status);
  const grant=vi.spyOn(api,"phoneManage").mockResolvedValue(status);
  await act(async()=>root.render(<PhoneSharing work={{id:"A",title:"work"}} close={()=>{}}/>));
  const toggles=document.querySelectorAll<HTMLInputElement>(".share-peer input");
  expect(toggles).toHaveLength(roundtable?2:1);
  expect([...toggles].every(i=>!i.checked)).toBe(true);
  if(action==="approve_control" || action==="approve_both")await act(async()=>toggles[0]!.click());
  if(roundtable)await act(async()=>toggles[1]!.click());
  await act(async()=>document.querySelector<HTMLButtonElement>(".share-peer .plan-primary")!.click());
  expect(grant).toHaveBeenCalledWith({id:device.id,action});
});

it.each(["queued","lost","stale"])("checks the exact action before sending and handles %s",async result=>{
  const current=(key:string)=>ok({...snapshot,view:{...snapshot.view,collaboration:{ticket:key,decisions:[],
    actions:[{key,kind:"answer",title:"询问",mode:"required",detail:"继续吗？",options:["继续","停止"]}]}}});
  fetcher.mockResolvedValueOnce(current("one"));
  if(result==="lost")fetcher.mockRejectedValueOnce(Error("lost"));
  if(result==="queued")fetcher.mockResolvedValueOnce(ok({ticket:"one",receipt:"queued"}));
  fetcher.mockResolvedValueOnce(current("two"));
  await act(async()=>root.render(<Reader/>));
  const select=host.querySelector("select")!;
  await act(async()=>{select.value="one";select.dispatchEvent(new Event("change",{bubbles:true}));});
  expect(host.textContent).toContain("必须确认");
  const click=(text:string)=>[...host.querySelectorAll("button")].find(b=>b.textContent===text)!.click();
  await act(async()=>click("继续"));
  await act(async()=>click("核对内容"));
  expect(fetcher).toHaveBeenCalledTimes(1);
  if(result==="stale"){
    await act(async()=>vi.advanceTimersByTimeAsync(1000));
    expect(host.textContent).not.toContain("确认发送");
    expect(fetcher.mock.calls.some(c=>c[0]==="/submit")).toBe(false);
    return;
  }
  await act(async()=>{click("确认发送");click("确认发送");});
  const submitted=fetcher.mock.calls.filter(c=>c[0]==="/submit");
  expect(submitted).toHaveLength(1);
  expect(JSON.parse(submitted[0]![1].body)).toEqual({ticket:"one",key:"one",option:0});
  expect(host.textContent).toContain(result==="lost"?"结果未知":"电脑已收到");
});

it("shows a stop control but no resume for full-access batches",async()=>{
  const execution={control_id:"test",state:"paused",step:1,canPause:false,hold:true,write:true,fullAccess:true,stopping:false};
  fetcher.mockResolvedValueOnce(ok({...snapshot,view:{...snapshot.view,execution}}));
  await act(async()=>root.render(<Reader/>));
  expect(host.textContent).toContain("仅电脑可恢复");
  expect(host.textContent).toContain("停止计划");
  expect(host.textContent).not.toContain("恢复后续");
});

it("requires confirmation, blocks repeat taps and never treats a lost receipt as success",async()=>{
  const execution={control_id:"test",state:"running",step:1,canPause:true,hold:false,write:false,stopping:false};
  const current={...snapshot,view:{...snapshot.view,execution}};
  fetcher.mockResolvedValueOnce(ok(current)).mockRejectedValueOnce(Error("lost")).mockResolvedValueOnce(ok(current));
  await act(async()=>root.render(<Reader/>));
  const click=(text:string)=>[...host.querySelectorAll("button")].find(b=>b.textContent===text)!.click();
  await act(async()=>click("暂停后续"));
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async()=>{click("确认暂停");click("确认暂停");});
  expect(fetcher.mock.calls.filter(c=>c[0]==="/control")).toHaveLength(1);
  expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual({control_id:"test",action:"pause"});
  expect(host.textContent).toContain("结果未知");
  expect(host.textContent).not.toContain("电脑已暂停");
});

it("hides the project while backgrounded, requests a full refresh, and respects revocation",async()=>{
  fetcher.mockResolvedValueOnce(ok(snapshot)).mockResolvedValueOnce({ok:false,status:401});
  await act(async()=>root.render(<Reader/>));
  expect(host.textContent).toContain("已授权工作");
  expect(host.textContent).not.toContain("停止计划");
  expect(localStorage.getItem("myai.reader.lastSync")).toBeTruthy();
  vi.spyOn(document,"hidden","get").mockReturnValue(true);
  await act(async()=>{document.dispatchEvent(new Event("visibilitychange"));await vi.advanceTimersByTimeAsync(3000);});
  expect(host.textContent).not.toContain("已授权工作");
  expect(fetcher).toHaveBeenCalledTimes(1);
  vi.spyOn(document,"hidden","get").mockReturnValue(false);
  await act(async()=>{document.dispatchEvent(new Event("visibilitychange"));});
  expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual({cursor:""});
  expect(host.textContent).toContain("设备未连接");
  expect(localStorage.getItem("myai.reader.lastSync")).toBeNull();
  await act(async()=>{await vi.advanceTimersByTimeAsync(30000);});
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("bounds body reads as well as headers and discards stale data before recovering",async()=>{
  fetcher.mockResolvedValueOnce(ok(snapshot))
    .mockImplementationOnce((_,init:RequestInit)=>({ok:true,status:200,json:()=>new Promise((_,reject)=>{
      init.signal!.addEventListener("abort",()=>reject(Error("timeout")));
    })}))
    .mockResolvedValueOnce(ok({...snapshot,view:{...snapshot.view,title:"更新后的工作"}}));
  await act(async()=>root.render(<Reader/>));
  await act(async()=>{await vi.advanceTimersByTimeAsync(21000);});
  expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual({cursor:"v1"});
  expect(host.textContent).toContain("上次同步");
  expect(host.textContent).toContain("正在自动重连");
  expect(host.textContent).not.toContain("已授权工作");
  await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
  expect(JSON.parse(fetcher.mock.calls[2]![1].body)).toEqual({cursor:""});
  expect(host.textContent).toContain("更新后的工作");
});

it("does not render a late reply after the phone goes offline",async()=>{
  let finish!:(value:unknown)=>void;
  fetcher.mockResolvedValueOnce({ok:true,status:200,json:()=>new Promise(resolve=>{finish=resolve;})})
    .mockResolvedValueOnce(ok(snapshot));
  await act(async()=>root.render(<Reader/>));
  await act(async()=>{window.dispatchEvent(new Event("offline"));finish(snapshot);});
  expect(host.textContent).not.toContain("已授权工作");
  expect(host.textContent).toContain("正在自动重连");
  await act(async()=>{window.dispatchEvent(new Event("online"));});
  expect(host.textContent).toContain("已授权工作");
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("lets desktop opt into multi-work, solo rooms and weak-readonly members on phoneInvite",async()=>{
  const status:PhoneStatus={origin:null,address:null,addresses:[{address:"100.64.0.1",label:"Tailscale"}],
    certificate:"tail",tls_dir:"tls",problem:null,invite:null,devices:[]};
  vi.spyOn(api,"phoneStatus").mockResolvedValue(status);
  vi.spyOn(api,"listWorks").mockResolvedValue([
    {id:"A",title:"主项目",root_path:null,extra_roots:[],rigor_level:"L1",work_mode:"standard",write_policy:"read_only",
      auto_approve_peer_ask:false,max_relay_hops:null,chat_max_responders:null,language_mode:"auto",members:["codex","gemini"],
      board_version:0,created_at:1,updated_at:1},
    {id:"B",title:"第二项目",root_path:null,extra_roots:[],rigor_level:"L1",work_mode:"standard",write_policy:"read_only",
      auto_approve_peer_ask:false,max_relay_hops:null,chat_max_responders:null,language_mode:"auto",members:["codex"],
      board_version:0,created_at:1,updated_at:1},
  ]);
  const invite=vi.spyOn(api,"phoneInvite").mockResolvedValue({status,link:"https://100.64.0.1:8443/#pair=abc"});
  await act(async()=>root.render(<PhoneSharing work={{id:"A",title:"主项目"}} close={()=>{}}/>));
  const selectAll=[...document.querySelectorAll("button")].find(b=>b.textContent==="全选项目")!;
  await act(async()=>selectAll.click());
  const opts=[...document.querySelectorAll<HTMLInputElement>(".share-option input")];
  // roundtable, solo, allowWeak, quota
  expect(opts).toHaveLength(4);
  await act(async()=>{opts[0]!.click();opts[1]!.click();opts[2]!.click();});
  const startBtn=document.querySelector<HTMLButtonElement>(".phone-sharing .plan-primary")!;
  await act(async()=>startBtn.click());
  expect(invite).toHaveBeenCalledWith(expect.objectContaining({
    work_id:"A",
    work_ids:["A","B"],
    roundtable:true,
    solo:true,
    allow_weak_readonly:true,
    quota:false,
  }));
});

it("supports phone project switching, multi-@ messaging, solo timeline and task-plan launch",async()=>{
  const richView={
    work_id:"A",
    title:"主项目",
    goal:"目标",
    works:[{id:"A",title:"主项目",active:true},{id:"B",title:"第二项目",active:false}],
    steps:[{id:"s1",title:"检查代码",criteria:"ok",depends_on:[],state:"open" as const}],
    members:[{id:"codex",name:"Codex",active:false,quota:[]},{id:"gemini",name:"哈基咪",active:false,quota:[]}],
    events:[],
    requests:[],
    execution:null,
    launch:{
      launch_id:"l".repeat(43),
      canWrite:true,
      members:[{id:"codex",name:"Codex"},{id:"gemini",name:"哈基咪",weakReadOnly:true}],
      steps:[{index:0,id:"s1",title:"检查代码",depends_on:[],ready:true}],
    },
    solo_rooms:[{agent:"gemini",name:"哈基咪",active:false,events:[{at:Date.now(),agent:"gemini",status:"completed" as const,text:"哈基咪单间产出"}]}],
    collaboration:{
      ticket:"t".repeat(43),
      decisions:[],
      actions:[
        {key:"k_multi",kind:"roundtable_message" as const,title:"公共圆桌 · 自选 @ 成员",multi:true,options:["Codex","哈基咪（非强只读）"],detail:"多选发送"},
        {key:"k_solo",kind:"solo_message" as const,title:"哈基咪 单间",weakReadOnly:true,detail:"单间发言"},
      ],
    },
  };
  fetcher
    .mockResolvedValueOnce(ok({full:true,cursor:"v1",view:richView}))
    .mockResolvedValueOnce(ok({ticket:"t".repeat(43),receipt:"queued"}))
    .mockResolvedValueOnce(ok({full:true,cursor:"v2",view:richView}))
    .mockResolvedValueOnce(ok({execution:{control_id:"new-ctrl",step:1,state:"running",hold:false,canPause:false,write:true,stopping:false}}))
    .mockResolvedValueOnce(ok({full:true,cursor:"v3",view:richView}))
    .mockResolvedValueOnce(ok({work_id:"B"}))
    .mockResolvedValueOnce(ok({full:true,cursor:"v4",view:{...richView,work_id:"B",title:"第二项目"}}));

  await act(async()=>root.render(<Reader/>));

  // 1) Multi-@ roundtable submit
  const select=host.querySelector("select")!;
  await act(async()=>{select.value="k_multi";select.dispatchEvent(new Event("change",{bubbles:true}));});
  const click=(label:string)=>[...host.querySelectorAll("button")].find(b=>b.textContent?.trim()===label)!.click();
  await act(async()=>click("全选"));
  const ta=host.querySelector("textarea")!;
  const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!;
  await act(async()=>{setter.call(ta,"请一起核对");ta.dispatchEvent(new Event("input",{bubbles:true}));});
  await act(async()=>click("核对内容"));
  await act(async()=>click("确认发送"));
  const subCall=fetcher.mock.calls.find(c=>c[0]==="/submit")!;
  expect(JSON.parse(subCall[1].body)).toEqual({ticket:"t".repeat(43),key:"k_multi",text:"请一起核对",targets:[0,1]});

  // 2) Plan launch from phone
  await act(async()=>click("按任务树执行"));
  await act(async()=>click("工作区写入"));
  await act(async()=>click("核对计划"));
  await act(async()=>click("确认启动"));
  const ctrlCall=fetcher.mock.calls.find(c=>c[0]==="/control")!;
  expect(JSON.parse(ctrlCall[1].body)).toEqual({action:"start",launch_id:"l".repeat(43),member:0,steps:[0],write:true});

  // 3) Solo room timeline view
  await act(async()=>click("时间线"));
  await act(async()=>click("哈基咪单间"));
  expect(host.textContent).toContain("哈基咪单间产出");

  // 4) Switch project
  await act(async()=>click("第二项目"));
  const swCall=fetcher.mock.calls.find(c=>c[0]==="/switch")!;
  expect(JSON.parse(swCall[1].body)).toEqual({work_id:"B"});
});

it("displays folder basenames for duplicate '新工作' titles and lets phone handle solo approval cards in 待处理",async()=>{
  const status:PhoneStatus={origin:null,address:null,addresses:[{address:"100.64.0.1",label:"Tailscale"}],
    certificate:"tail",tls_dir:"tls",problem:null,invite:null,devices:[]};
  vi.spyOn(api,"phoneStatus").mockResolvedValue(status);
  vi.spyOn(api,"listWorks").mockResolvedValue([
    {id:"A",title:"新工作",root_path:"F:\\Projects\\AlphaProj",extra_roots:[],rigor_level:"L1",work_mode:"standard",write_policy:"read_only",
      auto_approve_peer_ask:false,max_relay_hops:null,chat_max_responders:null,language_mode:"auto",members:["codex","claude"],
      board_version:0,created_at:1,updated_at:1},
    {id:"B",title:"新工作",root_path:"F:\\Projects\\BetaProj",extra_roots:[],rigor_level:"L1",work_mode:"standard",write_policy:"read_only",
      auto_approve_peer_ask:false,max_relay_hops:null,chat_max_responders:null,language_mode:"auto",members:["codex"],
      board_version:0,created_at:1,updated_at:1},
  ]);
  await act(async()=>root.render(<PhoneSharing work={{id:"A",title:"新工作",root_path:"F:\\Projects\\AlphaProj"}} close={()=>{}}/>));
  expect(document.body.textContent).toContain("AlphaProj · 新工作");
  expect(document.body.textContent).toContain("BetaProj · 新工作");

  const approvalView={
    work_id:"A",
    title:"新工作",
    folder:"AlphaProj",
    goal:"目标",
    works:[
      {id:"A",title:"新工作",folder:"AlphaProj",active:true,pending:1},
      {id:"B",title:"新工作",folder:"BetaProj",active:false},
    ],
    steps:[],
    members:[{id:"claude",name:"克小姐",active:false,quota:[]}],
    events:[],
    requests:[],
    collaboration:{
      ticket:"a".repeat(43),
      decisions:[],
      actions:[{
        key:"k_appr",kind:"approval" as const,solo:true,title:"克小姐 单间 · 派单审批 #2",
        detail:"目标：@Codex\n理由：交由计算单间执行",options:["派到 @Codex 单间（仅他可见） · 推荐","暂不求助"],recommended:0,
      }],
    },
  };
  fetcher
    .mockResolvedValueOnce(ok({full:true,cursor:"v1",view:approvalView}))
    .mockResolvedValueOnce(ok({ticket:"a".repeat(43),receipt:"queued"}))
    .mockResolvedValueOnce(ok({full:true,cursor:"v2",view:{...approvalView,collaboration:{ticket:"b".repeat(43),decisions:[],actions:[]}}}));
  await act(async()=>root.render(<Reader/>));
  expect(host.textContent).toContain("AlphaProj · 新工作 (1)");
  expect(host.textContent).toContain("BetaProj · 新工作");
  expect(host.textContent).toContain("克小姐 单间 · 派单审批 #2");
  const click=(label:string)=>[...host.querySelectorAll("button")].find(b=>b.textContent?.trim().includes(label))!.click();
  await act(async()=>click("查看并处理"));
  expect(host.querySelector("textarea")).toBeNull();
  await act(async()=>click("派到 @Codex 单间"));
  await act(async()=>click("核对内容"));
  await act(async()=>click("确认决定"));
  const subCall=fetcher.mock.calls.find(c=>c[0]==="/submit")!;
  expect(JSON.parse(subCall[1].body)).toEqual({ticket:"a".repeat(43),key:"k_appr",option:0});
});
