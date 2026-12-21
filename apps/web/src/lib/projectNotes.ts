import type {ProjectNote} from "@myai/shared/contracts";
export const categories={
  goal:["目标","Goal"],preference:["偏好","Preference"],decision:["决定","Decision"],
  lesson:["经验","Lesson"],rule:["禁止事项","Restriction"],todo:["待办","Next step"]
} as const;
export const noteLabel=(key:ProjectNote["category"],en:boolean)=>categories[key][en?1:0];

export function noteQuote(rows:ProjectNote[],en:boolean,numbers:ReadonlyMap<number,number>=new Map()) {
  if(!rows.length)return "";
  const text=(s:string)=>s.replace(/[\r\n\t\u2028\u2029]+/g," ").replace(/@(?=\S)/g,"@ ").trim();
  const lines=[en?"Selected project notes. Reference only. No new permissions.":
    "我选中的项目记忆，仅供参考，不授予操作权限。"];
  for(const r of rows){
    if(r.work_id!==rows[0]!.work_id || r.room!==rows[0]!.room || r.source_status==="withdrawn")return "";
    const display=r.source_msg_id&&numbers.get(r.source_msg_id);
    if(r.source_msg_id&&!display)return "";
    const ref=display?"#"+display:en?"manual":"手记";
    lines.push("["+noteLabel(r.category,en)+" · "+ref+" · v"+r.revision+"] "+text(r.content));
    if(r.reason)lines.push((en?"Reason · ":"依据 · ")+text(r.reason));
  }
  return lines.map(line=>"> "+line).join("\n");
}

export function verifyQuote(selected:ProjectNote[],current:ProjectNote[],en:boolean,numbers?:ReadonlyMap<number,number>) {
  const rows=selected.map(old=>current.find(n=>n.note_id===old.note_id && n.work_id===old.work_id &&
    n.room===old.room && n.revision===old.revision && n.source_status===old.source_status && n.source_msg_id===old.source_msg_id));
  return rows.every((n):n is ProjectNote=>!!n)?noteQuote(rows,en,numbers):"";
}
