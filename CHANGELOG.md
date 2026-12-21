# MyAI · 更新记录 / Release notes

## v0.2.1 · 第二版 / Second release

- **协作**　点头像切换本工作模型，分叉时可带指定单间。引用到圆桌可以不点名。开启自动批准推荐求助后，符合条件的单间结果会回传来源房间，来自圆桌的结果会对圆桌成员可见。
- **复核**　盲答和复核可追溯依据，支持同源归组、纠正与撤回。深度验证默认关闭，最多两轮，第二轮单独确认。
- **进度**　任务树区分 AI 交付和人类核验，时间线显示接力、并行和返工。桌面灵动岛汇总多个工作，支持直接回答部分询问。
- **手机**　可选择多个工作和单间，协作与计划控制分开授权。完全权限和最终核验留在电脑。
- **额度与输入**　Codex 支持会员与 API 双通道。本地费用估算可能有偏差，余额以服务商账单为准。改进 Office 文本粘贴，超限文件可回填本地路径。发送前请检查路径和接收人。

- **Windows 兼容性**　直接加载系统加密程序集，避免部分受限环境中 PowerShell 加载命令超时。v0.2.0 为构建候选标签，升级请使用 v0.2.1。

### Upgrade / 升级

退出旧版，备份设置中显示的数据目录，解压到新文件夹。保留旧程序及升级前备份。不要同时运行两个版本。

Quit the old app and back up the data directory shown in Settings. Extract into a separate folder. Keep the old app and backup for rollback. Run only one version at a time.

### English highlights

- Per-work model selection, optional private-room history when forking and silent quotes. Automatic peer approval can return results to the originating room, including a shared roundtable.
- Grouped evidence, corrections and withdrawals. Deep verification is off by default and capped at two rounds with separate confirmation.
- Task delivery and human sign-off, activity timelines, cross-work desktop island and scoped phone controls.
- Codex subscription/API routing, Office paste improvements and local path fallback for large files. Verify actual charges with your provider and check paths before sending.

## [v0.1.0 · 第一版 / First release](https://github.com/yangxh2516-creator/MyAI-Workbench/releases/tag/v0.1.0)

保留原标签及 Windows x64、macOS arm64 下载。 Original tag and both desktop archives retained.
