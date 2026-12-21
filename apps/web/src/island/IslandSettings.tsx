import {useState} from "react";
import type { IslandMode,IslandOptions,IslandState } from "../../../../packages/shared/src/island-types.d.ts";
import {Island} from "./Island.tsx";
import {defaults} from "./model.ts";

export function IslandSettings({options=defaults,en,disabled,save}:{
  options?:IslandOptions;en:boolean;disabled:boolean;save:(next:IslandOptions)=>void;
}){
  const [preview,setPreview]=useState(false);
  const available=!!window.myaiIsland;
  const sample:IslandState={...options,mode:"demo",online:true,en,flow:"ordinary",pending:0,members:[]};
  return <div className="mi-settings border-t border-[var(--border-hairline)] pt-4">
    <label className="flex items-center justify-between gap-3">
      <b>{en?"Desktop island":"桌面灵动岛"}</b>
      <select disabled={disabled||!available} value={options.mode}
        className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2 py-1"
        onChange={e=>save({...options,mode:e.target.value as IslandMode})}>
        <option value="off">{en?"Off":"关闭"}</option>
        <option value="demo">{en?"Demo data":"模拟演示"}</option>
        <option value="live">{en?"Current work":"当前工作"}</option>
      </select>
    </label>
    <p className="my-2 text-[12px] leading-relaxed text-[var(--text-secondary)]">{available?
      en?"Stays visible when minimized. Hover to expand. Switch work shows titles and changes the main window too. Drag to dock or use × to turn off.":
      "主窗口收进托盘后仍显示。悬停展开，点「切换工作」显示工作标题并同步主窗口。拖动手柄贴边，点 × 完全关闭。":
      en?"Floating windows require the desktop app. You can try the demo here.":"悬浮窗需在桌面版开启。这里可以先看模拟演示。"}</p>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={options.motion&&!options.eco} disabled={disabled||options.eco}
          onChange={e=>save({...options,motion:e.target.checked})}/>{en?"Animation":"开启动效"}</label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={options.eco} disabled={disabled}
          onChange={e=>save({...options,eco:e.target.checked})}/>{en?"Power saver":"省电模式"}</label>
      <button type="button" aria-expanded={preview} className="cursor-pointer text-[var(--accent-primary)]"
        onClick={()=>setPreview(!preview)}>{preview?(en?"Hide preview":"收起示例"):(en?"Preview":"预览示例")}</button>
    </div>
    {options.eco && <p className="mt-2 text-[12px] text-[var(--text-secondary)]">
      {en?"Animation and demo cycling are paused. The expanded countdown updates every minute.":"省电模式下停用动效和自动演示。展开时倒计时每分钟刷新。"}</p>}
    {preview && <div className="mt-4 flex justify-center"><Island state={sample} expanded preview send={()=>{}}/></div>}
  </div>;
}
