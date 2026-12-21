<div align="center">

# MyAI

**运行在 Windows 本机的多引擎 AI 协同与防同质化工作台**  
**Local-first Windows workbench for multi-AI collaboration, true blind review, and safe workspace execution**

[![Platform: Windows 10/11](https://img.shields.io/badge/platform-Windows%2010%2F11-0284c7.svg)](#运行前提--prerequisites)
[![Node: >=22.13](https://img.shields.io/badge/node-%3E%3D22.13-10b981.svg)](#运行前提--prerequisites)
[![License: MIT](https://img.shields.io/badge/License-MIT-4f8cff.svg)](LICENSE)

[简体中文](#核心特性) · [界面一览](#界面一览--screenshots) · [架构全解析 (ARCHITECTURE.md)](ARCHITECTURE.md) · [English](#english)

<br />

<img src="docs/images/overview.png" alt="MyAI Workbench Overview" width="100%" />

</div>

---

## 第二版 · v0.2.1

[下载第二版](https://github.com/yangxh2516-creator/MyAI-Workbench/releases/tag/v0.2.1) · [保留的第一版](https://github.com/yangxh2516-creator/MyAI-Workbench/releases/tag/v0.1.0) · [更新记录](CHANGELOG.md)

Windows x64 选 `MyAI-win32-x64.zip`，Apple 芯片 Mac 选实验版 `MyAI-darwin-arm64.zip`。升级前退出旧版并备份数据目录，再解压到新文件夹。回退时使用旧版备份，避免用旧程序打开已升级的数据。

| 想做什么 | 从哪里开始 |
| --- | --- |
| 用一个 API 接入多个模型 | 设置 → 引擎 → 添加引擎 → 自定义 OpenAI 兼容 API。服务需支持 Chat Completions。每个模型建一个不同 ID 的成员，填服务商给出的模型名。密钥有权访问多个模型时可复用，调用分别计量。 |
| 试另一条方案 | 点圆桌消息的「从此处分叉」，可选带出指定单间。新聊天仍使用同一个项目目录，文件修改会互相影响。 |
| 判断几份回答是否同源 | 展开盲答依据或复核单，查看来源、回执与撤回记录。可纠正归组。想找反例可勾选「深度验证 · 仅本次」，仅限强只读成员，公开首轮时另行决定是否消耗额度进行第二轮。 |
| 跟进工作 | 任务树看计划与双勾，协作时间线回看真实接力和返工。点消息头像可切换当前工作的模型或进入单间。 |
| 离开电脑时处理待办 | 任务树 → 手机连接。先选共享项目，再核对配对数字，按需授予协作和计划控制。 |

在「设置 → 关于与边界」查看新版提示，输入 `/guide` 可打开详细操作说明。

## 界面一览 / Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/cross-review.png" alt="Cross-Examination & Peer Review" width="100%" />
      <p align="center"><sub><b>公开对质与交叉质证</b> · Peer Cross-Examination</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/blackboard.png" alt="Shared Rule Blackboard" width="100%" />
      <p align="center"><sub><b>规则小黑板与人类拍板</b> · Shared Rule Blackboard</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/safe-execution.png" alt="Read-Only First & Git Snapshots" width="100%" />
      <p align="center"><sub><b>默认只读、沙盒标识与 Git 快照</b> · Read-Only First &amp; Git Snapshots</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/local-privacy.png" alt="Local-First Privacy" width="100%" />
      <p align="center"><sub><b>本地存储与端点信任</b> · Local storage and endpoint trust</sub></p>
    </td>
  </tr>
</table>

---

## 核心特性

- **压缩长对话**。输入 `/compact` 可先看本地摘录，不消耗模型额度。日常使用本地 Codex 可继续原会话，由引擎按需自动压缩。只有想让本房间各成员从同一份交接稿重新开始时，才需要手动确认压缩。选择「AI 整理」时，先核对成员和预计调用次数，可展开「查看将发送的文字」逐段检查。常见凭据会被遮盖，仍请自行核对敏感内容。点击「发送并生成草稿」才调用模型，可能产生费用。本地 Codex 可同时整理两段并按原顺序合并。失败或停止后，已完成的步骤只在本机内存暂存，最多 30 分钟、6 份。材料和设置保持不变时可继续，重启后清空。可选的正文重试默认关闭，勾选后整次生成最多额外调用一次。可选用当前黑板和任务树。只整理本房间的文字（含引用和询问答复），不读取其他房间或附件文件。请核对原文和未直接引用的消息，必要时补充或改写。只有「确认压缩」才会重置本房间所有成员的会话，保留原消息。
- **圆桌点名**。输入 `@` 搜索昵称，选中后会填入固定 ID。中文昵称后加空格或标点，例如 `@哈基咪，帮我复核`。内置 Gemini 也识别 `@antigravity` 和 `@agy`。改名后，本机保留最近三个有效旧昵称。固定 ID 优先，多个成员共用的别名不会派单。可在「设置 → 引擎」核对能用的名字。
- **运行中补充**。常驻的本地 Codex 在普通任务中支持文字和最多四张图片。看清发送框里的接收人和权限，点「发到本轮」。回执「本轮已接收」只说明引擎收到了输入，正在执行的命令可能继续执行。点「加入排队」或按 Alt+Enter 留到下一轮。文档、广播、盲答、复核以及不支持补充的引擎仍走原流程。切回项目后会恢复本轮最近的公开进度、工具活动和正文。
- **关闭旧提醒**。点「需要我决定」旁的 ×，原问题和选项仍在消息里。此操作暂停计时，不作答也不授权。需要再次提醒时，从原消息点「恢复提醒」，倒计时不会重启。

用多个 AI 协作时总有一个两难：**各自开窗口人肉复制粘贴太耗心神，直接拉进普通群聊又会迅速互相附和、同质化**。  
MyAI 在本机组织独立思考、公开讨论、人类拍板和执行记录。由你选择模型、远端工具和可查看共享内容的设备。

- **多引擎开放编排与常驻加速**：同时接入 **Codex CLI（支持 `codex app-server` 长连接常驻与真流式）**、**Claude CLI（支持本机 CLI 与 SSH 虚拟机常驻热进程）**、**Antigravity (`agy`) CLI（支持常驻热进程）**，以及 **DeepSeek / Kimi / 任意 OpenAI 兼容 API**，闲置 15 分钟自动回收（Claude / Antigravity 每类最多保留 4 个常驻进程按最近最少使用回收，Codex 按插件配置复用最多 2 个 `app-server` 并以线程隔离会话），真盲评强制绕过热进程。
- **单间默认隔离 + 手动补充圆桌 + 阶段结论卡 + 可控接力**：各 AI 单间默认与公共圆桌物理隔离，可按需在单间主动点击「补充圆桌消息」（最近 5/10 条、全部或手动勾选）并查看「本设备已发送记录」清单；单间还支持手动点击「提炼阶段结论」生成精简 `[阶段结论卡]`（仅留结论/改动/未决项，去试错噪音），进圆桌时优先载入。圆桌支持常驻选中收件人芯片，AI 正文 `@` 接力遵循当前工作持久化写入策略（只读工作始终只读、绝不继承单次临时放行权限；在可写工作里，即使人类本轮选的是只读，接力轮仍按工作的写入策略执行、可以改文件，如需全程只读请将工作写入策略设为只读），且引用块（`>`）、代码块与 `@ 空格` 均不误触发接力。
- **真盲答隔离（反同质化）**：同一问题同时派发给多个 AI，首轮在干净会话与独立临时目录中以只读模式运行、彼此完全不可见；结束后一键公开到圆桌进入红队交叉质证。
- **规则小黑板与一键复议**：最多 8 条共享规则（目标与红线 / 分工约定 / 踩坑记录），AI 只能提议、人类拍板生效，支持点击溯源原文与一键复议退出。
- **用户客观事实卡与端点受信隔离**：跨项目记忆你的环境与偏好，默认仅对勾选「受信」的引擎可见；受信状态绑定端点/命令 SHA-256 指纹，混合可信圆桌自动取权限交集，防止越权泄漏。
- **默认只读 + Git 无侵入快照**：每轮默认只读，绑定本地目录并显式切换「可写」才允许改文件；写操作按目录串行加锁并用临时索引记录 Git 快照，支持 Diff 预览、一键回退与撤销回退。
- **独立交付复核与多阶段流水线**：可由另一引擎对任意交付发起只读复核（支持白名单命令实测取证）；内置 4 套多阶段流水线（含科研/工程交叉审校与原文核验），启动前每个阶段可按额度与在线状态自由切换引擎。
- **跨格式附件、独立模型配置与顺手工作台**：支持拖拽/粘贴图片以及 **Markdown / 纯文本 / Word (`.docx`) / PDF (`.pdf`) / PPT (`.pptx`)** 本地文本提取；支持按工作独立覆盖各引擎模型与思考档位；API 引擎内置安全网页搜索/抓取、本地离线 OCR 兜底与附加目录访问；提供全局「待处理」收件箱、一键存为 Skill、输入框 `@` 彩色高亮与整体删除、房间搜索、干净 Markdown 导出与左下角实时额度/余额监控。
- **时间线与任务树**让你从派发、接力和复核回到原消息，核对每次运行的输入清单。可在任务树创建本地计划、设置多个前置步骤，未关联回复时可手动勾选完成，关联后打勾即验收该回复。取消勾选会重新打开依赖它的步骤。退回和返工保留原记录。时间线按天显示，浅色竖线表示同一天的记录，彩色箭头标出真实派发和接力。
- **按任务树执行**。在「任务树」选择成员、权限和步骤，确认启动后，AI 才会读取本房间上下文和任务树，按顺序执行所选步骤。默认只读。工作区写入限绑定目录。已开启完全权限的工作可为支持文件操作的 CLI 成员选择「完全权限 · 仅本次」，点「以完全权限开始执行」后，所选步骤可执行命令并修改工作区外文件。每步消耗模型额度。AI 交付依据后亮起圆勾，只有你能勾选方框「人类核验」。默认「等我核验」，取消某一步的等待后即可先做下一项，稍后再核验。最后一步交付后停止。改计划、退回、停止执行、权限不足或未交付都会中止后续执行。重启保留完成记录，继续执行需重新授权。
- **AI 更新建议**。从步骤详情点「请 AI 检查并打勾」，或在「给 AI 看任务树」选步骤并勾选「由 AI 批量检查并打勾」。核对收件人和内容后发送，允许 AI 凭实际交付物和验证结果直接记录第一个勾。也可单独发送「请检查任务树第 7～11 步，完成后直接打勾」。第二个勾由人类核验。若想先推进依赖任务，在步骤详情点「允许后续先做」。如需先看建议再决定，可以说「请检查任务树第 2 步，完成后申请打勾」。收到建议后，从「待处理」、原回复或「任务树 → AI 建议」核对依据和变更。点待办会打开对应建议。待办、每日简报、项目记忆与手机端的消息编号跟随各房间的聊天气泡，系统提示不占号。拒绝只移除这一条，修改计划后其他旧版本建议会失效。手机开启圆桌摘要后只显示建议人、动作和编号，仍需在电脑确认。点「同意并标记 AI 完成」只记录该次回复和完成依据，默认等你核验。在 AI 建议里逐项核对依据，可只同意部分申请。勾选「允许依赖这一步的任务先做」后，后续任务不必等该步核验。未选或受阻的步骤需重新申请。确认不会自动派单或增加写权限。已有人工验收但缺 AI 记录时，可点「请 AI 补交完成依据」，补交保留核验、备注和后续进度。拒绝和超时都不会修改计划。发送给模型会消耗额度。核验已授权且正在等待的步骤会启动下一项。
- **历史草稿与手机预览**。在「任务树 → 历史草稿」找回本工作的草稿，已有计划时可以选择步骤追加，确认保存后生效。「继续上次编辑」恢复同一浏览器和本机地址暂存的修改。「手机预览」使用当前工作或示例数据，不开启网络访问。运行 `pnpm -C apps/web demo:mobile` 可生成只含示例数据的 `release/MyAI-mobile-demo.html` 和带主屏幕图标的静态目录 `release/mobile-demo/`。
- **工作过程**默认折叠可识别的公开进度，复制、引用和后续对话使用正式答复。旧消息保持原貌。

> 想深入了解项目从 0 到 1 的设计思路、提示词拼装、`myai-action` 协议与各模块源码分工，请阅读独立文档：[架构与设计全解析（ARCHITECTURE.md）](ARCHITECTURE.md)。

---

## 下一步规划（初步构想，敬请期待）

- **引入「总调度 Agent（个人助理）」持续推进模式**：目前正在构想下一代演进方向——在现有多引擎圆桌与安全护栏基础上，引入一个轻量级**总调度 Agent**配合本地结构化任务板，由你定好目标与关键节点拍板，总调度自动拆解任务并并行派发给 Codex / Claude / Antigravity / DeepSeek / Kimi 分工执行，完成后强制由另一引擎自动只读交叉复核（不通过自动打回、遇分歧/越权或预算上限再通知人类介入）。以上仍处于早期初步构想阶段，敬请期待！

---

## 运行前提 / Prerequisites

### 方式一：便携版（推荐，零开发环境依赖）
- **操作系统**：Windows 10 / 11 (x64)（正式支持；macOS 目前为实验性、未充分测试）
- **AI 引擎（至少准备一项即可使用）**：
  - 任意 OpenAI 兼容 API Key（如 DeepSeek、Kimi、OpenRouter 等），**或**
  - 本机已安装并登录的 CLI 客户端（`codex`、`claude`、`agy` 任选其一或多个，均支持在设置内一键诊断）

### 方式二：从源码运行 / 参与开发
- **操作系统**：Windows 10 / 11（正式支持）；macOS（实验性、未充分测试）
- **Node.js**：`>= 22.13`（需支持内置 `node:sqlite` 与 `DatabaseSync.function`）
- **pnpm**：根 `package.json` 中 `packageManager` 指定的版本（可用 `corepack enable` 自动对齐）
- **Git**：用于工作区快照与版本管理

---

## 快速开始

- **便携版**  
  从 Releases 下载并解压整个 `MyAI-win32-x64.zip`，双击运行 `MyAI/MyAI.exe`。关闭窗口会收进系统托盘，右键托盘菜单选择「退出」即可关闭本机服务。
- **源码版**  
  安装好 Node.js ≥ 22.13、Git 和 pnpm 后执行：
  ```powershell
  pnpm install --frozen-lockfile
  ```
  双击 `start.bat`，首次启动会自动复制 `config.example.json`、按需构建并打开浏览器。示例中的 CLI 路径与 SSH 主机请按本机实际路径修改。
- **开发模式**  
  准备好 `config.json` 后执行 `pnpm dev`，打开终端打印的带一次性启动码的本地链接。刷新页面会保留会话；重启服务后请使用新的启动链接。桌面版通过私有 IPC 自动鉴权。

---

### 把计划带入对话

打开「任务树 → 给 AI 看任务树」，选择所需步骤。可附上目标、状态、前置编号和验收标准。查看引用和目标房间，点「放入输入框」，再检查收件人并发送。此操作保留原输入框草稿，不会替你勾选、派单或授予写权限。

在已有计划上补步骤，打开「任务树 → 历史草稿 → 从 JSON 追加步骤」。选择 1 至 24 步的草稿文件，勾选要添加的步骤，检查原计划与新增步骤之间的依赖后保存。原有步骤的 ID 会保留，计划合计不超过 50 步。

### 重启后先核对

应用重新启动时，仍处于排队、启动或运行中的记录会进入「待处理 → 重启后待核对」。也可在「工作总览」展开工作，点「中断核对」。先检查原请求、已保存的回复和可用快照。没有快照时请直接查看项目文件及其他外部结果。保存核对结论后，可在「全部记录」重新打开。核对不恢复运行、不沿用写权限，也不勾选步骤。如果确实需要补做，再从原工作发起新请求。盲答和复核的原记录重试需要先完成核对。

### 工作总览与每日简报

点击左栏「工作总览」，可以查阅当日或往日的计划验收、运行结果、复核更新和资源消耗。展开工作，可从最近 8 条运行跳到有记录的消息。运行结束、复核通过、步骤验收分开统计。点简报里的步骤可定位到任务树。计划有更新时请核对当前版本。成员占用、排队与待处理数始终取刷新时的状态。默认排除已归档工作，筛选只改变列表。手机工作台的「今日简报」只使用获准共享的这一份计划、圆桌活动和用量。

### 在任务树里演练分工

点「模拟推进」试用两条并行分支和一个汇合步骤，或切到「当前计划副本」。展开步骤可临时调整标题、前置条件、类别和验收标准。确认演练范围后按轮次操作，观察独立复核、人工验收、返工、预算用尽和连续两次失败暂停。结果未知时需先核对，才可重排或把已有交付送审。关闭即清空。演练不调用模型，不分配真实任务，也不会修改正式计划或授予权限。

在「当前计划副本」展开可派出的步骤，可以核对推荐模型、特长、额度、样本量、耗时中位数和验收数。保留已设模型和强度。推荐只参考本房间已加载且实际模型明确的记录，盲答、后台起草和重启中断不参与。未指定模型时，仅在已有目录中推荐至少有 3 条样本、表现有据可查的候选。不会因此同步模型目录、发送消息或改设置。

### 项目记忆

在「小黑板 → 项目记忆」手动记录目标、偏好、决定、经验、禁止事项或待办。可以写明理由，选一条同房间的原消息作依据，也可以按编号查找。圆桌与各单间分别保存。勾选、预览并放入输入框后，由你决定是否发送。编辑或删除记忆不会改写已经发出的引用、已放入输入框的文字或历史消息。

### 普通聊天自动打勾

在「任务树 → 普通聊天自动打勾」选择范围。默认只匹配本轮上下文已有的步骤标题和验收标准。想让成员在收到「继续」等普通消息时也能对照任务树，选择「共享可做步骤」。本工作圆桌和单间的成员会收到当前可做项以及已核验但缺 AI 依据的步骤编号、标题和验收标准，请先检查是否适合共享。编辑计划内容后需要重新开启共享。选择「关闭」仅停用普通聊天自动打勾。

成员本轮完成并验证后，可以随回复提交依据。系统检查步骤、前置条件和正文摘录，在后台记录 AI 完成。它不会代你验收或放行。实际交付质量仍需核验。执行计划期间、有未处理的计划建议或步骤无法明确匹配时，普通聊天不会自动打勾。你先核验的步骤，AI 可在本轮核对交付物、重新验证达标后补交依据。原核验结果和后续进度保留。旧回复不追溯，仍可用「请 AI 检查并打勾」补录。

### 桌面灵动岛

桌面版在「设置 → 外观 → 桌面灵动岛」选择「模拟演示」或「当前工作」。默认关闭。模拟演示只使用示例数据。拖动左侧手柄靠近屏幕边缘后松开会自动贴边，悬停展开，移开收起。主窗口收进托盘后仍会显示在屏幕上。Windows 下，前台游戏、视频等占满灵动岛所在屏幕时，灵动岛自动隐藏。退出全屏或切回普通窗口后，它会在原位置收起显示，不抢焦点。展开后点「切换工作」，选择工作后主窗口也会切换并恢复上次的房间。展开「各工作」查看各项进度，在「待办」回复普通询问和重要决策。必须确认的事项与审批请回主窗口。收起时隐藏标题与消息。点击成员可进入额度统计，点「待处理」打开当前工作收件箱。有待核验的交付时，点「待核验」在主窗口查看步骤，优先显示需要核验才能继续的任务。悬浮窗只接收核验数量，不接收步骤内容。没有待核验交付时，「任务树」定位当前房间最近一次普通结果唯一关联的步骤。无法确定时只打开任务树。悬浮窗不处理审批。点右上角 × 彻底关闭。省电模式暂停动画和演示轮播。分享屏幕前留意可见的成员名和额度。

### 额度与统计

点工作底部的用量，或打开「设置 → 额度与统计」。在「当前工作」查看当前房间最近的上下文读数，推算值标为「估算」。聊天底栏仅在收到引擎的整理信号时短暂提示，不按百分比报警。手动交接仍可输入 /compact。切换近 7、14、30 天，按模型、引擎或工作查看消耗。选「全部工作」后可以点工作名进一步查看。「当前工作 · 仅圆桌」与手机勾选共享用量的范围相同，排除单间、独立盲答和后台起草。

每日曲线按电脑当地的运行开始日期归集。「近 1 小时」是这段时间内启动的运行已上报的输入与输出总和。输入已包含缓存，不重复相加。Gemini 续聊按本轮步骤统计。旧版内置 Gemini 的历史报表会按同一会话的累计读数计算增量，无法确认连续性时保留原值。原始运行记录不变。部分运行缺少计数时显示已知下限，费用参考可能来自 CLI 估算。账号额度取服务商回执。Claude 从现有本机或 SSH 运行中的结构化事件读取可用窗口，不为此发起额外推理。未返回比例时仅显示可用信息，点「打开 Claude 终端」后输入 /usage 可查看官方读数。

### 手机查看、圆桌协作与计划控制

「任务树 → 手机预览」可以先看示例，全程在本机运行。工作台分别统计 AI 完成和人类核验，点待核验事项可查看步骤及其是否阻塞后续任务。手机不显示私有交付备注，核验仍在电脑完成。要让手机读到真实进度，在电脑上打开「任务树 → 手机连接」。共享默认关闭，默认仅选当前工作。配对前可勾选多个项目和单间，非强只读成员可能修改工作区文件。

1. 让两台设备加入同一可信 Wi-Fi 或已有的私人网络。电脑端选择本机的私网 IPv4 地址和空闲端口。不要在路由器上向公网转发端口。
2. 在电脑显示的证书目录（默认 `~/.myai/phone-tls/`，可用 `MYAI_PHONE_TLS_DIR` 指定）放置手机已信任的 HTTPS 证书链 `cert.pem` 和配套的 `key.pem`，限制私钥只对当前用户可读。证书需包含选中的 IP，或把证书对应的完整私网域名写入 `hostname.txt`，确保两端都解析到同一地址。没有可信证书时可继续使用预览。不要跳过浏览器警告或向手机发送私钥。
3. 核对目标、步骤和验收标准。圆桌时间线与回复摘要、额度可以分别选择。点「开启共享并生成二维码」，两分钟内用手机系统浏览器扫码。确认设备和六位数字一致，再在电脑上点「允许此设备」。二维码只可用一次。浏览器支持时可从菜单添加到主屏幕。若独立窗口未共享浏览器凭据，需要重新配对。
4. 手机离线时隐藏任务内容，联网后重新核对访问权限。浏览器允许时仅缓存界面文件和同步时间。关掉管理窗口会继续共享。电脑上点「管理共享」可撤销单台设备或停止全部共享。授权最多八小时，退出应用后失效。地址发生变化时需要重新配对。

配对默认只读。需要控制时，在电脑核对配对数字后，勾选计划控制并点「允许此设备控制计划」。在授权有效期内，手机可在共享工作中选择成员和步骤，确认启动只读或允许的工作区写入计划。旧的只读设备需重新配对。

如需从手机参与圆桌，生成二维码前勾选「包含圆桌时间线及回复摘要」。扫码后在电脑核对数字，勾选「允许此设备参与圆桌协作」并确认。协作和计划控制分别授权。旧设备需要重新配对才能增加权限。

在手机协作页选择一位或多位圆桌成员，或向获准的单间发消息，或选择支持补充的当前运行。在「待处理」点「查看并处理」可选择答案或自由回复。重要决策和必须确认都不会超时代选。普通建议沿用电脑设置，超时推荐只能只读续接。人工回复最多沿用原任务与当前工作都允许的工作区写入权限，可能消耗模型额度。核对内容后确认发送，未收到回执时先查看电脑记录，手机不会自动重发。

手机可审批符合条件的圆桌计划建议、退回待验收的圆桌交付或要求修改复核结论。记录 AI 完成后仍需人类核验。执行中的计划变更、需逐项选择依赖放行的建议、人类验收和权限升级请在电脑处理。手机只提供最近 250 次圆桌运行范围内可安全展示的操作。

在电脑进入圆桌，点「按任务树执行」并确认步骤。在手机工作台或任务树中，「暂停后续」会让本步做完再暂停，最后一步只能停止。完全权限计划只能在电脑恢复。其他计划恢复沿用原有权限和核验要求，可能消耗模型额度并写入工作区。停止会取消后续派单并请求中断当前运行，已产生的修改会保留。没收到电脑回执时先检查实际进度。最终核验和完全权限授权仍在电脑进行。

## 常见问题（FAQ）

- **我的聊天记录、记忆和 API Key 存在哪里？**  
  历史记录和设置保存在本机数据目录。通过模型、远端 CLI 或第三方服务处理的材料会发给相应服务。请先核对接收方与共享范围。打开软件后进入 **「全局设置 → 常规 → 本地数据与记忆存储目录」** 即可查看当前路径。迁移已有资料时，先退出并备份，再打开软件点「更改并迁移」。配置文件中的 `dataDir` 指定存储位置，单改路径不会复制资料。
  Windows 会用当前账户保护新保存的 API Key。旧密钥和其他平台的密钥以明文存放在 `secrets.json`。升级前请退出并私下备份整个数据目录。要保护旧密钥，请在引擎设置里逐条重新输入并保存。旧版无法读取新格式，回退须配合升级前的备份。详见[密钥保护与回退说明](SECURITY.md)。
- **工作目录一定要在全局设置里配置吗？**  
  不需要。新建工作时可直接点击 **「选择目录」** 为当前项目单独绑定工作区，或点 **「不绑定」** 作为纯文字讨论工作。

---

## 权限、快照与发布须知

- **文件安全边界**：API 文件工具按绑定目录与本轮读写权限严格校验路径；CLI 的硬只读能力取决于驱动（Codex / Claude 为严只读沙盒，Antigravity 为弱只读提示词约束）。快照仅用于恢复文件，无法撤销网络请求、数据库写入或外部命令副作用。
- **Git 快照范围**：绑定 Git 工作树的写运行会用临时索引记录改动前后状态，每个工作保留最近 30 份快照引用（含中断残留），更早记录保留摘要。单个超过 20 MiB 的改动文件与 `.gitignore` 忽略的未跟踪文件不在快照覆盖范围内。重要数据请另行备份。
- **仓库推送注意**：快照引用保存在 `refs/myai/snapshots/` 下，可能包含未提交的工作区内容。**`git push --mirror` 会连同 `refs/myai/` 一起推送**，发布前请只推送显式分支和标签。
- **已知限制（本设备已发送记录）**：单间中的「本设备已发送记录」清单仅保存在本地浏览器存储中，换设备、在桌面版与网页版之间切换或清理缓存后会丢失。
- **安装包签名提示**：Windows 便携版当前未进行代码签名，首次运行时可能触发 Windows SmartScreen 拦截提示。GitHub Releases 页面会附上对应压缩包的 SHA-256 校验值供核验。
- **独立性与服务条款声明**：本项目与 OpenAI、Anthropic、Google、DeepSeek、Moonshot 均无任何官方关联或合作关系。用户通过本工具调用各厂商 CLI 或 API 时，请自行遵守对应服务商的使用条款与计费规则。

---

## English

Working with multiple AIs hits a classic dilemma: **separate windows turn you into a tired copy-paste relay, while ordinary group chats cause models to anchor on earlier replies and converge into homogenized agreement**.  
**MyAI** is a local-first Windows workbench for independent answers, open discussion, human decisions and reviewed changes. You choose which engines and devices receive material from a work.

> For the 0-to-1 design rationale, anti-homogenization architecture, prompt assembly, `myai-action` protocol, and codebase map, see [Architecture & Design Guide (ARCHITECTURE.md)](ARCHITECTURE.md#english).

### Second release · v0.2.1

[Download v0.2.1](https://github.com/yangxh2516-creator/MyAI-Workbench/releases/tag/v0.2.1) · [Previous release](https://github.com/yangxh2516-creator/MyAI-Workbench/releases/tag/v0.1.0) · [Changes](CHANGELOG.md)

Quit the old app, back up the data directory and extract the new archive to a separate folder. Keep the backup for rollback. Choose the Windows x64 archive or the experimental Apple Silicon build.

- Add one member ID per model under Settings → Engines. Models may share a Chat Completions endpoint and key if authorized. Each invocation counts separately.
- Click an avatar for per-work model selection. Fork a discussion with selected private histories. Both chats still edit the same project files.
- Inspect grouped sources and receipts in reviews. Deep verification is opt-in for one blind round with enforced read-only access. Decide at publication whether to spend quota on a second round.
- Use the task tree for planned steps and human verification, and the timeline for actual handoffs. Find more tips under Settings → About and limitations.

### Key Features

- **Long conversations**. Enter `/compact` to preview free local excerpts. Local Codex handles compaction automatically while resuming a thread. Confirm a manual handoff only when you want every member in the room to restart from the same draft. Open usage from the chat footer and select the current work to see the room’s context reading. Estimates are labeled. The footer shows active compaction only when reported by the engine. For an AI handoff, check the recipient and estimated calls. Open **Review text before sending** to inspect each section. Common credential formats are masked, so check for any sensitive details that remain. Selecting **Send and generate draft** calls the model and may incur charges. Local Codex can process two segments concurrently and merge them in chronological order. After a stop or failure, up to six unfinished drafts retain successful steps in memory for up to 30 minutes. Resume with unchanged material and settings before restarting. Optional correction of invalid text is off by default and adds at most one call per attempt. Active board items and task progress are optional. The model gets text from this room, including quotes and recorded decisions. Other rooms and attachment files are excluded. Check references, review uncited messages and edit the draft. Only **Confirm compaction** resets all members’ sessions in this room. Original messages remain available.
- **Roundtable mentions**. Type `@` and search by nickname to insert the permanent ID. Follow a Chinese nickname with whitespace or punctuation. Built-in Gemini also accepts `@antigravity` and `@agy`. MyAI remembers the last three valid nicknames locally. IDs take precedence and ambiguous aliases never dispatch. Check active names under Settings → Engines.
- **Mid-turn input**. When one eligible local Codex turn is running in a warm app-server, check the target and permissions in the composer. Send text or up to four images into that turn. A receipt confirms delivery. A running command may still finish. Use **Queue** or Alt+Enter to wait for another turn. Documents, broadcasts, blind answers and independent reviews keep their existing routing. Switching back to a work restores its recent public progress, tool activity and partial answer.
- **Dismiss an old decision** with the × beside the reminder. The original message keeps its options and lets you restore the reminder. Dismissing pauses the countdown without answering or granting access. Restoring keeps the timer paused.

- **Heterogeneous Multi-Engine Hub & Warm Workers**: Orchestrate **Codex CLI** (`codex app-server` persistent streaming), **Claude CLI** (local or SSH-isolated VM persistent worker), **Antigravity (`agy`) CLI** (persistent worker), and **DeepSeek / Kimi / any OpenAI-compatible API** in one desktop workspace (warm workers default on, auto-recycle after 15m idle; Claude/Antigravity pool up to 4 workers per driver with LRU eviction while Codex reuses up to 2 `app-server` instances isolated by thread; always bypassed for blind turns).
- **Solo Isolation, Manual Roundtable Supplement, Stage Conclusion Cards & Scoped Relays**: Solo rooms default to physical isolation with an on-demand "Supplement Roundtable Messages" picker (recent 5/10, all, or manual checkboxes), a local-device sent-history viewer, and a manual read-only "Distill Stage Conclusion" button that generates a concise conclusion card prioritized over raw trial-and-error logs when entering the roundtable. Roundtable supports sticky recipient chips, and AI-to-AI `@` relays follow the work's persisted `write_policy` (never escalating `read_only` works or inheriting one-shot approvals; in writable works, relays can still modify files even if the human's initiating turn was sent as read-only — set the work's `write_policy` to `read_only` to enforce strictly read-only chains), while ignoring `@` mentions inside blockquotes (`>`), code blocks, or with a space after `@`.
- **True Blind-Answer Isolation**: Dispatch the same question to multiple AIs in clean read-only sessions and isolated temp directories (`blind-<runId>`) so peers cannot anchor on each other before Round 1 is published to the roundtable.
- **Shared Blackboard & Reconsideration**: Maintain up to 8 human-approved project rules (`goal_redline`, `role_division`, `lessons_learned`) with source message links and one-click reconsideration.
- **Endpoint-Bound User Fact Cards**: Keep objective preferences under `trusted_only` by default; trust binds to a SHA-256 endpoint/command fingerprint, and mixed-trust roundtables automatically use visibility intersections.
- **Read-Only by Default & Non-Intrusive Git Snapshots**: Writes require explicit per-turn approval, serialize per workspace directory, and capture temporary-index Git snapshots under `refs/myai/snapshots/` with Diff preview, restore, and undo-restore.
- **Independent Delivery Reviews & Flexible Pipelines**: Request read-only peer audits with whitelisted verification commands; run 4 built-in multi-stage workflows (including cross-review & source verification) with per-stage engine swapping before launch.
- **Rich Attachments, Per-Work Models & Workbench UX**: Drag-and-drop screenshots and local text extraction for **Markdown, plain text, Word (`.docx`), PDF (`.pdf`), and PowerPoint (`.pptx`)**; per-work model & reasoning effort overrides; safe web search/fetch, local offline OCR fallback, and extra-root access for OpenAI-compatible API engines; global real-time inbox, 1-click Save as Skill, inline colored `@mention` chips, room search, clean Markdown export, and live sidebar quotas/balances.
- **Timeline and task tree** trace handoffs and reviews back to their source messages. Inspect the message IDs included in a turn, set up prerequisites in a local plan, and tick steps to mark personal work done or accept a linked reply. Unchecking a step reopens dependent steps. Returns and retries keep their history. A light line groups activity by day. Coloured arrows show actual dispatches and handoffs.
- **Run plan**. Choose a member, permissions and steps in the task tree. Confirm the run to send room context and plan details to that member. Each step uses model quota. Access defaults to read-only. Workspace writes stay in the bound folder. In a full-access work, select **Full access · this run** for a supported CLI member and confirm **Start with full access** to allow commands and writes outside that folder for the selected steps only. A circular check records an AI delivery with evidence. Only you can tick the verification box. Leave **Wait for me** checked to require verification before continuing, or clear it for a step to allow an immediate handoff to the next selected step. The last delivery ends the batch. Stopping, editing, returning work, failed runs and missing reports cancel the remaining steps. Checks persist across restarts. Further runs require a new grant.
- **AI suggestions**. Choose “Ask AI to check and mark done” for one step, or “Have AI check and mark selected steps done” when sharing the plan. Sending the scoped request allows AI to record delivery evidence directly. Human verification stays separate. Select “Allow dependent steps before verification” to release a step without verifying it. Ordinary suggestions and edits still require approval. Open the proposal from the inbox, original reply or task tree. Rejecting a proposal leaves the others pending. Changing the plan invalidates proposals for its previous revision. A phone with roundtable access can see the proposed operation and reference. Approve changes on the desktop. Approving a completion request records the AI delivery and its evidence. Dependent steps wait for verification unless you explicitly allow them to proceed. Approval does not dispatch work or change access permissions. For a verified step without an AI report, choose “Request AI evidence”. Adding evidence preserves your verification, notes and dependent steps. Sending the prompt uses model quota. Reviewing and approving suggestions make no model calls.
- **Draft history and phone preview**. Resume a draft from this work or select steps to append to an existing plan. Local edits are stored in the current browser and origin. Preview this work or switch to sample data without opening a network listener. Run `pnpm -C apps/web demo:mobile` to generate `release/MyAI-mobile-demo.html` and a static site with home screen icons in `release/mobile-demo/`. Both use sample data only.
- **Work progress** collapses identifiable public updates. Copying and quoting use the final reply. Existing messages stay unchanged.

### Roadmap (Early Concept — Stay Tuned)

- **Personal Conductor Agent (Autonomous Orchestration)**: As an early next-step concept, we plan to introduce a lightweight **Conductor Agent** backed by a local structured task board—you set the goal and approve key checkpoints while the conductor breaks down tasks, dispatches them in parallel across Codex / Claude / Antigravity / DeepSeek / Kimi, and enforces cross-engine read-only verification before escalating real disagreements or budget limits back to you. Stay tuned!

### Prerequisites

- **Portable App (Recommended)**: Windows 10/11 (x64, officially supported; macOS builds are experimental and not fully tested) + at least one API key (DeepSeek, Kimi, OpenAI-compatible) **or** a locally installed CLI (`codex`, `claude`, or `agy`). No Node.js or Git required for chat-only use.
- **From Source / Development**: Windows 10/11 (officially supported); macOS (experimental, not fully tested), Git, Node.js `>= 22.13` (with `node:sqlite` and `DatabaseSync.function`), and the `pnpm` version specified in root `package.json`.

### Quick Start

- **Portable app**: Extract the entire `MyAI-win32-x64.zip` archive and run `MyAI/MyAI.exe`. Closing hides to the system tray; quit from the tray menu to stop the local daemon.
- **From source**: Run `pnpm install --frozen-lockfile`, then launch `start.bat` (auto-copies `config.example.json` on first run). Adjust CLI paths or SSH hosts as needed. Keep project directories outside the config and data directories.
- **Development**: Prepare `config.json`, run `pnpm dev`, and open the printed launch URL (exchanges a single-use bootstrap code for a tab-scoped session token). Electron authenticates over private IPC.

### Share selected steps

In **Task tree → Share plan context**, choose steps and optional criteria. Review the destination and quoted text before sending. This leaves approvals and plan edits in your hands. To extend an existing plan, open **Draft history → Append from JSON** and review the dependencies before saving.

### Restart checks

After a restart, look in **Inbox → Restart check** or open a work in **Work overview → Restart checks**. Inspect the request, available replies, snapshots and external results. Missing snapshots leave file changes unknown. Save your observation or reopen it from **All records**. Checks do not run tasks, restore permissions or accept steps. Confirm the state before retrying a blind response or review.

### Work overview and daily brief

Click **Work overview** in the sidebar. Pick a date to see accepted steps, run outcomes, review updates and usage. Open a work to follow links from up to eight recent results back to messages. Occupancy, queues and pending decisions show the snapshot at refresh time. Archived works start hidden. The phone brief uses only the selected work and its approved sharing scopes.

### Rehearse a plan

In **Task tree → Conductor rehearsal**, try two parallel branches and a join or use a copy of the current plan. Edit dependencies, criteria, specialties and the attempt budget for this exercise. Walk through peer review, human acceptance, rework and failure recovery. No models, project files, permissions or actual tasks are affected. Closing the window clears the exercise.

Expand an assignable step on a copy to see its model suggestion, quota, sample size, median time and acceptance counts. The exercise keeps your chosen model and effort. It uses loaded runs with confirmed model IDs in this room, excluding blind turns, drafting and interrupted runs. Alternatives need at least three samples and an existing catalog entry. No model discovery or settings change is triggered.

### Project notes

Choose **Blackboard → Project notes** to record a goal, preference, decision, lesson, restriction or next step. Use the number on the message bubble in this room and verify the excerpt before saving. The inbox, daily brief and phone use these same room numbers. Add a reason or link a source message in the same room. Each work and room has its own local library. Only the notes you select, preview and send enter the conversation. Changing a note leaves earlier quotations and existing drafts intact.

### AI checkmarks in ordinary chat

By default, an ordinary reply can record a delivery when the step title and acceptance criteria already appear in the current context. Choose **Task tree → AI checkmarks in chat → Share ready steps** to share titles and criteria for ready steps and verified steps missing AI evidence with this work’s roundtable and solo chats. Review sensitive text first. Editing the plan resets this sharing. Choose **Off** to disable automatic chat checkmarks.

The assistant provides delivery and verification excerpts from its reply. MyAI checks the match and prerequisites. Human verification and release stay separate. Active plan runs, pending proposals and ambiguous matches prevent automatic recording. If you verified a step first, the assistant can recheck its deliverable and submit missing evidence without changing your verdict or downstream progress. Previous replies are not scanned.

### Desktop island

In **Settings → Appearance**, choose the demo or the current work. The floating window starts off. Drag the handle towards an edge to dock, hover to expand and move away to collapse. Expand Works to see progress across projects. Use Tasks for questions and decisions. Required confirmations and approvals open in the main window. A member opens usage details. The pending count opens the work inbox. The island shows a count of AI deliveries awaiting verification. Select it to review a step in the main window, with blocking steps first. When no reviews are pending, the task tree shortcut selects a uniquely linked step for this room’s latest result, or opens the tree if no exact link is available. The window can stay visible when the app is minimized. On Windows, the island hides when a foreground game or video fills the same display. Leaving fullscreen or switching to a regular window restores the compact island in place without taking focus. Turn it off with × before sharing your screen. Power saver pauses motion and demo cycling.

### Usage and cost

Open **Settings → Usage and cost** for local-day totals, the last hour and 7-, 14- or 30-day breakdowns. Select a day to inspect its input and output. Gemini counts the current turn’s steps. For older built-in Gemini sessions, reports subtract earlier counters when continuity is known and retain the original reading otherwise. Raw records stay intact. Costs may contain CLI estimates. Claude limits come from structured local or SSH CLI responses. The reader shows only public-room totals for the approved work when usage sharing is explicitly enabled.

### Phone access, collaboration and plan controls

Open **Task tree → Connect phone**. Sharing starts off. Use an assigned private IPv4 address on a trusted LAN or an existing private network. Store a phone-trusted certificate chain and private key in the displayed folder as `cert.pem` and `key.pem`. For private DNS put the certificate hostname in `hostname.txt` and check that both devices resolve it to the selected address. Keep the key private, respect browser warnings and avoid public port forwarding.

Select authorized works, optional solo rooms and sections and scan the single-use QR code within two minutes. Match the six digits before allowing the device. The desktop banner lets you revoke access even after closing the dialog. Each grant expires within eight hours or when the app exits. Offline storage is limited to the interface and last sync time. Device access excludes desktop tokens, unshared rooms, blind replies and file access.

Pairing defaults to read-only. Enable plan control during desktop approval to start read-only or permitted workspace-write plans in shared works, hold, resume or stop them. A hold takes effect after the current step. Only the desktop can resume full-access plans. Resuming preserves review gates and may spend quota or write workspace files under the original grant. Stopping cancels future steps and requests interruption of the current run. If the receipt is lost, check progress before retrying.

To collaborate, include public timeline excerpts before scanning. Match the code and approve collaboration separately on the desktop. Pair again to grant additional permissions. A phone can message multiple members or a shared solo room, supplement an eligible live turn, answer questions, decide eligible plan proposals and return work for changes. Human replies may spend quota and write workspace files only within the original and current grants. Only low-risk suggestions can time out into a read-only continuation. Check the desktop after a lost receipt. Submissions are never automatically retried. Keep final acceptance, dependency overrides, active plan edits and elevated permissions on the desktop.

### Privacy, File Safety & Publishing

- **Local storage**. View the data folder in **Global Settings → General**. After making a private backup with the app stopped, use **Change & Migrate** to move existing data. Changing `dataDir` in `config.json` alone does not copy files. Engines, remote tools and approved phones receive their selected data.
- **Saved API keys**. Windows applies current-user DPAPI when saving each new or re-entered key. Other platforms and older records use plain text in `secrets.json`. Close the app and make a private backup of the complete data folder before upgrading. Older versions cannot read the new key format. See the [storage and rollback notes](SECURITY.md).
- **File Safety**: API tools enforce workspace boundaries and per-turn permissions; CLI read-only guarantees depend on the driver. Git snapshots retain the latest 30 refs per work, skip changed files > 20 MiB and ignored untracked files, and cannot reverse external side effects.
- **Publishing**: Snapshot refs under `refs/myai/snapshots/` can contain uncommitted files. **`git push --mirror` includes `refs/myai/`.** Always push explicit branches or tags.
- **Known Limitation (Local Device Sent-History)**: The solo room's "Local Device Sent-History" list of supplemented roundtable messages is stored only in local browser storage; switching devices, switching between the desktop app and web browser, or clearing browser cache will reset this list.
- **Unsigned Windows Builds**: Portable Windows binaries are currently unsigned and may trigger a Windows SmartScreen warning on first launch. Verify downloads against the SHA-256 checksums published on the GitHub Releases page.
- **Third-Party Affiliation & Terms**: This project is independent and is not affiliated with, endorsed by, or sponsored by OpenAI, Anthropic, Google, DeepSeek, or Moonshot. Users are responsible for complying with each provider's terms of service when invoking their CLIs or APIs.

### License

[MIT License](LICENSE)
