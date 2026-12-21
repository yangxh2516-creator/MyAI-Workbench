import type { IslandPanel,IslandState } from "../../../packages/shared/src/island-types.d.ts";
const {contextBridge,ipcRenderer}=require("electron") as typeof import("electron");
if(process.isMainFrame && location.protocol==="file:"){
  const panel:IslandPanel={
    send:action=>ipcRenderer.send("island:action",action),
    listen:handler=>{
      const receive=(_:unknown,state:IslandState,expanded:boolean)=>handler(state,expanded);
      ipcRenderer.on("island:render",receive);
      return ()=>{ipcRenderer.removeListener("island:render",receive);};
    },
  };
  contextBridge.exposeInMainWorld("myaiIslandPanel",panel);
}
