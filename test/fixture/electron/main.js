// aom-mx-electron — Electron 实现的矩阵 fixture。界面是 ../mxpage.html（和「浏览器里的
// 网页」那个栈共用同一份），主进程这里只负责三件事：不抢前台地起窗、一条真菜单栏、
// 以及自激活挑衅（app.focus({steal:true}) + 定期弹新窗口）。
const { app, BrowserWindow, Menu, ipcMain, dialog } = require("electron");
const path = require("path");

app.setName("aom-mx-electron");
let win = null;
let provokeTimer = null;
let popupTimer = null;
let popups = [];
let seq = 0;

function stopProvoke() {
  if (provokeTimer) clearInterval(provokeTimer);
  if (popupTimer) clearInterval(popupTimer);
  provokeTimer = popupTimer = null;
  popups.forEach((w) => { try { w.close(); } catch {} });
  popups = [];
}

ipcMain.on("mx-provoke", () => {
  // 应用自己往前台冲：Electron 的等价物是 app.focus({steal:true}) 加 moveTop。
  try { app.focus({ steal: true }); } catch {}
  try { win && win.moveTop(); } catch {}
});
ipcMain.on("mx-modal", () => openModal());
ipcMain.on("mx-provoke-stop", stopProvoke);
ipcMain.on("mx-provoke-start", () => {
  stopProvoke();
  popupTimer = setInterval(() => {
    seq += 1;
    const w = new BrowserWindow({ width: 240, height: 120, show: false, title: `MX Popup Window ${seq}` });
    w.loadURL("data:text/html,<title>MX Popup Window " + seq + "</title>MX popup");
    w.show();
    popups.push(w);
    setTimeout(() => { try { w.close(); } catch {}; popups = popups.filter((x) => x !== w); }, 2000);
  }, 3000);
});

/// 一扇真的 NSAlert：它把主进程的主线程占住，DevTools 端点（同一条线程）随之不答。
function openModal() {
  setStatus("modal:opening");
  const picked = dialog.showMessageBoxSync({
    type: "warning",
    message: "MX MODAL PANEL",
    detail: "this panel holds the main thread; the DevTools endpoint is wedged behind it",
    buttons: ["MX OK", "MX Cancel"],
    defaultId: 0,
    cancelId: 1,
  });
  setStatus("modal:closed:" + picked);
}

function setStatus(s) {
  if (win) win.webContents.executeJavaScript(`document.getElementById('mx-status').textContent='status: ${s}'`);
}

app.whenReady().then(() => {
  // dock 隐藏 = accessory：这个 fixture 不该出现在 Cmd-Tab 里，也不该在启动时抢前台。
  if (app.dock) app.dock.hide();
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { label: "aom-mx-electron", submenu: [{ role: "quit" }] },
      {
        label: "MXActions",
        submenu: [
          { label: "MX Do Thing", accelerator: "CmdOrCtrl+D", click: () => setStatus("menu:do-thing") },
          { label: "MX Save", accelerator: "CmdOrCtrl+S", click: () => setStatus("menu:save") },
          // 一个**故意**后面放模态框的档：这正是 Obsidian 1.13.7 上量到的形状——
          // 一个 NSAlert 立起来，-[NSApplication _doModalLoop:] 占住主线程，主线程上的
          // DevTools 端点连 /json 一起不答。showMessageBoxSync 就是 NSAlert + runModal。
          // **没有快捷键**：实测（Electron 40.10.6）经 CDP 投出的组合键到得了渲染进程，
          // 到不了原生菜单的快捷键匹配——同一份 fixture 里 MX Do Thing 绑 CmdOrCtrl+E 时，
          // 一发 meta+e 之后菜单项一次都没执行（click 里写文件的探针没落地，status 停在
          // ready），而页面自己 keydown 处理的 cmd+d / cmd+s 每次都执行。所以这一档由
          // 页面按 cmd+g 经 IPC 触发（mxpage.html + preload.js 的 MX_MODAL），
          // 走的是「组合键 → 渲染进程 → 应用弹原生模态」这条同样真实、且可复现的路。
          { label: "MX Modal", click: () => openModal() },
        ],
      },
    ])
  );
  win = new BrowserWindow({
    width: 700, height: 900, x: 1340, y: 60,
    title: "MX Electron",
    show: false,
    webPreferences: { preload: path.join(__dirname, "preload.js"), nodeIntegration: false, contextIsolation: true },
  });
  // 打包成 .app 时页面被拷进 app/ 目录；直接从源码目录跑时它在上一级。
  const fs = require("fs");
  const here = path.join(__dirname, "mxpage.html");
  win.loadFile(fs.existsSync(here) ? here : path.join(__dirname, "..", "mxpage.html"));
  // showInactive：显示但不成为 key window。Electron 启动仍会自激活一次（实测记在
  // docs/NO-FOREGROUND-ROUTES.md 实验三），那一次由 helper 的前台守卫还回。
  win.once("ready-to-show", () => win.showInactive());
});
app.on("window-all-closed", () => app.quit());
