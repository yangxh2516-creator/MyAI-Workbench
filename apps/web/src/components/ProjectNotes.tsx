import {useEffect,useMemo,useRef,useState} from "react";
import {numberRoom} from "@myai/shared/roomNumbers";
import {createPortal} from "react-dom";
import {BookOpen,ChevronRight,Plus,X} from "lucide-react";
import type {ApiRequest,Message,ProjectNote,Work} from "@myai/shared/contracts";
import {api,type AgentInfo,type RoomId} from "../lib/api.ts";
import {agentDisplayName} from "../lib/agentTheme.ts";
import {useLang} from "../lib/i18n.tsx";
import {categories,noteLabel,noteQuote,verifyQuote} from "../lib/projectNotes.ts";
import "./project-notes.css";

type Props={work:Work;room:RoomId;messages:readonly Message[];agents:readonly AgentInfo[];
  jump?:(room:RoomId,id:number)=>void;append:(text:string)=>void};
type Draft=ApiRequest<"saveProjectNote">;
type Category=ProjectNote["category"];
const keys=Object.keys(categories) as Category[];
function CategoryList({en}:{en:boolean}){
  return <>{keys.map(key=><option key={key} value={key}>{noteLabel(key,en)}</option>)}</>;
}

export function ProjectNotes(props:Props) {
  const [open,setOpen]=useState(false);
  const en=useLang()==="en";
  const roomName=props.room==="main"?(en?"Roundtable":"圆桌"):agentDisplayName(props.room,props.agents)+(en?" · private":" · 单间");
  return <>
    <button type="button" className="pn-entry" onClick={()=>setOpen(true)}>
      <BookOpen size={14}/>{en?"Project notes":"项目记忆"}<small>{roomName}</small><ChevronRight size={14}/>
    </button>
    {open && <Library {...props} roomName={roomName} close={()=>setOpen(false)}/>}
  </>;
}

function Library({work,room,roomName,messages,agents,append,jump,close}:Props & {roomName:string;close:()=>void}){
  const en=useLang()==="en";
  const dialog=useRef<HTMLDialogElement>(null);
  const active=useRef(false);
  const lock=useRef(false);
  const seq=useRef(0);
  const [rows,setRows]=useState<ProjectNote[]>();
  const [error,problem]=useState("");
  const [busy,setBusy]=useState(false);
  const [source,setSource]=useState("");
  const [draft,edit]=useState<Draft>();
  const [filter,setFilter]=useState("");
  const [query,search]=useState("");
  const [remove,confirmRemoval]=useState("");
  const [picked,mark]=useState(new Set<string>());
  const [reviewing,review]=useState(false);
  const scope={work_id:work.id,room};
  const {ordered,numbers}=useMemo(()=>numberRoom(messages,work.id,room),[messages,work.id,room]);
  const candidate=(m?:Message)=>m?.intent==="normal" && !m.quoted_msg_id && !m.source_restricted;
  const recent=ordered.filter(candidate).slice(-60).reverse();
  const noteRows=rows??[];
  const chosen=noteRows.filter(n=>picked.has(n.note_id));
  const preview=noteQuote(chosen,en,numbers);
  const filtered=noteRows.filter(note=>(!filter||note.category===filter) &&
    (note.content+" "+note.reason+" "+(note.source_msg_id&&numbers.has(note.source_msg_id)?"#"+numbers.get(note.source_msg_id):"")).toLowerCase().includes(query.trim().toLowerCase()));
  const editing=noteRows.find(n=>n.note_id===draft?.note_id);
  // Pin the actual message when the user enters a number. If the history changes
  // during editing, never silently bind the same number to a replacement message.
  const target=ordered[Number(source)-1];
  const validNumber=!source ? !draft?.source_msg_id :
    /^\d+$/.test(source) && !!target && candidate(target) && draft?.source_msg_id===target.id;
  function choose(value:string){
    setSource(value);
    if(draft)edit({...draft,source_msg_id:ordered[Number(value)-1]?.id??null});
  }
  const title=en?"Project notes":"项目记忆";
  function status(e:unknown){problem(e instanceof Error?e.message:en?"Operation failed.":"操作失败。");}
  function reset(){edit(undefined);setSource("");confirmRemoval("");review(false);mark(new Set());problem("");}
  function load(){
    const n=++seq.current;
    reset();setRows(undefined);
    void api.projectNotes(work.id,room).then(next=>{
      if(n===seq.current && active.current)setRows(next);
    }).catch(e=>{if(n===seq.current && active.current)status(e);});
  }
  useEffect(()=>{
    active.current=true;
    const el=dialog.current!;
    if(el.showModal)el.showModal();else el.open=true;
    load();
    return ()=>{active.current=false;seq.current++;el.close?.();};
  },[]);
  function begin(note?:ProjectNote){
    reset();
    setSource(note?.source_msg_id?String(numbers.get(note.source_msg_id)??"?"):"");
    edit({...scope,note_id:note?.note_id??crypto.randomUUID(),revision:note?.revision??0,
      category:note?.category??"decision",content:note?.content??"",reason:note?.reason??"",source_msg_id:note?.source_msg_id??null});
  }
  function cancel(){
    if(busy)return;
    if(draft){
      if((draft.content!==(editing?.content??"") || draft.reason!==(editing?.reason??"") ||
        !validNumber || draft.source_msg_id!==(editing?.source_msg_id??null) || (editing&&draft.category!==editing.category)) &&
        !window.confirm(en?"Discard your unsaved note edits?":"放弃对这条记忆尚未保存的编辑？"))return;
      reset();return;
    }
    if(reviewing||remove){review(false);confirmRemoval("");return;}
    close();
  }
  async function run(action:()=>Promise<void>){
    if(lock.current)return;
    lock.current=true;setBusy(true);problem("");
    try{await action();}catch(e){if(active.current)status(e);}
    finally{lock.current=false;if(active.current)setBusy(false);}
  }
  function save(){
    if(!draft?.content.trim()||!validNumber)return;
    void run(async()=>{
      const next=await api.saveProjectNote(draft);
      if(!active.current)return;
      setRows([next,...noteRows.filter(n=>n.note_id!==next.note_id)]);
      search("");setFilter("");reset();
    });
  }
  function drop(row:ProjectNote){
    void run(async()=>{
      await api.removeProjectNote({...scope,note_id:row.note_id,revision:row.revision});
      if(!active.current)return;
      setRows(noteRows.filter(n=>n.note_id!==row.note_id));reset();
    });
  }
  function attach(){
    void run(async()=>{
      const fresh=await api.projectNotes(work.id,room);
      if(!active.current)return;
      const checked=verifyQuote(chosen,fresh,en,numbers);
      if(!checked||checked!==preview){
        reset();setRows(fresh);problem(en?"A note or its source changed. Select again.":"记忆或来源已变动。已刷新，请重新选择。");
        return;
      }
      append(checked);close();
    });
  }
  return createPortal(<dialog ref={dialog} className="plan-dialog pn-library" aria-label={title}
    onCancel={e=>{e.preventDefault();cancel();}}>
    <header><BookOpen size={18}/><h2>{title}</h2><small>{roomName}</small>
      <button type="button" disabled={busy} aria-label={en?"Close":"关闭"} onClick={cancel}><X/></button></header>
    <strong>{work.title}</strong>
    <p>{en?"Local to this work and room. Only notes you quote and send will reach members. Sent messages are separate copies.":
      "仅保存在当前工作和房间。成员只会收到你主动引用并发送的内容。已发送的消息会保留当时的副本。"}</p>
    {error && <div role="alert" className="plan-caution">{error}</div>}
    <fieldset disabled={busy}>
      {draft?<form onSubmit={e=>{e.preventDefault();save();}} className="pn-edit">
        <label>{en?"Category":"类别"}<select value={draft.category} onChange={e=>edit({...draft,category:e.target.value as Category})}>
          <CategoryList en={en}/></select></label>
        <label>{en?"Note":"记忆内容"}<textarea rows={3} required autoFocus maxLength={600} value={draft.content}
          onChange={e=>edit({...draft,content:e.target.value})}/></label>
        <label>{en?"Reason or evidence (optional)":"理由或验收依据（可选）"}<textarea rows={2} maxLength={600} value={draft.reason}
          onChange={e=>edit({...draft,reason:e.target.value})}/></label>
        <label>{en?"Source message number (optional)":"来源消息编号（可选）"}
          <input inputMode="numeric" placeholder={en?"Number in this room":"当前房间里的编号，如 42"} maxLength={16} value={source}
            aria-invalid={!validNumber} onChange={e=>choose(e.target.value.trim().replace(/^#/,""))}/></label>
        {source && (validNumber&&target?<p className="pn-reference">
          #{numbers.get(target.id)} · {target.sender_kind==="human"?(en?"You":"你"):agentDisplayName(target.sender_id,agents)} · {target.content_md.slice(0,100)}
        </p>:<p className="plan-caution" role="status">{en?"No matching message in this room, or the source has changed. Check the number again.":
          "本房间没有可关联的这条消息，或来源已变化。请重新核对编号。"}</p>)}
        {!!recent.length && <details><summary>{en?"Choose a recent message":"从最近消息选择"}</summary>
          <div className="pn-sources">{recent.map(m=><button key={m.id} type="button"
            onClick={e=>{choose(String(numbers.get(m.id)));e.currentTarget.closest("details")!.open=false;}}>
            #{numbers.get(m.id)} · {m.sender_kind==="human"?(en?"You":"你"):agentDisplayName(m.sender_id,agents)} · {m.content_md.slice(0,75)}
          </button>)}</div></details>}
        {editing?.source_status==="withdrawn" && <p className="plan-caution">{en?"The source was withdrawn. Verify this note. Leaving the field blank saves a manual note.":
          "原消息已撤回。请重新核对。来源留空并保存，会改为手记。"}</p>}
        <p>{en?"Only a reference to an ordinary message in this room is stored. Withdrawing it disables quotation until the note is reviewed.":
          "只关联本房间普通消息的编号，不复制原文。撤回来源后，该条记忆将暂停引用，直到重新核对。"}</p>
        <footer><button type="button" onClick={cancel}>{en?"Cancel":"取消"}</button>
          <button type="submit" className="plan-primary" disabled={!draft.content.trim()||!validNumber}>{en?"Save note":"保存记忆"}</button></footer>
      </form>:reviewing?<><div className="plan-quote">{preview}</div>
        <footer><button onClick={()=>review(false)}>{en?"Back":"返回"}</button>
          <button disabled={!preview} className="plan-primary" onClick={attach}>{en?"Add to composer":"放入输入框"}</button></footer></>:
        !rows?<p role="status">{error?<button onClick={load}>{en?"Retry":"重试"}</button>:en?"Loading…":"正在读取…"}</p>:<>
          <div className="pn-toolbar">
            <input type="search" aria-label={en?"Search notes":"搜索记忆"} placeholder={en?"Search notes, reasons, #":"搜索内容、依据、#编号"} value={query} onChange={e=>search(e.target.value)}/>
            <select aria-label={en?"Category filter":"筛选类别"} value={filter} onChange={e=>setFilter(e.target.value)}>
              <option value="">{en?"All":"全部类别"}</option><CategoryList en={en}/></select>
            <button type="button" className="plan-primary" onClick={()=>begin()}><Plus size={14}/>{en?"Add":"新建记忆"}</button>
          </div>
          {!filtered.length && <p className="pn-empty">{rows.length?(en?"No matches.":"没有匹配的记忆。"):
            en?"Keep a decision, a preference, or a lesson from this room.":"可以先记下一条决定、当时的理由，或下次要避开的坑。"}</p>}
          {filtered.map(n=><article key={n.note_id}>
            <div className="pn-meta"><b>{noteLabel(n.category,en)}</b><small>v{n.revision} · {new Date(n.updated_at).toLocaleDateString()}</small>
              {n.source_msg_id && <button type="button" disabled={!jump} onClick={()=>{close();jump?.(room,n.source_msg_id!);}}>
                {en?"Source":"原文"}{numbers.has(n.source_msg_id)?" #"+numbers.get(n.source_msg_id):""}</button>}</div>
            <label className="pn-note"><input type="checkbox" disabled={n.source_status==="withdrawn" || (!!n.source_msg_id && !numbers.has(n.source_msg_id))} checked={picked.has(n.note_id)} onChange={e=>{
              const ids=new Set(picked);
              if(e.target.checked)ids.add(n.note_id);else ids.delete(n.note_id);
              mark(ids);
            }}/><span>{n.content}</span></label>
            {n.reason && <p>{n.reason}</p>}
            {n.source_status==="withdrawn" && <p className="plan-caution">{en?"Source withdrawn. Review before quoting.":"来源已撤回，编辑核对后才可引用。"}</p>}
            {remove===n.note_id?<div className="pn-actions"><span>{en?"Delete this local note permanently?":"永久删除这条本地记忆？"}</span>
              <button onClick={()=>confirmRemoval("")}>{en?"Cancel":"取消"}</button>
              <button className="pn-delete" onClick={()=>drop(n)}>{en?"Confirm deletion":"确认删除"}</button></div>:
              <div className="pn-actions"><button onClick={()=>begin(n)}>{en?"Edit":"编辑"}</button>
                <button onClick={()=>confirmRemoval(n.note_id)}>{en?"Delete":"删除"}</button></div>}
          </article>)}
          <footer><button type="button" onClick={load}>{en?"Reload":"刷新"}</button>
            <button className="plan-primary" disabled={!preview} onClick={()=>review(true)}>{en?"Preview quote":"预览引用"} · {chosen.length}</button></footer>
        </>}
    </fieldset>
  </dialog>,document.body);
}
