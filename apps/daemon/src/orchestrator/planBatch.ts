import {aiCheckRequest} from "@myai/shared/contracts";

// The scoped command must be the entire user request. Extra instructions,
// examples, legacy proposal requests and quoted commands never opt in.
export function directCheck(body:string) {
  const text=body.trim().replace(/^(?:@[\w\p{Script=Han}-]+[ \t]+)+/u,"");
  const [marker,command,...rest]=text.split(/\r?\n/);
  if(/^\[MyAI Tasks? r\d+ #[1-9]\d?(?:,[1-9]\d?)*\]$/.test(marker!) &&
    (command===aiCheckRequest.zh || command===aiCheckRequest.en) &&
    rest.every(line=>line.startsWith(">")))return true;
  return /^(?:请)?(?:检查|核对)?任务树\s*第?\s*[1-9]\d?(?:\s*[-~～至到–—]\s*[1-9]\d?)?\s*步[，, ]*(?:(?:完成后|有依据就)(?:直接)?|直接)(?:打勾|标记\s*AI\s*完成)[。！!]?$/i.test(text);
}

// Only one explicit selection per human message. Never infer a range from
// multiple numbers in a description or an example in a quoted block.
export function batchSelection(body:string) {
  const markers=[...body.matchAll(/^\[MyAI Tasks r(\d+) #([1-9]\d?(?:,[1-9]\d?){0,49})\]$/gm)];
  if(markers.length){
    if(/^(?:\s{0,3})(?:`{3,}|~{3,})/m.test(body))return;
    if(markers.length!==1 || /^\[MyAI Task r/m.test(body))return;
    const steps=markers[0]![2]!.split(",").map(Number);
    if(steps.every((n,i)=>n<=50 && (!i || n>steps[i-1]!)))return {steps,revision:Number(markers[0]![1])};
    return;
  }
  const text=body.trim().replace(/^(?:@[\w\p{Script=Han}-]+[ \t]+)+/u,"");
  if(!/^(?:请|帮我|请帮我|把|请把|请检查|检查|请核对|核对)?\s*(?:任务树|任务|task tree)/i.test(text) ||
     !/完成|勾选|打勾|补勾|complete|check off/i.test(text) || /[\r\n`]/.test(text))return;
  const range=/(?:任务树|任务|task tree)\s*(?:第|steps?)?\s*#?([1-9]\d?)\s*(?:步|项)?\s*[-~～至到–—]\s*(?:第|#)?\s*([1-9]\d?)(?!\d)/i.exec(text);
  if(!range || text.match(/\d+/g)?.length!==2)return;
  const from=Number(range[1]),to=Number(range[2]);
  if(from>=to || to>50)return;
  return {steps:Array.from({length:to-from+1},(_,i)=>from+i)};
}
