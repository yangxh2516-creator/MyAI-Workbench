import {useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import type { IslandState } from "../../../../packages/shared/src/island-types.d.ts";
import {Island} from "./Island.tsx";

function Panel(){
  const [props,receive]=useState<{state:IslandState;expanded:boolean}>();
  const bridge=window.myaiIslandPanel;
  useEffect(()=>{
    if(!bridge)return;
    const off=bridge.listen((state,expanded)=>receive({state,expanded}));
    bridge.send("ready");
    return off;
  },[bridge]);
  return props && bridge?<Island {...props} send={bridge.send}/>:null;
}
createRoot(document.getElementById("root")!).render(<Panel/>);
