// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Message } from "@myai/shared/contracts";
import { CompactDialog } from "../src/components/CompactDialog.tsx";
import { api, type AgentInfo } from "../src/lib/api.ts";

it("shows original UI numbers across system notices and submits only on confirmation", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const proto = HTMLDialogElement.prototype;
  const oldShow = proto.showModal, oldClose = proto.close;
  proto.showModal = vi.fn();
  proto.close = vi.fn();
  const onConfirm = vi.fn(), onCancel = vi.fn();
  const messages = [
    { sender_kind: "system", sender_id: "system", content_md: "notice" },
    { sender_kind: "human", sender_id: "human", content_md: "完整原文" },
  ] as Message[];
  const draft = "- [human #1] 原文\n- [agent #1] 错误引用\n- [human #3] 已删除";
  const click = (label: string) => act(() => {
    [...host.querySelectorAll("button")].find(b => b.textContent === label)!.click();
  });
  try {
    act(() => root.render(<CompactDialog initial="人工内容" draft={draft} count={1} pending={false}
      messages={messages} onConfirm={onConfirm} onCancel={onCancel} />));
    expect(host.querySelector("textarea")?.value).toBe("人工内容");
    click("恢复本地摘录");
    click("#1");
    expect(host.textContent).toContain("完整原文");
    expect(host.querySelectorAll("[aria-pressed]")).toHaveLength(1);
    expect(onConfirm).not.toHaveBeenCalled();
    click("确认压缩");
    expect(onConfirm).toHaveBeenCalledWith(draft);
    click("取消");
    expect(onCancel).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    proto.showModal = oldShow;
    proto.close = oldClose;
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([false,true])("requires explicit sending and review and keeps edits separate (resume %s)",async resume=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const proto = HTMLDialogElement.prototype;
  const oldShow = proto.showModal,oldClose = proto.close;
  proto.showModal = vi.fn();
  proto.close = vi.fn();
  const digest = "d".repeat(64);
  const estimate = vi.spyOn(api,"estimateHandoff").mockResolvedValue({
    digest,destination:"CLI · codex",messages:3,model:null,previous:true,characters:123,calls:1,steps:0,board_items:0,
  });
  const generate = vi.spyOn(api,"generateHandoff").mockResolvedValue({
    summary:"当前目标 [human #2] 完成验证 [codex #7]",calls:1,human_sources:[14,18,19],manual_only:[19],
  });
  if(resume){
    const info={digest,destination:"CLI · codex",messages:30,model:null,previous:true,characters:371859,calls:19,steps:0,board_items:0,parallel:true};
    estimate.mockResolvedValueOnce(info).mockResolvedValue({...info,saved:18});
    generate.mockRejectedValueOnce(new Error("第 19/19 步（合并）未返回正式正文"));
  }
  const messages = [
    {id:4,sender_kind:"human",sender_id:"human",content_md:"不再包含的旧要求"},
    {id:12,sender_kind:"system",sender_id:"system",content_md:"交接"},
    {id:14,sender_kind:"human",sender_id:"human",content_md:"完成验证"},
    {id:16,sender_kind:"agent",sender_id:"codex",content_md:"正在验证"},
    {id:18,sender_kind:"human",sender_id:"human",content_md:"暂不发布"},
    {id:19,sender_kind:"human",sender_id:"human",content_md:"已隐藏的凭据"},
  ] as Message[];
  const agents = [
    {agent_id:"codex",label:"龙妹",enabled:true,capabilities:{canEnforceReadOnly:true}},
    {agent_id:"other",label:"其他成员",enabled:true,capabilities:{canEnforceReadOnly:true}},
  ] as AgentInfo[];
  const onConfirm = vi.fn();
  const click = (label:string)=>act(async()=>{
    [...host.querySelectorAll("button")].find(b=>b.textContent===label)!.click();
  });
  const editor = ()=>host.querySelector("textarea")!.value;
  try {
    act(()=>root.render(<CompactDialog initial="本地编辑内容" draft="摘录" count={3} pending={false}
      messages={messages} onConfirm={onConfirm} onCancel={vi.fn()}
      context={{workId:"w",room:"codex",revision:"r",agents}}/>));
    await click("AI 整理");
    const select = host.querySelector("select")!;
    expect(select.textContent).not.toContain("其他成员");
    expect(estimate).not.toHaveBeenCalled();
    await act(async()=>{
      select.value="codex";
      select.dispatchEvent(new Event("change",{bubbles:true}));
    });
    const scope={agent_id:"codex",include_board:false,include_plan:false};
    expect(estimate).toHaveBeenCalledWith({work_id:"w",room:"codex",revision:"r",...scope},expect.anything());
    expect(generate).not.toHaveBeenCalled();
    await click("发送并生成草稿");
    if(resume){
      expect(generate).toHaveBeenCalledTimes(1);
      expect(generate.mock.calls[0]![0]).toMatchObject({parallel:true});
      expect(generate.mock.calls[0]![0].retry_once).toBeUndefined();
      expect(host.textContent).toContain("第 19/19 步");
      expect(host.textContent).toContain("已暂存 18 / 19");
      expect(host.textContent).toContain("最多调用模型 1 次");
      const retry=[...host.querySelectorAll("label")].find(l=>l.textContent?.includes("自动重试"))!.querySelector("input")!;
      await act(async()=>retry.click());
      expect(host.textContent).toContain("最多调用模型 2 次");
      await click("继续整理剩余步骤");
      expect(generate.mock.calls[1]![0]).toMatchObject({digest,saved:18,retry_once:true,parallel:true,confirmed:true});
    } else expect(generate).toHaveBeenCalledWith({work_id:"w",room:"codex",revision:"r",...scope,digest,confirmed:true},expect.anything());
    expect(host.textContent).not.toContain("不再包含的旧要求");
    expect(host.textContent).toContain("未直接引用的用户消息 (2)");
    expect(host.textContent).toContain("发言人或编号与原文不符");
    await click("补入草稿");
    const value = "当前目标 [human #2] 完成验证 [codex #7]\n- [human #4] 暂不发布";
    expect(editor()).toBe(value);
    expect(host.textContent).toContain("未直接引用的用户消息 (1)");
    expect(host.textContent).toContain("手动补充要点");
    expect([...host.querySelectorAll("button")].some(b=>b.textContent==="补入草稿")).toBe(false);
    await click("本地摘录");
    expect(editor()).toBe("本地编辑内容");
    await click("AI 整理");
    expect(editor()).toBe(value);
    expect(onConfirm).not.toHaveBeenCalled();
    await click("确认压缩");
    expect(onConfirm).toHaveBeenCalledWith(value,{...scope,digest});
    expect(generate).toHaveBeenCalledTimes(resume?2:1);
  } finally {
    act(()=>root.unmount());
    proto.showModal=oldShow;
    proto.close=oldClose;
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
