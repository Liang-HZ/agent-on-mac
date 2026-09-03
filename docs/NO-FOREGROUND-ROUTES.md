# 「绝不抢前台」：路线调研与实现（2026-09-03，本机 macOS 14.5）

目标：不管应用是什么技术栈，全自动运行时都不抢前台——人在干什么接着干什么，
能看、能接管，但 agent 绝不和人争这台电脑。规矩同 FIELD-TEST：没有实测就不写因果句。
实验源码在 `docs/experiments/no-foreground/`，每条结论后面标着用的是哪个文件。

采样：`front.swift` 每 100ms 读一次 `NSWorkspace.frontmostApplication`；毫秒级的
用 `guard2.swift`（1ms 轮询 `SLPSGetFrontProcess`，同时盯 `SLSGetActiveSpace`）。
实验时用户停在 **Claude 的全屏 Space**（type 4），这个状态本身也带出了一条发现（实验七）。

## 「抢前台」是三件不同的事

| # | 谁在抢 | 结论 |
|---|---|---|
| A | agent 自己为了投递事件借焦点（微激活） | 已被事件记录路由消掉；路线没走错 |
| B | 被操作的应用**自己**上前台（启动、建窗口的动作、弹窗） | **从外部预防不了**（实验三），但**能在 3–7ms 内还回**（实验四），已实现进 helper |
| C | 系统弹的授权面板（TCC） | AppleScript 首次触碰一个应用就弹，且抢前台直到请求方退出（实验六） |

## 实验一：本机应用盘点——多少应用有「对象通道」

`/Applications` 下 78 个应用：

| 类别 | 数量 | 非界面接口 |
|---|---|---|
| Electron | 23 | Chrome DevTools Protocol（实验二） |
| 有脚本字典（sdef） | 15 | Apple Events，`desktop_script` 已接 |
| JetBrains 系 | 4 | 内置 REST（WebStorm `127.0.0.1:63342/api/about` 实测在线） |
| Qt | 4 | 无通用通道，AX 覆盖看应用 |
| Flutter（企业微信） | 1 | 未测（实验时没有窗口） |
| 其余原生 | ~30 | 只有 AX；微信、企业微信这类最硬 |

## 实验二：Electron 走 CDP——和 agent-in-chrome 同一条路（`cdp.mjs` / `policy.mjs`）

Obsidian 带 `--remote-debugging-port` 拉起，node 直连 WebSocket：

- `Runtime.evaluate` 读 vault、DOM `click()` 开命令面板、`Input.dispatchKeyEvent` 打字、
  `Page.captureScreenshot` 318 KB / 125 ms；**驱动全程 58 个样本前台零翻转**
- 被 Claude 盖住时 `captureScreenshot` 挂住；加 `--disable-backgrounding-occluded-windows
  --disable-renderer-backgrounding` 后被遮挡也 119 ms 返回（复测两次）
- Obsidian 的渲染进程开着 node 集成和 `@electron/remote`，能碰到主进程：
  `app.setActivationPolicy("prohibited")` 之后 `activate` **真的被禁止**（29 样本零翻转），
  但窗口随之隐藏、`captureScreenshot` 挂住，CDP 点击照常。`"accessory"` 不禁止。
  这是 Obsidian 特有的：它的 fuse 关掉了 `--inspect`、`ELECTRON_RUN_AS_NODE`、
  `NODE_OPTIONS`（`Electron Framework` 二进制里的 fuse 串 `00000001`），通用的 Electron
  主进程入口没有；只有 CDP 是各家都留着的（本机 23 个只试了 Obsidian）
- CDP 只对本会话拉起的进程有效，已在跑的 Notion / Claude / ZCode 接不上

## 实验三：从外部禁止一个应用激活——三种手段全部无效（`tpt.c` / `sls.c`）

| 手段 | 返回 | 效果 |
|---|---|---|
| 公开 `TransformProcessType(目标 PSN, background/UIElement)` | **-600 procNotFound** | 只能改自己进程 |
| 私有 `SLSSetPreventsActivation(cid, wid, 1)`，目标全部 6 个 layer-0 窗口 | 0 | 0.52 s 照样翻转 |
| 私有 `SLSSetAvoidsActivation` / `SLSSetDeferActivation` | 0 | 同上 |

启动方式也救不了 Electron：`open -g` 1.15 s 自激活、`open -gj`（隐藏启动）1.04 s、
绕过 LaunchServices 直接 exec 二进制 0.84 s——三种都上前台。原生的 TextEdit / Notes
`open -g` 则干净（58 样本 / 8 秒零翻转）。

SkyLight 导出表里还有 `SLSDonateActivationToken` / `SLSSetWindowLevelsForActivation`
没试（库在 dyld 共享缓存里，磁盘上的文件是空壳，`otool` 反不出签名）。

## 实验四：还回有多快——慢的是发现，不是还（`guard.swift` / `guard2.swift`）

原来两条还回路径实测落地 +0.53 s：托管层走 NSWorkspace 通知（经 main 派发）+ `activate()`，
动作层 25ms 轮询 + 500ms「等它稳定」。换成 1ms 轮询 `SLPSGetFrontProcess`、翻转即还：

| 还法 | 翻转→落地 |
|---|---|
| `SLPSSetFrontProcessWithOptions(psn, 0, 0x200)` | 3.4 / 5.8 / 7.3 / 7.4 ms（四次） |
| `NSRunningApplication.activate` | 2.2 ms |
| 不还 | Obsidian 留在前台 |

两种还法在这个粒度下都是个位数毫秒——**差距全在 0.5 秒的发现延迟上**。
还回后 Claude 报 `AXFrontmost=1`、焦点窗口仍是 Claude 主窗（`appfocus.swift`）。

**全屏 Space 的用户不再被切走**：不还时 Obsidian 激活后 +280 ms 触发 Space 29→1
（用户被从全屏 Claude 甩到桌面）；7 ms 还回，两次复测 `active space` 全程 29。

## 实验五：那几毫秒里用户敲的键——扣住、还回后重放（`keyguard.swift` / `listen.swift`）

原型：守卫线程 + 一个 session 级 CGEvent tap。目标在前台的窗口期内，用户路径的键盘
事件被 tap 扣住（返回 nil）；还回落地后带上自家标记重放到 HID 流。人为把还回延迟到
300 ms 并在窗口期用 `aom-hidkey` 注入一个 Shift：

```
1.0259s front=Obsidian
1.1915s HELD user key type=12 code=56      ← 用户的键被扣住
1.2074s HELD user key type=12 code=56
1.3430s restored to Claude
1.3469s REPLAYED 2 events to front=Claude  ← 落地后重放
listen: 1.6433s type=12 userData=0x41474E54 front=Claude   ← 第三方 tap 看到带标记的重放
Obsidian 页内 keydown 监听: []                                ← 目标一个键都没收到
```

实际窗口只有 3–7 ms，这条是保险不是主力。**已并进 helper**（`HeldKeys`，helper/main.swift）：
守卫在决定还回的那一刻发布「正在还回」，托管 tap 从那一刻起扣住用户的键盘事件（逃生
快捷键不扣），落地后带魔数重放；只扣守卫会还回的情形，用户自己切过去的仍按围栏原来的
逻辑吞掉并提示。有界：500ms 没还回就丢弃计数，一次最多 64 个。托管 status 里
`heldKeys` / `replayedKeys` / `droppedKeys` 可见。

用真实 helper 实测（测试钩子 `test_guard_delay` 把还回人为延后，`aom-hidkey code 56`
在窗口里注入一个 Shift）：

```
延后 150ms：heldKey=2 replayPassed=2；status: heldKeys=2 replayedKeys=2 droppedKeys=0
  focusEvents: "took the foreground; gave it back to <用户的应用> in 153ms via SkyLight;
                replayed 2 held key event(s)"
延后 600ms（超过 500ms 上限）：heldKeys=2 replayedKeys=0 droppedKeys=2
```

两条并进时量出来的：

- 重放要投 **session** tap，不能像原型那样投 HID tap：投 HID 会刷新守卫边界 3 读的
  `.hidSystemState` 时钟（`hidprobe`：投 HID 后 any-type 时钟归零，投 session 不变），
  应用紧接着的第二次 activate 会被判成「硬件输入 0.08s 前，不跟用户抢」而留在前台。
- 还回被人为延到 300ms 以上时，用户的全屏 Space 已经被切走（实验四的 +280ms），
  切换过程里有一个非键鼠类型的事件把 any-type 的 HID 时钟归零（`hidwatch`：typed-min
  仍是 0.22s 时 any-type 变 0.001），之后的第二次翻转守卫会放行。真实的 3–7ms 还回
  不触发 Space 切换，150ms 的延后也没有；没查那个事件是什么类型。
- 原型里 `-O` 编译 `let replay = held` 拿到空数组的坑没有查到根因（那里 held 是
  main.swift 顶层脚本变量，被 @convention(c) 回调和另一根线程共用）；正式代码把缓冲
  收进类的私有属性、两端都经同一把锁的方法访问、仍显式 `Array(held)`，
  上面的 heldKeys == replayedKeys 就是它在 -O 下的验证。

## 实验六：AppleScript 的隐性代价——TCC 面板

对后台 Notes 发第一条 Apple Event（`make new note`）：8.86 s 处前台变成
`UserNotificationCenter`（授权面板），osascript 阻塞，面板一直挡着直到请求进程被杀。
`desktop_script` 每换一个目标应用，第一次就会在用户屏幕正中弹一个抢焦点的面板。

**已实现**：发送前用 `AEDeterminePermissionToAutomateTarget(askUserIfNeeded: false)` 查
（`automationPermission`，helper/main.swift）：已授权直接发；没问过的返回
`automation_consent_needed`（写明会弹面板、去「系统设置 > 隐私与安全性 > 自动化 > 宿主 >
目标」预授权），只有带 `allow_prompt:true` 才放它弹；拒过的返回 `automation_denied`。
宿主名运行时查 responsible process（TCC 记在它头上，设置里列的也是它），不写死。
`{op:"capabilities"}` 多报 `automation: granted | undetermined | denied`。API 10.14 起才有，
查不了时照旧发并在结果里注明可能弹面板。实测：Finder（已授权）直接跑通；Google Chrome
（未决定）被拒、前台全程留在用户的应用上，没有面板。

## 实验七：虚拟显示器——agent 自己的舞台（`vd.m` / `vdhold.m` / `spaces.m` / `movespace.m`）

私有 `CGVirtualDisplay` 系列类从普通进程就能建一块 1920×1080 的显示器（本机 ID 5–11，
bounds 从 (1512,0) 起，进程退出即消失）。Obsidian 经 CDP `setBounds` 搬上去，
`CGDisplayCreateImage` 截到完整画面（`stage.png`，2.2 MB，Obsidian 的 Git 远程选择框
都在），用户的主屏上什么都没有。

顺带撞出一条：用户停在全屏 Space 时，**主屏桌面上别的应用的窗口 AX 一律隐藏**
（Obsidian `AXWindows`=0、TextEdit 文档窗 `AXWindows`=0，而 CG 窗口都在、都在 Space 1）；
搬到虚拟屏之后 Obsidian **`AXWindows`=1**——虚拟屏有自己的 Space，不受主屏全屏的过滤。
舞台不只是「窗口不盖到用户脸上」，它还让 AX 在用户全屏时重新看得见。

限制：`SLSMoveWindowsToManagedSpace` 从普通进程调无效（窗口留在 Space 1）；原生应用
搬窗只能靠 AX 位置写入（用户全屏时看不见→写不了）、Apple Events `set bounds`（TCC 面板）、
或事件记录拖标题栏（这次因应用同意面板 60 秒无人回答而没测成）。

## 已实现：helper 里的毫秒级前台守卫（`FrontGuard`，helper/main.swift）

一根独立线程每 1ms 读 WindowServer 的前台进程，被保护的 pid 一上前台就用
`SLPSSetFrontProcessWithOptions` 设回用户最后待着的应用。被保护的三类：托管中且 agent
模式的应用（随 hold/接管/交还/release 同步）、agent 以 `activate:false` 拉起的应用的
启动期（10 秒限时）、动作层观察窗内的目标（菜单域 AXPress）。四道边界与托管层同源；
第三道改读 `.hidSystemState`——agent 自己的 postToPid / 事件记录不刷新它，所以 agent
一直在打字也不会把守卫关掉，而用户 Cmd-Tab / 点过去是硬件事件，守卫让路。停手规则看
爆发：10 秒 5 次。

用真实 helper 实测（`guardtest.mjs`，直接喂 stdin 协议，100ms 采样器旁观 14 秒）：

```
open Obsidian (activate:false)
  -> "Obsidian took the foreground; gave it back to Claude in 4ms
      (launch-time activation; guarded for 10s)"
hold Obsidian; osascript 'activate'
  -> lock_status: focusRestored: 2, frontmost: false
采样器 135 个样本：前台始终是 Claude
```

`desktop_app {op:"status"}` 报 `frontGuard: available|unavailable`，`frontGuardNote` 写明不可用
时缺的是哪个私有符号（SkyLight 的两个、Carbon 遗留的 GetProcessPID / GetProcessForPID 任一
解析不到）或是起线程前那次探测 WindowServer 没答（没有窗口服务器会话）；不可用时全部退回原来的
通知路径，不崩也不假装在管。托管状态里的 `focusEvents` 列出最近几次「它抢了、我们怎么处理的」。
`test/focus.mjs` 加了一条「0.9 s 内已回到用户应用」的断言，旧路径过不了；九条全绿，
`npm run test:bg` 全绿（两条既有的 SKIP 与此无关）。

跑套件时撞到的两条，都已处理：① 边界三的阈值起初设 0.5s，fixture 响应用户按键后
+0.6s 才激活，被判成「应用自作主张」而还回——改成与托管层同一个 1.2s；② SkyLight 直设
有一次 50ms 没落地（之前四次都是个位数毫秒，没查清 WindowServer 拒的是什么），现在
半个验证窗没落地就换 AppKit 的 `activate(.activateIgnoringOtherApps)` 再试，仍没落地则
下一拍重试，重试计入爆发上限所以有界。事件里写明走的是 SkyLight 还是 AppKit。

## 已实现：应用对象通道（`desktop_web`，mcp/web.mjs + helper `cdp_port`）

实验二接进了工具面。`desktop_app {op:"open"}` 对 bundle 结构是 Electron / CEF 的应用默认
直接 exec `Contents/MacOS/<CFBundleExecutable>`，带 `--remote-debugging-port=<空闲端口>
--disable-backgrounding-occluded-windows --disable-renderer-backgrounding`（`cdp:false` 关掉；
非 Chromium 应用要 `cdp:true` 直接报 `cdp_unavailable`）。仍是后台拉起：pid 照常进
agentOpenedPids、过应用同意闸、进 FrontGuard 的 10 秒启动期保护；结果带 `cdp:{port, readyMs}`。
端口只能在启动时给，所以只对 agent 自己拉起的进程存在：helper 记 pid→端口，`desktop_web`
每一步先向 helper 查 `cdp_port`（走 resolveApp，同意闸和接管边界因此一并生效），查不到就是
`cdp_unavailable` 并写明原因（用户开着的实例 / 不是 Chromium 应用 / 端口 8 秒没起来 / 二进制
带参即退——最后一种退回 LaunchServices 正常打开，把原因写进 `cdp.unavailable`）。

工具面对齐 agent-in-chrome：`targets` / `read`（可交互元素表，ref 绑元素、重载才失效）/
`click`（ref | selector | 坐标，真鼠标事件；被遮挡拒绝，`method:"dom"` 改调 `.click()`）/
`type`（`Input.insertText`，`perKey` 逐键）/ `key` / `eval` / `screenshot`（存文件，`inline` 附图）。
页面回来的一切标 `_fromApp`。WebSocket 用 Node 22 内置的；更低版本调用时明说。

**实测**（`test/web.mjs`，被测应用运行时探测，用户开着的实例不碰；本机样本 Obsidian 1.13.7、
draw.io；100ms 采样器旁观 20 秒；探针元素由 eval 塞进页面、验完删掉，应用内容不改）：

| 步 | Obsidian | draw.io | Postman |
|---|---|---|---|
| open（exec→注册→端口可连） | 465–517 ms，端口 205–216 ms 就绪 | 774 ms，端口 311–571 ms | 1563–1783 ms，端口 1215–1333 ms |
| targets / eval / read | 16–28 / 27–71 / 9–19 ms | 125 / 30 / 8 ms | 66–89 / 33–38 / 115–128 ms |
| click（ref，鼠标事件，`isTrusted` 为真） | 27–82 ms | 793 ms（首次） | 94–524 ms |
| type（insertText，含中文和重音） | 72–160 ms | 24 ms | 49–307 ms |
| key Escape | 37–219 ms | 7 ms | 9–15 ms |
| screenshot（2400×1600 PNG，被 Claude 盖住） | 145–255 ms，~340 KB | 92 ms | 246–263 ms |
| 采样器 | 192 样本 0 翻转 | 58 样本 0 翻转（三轮） | 用户在用机器，见下 |

**Figma 不吃这个参数**：进程起来、注册成应用，8 秒内端口始终没开——`open` 返回
`cdp.unavailable` 写明原因，应用照常在跑（这就是 noPort 分支的第一个真实样本；本机 23 个
Electron 只跑了这四个）。

启动自激活由 FrontGuard 还回：Obsidian 每次一段，3–6 ms；draw.io **三段**（三轮各三条事件），
分别 2–3 / 2–7 / 9–11 ms。**人在用机器时守卫不还**（边界三，与托管层同源）：Postman 那轮用户正在敲键盘，open 结果是
`took the foreground; hardware input 0.17s ago — left it (not fighting the user)`，采样器随后
看见 Postman、Figma 各在前台一段——这是设计如此：agent 拉起的窗口这时会真的出现在人面前，
套件把它记成 SKIP 并附守卫的原话，不算红。一次 draw.io 套件里采样器在 1.04 s 处逮到过它一个样本
（1.15 s 回到用户应用）；那次前台是另一个并行跑测的 fixture 在动键鼠，之后三轮带守卫事件
的复测都是三段全还、采样零翻转——没有复现，所以只记不下结论。

Obsidian 真实剧本（不是探针）：`read` 38 个元素 3.2 KB → `click` 侧栏「打开命令面板」
（56 ms）→ `type "daily"`（7–10 ms，面板输入框值为 `daily`，首条建议 `daily`）→ `key Escape`
（9 ms，面板关闭）。窗口全程不是 key window（`document.hasFocus()` 为 false），insertText 照样
落进焦点输入框。原型「Escape 没关面板」的原因不是键值：那次 vault 里一个插件在启动后弹了
自己的 prompt，命令面板叠在它上面，Escape 关掉一层 `.prompt` 还在；这次 `click` 的遮挡检查
先一步逮到了那层 `div.modal-bg`，拒绝并说明。

**两条边界，都是量出来的：**

- **Cmd / Ctrl 组合键不发。** 窗口不在前台时，`Input.dispatchKeyEvent` 一个 `meta+a` 或 `ctrl+a`
  的 keyDown 让 Obsidian 的整个 DevTools 端点挂死：同一连接、新开连接的 `Runtime.evaluate`
  全部不再应答，进程只能 kill；`shift+a`、`alt+a` 正常（12–37 ms）。原因没查清（多半是主进程
  的菜单加速器在等一个不会来的回应）。`key` 对 `meta` / `ctrl` 直接 `key_refused`，指回
  `eval`（应用自己的命令 API）或 `desktop_input keys:["cmd+…"]`（事件记录路径，不经 CDP）。
- **已在跑的实例接不上，这是启动参数的天然边界。** 两个 disable-* 防节流参数和端口一样只在
  argv 里生效。若以后要给**用户自己开着的** Electron 应用截图（被遮挡时 `captureScreenshot` 会
  挂住，实验二），可试的方向是 Claude 桌面版 app-cu-helper 的做法：截图前在 WindowServer 层
  戳一下被遮挡窗口（`wakeChromiumCompositor`，SkyLight 的 `SLSDisableUpdate` /
  `SLSReenableUpdate`，见 docs/PRIOR-ART-CLAUDE-CU.md，静态分析所得、未实测）。但那只解决出帧，
  没有端口仍然没有 CDP——对那类实例的输入还是 AX / 事件记录那几档。
- **第二实例会把参数丢掉。** 上一个实例还在退出时再 open，直接 exec 的新进程把启动交给旧的
  然后退出（`.exited`），退回 LaunchServices 打开——旧的恰好这时没了，于是拉起的是一个
  **没有端口**的新实例，`cdp.unavailable` 如实写明。跑测里撞到过一次。

## 已实现：舞台（`helper/stage.swift`，`desktop_session {op:"stage"}`）

实验七做进了产品：`stage create / move / pip / status / release`，`desktop_screenshot {stage:true}`。
定向验证 `test/stage.mjs`（fixture 走 `aom-fixture-stage`，全套建一次显示器；`AOM_STAGE_KILL9=1`
再建一次量 kill -9）。本机（macOS 14.5，主屏 1920×1080 + 第二块 1512×982）多轮数据：

| 事 | 实测 |
|---|---|
| `create`（子进程起来、`applySettings`、显示器进活动列表） | 311–350 ms，显示器在 applySettings 后 52–82 ms 出现在 `CGGetActiveDisplayList` |
| 系统把舞台接在哪 | 单屏时接在主屏右侧 (1512,0)；双屏时接在主屏左侧 (−1920,0)——**不由我们定**，所以重叠检查 + `CGConfigureDisplayOrigin` 必须有（本机两种布局都没重叠，挪的那条没触发） |
| `move`，AX 路 | 254–256 ms（`setWindowOrigin` 自带的 250ms 确认等待），窗口落在舞台 (−1920,25) |
| `move`，Space 桥接路（强制 `via:"space"`） | 307–308 ms：`SLSBridgedMoveWindowsToManagedSpaceOperation(initWithWindows:spaceID:)` 交给 `SLSWindowManagementFallbackBridge.performAsynchronousBridgedWindowManagementOperation:`，`SLSCopySpacesForWindows` 从 [29] 变成舞台的 [204/206]，随后 AX 列出该窗口、位置写入落地。独立进程里对第二块显示器的 Space 也成（176→174→176）。**只需 FallbackBridge 这一步，`invokeFallback` 和 C 函数没轮到** |
| `move`，事件记录拖标题栏 | **四次都没动**（24 步 dragged、12ms 间隔，按在标题栏中点 +10px，回读 CGWindowList 位置不变）。原因没查；代码已砍，只留这条记录 |
| 舞台上的操作 | `desktop_do` AXPress 生效（status → `clicked:plain`）；`desktop_pointer` 按坐标点击走 `event_record`、`activated:false`，复选框翻转；用户前台全程不变 |
| `desktop_screenshot {stage:true}` | `CGDisplayCreateImage` 1920×1080，PNG 3.3 MB，fixture 完整在内；注意舞台有自己的一份菜单栏（前台应用名和状态图标会入镜），没有用户的窗口 |
| 画中画 | `NSPanel` non-activating + `.canJoinAllSpaces/.fullScreenAuxiliary`，8 fps `CGDisplayCreateImage`；显示/隐藏前后前台应用不变 |
| `release` | 子进程 `terminate` 后 84–118 ms 显示器从活动列表消失；窗口先按记住的 frame 由 AX 搬回 (40,284) |
| helper `kill -9` | 宿主子进程 200ms 轮询 `getppid()`，302 ms 后显示器消失 |
| 释放对象能不能删显示器 | **不能**：运行时方法表里 `CGVirtualDisplay` 只有 `dealloc`；独立进程里把最后一个引用置 nil 等 5 秒，活动列表仍多一块。所以显示器由 `axd --stage-host` 子进程持有，退出即释放 |
| 私有类桥接的坑 | `alloc` 不能拿 `AnyClass` bitcast 成指针再 `objc_msgSend`（段错误，Swift 的类存在型不是裸 Class 指针），走 `NSObject.perform`；描述符只给 name/maxPixels 时 `initWithDescriptor:` 返回 nil，vendor/product/serial/尺寸/三原色/白点/queue 都要给 |

降级：类不在 / 选择器不响应 / setter 不在 / init 返回 nil / applySettings 返回 NO / 活动列表没多一块，
逐级报 `stage_unavailable: <缺什么>`；Space 桥接类不在只影响 AX 看不见时那条路，错误里带
每一步前后的 Space 列表。没有 Screen Recording 时截图与画中画报 `screen_recording_not_granted`，
搬窗和操作不受影响。

## 路线判断

**没有走错，但缺两样**：一档「应用对象通道优先」的分层，和一个足够快的守卫。

| 档 | 通道 | 覆盖 | 抢前台 |
|---|---|---|---|
| 0 | 应用对象通道：CDP（Electron / CEF，`desktop_web`，已实现）、Apple Events（`desktop_script`）、REST、URL scheme / Shortcuts、文件或数据库直写 | 本机约 45 / 78 | 无（Apple Events 的 TCC 面板除外；CDP 只有启动那一下，守卫毫秒级还回） |
| 1 | AX 动作 / 属性写 | 申报了 AX 的应用 | 建窗口的菜单动作会引发 B 类，守卫 7ms 还回 |
| 2 | 事件记录路由的鼠标键盘 | 有窗口的应用 | 无 |
| 3 | HID + 微激活 | 任何应用 | 必抢，显式 |

## 下一步（按价值排）

1. ~~CDP 档接进 `desktop_*`~~ 已做（上节）。还没做的：Cmd/Ctrl 组合键挂死的根因；其余
   Electron / CEF 应用的可用性（本机 23 个只跑了 Obsidian 与 draw.io）
2. ~~舞台~~ 已做（见「已实现：舞台」）。剩下的：Electron 用 CDP `setBounds` 搬（现在走
   AX / Space 桥接也能搬，CDP 只是快）；事件记录拖标题栏为什么不动没查
3. ~~键盘扣住-重放并进托管 tap（实验五）~~ 已做
4. ~~`desktop_script` 调用前查 Automation 权限~~ 已做
5. 没做的：两个没试的 SkyLight 符号、Flutter 的 AX 覆盖、第二登录会话

## 按栈实测（2026-09-03 追加，全文见 `docs/STACKS.md`）

四档表回答「有哪些通道」，这张回答「每种栈的 AX 到底给多少」。全部只读实测：

| 栈 | 样本 | AX 首读 | 节点 / 可操作 | 对象通道 | 拉起自激活 | 该走哪档 |
|---|---|---|---|---|---|---|
| native | TextEdit / Finder | 165ms / 1.07s | 47 (85%) / 301 (43%) | sdef | 否 | 0（sdef）→ 1 |
| qt | Free Download Manager | 142ms | 24（只有控件） | url | 否 | 1 → 2（列表靠坐标） |
| flutter | 企业微信 | **8–14s** | 787 (17%) | url | 未测 | 1，按角色过滤 / 分段 |
| jvm | WebStorm | **30s 超时** | ≥2000 (74%) | url、REST 在线 | 未测 | 0（REST）→ 1 分段 |
| catalyst | Weather | `query` 449ms；`read_window` **打崩 helper** | — | url | 是，守卫 5ms 还回 | 待修 |
| electron | Obsidian（拉起）/ ZCode / Claude / Notion | 65ms | 8–9 个 AXGroup + 不透明区；Notion 0 窗口 | cdp（仅拉起）、url | 是，守卫 1ms 还回 | 0（CDP） |
| tauri | Clash Verge | 1.05s | 3（网页不发布） | url | 未测 | 2（坐标） |
| cef | SKIP：本机没有 CEF 主栈的应用 | | | | | |

结论：Electron 单独做 CDP 不是偏心，是它的 AX 树里**没有内容**（其他栈至少有控件），
且 Tauri 与之同病但没有 CDP 可接。Flutter / JVM 的短板是每次读要秒级，靠过滤和分段解决，
不需要新通道。栈识别已进 `desktop_app {op:"list"|"stack"}` 和 `desktop_overview`。
