// @vitest-environment jsdom
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { api } from "../src/lib/api.ts";
import { expect,it,vi } from "vitest";
import type { Review } from "@myai/shared/contracts";
import { WorkBriefBar } from "../src/components/WorkBriefBar.tsx";
import { RequestReview, ReviewButton, ReviewCard } from "../src/components/DeliveryReview.tsx";
import type { AgentInfo } from "../src/lib/api.ts";

const review:Review={id:"rev",work_id:"A",author_agent_id:"claude",reviewer_agent_id:"codex",source_run_id:null,source_msg_id:2,review_run_id:"r",
 focus_notes:"",target_ref:"abcd",changed_files_json:"[]",env_check_status:"verified",env_check_detail:"ok",env_checked_head:"abcd",env_worktree_clean:true,
 verdict:"needs_reconfirm",verdict_summary:"check again",same_vendor_warning:false,evidence_json:'[{"id":"e","status":"valid","provenance":"reported","label":"claim"}]',
 history_json:"[]",retracted_at:null,retracted_by:null,retract_reason:null,created_at:1,updated_at:2};
const noop=()=>{};
const props={reviews:[],head:null,decisions:[],proposals:[],snapshots:[],agents:[],onDiff:noop,onReview:noop,onDecision:noop,onBoard:noop};
it("hides the brief for idle work and shows at most three genuine human decisions",()=>{
 const view=(extra:Partial<Parameters<typeof WorkBriefBar>[0]>)=>renderToStaticMarkup(createElement(WorkBriefBar,{...props,...extra}));
 expect(view({})).toBe("");
 expect(view({reviews:[{...review,verdict:"retracted"}]})).toBe("");
 expect(view({reviews:[{...review,verdict:"superseded"}]})).toBe("");
 const fallback=view({reviews:[{...review,id:"retracted-top",verdict:"retracted",reviewer_agent_id:"claude"},{...review,id:"active-old",verdict:"approved",reviewer_agent_id:"codex"}]});
 expect(fallback).toContain("codex");
 expect(fallback).not.toContain("已撤回");
 const html=view({head:"new",reviews:[review],decisions:[1,2,3,4].map(id=>({id,room:"main",summary:"choice-"+id}))});
 expect(html.match(/data-brief-task/g)).toHaveLength(3);
 expect(html).toContain("待重新确认");
 expect(html).toContain("针对旧提交");
});
it("filters the author and labels same-driver review before submission",()=>{
 const agents=[{agent_id:"claude",label:"Original",driver:"claude",enabled:true},{agent_id:"other",label:"Second",driver:"claude",enabled:true}] as AgentInfo[];
 const html=renderToStaticMarkup(createElement(RequestReview,{agents,author:"claude",work:"A",message:2,onClose:noop,onSaved:noop}));
 expect(html).not.toContain('value="claude"');expect(html).toContain("Second");expect(html).toContain("同驱动复核");
 expect(html).toContain("只读检查");expect(html).toContain("额度");expect(html).toContain("复核单");
});
it("distinguishes reported evidence from system checks in the review card",()=>{
 const html=renderToStaticMarkup(createElement(ReviewCard,{review,head:"new",agents:[],bound:true,onSaved:noop,expanded:true}));
 expect(html).toContain("转述");expect(html).toContain("claim");expect(html).toContain("针对旧提交");
});

it("executes a measured check only after confirming the displayed command",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const request=vi.spyOn(api,"runReviewCheck").mockResolvedValue(review);
  const host=document.createElement("div"),root=createRoot(host),saved=vi.fn();
  const click=async(label:string)=>act(async()=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent===label)!.click());
  try {
    await act(async()=>root.render(<ReviewCard review={review} agents={[]} head="abcd" bound="project" onSaved={saved} expanded/>));
    await click("运行系统检查");
    expect(request).not.toHaveBeenCalled();
    expect(host.textContent).toContain("project");
    await click("取消");
    expect(request).not.toHaveBeenCalled();
    await click("运行系统检查");await click("确认");
    expect(request).toHaveBeenCalledExactlyOnceWith("A","rev","git status --porcelain");
    expect(saved).toHaveBeenCalledWith(review);
  } finally {await act(async()=>root.unmount());vi.restoreAllMocks();vi.unstubAllGlobals();}
});

it("dates snapshot review badges against the base HEAD in the card and brief",()=>{
  const snapshot={...review,target_base_head:"base"};
  for (const [head,stale] of [["base",false],["later",true]] as const) {
    const card=renderToStaticMarkup(createElement(ReviewCard,{review:snapshot,head,agents:[],bound:true,onSaved:noop}));
    const brief=renderToStaticMarkup(createElement(WorkBriefBar,{...props,reviews:[snapshot],head}));
    for (const html of [card,brief]) expect(html.includes("针对旧提交")).toBe(stale);
  }
});

it("explains review on hover or focus without dispatching and dismisses on Escape, blur or click",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host),request=vi.fn();
  document.body.append(host);
  const hint=()=>document.querySelector('[role="tooltip"]');
  try {
    await act(async()=>root.render(createElement(ReviewButton,{onRequest:request,subtle:true})));
    const button=host.querySelector("button")!;
    await act(async()=>{button.dispatchEvent(new MouseEvent("mouseover",{bubbles:true}));});
    expect(hint()?.textContent).toContain("只读检查");
    expect(button.getAttribute("aria-describedby")).toBe(hint()?.id);
    await act(async()=>{button.dispatchEvent(new MouseEvent("mouseout",{bubbles:true}));});
    expect(hint()).toBeNull();
    await act(async()=>button.focus());
    expect(hint()?.textContent).toContain("提交后才使用额度");
    await act(async()=>{window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));});
    expect(hint()).toBeNull();
    await act(async()=>button.blur());
    await act(async()=>button.focus());
    await act(async()=>button.blur());
    expect(hint()).toBeNull();
    expect(request).not.toHaveBeenCalled();
    await act(async()=>button.focus());
    await act(async()=>button.click());
    expect(request).toHaveBeenCalledTimes(1);
    expect(hint()).toBeNull();
  } finally {
    await act(async()=>root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
