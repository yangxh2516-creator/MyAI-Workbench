import { zhCN } from "@myai/shared/i18n/zh-CN";
import type { AgentPersona, BlackboardItem, Work, WorkAgentSession, Message } from "@myai/shared/contracts";
import type { BoardChange } from "../db/store.ts";

export interface BoardSnapshot {
  work: Work;
  items: BlackboardItem[];
  changes: BoardChange[];
}
const columns = { goal_redline: zhCN.goalRedline, role_division: zhCN.roleDivision, lessons_learned: zhCN.lessonsLearned };

export function goalText(items: BlackboardItem[]) {
  const lines = items.filter(i => i.status === "active" && i.column_kind === "goal_redline").map(i => "R" + i.short_no + " " + i.content);
  return lines.length ? [zhCN.goalRedline,...lines].join("\n") : "";
}

export function boardText(items: BlackboardItem[]) {
  return Object.entries(columns).map(([key, title]) => [
    title, ...items.filter(i => i.status === "active" && i.column_kind === key)
      .map(i => "R" + i.short_no + " " + i.content),
  ].join("\n")).join("\n");
}

export function buildEnvelope(board: BoardSnapshot, room: Message["room"], perTurn: boolean,
  session?: WorkAgentSession, fresh = !session?.provider_session_ref, canAccessLocalFiles = true, allowModeGuidance = true,
  soul?: { persona: AgentPersona; memories: string[] }, skills = "", allowChatSkip = true, facts = "") {
  const { work } = board;
  const guidance = [facts].filter(Boolean);
  if (allowModeGuidance && work.work_mode === "chat" && room === "main") {
    const tendency = { quiet:"尽量旁听", balanced:"有相关观点时参与", active:"积极参与相关话题" };
    if (allowChatSkip) {
      guidance.push("当前是轻松群聊。" + (soul?.persona.enabled ? "插话倾向：" + tendency[soul.persona.chattiness] + "。" : "") +
        "话题无需你插话时，只回复 [SKIP]。");
    } else {
      guidance.push("当前是轻松群聊，用户已明确点名邀请你发言，请直接给出你的观点，不要回复 [SKIP]。");
    }
  }
  if (allowModeGuidance && work.work_mode === "autonomous" && room !== "main") {
    guidance.push("当前是私有单间，草稿、调试和试错留在这里。公共圆桌的其他成员：" +
      (work.members.filter(id => id !== room).join("、") || "无") +
      "。仅在阶段成果完成、关键分歧需要审核或需要人类拍板时，在末尾 myai-action 围栏中提交 handoff_to_main，" +
      "含 summary（最多 1200 字）、可选 excerpt（关键分歧时附最多 1500 字单间原文摘录，圆桌将折叠展示并回链）、可选 targets（成员 ID 数组）及 need_human（布尔值）。不要递交整段日志。");
  }
  if (soul?.persona.enabled && soul.persona.persona.trim()) {
    if (work.work_mode === "chat") {
      guidance.push("闲聊人设：" + soul.persona.persona, '可在末尾 ```myai-action 围栏中提交合法 JSON（如 {"chat_memory_add":["简短记忆"]}）记录最多两条简短记忆，不要写 YAML 或纯文本。');
    } else {
      guidance.push("沟通风格与性格要求：" + soul.persona.persona);
    }
  }
  const limitation = canAccessLocalFiles ? "" : "你无法读取或修改本地工作目录中的文件，只能依据对话中出现的原文作答；未看到的文件内容不要推断或编造，需要时请让用户或其他成员贴出原文。";
  if (limitation) guidance.push(limitation);
  if (canAccessLocalFiles && work.extra_roots?.length) {
    guidance.push("附加工作目录（跨目录/跨盘挂载，可按绝对路径访问）：" + work.extra_roots.join("；"));
  }
  if (allowModeGuidance && room === "main") {
    guidance.push(
      "圆桌正文直接写 @成员名 会自动唤醒对方接力；若仅是提及、讨论或写派单示例而非立即触发对方工作，请不加 @、用反引号包裹（如 `@codex`）、在 @ 后加空格（如 `@ codex`）或放进引用块（`>`）。",
    );
  }
  const suffix = [];
  if (work.work_mode === "chat" && soul?.persona.enabled) suffix.push("相关记忆：" + JSON.stringify(soul.memories.slice(0,10)));
  if (work.rigor_level === "L0") {
    if (skills) guidance.push(skills);
    return { prefix: guidance.join("\n"), suffix: suffix.join("\n"), full: false };
  }
  if (allowModeGuidance) {
    guidance.push(
      "需要人类注意、确认或介入时，可在正文直接写 @人类 或 @human（非代码块/引用块内），系统会高亮并通知人类。",
    );
  }
  const peers = work.members.filter(id => id !== room);
  if (allowModeGuidance && room !== "main" && work.work_mode !== "chat" && peers.length > 0) {
    guidance.push("同工作协作伙伴：" + peers.join("、") +
      "。能独立完成的任务请直接完成；若遇到明显非你擅长或需要交叉核验的环节，可在末尾 ```myai-action 围栏中提交 ask_peer（含 target、reason、question，可选 recommended_room: \"solo\"|\"main\" 推荐派到对方单间或公共圆桌）向人类申请定向求助，须待人类批准后再派发。");
  }
  if (work.work_mode !== "chat") {
    guidance.push("处理多步复杂任务时，可在正文阶段推进处按独立行输出 [STEP done|doing|todo] 步骤标题（例如 [STEP doing] 检查路由边界），前端会自动折叠为轻量步骤进度条。");
  }
  guidance.push("语言：" + (work.language_mode === "auto" ? "跟随人类当前输入语言" : work.language_mode),
    "仅在具体事实错误、明确破坏性风险、违反黑板红线或有明确更省力的替代做法时提出 pushback，附理由与选项。",
    room === "main"
      ? ("引用块为单间产出原文；你在本房间没有单间上下文，如需细节请向人类说明。" +
          (canAccessLocalFiles
            ? "采纳其他成员的修正或结论前禁止直接照抄，必须先自行读取源码或原始文档核验并说明核验依据。"
            : "采纳其他成员的修正或结论前不要盲从，须独立核对逻辑与上下文依据后再表态。"))
      : "本单间仅使用本房间消息与共享小黑板。");
  if (skills) guidance.push(skills);
  const prefix = guidance.join("\n");
  const previous = session?.last_injected_board_version;
  const changed = previous !== undefined && previous !== work.board_version;
  if (!perTurn && !fresh && session && !changed && session.turns_since_full_board < 6) {
    return { prefix, suffix: [...suffix, "黑板 v" + work.board_version + " 未变化，继续遵守"].join("\n"), full: false };
  }
  const changes = changed ? board.changes.filter(c => c.version > previous && c.version <= work.board_version) : [];
  const edits = changes.map(c => c.kind + " R" + c.short_no);
  if (changed && changes.length < work.board_version - previous) {
    edits.unshift("早期版本未保存变更明细，以下为当前生效黑板");
  }
  if (edits.length) suffix.push("本次变更：" + edits.join("、"));
  suffix.push("黑板 v" + work.board_version, boardText(board.items));
  return { prefix, suffix: suffix.join("\n"), full: true };
}
