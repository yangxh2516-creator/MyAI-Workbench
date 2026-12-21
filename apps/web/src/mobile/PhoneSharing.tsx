import {useEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {QRCodeSVG} from "qrcode.react";
import {ShieldCheck,Smartphone,X} from "lucide-react";
import type {PhoneScope,PhoneStatus,Work,WebSocketEvent} from "@myai/shared/contracts";
import {api} from "../lib/api.ts";
import {useLang} from "../lib/i18n.tsx";
import "./sharing.css";

export function PhoneBanner({info,connected,work}:{info:Extract<WebSocketEvent,{type:"phone_activity"}>;connected:boolean;work?:Work}) {
  const en=useLang()==="en";
  const [manage,setManage]=useState<Work>();
  return <div className="share-banner">
    <Smartphone size={14}/><span role="status">{!connected?(en?"Phone access status unknown":"手机共享状态未知"):
      info.pending?(en?"Confirm on desktop · "+info.pending:"手机等你核对 · "+info.pending):
      info.controllers||info.collaborators?[info.controllers?(en?"Plan control · ":"计划控制 ")+info.controllers:"",
        info.collaborators?(en?"Collaboration · ":"圆桌协作 ")+info.collaborators:""].filter(Boolean).join(" · "):
      en?"Phone access · "+info.approved+" approved":"手机只读共享中 · 已授权 "+info.approved+" 台"}</span>
    {work && <button type="button" onClick={()=>setManage(work)}>{en?"Manage access":"管理共享"}</button>}
    {manage && <PhoneSharing work={manage} close={()=>setManage(undefined)}/>}
  </div>;
}

function workFolder(rootPath?:string|null) {
  if(!rootPath) return "";
  const leaf=rootPath.trim().split(/[\\/]+/).filter(Boolean).at(-1)??"";
  return /^[A-Za-z]:$/.test(leaf) ? "" : leaf;
}
function workLabel(w:Pick<Work,"title"> & {root_path?:string|null}) {
  const folder=workFolder(w.root_path);
  return folder && folder!==w.title ? `${folder} · ${w.title}` : w.title;
}

export function PhoneSharing({work,close}:{work:Pick<Work,"id"|"title"> & {root_path?:string|null};close:()=>void}) {
  const en=useLang()==="en";
  const ref=useRef<HTMLDialogElement>(null);
  const lock=useRef(false);
  const seq=useRef(0);
  const [status,setStatus]=useState<PhoneStatus>();
  const [qr,setQR]=useState<{id:string;link:string}>();
  const [busy,setBusy]=useState(false);
  const [controller,setController]=useState<string>();
  const [chatDevice,setChatDevice]=useState<string>();
  const [problem,showError]=useState("");
  const [lost,setLost]=useState(false);
  const [ip,setIp]=useState("");
  const [port,setPort]=useState("8443");
  const [roundtable,setChat]=useState(false);
  const [solo,setSolo]=useState(false);
  const [allowWeak,setAllowWeak]=useState(false);
  const [quota,setQuota]=useState(false);
  const [allWorks,setAllWorks]=useState<(Pick<Work,"id"|"title"> & {root_path?:string|null})[]>([]);
  const [selectedWorks,setSelectedWorks]=useState<string[]>([work.id]);
  const [now,setNow]=useState(Date.now);
  const active=!!status?.origin;
  const address=status?.address??ip;
  const ticket=status?.invite;
  const secs=(n:number)=>Math.max(0,Math.ceil((n-now)/1000));
  const summary=(scope:PhoneScope)=>[
    scope.work_ids && scope.work_ids.length>1 ? (en?`${scope.work_ids.length} works`:`${scope.work_ids.length} 个项目`) : null,
    en?"Plan & member status":"任务树与成员状态",
    scope.roundtable && (en?"Public excerpts":"圆桌摘要"),
    scope.solo && (en?"Solo rooms":"单间"),
    scope.allow_weak_readonly && (en?"Non-strict members":"含非强只读成员"),
    scope.quota && (en?"Quota & usage":"额度与用量"),
  ].filter(Boolean).join(" · ");
  async function refresh(){
    if(lock.current)return;
    const n=++seq.current;
    try {
      const [value,list]=await Promise.all([
        api.phoneStatus(),
        typeof api.listWorks==="function" ? api.listWorks().catch(()=>[]) : Promise.resolve([]),
      ]);
      if(n!==seq.current)return;
      setLost(false);setStatus(value);setNow(Date.now());
      if(Array.isArray(list) && list.length>0) {
        const items=list.map(w=>({id:w.id,title:w.title,root_path:w.root_path}));
        setAllWorks(items);
        setSelectedWorks(prev=>{
          const valid=prev.filter(id=>items.some(w=>w.id===id));
          return valid.includes(work.id) ? valid : [work.id,...valid];
        });
      }
      setIp(old=>value.addresses.some(item=>item.address===old)?old:
        value.addresses.length===1?value.addresses[0]!.address:"");
    } catch {if(n===seq.current)setLost(true);}
  }
  useEffect(()=>{
    const dialog=ref.current!;
    if(dialog.showModal) dialog.showModal();else dialog.open=true;
    void refresh();
    return ()=>{dialog.close?.();seq.current++;};
  },[]);
  useEffect(()=>{
    if(!active)return;
    const interval=setInterval(()=>void refresh(),1800);
    return ()=>clearInterval(interval);
  },[active]);
  async function change(fn:()=>Promise<PhoneStatus>) {
    if(lock.current)return;
    lock.current=true;seq.current++;setBusy(true);showError("");
    try {
      const value=await fn();
      setStatus(value);setNow(Date.now());setLost(false);
      if(!value.invite)setQR(undefined);
    } catch(e) {showError(e instanceof Error?e.message:en?"Try again":"操作失败，请重试");}
    finally {lock.current=false;setBusy(false);void refresh();}
  }
  function invite(){
    void change(async()=>{
      const workIds=[...new Set([work.id,...selectedWorks])];
      const result=await api.phoneInvite({
        work_id:work.id,
        ...(workIds.length>1 ? {work_ids:workIds} : {}),
        address,
        port:active?Number(new URL(status!.origin!).port):Number(port),
        roundtable,
        ...(solo ? {solo:true} : {}),
        ...(allowWeak ? {allow_weak_readonly:true} : {}),
        quota,
      });
      if(result.status.invite)setQR({id:result.status.invite.id,link:result.link});
      return result.status;
    });
  }
  const title=en?"Phone access":"手机连接";
  const pending=status?.devices.filter(device=>device.state==="pending")??[];
  const canInvite=address && status?.addresses.some(a=>a.address===address) && !status.problem &&
    (active || (Number.isInteger(+port) && +port>=1024 && +port<=65535));
  return createPortal(<dialog className="plan-dialog phone-sharing" ref={ref} aria-label={title}
    onCancel={e=>{e.preventDefault();if(!busy)close();}}>
    <header><Smartphone size={17}/><h2>{title}</h2>
      <small data-enabled={active&&!lost}>{lost?(en?"Unavailable":"状态未知"):!status?"…":active?(en?"On":"已开启"):(en?"Off":"未开启")}</small>
      <button type="button" disabled={busy} onClick={close} aria-label={en?"Close":"关闭"}><X size={17}/></button></header>
    {problem && <p role="alert" className="plan-caution">{problem}</p>}
    {lost && <p role="alert" className="plan-caution">{en?"Could not refresh access status.":"无法确认共享状态，请检查电脑端服务。"}
      <button onClick={()=>void refresh()}>{en?"Retry":"重试"}</button></p>}
    {!status&&!lost && <p role="status">{en?"Checking local configuration…":"正在检查本机配置…"}</p>}
    {status && <fieldset disabled={busy}>
      <h3>{workLabel(work)}</h3>
      <p>{en?"Read-only by default. Choose which works, solo rooms and members to share below. Blind answers and local files are never shared.":"默认仅分享当前工作且只读。可在下方按需勾选多项目切换、单间或非强只读成员。盲答和本机文件永不共享。"}</p>
      {active && <p className="share-origin">{status.origin} · {en?"Closing this window leaves sharing on.":"关闭窗口不会停止共享。"}</p>}
      {status.devices.slice().sort((a,b)=>Number(a.state==="approved")-Number(b.state==="approved")).map(device=>
        <section className="share-peer" key={device.id}>
          <div><strong>{device.name}</strong><small>{device.work_id===work.id?(en?"This work":"当前工作"):(en?"Another work":"其他工作")} · {summary(device)}
            {device.control && (en?" · Plan control enabled":" · 已允许控制计划")}
            {device.collaborate && (en?" · Collaboration enabled":" · 已允许圆桌协作")}</small></div>
          {device.state==="pending"?<>
            <p>{en?"Match the code on your phone first.":"请先核对手机上的数字。"}
              <strong className="share-code">{device.code}</strong> · {secs(device.expires_at)} s</p>
            {device.work_id===work.id && <label className="share-option">
              <input type="checkbox" checked={controller===device.id} onChange={e=>setController(e.target.checked?device.id:undefined)}/>
              {en?"Allow this device to pause, resume and stop approved roundtable plans until access expires. Resuming may use quota and write workspace files.":
                "授权此设备在有效期内暂停、恢复和停止本工作中电脑已批准的圆桌计划。恢复可能消耗额度或写入工作区。"}
            </label>}
            {device.work_id===work.id && (device.roundtable || device.solo) && <label className="share-option">
              <input type="checkbox" checked={chatDevice===device.id} onChange={e=>setChatDevice(e.target.checked?device.id:undefined)}/>
              {en?"Allow roundtable collaboration on this device. It can send messages, view and answer questions, decide plan proposals and return work. Replies may use quota and write workspace files.":
                "允许此设备参与协作，发送和补充消息、查看并回答询问、审批计划建议、退回任务和复核。可能消耗额度，续接时可能写入工作区。"}
            </label>}
            <div className="plan-tools">
              <button onClick={()=>void change(()=>api.phoneManage({id:device.id,action:"revoke"}))}>{en?"Deny":"拒绝"}</button>
              {device.work_id===work.id && <button className="plan-primary" disabled={lost||!secs(device.expires_at)}
                onClick={()=>void change(()=>api.phoneManage({id:device.id,action:chatDevice===device.id?
                  (controller===device.id?"approve_both":"approve_chat"):controller===device.id?"approve_control":"approve"}))}>
                {chatDevice===device.id?(controller===device.id?(en?"Allow both":"允许协作和计划控制"):(en?"Allow collaboration":"允许圆桌协作")):
                  controller===device.id?(en?"Allow plan control":"允许此设备控制计划"):(en?"Allow this device":"允许此设备")}</button>}
            </div></>:<>
            <small>{en?"Access until ":"授权至 "}{new Date(device.expires_at).toLocaleString()} · {en?"Last sync ":"上次同步 "}{new Date(device.last_seen).toLocaleTimeString()}</small>
            <button onClick={()=>void change(()=>api.phoneManage({id:device.id,action:"revoke"}))}>{en?"Revoke":"撤销设备"}</button>
          </>}
        </section>)}
      {ticket?<div className="share-ticket">
        {qr?.id===ticket.id && !lost && secs(ticket.expires_at)>0 &&
          <QRCodeSVG value={qr.link} size={204} level="M" marginSize={4} title={en?"Single-use QR code":"一次性配对码"}/>}
        <div><strong>{en?"Scan once":"一次扫码有效"} · {secs(ticket.expires_at)} s</strong>
          <p>{ticket.work_id===work.id?summary(ticket):(en?"Invitation for another work":"其他工作的邀请")}</p>
          <p>{qr?.id===ticket.id?(en?"Scan on your Wi-Fi or private network. Compare the code before granting access.":"手机连接同一 Wi-Fi 或已授权私网，扫码后在这里核对数字。"):
            (en?"Cancel the previous invitation to make a new one.":"二维码仅在生成时显示。可取消旧邀请再生成。")}</p>
          <button onClick={()=>void change(()=>api.phoneManage({id:ticket.id,action:"cancel"}))}>{en?"Cancel invitation":"取消邀请"}</button>
        </div></div> : !pending.length && <>
        {!active && <div className="share-address">
          <label>{en?"Private interface":"本机私网地址"}<select value={ip} onChange={e=>setIp(e.target.value)}>
            <option value="">{status.addresses.length?(en?"Select network":"选择网络"):(en?"No private address":"未找到私网地址")}</option>
            {status.addresses.map(a=><option value={a.address} key={a.address}>{a.address} · {a.label}</option>)}</select></label>
          <label>{en?"Port":"端口"}<input type="number" min={1024} max={65535} value={port} onChange={e=>setPort(e.target.value)}/></label>
        </div>}
        <div className="share-cert"><ShieldCheck size={16}/><strong>{status.problem?(en?"HTTPS setup required":"请先配置 HTTPS"):(en?"HTTPS certificate":"HTTPS 证书")}</strong>
          <button onClick={()=>void refresh()}>{en?"Check again":"重新检查"}</button></div>
        {status.problem && <p className="plan-caution">{status.problem}</p>}
        <details open={!!status.problem}><summary>{status.certificate??(en?"Certificate folder":"证书目录")}</summary>
          <code>{status.tls_dir}</code>
          <p>{en?"Use a certificate trusted by your phone for the selected IP. For private DNS, put its hostname alone in hostname.txt. Never send your key to the phone or bypass browser warnings.":
            "在电脑上放置与所选 IP 匹配、手机信任的 cert.pem 和 key.pem。使用私网域名时，另在 hostname.txt 只写域名。请勿把私钥发送给手机，也不要跳过浏览器警告。"}</p></details>
        <p>{en?"Includes the goal, steps, criteria and member activity. Add optional sections below.":"默认分享目标、步骤、验收标准和成员状态。以下内容可单独开启。"}</p>
        {allWorks.length>1 && <div className="share-works">
          <div className="share-works-head">
            <strong>{en?"Authorized works":"允许手机切换的项目"} ({selectedWorks.length}/{allWorks.length})</strong>
            <button type="button" onClick={()=>{
              const allSelected=selectedWorks.length>=Math.min(20,allWorks.length);
              setSelectedWorks(allSelected ? [work.id] : [work.id,...allWorks.map(w=>w.id).filter(id=>id!==work.id)].slice(0,20));
            }}>{selectedWorks.length>=Math.min(20,allWorks.length)?(en?"Current only":"仅当前项目"):(en?"Select all":"全选项目")}</button>
          </div>
          <div className="share-works-list">
            {allWorks.map(w=>{
              const isCurrent=w.id===work.id;
              const checked=isCurrent || selectedWorks.includes(w.id);
              return <label key={w.id} className="share-work-item">
                <input type="checkbox" checked={checked} disabled={isCurrent} onChange={e=>{
                  setSelectedWorks(prev=>e.target.checked
                    ? [...new Set([...prev,w.id])].slice(0,20)
                    : prev.filter(id=>id!==w.id || id===work.id));
                }}/>
                <span>{workLabel(w)}{isCurrent?(en?" (Current)":"（当前）"):""}</span>
              </label>;
            })}
          </div>
        </div>}
        <label className="share-option"><input type="checkbox" checked={roundtable} onChange={e=>setChat(e.target.checked)}/>
          {en?"Include public timeline and reply excerpts (enables optional collaboration after scanning)":"包含圆桌时间线及回复摘要（扫码后可另行授权协作）"}</label>
        <label className="share-option"><input type="checkbox" checked={solo} onChange={e=>setSolo(e.target.checked)}/>
          {en?"Include member solo rooms and allow solo-room messages (when collaboration is approved)":"包含各成员单间记录，授权协作后允许在单间发消息"}</label>
        <label className="share-option"><input type="checkbox" checked={allowWeak} onChange={e=>setAllowWeak(e.target.checked)}/>
          {en?"Allow non-strict read-only members (e.g. Gemini / Antigravity) from phone; may modify workspace files":"允许手机调用非强只读成员（如哈基咪 / Antigravity；可能改动工作区文件）"}</label>
        <label className="share-option"><input type="checkbox" checked={quota} onChange={e=>setQuota(e.target.checked)}/>
          {en?"Include member limits and 7 days of public room usage":"包含成员额度及本工作近 7 天圆桌用量"}</label>
        <p>{en?"Scan within two minutes, then confirm the device here. Access lasts up to eight hours or until sharing stops.":"两分钟内扫码，电脑确认后生效。最长 8 小时，停止共享或退出应用立即失效。"}</p>
      </>}
      <footer>
        {active && <button className="share-stop" onClick={()=>void change(()=>api.phoneStop())}>{en?"Stop all sharing":"停止全部共享"}</button>}
        {!ticket&&!pending.length && <button disabled={!canInvite||lost} className="plan-primary" onClick={invite}>
          {active?(en?"New QR code":"生成新二维码"):(en?"Start and show QR code":"开启共享并生成二维码")}</button>}
      </footer>
    </fieldset>}
  </dialog>,document.body);
}
