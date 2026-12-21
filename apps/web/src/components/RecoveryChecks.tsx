import {useEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {X} from "lucide-react";
import type {RecoveryItem,Work} from "@myai/shared/contracts";
import {api,type AgentInfo,type RoomId} from "../lib/api.ts";
import {agentDisplayName} from "../lib/agentTheme.ts";
import {useLang} from "../lib/i18n.tsx";
import "./recovery.css";

type Props={
  work:Work;agents:readonly AgentInfo[];close:()=>void;refresh:()=>void;
  jump:(room:RoomId,id:number)=>void;diff:(id:string)=>void;
};
type Decision=RecoveryItem["decision"];
const labels={
  pending:["待核对","Pending"],has_result:["已有结果","Found a result"],
  no_result:["未发现结果","No result found"],checked:["已核对现状","Current state checked"],
};
const phases={
  queued:["排队中","Queued"],starting:["启动中","Starting"],running:["执行中","Running"],unknown:["阶段未知","Unknown phase"],
};

export function RecoveryChecks({work,agents,close,refresh,jump,diff}:Props){
  const en=useLang()==="en",l=en?1:0;
  const ref=useRef<HTMLDialogElement>(null);
  const alive=useRef(false),lock=useRef(false);
  const [rows,set]=useState<RecoveryItem[]>();
  const [busy,loading]=useState(false);
  const [error,problem]=useState("");
  const [all,history]=useState(false);
  const [input,choose]=useState<{run:string;result:Decision}>();
  const [saved,notice]=useState(false);
  function perform(fn:()=>Promise<RecoveryItem[]>,saved=false){
    if(lock.current)return;
    lock.current=true;loading(true);problem("");notice(false);
    void fn().then(data=>{
      if(!alive.current)return;
      set(data);choose(undefined);notice(saved);
    }).catch(err=>{if(alive.current)problem(err instanceof Error?err.message:String(err));})
      .finally(()=>{lock.current=false;if(alive.current)loading(false);});
  }
  const read=()=>perform(()=>api.listRecovery(work.id));
  useEffect(()=>{
    const node=ref.current!;alive.current=true;node.showModal?.();if(!node.open)node.open=true;
    read();
    return ()=>{alive.current=false;node.close?.();};
  },[work.id]);
  function save(row:RecoveryItem,decision:Decision){
    perform(async()=>{
      const fresh=await api.checkRecovery({work_id:work.id,run_id:row.run_id,revision:row.revision,decision});
      refresh();
      return (rows??[]).map(r=>r.run_id===fresh.run_id?fresh:r);
    },true);
  }
  const pending=rows?.filter(r=>r.decision==="pending");
  return createPortal(<dialog ref={ref} className="plan-dialog rc-dialog" aria-label={en?"Restart checks":"中断核对"}
    onCancel={e=>{e.preventDefault();if(!busy)close();}}>
    <header><h2>{en?"Restart checks":"中断核对"}</h2><small>{work.title}</small>
      <button disabled={busy} aria-label={en?"Close":"关闭"} onClick={close}><X/></button>
    </header>
    <p>{en?"These runs were still open at restart. Check files and external results before retrying. Saving records your observation only. It never resumes work, reuses approval or checks off a step.":
      "上次退出时，这些运行没有结束回执。重试前请先核对文件和外部结果。保存只记录你的核对结论，不会续跑、复用权限或勾选任务。"}</p>
    {error&&<p role="alert" className="plan-caution">{error}</p>}
    {saved&&<p role="status">{en?"Check saved. Nothing was restarted.":"已记录，未启动新任务。"}</p>}
    <fieldset disabled={busy}>
      <div className="rc-tabs">
        <button aria-pressed={!all} onClick={()=>history(false)}>{en?"To check":"待核对"} · {pending?.length??"—"}</button>
        <button aria-pressed={all} onClick={()=>history(true)}>{en?"All records":"全部记录"} · {rows?.length??"—"}</button>
        <button onClick={read}>{en?"Refresh":"刷新"}</button>
      </div>
      {busy&&!rows&&<p role="status">{en?"Loading…":"正在读取…"}</p>}
      {rows&&!(all?rows:pending!).length&&<p>{en?"No records need checking.":"没有待核对的中断记录。"}</p>}
      {(all?rows:pending)?.map(r=>{
        const checked=r.decision!=="pending";
        const result=r.run_id===input?.run?input.result:undefined;
        return <article key={r.run_id}>
          <div className="rc-title">
            <b>{agentDisplayName(r.agent_id,agents)} · {r.blind?(en?"Blind":"盲答"):r.room==="main"?(en?"Roundtable":"圆桌"):(en?"Private":"单间")}</b>
            <span>{labels[r.decision][l]}</span>
          </div>
          <p>{en?"Queued ":"入队 "}{new Date(r.started_at).toLocaleString(en?"en":"zh-CN")}
            {" · "}{en?"Restart detected ":"重启发现于 "}{new Date(r.interrupted_at).toLocaleString(en?"en":"zh-CN")}</p>
          <div>{phases[r.phase][l]} · {r.access_mode==="write"?(en?"Write was enabled":"当时可写"):(en?"Read-only request":"当时请求只读")}
            {" · "}{r.changes===null?(en?"No final snapshot. Changes unknown.":"没有完整快照，无法判断文件变化。"):
            (en?"Recorded file changes ":"记录到文件变动 ")+r.changes+(en?"":" 处")}</div>
          <div className="rc-links">
            {r.trigger&&<button onClick={()=>jump(r.room,r.trigger!)}>{en?"Request ":"原请求 "}#{r.trigger}</button>}
            {r.reply&&<button onClick={()=>jump(r.room,r.reply!)}>{en?"Reply ":"已有回复 "}#{r.reply}</button>}
            {r.has_snapshot&&<button onClick={()=>diff(r.run_id)}>{en?"View changes":"查看改动"}</button>}
            <small title={r.run_id}>{r.run_id.slice(0,8)}</small>
          </div>
          {checked?<div className="rc-row">
            <small>{r.checked_at&&new Date(r.checked_at).toLocaleString(en?"en":"zh-CN")}</small>
            <button onClick={()=>save(r,"pending")}>{en?"Reopen check":"重新核对"}</button>
          </div>:<div className="rc-row">
            <select aria-label={en?"Check result":"核对结论"} value={result??""} onChange={e=>choose({run:r.run_id,result:e.target.value as Decision})}>
              <option value="" disabled>{en?"Select after checking":"核对后选择结论"}</option>
              {(["has_result","no_result","checked"] as const).map(key=><option key={key} value={key}>{labels[key][l]}</option>)}
            </select>
            <button className="plan-primary" disabled={!result} onClick={()=>{if(result)save(r,result);}}>{en?"Save check":"保存核对"}</button>
          </div>}
        </article>;
      })}
    </fieldset>
    <footer><button disabled={busy} onClick={close}>{en?"Done":"返回工作"}</button></footer>
  </dialog>,document.body);
}
