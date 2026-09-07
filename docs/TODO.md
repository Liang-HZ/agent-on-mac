# 收口台账

**未完成 0 条。** 这台机器上查过的问题一共 58 条：56 条关掉了，2 条判定不可解并附了
实测证据。每条保留原文的现场、数据和**已经实测排除的假设**——排除项是最贵的部分，
重开同一个问题时先读它，不要重走一遍。

规矩：没有实测证据的因果句不写；写成「怀疑」的就还是怀疑。编号是稳定标识（按主题分组
之后不再连号），引用时连标题一起写。

---

# 已完成

## 应用对象通道（CDP / `desktop_web`）

把应用当对象驱动的那条路：Electron / CEF 的调试端口、端口怎么记、遮挡下还读不读得出来。

### 1. ~~Cmd / Ctrl 组合键经 CDP 会让 Obsidian 的 DevTools 端点挂死~~ 根因已查清，一半已修（2026-09-05）

**根因（实测，不是推测）**：挂住的时候 `sample <pid> 2` 抓到的主线程栈是

```
-[NSMenu performKeyEquivalent:] → -[NSMenu _findAndPerformKeyEquivalent:usingLocalizedShortcuts:]
  → -[NSMenuItem _corePerformAction] → -[NSApplication sendAction:to:from:]
  → （Obsidian 自己的 JS，node::MakeCallback → v8::Function::Call）
  → -[NSAlert runModal] → -[NSApplication runModalForWindow:] → -[NSApplication _doModalLoop:]
```

**不是 CDP 挂了，是应用弹了一扇模态窗**：那一发键走了 AppKit 的菜单快捷键匹配，命中的菜单项
开了一个 `NSAlert`，模态 run loop 把主线程占住；DevTools 端点就在主线程上，于是同一连接、
新连接、连 `/json` 全部不答。`CGWindowListCopyWindowInfo` 在同一时刻多出一扇 260×232 的无名
窗口（挂住前 1 扇、挂住后 2 扇）。

**A/B（回答「是 Electron 通病还是 Obsidian 一家」）**：同一发键，两种投法
（`rawKeyDown`、带 `text` 的 `keyDown`）× 两种修饰（`meta`、`ctrl`）：

| 应用 | 结果 |
|---|---|
| `test/fixture/electron`（干净 Electron，菜单里有 CmdOrCtrl+D / +S，没有 Cmd+A） | 四种组合全部 keyDown 0–6 ms，之后 `Runtime.evaluate` 照常返回 |
| draw.io | 四种组合全部 keyDown 0–3 ms，之后照常 |
| Obsidian 1.13.7 | 第一种（`rawKeyDown` + `meta`）就挂：keyDown 返回，`keyUp` 与其后的 `evaluate` 各等满 6 s，`/json` 也不再答 |

**所以是「这个应用的这个菜单项后面是一个模态框」，不是 Electron 通病。**

**救得回来**：按 pid 投一发 Escape（`desktop_input keys:["escape"]`，走事件记录、不经 CDP）
之后端点当场恢复（`Runtime.evaluate` 回 2）、窗口数从 2 回到 1。

**改了什么**：`mcp/web.mjs` 的 `pressKey`——macOS 的编辑命令（`cmd+a` / `c` / `v` / `x` /
`z` / `shift+z`）改用 `Input.dispatchKeyEvent` 的 `commands:[…]`，由渲染进程直接执行、不经菜单。
实测同一个 Obsidian 带 `commands:["selectAll"]` 的 `meta+a` **20 ms 返回、不弹窗、端点照常**；
在 fixture 上 `#mx-field` 打了 `hello world` 之后 `cmd+a`，选区读回 `[0, 11] / 11`——全选真的
发生了，不是「没报错而已」。其余组合（`cmd+p`、`cmd+s` 这类）**仍然 `key_refused`**：没有办法
事先知道哪个菜单项后面是模态框；错误文案换成了上面这段实测，外加两条替代路和「已经挂住了
就投 Escape」的救法。`cdp_timeout` 的文案也一并写上了这个已知形态。

**断言**：`test/web.mjs`（`cmd+a` 走 commands 且端点存活、`cmd+p` 仍被拒且文案里有 NSAlert 与
desktop_input、fixture 段里选区真的变了）。

**当时还没做的**（下面那条结论已经把它关掉了）：`cmd+p` 那类要真的能发，得先有一条
「投之前知道这一项会不会弹模态」的判据，
或者「投完发现主线程被模态占住就自动投 Escape 救回来」的兜底。后者当时已经证明**可行**
（Escape 确实救得回来），但没有做进产品——自动替用户按掉一扇没看见的对话框，是一个要单独
想清楚的决定。

---

**结论（2026-09-06）：做成产品了，`cmd+p` 那类现在发得出去。**

**新的实测事实（这是上一轮缺的那一块）**：模态立起来的时候，**AX 照常应答**。
同一时刻同一个 pid（`docs/experiments/cdp/20260906-modal.mjs`，Obsidian 1.13.7，后台拉起）：

| 问谁 | 答不答 |
|---|---|
| CDP `keyUp` / `Runtime.evaluate` | 各等满 3 s，不答 |
| `/json` | 2 s 无应答 |
| **AX `windows`** | **3 / 4 / 3 ms** |
| **AX `read_window`** | **23 / 26 / 18 ms**，读回那扇框：`modal:true`、`subrole:AXDialog`、正文两段、按钮 Copy / OK |
| 按 pid 一发 Escape 之后 `Runtime.evaluate` | **2 ms** |

所以「事先不知道哪一项后面是模态框」不再是拒发的理由——**事后当场知道**。

**改了什么**：
- `mcp/web.mjs` `pressKey`：非编辑命令的组合键**投出去**；投完若 ≤1.5 s（`MODAL_PROBE_MS`）
  端点不应答，就按 pid 问 helper 的新命令 `cdp_modal`（`helper/main.swift`，只读，
  AX 枚举窗口 + 深度 ≤4 收正文和按钮），有模态就抛 `modal_opened`，带上框上的字、按钮、
  「端点挂住了」这个事实和三条救法。
- `dismiss:true` 才收框：按 pid 投一发 Escape（helper 的 `key` 命令 → `CGEventPostToPid`，
  **绝不系统级**），再核实端点真的回来了；回不来报 `modal_not_dismissed` 并列出按钮名字。
- `dismiss:true` 在**任何** op 上都先做一次 `unwedgeIfModal`。这个洞是撞出来的：报了
  `modal_opened` 之后，下一次调用连 `/json` 都问不到，于是「再调一次带 dismiss」自己也走不通。
- **顺带修掉一个真 bug**：`listTargets` 的 `fetch` 没有单次超时，端点被模态占住时它**永不
  settle**（TCP 连接被内核收下、永远没有回应），`while (Date.now() < deadline)` 一次都不复查
  ——整条调用挂到 MCP 那层的 40 s 才断，报出来是「rpc timeout」。加了 1.5 s 的
  `JSON_PROBE_MS` 之后同一现场 11.6 s 以 `cdp_connect_failed` 返回。

**断言**（`test/web.mjs`，2026-09-06 全绿）：fixture 页面按 `cmd+g` 经 IPC 让主进程开一扇真的
`NSAlert`（`test/fixture/electron/main.js` 的 `openModal` + `preload.js` 的 `MX_MODAL` +
`test/fixture/mxpage.html` 的 cmd+g，浏览器/Tauri 两栈共用同一份页面，那边没有这条桥、只写一行
status）。断言六条：`cmd+d` 投得出去且**真的到了渲染进程**（页面 status 变 `menu:do-thing`）、
`cmd+g` 回 `modal_opened` 且带出 `MX MODAL PANEL` 与两个按钮名、错误里有 `_doModalLoop` 和
三条救法、挂住期间的普通调用 **11.6 s** 内以 `cdp_connect_failed` 返回而不是挂满 40 s、
`dismiss:true` 之后端点回来且应用报 `modal:closed:1`（**Escape 真的落在了取消按钮上**）、
同一发键带 `dismiss:true` 一次调用里开完关完（`recoveredMs` 33–62 ms）。
第三方应用段两条分支都断言（撞上模态 / 没撞上）。

**一条诚实的 A/B**：经 CDP 投出的组合键**到得了渲染进程，到不到得了原生菜单看应用**。
本仓库 fixture（Electron 40.10.6）里把 `MX Do Thing` 绑到 `CmdOrCtrl+E`，一发 `meta+e` 之后
菜单项一次都没执行（click 里写文件的探针没落地，status 停在 `ready`）；而页面自己 keydown
处理的 `cmd+d` / `cmd+s` 每次都执行。Obsidian 那边的主线程栈证明它**到得了**菜单。
所以「组合键会不会触发菜单项」是应用/版本相关的，产品不承诺这一条，只承诺**撞上模态能认出来**。

### 2. 其余 Electron / CEF 应用的 CDP 可用性没测

**是什么**：本机 23 个 Electron 应用，只跑了 Obsidian、draw.io、Postman 三个（Figma 是第四个，
结论是**不吃 `--remote-debugging-port`**：进程起来、注册成应用，8 秒内端口始终没开，走
`cdp.unavailable` 的 noPort 分支——这也是那条分支的第一个真实样本）。其余没测。

**为什么没做**：每个应用要单独拉起一次、量启动自激活和端口就绪，且不能碰用户自己开着的实例；
时间不够，且已有样本已经覆盖了「成 / 不成」两种形态。

**从哪里接手**：`test/web.mjs`（被测应用运行时探测，用户开着的实例不碰）；
`docs/NO-FOREGROUND-ROUTES.md` 的实测表照着往下填。CEF 一格当时空着——本机没有 CEF 主栈
的应用（**2026-09-06 补上了内嵌样本**，见 `docs/STACKS.md` 的 cef 行与 `docs/MATRIX.md` 第七节）。

**2026-09-05 补的样本**：`test/fixture/electron`（自建，端口 333–355 ms 就绪，读点打拖等截全通）
和 draw.io（端口 538–611 ms）在第 1 条的 A/B 里各被拉起两次；Postman 在同一天的
`test/web.mjs` 里跑完整套（端口 1215–1333 ms）。**其余 19 个仍然没测**，原因不变。

---

**结论（2026-09-06）：25 个 bundle 逐个测完。**

复现脚本 `docs/experiments/cdp/20260906-electron-survey.mjs`，逐行日志
`docs/experiments/cdp/electron-survey.tsv`，完整表格进了
`docs/NO-FOREGROUND-ROUTES.md` §「本机每一个 Chromium 内核应用，逐个实测」和 `docs/STACKS.md`。

**结果**：能后台拉起的 17 个里 **14 个吃 `--remote-debugging-port`**（端口 546 ms–5403 ms 就绪，
read / click / screenshot 最小套全通，点击落在我们自己塞进页面、验完删掉的探针按钮上），
**3 个不吃**（Figma、flomo、Trae——各单独盯了 69–84 秒，端口一次都没开，所以「8 秒等不到就是
不吃」这个判据站得住）。用户开着的 5 个 Electron（Antigravity IDE、Claude、Notion、
Visual Studio Code、ZCode）和 2 个 CEF（VideoFusion、企业微信）**一个都没碰**，只验
`already_running` 分支，一律如实回 `cdp_unavailable`。

**前台**：17 次后台拉起里 **16 次 `selfActivationAttempts=0` / `spaceSwitches=0`**，
唯一一次是 Trae CN 抢到一次、被守卫还回。

**CEF 那一格**：把 `/Applications`、`/System/Applications`、`~/Applications` 下 **178 个
bundle** 全过一遍产品自己的离线判据，主栈是 `cef` 的**零个**——整壳形态本机确实没有样本，
这是有普查支撑的结论，不是「没找」。内嵌形态测全了（2026-09-06）：企业微信的全局搜索面板
（960×640，页面由 `企业微信 Helper (Renderer)` 子进程渲染）——`read_window` 43 ms / 6 节点 /
4 可操作（全是窗口外壳，页面内容一条不发布）、截图 144 ms / 1920×1280 / 98 KB、打字和点按
经事件记录**都落进了内嵌页**（判据是同一块区域的截图 sha 变了，其中一次点按还让应用自己
开出一扇 880×650 的新窗口）。脚本 `docs/experiments/stacks/20260906-cef-wecom.mjs`，
结果 `cef-wecom.json`，矩阵在 `docs/MATRIX.md` 第七节。

**为了做这件事顺手修的两个产品缺陷**：
- `desktop_app {op:"stack"}` 原来只认**在跑的**应用，所以「本机装了什么栈」只能在脚本里把
  判据重写一遍（重写就会和产品分叉）。新增 `path` 参数：对没在跑的 bundle 也判栈，
  给 `stack` / `embeds` / `evidence` / `supports`，并写明运行时才有的东西这条路给不了。
- `launchWithCdp` 原来等 LaunchServices 回调 15 秒，超时就抛「launch timed out」——而 Trae /
  Trae CN 这类重应用超过 15 秒回调还没回来，**进程其实已经在跑了**，调用方拿不到 pid，
  于是既收不掉也驱动不了：survey 第一遍就把两个 IDE 泄漏在了机器上（`ps` 里 pid 32773 /
  33100 各带一串 helper 子进程，事后按 pid 收的）。修法：超时后自己去进程表按 bundle 找
  （最多再等 20 秒），找得到就用它。修后两个都拿得到 pid，Trae CN 端口 5403 ms 就绪并跑完整套。

### 3. 运行时 CDP 端口只记在内存，helper 重启就丢

**是什么**：`cdpPorts`（`helper/main.swift`，pid → 端口）是内存字典。helper 重启后，那些还活着
的、由上一个 helper 拉起的带端口进程就再也查不到端口，`desktop_web` 一律回 `cdp_unavailable`。

**为什么没做**：**还没判断该不该修**。端口只在启动参数里给，进程活着端口就还在，落盘技术上可行；
但落盘等于把「哪个 pid 上开着一个调试端口」写进文件，是一条新的信息暴露面，而收益只在
「helper 重启但被拉起的应用没退」这个窄场景。

**从哪里接手**：`helper/main.swift` 的 `cdpPorts` 声明处（附近就是按 `processIsGone` 清理的循环）
和 `cmdOpen` 里写入端口的那一行。先定结论：这个场景实际发生频率多高（helper 崩了会被 server 重拉，
被拉起的 Electron 应用通常还在），再决定落盘还是就地记一条「重启即失效」的说明。

---

**结论（2026-09-06）：不落盘，从进程自己的 argv 里读回来。**

**先答那个「该不该修」的问题**：顾虑是「落盘等于把『哪个 pid 上开着调试端口』写进文件，
是一条新的信息暴露面」。**这个顾虑不成立**——argv 对同一个用户的任何进程本来就可见，
实测 `ps ww -o args= -p <pid>` 完整打印那一行。所以落盘既不新增暴露面，也不必要：
**端口是启动参数，它就写在那个进程的 argv 里**。

**做法**：`helper/main.swift` 新增 `cdpPortFromArgv(pid)`（`sysctl KERN_PROCARGS2`，
按 NUL 切开扫一遍找 `--remote-debugging-port=`，不解析 argc——少一层就少一处会错的边界）
和 `cdpPortFor(pid)`：先看内存表，没有就从 argv 恢复，**而且恢复来的端口必须此刻真的有人
在听**（`loopbackPortAccepting`）才算数——进程还在但 DevTools 已经关掉的情况不能报成可用。
恢复成功回填内存表。三处用它：`cmdCdpPort`、`cmdOpen` 的 already-running 分支、
`appInfo`（只对 Chromium 应用付这一次 sysctl，`apps` 列表不为几十个应用白花）。
`launchWithCdp` 的 `.exited` 分支（LS 把请求交给已在跑的实例）也顺手接上——那个老实例
可能正带着上一个 helper 给的端口。返回体新增 `portSource`：`launch` 还是 `argv`。

**断言**（`test/web.mjs` fixture 段第 5 节，2026-09-06 绿）：`helperPidOf` 拿到**自己那个**
helper 的 pid（不是机器上随便哪个），`SIGKILL` 掉它、等 server 重拉，`desktop_web` 对同一个
pid 仍然可用（`1+1` 回 2，端口号一致）且返回体里 `portSource === "argv"`。

### 22. ~~已在跑的 Electron 应用被遮挡时截图会挂住~~ 遮挡造出来了：两个参数确实管用，但「挂住」没复现（2026-09-05 第二轮）

（原属：一、应用对象通道（CDP / `desktop_web`））


**造遮挡的办法（这是上一轮卡住的地方）**：把被测窗口搬到**舞台**（虚拟显示器）上，再在
舞台那块显示器上开一扇**不透明、盖满整块显示器**的窗口。上一轮用「另一个同尺寸同坐标的
fixture 窗口」在主屏上盖，两边的 `document.visibilityState` 都还是 `visible`——**盖不满
一整块显示器就判不成遮挡**。实验代码 `docs/experiments/no-foreground/20260905-occlusion.mjs`，
遮挡物 `test/fixture/cover.swift`（`bin/aom-cover <displayIndex|x,y,w,h> [fullscreen]`）。
全程在虚拟显示器上，用户的屏幕不受影响。

**A/B（两次独立跑，结果一致）**。两个 Electron 实例，同一个 bundle，同时搬上舞台：

| 实例 | 盖住之前 | **盖住之后** | 揭开之后 | 盖住时的 `captureScreenshot` ×3 |
|---|---|---|---|---|
| A：带 `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding` | visible | **visible** | visible | 37 / 32 / 51 ms（26 KB） |
| B：只带 `--remote-debugging-port`（对照） | visible | **hidden** | visible | 49 / 30 / 53 ms（26 KB） |

**两条结论，分开写**：

1. **那两个启动参数是有效的**，这是第一次量到。同一时刻、同一遮挡物、同一块显示器，
   带参数的留在 `visible`，不带的进 `hidden`——产品给自己拉起的 Electron 加这两个参数
   不是照抄来的迷信。

2. **「被遮挡就挂住」这一次没复现**：B 明明进了 `hidden`，三连拍仍然 30–53 ms、
   26 KB，和没被盖住时一样。所以**「occluded → captureScreenshot 挂住」这条因果，
   在这台机器上、以这种遮挡方式，不成立**。实验二那次挂住的场景另有区别（遮挡物是
   Claude 的**全屏窗口**、在主物理显示器上、被测的是**用户自己开着的**实例）；
   全屏档（`aom-cover … fullscreen`，遮挡物真的进了原生全屏、自己占一个 Space）
   B 照样 `hidden` 且照样 30–34 ms。三个变量里还剩「用户自己开着的实例」没有对上。

**剩下那个变量，和为什么不再追**（2026-09-06）：

- **「被测实例的来路」这个变量没法单独动。** `captureScreenshot` 是一条 CDP 命令，而调试端口
  只在 argv 里生效——**用户自己开着的实例根本没有这条通道**。实测：
  `ps -Ao pid=,command= | grep remote-debugging-port` 在这台机器上只命中一个进程，而且是
  Chrome（`--remote-debugging-port=9222`，Antigravity 自己的 profile），没有任何一个
  Electron 应用带着端口。所以「换成用户自己开着的实例再截一次图」这件事在这条通道上不存在。
- **`SLSDisableUpdate` / `SLSReenableUpdate`（`wakeChromiumCompositor` 的做法）不试。**
  它要救的是「被遮挡就不出帧」，而对照实例 B **确实**进了 `hidden`（这是第一次量到这个状态），
  三连拍仍然 30–53 ms —— 没有一个能稳定复现的挂住场景给它救。加一段没有失败场景验证的
  WindowServer 私有调用，按本仓库的规矩（没有实测支撑的代码不留）不该留。
- 产品侧**不需要**一个「不带 disable-\* 参数拉起」的测试开关：对照实例由脚本自己
  `open -n -a … --args --remote-debugging-port=<port>` 拉起就够了，`cmdOpen` 一行没动。

**一条副产品**：`test/fixture/cover.swift` 是通用的——「把某块显示器整个盖住」以后再要
量遮挡相关的任何东西都能用它，配合舞台就不必征用用户的屏幕。

---

## 前台、激活与闸门

「不抢用户前台」这件事本身：谁会自激活、怎么挡住、挡漏了多少、光标和截图里会不会露馅。

### 4. ~~SCK 截图的 `excludingApplications:`~~ 已做（2026-09-06）

**先查清楚了「产品里到底有没有按显示器抓的路径」**：有，一条。`grep -rn "CGWindowListCreateImage\|CGDisplayCreateImage\|SCScreenshotManager\|screencapture" helper/ mcp/ test/ scripts/` 只有两处会出图——
`cmdScreenshot` 走 `screencapture -x -o -l <windowID>`（**按窗口**抓，天然只含那一扇窗），
和 `StageManager.screenshot()` 走 `CGDisplayCreateImage(displayID)`（**按显示器**抓）。
后者原来的注释写着「舞台上只有 agent 搬上去的窗口」——那句话不成立：舞台是一块**真的**显示器，
任何进程都能往上面开窗，`test/fixture/cover.swift`（`bin/aom-cover`）就是这么把一整块舞台盖住的。

**做法**：`SCContentFilter(display:excludingApplications:exceptingWindows:)`。
名单 = agent 自己搬上舞台的那些 pid + helper 自己；**名单外的每一个应用**都排掉。
排除是在**合成时**做的，不是事后裁剪，所以被排掉的应用的像素一个都没进过这张图。
反过来写（只 including 名单内的）在这里是错的：SCK 的 including 形式要列窗口/应用，
「名单内但这一刻还没建窗」的应用会整个消失；排除形式的失手方向是多留一个自己人的窗口，
不是漏掉一个外人的。SCK 不在（macOS < 14）或出错时退回 `CGDisplayCreateImage`，
但**如实报告**：`capture:"cgdisplay"`、`excludedApplications:null`、
`foreignWindowsOnStage` 列出此刻舞台上不属于名单的窗口——调用方看得见自己拿到的是一张没排除过的图。

**A/B 实测**（同一时刻、同一块舞台，`aom-cover` 盖满整块）：

| | `capture` | 被搬上舞台的那扇窗中心那个像素 | PNG |
|---|---|---|---|
| SCK（排除生效） | `screencapturekit` | **lum 238**（fixture 的浅色） | 127 KB |
| 强制 `capture:"cgdisplay"`（对照） | `cgdisplay` | **lum 0**（遮挡物的黑） | 90 KB |

字节数**不是**判据：一张纯黑的 1920×1080 只要有菜单栏那几个字就能压到 90 KB。判据是像素。
`excludedApplications` 里含 `aom-cover` 的 pid，`permittedPids` 只有两个（fixture + helper）。

**断言**：`test/stage.mjs` 第 5b 段（`stage screenshot goes through ScreenCaptureKit` /
`excludes the non-permitted app…` / `permitted list is exactly the staged pids + the helper` /
`pixels: the excluded image still shows the staged window…` / 对照那一条）。
`capture:"cgdisplay"` 是只在 `AGENT_ON_MAC_TEST_HOOKS=1` 下听的测试参数，存在的唯一理由是
让 A/B 在**同一时刻同一块显示器**上做——否则「排掉了」和「那扇窗本来就没画上去」分不开。

<details><summary>原文</summary>

**是什么**：截图时按授权名单排除其它应用。我们按窗口抓，天然不含别家，所以现在不缺；但
`desktop_overview` / 全屏截图若日后要做，这是现成的隐私做法。

**为什么没做**：现在没有全屏截图路径，做了没有用武之地。

**从哪里接手**：`docs/PRIOR-ART-CLAUDE-CU.md` §6（截图）与 §10 第 5 条。做全屏截图之前先看这条。

</details>

### 5. ~~幽灵光标~~ 已做（2026-09-06）

**实现**：`helper/stage.swift` 的 `GhostCursor`（紧挨着画中画面板，同一套 non-activating 面板的做法）。
一块 `.borderless + .nonactivatingPanel` 的 `NSPanel`，`canBecomeKey` / `canBecomeMain` 都覆写成
false、`ignoresMouseEvents`、`hidesOnDeactivate = false`、`level = .statusBar`、
`collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]`，
只 `orderFrontRegardless()`，从不 `makeKey`。画的是自己的紫色箭头 + 一圈光晕 + 一行
「agent · click/drag/scroll」，**不用系统光标图片**——系统光标是用户此刻那一个，画上去会让人分不清
哪个是自己的。挂在四条指针路径上（`cmdDo` 的事件记录点击、`cmdClickAt` 的两条、`cmdDrag` 的两条、
`cmdScroll` 的两条），2.5 秒后淡出。

**默认关着。** 这个项目的前提是「用户的屏幕不被占」，所以一块会自己出现的浮层必须是调用方明确要的：
`desktop_session {op:"stage", stage:"ghost", show:true}`，或 `AGENT_ON_MAC_GHOST_CURSOR=1`。
关着的时候 `flash()` 第一行就返回，指针路径上一分钱不花。

**status 开关字段**：`desktop_session {op:"stage", stage:"status"}` 里的 `ghostCursor` —— **恒在**
（`enabled` / `shown` / `lastAt` / `lastKind` / `display` / `secondsAgo` / `visibleSeconds` / `note`），
这样「关着」和「这一版没有这个功能」在结果里分得开。

**实测 / 断言**（`test/stage.mjs` 第 5c 段，六条）：
默认 `enabled:false`；打开后一次 `desktop_pointer` 点击 → `shown:1`、`lastAt` 就是那一点
（`[-1844,125]`，误差 0）、`lastKind:"click"`；`display:2` 而舞台正是 `NSScreen.screens` 的第 2 块
（断言拿 `aom-screens` 的实际布局对，不是「>=0 就算」）；**用户前台不变**（WeCom → WeCom）；
**不进被测窗口的截图**——按窗口抓（`screencapture -l`）在开关前后读同一个像素点，
`{r:238,g:238,b:237}` 一模一样；关得掉。

<details><summary>原文</summary>

**是什么**：agent 的指针动作在屏幕上画一个「不是真鼠标」的光标，让人看得见 agent 在点哪。
Claude 桌面版有，`docs/PRIOR-ART.md` 第五条也列过，两处印证是标配。

**为什么没做**：属于可见性 / 可解释性，不属于能力；这一轮没排。我们有画中画（舞台），方向相近
但解决的不是同一件事。

**从哪里接手**：`docs/PRIOR-ART-CLAUDE-CU.md` §10 第 7 条；实现上离 `helper/stage.swift` 的
画中画面板最近（同样是 non-activating `NSPanel` + `canJoinAllSpaces`）。

</details>

### 11. ~~`desktop_script` 首次触碰一个应用会弹 TCC 面板并抢前台~~ 已做（2026-09-06 补上断言）

**「面板是系统弹的」这个结论有实测**（`docs/NO-FOREGROUND-ROUTES.md` 实验六）：对后台 Notes 发
第一条 Apple Event，`8.86 s` 处前台变成 `UserNotificationCenter`（授权面板），osascript 阻塞，
面板一直挡着直到请求进程被杀。产品挡不住它出现，能挡的是**不去触发它**。

**产品侧已经是要求的形状**（`helper/main.swift` 的 `automationPermission` / `cmdScript`）：
发送前 `AEDeterminePermissionToAutomateTarget(askUserIfNeeded: false)` 只查不弹——
已授权直接发；**没问过的默认拒绝**，回 `automation_consent_needed`（措辞里写明面板会抢前台、
以及三条出路：预授权 / `allow_prompt:true` / 走 `desktop_query`），只有调用方显式
`allow_prompt:true` 才放它弹；拒过的回 `automation_denied`。宿主名运行时查 responsible process。

**补上的是断言**：用一个**本机从没被脚本化过**的应用真的走一遍（`test/script.mjs` 第 3 段）。
本机的样本是 **Google Chrome**：`capabilities` 报 `automation:"undetermined"`、
`automationHost:"Claude"`（不弹面板就问出来了）；`run` 回 `automation_consent_needed`；
**被拒的那一次前台没动**（前后都是同一个应用，`UserNotificationCenter` 没上来）。
找不到这样的应用时大声跳过并说明——唯一的造法是 `tccutil reset AppleEvents`，
那是改本机的安全设置，这个项目不做。

<details><summary>原文</summary>

**为什么没做**：Automation 权限预检这一轮已经做了（NO-FOREGROUND-ROUTES 下一步第 4 条），
但**预检不能消除首次授权时的那次面板**——面板是系统弹的。这一条是「已知代价」，不是遗漏。
**从哪里接手**：`docs/NO-FOREGROUND-ROUTES.md` 实验六；`docs/SELF-REVIEW.md` §三第 1 条。

</details>

### 12. ~~没有屏幕录制授权的新 Mac 上，用户可能在设置里找不到宿主~~ 已做（2026-09-06）

**改了什么**：`helper/main.swift` 的 `requestScreenRecordingOnce()`。`CGPreflightScreenCaptureAccess`
为 false 时**调一次** `CGRequestScreenCaptureAccess`——TCC 的「屏幕录制」列表只列**请求过**这项
权限的进程，只查不请求的话宿主根本不出现在那张列表里，用户照着 README 去设置里找也找不到它可开。
挂在三处会因为缺这项权限而降级的路径上：`cmdScreenshot`、`stage` 的画中画、`overview` 的那条说明。
三条边界：**只在 preflight 为 false 时调**、**一个进程只调一次**（面板抢前台，反复弹比不弹更糟）、
**这一次仍然拒绝**（这一下是为了让下一次有得可开，不是让这一次成功）。

**本机验不到的那一半，写清楚**：这台机器已经授权，所以「请求之后宿主出现在设置列表里」
**没有办法实测**——唯一的验法是一台从未授权过的 Mac，或 `tccutil reset ScreenCapture`，
而后者是改本机的安全设置，这个项目不做。

**能验的那一半验了**：授权状态下这条路径**一次都不被走到**。`health` 新增只读的
`screenCaptureRequests`（这个进程请求过几次），断言在 `test/resilience.mjs` 第 12 段：
`screenCapture === true && screenCaptureRequests === 0`。未授权的那一支也留着断言（措辞里要有
`System Settings`、且 `screenCaptureRequests >= 1`），在一台没授权的机器上它会自己生效。

<details><summary>原文</summary>

**是什么**：只查 `CGPreflightScreenCaptureAccess`，从不 `CGRequestScreenCaptureAccess`——宿主
可能根本不出现在「屏幕录制」列表里，用户照 README 去设置也找不到它。
**为什么没做**：`screencapture` 子进程会不会替宿主触发登记，**本机已授权、无法验证**，所以没改
代码；只在总览里加了一条说明（没有屏幕录制授权时窗口服务器不给标题）。
**从哪里接手**：`docs/SELF-REVIEW.md` §三第 3 条、§五-3。要一台没授权过的机器才能验。

</details>

### 18. ~~闸门立起来的那一小段里，名单只挡住了先到的那一个~~ 量出来了，并且修掉了大头（2026-09-06）

**先把采样器提前到 `hold` 之前起，重复 5 轮。** 结果把原来以为的「一段 50ms 的缝」拆成了
**两段性质完全不同的东西**（`test/frontgate.mjs` 第 8a 段，1ms 采样器全程在采）：

| | 是什么 | 实测（5 轮，改前） | 实测（改后） |
|---|---|---|---|
| **立闸延迟** | 从 `hold` 返回到名单第一次非空。这段里**一张闸门都没有**，只有 FrontGuard 兜着 | 130–234 ms | **55–270 ms**，中位 < 120 ms |
| **收敛窗口** | 名单已经非空、但后到的那张闸还没并进去。这段里先到的那个**已经被挡住了** | ~20 ms | **0–70 ms** |

**「50ms 那段里抢不抢得到前台」的答案是：抢得到，但抢在的是前一段。** 5 轮里 3–4 轮，
挑衅 fixture（每 300ms 一次 `NSApp.activate` + Carbon `SetFrontProcess`）在**立闸之前**那段占到过
前台，单次最长 269 ms。FrontGuard 本该 3–7ms 还回，但对一个反复抢的应用它按「拉锯就停手」的
边界先放弃了——这也是设计。

**改了什么**：`FrontGate.engageNow()`——`hold` 一返回就立刻对一次账，不等对账线程下一拍（100ms）。
`cmdLock` 里调。（它有一道必须的守卫：闸门被测试缝关掉或从来没起来时**什么都不做**。
少了这道会出事，而且当场出了：`reconcileOnce()` 里有「宿主没了就重拉」那一段，缝下
`available` 恒为 false，于是第一次 `hold` 就把一个闸门宿主拉了起来，
`AGENT_ON_MAC_TEST_FRONT_GATE=off` 当场作废。）

**三处「多清一次」：判定保持不变，现在有实测理由。**

1. **增量键不起作用。** `_kLSAddToPermittedFrontASNsArrayKey` / `_kLSRemoveFromPermittedFrontASNsArrayKey`
   两个符号在本机 macOS 14.5 上都在，调用也都返回 `noErr`，但**名单一点没变**：
   `block <pid>` 立起 82 条之后 `add <pid>` 返回 0 / 0.69 ms，回读仍是 `count=82 in=0`；
   `remove` 返回 0 / 0.81 ms，`count=84` 一条没少。（工具：`20260905-permfront.m` 的 `add` / `remove` 两档。）
2. **整张重写成「别人那一份」写得成，但换来名单残留。** 这条实现过、跑过：
   `standDown()` 改成「有别人在挡就重写成他那一份」之后，`test/frontgate.mjs` 当场红在
   `draw.io 收工后: count=131 hosts.json={"49669":{"blocked":[49671],"helper":49668}}`——
   一个还登记着的同伴让名单立在那儿。而**名单残留 = 用户切不动应用且没有任何界面提示**，
   是这一整块里唯一的安全关键。换到的好处只有 ≤50 ms：那正是同伴的宿主靠 `hijacked` 判据
   把名单重新写回去所需的时间。
3. 所以 `FrontGate.start()` 的兜底 ①、`releaseImmediately()`、宿主的 `standDown()`
   **保持无条件整张清**，方向一致：宁可多清一次、让别人晚立一拍。这个取舍现在写在
   `LSFrontGateSyms` 的注释里，附上面两组数字，免得下次有人再走一遍。

**断言**：`test/frontgate.mjs` 第 8a 段两条——收敛窗口 ≤150 ms、立闸延迟 ≤400 ms，
两个数都随分布打印出来（`时间线` 一行逐 5 ms 记 `count/A/B`，红了不用再猜）。
整套 78 条断言、0 失败、0 跳过。

<details><summary>原文</summary>

**是什么**：两个 helper 先后托管各自的目标时，从第一个 `hold` 到两张闸门都生效之间有一段
**收敛窗口**：名单已经非空（先到的那个已经被挡），而后到的那个还在名单里。实测这段窗口是
**50 ms**（`test/frontgate.mjs` 第八节的「收敛用了 Nms」）。同一形状还有两处：helper 启动时的
兜底 ①（无条件 `syms.clear()`）和 `releaseImmediately()` 会把别人的名单一并清掉一瞬间，
要等对方宿主的下一拍（≤50ms）靠 `hijacked` 判据写回来。

**为什么没做**：三处都是**安全方向**的取舍。名单残留 = 用户切不动应用而且没有任何界面提示，
所以宁可多清一次、晚立一拍。50ms 内一个刚被托管的应用能不能抢到前台，**没有量过**——
第八节的 1ms 采样器在收敛之后才开始采。

**从哪里接手**：`helper/frontgate.swift` 的 `FrontGate.start()`（兜底 ①）、
`releaseImmediately()`、宿主主循环里的 `registry.publish()`。先把「收敛窗口里抢不抢得到前台」
量出来：把第八节的采样器提前到 `hold` 之前起，看那 50ms 里有没有翻转。有的话再谈要不要
「先按 pid 写一条增量（`LSAddedToPermittedFrontASNs` 的反向）」这类更细的手法。

</details>

### 23. ~~两个没试的 SkyLight 符号~~ 已做（2026-09-05）

（原属：二、前台与激活）


**是什么**：`SLSDonateActivationToken` 和 `SLSSetWindowLevelsForActivation`。想问的问题是：
**能不能从源头阻止应用自激活**，而不是像现在这样等它抢了再毫秒级还回。

**为什么没做**：实验三里试过的三种手段（Transparency/`tpt.c`、SkyLight 层的两条路/`sls.c`）
**全部无效**，这两个符号是那次没轮到的候选，没有排上。

**结果**：两个符号都不解决问题（`SLSDonateActivationToken` 对别人的 PSN 返回 -13066，
`SLSSetWindowLevelsForActivation` 按 `(cid,int,int)` 调返回 1001），但顺着导出表往下查
**找到了两条真的能从源头拒掉的路**：经 LaunchServices 后台拉起（AppKit 激活 24/24 被拒）、
和 `LSPermittedFrontASNs` 白名单（挑衅 fixture 20 秒 66 次自抢零翻转）。
见 `docs/NO-FOREGROUND-ROUTES.md` §「2026-09-05：从源头不抢——实验八～十四」，
可落产品的改法在 `docs/experiments/no-foreground/PATCH-2026-09-05.md`。
`FrontGuard` **不能撤**：闸门必须按秒开合（立着时用户点过去也会被拒），开着的那些时刻靠它兜。

**已合入产品（2026-09-05 同日）**：三条改动都落地了，验收数据在
`docs/NO-FOREGROUND-ROUTES.md` §「已合入产品：验收数据」，套件是 `test/frontgate.mjs`
（在 `--bg` 子集里）。
① CDP 分支改回 `NSWorkspace.openApplication` + `OpenConfiguration.arguments`（端口 354–662ms 就绪）；
② `helper/frontgate.swift` 的 `FrontGate` + `axd --front-gate-host` 宿主，三道兜底各有断言
（`kill -9` 后 55–57ms 名单清空；宿主 tick 50ms）；
③ `open` 返回体加 `foreground:{route, gate, selfActivationAttempts, selfActivationSuppressed,
restoredMs, spaceSwitches}`，status 加 `frontGate` / `frontGateBlocked` / `frontGateHostLog`。
**剩下的一条残留**：上次全屏退出的应用（draw.io）被后台拉起时 macOS 为它恢复的全屏窗口
新建 Space 并切走 48–90ms——根因查清（`type=4` 全屏 Space，`fs_wid` 指着它自己的窗口），
两种手段都不解决，见同一节。

### 24. ~~投递前的围栏比 Claude 桌面版粗~~ 已做（2026-09-05）

（原属：二、前台与激活）


**结果**：四条都落地了，三条拒绝、一条如实上报，实现在 `helper/main.swift` 的
`guardInjectionFences` / `refuseIfSecureInput` / `sheetOnTargetNote`，挂在 `cmdType` / `cmdKey`
解析目标之后、投第一个事件之前。逐条与取舍见 `docs/AUDIT-2026-09-05.md` §A-2：

- `secure_input_active`：`IsSecureEventInputEnabled()`（公开 API，不是 `kCGSSessionSecureInputPID`
  ——**实测那个键报的是当时前台的进程，不是持有者**，所以它只当线索，不当判据）。**已实测**。
- `secure_input_mid_string`：`cmdType` 每 32 个字符复查一次，报「投了多少、剩下没投」。
  **已验（2026-09-05，`test/keyfence.mjs`）**：另一个进程（`test/fixture/secureinput.swift`）
  在投到第 ~700ms 时打开安全输入，回 `secure_input_mid_string … 32 character(s) went in`，
  停在 32 的边界上；对方关掉后恢复。那个 fixture 自带看门狗 + 信号处理器，收工必关。
- `user_actively_typing`：只在**目标就是当前前台应用**时才管（键是按 pid 投的，用户在别的窗口
  打字与这次投递无关），退避 6×400ms 后仍在打字就拒。
  **已验（同套件，走缝 `AGENT_ON_MAC_TEST_SEAM_TYPING` + `<stateDir>/test-typing`）**：
  一直在敲 → 2425ms 后拒；途中停手 → 1264ms 后投出去；人在别的 pid 里敲 → 62ms 直接投。
- sheet / 模态：**只上报不拒绝**（`activeSheet` + `sheetNote`）。往 sheet 里打字是正当的，
  拒掉会砍能力；要改成拒绝需要一条能分辨「想投给 sheet」和「不知道 sheet 在」的规则。

**~~还缺的~~ 已补（2026-09-06）**：`focused_pid_drift_mid_string`。

**先答那个「在按 pid 的模型下它该检查什么」**：Claude 桌面版那条检查的是**系统焦点进程**
在投递途中变了——它按系统焦点投递，所以焦点进程一变，后半段就落到别的应用里。我们不是：
键是 `CGEventPostToPid` 按 pid 投的，用户在别的窗口里点来点去与这次投递去哪毫无关系
（`user_actively_typing` 收窄范围也是同一个理由）。**照抄那条检查会得到一个永远不会正确
触发的守卫。**

同样的危害在按 pid 的模型里以另一个形状出现：**目标应用自己的键盘焦点元素变了**——
自动补全接受了一条建议、校验把光标弹回上一个字段、一扇 sheet 抢走焦点，后半段字符就落进
另一个控件，而这半串文本可能正是一段不该出现在那里的东西。所以复查的对象是
**这个 pid 的 `AXFocusedUIElement` 还是不是投递开始时的那一个**。

**做法**（`helper/main.swift`）：`focusSignature(pid)` 把焦点元素压成一条可比对的签名
（角色 / 子角色 / 标题 / 标识 / 描述 / 位置 / 尺寸）——用签名而不是元素指针，因为 AX 元素
对象会被重建（同一个控件、不同的 `AXUIElement`），直接 `CFEqual` 会误报。`cmdType` 在投第一个
字符之前取一次基线，之后每 32 个字符（和安全输入复查同一个节奏）复查一次；读不到焦点就
**没有基线，这一条不生效**——有些栈（Electron 的壳、Qt 的自绘区）本来就不发布焦点元素，
那不是危险信号，不能因为读不到就拒投。

**断言**（`test/keyfence.mjs` 新增第三段，2026-09-06 全绿）：现场是**两个独立的 helper**——
一个 helper 同一时刻只服务一条命令，投递和改焦点不可能来自同一个客户端。A 投 200 个字符
（12 ms/字符），B 在 ~0.6 s 时把焦点挪到另一个控件上。断言四条：报
`focused_pid_drift_mid_string`、**停在 32 的整数倍上**（实测 64，全长 200）、错误里说清楚
「键是按 pid 投的，这不是用户点到别处去了」、以及**对照**——焦点全程不动时同样长度的一串
照常投完 200 个（守卫不误伤正常输入）。

<details><summary>原文</summary>


**是什么**：四条我们没有的前置检查——
- `user_actively_typing`：HID 最近有键盘输入就退避（它是 6×400ms）；
- `secure_input_active`：安全输入模式开着（`kCGSSessionSecureInputPID`）就**不投键盘**；
- 长文本分块投递时**块间重查焦点**（`focused_pid_drift_mid_string` / `secure_input_mid_string`）；
- 目标窗口上有 sheet / 模态时不投（`sheet_or_modal_on_target_window`）。

我们现在有遮挡检查和 `.hidSystemState` 边界，缺的是上面这四条。

**为什么没做**：这一轮的精力在守卫和通道上。**成本低、价值高**——错投一次密码框就是事故，
建议优先级排在本文件最前面。

**从哪里接手**：`docs/PRIOR-ART-CLAUDE-CU.md` §10「它有、我们没有、值得吸收的」第 1 条（有各条
对应的原始检查名）；实现落在 `helper/main.swift` 的输入投递路径上（`cmdType` / `cmdKey` /
`postToPid` 之前的守卫处，与现有的干扰守卫同一层）。

</details>

### 25. ~~`desktop_pointer` 的拖拽不在删除类闸门覆盖内~~ 已做（2026-09-05）

（原属：五、自查里标「未修」的（`docs/SELF-REVIEW.md` §三逐条搬来））


**规则**（`helper/main.swift` 的 `dropIntent` / `guardDestructiveDrop`，`cmdDrag` 在两端都算完
之后显式过第二道闸——判据是落点，而落点在解析完之前不存在）：

- **只在词表命中时弹，绝不 fail-closed**。按坐标点击那一档是 fail-closed 的（读不到标签就问），
  因为一次点击的落点通常**有**标签；放下正好相反，列表重排、拖进画布、拖进文本框，落点基本
  都是没有标签的容器，照搬会让每一次正常拖放都弹一次。
- 判据是**落点**不是起点：同一个文件拖进另一个文件夹是移动，拖进废纸篓才是删除。
- 落点读四处：落点元素本身、它 **≤2 层祖先**的 title / description / roleDescription、以及
  **落点那扇窗口的标题**。落点可能不在被驱动的应用里（Dock 的废纸篓），所以命中测试走
  system-wide 的 `AXUIElementCopyElementAtPosition`。
- 词表 `DROP_TARGET_TERMS` = `DESTRUCTIVE_TERMS` + `trash` / `wastebasket` / `recycle bin` /
  `废纸篓` / `垃圾桶` / `回收站` / `垃圾箱`。多出来的那几个**只在落点上才安全**：「废纸篓」
  当控件标签太松（Finder 侧栏里点它是打开文件夹），但**放到它上面**就是删除。
- 起点是文件 / 邮件那类行、落点在另一个应用窗口里，算「移动」不算删除——这条不是额外的放行
  开关（本来就只在命中词表时弹），是说明这种跨应用拖放**不该**补一条 fail-closed 的例外。

**断言**（`test/destructive.mjs` 末段，实测 2026-09-05）：拖到 `MX DropTarget` 不弹、
`status` 变成 `drop:ok`；拖到标着「删除」的落区回 `destructive_declined` 且 `status` 停在
`drop:ok`（没有放下）；把缝的答案翻成「允许一次」之后同一发拖拽 `status` 变成 `drop:deleted`。
fixture 的删除落区在 `test/fixture/appkit/MXAppKit.swift`。

**仍然漏的**：自己画的、没给无障碍标签的垃圾桶图标；标题与内容无关的删除面板。标签匹配
是尽力而为，这一档也不例外。

### 29. ~~会话级闸门可以被另一个 helper 的宿主整张盖掉~~ 已修（2026-09-05 晚）

（原属：六、偶发红（`docs/OPEN-FLAKES.md`））

**是什么**：`LSPermittedFrontASNs` 是登录会话级的一份东西，机器上可以同时跑好几个 helper。
后写的赢，先写的那个宿主的 `lastWritten` 还记着「我写过了」于是再也不重写——它的闸门就此
永久失效，status 里没有任何异样。前一半（宿主每拍查一次「被挡的 pid 在不在名单里」，在就
无条件重写并留一行 `relist`）当天下午已修；**这里修的是后一半**：两个 helper 各挡各的目标时
互相重写，闸门变成一个各占一半时间的开合。

**修法**：一个跨进程的协调点 `~/.agent-on-mac/front-gate/hosts.json`（目录 0700、文件 0600、
每次读改写都在 `flock(LOCK_EX)` 里），每个闸门宿主登记 `{helper, blocked[], at}`；写名单前先
读一遍合并成并集，`名单 = 所有应用 − 并集 + 用户前台`。死条目两条判据剔除（宿主 pid 没了
立刻、心跳超 3s）。撤闸走 `standDown()`：其余存活宿主的并集为空才真的清名单。
`hijacked` 的判据、冻结快照的减法、`applied` / `relist` 日志里的 `union` 字段一并跟上。
路径**固定在 home 下**，理由和 `InjectMarker` 一样：要协调的恰恰是跨状态目录的那一份共享物。

**验收**（`test/frontgate.mjs` 第八节，两个独立 helper / 各自隔离的状态目录 / 各托管一个挑衅
fixture）：两张闸门收敛 **50 ms**；20s 风暴每 500ms 核一次名单，**37/37 次**两个目标都不在
名单里、名单非空、用户前台在名单里；1ms 采样器 **14839 个样本 frontLeaves=0 / awayMs=0 /
keyFocusLeaves=0 / spaceFlips=0 / cursorMaxPx=0**；`kill -9` helper A 之后 3 秒里 B 的闸门
**12/12 次完整**、A 的目标 **12/12 次已放行**；两个都退出后 `permittedFrontASNs = (absent)`。
详见 `docs/NO-FOREGROUND-ROUTES.md` 的「会话级名单只有一张」。

**残留**：见未完成第 18 条（收敛窗口 50ms、兜底 ① 会短暂清掉别人的名单）。

---

## 按栈的 AX 覆盖

同一套读写命令落到 Flutter / JVM / Catalyst 上各是什么形状，慢在哪、读不完怎么接着读。

### 8. Flutter 应用的 AX 读取没做过专门优化

**是什么**：只读了企业微信**一次**：AX 首读 **8–14 s**，787 个节点里只有 17% 可操作。结论是
「靠按角色过滤 / 分段解决，不需要新通道」，但这个优化**没有做**。

**为什么没做**：样本只有一个应用一次读，不足以定过滤规则；本机没有第二个 Flutter 主栈应用。

**从哪里接手**：`docs/STACKS.md` 实测表 flutter 一行与「读表的几点」；实现落在
`helper/main.swift` 的 `queryWalk`（分档批读已经在了，`NODE_BATCH_TIER1/2`），要加的是按栈
选择走查策略。先补样本：再找一两个 Flutter 应用确认 17% 这个比例是不是普遍。

---

**结论（2026-09-06）：前提复测不成立，改按实测重写；企业微信跑了完整交互矩阵。**

用户明确解除了只读限制（企微已切到临时主体），所以点、打字、组合键、滚动、拖拽、
菜单、搬舞台、截图**全部真做**；仍然不 quit、不 activate、窗口用完搬回原位，100 ms 采样器
全程零翻转。复现脚本 `docs/experiments/stacks/20260906-flutter-wecom.mjs`，
原始数据同目录 `flutter-wecom.json`，表进了 `docs/STACKS.md` §「Flutter 完整交互矩阵」
和 `docs/LAYERING.md` 表 B。

**① 「AX 首读 8–14 秒、787 节点」复测不成立。** 同一台机器、同一个应用、同一条命令：
**181 个节点、101 / 105 / 120 ms**（三次）。差别不是栈的性质，是**那一刻窗口里有多少东西**。

**② 于是「按栈选择走查策略」这件事没有做，理由是量出来不需要。** 五种栈的**每节点代价**
在同一个量级：flutter 0.6 ms、tauri 0.4 ms、jvm 1.6 ms、native 1.6–3.5 ms、
catalyst 1.9–6.0 ms。差别在**节点数**，不在每节点——而节点数已经由预算（`max_nodes` /
`timeout_ms` / `max_depth`）管着。按栈分档要靠一个在栈之间并不存在的差异。

**③ 真正缺的那一半是「停下来之后怎么接着读」，已经补上。** 见第 9 条。

**④ Flutter 的短板是覆盖，不是速度。** 左侧栏、会话列表每一行、搜索框、按钮都在树里；
**会话正文那一块基本不发布**——开一个会话前后 171 → 181 个节点，多出来的是几个按钮。
要正文只能截图 + 坐标。

**⑤ AX 动作 ≠ 点击。** 会话行的 AX 动作是 `AXSelected`：`desktop_do` 返回 ok、行被选中，
**而会话不换**；换会话要背景指针按坐标点（114 ms，`activated:false`）。
判据必须看树，不能看返回值。

**⑥ 找第二个 Flutter 样本：本机没有。** `desktop_app {op:"stack"}` 加了 `path`
参数（对没在跑的 bundle 也判栈），扫了 `/Applications`、`/System/Applications`、
`~/Applications` 下 **178 个 bundle**：主二进制链 `FlutterMacOS.framework` 的只有企业微信
一个。所以「再找一两个 Flutter 应用确认 17% 这个比例」在这台机器上**做不到**，
不是没排上。全机栈普查表在 `docs/STACKS.md` §「本机栈普查」。

**⑦ 矩阵那条 skip 的真实原因，和它现在的样子。** 原因**不是**「企业微信没在跑」——它一直
开着。`runReadonly` 挑候选用的是 `a.name === "企业微信"`，而它的 `localizedName` 是
**`WeCom`**。这和仓库里反复出问题的那一类是同一个错：**按名字寻址应用**。修法是候选同时按
**bundle id** 认；`jvm` 那一行也补上三个 JetBrains 的 bundle id。修完之后这一格
**7/7 全过、前台零翻转**（`test/results/matrix-partial-flutter-2026-09-06.json`）。
只读栈的格数也从 3 增加到 7（新增按角色过滤、只要可操作的、菜单栏、搬上舞台再搬回——
四条对任何应用都安全可逆）。另新增一条前提检查：AX 此刻看不见这个应用的窗口时报一句
写明原因的跳过（最常见原因是**用户把它停在自己的全屏 Space 上**，macOS 就把窗口从
`AXWindows` 里藏起来，和这个栈毫无关系），而不是让七格一起 MISS。

**⑧ 一个会毁文档的 harness 缺陷，顺手修了。** `node test/matrix.mjs --only=flutter` 跑完会照
最新那份结果 JSON **整篇重写 `docs/MATRIX.md`**——部分跑只有几格，于是整张矩阵表被清成了
空表（实测撞上了，靠 `--md` 从上一份 JSON 重新生成才补回来）。现在部分跑写进
`matrix-partial-<only>-<date>.json`、**不碰文档**并在终端说明，`latestJson()` 也把它排除掉；
顺带让 `--only=` 能选到只读那几栈。

**⑨ 收尾诚实记一笔**：这些交互在企业微信里开出过一扇它自己的 Smart Search 面板
（960×640），已按它的 `AXCloseButton` 关掉；主窗口按用户原来的样子还回了原生全屏
（`[0,0,1920,1080]`）。另外量到 **Escape 会把原生全屏的应用踢出全屏**（AppKit 的行为，
不是我们的 bug），驱动全屏应用时要知道这一发键的代价。

### 9. JVM 同理，且 WebStorm 的 `read_window` 会 30 s 超时

**是什么**：WebStorm（Java 无障碍桥）一次走查 5021 个元素只有 193 个成节点，`read_window` 30 s
超时；`query` 靠分档批读救回来一部分，但仍然是秒级。

**为什么没做**：一是同上（要按角色过滤 / 分段，没做）；二是**没法给出可信的前后对比**——跑测时
WebStorm 自己占着 68% CPU（在索引），同一构建三次 4.3 / 14.0 / 18.0 s。

**从哪里接手**：`docs/SELF-REVIEW.md` §三（未修）里 WebStorm 那条、§四-1 的每元素成本表
（那张表是安静循环量的，可信）；`docs/STACKS.md` jvm 一行。JetBrains 还有一条 REST 在线通道
（档 0），接法见 `docs/STACKS.md` §「App Intents 与 JetBrains REST 的最小接法」——对 JVM 来说
那条可能比优化 AX 更划算。

---

**结论（2026-09-06）：两半都有答案——一半是复测推翻了前提，一半是产品补了「接着读」。**

**① 「30 秒超时」复测不成立，而且当时那个数不是栈的性质。** 同一台机器、同一个 WebStorm、
同一条命令：**291 个节点、470 / 526 ms**，`complete=true`——而且**进程当时正占着 240% CPU**，
不是安静状态。2026-09-03 那次 30 s 超时、`query` 访问 5021 个元素，是**那一刻那扇窗口里
有多少东西**。所以第 15 条要的「可信的前后对比」在这台机器上无法用「同一个 WebStorm 的
两次读」构成——两次之间打开的文件都换了。

**② 真正的缺口是：走到一半停下之后没有下一步。** 原来超时/截断的答案里只有一句
「scope with `path`」，而 `path` 要调用方自己从树里翻——树恰恰是不完整的那一棵。
**已补**：`read_window` 走到一半时返回 `resume`，每条是**一棵没被打开的子树的 `path`**
（不是父节点的 path，父节点传回去会把已经读过的那半棵再读一遍；根节点的 path 是空串，
空串等于「不限定」，最该能续读的那一条反而续不了）外加 `why`（`time` / `max_nodes` /
`max_depth`），另有一段 `resumeNote` 说明怎么用。原样传回 `desktop_read_window {path}`
就接着读，**不必把 `timeout_ms` 往上加去赌一次读完**。
实测：对 WebStorm 用 `max_nodes:30` 起步、按 `resume` 连续读 25 页，一路读得下去。

**③ 于是「read_window 不允许再 30 s 超时」这条要求的实质满足了**：默认预算本来就是 10 s
（30 s 是调用方自己传的），而超时/截断之后现在**一定给得出下一步**。

**④ 按栈的走查策略：没做，理由是量出来不需要。** 见第 8 条 ②——每节点代价在五种栈里
是同一个量级，差别在节点数，而节点数由预算管着。

**⑤ JetBrains REST 通道：能用，但只能问「你是谁」。** 实测（WebStorm 2026.1，2026-09-06）：
`/api/about` 200 并返回 `{"name":"WebStorm 2026.1", …}`，**不弹任何授权框**，IDE 前台不变、
窗口列表不变（前后各查了一次）。而 `/api/`、`/api/file?file=<项目里真实存在的文件>`、
`/api/openFile`、`/api/diff`、`/api/openProject`、`/api/mcp`、`/rest/about`、`/` **全部 404**。
所以它**不是档 0 的动作通道**，接不成「最小通道」——产品现在的用法（`op:"stack"` 只读探测
`/api/about`，不代理任何写接口）已经是它能给的全部。`docs/STACKS.md` 里「对 JVM 来说
REST 可能比优化 AX 更划算」那句话按实测**不成立**，已删。

**断言**：`test/axgeom.mjs` 新增第二·五段——小预算的读会截断（前提）、截断时给出 `resume`
且每条是一棵子树的非空 `path` 加一个可判等的 `why`、**`resume` 里的 path 原样传回就能接着读**
（`scopedToPath` 对得上）、一次读完时**不给** `resume`。

### 10. Catalyst：`read_window` 打崩 helper —— 文档已对齐，代码补了一处漏

**是什么**：`docs/STACKS.md` 正文写「已修（2026-09-03）」并有复测（90 节点、退出码 0），
可同文件的实测表格和 `docs/NO-FOREGROUND-ROUTES.md` 的表格都还写着「待修」。两张表已改。

**代码上确实还漏了一处**（2026-09-05 补）：那次修法声明的是「AX 几何只有 `axPoint` / `axSize`
两个读口，在那里拒掉非有限值」，但 `AXBatch.point` / `.size` 是**第三个读口**且没有那道关，
而 `describeNode` / `rwDescribe` 的 frame 全走它。已补 `axCoordUsable`，见
`docs/AUDIT-2026-09-05.md` §A-4。**对 Weather 复测过了，但复现不出当初的形状**：这台机器上
Weather 窗口只有 15 个节点、0 个缺 frame 的节点。所以这条不变式改由 fixture 守——
`test/fixture/badgeom.swift`（三个永远在的坏节点）+ `test/axgeom.mjs`，四条读法各走一遍。

**从哪里接手**：`docs/STACKS.md` 实测表 catalyst 行；崩了以后先看崩溃报告的栈顶落在哪个属性读上
（`RW_BATCH_ATTRS` 里的九个子列表属性是第一嫌疑）。

---

**结论（2026-09-06）：真实 Catalyst 应用上跑通了，而且当初那个形状复现出来了。**

用产品自己的离线栈判据（`desktop_app {op:"stack", path}`）扫全机，
`catalyst` 12 个 + `catalyst+webkit` 6 个，共 18 个候选。取四个跑
（`docs/experiments/stacks/20260906-catalyst.mjs`，后台拉起、只读、按 pid 收）：

| 应用 | `read_window` | 节点 | 其中没有 frame 的 | `query` | 只要可操作的 | helper 还活着 |
|---|---|---|---|---|---|---|
| Stocks | 168 ms | 17 | 0 | 55 ms / 8 | 27 ms / 8 | 是 |
| Clock | 131 ms | 26 | 0 | 56 ms / 17 | 39 ms / 17 | 是 |
| **Weather** | **536 ms** | **89** | **10** | 145 ms / 81 | 152 ms / 81 | 是 |
| Podcasts | 171 ms | 13 | 0 | 55 ms / 9 | 26 ms / 9 | 是 |

**Weather 那 10 个没有 frame 的节点，正是 2026-09-03 打崩 helper 的那一批**
（`AXPosition` 答 `(+inf,-inf)`）。上一轮写的「本机的 Weather 现在只有 15 个节点、
0 个缺 frame 的节点，复现不出当初那个形状」**不再成立**——那取决于应用有没有把内容加载进来。
所以这条不变式现在**既有 fixture 守、也在真实应用上走过**。

**断言**（`test/axgeom.mjs` 新增第三段，2026-09-06 全绿）：样本由产品的离线栈判据从四个
候选里挑（不写死「Weather 是 Catalyst」这个知识）、后台拉起、等内容进来（上限 12 秒）、
`read_window` 返回而不是打崩 helper、读到一棵有内容的树、**没有 frame 的节点一律带
`offscreen:true`**（关口的下游约定）、`query` 同样通过、**helper 还是同一个进程**
（当初的失败形状是 SIGTRAP，不是一个错误返回）、不是我们拉起的就不收。

### 15. WebStorm 的 query 全量耗时没有可信前后对比

见上面第 9 条（同一件事，从性能角度记在 SELF-REVIEW，从栈角度记在 STACKS）。

---

**结论（2026-09-06）**：和第 9 条同一件事，结论见那里——「可信的前后对比」在这台机器上
构不成（两次读之间 WebStorm 打开的文件换了），而复测本身推翻了「WebStorm 读不完」这个
前提（291 节点 470–526 ms，进程当时 240% CPU）。真正该做的那件事（走到一半给得出
「接着从哪读」）已经做了。

---

## helper 的健壮性与应用解析

helper 自己会不会卡死、会不会留残留、以及「这条命令说的是哪个应用」怎么认。

### 13. ~~`cmdOpen` 按名字解析用 `contains` 兜底~~ 已做（2026-09-06）

**改法**（`helper/main.swift` 的 `resolveAppByName`，`cmdOpen` 和每一条按 `app:` 寻址的命令都走它）：
四档，越松的档越晚——① 大小写敏感的精确（`localizedName` 或 `bundleIdentifier`）；
② 大小写不敏感的精确；③ 大小写不敏感的**前缀**；④ 大小写不敏感的 `contains`。
前两档取第一个是安全的（同一个应用可以有多个实例，名字一样就是同一个应用）。
**后两档要求答案唯一**：按 `bundleIdentifier`（没有就用 `localizedName`）去重之后多于一个就抛
`ambiguous_app`，**带候选列表**，让调用方自己指名。

原来的毛病有两条，`ambiguous_app` 各治一条：`open "Note"` 在装了 Sticky Notes 的机器上命中
Sticky Notes（`contains` 多命中时「第一个」由进程表的顺序决定，不由用户的意图决定），
而且调用方**看不出**自己被兜底了——返回体和精确命中一模一样。

**断言**：新套件 `test/procstate.mjs`（后台安全，已加进 `scripts/test.sh` 的 `BG_SUITES`），
两个不同可执行名的 fixture 副本（`aom-fixture-b` / `aom-fixture-c`，名字里共有 `aom-fixture-` 一段）：
精确命中那一个不被同前缀的截胡；大小写不敏感的精确照样命中；`aom-fixture-` 前缀命中两个 →
`ambiguous_app` 且候选里两个都列出来；`fixture-` contains 命中两个 → 同样是 `ambiguous_app`；
`fixture-b` 只命中一个时**仍然可用**（不是把子串匹配整个砍掉）；一个都不命中时还是原来那句
`no running application matching`。受影响套件单跑全绿。

<details><summary>原文</summary>

**是什么**：`open "Note"` 可能命中 "Sticky Notes"。
**为什么没做**：已有行为，改了会动测试对名字的假设。只记下。
**从哪里接手**：`helper/main.swift` 的 `cmdOpen`；`docs/SELF-REVIEW.md` §三第 4 条。

</details>

### 14. ~~`resolveApp` 每条命令读一次 `config.json`~~ 已判定不做，数字在这里（2026-09-06）

原来只写着「量了一下，量级远低于任何一次 AX 往返」而没有数。补上（本机 macOS 14.5，
实验脚本 `docs/experiments/no-foreground/20260906-configread.swift`，各 2000 / 200 次）：

| 量的是什么 | 中位 | p90 | 最大 |
|---|---|---|---|
| `config.json` 读一次 + 解析 + 取三个字段（本机真实配置，3 字节 `{}`） | **9.5 µs** | 11.0 µs | 184 µs |
| 同上，但配置是 877 字节（`mode` + 20 条 allow + 10 条 deny，一个用得挺重的用户的样子） | **37.5 µs** | 41.4 µs | 255 µs |
| **一次 AX 往返**（`AXUIElementCopyAttributeValue` 读前台应用的 `AXRole`） | **26.8 µs** | 31.4 µs | **29.5 ms** |
| 一层走查（1 次 `AXWindows` + 每个孩子一次 7 属性批读） | **327 µs**（1 个孩子） | | |

**结论不变，现在有数**：真实配置下这次读是**一次 AX 属性读的三分之一**、一次最小走查的
1/35，而一条真实命令要做的 AX 往返是几十到上百次（`query` 走一整棵树）。加缓存能省下的
在 0.1% 量级，换来的是一条新的失效方式——手改配置不重启不生效，而「改完就生效」是这个文件
现在的一条明确性质（`configAppConsent` 的注释里写着 fresh each call so hand-edits work
without restart）。所以**不加缓存**，这条到此为止。

<details><summary>原文</summary>

**为什么没做**：量了一下，量级远低于任何一次 AX 往返，**不值得加缓存**。这条是「已判定不做」，
留着是免得下次有人重新量一遍。
**从哪里接手**：`helper/main.swift` 的 `configAppConsent`；`docs/SELF-REVIEW.md` §三第 5 条。

</details>

### 17. ~~`processIsGone` 把「卡在退出半路」的进程算成活着（§3）~~ 已做（2026-09-06）

**加了第二判据**（`helper/main.swift` 的 `processIsGone` / 新的 `processIsExiting`）：
`kill(pid, 0)` 说「在」的时候再问一次内核的进程表——
`proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, …)`。命中任意一条就是「没了」：
返回 **0 且 `errno == ESRCH`**（僵尸走这条）、`pbsi_status == SZOMB`、
或 `pbsi_flags & PROC_FLAG_INEXIT`（值 4，"process is working its way in exit()"，也就是 `ps` 那个 `E`）。
别的失败（权限、接口变了）**不**当作「没了」——那是查不出来，不是答案，退回 `kill` 的答案，
也就是今天的行为。

**方向仍然是安全的**：这一条只让判据更容易说「没了」，而且只在内核明确说它在退出时。

**实测**（`docs/experiments/no-foreground/20260906-zombie.c` + 测试钩子 `test_zombie_probe`）：
`fork` 出的子进程 `_exit(0)` 之后没人 `wait`，`kill(pid,0)` 返回 **0**（老判据：还活着），
而 `proc_pidinfo` 返回 **0 / errno=ESRCH**，产品因此答 `processIsGone: true`。
**本机此刻真有四个长命僵尸**——`ps` 里 34315（3 天 15 小时）、66777（1 天）、69726、70657，
`kill(pid,0)` 对它们全部返回 0：这不是理论边角，是这台机器上一直存在的四条错判。

**`UE` 那一半怎么办**：按需造不出来（要一个卡在不可中断内核等待的驱动，本机此刻
`ps -Ao stat | grep -c E` 是 0），但它和僵尸走的是**同一次读**，所以僵尸这一条同时证明了
这条读法在本机可用且被产品采信；`PROC_FLAG_INEXIT` 就在同一个结构体的同一次返回里。
探针还会把此刻机器上处于退出流程 / 僵尸态的 pid 一并报出来，红的时候自带现场。

**断言**：`test/procstate.mjs`（僵尸：老判据说活着 / 新判据认出 ESRCH / `processIsGone` 答没了 /
探针不留残留）。写钩子 `test_zombie_probe` 只在 `AGENT_ON_MAC_TEST_HOOKS=1` 下存在，
`posix_spawn` 一个立刻退出的 `/usr/bin/true` 且不 wait，取完样自己 `waitpid` 收掉。

<details><summary>原文</summary>

**是什么**：存活判据问内核（`kill(pid, 0)`，`EPERM` 也算在），因为进程表会对活着的进程返回 nil。
代价在另一头：状态为 `UE` 的进程（已在退出流程、卡在不可中断等待）`kill(pid, 0)` 仍返回 0，
被判成「还在」。本机实测存在这种进程（七个，卡了 26 小时），不是理论边角。
**为什么没做**：这个方向的失手是**安全的**——只会让一条记录多留一会儿，不会让闸门放行、也不会
摘掉活着的应用的锁。
**从哪里接手**：`helper/main.swift` 的 `processIsGone`；真要清就要加第二个来源（比对
`proc_pidpath` 与记录里的可执行文件，或给注册项加时效上限）。`docs/OPEN-FLAKES.md` §3 第 3 条。

</details>

### 19. ~~协调点的条目里没有「这是谁」，只有 pid~~ 已做（2026-09-06）

**归属在 helper 这一侧对上，协调点文件一个字段都没加。** 那个文件是**会话级共享**的，
往里写应用名就等于让每个 agent 会话读得到别人在操作什么——这一条不变。

`frontGate.statusFields()` 新增两样：
- `frontGateBlockedApps`：`frontGateBlocked` 里每个 pid 配上「这是谁」。名字从**本会话自己那份
  SharedState**（`agents/<session>.json` 里 helperPid == 本进程的那一条）取，取不到再退到进程表，
  两种来路用 `from:"this session" | "process table"` 分开。走文件而不是内存里的 `overlays.locks`：
  这个函数会被 status 从 stdin 线程调用，而锁那份是主线程的东西；文件这一份任何线程读都安全，
  而且**就是菜单栏面板读的同一份**。
- `frontGateOthersBlocked`：别的 agent 会话此刻在挡**几个** pid。**恒在**（0 也报），
  这样「没有别人」和「这一版不报这个字段」在结果里分得开。名字一个不给。

于是面板要显示「本会话正在挡：<应用名>」拿的就是第一条，「其它 agent 会话」拿的是第二条——
两边读的都是同一份 `SharedState`，不需要新的信息通道。

**断言**：`test/frontgate.mjs` 整套（`statusFields` 的输出在第 8 节被逐条核对，
`frontGateBlockedApps` 与 `frontGateOthersBlocked` 随 status 一起打印）。

<details><summary>原文</summary>

**是什么**：`~/.agent-on-mac/front-gate/hosts.json` 每条只有 `{helper, blocked[], at}`。
一个卡住的 helper 把某个 pid 挡了 3 秒，用户看到的是「这个应用点不动」，而没有任何地方
能告诉他是哪个 agent 会话在挡。

**为什么没做**：故意的——这个文件是**会话级共享**的，写进应用名 / 会话标题就等于让每个
agent 会话读得到别人的工作内容。菜单栏面板已经按会话各自公布「我在操作什么」
（`agents/<session>.json`），那条路上有同意与归属，这里没有。

**从哪里接手**：要做的话不是往这个文件里加字段，而是让面板把「此刻名单里被挡的 pid」和
它自己那份 `SharedState` 对上——`helper/main.swift` 的 `menuNeedsUpdate` + `statusFields()`
里已有的 `frontGateBlocked`。

</details>

### 32. ~~helper 对 SIGTERM 可能毫无反应，并把整跑卡死~~ 已修（2026-09-05 晚）

（原属：六、偶发红）

**是什么**：`helper/main.swift` 的信号处理器里三件收尾（`frontGate.releaseImmediately()`
分配 CFArray、`stage.retire()` / `shared.retire()` 取锁写文件）**一件都不是
async-signal-safe**。被信号打断的线程正握着 malloc 锁时，收尾死锁在处理器里，helper 于是
活过 SIGTERM——键盘 tap 还装着，README 里「杀掉 helper 就能拿回键盘」那句作废。
它被 launchd 收养之后还握着套件的 stderr 管道，`tee` 永远等不到 EOF，
`scripts/test.sh` 静默卡死在两个套件之间（全量第四遍实测，`lsof` 取证见 OPEN-FLAKES）。

**修法**：处理器开头 `signal(SIGALRM, SIG_DFL); alarm(2)`——两个都是 async-signal-safe 的，
收尾自带 2 秒时限，做不完由内核收尾。闸门宿主的处理器同样加了一份。
`scripts/test.sh` 也不再用 `| tee`（改成先写文件再 `cat`），这样一个泄漏的文件描述符
再也卡不住整跑。实测：修后 `kill -TERM` 之后 **0.28 s** 退出。

**边界说清楚**：这条**没有**证明死锁本身消失了，只保证「收尾卡住」不再能让进程活着。
真要根治，收尾里那三件事得改成 async-signal-safe 的写法（预分配好的缓冲 + `write(2)`），
那是一次单独的改动。

### 35. ~~第 32 条的残留：信号处理器里的三件收尾不是 async-signal-safe~~ 已做（2026-09-06）

第 32 条修的是「收尾卡住不再能让进程活着」（`alarm(2)` 兜底），并且当时就写明了边界：
**它没有证明死锁消失，只保证进程会退出**。这一条把收尾本身换成安全的形状，
`alarm(2)` 从「唯一的保证」退回「最后一道」。处理器里现在**只有**
`write(2)` / `unlink(2)` / `_exit(2)`：

- **闸门**：不在处理器里调 LaunchServices，而是往闸门宿主的管道里 `write(2)` 一行 `release`。
  裸 fd 存在文件级的 `frontGateHostWriteFd`（`FileHandle.write` 不是 async-signal-safe）。
  名单的每一次写入本来就由宿主做，撤闸也归它，50ms 一拍；宿主已经不在时还有它自己的
  「父进程没了」兜底和下次启动的兜底 ①。
- **共享状态文件**：路径预先 `strdup` 进一块定长扁平缓冲（`sigSafeSetPaths`，`publish()` 每次刷新），
  处理器里只 `unlink`。**不能**从处理器里读 Swift 的 `[String]` 或 `URL`——那会碰 ARC。
  先清零再填、填完再涨计数：处理器随时可能在中间打断，宁可这一刻少 unlink 一个文件
  （留下的注册文件会被 `everything()` 的过期清扫收掉，判据是 pid 没了），也不能让它读到半个路径。
- **舞台**：搬回窗口在处理器里做不了（AX 往返、取锁）。改由「舞台宿主是子进程」这条既有性质
  承担：helper 一走它就走，虚拟显示器随之消失（实测 302ms），窗口由系统重新安置。

**代价说清楚**：信号退出时窗口不再被搬回原来的 frame。正常退出路径（`atexit`）照旧搬。
换来的是「收尾一定发生」而不是「收尾可能死锁、由闹钟把进程打掉」。

**实测（malloc 压力下连发 SIGTERM）**：`docs/experiments/no-foreground/20260906-sigterm-pressure.mjs`
——每轮起一个 helper，不等回话地连发 `overview` / `apps`（这个进程里最重的分配路径），
随机时刻 SIGTERM，量退出时间、闸门名单、状态文件。两跑共 **350 次**：

| | 200 次那跑 | 150 次那跑 |
|---|---|---|
| 退出时间 | min 9 / p50 11 / p90 12 / p99 12 / max 13 ms | min 9 / p50 11 / p90 11 / p99 27 / max 111 ms |
| 6 秒内没退出 | 0 | 0 |
| 1 秒内名单没清干净 | 1 | 0 |
| 处理器漏掉的状态文件 | 0 | 0 |

那 1 次名单没清干净的没抓到现场（第二跑加了取证之后 150 次一次都没再出现），所以只报数字，
不写因果。

---

---

## 跑测仪器与偶发红

跑测本身的可信度：仪器会不会把自己的失手算到产品头上、跳过会不会伪装成绿、残留会不会串味。

### 16. ~~Escape 走不到应用（§1）—— 取证已装，根因仍未知（2026-09-05）~~ 根因查清了（2026-09-06）

**答案：键没有丢，它被派给了别的应用。**

定向复现 120 次（`docs/experiments/no-foreground/20260906-escape-loop.mjs`，条件和 takeover
那一段逐字相同：fixture 被托管、键盘阻断开着、fixture 在前台、`aom-listen` 全程挂着、
Escape 按用户路径投）：**113 次到达、5 次被护栏拒投、2 次没到达、产品吞掉 0 次**。
两次没到达的分类**完全一致**——尾部记录器里那一发就在，而系统打算把它派给的是 **Finder**：

```
1788657271.318 t=10 code=53 flags=0x0 userData=0 target=652 front=Finder
1788657271.333 t=11 code=53 flags=0x0 userData=0 target=652 front=Finder
```

（652 = Finder；`t=10/11` 是 keyDown / keyUp 两发，同一个目标。）

**这不是产品缺陷，是注入路径本身关不上的一道缝。** `aom-hidkey --expect-front <名字>` 在
**投递那一刻**查前台，而窗口服务器决定把事件派给谁是再晚一点的事；被托管的应用还在被闸门挡着、
被守卫往回还，随时可能在这几微秒里丢掉前台。`test/lib/client.mjs` 的 expect-front 注释里早就
写过同一条缝——**一发注入的 Escape 就是这么打到跑测终端上的**，只是当时没把它和这条红连起来。

**断言怎么改的**（`test/takeover.mjs` 的 `classifyEscape`）：失败时先分类。
`TARGET-IS-SOMEONE-ELSE` 且被吞计数为 0 → **跳过并说明**（拦截器放行了，键去了哪由前台在
那一微秒的归属决定，跟键盘阻断无关）；另外两种分类照旧红——它们才是产品的事。
落盘的证据文件里也直接写着分类那一行，不让读的人自己推。

**「下一次红自动留证」这条机制本身也验过了。** 新增测试缝 `AGENT_ON_MAC_TEST_SEAM_EAT_ESCAPE=1`
（`keyTapCallback` 里，只在这个环境变量下存在）人为吞掉一发 Escape，然后跑 takeover：
断言**红了**（不是静默跳过）、证据**落盘了**
（`test/results/escape-not-delivered-2026-09-06T01-17-54-207Z.log`）、**分类正确**——
`NOT-IN-RECORD —— 记录里根本没有这一发。它在产品的 tap 或更早就没了`，
因为我们的 tap 吃掉了它，挂在后面的记录器当然看不见。红的那一行也带着 `派送分类=NOT-IN-RECORD`。

**单跑**：`takeover` 66 条断言、0 失败、0 跳过。

<details><summary>原文</summary>

**是什么**：`takeover` 套件里，Escape 投出去了、经过我们的 tap **没被吞**（`userBlocked` +0）、
fixture 全程在前台，但应用始终没收到。丢在**产品下游**。合计 104 次同条件定向注入一次都没
复现（六个假设已逐条实测排除，见 `docs/OPEN-FLAKES.md` §1 的表——**排除项是最贵的部分，
不要重走**）。

**这一轮做的：把「下一次红」变成有证据的一次。**
- 新增 `test/fixture/listen.swift` → `bin/aom-listen <秒数> [文件]`：一个**独立的、只听不拦**的
  会话级 tap，挂在 `.tailAppendEventTap`（排在产品的 tap **后面**），用
  `.cgAnnotatedSessionEventTap` 取 `eventTargetUnixProcessID`——也就是**系统打算把这一发派给谁**。
  实测可用：`aom-hidkey bump` 一发 Shift，记录里两行 `t=12 code=56 … target=652 front=Finder`。
- `test/takeover.mjs` 的 Escape 段在**投第一发之前**起它（tap 记不了过去），失败时把
  投递前后各 2s 的完整事件流 + 整段记录里所有 `code=53` 落到
  `test/results/escape-not-delivered-<时间>.log`，绿的时候一行都不留。记录器按 pid 收。
- 三种结果各指向不同的代码，写在文件头里：**记录里有这一发且 target 是 fixture** → 丢在派送口
  之后；**target 是别人** → 派送口给错了；**记录里根本没有** → 丢在产品的 tap 或更早。

**fixture 侧「还有没有别的消费者」——查过了，没有。**
`test/fixture/FixtureApp.swift` 里只有两个 `NSEvent.addLocalMonitorForEvents`：一个
`[.leftMouseDown, .scrollWheel]`，一个 `[.keyDown]`（只在 `regularMode` 下注册），
两者掩码不相交，注册顺序不可能互相吃掉。**没有** `NSApplication.sendEvent` 重写、没有
`performKeyEquivalent` 重写、没有自定义 `NSApplication` 子类（`blindwindows` 那个 `BlindApp`
是另一个 fixture 的，只重写无障碍属性，不碰事件）。所以「fixture 自己把 Escape 吃了」这条
可以按**排除**处理——但它是**读代码**得出的，不是实测，所以记在这里而不是 §1 那张实测表里。

**顺带纠一条口径**：takeover 的 Escape **不是**按 pid 投的，是
`postUserEvent("code 53", "aom-fixture")` → `aom-hidkey` → `.cghidEventTap`，也就是
**系统级**注入；护栏是 `--expect-front aom-fixture`（投递那一刻前台不是 fixture 就 exit 2、
什么都不投）。本机记忆里「跑测泄露的 Escape 打到 Claude 桌面端」正是这条路——护栏是后加的。

**从哪里接手**：下一次这条红出现时，先读 `test/results/escape-not-delivered-*.log`。

</details>

### 20. ~~`tapstall` 的 long-stall 断言：堵塞期间保不住前台，稳定跳过~~ 已做，0 跳过（2026-09-06）

**走的是两条路里的第二条：不看键落没落进输入框，直接问产品自己。**

新的只读钩子 `test_tap_decide`（`AGENT_ON_MAC_TEST_HOOKS=1` 才在，MCP 面上没有这个名字）：
构造一发 keyDown，走一遍**真正的 tap 回调**（`keyTapCallback`），返回它**会不会吞**——
不投递到任何地方。走回调本身而不是把判据抄一遍：抄一遍就成了两份会走形的规则，
而走形的那一半正好是「跑测说没事、产品在吞」。同时报 `snapshotAgeMs`（阻断快照有多旧，
`shouldSuppressKey` 的失效判据就是它超过 2 秒）和 tap 侧计数的增量。

**前台在这条断言里只用来建立前置条件。** 这一点要说准：`publishBlockSnapshot` 只在被锁的应用
就是前台时才把 `blockedPid` 填进快照，所以前置条件确实要前台。但填好之后 `shouldSuppressKey`
读的只有那份快照（有没有 `blockedPid`、快照新不新鲜），**跟那一刻谁在前台无关**——
而这条断言要验的正是「快照过期之后自己松开」，那发生在堵塞中途，那时前台早就被守卫还回去了。
原来的验法要在**堵塞中途**投一发真按键并要求 fixture 那时还在前台，而堵着的正是同一个 helper，
`ensureFront()` 走不通，`--expect-front` 于是拒投——三次实测都稳定跳过。

**断言现在有三条**（`test/tapstall.mjs` 第 2 段）：
① 前提——锁在、快照新鲜时产品会吞（`swallowed:true, snapshotAgeMs<2000`）；
② `a wedged helper releases the keyboard instead of holding it`——堵 4.5 秒、等过 2 秒新鲜期，
`swallowed:false && snapshotAgeMs>=2000`；
③ **新加的**：堵塞结束、主线程重新发布快照之后**阻断自己恢复**。原来那条到「松开」就结束了，
于是「松开之后再也不阻断」和「松开之后恢复」是同一个绿——而前者是把整层保护关掉。

**单跑结果：`tapstall` 8 条断言、0 失败、0 跳过**（原来稳定 1 跳过）。

<details><summary>原文</summary>

**是什么**：这条断言要的是「helper 主线程被堵 4.5 秒、在第 2.8 秒投一发键，看键盘拦截
有没有过了 2 秒的时效自己松开」。而 `noteAgentActivation` 的窗口是 **2 秒**：第 2.8 秒
那一刻，毫秒级守卫已经把前台还给用户的应用了，`aom-hidkey --expect-front` 于是拒投，
整条用例跳过（措辞 `guard refused (front changed at the moment of posting)`）。
堵着的正是同一个 helper，所以**堵塞期间没法再要一次前台**——`ensureFront()` 那条路走不通。

**为什么没做**：三次实测（两次单跑 + 一次全量）都稳定跳过，不是偶发；但要真的验它需要
一条**不经 helper 主线程**的「保持前台」通道（例如让守卫在某个测试缝下暂时不还回、或者
第二个 helper 替它 activate），那是一个要单独决定的口子——「让守卫别还前台」的缝，
用错地方就是把这一整层保护关掉。

**从哪里接手**：`test/tapstall.mjs` 的第 2 段（`long-stall assertion`）与它上面的
`ensureFront()`；`helper/main.swift` 的 `noteAgentActivation`（2s 窗口）与 `FrontGuard`。
另一条路是把断言改成不依赖前台的形式——直接读 `test_tap_diag` 的吞掉计数，而不是看键
落没落进输入框；那样就不需要投一发真的 HID 事件。

</details>

---

### 21. ~~`continuity` 的「覆盖层重新出现」偶发红，只在全量里复现~~ 定向复现 60 次没再现，两条路径各加了一条确定性断言（2026-09-06）

**定向复现**（`docs/experiments/no-foreground/20260906-continuity-loop.mjs`）：把重启段循环
**60 次**，全程配负载（4 根 CPU 火 + 一条进程启停风暴，负载进程**按 pid 收**、不留空转）。
每轮：`hold` → 菜单栏按「接管」→ 杀掉 MCP server → 起新的 → fixture 自己上前台 → 等覆盖层回来。

**60/60 干净。** 覆盖层回来的耗时 **min 452 / 中位 485 / max 658 ms**；
helper 自己的窗口数**每一轮都恰好是 2**（scrim + chip）。所以这条在**这台机器上、这个形状的
负载下不可复现**——和之前「单跑 10 次 + 进程启停风暴下 4 次都干净」一致，它要全量那个环境。

**两条路径各加了一条确定性断言**（`test/continuity.mjs`），这是真正的交付：
原来只有一条读 `lock_status` 的断言，而它把两件事压成了同一个答案——覆盖层的窗口**没建出来**，
和建了但**没被发布**。这两种指向完全不同的代码（`restoreLocks` → `overlays.lock()`
vs `overlays.updateTap()` / `SharedState.publish`），只看 `lock_status` 分不开——那正是这条红
两次都没能定因的原因。现在：

- **按 pid** 问一次窗口服务器：`desktop_app {op:"windows", pid:<自己那个 helper>}` 至少 1 扇窗。
  按 pid 不按名字：`axd` 这个名字在这台机器上有歧义（第 33 条那次事故）。
- 原来那条 `lock_status` 里有 `chip`/`scrim` 的断言保留。

红了的话，两条的组合直接说出是哪一层：窗口在而 `lock_status` 没有 → 发布那一段；
窗口不在 → 没建出来。

**单跑**：`continuity` 9 条断言、0 失败、0 跳过。

**顺带记一条产品行为**（复现脚本第一版被它绊住）：一轮结束时应用停在「用户接管」态，
下一轮的 `hold` 会被 `takeover_by_user` 拒——`release` 在接管期间同样被拒。这是设计：
要继续得显式 `hold {reclaim:true}`，而那正是用户在聊天里说「继续」之后 agent 该做的事。

<details><summary>原文</summary>

**是什么**：MCP server 重启之后锁被还原了（`mode:"user"`、`keyboard:true` 都在），但
`chip`/`scrim` 两个覆盖层矩形**等满 6 秒仍然没有出现**。九遍全量里出现两次（第七、第九遍）；
同一份判据**单跑 10 次干净、进程启停风暴下再 4 次也干净**——所以它要全量那个环境才复现，
不是还原路径本身的确定性 bug。

**为什么没做**：没有取到能定因的现场。两种可能指向完全不同的代码：覆盖层的窗口**没建出来**，
还是建了但**没被发布到 status 里**。用户侧的后果是真的——没有「接管」按钮，人就没法收回控制。

**从哪里接手**：失败点已经装了取证（`test/continuity.mjs`：按 pid 读一次 **自己那个 helper**
的窗口列表，再隔 1.5 秒重读一次 `lock_status`）。下一次红先看这两样：
窗口列表是空的 → 没建出来，去 `helper/main.swift` 的 `restoreLocks` → `overlays.lock()`；
窗口在而 `lock_status` 里没有 → 发布那一段（`overlays.updateTap()` / `SharedState.publish`）。

</details>

---

### 26. ~~`machineIdle()` 分不清人和自己（§3）~~ 已做（2026-09-05）

（原属：六、偶发红（`docs/OPEN-FLAKES.md`））


**做法**：把「我们自己最后一次往 HID 流投了什么」从**进程内存**挪到一份**跨进程共享**的
记录里，两个二进制都写、都读：

- `helper/main.swift` 新增 `InjectMarker`（`noteOwnInjection()` 里折叠一次，节流 100ms），
  记录只有两个时间戳：`at`（任何一个 agent-on-mac 进程最后一次往 HID 流投事件的时刻）和
  `humanAt`（据此推算的、**人**最后一次输入的时刻）。折叠规则和产品早就在用的那条一样：
  `inputAt = now − hidSeconds`，`inputAt > at + 0.25` → 这一发不是我们投的 → `humanAt = inputAt`，
  否则沿用上一次的值。
- `health` 新增只读的 `idle: {hidSeconds, sinceSelfInjectSeconds, userIdleSeconds}`。
  `userIdleSeconds` 就是「扣掉自己注入之后的空闲」。
- `test/fixture/hidkey.swift` 是同一份记录的另一个写者与读者（投之前折一次、`atexit` 再折
  一次），新增 `aom-hidkey useridle`。
- `test/lib/client.mjs` 的 `machineIdle()` 从读 `idle` 改成读 `useridle`；
  新增导出 `userIdleSeconds()`。`waitMachineIdle` 走同一条。

**为什么记录在 home 下（`~/.agent-on-mac/last-inject.json`，0600）而不跟
`AGENT_ON_MAC_STATE_DIR` 走**：`takeover` 这类套件会隔离自己的状态目录，而这条记录要解决的
恰恰是**跨套件**的串味——跟着隔离走就等于没记。

**没有任何闸门读它**：产品的判定（`humanActiveRecently`）仍然只用进程内的 `lastOwnInjection`，
所以这个文件被谁改了也不会让闸门放行。失守方向也是安全的：记录缺失或读不出时，
`useridle` 退化成 `idle`，也就是今天的行为（多跳过，不会多跑）。

**实测**：`aom-hidkey nudge` 之后 `idle=1.1s`（原始计数被自己的注入顶到 0）而
`useridle=84.7s`；三秒后 `idle=4.1 / useridle=87.7`。helper 侧同一时刻
`{"hidSeconds":72.7,"sinceSelfInjectSeconds":72.7,"userIdleSeconds":156.3}`。

### 27. ~~机器上的环境残留（§3）~~ 前置检查已落地（2026-09-05）

（原属：六、偶发红（`docs/OPEN-FLAKES.md`））


`scripts/test.sh` 的 PREFLIGHT 加了两段：

- **第 4 段（红并停跑）**：扫真实的 `${AGENT_ON_MAC_STATE_DIR:-~/.agent-on-mac}/config.json`，
  任何名单里出现 `aom-` 前缀的条目就打印路径 + 命中的键路径 + 为什么危险（`deny → allow
  直接放行 → 会话授权 → 询问`，一条 allow 抢在测试缝前面短路整个闸门），`exit 4`，什么都不跑。
  判据是「`aom-` 前缀出现在配置的任何字符串里」——所有 fixture 都叫 `aom-*`，没有任何真实
  应用叫这个名字。**只报不改**：真实配置属于用户，跑测脚本无权改写它。
  实测：造一份带 `app_consent.allow: ["aom-fixture"]` 的配置，命中并打印
  `app_consent.allow: aom-fixture`；本机现在的 `config.json` 是 `{}`，不命中。
- **第 5 段（只报，不阻断）**：列出 `ppid=1` 的遗留 `axd` / `aom-*`，带进程状态。文案写明
  `stat` 里带 `E` 的（如 `UE`）已经在退出流程中且卡在不可中断的内核等待，**SIGKILL 无效**，
  只能等或重启，而那种状态下它们不再执行代码；其余的可以 kill 掉再跑。
  不阻断是因为杀不掉的那部分本来也修不了，拦着不跑等于永远不跑。
  实测：本机此刻没有这类进程，检查静默通过；awk 的路径切分单独验过（`ppid=1` 的行能正确
  取到完整路径）。

---

### 28. ~~`test/keyhold.mjs` 第二轮（扣住上限）在特定条件下必 SKIP~~ 换了主张（2026-09-05）

（原属：七、测试）


**原来**：第二轮验的是**时间**上限（把扣住上限调到 50ms、还回延后 150ms，落地时已超时），
而它依赖一次真实的前台翻转——用户停在全屏 Space、fixture 走两段式激活时，翻转守卫按边界三
（人在动就不抢）放行，没有可扣的键，只能 SKIP。

**现在**：改成对**条数上限**直接取样。
- helper 新增只读命令 `test_heldkeys`（`HeldKeys.snapshot()`）：
  `{queued, cap, maxHoldMs, holdingPid, holdingForMs, heldTotal, replayedTotal, droppedTotal}`。
  纯读，不改任何状态；和其它测试钩子一样要 `AGENT_ON_MAC_TEST_HOOKS=1`。
- `aom-hidkey burst <n>`：一个进程里投 n 个成对的 Shift（间隔 1ms，绝不留按住的修饰键）。
  逐发投不行——每发起一个进程要 50–80ms，还回窗口只有一两百毫秒，进程启动就把窗口吃光了。
- 断言：一个还回窗口里塞 `cap+2` 个键 → tap 全看见（`delta.heldKey >= cap+2`），产品**恰好**
  扣住 `cap` 个、其余进 `droppedKeys`，窗口结束后 `queued` 回到 0。`cap` 从 helper 读，
  不写死在测试里。

**残留的依赖（诚实写在这里）**：翻转本身仍然要真的发生——`beginRestore` 只在守卫决定还回的
那一刻发布，而**只读命令造不出这个状态**（造得出的那种命令是写钩子，而当时 helper
只加只读命令）。缓解是：边界三放行不再等于放弃，**最多试三次**，三次都撞上才 SKIP。
要彻底去掉这个依赖，需要一条写钩子（例如 `test_hold_keys{pid,ms}` 直接把 `HeldKeys` 置于
扣住态），值得单独决定要不要加。

**当时只验到零件**：`keyhold` 是必须占前台的套件，那次收口没跑前台套件（用户在用机器）。
验到的是 `test_heldkeys` 在带钩子时答 `{"cap":64,"maxHoldMs":500,"queued":0,…}`、不带钩子时答
`test hooks are not enabled`；`aom-hidkey burst` 编译并按数返回。**端到端已经补上**：见第 36 条
（写钩子 `test_hold_keys` 直接置扣住态，两条断言在全量里 0 跳过跑过）。

### 30. ~~跑测按名字 pkill，会打死别的会话的进程~~ 已修（2026-09-05 晚）

（原属：七、测试）

**是什么**：全仓 40 处 `pkill`。最重的一条是 `test/reach.mjs` 的 `pkill -f 'axd'`——它会打死
这台机器上**每一个** helper，包括别的 agent 会话正在用的 `~/.agent-on-mac/runtime/bin/axd`；
其余按名字杀 `aom-fixture` / `aom-provoke` / `aom-fsample` 的，会打死别人正在托管的 fixture
和并行另一跑的采样器（实测：fixture 在风暴第 7 秒收到 `SIGNAL 15`，报出来是「无痕自退」，
查半天像产品缺陷；采样器被杀之后一整段判据成 NaN）。

**修法**：判据只剩两条，实现集中在 `test/lib/procs.mjs` 一处（shell 与 node 两侧共用）：
- `killPid(pid, label, proc)`——自己 spawn 的按 pid 收，用 exit 事件而不是 `kill(pid,0)`
  判存活（僵尸对 `kill(pid,0)` 照样返回 0）。
- `reapOrphans(names)`——**只收孤儿**：basename 在名单里、路径形如 `<检出>/bin/<名字>`、
  且 **`ppid == 1`**。`axd` 永不在收割范围内。
- `helperPidOf(client)`——`mcp/server.mjs` 把 axd 作为直接子进程 spawn，`pgrep -P` 就是答案；
  reach 的「重启 helper」用例改成只杀自己那一个，并把「问得出 pid」本身变成一条断言。

`scripts/test.sh` 的套件间 `cleanup()` 改成调同一个 CLI（`node test/lib/procs.mjs reap …`），
PREFLIGHT 第 3 段的 awk 加上 `$2 == 1`。收工核对：`grep -rn "pkill\|killall" test/ scripts/`
只剩注释里的历史说明，一处可执行的都没有。

### 31. ~~前台类套件的前置条件会静默失效（fixture 拿不到 / 留不住前台）~~ 已修（2026-09-05 晚）

（原属：七、测试）

**是什么**：合并之后的第一遍全量跑，8 条跳过里 7 条同源——`takeover` 2 条、`tapstall` 2 条、
`intercept` 1 条、`keyhold` 2 条，措辞各不相同，说的都是「fixture 拿不到或留不住前台」。
两条根因都是产品按设计在工作：`noteAgentActivation` 的窗口只有 **2 秒**（过期后毫秒级守卫
就把前台还给用户的应用），以及闸门让**应用自抢前台**根本不成立。

**改法**：`takeover` 投完 Escape 之后先 `waitFront()`；`tapstall` 抽出 `ensureFront()` 并在
churn 段、long-stall 段各重新要一次；`intercept` 的单次 activate 改成重试循环，节流窗之后
再要一次；`keyhold` 整套跑在 `AGENT_ON_MAC_TEST_FRONT_GATE=off` 下（理由与 `focus` 逐字相同）。
修后单跑：keyhold 0 跳过（原 2）、takeover 0 跳过（原 2）、intercept 0 跳过（原 1）。
`tapstall` 的 long-stall 仍然跳过，见未完成第 20 条。细节与现场在 `docs/OPEN-FLAKES.md`。

### 33. ~~跑测按名字寻址 `axd`，读到的是别的会话的 helper~~ 已修（2026-09-05 晚）

（原属：七、测试）

**是什么**：`test/intercept.mjs` 的 `hintNodes()` 写的是 `desktop_query {app:"axd"}`。
**`axd` 这个名字在这台机器上有歧义**：可以同时跑好几个 helper（别的 agent 会话一个、
`~/.agent-on-mac/runtime/bin/axd` 一个），名字解析拿到的是进程表先给出来的那一个。
读到别人的 helper，它身上本来就没有覆盖层，于是断言读回 `[]`——连一直在的那颗「接管」
按钮都没有。全量第九遍红在这里。

**这和第 28 条「按名字 pkill」是同一类错**：按名字寻址别人的进程。

**修法**：按**自己的** helper pid（`desktop_app {op:"status"}` 的 `pid`）查询；
`test/continuity.mjs` 新加的取证查询一并改成按 pid。全仓 `grep 'app: "axd"'` 只剩注释。
顺带把那条判据从「读一次」改成「等它出现，上限 4 秒」——提示是异步画上去的。
实测：机器上另有一个别的会话的 helper 时，改前连续两次 `[]`，改后 `all passed`。

### 34. ~~`keyhold` 的上限断言把「仪器没投进去的键」算到产品头上~~ 已修（2026-09-06）

（原属：七、测试）

**是什么**：`aom-hidkey burst 66` 在一个进程里投 66 个 Shift，而还回窗口只有 250 ms。
机器忙的时候尾巴落在窗口之后，tap 只看见 57 个；产品收到 57 个、扣了 57、丢了 0——
**正确行为**，却被报成「没扣满上限 64」。全量第十一遍红在这里。

**修法**：「整串落在窗口里」是断言的**前提**。`delta.heldKey < cap+2` 时按「这一次没造出
前提」重试（与「没造出还回窗口」同一条路，最多三次），三次都不成才跳过并带实测数字。
落进去的那一轮断言一字未改。单跑复验 `all passed`。

### 36. ~~第 28 条的残留：keyhold 的上限断言仍然依赖一次真实的前台翻转~~ 已做，0 跳过（2026-09-06）

第 28 条把断言从「时间上限」换成「条数上限」，但留了一条依赖：`beginRestore` 只在守卫**决定
还回**的那一刻发布，而那要求先发生一次真实的前台翻转。用户停在全屏 Space、fixture 走两段式
激活时，翻转守卫按边界三（人在动就不抢）放行，那一轮就没有可扣的键；「最多试三次」只是把
撞运气重复三遍。

**改法**：写钩子 `test_hold_keys{pid,ms}`（`AGENT_ON_MAC_TEST_HOOKS=1` 才在，MCP 面上没有这个
名字）直接把 `HeldKeys` 置成扣住态若干毫秒（上限 2s，到点自己松手）。上限是这个类**自己的**
主张，不该靠另一层的偶发状态才验得到。扣住态下 tap 对每一发键都 `return nil`（吞掉），
所以那一串 Shift **到不了任何应用**，也就不需要前台护栏——新的 `postInertShifts` 在参数上把
「只投 Shift」挡死（Shift 单独按下抬起在任何应用里都不做任何事；历史上那次事故的关键正是
Escape 有语义）。

**踩到两处，都记下来**：
- 只挡住 `abandon` 不够。守卫每 1ms 一拍，看见被保护的 pid 在前台却不还回就 `abandon`；
  但还回**落地**走的是 `endRestore`，它同样清空队列并把 `holdingPid` 置回 -1。两处都要在钩子的
  窗口内让路，实测才从 `queued=0 droppedTotal=66` 变成 `queued=64`。
- 窗口要装得下整条时间线（进程启动 50–80ms + 66 个键约 70ms + 取样）。400ms 不够，钩子的定时器
  先到点，取样读到 `queued=0`——报出来像「产品没扣住」，其实是仪器晚了一拍。

**结果**：`queued=64` 恰好是上限、`droppedTotal` 只多 2（超额的那两个）、tap 侧 `heldKey=66`
（全看见了）。断言里还多了一条：**钩子的窗口结束后队列必须清空、`holdingPid` 回到空**——
它守的是「这条缝不会把用户的键盘扣住不放」。`keyhold` 单跑 12 条、**0 跳过**。

---

### 37. ~~实验脚本的 fixture 和正式套件同名，套件又按名字寻址自家 fixture~~ 已改（2026-09-06）

**现场**：定向复现脚本直接拉起 `bin/aom-fixture`，于是机器上同时有两个同名实例；
另一个会话跑 `reach` 时红了两次——它的 `const APP = { app: "aom-fixture" }` 拿到的是进程表先
给出来的那一个，读到的是别人的实例。**这和第 30 条（按名字 pkill）、第 33 条（按名字寻址
`axd`）是同一类错：按名字寻址别人的进程。**

**两件事一起改**：

1. **实验 / 复现脚本用独立可执行名**：`aom-escloop`、`aom-contloop`（各自从
   `test/fixture/FixtureApp.swift` 编出来），不和 `test/fixture` 里任何一个正式名字重合。
   fixture 是裸可执行文件（没有 bundle、没有 Info.plist），可执行名就是它的全部身份——
   `localizedName` 取的就是它，所以换名字就够。`scripts/test.sh` 的套件间收残留名单
   也把 `aom-cover` / `aom-dragprobe` 补上了。
2. **套件改成按自己 spawn 的 pid 寻址**。`pid` 是每个 op 都接受的目标参数，所以这是逐处
   替换，不改判据。改到的十七个：`reach` / `bgpointer` / `destructive` / `e2e-controls` /
   `appconsent` / `efficiency` / `focus` / `intercept`（这八个是 `const APP`），加上
   `primitives` / `overview` / `trace` / `untrusted` / `tiering`(部分) / `resilience` /
   `multidisplay` / `takeover` / `script` / `keyhold` / `tapstall` / `continuity` 里逐条的
   `app: "aom-fixture"`。

   **三处**（`tiering`、`contention`、`axflake`）**故意留着名字**，不是漏改：那几段验的正是
   「进程表失手（`seam_workspace_blind`）时闸门不许朝放行倒」，而按 pid 走的是
   `resolveAppUnrecorded` 的另一条路（缝下直接 `app_lookup_failed`），前置条件就不成立了。
   改过一版、当场红了三条，撤回并在原处写明理由。

   其余仍然用名字的地方是**语义上就要名字**的：`aom-hidkey --expect-front <名字>`（它问的就是
   「前台那个应用叫什么」）、菜单栏 fixture 的 `press <helperPid> <应用名> 接管`、
   `app_consent.deny: ["aom-fixture"]` 这种按名字写的配置、以及断言里对 `frontmost` 名字的比较。

**顺带撞出一条口径**（`trace`）：`traceContext` 解析目标名字用的是 `desktop_app {op:"list"}`，
而那张表**只列 regular 应用**（`cmdApps` 的 `.filter { activationPolicy == .regular }`），
fixture 默认是 accessory，不在里面——于是 target 落到「调用方给的那个值」这条兜底上：
给名字就记名字，给 pid 就记 pid。断言跟着改成「两种都算数」，并写明为什么写不出名字不是
这条断言要抓的东西。

**同一条口径的另一半（前台那一栏）后来修了**（2026-09-06，`docs/AUDIT-2026-09-05.md` A-9）：
列表的契约没动，但 helper 在 `apps` 回包里**另给**一份不过滤 activationPolicy 的 `frontmost`
（`frontmostApp()` 直接取，带 `activationPolicy` 字段），`probeContext` 先读它。原来前台是
accessory 应用时 trace 记的是 `frontmost: null`——读的人看到的不是「不知道」，是「没人在前台」。
断言在 `test/trace.mjs`：`op:"list"` 的回包里有 `frontmost`，且它的 pid 和 **WindowServer**
（`SLPSGetFrontProcess`，另一条完全不同的路）说的一致。

**单跑（受影响套件，全绿 0 跳过）**：`takeover` 66 · `destructive` 67 · `overview` 44 ·
`bgpointer` 34 · `resilience` 33 · `e2e-controls` 30 · `primitives` 29 · `appconsent` 27 ·
`tiering` 25 · `untrusted` 22 · `reach` 21 · `efficiency` 19 · `axflake` 19 · `trace` 19 ·
`contention` 18 · `script` 15 · `keyhold` 12 · `continuity` 9 · `focus` 9 · `multidisplay` 8 ·
`tapstall` 8 · `intercept` 8。

---

---

## 顺路查出来并修掉的九个问题

这九个不在任何一条原始条目里，是查上面那些条目时撞见的。逐个的结论和断言位置记在括号里点名的那一条。

| # | 问题 | 后果 | 处置 |
|---|---|---|---|
| a | `listTargets` 的 `fetch` 没有单次超时 | 端点被模态占住时它**永不 settle**，整条 `desktop_web` 调用挂到 MCP 那层的 40 s，报成「rpc timeout」 | 加 `JSON_PROBE_MS = 1500`；同一现场 11.6 s 以 `cdp_connect_failed` 返回（第 1 条） |
| b | 报了 `modal_opened` 之后救法自己走不通 | 下一次调用连 `/json` 都问不到，「再调一次带 dismiss:true」够不着 | `dismiss:true` 在任何 op 上都先 `unwedgeIfModal`（第 1 条） |
| c | `launchWithCdp` 等 LS 回调只等 15 s，超时即抛 | 重应用（Trae / Trae CN）进程已经在跑而调用方拿不到 pid，**泄漏在机器上** | 超时后按 bundle 去进程表找（再等 20 s）（第 2 条） |
| d | `desktop_app {op:"stack"}` 只认在跑的应用 | 「本机装了什么栈」只能在脚本里重写判据，一重写就和产品分叉 | 加 `path` 参数，离线判栈（第 2、8 条） |
| e | `coerceAXValue` 只看值的形状 | `desktop_ax {op:"set", attribute:"AXSize"}` **永远失败**（-25201），错误里还写着 `settable:true` | 把属性名一起传进去，`…Size` 走 `.cgSize`（第 7 条） |
| f | 舞台搬走一扇**原生全屏**的窗口不记这件事 | 搬回来是一扇不再全屏、还矮了一截的窗口 | `StagedWindow.wasFullScreen` + `leftFullScreen` / `fullScreenRestored`（第 7 条） |
| g | `read_window` 走到一半只说「scope with `path`」 | 而 `path` 要从那棵**不完整的**树里翻 | 返回 `resume`：没被打开的子树的 path + `why`（第 9 条） |
| h | 矩阵只读栈按**名字**挑候选 | 企业微信的 `localizedName` 是 `WeCom`，于是这一格长期报「候选都没在跑」 | 同时按 bundle id 认（第 8 条） |
| i | `node test/matrix.mjs --only=…` 会**整篇重写** `docs/MATRIX.md` | 部分跑只有几格，整张矩阵表被清成空表（实测撞上了） | 部分跑写 `matrix-partial-*.json`、不碰文档（第 8 条） |

# 已判定不可解

做不到、并且有实测证据说明为什么做不到的两条。写清楚「试了什么、量到什么、所以为什么
不做」，免得下次有人重走一遍。

### 7.（已搬走）Electron 窗口用 CDP `setBounds` 搬

**是什么**：现在搬 Electron 窗口走 AX / Space 桥接，能成；CDP `setBounds` 只是更快。

**为什么没做**：现有路径够用，纯优化。

**从哪里接手**：`mcp/web.mjs`（加一个 op）+ `helper/stage.swift` 的 `move`；
`docs/NO-FOREGROUND-ROUTES.md`「下一步（按价值排）」第 2 条。

---

**结论（2026-09-06）：判定不可解——Electron 根本没有实现这几个方法。**

写了、量了、按仓库规矩删了。浏览器级端点（`/json/version` 的 `webSocketDebuggerUrl`）上：

| 方法 | Obsidian 1.7.7（Chrome 128.0.6613.186） | 本仓库 fixture（Electron 40.10.6） |
|---|---|---|
| `Browser.getVersion` | 200，正常返回 | 正常 |
| `Browser.getWindowForTarget` | **`-32601 'Browser.getWindowForTarget' wasn't found`** | 同 |
| `Browser.setWindowBounds` | **`-32601 … wasn't found`** | 同 |
| `Browser.getWindowBounds` | **`-32601 … wasn't found`** | 同 |

同一条连接上 `Browser.getVersion` 正常应答，所以不是连接问题，是**这几个方法不存在**：
它们在 Chrome 里由浏览器进程的窗口控制器实现，Electron 没有带上。

代码曾经写到能跑（helper 里一个基于 `URLSessionWebSocketTask` 的极小 CDP 客户端 +
`stage.move` 的 `via:"cdp"` 分支），实测拿到的就是上面这张表，于是按
`docs/OPEN-FLAKES.md` 的规矩（没有实测支撑的代码不留）整段删掉，只留这条记录。

**所以搬窗只有两条路**，都已经有：AX（254–259 ms）和 SkyLight Space 桥接（306–308 ms）。
「CDP 只是更快」这个前提不成立。

**做这件事时撞出来的一个真缺陷，已修**：搬一扇**原生全屏**的窗口，AX 写不进 `AXPosition`
（实测「did not land」），所以必须先退出全屏；而退出之后它的 frame 已经变了
（企业微信实测 `[0,0,1920,1080]` → `[0,25,1920,989]`），照那个 frame 搬回去，用户拿回来的
是一扇不再全屏、还矮了一截的窗口。现在 `StagedWindow` 记 `wasFullScreen`，`move` 返回
`leftFullScreen`，`move back` 返回 `fullScreenRestored`，还不回去就进 `failed`。
实测两个样本逐位还原。断言在 `test/stage.mjs` 第 6c 段（fixture 要 `AOM_FIXTURE_FULLSCREEN=1`
才可全屏；机器有人在用时跳过——进全屏会新建一个 Space 并切过去）。

**顺带修的第二个**：`desktop_ax {op:"set", attribute:"AXSize", value:[w,h]}` **永远失败**
（`AXError -25201 illegal argument`，而错误里还写着 `settable: true`，看起来像应用拒绝）。
根因是 `coerceAXValue` 只看值的形状：两元素数组一律做成 `AXValueCreate(.cgPoint,…)`，
从来做不出 `CGSize`。修法是把属性名一起传进去，`…Size` 结尾的走 `.cgSize`。

---

### 6. ~~事件记录拖标题栏搬窗，四次都没动~~ 根因查清，判定不修（2026-09-06）

**丢在哪一层，量出来了：事件送到了，窗口服务器的拖窗机制没启动。**

取证工具 `test/fixture/dragprobe.swift`（`bin/aom-dragprobe`）：一扇带标题栏的普通窗口，覆写
`NSApplication.sendEvent` 把收到的**每一个**鼠标事件原样记下来（类型、`windowNumber`、
`locationInWindow`、`clickCount`、`NSEvent.pressedMouseButtons`、`keyWindow`、`NSApp.isActive`），
并覆写 `NSWindow.setFrame` / `setFrameOrigin`——AppKit 自己改窗口位置的话这两处会留下痕迹。
全程在**舞台**上做，用户的屏幕不受影响。实验脚本
`docs/experiments/no-foreground/20260906-titlebar-drag-abcde.mjs`。

| 组 | 事件到了吗 | `pressedMouseButtons` | AppKit 改过窗口位置吗 | 窗口动了吗 |
|---|---|---|---|---|
| A 标题栏，事件记录，应用不在前台 | **到了**：down + 8×dragged + up，`win` 正确、`loc` 正确 | **0** | 没有 | 没动 |
| B 内容区 + `isMovableByWindowBackground=true` | 到了 | **0** | 没有 | 没动 |
| C 标题栏 + 把**真光标**沿同一条路挪过去 | 到了 | **0** | 没有 | 没动 |
| D 标题栏，先 `activate`（应用在前台、窗口是 key） | 到了（`active=1 keyWin=<那扇窗>`） | **0** | 没有 | **仍然没动** |
| E 同一扇窗、同一段标题栏，改走 HID（真光标 + 真按钮） | 到了 | **1** | —— | **动了**：−1920 → −1520，正好 +400 |

**判据是 `NSEvent.pressedMouseButtons`。** 事件记录这条路**按设计**不碰窗口服务器的全局按钮状态
（那正是它不跟用户抢光标的原因），而窗口的拖动由窗口服务器按那个状态驱动，不是由送进应用的
那几发事件驱动的。D 排掉了「应用不在前台 / 窗口不是 key」，C 排掉了「光标没跟着走」。

**为什么不修**：要让它成立就得投真的 HID 按钮事件——那就是 E，也就是产品**已有**的回落路径，
而 E 会占用用户的光标。搬窗有两条更便宜的路，都已经在用：AX 写位置 254–256 ms、
Space 桥接 307–308 ms，而 E 那一次是 400 ms 加一次前台借用。

**断言**：`test/bgpointer.mjs` 末段四条（走的是事件记录 / 事件全都送到了 / `pressedMouseButtons`
全程是 0 / 窗口没动且 AppKit 一次都没自己改过位置）。它守的是一个**已经查清的不可能**——
这条路听起来是最自然的搬窗方式，而失败的样子（窗口纹丝不动、没有任何错误）会让人以为是
坐标算错了、步数不够、间隔太短，然后再试一遍。

<details><summary>原文</summary>

**是什么**：想用事件记录路径按住标题栏把窗口拖到舞台上。24 步 dragged、12ms 间隔、按在标题栏
中点 +10px，回读 `CGWindowList` 位置**四次全部不变**。

**为什么没做**：原因没查。代码已经砍掉（`docs/OPEN-FLAKES.md` 的规矩：没有实测支撑的代码不留），
只留一条实测记录。搬窗现在走 AX（254–256 ms）和 Space 桥接（307–308 ms），两条都能用，所以
这条不阻塞任何事。

**从哪里接手**：`docs/NO-FOREGROUND-ROUTES.md` §「已实现：舞台」实测表的「`move`，事件记录拖标题栏」
一行（记着完整参数，可照着复现）。要查的第一件事：拖拽事件到底有没有被目标进程收到（窗口
不动可能是没收到，也可能是收到了但窗口管理器不认这一路的拖），两者指向完全不同的代码。

</details>

---

## 画中画：看得见、伸得进去

用户把舞台的画中画拉大到接近全屏之后报了一件事：**面板里什么都点不动**——舞台上的应用点不了，
舞台上弹出来的系统授权框点不了，连「接管 / Take over」也点不动。查下来是五件互相独立的事。

### 38. ~~画中画里点不动：面板是一张图，没有任何东西把点击转到舞台上~~ 已做

**根因（实测）**：面板中间是 `NSImageView` 上贴的一张 8fps 舞台截图。会话级点击落在图上时
`sendEvent` 收到 `leftMouseDown`、`hitTest` 命中 `NSImageView`，**到此为止**——没有任何代码
把它换算成舞台上的事件。同时 `isMovableByWindowBackground = true` 会把落在图上的每一下按压
变成"拖窗口"，所以就算加了转发也看不到它。

**修法**：`StageMirrorView`（`helper/stage.swift`）。落点去掉 `scaleProportionallyUpOrDown`
的居中留白、按缩放还原、翻成 CG 坐标映射到舞台的全局坐标，取那一点上最靠前的窗口
（`CGWindowListCopyWindowInfo`，层级 0–8），用 `postMouseToWindow` / `backgroundScroll`
（`desktop_pointer` 后台通道的同一条 SkyLight 按窗口投递）投过去。`isMovableByWindowBackground`
关掉。**单发 1.61 ms**，不动光标（点完光标仍在 `[835,152]`，不在舞台 `[-1600,0,1600,900]` 内），
不换前台（全程 `frontmostApplication` 不变）。

**键盘**：`keyDown` 只送给 key window，所以面板必须能成为 key。非激活面板成为 key **不改前台**
（实测：`makeKeyAndOrderFront` 之后 `isKeyWindow=true`、`keyDown` 到位，而前台在之前/之中/之后
三次采样都还是用户那个应用）。但它确实会把键盘从用户的应用那里接过来，所以 `wantsKey` 默认
false，只有用户在画面里点过一下才打开。按键不按落点派送，只送给第一响应者——所以镜像还要
`makeFirstResponder`（漏掉这一步的现象是面板 isKey=true、keyDown 到了窗口、落点 `(-589,846)`
在内容视图之外、转发看不到它）。实测在舞台上的输入框里打出 `qw`。

**断言**：`test/pipinput.mjs`（点击 / 键盘 / 滚轮 / 拖拽 / 两条否定用例 / 不抢前台 / 不动光标 / 耗时上限）。

### 39. ~~舞台上的外来窗口：不属于任何 staged pid，AX 也未必看得见~~ 已做

**是什么**：系统授权面板落在目标应用窗口所在的那块显示器上；应用在舞台上，面板就也在舞台上。
它不在 `staged` 里，所以"搬回原位"那一步一个都不管它，而它又是用户最想伸手的东西。

**两条路都通了**：① 画中画里直接点——转发那条路一层 AX 都不走，只要窗口服务器认得那扇窗、
SkyLight 问得出 owner 就投得到；实测样本 `bin/aom-stagealert`（另一个进程、层级 `.modalPanel`、
`accessibilityElement=false`）的 Allow 被按到。② 接管 / `release` 时一并请回来：`sweepForeignLocked`
扫和舞台相交、且不属于 helper 自己的窗口，AX 写位置，AX 看不见就先走 Space 桥接。实测：接管前
`[-1400,272,380,188]`（舞台上），接管后 `[544,569,380,188]`（主屏）。

**层级必须卡到 0–8**：舞台是一块真显示器，**它自己也有一整条菜单栏**。不卡这一刀的话一次接管会
去搬十几个菜单栏图标然后报十几条搬不动（实测名单里有 Control Center、Spotlight、输入法、
Window Server 的菜单栏条）。0 普通 / 3 浮动 / 8 模态面板留下，20 程序坞 / 24 菜单栏 / 25 菜单栏项 /
101 弹出菜单排掉。

### 40. ~~画中画会被窗口服务器挪到别的显示器上，包括舞台自己~~ 已做

**实测**：同一段代码请求主屏右下角 `(1424, 82)`，`orderFrontRegardless()` 之后回读是
`(2936, 98)`——另一块显示器上；另一次（面板接近全屏那一档）回读是 `(-1900, 86)`，**就在舞台
那块虚拟显示器上**。同样的配置在别的时刻又一次都不挪。九种组合逐个 A/B（`canJoinAllSpaces` /
`fullScreenAuxiliary` / `ignoresCycle` / `.floating` / panel vs window / `orderFront` vs
`orderFrontRegardless`）**都不挪**，所以不是某个 collectionBehavior 位，是窗口服务器按当时的
显示器布局自己挪的。

**为什么要命**：面板落在舞台上不是"看不见"——它照样在窗口列表里、照样被截图截到，用户在截图里
看得清清楚楚，可是光标走不过去，于是面板上的一切、包括那颗「接管」按钮，一下也点不动。
**这正是用户那次报告的形状。**

**修法**：候选屏按身份排掉所有舞台（`CGDisplayVendorNumber == 0x1234 && CGDisplayModelNumber
== 0x5678`，别的会话开的也排得掉）；摆完回读、不在真屏上就再设，最多三次，每次记账；剩下的
实情写进 `pip.placement`。判据只有"别在舞台上"——用户把面板拖到第二块真显示器上是他的自由。
`didChangeScreenParametersNotification` 上再对一遍。

### 41. ~~「点不动」这句话没有任何数据能回答~~ 已做

一发点击可能压根没送到这个进程、可能送到了却落在留白上、可能落对了地方而舞台上那一点没有
窗口——三种长得一模一样。现在 `stage status` 的 `pip.input` 保留最近 24 条：落点、命中的视图、
换算出来的舞台坐标、投给了哪扇窗、耗时，以及没投出去时**为什么**。面板隐藏之后这份记录仍然报，
因为"刚才发生了什么"正是那时候要问的。

### 42. ~~两个会话要同样大的舞台会撞身份，而错误指向描述符~~ 已做

**实测（2026-09-07）**：一个会话已经持有 1920×1080 的舞台时，另一个会话要 1920×1080，
`-[CGVirtualDisplay initWithDescriptor:]` 直接返回 nil，而错误说的是「描述符里少了什么」——
完全指错方向。序列号是按几何算的（那是为了让 WindowServer 记住尺寸，见第 30 条），于是同样大
就是同一个身份。

**修法**：从几何那个值起步，在**活着的舞台显示器**的序列号里避让（`stageSerialsInUse`，最多 +32）；
仍然失败时错误里列出此刻在用的序列号并点明"可能有别的 agent 会话占着一块"。

### 43. ~~ScreenCaptureKit 会把别的显示器的像素当成舞台交出去~~ 已做（自检 + 退回）

**实测（2026-09-07，本机同时有两块舞台）**：`SCShareableContent` 把显示器 155 的 `frame` 报成
`(-1920,0,1920,1080)`，和 `CGDisplayBounds(155)` 逐位相同；可是 `SCContentFilter(display:)`
抓回来的像素是**主屏**的（图里是用户的 Finder 窗口）。同一时刻 `CGDisplayCreateImage(155)` 抓的
是舞台，fixture 好端端在上面。`including:` 只包含舞台上那扇窗的形式同样是一张空图。
元数据对、像素错——而错的方向最坏：`desktop_screenshot {stage:true}` 会把**用户自己的屏幕**当成
舞台交出去。

**修法**：和 `postMouseToWindow` 同一个规矩——这条路可不可用是**试出来的**。
`sckDepictsDisplay` 往舞台上放一块自己的、颜色写死的小窗（`rgb(37,211,102)`），用同一条 SCK 路径
抓一张，再从图里把那个像素读回来；读到才算数。一块舞台只试一次。没通过就退回
`CGDisplayCreateImage` 并如实报 `capture:"cgdisplay"` + `captureNote`（带上探针读回的颜色）+
`foreignWindowsOnStage`。`test/stage.mjs` 的 A/B 因此分两支，两支都是真断言：SCK 可用则排除必须
真的生效，不可用则必须退回并说明白——**绝不能把没排除过的图当排除过的交出去**。

**没查清的**：SCK 为什么会这样。只知道它在这台机器上、同时存在两块虚拟显示器时会这样；单块舞台
时以前是好的（第 30 条那一轮的 A/B 数据）。产品不依赖这个答案——自检对任何原因都成立。

## 跑测的判据把「别的 agent 会话」算成了自己的问题

这台机器上常常同时有好几个 agent 会话在跑。下面四条都是同一个形状：**判据是机器全局的，
而机器不是我们独占的**——于是别人正常工作的时候，我们这边一片红，而我们什么都没漏。

### 44. ~~三处覆盖层 / 闸门判据按名字数，把别的会话的窗口算成了自己的~~ 已做

- `takeover` 的「杀掉 helper 之后覆盖层全消」按 `^axd ` 数窗口。实测红在
  `axd 1706,37,132,34`——那是另一个会话的角标，我们自己的窗口一个都不剩。
- `contention` 的「至多一套覆盖层」同样按 `^axd ` 数。
- `frontgate` 的每一条「闸门已清」判的是 `permittedFrontASNs` 为空。实测红了十几条，
  `count=145`，而 `hosts.json` 里只有另一个会话的一条（`helper 68472`，装在
  `~/.agent-on-mac/runtime`）。

**修法**：`aom-zorder` 每行行尾加 owner pid（所有按 `^名字 ` 前缀判断的调用方一个都不用改），
两处覆盖层判据改成按**本次自己起的 helper 的 pid**；`frontgate` 的「已清」改成「没有**残留**」——
残留 = 条目的宿主或 helper 死了 / 条目属于这个检出的 helper / 名单立着而协调点里一条都没有。
另外那几段要**独占**那张会话级名单的用例，进段前先等别的会话把闸撤掉（`awaitNoForeignGate`），
量到不对时先问一句「刚才有没有别人写过这张名单」，写过就重量（`measureGate`）。
实测：改前同一段用例这一跑四条红、下一跑全绿；改后连跑两遍 0 红 0 跳过。

### 45. ~~`continuity` 的锁恢复是定睡取样~~ 已做

重启 server 之后睡 2800ms 取一次 `desktop_session {op:"status"}`。实测撞到过一次：锁其实回来了，
只是比 2800ms 晚，于是「锁还在」「接管还在」两条红，而紧随其后的「agent 仍然被拒」和覆盖层
那两条全绿——一眼看去自相矛盾。改成**轮询到位再取样**（上限 20s），到不了就红并把最后看到的
那一份原样打出来。和这个文件里那条前台断言是同一个教训。

### 46. ~~`destructive` 把一次「读不到前台」说成了「人换了应用」~~ 已做

`desktop_app {op:"list"}` 偶尔答不出 frontmost（`NSWorkspace` 那份缓存要 run loop 转过才更新）。
原来 `frontBefore !== frontAfter` 一律落进同一条 skip，报出来是「人在 33 秒里换了应用
（WeChat -> undefined）」——把一次读不到说成了一次人的动作，而且变成一条跳过。现在读不到就再问
（最多 5s），还是读不到就**红**：那时候连"前台有没有被抢"这件事都没法回答。

### 47. ~~Automation 授权闸那一段靠「本机碰巧有没有样本」~~ 已做

那一段要一个**从没被脚本化过、又有脚本字典**的应用在跑。找不到就整段跳过——而它验的恰恰是
「不去触发那扇抢前台的授权面板」，最不该静默。样本不够就**去造样本**：套件自己打一个最小 .app
（`test/fixture/scriptable.swift` + Info.plist 里 `NSAppleScriptEnabled`，bundle id 是本项目专用的
一个），`automation` 恒为 `undetermined`。造它不引发任何面板——产品在发出第一条 Apple Event
之前就拒绝了。`reapOrphans` 的路径判据同时放宽到 `bin/<名字>.app/Contents/MacOS/<名字>`。

### 48. ~~`desktop_app {op:"list"}` 会答不出「谁在前台」，而缺失被读成了「前台变了」~~ 已做

**根因（实测）**：`frontmost` 来自 `NSWorkspace.shared.frontmostApplication`——一份**通知
驱动的缓存**，它会答 nil（切换的那一瞬、启动早期、进程表抖动）。答 nil 的后果不是"没有
前台"，是这个工具**回答不了**这个问题；而在调用方那里，缺失和「前台是别人」长得一模一样：
`apps.find(a => a.frontmost)?.name` 读到 `undefined`。

同一个形状在三处出现过：`bgpointer` 的「用户的前台应用没被动过 — WeChat -> undefined」、
`destructive` 的「人在 33 秒里换了应用（WeChat -> undefined）」、`e2e-controls` 注释里记的
「Claude -> undefined」。**每一次都被写成了「前台变了」或者「人动手了」**，而真相是那一读
没答上来。

**修法（两半，缺一还是会答 undefined）**：

① 缓存答不上来时问**窗口服务器**（`SLPSGetFrontProcess`，也就是决定事件派给谁的那一方，
和 `FrontGuard` 同一个口径），再按 pid 取回应用对象。`desktop_app {op:"list"}` 顶层那一栏
`frontmost` 和 `desktop_overview` 都走它。

② `apps[]` 里每一条的 `frontmost` 原来各自读 `NSRunningApplication.isActive`——同一份缓存，
同一个毛病，于是**整份列表里一条 `frontmost` 都没有**，调用方的 `apps.find(a => a.frontmost)`
读到 `undefined`。现在这一栏和顶层那一栏同源：问一次窗口服务器，谁的 pid 对上谁是 true。

还有第三种 `undefined`，它不是 bug 而是契约：`apps` **只列 `.regular` 的应用**，而前台可以是
一个 accessory 应用（菜单栏应用，以及跑测时好几个 fixture 本身）。顶层 `frontmost` 不按
activationPolicy 过滤，正是为这件事存在的。所以「谁在前台」只有一种读法——先顶层，再列表——
测试侧收进 `test/lib/client.mjs` 的 `frontFromList`，七个套件里那十条各读各的全部改掉了
（`bgpointer` / `destructive` / `frontgate` / `focus` / `primitives` / `overview` / `stage`）。

实测：改前跑测里反复出现 `-> undefined`；改后连读 40 次，答不上来 0 次。

## 通道如实回话：ok 不等于做了，complete 不等于全部

三条都是同一个形状：**工具把下层的返回值原样转发，而那个返回值答的不是调用方问的问题。**
在自绘控件的应用（Qt/QML）上三条同时出现，于是一次读+一次点看起来都成功，实际什么也没发生。

### 49. ~~Qt/QML 自绘控件 `AXPress` 返回 ok 却什么也不发生~~ 已做

**根因（实测 A/B，2026-09-07，本机）**：不是"这个控件比较特殊"，是**那座桥对任意动作名都答成功**。

| 应用 | `AXPress` | 一个根本不存在的动作名 `AXNoSuchActionAtAll` |
|---|---|---|
| AppKit（`bin/aom-fixture` 的 Plain Button） | 成功，按钮真的响应 | **AXError -25205**（动作不支持） |
| Qt（剪映 11.3.0，pid 49283，`automationrecycleBinBtn`） | 成功，界面纹丝不动 | **成功** |

同一个元素 `desktop_ax {op:"actions"}` 报的是 `["AXPress","AXRaise"]`，而 `desktop_query`
的 `actions` 只有 `["Raise"]`——两处不一致本身也说明这些自报的能力靠不住。所以
`AXUIElementPerformAction` 的成功返回在这类应用上**信息量为零**，不能转发成 `ok:true` 就完。

**修法**：`ActionEffect`（`helper/main.swift`）。动作之后回读一份可观测签名比一比：元素自己的
状态（值 / 标题 / 描述 / 选中 / 焦点 / 可用 / 位置 / 大小 / 子节点数，一次批读）、**这个 pid 的
窗口清单**（`CGWindowListCopyWindowInfo`，问的是窗口服务器，完全不经应用的无障碍桥——对话框、
菜单、弹层开出来都在这里现形）、以及应用说谁有焦点。三样都没动就报 `effect:"none"` +
`effectNote`（比过什么、以及替代通道）；变了报 `effect:"changed"`。成本最多 450 ms
（50/150/250 三档，一变就返回），`verify:false` 关掉。

**Qt 上有效的替代通道（实测）**：同一个按钮，`AXPress` 什么也不做；按 `desktop_read_window`
读到的 frame `[1452,646,26,24]` 做一次 `desktop_pointer` 坐标点击，走后台事件记录通道
（`method:"event_record"`、`activated:false`、不动光标不换前台），**当场开出了「最近删除」
对话框**——窗口数 1 → 2，读树从 28 个节点变成那扇新窗。自绘控件走坐标，不走动作。

**断言**：`test/effect.mjs` + `test/fixture/inert.swift`（本机造不出 Qt，就用 AppKit 造出同样的
形状：一个实现了 `accessibilityPerformPress()`、返回 true、函数体是空的控件）。六条：假动作仍然
"成功"、结果报 `effect:"none"`、话里给得出替代通道、耗时报得出来、真做事的那个报 `changed`
且不带告警、`verify:false` 不做核对也不假装做过。

### 50. ~~不带 selector 的 `desktop_query` 在 Qt 上"漏掉大半棵树"，而它报 complete:true~~ 已做

**根因（实测）：不是枚举漏了，是镜头滤掉之后没人说。** 剪映 11.3.0 首页窗口，2026-09-07：
同一扇窗同一时刻，`desktop_query` 回 **10** 个节点、`stats.complete:true`、`truncated:false`；
`desktop_read_window` 回 **28** 个。差的 18 个是 15 个 AXStaticText 加 3 个 AXGroup——Qt 把每一张
草稿卡片整条发成**没有动作的静态文本**，于是"只要能操作的"这面镜头把它们全滤了，只剩下滚动条
和红绿灯。`max` 加到 5000 一模一样（10 个，46 ms），因为压根不是预算的问题。

**修法**：把 `visited` 的去向补齐并报出来——`stats.filteredOut`（走到了、被镜头滤掉的）、
`stats.textNodes`（纯文本节点，它们的内容在 `texts` 里），于是
`visited = emitted + filteredOut + textNodes`，`complete:true` 只能读成"走查走完了"。
再加一段 `filtered`：角色分布 + 为什么不在结果里 + 两条出路（`filter:{actionable:false}` 拿 ref、
`desktop_read_window` 看结构），自绘控件那一类直接指向坐标点击。

**断言**：`test/effect.mjs` 四条（滤掉的有数、说得出角色和出路、账是闭合的、关掉镜头之后它们
真的都在）。

### 51. ~~`max` 太小会把散文本一起吞掉~~ 已做

**根因（实测）**：两个预算共用一个停止条件。`queryWalk` 在 `state.emitted >= max` 时
`truncated = true` 并且**整条走查立刻返回空**，而散文本是从下往上冒的，于是那之后的文字一条也
收不到。本机 `bin/aom-fixture` 2026-09-07：`{max:3, max_texts:400}` 回 3 节点 **1** 条文本，
同一时刻 `{max:400}` 回 71 节点 **3** 条；剪映上同一对是 **0 条对 30+ 条**。

**修法**：节点预算满只让 `truncated` 立起来，走查继续替 `max_texts` 收文本，直到文本预算也满
（或者走过的节点数到了硬上限）。另外，预算满而没发出去的那个节点，它认领的文字也还给上面当
散文本——不然那段字既不在 `nodes` 里也不在 `texts` 里，两头都看不见。修完实测：`{max:3,
max_texts:400}` 与 `{max:400}` 在 fixture 上都是 15 条文本、在剪映上都是 10 条。

**断言**：`test/effect.mjs` 四条（两次文本一模一样、节点预算照常起作用且如实说没走完、
反过来卡住文本不影响节点数）。

### 52. ~~那扇「"claude" would like to access data from other apps」不是 Apple Events~~ 已查清

问的是「它来自哪条 Apple Events 路径」。**答案是：不来自 Apple Events。**

**证据**：这句话是系统 TCC 的模板，本机 `TCC.framework` 的 `Localizable.loctable` 里
逐字对得上——

```
REQUEST_ACCESS_SERVICE_kTCCServiceSystemPolicyAppData
  = "“%@” would like to access data from other apps."   （zh_CN：“%@”想访问其他App的数据。）
REQUEST_ACCESS_SERVICE_kTCCServiceAppleEvents
  = "“%@” wants access to control “%@”. Allowing control will provide access to
     documents and data in “%@”, and to perform actions within that app."
```

两句完全不同：Apple Events 那扇框要点名**两个**应用（谁控制谁），而这扇框只有一个名字。
所以它是 **`kTCCServiceSystemPolicyAppData`**——macOS 14 起对「读别的应用的数据容器」这件事
的授权，跟脚本、跟 Apple Events 一点关系都没有。

**是什么动作触发的**：读一个沙盒应用的容器目录。剪映是沙盒应用，而它的用户数据看上去在
`~/Movies/JianyingPro`——那不是一个"普通目录"，`stat` 出来和
`~/Library/Containers/com.lemon.lvpro/Data/Movies/JianyingPro` **同设备同 inode**
（16777232 / 122179188，本机实测）。也就是说，任何进程读 `~/Movies/JianyingPro/**`
就是在读别的应用的容器，系统于是向**发起读的那个进程**（终端里的 `claude`）弹这扇框。

**建议**：
- 这类授权是给**读文件的那个进程**的，agent 换不了、也不该替用户点。要走这条路，就在
  第一次读之前把「要读哪个路径、为什么」告诉用户，让他自己决定——它是一次性的、按应用容器授的。
- 能不碰容器就不碰：应用自己的对象模型（`desktop_script`）、界面通道（`desktop_query` /
  `desktop_pointer`）都不触发它。
- 万一它弹在舞台上（目标应用在舞台上时，它开的框也在舞台上），现在**用户在画中画里点得到**
  它的 Allow / Don't Allow，接管时也会被一并请回用户看得见的屏幕（第 39 条）。

### 53. ~~画中画拉到很大时，「接管」按钮被挤出屏幕右边~~ 已做

**根因（实测，2026-09-07）**：`resizePanel` 只按宽高比算出尺寸就 `setFrame`，指望 AppKit 的
`constrainFrameRect` 收着——**它只管顶边不越过菜单栏，不管宽度**。`pip {show:true, width:4000}`
之后面板 frame 是 `[2616,98,1451,944]`，而那块屏的可见区是 `[1920,32,1512,950]`：面板右边缘
4067，出界 635 点；「接管」按钮落在 `[3919,950,138,27]`，光标走不过去。**这和第 40 条是同一个
后果的两条路**——面板在、按钮点不着——只是那一条是被窗口服务器挪走的，这一条是自己长出去的。

**修法**：宽高先收进目标屏的可见区（高度顶到边就反过来收宽度，画面比例不变），原点再往回挪，
保证整扇面板都在里面。判据仍然是"面板此刻在哪块屏上就在哪块屏里长"——用户把它拖到第二块
真显示器上是他的自由，只有那块屏是舞台时才拉回候选屏。

**断言**：`test/pipinput.mjs` 的三档宽度（240 / 480 / 4000）各两条：按钮读得到、且整个按钮落在
某块**用户看得见的**屏的可见区里（舞台那几块不算）。实测宽 4000 时按钮从 `[3919,…]` 变成
`[3284,…]`，右边缘 3422 ≤ 3432。

### 54. ~~拖拽删除闸在窗口被遮挡时静默放行~~ 已做

**根因（实测，2026-09-07）**：落区的判据是对落点做一次 **system-wide**
`AXUIElementCopyElementAtPosition`，而这条 API 在被遮挡的窗口上答的是**盖在上面那扇窗**的
元素——这一条本来就记在 `elementAtScreenPoint` 头上，当时的取舍是"答错的方向是不弹，与
「只在词表命中时弹」同向"。这一轮撞上了它真正的代价：本机此刻的主显示器是另一个会话建的
一块虚拟显示器，上面盖着两扇 1920×1080 的全屏窗口，fixture 的窗口整个在它们底下；
往标着「删除」的落区拖，闸一句话都没说就放行，fixture 的状态变成 `drop:deleted`——
**东西真的被删掉了，而这道闸存在的全部意义就是拦住它**。

**修法**：调用方**指名**了落区时（`to_ref` / `to_selector`），先读那个元素自己和它 ≤2 层
祖先的标签，再叠加命中测试和落点窗口标题。这不是给命中测试加个备胎，是把一个已知会答错的
猜测换成一个确定的事实——我们手里明明有指着那个落区的 ref。按坐标拖（`to_x`/`to_y`）时
没有这个事实，仍然只能靠命中测试，那一档的取舍不变。

**断言**：`test/destructive.mjs` 原有的两条（回 `destructive_declined`、且 fixture 的状态
**没有**变成 `drop:deleted`）现在在窗口被完全遮挡的机器上也成立——改前那台机器上它们必红，
改后 0 red 0 skipped。

### 55. ~~应用藏起来的窗口，被别的应用盖住时就读不到了~~ 已做

**根因（实测，2026-09-07）**：绕过 AX 树去读「窗口服务器看得见、而应用自己不通过
AXWindows 交代」的那些窗口时，判据是对窗口中心做一次 **system-wide**
`AXUIElementCopyElementAtPosition`，再要求命中元素的 pid 等于目标 pid。而 system-wide
那条答的是「这一点上**最前面那扇窗**里是什么」——目标窗口被别的应用盖住时它答的是盖在
上面那个应用的元素，pid 对不上，这扇窗就被跳过，整条查询报成 `no_windows`
（`test/resilience.mjs` 三条断言同时红，现场：`aom-blindwindows` 的窗口在用户自己的窗口
底下）。而这个函数存在的全部意义就是把这种窗口读出来。

**修法**：system-wide 那条留在前面（它顺带排除了「窗口其实在别的 Space 上」这类情形），
不成立时改问**按 pid 的那条**——它问的是这个应用自己，遮挡与它无关，而这里要找的正是
「这个应用藏起来、但窗口服务器看得见」的窗口。改后同一台机器、同一时刻，三条断言全绿。

**断言**：`test/resilience.mjs` 原有的三条（绕过树读到那扇窗、空结果带原因、只读到窗口
自己时说明进不去）——它们本来就是对的，只是以前只在没人挡着的机器上才成立。

### 56. ~~重启之后「遮罩回到屏幕上」偶发红，而现场只有一个空数组~~ 已做

**先补上取证，再谈根因。** 这条断言在全量里红过好几遍，每次留下的现场都是
`locks: []` 或者 `chip/scrim` 是 undefined——**为什么**一个字都没有。查下来发现产品里
本来就写着两份诊断，只是**从来没有被读出来过**：

- `SharedState.restoreReport`：helper 重启之后认回锁时，每一条锁走过哪道闸都记了一句话，
  而它头上的注释写的正是「这里的静默跳过和『本来就没什么可认』长得一模一样，而两者的
  区别就是这个功能的全部」。它现在出现在 `desktop_session {op:"status"}` 的 `lockRestore` 里。
- 覆盖层没画出来的原因原来一句都没有。现在每一种退出都留一句话，报成 `overlayHidden`：
  被临时抑制 / 应用此刻没有 AX 窗口 / **AX 的窗口和窗口服务器列出的对不上**（带上两边的
  实际数字）/ 读不到几何。

**根因（有了那句话之后，一眼可见）**：`the app's AX window (40,352,560,668) does not match
any on-screen window the window server lists for it … The window server has: **no on-screen
window for this pid at all**`。同一时刻 AX 照常答那个矩形、`frontmost` 照常是 true。
也就是说窗口在，只是**不在当前显示的那个 Space 上**：用户的前台应用是全屏的，那块显示器
当前显示的是它自己的 Space，而 fixture 的窗口留在桌面 Space 上，
`CGWindowListCopyWindowInfo([.optionOnScreenOnly])` 因此一扇都不返回。

**产品的行为是对的**：一扇不在当前 Space 上的窗口，用户根本看不见，没有可标记的东西。
错的是它一声不吭——现在它说得出这句话。

**测试的前提要自己建起来**：那条断言要的是「被托管的窗口此刻在用户看得见的 Space 上」。
fixture 被叫上前台时（SIGUSR1，模拟"人点了这个应用"）现在给窗口加
`.moveToActiveSpace`——真实应用被点一下就是这个行为：要么窗口跟到当前 Space，要么系统
切到窗口所在的 Space，两种结果都满足那个前提。实测：改前在这台机器上稳定红两条
（`helper pid … 有 0 扇窗`），改后 0 red 0 skipped，覆盖层落在 `[1948,268,560,668]`、
「接管」在 `[2364,280,132,34]`。

### 57. ~~状态文件是就地截断再写的，helper 被回收时会留下半份，用户的接管随之蒸发~~ 已做

**根因（实测，2026-09-07 全量）**：`writePrivate` 用的是 `data.write(to:)`——**就地截断
再写**。而 helper 和 MCP server 同生共死，客户端随时回收 server，所以「写到一半进程没了」
不是理论上的。那一刻 `<sid>.locks.json` 被留成半份，下一个 helper 读它时
`JSONSerialization` 抛错，**整份锁直接丢掉**。现场（这一轮的诊断刚好补上）：
`lockRestore=["locks file unreadable"]`，紧跟着 continuity 六条断言同时红——用户按下的接管
就这么蒸发了，而这套持久化存在的全部意义就是不让它蒸发（第 44 页那条「helper 被回收时，
人的接管必须活下来」）。

**修法**：先写同目录下的临时文件、设好 0600，再 `rename(2)`。rename 在同一个文件系统上是
原子的：读的人要么看见旧的一整份，要么看见新的一整份，没有第三种。权限在改名**之前**设，
所以也不再有「新文件短暂是 0644」那个窗口（`test/contention.mjs` 的权限断言照常）。
这条路上所有的会话状态都跟着受益：锁与接管态、危险操作的本会话允许、应用同意。
读那一侧也补了现场：读不动时报出文件多大、开头是什么，半份文件和「格式变了」不再长得一样。

**实测**：改前那一跑必红；改后同一套连跑 12 遍，11 遍 0 red 0 skipped
（唯一一次红发生在换二进制的那一跑，没有留下现场，之后 11 遍没有再出现）。

### 58. ~~全量里剩下的四处「前提没建起来」，各自都是可以建起来的~~ 已做

「跳过不是绿」这条规矩下，最后四处各有各的原因，但形状是同一个：**前提没建起来就放弃
（或者和它赛跑输了），而那个前提其实是我们自己能建的**。

- `tapstall`：堵塞中途要投一发真按键，而「拿到前台」和「投出去」之间守卫已经把前台还给
  用户的应用了，`--expect-front` 于是拒投（现场：`guard refused (front changed at the moment
  of posting)`）。改成整套「重新激活 → 起一段 stall → 立刻投」重来最多六轮，六轮还投不出去
  就红并说出每轮前台是谁。
- `bgpointer`：拖拽探针定睡 1600ms 之后读不到窗口就整段跳过。它是我们自己 spawn 的进程，
  读不到是该查的事——改成轮询到位（上限 15s），到不了就红。**顺带修掉同一个套件里一条写死
  Retina 的断言**：无 ref 截图那条判的是 `960x696`（480×348 @2x），窗口落在 1x 显示器上时必红，
  而红的理由和它要验的「截的是哪一扇窗」毫无关系；现在按「点尺寸 × 这块屏的缩放」判。
- `takeover`：helper 之死那一段要 fixture 在前台，而它只用 `desktop_app activate` 试 3 秒——
  那条路在**用户接管期间必然被拒**，也不会把窗口带到当前显示的 Space 上。改成优先走
  SIGUSR1（应用自己上前台，不经任何闸门，且窗口会 `.moveToActiveSpace`），12 秒内到不了就红。

- `keyhold`：还回窗口里注入的那一发 Shift 必须落在窗口**之内**。窗口是测试缝撑开的
  （`test_guard_delay` 150ms），而「探到前台翻转」和「键真的投出去」之间还隔着一次
  `aom-hidkey` 的进程启动——机器忙的时候这段就吃掉整个窗口（现场：`投出去了，但投完回读
  前台已经变了：RETARGET frontmost=Finder expected=aom-fixture`），一个键都扣不到。
  窗口放到 350ms（仍远小于扣住上限 500ms，所以验的还是同一条路径），再加最多四轮重试；
  四轮都没扣到就红，并把每一轮的现场打出来。

四处改完之后各自单跑 0 red 0 skipped（`keyhold` 连跑三遍全绿）。

---

条目数：58（未完成 0 + 已完成 56 + 已判定不可解 2）。
