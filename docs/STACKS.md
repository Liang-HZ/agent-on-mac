# 按技术栈实测：每种栈现有通道覆盖到什么程度（2026-09-03，本机 macOS 14.5）

回答一个问题：为什么 Electron 要单独开一条 CDP 通道，其他栈不用——或者说，其他栈
**现有**的通道（AX / 事件记录 / Apple Events / App Intents / REST）到底够不够用，
以及 agent 拿到一个陌生窗口时怎么知道它是哪种栈、该先走哪条通道。规矩同 FIELD-TEST：
没有实测就不写因果句。

## agent 怎么知道它是什么栈

`desktop_app {op:"list"}` 和 `desktop_overview` 的每条应用记录多了 `stack` 和 `channels`，
`desktop_app {op:"stack", app}` 给完整判定：证据、每条通道的状态、按代价排序的推荐路线。
判定只看 bundle 结构、Info.plist 和主二进制的链接表（`helper/stack.swift`），
**不含任何应用名**——发行到别人机器上答案不变。判据：

| 栈 | 判据 |
|---|---|
| electron | `Contents/Frameworks/Electron Framework.framework` |
| flutter | 主二进制链接 `FlutterMacOS.framework`（优先于 Qt：企业微信同时带 Qt/CEF/Flutter，界面元素在 Flutter 语义树里） |
| jvm | `Contents/jbr`、Info.plist 的 `JVM*`/`Java*` 键、或 `Contents/Eclipse` |
| cef | 主二进制链接 `Chromium Embedded Framework.framework` |
| qt | 主二进制链接 `QtCore/QtGui/QtWidgets`（改名的 `Qt*Kso` 也算）或 Frameworks 里有 `Qt*.framework` |
| catalyst | 主二进制从 `/System/iOSSupport` 链接 UIKit，或 `UIDeviceFamily` 含 6，或 `LSRequiresIPhoneOS` |
| tauri | 主二进制链接 WebKit **且**二进制里有 Rust crate 路径 `tauri-runtime-wry` / `tauri://` |
| native | 其余（AppKit / SwiftUI）；链接了 WebKit 的报 `embeds:["webkit"]`，不当作壳 |

为什么「链接 WebKit」不等于「WebKit 壳」：本机 76 个应用里 23 个非 Electron 应用链接 WebKit
（Word、Excel、微信、Telegram、Fork、TablePlus……），它们是原生应用里嵌一块网页视图；
能从二进制里认出是整壳的只有 Tauri（3 个：Clash Verge、CC Switch、SmoothCSV）。
「整个窗口是不是一块网页」只能在 AX 树里看出来（下表 Typora vs Clash Verge）。

通道判据：`sdef`（`Resources/*.sdef` 或 Info.plist `OSAScriptingDefinition`/`NSAppleScriptEnabled`）、
`app_intents`（`Resources/Metadata.appintents`，且 `/usr/bin/shortcuts` 存在）、
`url_scheme`（`CFBundleURLTypes`）、`jetbrains_rest`（`Contents/jbr` 或 `com.jetbrains.` 前缀，
`op:"stack"` 时只读探测 `127.0.0.1:63342–63352/api/about`，每口 300ms）、
`cdp`（electron / cef，只报「支持」——调试端口是启动参数，只对本会话拉起的进程有效）。

## 实测表

方法：自起一个 helper（`AGENT_ON_MAC_TEST_CONSENT=session`），对每个样本 `read_window`
（`max_nodes:2000`，`timeout_ms:30000`）读两次、`query` 一次，全部只读，不点不打字不 activate。
「可操作」= 树里带非空 `actions` 的节点。没在跑的应用用 helper 的 `open {activate:false}`
后台拉起（带前台守卫），`front.swift` 100ms 采样器旁观 12 秒，测完 `pkill -TERM`。
已在跑的（企业微信、WebStorm、Notion、ZCode、Claude、Finder、PixPin、Clash Verge）只读。

| 栈 | 样本 | AX 首读 ms（第二次） | 节点数 | 可操作占比 | hitTestFound / 不透明区 | 对象通道 | 启动是否自激活 | 推荐路线 |
|---|---|---|---|---|---|---|---|---|
| native | TextEdit（拉起） | 165（76） | 47 | 40/47 = 85% | 0 / 0 | sdef | **否**（116 样本零翻转） | AX |
| native | Finder（在跑，Downloads 窗） | 1068（1003） | 301 | 128/301 = 43% | 0 / 0 | sdef、url | — | sdef 谈对象，AX 操作界面 |
| native + webkit | Typora（拉起） | 80（25） | 14（含 1 个 AXWebArea） | 10/14 | 0 / 0 | sdef | 未观察到（采样期被别的 worktree 的测试 fixture 占着前台，Typora 没出现在样本里；helper 未报 tookForeground） | AX；正文在 AXWebArea 里 |
| qt | Free Download Manager（拉起，950×610） | 142（66） | 24 | 22/24 | 0 / 0 | url | **否**（116 样本零翻转） | AX 只到控件；列表内容要靠事件记录 + 坐标 |
| qt | PixPin（在跑，104×104 浮窗） | 45（9） | 1（窗口本身，无子节点） | — | 0 / 0 | url | — | 事件记录 + 坐标 |
| flutter | 企业微信（在跑，1512×945） | **8204（13846）**；复测 9756（10181） | 787 | 132/787 = 17% | 0 / 0 | url | 未测（已在跑） | AX 能读能寻址，但每次读 8–14 秒；`query` 200 节点 2.4–3.6 秒 |
| jvm | WebStorm（在跑，1512×945） | **30000 超时**（读到 1437）；复测 24156 撞 2000 上限 | ≥2000（`query` 访问 5021） | 1474/2000 = 74% | 0 / 1 | url、**REST 在线**（63342，`WebStorm 2026.1`） | 未测（已在跑） | REST 开文件；AX 必须按 `path` 分段读 |
| catalyst | Weather（拉起，985×640） | `query` 449 ms 正常（50 节点 + 27 省略）；**`read_window` 三次都把 helper 打成 SIGTRAP** | — | — | — | url | **是**：守卫 5ms / 6ms 还回；shell `open -g` 1.04s 上前台 | 待修（见下） |
| electron | Obsidian（拉起，等 15s 再读） | 65（19） | 9 | 4/9 | 1 / **1** | cdp（拉起时）、url | **是**：守卫 1ms 还回 | CDP |
| electron | ZCode / Claude（在跑） | 42（14）/ 30（20） | 8 / 9 | 1 | 0 / **2** | url | — | 已在跑接不上 CDP；AX 只剩壳 |
| electron | Notion（在跑，CG 6 窗） | — | AX **不认任何窗口** | — | — | url | — | 同上 |
| tauri | Clash Verge（在跑，1512×945） | 1046（1021） | 3（窗口、AXGroup、标题） | 1/3 | 0 / 0 | url | — | 网页内容不发布；事件记录 + 坐标 |
| cef | **SKIP**：本机没有以 CEF 为主栈的应用（VideoFusion 是 Qt 主栈嵌 CEF，企业微信是 Flutter 主栈嵌 CEF），没有样本 | | | | | | | |

### 读表的几点

- **Electron 在这台机器上 AX 只给壳**：三个在跑的和一个刚拉起等了 15 秒的，树都是 8–9 个 AXGroup
  加 1–2 块「不透明区」（网页区域），`AXManualAccessibility` 被接受也一样；Notion 干脆
  一个窗口都不认。CDP 单独做通道的理由就是这一行：其他栈的 AX 树里**有东西**，Electron
  的没有。
- **Flutter 和 JVM 的问题不是覆盖是速度**：企业微信 787 节点全部可寻址、有 76 个按钮 33 个
  文本域，但一次读 8–14 秒；WebStorm 树大到 30 秒读不完。两者都用 `query` 按角色过滤或
  `read_window` 带 `path` 分段读，而不是需要新通道。JetBrains 另有 REST（本机在线）。
- **Qt 只发布控件**：FDM 一个 950×610 的主窗口 24 个节点、12 个静态文本；PixPin 的浮窗
  1 个节点没有子节点。列表/自绘区域要靠事件记录的坐标点击（`desktop_pointer`，不抢前台）。
- **Tauri 和 Electron 一样是壳**，而且没有 CDP 可用（WKWebView 没有远程调试端口给外部进程）；
  本机 3 个 Tauri 应用只能走事件记录 + 坐标 + 截图。
- **Catalyst 曾打崩 helper（已修，2026-09-03）**：`read_window` 对 Weather 三次（`-O` 两次、
  `-Onone` 一次）都 SIGTRAP，`query` 和 `windows` 正常。根因是 Weather 窗口树里有 10 个
  AXGroup（路径 `0.0.2.0.0.0.0.5` … `.14`，都带 Cancel/ScrollByPage/ShowMenu 动作）的
  `AXPosition` 答 `(+inf, -inf)`、`AXSize` 答 0×0；`rwDescribe` 里 `Int(f.minX)` 对非有限
  Double 是 Swift 运行时陷阱。证据：`~/Library/Logs/DiagnosticReports/axd-dbg-2026-09-03-135407.ips`
  顶帧 `Swift runtime failure: Double value cannot be converted to Int because it is either
  infinite or NaN` → `rwDescribe` → `rwWalk`×9 → `cmdReadWindow`；再用独立探针
  （只走 AXFocusedWindow + AXChildren，89 个节点）数出正是这 10 个节点非有限。`query` 没崩只是
  因为它的紧凑输出没走到这些节点，同一句 `Int(...)` 在 `describe`、`windows`、命中测试网格和
  窗口头里各有一份。修法：AX 几何只有 `axPoint` / `axSize` 两个读口，在那里拒掉非有限或
  |v| ≥ 10^7 的分量（`axCoordUsable`），所有下游一律看到「没有 frame」——`read_window` 把这
  些节点照常发出，只是没有 `frame` 且 `offscreen:true`。验证（同一台机器，helper `open`
  拉起、`activate:false`）：Weather `read_window` 返回 90 节点、其中 10 个无 frame、进程退出码 0；
  TextEdit 47 节点、Finder 14 节点均全部带 frame，`query` Weather 54 个元素，无回归。
  Weather 的动作名长成 `Name:Delete\nTarget:0x0\nSelector:(null)` 这一条仍在。
- **启动自激活按栈分**：原生（TextEdit）和 Qt（FDM）后台拉起零翻转；Catalyst（Weather）和
  Electron（Obsidian）必自激活，守卫 1–6ms 还回。有一次 Weather 拉起时用户 0.09s 前刚有
  硬件输入，守卫按「不和用户抢」的规则让路，Weather 留在前台——这是守卫的边界二，不是漏。

## App Intents 与 JetBrains REST 的最小接法

App Intents 从外部只有一条门：`/usr/bin/shortcuts` 跑一条**用户自己建好的**快捷指令；
单个 intent 不能从外部按名字调。所以做的是：

- `desktop_script {op:"shortcuts", app}`：应用申报了 `Metadata.appintents` 且 CLI 存在才报
  `available:true`，并只读列出 `shortcuts list`（本机 15 条，都是用户的，列表不说哪条碰这个应用）。
  本机申报了 intents 的 8 个：Numbers、Pages、Keynote、Word、Excel、PowerPoint、Ghostty、QQMusic。
- `desktop_script {op:"shortcut_run", app, name}`：过与 `quit` 同一道确认闸（`MUTATING_COMMANDS`
  + `destructiveIntent` 每次返回「运行快捷指令 / <名字>」），用户每次按名字答；不接受
  `--input-path` 一类参数——一条能读任意文件的快捷指令加任意路径就是绕开 shell 审批的路。
  用 `AGENT_ON_MAC_TEST_CONFIRM=deny` 验证：对 Numbers 跑「查询词典」返回 `destructive_declined`，
  没有执行。
- JetBrains REST：`op:"stack"` 只读探测 `/api/about`，报端口和 about 正文；不代理任何写接口。
