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

### 长会话与用量

- 自动跨房笔记只在同一成员、同一房间的会话成功续接且内容相同时跳过。会话重建、笔记变化和手动指定消息都会重新注入。数据库只额外记录内容的 SHA-256。
- Codex 的常驻进程和单次执行都通过进程参数设置 `tool_output_token_limit=1600`，限制单个工具结果写入模型历史的预算。该设置不限制整轮 token、图片或本地审计记录。MyAI 管理的 OpenAI 兼容 API 循环保留最近三轮完整工具结果，对更早的成功检索按 24,000 字符预算缩短大段文本，保留调用配对、报错和写入结果。
- `/compact` 通过 `POST /api/works/:id/compact/preview` 在本地生成可编辑摘录。预览不调用模型，不重置会话。确认时用房间内容摘要校验版本，再检查运行中任务和未公开盲答。旧客户端可继续直接调用 `/compact`。房间原文保留，事实卡可见性约束沿检查点继承。
- `handoff.ts` 从最近一次人工交接之后的房间原文选摘。自动检查点不会逐份嵌套，引用使用聊天界面编号，跳过系统通知。摘录最多 8,000 字符，过长时会标出省略。它无法判断所有决定是否仍有效，长期规则请写入黑板。重建时先为可见检查点预留预算，触发任务仍全文带入。
- `smartHandoff.ts` 支持用户指定一个能强制只读的本房间成员整理交接。估算和逐段预览只在本机执行。预览与发送读取同一份经过附件过滤和常见凭据遮盖的文字。发送前核对房间修订、成员、模型、连接、事实可见性和可选材料的摘要值。取最近一次人工编辑或 AI 整理后确认的交接及后续原文，跳过自动摘录，保留询问的实际决策状态。每段最多 28,000 个 UTF-16 代码单元，最多 64 段，按时间顺序每四段合并。每次调用使用独立的无工具会话，不走派单和动作解析。中间结果只在内存中保留。断开请求、停止或失败都不会写入检查点。
- 生成草稿可能消耗模型额度。预览展示引擎实际返回的用量，独立整理不计入普通聊天运行统计。确认压缩时再次验证材料和成员，复用原检查点事务和来源限制。交接只作参考，不能代替新授权。
- 常驻 Codex 的上下文占用取最后一次模型输入。续接时用首个同轮通知的累计值减去该次调用量作为基线，从末次累计值中扣除。新记录带 `usage_scope=turn`。旧版内置 Codex 有窗口值和会话引用的记录在汇总时按工作、房间和线程对递增计数取差，原始运行记录不改。缺少会话标识或计数回退时保留原值。缓存命中包含在输入量内，用量不能直接换算为扣费。

- Gemini 的 agy 续聊结果包含历史累计量。按步骤编号去重，汇总本轮已完成步骤，最后一步输入用于上下文读数。新记录标记 `usage_scope=turn`，事件保留累计快照。缺步骤明细时只取同一会话可验证的差值，无基线则标为缺报。旧版内置 Gemini 在查询时按工作、房间、成员及会话编号分别计算，常驻复用只在有 `turn_started` 标记时承接该房间的会话。日期筛选先读窗口前的基线，原始记录保持不变。

### `myai-action` 结构化动作围栏（`actions.ts`）
AI 可以在回复末尾附带一个 ```` ```myai-action ```` JSON 代码块，由守护进程解析执行并自动从聊天展示文本中剥离：

| 字段 | 作用 | 生效场景 |
|---|---|---|
| `choices` | 在消息下方生成点选按钮（`[{id, label}]`），方便人类一键拍板（服务端自动过滤保留前缀） | 所有模式 |
| `pushback` | 提出带理由与选项的异议，消息自动标为 `pushback` | L1 规范协作 |
| `plan_proposal` | 提议验收、修改指定步骤或新增独立步骤。必须单独提交，模型不能批准 | 用户指定的普通对话 |
| `plan_delivery` | 仅报告本轮已完成的步骤，必须独立提交编号、标题和正文中的交付及验证摘录。程序校验后只写 AI 完成 | 已匹配步骤的普通对话 |
| `blackboard_proposals` | 提议新增小黑板条目（含 `column_kind`、`content`、`evidence_msg_id`），进入待确认区 | 常规协作 / 盲答 / 黑板起草 |
| `handoff_to_main` | 单间完成后向圆桌递交 ≤ 600 字摘要，可选指定接力成员或标记 `need_human` | 自主递交单间 |
| `ask_peer` | 单间遇到非擅长或需交叉核验环节时，向人类申请定向求助（`target` / `reason` / `question`），经人类批准后再只读派发 | L1 单间（≥ 2 成员） |
| `review_verdict` | 提交交付复核结论（`approved` / `changes_requested`、`summary`、`evidence_ids`） | 交付复核任务 |
| `chat_memory_add` | 记录最多 2 条简短闲聊记忆（自动去重并限容） | 仅 `chat` 模式启用闲聊灵魂时 |

### 运行关系与本地验收计划

启动恢复事务先在 `run_recovery` 保存上一阶段，再沿用 `failed / daemon_restart` 表示没有结束回执的历史运行。记录只存核对结论、时间和版本。早期运行缺少阶段时显示未知。核对按工作与运行校验，不重放、不接受步骤、不产生授权。盲答、复核和权限重试在执行前检查是否完成核对。日简报和收件箱把重启中断与普通失败分开。

桌面工作总览在用户打开后从本机认证接口读取。按电脑本地日历日回放计划事件，取当天结束时仍有效的验收，复核按记录最近更新日，运行结果按结束日，用量按开始日。当前待处理和成员占用独立计算。手机使用获准工作的原有字段与验收序号生成当日摘要，不能访问总览接口。

任务树的「模拟推进」由 `apps/web/src/lib/rehearsal.ts` 在内存中处理。按已验收的前置步骤、可用成员、特长及打开时的近期额度回执分配模拟批次。交叉复核、人工验收和工作执行分别计入演练记录，独立于正式计划事件。该模块只有类型依赖，无派单、权限或存储接口。

项目记忆存于本机 `project_notes` 表，由用户在小黑板单独维护。接口按工作与房间校验成员、来源和修订号，更新必须匹配原版本。撤回的原消息保留失效提示，重新核对前禁止引用。引用前再次读取，检查所选记录是否仍相同。记忆库不自动注入提示词，也不通过手机接口提供。用户主动发出的引用按普通消息处理，受该消息的历史和共享范围约束。

右侧工作台的时间线和任务树读取同一份运行记录。时间线按日期组织任务，同一天的浅色竖线表示顺序，彩色箭头表示派发关系。任务树按依赖显示计划。选择某次运行的详情可以回到原消息，核对排队、进入运行状态、结束时间与输入清单。

- 创建运行时，Store 在同一事务中写入 `runs` 与 `run_traces`。后者记录任务根、直接上游、派发原因和驱动进入运行状态的时间。接力通过触发回复定位，引用通过原消息定位，重试、复核和人类决定由派发方显式传入来源。盲答共享分组。早期运行缺少这些信息时保持独立。
- Runner 在组装提示后保存实际选入的房间消息 ID 与跨房笔记 ID。无权读取的占位提示、未传入的重复笔记和超出预算被省略的消息不计入清单。清单中的消息可能只取了片段。恢复会话失败后，以最后一次重新组装的输入为准。运行中补充另查 `turn_supplements`。
- `GET /api/works/:work_id/runs` 批量加载当前页的关系、计数与回执。展开详情时才通过 `GET /api/works/:work_id/runs/:run_id/inputs` 取完整编号。撤回后的编号显示为不可用。时间线虚线只连接同组、同层且实际随提示传入的其他回复。
- `GET /api/works/:work_id/task-plan` 读取工作内的计划、验收记录与证据。向同一路径发送 POST 会校验当前修订号和请求 ID，再向 `task_plan_events` 追加一次操作。定义计划产生新版本。修改验收标准、前置步骤或关联证据时，受影响的步骤和下游需要重新验收。修改目标会重开全部步骤。历史决定保留当时的版本和关联。
- `GET /api/works/:work_id/task-plan/drafts` 只列本工作已完成的起草记录摘要。由运行编号取内容时再次校验工作归属。旧版只识别迁移标记的草稿，追加时重新映射步骤 ID 和前置关系。编辑缓存按工作与修订号校验，保存在浏览器本机存储。
- 用户在输入框确认发送后，Runner 可为选定步骤接收一条独立建议。建议保存在 `plan_proposals`，绑定工作、回复和计划修订号。模型输出与超时处理均不能执行它。用户点击后由 `POST /api/works/:work_id/task-plan/proposals/resolve` 在同一事务内校验、作出决定并按需追加计划事件。重复请求或旧修订号返回 409。
- `POST /api/works/:work_id/task-plan/chat-checks` 独立保存普通聊天的共享范围，不推进计划修订号。默认只匹配本轮已出现的标题和验收标准。扩大共享只对当前版本有效，关闭后不会自动开启。候选只含可执行项，不含目标、备注或历史。普通交付须匹配派发时的候选，复查设置、依赖、计划版本和实际回复。允许并行分支先交付，其他计划变动会使本轮报告失效。自动记录只发计划更新事件，不发起下一步。
- 手机预览复用本机的计划、成员和圆桌消息，过滤单间、盲答与起草运行，不增加监听端口。独立演示入口只随包携带示例数据，禁止连接服务。运行 `pnpm -C apps/web demo:mobile` 生成单文件示例和静态站点目录。
- 每个工作同时保留一份活动计划，可以归档后再建。关联仅接受本工作中已结束的运行，盲答须先公开。人工核验要求前置步骤已核验或已按授权交付并允许继续，关联证据仍可用且最后关联的运行已完成并有回复。保存计划不会派单，退回须填写原因。
- `orchestrator/planExecution.ts` 在用户确认后按工作串行调度指定步骤。授权只在服务内存中有效，绑定成员、房间、版本、目录和权限。默认只读，可选工作区写入。在完全权限工作中，可为支持文件操作的 CLI 成员显式选择本批次完全权限。每次派发前复查授权，工作区写入不继承更高权限。手机只能暂停或停止完全权限批次，恢复须在电脑操作。计划不附加额外目录、客户端插件或接力。每步附带目标、步骤标题、依赖、进度和本步要求。唯有对应运行成功并交回本步依据，服务才能写入内部 `ai_complete` 事件。普通计划更新接口不接受此事件。AI 交付和人工核验分别记录，核验可放行预先授权的下一步。撤销授权后迟到的回复不再打勾。重启不会续跑。
- `hidden_reminders` 只记录关闭的提醒，关联原消息并级联清理。关闭时暂停计时，不会写入用户选择。当前运行的公开片段通过 `runDisplay.ts` 按序号合并，切回工作或重连时由运行列表恢复。缓存随运行结束释放，排除盲答、后台草稿和私有推理。支持图片补充的本地 Codex 沿用原轮次，服务按工作校验附件标识与路径。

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
| └ `src/db/usageHistory.ts` | 按电脑本地日期、工作、引擎和实际模型归集已上报用量，复用旧会话累计量归一化逻辑 |
| └ `src/phone/` | 独立 HTTPS 入口，默认只读。桌面回环端口分别授权计划控制与圆桌协作。协作请求使用设备快照中的一次性票据，提交时从当前工作重建可用操作并校验，复用桌面询问、计划、复核和运行逻辑 |
| └ `src/server.ts` | 仅监听 `127.0.0.1` 的 HTTP + WebSocket 服务、Host/Origin 鉴权、原生目录选择器、按凭证版本隔离的实时额度缓存 |
| └ `src/db/schema.sql`, `store.ts` | 13 张 SQLite 表（WAL 模式 + 外键约束）、自动升级迁移、黑板/盲答/快照/复核/记忆持久化 |
| └ `src/orchestrator/runner.ts` | 核心调度器：串行/并行圆桌、真盲答、单间（默认物理隔离，支持显式 `supplementMainMsgIds` 手动补充）、目录写锁、AI 接力遵循工作持久化权限（绝不继承 `oneShotFullAccess`）、事实卡收件人过滤、会话续接与重建 |
| └ `src/orchestrator/envelope.ts`, `context.ts`, `actions.ts` | 信封拼装、增量上下文预算、`myai-action` 解析 |
| └ `src/orchestrator/git-snapshots.ts`, `reviews.ts` | 临时索引 Git 快照与一键恢复、独立交付复核与白名单命令验证 |
| └ `src/drivers/` | `claude.ts`（本机/SSH `stream-json` 常驻热进程）、`codex.ts`（`codex app-server` 长连接常驻与真流式 + `codex exec` 回退，按插件配置复用最多 2 个常驻进程并以线程隔离会话）、`gemini.ts`（`agy` 常驻预热；三者均默认开启、闲置 15 分钟自动回收、Claude/Antigravity 每类最多 4 个常驻进程按最近最少使用回收、盲评强制隔离）、`openai.ts`（兼容 DeepSeek/Kimi/Ollama 等）、`spawn.ts` |
| └ `src/attachments.ts`, `documents.ts` | 图片魔数校验与原子备份恢复；Markdown/文本/Word (`.docx`)/PDF (`.pdf`) 本地安全文本提取 |
| └ `src/settings.ts`、`src/secretProtection.ts`、`diagnostics.ts`、`skills.ts`、`workflows.ts` | 密钥存储与 Windows 账户保护、端点信任、引擎诊断、额度、技能和流水线模板 |
| **`apps/web/`** | **React 19 + Vite 6 + Tailwind v4 前端工作台** |
| └ `src/App.tsx` | 全局状态编排、WebSocket 实时流、断线补读、消息排队、额度序号防乱序与流水线自动推进 |
| └ `src/components/ChatPane.tsx`, `Composer.tsx` | 圆桌/单间聊天流、一键复制、房间搜索、干净 Markdown 导出、输入框 `@` 高亮与整体删除、图片/文档拖拽遮罩与流水线换人 |
| └ `src/components/Sidebar.tsx`, `RoomTabs.tsx` | 工作列表（行内重命名、独立选目录）、左下角引擎状态与实时额度/余额 |
| └ `src/components/WorkbenchDrawer.tsx`, `ActivityView.tsx`, `TaskPlanPanel.tsx`, `Blackboard.tsx` | 右侧工作台，含协作时间线、任务树与计划验收、规则小黑板和只读文件浏览器 |
| └ `src/components/SettingsCenter.tsx`, `AddEngineForm.tsx` | 全局设置（外观/语言/用户事实卡/本地数据目录）、引擎诊断与本机/SSH/API 接入、技能与流水线管理 |
| **`apps/desktop/`** | **Electron 桌面外壳与 Windows 便携打包** |
| └ `src/main.ts`, `daemon.ts`, `tray.ts` | 单实例锁、拉起内嵌 daemon、私有 IPC 鉴权、系统托盘常驻 |
| └ `scripts/package-win.mjs` | 一键打包并冒烟验证自包含 Windows 便携版 `MyAI-win32-x64.zip` |

---

## 五、本地数据与存储位置

- **本地数据**包括对话、记忆、附件和手动保存的密钥。模型、远端工具和已授权的手机会收到各自所需的材料。
- **API Key** 按引擎记录在 `secrets.json`。Windows 保存时用当前账户的 DPAPI 保护，额外校验引擎 ID 和服务来源。旧明文记录要重新输入并保存才会转换。其他系统使用明文文件并请求 `0600` 权限。失败时保留原记录。详见 [SECURITY.md](SECURITY.md)。
- **查看与自定义路径**：
  - 打开应用后，在「**全局设置 → 常规 → 本地数据与记忆存储目录**」可直接查看当前生效路径；
  - 迁移已有资料请先退出、备份，再打开「更改并迁移」。`MYAI_CONFIG` 可指定配置文件，`dataDir` 路径相对于该文件所在目录解析，直接修改不会复制数据。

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

### 5. Local data and storage

Check **Global Settings → General** for the local data folder. Back up your data before using **Change & Migrate**. The desktop can use `MYAI_CONFIG` to select a configuration file. Relative `dataDir` paths resolve against its directory. New Windows API key entries use current-user DPAPI. Legacy entries and non-Windows saves use plain text. See [SECURITY.md](SECURITY.md) before upgrading.

### 桌面灵动岛与额度来源

主窗口从当前工作的运行、接力关系、收件箱和额度缓存生成状态。桌面层按白名单重建小窗数据。独立窗口使用单独的 Electron 会话与隔离预加载脚本，只加载本地静态页面，不能读取桌面令牌。展开时可查看跨工作摘要，通过一次性令牌回答符合条件的询问。必须确认、审批与人类核验回主界面操作。收起时隐藏工作标题和正文。Windows 和多屏坐标以设备无关像素计算。

Claude 额度取自现有驱动流的 [rate_limit_event](https://code.claude.com/docs/en/agent-sdk/typescript)。窗口信息按引擎短期保存在内存，15 分钟、重置时间或账号设置变化时失效。只接受已知窗口和有效范围的数据。运行费用可能是 CLI 估算，和实际账单存在差异。

Electron 侧遵循[进程沙箱](https://www.electronjs.org/docs/latest/tutorial/sandbox)及[核验 IPC 发送者](https://www.electronjs.org/docs/latest/tutorial/security)的设计要求。
