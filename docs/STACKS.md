# 按技术栈实测：每种栈现有通道覆盖到什么程度（2026-09-06 复测，本机 macOS 14.5）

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
| flutter | 企业微信（在跑，全屏 1920×1080） | **101 / 105 / 120**（2026-09-06 复测；2026-09-03 那次同一应用是 8204 / 13846） | 181（当时 787） | 41/181 = 23% | 0 / 0 | url | 未测（用户自己开着） | AX 读写点全通，见下面的完整交互矩阵 |
| jvm | WebStorm（在跑，全屏 1920×1080） | **470（526）**（2026-09-06 复测，进程当时 240% CPU；2026-09-03 那次是 30000 超时） | 291（当时 ≥2000，`query` 访问 5021） | 176/291 = 60% | 0 / 1 | url、**REST 在线**（63342，`WebStorm 2026.1`，只有 `/api/about`，见下） | 未测（用户自己开着） | AX 直接读得完；读不完时按 `resume` 给的 path 分页 |
| catalyst | Weather（拉起，985×640） | `query` 449 ms 正常（50 节点 + 27 省略）；`read_window` 曾三次把 helper 打成 SIGTRAP，**已修（2026-09-03）**，复测 90 节点、退出码 0 | 90 | — | — | url | **是**：守卫 5ms / 6ms 还回；shell `open -g` 1.04s 上前台 | 已修（见下） |
| electron | Obsidian（拉起，等 15s 再读） | 65（19） | 9 | 4/9 | 1 / **1** | cdp（拉起时）、url | **是**：守卫 1ms 还回 | CDP |
| electron | ZCode / Claude（在跑） | 42（14）/ 30（20） | 8 / 9 | 1 | 0 / **2** | url | — | 已在跑接不上 CDP；AX 只剩壳 |
| electron | Notion（在跑，CG 6 窗） | — | AX **不认任何窗口** | — | — | url | — | 同上 |
| tauri | Clash Verge（在跑，1512×945，**从未被激活过**） | 1046（1021） | 3（窗口、AXGroup、标题） | 1/3 | 0 / 0 | url | — | 网页内容不发布；事件记录 + 坐标 |
| tauri | 矩阵 fixture（**激活过一次之后**） | 66ms | **164** | selector 25ms 一次命中 | 0 / 0 | url | — | 读/点/打字/切页/右键/模态/快捷键都走 AX；checkbox / radio / popup / slider / drag / menubar 不成，降到坐标 |
| catalyst | Stocks / Clock / Podcasts（拉起） | 168 / 131 / 171（第二次同量级） | 17 / 26 / 13 | 15/17、22/26、12/13 | — | url | — | AX；`query` 26–56 ms |
| cef（内嵌） | 企业微信的全局搜索面板（960×640，`Chromium Embedded Framework.framework`，页面由 `企业微信 Helper (Renderer)` 子进程渲染） | **43** | **6** | 4/6（窗口本身 + 三颗红黄绿，**全是窗口外壳**） | — | 无（外部拿不到调试端口） | 开面板这一步要前台；读 / 查 / 截图 / 打字 / 点按都不要 | 截图 + 事件记录坐标。AX **一条页面内容都不发布** |
| cef（主栈） | **本机没有**：把 `/Applications`、`/System/Applications`、`~/Applications` 下 178 个 bundle 全过一遍产品自己的离线判据（`desktop_app {op:"stack", path}`），主栈是 cef 的**零个**——VideoFusion 是 `qt+cef/webkit`，企业微信是 `flutter+qt/cef/webkit`。完整普查见下 | | | | | | | |

### 读表的几点

- **Electron 在这台机器上 AX 只给壳**：三个在跑的和一个刚拉起等了 15 秒的，树都是 8–9 个 AXGroup
  加 1–2 块「不透明区」（网页区域），`AXManualAccessibility` 被接受也一样；Notion 干脆
  一个窗口都不认。CDP 单独做通道的理由就是这一行：其他栈的 AX 树里**有东西**，Electron
  的没有。
- **「Flutter 和 JVM 慢」这条结论复测不成立**（2026-09-06）。同一台机器、同两个应用、
  同一条命令：企业微信 **181 个节点 101–120 ms**（三次），WebStorm **291 个节点 470–526 ms**
  （而且 WebStorm 当时正占着 240% CPU）。2026-09-03 那两个数（8204 ms / 30000 ms 超时）
  不是栈的性质，是**那一刻那扇窗口里有多少东西**——树的大小随应用显示什么变化，
  两次之间企业微信换了版本和视图，WebStorm 换了打开的文件。
  **每节点的代价在五种栈里是同一个量级**：flutter 0.6 ms、jvm 1.6 ms、catalyst 1.9–6.0 ms、
  native 1.6–3.5 ms、tauri 0.4 ms。差别在**节点数**，不在每节点。
  所以「按栈选择走查策略」这件事**没有做，理由是量出来不需要**：一套按预算（节点数 /
  时限 / 深度）走的策略对五种栈都成立，而按栈分档要靠一个在栈之间并不存在的差异。
  真正缺的那一半是**停下来之后怎么接着读**，已经补上：`read_window` 走到一半时返回
  `resume`——每条是一棵没被打开的子树的 `path` 和它是被什么拦下的（time / max_nodes /
  max_depth），原样传回 `desktop_read_window {path}` 就接着读。断言在 `test/axgeom.mjs`。
- **Flutter 的限制是覆盖，不是速度**：企业微信的 AX 树里有左侧栏、会话列表的每一行、
  搜索框、按钮——但**会话正文那一块基本不发布**。实测在会话打开前后读同一扇窗口，
  节点数 171 → 181，多出来的是几个按钮；正文的图文只有零星几段 AXStaticText。
  要正文就截图 + 坐标。完整交互矩阵见下。
- **JVM 的 REST 通道只剩一个版本号**（2026-09-06 实测，WebStorm 2026.1）：
  `/api/about` 200 并返回 `{"name":"WebStorm 2026.1", …}`，**不弹任何授权框**、IDE 前台不变、
  窗口列表不变。而 `/api/`、`/api/file?file=<项目里真实存在的文件>`、`/api/openFile`、
  `/api/diff`、`/api/openProject`、`/api/mcp`、`/rest/about` **全部 404**。
  所以它是一条**只能问「你是谁」的探测口**，不是档 0 的动作通道；产品也正是这么用的
  （`op:"stack"` 只读探测，不代理任何写接口）。「对 JVM 来说 REST 可能比优化 AX 更划算」
  这句话按实测**不成立**，已从下面那一节删掉。
- **Qt 只发布控件**：FDM 一个 950×610 的主窗口 24 个节点、12 个静态文本；PixPin 的浮窗
  1 个节点没有子节点。列表/自绘区域要靠事件记录的坐标点击（`desktop_pointer`，不抢前台）。
- **Tauri 是不是壳，取决于那扇窗口有没有被激活过**。从未上过前台的 accessory 窗口
  `read_window` 报 `no_windows` / 3 个节点，看着和 Electron 一样是壳；激活过一次之后
  同一个应用实测 **164 个节点 66ms**，`selector` 25ms 一次命中，点击 166ms、打字 282ms、
  切页 104ms、右键 238ms、模态 160ms、快捷键 126ms 全部走 AX 成功（矩阵，2026-09-05）。
  **不成的是** checkbox / radio / popup / slider / drag / menubar 这六样，降到坐标。
  没有 CDP 可用这一条不变（WKWebView 没有远程调试端口给外部进程）。
- **Catalyst 曾打崩 helper（已修，2026-09-03）**：`read_window` 对 Weather 三次（`-O` 两次、
  `-Onone` 一次）都 SIGTRAP，`query` 和 `windows` 正常。根因是 Weather 窗口树里有 10 个
  AXGroup（路径 `0.0.2.0.0.0.0.5` … `.14`，都带 Cancel/ScrollByPage/ShowMenu 动作）的
  `AXPosition` 答 `(+inf, -inf)`、`AXSize` 答 0×0；`rwDescribe` 里 `Int(f.minX)` 对非有限
  Double 是 Swift 运行时陷阱。证据：`~/Library/Logs/DiagnosticReports/axd-dbg-2026-09-03-135407.ips`
  顶帧 `Swift runtime failure: Double value cannot be converted to Int because it is either
  infinite or NaN` → `rwDescribe` → `rwWalk`×9 → `cmdReadWindow`；再用独立探针
  （只走 AXFocusedWindow + AXChildren，89 个节点）数出正是这 10 个节点非有限。`query` 没崩只是
  因为它的紧凑输出没走到这些节点，同一句 `Int(...)` 在 `describe`、`windows`、命中测试网格和
  窗口头里各有一份。修法：AX 几何的读口一律拒掉非有限或 |v| ≥ 10^7 的分量
  （`axCoordUsable`），所有下游一律看到「没有 frame」——`read_window` 把这些节点照常发出，
  只是没有 `frame` 且 `offscreen:true`。
  **读口是三个不是两个**（2026-09-05 补）：`axPoint` / `axSize` 之外还有 `AXBatch.point/size`，
  而 `describeNode` / `rwDescribe` 的 frame 全走批读那一条——那一处当时漏了关，已补
  （`docs/AUDIT-2026-09-05.md` §A-4）。
  **回归用例**：`test/axgeom.mjs` + `test/fixture/badgeom.swift`（`bin/aom-badgeom`，三个永远在
  的坏节点：`(+inf,-inf)` / NaN / 1e9）。本机的 Weather 现在只有 15 个节点、0 个缺 frame 的
  节点，复现不出当初那个形状，所以这条不变式靠 fixture 守，不靠 Weather。验证（同一台机器，helper `open`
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
  **它能给的就只有这个**（2026-09-06 实测，WebStorm 2026.1）：`/api/about` 200、不弹授权框、
  前台和窗口列表都不变；`/api/file`（连项目里真实存在的文件也一样）、`/api/openFile`、
  `/api/diff`、`/api/openProject`、`/api/mcp`、`/rest/about` 全 404。这条通道**不能**用来开文件。


## 本机栈普查（2026-09-06）

用产品自己的离线判据扫全机：`desktop_app {op:"stack", path:"/…/Foo.app"}`（只看 bundle 结构、
Info.plist 和主二进制链接表，不启动任何东西，也不看名字）。`/Applications`、
`/System/Applications`（含 Utilities）、`~/Applications` 三处，共 178 个 bundle：

| 判定 | 个数 | 例子 |
|---|---|---|
| native | 93 | TextEdit、Terminal、Keynote、Numbers、Pages、Ghostty、Warp、Alfred |
| native + webkit | 26 | Word、Excel、微信、Telegram、Fork、TablePlus、Typora、Notes |
| electron | 23 | VS Code、Claude、Notion、Obsidian、Postman、Discord、Figma、flomo、Trae |
| catalyst | 12 | Calendar、Clock、Messages、Podcasts、Stocks、Weather、Disk Utility |
| catalyst + webkit | 6 | Books、Home、Mail、Maps、News、BaiMiao |
| tauri | 4 | Clash Verge、CC Switch、SmoothCSV、Antigravity Tools |
| jvm | 4 | WebStorm、IntelliJ IDEA CE、PyCharm、DBeaver |
| browser | 3 | Safari、Google Chrome、Firefox（DuckDuckGo 是 browser+webkit） |
| qt | 3 | Free Download Manager、PixPin、wpsoffice（MailMaster 是 qt+webkit） |
| qt + cef/webkit | 1 | VideoFusion-macOS |
| **flutter + qt/cef/webkit** | **1** | **企业微信** |

两条结论：

- **本机只有一个 Flutter 应用**。「再找一两个 Flutter 应用确认 17% 这个比例是不是普遍」
  这件事在这台机器上**做不到**，不是没排上——178 个 bundle 里主二进制链接
  `FlutterMacOS.framework` 的只有企业微信一个。
- **本机没有以 CEF 为主栈的应用**，两个带 CEF 的都是嵌在别的主栈里。所以 CEF 这一格
  测的是**内嵌**形态（企业微信的全局搜索面板，页面由 `企业微信 Helper (Renderer)` 子进程
  渲染），不是整壳形态。这一格是真跑出来的，不是推断——
  `docs/experiments/stacks/20260906-cef-wecom.mjs`，结果 `cef-wecom.json`：

  | 问的是什么 | 量到的 |
  |---|---|
  | AX 读得到多少 | `read_window` 43 ms / **6 个节点 / 4 个可操作**，文本只有一句 `WeCom`——**窗口外壳，页面内容零** |
  | 截图拿不拿得到 | 144 ms，1920×1280（960×640 的 2×），98 KB |
  | 打字落不落进内嵌页 | **落**：同一块区域截图 sha 变了（98 595 → 120 305 字节） |
  | 点按落不落进内嵌页 | **落**：一次点在结果行上，截图变了并且应用自己开出一扇 880×650 的新窗口；同一相对位置点在空白处则一字节不变——**落不落进去看点到了什么，不看通道** |

  面板不是随便点得开的：顶栏左上角那颗 192×24 的按钮是用户头像菜单（打开的是一扇 280×505
  的**原生** popover，应用不在前台时还不吃 Escape）；只点搜索框什么都不出。开它的路是
  「聚焦搜索框 → 打字 → 点下面那条 `Go to Global Search (⇧⌘F)` 建议条」，而那条建议条本身
  也是**原生** AX（`AXScrollArea/AXTable/AXRow/AXCell/AXStaticText`），不是 CEF 面。

## Flutter 完整交互矩阵（企业微信，2026-09-06）

样本是用户自己开着的企业微信（pid 612）。全程走产品路径、不 activate、不 quit，窗口用完
搬回原位；100 ms 前台采样器旁观整段，**前台一次都没离开 WeCom**。复现脚本
`docs/experiments/stacks/20260906-flutter-wecom.mjs`，原始数据同目录 `flutter-wecom.json`。

| 交互 | 通道 | 结果 | ms |
|---|---|---|---|
| `read_window` 全窗（三次） | AX | 181 节点 / 41 可操作（23%），complete | 120 / 105 / 101 |
| `query` 全量（compact） | AX | 63 节点 | 93 |
| `query` 按角色（Button+Cell） | AX | 32 节点 | 63 |
| `query` 只要可操作 | AX | 63 节点 | 64 |
| `query` 按文字命中一行 | AX | 1 个 AXRow | 64 |
| 点会话行（AX 动作） | AX `ax_select` | 返回 ok，但**只是选中**：右栏没换 | 13 |
| 点会话行（背景指针坐标） | 事件记录 | **真的换了会话**，`activated:false` | 114 |
| 打字进搜索框 | 事件记录（按 pid） | **落进去了**：读回 `aomprobe` | 154（8 字符） |
| 写 `AXValue`（AX 写） | AX | 成功，读回 `aom-set-value` | 14 |
| 清空（cmd+a → delete，按 pid） | 事件记录 | 读回空串 | 70 |
| Escape（按 pid） | 事件记录 | 送达（副作用：会把全屏窗口踢出全屏） | 42 |
| 拖拽（背景指针，拖分隔条） | 事件记录 | ok，`activated:false` | 145 |
| 菜单栏（`desktop_query scope:"menubar"`） | AX | 110 条菜单路径 | 61 |
| 窗口截图 | ScreenCaptureKit | ok | 122 |
| 搬上舞台 / 搬回 | AX（虚拟显示器） | 两扇窗都搬上去、frame 逐位还原 | 259 / 254 |
| 舞台上再读 | AX | 181 节点，和搬之前一样 | 109 |

**没做的一件事**：往会话里发消息。搜索框已经证明了「文本注入到得了这个栈的输入控件」，
再按一次回车只会多一条发出去的消息，不多一条证据。

**两条要记住的**：

- **AX 动作和坐标点击不是一回事**。会话行的 AX 动作是 `AXSelected`，它把行选中了，
  而应用要的是一次点击才换会话。`desktop_do` 返回 ok 不等于「界面变了」——判据要看树。
- **Escape 会把原生全屏的应用踢出全屏**（实测：`[0,0,1920,1080]` → `[0,25,1920,989]`）。
  这不是我们的 bug，是 AppKit 的行为；但驱动一个全屏应用时要知道这一发键的代价。
