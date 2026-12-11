# Claude 驱动：虚拟机侧实测记录（2026-11-29）

实测环境：目标 Linux 虚拟机，Claude Code **2.1.332**，模型 `haiku`（测试时为了省额度）。
每个 fixture 都是真实 `claude -p --output-format stream-json --verbose` 的 stdout，已脱敏：session_id 换成固定 UUID，uuid、request_id、签名和本机路径都已替换，slash_commands 等长列表已清空。

## 1. 可执行文件
- 绝对路径：`/home/user/.local/bin/claude`（是符号链接，指向 `~/.local/share/claude/versions/2.1.332`，自动更新后目标会变，所以配置里写符号链接这个路径）。
- 虚拟机上**没有 `node`**：Claude 是原生安装的，远端脚本不能依赖 node。`myai-remote.sh` 只用 bash 和 base64 是对的。

## 2. 参数核对（`claude --help`）
| 参数 | 结论 |
| :--- | :--- |
| `-p` + stdin | ✅ 不带位置参数时，提示词从 stdin 读取。中文、`"`、`$HOME` 都能原样到达 |
| `--output-format stream-json --verbose` | ✅ 必须两个一起加 |
| `--resume <id>` | ✅ 续聊后 session_id **不变**（本版本实测）。仍按规格每轮从 result 事件覆盖 |
| `--append-system-prompt <text>` | ⚠ **续聊时默认会被忽略**，见第 3 节，必须配 `--system-prompt-snapshot off` |
| `--system-prompt-snapshot off` | ✅ 加上后，续聊时每轮新传的 append 内容生效 |
| `--disallowedTools` / `--tools` | ✅ 被禁用的工具会直接**从工具列表消失**（init 事件的 `tools` 里看不到），模型根本调不了，所以不会产生 permission_denials |
| `--permission-prompts none` | ✅ 非交互模式下，需要批准的操作自动拒绝，并出现在 `result.permission_denials[]` 中 |
| `--permission-mode` | 可选值：`acceptEdits` / `auto` / `bypassPermissions` / `manual` / `dontAsk` / `plan` |
| `--effort <level>` | ✅ 支持 `low / medium / high / xhigh / max`。Step 1 只映射 low/medium/high |
| `--model <alias或全名>` | ✅ 每轮可选 |
| `--strict-mcp-config` | 建议必加，见第 4 节 |
| `--session-id <uuid>` | 可由守护进程**自己指定**新会话 ID，不用等 init 事件（可选优化） |
| `--no-session-persistence` | 用于一次性运行（例如起草黑板）时不留会话 |

## 3. 关键坑：续聊时置顶信封失效
`--system-prompt-snapshot` 默认值是 `on`：会话首轮的系统提示（包括 `--append-system-prompt`）会被记录下来，之后每次 `--resume` 都沿用记录的版本，**新传的 append 内容被忽略**。

实测（同一会话，首轮 append「暗号 ALPHA」）：
- 第二轮 append「暗号 BETA」，没加 snapshot 参数 → 回答 `ALPHA`（见 `resume-snapshot-default-STALE.jsonl`）
- 第三轮 append「暗号 GAMMA」，加了 `--system-prompt-snapshot off` → 回答 `GAMMA`（见 `resume-snapshot-off.jsonl`）

**结论**：claude 驱动每轮都必须带 `--system-prompt-snapshot off`，否则黑板改了 Claude 也看不到，而 `envelope_snapshot` 里看起来却是注入成功了。T3b 应加一条回归测试：用 fixture 断言驱动参数里有这个开关。

## 4. 权限与隔离建议（claude 驱动参数）
- **read**：`--tools "Read,Grep,Glob"`（白名单，比黑名单稳）+ `--permission-prompts none` + `--strict-mcp-config`
- **write**：`--tools "Read,Grep,Glob,Edit,Write,Bash"` + `--permission-mode acceptEdits` + `--permission-prompts none` + `--strict-mcp-config`；Bash 需要更细时用 `--allowedTools "Bash(git status) ..."`
- 为什么加 `--strict-mcp-config`：在 `new-session.jsonl`（当时用的是 `--tools ""`）的 init 事件中，`mcp_servers` 出现过一次账号级连接器，状态为 `pending`（source `claudeai`）。用户或账号配置的 MCP 工具可以把内容写到本机以外，盲做时就绕过了只读。
- **复核补测（7 次运行，涵盖有无 `--tools`、有无 `--strict-mcp-config`、以及 `--mcp-config '{"mcpServers":{}}'` 的组合）**：init 中 `mcp_servers` 都是 `[]`，`tools` 中也没有任何 `mcp__*` 工具，模型自述也看不到连接器。所以**连接器是否出现本身不稳定**（异步加载，init 时可能处于 pending），我**无法证明** `--strict-mcp-config` 一定能挡住 claude.ai 连接器，只能说在我的复测中没有复现泄漏。
- 因此**不要**写死「init 中 `mcp_servers` 非空就中断」（pending 的连接器会导致误报和刷屏）。改为三层：
  1. 尽量禁用：`--strict-mcp-config` 加 `--tools` 白名单；
  2. init 检查：只有 `tools` 中出现 `mcp__*` 时，才在 read 模式下中断；`mcp_servers` 有条目但没有暴露工具时，只记一个告警胶囊；
  3. 运行时兜底：read 模式下流中一旦出现 `tool_use.name` 以 `mcp__` 开头，立即停止本轮，并把该盲做结果标记为「隔离失效」。这一层不依赖 init 时的快照，最可靠。

## 5. 事件解析要点（对照 fixture）
- 首行 `{"type":"system","subtype":"init"}`：带 `session_id`、`cwd`、`tools`、`mcp_servers`、`model`、`permissionMode`。**这是 Early Stop 的放行信号**。
- `{"type":"assistant"}`：`message.content[]` 中有 `text` / `tool_use` / `thinking` 块。
- `{"type":"user"}`：`tool_result` 块，被拒绝时 `is_error: true`。
- `{"type":"rate_limit_event"}`：带 `rate_limit_info.status`（如 `allowed` / `allowed_warning`）和 `resetsAt`（Unix 秒）。限流时可从这里取重置时间，所以 `reportsUsageLimitResetAt` 可以为 true（被拒时的确切状态值待遇到真实限流后补录）。
- 末行 `{"type":"result"}`：`subtype` 为 `success` 或错误类型；`is_error`、`result`（**最终回复文本**）、`permission_denials[]`、`terminal_reason`、`total_cost_usd`、`usage`。
- **多段文本**：`multi-text-blocks-and-tool.jsonl` 中，模型先说「开始」，调工具后再给最终答案。`result.result` **只包含最后一段**文本，不包含「开始」。
  定稿（复核后修订）：落库回复 = 所有顶层 assistant 消息（`parent_tool_use_id == null`，排除子代理）中的 `text` 块，各块之间用 `\n\n` 拼接，`thinking` 块不算；一个 text 块都没有时，用 `result.result` 兜底。`myai-action` 本来就要求位于末尾，所以只会出现在最后一段，解析不受影响。

## 6. 续聊与工作目录
- 实测在另一个目录用 `--resume` 也能续上（本版本不强制同目录）。规格中「必须同 cwd」可以放宽为「建议同 cwd」，但 runner 现在「cwd 变了就重建」的做法仍然保留：换了目录，旧会话里的文件上下文本来就失效了。
- 另外注意：`--resume` 时如果不加 `--system-prompt-snapshot off`，旧系统提示里的 cwd 信息也是旧的。

## 7. 共享目录观察
在虚拟机内修改 `/mnt/projects/myAI-app` 时，`sed -i`（先写临时文件再 rename）报 `Operation not permitted`，直接覆盖写入则正常。说明这是宿主挂载进来的共享目录（与 Windows 是同一份文件），但**不支持 rename**。有两个影响：
1. 文件可达性探针用直接写入，不要用「临时文件 + rename」；
2. 不要把 SQLite 数据库放在这个挂载上被两边同时访问（`dataDir` 在 Windows 本机即可）。
