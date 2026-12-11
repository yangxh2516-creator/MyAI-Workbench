import { Menu, Tray, nativeImage, type BrowserWindow } from "electron";

function drawIcon(size: number, badge: boolean) {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = size / 32;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const sx = (x + 0.5) / scale - 0.5;
    const sy = (y + 0.5) / scale - 0.5;
    const dot = badge && Math.hypot(sx - 25, sy - 7) <= 6;
    if (!dot && Math.hypot(sx - 15.5, sy - 15.5) > 15) continue;
    const stroke = sx >= 7 && sx <= 24 && (sx <= 9 || sx >= 22 || Math.abs(sy - (17 - Math.abs(sx - 15.5))) < 2) && sy >= 9 && sy <= 23;
    const [r, g, b] = dot ? [227, 61, 55] : stroke ? [255, 236, 208] : [68, 48, 39];
    pixels.set([b, g, r, 255], (y * size + x) * 4);
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

export function createAppIcon(size = 64) {
  return drawIcon(size, false);
}

export function installTray(window:BrowserWindow, origin:string, token:string, quit:() => void, quitting:() => boolean, chinese:boolean) {
  const normal = drawIcon(32, false), flagged = drawIcon(32, true);
  const tray = new Tray(normal);
  const pending = new Set<string>();
  function update() {
    tray.setImage(pending.size ? flagged : normal);
    tray.setToolTip(!pending.size ? "MyAI" : chinese ? "MyAI · 有待确认的决策或运行异常" : "MyAI · Decisions or runs need attention");
  }
  const clear = () => { pending.clear(); update(); };
  const show = () => {
    if (window.isMinimized()) window.restore();
    window.show(); window.focus(); clear();
  };
  tray.on("click",show);
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:chinese ? "打开 MyAI" : "Open MyAI",click:show},
    {label:chinese ? "退出" : "Quit",click:quit},
  ]));
  update();
  window.on("focus",clear);
  window.on("close",event => {
    if (!quitting()) { event.preventDefault(); window.hide(); }
  });
  let socket:WebSocket;
  let retry:ReturnType<typeof setTimeout>;
  let closed = false;
  function connect() {
    socket = new WebSocket(origin.replace("http:", "ws:")+"/ws","myai."+token);
    socket.onmessage = ({data}) => {
      if (closed || window.isFocused()) return;
      try {
        const event = JSON.parse(String(data));
        if (event.type === "new_message" || event.type === "message_updated") {
          const msg = event.message;
          const key = "message:"+msg.id;
          if (!msg.chosen_choice_id && JSON.parse(msg.choices_json ?? "[]").length) pending.add(key);
          else if (!pending.delete(key)) return;
        } else if (event.type === "decision_needed" || event.type === "human_mentioned") {
          pending.add("message:"+event.message_id);
        } else if ((event.type === "run_status" && ["failed","usage_limit"].includes(event.status)) ||
                   (event.type === "run_notice" && event.kind === "usage_limit")) {
          pending.add("run:"+event.run_id);
        } else return;
        update();
      } catch { /* Ignore frames from an incompatible daemon. */ }
    };
    socket.onclose = () => { if (!closed) retry = setTimeout(connect,1000); };
  }
  connect();
  return () => {
    closed = true; clearTimeout(retry); socket.onclose = null; socket.close();
    window.off("focus",clear);
    tray.destroy();
  };
}
