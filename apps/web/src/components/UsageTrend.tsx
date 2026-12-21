import {useId,useState} from "react";
import type {UsageTotals,UsageHistory} from "@myai/shared/contracts";
import "./usage-trend.css";

type History=Pick<UsageHistory,"days"|"total">;
export function tokens(row:UsageTotals) {
  return row.runs && !row.reported_runs?undefined:(row.input_tokens??0)+(row.output_tokens??0);
}
export function figure(value?:number){
  return value===undefined?"—":value.toLocaleString("en-US");
}
export function recent(row:UsageTotals) {
  const n=row.last_hour_tokens;
  return row.last_hour_incomplete?n===undefined?"—":"≥ "+figure(n):figure(n??0);
}
export function amount(row:UsageTotals) {
  const n=tokens(row);
  return n!==undefined && row.complete_runs<row.runs?"≥ "+figure(n):figure(n);
}
export function asLocalTime(value:number|string,en=false) {
  const d=new Date(value);
  return Number.isFinite(d.getTime())?d.toLocaleString(en?"en-GB":"zh-CN",{
    month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false}):"—";
}
export function UsageTrend({report,en=false}:{report:History;en?:boolean}) {
  const {days,total}=report;
  const [selected,select]=useState<string>();
  const gradient="trend"+useId().replace(/[^a-zA-Z0-9]/g,"");
  const index=days.findIndex(day=>day.date===selected);
  const pos=index<0?days.length-1:index;
  const day=days[pos];
  if(!day)return null;
  const last=pos===days.length-1;
  const numbers=days.map(tokens);
  const max=Math.max(...numbers.map(n=>n??0),1);
  const points:(string[])[]=[];
  let line:string[]=[];
  const x=(i:number)=>1000*(i+.5)/days.length;
  const y=(n:number)=>104-n/max*92;
  numbers.forEach((n,i)=>{
    if(n===undefined) {line=[];return;}
    if(!line.length)points.push(line);
    line.push(x(i)+","+y(n));
  });
  const short=(date:string)=>date.slice(5).replace("-","/");
  const pick=(i:number)=>select(days[i]?.date);
  return <div className="use-trend">
    <div className="ut-metrics">
      <div><span>{en?"Last "+days.length+" days":"近 "+days.length+" 天"} · Token</span>
        <strong>{amount(total)}</strong></div>
      <div><span>{en?"Today":"今天"}</span><strong>{amount(days.at(-1)!)}</strong></div>
      <div><span>{en?"Past hour":"近 1 小时"}</span><strong>{recent(total)}</strong></div>
    </div>
    <div className="ut-chart" role="group" aria-label={en?"Daily token counts":"每日 Token 用量"}>
      <svg viewBox="0 0 1000 114" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity=".20"/>
          <stop offset="1" stopColor="currentColor" stopOpacity=".015"/>
        </linearGradient></defs>
        {points.map((part,i)=><g key={i}>
          <polygon fill={"url(#"+gradient+")"} points={part.join(" ")+" "+part.at(-1)!.split(",")[0]+",104 "+part[0]!.split(",")[0]+",104"}/>
          <polyline points={part.join(" ")} fill="none" stroke="currentColor" strokeLinejoin="round"
            strokeWidth="2" vectorEffect="non-scaling-stroke"/>
        </g>)}
      </svg>
      {days.map((d,i)=>{
        const n=numbers[i];
        const label=d.date+" · "+(n===undefined?(en?"Not reported":"未上报"):amount(d)+" Token");
        return <button type="button" key={d.date} title={label} aria-label={label}
          aria-pressed={i===pos} tabIndex={i===pos?0:-1} onClick={()=>pick(i)} onFocus={()=>pick(i)}
          onPointerMove={e=>{if(e.pointerType==="mouse" && i!==pos)pick(i);}}
          onKeyDown={e=>{
            const next=({ArrowLeft:i-1,ArrowRight:i+1,Home:0,End:days.length-1} as Record<string,number>)[e.key];
            if(next===undefined)return;
            e.preventDefault();
            e.currentTarget.parentElement?.querySelectorAll("button")[Math.max(0,Math.min(next,days.length-1))]?.focus();
          }}>
          <i data-missing={n===undefined} style={{top:y(n??0)/114*100+"%"}}/>
          {(i===0||i===days.length-1||i===Math.floor(days.length/2)) &&
            <span>{i===days.length-1?(en?"Today":"今天"):short(d.date)}</span>}
        </button>;
      })}
    </div>
    <div className="ut-focus" aria-live="polite">
      <b>{last?(en?"Today":"今天"):short(day.date)} · {amount(day)} Token</b>
      <span>{en?"In ":"输入 "}{figure(day.input_tokens)}</span><span>{en?"Out ":"输出 "}{figure(day.output_tokens)}</span>
      <span>{en?"Runs ":"运行 "}{day.runs}</span>
    </div>
    {total.complete_runs<total.runs && <div className="ut-note">{en?
      "Incomplete counts in "+(total.runs-total.complete_runs)+" runs. ≥ is a lower bound. Dashes mean unavailable.":
      (total.runs-total.complete_runs)+" 次运行未完整上报。≥ 表示已知下限，横线表示没有数据。"}</div>}
  </div>;
}
