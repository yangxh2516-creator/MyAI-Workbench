import {createServer,type Server} from "node:https";
import type {IncomingMessage,ServerResponse} from "node:http";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import type {Duplex} from "node:stream";
import {z} from "zod";
import type {ApiRequest,PhoneStatus,PhoneScope,WebSocketEvent} from "@myai/shared/contracts";
import type {PhoneCommand,PhoneExecution,PhonePlanLaunch,PhoneView,PhoneSubmission,PhoneReceipt} from "@myai/shared/phone";
import {endpoint,phoneCertificate,phoneTlsDir,privateAddress,privateInterfaces} from "./network.ts";
import {PhoneSessions} from "./sessions.ts";

const pair=z.strictObject({token:z.string().regex(/^[\w-]{43}$/),
  name:z.string().trim().min(1).max(36).regex(/^[\p{L}\p{N}\p{M}\s()._'-]+$/u).transform(v=>v.replace(/\s+/g," "))});
const sync=z.strictObject({cursor:z.string().regex(/^(?:[\w-]{43})?$/)});
const switchBody=z.strictObject({work_id:z.string().trim().min(1).max(120)});
const command=z.discriminatedUnion("action",[
  z.strictObject({control_id:z.uuid(),action:z.literal("pause")}),
  z.strictObject({control_id:z.uuid(),action:z.literal("resume")}),
  z.strictObject({control_id:z.uuid(),action:z.literal("stop")}),
  z.strictObject({
    launch_id:z.string().regex(/^[\w-]{43}$/),
    action:z.literal("start"),
    member:z.int().min(0).max(49),
    steps:z.array(z.int().min(0).max(50)).min(1).max(24).refine(a=>new Set(a).size===a.length),
    write:z.boolean().optional(),
  }),
]);
const submit=z.strictObject({ticket:z.string().regex(/^[\w-]{43}$/),key:z.string().regex(/^[\w-]{43}$/),
  option:z.int().min(0).max(49).optional(),
  targets:z.array(z.int().min(0).max(49)).min(1).max(20).refine(a=>new Set(a).size===a.length).optional(),
  text:z.string().trim().min(1).max(2000)
    .refine(t=>!(/myai-attachment:|myai-action|\x00/i.test(t))).optional()})
  .refine(v=>(v.text===undefined)!==(v.option===undefined))
  .refine(v=>v.targets===undefined || v.text!==undefined);
const cookieName="__Host-MyAIReader";
const contentTypes=[
  ["/","reader/index.html","text/html; charset=utf-8"],
  ["/reader-worker.js","reader/reader-worker.js","text/javascript; charset=utf-8"],
  ["/reader.js","reader/reader.js","text/javascript; charset=utf-8"],
  ["/reader.css","reader/reader.css","text/css; charset=utf-8"],
  ["/reader.webmanifest","reader/reader.webmanifest","application/manifest+json"],
  ["/icon-192.png","mobile/icon-192.png","image/png"],
  ["/icon-512.png","mobile/icon-512.png","image/png"],
  ["/apple-touch-icon.png","mobile/apple-touch-icon.png","image/png"],
] as const;
function send(res:ServerResponse,status:number,body:unknown={}) {
  if(res.destroyed || res.writableEnded) return;
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8"});
  res.end(JSON.stringify(body));
}
async function jsonBody(req:IncomingMessage,limit=1024) {
  if(req.headers["content-type"]!=="application/json" || req.headers["content-encoding"]) return null;
  let text="";
  for await(const part of req.setEncoding("utf8")){
    text+=part;
    if(text.length>limit) return null;
  }
  try {return JSON.parse(text);} catch {return null;}
}
export interface PhoneSource {
  exists:(work:string)=>boolean;
  onActivity?:(event:Extract<WebSocketEvent,{type:"phone_activity"}>)=>void;
  project:(scope:PhoneScope & {control?:boolean;collaborate?:boolean})=>PhoneView|undefined;
  submit?:(work:string,input:PhoneSubmission,grant:{roundtable:boolean;solo:boolean;allowWeak:boolean})=>Promise<PhoneReceipt>;
  control?:(work:string,input:Extract<PhoneCommand,{control_id:string}>)=>PhoneExecution|null;
  startPlan?:(work:string,input:{launch:PhonePlanLaunch;member:number;steps:number[];write:boolean;allowWeak:boolean})=>PhoneExecution|null;
}
export type ReaderNetwork={tlsDir?:string;loopbackOnly?:boolean};
type Active={server:Server;address:string;origin:string;expires:number;sockets:Set<Duplex>;timer:NodeJS.Timeout};

// Intentionally a separate listener and a closed asset set. Never delegate
// requests to the desktop router, its SPA fallback, file tools or socket.
export class PhoneGateway {
  private readonly sessions=new PhoneSessions();
  private readonly dir:string;
  private readonly interfaces:typeof privateInterfaces;
  private active?:Active;
  private lastActivity="";
  activity() {
    const {invite,devices}=this.sessions.status();
    const pending=devices.filter(x=>x.state==="pending");
    return {type:"phone_activity" as const,active:!!this.active,
      work_id:pending[0]?.work_id??invite?.work_id??devices[0]?.work_id??null,
      approved:devices.length-pending.length,pending:pending.length,
      ...(devices.some(d=>d.collaborate)?{collaborators:devices.filter(d=>d.collaborate).length}:{}),
      ...(devices.some(d=>d.control)?{controllers:devices.filter(d=>d.control).length}:{})};
  }
  private report() {
    const info=this.activity();
    const signature=JSON.stringify(info);
    if(this.lastActivity!==signature) {
      this.lastActivity=signature;
      this.source.onActivity?.(info);
    }
  }
  private starting=false;
  private epoch=0;
  private stopped=false;
  private changes=new Map<string,NodeJS.Timeout>();
  private limits=new Map<string,{since:number;n:number}>();
  private draining=new Set<Promise<void>>();
  constructor(private source:PhoneSource,private webRoot:string|null,options:ReaderNetwork={}) {
    this.dir=options.tlsDir??phoneTlsDir;
    this.interfaces=options.loopbackOnly ? ()=>[{address:"127.0.0.1",label:"Loopback"}] : privateInterfaces;
  }
  status():PhoneStatus {
    const tls=phoneCertificate(this.dir);
    return {origin:this.active?.origin??null,address:this.active?.address??null,
      addresses:this.interfaces(),tls_dir:this.dir,problem:tls.problem??null,
      certificate:tls.leaf?(tls.hostname||"IP")+" · "+tls.leaf.validTo:null,...this.sessions.status()};
  }
  private current(address:string) {return this.interfaces().some(item=>item.address===address);}
  async invite(input:ApiRequest<"phoneInvite">) {
    if(this.stopped || this.starting) throw new Error("共享状态正在变化，请稍后再试。");
    const workIds=input.work_ids?.length ? [...new Set([input.work_id,...input.work_ids])] : [input.work_id];
    if(workIds.some(w=>!this.source.exists(w)) || !this.current(input.address)) throw new Error("工作或本机私网地址已失效。");
    if(this.active && (this.active.address!==input.address || Number(new URL(this.active.origin).port)!==input.port))
      throw new Error("更换网络前，请先关闭现有共享。");
    if(!this.active) {
      this.starting=true;
      try {await this.listen(input,this.epoch);} finally {this.starting=false;}
    }
    if(!this.active || this.stopped) throw new Error("共享已取消。");
    const {origin}=this.active;
    if(workIds.some(w=>!this.source.exists(w))) throw new Error("工作已删除。");
    const token=this.sessions.invite({...input,...(input.work_ids?.length ? {work_ids:workIds} : {})});
    this.report();
    return {status:this.status(),link:origin+"/#pair="+token};
  }
  manage({id,action}:ApiRequest<"phoneManage">) {
    this.sessions.manage(id,action);
    this.report();
    return this.status();
  }
  removeWork(work:string) { this.sessions.forget(work); }
  notify(work:string) {
    if(!this.active || this.changes.has(work)) return;
    // Coalesce bursts of changes. Never stream raw desktop events.
    this.changes.set(work,setTimeout(()=>{
      this.changes.delete(work);
      this.sessions.changed(work);
    },240).unref());
  }
  private async listen({address,port}:ApiRequest<"phoneInvite">,epoch:number) {
    const tls=await endpoint(this.dir,address,port);
    if(this.epoch!==epoch || !this.current(address)) throw new Error("共享已取消或网络已切换。");
    const assets=new Map<string,{mime:string;body:Buffer}>();
    try {
      if(!this.webRoot) throw new Error();
      for(const [url,file,mime] of contentTypes) assets.set(url,{mime,body:readFileSync(join(this.webRoot,file))});
    } catch {throw new Error("未找到手机端资源，请先完成前端构建。");}
    const host=new URL(tls.origin).host;
    const sockets=new Set<Duplex>();
    const server=createServer({key:tls.key,cert:tls.cert,minVersion:"TLSv1.2",handshakeTimeout:8000,
      requestTimeout:10_000,headersTimeout:8000,maxHeaderSize:8192},(req,res)=>{
      res.setHeader("Cache-Control","private, no-store");
      res.setHeader("Content-Security-Policy","default-src 'none'; img-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      res.setHeader("X-Content-Type-Options","nosniff");
      // WebKit redacts Origin on same-origin POST with no-referrer.
      // Never disclose a referrer off-site. The QR secret lives only in the fragment.
      res.setHeader("Referrer-Policy","same-origin");
      res.setHeader("Permissions-Policy","camera=(), microphone=(), geolocation=()");
      res.setHeader("Cross-Origin-Resource-Policy","same-origin");
      const ip=req.socket.remoteAddress??"";
      if(this.active?.server!==server || this.epoch!==epoch || req.headers.host!==host ||
         !(privateAddress(ip) || (address==="127.0.0.1" && ip===address)) ||
         (req.headers.origin && req.headers.origin!==tls.origin) || Date.now()>=tls.expires) return send(res,403);
      const path=req.url??"";
      const asset=assets.get(path);
      if(req.method==="GET" && asset) {
        res.writeHead(200,{"Content-Type":asset.mime,"X-MyAI-Shell":"1"});res.end(asset.body);return;
      }
      if(req.method!=="POST" || !["/pair","/sync","/leave","/control","/submit","/switch"].includes(path)) return send(res,404);
      if(req.headers.origin!==tls.origin || req.headers["x-myai-reader"]!=="1") return send(res,403);
      if(!this.take(ip,path)) return send(res,429);
      void this.request(req,res,path,epoch).catch(()=>send(res,400));
    });
    server.maxConnections=64;
    server.keepAliveTimeout=5000;
    server.on("connection",socket=>{sockets.add(socket);socket.once("close",()=>sockets.delete(socket));});
    server.on("upgrade",(_req,socket)=>socket.destroy());
    await new Promise<void>((ok,fail)=>{
      const failed=()=>fail(new Error("无法启动手机共享端口，请检查本机地址和端口占用。"));
      server.once("error",failed);
      server.listen({host:address,port,exclusive:true},()=>{
        server.off("error",failed);
        server.on("error",()=>{if(this.active?.server===server) void this.stop();});
        if(this.epoch!==epoch || !this.current(address)) {
          server.close();server.closeAllConnections();fail(new Error("共享启动已取消。"));return;
        }
        const timer=setInterval(()=>{
          const {invite,devices}=this.sessions.status();
          if((!invite && !devices.length) || Date.now()>=tls.expires || !this.current(address)) void this.stop();
          else this.report();
        },2000).unref();
        this.active={server,address,origin:tls.origin,expires:tls.expires,timer,sockets};
        ok();
      });
    });
  }
  private take(ip:string,path:string) {
    const now=Date.now(),key=ip+path;
    for(const [k,v] of this.limits) if(now-v.since>=60_000) this.limits.delete(k);
    if(!this.limits.has(key)){
      if(this.limits.size>=512) return false;
      this.limits.set(key,{since:now,n:0});
    }
    return ++this.limits.get(key)!.n<=(path==="/sync"?180:16);
  }
  private async request(req:IncomingMessage,res:ServerResponse,path:string,epoch:number) {
    const body=await jsonBody(req,path==="/submit"?8192:1024);
    if(!this.active || this.epoch!==epoch) return send(res,401);
    const prefix=cookieName+"=";
    const cookie=(req.headers.cookie??"").split(/;\s*/).find(s=>s.startsWith(prefix))?.slice(prefix.length)??"";
    const setCookie=(token:string)=>res.setHeader("Set-Cookie",prefix+token+
      "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="+(token?28920:0));
    if(path==="/pair") {
      const {token,name}=pair.parse(body);
      const result=this.sessions.pair(token,name);
      if(!result) return send(res,410);
      if(cookie) this.sessions.logout(cookie);
      setCookie(result.cookie);this.report();
      return send(res,200,{code:result.code,expires_at:result.expires_at});
    }
    if(path==="/leave") {
      this.sessions.logout(cookie);setCookie("");this.report();return send(res,200);
    }
    if(path==="/switch") {
      const {work_id}=switchBody.parse(body);
      if(!this.source.exists(work_id)) return send(res,404);
      const switched=this.sessions.switchWork(cookie,work_id);
      if(switched===undefined) return send(res,401);
      if(!switched) return send(res,403);
      return send(res,200,{work_id});
    }
    if(path==="/submit") {
      const input=submit.parse(body);
      const grant=this.sessions.consumeGrant(cookie,input.ticket,input.key);
      if(grant===undefined || !this.source.submit) return send(res,403);
      if(!grant || !this.source.exists(grant.work)) return send(res,409);
      try {
        const receipt=await this.source.submit(grant.work,input,grant);
        return send(res,200,{ticket:input.ticket,receipt});
      } catch {return send(res,409);}
    }
    if(path==="/control") {
      const input=command.parse(body);
      if(input.action==="start") {
        const grant=this.sessions.launcher(cookie,input.launch_id);
        if(!grant || !this.source.startPlan) return send(res,403);
        if(!grant.launch) return send(res,409);
        const result=this.source.startPlan(grant.work,{
          launch:grant.launch,member:input.member,steps:input.steps,write:!!input.write,allowWeak:grant.allowWeak,
        });
        return result ? send(res,200,{execution:result}) : send(res,409);
      }
      const grant=this.sessions.controller(cookie,input.control_id);
      if(!grant || !this.source.control) return send(res,403);
      if(!grant.current) return send(res,409);
      // No await between checking the device grant and consuming the nonce.
      const result=this.source.control(grant.work,input);
      return result ? send(res,200,{execution:result}) : send(res,409);
    }
    const {cursor}=sync.parse(body);
    const respond=(wait:boolean)=>{
      if(res.destroyed || res.writableEnded) return;
      try {
        const result=this.sessions.sync(cookie,cursor,this.source.project);
        if(result==="closed") return send(res,401);
        if(result==="pending") return send(res,202,this.sessions.pending(cookie));
        if(wait && !result.full && !Object.keys(result.view).length) {
          const cancel=this.sessions.wait(cookie,reason=>{
            if(reason==="closed") send(res,401);
            else respond(false);
          });
          res.once("close",cancel);
          return;
        }
        send(res,200,result);
      } catch {send(res,503);}
    };
    respond(true);
  }
  async stop() {
    this.epoch++;
    this.sessions.forget();
    for(const timer of this.changes.values()) clearTimeout(timer);
    this.changes.clear();
    this.limits.clear();
    const active=this.active;
    this.active=undefined;
    if(active){
      this.report();
      clearInterval(active.timer);
      const closed=new Promise<void>(resolve=>{
        const force=setTimeout(()=>{for(const socket of active.sockets) socket.destroy();},500);
        active.server.close(()=>{clearTimeout(force);resolve();});
        active.server.closeIdleConnections();
      });
      this.draining.add(closed);
      void closed.then(()=>this.draining.delete(closed));
    }
    await Promise.all(this.draining);
  }
  shutdown(){this.stopped=true;return this.stop();}
}
