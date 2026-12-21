import {it,expect} from "vitest";
import {compactAnchor,fit,islandState,panelBounds,panelSize} from "../src/island-state.ts";

it("keeps the compact and expanded panel inside the working area including negative origins and docked corners",()=>{
  for(const area of [{x:0,y:0,width:1280,height:720},{x:-1440,y:-130,width:1440,height:900},
    {x:2500,y:100,width:160,height:170}]){
    for(const right of [true,false])for(const bottom of [true,false]){
      const size=panelSize(false);
      const pos=fit({...size,x:area.x+(right?area.width-size.width-15:12),y:area.y+(bottom?area.height-size.height-11:8)},area,true);
      const big=panelBounds(pos,true,area);
      for(const rect of [big,pos]){
        expect(rect.x).toBe(right?area.x+area.width-rect.width:area.x);
        expect(rect.y).toBe(bottom?area.y+area.height-rect.height:area.y);
        expect(rect.width).toBeLessThanOrEqual(area.width);
        expect(rect.height).toBeLessThanOrEqual(area.height);
      }
      if(area.width>=336)expect(compactAnchor(big,area)).toEqual(pos);
    }
  }
});
it("bounds off-screen positions when a display is removed without snapping a normal drag",()=>{
  const area={x:0,y:0,width:1200,height:720};
  expect(fit({x:20,y:400,...panelSize(false)},area)).toMatchObject({x:20,y:400});
  expect(fit({x:-430,y:1800,...panelSize(false)},area)).toMatchObject({x:0,y:666});
});
it("keeps only temporary work tokens and short labels when online in live mode",()=>{
  const token="12345678-1234-1234-1234-123456789abc";
  const value={mode:"live",online:true,members:[],picker:[{token,title:"Hello\nworld",current:true,id:"PRIVATE"},
    {token:"file:///no",title:"PRIVATE"}]};
  expect(islandState(value)?.picker).toEqual([{token,title:"Helloworld",current:true}]);
  expect(islandState({...value,mode:"demo"})?.picker).toBeUndefined();
  expect(islandState({...value,online:false})?.picker).toBeUndefined();
});

it("reconstructs a bounded island payload without text, file or account data",()=>{
  const user={id:"codex",label:"Codex",status:"working",percent:112,reset:-1,secret:"PRIVATE"};
  const state={mode:"live",flow:"relay",from:"codex",to:"absent",members:[user],messages:["PRIVATE"],work_id:"PRIVATE"};
  const checked=islandState(state);
  expect(islandState({...state,reviews:2,online:true})?.reviews).toBe(2);
  expect(islandState({...state,reviews:51,online:true})?.reviews).toBe(50);
  expect(islandState({...state,reviews:2,online:false})?.reviews).toBe(0);
  expect(islandState({...state,reviews:"PRIVATE",online:true})?.reviews).toBe(0);
  expect(JSON.stringify(checked)).not.toMatch(/PRIVATE/);
  expect(checked).toMatchObject({flow:"ordinary",members:[{percent:null,reset:null}]});
  expect(islandState({...state,members:[user,user]})).toBeUndefined();
  expect(islandState({...state,members:[{...user,id:"file:///bad"}]})).toBeUndefined();
  expect(islandState({...state,members:Array(17).fill(user)})).toBeUndefined();
});

it("validates cross-work summaries and actionable items only when live and online",()=>{
  const wt="12345678-1234-1234-1234-123456789abc";
  const itk="22345678-1234-1234-1234-123456789abc";
  const raw={
    mode:"live",online:true,members:[],
    worksSummary:[{token:wt,title:"Alpha · 新工作",current:true,running:2,pending:3,reviews:1,work_id:"PRIVATE"}],
    items:[{
      token:itk,workToken:wt,workTitle:"Alpha · 新工作",agentId:"codex",agentLabel:"Codex",roomLabel:"公共圆桌",
      kind:"question",mode:"suggestion",scope:"read",title:"默认展示哪种视图？",options:["列表","网格"],recommended:0,allowText:true,secret:"PRIVATE",
    }],
    busyToken:itk,feedback:"已同步",
  };
  const live=islandState(raw);
  expect(live?.worksSummary).toEqual([{token:wt,title:"Alpha · 新工作",current:true,running:2,pending:3,reviews:1}]);
  expect(live?.items).toHaveLength(1);
  expect(live?.items?.[0]).toMatchObject({token:itk,kind:"question",options:["列表","网格"],recommended:0,allowText:true});
  expect(JSON.stringify(live)).not.toMatch(/PRIVATE/);
  expect(islandState({...raw,online:false})?.worksSummary).toBeUndefined();
  expect(islandState({...raw,online:false})?.items).toBeUndefined();
  expect(islandState({...raw,mode:"demo"})?.worksSummary).toBeUndefined();
});
