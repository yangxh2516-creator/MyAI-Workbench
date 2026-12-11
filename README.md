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
      <p align="center"><sub><b>100% 本地存储与端点受信隔离</b> · 100% Local-First Privacy</sub></p>
    </td>
  </tr>
</table>

---

## 核心特性

用多个 AI 协作时总有一个两难：**各自开窗口人肉复制粘贴太耗心神，直接拉进普通群聊又会迅速互相附和、同质化**。  
MyAI 将「**先独立思考 → 再公开对质 → 人类拍板 → 安全落盘**」固化为本地工作台机制——所有聊天记录、记忆、快照与加密密钥均 **100% 本地存储**，仅按你选择的引擎将必要对话发送给对应模型服务商：

- **多引擎开放编排与常驻加速**：同时接入 **Codex CLI（支持 `codex app-server` 长连接常驻与真流式）**、**Claude CLI（支持本机 CLI 与 SSH 虚拟机常驻热进程）**、**Antigravity (`agy`) CLI（支持常驻热进程）**，以及 **DeepSeek / Kimi / 任意 OpenAI 兼容 API**，闲置 15 分钟自动回收（Claude / Antigravity 每类最多保留 4 个常驻进程按最近最少使用回收，Codex 按插件配置复用最多 2 个 `app-server` 并以线程隔离会话），真盲评强制绕过热进程。
- **单间默认隔离 + 手动补充圆桌 + 阶段结论卡 + 可控接力**：各 AI 单间默认与公共圆桌物理隔离，可按需在单间主动点击「补充圆桌消息」（最近 5/10 条、全部或手动勾选）并查看「本设备已发送记录」清单；单间还支持手动点击「提炼阶段结论」生成精简 `[阶段结论卡]`（仅留结论/改动/未决项，去试错噪音），进圆桌时优先载入。圆桌支持常驻选中收件人芯片，AI 正文 `@` 接力遵循当前工作持久化写入策略（只读工作始终只读、绝不继承单次临时放行权限；在可写工作里，即使人类本轮选的是只读，接力轮仍按工作的写入策略执行、可以改文件，如需全程只读请将工作写入策略设为只读），且引用块（`>`）、代码块与 `@ 空格` 均不误触发接力。
- **真盲答隔离（反同质化）**：同一问题同时派发给多个 AI，首轮在干净会话与独立临时目录中以只读模式运行、彼此完全不可见；结束后一键公开到圆桌进入红队交叉质证。
- **规则小黑板与一键复议**：最多 8 条共享规则（目标与红线 / 分工约定 / 踩坑记录），AI 只能提议、人类拍板生效，支持点击溯源原文与一键复议退出。
- **用户客观事实卡与端点受信隔离**：跨项目记忆你的环境与偏好，默认仅对勾选「受信」的引擎可见；受信状态绑定端点/命令 SHA-256 指纹，混合可信圆桌自动取权限交集，防止越权泄漏。
- **默认只读 + Git 无侵入快照**：每轮默认只读，绑定本地目录并显式切换「可写」才允许改文件；写操作按目录串行加锁并用临时索引记录 Git 快照，支持 Diff 预览、一键回退与撤销回退。
- **独立交付复核与多阶段流水线**：可由另一引擎对任意交付发起只读复核（支持白名单命令实测取证）；内置 4 套多阶段流水线（含科研/工程交叉审校与原文核验），启动前每个阶段可按额度与在线状态自由切换引擎。
- **跨格式附件、独立模型配置与顺手工作台**：支持拖拽/粘贴图片以及 **Markdown / 纯文本 / Word (`.docx`) / PDF (`.pdf`) / PPT (`.pptx`)** 本地文本提取；支持按工作独立覆盖各引擎模型与思考档位；API 引擎内置安全网页搜索/抓取、本地离线 OCR 兜底与附加目录访问；提供全局「待处理」收件箱、一键存为 Skill、输入框 `@` 彩色高亮与整体删除、房间搜索、干净 Markdown 导出与左下角实时额度/余额监控。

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

## 常见问题（FAQ）

- **我的聊天记录、记忆和 API Key 存在哪里？**  
  全部保存在本机数据目录（API Key 使用 Windows DPAPI 加密存储），不上传任何第三方云端。打开软件后进入 **「全局设置 → 常规 → 本地数据与记忆存储目录」** 即可查看当前路径；启动前设置环境变量 `MYAI_DATA_DIR` 或修改 `config.json` 中的 `dataDir` 可自定义目录。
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
**MyAI** is a local-first Windows workbench that turns **"independent thinking first -> open cross-examination -> human decision -> safe execution"** into software mechanics — all history, memories, snapshots, and encrypted keys stay **100% local**, with conversation payloads sent only to the model providers you choose.

> For the 0-to-1 design rationale, anti-homogenization architecture, prompt assembly, `myai-action` protocol, and codebase map, see [Architecture & Design Guide (ARCHITECTURE.md)](ARCHITECTURE.md#english).

### Key Features

- **Heterogeneous Multi-Engine Hub & Warm Workers**: Orchestrate **Codex CLI** (`codex app-server` persistent streaming), **Claude CLI** (local or SSH-isolated VM persistent worker), **Antigravity (`agy`) CLI** (persistent worker), and **DeepSeek / Kimi / any OpenAI-compatible API** in one desktop workspace (warm workers default on, auto-recycle after 15m idle; Claude/Antigravity pool up to 4 workers per driver with LRU eviction while Codex reuses up to 2 `app-server` instances isolated by thread; always bypassed for blind turns).
- **Solo Isolation, Manual Roundtable Supplement, Stage Conclusion Cards & Scoped Relays**: Solo rooms default to physical isolation with an on-demand "Supplement Roundtable Messages" picker (recent 5/10, all, or manual checkboxes), a local-device sent-history viewer, and a manual read-only "Distill Stage Conclusion" button that generates a concise conclusion card prioritized over raw trial-and-error logs when entering the roundtable. Roundtable supports sticky recipient chips, and AI-to-AI `@` relays follow the work's persisted `write_policy` (never escalating `read_only` works or inheriting one-shot approvals; in writable works, relays can still modify files even if the human's initiating turn was sent as read-only — set the work's `write_policy` to `read_only` to enforce strictly read-only chains), while ignoring `@` mentions inside blockquotes (`>`), code blocks, or with a space after `@`.
- **True Blind-Answer Isolation**: Dispatch the same question to multiple AIs in clean read-only sessions and isolated temp directories (`blind-<runId>`) so peers cannot anchor on each other before Round 1 is published to the roundtable.
- **Shared Blackboard & Reconsideration**: Maintain up to 8 human-approved project rules (`goal_redline`, `role_division`, `lessons_learned`) with source message links and one-click reconsideration.
- **Endpoint-Bound User Fact Cards**: Keep objective preferences under `trusted_only` by default; trust binds to a SHA-256 endpoint/command fingerprint, and mixed-trust roundtables automatically use visibility intersections.
- **Read-Only by Default & Non-Intrusive Git Snapshots**: Writes require explicit per-turn approval, serialize per workspace directory, and capture temporary-index Git snapshots under `refs/myai/snapshots/` with Diff preview, restore, and undo-restore.
- **Independent Delivery Reviews & Flexible Pipelines**: Request read-only peer audits with whitelisted verification commands; run 4 built-in multi-stage workflows (including cross-review & source verification) with per-stage engine swapping before launch.
- **Rich Attachments, Per-Work Models & Workbench UX**: Drag-and-drop screenshots and local text extraction for **Markdown, plain text, Word (`.docx`), PDF (`.pdf`), and PowerPoint (`.pptx`)**; per-work model & reasoning effort overrides; safe web search/fetch, local offline OCR fallback, and extra-root access for OpenAI-compatible API engines; global real-time inbox, 1-click Save as Skill, inline colored `@mention` chips, room search, clean Markdown export, and live sidebar quotas/balances.

### Roadmap (Early Concept — Stay Tuned)

- **Personal Conductor Agent (Autonomous Orchestration)**: As an early next-step concept, we plan to introduce a lightweight **Conductor Agent** backed by a local structured task board—you set the goal and approve key checkpoints while the conductor breaks down tasks, dispatches them in parallel across Codex / Claude / Antigravity / DeepSeek / Kimi, and enforces cross-engine read-only verification before escalating real disagreements or budget limits back to you. Stay tuned!

### Prerequisites

- **Portable App (Recommended)**: Windows 10/11 (x64, officially supported; macOS builds are experimental and not fully tested) + at least one API key (DeepSeek, Kimi, OpenAI-compatible) **or** a locally installed CLI (`codex`, `claude`, or `agy`). No Node.js or Git required for chat-only use.
- **From Source / Development**: Windows 10/11 (officially supported); macOS (experimental, not fully tested), Git, Node.js `>= 22.13` (with `node:sqlite` and `DatabaseSync.function`), and the `pnpm` version specified in root `package.json`.

### Quick Start

- **Portable app**: Extract the entire `MyAI-win32-x64.zip` archive and run `MyAI/MyAI.exe`. Closing hides to the system tray; quit from the tray menu to stop the local daemon.
- **From source**: Run `pnpm install --frozen-lockfile`, then launch `start.bat` (auto-copies `config.example.json` on first run). Adjust CLI paths or SSH hosts as needed. Keep project directories outside the config and data directories.
- **Development**: Prepare `config.json`, run `pnpm dev`, and open the printed launch URL (exchanges a single-use bootstrap code for a tab-scoped session token). Electron authenticates over private IPC.

### Privacy, File Safety & Publishing

- **Local-Only Storage**: Chats, SQLite DB, AI memories, attachments, skills, workflows, and DPAPI-encrypted API keys stay strictly in your local data directory (inspectable under **Global Settings -> General**, overridable via `MYAI_DATA_DIR` or `config.json`).
- **File Safety**: API tools enforce workspace boundaries and per-turn permissions; CLI read-only guarantees depend on the driver. Git snapshots retain the latest 30 refs per work, skip changed files > 20 MiB and ignored untracked files, and cannot reverse external side effects.
- **Publishing**: Snapshot refs under `refs/myai/snapshots/` can contain uncommitted files. **`git push --mirror` includes `refs/myai/`.** Always push explicit branches or tags.
- **Known Limitation (Local Device Sent-History)**: The solo room's "Local Device Sent-History" list of supplemented roundtable messages is stored only in local browser storage; switching devices, switching between the desktop app and web browser, or clearing browser cache will reset this list.
- **Unsigned Windows Builds**: Portable Windows binaries are currently unsigned and may trigger a Windows SmartScreen warning on first launch. Verify downloads against the SHA-256 checksums published on the GitHub Releases page.
- **Third-Party Affiliation & Terms**: This project is independent and is not affiliated with, endorsed by, or sponsored by OpenAI, Anthropic, Google, DeepSeek, or Moonshot. Users are responsible for complying with each provider's terms of service when invoking their CLIs or APIs.

### License

[MIT License](LICENSE)
