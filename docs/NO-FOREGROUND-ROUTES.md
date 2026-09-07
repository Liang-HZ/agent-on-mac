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
| B | 被操作的应用**自己**上前台（启动、建窗口的动作、弹窗） | 从外部**禁止它激活**不行（实验三），但**能从源头拒掉它的请求**（2026-09-05 实验九～十三：LS 后台拉起 + `LSPermittedFrontASNs` 闸门，20 秒 66 次自抢零翻转），落地前先靠 3–7ms 还回（实验四，已在 helper 里） |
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
经 `NSWorkspace.openApplication`（`activates:false`）拉起，调试端口从
`OpenConfiguration.arguments` 送进 argv：`--remote-debugging-port=<空闲端口>
--disable-backgrounding-occluded-windows --disable-renderer-backgrounding`（`cdp:false` 关掉；
非 Chromium 应用要 `cdp:true` 直接报 `cdp_unavailable`）。

> **2026-09-05 改了拉起方式**：原来这里是直接 exec `Contents/MacOS/<CFBundleExecutable>`
> ——LaunchServices 的 `open` 命令行不把参数交给 argv，所以当时以为只能这么做。实验九量到
> 直接 exec **绕过了 macOS 自带的那道源头闸门**（经 LS 后台拉起的应用，`NSApp.activate`
> 12 秒 24/24 被拒；同一 fixture 裸二进制 exec 是 13 次 activate、占前台 3.96s、Space 切 3 次）。
> `OpenConfiguration.arguments` 实测把参数送得到：Obsidian 端口 **354–662 ms** 就绪，
> `/json/version` 返回 `Chrome/128 … obsidian/1.7.7`。改完之后不再需要「等它注册成应用」的
> 15 秒轮询（`openApplication` 的回调直接给 `NSRunningApplication`），也不再有 `Process`
> 对象要收尸；「第二实例把参数丢掉」那条判据从「子进程启动即退」换成「回来的是个老 pid」。

仍是后台拉起：pid 照常进
agentOpenedPids、过应用同意闸、进 FrontGuard 的 10 秒启动期保护；结果带 `cdp:{port, readyMs}`。
端口只能在启动时给，所以只对 agent 自己拉起的进程存在：helper 记 pid→端口，`desktop_web`
每一步先向 helper 查 `cdp_port`（走 resolveApp，同意闸和接管边界因此一并生效），查不到就是
`cdp_unavailable` 并写明原因（用户开着的实例 / 不是 Chromium 应用 / 端口 8 秒没起来 /
LaunchServices 把请求交给了已经在跑的那个实例——最后一种应用照常可用，只是没有端口）。

工具面对齐 agent-in-chrome：`targets` / `read`（可交互元素表，ref 绑元素、重载才失效）/
`click`（ref | selector | 坐标，真鼠标事件；被遮挡拒绝，`method:"dom"` 改调 `.click()`）/
`drag`（press → 多步 move → release，同样是真事件）/ `type`（`Input.insertText`，`perKey` 逐键）/
`key` / `wait`（通知驱动的等待）/ `eval` / `screenshot`（存文件，`inline` 附图）。
页面回来的一切标 `_fromApp`。WebSocket 用 Node 22 内置的；更低版本调用时明说。

**闸门按 op 归档**：`cdp_port` 那次查询带着 `op` 过去，helper 把 `click`/`drag` 归成写操作、
`type`/`key`/`eval` 再加一档文本注入（`eval` 按最严的 `set_value` 算——页面里一行 JS 就能做
点击和打字能做的一切），`read`/`targets`/`wait`/`screenshot` 只过应用同意闸。
`wait` 之所以是读：它只吃 `selector` / `text`，**不收 JS 判据**——收了就等于换个名字的 `eval`。

**一个 pid 只绑一张页面**：第一次动手时挑中的 target id 记下来，之后按 id 找回同一张，不再
「取列表里第一个 page」。应用自己弹一扇窗（Electron 的第二个 BrowserWindow、OAuth 弹窗、更新
提示）会在 `/json/list` 里排到前面，按「第一个」挑的话 `read` 返回 0 个元素、`click` 报
`no_match`，听起来像页面变了，其实是**换了一张页面**。现在每个结果都带 `target` /
`targetTitle`，多于一张时带 `targets:N`，跟回来的那次带 `followedTarget:true` 和一句话说明；
绑的那张真没了就回 `target_changed` 并列出候选，不猜（宁拒不猜，同 cua-driver）。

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

**fixture 实测**（`test/web.mjs` 的 fixture 段，被测对象是我们自己的
`test/fixture/electron`——界面已知，还带一个每 3 秒自己弹新窗口的挑衅开关；随机应用上测不了
下面这三行）：

| 事 | 实测（2026-09-05，本机） |
|---|---|
| `open` → 端口就绪 | 333–355 ms |
| `drag`（`#mx-dragsrc` → `#mx-droptarget`，12 步真事件） | 236–242 ms，页面判定 `drop:ok`（源上 mousedown、目标上 mouseup 都落在该落的地方） |
| `wait` 等一个 500ms 后才出现的元素 | 493–525 ms，`wokeOn:"notification"`，**读页 2 次**（装 MutationObserver + 拆）。同一格原来只能 80ms 一轮自己轮询 |
| `wait` 条件已经成立 | 1 ms，`wokeOn:"immediate"`，读页 1 次 |
| `wait` 等元素消失（`state:"gone"`） | 293 ms，`wokeOn:"notification"` |
| `wait` 等不到 | 到点返回 `matched:false, wokeOn:"timeout"`，是数据不是错误 |
| 挑衅开着（每 3 秒一扇新窗口）时 `read` / `click` / `drag` | 全部照常落在绑定的那张页面上，结果带 `followedTarget:true` + `targets:2` |
| 绑定的页面被应用关掉之后 | `target_changed` + 候选表，**什么都没做** |

**闸门端到端**（同一段，审计 A-1 那条修复的断言）：托管之后经命令收件箱翻成用户接管，
`desktop_web` 的 `click` / `drag` / `type` / `key` / `eval` 五个动作全部回 `takeover_by_user`，
`read` / `targets` / `wait` 照常；交还之后写操作立刻恢复。另一个会话（另一个 helper）握住同一个
应用时，写回 `custody_conflict`、读照常。

### 本机每一个 Chromium 内核应用，逐个实测（2026-09-06）

复现脚本 `docs/experiments/cdp/20260906-electron-survey.mjs`，逐行输出
`docs/experiments/cdp/electron-survey.tsv`。规矩：**用户正开着的实例不碰**（只验产品的
`already_running` 分支并记录，绝不退出它）；没开着的按产品路径后台拉起
（`desktop_app {op:"open"}` → LaunchServices，不 exec），跑 `read` / `click` / `screenshot`
最小套（点击落在我们自己 eval 塞进页面、验完删掉的探针按钮上，应用内容一个字符不改），
最后按 pid 收掉并核实真的没了。

25 个 bundle（23 electron + 2 cef）：

| 应用 | 端口就绪 | read | click 落地 / ms | screenshot | 自激活 / Space 切 | 备注 |
|---|---|---|---|---|---|---|
| AdsPower Global | 644 ms | 0 元素 / 53 ms | 是 / 223 ms | 17 KB / 487 ms | 0 / 0 | 启动页没有可交互元素，探针照样点得中 |
| Apipost | 546 ms | 6 元素 / 72 ms | 是 / 285 ms | 68 KB / 501 ms | 0 / 0 | |
| Bruno | 1685 ms | 20 元素 / 20 ms | 是 / 42 ms | 170 KB / 224 ms | 0 / 0 | |
| Cherry Studio | 1870 ms | 20 元素 / 21 ms | 是 / 36 ms | 378 KB / 175 ms | 0 / 0 | |
| Discord | 1598 ms | 0 元素 / 19 ms | 是 / 71 ms | 24 KB / 161 ms | 0 / 0 | 登录页 |
| draw.io | 624 ms | 5 元素 / 415 ms | 是 / 130 ms | 181 KB / 150 ms | 0 / 0 | |
| GitHub Desktop | 2744 ms | 6 元素 / 175 ms | 是 / 577 ms | 114 KB / 109 ms | 0 / 0 | |
| Pencil | 901–978 ms | 9 元素 / 19 ms | 是 / 51 ms | 370 KB / 259 ms | 0 / 0 | 第一次跑时 25 s 内没有 page target（`the app exposes no targets yet`），第二次正常 |
| Postman | 1283 ms | 16 元素 / 20 ms | 是 / 56 ms | 51 KB / 281 ms | 0 / 0 | |
| Qoder | 703 ms | 20 元素 / 305 ms | 是 / 310 ms | 142 KB / 271 ms | 0 / 0 | |
| Qoder CN | 3668 ms | 20 元素 / 149 ms | 是 / 150 ms | 170 KB / 402 ms | 0 / 0 | |
| Termius | 739 ms | 20 元素 / 22 ms | 是 / 65 ms | 115 KB / 402 ms | 0 / 0 | |
| Trae CN | 5403 ms | 20 元素 / 304 ms | 是 / 363 ms | 238 KB / 400 ms | **1** / 0 | 唯一一个抢到过一次前台的 |
| WorkBuddy | 2169 ms | 20 元素 / 48 ms | 是 / 126 ms | 196 KB / 297 ms | 0 / 0 | SIGTERM 之后还会自己再起一次，要按 pid 复查 |
| **Figma** | **从不开** | — | — | — | 0 / 0 | 单独盯了 **70 s**，端口一次都没应答 |
| **flomo** | **从不开** | — | — | — | 0 / 0 | 单独盯了 **69 s** |
| **Trae** | **从不开** | — | — | — | 0 / 0 | 单独盯了 **84 s**（同门的 Trae CN 5.4 s 就开了） |
| Antigravity IDE / Claude / Notion / Visual Studio Code / ZCode | — | — | — | — | — | 用户开着，只验 `already_running` 分支：如实回 `cdp_unavailable`，一个都没碰 |
| VideoFusion-macOS（cef）/ 企业微信（cef 框架） | — | — | — | — | — | 同上，用户开着 |

**读这张表的四点：**

- **成 / 不成的比例**：能后台拉起的 17 个里 **14 个吃 `--remote-debugging-port`**，3 个不吃。
  「8 秒等不到就是不吃」这个判据**站得住**——三个不吃的各盯了 69–84 秒，端口一次都没开，
  不是慢。
- **端口就绪时间跨度很大**：546 ms（Apipost）到 5403 ms（Trae CN），中位数约 1.3 s。
  `CDP_PORT_WAIT_S = 8` 对本机所有吃这个参数的应用都够。
- **前台**：17 次后台拉起里 **16 次 `selfActivationAttempts = 0`、`spaceSwitches = 0`**；
  唯一一次是 Trae CN 抢到一次，被守卫还回。
- **`already_running` 分支对用户开着的实例一律成立**，没有一个例外；名字解析对
  `Visual Studio Code` / `企业微信` 这两个**显示名和 localizedName 不同**的应用会走到拉起
  路径去（它们的 `localizedName` 是 `Code` / `WeCom`），拿到的是同一句
  `cdp_unavailable: … was already running`——结论一样，但走的是另一条分支，见 TODO 第 13 条。

**顺带修掉的一个泄漏**：`launchWithCdp` 原来等 LaunchServices 的回调 **15 秒**，超时就抛
「launch timed out」。Trae 和 Trae CN 这两个重应用超过 15 秒回调还没回来——**进程其实已经
在跑了**，而调用方拿不到 pid，于是既收不掉也驱动不了：survey 第一遍跑完，两个 IDE 就那么
留在机器上（实测，`ps` 里 pid 32773 / 33100 各带一串 helper 子进程）。修法是超时之后再自己
去进程表里按 bundle 找一遍（最多再等 20 秒），找得到就用它，找不到才算失败。修后同两个应用
都拿得到 pid，Trae CN 端口 5403 ms 就绪并跑完整套。

**端口活得过 helper 重启**：`cdpPorts` 是内存字典，helper 一重启就空了。不需要落盘——端口是
启动参数，写在那个进程自己的 argv 里，`sysctl KERN_PROCARGS2` 读得回来（和
`ps ww -o args=` 是同一份数据）。这同时否掉了「落盘会新增一条信息暴露面」这个顾虑：
argv 对同一个用户的任何进程**本来就可见**（实测 `ps ww -o args= -p <pid>` 完整打印那一行），
落不落盘都一样，而落盘还多一份会过期的副本。返回体里的 `portSource` 说明这一次是
`launch`（本 helper 拉起时记的）还是 `argv`（恢复的）。断言在 `test/web.mjs`：SIGKILL 掉
自己那个 helper、等它被 server 重拉，`desktop_web` 对同一个 pid 照常可用且 `portSource:"argv"`。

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

- **Cmd / Ctrl 组合键：现在发得出去，撞上模态框会当场认出来。**
  根因先说清楚：裸的 `meta+a` keyDown 之后 Obsidian 1.13.7 的端点不再应答，
  `sample <pid> 2` 的主线程栈是 `-[NSMenu performKeyEquivalent:]` →
  `-[NSMenuItem _corePerformAction]` → `sendAction` →（应用自己的 JS）→
  **`-[NSAlert runModal]`** → `-[NSApplication _doModalLoop:]`。
  **不是 CDP 挂了，是应用弹了一扇模态窗**：那一发键走了 AppKit 的菜单快捷键匹配，
  命中的菜单项开了一个 NSAlert，模态 run loop 占住主线程，主线程上的 DevTools 端点
  （连 `/json` 一起）就此不答。`CGWindowListCopyWindowInfo` 同时刻多出一扇 260×232 的无名窗口。

  上一轮据此把这类键**一律拒发**，理由是「没有办法事先知道哪个菜单项后面是模态框」。
  事先确实不知道，**事后当场知道**——这是这一轮量出来的新事实
  （`docs/experiments/cdp/20260906-modal.mjs`，Obsidian 1.13.7，后台拉起）：

  | 同一时刻问谁 | 答不答 |
  |---|---|
  | CDP `keyUp`、随后的 `Runtime.evaluate` | 各等满 3 s，不答 |
  | `http://127.0.0.1:<port>/json` | 2 s 无应答 |
  | **AX `windows`（按 pid）** | **3 / 4 / 3 ms** |
  | **AX `read_window`（按 pid）** | **23 / 26 / 18 ms**，读回那扇框：`modal:true`、`subrole:AXDialog`、两段静态文本、两个按钮（Copy / OK） |
  | 按 pid 投一发 Escape 之后再 `Runtime.evaluate` | **2 ms**，回 4 |

  模态 run loop 仍然在跑 run loop，AX 的请求走的是它认的那些 source——所以**端点死着的时候
  AX 是活的**。产品据此改成：

  1. 编辑命令（`cmd+a/c/v/x/z`）照旧走 `Input.dispatchKeyEvent` 的 `commands:[…]`，
     渲染进程直接执行、不经菜单（Obsidian 上 20 ms 返回、不弹窗）。
  2. 其余组合键**投出去**。投完若 ≤1.5 s 内端点不应答，就按 pid 用 AX 查模态窗
     （helper 新命令 `cdp_modal`），有就答 `modal_opened`，带上框上的字、按钮、
     「端点挂住了」这个事实和三条救法。
  3. 只有调用方显式 `dismiss:true` 时才按 pid 投一发 Escape（事件记录路径，**绝不系统级**），
     并核实端点真的回来了。替人按掉一扇他没看见的对话框是调用方的决定，不是这条通道的默认。
  4. `dismiss:true` 在**任何** op 上都先做这一步。这个洞是撞出来的：一次组合键把应用弄出
     一扇框、报了 `modal_opened` 之后，**下一次** `desktop_web` 调用连 `/json` 都问不到，
     于是「再调一次带 dismiss:true」这条救法自己也走不通。

  **顺带修掉一个真 bug**：`listTargets` 的 `fetch` 没有单次超时。端点被模态占住时 TCP 连接
  照样被内核收下、永远没有回应，于是那个 `fetch` **永不 settle**，`while (Date.now() < deadline)`
  一次都不复查——整条 `desktop_web` 调用挂到 MCP 那一层的 40 s 才断，报出来是「rpc timeout」，
  看不出是应用弹了框。加了 1.5 s 的单次上限之后，同一现场 11.6 s 就以
  `cdp_connect_failed` 返回（10 s 是 DevTools 就绪预算）。

  **实测（`test/web.mjs` fixture 段，2026-09-06）**：fixture 页面按 `cmd+g` 经 IPC 让主进程开
  一扇真的 `NSAlert`（`dialog.showMessageBoxSync`）。`cmd+d`（页面自己处理）7 ms 返回、
  `endpointAlive:true`、页面 status 变成 `menu:do-thing`；`cmd+g` 回 `modal_opened` 并带出
  `MX MODAL PANEL` 与 `MX Cancel` / `MX OK` 两个按钮；`dismiss:true` 之后端点 **33–62 ms** 回来，
  而且应用报的是 `modal:closed:1`——**Escape 真的落在了那扇框的取消按钮上**，不是「没报错而已」。

  **一条 A/B 的诚实记录**：经 CDP 投出的组合键**到得了渲染进程，到不到得了原生菜单看应用**。
  同一份 fixture（Electron 40.10.6）里把 `MX Do Thing` 绑到 `CmdOrCtrl+E`，一发 `meta+e` 之后
  菜单项一次都没执行（click 里写文件的探针没落地，status 停在 `ready`）；而页面自己
  `keydown` 处理的 `cmd+d` / `cmd+s` 每次都执行。Obsidian 那边的栈证明它**到得了**菜单。
  所以「组合键会不会触发菜单项」是应用/版本相关的，产品不做承诺，只承诺**撞上模态能认出来**。
- **已在跑的实例接不上，这是启动参数的天然边界。** 两个 disable-* 防节流参数和端口一样只在
  argv 里生效。若以后要给**用户自己开着的** Electron 应用截图（被遮挡时 `captureScreenshot` 会
  挂住，实验二），可试的方向是 Claude 桌面版 app-cu-helper 的做法：截图前在 WindowServer 层
  戳一下被遮挡窗口（`wakeChromiumCompositor`，SkyLight 的 `SLSDisableUpdate` /
  `SLSReenableUpdate`，见 docs/PRIOR-ART-CLAUDE-CU.md，静态分析所得、未实测）。但那只解决出帧，
  没有端口仍然没有 CDP——对那类实例的输入还是 AX / 事件记录那几档。
  **想复现这个挂住，遮挡造出来了、挂住没复现**（2026-09-05 第二轮，
  `docs/experiments/no-foreground/20260905-occlusion.mjs`）。第一轮卡在造不出遮挡——用另一个
  同尺寸同坐标的窗口去盖，两边的 `document.visibilityState` 都还是 `"visible"`，**盖不满
  一整块显示器就判不成遮挡**。改成把两个实例都搬到**舞台**（虚拟显示器）上、再用一扇不透明、
  盖满整块显示器的窗口去盖（`bin/aom-cover`），信号就动了：

  | 实例 | 盖住之前 | 盖住之后 | 盖住时的 `captureScreenshot` ×3 |
  |---|---|---|---|
  | A：带两个 `--disable-*` 参数 | visible | **visible** | 37 / 32 / 51 ms（26 KB） |
  | B：只带 `--remote-debugging-port`（对照） | visible | **hidden** | 49 / 30 / 53 ms（26 KB） |

  两条分开的结论：**那两个启动参数确实有效**（第一次量到）；而 **「occluded → captureScreenshot
  挂住」在这台机器上不成立**——B 明明进了 `hidden`，三连拍仍然 30–53 ms，和没被盖住时一样；
  全屏档（遮挡物真的进原生全屏、自己占一个 Space）B 照样 `hidden` 且照样 30–34 ms。
  所以 `SLSDisableUpdate` / `SLSReenableUpdate` 那条救法**没有必要试**：没有一个能稳定复现的
  挂住场景给它救。实验二那次挂住的场景与此还差一个变量（遮挡物是 Claude 的全屏窗口、在主
  物理显示器上），而那个变量只影响系统判不判 occluded，而对照组已经**确实**进了 `hidden`。
- **第二实例会把参数丢掉。** 上一个实例还在退出时再 open，LaunchServices 把请求交给旧的那个
  实例，argv 里的端口永远到不了。判据是「回来的 pid 在 open 之前就已经在跑」，`cdp.unavailable`
  如实写明。跑测里撞到过一次（改成 LS 路径之前是「直接 exec 的新进程启动即退」，同一件事）。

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
| `move`，事件记录拖标题栏 | **不成，根因已查清：这条路少的是「按钮按着」这个状态，不是事件**（下面单列一段）。代码没有，也不会有 |
| `move`，CDP `Browser.setWindowBounds` | **不成，Electron 没有这几个方法**：浏览器级端点上 `Browser.getWindowForTarget` / `setWindowBounds` / `getWindowBounds` 全答 `-32601 wasn't found`（Obsidian 的 Chrome 128 与 fixture 的 Electron 40.10.6 两个版本都是），而同一条连接上 `Browser.getVersion` 正常。代码写过、量过、按仓库规矩删了 |
| **全屏窗口搬走再搬回** | 全屏窗口**写不进 AXPosition**（实测「did not land」），所以要先退出全屏；退出之后它的 frame 已经变了（企业微信实测 `[0,0,1920,1080]` → `[0,25,1920,989]`），照那个 frame 搬回去，用户拿回来的是一扇不再全屏、还矮了一截的窗口。现在 `StagedWindow` 记 `wasFullScreen`，`move` 的返回体带 `leftFullScreen`，`move back` 带 `fullScreenRestored`，还不回去就进 `failed`。实测两个样本逐位还原：企业微信 `[0,0,1920,1080]` → 舞台 → `[0,0,1920,1080]`；`aom-fixture-stage`（`AOM_FIXTURE_FULLSCREEN=1` 才可全屏）同样。断言在 `test/stage.mjs` 第 6c 段（机器有人在用时跳过——进全屏会新建一个 Space 并切过去） |
| 舞台上的操作 | `desktop_do` AXPress 生效（status → `clicked:plain`）；`desktop_pointer` 按坐标点击走 `event_record`、`activated:false`，复选框翻转；用户前台全程不变 |
| `desktop_screenshot {stage:true}` | ScreenCaptureKit 1920×1080，PNG 120–124 KB，fixture 完整在内；**按授权名单排除**——舞台是一块真的显示器，别的进程也能往上面开窗，所以只留 agent 自己搬上去的那几个 pid（外加 helper），其余应用在 `SCContentFilter(display:excludingApplications:)` 里排掉。返回体带 `capture`（`screencapturekit` / `cgdisplay`）、`permittedPids`、`excludedApplications`。注意舞台有自己的一份菜单栏（前台应用名和状态图标会入镜），没有用户的窗口 |
| 排除到底生不生效（A/B） | 同一时刻、同一块舞台：放一扇盖满整块显示器的**非授权**窗口（`aom-cover`）之后，SCK 那张图在被搬上舞台的窗口中心读到 **lum 238**（fixture 的浅色），强制走 `CGDisplayCreateImage` 的对照张同一点读到 **lum 0**（遮挡物的黑）。`excludedApplications` 里含 `aom-cover` 的 pid，`permittedPids` 里没有它 |
| 幽灵光标 | 非激活 `NSPanel`（`.borderless + .nonactivatingPanel`、`canBecomeKey/Main` 都是 false、`ignoresMouseEvents`、`level = .statusBar`、`canJoinAllSpaces + fullScreenAuxiliary`），跟着每一次指针动作挪到落点、2.5 秒后淡出。**默认关着**（`desktop_session {op:"stage", stage:"ghost", show:true}` 或 `AGENT_ON_MAC_GHOST_CURSOR=1`）。实测：落在目标窗口所在的那块显示器上（舞台就是一块显示器，所以同一段代码覆盖）、用户前台不变、**不进按窗口抓的截图**（同一个像素点开关前后一模一样） |
| 画中画 | `NSPanel` non-activating + `.canJoinAllSpaces/.fullScreenAuxiliary`，8 fps `CGDisplayCreateImage`；显示/隐藏前后前台应用不变。**它是界面，不是一张图**——落在画面上的点击/拖拽/右键/滚轮/按键转给舞台上那一点的那扇窗，单发耗时 **1.6 ms**（见下面一段） |
| `release` | 子进程 `terminate` 后 84–118 ms 显示器从活动列表消失；窗口先按记住的 frame 由 AX 搬回 (40,284) |
| helper `kill -9` | 宿主子进程 200ms 轮询 `getppid()`，302 ms 后显示器消失 |
| 释放对象能不能删显示器 | **不能**：运行时方法表里 `CGVirtualDisplay` 只有 `dealloc`；独立进程里把最后一个引用置 nil 等 5 秒，活动列表仍多一块。所以显示器由 `axd --stage-host` 子进程持有，退出即释放 |
| 私有类桥接的坑 | `alloc` 不能拿 `AnyClass` bitcast 成指针再 `objc_msgSend`（段错误，Swift 的类存在型不是裸 Class 指针），走 `NSObject.perform`；描述符只给 name/maxPixels 时 `initWithDescriptor:` 返回 nil，vendor/product/serial/尺寸/三原色/白点/queue 都要给 |

### 画中画是界面：面板里的一下 = 舞台上的一下

画中画中间是一张 8fps 的舞台截图。图片不接受操作，所以"面板里什么都点不动"曾经是它的
默认行为——舞台上的应用点不了，**舞台上弹出来的系统对话框也点不了**，而后者恰恰是用户
最需要伸手的地方（授权面板落在目标应用的窗口所在的那块显示器上，应用在舞台上，面板就
也在舞台上）。

**这条路走的是按窗口的事件记录投递**（`postMouseToWindow` / `backgroundScroll`，
和 `desktop_pointer` 的后台通道同一条）：

```
面板里的落点 (视图坐标, y 向上)
  → 去掉 scaleProportionallyUpOrDown 的居中留白、按缩放比还原
  → 翻成 CG 坐标 (y 向下)、映射到舞台显示器的全局坐标
  → CGWindowListCopyWindowInfo 取那一点上最靠前的窗口（层级 ≥ 0，排掉 helper 自己）
  → SLPSGetWindowOwner 拿 owner，事件记录写路由字段，SLPSPostEventRecordTo
```

三条性质是它被选中的原因，都实测：

| 性质 | 实测 |
|---|---|
| 转发一发的耗时 | **1.61 ms**（面板收到 → 投递返回；`pip.input[].ms`，断言上限 20 ms） |
| 不动光标 | 点完光标仍在用户点的地方 `[835,152]`，不在舞台范围 `[-1600,0,1600,900]` 内 |
| 不换前台 | 点击、打字、滚轮、拖拽全程 `frontmostApplication` 不变 |
| 目标不必是 agent 搬上去的 | 另一个进程开在舞台上的对话框（`bin/aom-stagealert`，pid 不在 `staged` 里）的 Allow 被按到；这条路**一层 AX 都不走**，所以 AX 看不见的窗口同样点得到 |

**键盘**要面板成为 key，而 key 不等于前台：非激活面板 `makeKeyAndOrderFront` 之后
`isKeyWindow=true`、`keyDown` 照常送到，而 `NSWorkspace.frontmostApplication` 在之前、
之中、之后三次采样都没变。所以键盘是**要来的**：`wantsKey` 默认 false，用户在画面里点过
一下才打开——不这样的话，随手点一下面板边框就把键盘从用户自己的应用那里拿走了，那和抢
前台一样讨厌，只是更难看出来。按键**不按落点派送**，只送给第一响应者，所以镜像视图还得
`makeFirstResponder`（漏了这一步的现象是：面板 isKey=true、keyDown 到了窗口、落点
`(-589, 846)` 在内容视图之外、转发根本看不到它）。

`isMovableByWindowBackground` 因此必须**关掉**：开着的话落在画面上的每一下按压都被
AppKit 当成"拖窗口"，转发永远没有机会看到它。标题栏照常能拖。

### 画中画绝不能摆到舞台上

摆错屏的后果不是"看不见"那么简单：面板照样在窗口列表里、照样被截图截到，用户在截图里
看得清清楚楚，可是光标没有办法走过去——**面板上的一切，包括那颗「接管」按钮，一下也点不动**。

而位置**不是"设过就算数"**。实测（本机，主屏 1920×1080 + 内建 1512×982 + 一块舞台）：
同一段代码请求主屏右下角 `(1424, 82)`，`orderFrontRegardless()` 之后回读到的是
`(2936, 98)`——另一块显示器上；换一次运行（面板拉大到接近全屏那一档）回读到的是
`(-1900, 86)`，**就在舞台那块虚拟显示器上**。同样的配置在别的时刻又一次都不挪，所以这
不是某个 `collectionBehavior` 位引起的（`canJoinAllSpaces` / `fullScreenAuxiliary` /
`ignoresCycle` / `.floating` / panel vs window / `orderFront` vs `orderFrontRegardless`
九种组合逐个 A/B，都不挪），是窗口服务器按当时的显示器布局自己挪的。

所以现在：

- 候选屏先**按身份**排掉所有舞台。判据是 `CGDisplayVendorNumber == 0x1234 &&
  CGDisplayModelNumber == 0x5678`（舞台 descriptor 里写死的那一对），所以别的会话开的
  舞台一样排得掉——面板落到**任何**一块舞台上，用户都同样看不见、点不到。
- 摆完**回读一遍**，不在目标屏上就再设，最多三次，每次都记账；三次还不对就把实情写进
  `pip.placement`（`display` / `onStageDisplay` / `corrections` / `note`），不假装摆好了。
- `NSApplication.didChangeScreenParametersNotification` 上再对一遍：插拔显示器、别的会话
  建或撤舞台，都会重排。

同一个后果还有第二条路：**面板自己长出去**。`pip {width}` 是"要多大"，可见区才是硬边界——
只按宽高比算完就 `setFrame`、指望 AppKit 的 `constrainFrameRect` 收着是不行的，它只管顶边
不越过菜单栏、**不管宽度**：实测 `width:4000` 之后面板 frame 是 `[2616,98,1451,944]`，而那块
屏的可见区是 `[1920,32,1512,950]`，右边缘 4067 出界 635 点，「接管」按钮落在
`[3919,950,138,27]`，光标根本走不到。所以宽高先收进目标屏的可见区（高度顶到边就反过来收
宽度，画面比例不变），原点再往回挪。

「接管」按钮跟着这两条走：面板宽 240 / 480 / 4000 三档，按钮的 CG 矩形都整个落在**用户看得见
的**某块屏的可见区里，断言逐档验（宽 4000 那一档实测按钮在 `[3284,950,138,27]`，右边缘
3422 ≤ 3432）。

### 舞台上的外来窗口，收工时一并请回来

舞台是一块真的显示器，任何进程都能往上面开窗：被托管的应用自己弹的对话框、系统的授权
面板、别的应用碰巧落过去的窗口。它们不在 `staged` 里，所以"搬回原位"那一步原来一个都
不管——收工之后它们留在一块马上就要消失的显示器上。

现在 `move back`（`pid` 为空时，也就是接管和 `release` 走的那条）在搬完 `staged` 之后
扫一遍：**和舞台范围相交、且不是 helper 自己的**窗口，按目标屏的可见区错开摆回去。两条
路和搬上舞台时同一对——AX 看得见就 AX 写位置，看不见就先用 SkyLight 的 Space 桥接把它
挪进目标屏的当前 Space、AX 随即看得见再写位置；两条都不成就进 `failed`，写清楚卡在哪一
层（AX 有没有列出它、桥接的每一步 Space 列表），并指出在舞台释放之前它仍然可以在画中画
里点。实测样本 `bin/aom-stagealert`：接管前在舞台 `[-1400,272,380,188]`，接管后
`[544,569,380,188]`，在主屏上。

断言全在 `test/pipinput.mjs`。

### 事件记录拖标题栏为什么搬不动窗口（2026-09-06 查清）

**丢在哪一层，量出来了：事件送到了，窗口服务器的拖窗机制没启动。**

取证工具 `test/fixture/dragprobe.swift`（`bin/aom-dragprobe`）：一扇带标题栏的普通窗口，
覆写 `NSApplication.sendEvent` 把收到的**每一个**鼠标事件原样记下来（类型、`windowNumber`、
`locationInWindow`、`clickCount`、`NSEvent.pressedMouseButtons`、`keyWindow`、`NSApp.isActive`），
并覆写 `NSWindow.setFrame` / `setFrameOrigin`——AppKit 自己改窗口位置的话这两处会留下痕迹。
全程在**舞台**上做，用户的屏幕不受影响。

| 组 | 事件到了吗 | `pressedMouseButtons` | AppKit 改过窗口位置吗 | 窗口动了吗 |
|---|---|---|---|---|
| A 标题栏，事件记录，应用不在前台 | **到了**：down + 8×dragged + up，`win` 正确、`loc` 正确 | **0** | 没有（两个覆写一行没打） | 没动 |
| B 内容区 + `isMovableByWindowBackground=true` | 到了，同上 | **0** | 没有 | 没动 |
| C 标题栏，同时把**真光标**沿同一条路挪过去 | 到了，同上 | **0** | 没有 | 没动 |
| D 标题栏，先 `activate` 让应用成为前台、窗口成为 key | 到了（`active=1 keyWin=<那扇窗>`） | **0** | 没有 | **仍然没动** |
| E 同一扇窗、同一段标题栏，改走 HID（真光标 + 真按钮） | 到了 | **1** | —— | **动了**：−1920 → −1520，正好 +400，中途每一发事件里的 frame 都在跟着走 |

**结论**：判据是 `NSEvent.pressedMouseButtons`。事件记录这条路**按设计**不碰窗口服务器的
全局按钮状态（那正是它不跟用户抢光标的原因），而窗口的拖动是由窗口服务器按那个状态驱动的，
不是由送进应用的那几发事件驱动的。D 组排掉了「应用不在前台 / 窗口不是 key」，C 组排掉了
「光标没跟着走」。

**所以这条路不修**：要让它成立就得投真的 HID 按钮事件，那就是 E，也就是产品**已有**的回落
路径——而 E 会占用用户的光标。搬窗有两条更便宜的路，都已经在用：AX 写位置 254–256 ms、
Space 桥接 307–308 ms，而 E 那一次是 400 ms 加一次前台借用。断言在 `test/bgpointer.mjs`。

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
| 4 | **前台化**（`app {op:"activate"}` / `input {activate:true}`） | 任何应用 | **必抢，且是唯一会把用户从全屏 Space 里甩出去的一档**。3 档只是"借一下"，这一档是真的换人 |
| 横切 | **截图**（`desktop_screenshot`） | 任何应用 | 无。但它有一条别处没有的**前提**：**窗口必须在屏**——最小化、在别的 Space、只有菜单栏项，都答错误而不是图（`jvm/screenshot` 是这一格唯一的实测样本）。这条前提也正是 L1/L2 与它的分界：AX 读和事件记录都不要求窗口可见，截图要求 |

## 下一步（按价值排）

1. ~~CDP 档接进 `desktop_*`~~ 已做（上节）。~~Cmd/Ctrl 组合键挂死的根因~~ 已查清并做成产品
   （`modal_opened` + `dismiss:true`，见上）。~~其余 Electron / CEF 应用的可用性~~ 已逐个测完
   （25 个 bundle 的表在上面）
2. ~~舞台~~ 已做（见「已实现：舞台」）。**Electron 用 CDP `Browser.setWindowBounds` 搬——
   做不到，已判定**：Electron 根本没有实现 `Browser` 域的窗口方法。两个独立的 Electron 版本
   （Obsidian 1.7.7 / Chrome 128，和本仓库 fixture 的 Electron 40.10.6）在浏览器级端点上
   `Browser.getWindowForTarget` / `Browser.setWindowBounds` / `Browser.getWindowBounds`
   **全部返回 `-32601 wasn't found`**，而同一条连接上的 `Browser.getVersion` 正常应答。
   那几个方法在 Chrome 里由浏览器进程的窗口控制器实现，Electron 没有带上。所以这条「更快的
   路」不存在，搬窗只有 AX（254–259 ms）和 Space 桥接（306–308 ms）两条。按仓库规矩
   （没有实测支撑的代码不留）实现出来的 `via:"cdp"` 分支已经删掉，只留这条记录。
   事件记录拖标题栏为什么不动**已查清**，见上面那一段——不修，因为要修就得变成 HID 那条路
3. ~~键盘扣住-重放并进托管 tap（实验五）~~ 已做
4. ~~`desktop_script` 调用前查 Automation 权限~~ 已做
5. ~~Flutter 的 AX 覆盖~~ 已测完（`docs/STACKS.md` 的完整交互矩阵）。
   （两个 SkyLight 符号已做，见实验八～十四）
6. **第二登录会话——这台机器上造不出来，判定不做**（2026-09-06 实测）。
   `dscl . -list /Users` 去掉系统账户之后只剩 **一个**（`simplelife`）；`who` 只有一条
   console（`simplelife console Sep 2 14:53`），整机只有 **1 个** `loginwindow` 进程。
   要造第二个登录会话就得**新建一个本机账户**——那是改本机的系统设置，这个项目不做（同一条
   规矩在实验六「AppleScript 的隐性代价」里写过）；而且快速用户切换会把整台机器从用户手里
   拿走。会话级的那几样（`LSPermittedFrontASNs` 名单、跨 helper 协调点）是 **per-login-session**
   的，所以「另一个登录会话里的 helper 会不会互相影响」这个问题在这台机器上没有可测的形态。

## 按栈实测（2026-09-03 追加，全文见 `docs/STACKS.md`）

四档表回答「有哪些通道」，这张回答「每种栈的 AX 到底给多少」。全部只读实测：

| 栈 | 样本 | AX 首读 | 节点 / 可操作 | 对象通道 | 拉起自激活 | 该走哪档 |
|---|---|---|---|---|---|---|
| native | TextEdit / Finder | 165ms / 1.07s | 47 (85%) / 301 (43%) | sdef | 否 | 0（sdef）→ 1 |
| qt | Free Download Manager | 142ms | 24（只有控件） | url | 否 | 1 → 2（列表靠坐标） |
| flutter | 企业微信 | **8–14s** | 787 (17%) | url | 未测 | 1，按角色过滤 / 分段 |
| jvm | WebStorm | **30s 超时** | ≥2000 (74%) | url、REST 在线 | 未测 | 0（REST）→ 1 分段 |
| catalyst | Weather | `query` 449ms；`read_window` 曾打崩 helper，**已修（2026-09-03，根因与验证见 docs/STACKS.md catalyst 一行）** | 90 | url | 是，守卫 5ms 还回 | 1 |
| electron | Obsidian（拉起）/ ZCode / Claude / Notion | 65ms | 8–9 个 AXGroup + 不透明区；Notion 0 窗口 | cdp（仅拉起）、url | 是，守卫 1ms 还回 | 0（CDP） |
| tauri | Clash Verge（未激活过） / 矩阵 fixture（激活过） | 1.05s / **66ms** | 3（网页不发布） / **164** | url | 未测 | 未激活过：2（坐标）；激活过一次之后：**1（AX）**，只有 checkbox / radio / popup / slider / drag / menubar 落回 2 |
| cef（内嵌） | 企业微信的全局搜索面板（960×640，页面由 `企业微信 Helper (Renderer)` 渲染；**本机没有 CEF 主栈的应用**——178 个 bundle 逐个过离线判据，零个） | **43ms** | **6**（窗口 + 两个 group + 三颗红黄绿，页面内容零） | 无（外部拿不到调试端口） | 只有「开面板」这一步要前台 | **2（截图 + 事件记录坐标）**：打字与点按实测都落进了内嵌页，判据是同区域截图 sha 变了 |

结论：Electron 单独做 CDP 不是偏心，是它的 AX 树里**没有内容**（其他栈至少有控件）。
Tauri 曾被记成同病，矩阵推翻了：窗口激活过一次之后它的 WKWebView 会发布 164 个节点，
真正没有内容的只有 Electron 和浏览器。Flutter / JVM 的短板是每次读要秒级，靠过滤和分段解决，
不需要新通道。栈识别已进 `desktop_app {op:"list"|"stack"}` 和 `desktop_overview`。

---

# 2026-09-05：从源头不抢——实验八～十四

问题：B 类（被操作的应用**自己**上前台）现在是「抢了再还」，3–7ms。能不能变成「压根抢不成」？

结论先说：**能**。macOS 14.5 上有两条互补的源头闸门，都不需要任何 entitlement：

1. **经 LaunchServices 后台拉起（`NSWorkspace.openApplication` + `activates:false`）的应用，
   `NSApp.activate` 一律被 WindowServer 拒**——24/24 次、12 秒内一次没成（实验九）。
   Electron 之所以还能上来，是因为它走的**不是** `NSApp.activate`，而是 Carbon 遗留的
   `SetFrontProcess`（`SLPSSetFrontProcessWithInfo(psn={0,2}, options=0x1)`），
   WindowServer 对这条路只查「有没有窗口」，有窗口就放行（实验十，WindowServer 日志原话）。
2. **`LSPermittedFrontASNs`**：LaunchServices 的会话级「谁可以在前台」白名单，WindowServer 每次
   SetFrontProcess 都查。名单非空且不含请求方 → 直接拒（返回 **-13066**）。普通进程就能写
   （`_LSSetMetaApplicationInformationItem`，立闸 0.92–1.10 ms、撤闸 0.55–0.67 ms）。
   带闸时：66 次 `activate(ignoringOtherApps:true)` + 66 次 `SetFrontProcess` + 10 个新窗口 +
   4 个 `NSAlert`，20 秒 14691 个 1ms 样本，**前台 0 次翻转、键盘焦点 0 次、Space 0 次、光标 0 px**（实验十三）。

代价也说清楚：闸门是**会话级**的，立着的那几秒里连「agent 自己要的前台」和「用户点过去」
也一并被拒（实验十二、十四b）。所以它是一把要**按秒开合**的闸，不是常开的开关；
`FrontGuard` 那套毫秒级还回不能撤，它是闸门开着的那些时刻的第二道。

采样一律用 `20260905-fsample.swift`：1ms 同时读 `SLPSGetFrontProcess`（前台进程）、
`SLPSGetKeyFocusProcess`（键盘焦点）、`SLSGetActiveSpace`（用户的 Space）、`NSEvent.mouseLocation`。
每次跑的时间戳在 `docs/experiments/no-foreground/RUNLOG-2026-09-05.md`。

## 实验八：SkyLight 的 activation 符号全表（`20260905-actinfo.m`）

磁盘上的 `SkyLight` 是断链的符号链接（`Versions/Current` 不存在），`otool` 反不出东西——但
`dyld_info -exports` 直接读共享缓存里的导出表可以，`lldb` 也能对缓存里的函数反汇编（拿一个
`dlopen` 了 SkyLight 的小程序当 target，`disassemble -n <符号>`）。2065 个导出里含
Activat / Front / Focus / token 的有 59 个。挑出来试的：

| 符号 | 反汇编得到的签名 | 试出来 |
|---|---|---|
| `SLSSetFrontProcessWithInfo` | `(PSN*, uint32 wid, uint32 options, CFDictionaryRef info)`；info 为空就尾调 `_SLPSSetFrontProcessWithOptions`，非空走 `CGSPropertyListPerformWithSerializedBytes` 的 RPC | 返回 0，但那是**发出去**成功，不是 WindowServer 的判决——判决只能从前台采样和日志看 |
| `SLSDonateActivationToken` | `(PSN*, uint32 options, CFDictionaryRef info)` | 对别人的 PSN 调，返回 **-13066**（就是「不许上前台」那个码） |
| `SLSSetWindowLevelsForActivation` | 未定 | 按 `(cid, int, int)` 调返回 **1001（kCGErrorIllegalArgument）**，签名不对；没继续 |

`options` 的位是从它自己的 os_log 格式串反推的：
`0x100 allWindows` / `0x200 causedByUser` / `0x400 noWindows` / `0x800 dontUnhide`。

info 字典的键（`dlsym` 出来读 CFString）：

```
firstActivationPreventionDuration   targetBundleID       ignoreOtherApps
requestorPid                        isValidated          activationCount
hasVisibleWindows                   latestActivationTimestamp
requestTimestamp                    eventSeed
```

`firstActivationPreventionDuration` 名字最像「源头预防」，实测**这条路走不通**：从普通进程带着它
调 `SLSSetFrontProcessWithInfo` 返回 0，但被拉起的应用照抢不误——真正起作用的是下面实验九
那条**自动**的规则，不需要我们传这个键。

## 实验九：经 LaunchServices 后台拉起 = AppKit 激活全被拒（`20260905-launch.swift` / `20260905-provoke.swift`）

写了个「挑衅 fixture」`aom-provoke`：`setActivationPolicy(.regular)` + 定时
`NSApp.activate(ignoringOtherApps: true)`，可选每 2s 开一个新窗口、每 5s 弹一个 `NSAlert`。
它有两种身份：**裸二进制**（shell 里直接 exec）和**打成 .app 经 `NSWorkspace.openApplication` 拉起**。

| 身份 / 拉法 | activate 次数 | 前台被占 | Space |
|---|---|---|---|
| 裸二进制，shell exec | 13 次（`isActive=true`） | **3.96 s** | 切 3 次 |
| `.app` + `OpenConfiguration.activates=false` | 13 次，**13/13 `isActive=false`** | **0**（4704 样本） | 0 |
| 同上跑满 12 秒 | 24 次，**24/24 被拒** | **0**（8213 样本） | 0 |

12 秒内一次没放行——**这不是一个有时限的宽限期，是「后台起来的应用就是没有激活权」**。
Swift 编译器也在旁证：`activateIgnoringOtherApps` 在 macOS 14 被标 deprecated，
原话是「will have no effect」。

所以 `open -g` 时代那条「原生应用干净、Electron 必抢」的结论要往下再拆一层：干净的不是「原生」，
是**走 AppKit 激活 API 的应用**；Electron 抢得掉，是因为它根本不走那条 API。

## 实验十：Electron 走的是哪条路——WindowServer 自己说了（`/usr/bin/log stream`）

`log stream --level debug --predicate 'subsystem == "com.apple.SkyLight"'` 期间后台拉 Obsidian
（注意：zsh 里 `log` 可能被用户的 profile 占掉，要写 `/usr/bin/log`）：

```
21.494 Obsidian     registerWithServer: flavor=3 psn=[0-1C19C18] pid=98405 appName=Obsidian
21.664 WindowServer CreateWindow: compareApplicationType(), proc=Obsidian, seed 522 -> 526
21.740 Obsidian     SLPSSetFrontProcessWithInfo(0x0-0x2 window=0 options=0x1
21.742 WindowServer CPS: The requested process (pid = 98405) presents 0 windows,
                        is not a UI element and is frontable. Denying the request.
21.981 Obsidian     SLPSSetFrontProcessWithInfo(0x0-0x2 window=0 options=0x1        ← 又拒一次
21.983 Obsidian     SLPSSetFrontProcessWithInfo(0x0-0x2 window=0 options=0x1
21.983 WindowServer Making 0x0-0x1c19c18 the front process in session 0x186a3      ← 这次放行
21.985 WindowServer postCGSEventToProcess(kCGSEventSuspend target=Claude …)
22.013 WindowServer OrderWindowGroupFrontConditionally: schedule space switch for window 8ec7
```

三件事：

1. Obsidian 调的是 `SetFrontProcess`（psn `{0,2}` = kCurrentProcess，options `0x1` =
   Carbon 的 `kSetFrontProcessFrontWindowOnly`），**不是** `NSApp.activate`。
   `Electron Framework` 的导入表里没有任何 SLPS/SLS 符号，只有 `_TransformProcessType`；
   这条 CPS 调用是 AppKit/HIServices 里 `SetFrontProcess` 那条遗留路径。
2. WindowServer 对这条路的判据是**「有没有窗口」**：0 个窗口就拒，窗口一建好就放行。
   所以 Electron 的自激活时间点（本机 0.84–1.42 s）其实是**它第一个窗口建好的时间点**。
3. 用 fixture 把四条「自抢」路子逐个复现，判决很干净：

| fixture 自抢的路子 | 返回 | 前台 |
|---|---|---|
| `TransformProcessType(self, ToForeground)` | **-50 paramErr**（本来就是 foreground 应用） | 没抢到 |
| `NSRunningApplication.current.activate` | **false** | 没抢到 |
| `NSApp.activate(ignoringOtherApps: true)` | `isActive` 一直 false | 没抢到 |
| `SLPSSetFrontProcessWithOptions(self, 0, 0x200)` | **0** | **抢到，3.10 s** |
| `SLPSSetFrontProcessWithOptions(self, 0, 0x1)`（= Obsidian 那条） | **0** | **抢到，4.52 s** |

「从外部预防不了」这句仍然成立（实验三的三种手段没有翻案）；变的是**知道了要防的到底是哪一次调用**。

## 实验十一：`LSPermittedFrontASNs`——WindowServer 的白名单（`20260905-permfront.m`）

顺着 WindowServer 的拒绝分支往下读（`lldb` 反汇编 SkyLight 的
`_XSetFrontProcessWithInfo` → `isProcessEligibleForSetFront` →
`isProcessInPermittedFrontApplications`）：

```
isProcessInPermittedFrontApplications(CPSProcessRec *p):
    arr = _LSCopyMetaApplicationInformationItem(session, kLSPermittedFrontASNsArrayKey)
    if (!arr) return true;                    // item 不存在 = 不限制
    if (CFArrayGetCount(arr) == 0) return true;  // 空数组 = 不限制
    return CFArrayContainsValue(arr, p->asn);
```

拒绝时 WindowServer 打：
`CPS: Denying <app> the right to be in front because it is not in the list of permittedFrontASNs`。

写这个名单的 API 也在 LaunchServices 的导出表里，**不需要 entitlement**：

```
OSStatus  _LSSetMetaApplicationInformationItem(LSSessionID session, CFStringRef key, CFTypeRef value)
CFTypeRef _LSCopyMetaApplicationInformationItem(LSSessionID session, CFStringRef key)
LSASNRef  _LSASNCreateWithPid(CFAllocatorRef, pid_t)
键：_kLSPermittedFrontASNsArrayKey ("LSPermittedFrontASNs")
    _kLSAddToPermittedFrontASNsArrayKey ("LSAddedToPermittedFrontASNs")
    _kLSRemoveFromPermittedFrontASNsArrayKey ("LSRemovedFromPermittedFrontASNs")
LSSessionID: -2 = 当前会话
```

A/B（fixture 每 500ms 走一次 Obsidian 那条 `sfp1` 自抢）：

| | `sfp1` 返回 | `NSApp.isActive` | 前台被占 | Space |
|---|---|---|---|---|
| 不带闸门（对照） | 0 ×10 | true | **4.52 s** | 切 3 次 |
| 名单 = 当前所有应用 **减去**目标 | **-13066 ×12** | 一直 false | **0** | 0 |
| 同一次跑，闸门到点自动撤掉后 | 0 ×4 | true | 1.52 s | 切 3 次 |

同一个进程、同一条调用、只差一个名单——12 次全拒、撤闸后 4 次全过。

**绕不过去**：被闸的应用自己往 info 字典里塞 `isValidated: true`（甚至再加
`ignoreOtherApps` + `hasVisibleWindows` + options `0x300`）照样一次没成（0 翻转 / 7 秒），
而同一条调用不带闸门时能占 4.34 s。名单是 WindowServer 侧查的，客户端自称不算数。

## 实验十二：闸门也挡用户和 agent 自己

| 谁想让目标上前台 | 闸门立着 | 闸门撤掉 |
|---|---|---|
| 目标进程自己（`SetFrontProcess`） | 拒（-13066） | 过 |
| **第三方进程**替它设（`SLPSSetFrontProcessWithOptions(psn,0,0x200)`，`causedByUser`） | **拒**——前台全程没动 | 过（3.33 s） |
| agent 明确要前台（`OpenConfiguration.activates = true` 拉一个新应用） | **拒**——0 翻转，要的前台也上不来 | — |

所以这把闸不能常开：用户 Cmd-Tab / 点窗口过去，走的也是被闸的那条路。
撤闸只要 **0.55–0.67 ms**（`permfront bench`，6 次），立闸 **0.92–1.10 ms**（82 个 ASN），
所以「一发现硬件输入就撤闸」在时间上完全够。

增量改名单也通：`LSAddedToPermittedFrontASNs` 把目标加回去，**1.49 ms**，名单 84→85，
目标下一拍（≤500 ms）就上了前台。所以「闸门期间用户新拉起的应用」可以靠
`NSWorkspace.didLaunchApplicationNotification` + 这个键补进名单，不用重立整张表。

## 实验十三：终局对照——挑衅 fixture 全力抢 20 秒

fixture：每 300ms `NSApp.activate(ignoringOtherApps:true)` **并且**走一次 Obsidian 那条
`SetFrontProcess`，每 2s 开一个新窗口，每 5s 弹一个 `NSAlert`。用户停在全屏 Space 的 Claude。

| 指标 | 带闸门 20 秒 | 不带闸门 6 秒 |
|---|---|---|
| 采样数（1ms） | 14691 | 6208 |
| fixture 的动作 | 66 次 activate + 66 次 SetFrontProcess + 10 个窗口 + 4 个 NSAlert | 20 + 20 + 3 + 1 |
| `SetFrontProcess` 返回 | **-13066 ×66** | 0 ×20 |
| **前台翻转** | **0** | 2（**5.73 s**） |
| **键盘焦点离开用户应用** | **0** | 1（5.73 s） |
| **Space 切换** | **0** | **3** |
| **光标位移** | **0 px** | 0 px |

键盘到达率没有用注入 200 个 HID 键去量：那些键会落进用户当时真正的前台应用（Claude），
按记忆里那条「跑测泄露的 Escape 打到 Claude 桌面端」的教训，这条不做。
换成读 `SLPSGetKeyFocusProcess`（1ms）：**键盘焦点整场没离开过用户的应用一次**——
键去哪由它决定，这个指标和到达率同源且不打扰任何人。

## 实验十四：真实应用与舞台

**真实应用后台拉起（`NSWorkspace activates:false`）**：

| 应用 | 栈 | 不带闸门 | 带闸门 |
|---|---|---|---|
| Obsidian | Electron | 1.42 s 起占 **8.58 s**，Space 切 2 次 | **前台 0、Space 0**（8614 样本） |
| draw.io | Electron | （未单独跑裸对照） | 前台 **0**，但 **Space 切 1–2 次**（两次都复现） |
| Weather | Catalyst | 旧记录：抢，守卫 5ms 还回 | **前台 0、Space 0** |
| `aom-provoke` | 原生 AppKit | 见实验十三 | 见实验十三 |

**draw.io 的残留要单独记一笔**：闸门挡住了前台翻转，但没挡住 Space 切换——
WindowServer 日志里对应的是 `OrderWindowGroupFrontConditionally: schedule space switch for window …`，
那是**窗口排序**引发的，走的不是 SetFrontProcess，所以不经名单。两次复跑都出现（254→418；1→422→303）。
没查它建的是什么窗口。这是目前已知**唯一**一条闸门管不到的用户可感知残留。

**舞台（虚拟显示器）单独用不解决 B 类**：`20260905-stagehost.m` 建一块 1600×900 的虚拟显示器
（bounds (-1600,0)），fixture 把自己的窗口搬上去再自抢前台：

```
2.1154 front  Claude -> aom-provoke
2.1437 keyfocus Claude -> aom-provoke
2.1438 SPACE 254 -> 411          ← 用户被从全屏 Claude 甩到舞台的 Space
9.6350 SPACE 411 -> 254
SUMMARY frontLeaves=1 awayTotalMs=7524.2 keyFocusLeaves=1 spaceFlips=2
```

窗口在用户看不见的显示器上，**前台、键盘焦点、Space 照抢不误**——舞台解决的是「窗口盖脸」和
「全屏时 AX 看不见」，不解决「谁在前台」。舞台要配闸门（或守卫）用，不能替代它。

## B 类抢前台的最终方案

| 方案 | 覆盖哪些栈 | 用户可感知残留 | 代价 |
|---|---|---|---|
| **① 经 LaunchServices 后台拉起**（`NSWorkspace.openApplication` + `activates:false`，**不要**直接 exec 二进制） | 所有走 AppKit 激活 API 的应用：原生 AppKit、Catalyst、Qt/Tauri 里用 NSApp 的那部分 | **0**（12 秒 24/24 被拒） | 免费；CDP 那条曾经绕过它的直接 exec 分支**已经改回 LS**（2026-09-05 合入） |
| **② `LSPermittedFrontASNs` 闸门**（立闸 ~1.0 ms / 撤闸 ~0.6 ms） | 全部——包括 Electron 那条 Carbon `SetFrontProcess` | 前台 / 键盘焦点 / 光标 **0**；**Space 切换在 draw.io 上仍会发生 1–2 次** | 会话级：立着的时候用户点过去、agent 自己要前台也一并被拒，所以只能按秒开合；名单要随新应用增量维护；写坏了不撤 = 用户切不了应用（必须有 atexit + 信号 + 父进程消失三道兜底） |
| **③ `FrontGuard` 毫秒级还回**（现状） | 全部 | 3–7 ms 一段；全屏 Space 不被切走 | 已实现；闸门开着的那些时刻（用户在动、agent 要前台）由它兜 |
| **④ 舞台（虚拟显示器）** | 窗口层面 | **不解决 B 类**（实测 7.52 s 照抢） | 解决的是遮挡与全屏时的 AX 可见性 |
| ⑤ 从外部禁止激活（`TransformProcessType` / `SLSSetPreventsActivation` / `SLSSetAvoidsActivation` / `SLSSetDeferActivation` / `SLSDonateActivationToken` / `firstActivationPreventionDuration`） | — | — | **全部无效**（实验三 + 实验八；`SLSDonateActivationToken` 对别人的 PSN 返回 -13066） |

推荐形状：**① 常态 + ② 按秒开合 + ③ 兜底**。三条叠起来，本机实测的用户可感知残留是
「前台 0 / 键盘焦点 0 / 光标 0 / Space：Electron 里 draw.io 一类应用仍有 1–2 次」。
落到产品上的改法写在 `docs/experiments/no-foreground/PATCH-2026-09-05.md`。

---

# 已合入产品：验收数据（2026-09-05，2026-09-06 补两条）

**2026-09-06 补的两条（都在 `test/frontgate.mjs` 第 8a 段量出来）：**

1. **立闸延迟被砍掉了大头。** 从 `hold` 返回到名单第一次非空那一段里**一张闸门都没有**，
   只有 `FrontGuard` 兜着——而对一个每 300ms 抢一次前台的应用，`FrontGuard` 按「拉锯就停手」
   的边界会先放弃。1ms 采样器从 `hold` **之前**就起，5 轮里 3–4 轮挑衅 fixture 在这段占到过
   前台，单次最长 269 ms。修法是 `FrontGate.engageNow()`：`hold` 一返回就立刻对一次账，
   不等对账线程下一拍（100ms）。改后**立闸延迟 55–270 ms（中位 < 120 ms）**、
   **两张闸门的收敛窗口 0–70 ms**，两条都进了断言（≤400 ms / ≤150 ms）。
   （`engageNow` 有一道必须的守卫：闸门被测试缝关掉或从来没起来时什么都不做。少了它，
   `reconcileOnce()` 里「宿主没了就重拉」那一段会在缝下把宿主拉起来，
   `AGENT_ON_MAC_TEST_FRONT_GATE=off` 当场作废——这是实测撞出来的。）

2. **status 现在说得出「挡的是谁」。** `frontGateBlockedApps` 给本会话自己挡的每个 pid 配上
   应用名（名字从本会话那份 `SharedState` 取，取不到退到进程表，用 `from` 字段分开两种来路），
   `frontGateOthersBlocked` 报别的 agent 会话此刻在挡**几个** pid（恒在，0 也报；名字一个不给）。
   协调点文件一个字段都没加——它是会话级共享的，写进应用名就等于让每个会话读得到别人在操作什么。

上面那张表的 ①②③ 都进了产品。落点：

| 层 | 代码 | 什么时候起作用 |
|---|---|---|
| ① LS 后台拉起，应用天生没有激活权 | `helper/main.swift` 的 `cmdOpen` / `launchWithCdp`（CDP 分支也改回 LS 了） | 每一次 `desktop_app {op:"open"}` |
| ② `LSPermittedFrontASNs` 闸门 | `helper/frontgate.swift`（`FrontGate` + `axd --front-gate-host` 宿主子进程） | 守卫保护着某个 pid 的那些秒；`open` 的启动窗口期是「冻结」档 |
| ③ `FrontGuard` 毫秒级还回 | `helper/main.swift` 的 `FrontGuard` | 闸门撤着的那些时刻（人在动、agent 自己要前台、闸门不可用） |

验收套件是 `test/frontgate.mjs`（在 `scripts/test.sh --bg` 里——它证明的就是用户前台不动，
一个必须占前台才能跑的「不占前台」验收自相矛盾）。判据全部来自
`20260905-fsample.swift` 的 1ms 采样，不看截图。

## 指标

| 场景 | 采样 | 前台翻转 | 键盘焦点离开 | Space 切换 | 光标 |
|---|---|---|---|---|---|
| 挑衅 fixture 托管中 20 秒（每 300ms `NSApp.activate` + Obsidian 那条 `SetFrontProcess`，每 2s 开窗，每 5s 弹 NSAlert） | 12011（12s 那次 7437，14191 那次见下） | **0** | **0** | **0** | **0 px** |
| agent 自己 `open` Obsidian（CDP，后台） | 8636 | **0**，`selfActivationSuppressed: true` | **0** | **0** | 0 px |
| agent 自己 `open` draw.io（CDP，后台） | 8455 | **0**，`selfActivationSuppressed: true` | **0** | **2**（见下） | 0 px |
| `test/matrix-guard.mjs` 的 `A_hold_single`（托管 + 抢一次） | — | **0**（合入前是「抢到了、守卫 2ms 还回」） | — | — | — |

**`open` 的那两行是「启动窗口期冻结」挣来的，不是普通闸门。** 普通闸门要先有 pid 才挡得住，
而 pid 要等 `openApplication` 的回调——实测 draw.io 在**回调返回之前**就抢过一次前台
（采样：0.66s 抢到、0.73s 才拿到 pid）。所以 `open` 之前先让宿主把名单**冻**成「此刻在跑的
这些应用」，即将出生的那个进程天生在名单外。快照必须由 helper 在发拉起请求的**那一刻**取
（早期版本让宿主下一拍自己取，那时新进程往往已经注册进 `runningApplications`、自己进了名单，
Obsidian / draw.io 照样各抢到一次）。代价是这几百毫秒里用户自己新开的应用也上不了前台，
所以它有 12 秒硬上限，宿主自己会解除。

闸门的形状（挑衅那 12 秒里现场读的，读法是 `permfront has <pid>`，不问产品自己）：
名单 **130** 条；被托管的 fixture **不在**名单里（`in=0`）；用户此刻的前台应用**在**名单里
（`in=1`），随机抽的另外 5 个用户应用也都 `in=1`。**「闸门期内用户点别的应用会被拒」不成立**
——被拒的只有 agent 正在动的那一个。解除托管后 ≤500ms 闸门撤掉，名单回到 `(absent)`。

**一条实测出来的坑：名单不能按 `activationPolicy` 过滤。** 实验里的 `permfront` 跳过了
`.prohibited` 的进程（看起来无害：一个本来就不能上前台的进程放不放进名单都一样）。实测漏人：
本机 macOS 14.5 上 **Safari 自己**（Cryptex 里那个二进制）报的 `activationPolicy` 就是
`.prohibited(2)`，于是它被漏在名单外——闸门一立，用户点 Safari 会被拒。产品里名单收全
`runningApplications`（127 条而不是 83 条），另外由 helper 把「用户此刻的前台 pid」单独
送给宿主再插一次（宿主自己问不出来：实测它这个非 GUI 子进程里
`NSWorkspace.frontmostApplication` 恒为 nil）。

## 三道兜底，各自的证据

| 兜底 | 怎么测的 | 结果 |
|---|---|---|
| ① helper 启动无条件清 | 先用 `permfront allow` 人为留一条残留（名单 2 条），再起 helper | 起完读回 `(absent)` |
| ② atexit + 信号 | 闸门立着（名单 129 条）时 `kill -TERM` helper | **100 ms** 内 `(absent)` |
| ③ 宿主子进程轮询 `getppid()==1` | 闸门立着（名单 129 条）时 `kill -9` helper | **57–178 ms** 内 `(absent)`；那个 helper 的宿主自己也退了，没留孤儿 |

还有第四条不在任务清单上但一起做了：**心跳**。宿主超过 2 秒没收到新的 engage 就自己撤闸。
③ 管的是「父进程没了」，心跳管的是「父进程还在但卡死了」——两种失效方式不一样，
`kill -9` 那道兜底对第二种无效（`getppid()` 还是老样子）。第五条是 helper 侧的**重拉**：
宿主没了就隔 5 秒重起一个（最多 5 次），否则一次偶发的宿主死亡会让这台机器剩下的整个会话
退回「抢了再还」，而 status 里只有一行 unavailable。

### 顺带挖出来的一个真 bug：持有闸门的进程会自己崩

合入过程中宿主在挑衅跑测里**反复自杀**：跑十几秒就没了，`terminationReason` 是
`uncaughtSignal`，signal **5（SIGTRAP）**，也见过 SIGSEGV，**stderr 一个字都没有**。
症状还包括名单日志里凭空出现 `blocked:[]`（helper 明明每 100ms 都送着非空 pid）。

查法：先在宿主里逐句插标记二分（崩在「写完名单之后的那句日志」上，说明堆已经坏了、
在下一次分配上才炸），再用 `lldb` 停下来看——`EXC_BAD_ACCESS`，指令是**读位图再测位**，
也就是 Swift 的 `Set.contains` 撞在一个被并发改写过的缓冲区上。

根因：宿主的状态（`blocked` / `engaged` / `frozen` / `lastWritten` 这几个 `Set<pid_t>`）
被读 stdin 的线程和主循环共享，锁在几处写对了、几处漏了。写法改成
**所有状态只在主线程上，线程之间只传不可变的整行字符串**（读 stdin 的线程只把行塞进一个
加锁的信箱，主循环取走自己解析）之后，同样的 40 秒挑衅一次都不崩。

值得单独记一笔的是它**为什么难看见**：宿主死了，用户侧的现象是「闸门偶尔不起作用」，
和「这个应用抢得比较狠」长得一模一样。第一版跑测里 20 秒挑衅有 11.5 秒前台归 fixture，
差点被记成「闸门对这个 fixture 无效」。真正把它钉住的是那条 `host_gone` 日志——
宿主是怎么走的（干净退出 / 被信号打死）必须报出来，否则这一层的失效是无声的。

## 闸门按栈的验收（2026-09-05）

「闸门对 Electron 有效」是实验十三/十四证过的；其余栈原来只有 Catalyst 一行。补齐如下。
判据分两种，因为两种拉法本来就不同：

- **应用**（有 `.app`）：`desktop_app {op:"open"}` 后台拉起，看 `open` 返回体里的
  `foreground` 账本（`route` / `gate` / `selfActivationSuppressed` / `spaceSwitches`），
  外加 1ms 采样器；用户已经开着的实例一律跳过，测完按 pid 收。
- **裸二进制 fixture**：直接起，`desktop_session {op:"hold"}` 托管，读
  `permfront has <pid>` 确认它**不在**名单里，再采样。

| 栈 | 样本 | 怎么拉的 | `route` | 闸门 | `selfActivationSuppressed` | 采样（前台 / 键盘焦点 / Space / 光标） |
|---|---|---|---|---|---|---|
| electron | Obsidian | LS 后台拉起 | launchservices | engaged | **true** | 0 / 0 / 0 / 0 px（8636 样本） |
| electron | draw.io | LS 后台拉起 | launchservices | engaged | **true** | 0 / 0 / **2**（已知残留，见上一节） / 0 px |
| catalyst | Weather | LS 后台拉起 | launchservices | engaged | — | 0 / — / 0 / —（09:25 那跑） |
| **qt** | Free Download Manager | LS 后台拉起 | launchservices | engaged | **true** | FDM 本身 **0 次上前台**；`spaceSwitches` 0 |
| **jvm** | IntelliJ IDEA CE（本机没在跑的那个；WebStorm 是用户在用的，不碰） | LS 后台拉起 | launchservices | engaged | **true** | IDEA 本身 **0 次上前台**；`spaceSwitches` 0 |
| **tauri** | `test/fixture/tauri` → `bin/aom-mx-tauri`（裸二进制 + 托管） | 直接起 + hold | —（不经 open） | engaged，名单里 `in=0` | — | **0 / 0 / 0 / 0 px**（8675 样本，12s） |
| native (AppKit) | `aom-provoke` 挑衅 fixture | 直接起 + hold | — | engaged | — | **0 / 0 / 0 / 0 px**（7029–14691 样本） |
| flutter | **没有样本**：本机唯一的 Flutter 应用是企业微信，它是用户的 IM，拉起会登录会弹通知，不属于「只读」 | | | | | |
| cef | **没有样本**：本机没有以 CEF 为主栈的应用 | | | | | |

**Qt / JVM 那两行的采样数字要看清口径**：那两跑的采样器里确实有前台翻转
（FDM 那跑 5 次 / 365ms，IDEA 那跑 1 次 / 474ms，`finalFront=aom-provoke`），但**都不是
被测应用**——同一时段机器上并行跑着另外两个 `./scripts/test.sh --bg`，那些翻转是它们的
fixture 被各自的守卫还回来的痕迹。判据因此落在「**被测应用本身有没有上过前台**」，
两跑都是 0；账本里的 `selfActivationSuppressed: true` 与之一致。

---

## 验收补齐（2026-09-05 下午）：四条「未验」变成有断言的「已验」

上面那张指标表证明的是「挡不挡得住」。下面四条是它旁边一直没有断言的部分。全部在
`test/frontgate.mjs`（`--bg` 子集）里，判据仍然是独立读 `LSPermittedFrontASNs`
（`aom-permfront has <pid>`），不问产品自己。

### 边界三：用户一动手，闸门整张撤；他停手，闸门自己回来

难点从来不是断言，是**怎么造出「用户动了一下」而不打扰任何人**。三个候选量过：

| 候选 | 判决 |
|---|---|
| 注入 F16（矩阵那轮用过，前台是 Safari 时无副作用） | **不用**。「对任何前台应用都无副作用」这句话在别的应用上没有证据，而它仍然是一个到达前台应用的按键 |
| 孤立一个 Shift（`aom-hidkey bump`，focus 套件在用） | 能用，但仍是一个真键 |
| **`aom-hidkey nudge`：`mouseMoved` 到光标此刻已经在的那个点** | **选它**。实测投这一个事件后 `.hidSystemState` 从 **1589.5s → 0.110s**（同一分钟不投的对照是 1586.5s），光标坐标前后都是 (960.0, 540.0)——**0 px、0 个键** |

断言与实测（`AOM_FRONTGATE_SECS=10` 的两跑）：

| 断言 | 实测 |
|---|---|
| 闸门先立着，被托管的 fixture 不在名单里 | count=131 / 129，`in=0` |
| `nudge` 之后名单整张撤掉 | **128 / 139 / 185 ms** |
| 撤闸落在产品自己的一拍之内 | 门槛按项算清：100ms（helper 对账）+ 50ms（宿主 tick）+ 60ms（`aom-hidkey` 的收尾等待，`post` 是异步的）+ 一次读（8–9ms，`permfront` 是独立进程）+ 20ms 余量 = **238ms** |
| 人停手之后闸门自己重新立起来 | **1138 / 1277 ms**（= 1.2s 让路窗口 + 一拍），重新立起来之后挡的仍是那个 fixture |

这一段整段盯着「有没有**别人**在动」（`humanIdleSeconds()` 读的是扣掉我们自己注入之后
的空闲）：闸门每见一次硬件输入就重新让路 1.2 秒，有人持续注入时它按设计永远回不来——
那种情况按跳过记，报成红是撒谎。

### 宿主被打死：重拉、恢复、五次之后放弃并如实报

`kill -9` 打的是 `axd --front-gate-host` 子进程（不是 helper）。连打六次：

| 断言 | 实测 |
|---|---|
| status 报的宿主 pid 就是那个子进程 | `ps -o command=` 读回 `axd --front-gate-host <helper pid>` |
| 每次 ≤9s 内重拉，`frontGateHostRestarts` 加一 | **3.3 / 5.1 / 5.1 / 5.0 / 4.9 s**（限流是「距上次起来 5 秒」） |
| 宿主是**怎么**走的写进 `frontGateHostLog` | `{"op":"host_gone","pid":81116,"how":"killed by signal 9"}` |
| 重拉之后闸门**功能**恢复（不是只有一行 available） | 名单 129–130 条，被托管的 fixture `in=0` |
| 第 6 次不再拉，status 如实报「放弃」 | `frontGate=unavailable`、`frontGateHostRestartsExhausted=true`、note 里 `GAVE UP restarting the gate host after 5 attempts` |
| 放弃之后名单没有残留 | `(absent)` |

**这一条验收当场挖出一个真缺陷**：宿主被 `SIGKILL` 打死时，它的 atexit 和信号处理器
一个都没跑——名单原样立着，而 helper 还活着（三道兜底管的都是 helper 自己死）。前五次
没暴露，因为重拉起来的新宿主会把名单重写；**第六次之后没有新宿主了，名单就此永久立着**，
用户切不动那个应用而且没有任何提示。实测读回 `count=129`。修法：helper 一发现宿主没了
就自己清一次（它有同一套 LaunchServices 符号，不必经宿主）；紧接着还要重拉的话，新宿主
下一拍（≤50ms）把名单重新立起来，遮挡不受影响。

同一处顺带补严了「名单被别人改过了吗」的判据：原来只查「被挡的 pid 回到名单里」，
现在**名单不存在或为空**同样算——我们正挡着人的时候名单不该是空的，空了就是闸门没了的
另一种形状。

新露出来的 status 字段：`frontGateHostRestarts`、`frontGateHostPid`、
`frontGateHostRestartsExhausted`。这三个都是为同一件事：**宿主没了的用户侧现象是
「闸门偶尔不起作用」，和「这个应用抢得比较狠」长得一模一样**（2026-09-05 上午差点被
记成后者），所以它必须能被看见。

### 测试缝 `AGENT_ON_MAC_TEST_FRONT_GATE=off`：闸门确实没立

`test/focus.mjs` 整套跑在这条缝下（闸门立着的话它那些「守卫还得回来吗、多快」的断言会
变成「什么都没发生」——一套绿得没验任何东西的断言比红更危险）。缝要是哪天名存实亡，
focus 会假绿，而没有任何东西会红。所以由 frontgate 替它验缝本身（读名单才算数，而这
不占前台）：`frontGate=disabled`、health 的 `testSeams` 里有 `seam_front_gate_off`、
托管期间连读 12 次名单**最大 count = -1**（`(absent)`）、`frontGateHostPid = -1`（压根
没起宿主）。

focus 那六条断言在缝下的语义也逐条核对过，结论记在 `test/focus.mjs` 的文件头：六条全部
成立，其中「抢走的前台被还回来」和「打不过就停手」是**只有**缝下才测得到的。

### `matrix-guard` 的 `B_hold_storm`：现在量的是闸门了

那一格原来量不到闸门，因为上一个用例（C：不托管 + 抢一次）按设计把 fixture 留在了前台，
而**闸门拒的是 `SetFrontProcess` 这个动作，不是「谁在前台」这个状态**。加了前置：风暴
开始前确认 fixture 不在前台，在的话把**用户开场时待的那个应用**还回去（还给用户，不是抢）。

两件顺带修掉的：

- 「谁在前台」原来问 `desktop_app {op:"list"}`，而 fixture 是 `.accessory` 策略，
  `NSWorkspace.frontmostApplication` **看不见它**——同一刻采样器写着
  `baseline=aom-mx-appkit`，而 list 里没有任何一个应用 `frontmost=true`，前置形同虚设。
  改成问 SkyLight（采样器的 `START` 行，就是 `SLPSGetFrontProcess`）。
- 判据从「前台一共翻了几次」改成「**被托管的那个 fixture 上过几次前台**」。别的应用
  （并行套件的 fixture、`loginwindow`）翻前台与闸门无关；实测一跑里 6 次翻转全是别人的。

实测：60 秒风暴、`fixtureFronts = 0`；12 秒风暴复跑同样 0。

---

## draw.io 的 Space 残留：查清了，没解

**是什么**：后台拉起 draw.io，前台翻转被挡下（或守卫 2–3ms 还回），但用户的 Space 被切走
一次再切回来。四次复跑都出现。

**根因**（`SLSCopyManagedDisplaySpaces` 在切换发生的那一毫秒 dump 出来的）：新出现的那个
Space 是 **type=4 的全屏 Space**，`fs_wid` 指着 draw.io 刚建的那扇窗、`appName = draw.io`、
里面还带一个 `TileLayoutManager`。也就是说——**draw.io 把上次退出时的全屏窗口状态恢复了**，
macOS 为这扇全屏窗口新建了一个 Space 并把显示器切过去，随后又切回来。
这不是「窗口排序」的通用现象，也不是 Electron 的性质：它取决于这个应用上次退出时是不是全屏。
旁证：同样是 Electron 的 Obsidian（非全屏）**一次都没切过**。

**用户侧的量级**：切走到切回 **48–90 ms**（四次：87.4 / 76.5 / 49 / 48 ms）。
前台和键盘焦点全程没动。合入之后复测仍是 2 次切换、前台 0 翻转——闸门把前台那一半解决了，
Space 这一半没动。

**试过的两种手段，都不解决**：

| 手段 | 结果 |
|---|---|
| ② 的名单（`LSPermittedFrontASNs`） | 无效，且是结构性的：这条路不经 `SetFrontProcess`，WindowServer 查不到名单上去。闸门立着时照样复现 |
| 1ms 发现被切走 → 立刻 `SLSManagedDisplaySetCurrentSpace` 切回 | 切回的调用在 **0.2 ms** 内就发出去了，但 Space 真正回来仍要 **32–43 ms**（两次），落在不干预时 48–90 ms 的区间边上——**改善辨不出来**，而代价是产品里多一条「替用户切 Space」的私有调用。用户自己在这一刻切了 Space，它会跟人抢——正是「围栏不能变成牢笼」那条禁止的形状。所以**不合入** |

第三条（查 Electron 有没有对应的启动开关）没有可查的东西：这不是 Chromium 的行为，
是 macOS 对「恢复成全屏的窗口」的处理，argv 里没有开关能关掉应用自己的窗口状态恢复。

**结论**：这是目前已知**唯一**一条三层都管不到的用户可感知残留，量级是几十毫秒的 Space
往返，只发生在「上次是全屏退出的应用」被后台拉起时。`open` 的返回体里
`foreground.spaceSwitches` 如实报它。

## 舞台被压到 1600×900：查清了，已修（2026-09-05）

**是什么**：`desktop_session {stage:"create"}` 请求 1920×1080，拿回来的一直是
`[-1600, 0, 1600, 900]`。`test/stage.mjs` 两条红（`bounds are the requested 1920x1080`、
`screenshot {stage:true} returns the whole stage display`，后者只是跟着前者）一直被
当成「环境红」。

**先排除的三条**：

| 假设 | 怎么排除的 |
|---|---|
| 机器上有别的虚拟显示器残留 | `CGGetOnlineDisplayList`：**2 块**，都是真实显示器（内建 1512×982 + 外接 1920×1080），没有虚拟的 |
| HiDPI 缩放（1920 点被当成 1600 点画） | `CGDisplayPixelsWide/High` = **1600 / 900**，`CGDisplayModeGetPixelWidth` 也是 1600——帧缓冲真的就是那么大，不是点/像素的换算 |
| 模式列表协商不出 1920×1080 | 同一份 descriptor、同一个模式，换一个没用过的 `serialNum` 就**一次拿到 1920×1080** |

**根因**：WindowServer 把「这块显示器上次多大、摆在哪」按**显示器身份**
（`vendorID` / `productID` / `serialNum` 推出来的 UUID）记在
`/Library/Preferences/com.apple.windowserver.displays.plist` 里，下次同一身份出现就
照记忆恢复，**压过我们提供的那唯一一个模式**。那份 plist 里就有这一条：

```
CurrentInfo = { Wide = 1600; High = 900; OriginX = -1600; OriginY = 0; Scale = 1; }
UUID = 59E86CBA-9F07-4DE0-9E70-4DF640A5D76B
```

来源是 2026-09-05 上午的舞台实验 `20260905-stagehost.m`——它建的正是一块 **1600×900**
的虚拟显示器，而它和 `helper/stage.swift` 用的是**同一个身份**（`0x1234` / `0x5678` / `1`）。

**A/B 判决**（`/tmp/vdprobe`，只改 `serialNum`，其余逐字相同）：

| serialNum | 请求 | 拿到 |
|---|---|---|
| `1`（产品原值，= 实验用过的那个） | 1920×1080 | **1600×900** |
| `987654`（没用过） | 1920×1080 | **1920×1080** |
| `987655`（没用过） | 1920×1080 | **1920×1080** |
| `15730800`（按几何算：`(w*4096+h)*2+hiDPI`） | 1920×1080 | **1920×1080**（连跑两次都是） |
| 同一算法 | 1280×720 | **1280×720** |

**修法**：`serialNum` 按请求的几何算，不再是固定的 `1`。两头都顾到了——同一尺寸的身份
是稳定的（那份系统 plist 不会每建一次舞台就长一条），不同尺寸各有自己的身份（要多大
就是多大）。

**顺带量到的一条坑**：背靠背建/删虚拟显示器（间隔 <1s）会拿到垃圾读数——四次不同的请求
尺寸全部报回 `1920×480`。间隔拉开到 ≥2 秒就不再出现。测虚拟显示器时每次之间要留空档。

**测试改法**：`test/stage.mjs` 除了原来那条「bounds 是请求的 1920×1080」，另加一条
「返回的 bounds 就是系统里那块显示器的实际尺寸」（拿 `aom-screens` 独立读一次比对）。
第一条管「回声对不对」，第二条管「系统里真的是这么大」——只有第一条时，一个把请求值
原样抄回返回体的实现会假绿。

---

## 闸门管不到的另一件事：已经在前台的应用

闸门拒的是 `SetFrontProcess` 这个**动作**，不是「谁在前台」这个**状态**。一个在闸门立起来
之前就已经占着前台的应用，闸门不会把它赶下来——那仍然是 `FrontGuard` 的活（还回去），
还回之后闸门才接手把它挡在外面。`test/matrix-guard.mjs` 的 `B_hold_storm` 用例正好踩在这个
形状上（它前一个用例把 fixture 留在了前台），所以那一格量到的不是闸门。

---

## 会话级名单只有一张：跨 helper 的协调点（2026-09-05 晚）

`LSPermittedFrontASNs` 是**登录会话级**的，而这台机器上可以同时跑好几个 helper（一个 agent
会话一个）。名单只有一张、后写的赢，所以两个宿主各写各的时，每一方的闸门都只在自己刚写完
那一小段里有效——从外面看是一个大约各占一半时间的开合。这一轮把它修掉了。

**协调点**：`~/.agent-on-mac/front-gate/hosts.json`（目录 0700、文件 0600），每个闸门宿主
一条 `{helper, blocked[], at}`。宿主每拍写名单之前先 `publish(blocked:)` 拿回**全体存活宿主
的并集**，名单 = `此刻所有应用 − 并集 + 用户前台 + 自己 + 父进程`。于是谁写下去的都是同一张，
谁也掀不掉谁。实现见 `helper/frontgate.swift` 的 `GateRegistry`。

四条不变量，每一条都对应一种具体的失效：

| 不变量 | 不这么做会怎样 |
|---|---|
| 路径固定在 home 下，不跟 `AGENT_ON_MAC_STATE_DIR` 走 | 套件和不同会话各自隔离状态目录 → 每人一份自己的并集 = 没协调 |
| 每一次读改写都在 `flock(LOCK_EX)` 里 | 两个宿主 50ms 的拍子必然重叠，read-modify-write 丢掉的正是「谁在挡谁」 |
| 死条目剔除（pid 没了立刻、心跳超 3s） | 一个被 `kill -9` 的 helper 会让它挡的 pid **永远**进不了名单：用户切不动那个应用，且没有任何界面提示 |
| 撤闸走 `standDown()`：其余存活宿主的并集为空才真的清名单 | 一个 helper 收工会顺手把别人的闸门清掉 |

冻结（启动窗口期）的快照也要减掉并集——快照是「那一刻在跑的应用」，里面照样含着别的
helper 的目标。`hijacked`（名单被整张盖掉）的判据也从「自己挡的 pid」换成「并集里的 pid」。

**验收**（`test/frontgate.mjs` 第八节：两个独立 helper、各自隔离的状态目录、
`AGENT_ON_MAC_TEST_CONSENT=session`、各托管一个挑衅 fixture）：

| 判据 | 实测（30 s 风暴那一跑） |
|---|---|
| 两个 helper 是两个进程、各有自己的宿主 | `helpers=19017/19018 hosts=19019/19020` |
| 两张闸门收敛（名单非空且两个目标都不在里面） | **50 ms** |
| 30 s 风暴，每 500ms 核一次名单形状 | **56/56 次**：A 不在名单、B 不在名单、名单非空、用户前台在名单里 |
| 1ms 采样器（基线=用户前台） | **22363 个样本**：`frontLeaves=0 awayTotalMs=0 keyFocusLeaves=0 spaceFlips=0 cursorMaxPx=0`。键盘焦点那一条的判据是「一次都没落到**被挡的那两个 pid** 上」——闸门按设计允许别的应用拿焦点，见 `docs/OPEN-FLAKES.md` |
| `kill -9` helper A 之后 3 s | B 的闸门 **12/12 次完整**（名单非空且不含 B 的目标） |
| 同一段里 A 的目标 | **12/12 次已被放行**（协调点剔掉了死条目） |
| 两个 helper 都退出之后 | `permittedFrontASNs = (absent)`，`hosts.json` = `{}` |

**收敛那 50ms 是真的，不是仪器**：两次 `hold` 先后发出，每个 helper 又各有一拍
（对账 100ms + 宿主 50ms），中间必然有一小段「名单已经非空、但只挡住了先到的那一个」。
第一版的断言从 hold 的下一毫秒就开始采，于是必然抓到后到的那个还在名单里
（实测 `count=133 等了 0ms` + `A 进名单 1/55 次 t=0`）——那报的是收敛延迟，不是互相盖写。
判据改成「两个目标都**同时**不在名单里才算立好」，并把收敛时间量出来。

**「多清一次」那条：2026-09-06 查清，判定保持。** 三处（`FrontGate.start()` 的兜底 ①、
`releaseImmediately()`、宿主的 `standDown()`）都**无条件整张清**，会把别人的名单一并清掉
≤50ms（等他的宿主靠 `hijacked` 把它写回来）。两条替代路都试过、都不留：

| 试的是什么 | 实测 |
|---|---|
| **增量键**：`_kLSAddToPermittedFrontASNsArrayKey` / `_kLSRemoveFromPermittedFrontASNsArrayKey` | 本机 macOS 14.5 上两个符号都在、调用都返回 `noErr`，**名单一点没变**：`block <pid>` 立起 82 条之后 `add <pid>` 返回 0 / 0.69 ms，回读仍是 `count=82 in=0`；`remove` 返回 0 / 0.81 ms，`count=84` 一条没少 |
| **整张重写成「别人那一份」**（名单 = 所有应用 − 他要挡的 + 我刚放行的，写完回读核实） | 写得成，但把撤闸的正确性拴在了别人的心跳上。跑测当场红在 `draw.io 收工后: count=131 hosts.json={"49669":{"blocked":[49671],"helper":49668}}`——一个还登记着的同伴让名单立在那儿 |

名单残留 = 用户切不动应用且没有任何界面提示，是这一整块里唯一的安全关键；
换到的好处只有那 ≤50ms。所以保持整张清，方向一致：宁可多清一次、让别人晚立一拍。
这个取舍连同上面两组数字写在 `LSFrontGateSyms` 的注释里，免得下次有人再走一遍。

**收敛窗口重新量过了（2026-09-06）**，见「已合入产品」那一节开头：把 1ms 采样器提前到
`hold` **之前**起之后，「50ms」被拆成了两段——**立闸延迟**（那段里一张闸门都没有）
和**收敛窗口**（先到的那个已经被挡住了）。真正的缝在前面那一段，`FrontGate.engageNow()` 修的就是它。
