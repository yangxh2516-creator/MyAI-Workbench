import {useEffect,useMemo,useRef,useState} from "react";
import {createPortal} from "react-dom";
import type {ComponentProps} from "react";
import type {TaskPlanPanel} from "../components/TaskPlanPanel.tsx";
import {api} from "../lib/api.ts";
import {phoneUsage,type PhoneUsage} from "@myai/shared/phone";
import {phoneView} from "../lib/phoneView.ts";
import {PhoneView} from "./PhoneView.tsx";

export function MobilePreview({props,close}:{props:ComponentProps<typeof TaskPlanPanel>;close:()=>void}) {
  const ref=useRef<HTMLDialogElement>(null);
  const {work,agents,model,groups,messages,actions}=props;
  useEffect(()=>{
    const dialog=ref.current!;
    if (dialog.showModal) dialog.showModal();else dialog.open=true;
    return ()=>dialog.close?.();
  },[]);
  const [report,setReport]=useState<{id:string;usage:PhoneUsage}>();
  useEffect(()=>{
    let cancelled=false;
    void api.usageHistory(7,work.id,true).then(data=>{
      if(!cancelled)setReport({id:work.id,usage:phoneUsage(data,work.members)});
    }).catch(()=>{if(!cancelled)setReport(undefined);});
    return ()=>{cancelled=true;};
  },[work.id,work.members,groups]);
  const view=useMemo(()=>model.data && phoneView(work,model.data,groups,messages??new Map(),agents,actions?.quotas),
    [work,model.data,groups,messages,agents,actions?.quotas]);
  if (!view) return null;
  return createPortal(<dialog ref={ref} aria-label="手机只读预览" className="phone-shell"
    onCancel={e=>{e.preventDefault();close();}}><PhoneView local={{...view,usage:report?.id===work.id?report.usage:undefined}} close={close}/></dialog>,document.body);
}
