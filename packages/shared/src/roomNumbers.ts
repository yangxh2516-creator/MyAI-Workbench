import type {Message} from "./contracts.ts";

// Match the order of the chat bubbles. System summaries have no visible number.
// Pass the whole scoped conversation, including quoted and non-linkable rows.
export function numberRoom<T extends Pick<Message,"id"|"work_id"|"room"|"sender_kind">>(
  messages:Iterable<T>,work:string,room:string,
) {
  const ordered:T[]=[];
  const numbers=new Map<number,number>();
  for(const m of messages) {
    if (m.work_id!==work || m.room!==room || m.sender_kind==="system" || numbers.has(m.id)) continue;
    ordered.push(m);
    numbers.set(m.id,ordered.length);
  }
  return {ordered,numbers};
}
