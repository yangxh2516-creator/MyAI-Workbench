import type {LiveDisplay,WebSocketEvent} from "./contracts.ts";

export type DisplayEvent=Extract<WebSocketEvent,{type:"context_compaction"|"run_progress"|"text_delta"|"run_activity"}>;

// The cache contains only the same public fragments used by the live UI.
// Never reconstruct it from raw tool, reasoning or action records.
export function appendDisplay(previous:LiveDisplay|undefined,event:DisplayEvent):LiveDisplay {
  const seq=event.seq ?? (previous?.seq??0)+1;
  if (previous && seq<=previous.seq) return previous;
  const frame:LiveDisplay={text:"",progress:[],activities:[],...previous,seq,at:event.at??Date.now()};
  if(event.type==="context_compaction") {
    frame.compacting=event.active;
  } else if(event.type==="text_delta") {
    const text=frame.text+event.text;
    frame.text=text.length<=128000 ? text : "…"+text.slice(-127999).replace(/^[\uDC00-\uDFFF]/,"");
  } else if(event.type==="run_progress") {
    frame.text="";
    if(event.text) {
      const rows=[...frame.progress.slice(-99),event.text.slice(0,8192)];
      let size=0;
      for(let i=rows.length-1;i>=0;i--) {
        size+=rows[i]!.length;
        if(size>64000){rows.splice(0,i+1);break;}
      }
      frame.progress=rows;
    }
  } else {
    const {kind,label,detail}=event;
    const item={kind,label,...(kind!=="reasoning" && detail && {detail})};
    const last=frame.activities.at(-1);
    if (last?.kind===kind && last.label===label && last.detail===item.detail) return frame;
    frame.activities=[...frame.activities.slice(-11),item];
  }
  return frame;
}
