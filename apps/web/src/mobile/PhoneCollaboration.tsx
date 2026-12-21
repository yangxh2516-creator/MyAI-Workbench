import {useState} from "react";
import type {PhoneAction,PhoneSubmission,PhoneView} from "@myai/shared/phone";

const groups:Record<PhoneAction["kind"],string>={
  answer:"回答询问",
  approval:"派单 / 发圆桌审批",
  proposal:"审批建议",
  supplement:"补充要求",
  roundtable_message:"公共圆桌（多选 @ 成员）",
  message:"公共圆桌（单人 @）",
  solo_message:"私有单间发言",
  return:"退回任务",
  review:"退回复核",
};
const modes={required:"必须确认",important:"重要决策",suggestion:"普通建议"};
type Panel={data:NonNullable<PhoneView["collaboration"]>;selected:string;select:(key:string)=>void;
  title:string;sending:boolean;receipt:string;submit:(input:PhoneSubmission)=>void};

function optionLabel(a:PhoneAction) {
  if(a.kind==="message") return `圆桌 @ ${a.title}${a.weakReadOnly?"（非强只读）":""}`;
  if(a.kind==="solo_message") return `发到 ${a.title}${a.weakReadOnly?"（非强只读）":""}`;
  return a.title;
}

export function PhoneCollaboration({data,selected,select,title,sending,receipt,submit}:Panel) {
  const action=data.actions.find(a=>a.key===selected);
  return <section className="ph-controls ph-compose" aria-label="圆桌协作">
    <small>远程协作 · {title}</small>
    <select aria-label="选择协作操作" value={action?.key??""} disabled={sending} onChange={e=>select(e.target.value)}>
      <option value="">{data.actions.length?"发消息（圆桌 / 单间）或处理请求…":"暂无可用操作"}</option>
      {(Object.entries(groups) as [PhoneAction["kind"],string][]).map(([kind,name])=>{
        const items=data.actions.filter(a=>a.kind===kind);
        return !!items.length && <optgroup label={name} key={kind}>{items.map(a=>
          <option key={a.key} value={a.key}>{optionLabel(a)}</option>)}</optgroup>;
      })}
    </select>
    {sending?<p role="status">等待电脑回执…</p>:action?
      <Compose key={action.key} action={action} cancel={()=>select("")}
        send={value=>{select("");submit({key:action.key,ticket:data.ticket,...value});}}/>:
      selected?<small role="status">当前请求已变化，请重新选择。</small>:null}
    {!sending && !action && receipt && <small role="status">上次操作 · {receipt}</small>}
    {!!data.decisions.length && <details><summary>最近的决定</summary>
      {data.decisions.map((d,i)=><p key={i}>{d}</p>)}</details>}
  </section>;
}

function Compose({action:a,cancel,send}:{action:PhoneAction;cancel:()=>void;send:(v:{option:number}|{text:string;targets?:number[]})=>void}) {
  const [text,edit]=useState("");
  const [option,choose]=useState<number>();
  const [targets,setTargets]=useState<number[]>([]);
  const [confirm,preview]=useState(false);
  const isMulti=!!a.multi && !!a.options?.length;
  const isFixedChoice=a.kind==="proposal"||a.kind==="approval";
  const reason=a.kind==="return"||a.kind==="review";
  const label=reason?"退回原因":a.kind==="answer"?"自由回复":groups[a.kind];
  const content=isMulti ? text.trim() : option===undefined?text.trim():a.options?.[option];
  const invalid=/myai-attachment:|myai-action|\0/i.test(text);
  const canPreview=isMulti ? Boolean(content && !invalid && targets.length>0) : Boolean(content && (option!==undefined || !invalid));
  const toggleTarget=(idx:number)=>setTargets(prev=>prev.includes(idx)?prev.filter(i=>i!==idx):[...prev,idx].sort((x,y)=>x-y));
  const allTargets=a.options?.map((_,i)=>i)??[];
  const selectedNames=targets.map(i=>"@"+(a.options?.[i]??"")).join(" ");
  return <>
    {a.mode && <strong>{modes[a.mode]}</strong>}
    <p>{a.detail}</p>
    {a.deadline && a.mode==="suggestion" && <small>电脑设定的截止时间为 {new Date(a.deadline).toLocaleString("zh-CN")}，超时推荐仅只读续接。</small>}
    {a.mode && a.mode!=="suggestion" && <small>等待你明确回复，超时不会代选。</small>}
    {confirm?<p className="ph-preview">{isMulti ? `${selectedNames}\n${content}` : content}</p>:<>
      {isMulti && a.options && <>
        <div className="ph-chips">
          {a.options.map((o,i)=><button key={i} type="button" aria-pressed={targets.includes(i)} onClick={()=>toggleTarget(i)}>
            {targets.includes(i)?"✓ ":""}@{o}</button>)}
          <button type="button" onClick={()=>setTargets(targets.length===allTargets.length?[]:allTargets)}>
            {targets.length===allTargets.length?"清空":"全选"}</button>
        </div>
      </>}
      {!isMulti && a.options?.map((o,i)=><button key={i} aria-pressed={option===i} onClick={()=>choose(i)}>
        {option===i?"✓ ":""}{o}{i===a.recommended?" · 推荐":""}</button>)}
      {!isFixedChoice && <textarea aria-label={label} maxLength={reason?500:2000} rows={3}
        value={text} placeholder={label+"…"} onFocus={()=>{if(!isMulti)choose(undefined);}}
        onChange={e=>{edit(e.target.value);if(!isMulti)choose(undefined);}}/>}
      {(isMulti || option===undefined) && invalid && <small>只支持纯文本，请移除附件或操作指令。</small>}
    </>}
    {!reason && a.kind!=="proposal" && <small>{a.weakReadOnly?"非强只读引擎，可能改动工作区文件":a.write?"本次可写入工作区":"本次只读"} · 可能消耗模型额度</small>}
    <div><button onClick={()=>confirm?preview(false):cancel()}>{confirm?"返回修改":"取消"}</button>
      {confirm?<button className={reason?"ph-danger":""} onClick={()=>send(isMulti?{text:text.trim(),targets}:option===undefined?{text:text.trim()}:{option})}>
        {reason?"确认退回":isFixedChoice?"确认决定":"确认发送"}</button>:
        <button disabled={!canPreview} onClick={()=>preview(true)}>核对内容</button>}</div>
  </>;
}
