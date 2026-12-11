@echo off
setlocal
chcp 65001 >nul 2>nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [MyAI] Node.js 22.13 or newer is required.
  echo Install via: winget install OpenJS.NodeJS.LTS   or visit https://nodejs.org/
  pause
  exit /b 1
)
node -e "const [maj,min]=process.versions.node.split('.').map(Number);if(!(maj>22||(maj===22&&min>=13)))process.exit(1);const {DatabaseSync}=require('node:sqlite');process.exit(typeof DatabaseSync?.prototype?.function==='function'?0:1)" >nul 2>nul
if errorlevel 1 (
  echo [MyAI] Node.js 22.13 or newer with node:sqlite DatabaseSync.function is required.
  echo Upgrade via: winget install OpenJS.NodeJS.LTS   or visit https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules" (
  where pnpm >nul 2>nul
  if errorlevel 1 (
    echo [MyAI] 未检测到 pnpm，请运行 corepack enable 或 npm install -g pnpm 后重试。
    pause
    exit /b 1
  )
  echo [MyAI] 首次运行，正在安装依赖...
  call pnpm install
  if errorlevel 1 ( pause & exit /b 1 )
)

if not exist "config.json" (
  echo [MyAI agent] config.json not found, copying from config.example.json...
  copy /Y "config.example.json" "config.json" >nul
)

if not exist "apps\web\dist\index.html" (
  echo [MyAI agent] Building workspace...
  call pnpm build
  if errorlevel 1 ( pause & exit /b 1 )
) else if not exist "apps\daemon\dist\index.js" (
  echo [MyAI agent] Building daemon...
  call pnpm build
  if errorlevel 1 ( pause & exit /b 1 )
)

set "MYAI_OPEN_BROWSER=1"
node --experimental-sqlite --conditions=myai-runtime apps\daemon\dist\index.js
endlocal
