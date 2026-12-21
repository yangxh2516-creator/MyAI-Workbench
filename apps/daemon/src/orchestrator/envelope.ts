import { zhCN } from "@myai/shared/i18n/zh-CN";
import type { AgentPersona, BlackboardItem, Work, WorkAgentSession, Message } from "@myai/shared/contracts";
import type { BoardChange } from "../db/store.ts";

export interface BoardSnapshot {
  work: Work;
  items: BlackboardItem[];
  changes: BoardChange[];
  roster?: { id: string; nickname?: string; manual: boolean }[];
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
  if (canAccessLocalFiles && work.work_mode !== "chat" && work.rigor_level !== "L0" && (fresh || perTurn)) {
    guidance.push("按需检索源码，只读相关行。长日志先取错误和摘要，截断时按范围补读；避免重复回显整文件、整屏截图或编码数据。长任务收尾写清结果、关键依据和未完成项。途中收到追问时先简答，最终正文也要覆盖每个追问的结论。");
  }
  if (allowModeGuidance && work.work_mode === "chat" && room === "main") {
    const tendency = { quiet:"尽量旁听", balanced:"有相关观点时参与", active:"积极参与相关话题" };
    if (allowChatSkip) {
      guidance.push("当前是轻松群聊。" + (soul?.persona.enabled ? "插话倾向：" + tendency[soul.persona.chattiness] + "。" : "") +
        "话题无需你插话时，只回复 [SKIP]。");
    } else {
      guidance.push("当前是轻松群聊，用户已明确点名邀请你发言，请直接给出你的观点，不要回复 [SKIP]。");
    }
  }
  if (allowModeGuidance && room !== "main" && work.work_mode !== "chat" && work.members.length >= 2) {
    if (work.work_mode === "autonomous") {
      guidance.push("当前是私有单间，草稿、调试和试错留在这里。公共圆桌的其他成员：" +
        (work.members.filter(id => id !== room).join("、") || "无") +
        "。仅在阶段成果完成、关键分歧需要审核或需要人类拍板时，在末尾 myai-action 围栏中提交 handoff_to_main，" +
        '示例：{"handoff_to_main":{"summary":"精炼结论","targets":["codex"],"need_human":false}}（summary 最多 1200 字，可选 excerpt 最多 1500 字单间原文摘录，不要递交整段日志）。');
    } else if (work.rigor_level !== "L0") {
      guidance.push("若本单间有阶段交付或精炼结论需要同步到公共圆桌，可在末尾 ```myai-action 围栏中提交 handoff_to_main，" +
        '示例：{"handoff_to_main":{"summary":"精炼结论","targets":["codex"]}}（targets 可省略），系统会生成「一键发到圆桌」申请卡片，由人类一键确认后仅将 summary 发到圆桌（无需让人类手动复制，也不会转发整条长回复）。');
    }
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
    const roster = board.roster ?? work.members.map(id => ({id, manual:false, nickname:undefined}));
    const targets = roster.map(({id, nickname, manual}) =>
      (nickname ? nickname + " " : "") + "`@" + id + "`" + (manual ? "（仅人类可点名）" : "")).join("、");
    guidance.push(
      "圆桌正文直接写 @成员名 会自动唤醒对方接力。需要接力时请用本工作成员的固定 ID，不要猜测产品名或旧昵称。" +
      "可用成员：" + (targets || "无") + "。" +
      "若仅是提及、讨论或写派单示例而非立即触发对方工作，请不加 @、用反引号包裹（如 `@codex`）、在 @ 后加空格（如 `@ codex`）或放进引用块（`>`）。",
    );
  }
  const suffix = [];
  if (work.work_mode === "chat" && soul?.persona.enabled) suffix.push("相关记忆：" + JSON.stringify(soul.memories.slice(0,10)));
  if (allowModeGuidance && work.work_mode!=="chat" && work.rigor_level!=="L0") guidance.push(
    '需要用户选择时，先做完不依赖回答的工作，正文简报进展，不代用户回答。末尾单独用 ```myai-action 围栏输出 JSON，不混用其他动作。示例：{"question":{"mode":"suggestion","topic":"layout","question":"默认展示哪种视图？","recommended":"a","reason":"便于浏览"},"choices":[{"id":"a","label":"列表"},{"id":"b","label":"网格"}]}。',
    "仅低风险可逆偏好用 suggestion（topic 为 layout、implementation 或 testing，必须给推荐项 ID 和理由）。重要决策用 important，超时暂缓。important 和 required 均省略 topic。授权、删除、发布、付费、隐私等必须用 required，等明确回复。系统超时建议不代表用户授权。无需选择时不要提问。",
  );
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
  if (allowModeGuidance && work.work_mode !== "chat" && peers.length > 0) {
    guidance.push('同一回复要发多张独立申请卡时，在一个末尾围栏内用 {"dispatches":[{"ask_peer":{"target":"codex","reason":"复核","question":"具体要求"}},{"ask_peer":{"target":"claude","reason":"检查","question":"具体要求"}}]}，按实际成员填写，最多8张，逐张人工批准。'+(room==="main"?"":"也可在数组中加入独立的 handoff_to_main 对象。"));
    if (room !== "main") {
      guidance.push("同工作协作伙伴：" + peers.join("、") +
        "。能独立完成的任务请直接完成；若遇到明显非你擅长或需要交叉核验的环节，可在末尾 ```myai-action 围栏中提交 ask_peer，" +
        '示例：{"ask_peer":{"target":"codex","reason":"求助理由","question":"具体任务与文件路径","recommended_room":"solo"}}（recommended_room 可选 "solo"|"main"），须待人类批准后再派发。批准后系统仅派发 reason 与 question 精炼内容（不转发整条长回复），请把所需文件路径和任务要点完整写进 question。');
    } else if (work.members.length >= 2) {
      guidance.push("若需将独立执行、专项复核或长篇任务定向派到某位成员（含自己）的单间（仅该成员单间可见、不留在圆桌接力），请勿在正文直接 @对方，改为在末尾 ```myai-action 围栏中提交 ask_peer，" +
        '示例：{"ask_peer":{"target":"codex","reason":"求助理由","question":"具体任务与文件路径"}}（target 填固定 ID 且不带 @，系统会生成「派到对方单间」申请卡片，须待人类批准后再派发）。批准后系统仅派发 reason 与 question 精炼内容（不转发整条长回复），请把所需文件路径和任务要点完整写进 question。');
    }
  }
  if (work.work_mode !== "chat") {
    guidance.push("多步任务可独立行输出 [STEP done|doing|todo] 步骤标题。步骤完成后用原题标 done，收尾说明未完成项。遇到权限阻塞，说明受阻操作、影响和用户需要做什么，已绕开则说明无需处理。");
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
