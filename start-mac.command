#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# Ensure common macOS Homebrew / user paths are visible when double-clicked from Finder.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"

echo "=========================================="
echo "  MyAI — macOS 启动与环境检测"
echo "=========================================="

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  node -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    if (!(maj > 22 || (maj === 22 && min >= 13))) process.exit(1);
    const { DatabaseSync } = require("node:sqlite");
    process.exit(typeof DatabaseSync?.prototype?.function === "function" ? 0 : 1);
  ' >/dev/null 2>&1
}

if ! check_node; then
  echo ""
  echo "[缺少依赖] 未检测到 Node.js >= 22.13（需要内置 node:sqlite 且支持 DatabaseSync.function）。"
  echo "请任选以下方式安装后，重新双击本文件："
  echo "  方式 1 (Homebrew):  brew install node"
  echo "  方式 2 (官网下载):  https://nodejs.org/"
  echo ""
  read -r -p "是否现在为你打开 Node.js 官网下载页？[y/N] " ans || true
  if [[ "${ans:-}" =~ ^[Yy]$ ]]; then
    open "https://nodejs.org/"
  fi
  read -r -p "按回车键退出..." _ || true
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo ""
  echo "[缺少依赖] 未检测到 pnpm。"
  echo "请运行以下任一命令安装后重试："
  echo "  corepack enable"
  echo "  或: npm install -g pnpm"
  echo ""
  read -r -p "按回车键退出..." _ || true
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "[提示] 未检测到 git（可选）：对话功能正常，但写入模式的代码快照回退需要 Git。"
fi

if [ ! -d "node_modules" ]; then
  echo "[MyAI] 首次运行，正在安装依赖 (pnpm install)..."
  pnpm install
fi

if [ ! -f "config.json" ]; then
  echo "[MyAI] 未找到 config.json，正在自动生成 macOS 初始配置..."
  node -e '
    const fs = require("node:fs");
    const { execFileSync } = require("node:child_process");
    const which = (name) => {
      try { return execFileSync("which", [name], { encoding: "utf8" }).trim() || null; }
      catch { return null; }
    };
    const agents = {
      deepseek: {
        label: "DeepSeek",
        driver: "openai-api",
        transport: { kind: "api", baseUrl: "https://api.deepseek.com" },
        defaultModel: "deepseek-flash",
        apiKeyEnv: "DEEPSEEK_API_KEY"
      }
    };
    const claude = which("claude");
    if (claude) agents.claude = { label: "Claude", driver: "claude", transport: { kind: "local" }, command: claude };
    const codex = which("codex");
    if (codex) agents.codex = { label: "Codex", driver: "codex", transport: { kind: "local" }, command: codex };
    const agy = which("agy");
    if (agy) agents.gemini = { label: "Gemini", driver: "gemini", transport: { kind: "local" }, command: agy };
    fs.writeFileSync("config.json", JSON.stringify({
      server: { host: "127.0.0.1", port: 8300 },
      dataDir: "./data",
      agents
    }, null, 2));
  '
fi

if [ ! -f "apps/web/dist/index.html" ] || [ ! -f "apps/daemon/dist/index.js" ]; then
  echo "[MyAI] 正在构建前端与后端 (pnpm build)..."
  pnpm build
fi

echo "[MyAI] 正在启动本地服务并打开浏览器（关闭此窗口即退出 MyAI）..."
export MYAI_OPEN_BROWSER=1
exec node --conditions=myai-runtime apps/daemon/dist/index.js
