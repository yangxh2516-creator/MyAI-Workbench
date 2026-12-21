import {execFileSync,spawnSync} from "node:child_process";
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {request} from "node:https";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {it,expect,vi,describe} from "vitest";
import {PhoneGateway} from "../src/phone/gateway.ts";
import {protectText} from "../src/phone/projection.ts";
import {endpoint} from "../src/phone/network.ts";
import {createServer as desktop} from "../src/server.ts";
import {loadConfig,addPresets} from "../src/config.ts";
import {Store} from "../src/db/store.ts";
import {MockDriver} from "../src/drivers/mock.ts";
import {Runner} from "../src/orchestrator/runner.ts";
import type {PhoneView} from "@myai/shared/phone";

const openssl=[...(process.platform==="win32"?[join(process.env.ProgramFiles??"C:/Program Files","Git/usr/bin/openssl.exe")]:[]),"openssl"]
  .find(bin=>(bin==="openssl"||existsSync(bin))&&spawnSync(bin,["version"],{stdio:"ignore"}).status===0);

const address="127.0.0.1";
const scope={work_id:"project",roundtable:true,quota:false};
const view={title:"项目",goal:"第一期",members:[],steps:[],events:[],requests:[]};
async function port() {
  const s=createServer();
  await new Promise<void>((ok,no)=>s.once("error",no).listen(0,address,ok));
  const info=s.address();
  await new Promise<void>(ok=>s.close(()=>ok()));
  if(!info || typeof info==="string") throw Error("Missing port");
  return info.port;
}
function send(origin:string,ca:Buffer,path:string,body?:object,cookie="",override:Record<string,string>={}) {
  const headers={origin,"content-type":"application/json","x-myai-reader":"1",cookie,...override};
  return new Promise<{code:number;text:string;cookie:string;cache:string|undefined}>((resolve,reject)=>{
    const r=request(origin+path,{agent:false,ca,method:body?"POST":"GET",headers,timeout:4000},res=>{
      let text="";
      res.setEncoding("utf8").on("data",c=>text+=c).on("end",()=>resolve({code:res.statusCode!,text,
        cookie:res.headers["set-cookie"]?.[0]??"",cache:res.headers["cache-control"]}));
    });
    r.on("error",reject).on("timeout",()=>r.destroy(Error("timeout")));
    r.end(body?JSON.stringify(body):undefined);
  });
}

function prepareReader(dir:string) {
  execFileSync(openssl!,["req","-newkey","rsa:2048","-nodes","-x509","-days","1",
    "-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1",
    "-out",join(dir,"cert.pem"),"-keyout",join(dir,"key.pem")],{stdio:"ignore"});
  for(const [folder,files] of Object.entries({reader:["index.html","reader.js","reader-worker.js","reader.css","reader.webmanifest"],
    mobile:["icon-192.png","icon-512.png","apple-touch-icon.png"]})){
    mkdirSync(join(dir,folder));
    for(const file of files)writeFileSync(join(dir,folder,file),"reader only");
  }
}

describe("phone HTTPS listener",()=>{
  it.skipIf(!openssl)("scopes collaboration to a paired device and serializes phone and desktop decisions",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"myai-phone-collab-"));
    const config=await loadConfig(new URL("../../../config.example.json",import.meta.url));
    config.dataDir=join(dir,"private");
    mkdirSync(config.dataDir);
    addPresets(config);
    delete config.agents.gemini;
    config.server.port=0;
    const store=new Store(":memory:");
    const codex=new MockDriver(),claude=new MockDriver(),api=new MockDriver();
    const runner=new Runner(store,{codex:{adapter:codex,label:"Codex",scratchDir:dir},
      claude:{adapter:claude,label:"Claude",scratchDir:dir}});
    const service=desktop({config,store,runner,drivers:{codex,claude,deepseek:api,kimi:api},
      staticDir:dir,readerNetwork:{loopbackOnly:true,tlsDir:dir}});
    try {
      prepareReader(dir);
      const local=await service.listen();
      store.createWork({id:scope.work_id,title:"测试",members:["codex","claude"],write_policy:"full_access"});
      const request=async(route:string,body?:object)=>{
        const response=await fetch("http://127.0.0.1:"+local.port+"/api/"+route,{method:body?"POST":"GET",
          headers:{"X-MyAI-Token":service.token,"Content-Type":"application/json"},body:JSON.stringify(body)});
        expect(response.status).toBe(200);
        return response.json();
      };
      const {link}=await request("phone/invite",{...scope,address,port:await port()});
      const {origin,hash}=new URL(link),ca=readFileSync(join(dir,"cert.pem"));
      const token=new URLSearchParams(hash.slice(1)).get("pair");
      const cookie=(await send(origin,ca,"/pair",{name:"手机",token})).cookie.split(";")[0]!;
      const call=(route:string,body:object)=>send(origin,ca,route,body,cookie);
      const sync=async()=>JSON.parse((await call("/sync",{cursor:""})).text).view as PhoneView;
      const id=(await request("phone")).devices[0].id;
      await request("phone/manage",{id,action:"approve_chat"});
      const first=await sync();
      expect(first.execution).toBeUndefined();
      const {ticket,actions}=first.collaboration!;
      const key=actions.find(a=>a.kind==="message" && /codex/i.test(a.title))!.key;
      const input={key,ticket,text:"给我建议"};
      for(const extra of [{work_id:"other"},{access_mode:"write"},{text:"myai-attachment:fake"},{option:0}])
        expect((await call("/submit",{...input,...extra})).code).toBe(400);
      const reply=(value:object)=>codex.enqueue({kind:"text_delta",text:"请决定\n```myai-action\n"+JSON.stringify(value)+"\n```"});
      reply({question:{mode:"required",question:"确认吗？"},choices:[{id:"a",label:"同意"},{id:"b",label:"拒绝"}]});
      const taps=await Promise.all([call("/submit",input),call("/submit",input)]);
      expect(taps.map(t=>t.code).sort()).toEqual([200,409]);
      const messages=()=>store.listMessages(scope.work_id,"main");
      await vi.waitFor(()=>expect(messages().at(-1)?.decision_card?.mode).toBe("required"));
      expect(codex.calls).toHaveLength(1);
      expect(codex.calls[0]).toMatchObject({accessMode:"read",fullAccess:false});
      expect(claude.calls).toHaveLength(0);
      const card=messages().at(-1)!;
      const pending=(await sync()).collaboration!;
      const ask=pending.actions.find(a=>a.kind==="answer")!;
      expect(ask).toMatchObject({mode:"required",options:["同意","拒绝"],write:false});
      codex.enqueue({kind:"text_delta",text:"@claude 请复审手机答复"});
      expect(await call("/submit",{key:ask.key,ticket:pending.ticket,option:1})).toMatchObject({code:200});
      await vi.waitFor(()=>expect(messages().at(-1)?.content_md).toContain("请复审手机答复"));
      expect(codex.calls).toHaveLength(2);
      expect(claude.calls).toHaveLength(0);
      expect(store.getMessage(scope.work_id,card.id).chosen_choice_id).toBe("b");
      expect((await sync()).collaboration!.decisions.join()).toContain("拒绝");
      expect(codex.calls[1]).toMatchObject({accessMode:"read",fullAccess:false});
      store.updateTaskPlan({work_id:scope.work_id,revision:0,request_id:"init",action:{kind:"define",goal:"测试",
        steps:[{id:"one",title:"检查",criteria:"通过",depends_on:[]}]}});
      reply({plan_proposal:{kind:"complete",step:1,reason:"已测试"}});
      const next=(await sync()).collaboration!;
      expect((await call("/submit",{key:next.actions.find(a=>a.title===actions.find(a=>a.key===key)!.title)!.key,
        ticket:next.ticket,text:"请给任务树第 1 步打个勾"})).code).toBe(200);
      const plan=()=>store.taskPlan(scope.work_id);
      await vi.waitFor(()=>expect(plan().proposals?.[0]?.status).toBe("pending"));
      const approve=(await sync()).collaboration!;
      expect((await call("/submit",{key:approve.actions.find(a=>a.kind==="proposal")!.key,ticket:approve.ticket,option:0})).code).toBe(200);
      expect(plan().steps[0]).toMatchObject({verdict:"open",ai_done:{wait_for_review:true}});
      const back=(await sync()).collaboration!;
      expect(back.decisions.join()).toContain("已同意");
      expect((await call("/submit",{key:back.actions.find(a=>a.kind==="return")!.key,ticket:back.ticket,text:"补充测试"})).code).toBe(200);
      expect(plan().steps[0]?.ai_done).toBeFalsy();
      const route="works/"+scope.work_id;
      const steer=vi.fn(async()=>{});
      Object.assign(codex,{canSteer:()=>true,steerTurn:steer});
      codex.enqueue("wait_for_stop");
      const task=await request(route+"/messages",{mode:"main",access_mode:"read",content_md:"@codex check"});
      const live=task.runs[0].id;
      await vi.waitFor(()=>expect(runner.canSteer(store.getRun(live)!)).toBe(true));
      const running=(await sync()).collaboration!;
      const push={key:running.actions.find(a=>a.kind==="supplement")!.key,ticket:running.ticket,text:"只看第一个"};
      expect(JSON.parse((await call("/submit",push)).text).receipt).toBe("accepted");
      expect(steer).toHaveBeenCalledExactlyOnceWith(live,push.text);
      await runner.stopTurn(live);
      reply({question:{mode:"important",question:"选择？"},choices:[{id:"a",label:"A"},{id:"b",label:"B"}]});
      await request(route+"/messages",{mode:"main",access_mode:"read",content_md:"@codex compare"});
      await vi.waitFor(()=>expect(messages().at(-1)?.decision_card?.mode).toBe("important"));
      const other=messages().at(-1)!;
      const race=(await sync()).collaboration!;
      await request(route+"/messages/"+other.id+"/respond",{answer:"电脑已回复"});
      expect((await call("/submit",{key:race.actions.find(a=>a.kind==="answer")!.key,ticket:race.ticket,text:"手机回复"})).code).toBe(409);
      expect((await sync()).collaboration!.decisions.join()).toContain("电脑已回复");
      await vi.waitFor(()=>expect(codex.calls).toHaveLength(6));
      const summary="复核单间内容";
      claude.enqueue({kind:"text_delta",text:summary+"\n```myai-action\n"+JSON.stringify({review_verdict:{verdict:"approved",summary}})+"\n```"});
      const review=await request(route+"/reviews",{source_msg_id:card.id,reviewer_agent_id:"claude"});
      await vi.waitFor(()=>expect(store.review(scope.work_id,review.id).verdict).toBe("needs_reconfirm"));
      const reviewData=await sync();
      expect(JSON.stringify(reviewData)).not.toContain(summary);
      const audit=reviewData.collaboration!;
      expect((await call("/submit",{key:audit.actions.find(a=>a.kind==="review")!.key,ticket:audit.ticket,text:"补充对照"})).code).toBe(200);
      expect(store.review(scope.work_id,review.id)).toMatchObject({verdict:"changes_requested",verdict_summary:"补充对照"});
      expect((await sync()).collaboration!.decisions.join()).toContain("需要修改");
      const stale=(await sync()).collaboration!;
      const root=join(dir,"workspace");
      mkdirSync(root);
      store.updateWork(scope.work_id,{write_policy:"workspace_write",root_path:root});
      expect((await call("/submit",{...input,ticket:stale.ticket})).code).toBe(409);
      reply({question:{mode:"suggestion",topic:"layout",question:"排序方式？",recommended:"a",reason:"便于查看"},
        choices:[{id:"a",label:"按时间"},{id:"b",label:"按名称"}]});
      await request(route+"/messages",{mode:"main",access_mode:"write",content_md:"@codex sort"});
      await vi.waitFor(()=>expect(messages().at(-1)?.decision_card?.mode).toBe("suggestion"));
      const writable=(await sync()).collaboration!;
      const question=writable.actions.find(a=>a.kind==="answer")!;
      expect(question).toMatchObject({write:true,recommended:0,mode:"suggestion"});
      expect((await call("/submit",{key:question.key,ticket:writable.ticket,text:"按名称倒序"})).code).toBe(200);
      await vi.waitFor(()=>expect(codex.calls[7]).toMatchObject({accessMode:"write",fullAccess:false,allowClientPlugins:false}));
      expect(messages().some(m=>m.content_md==="按名称倒序" && m.intent==="decision")).toBe(true);
      await request("phone/manage",{id,action:"revoke"});
      expect((await call("/submit",input)).code).toBe(403);
      expect(codex.calls).toHaveLength(8);
    } finally {await service.close();store.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("masks common path, URL and credential formats without altering the desktop data",()=>{
    const source={...view,title:"项目 https://example.test/private",goal:"文件 F:\\New folder\\file.sqlite",
      requests:[{title:"报告",detail:"key /Users/alice/private，token=topsecret"}]};
    const shown=protectText(source);
    expect(shown.goal).toBe("文件 [路径]");
    expect(JSON.stringify(shown)).not.toMatch(/private|sqlite|alice|topsecret/);
    expect(source.goal).toContain("sqlite");
  });

  it("cannot start without a certificate and never substitutes wildcard or public addresses",async()=>{
    const gateway=new PhoneGateway({exists:()=>true,project:()=>view},null,{loopbackOnly:true,tlsDir:join(tmpdir(),"missing-myai-tls-dir")});
    const input={...scope,port:8843,address};
    expect(gateway.status()).toMatchObject({origin:null,certificate:null,invite:null,devices:[]});
    for(const other of ["0.0.0.0","203.0.113.10","10.1.1.1"])
      await expect(gateway.invite({...input,address:other})).rejects.toThrow(/地址/);
    await expect(gateway.invite(input)).rejects.toThrow(/HTTPS/);
    await gateway.shutdown();
    await expect(gateway.invite(input)).rejects.toThrow();
  });

  it.skipIf(!openssl)("serves a closed asset set, pairs once, refreshes pending codes and cancels a live poll on revoke",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"myai-https-test-"));
    const execution={control_id:"123e4567-e89b-42d3-a456-426614174001",step:2,state:"running" as const,
      write:false,hold:false,canPause:true,stopping:false};
    const project=vi.fn((peer:{control?:boolean})=>peer.control?{...view,execution}:view);
    const control=vi.fn(()=>({...execution,hold:true,canPause:false,control_id:"123e4567-e89b-42d3-a456-426614174002"}));
    const gateway=new PhoneGateway({exists:w=>w===scope.work_id,project,control},dir,{loopbackOnly:true,tlsDir:dir});
    try {
      prepareReader(dir);
      const input={...scope,address,port:await port()};
      await expect(endpoint(dir,"127.0.0.2",input.port)).rejects.toThrow(/IP/);
      const first=gateway.invite(input);
      await gateway.stop();
      await expect(first).rejects.toThrow();
      expect(gateway.status().origin).toBeNull();
      const {link,status}=await gateway.invite(input);
      const {origin,hash}=new URL(link);
      const token=new URLSearchParams(hash.slice(1)).get("pair");
      const ca=readFileSync(join(dir,"cert.pem"));
      const call=(path:string,body?:object,cookie="",headers?:Record<string,string>)=>send(origin,ca,path,body,cookie,headers);
      expect(JSON.stringify(status).includes(token!)).toBe(false);
      expect(await call("/")).toMatchObject({code:200,cache:"private, no-store",text:"reader only"});
      for(const path of ["/api/works","/api/phone","/ws","/key.pem","/reader.js?key","/sync"])
        expect((await call(path)).code).toBe(404);
      expect((await call("/api/phone/manage",{})).code).toBe(404);
      for(const extra of [{origin:"null"},{origin:"https://elsewhere.test"},{host:"localhost"},{"x-myai-reader":"0"}] as Record<string,string>[])
        expect((await call("/sync",{cursor:""},"",extra)).code).toBe(403);
      expect((await call("/sync",{cursor:""})).code).toBe(401);
      const pair=await call("/pair",{token,name:"试用"});
      expect(pair.code).toBe(200);
      expect(pair.cookie).toMatch(/^__Host-MyAIReader=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict/);
      const cookie=pair.cookie.split(";")[0]!;
      const sync=(cursor="")=>call("/sync",{cursor},cookie);
      expect((await call("/pair",{token,name:"重复"})).code).toBe(410);
      const pending=await sync();
      expect(pending.code).toBe(202);
      expect(pending.text===pair.text).toBe(true);
      expect(project).not.toHaveBeenCalled();
      const peer=gateway.status().devices[0]!;
      const command={action:"pause",control_id:execution.control_id};
      const forged={ticket:"t".repeat(43),key:"k".repeat(43),text:"test"};
      expect((await call("/submit",forged,cookie)).code).toBe(403);
      expect((await call("/control",command,cookie)).code).toBe(403);
      gateway.manage({id:peer.id,action:"approve"});
      expect((await call("/submit",forged,cookie)).code).toBe(403);
      expect(()=>gateway.manage({id:peer.id,action:"approve_control"})).toThrow();
      expect((await call("/control",command,cookie)).code).toBe(403);
      expect((await call("/sync",{cursor:"",work_id:"elsewhere"},cookie)).code).toBe(400);
      const snapshot=JSON.parse((await sync()).text);
      expect(snapshot).toMatchObject({full:true,view});
      expect(project).toHaveBeenCalledWith(expect.objectContaining(scope));
      const waiting=sync(snapshot.cursor);
      await vi.waitFor(()=>expect(project).toHaveBeenCalledTimes(2));
      gateway.manage({id:peer.id,action:"revoke"});
      expect((await waiting).code).toBe(401);
      expect((await sync()).code).toBe(401);
      expect(gateway.status().devices).toHaveLength(0);
      const invite=await gateway.invite(input);
      const newToken=new URLSearchParams(new URL(invite.link).hash.slice(1)).get("pair");
      const next=await call("/pair",{token:newToken,name:"控制测试"});
      const controller=next.cookie.split(";")[0]!;
      const id=gateway.status().devices[0]!.id;
      gateway.manage({id,action:"approve_control"});
      expect((await call("/submit",forged,controller)).code).toBe(403);
      expect((await call("/control",command,controller)).code).toBe(409);
      expect(JSON.parse((await call("/sync",{cursor:""},controller)).text).view.execution).toEqual(execution);
      expect((await call("/control",{...command,work_id:"other"},controller)).code).toBe(400);
      expect((await call("/control",{...command,action:"start"},controller)).code).toBe(400);
      expect((await call("/control",command,controller,{origin:"null"})).code).toBe(403);
      expect((await call("/control",command,controller)).code).toBe(200);
      expect(control).toHaveBeenCalledWith(scope.work_id,command);
      gateway.manage({id,action:"revoke"});
      expect((await call("/control",command,controller)).code).toBe(403);
      expect(control).toHaveBeenCalledTimes(1);
      await gateway.stop();
      expect(gateway.status().origin).toBeNull();
      await expect(call("/")).rejects.toThrow();
    }finally{
      await gateway.shutdown();
      rmSync(dir,{recursive:true,force:true});
    }
  },15_000);

  it.skipIf(!openssl)("supports multi-work switching, weak-readonly opt-in (gemini), multi-@ roundtable, solo rooms and phone plan launch",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"myai-phone-full-"));
    const workspace=join(dir,"workspace");
    mkdirSync(workspace);
    const config=await loadConfig(new URL("../../../config.example.json",import.meta.url));
    config.dataDir=join(dir,"private");
    mkdirSync(config.dataDir);
    addPresets(config);
    config.agents.codex={...config.agents.codex!,enabled:true,label:"Codex"};
    config.agents.claude={...config.agents.claude!,enabled:true,label:"克小姐"};
    config.agents.gemini={...config.agents.gemini!,enabled:true,label:"哈基咪"};
    config.server.port=0;
    const store=new Store(":memory:");
    const codex=new MockDriver(),claude=new MockDriver(),api=new MockDriver();
    const gemini=new MockDriver({canEnforceReadOnly:false});
    const runner=new Runner(store,{
      codex:{adapter:codex,label:"Codex",scratchDir:dir},
      claude:{adapter:claude,label:"克小姐",scratchDir:dir},
      gemini:{adapter:gemini,label:"哈基咪",scratchDir:dir},
    });
    const service=desktop({config,store,runner,drivers:{codex,claude,gemini,deepseek:api,kimi:api},
      staticDir:dir,readerNetwork:{loopbackOnly:true,tlsDir:dir}});
    try {
      prepareReader(dir);
      const local=await service.listen();
      store.createWork({id:"projA",title:"项目A",members:["codex","claude","gemini"],write_policy:"workspace_write",root_path:workspace});
      store.createWork({id:"projB",title:"项目B",members:["codex","gemini"],write_policy:"read_only"});
      store.createWork({id:"projC",title:"未授权项目C",members:["codex","claude"],write_policy:"read_only"});
      store.updateTaskPlan({work_id:"projA",revision:0,request_id:"initA",action:{kind:"define",goal:"目标A",steps:[
        {id:"s1",title:"步骤一",criteria:"完成一",depends_on:[]},
        {id:"s2",title:"步骤二",criteria:"完成二",depends_on:["s1"]},
      ]}});
      const apiReq=async(route:string,body?:object)=>{
        const response=await fetch("http://127.0.0.1:"+local.port+"/api/"+route,{method:body?"POST":"GET",
          headers:{"X-MyAI-Token":service.token,"Content-Type":"application/json"},body:JSON.stringify(body)});
        expect(response.status).toBe(200);
        return response.json();
      };
      const listenPort=await port();
      const {link}=await apiReq("phone/invite",{
        work_id:"projA",work_ids:["projA","projB"],roundtable:true,solo:true,allow_weak_readonly:true,quota:false,
        address,port:listenPort,
      });
      const {origin,hash}=new URL(link),ca=readFileSync(join(dir,"cert.pem"));
      const token=new URLSearchParams(hash.slice(1)).get("pair");
      const cookie=(await send(origin,ca,"/pair",{name:"手机全功能",token})).cookie.split(";")[0]!;
      const call=(route:string,body:object)=>send(origin,ca,route,body,cookie);
      const sync=async()=>JSON.parse((await call("/sync",{cursor:""})).text).view as PhoneView;
      const devId=(await apiReq("phone")).devices[0].id;
      await apiReq("phone/manage",{id:devId,action:"approve_both"});

      const viewA=await sync();
      expect(viewA.work_id).toBe("projA");
      expect(viewA.works?.map(w=>w.id)).toEqual(["projA","projB"]);
      expect(viewA.works?.some(w=>w.id==="projC")).toBe(false);

      // 1) Gemini (weak-readonly) is visible when opted in: single @, multi-@, solo, and plan launch
      const actions=viewA.collaboration!.actions;
      expect(actions.some(a=>a.kind==="message" && a.title==="哈基咪" && a.weakReadOnly)).toBe(true);
      const multiAction=actions.find(a=>a.kind==="roundtable_message")!;
      expect(multiAction.options).toEqual(["Codex","克小姐","哈基咪（非强只读）"]);
      const soloGemini=actions.find(a=>a.kind==="solo_message" && a.title==="哈基咪 单间")!;
      expect(soloGemini).toBeTruthy();

      // 2) Multi-@ roundtable message dispatches both selected members in order
      codex.enqueue({kind:"text_delta",text:"Codex 圆桌收到"});
      gemini.enqueue({kind:"text_delta",text:"哈基咪圆桌收到"});
      const multiRes=await call("/submit",{ticket:viewA.collaboration!.ticket,key:multiAction.key,text:"一起看看",targets:[0,2]});
      expect(multiRes.code).toBe(200);
      expect(JSON.parse(multiRes.text).receipt).toBe("queued");
      await vi.waitFor(()=>expect(codex.calls).toHaveLength(1));
      await vi.waitFor(()=>expect(gemini.calls).toHaveLength(1));

      // 3) Solo room message dispatches into gemini solo room and appears in solo_rooms
      const viewA2=await sync();
      const soloKey=viewA2.collaboration!.actions.find(a=>a.kind==="solo_message" && a.title==="哈基咪 单间")!.key;
      gemini.enqueue({kind:"text_delta",text:"哈基咪单间回复摘要"});
      expect((await call("/submit",{ticket:viewA2.collaboration!.ticket,key:soloKey,text:"单间检查一下"})).code).toBe(200);
      await vi.waitFor(()=>expect(gemini.calls).toHaveLength(2));
      expect(store.listMessages("projA","gemini").some(m=>m.content_md.includes("单间检查一下"))).toBe(true);
      const viewA3=await sync();
      const gemSolo=viewA3.solo_rooms?.find(r=>r.agent==="gemini");
      expect(gemSolo?.events.some(e=>e.text.includes("哈基咪单间回复摘要"))).toBe(true);

      // 4) Phone launches task-plan execution (deduplicated against double tap, never full_access)
      const launch=viewA3.launch!;
      expect(launch.canWrite).toBe(true);
      expect(launch.members.map(m=>m.id)).toEqual(["codex","claude","gemini"]);
      codex.enqueue({kind:"text_delta",text:"步骤一完成\n```myai-action\n"+JSON.stringify({plan_proposal:{kind:"complete",step:1,reason:"已完成并核对"}})+"\n```"});
      const startCmd={action:"start",launch_id:launch.launch_id,member:0,steps:[0,1],write:true};
      const taps=await Promise.all([call("/control",startCmd),call("/control",startCmd)]);
      expect(taps.map(t=>t.code).sort()).toEqual([200,409]);
      await vi.waitFor(()=>expect(codex.calls).toHaveLength(2));
      expect(codex.calls[1]).toMatchObject({accessMode:"write",fullAccess:false});
      const viewRunning=await sync();
      expect(viewRunning.execution?.step).toBe(1);
      expect(viewRunning.launch).toBeNull();

      // 5) Multi-work switching allows projB and blocks unauthorized projC
      expect((await call("/switch",{work_id:"projC"})).code).toBe(403);
      expect((await call("/switch",{work_id:"projB"})).code).toBe(200);
      const viewB=await sync();
      expect(viewB.work_id).toBe("projB");
      expect(viewB.title).toBe("项目B");
      expect(viewB.works?.find(w=>w.id==="projB")?.active).toBe(true);
    } finally {
      await service.close();
      store.close();
      rmSync(dir,{recursive:true,force:true});
    }
  },15_000);

  it.skipIf(!openssl)("shows folder basenames for duplicate titles, exposes solo decision & ask_peer/handoff approvals on phone, and blocks perm_* cards",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"myai-phone-solo-"));
    const workspaceA=join(dir,"AlphaProj");
    const workspaceB=join(dir,"BetaProj");
    mkdirSync(workspaceA);
    mkdirSync(workspaceB);
    const config=await loadConfig(new URL("../../../config.example.json",import.meta.url));
    config.dataDir=join(dir,"private");
    mkdirSync(config.dataDir);
    addPresets(config);
    config.agents.codex={...config.agents.codex!,enabled:true,label:"Codex"};
    config.agents.claude={...config.agents.claude!,enabled:true,label:"克小姐"};
    config.server.port=0;
    const store=new Store(":memory:");
    const codex=new MockDriver(),claude=new MockDriver(),api=new MockDriver();
    const runner=new Runner(store,{
      codex:{adapter:codex,label:"Codex",scratchDir:dir},
      claude:{adapter:claude,label:"克小姐",scratchDir:dir},
    });
    const service=desktop({config,store,runner,drivers:{codex,claude,gemini:api,deepseek:api,kimi:api},
      staticDir:dir,readerNetwork:{loopbackOnly:true,tlsDir:dir}});
    try {
      prepareReader(dir);
      const local=await service.listen();
      store.createWork({id:"wA",title:"新工作",members:["codex","claude"],write_policy:"workspace_write",root_path:workspaceA});
      store.createWork({id:"wB",title:"新工作",members:["codex","claude"],write_policy:"read_only",root_path:workspaceB});
      const apiReq=async(route:string,body?:object)=>{
        const response=await fetch("http://127.0.0.1:"+local.port+"/api/"+route,{method:body?"POST":"GET",
          headers:{"X-MyAI-Token":service.token,"Content-Type":"application/json"},body:JSON.stringify(body)});
        expect(response.status).toBe(200);
        return response.json();
      };
      const listenPort=await port();
      const {link}=await apiReq("phone/invite",{
        work_id:"wB",work_ids:["wB","wA"],roundtable:true,solo:true,quota:false,address,port:listenPort,
      });
      const {origin,hash}=new URL(link),ca=readFileSync(join(dir,"cert.pem"));
      const token=new URLSearchParams(hash.slice(1)).get("pair");
      const cookie=(await send(origin,ca,"/pair",{name:"审批手机",token})).cookie.split(";")[0]!;
      const call=(route:string,body:object)=>send(origin,ca,route,body,cookie);
      const sync=async()=>JSON.parse((await call("/sync",{cursor:""})).text).view as PhoneView;
      const devId=(await apiReq("phone")).devices[0].id;
      await apiReq("phone/manage",{id:devId,action:"approve_chat"});

      // 1) Claude solo room in wA produces an ask_peer card (with local path in question) + permission_denied card
      const m1=store.addMessage({work_id:"wA",room:"claude",sender_kind:"human",sender_id:"human",content_md:"评估一下计算方案",intent:"normal"});
      claude.enqueue({kind:"text_delta",text:"需要转给 Codex 单间\n```myai-action\n"+JSON.stringify({
        ask_peer:{target:"codex",reason:"重计算交由 Codex 单间",question:"检查 C:\\secret\\demo\\main.py 的数值收敛",recommended_room:"solo"},
      })+"\n```"});
      await runner.dispatch({work_id:"wA",room:"claude",agent_id:"claude",trigger_msg_id:m1.id,access_mode:"read"}).done;

      const mPerm=store.addMessage({work_id:"wA",room:"claude",sender_kind:"human",sender_id:"human",content_md:"运行写命令",intent:"normal"});
      claude.enqueue({kind:"permission_denied",text:"bash blocked"},{kind:"final_text",text:""});
      await runner.dispatch({work_id:"wA",room:"claude",agent_id:"claude",trigger_msg_id:mPerm.id,access_mode:"read"}).done;

      // From wB, works list exposes distinct folder basenames (never full path) + pending badge on wA
      const viewB=await sync();
      expect(viewB.folder).toBe("BetaProj");
      expect(viewB.works).toEqual([
        {id:"wB",title:"新工作",folder:"BetaProj",active:true},
        {id:"wA",title:"新工作",folder:"AlphaProj",active:false,pending:1},
      ]);
      expect(JSON.stringify(viewB)).not.toContain(workspaceA);

      // 2) Switch to wA: ask_peer card is visible with masked path; perm_* card is strictly excluded
      expect((await call("/switch",{work_id:"wA"})).code).toBe(200);
      const viewA=await sync();
      expect(viewA.folder).toBe("AlphaProj");
      const actionsA=viewA.collaboration!.actions;
      expect(actionsA.some(a=>a.title.includes("权限") || a.options?.some(o=>o.includes("完全权限")))).toBe(false);
      const askCard=actionsA.find(a=>a.kind==="approval" && a.solo && a.title.includes("派单审批"))!;
      expect(askCard).toBeTruthy();
      expect(askCard.detail).toContain("[路径]");
      expect(askCard.detail).not.toContain("C:\\secret");

      // Approve option 0 ("派到 @Codex 单间") from phone -> dispatches Codex in codex solo room (no fullAccess)
      codex.enqueue({kind:"text_delta",text:"Codex 单间收到派单"});
      const approveRes=await call("/submit",{ticket:viewA.collaboration!.ticket,key:askCard.key,option:0});
      expect(approveRes.code).toBe(200);
      expect(JSON.parse(approveRes.text).receipt).toBe("queued");
      await vi.waitFor(()=>expect(codex.calls).toHaveLength(1));
      expect(codex.calls[0]).toMatchObject({fullAccess:false});
      expect(store.listMessages("wA","codex").some(m=>m.content_md.includes("重计算交由 Codex 单间"))).toBe(true);

      // 3) Solo-room decision_card & handoff_to_main both work from phone and sync with desktop
      const m2=store.addMessage({work_id:"wA",room:"claude",sender_kind:"human",sender_id:"human",content_md:"选定方案",intent:"normal"});
      claude.enqueue({kind:"text_delta",text:"请拍板\n```myai-action\n"+JSON.stringify({
        question:{mode:"important",question:"单间里采用哪种网格？"},
        choices:[{id:"fine",label:"加密网格"},{id:"coarse",label:"粗网格"}],
      })+"\n```"});
      await runner.dispatch({work_id:"wA",room:"claude",agent_id:"claude",trigger_msg_id:m2.id,access_mode:"read"}).done;

      const m3=store.addMessage({work_id:"wA",room:"claude",sender_kind:"human",sender_id:"human",content_md:"同步结论",intent:"normal"});
      claude.enqueue({kind:"text_delta",text:"整理完毕\n```myai-action\n"+JSON.stringify({
        dispatches:[
          {handoff_to_main:{summary:"单间实验已完成，结果收敛。"}},
          {ask_peer:{target:"codex",reason:"独立核对",question:"复核残差"}},
        ],
      })+"\n```"});
      await runner.dispatch({work_id:"wA",room:"claude",agent_id:"claude",trigger_msg_id:m3.id,access_mode:"read"}).done;

      const viewA2=await sync();
      const soloQ=viewA2.collaboration!.actions.find(a=>a.kind==="answer" && a.solo)!;
      expect(soloQ.title).toContain("克小姐 单间 · 询问");
      claude.enqueue({kind:"text_delta",text:"收到加密网格选择"});
      expect(JSON.parse((await call("/submit",{ticket:viewA2.collaboration!.ticket,key:soloQ.key,option:0})).text).receipt).toBe("queued");
      await vi.waitFor(()=>expect(claude.calls).toHaveLength(5));

      const viewA3=await sync();
      const handoffCard=viewA3.collaboration!.actions.find(a=>a.kind==="approval" && a.solo && a.title.includes("发到圆桌"))!;
      expect(handoffCard).toBeTruthy();
      const second=viewA3.collaboration!.actions.find(a=>a.kind==="approval" && a.detail?.includes("复核残差"));
      expect(second).toBeTruthy();
      expect(second!.key).not.toBe(handoffCard.key);
      expect(JSON.parse((await call("/submit",{ticket:viewA3.collaboration!.ticket,key:handoffCard.key,option:0})).text).receipt).toBe("queued");
      expect(store.listMessages("wA","main").some(m=>m.content_md.includes("单间实验已完成，结果收敛。"))).toBe(true);
    } finally {
      await service.close();
      store.close();
      rmSync(dir,{recursive:true,force:true});
    }
  },15_000);
});
