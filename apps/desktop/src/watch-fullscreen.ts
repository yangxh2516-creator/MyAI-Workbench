import {spawn} from "node:child_process";
import {join} from "node:path";

export function watchFullscreen(dir:string, handle:Buffer, update:(hidden:boolean)=>void) {
  if(process.platform!=="win32"){
    update(false);
    return ()=>{};
  }
  const hwnd=handle.length===8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
  const child=spawn(join(dir,"MyAI-Fullscreen.exe"),[String(hwnd),String(process.pid)],{
    windowsHide:true,stdio:["ignore","pipe","ignore"]
  });
  let closed=false;
  // Wait for the initial reading to avoid flashing over an existing game.
  // If the OS blocks the helper, keep the island usable.
  const timer=setTimeout(()=>report(false),2000);
  function report(hidden:boolean){
    clearTimeout(timer);
    if(!closed)update(hidden);
  }
  child.stdout.on("data",(chunk:Buffer)=>{
    const flags=chunk.toString("ascii").match(/[01]/g);
    if(flags)report(flags.at(-1)==="1");
  });
  const failed=()=>report(false);
  child.once("error",failed);
  child.once("close",failed);
  return ()=>{
    closed=true;
    clearTimeout(timer);
    if(child.exitCode===null && !child.killed)child.kill();
  };
}
