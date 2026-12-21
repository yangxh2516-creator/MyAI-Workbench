import {useState} from "react";
import {proofGroups,sourceKey,extractProofs,type ApiResponse,type Proof,type Evidence} from "@myai/shared/contracts";

type Group=ApiResponse<"listBlindGroups">[number];
type Change=(group:string,index:number,override?:string)=>Promise<void>;
function Entry({row,locate,edit,canWithdraw=true}:{row:Proof;canWithdraw?:boolean;locate?:(id:number)=>void;edit?:(key?:string)=>Promise<void>}){
  const [action,set]=useState<"group"|"withdraw"|null>(null);
  const [value,update]=useState(row.override??"");
  return <div className="my-2 border-l-2 border-[var(--border-hairline)] pl-3">
    <p><strong>{row.kind} · {row.author}</strong>　{row.claim}</p>
    <p>{row.method} · {row.result}</p>
    <p className="text-[var(--text-secondary)]">局限　{row.limit}</p>
    <p>下一步　{row.next}</p>
    <div className="flex flex-wrap items-center gap-3 text-[var(--accent-primary)]">
      {locate && <button type="button" onClick={()=>locate(row.message)}>查看原答</button>}
      {/^https?:\/\/[^\s]+$/i.test(row.source) && <a href={row.source} rel="noopener noreferrer" target="_blank">打开出处</a>}
      {edit && !row.withdrawn && <>
        <button type="button" onClick={()=>set("group")}>纠正归组</button>
        {canWithdraw && <button type="button" onClick={()=>set("withdraw")}>撤回依据</button>}
      </>}
    </div>
    {action && edit && !row.withdrawn && <div className="mt-2 flex flex-wrap items-center gap-2">
      {action==="group"?<label>相同组名合并，不同组名拆分，留空恢复自动
        <input className="block max-w-full rounded border bg-[var(--bg-card)] p-1" aria-label="来源组名" maxLength={160} value={value} onChange={e=>update(e.target.value)}/></label>:
        <span>从汇总中撤回这条依据？保留原答和历史。</span>}
      <button type="button" className="review-button" onClick={()=>void edit(action==="group"?value.trim():undefined).then(()=>set(null))}>确认</button>
      <button type="button" onClick={()=>set(null)}>取消</button>
    </div>}
  </div>;
}

export function BlindProofs({group,groups,locate,change}:{group:Group;groups:readonly Group[];locate?:(id:number)=>void;change?:Change}){
  const report=group.report!;
  const refs=groups.filter(g=>g.published && g.report?.root===report.root && g.report.round<=report.round)
    .flatMap(g=>g.report!.rows.map((row,index)=>({row,index,id:g.id})));
  const rows=refs.map(r=>r.row);
  const active=rows.filter(r=>!r.withdrawn);
  const failures=active.filter(r=>r.kind==="反例");
  const unknown=active.filter(r=>!sourceKey(r.source)||r.kind==="未决");
  const groupsBySource=proofGroups(active).sort((a,b)=>Number(b.some(r=>r.kind==="反例"))-Number(a.some(r=>r.kind==="反例")));
  const first=failures[0]??unknown[0]??active.find(r=>r.kind==="修正")??active[0];
  const complete=groups.some(g=>g.published && g.report?.root===report.root && g.report.round===2);
  const reason=complete && report.round===1?"首轮已保留 · 交叉验证已公开":report.reason;
  const entry=(row:Proof)=>{
    const ref=refs.find(item=>item.row===row)!;
    return <Entry key={ref.id+":"+ref.index} row={row} locate={locate} edit={change ? key=>change(ref.id,ref.index,key):undefined}/>;
  };
  return <section className="mb-3 max-w-full border-b border-[var(--border-hairline)] pb-3 text-[13px] leading-6 [overflow-wrap:anywhere]">
    <strong>{report.round?"深度验证 "+report.round+"/2":"盲答依据"} · {reason}</strong>
    <p className={failures.length?"text-[var(--status-err)]":""}>
      {failures.length?"存在反例，需复核":active.length?"成员报告，未经系统实测":"依据已撤回，需重新验证"}
      {" · 反例 "+failures.length+" · 待查 "+unknown.length}</p>
    {unknown.length>0 && <p>未决风险　{unknown[0]!.limit}</p>}
    {first && <><p>{first.claim} · {first.result}</p><p>建议先做　{first.next}</p></>}
    <details><summary className="cursor-pointer text-[var(--accent-primary)]">逐条核对依据与局限 · {active.length} 条</summary>
      {groupsBySource.map(items=><div key={rows.indexOf(items[0]!)}>
        <strong>{items[0]!.override?"手动归组 "+items[0]!.override:items.length>1?"同源 · "+items.length+" 条":sourceKey(items[0]!.source)?"出处":"来源待查"}</strong>
        {[...new Set(items.map(i=>i.source))].map(s=><p key={s} className="font-mono text-xs">{s}</p>)}
        {items.map(entry)}
      </div>)}
      {rows.some(r=>r.withdrawn)&&<details><summary>已撤回</summary>{rows.filter(r=>r.withdrawn).map(entry)}</details>}
    </details>
  </section>;
}

export function ReviewProofs({evidence,regroup}:{evidence:Evidence[];regroup?:(id:string,index:number,key:string)=>Promise<void>}){
  const refs=evidence.filter(e=>e.provenance==="reported" && e.status==="valid")
    .flatMap(e=>extractProofs(e.label,"成员自述",0).map((row,index)=>({e,index,row:{...row,override:e.source_groups?.[index]}})));
  const rows=refs.map(ref=>ref.row);
  if(!rows.length)return null;
  return <details><summary className="cursor-pointer">结论与出处 · {rows.length} 条自述，实测回执另列</summary>
    {proofGroups(rows).map((items,i)=><div key={i}>
      <strong>{items.length>1?"同源 · ":""}{items[0]!.source}</strong>
      {items.map(row=>{
        const {e,index}=refs.find(ref=>ref.row===row)!;
        return <div key={e.id+":"+index}>
          <Entry row={row} canWithdraw={false} edit={regroup?key=>regroup(e.id,index,key??""):undefined}/>
          {e.receipt_ids?.map(id=>{
            const receipt=evidence.find(r=>r.id===id && r.provenance==="system_exec");
            return receipt?<details key={id}><summary>本次引用 · {receipt.label} · {receipt.status==="retracted"?"已撤回":"退出码 "+receipt.exit_code}</summary>
              <p>{receipt.commit} · {receipt.env}</p><code>{receipt.output_sha256}</code><pre>{receipt.detail}</pre>
            </details>:<p key={id}>回执待查</p>;
          })}
        </div>;
      })}
    </div>)}
  </details>;
}
