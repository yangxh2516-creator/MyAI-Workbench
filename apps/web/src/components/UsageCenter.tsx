import {useEffect,useState} from "react";
import {RefreshCw,ChevronRight} from "lucide-react";
import type { UsageHistory,UsageTotals } from "@myai/shared/contracts";
import {api,type AgentInfo,type AgentQuotaSummary} from "../lib/api.ts";
import {useLang} from "../lib/i18n.tsx";
import {AgentAvatar} from "./AgentAvatar.tsx";
import {UsageTrend,amount,asLocalTime,figure,tokens,recent} from "./UsageTrend.tsx";
import "./usage-center.css";

type Props={
  roomContext?:React.ReactNode;
  active:string|null;agents:readonly AgentInfo[];quotas?:ReadonlyMap<string,AgentQuotaSummary>;
  onRefresh:()=>Promise<void>;revision?:unknown;
  openTerminal?:(id:string)=>void;
};
const money=(n:number)=>n.toLocaleString("en-US",{style:"currency",currency:"USD",minimumFractionDigits:4});
type Group="models"|"works"|"agents";

function Limits({agents,quotas,en,openTerminal}:{agents:Props["agents"];quotas:Props["quotas"];en:boolean;openTerminal?:Props["openTerminal"]}) {
  return <section className="uc-limits">
    <h3>{en?"Account limits":"账号额度"}</h3>
    <p>{en?"Latest CLI or service reading, shared across works. Missing percentages stay blank.":"来自 CLI 或服务商的最近一次回执，账号额度跨工作共用。未返回的比例不做推算。"}</p>
    {agents.filter(a=>a.enabled).map(agent=>{
      const id=agent.agent_id;
      const q=quotas?.get(id);
      const now=Date.now();
      return <div key={id} className="uc-provider">
        <div className="uc-who"><AgentAvatar id={id} label={agent.label}/>
          <div><b>{agent.label}</b>{q?.quotas.length?<small>{(en?"Read ":"读取于 ")+asLocalTime(q.checked_at,en)}</small>:null}</div>
        </div>
        <div className="uc-windows">
          {q?.quotas.length?q.quotas.map((r,i)=>{
            const overdue=r.reset_at && Date.parse(r.reset_at)<=now;
            const label=r.label.replace(/^[^·]{1,24}·\s*/,"");
            const percent=!overdue && /^\d{1,3}(\.\d+)?%$/.test(r.value)?parseFloat(r.value):null;
            return <div className="uc-limit" key={i}>
              <div><span>{label}</span><b>{overdue?(en?"Refresh":"待更新"):r.value}</b></div>
              {percent!==null && percent<=100 && <meter min="0" max="100" value={percent} aria-label={label}/>}
              {r.reset_at && <small>{overdue?(en?"Reset time passed":"已过重置时间"):(en?"Resets ":"重置 ")+asLocalTime(r.reset_at,en)}</small>}
            </div>;
          }):<span>{q?.quota_note??(en?"Not available":"暂无额度回执")}</span>}
          {q?.reset_at && Date.parse(q.reset_at)>now && <strong>{(en?"Limited until ":"已限额至 ")+asLocalTime(q.reset_at,en)}</strong>}
          {agent.driver==="claude" && openTerminal && <button type="button" onClick={()=>openTerminal(id)}
            className="text-xs underline underline-offset-4">{en?"Open Claude terminal and type /usage":"打开 Claude 终端，输入 /usage 查看"}</button>}
        </div>
      </div>;
    })}
  </section>;
}
function Breakdown({report,agents,en,drill,all}:{report:UsageHistory;agents:Props["agents"];en:boolean;drill:(id:string)=>void;all:boolean}) {
  const [group,setGroup]=useState<Group>("models");
  const groups:[Group,string][]=[["models",en?"Model":"模型"],["agents",en?"Engine":"引擎"],["works",en?"Work":"工作"]];
  const label=(id:string)=>agents.find(a=>a.agent_id===id)?.label??id;
  const total=tokens(report.total)??0;
  function details(row:UsageTotals){
    return [(en?"Runs ":"运行 ")+row.runs,(en?"Input ":"输入 ")+figure(row.input_tokens),
      (en?"Output ":"输出 ")+figure(row.output_tokens), (en?"Cached ":"缓存 ")+figure(row.cached_input_tokens),
      (en?"Last hour ":"近 1 小时 ")+recent(row),
      row.cost_usd===undefined?"":(en?"Cost ref. ":"费用参考 ")+money(row.cost_usd)].filter(Boolean).join(" · ");
  }
  return <section>
    <div className="uc-head">
      <h3>{en?"Usage breakdown":"消耗分布"}</h3>
      <div className="uc-switch" role="group" aria-label={en?"Group by":"统计维度"}>
        {groups.map(([key,title])=><button type="button" key={key} aria-pressed={group===key} onClick={()=>setGroup(key)}>{title}</button>)}
      </div>
    </div>
    {!report.total.runs?<p>{en?"No runs during this period.":"这段时间还没有运行记录。"}</p>:
      <ol className="uc-rank">{report[group].map((row,i)=>{
        const n=tokens(row);
        const title="model" in row?label(row.agent_id)+" · "+(row.model??(en?"Unreported model":"未返回模型")):
          "agent_id" in row?label(row.agent_id):row.title;
        return <li key={i}>
          <div>
            {"work_id" in row && all?<button className="uc-drill" onClick={()=>drill(row.work_id)}>{title}<ChevronRight size={13}/></button>:<b>{title}</b>}
            {"model" in row && row.model && !row.actual && <small>{en?"Requested":"请求值"}</small>}
            <strong>{amount(row)} Token</strong>
          </div>
          <div className="uc-share" aria-hidden="true"><i style={{width:total?((n??0)*100/total)+"%":"0%"}}/></div>
          <small>{details(row)}</small>
        </li>;
      })}</ol>}
    <p>{en?"Totals use run start time on this computer. Input already includes cache. Cost is a reference and may be estimated by the CLI.":
      "按电脑当地的运行开始时间统计，输入已含缓存。费用为服务商或 CLI 提供的参考值，可能包含估算，以账单为准。"}</p>
  </section>;
}

export function UsageCenter({active,agents,quotas,onRefresh,revision,roomContext,openTerminal}:Props){
  const en=useLang()==="en";
  const [days,period]=useState<7|14|30>(7);
  const [scope,select]=useState(active?"active":"all");
  const [refresh,update]=useState(0);
  const [saving,setSaving]=useState(false);
  const [result,setResult]=useState<{key:string;data?:UsageHistory}>();
  const [works,setWorks]=useState<{id:string;title:string}[]>([]);
  const work=scope==="all"?null:scope.startsWith("work-")?scope.slice(5):active;
  const key=JSON.stringify([work,scope,days]);
  const report=result?.key===key?result.data:undefined;
  useEffect(()=>{
    let stale=false;
    const read=async()=>{
      try {
        const data=await api.usageHistory(days,work,scope==="main");
        if(stale)return;
        if(!work)setWorks(data.works.map(w=>({id:w.work_id,title:w.title})));
        setResult({key,data});
      }catch{if(!stale)setResult({key});}
    };
    void read();
    const timer=setInterval(()=>{if(!document.hidden)void read();},60_000);
    return ()=>{stale=true;clearInterval(timer);};
  },[key,days,work,scope,refresh,revision]);
  async function reload(){
    setSaving(true);
    try{await onRefresh();}catch{/* The application reports any provider failure. */}
    finally{setSaving(false);update(n=>n+1);}
  }
  const loaded=result?.key===key;
  return <div className="usage-center">
    <div className="uc-head">
      <h3>{en?"Token activity":"用量趋势"}</h3>
      <select aria-label={en?"Work range":"统计范围"} value={scope} onChange={e=>select(e.target.value)}>
        {active && <option value="active">{en?"This work":"当前工作"}</option>}
        {active && <option value="main">{en?"Public room only":"当前工作 · 仅圆桌"}</option>}
        <option value="all">{en?"All works":"全部工作"}</option>
        {works.filter(w=>w.id!==active).map(w=><option key={w.id} value={"work-"+w.id}>{w.title}</option>)}
      </select>
      <div className="uc-switch" role="group" aria-label={en?"Period":"统计周期"}>
        {([7,14,30] as const).map(n=><button key={n} type="button" aria-pressed={days===n} onClick={()=>period(n)}>{n}{en?"d":" 天"}</button>)}
      </div>
      <button className="uc-reload" type="button" disabled={saving} onClick={()=>void reload()}
        aria-label={en?"Refresh usage":"刷新用量"} title={en?"Refresh usage":"刷新用量"}><RefreshCw size={15}/></button>
    </div>
    {scope==="active" && active && roomContext}
    {report?<><UsageTrend key={key} report={report} en={en}/>
      <div className="uc-stamp">
        <span>{(en?"Updated ":"更新于 ")+asLocalTime(report.as_of,en)}</span>
        <span>{en?"Cost ref. ":"费用参考 "}{report.total.cost_usd===undefined?(en?"Not available":"未上报"):money(report.total.cost_usd)+" · "+report.total.cost_runs+"/"+report.total.runs+(en?" runs":" 次有记录")}</span>
      </div>
      <Breakdown report={report} agents={agents} en={en} all={!work} drill={id=>select(id===active?"active":"work-"+id)}/>
    </>:<p role="status">{loaded?(en?"Unable to load local history. Retry with refresh.":"暂时无法读取本地记录，请点刷新重试。"):(en?"Reading local history…":"正在读取本地记录…")}</p>}
    <Limits agents={agents} quotas={quotas} en={en} openTerminal={openTerminal}/>
  </div>;
}
