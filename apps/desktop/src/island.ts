import {BrowserWindow,ipcMain,screen,type IpcMainEvent,type Rectangle,type Point} from "electron";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import type {IslandNotice,IslandState} from "../../../packages/shared/src/island-types.d.ts";
import {compactAnchor,fit,islandState,panelBounds,panelSize} from "./island-state.ts";
import {watchFullscreen} from "./watch-fullscreen.ts";

export function installIsland(owner:BrowserWindow,origin:string,root:string,preloads:string,wake:()=>void) {
  const file=join(root,"apps","web","dist","island","index.html");
  const expected=pathToFileURL(file).href;
  let win:BrowserWindow|undefined,latest:IslandState|undefined;
  let anchor:Rectangle|undefined,drag:{point:Point;rect:Rectangle}|undefined;
  let expanded=false,ready=false,disposed=false,blocked=true;
  function tell(notice:IslandNotice){
    if(!disposed && !owner.isDestroyed())owner.webContents.send("island:notice",notice);
  }
  function render(){
    if(!win || !ready || blocked || !latest || win.isDestroyed())return;
    // Never send work titles or message contents while collapsed.
    const payload=expanded ? latest : {
      ...latest,picker:undefined,worksSummary:undefined,items:undefined,busyToken:undefined,feedback:undefined,
    };
    win.webContents.send("island:render",payload,expanded);
  }
  function showIfReady(){
    if(!win || !ready || blocked || win.isDestroyed())return;
    render();
    win.showInactive();
  }
  function relocate(){
    if(!win || !anchor || win.isDestroyed())return;
    drag=undefined;
    const area=screen.getDisplayMatching(anchor).workArea;
    anchor=fit(anchor,area);
    win.setBounds(panelBounds(anchor,expanded,area));
  }
  function hide(){
    const previous=win;
    win=undefined;ready=false;expanded=false;drag=undefined;
    if(previous && !previous.isDestroyed())previous.destroy();
  }
  function start(){
    const area=screen.getDisplayMatching(anchor??owner.getBounds()).workArea;
    const size=panelSize(false);
    anchor=fit(anchor??{...size,x:area.x+(area.width-size.width)/2,y:area.y+14},area);
    const panel=new BrowserWindow({...anchor,show:false,frame:false,transparent:true,hasShadow:false,
      alwaysOnTop:true,skipTaskbar:true,fullscreenable:false,minimizable:false,maximizable:false,
      resizable:false,movable:false,autoHideMenuBar:true,backgroundColor:"#00000000",
      webPreferences:{partition:"myai-island",preload:join(preloads,"panel-preload.cjs"),
        sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,devTools:false}});
    win=panel;
    blocked=true;
    const stopWatching=watchFullscreen(preloads,panel.getNativeWindowHandle(),hidden=>{
      if(win!==panel || panel.isDestroyed() || blocked===hidden)return;
      blocked=hidden;
      if(!hidden){showIfReady();return;}
      panel.hide();
      drag=undefined;
      if(expanded){
        expanded=false;
        tell("cancelWorks");
        relocate();
      }
    });
    const wc=panel.webContents;
    wc.setWindowOpenHandler(()=>({action:"deny"}));
    wc.on("will-frame-navigate",e=>e.preventDefault());
    wc.session.setPermissionRequestHandler((_wc,_p,done)=>done(false));
    wc.session.webRequest.onBeforeRequest((details,callback)=>{
      callback({cancel:!details.url.startsWith(pathToFileURL(join(root,"apps","web","dist","island")).href+"/")});
    });
    screen.on("display-removed",relocate);
    screen.on("display-metrics-changed",relocate);
    panel.once("closed",()=>{
      stopWatching();
      screen.removeListener("display-removed",relocate);
      screen.removeListener("display-metrics-changed",relocate);
      if(win===panel){win=undefined;ready=false;expanded=false;drag=undefined;tell("disable");}
    });
    const failed=()=>{if(win===panel){hide();tell("unavailable");}};
    wc.once("render-process-gone",failed);
    void panel.loadFile(file).catch(failed);
  }
  function receive(e:IpcMainEvent,raw:unknown) {
    if(disposed||e.sender!==owner.webContents||!e.senderFrame||e.senderFrame!==owner.webContents.mainFrame)return;
    let page:URL;
    try{page=new URL(e.senderFrame.url);}catch{return;}
    if(page.origin!==origin || (page.pathname!=="/" && page.pathname!=="/index.html"))return;
    const state=islandState(raw);
    if(!state)return;
    latest=state;
    if(state.mode==="off"){hide();return;}
    try{if(!win)start();else render();}
    catch{hide();tell("unavailable");}
  }
  function move(end:boolean){
    if(!drag || !win)return;
    const pointer=screen.getCursorScreenPoint();
    const area=screen.getDisplayNearestPoint(pointer).workArea;
    const {rect,point}=drag;
    const next=fit({...rect,x:rect.x+pointer.x-point.x,y:rect.y+pointer.y-point.y},area,end);
    win.setBounds(next);
    anchor=compactAnchor(next,area);
    if(end)drag=undefined;
  }
  function action(e:IpcMainEvent,cmd:unknown){
    if(!win||disposed||win.isDestroyed()||e.sender!==win.webContents||!e.senderFrame||
      e.senderFrame!==win.webContents.mainFrame||e.senderFrame.url!==expected)return;
    if(cmd==="ready"){ready=true;showIfReady();return;}
    if(!ready || blocked)return;
    if(expanded && latest?.mode==="live" && latest.online) {
      if(cmd==="works" || cmd==="cancelWorks"){tell(cmd);return;}
      if(cmd && typeof cmd==="object" && "pick" in cmd) {
        const pick=cmd.pick;
        if(typeof pick==="string" && (latest.picker?.some(p=>p.token===pick) || latest.worksSummary?.some(w=>w.token===pick)))tell({pick});
        return;
      }
      if(cmd && typeof cmd==="object" && "jump" in cmd) {
        const jump=cmd.jump;
        if(typeof jump==="string" && (latest.items?.some(i=>i.token===jump) || latest.worksSummary?.some(w=>w.token===jump))){
          wake();tell({jump});
        }
        return;
      }
      if(cmd && typeof cmd==="object" && "answer" in cmd && cmd.answer && typeof cmd.answer==="object") {
        const ans=cmd.answer as {token?:unknown;option?:unknown;text?:unknown};
        const item=typeof ans.token==="string" ? latest.items?.find(i=>i.token===ans.token && i.kind==="question") : undefined;
        if(item) {
          const opt=typeof ans.option==="number" && Number.isInteger(ans.option) && item.options && ans.option>=0 && ans.option<item.options.length ? ans.option : undefined;
          const txt=typeof ans.text==="string" ? ans.text.trim().slice(0,1000) : "";
          if(opt!==undefined) tell({answer:{token:item.token,option:opt}});
          else if(txt && item.allowText) tell({answer:{token:item.token,text:txt}});
        }
        return;
      }
    }
    if(cmd==="open"||cmd==="inbox"||cmd==="usage"||cmd==="tree"){
      wake();
      if(cmd!=="open" && latest?.mode==="live")tell(cmd);
    }else if(cmd==="disable"){
      hide();tell("disable");
    }else if(cmd==="start"){
      drag={point:screen.getCursorScreenPoint(),rect:win.getBounds()};
    }else if(cmd==="move" || cmd==="end"){
      move(cmd==="end");
    }else if((cmd==="expand" || cmd==="collapse") && !drag && expanded!==(cmd==="expand")){
      if(cmd==="collapse")tell("cancelWorks");
      expanded=cmd==="expand";relocate();render();
    }
  }
  ipcMain.on("island:state",receive);
  ipcMain.on("island:action",action);
  owner.webContents.on("did-start-loading",hide);
  owner.webContents.on("render-process-gone",hide);
  return ()=>{
    disposed=true;hide();
    ipcMain.removeListener("island:state",receive);
    ipcMain.removeListener("island:action",action);
    owner.webContents.removeListener("did-start-loading",hide);
    owner.webContents.removeListener("render-process-gone",hide);
  };
}
