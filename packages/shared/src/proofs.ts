import {z} from "zod";

export const proofSchema=z.object({
  claim:z.string(),source:z.string(),method:z.string(),result:z.string(),limit:z.string(),next:z.string(),
  kind:z.enum(["支持","反例","修正","未决","无新增"]),author:z.string(),message:z.number(),
  override:z.string().optional(),withdrawn:z.boolean().optional(),
});
export type Proof=z.infer<typeof proofSchema>;
export const reportSchema=z.object({
  round:z.number(),root:z.string(),anchor:z.number(),rows:z.array(proofSchema),reason:z.string()
});
export type ProofReport=z.infer<typeof reportSchema>;
export const proofHint="按重要结论逐行写（最多6条）：依据｜支持/反例/修正/未决/无新增（选一）｜结论｜原始出处（转载填原文URL或文件@版本#行，未知填待查）｜方法｜结果｜局限｜最小验证办法。复测注明独立复测。没有新增可直说无新增，勿编造。";

export function extractProofs(body:string,author:string,message:number):Proof[]{
  const rows:Proof[]=[];
  for(const line of body.split(/\r?\n/)){
    const [tag,kind,claim,source,method,result,limit,next]=line.trim().split(/[｜|]/).map(x=>x.trim().slice(0,350));
    if(tag!=="依据" || !claim || !result)continue;
    const row=proofSchema.safeParse({author,message,kind,claim,source:source||"待查",method:method||"待查",result,limit:limit||"未说明",next:next||"核对原始记录"});
    if(row.success)rows.push(row.data);
    if(rows.length===6)break;
  }
  return rows.length?rows:[{author,message,claim:body.trim().slice(0,240)||"未给出结论",kind:/^(无新增|没有新发现|无新发现)/.test(body.trim())?"无新增":"未决",
    method:"成员自述",source:"待查",result:"未提供结构化依据",limit:"无法独立核实",next:"查阅原文并补充可复现依据"}];
}

export function sourceKey(input:string){
  const text=input.trim();
  if(/^(待查|未知|无|不详|无来源|未提供|unknown|n\/a|—|-)$/i.test(text))return "";
  try {
    const url=new URL(text);
    if(/^https?:$/.test(url.protocol)){
      url.hash="";
      for(const k of [...url.searchParams.keys()])if(/^utm_|^fbclid$/i.test(k))url.searchParams.delete(k);
      url.searchParams.sort();
      return url.href;
    }
  }catch{ /* local reference */ }
  return text.replace(/\\/g,"/").replace(/#L?\d+(?:-L?\d+)?$/,"");
}

export function proofGroups(rows:Proof[]){
  const groups=new Map<string,Proof[]>();
  rows.forEach((row,i)=>{
    const source=sourceKey(row.source);
    const key=row.override?"manual:"+row.override:/独立复测|重新实测|independent retest/i.test(row.method)?"test:"+i:source?"source:"+source:"unknown:"+i;
    groups.set(key,[...(groups.get(key)??[]),row]);
  });
  return [...groups.values()];
}
export function challenges(rows:Proof[]){
  return rows.filter(r=>!r.withdrawn && r.kind!=="无新增" && (r.kind==="反例" || r.kind==="修正" || sourceKey(r.source)))
    .sort((a,b)=>Number(b.kind==="反例")-Number(a.kind==="反例"));
}
