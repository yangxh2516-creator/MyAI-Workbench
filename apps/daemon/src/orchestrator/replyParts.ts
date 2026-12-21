// Only public assistant text enters this projection. Tool payloads and reasoning
// are never candidates for either the reply or the user-visible progress log.
type Part = { text:string; phase?:string; followedByTool?:boolean };
export class ReplyParts {
  private parts:Part[]=[];
  private current="";
  private currentPhase?:string;
  private sawDelta=false;
  private fallback="";

  push(kind:string, text="", phase?:string) {
    if (kind==="text_delta") {
      this.sawDelta=true;
      this.currentPhase??=phase;
      this.current+=text;
    } else if (kind==="final_text") this.fallback=text;
    else if (kind==="message_break" && this.current) {
      this.parts.push({text:this.current,phase:this.currentPhase??phase});
      this.currentPhase=undefined;
      this.current="";
    } else if (kind==="tool_call" && !this.current) {
      const prev=this.parts.at(-1);
      if (prev) prev.followedByTool=true;
    }
  }

  finish() {
    const pieces:Part[]=this.current ? [...this.parts,{text:this.current,phase:this.currentPhase}] : this.parts;
    const last=pieces.at(-1);
    const progress:string[]=[], body:string[]=[];
    for (const piece of pieces) {
      // Legacy Codex exec omits phase. Require a tool boundary and a later
      // assistant message; never split a single message on paragraph breaks.
      const earlier=piece!==last && !!last?.text.trim() && last.phase!=="commentary";
      const interim=earlier && piece.phase==="codex_unspecified" &&
        (last?.phase==="final_answer" || piece.followedByTool);
      // Some adapters send a separate authoritative final result.
      const confirmed=earlier && !piece.phase && this.fallback.trim()===last?.text.trim();
      if (piece.phase==="commentary" || interim || confirmed) progress.push(piece.text);
      else body.push(piece.text);
    }
    return {body:this.sawDelta ? body.join("\n\n") : this.fallback, progress};
  }
}
