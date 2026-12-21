import type { DatabaseSync } from "node:sqlite";

// A database ID is stable for navigation. Numbering in ChatPane is per work
// and room, excluding system events. Never return one in place of the other.
export function roomNumbers(db:DatabaseSync, refs:Iterable<{work_id:string;room:string;id:number}>) {
  const groups=new Map<string,{work:string;room:string;ids:Set<number>;max:number}>();
  for (const {work_id:work,room,id} of refs) {
    const key=JSON.stringify([work,room]);
    let group=groups.get(key);
    if (!group) groups.set(key,group={work,room,ids:new Set(),max:0});
    group.ids.add(id);
    group.max=Math.max(group.max,id);
  }
  const numbers=new Map<number,number>();
  if (!groups.size) return numbers;
  // One indexed scan per room regardless of the number of requested references.
  // Apply the target list after numbering. No content or attachments are read.
  const query=db.prepare(`SELECT id,n FROM (
    SELECT id,row_number() OVER (ORDER BY id) AS n FROM messages
    WHERE work_id=? AND room=? AND sender_kind!='system' AND id<=?
  ) WHERE id IN (SELECT value FROM json_each(?))`);
  for (const {work,room,ids,max} of groups.values()) {
    for(const r of query.iterate(work,room,max,JSON.stringify([...ids])))numbers.set(Number(r.id),Number(r.n));
  }
  return numbers;
}
