// Sandboxed Electron preloads are standalone CommonJS scripts.
import type { IslandBridge,IslandNotice,IslandState } from "../../../packages/shared/src/island-types.d.ts";
const {contextBridge,ipcRenderer,webUtils}=require("electron") as typeof import("electron");
if(process.isMainFrame && location.protocol==="http:" && location.hostname==="127.0.0.1") {
  const bridge:IslandBridge={
    publish:(state:IslandState)=>ipcRenderer.send("island:state",state),
    onNotice:handler=>{
      const receive=(_:unknown,message:IslandNotice)=>handler(message);
      ipcRenderer.on("island:notice",receive);
      return ()=>{ipcRenderer.removeListener("island:notice",receive);};
    },
  };
  contextBridge.exposeInMainWorld("myaiIsland",bridge);
  contextBridge.exposeInMainWorld("myaiDesktop",{
    getPathForFile:(file:File)=>{
      try { return webUtils.getPathForFile(file) || null; }
      catch { return null; }
    },
  });
}
