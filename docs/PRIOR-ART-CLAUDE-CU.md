# Claude 桌面版 Computer Use 是怎么「不抢前台」的（2026-09-03，本机 macOS 14.5）

问题：Claude 桌面版自带的 computer use（`/Applications/Claude.app/Contents/Helpers/app-cu-helper`
及配套二进制）是不是真的能不和用户抢前台、与用户协作共生；靠什么做到；和 agent-on-mac 比差在哪。

规矩同 FIELD-TEST / NO-FOREGROUND-ROUTES：每条判断标明是**静态看到的**（符号、字符串、
JS 原文）、**行为量到的**（采样器）、还是**推断**。本次行为部分没有做成（用户拒绝了授权，
见第 8 节），所以下面所有关于「它运行时会怎样」的话都是静态读出来的或推断，没有一条是量的。

一句话答案（静态）：它有两套彼此独立的模式。**全屏模式**（display-scope）是明抢的——
动作前把不在授权名单里的应用全部隐藏、把目标激活、屏幕四周发光边框，走全局 HID 事件；
**后台模式**（app-scoped，工具名 `app_*`）才是「不抢前台」的那套——AX 动作优先、不行再
用事件记录投给目标进程的目标窗口、窗口不在用户当前 Space 就把它搬过来，并且用户一点进
被托管的应用就自动交还。**后台模式在本机不会启用**：代码里写死 macOS 主版本 < 15 直接返回
false，再加一个默认 false 的远端开关。所以这台 14.5 的机器上，用户实际拿到的就是全屏模式。

---

## 1. 材料清单（静态）

```
/Applications/Claude.app/Contents/Helpers/
  app-cu-helper        1,919,216  Rust（tokio + serde_json + log4rs），universal，签名 Anthropic PBC，entitlements 为空
  chrome-native-host   2,145,088  Chrome 扩展的 native messaging host，与 CU 无关
  disclaimer / permission-fixer   与 CU 无关（后者是 Swift 的 TCC 修复器）
/Applications/Claude.app/Contents/Resources/app.asar.unpacked/node_modules/@ant/
  claude-swift/build/Release/computer_use.node   1,413,472  Swift（模块名 ComputerUseSwift），链 ScreenCaptureKit(weak)、QuartzCore、AppKit
  claude-native/claude-native-binding.node       5,616,160  Rust napi，链 Carbon、libbsm、ApplicationServices
/Applications/Claude.app/Contents/Resources/app.asar  39 MB，Electron 主进程；CU 编排在 .vite/build/index.chunk-jfL6G7d3.js（5.7 MB）
  和 index.chunk-CG3sYyLz.js（MCP 服务端，app_* 工具的文案）；另有 computerUseTeach.js / computerUseWatchRecord.js / watchRecordChooser.js 三个渲染进程 preload
```

`codesign -d --entitlements :-` 对四个 helper 全部返回空 plist——没有任何私有 entitlement，
所有能力都是普通签名进程从 SkyLight `dlsym` 拿的。`otool -L app-cu-helper` 只链
ApplicationServices / CoreGraphics / AppKit / Foundation，SkyLight 不在链接表里，字符串里有
`/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight` 和一串用 `dlsym` 解析的符号名。

**分工**（静态，JS 原文 + 字符串）：

| 二进制 | 职责 | 证据 |
|---|---|---|
| `app-cu-helper` | 后台模式的**输入投递**与 Space 搬运。stdin/stdout JSON-RPC，方法只有 4 个：`probe` / `dispatchRaw` / `bringWindowToActiveSpace` / `wakeChromiumCompositor` | 字符串 `struct DispatchRawParams with 18 elements`、`struct BringWindowToActiveSpaceParams with 5 elements`、`struct WakeChromiumCompositorParams with 4 elements`、`[app-cu-helper] ready pid=`；JS 里 `app-cu-helper JSON-RPC method name (closed set: probe/dispatchRaw)` |
| `computer_use.node` | 后台模式的 **AX 探测与 AX 动作**、按窗口截图、SCK 全屏截图、幽灵光标、窗口遮罩、用户接管检测、TCC 检查 | 导出面 `appScoped.probe / listWindows / windowOwner / captureWindow / menu / setManualAccessibility / toggleSubstitutions / isWindowAxLive / sessionGuardState / collisionWatch / setPhantomCursor / showCoverForWindow / activatePid / frontmostPid`，`screenshot.captureExcluding / captureRegion`，`apps.prepareDisplay / previewHideSet / appUnderPoint`，`tcc.checkAccessibility / checkScreenRecording` |
| `claude-native-binding.node` | 全屏模式的**全局 HID 输入**（`keys` / `typeText` / `mouseButton` / `moveMouse` / `mouseScroll`）、运行中应用列表、遮罩矩形计算 | `nm -u`：`_CGEventPost`、`_CGEventCreateMouseEvent`、`_CGEventCreateKeyboardEvent`、`_CGEventKeyboardSetUnicodeString`（**没有** `CGEventPostToPid`）；JS：`DV().typeText(e)`、`a.mouseButton(n, 'click', r)` |

---

## 2. 两套模式，和「本机哪一套在跑」（静态）

Electron 侧有两个 executor 工厂：`createDarwinExecutor`（全屏）和 `Zmn`（app-scoped，
`supportsRawInput: !0`）。MCP 服务端给模型的提示语把两者说得很直白（`index.chunk-CG3sYyLz.js`）：

> `The user prefers BACKGROUND control. Use the app_* tools (app_screenshot, app_click, app_type, etc.) so the user can keep working in other apps while you act on the granted ones. Only fall back to the full-screen tools (screenshot, left_click, etc.) when an app_* call returns 'unsupported' and there is no other path — and expect a separate approval dialog when you do.`
>
> `The user prefers FULL-SCREEN control. Use screenshot, left_click, type, etc. (which take over the screen with the glow border). The app_* background tools are still available if you only need to read or make small edits without interrupting the user.`

工具面（`hKn` 常量）：全屏一组 `computer_screenshot / left_click / type / key / … / computer_batch /
request_full_control / release_full_control`；后台一组 `computer_app_list_windows / app_ax_find /
app_screenshot / app_click / app_type / app_key / app_scroll / app_drag / app_menu / app_batch /
app_release / app_bring_to_current_space`。本会话里暴露给我的只有 `computer_batch`、`request_access`、
`open_application`、`switch_display`、剪贴板和 teach 三件——**没有任何 `app_*`**，与下面的开关判断一致。

**后台模式的开关**（JS 原文，函数 `zR`）：

```js
if (process.platform !== `darwin`) return !1;
let n = Ak();                    // 操作系统版本
if (n.major < 15) return !1;     // ← macOS 14 直接关掉
let r = Ytn();                   // 远端给的最高支持版本（默认 major 26）
return n.major > r.major || ... || t && !NR() ? !1 : RS(MR, `appScopedEnabled`, !1, k());   // GrowthBook 开关，默认 false
```

`sw_vers` 本机 14.5。所以这台机器上 Claude 桌面版的 computer use **只有全屏模式**。
这也解释了本会话工具描述里那句「in background app mode, the launch does NOT bring it to the front」
为什么和实际体验对不上——描述是通用文案，模式由上面这个函数决定。

其余开关（`RR()` 子门，默认值）：`mouseAnimation: true`、`hideBeforeAction: true`、
`clipboardGuard: true`、`maskFailClosed: true`、`adaptiveResolution: true`、`teachModeEnabled: true`、
`watchRecordEnabled: false`、`nativeMouseVariant: false`、`batchOnly: false`、
`dispatchCuGrantTtlMs: 1800000`（授权 30 分钟）、`coordinateMode: pixels | normalized_0_100`。

---

## 3. 全屏模式怎么处理前台：不是不抢，是抢得干净（静态）

`createDarwinExecutor.prepareForAction`：

```js
if (!n()) return [];                                   // hideBeforeAction 子门
let n = await (await kV()).apps.prepareDisplay(e, r, t); // e=授权的 bundle id 列表, r=宿主 bundle id, t=显示器
return n.hidden                                        // 返回被隐藏的应用列表；n.activated 是被激活的
```

Swift 里对应 `chicagoPrepareDisplay` / `PrepareDisplayResult`，返回体的字面量 `{"hidden":[],"activated":null}`。
Win32 版（同一 JS 文件里明文）做的是 `cuHideApps(不在名单里的应用)` 然后循环最多 5 次
把仍在前台的非授权应用也藏掉，再 `BrowserWindow.blur()`——mac 版逻辑收在 Swift 里读不到细节，
但接口形状一样（`hidden` + `activated`）。

推断：全屏模式的前台策略是「**清场**」——把不该被模型看到/点到的应用藏掉、把目标带到前面，
然后走全局 HID。它不试图与用户共存；用户在这段时间不能用电脑，UI 也是这么告诉他的
（通知文案 `Claude is using your computer. You can press Stop anytime.` / `Claude is done using your computer.`）。

配套的两条保护（静态）：

- **Escape 全局快捷键停手**：`globalShortcut.register('Escape', …)`，任何时候用户按 Esc 就
  停掉持锁的会话。模型自己发的 Escape 会先 `_V()` 把计数加一、100ms 内被 `fmn` 吸收
  （日志原文 `[cu-esc] escape absorbed (model-synthesized)`）。——这和我们记忆里「跑测泄露的
  Escape 打到 Claude 桌面端被当成用户拒绝」是同一根神经：**Claude 桌面端确实在全局监听 Escape**。
- **自己的窗口对鼠标透明**：每次点击/拖拽前 `xV()` 把 Claude 所有 BrowserWindow
  `setIgnoreMouseEvents(true)`，动作后恢复。避免模型点到自己。

---

## 4. 后台模式怎么投递输入：三级阶梯（静态）

`Zmn.dispatch` 是核心，按顺序：

**Rung 1 — AX**。`appScoped.probe(bundleId, windowId, x, y, intentJSON, dryRun, target)`，
Swift 端在窗口坐标处做 AX 命中，能用 AX 完成的就直接做。Swift 字符串里能看到它做了什么：
`AXPress (popup menu)`、`AXShowMenu (context menu)`、`set AXValue (whole-field replace)`、
`set AXValue (readback unchanged)`、`set AXSelectedText`、`set AXSelectedText (caret unchanged)`、
`set scrollbar AXValue`、`read AXSelectedTextRange`、`AXRangeForPosition`。返回 `outcome`
（`ok / ineffective / unsupported / dryRun`）+ `reasonCode` + `descentPath` + `previousContent`。
对 Chromium/Electron 目标先 `setManualAccessibility(bundleId, true)`（字符串 `AXManualAccessibility`、
`AXEnhancedUserInterface`）把 AX 树点亮，再 probe 到 `descentPath.length > 1` 为止（最多 500ms）。

**Rung 2 — 事件记录投给进程+窗口**。Rung 1 返回 `unsupported` 且 reasonCode 在策略表里
标为 `fallthrough` 时，调 `app-cu-helper` 的 `dispatchRaw`。参数：`pid, windowId, winLocalPt,
focusedTarget, hostPid, nativeMouseVariant, kind(click/rclick/mclick/hover/key/type/drag/scroll),
button, count, modifiers, toWinLocalPt, dx, dy, ticks, keyName, text, partOfTextWrite, dryRun`。
helper 里解析的 SkyLight 符号（字符串原文，逐个 `dlsym`）：

```
SLPSPostEventRecordTo  SLPSSetFrontProcessWithOptions  _SLPSGetFrontProcess  SLSGetConnectionPSN
SLEventSetAuthenticationMessage  SLEventSetIntegerValueField  SLEventPostToPid
SLSEventAuthenticationMessage（ObjC 类，选择子 messageWithEventRecord:pid:version:，字符串 _factorySelector）
CGEventSetWindowLocation  _AXUIElementGetWindow  SLSGetWindowOwner  CGSMainConnectionID
SLSCopyWindowsWithOptionsAndTags  CGSCopySpacesForWindows  CGSSpaceGetType  SLSGetActiveSpace
SLSDisableUpdate  SLSReenableUpdate  GetProcessForPID
```

`probe` 方法回报的能力位（JS 里上报遥测的字段名）：`skylight`、`skylightVerified`、
`authEnvelope`、`focusWithoutRaise`、`axGetWindow`、`axTrusted`。helper 还有一行诊断
`[diag] stamped f51= (expect ) f40= (expect ) f7=  src=HID`——它往事件记录里盖了三个整数字段
再读回来核对，事件源标成 HID（`CGEventSource is infallible for HIDSystemState`）。另有
`offscreen primer down` / `offscreen primer up` 两个字符串，推断是投鼠标前先在屏幕外做一对
按下/抬起来「预热」目标的鼠标状态机，没有实测。

**Rung 3 — 全局 CGEvent**。策略表 `apn`（JS 里叫 AX_REASON_LADDER_POLICY）决定哪些失败原因
可以退到全局事件、哪些必须停：

```
block:       foreign_pid  secure_field  focus_unavailable  focus_in_sibling_window  context_menu  popup_menu
             not_text_editable  window_not_reachable  off_space_unverifiable  would_replace_content
             sheet_dimmed_area  menu_item_not_found  user_actively_typing
fallthrough: menu_bar  canvas  hover  non_text_drag  no_focused_text  key_not_mapped  no_range_for_position
             select_refused  window_off_space  window_ax_opaque  horizontal_scroll  ax_write_silent_noop
```

没有登记的 reasonCode 一律 block（日志原文 `blocking (fail-closed) rather than falling through to CGEvent`）。
同一窗口同一动作连续 3 次同样 `unsupported` 就 5 秒内跳过 Rung 1 直接走 Rung 2。

**投递前的围栏**（helper 的 reasonCode 字符串）：`user_actively_typing`（Electron 侧 6 次 × 400ms
退避后放弃）、`secure_input_active` / `would_front_during_secure_input`（读 `kCGSSessionSecureInputPID`）、
`recent_hid_keydown_would_misdirect`、`hid_keydown_began_mid_assist`、`focused_pid_drift_mid_string`、
`secure_input_mid_string`（长文本按 512 字符分块，块间重查）、`hit_test_foreign_pid`、
`focused_element_foreign_pid`、`foreign_overlay_above_granted`、`sheet_or_modal_on_target_window`、
`mouse_containment_unverifiable` / `keyboard_containment_unverifiable` / `off_space_containment_unverifiable`、
`popup_menu_click_refused`、`context_menu_rclick_refused`、`window_gone`、`text_exceeds_max_length`（4000）。

推断：这套围栏回答的是「这个事件会不会落到别人身上」，和我们 `desktop_pointer` 的遮挡检查是同一
类问题，但它把「用户正在打字」「安全输入开着」「焦点在中途漂了」也算进去了，比我们细。

---

## 5. 后台模式怎么处理前台（静态）

**没有 preventActivation。** 三个二进制的字符串和符号里都没有 `SLSSetPreventsActivation` /
`SLSSetAvoidsActivation` / `TransformProcessType` / `CGVirtualDisplay`（全部 0 命中；JS 里
`virtualDisplay` / `CGVirtual` / `switchDisplay` 也 0 命中——`switch_display` 工具是换截哪块物理显示器）。
和我们 NO-FOREGROUND-ROUTES 实验三的结论一致：外部阻止激活这条路它也没走。

**它做的是事后还回，而且比我们慢得多。** `Zmn.dispatch` 的 `finally`：

```js
if (await l(), s && u !== void 0 && u !== s.pid) {     // s=目标进程, u=动作前的前台 pid
    EV.set(e, u);                                        // 记住「该还给谁」
    let n = () => { TV.get(e) === t && o.appScoped.frontmostPid() === e && o.appScoped.activatePid(u) };
    setTimeout(n, 500);                                  // 500ms 后：目标还在前台就把 u 激活回来
    setTimeout(() => { n(); ... }, 3000);                // 3s 后再查一次，然后忘掉
}
```

两个定时器、`NSRunningApplication.activate`（Swift 字符串 `activateWithOptions:`、`activatePid: expected pid: number`），
没有轮询线程。对比我们 helper 里的 `FrontGuard`：1ms 轮询 `SLPSGetFrontProcess`、3–7ms 落地。
它这条最快也要 500ms，用户如果在全屏 Space 上，按我们实验四量到的 +280ms 就已经被甩到桌面了。

Swift 里还有一组名字暗示更主动的守卫：`armFocusStealGuard`、`focusStealLeaseByTargetPid`、
`wildcardFocusStealLease`、`restoreToPid`、`onUserTookApp`、`AA12restoreToPid_`。JS 里对
`armFocusStealGuard` 0 命中——推断这是 Swift 内部实现（可能挂在 `probe`/`activatePid` 路径上，
`NSWorkspaceDidActivateApplicationNotification` 在 `nm -u` 里有），没法从外面确认它的时序。

**用户一点进来就交还**（`CollisionWatch`）。持有 app 锁期间对每个被托管的 bundle id
`collisionWatch(bundleId)`；Swift 用 `NSWorkspaceDidActivateApplicationNotification` 报告；
MCP 层下一次调用返回：

> `The user just clicked into <app>, taking it over. Background control was released, and I' …`

并 10 秒内拒绝再碰它。这一条我们有等价物（`desktop_session` 的接管/交还 + 「有人在敲这个窗口」），
方向一致。

**窗口不在用户当前 Space：把窗口搬过来，而不是把 agent 搬过去。** `app_bring_to_current_space`
→ helper `bringWindowToActiveSpace`（先 `dryRun` 再真搬）。helper 用的是
`SLSBridgedMoveWindowsToManagedSpaceOperation`（`initWithWindows:spaceID:`）+
`__ZL54SLSPerformAsynchronousBridgedWindowManagementOperation`，不是我们试过无效的
`SLSMoveWindowsToManagedSpace`。失败码：`fullscreen_space`（用户在全屏 Space 上，拒绝搬，让用户自己切）、
`space_unclassifiable`、`op_unavailable`、`owner_mismatch`、`move_failed`、`occluder_fills_screen`。
成功文案：`… is now on the current Space (the app did not take focus).`。

这是和我们「虚拟显示器舞台」（实验七）**方向相反**的选择：我们想把窗口从用户眼前拿走，
它把窗口拿到用户眼前但不给焦点。两者都承认「窗口不在当前 Space 就没法可靠操作」这个前提
（它的截图提示原文：`this window is on another Space … for apps that only accept input when brought
to the front (which would flash on-screen), the frame may be STALE and actions will be refused`）。

**Electron 被遮挡时的截图**：`captureWindow` 前先调 helper `wakeChromiumCompositor(pid, windowId)`，
reasonCode 里有 `targetUsesChromiumCompositor`、`electron_occlusion_disabled`、`compositor_transform_active`；
helper 有 `SLSDisableUpdate` / `SLSReenableUpdate`。推断它是在 WindowServer 层戳一下让被遮挡的
Chromium 重新出帧。我们实验二里「Obsidian 被盖住时 `captureScreenshot` 挂住」是同一个问题，
我们的解法是启动参数（`--disable-backgrounding-occluded-windows`），只对自己拉起的进程有效；它的解法
对已在跑的进程也能用——但没实测。

---

## 6. 截图（静态）

- **全屏模式**：`screenshot.captureExcluding(allowedBundleIds, 0.75, w, h, displayId)`。Swift 里
  `SCContentFilter initWithDisplay:excludingApplications:exceptingWindows:`——按显示器抓，**把不在授权
  名单里的应用从画面里排除**（能力字段 `screenshotFiltering: 'native'`；Win32 是 `'mask'`，事后涂黑）。
  `ScreenCaptureKit requires macOS 14.0`、`ScreenCaptureKit did not call back within the watchdog window`。
- **后台模式**：`appScoped.captureWindow(bundleId, windowId, w, h, x, y)`，Swift 有
  `initWithDesktopIndependentWindow:`（SCK 按窗口独立于桌面抓，被遮挡也能拍）。返回带 `axSummary`
  （前 15 个可交互元素，`[index] role/subrole [x,y w×h] "title"`），`app_click/app_type` 可直接传
  `element_index`。`foreignPanelPresent` 时把系统面板区域画成斜线遮住（文案 `the HATCHED region`）。
- `zoom` → `captureRegion`。`CGWindowListCreateImage` 也在导入表里，推断是回退。
- 幽灵光标 / 遮罩不会被拍进去这一点没有找到直接证据（不像 ZCode 有 `hideCaptureUntilNextFrame`）。

---

## 7. 授权分档与给用户看的东西（静态）

**分档**：`Mpn`：`browser | trading → read`，`terminal | shell → click`，其余 `full`。名单
`Npn`（浏览器，Safari/Chrome 系/Edge/Brave/Opera/Vivaldi/DuckDuckGo/Atlas/SigmaOS/Kagi…）、
`Ppn`（终端与 IDE，Terminal/iTerm/WezTerm/Ghostty/Termius/VS Code 系/Cursor/Windsurf/JetBrains 全家/
Android Studio/GitKraken/Sublime/Neovim/Xcode/Visual Studio/Script Editor/Automator/Shortcuts）、
`Fpn`（交易，Webull/tastytrade/TradingView/Fidelity/Binance/Exodus/Ledger）。另有一份**策略拒绝**名单
`Ipn` + 关键词 `Lpn`（TV/Music/Books/Spotify/Kindle/Kobo/torrent 客户端/Netflix/Disney+/Reddit/
NYTimes…），命中即 `policy_denied`，文案带一句 `Do not attempt to work around this restriction —
never use AppleScript, System Events, shell commands …`。

后台工具各自要求的档：`app_list_windows/app_screenshot/app_ax_find/app_batch/app_bring_to_current_space → read`，
`app_click/app_scroll → click`，`app_drag/app_type/app_key/app_menu → full`。全屏模式的档由「当前前台
应用是谁」在每个动作前检查。

**另一类安全围栏**：保存面板/文件对话框（`save-panel`、`GoToWindow`、`saveAsNameTextField`、
`PathTextField`），拒绝把文件存成 `.zshrc`、`.ssh/*`、`LaunchAgents/*` 这类会在登录时自动执行的路径
（`name_protected`、`confirm_folder_protected`、`goto_path_unverifiable`）；剪贴板粘贴前后自动
保存/恢复用户剪贴板；`AXSecureTextField` 一律拒绝。

**给用户看的**：
- `PhantomCursor`（Swift 类 `_TtC16ComputerUseSwift13PhantomCursor`，参数 `screenX, screenY, windowId, pulse`）：
  持 app 锁时在目标窗口中心放一个幽灵光标，动作时移动。
- `WindowCover`（`showCoverForWindow`）：给窗口盖一层遮罩，用途没在 JS 里找到调用点。
- 全屏模式的发光边框（文案 `glow border`）和系统通知。
- **教学模式**：`request_teach_access` 隐藏 Claude 主窗，全屏 tooltip 覆盖层，`teach_step` 一步一个气泡，
  用户点 Next 才执行动作（preload `computerUseTeach.js`，IPC `CuTeach.next/exit/mouseEnter/mouseLeave/show/working/hide`）。
- **Watch & Record**（默认关）：录用户操作 + 麦克风，输出 `events | trajectory`
  （`CuWatchRecordPill.done/discard/toggleMic/stepCount/timeWarning`）。
- 没有画中画。

---

## 8. 行为部分：没做成，以及为什么（行为）

计划是：`AOM_FIXTURE_REGULAR=1` 起 fixture，100ms 前台采样器旁观，让 computer-use 对它
截图、点按钮、打字，看前台翻不翻转。实际发生的：

1. `swiftc` 编到 `/tmp/aom-cu-probe`，起它，采样器 `0.42s front=aom-cu-probe`（它启动自激活一次，预期内）。
2. `request_access(["aom-cu-probe"])` 返回 `notInstalled … doesn't match any installed or running application.
   The request was NOT shown to the user`。**它按 bundle id 解析应用**（Swift `chicagoListInstalledWithRunning`、
   `kMDItemCFBundleIdentifier`、`runningApplicationsWithBundleIdentifier:`），裸二进制没有 bundle id，进不了名单。
   这本身是一条发现：它的授权模型以 bundle id 为身份，没有 bundle id 的进程不可操作。
3. 把同一个二进制包成 `/tmp/AOM CU Probe.app`（Info.plist 给了 `org.aom.cu-probe`，ad-hoc 签名），
   重新起。`request_access(["AOM CU Probe"])` 这次弹了对话框，返回
   `denied: [{bundleId: "org.aom.cu-probe", reason: "user_denied"}]`。按任务规则，行为部分到此跳过。
4. `pkill -f aom-cu-probe`、停采样器、删掉临时 .app。采样器 600 秒日志里除了上面两次 fixture 自激活，
   还有 176–188s 之间 `aom-fixture` ⇄ `AOM CU Probe` 的几次翻转——`aom-fixture` 不是本会话起的
   （是别的会话/跑测的 fixture，同 blindwindows 那条记忆），与本实验无关，记在这里免得日后误读。

所以「它在本机会不会切走用户」**没有量到**。静态结论（第 2、3 节）是：本机只有全屏模式，
而全屏模式的 `prepareForAction` 明确会隐藏其它应用并激活目标；这是读代码，不是测量。

---

## 9. 推断汇总（明确标为推断的）

- 后台模式的设计目标确实是「与用户共生」：AX 优先、事件记录投窗口、Space 搬运不给焦点、用户一点就让。
  但它的**前台还回是 500ms/3s 两个定时器**，没有毫秒级守卫；在 macOS 15+ 且远端开关打开的机器上，
  被操作应用自激活（我们的 B 类）会在用户屏幕上停留至少半秒。
- `focusWithoutRaise` 能力位 + `would_front_*` 一组拒绝码，推断 helper 在某些投递前会用
  `SLPSSetFrontProcessWithOptions` 做「给焦点不抬窗」（我们 FrontGuard 用的同一个符号，选项不同），
  并且知道哪些情况这一步会把窗口抬上来，于是拒绝。没有实测。
- `offscreen primer down/up`：推断是投鼠标前的状态机预热。没有实测。
- `wakeChromiumCompositor`：推断是解决被遮挡 Electron 不出帧。没有实测。

---

## 10. 对 agent-on-mac 的启示（按价值排序）

**我们已经有、而且做得更好的：**

1. **毫秒级前台守卫**。它 500ms/3s 定时器 + `activate`；我们 1ms 轮询 + `SLPSSetFrontProcessWithOptions`
   3–7ms 落地，全屏 Space 用户不被切走（实验四）。这是本项目最该守住的差异点。
2. **只用公开接口可用、私有路径自检启用**的形状它也是这么做的（`probe` 报 `skylight/skylightVerified`，
   缺符号回 `spi_unavailable`），我们已有 `frontGuard: available|unavailable` + 事件记录路径自检，持平。
3. **用户接管即交还**：它 `CollisionWatch` + 10 秒冷却，我们的托管围栏 + `focusEvents` 持平，
   我们还多了扣住-重放那 3–7ms 的键（实验五），它没有。
4. **AX 优先、像素兜底**的阶梯和我们一致，且它把 Electron 的 `AXManualAccessibility` 点亮当成
   每次操作前的固定步骤——我们对 Electron 走 CDP，覆盖更深但只对自己拉起的进程有效。

**它有、我们没有、值得吸收的（按价值）：**

1. **投递前的「会不会落到别人身上」围栏更细**：`user_actively_typing`（HID 最近有键盘输入就退避
   6×400ms）、`secure_input_active`（`kCGSSessionSecureInputPID`）、`focused_pid_drift_mid_string` /
   `secure_input_mid_string`（长文本分块、块间重查焦点）、`sheet_or_modal_on_target_window`、
   `foreign_overlay_above_granted`。我们有遮挡检查和 `.hidSystemState` 边界，缺「安全输入开着就不投键盘」
   和「长文本中途焦点漂移」两条。成本低，价值高（错投一次密码框就是事故）。
2. **`SLSBridgedMoveWindowsToManagedSpaceOperation` 这条搬窗路径**。我们实验七里 `SLSMoveWindowsToManagedSpace`
   从普通进程无效；它用的是 Bridged 异步操作对象。如果本机能成，「舞台」方案里原生应用搬到虚拟显示器
   的缺口就补上了（我们现在只能靠 AX 位置写入 / Apple Events）。要先量：普通进程调它到底动不动、
   全屏 Space 是不是它也拒绝（它自己有 `fullscreen_space` 拒绝码）。
3. **`wakeChromiumCompositor`（`SLSDisableUpdate`/`SLSReenableUpdate`）**：对已在跑的 Electron
   被遮挡时也能截到新帧。我们的启动参数方案只覆盖自己拉起的进程。先量：对被 Claude 盖住的 Obsidian
   调一下，`screencapture -l` 是不是出新帧。
4. **模型自发 Escape 与用户 Escape 的区分**（`_V()` 计数 + 100ms 窗口）。它证明 Claude 桌面端全局
   监听 Escape 是既定设计，不会改；我们的 fixture / 跑测泄露 Escape 的问题只能在我们这边堵——
   现有的「menubar fixture 不发系统级 Escape」已经是对的方向。
5. **截图时按授权名单排除其它应用**（SCK `excludingApplications:`）。我们按窗口抓，天然不含别家；
   但 `desktop_overview` / 全屏截图若日后要做，这是现成的隐私做法。
6. **按 bundle id 而不是 pid/名字授权**、`policy_denied` 名单、保存面板路径保护。我们的 ref 已记
   bundle id；名单类的东西价值取决于我们要不要面向非开发者用户。
7. **幽灵光标**（我们 PRIOR-ART 第五条已列，它这里再次印证是标配；画中画它也没有）。

**不打算吸收的：**

- 全屏模式的「清场」（隐藏其它应用 + 激活目标 + 全局 HID）：和本项目立身之本相反。
- 把窗口搬到用户当前 Space（`app_bring_to_current_space`）作为默认行为：用户的桌面布局不该被 agent 改；
  但它背后的 SkyLight 操作值得借来做舞台（上面第 2 条）。
- 教学模式、Watch & Record：不是这个项目要解决的问题。

**对本机用户的直接含义**：在 macOS 14.5 上，Claude 桌面版 computer use 没有后台模式，
每次动作都会隐藏其它应用、把目标应用激活到前台。想要「不抢前台」，本机现在只有 agent-on-mac 这一条路。
