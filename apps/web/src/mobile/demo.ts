import {localDay} from "@myai/shared/daily";
import type { PhoneView,PhoneStep } from "../lib/phoneView.ts";

function sample(titles:string[],done:number):PhoneStep[] {
  const deps=[[],[0],[0],[1,2],[3],[4],[5]];
  return titles.map((title,i)=>({
    id:String(i),title,criteria:[
      "保留原始文件、页码和数据来源。","每个字段都能定位到原始列名。","标出缺少单位的记录，保留原始数值。",
      "交叉检查两份资料，把分歧单独列出。","确认统计范围后，分别整理可比较的数据。",
      "标明分组和样本量，附上可核对的图例。","核对交付清单和全部来源。"
    ][i]!,depends_on:deps[i]!.map(String),
    agent:["codex","gemini","claude","codex","claude","gemini","codex"][i],
    ai:i<done?"gate":undefined,
    state:i<done?"done":deps[i]!.every(n=>n<done)?"open":"waiting",
  }));
}

export function demoViews(now:number):PhoneView[] {
  const samples=[15600,25100,11700,36800,6200,19400,31500];
  const days=samples.map((value,i)=>{
    const date=new Date(now);date.setDate(date.getDate()-6+i);
    const stamp=[date.getFullYear(),String(date.getMonth()+1).padStart(2,"0"),String(date.getDate()).padStart(2,"0")].join("-");
    return {date:stamp,input_tokens:value*.8,output_tokens:value*.2,runs:4,complete_runs:4,reported_runs:4,cost_runs:0};
  });
  const sum=samples.reduce((a,b)=>a+b,0);
  const usage={days,agents:[],total:{input_tokens:sum*.8,output_tokens:sum*.2,last_hour_tokens:6200,
    runs:28,complete_runs:28,reported_runs:28,cost_runs:0}};
  const members=[{id:"codex",name:"Codex",active:false,quota:["5 小时剩余 · 82%","本周剩余 · 64%"]},
    {id:"claude",name:"Claude",active:false,quota:[]},
    {id:"gemini",name:"Gemini",active:true,quota:["今日剩余 · 71%"]}];
  const {date,from}=localDay(now);
  const report=sample(["收集站点报表","核对客流字段","检查时间单位","复核缺失样本","按时段分组","绘制客流对比","检查月报"],2);
  report[2]={...report[2]!,state:"review",ai:"gate"};
  return [{today:{date,from,accepted:[2,3]},title:"类芬顿机器学习",goal:"整理两篇文献的实验数据，复核单位后绘图。",
    steps:sample(["登记两份原表","提取实验条件","校对投加单位","交叉复核","确认分组口径","生成对照图","验收清单"],4),
    requests:[{title:"两种投加量可以直接合并吗？",detail:"原表 A 记录催化剂总量，原表 B 只记录铁含量。Claude 建议保留原单位，按投加对象分列。",step:4}],
    members,usage,events:[
      {at:now-60000,agent:"claude",status:"completed",text:"已找到分歧来源。两篇文献的计量对象不同，直接换算会引入额外假设。"},
      {at:now-180000,agent:"codex",status:"completed",text:"完成 48 条实验记录的交叉复核，2 条需要确认分组。"},
      {at:now-310000,agent:"gemini",status:"completed",text:"已标记原表页码及单位，保留原字段。"}]},
    {today:{date,from,accepted:[1]},title:"城市出行月报",goal:"核对三条线路的客流样本，整理分时段报表。",
      steps:report,
      requests:[{title:"第 3 步待核验 · 检查时间单位",detail:"AI 已完成。请在电脑核验，依赖这一步的任务需等待。",step:2}],
      members:[members[0]!,members[2]!,members[1]!],
      events:[{at:now-30000,agent:"gemini",status:"running",text:""},{at:now-245000,agent:"codex",status:"completed",text:"三条线路的进出站字段已经对齐，保留了工作日和周末的原始标签。"}]}];
}
