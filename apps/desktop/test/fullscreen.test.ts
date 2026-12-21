import {execFileSync} from "node:child_process";
import {EventEmitter} from "node:events";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {expect,it,vi} from "vitest";

it.runIf(process.platform==="win32")("checks monitor coverage using hidden native windows",()=>{
  const dir=mkdtempSync(join(tmpdir(),"myai-fullscreen-"));
  try{
    const exe=join(dir,"probe.exe");
    const csc=join(process.env.SystemRoot!,"Microsoft.NET","Framework","v4.0.30319","csc.exe");
    execFileSync(csc,["/nologo","/out:"+exe,"/main:FullscreenProbe",
      join(import.meta.dirname,"../src/Fullscreen.cs"),join(import.meta.dirname,"FullscreenProbe.cs")],{windowsHide:true});
    execFileSync(exe,[],{windowsHide:true,timeout:5000});
  }finally{rmSync(dir,{recursive:true,force:true});}
},10000);

it("waits for a monitor result, suppresses updates during fullscreen and restores compact without focus",async()=>{
  const ipcMain=new EventEmitter();
  const screen=Object.assign(new EventEmitter(),{getDisplayMatching:()=>({workArea:{x:0,y:0,width:1600,height:900}})});
  const root=tmpdir();
  const page=(url:string)=>Object.assign(new EventEmitter(),{
    mainFrame:{url},send:vi.fn(),setWindowOpenHandler:vi.fn(),
    session:{setPermissionRequestHandler:vi.fn(),webRequest:{onBeforeRequest:vi.fn()}}
  });
  const owner={webContents:page("http://localhost/"),isDestroyed:()=>false,getBounds:()=>({})};
  const panel=Object.assign(new EventEmitter(),{
    webContents:page(pathToFileURL(join(root,"apps/web/dist/island/index.html")).href),
    getNativeWindowHandle:()=>Buffer.alloc(8),isDestroyed:()=>false,setBounds:vi.fn(),
    showInactive:vi.fn(),hide:vi.fn(),loadFile:async()=>{},destroy:()=>panel.emit("closed")
  });
  const stop=vi.fn();
  let report!:(hidden:boolean)=>void;
  vi.doMock("../src/watch-fullscreen.ts",()=>({watchFullscreen:(_:string,__:Buffer,cb:typeof report)=>{report=cb;return stop;}}));
  vi.doMock("electron",()=>({ipcMain,screen,BrowserWindow:class{constructor(){return panel;}}}));
  const {installIsland}=await import("../src/island.ts");
  const dispose=installIsland(owner as unknown as Electron.BrowserWindow,"http://localhost",root,root,vi.fn());
  const state=(pending:number)=>ipcMain.emit("island:state",{sender:owner.webContents,senderFrame:owner.webContents.mainFrame},
    {mode:"live",online:true,members:[],pending});
  const action=(cmd:string)=>ipcMain.emit("island:action",{sender:panel.webContents,senderFrame:panel.webContents.mainFrame},cmd);
  try{
    state(1);action("ready");report(true);
    expect(panel.showInactive).not.toHaveBeenCalled();
    report(false);action("expand");
    expect(panel.showInactive).toHaveBeenCalledTimes(1);
    report(true);state(2);action("expand");report(true);
    expect(panel.hide).toHaveBeenCalledTimes(1);
    expect(owner.webContents.send).toHaveBeenCalledWith("island:notice","cancelWorks");
    expect(panel.showInactive).toHaveBeenCalledTimes(1);
    report(false);
    expect(panel.webContents.send).toHaveBeenLastCalledWith("island:render",expect.objectContaining({pending:2}),false);
    expect(panel.showInactive).toHaveBeenCalledTimes(2);
    report(true);dispose();report(false);
    expect(stop).toHaveBeenCalledOnce();
    expect(panel.showInactive).toHaveBeenCalledTimes(2);
  }finally{
    dispose();vi.doUnmock("electron");vi.doUnmock("../src/watch-fullscreen.ts");
  }
});
