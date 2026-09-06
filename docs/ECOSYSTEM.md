# 与 agent-in-chrome 的生态分工

两个项目合起来覆盖一台 Mac 上 agent 需要触达的全部 UI，各自守住对方做不到的那一半：

| | agent-in-chrome | agent-on-mac |
|---|---|---|
| 管什么 | 网页**里面**（DOM、登录态、console、网络） | 原生应用 + 网页**外面**的原生部分 |
| 通道 | Chrome 扩展 → CDP | Accessibility API + 定向事件注入 |
| 身份 | 用户已登录的真 Chrome | 用户桌面上的真应用 |
| 权限 | 扩展权限（Chrome 管） | Accessibility（macOS TCC 管） |

这个分界不是产品取舍，是**两边各自的物理边界**：

- 网页内容不在 macOS AX 树里（cua-driver 实测：AX 路读 Chrome，99.7% 是菜单栏，
  网页内容为零）——桌面工具**啃不动网页**。
- CDP 够不到浏览器外的原生 UI：文件选择器、打印弹窗、系统权限弹窗（摄像头/麦克风/
  定位）、HTTP Basic Auth 框、扩展自己的 popup、Chrome 设置页的原生部分——
  **浏览器工具够不到桌面**。恰好这些东西经常挡在网页任务的路中间。

## 分工判据（一句话版）

- 目标在网页里 → `browser_*`（agent-in-chrome）
- 目标在网页外 → `desktop_*`（agent-on-mac）
- 目标是 **Electron / CEF 应用里的网页** → `desktop_web`（agent-on-mac，见下）
- 网页任务被原生弹窗挡住 → `desktop_*` 拆弹，拆完回 `browser_*` 继续

## Electron 应用：同一条通道，两个入口

Electron / CEF 应用的界面就是一张网页，AX 树只是它的影子。`desktop_web` 用和 agent-in-chrome
相同的 DevTools 协议直接打进渲染进程，动词也照那边的：`read`（带 ref 的元素表）、`click`、
`type`、`key`、`eval`、`screenshot`。两者的分界不是「谁更强」，是**谁拉起的进程**：

| | agent-in-chrome | agent-on-mac `desktop_web` |
|---|---|---|
| 目标 | 用户自己的 Chrome，任何标签页 | agent 用 `desktop_app{open}` 拉起的 Electron / CEF 应用 |
| 接入 | 扩展 `chrome.debugger`，进程早就在跑 | 启动时带 `--remote-debugging-port`，直连 WebSocket |
| 登录态 | 用户的 | 应用自己的（Notion 桌面端的登录态在它的 profile 里） |
| 用户开着的实例 | 能接（扩展在里面） | **接不上**，`cdp_unavailable`；改走 AX 那几档，不退出它 |
| 输入 | 后台标签页收不到，先切前 | 窗口不是 key window 也收得到（实测 insertText / 鼠标事件） |
| Cmd/Ctrl 组合键 | 发 | 不发（实测挂死端点），指回 `eval` / `desktop_input` |

判据：网页在浏览器里 → `browser_*`；网页在桌面应用的壳里、且这个应用是 agent 拉起的 →
`desktop_web`；是用户开着的 → `desktop_query` / `desktop_do`。

## 联动机制（已实现）

**① 正向移交：desktop_query 认得浏览器。**
对浏览器窗口（bundle id 白名单）读树时，AXWebArea 子树被跳过，返回体带 `handoff`
字段：告知网页内容请走 agent-in-chrome，同时说明"页面外面的原生部分就在这棵树里，
这边能点"。agent 拿到这个字段就知道两边怎么接。

**② 反向补位：浏览器任务的原生障碍物。**
典型剧本（文件上传弹窗）：

```
browser_click 上传按钮            ← agent-in-chrome，页面里
  → 系统文件选择器弹出（CDP 从此失明）
desktop_query app:"Google Chrome" ← agent-on-mac；sheet 在 AX 树里
desktop_input 文件路径 / desktop_input keys:["cmd+shift+g"] …
desktop_do    「打开」按钮 ref
  → 弹窗消失
browser_wait_for 上传完成          ← 回 agent-in-chrome
```

同样的剧本适用于：打印弹窗、下载另存为、摄像头/麦克风授权、HTTP Auth、
扩展 popup（AX 树里是独立 window，`desktop_app { op: "windows" }` 能列出）。

**③ 约定层面的一致性，降低模型的使用成本：**

- 同一套 `ref_N` 元素引用惯例、同一套 `find`/`wait_for`/`batch` 动词
- 同样的错误语义（`stale_ref:` / `xxx_not_granted:` 前缀 + 下一步建议）
- 同样的零依赖、可通读的工程形态
- 两边的工具描述互相指路（desktop_* 描述里写明网页归 browser_*，
  server instructions 里写明分工判据），模型不需要外部文档就能路由

## 各自的独门能力（合并后才完整）

**agent-in-chrome 独有**：登录态、DOM 级 ref、console/network 观测、
按会话隔离的标签组、页内求值。

**agent-on-mac 独有**：Electron / CEF 应用的渲染进程（`desktop_web`，agent 拉起的实例）、任意原生应用（`open` 拉起 → `wait_for` → `find` →
`click`/`type` → `read` 验证）、菜单树（`menu`，252 项的 Finder 菜单 15KB 结构化
路径表）、**后台操作不抢焦点**（事件只进目标应用的队列，用户继续用自己的前台应用；
实测在后台 TextEdit 完成打字+保存全程，用户焦点未动）、跨应用流程（从网页取数 →
填进原生应用）。

## 落在 agent-in-chrome 那一侧的两条（本仓库改不了）

这两条都要改**另一个仓库**（`agent-in-chrome`）的代码，不属于 agent-on-mac 的交付面；
记在这里是为了让接手的人知道对面缺什么，不是本仓库的未完成事项。

- agent-in-chrome 遇到 CDP 够不到的原生弹窗时（`browser_upload_file` 失败路径、
  `browser_click` 后页面无响应且 Chrome 有 sheet），错误信息里提示
  「若装有 agent-on-mac，可用 desktop_query 处理原生弹窗」——镜像我们的 handoff 字段。
- 共用一份浏览器 bundle id 白名单。**本仓库这一份是唯一的一份**（实测 2026-09-06：在
  `agent-in-chrome` 检出里 `grep -rn "com.google.Chrome"` 去掉 `node_modules` 与 `.git`
  之后**零命中**——那边根本没有 bundle id 表，它按 CDP 端点认浏览器）。所以「各维护一份」
  这个前提当时就不成立，本仓库的 `BROWSER_BUNDLES`（12 个 bundle id，`helper/main.swift`）
  不需要为对齐做任何事。
