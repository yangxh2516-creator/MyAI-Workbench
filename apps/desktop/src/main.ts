import { installIsland } from "./island.ts";
import { createAppIcon, installTray } from "./tray.ts";
import { app, BrowserWindow, clipboard, dialog, Menu, shell, type MenuItemConstructorOptions } from "electron";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildInitialPackagedConfig } from "./config-init.ts";
import { launchDaemon } from "./daemon.ts";
import { navigation } from "./navigation.ts";

let daemon: ReturnType<typeof launchDaemon> | undefined;
let window: BrowserWindow | null = null;
let wakePending = false;
function wake() {
  if (!window) { wakePending = true; return; }
  wakePending = false;
  if (window.isMinimized()) window.restore();
  window.show();
  if (typeof window.moveTop === "function") window.moveTop();
  window.focus();
}
let quitting = false;
let stopped = false;
let quitConfirmed = false;
let confirmingQuit = false;
let daemonEndpoint: { origin: string; token: string } | null = null;
let disposeTray: (() => void) | undefined;

async function queryActiveRuns(): Promise<{ active_count: number; write_count: number }> {
  if (!daemonEndpoint) return { active_count: 0, write_count: 0 };
  try {
    const res = await fetch(`${daemonEndpoint.origin}/api/system/active-runs`, {
      headers: { "X-MyAI-Token": daemonEndpoint.token },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return { active_count: 0, write_count: 0 };
    const body = (await res.json()) as { active_count?: unknown; write_count?: unknown };
    return {
      active_count: typeof body.active_count === "number" ? body.active_count : 0,
      write_count: typeof body.write_count === "number" ? body.write_count : 0,
    };
  } catch {
    return { active_count: 0, write_count: 0 };
  }
}

function performQuit() {
  if (quitting) return;
  quitting = true;
  void (async () => {
    try { disposeTray?.(); }
    finally { await daemon?.stop(); }
  })().catch(error => dialog.showErrorBox("MyAI", String(error))).finally(() => { stopped = true; app.quit(); });
}

async function configuration(root: string, packaged: boolean) {
  if (process.env.MYAI_CONFIG) return resolve(root, process.env.MYAI_CONFIG);
  if (!packaged) return join(root, "config.json");
  const profile = app.getPath("userData");
  const path = join(profile, "config.json");
  await mkdir(profile, {recursive:true});
  const initial = await buildInitialPackagedConfig(profile);
  try { await writeFile(path, JSON.stringify(initial, null, 2), {flag:"wx"}); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  return path;
}

async function start() {
  const appPath = app.getAppPath();
  const packaged = app.isPackaged || existsSync(join(appPath, "apps", "daemon", "dist", "index.js"));
  const root = packaged ? appPath : resolve(appPath, "../..");
  const config = await configuration(root, packaged);
  if (quitting) return;
  daemon = launchDaemon(process.execPath, root, config, () => {
    if (quitting) return;
    quitting = true;
    void (async () => {
      try { disposeTray?.(); }
      finally { await daemon?.stop(); }
    })()
      .catch(() => {})
      .finally(() => {
        stopped = true;
        if (typeof app.relaunch === "function") app.relaunch();
        if (typeof app.exit === "function") app.exit(0);
        else app.quit();
      });
  });
  const {origin,token} = await daemon.ready;
  daemonEndpoint = { origin, token };
  if (quitting) return;
  void daemon.exited.then(() => {
    if (!quitting) { quitConfirmed = true; dialog.showErrorBox("MyAI", "The local daemon stopped unexpectedly."); app.quit(); }
  });
  window = new BrowserWindow({width:1280, height:860, autoHideMenuBar:true, icon: createAppIcon(), webPreferences:{
    sandbox:true, contextIsolation:true, nodeIntegration:false, webviewTag:false,
    preload:join(appPath,"dist","main-preload.cjs"),
  }});
  window.on("closed", () => { window = null; });
  const openExternal = (url:string) => { void shell.openExternal(url).catch(console.error); };
  const contents = window.webContents;
  contents.session.webRequest.onBeforeSendHeaders((details,callback) => {
    const target = new URL(details.url);
    for (const key of Object.keys(details.requestHeaders)) if (key.toLowerCase() === "x-myai-token") delete details.requestHeaders[key];
    if (target.origin === origin || target.origin === origin.replace("http:","ws:")) details.requestHeaders["X-MyAI-Token"] = token;
    callback({requestHeaders:details.requestHeaders});
  });
  contents.session.webRequest.onCompleted?.((details) => {
    try {
      const target = new URL(details.url);
      if (details.method === "POST" && details.statusCode === 204 && target.origin === origin && target.pathname === "/api/system/focus") {
        wake();
      }
    } catch { /* ignore */ }
  });
  contents.setWindowOpenHandler(({url}) => {
    if (navigation(url,origin) === "external") openExternal(url);
    return {action:"deny"};
  });
  contents.on("will-frame-navigate", event => {
    const target = navigation(event.url, origin);
    if (target !== "local") {
      event.preventDefault();
      if (event.isMainFrame && target === "external") openExternal(event.url);
    }
  });
  contents.on("will-redirect", event => {
    if (navigation(event.url,origin) !== "local") event.preventDefault();
  });
  const isZh = app.getLocale().startsWith("zh");
  contents.on("context-menu", (_event, params) => {
    const items: MenuItemConstructorOptions[] = [];
    if (params.isEditable) {
      items.push(
        { role: "undo", label: isZh ? "撤销" : "Undo", enabled: params.editFlags.canUndo },
        { role: "redo", label: isZh ? "重做" : "Redo", enabled: params.editFlags.canRedo },
        { type: "separator" },
        { role: "cut", label: isZh ? "剪切" : "Cut", enabled: params.editFlags.canCut },
        { role: "copy", label: isZh ? "复制" : "Copy", enabled: params.editFlags.canCopy },
        { role: "paste", label: isZh ? "粘贴" : "Paste", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll", label: isZh ? "全选" : "Select All", enabled: params.editFlags.canSelectAll },
      );
    } else {
      if (params.selectionText.trim().length > 0) {
        items.push(
          { role: "copy", label: isZh ? "复制" : "Copy" },
          { role: "selectAll", label: isZh ? "全选" : "Select All" },
        );
      }
      if (params.mediaType === "image") {
        if (items.length > 0) items.push({ type: "separator" });
        items.push({
          label: isZh ? "复制图片" : "Copy Image",
          click: () => contents.copyImageAt(params.x, params.y),
        });
        if (params.srcURL) {
          items.push({
            label: isZh ? "图片另存为…" : "Save Image As...",
            click: () => {
              const match = /^data:image\/([a-z0-9+.-]+);base64,(.+)$/i.exec(params.srcURL);
              if (match && window && !window.isDestroyed()) {
                const ext = match[1].toLowerCase().replace("jpeg", "jpg");
                const bytes = Buffer.from(match[2], "base64");
                void dialog
                  .showSaveDialog(window, {
                    defaultPath: `image.${ext}`,
                    filters: [{ name: "Images", extensions: [ext, "png", "jpg", "webp", "gif"] }],
                  })
                  .then((res) => {
                    if (!res.canceled && res.filePath) {
                      return writeFile(res.filePath, bytes);
                    }
                    return undefined;
                  })
                  .catch(() => {});
              } else {
                contents.downloadURL(params.srcURL);
              }
            },
          });
        }
      }
      if (params.linkURL) {
        if (items.length > 0) items.push({ type: "separator" });
        items.push({
          label: isZh ? "复制链接地址" : "Copy Link Address",
          click: () => clipboard.writeText(params.linkURL),
        });
      }
    }
    if (items.length > 0 && window && !window.isDestroyed()) {
      Menu.buildFromTemplate(items).popup({ window });
    }
  });
  const tray=installTray(window,origin,token,() => app.quit(),() => quitting,isZh);
  const island=installIsland(window,origin,root,join(appPath,"dist"),wake);
  disposeTray=()=>{island();tray();};
  await window.loadURL(origin);
  if (wakePending && !quitting) wake();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  if (process.platform === "win32" && typeof app.setAppUserModelId === "function") {
    app.setAppUserModelId("com.myai.desktop");
  }
  app.on("second-instance",wake);
  app.on("activate", wake);
  app.on("before-quit", event => {
    if (stopped) return;
    event.preventDefault();
    if (quitting || confirmingQuit) return;
    if (quitConfirmed || !daemonEndpoint || typeof dialog.showMessageBox !== "function") {
      performQuit();
      return;
    }
    confirmingQuit = true;
    void (async () => {
      const { active_count, write_count } = await queryActiveRuns();
      if (active_count > 0) {
        const isZh = typeof app.getLocale === "function" ? app.getLocale().startsWith("zh") : true;
        const message = isZh
          ? write_count > 0
            ? `当前有 ${active_count} 个 AI 任务正在进行（含 ${write_count} 个可写任务）`
            : `当前有 ${active_count} 个 AI 任务正在进行`
          : write_count > 0
            ? `${active_count} AI task(s) are currently running (${write_count} with write access)`
            : `${active_count} AI task(s) are currently running`;
        const detail = isZh
          ? "立即退出将中断正在执行的任务，未完成的文件改动可能停留在中间状态。确定要退出 MyAI 吗？"
          : "Quitting now will interrupt active tasks and may leave file edits incomplete. Quit MyAI anyway?";
        const options = {
          type: "warning" as const,
          title: "MyAI",
          message,
          detail,
          buttons: isZh ? ["取消（继续运行）", "仍要退出"] : ["Cancel", "Quit Anyway"],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        };
        const result = window && !window.isDestroyed()
          ? await dialog.showMessageBox(window, options)
          : await dialog.showMessageBox(options);
        if (result.response !== 1) {
          confirmingQuit = false;
          return;
        }
      }
      quitConfirmed = true;
      confirmingQuit = false;
      performQuit();
    })().catch(() => {
      quitConfirmed = true;
      confirmingQuit = false;
      performQuit();
    });
  });
  app.on("window-all-closed", () => app.quit());
  process.on("SIGINT", () => { quitConfirmed = true; app.quit(); });
  process.on("SIGTERM", () => { quitConfirmed = true; app.quit(); });
  void app.whenReady().then(start).catch(error => {
    if (!quitting) { dialog.showErrorBox("MyAI", String(error)); app.quit(); }
  });
}
