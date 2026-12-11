# MyAI 架构与设计全解析（从 0 到 1）

这份文档完整说明 MyAI 是怎么从零长出来的：为什么做它、核心功能如何设计、各板块代码如何分工、给 AI 的提示词和协议怎么拼装，以及数据如何保证 100% 本地存储（对话内容仅按所选引擎发送给对应模型服务）。

---

## 一、为什么做这个项目（从 0 到 1 的起点）

在实际用多个 AI（Claude、Codex、Gemini、DeepSeek 等）做复杂工程、科研双审或方案评审时，人会遇到一个经典的**两难困境**：

1. **各自开独立窗口 + 人工复制粘贴当“传话筒”**：效果最好，因为模型之间互不知情，能给出真正不同的视角、互相挑出硬伤；但人来回搬运上下文、反复叮嘱“先别动手改文件”，非常耗心神。
2. **直接把多个 AI 拉进同一个普通群聊**：省了复制粘贴，但后发言的 AI 看到前面 AI 的答案后会迅速产生锚定和顺从（同质化），多模型协作退化成“一个主意换三种语气复述”。

**MyAI 的目标就是解决这个矛盾**：在 Windows 本机提供一个零云端托管的多引擎工作台，把“**先独立思考、再公开对质、人来拍板、安全落盘**”的核心工作流固化成软件机制。

---

## 二、核心功能与架构设计

### 1. 真盲答隔离（反同质化基座）
- **干什么用**：同一道问题同时发给 2 个以上 AI，在首轮结束前，各 AI 彼此完全不可见，避免顺风车锚定。
- **怎么实现**：
  - 派发瞬间在同一数据库事务中冻结「公共问题 + 生效黑板文本 + 附件哈希 + 可选交付快照引用」；
  - 每个成员在**干净会话（`sessionRef = null`）**与**独立临时目录（`blind-<runId>`）**中以只读模式运行，启用 `frozenMaterialsOnly`（严只读驱动在盲答时禁用文件工具，避免偷读宿主机仓库或他人目录；弱只读驱动 `agy` 则在盲答前弹窗由人类显式确认），既不读取也不覆盖该 AI 在单间里的原有会话，且关闭常驻进程复用；
  - 首轮全部结束前，同组提案与回复对外封存；失败成员支持按原冻结材料重放（校验 `prompt_sha256` 一致）；
  - 首轮关闭后一键「公开到圆桌」，将各方首答以引用块汇总到公共圆桌进入对质；公开之后的补答会自动打上「公开后补答」标记，不混入独立首答。

### 2. 规则小黑板与复议治理
- **干什么用**：替代冗长的人工重复嘱咐，把当前项目的硬边界浓缩为最多 **8 条、每条 ≤ 120 字**的共享规则，分为三栏：
  - **目标与红线（`goal_redline`）**
  - **分工约定（`role_division`）**
  - **踩坑记录（`lessons_learned`）**
- **治理机制**：
  - AI 只能发起提案（`proposed`），必须由人类逐条确认后才生效（`active`）并递增黑板版本号；
  - 每条规则记录来源引擎、拍板时间（`decided_at`）与依据消息（点击直跳原文，区分引用他人 `cited` 与提案方自述 `self`）；
  - 任意生效规则支持一键「**复议（`reconsider`）**」：立刻退出后续轮次的生效黑板，保留原拍板时间与依据，且不影响正在进行的盲答冻结快照，避免人类误点确认后形成永久锚点。

### 3. 用户客观事实卡与端点受信隔离
- **干什么用**：跨项目持久化你自己的客观环境与输出习惯（如操作系统、包管理器、语言偏好），不用每个新工作都重复交代。
- **隐私与防越权机制**：
  - 仅由人类手动维护（≤ 10 条、每条 ≤ 80 字、总计 ≤ 400 字），默认可见性为 **`trusted_only`（仅受信引擎）**；
  - 引擎的「受信」授权绑定**供应商 + 传输方式 + 实际端点/命令的 SHA-256 指纹**，一旦端点或命令变化，受信自动失效；
  - **按最终收件人过滤**：单间与盲答按该引擎受信状态过滤；共享圆桌取当前工作**所有已启用成员的可见交集**（混合可信圆桌绝不注入 `trusted_only`）；
  - 交付复核创建、重试与执行均核验来源消息及来源运行的 `fact_hashes`，防止受限事实经复核通道泄漏给非受信引擎；
  - 混合可信圆桌若因权限过滤掉某成员已公开的首答，会插入不含敏感正文的显式「缺席提示」，防止把部分材料误当完整对质；
  - 删除事实或收紧权限后，受影响会话下一轮自动清空 `provider_session_ref` 重建，且强制材料超限时在派发前报错，绝不静默裁剪。

### 4. 安全读写、Git 无侵入快照与交付复核
- **默认只读**：每轮对话默认以只读派发，只有绑定本地目录且人类显式切换「可写」时才允许改文件。
- **严只读 vs 弱只读**：Codex / Claude 在只读轮启用底层 CLI 沙盒（严只读）；Gemini（`agy`）依赖提示词约束（弱只读），盲答时会显式提示确认。
- **按目录串行写锁 + 临时索引 Git 快照**：写操作按归一化目录全局串行，使用临时 `GIT_INDEX_FILE` 记录前后树状态（`refs/myai/snapshots/`），支持查看 Diff、一键回退与撤销回退。
- **独立交付复核**：可针对任意 AI 的交付发起由另一引擎执行的只读复核，支持运行白名单命令（`git diff --stat` / `typecheck` 等）采集真实系统证据并给出 `approved` / `changes_requested` 结论。

### 5. 三种工作模式 + 两种协作严谨度 + 跨格式附件
- **协作严谨度**：
  - **自由讨论（`L0`）**：不注入小黑板规则，适合快速头脑风暴。
  - **规范协作（`L1`）**：每轮参考共享小黑板，遵循红线、`pushback` 规范，以及「禁止盲抄同行结论、必须先读源码/原文核验」原则。
- **工作模式**：
  - **常规协作（`standard`）**：圆桌 + 各 AI 单间 + 盲答 + 黑板，适合严肃项目。
  - **轻松群聊（`chat`）**：开启「闲聊灵魂」后支持拟人化群聊与 `[SKIP]` 旁听，记忆物理隔离在闲聊模式，不污染严肃工程。
  - **自主递交（`autonomous`）**：各 AI 在私有单间里试错调试，只在阶段完成或关键分歧时通过 `handoff_to_main` 向圆桌提交精炼摘要。
- **图片与文档拖拽提取**：支持截图粘贴/拖拽（PNG/JPG/WebP/GIF）以及 Markdown、纯文本、Word（`.docx`）、PDF（`.pdf`）文档本地文本提取，纯讨论工作与 SSH 隔离环境均可直接阅读。

---

## 三、提示词（Prompt）与动作协议详解

所有发给 AI 的上下文均由后端 `apps/daemon/src/orchestrator/` 统一拼装，分为三段：

```text
[1. systemPrompt / prefix —— 尽量保持静态以利于前缀缓存]
  ├── 用户客观事实卡（已按最终收件人可信级别过滤）
  ├── 已启用的 Skills 技能文本（≤ 12,000 字，按驱动容量自适应预算）
  ├── 模式引导（轻松群聊插话倾向 / 自主递交单间规则 / 无本地文件读取声明）
  └── 严谨度 L1 规则（语言跟随、pushback 规范、单间 ask_peer 申请规则、圆桌独立核验不盲抄原则）

[2. prompt 正文 —— 增量房间消息（context.ts）]
  ├── 上下文清单（本次包含的消息范围与省略条数）
  ├── 按 96,000 字符预算保留最新消息（始终完整保留本轮触发问题），附带文件改动摘要
  └── 跨房笔记（可选）：自动近期笔记按 5,000 字符预算（单间→圆桌优先载入最新 `[阶段结论卡]`）；单间手动补充圆桌消息默认可用 96,000 字符预算

[3. suffix —— 动态后置区，避免频繁变动击穿前缀缓存]
  ├── 闲聊相关记忆（仅 chat 模式且启用闲聊灵魂时注入 Top-10）
  └── 小黑板快照（支持续聊且黑板未变、未满 6 轮时仅提示「黑板 vN 未变化」，否则附变更明细与当前生效规则）
```

### `myai-action` 结构化动作围栏（`actions.ts`）
AI 可以在回复末尾附带一个 ```` ```myai-action ```` JSON 代码块，由守护进程解析执行并自动从聊天展示文本中剥离：

| 字段 | 作用 | 生效场景 |
|---|---|---|
| `choices` | 在消息下方生成点选按钮（`[{id, label}]`），方便人类一键拍板（服务端自动过滤保留前缀） | 所有模式 |
| `pushback` | 提出带理由与选项的异议，消息自动标为 `pushback` | L1 规范协作 |
| `blackboard_proposals` | 提议新增小黑板条目（含 `column_kind`、`content`、`evidence_msg_id`），进入待确认区 | 常规协作 / 盲答 / 黑板起草 |
| `handoff_to_main` | 单间完成后向圆桌递交 ≤ 600 字摘要，可选指定接力成员或标记 `need_human` | 自主递交单间 |
| `ask_peer` | 单间遇到非擅长或需交叉核验环节时，向人类申请定向求助（`target` / `reason` / `question`），经人类批准后再只读派发 | L1 单间（≥ 2 成员） |
| `review_verdict` | 提交交付复核结论（`approved` / `changes_requested`、`summary`、`evidence_ids`） | 交付复核任务 |
| `chat_memory_add` | 记录最多 2 条简短闲聊记忆（自动去重并限容） | 仅 `chat` 模式启用闲聊灵魂时 |

### 内置流水线模板（`workflows.ts`）
日常对话默认不启用流水线；在聊天输入框左下角点击「流水线」即可选用以下 4 个内置模板或自建模板，**启动前每个阶段均可按在线状态与额度自由切换执行引擎**（缺席成员不静默替补）：
1. **需求拆解 → 实现 → 复核（`dev-review`）**：默认 `@gemini` → `@codex` → `@claude`。
2. **正反辩论 → 综合定案（`red-team-debate`）**：默认 `@codex` → `@gemini` → `@deepseek`。
3. **多视角深度分析（`deep-research`）**：默认 `@gemini` → `@codex`。
4. **交叉审校 → 原文核验 → 定稿（`peer-verify`）**：默认 `@gemini` 独立初审 → `@claude` 自行读取源码/原文逐条核验 → `@codex` 汇总定稿。

---

## 四、代码目录与板块总览

| 目录 / 文件 | 职责说明 |
|---|---|
| **`packages/shared/`** | **前后端共享契约与双语词典** |
| └ `src/contracts.ts` | 所有 HTTP / WebSocket 接口的 Zod 严格校验契约（`ApiContracts`） |
| └ `src/capabilities.ts` | 声明各驱动能力（严/弱只读、续聊、按轮选模型、本地文件访问） |
| └ `src/i18n/zh-CN.ts`, `en.ts` | 完整中英文界面文案 |
| **`apps/daemon/`** | **本地后端守护进程（Node ≥ 22.13 + `node:sqlite`）** |
| └ `src/server.ts` | 仅监听 `127.0.0.1` 的 HTTP + WebSocket 服务、Host/Origin 鉴权、原生目录选择器、按凭证版本隔离的实时额度缓存 |
| └ `src/db/schema.sql`, `store.ts` | 13 张 SQLite 表（WAL 模式 + 外键约束）、自动升级迁移、黑板/盲答/快照/复核/记忆持久化 |
| └ `src/orchestrator/runner.ts` | 核心调度器：串行/并行圆桌、真盲答、单间（默认物理隔离，支持显式 `supplementMainMsgIds` 手动补充）、目录写锁、AI 接力遵循工作持久化权限（绝不继承 `oneShotFullAccess`）、事实卡收件人过滤、会话续接与重建 |
| └ `src/orchestrator/envelope.ts`, `context.ts`, `actions.ts` | 信封拼装、增量上下文预算、`myai-action` 解析 |
| └ `src/orchestrator/git-snapshots.ts`, `reviews.ts` | 临时索引 Git 快照与一键恢复、独立交付复核与白名单命令验证 |
| └ `src/drivers/` | `claude.ts`（本机/SSH `stream-json` 常驻热进程）、`codex.ts`（`codex app-server` 长连接常驻与真流式 + `codex exec` 回退，按插件配置复用最多 2 个常驻进程并以线程隔离会话）、`gemini.ts`（`agy` 常驻预热；三者均默认开启、闲置 15 分钟自动回收、Claude/Antigravity 每类最多 4 个常驻进程按最近最少使用回收、盲评强制隔离）、`openai.ts`（兼容 DeepSeek/Kimi/Ollama 等）、`spawn.ts` |
| └ `src/attachments.ts`, `documents.ts` | 图片魔数校验与原子备份恢复；Markdown/文本/Word (`.docx`)/PDF (`.pdf`) 本地安全文本提取 |
| └ `src/settings.ts`, `diagnostics.ts`, `skills.ts`, `workflows.ts` | DPAPI 加密存 Key、端点指纹受信、一键诊断（含 Claude 本机/SSH 登录态探测）与实时额度查询、技能发现、流水线模板 |
| **`apps/web/`** | **React 19 + Vite 6 + Tailwind v4 前端工作台** |
| └ `src/App.tsx` | 全局状态编排、WebSocket 实时流、断线补读、消息排队、额度序号防乱序与流水线自动推进 |
| └ `src/components/ChatPane.tsx`, `Composer.tsx` | 圆桌/单间聊天流、一键复制、房间搜索、干净 Markdown 导出、输入框 `@` 高亮与整体删除、图片/文档拖拽遮罩与流水线换人 |
| └ `src/components/Sidebar.tsx`, `RoomTabs.tsx` | 工作列表（行内重命名、独立选目录）、左下角引擎状态与实时额度/余额 |
| └ `src/components/WorkbenchDrawer.tsx`, `Blackboard.tsx` | 右侧三合一抽屉：规则小黑板（含复议与依据跳转） / 多轨 Git 分支任务树 / 只读文件浏览器 |
| └ `src/components/SettingsCenter.tsx`, `AddEngineForm.tsx` | 全局设置（外观/语言/用户事实卡/本地数据目录）、引擎诊断与本机/SSH/API 接入、技能与流水线管理 |
| **`apps/desktop/`** | **Electron 桌面外壳与 Windows 便携打包** |
| └ `src/main.ts`, `daemon.ts`, `tray.ts` | 单实例锁、拉起内嵌 daemon、私有 IPC 鉴权、系统托盘常驻 |
| └ `scripts/package-win.mjs` | 一键打包并冒烟验证自包含 Windows 便携版 `MyAI-win32-x64.zip` |

---

## 五、本地数据与存储位置

- **100% 本机存储**：所有聊天记录、SQLite 数据库、AI 记忆、图片附件、本地技能、流水线模板以及加密后的 API Key 均只保存在本机数据目录中，不上传任何第三方同步服务器。
- **查看与自定义路径**：
  - 打开应用后，在「**全局设置 → 常规 → 本地数据与记忆存储目录**」可直接查看当前生效路径；
  - 如需更改存放目录，启动前设置环境变量 `MYAI_DATA_DIR=<你的目录>`，或在配置文件 `config.json` 中修改 `dataDir` 字段即可。

---

## English

This document explains how MyAI was designed from scratch: why it exists, how its core anti-homogenization and safety mechanisms work, how prompts and the `myai-action` protocol are assembled, how the codebase is organized, and how all data is stored 100% locally (with prompts sent only to the model providers you choose).

### 1. Why MyAI Exists (0-to-1 Motivation)

When collaborating with multiple AI models (Claude, Codex, Gemini, DeepSeek, etc.) on complex engineering or research tasks, users face a classic dilemma:

1. **Separate windows + manual copy-paste**: Preserves genuinely independent perspectives and catches blind spots, but turns the human into a tired relay constantly repeating context and "don't edit files yet".
2. **Putting multiple AIs into a single ordinary group chat**: Saves copy-pasting, but later responders anchor on earlier replies and converge into homogenized agreement ("one idea phrased three ways").

**MyAI turns this workflow into software mechanics**: a local-first Windows workbench enforcing **"independent thinking first -> open cross-examination -> human decision -> safe file execution"**.

### 2. Core Features & Architecture

1. **True Blind-Answer Isolation (Anti-Homogenization Foundation)**
   - Dispatches the same question to 2+ engines while keeping each member completely blind to peers until Round 1 finishes.
   - Freezes the prompt, active blackboard text, attachment hashes, and optional review snapshot reference inside a single SQLite transaction.
   - Runs every member in read-only mode inside a clean session (`sessionRef = null`) and an isolated temp directory (`blind-<runId>`), without reading or overwriting private room sessions and with persistent process reuse disabled.
   - Once Round 1 closes, one click publishes all initial answers as quoted blocks into the shared roundtable for cross-examination.

2. **Shared Blackboard & Reconsideration Governance**
   - Distills project boundaries into at most **8 concise rules (<= 120 chars each)** across `goal_redline`, `role_division`, and `lessons_learned`.
   - AIs propose (`proposed`), humans confirm (`active`), and any active rule can be **reconsidered (`reconsider`)** with one click without disrupting in-flight blind runs.

3. **User Fact Cards & Endpoint-Bound Trust Isolation**
   - Human-maintained objective preferences (<= 10 items, <= 80 chars each, <= 400 chars total), defaulting to **`trusted_only`**.
   - Trust binds to a **SHA-256 fingerprint of provider + transport + endpoint/command**. Shared roundtables compute the **visibility intersection** of all enabled members, and delivery reviews verify `fact_hashes` to prevent leakage.

4. **Safe Read/Write, Non-Intrusive Git Snapshots & Independent Reviews**
   - Read-only by default; per-directory serialized write locks + temporary-index Git snapshots (`refs/myai/snapshots/`) with Diff preview, restore, and undo-restore.
   - Independent read-only peer reviews with whitelisted verification commands and structured verdicts.

5. **Modes, Document Extraction & Everyday Workbench UX**
   - Rigor levels (`L0` freeform vs `L1` structured with independent source-verification rule) and work modes (`standard`, `chat`, `autonomous`).
   - Drag-and-drop image attachments and local text extraction for Markdown, plain text, Word (`.docx`), and PDF (`.pdf`) documents, plus inline `@mention` highlights, 1-click message copy, room search, clean Markdown export, per-work folder picker, and live sidebar quotas.

### 3. Prompt Assembly, `myai-action` Protocol & Built-in Workflows

Prompts are assembled in `apps/daemon/src/orchestrator/` into three cache-friendly segments:
- **Static prefix (`systemPrompt`)**: Recipient-filtered User Fact Cards, enabled Skills (<= 12,000 chars), mode instructions, and L1 collaboration rules (including independent source verification and solo `ask_peer` rules).
- **Body (`context.ts`)**: Incremental room message manifest + latest messages within a 96,000-char budget, plus optional cross-room notes (5,000-char budget for automatic recent solo notes prioritizing the latest `[阶段结论卡]`; up to 96,000 chars for manually supplemented roundtable messages in solo rooms).
- **Dynamic suffix**: Top-10 relevant chat memories (only in `chat` mode with chat soul enabled) + active blackboard snapshot.

**`myai-action` trailing fenced block (`actions.ts`)**: `choices`, `pushback`, `blackboard_proposals`, `handoff_to_main`, `ask_peer` (human-approved read-only peer help from solo rooms), `review_verdict`, and `chat_memory_add`.

**Built-in Workflow Templates (`workflows.ts`)** (with per-stage engine swapping before launch; no silent fallback for absent members):
1. `dev-review`: Plan -> Implement -> Review.
2. `red-team-debate`: Propose -> Red-Team Counter -> Synthesize.
3. `deep-research`: Multi-Angle Deep Analysis.
4. `peer-verify`: Independent Review -> Source/Document Verification -> Finalize.

### 4. Codebase Map

- **`packages/shared/`**: Zod HTTP/WS contracts (`contracts.ts`), driver capability matrix (`capabilities.ts`), and `zh-CN` / `en` i18n dictionaries.
- **`apps/daemon/`**: Local `127.0.0.1` Node >= 22.13 + `node:sqlite` daemon (`server.ts`, `store.ts`, `orchestrator/`, `drivers/`, `attachments.ts`, `documents.ts`, `settings.ts`, `diagnostics.ts`, `skills.ts`, `workflows.ts`).
- **`apps/web/`**: React 19 + Vite 6 + Tailwind v4 UI (`App.tsx`, `ChatPane.tsx`, `Composer.tsx`, `Sidebar.tsx`, `RoomTabs.tsx`, `WorkbenchDrawer.tsx`, `SettingsCenter.tsx`).
- **`apps/desktop/`**: Electron desktop shell (`main.ts`, `daemon.ts`, `tray.ts`) and Windows portable packager (`scripts/package-win.mjs`).

### 5. Local-Only Data & Storage

All chat history, SQLite databases, AI memories, attachments, skills, workflow templates, and DPAPI-encrypted API keys stay strictly inside your local data directory (inspectable under **Global Settings -> General**, overridable via `MYAI_DATA_DIR` or `config.json`).
