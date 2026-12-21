import {expect,it} from "vitest";
import {claudeWindows,ClaudeQuotaTracker} from "../src/drivers/claudeQuota.ts";

it("recognizes explicit structured percentages without guessing from reset-only frames",()=>{
  const tracker=new ClaudeQuotaTracker();
  const base={agent_id:"claude",checked_at:0,reset_at:null,quotas:[],quota_note:null};
  const frames=claudeWindows({unified_windows:{five_hour:{used_percentage:20.3,resets_at:3600},
    seven_day:{utilization:0.53,resetsAt:7200},seven_day_opus:{used_percentage:115}}});
  expect(frames.map(f=>f.remaining)).toEqual([79.7,47]);
  tracker.record("claude",frames,1000);
  tracker.record("claude",claudeWindows({status:"allowed",rateLimitType:"five_hour",resetsAt:3600}),3000);
  expect(tracker.merge(base,4000).quotas.map(q=>q.value)).toEqual(["79.7%","47%"]);
  expect(tracker.merge(base,901000)).toEqual(base);
  tracker.record("claude",frames,902000);
  tracker.record("claude",claudeWindows({status:"rejected",rateLimitType:"five_hour",resetsAt:3600}),903000);
  expect(tracker.merge(base,904000).quotas[0]?.value).toBe("已限额");
});

it("expires independent limits, clears account changes and never reinterprets missing numbers",()=>{
  const tracker=new ClaudeQuotaTracker();
  const base={agent_id:"claude",checked_at:0,reset_at:null,quotas:[],quota_note:null};
  const update=claudeWindows({rateLimitType:"five_hour",utilization:0.27,resetsAt:120,status:"allowed"});
  tracker.record("claude",update,1000);
  tracker.record("claude",claudeWindows({rateLimitType:"seven_day",resetsAt:3200,status:"allowed"}),2000);
  expect(tracker.merge(base,3000).quotas.map(q=>q.value)).toEqual(["73%","未报告比例"]);
  expect(tracker.merge({...base,agent_id:"claude2"},3000).quotas).toEqual([]);
  expect(tracker.merge(base,120000).quotas.map(q=>q.value)).toEqual(["未报告比例"]);
  expect(tracker.merge(base,902000)).toEqual(base);
  tracker.record("claude",update,1000);
  tracker.clear("claude");
  expect(tracker.merge(base,1100)).toEqual(base);
});
