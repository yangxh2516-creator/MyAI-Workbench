# Security Policy / 安全策略

## Reporting a Vulnerability / 漏洞报告方式

Please do **not** open public GitHub issues for security vulnerabilities.  
Instead, report security issues privately via **GitHub Security Advisories** (the repository's **Security → Advisories → Report a vulnerability** page).

请**不要**在公开的 GitHub Issue 中披露安全漏洞。  
请通过仓库页面的 **GitHub Security Advisories**（**Security → Advisories → Report a vulnerability**）进行私密漏洞报告。

Please include reproduction steps, affected version/commit, and potential impact so maintainers can triage and fix the issue promptly.

## Threat Model & Security Boundaries / 威胁模型与安全边界

MyAI is a local-first workbench that orchestrates external AI CLIs and model APIs on the user's machine. Its core security boundaries are:

- **Loopback-only local daemon / 仅监听本机回环**：The daemon binds to loopback (`127.0.0.1` / `localhost`) by default and validates `Host`, same-origin `Origin`, and a per-launch authentication token on both HTTP and WebSocket endpoints.
- **Desktop renderer isolation / 桌面渲染进程隔离**：The Electron desktop window runs with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and `webviewTag: false`, injecting the auth token only for same-origin requests and blocking untrusted external navigation.
- **Read-only by default & scoped relay permissions / 默认只读、接力不越权**：New works default to `read_only`. File modifications require binding a workspace directory and explicitly setting the work's persisted `write_policy` (`workspace_write` or `full_access`) or approving a single-turn permission card. AI-to-AI roundtable `@` relays follow the work's persisted `write_policy` (read-only works always stay read-only; relays never inherit single-turn `oneShotFullAccess` grants) and are bounded by `maxRelayHops` and per-engine manual-only guards. Note that in a writable work (`workspace_write` or `full_access`), even if the human sends the initiating turn in read-only mode, subsequent AI-to-AI `@` relays still follow the work's persisted `write_policy` and may modify files; set the work's `write_policy` to `read_only` to guarantee strictly read-only execution across the entire relay chain. API file tools enforce workspace path boundaries, while CLI read-only enforcement depends on the underlying CLI driver.
- **Local data and sharing**. Conversation history, memory and saved keys live in the local data directory. Selected engines and remote tools receive request data, which can include file content and attachments. Phones receive selected views and may be granted plan control or collaboration as described below.
- **Out of scope / 超出范围**：Malicious code already executing with the user's OS privileges, compromised third-party CLIs/model providers, or external side effects from user-approved commands (such as network requests or writes outside Git snapshot coverage).

## API keys and rollback / 密钥保护与回退

Windows 新保存或主动重新输入的 API Key 通过当前账户的 DPAPI 保护。旧版手动保存的密钥仍可读取，但仍是明文。其他系统写明文文件，按 `0600` 创建。不要分享 `secrets.json`、数据目录或其备份。旧记录不会在启动时被自动转换。引擎设置会显示实际存储状态。

先退出应用，在受保护的位置备份整个数据目录。需要迁移时，请在「设置 → 引擎」中逐条重新输入并保存。密钥保护失败会中止新保存。换电脑、账户或遇到密钥损坏时，可能需要重新输入。旧版无法读取含有新格式记录的文件。回退请保留新版数据，并为旧版恢复升级前的完整备份，升级后新增的记录不会出现在该备份里。

Windows saves use [current-user DPAPI](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope?view=windowsdesktop-9.0) with [additional entropy](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) derived from the engine ID and service origin. A fixed Windows PowerShell command receives input through binary pipes and verifies a round trip before replacement. A failed unlock blocks use of that entry, including fallback to an environment key. Keys in memory, programs running under the same account, earlier plain text files and their backups remain sensitive. The database itself is not encrypted by this feature.

Legacy and non-Windows entries are plain text. Back up the entire data folder privately with the app stopped. To migrate on Windows, re-enter and save each key in engine settings. Keep the new data separately if reverting. Use the pre-upgrade backup with older builds, which cannot read the new format. Later changes are absent from that backup.

## Optional phone access / 可选手机访问

The desktop API stays on loopback. A user can explicitly start a separate HTTPS listener on one local private IPv4 interface. It uses a fixed asset list and an allowlist of same-origin POST operations. Pairing requires a one-use fragment, a matching code checked by a person, and per-device approval. Session hashes and projected snapshots are kept in memory. Each grant is scoped to selected works, initially just the current work. Browser credentials are secure, HTTP-only and same-site. The offline shell excludes API responses. Use a dedicated trusted host, control access at the network layer, and avoid public forwarding. Revocation cancels live reads. It cannot erase information someone already saw, copied or photographed.

Pairing grants read-only access by default. Optional control allows launching read-only or permitted workspace-write plans in shared works. Opting into members without enforced read-only support may allow file changes. A state-specific identifier must match both the device snapshot and the live batch. The phone can hold future steps, resume under existing permissions or stop a batch. Full-access batches require an explicit desktop selection in a full-access work. A phone may hold or stop them. Only the desktop can resume them. Revocation blocks new commands. It does not undo accepted work or stop a resumed plan.

配对默认只读。电脑可在配对时选择多个项目、单间和成员。计划控制允许启动只读或获准的工作区写入计划。非强只读成员可能修改文件。操作必须匹配设备最近同步的执行状态。完全权限批次须在已开启完全权限的工作中由电脑端单独授权，手机可暂停、停止，恢复须回电脑操作。其他批次恢复仍遵守原授权与核验要求。撤销会拒绝新指令，已恢复的执行需要另行停止。

Collaboration requires sharing public excerpts and an additional per-device grant. It includes eligible question and proposal text, recent decisions and the ability to submit messages and decisions. These may consume quota, disclose workspace information in replies, change the plan or resume a workspace write. The server binds each submission to a one-use ticket and a current action in the device's work. Full access, one-shot grants, file upload, unshared rooms and final acceptance stay on the desktop.

手机共享默认关闭。圆桌共享包含成员回复摘要、询问提示、任务建议编号和待核对的圆桌中断次数。另行授权圆桌协作会分享符合条件的询问、建议正文和近期决定，并允许发送消息、回答询问、审批建议及退回交付或复核。可能消耗额度、在回复中披露工作区内容、修改计划或续接工作区写入。每次提交需要一次性票据，电脑重新检查本工作的当前操作。提权、单次授权、人类核验和中断核对留在电脑。自动遮盖仅覆盖部分常见格式，请先检查敏感内容，核对两端数字。撤销设备或退出应用后，旧凭据失效，已读取的内容和已执行的操作无法收回。

Implementation references include [OWASP TLS guidance](https://cheatsheetseries.owasp.org/cheatsheets/Transport_Layer_Security_Cheat_Sheet.html), [OWASP session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) and [MDN cookie prefixes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie).
