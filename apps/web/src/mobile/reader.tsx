import {useEffect,useRef,useState} from "react";
import {Laptop,ShieldCheck,WifiOff} from "lucide-react";
import type {PhoneCommand,PhonePatch,PhoneSubmission,PhoneView as View} from "@myai/shared/phone";
import {PhoneView} from "./PhoneView.tsx";
import "./reader.css";

// Do not persist the invitation, device cookie, or snapshots in JS storage.
const invitation=new URLSearchParams(location.hash.slice(1)).get("pair");
if(location.hash || location.search) history.replaceState(null,"","/");
// A timestamp is the only persisted application data. Clear it on each
// new invitation, sign-out and known revocation, and tolerate blocked storage.
const stamp="myai.reader.lastSync";
function lastSync(value?:string) {
  try {
    if(value!==undefined) value?localStorage.setItem(stamp,value):localStorage.removeItem(stamp);
    return localStorage.getItem(stamp)??"";
  } catch {return "";}
}
if(invitation)lastSync("");
if("serviceWorker" in navigator) void navigator.serviceWorker.register("/reader-worker.js",{updateViaCache:"none"}).catch(()=>{});
type State="join"|"connecting"|"pending"|"ready"|"offline"|"expired"|"closed"|"leaving";
async function post(path:string,body:object,controller:AbortController) {
  const timer=setTimeout(()=>controller.abort(),20_000);
  try {
    const response=await fetch(path,{method:"POST",credentials:"same-origin",mode:"same-origin",cache:"no-store",redirect:"error",
      headers:{"Content-Type":"application/json","X-MyAI-Reader":"1"},body:JSON.stringify(body),signal:controller.signal});
    // fetch resolves at the headers. A dropped private link can still stall the body.
    const data=response.ok && path!=="/leave" ? await response.json() : undefined;
    if(controller.signal.aborted)throw Error("Interrupted");
    return {status:response.status,ok:response.ok,data};
  } finally {clearTimeout(timer);}
}
export function Reader() {
  const [state,setState]=useState<State>(invitation?"join":"connecting");
  const [name,setName]=useState("我的手机");
  const [code,setCode]=useState("");
  const [error,setError]=useState("");
  const [receipt,setReceipt]=useState("");
  const [sending,setSending]=useState(false);
  const operation=useRef<AbortController|undefined>(undefined);
  const spent=useRef<string>("");
  useEffect(()=>()=>operation.current?.abort(),[]);
  const [seen,setSeen]=useState(()=>lastSync());
  const [view,setView]=useState<View>();
  const [turn,setTurn]=useState(0);
  const control=useRef<AbortController|undefined>(undefined);
  const running=useRef(!invitation);
  const sync=()=>{running.current=true;setTurn(n=>n+1);};
  useEffect(()=>{
    if(!running.current)return;
    let cancelled=false;
    let cached:View|undefined;
    let cursor="",failures=0;
    let timer:ReturnType<typeof setTimeout>;
    let request:AbortController|undefined;
    function stop(){
      cancelled=true;request?.abort();clearTimeout(timer);
    }
    function retry(ms:number) {if(!cancelled && running.current)timer=setTimeout(()=>void poll(),ms);}
    async function poll(){
      if(!running.current||cancelled)return;
      try {
        request=new AbortController();
        const response=await post("/sync",{cursor},request);
        if(cancelled||!running.current)return;
        if([401,403,410].includes(response.status)) {
          lastSync("");running.current=false;cached=undefined;setView(undefined);setCode("");setState("closed");return;
        }
        if(response.status===202){
          setCode(response.data.code);setState("pending");return retry(1500);
        }
        if(!response.ok) throw Error();
        const data=response.data as PhonePatch;
        if(!cached && !data.full) throw Error();
        cached={...(data.full?{}:cached),...data.view} as View;
        cursor=data.cursor;
        failures=0;
        setView(cached);setState("ready");setCode("");
        const stamp=new Date().toLocaleString("zh-CN",{hour12:false});
        lastSync(stamp);setSeen(stamp);
        retry(950);
      }catch {
        if(cancelled||!running.current)return;
        cached=undefined;cursor="";setView(undefined);setState("offline");
        retry(Math.min(15000,1000*2**Math.min(4,failures++)));
      }
    }
    function reconnect(){if(running.current&&!document.hidden){stop();sync();}}
    function offline(){
      if(!running.current)return;
      stop();setState("offline");setView(undefined);setCode("");
      // Some private network changes have no matching browser online event.
      timer=setTimeout(reconnect,1500);
    }
    function hide(){if(running.current){stop();setView(undefined);setCode("");setState("connecting");}}
    function visibility(){if(document.hidden)hide();else reconnect();}
    window.addEventListener("online",reconnect);
    window.addEventListener("offline",offline);
    window.addEventListener("pagehide",hide);
    window.addEventListener("pageshow",reconnect);
    document.addEventListener("visibilitychange",visibility);
    if(document.hidden)hide();else void poll();
    return ()=>{
      stop();window.removeEventListener("online",reconnect);window.removeEventListener("offline",offline);
      window.removeEventListener("pagehide",hide);window.removeEventListener("pageshow",reconnect);
      document.removeEventListener("visibilitychange",visibility);
    };
  },[turn]);
  async function sendCommand(command:PhoneCommand) {
    if(operation.current || !running.current || state!=="ready")return;
    if(command.action==="start" ? view?.launch?.launch_id!==command.launch_id : view?.execution?.control_id!==command.control_id)return;
    const request=new AbortController();
    operation.current=request;
    setSending(true);setReceipt("");
    try {
      const result=await post("/control",command,request);
      const reply=result.data?.execution;
      if(result.status===403){setReceipt("设备没有控制权限，请在电脑上检查授权。");return;}
      if(result.status===409){setReceipt("执行状态已变化，请核对最新进度。");return;}
      if(command.action==="start") {
        if(!result.ok || !reply || typeof reply.control_id!=="string")throw Error();
        setReceipt("电脑已启动任务树执行。");
      } else {
        if(!result.ok || !reply || typeof reply.control_id!=="string" || reply.control_id===command.control_id)throw Error();
        if(command.action==="stop" && reply.state==="stopped") {
          setReceipt(reply.stopping?"电脑已取消后续步骤，当前运行尚未确认结束。":"电脑已停止计划。");
        } else if(command.action==="pause" && reply.hold) setReceipt("电脑已暂停后续步骤，本步不会被中断。");
        else if(command.action==="resume" && reply.state==="stopped")setReceipt("未能恢复，请回电脑查看停止原因。");
        else if(command.action==="resume" && !reply.hold && ["waiting","running"].includes(reply.state))
          setReceipt(reply.state==="waiting"?"电脑已解除暂停，仍需人类核验。":"电脑已恢复计划。");
        else throw Error();
      }
    } catch {
      setReceipt("未收到电脑确认，结果未知。请核对最新进度后再操作。");
    } finally {
      operation.current=undefined;setSending(false);
      if(running.current)sync();
    }
  }
  async function switchWork(workId:string) {
    if(operation.current || !running.current || state!=="ready" || view?.work_id===workId)return;
    const request=new AbortController();
    operation.current=request;
    setSending(true);setReceipt("");
    try {
      const result=await post("/switch",{work_id:workId},request);
      if(result.status===403){setReceipt("该项目未授权给此设备。");return;}
      if(!result.ok)throw Error();
    } catch {
      setReceipt("切换项目失败，请稍后重试。");
    } finally {
      operation.current=undefined;setSending(false);
      if(running.current)sync();
    }
  }
  async function submit(input:PhoneSubmission) {
    if(operation.current || !running.current || state!=="ready" ||
       input.ticket!==view?.collaboration?.ticket || spent.current===input.ticket)return;
    spent.current=input.ticket;
    const request=new AbortController();
    operation.current=request;
    setSending(true);setReceipt("");
    try {
      const result=await post("/submit",input,request);
      if(result.status===403){setReceipt("没有圆桌协作权限，请在电脑上检查授权。");return;}
      if(result.status===409){setReceipt("请求已变化或已处理，请核对电脑上的最新状态。");return;}
      if(result.status===429){setReceipt("操作过于频繁，请稍后再试。");return;}
      if(result.status===400){setReceipt("内容不符合要求。请使用纯文本，不要包含附件或操作指令。");return;}
      if(!result.ok || result.data?.ticket!==input.ticket)throw Error();
      switch(result.data.receipt) {
        case "queued":setReceipt("电脑已收到，等待成员回复。");break;
        case "accepted":setReceipt("当前运行已接收补充。");break;
        case "saved":setReceipt("电脑已保存决定。");break;
        default:throw Error();
      }
    } catch {
      setReceipt("送达结果未知，没有自动重发。请先在电脑核对。");
    } finally {
      operation.current=undefined;setSending(false);
      if(running.current)sync();
    }
  }
  async function join(){
    if(control.current || !invitation || !name.trim())return;
    setError("");setState("connecting");
    try {
      control.current=new AbortController();
      const result=await post("/pair",{name:name.trim(),token:invitation},control.current);
      if(result.status===410){setState("expired");return;}
      if(!result.ok){setState("join");setError(result.status===429?"请求过多，请稍后再试。":result.status===400?
        "请用文字或数字填写设备名。":"连接被拒绝，请用系统浏览器重新扫描电脑上的二维码。");return;}
      setCode(result.data.code);setState("pending");sync();
    }catch{setError("连接未完成。请检查私网后再试，若二维码已使用，请在电脑上重新生成。");setState("join");}
    finally{control.current=undefined;}
  }
  async function leave(){
    if(control.current || operation.current)return;
    running.current=false;lastSync("");
    setTurn(n=>n+1);setState("leaving");setView(undefined);setCode("");
    try {
      control.current=new AbortController();
      const response=await post("/leave",{},control.current);
      if(!response.ok) throw Error();
      setError("");
    }catch {setError("未能确认撤销，请在电脑端撤销此设备。");}
    finally{control.current=undefined;setState("closed");}
  }
  if(state==="ready" && view)return <PhoneView local={view} remote={{seen,leave:()=>void leave(),
    receipt,sending,send:command=>void sendCommand(command),submit:input=>void submit(input),
    switchWork:workId=>void switchWork(workId),spent:spent.current}}/>;
  return <main className="phone-view reader">
    <div className="ph-head"><strong>MyAI</strong><small>手机连接</small></div>
    <div className="ph-page"><section>
      {state==="offline"?<WifiOff/>:state==="pending"?<ShieldCheck/>:<Laptop/>}
      {state==="join"?<form onSubmit={e=>{e.preventDefault();void join();}}>
        <h1>连接这台电脑</h1><p>默认只读。电脑可分别授权圆桌协作和计划控制。提权和人类核验仍需在电脑处理。</p>
        <label>设备名称<input required maxLength={36} value={name} onChange={e=>setName(e.target.value)}/></label>
        <button disabled={!name.trim()} type="submit">请求连接</button>
      </form>:state==="pending"?<>
        <h1>请在电脑上核对</h1>
        {code && <strong className="reader-code">{code}</strong>}
        <p>打开「任务树 → 手机连接」，核对设备和数字后点「允许此设备」。两分钟内有效。</p>
        <button onClick={()=>void leave()}>取消配对</button>
      </>:state==="offline"?<>
        <h1>电脑已离线或暂时无法连接</h1>
        <p>{seen?"上次同步 "+seen+"。":"还没有成功同步。"}正在自动重连，请确认电脑已唤醒，手机已接入同一 Wi-Fi 或获准的私网。</p>
        {receipt && <p role="status">{receipt}</p>}
        <button onClick={sync}>立即重连</button>
      </>:state==="closed"||state==="expired"?<>
        <h1>{state==="expired"?"二维码已使用或过期":"设备未连接"}</h1>
        <p>需要查看时，请在电脑的「任务树 → 手机连接」中生成新二维码，再用手机扫码。</p>
      </>:<h1>{state==="leaving"?"正在断开…":"正在连接电脑…"}</h1>}
      {error && <p role="alert">{error}</p>}
    </section></div>
  </main>;
}
