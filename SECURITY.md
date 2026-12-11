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
- **Local data & secret storage / 本地数据与密钥存储**：Conversation history, memories, snapshots, and encrypted API keys (Windows DPAPI) stay in the local data directory. Only conversation payloads explicitly routed to selected engines are sent to external model providers.
- **Out of scope / 超出范围**：Malicious code already executing with the user's OS privileges, compromised third-party CLIs/model providers, or external side effects from user-approved commands (such as network requests or writes outside Git snapshot coverage).
