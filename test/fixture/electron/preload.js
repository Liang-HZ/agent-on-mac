// 渲染进程只看得见这两个函数；挑衅的实际动作（抢前台、弹窗）在主进程做。
const { contextBridge, ipcRenderer } = require("electron");
let started = false;
contextBridge.exposeInMainWorld("MX_PROVOKE", () => {
  if (!started) { started = true; ipcRenderer.send("mx-provoke-start"); }
  ipcRenderer.send("mx-provoke");
});
// 一扇真的原生模态框：页面按 cmd+g 时叫它。放在这里而不是菜单快捷键上的理由见 main.js。
contextBridge.exposeInMainWorld("MX_MODAL", () => ipcRenderer.send("mx-modal"));
contextBridge.exposeInMainWorld("MX_PROVOKE_STOP", () => {
  started = false;
  ipcRenderer.send("mx-provoke-stop");
});
