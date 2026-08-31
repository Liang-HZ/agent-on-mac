# 设计与实现笔记

面向贡献者的设计决策记录。安装和使用看根目录 README。

## 蓝本与出发点

本项目以 CUA 架构（cua-driver 0.12.6，2026-07-27 本机实测，报告见
agent-in-chrome 仓库 `docs/internal/对比-cua-driver.md`）为蓝本：

**蓝本里被实测证明有效、我们保留的：**

- **AX 树**作为桌面结构的读取通道（macOS 原生 Accessibility API，这是系统给
  辅助工具留的正门，不是逆向）
- **定向事件注入**：`CGEventPostToPid` 把键鼠事件投进指定进程的事件队列，
  不经过全局输入 → agent 在后台操作应用时，用户的焦点、光标、正在打的字都不受影响
- **权限分层**：Accessibility 是唯一必需权限；Screen Recording 只影响截图，
  缺了它其余全部照常（蓝本实测已证明这条降级成立）

**蓝本实测暴露的问题、我们针对性改掉的（四处架构优化）：**

1. **读取范围反转**。cua-driver 的 `get_window_state` 读 Chrome 返回 61,809 字符，
   其中 99.7% 是 macOS 菜单栏（638/639 个元素），网页内容为零。我们默认只走
   **前台应用的焦点窗口**，菜单栏彻底移出 `read`，独立成 `menu` 命令（扁平
   `File > Export as PDF…` 路径表，要用才调）。同一目标实测：**10,627 字符，
   75 个全部可操作的元素**（约 1/6 的 token，信息量从零到全）。
2. **浏览器不硬啃，移交**。网页内容本来就不在 macOS AX 树里。`read` 遇到浏览器
   （bundle id 白名单）会跳过 AXWebArea 子树并返回 `handoff` 字段，指向
   agent-in-chrome 的 `browser_*` 工具；同时明确告知：页面**外面**的原生部分
   （文件选择器、打印弹窗、系统权限弹窗、sheet）在树里，归这边管。见 ECOSYSTEM.md。
3. **交互优先走 AX 动作，不走鼠标**。`click` 先尝试 `AXPress`（零鼠标事件、
   零焦点变化、坐标无关），拿不到才退回投递给目标 pid 的 CGEvent 点击。
   `set_value` 直接写 AXValue，长文本免打字。
4. **可审计性**。cua-driver 是 47MB 的 Rust 二进制；我们是一个 ~600 行的
   Swift 源文件（本地 `swiftc` 编译出 136KB 的 `bin/axd`）+ 一个 ~400 行的
   零依赖 Node MCP server。一顿饭的时间能通读。无遥测。

## 架构

```
agent 客户端（Claude Code / Claude Desktop / …）
  ↕ MCP over stdio
mcp/server.mjs        ← 零依赖 JSON-RPC，工具定义 + batch + 图片封装
  ↕ JSON lines over stdio（长驻子进程，崩溃自动重拉）
bin/axd               ← helper/main.swift 编译产物：AX 读树 + CGEvent 注入
  ↕ Accessibility API / CGEventPostToPid / screencapture
macOS 上的任意原生应用
```

- **MCP 协议层手写而非用 SDK**：与姊妹项目 agent-in-chrome 的既定模式一致
  （它同样零依赖手写），两个仓库合起来 `npm ls` 是空的，这是刻意的。
- **helper 用 Swift 而非在 Node 里桥 AX**：AX / CGEvent 是 C API，Swift 是
  苹果给这些接口的第一等语言；Node 侧桥接要么上 ffi 依赖要么写 native addon，
  都违反"能用系统原生能力就不自己造"的原则。
- **能力实现全部借系统的手**：读结构 = Accessibility API；点按 = `AXPress`
  （应用自己实现的动作）；输入 = `CGEventPostToPid` + `keyboardSetUnicodeString`
  （系统的注入通道，unicode 直投，免键位翻译）；截图 = 系统自带
  `/usr/sbin/screencapture -l`（它内部自己选 ScreenCaptureKit 还是旧后端，
  我们不碰已废弃的 `CGWindowListCreateImage`）；拉起/激活应用 = `NSWorkspace`。
  自己写的只有：树的过滤裁剪、ref 注册表、协议管道——这三样没有系统对应物。
- **已知的必要例外**：`key` 命令里的键名→虚拟键码表是硬编码的 ANSI 布局
  （macOS 没有键名→键码的公开 API）。非 US 物理布局下字母快捷键可能落错键位；
  `type` 不受影响（unicode 直投）。

## 踩过并钉死的坑（都有对应实测）

1. **AppKit 需要 RunLoop**。helper 最初是 stdin 同步循环，`NSWorkspace.runningApplications`
   在进程内永不刷新——刚 `open` 出来的应用下一条命令就找不到。现在主线程跑
   `RunLoop.main.run()`，stdin 在子线程（栈调大到 4MB，AX 树递归会爆默认 512KB）。
2. **`type` 必须逐字素簇注入**。16 字符成块对 NSTextView 有效，但按键等价物驱动的
   应用（计算器）每个事件只认一个字符——"7+35" 只进了 "7"。逐簇注入两类应用都对，
   emoji 的代理对保持在同一事件里。
3. **SwiftUI 应用的 AXValue 是 NSAttributedString**。`as? String` 转换静默失败，
   计算器显示区读出来是空。`axString` 现在兼容两种。
4. **菜单快捷键对后台应用有一条硬边界**。应用级命令（cmd+n/cmd+q）后台可达：
   注入事件不行，但 AX 直接按菜单项（`AXMenuItemCmdChar` 匹配）可以。
   **文档级命令（cmd+s/cmd+w/cmd+p）后台必然 no-op**——它们校验 key window，
   后台应用没有 key window，连 AXPress 菜单项都是空按。这不是实现问题，是 macOS
   焦点模型。解法是显式 `activate:true` 微激活：记住用户前台应用 → 激活目标 →
   注入 → 还焦点，全程 ~0.4s。默认仍是零抢焦点，微激活永远显式。
5. **菜单项的 enabled 是惰性校验的**。后台应用菜单从未展开过，AX 报的是陈旧值；
   按 enabled 过滤会漏掉真可用的项。现在不过滤，靠正常菜单派发自己校验。
6. **窗口标题异步设置**。文档窗口刚创建时 title 短暂为空，按标题找窗口做 5×200ms
   有界重试。
7. **`kAXWindowsAttribute` 被用户当前 Space 过滤**（现代 macOS），用户切个桌面，
   窗口列表就变空；`kAXFocusedWindowAttribute` / `kAXMainWindowAttribute` 不受影响。
   所有窗口枚举统一走 `allAXWindows()`：三个来源取并集。不修这条，"能不能读到
   某个应用"取决于用户此刻人在哪个桌面——按天气变化的 bug。
8. **Electron/Chromium 应用的 AX 树默认关闭**，要对 app 元素写
   `AXManualAccessibility=true` 才开，且**首次启用要 10-15 秒**（实测 ZCode：
   2s 时 8 节点，~15s 后 263 节点）；启用后常驻，后续读取即时。只有 Chromium 系
   接受这个属性（原生/Java 应用返回 AXError）——set 的返回值就是免费的 Electron
   判别器，决定空树时要不要长重试。个别应用（VS Code、Bruno）自己禁掉了无障碍
   支持，外部无法打开，走 screenshot+click_at 兜底。
9. **AXWebArea 只对浏览器跳过**。Electron 应用的整个 UI 就是 WebArea，
   它们没有 agent-in-chrome 可移交，必须走进去读。一刀切跳过等于放弃半壁
   现代桌面应用（最初版本就是这么错的）。
10. **`CGEventPostToPid` 的鼠标事件是死路**（键盘没事）。事件能到达应用
    （NSEvent 监视器可见），但 windowNumber 恒为 0，AppKit 无法路由到窗口，
    前台后台都一样；私有字段 51 能填上窗口号但坐标通道随之错乱。所以坐标类
    操作（click_at / drag / 无 AX 路径的点击）走系统真正认可的通道：
    **微激活 + HID 注入 + 光标复位**（`hidMouse`），结果里如实标
    `method:hid_activated`。这也意味着 cua-driver 的「后台不抢焦点」宣称
    只可能对键盘/AX 侧成立。
11. **`click` 是分层语义，不是单一事件**：显式 action > 表格行/单元格 → 写
    `AXSelected`（选行而不是进编辑）> 文本控件 → 写 `AXFocused`（聚焦）>
    `AXPress` > HID 兜底。前四层全部后台安全。
12. **AX 的 set 会假报成功**。对不支持 AXValue 写入的自定义元素，
    `AXUIElementSetAttributeValue` 返回 .success 但什么都没发生。
    `set_value` 一律写后回读校验，不一致就报错引导 click+type——
    静默假成功比报错危险得多。
13. **微激活必须等到真的激活**。`activate()` 后固定 `sleep(300ms)` 是竞态：
    没赶上的那次，合成事件打进了仍在前台的别的应用。表现是 drag/click_at
    间歇性失败（三轮里挂一轮）。现在轮询 `frontmostApplication` 直到确认是目标
    进程（上限 1s）再发事件。**任何"等一会儿应该就好了"的固定 sleep 都是这种 bug 的温床。**
14. **Electron 空树重试要区分冷启动和瞬时状态**。首启确实要 10-15 秒，但**已经
    成功读过一次**的应用再读空，那是渲染中间态，重试 16 轮 = 白等 10.7 秒。
    现在按 pid 记「warm」标记：冷的重试 16 轮，热的只重试 2 轮（250ms 间隔）。
15. **HID 路径和使用机器的人共享同一个光标、同一个焦点**。这不是 bug，是这条通道
    的物理性质：`click_at` / `drag` / 无 AX 路径的点击都要把光标挪过去再发事件，
    用户此刻拖个窗口、Cmd-Tab 一下、弹个通知，事件就落到别人身上了。
    **静默算成功是最坏的**，所以每次操作在三个时点自检并如实回报 `interference`：
    - 摆好光标之后（有没有被挪走）
    - 按下之前 / 投递之中（`pointerStillAt`）
    - 光标下的**最上层窗口是不是目标应用**（`targetIsUnderPointer`）——
      这条抓的是"人没碰鼠标但把自己的窗口切到前面"，只查光标位置抓不到它
    实测价值：全套件连跑（约两分钟，用户同时在用机器）时 HID 那几项间歇失败，
    单跑必过；加上第三条判据后连跑转绿，失败时给出的是「XXX 的窗口挡在
    (72,735)，点击会落到它身上」这种可执行的信息，而不是一句「点了没反应」。
    测试侧对应 `checkHid()`：检测到干扰记 SKIP 而非 FAIL——把环境问题染成红色，
    等于教人忽略红灯。
    **但检测到之后必须中止，不能照发。** 第一版只记录不拦截，于是「发现别人的窗口
    挡在前面」之后照样把事件投出去——落在**用户自己的窗口**上。用户报的现象是
    「和你抢焦点时总会多出一个并排的 Claude 窗口」：那是 `drag` 抓住了 Claude Desktop
    的会话列表往右拖 300px，正好是「把标签撕成新窗口」的手势。检测而不拦截，
    比不检测更糟——它把「我不知道会发生什么」变成了「我知道会出事，然后让它出事」。
    现在中止并抛 `interference_aborted:`，错误里带上是谁挡着、以及改用 AX 路径的建议。
16. **AX 路径不受这条限制**：`desktop_click(ref)` 走 AXPress/AXSelected/AXFocused，
    不碰光标也不看谁在前台，人正在用机器时它照样准。这也是分层 click 把 HID
    放在最后一层的原因。
17. **`NSWorkspace.shared.runningApplications` 只在主队列被服务时刷新**。
    从 stdin 线程读它，拿到的是**进程启动那一刻的快照**——实测：helper 起来之后
    启动的应用**永远**看不到，于是「别人（用户 / shell / 另一个工具）启动的应用」
    这一整类目标不可达，`open` → `wait_for` 也只在我们自己 `openApplication`
    拿到句柄时才碰巧能用。`RunLoop.main.run()` 不够，要把读取本身
    `DispatchQueue.main.sync` 到主线程（这也正是 AppKit 要求的用法）。
    现在所有 `runningApplications` / `frontmostApplication` 的访问统一走
    `runningApps()` / `frontmostApp()`，源码里不许再出现直接访问。
18. **`wait_for` 必须能等「应用还没起来」**。它原来在 `resolveApp` 那一步直接抛错，
    而「刚 `open`、应用还在启动」恰恰是最该等的时刻。现在只对
    "no running application" 这一种错误继续等待，其他错误照常立刻抛出。
19. **右键菜单活不过微激活的焦点归还**。HID 点击的完整动作是「激活目标 → 点 →
    把焦点还回去」，而最后那一步会**顺手关掉这一点刚打开的菜单**。本机实测：
    带焦点归还时菜单存活 2/3 次，让 fixture 先处于前台（prev == target，无需归还）
    时 3/3。这是平台约束不是 flake——右键菜单本质上要求应用持有焦点，
    「菜单留着」和「焦点立刻还你」不可兼得，同 #4 是一类。
    所以 `desktop_click(button:"right")` 若要用菜单，调用方需要先 `activate`，
    用完自己把焦点还回去（`e2e-controls` 的那条断言现在就是这么写的，
    并且套件末尾仍然校验焦点确实还了）。
    **排查过程本身值得记**：起初误判为「我的改动把干扰检测搞坏了」——
    基线版本在同一台机器上 3/3 都 SKIP（`ima.copilot` 的窗口正好压在拖拽板坐标上），
    新版本却照点不误。实测下来干扰检测是**对的**：点击那一刻 fixture 确实在最上层，
    `interference:null` 属实，点也确实落在 fixture 上。中间还试过两版「点击后探测
    焦点被抢」的机制，都没能复现出信号，且给每次 HID 点击加了最多 400ms——
    **没能证明有效的机制不留在代码里**，已全部回滚。
20. **测试残留会污染后续轮次**。TextEdit 的状态恢复把历史窗口全带回来，Save 作用到
   指向已删除文件的旧窗口上。E2E 每轮用独立临时目录并显式关窗。

## 为「被 agent 使用」而设计（不只是「功能可用」）

一次真实的桌面任务（驱动 ZCode 更新 + 建会话 + 选模型 + 发指令）暴露了一件事：
**工具单次调用只要 41–150ms，但整件事很慢**。慢在两处，都不是延迟问题：

- **每看一眼界面要 3,532 tokens**。读 ZCode 返回 15KB，其中侧边栏的历史任务列表
  （247 条静态文本）占大头，而调用方要的只是底部那 12 个控件——**89% 是浪费**。
  模型处理这 3.5k tokens 的时间，远超工具本身。
- **每个交互至少两轮往返**：`find` 拿 ref、`click` 用 ref，中间夹一次模型推理。
  真正的墙钟成本在往返次数上，不在工具里。

四条对策，都有 `test/efficiency.mjs` 的断言守着：

1. **默认精简，细节 opt-in**。`frame` 和 `Press/ShowMenu/ScrollToVisible` 这类
   人人都有的动作从默认输出里去掉（`verbose:true` 要回来，坐标操作前才需要），
   静态文本默认封顶 40 条并报告丢了多少。实测 3,532 → **1,301 tokens**。
2. **`roles` 过滤**：知道自己要找什么时按角色读，实测降到 **211 tokens（-94%）**。
3. **`diff:true`**：只回报比上次读多了/少了什么。界面没变时 **66 tokens**，
   「刚才那下点中了没有」从此是廉价问题。
4. **`batch` 支持步骤间取值**：参数写成 `"$0.elements[0].ref"` 就会被替换成第 0 步
   结果里的那个值，于是 find→click→type→key 是**一次调用**。
   这条直接把往返次数压掉一个数量级。

配套的 **`wait_stable`**（等界面不再变化）取代盲等 `sleep`——之前监控一个长任务
只能 `sleep(6)` 轮询六次共 36 秒。

## 操作留痕（trace）

移植自 agent-in-chrome 的 `mcp/trace.mjs`（起因是一句真实反馈：「中间断了没有任何
日志告诉我进度在哪，只能从头再来」）。桌面侧只换了三处：落盘目录、env 名、
以及「记录什么上下文」——浏览器侧记的是**哪个页面**，桌面侧记的是
**驱动的是哪个应用 + 当时谁在前台**。后者不是凑数：本项目的头号失败模式就是
「用户把自己的窗口切到前面，动作落到了别人身上」，而这条记录正是它的证据。

- 每次工具调用记：序号、入参、成败、耗时、结果**摘要**、以及上述上下文
- 落在 MCP server 进程内存（权威）+ `~/.agent-on-mac/traces/<session>.jsonl`（副本）。
  一个进程就是一个会话，多会话并发写同一文件的问题从根上不存在
- **`desktop_trace`** 工具：列最近的步骤、只看失败的、看某一步详情、
  列历史会话文件、读回某个历史会话（跨进程重启找回进度）
- **明确不做自动重放**。ref 一定失效、窗口可能已经关掉或移位、点过的
  「发送/删除」再点一次就是重复执行。每次返回都带 `caution` 把这话说死，
  因为模型看到步骤编号很容易就想「从第 N 步继续」
- **隐私是硬约束**：`desktop_type` / `desktop_set_value` 的内容一律只记长度
  （用户敲进应用的可能是密码、验证码、私信正文），而且**入参打了码不等于安全**——
  值会从结果里绕回来（`desktop_type` 返回 `typed`，下一次 `desktop_read` 更是直接把
  输入框内容当元素 value 读回来），所以决定要藏的值从哪条路回来都得抹掉。
  `test/trace.mjs` 有一条断言专门去磁盘文件里 grep 明文
- `AGENT_ON_MAC_TRACE=off` 整体关掉（连落盘一起）；`session` 参数做
  resolve + 目录前缀校验，`../` 和绝对路径一律弃掉——那个参数可能来自
  从应用界面读进来的文字，属不可信输入

## 关键行为

- **ref 的生命周期**：每次 `read`/`menu` 清空注册表重新编号。跨 read 使用旧 ref
  返回 `stale_ref` 错误——AXUIElement 引用本来就会随 UI 变化失效，与其静默指错
  元素（参考 OOPIF 跨会话指错的教训），不如强制拿新的。
- **AXUIElementSetMessagingTimeout(2s)**：默认 6s/属性，卡住的应用会把一次
  读树拖进分钟级。2s 超时让忙死的应用快速失败。
- **树走查上限**：默认 400 元素 / 40 层 / visited 20×上限，防病态树（Electron
  应用的 AX 树可以非常深）。截断时 `stats.truncated=true` 明示。
- **表格只报行数不展开**：AXTable/AXOutline 一条元素 + `rows` 计数，要看内容
  再定向读（盲展开一个千行表格就是又一次 61KB 事故）。
- **不抢焦点是默认，抢焦点是显式动作**：所有读写默认后台完成；`activate`
  单独存在且描述里写明"极少需要"。

## 托管与接管（lock / unlock / lock_status）

问题：agent 在后台开着一个应用，用户不知道它正被开，一伸手就和 agent 抢同一套
光标和焦点。参照 agent-in-chrome 的做法——**标出来、挡住、给一个接管按钮**。

**为什么"挡用户"不等于"挡 agent"**（这是整个特性成立的前提，全部实测于 14.5）：

| | 用户的输入 | agent 的输入 |
|---|---|---|
| 键盘 | 硬件 → session 事件流 → 应用 | `CGEventPostToPid` **直投进程** |
| 鼠标 | 硬件 → 命中测试 → 最上层窗口 | AX 动作，或微激活后的 HID |

两条通道在系统里是分开的，所以：

- **键盘**：挂一个 session 级 `CGEventTap`（`.cgSessionEventTap`），只在
  **被托管应用位于前台且处于 agent 模式**时返回 `nil` 吞掉按键。实测
  `CGEventPostToPid` 投出的事件**根本不经过 session tap**，所以同一个 tap 开着的
  时候，用户按 `Z` 进不去、agent `desktop_type` 照样写得进去。
  **只需要 Accessibility**——实测 AX 授权即可创建可拦截的 tap，不必要 Input Monitoring。
- **鼠标**：不做任何事件拦截，只是把一块和目标窗口等大的面板**盖在上面**，
  用户的点击物理上落在面板上。比拦全局事件干净得多：不碰全局输入队列，
  tap 超时被系统禁用之类的故障模式一个都没有。agent 自己的 HID 操作前会先把
  面板 `orderOut`（`withOverlaySuppressed`），点完再放回来。

**几个必须踩对的实现点**（每个都对应一次实测失败）：

- 遮罩和按钮必须是 **`.nonactivatingPanel`**。用普通 `NSWindow` 时，用户点一下
  遮罩就把 helper 拽到前台，被托管应用**丢掉 frontmost**——而键盘拦截正是以
  "被托管应用在前台"为条件的，于是一次被挡的点击顺手把键盘拦截也关掉了。
- 干扰检测要**豁免 helper 自己的窗口**。否则 `targetIsUnderPointer` 会把我们自己
  的遮罩当成"别人的窗口挡在前面"，把 agent 的每一次坐标操作都判成干扰。
- 遮罩靠 `AXObserver` 跟 `AXMoved`/`AXResized`/`AXUIElementDestroyed` 走；
  应用换焦点窗口时 `AXFocusedWindowChanged` 重新挂靠。不跟的话用户一拖窗口，
  "挡住"就变成了挡在旁边的空气。
- 逃生口写死放行：`Esc`（Cmd-Option-Esc 强制退出走的就是它）、`Cmd-Tab`、
  `` Cmd-` ``、`Cmd-Space`。围栏不能变成牢笼。
- **看不见按钮就不拦键盘**：拦截以「接管按钮此刻可见」为前提。窗口关了/最小化/
  在别的 Space 时，用户面对的会是「键盘没反应，屏幕上什么也没有」——把拦截和
  出口绑死，这一整类「隐形锁死」就不存在了。
- 前台判断读实时值而不是缓存的 `frontPid`：那个缓存靠异步通知刷新，Cmd-Tab 之后
  它还指着被托管的应用，会吞掉用户敲进**新**应用的头几个键。

**状态机**：`agent`（走马灯满框 + 挡鼠标 + 吞键盘）⇄ `user`（细边框、鼠标穿透、
不吞键盘）。用户按角上的按钮切换；处于 `user` 时 agent 的每个动作抛
`takeover_by_user` 而不是照做——**这条必须是错误而不是返回字段**，字段会被略读，
错误不会（和干扰检测那次是同一个教训）。`desktop_lock` 可以由 agent 收回控制权。

**z 序：贴着目标窗口，而不是浮在所有人上面。** 遮罩用 `.normal` 层级 +
`order(.above:目标窗口号)`，不是 `.floating`。差别在「agent 在后台开着一个应用」
这个最常见的场景：浮动层的遮罩会盖在**你正在用的窗口**上；贴着目标排序则是
「目标之上、你的当前应用之下」——实测确认（用户激活 TextEdit 后，栈序为
TextEdit > chip > scrim > 被托管应用）。三条配套：

- 按钮是遮罩的 **子窗口**（`addChildWindow`），不是同级窗口。同级时，用户点一下
  遮罩，AppKit 会把遮罩提到本应用最前，按钮被压在下面——于是用户**下一次**点击
  （正是伸手去按「接管」的那一次）落到遮罩上。实测复现，且在点击回调里补排序
  已经太晚；子窗口关系由 AppKit 自己维持，穿过任何一次提升。
- `order(.above:)` 是**一次性摆放，不是约束**。目标窗口之后可以再升上来（应用自
  己 raise，不触发任何我们订阅的通知）。所以有一个 0.4s 的定时器按缓存的窗口号
  重排（不做 AX 调用、不扫窗口列表），只在有锁时运行。
- 同一个定时器顺带**回收死锁**：被托管应用被 kill 时，AX 的「窗口销毁」通知是由
  **目标进程自己**发出的，进程没了就永远收不到；工作区的终止通知也可能错过。
  轮询存活是最省事也最可靠的一条，代价是每 0.4s 一次进程查询。

拦截随进程存亡：helper 一退，tap 和遮罩一起消失，不存在把用户键盘永久锁住的路径
（有断言：`kill -9` 后遮罩全消、用户按键立刻恢复）。

### 身份：为什么 `clientInfo` 不够（这段是移植来的，不是重推的）

面板要回答的不是"有个 agent 在动东西"，而是"**哪个 agent、在哪段对话里**动的"。
直觉做法是读 MCP 握手里的 `clientInfo` —— 这条路姊妹项目已经走过并翻过车，
所以 `mcp/agent-identity.mjs` + `mcp/session-id.mjs` 是**整份移植**（同作者、
同 Apache-2.0），刻意保持与上游逐字一致，方便回头同步，不在本仓库里改。

它记下来的真机实样值得在这里复述，因为它决定了别再自己发明一套：

- 很多客户端 `name` 报的是**替它说协议的那层中间件**，不是它自己：
  Qoder 报 `mcphost`、WorkBuddy 报 `connector:custom-mcp:agent-in-chrome`、
  Claude 桌面端的本地 agent 模式报 `local-agent-mode-agent-in-chrome`
  （后半截还是**我们自己在它配置里的名字**）。这种串看起来像身份，一个字都没回答问题。
- 就算 `clientInfo` 报得规矩，它也答不出另外三件事：跑在 CLI 还是桌面端、
  开在哪个仓库、**这段对话叫什么**。同时开着四五个 Claude Code 会话时，
  只写「Claude Code」和不写没有区别。

它的做法是**在本机取证**而不是维护映射表：品牌取 `clientInfo.title` > 父进程链
（.app 包名）> `name`；形态看父进程链上有没有终端；工作区从 cwd 往上找 `.git`；
会话名读客户端自己写在磁盘上的会话记录。本机实测这一套返回
`brand=Claude Code, surface=app, workspace=agent-on-mac, session=真正后台化与焦点管理`
——最后那项正是当时那段对话的真实标题。

桌面侧只加了两件上游没有的事：把这份身份**传给 helper**（`identify` 命令），
以及 `desktop_set_label` 让 agent 自己给当前任务起名（对应 `browser_set_label`），
没起名就退回对话标题。**会话名是后到的**——客户端通常在对话有了名字之后才写盘，
所以头几次工具调用会重新探一次，否则整段会话都只能显示 `会话 …a1b2c`。

### 分级：终端默认拒绝文本注入，而闸由宿主来扳

**发现的经过**：对照 Anthropic 自家的 computer-use MCP 读它的工具定义,发现它把终端/
IDE 降到 "click" 级——可见、可点,但打字、按键、右键、修饰键点击、拖放全禁,理由白纸
黑字:"For shell commands, use the Bash tool."。回头实测我们自己:

```
Warp      reachable=YES  editable-fields=1
Ghostty   reachable=YES  editable-fields=1
desktop_type -> Warp  =>  {"typed":1}     ← 一个字符真的进了终端
```

**这不是"终端很危险",是权限不对称**:宿主可能对每条命令都要用户点确认,而这条通道
给的是无门槛的任意 shell。同一种能力,两套权限——它是提权通道。

**关键证据推翻了第一版设想**。本以为要去检测宿主的权限模式(`--permission-mode auto`
确实在 argv 里,Codex 的 `approval_policy` 也在 config.toml 里),但:

1. `~/.claude/settings.json` 里 `"permissions": {"allow": ["mcp__pencil"]}` 证明
   **MCP 工具本来就走宿主同一套 allow/deny/ask 规则**,按**工具名**匹配;
2. 而风险在**目标粒度**——用户批准 `desktop_type` 时想的是"帮我填表格",不是"往终端
   里打命令"。宿主看不出区别,**只有我们知道目标是谁**;
3. 去读宿主的模式来放行是错的:argv 只说它**怎么启动**,不说它**现在在哪**(可中途
   切换),而且猜错偏松就是洞、偏紧只是麻烦。

**所以不造第二套权限系统,而是把危险能力做成宿主的闸能单独看见的东西**:
`desktop_type_shell` 是一个**独立工具名**(不是参数——宿主的规则按名字匹配)。于是
`auto` 模式的用户会为这一项单独被问一次,bypass 模式的用户不受打扰——**"和 agent
权限保持一致"由宿主自动实现,我们一行检测代码都没写**。

**默认只拦终端**。IDE 只是一个用户可以选择性开启的组(`@ides`),浏览器从不在默认
拒绝里——一刀切拦 IDE 会挡掉正当用法(比如用户就是想让 agent 驱动 ZCode),而且
"该不该拦"本来就该是机器主人说了算。用户在 `config.json` 的 `textInput.allow/block`
里双向覆盖,优先级 a)精确 block b)精确 allow c)组 block d)组 allow e)内置
`@terminals` f)放行——精确压过组(正是 ZCode 那种"从被拦的组里挑一个出来"的场景),
同级 block 赢(失败偏安全)。**任何 desktop_* 工具都不许读写这个文件**:能被 agent
自己改的闸不是闸(源码里有断言级的约束:`configFileURL()` 只出现在闸的读取、报错
文案和它自己的定义处)。

### 面板选主是竞态,必须用原子操作而不是"先读后写"

`refreshOwnership()` 原来是读一下 `panel.owner`、没主就写自己。六个 helper 同时启动
时它们**各自都认为自己赢了**——实测出现过两个菜单栏面板。共享状态是最终一致的,
"查一眼再决定"在同时起跑时必输。改成和应用托管同一个原语:**独占创建
(`O_CREAT|O_EXCL`)**,让文件系统仲裁;发现是死主人就清掉文件、下一拍重新干净地抢。

**顺带一条测试上的教训**:建立接管要通过菜单栏面板(走 AX),这一步会和屏幕上别的
东西抢。失败时原来是**三条断言变红,看起来像产品出了问题**——其实是 setup 没成功。
现在重试若干次,仍不成就整组 skip 并说明原因。**setup 的失败必须报成 setup 的失败**,
否则红灯指向错误的地方,比没有测试更误导人。

### 边界：agent 不能自己解除人的接管

**这是最要紧的一条，而且原来是漏的。** 用户按下「接管」之后，agent 有两条路能自己
解套，两条都静默：

- `desktop_unlock` —— 锁没了，遮罩、按钮、守卫一起消失，「暂停」这件事**不复存在**
- 再 `desktop_lock` 一次 —— 旧实现明写着「重新上锁即从用户手里收回控制权」，
  于是被拦住的 agent 最自然的下一步动作，正好把人刚要的暂停取消掉

实测（改动前）：接管 → `desktop_lock` → 打字**真的落进了那个应用**，而屏幕上没有
任何东西显示暂停已经结束。错误文案当时还**明确建议** agent 这么做。

现在两条都拒绝。回来的路仍然存在，但它属于**用户的决定**而不是 agent 的着急：
`desktop_lock({reclaim:true})`，工具描述写死「只在用户在对话里让你继续之后才用」。
这和姊妹项目 `tab_use({takeover:true})` 是同一个形状。

### 闸挂在目标解析上，不挂在工具名上

守卫原来是逐个命令函数手写的。那样能用，直到有人加一个命令忘了加——而忘掉的
东西是对键盘前那个人的承诺。姊妹项目为此写过一条规矩（`gates-hang-on-tool-names`
的反面）：**闸要挂在目标解析上**。这边的收口点现成：所有命令要么走 `resolveApp`，
要么走 `refs.lookup`，没有第三条路。于是 `enforceBoundaries` 挂在这两处，
per-command 的调用全部删掉。读**不**拦——连看都不让看，就无从知道发生了什么。

**做这一步时自己制造了一个教科书式的 bug**：用脚本批量删除 per-command 守卫时，
那两行同样的文本**也出现在新写的 `enforceBoundaries` 函数体里**，于是被一并删掉，
闸变成一个空函数。构建通过、所有既有测试通过，只有专门探针发现「暂停中还能打字」。
盲目的字符串替换就是这样把安全机制变成空壳的。

### helper 被回收时，人的接管必须活下来

客户端会按需拉起、闲置回收 MCP server（姊妹项目实测：一次多步任务里 sid 换了三次）。
helper 随 server 同生共死，而状态全在内存里——所以改动前，**用户按下的接管会在下一次
回收时蒸发**：遮罩和按钮消失、守卫失效、agent 继续开那个「已暂停」的应用。
实测确认 agent 在重启后真的打了字进去。

现在锁和接管态按会话落盘（`<sid>.locks.json`），helper 起来、拿到身份之后认回。
认回有三道闸，各挡一种错法：文件太旧不认（昨天的锁不该盖到今天的窗口上）、
pid 必须还是同一个应用（pid 会复用，把陌生人的窗口锁上是不可接受的）、
托管仍然空着才认（我们不在的时候别的 agent 拿走了，那就是它的）。

**踩到的坑值得单独记**：第一版一起来就把「我现在持有 0 个锁」写了回去，**正好覆盖掉
那份记着我持有什么的文件**——删除发生在恢复去读它的前一刻。所以现在有个不变量：
**没读之前不许写**（`restoreAttempted`）。

### 共享状态是私有的

那个目录里是「哪些应用正被 agent 开着、在哪段对话里、标题是用户在做什么」的实时账本，
外加一个能丢锁、能翻转接管态的命令信箱。实测改动前：目录 0755、文件 0644。
默认路径下它恰好被父目录的 0700 挡着，但 `AGENT_ON_MAC_STATE_DIR` 可以指到任何地方，
**继承共享父目录给什么就是什么，那不叫权限模型**。现在目录 0700、文件 0600，
`test/contention.mjs` 有断言守着。

顺带两条韧性：认领文件带写入时刻，超过 12 小时一律作废——helper 被硬杀留下的认领
文件，万一 pid 被另一个**应用**复用，那个应用就永远锁不上了，而用户没有任何按钮
能解开它；信箱读取上限 64KB。

### 身份：谁在开、开在哪段对话里

面板列出窗口还不够——用户要问的是「**这个**是谁开的、为了什么」。四段身份：
哪个客户端、CLI 还是桌面端、哪个仓库、哪段对话。

**`clientInfo` 单独答不了这个**，姊妹项目已经用真机踩明白了：不少客户端报的是
替它说话的中间件（`mcphost`、`connector:custom-mcp:…`、`local-agent-mode-…`），
而且就算报得规矩，它也说不出形态、仓库、对话名。所以直接**移植**
`mcp/agent-identity.mjs` + `mcp/session-id.mjs`（同作者、Apache-2.0、
与 trace.mjs 同一条路子），不在这边重新发明——那等于把同样的学费再交一遍。
它靠本机取证回答：父进程链、cwd 往上找 `.git`、客户端自己写在磁盘上的会话记录。
本机实测输出：`Claude Code · agent-on-mac · 真正后台化与焦点管理`——**对话标题
是真读出来的**。这两个文件保持与上游字节一致，要改就回上游改再同步。

`desktop_set_label` 对应那边的 `browser_set_label`：agent 给当前任务起个名，
没起就退回对话本身的标题，再退回会话 id 尾号。

### 跨 agent：一台机器一块面板

每个 agent 客户端各跑一个 MCP server、各拉一个 helper，天然互相看不见——放着不管
就是 N 个菜单栏图标、每个只答得出自己那份，正好是面板要解决的问题本身。
所以 helper 之间共享 `~/.agent-on-mac/agents/`：`<session>.json` 是自己管着什么
（只在变化时原子写），`panel.owner` 是面板所有权（带心跳，主人死了 3 秒后别人接管），
`<session>.cmd` 是别人写给自己的命令信箱。赢得所有权的那个画覆盖全机的面板，其余
`isVisible = false`；对别家窗口点「接管」就是往它信箱里投一行，它下一拍自己执行。
helper 退出时清掉自己的文件（`atexit` + 信号），否则它的窗口会永远挂在别人面板上。

### 键盘 tap 的那次事故：结论和最初的判断不一样

**发生的事**：把跨 agent 的账（扫目录、写 JSON、查进程活没活）加到那条 0.4 秒的
主线程定时器上之后，takeover 套件里三项断言变红。把这些活挪稀疏后转绿。

**当时的判断（错的）**：「macOS 会禁用响应太慢的 tap，于是用户的键悄悄开始落进
应用，而界面还显示着已拦截」——这是最吓人也最顺口的解释，我照着它写了注释。

**后来的实测**：把 tap 挪回主 run loop 重建一版，故意卡主线程 1.2 秒、再用 14 次
180ms 的碎卡持续搅它，**一个键都没漏**，`tapIsEnabled` 全程为真。而且当初三项里
有一项是**对照组**（解锁后本该落的键没落）——那是主线程变慢把测试自己的时序搅乱的
特征，不是拦截出洞。所以：**那是测试时序敏感，不是安全事故。**

**据此调整**：tap 移到自有线程这件事保留，但定性为**预防**（让输入处理的延迟不再
受 AppKit 影响），不是修了一个已证实的漏洞——注释里不许再写成后者。

**真正修掉的是另一件事，而且可证**：拦截决策改读一份带时间戳的快照，超过 2 秒没
刷新就**失效放行**。改动前，helper 卡死 4.5 秒期间键盘一直被吞——一个转着菊花、
连「接管」按钮都画不出来的进程，还攥着人家的键盘不放。`test/tapstall.mjs` 里那条
断言在改动前的构建上必红，在现在的构建上必绿；同文件里另外两条（卡顿期间拦截仍
成立）新旧构建都绿，所以它们是**不变量**，不是这次改动的回归测试——文件头写清了
这个区别，免得后人把它们当成证据。

### 菜单栏面板：为什么角标不够

窗口上的角标有个结构性缺陷：**你得先找到那个窗口，才能看见它的角标**——而你要找的
正是"哪个窗口被 agent 开着"，这是循环依赖。窗口最小化 / 在别的 Space / 没窗口时，
角标干脆不存在（我们还刻意把"看不见按钮就不拦键盘"做成了不变量，等于承认这点）。
用户同时开十几二十个窗口时，角标能回答的问题恰好不是他要问的那个。

姊妹项目在浏览器工具栏上有个固定图标，点开就是全部受管标签页。macOS 上的对应物是
**菜单栏状态项**：位置固定、常驻可见、点开成列表。**不做成独立 APP 窗口**——那样它
自己也变成"要在一堆窗口里找的窗口"，正好是要解决的问题本身。

实现上是纯增量：helper 已经是 accessory 的 NSApplication、已经持有全部锁状态，加一个
`NSStatusItem` 不需要新进程、不需要 IPC。为此补了两份原本没有的数据：

- **`agentOpenedPids`**——agent 自己拉起的应用。"这个窗口不是我开的"是另一类无法辨认
  的窗口，即使没被托管也值得说一声。
- **`lastActionByPid`**——每个应用上最后一个动作，归成人看得懂的词（查看 / 点击 /
  输入 / 滚动…）。原始命令名是错误的抽象层级："wait_stable"对正在决定要不要打断的人
  毫无意义。两个记录点：`resolveApp`（按应用寻址的命令）和 `refs.lookup`（按 ref
  寻址的命令，它们根本不走 resolveApp）。

菜单在**每次打开时重建**而不是增量同步：这是内容唯一被真正看到的时刻，而这里的陈旧
列表就是对"面板存在的唯一理由"给出错误答案。

测试上，状态项在 CGWindowList 里**看不见**（我第一次就是这么误判它没生效的，其实
`isVisible` 为真、菜单栏坐标也对），只能走 AX 的 `AXExtrasMenuBar`——
`test/fixture/menubar.swift` 就是干这个的：读面板内容、按下面板里的按钮。

### 跨 agent：一台机器一块面板

每个 agent 客户端各拉一个 MCP server，各拉一个 helper——所以"这台机器上在发生什么"
天然散在 N 个互不相见的进程里。放着不管就是 N 个菜单栏图标、每个只答得出自己那份，
正好是面板要解决的问题本身。于是 helper 之间共享一个目录：

```
~/.agent-on-mac/agents/<session>.json   这个 helper 管着什么（变了才写盘）
~/.agent-on-mac/agents/<session>.cmd    别人投给它的命令（接管/交还/解除）
~/.agent-on-mac/agents/panel.owner      当前由谁画面板（带心跳）
```

一个 helper 赢得 owner 锁负责画**覆盖所有人**的面板，其余的把自己的状态项隐藏。
对别家 agent 的窗口点「接管」，是往它的信箱投一行，它在自己的定时器上取走执行——
锁和遮罩窗口都属于那个进程，本地改是改不动的。owner 死了（心跳超过 3s）由别人接手，
否则面板会随着某个 agent 的退出永久消失。

**这里踩了一个真坑，值得单独记**：把这套盘上活儿放进原有的 0.4s 定时器之后，
**键盘拦截失效了**——三条拦截断言当场变红。原因是键盘 tap 的回调跑在同一条 run loop
上，而系统会**禁用响应太慢的 tap**；每 0.4s 读一圈目录、序列化 JSON、再逐个查进程
存活，足够让它超时。现在快慢分离：0.4s 那档只做纯内存的 z 序重排，盘上活儿降到
1.6s 一次，徽章读缓存。**教训是通用的：任何要放进这条 run loop 的活儿，先问它会不会
把 tap 饿死——症状不是变慢，是安全保证悄悄失效。**

## 权限与安全

- helper 的 TCC 归属跟随拉起 MCP server 的宿主应用（终端 / Claude 等）。
  宿主已有 Accessibility 授权则直接继承——`health` 报 `axTrusted`。
- Accessibility 权限等于全局键鼠注入能力，这是本项目权限面的**全部**；
  托管的键盘拦截也在这个授权之内（实测 AX 授权即可建可拦截的 session tap，
  不额外要 Input Monitoring）。不要求 Screen Recording（缺了只有 `screenshot`
  失败，报错会引导用 `read`）。
- 无网络、无遥测、无落盘状态（截图临时文件除外）。

## 工具面（25 个 desktop_* 工具）

观察：health / apps / read / find / wait_for / wait_stable / windows / menu / screenshot
动作：click / click_at / set_value / type / key / scroll / drag
生命周期：open / quit / activate
托管：lock / unlock / lock_status / set_label
组合：batch（顺序执行、错停、步骤间取值）
留痕：trace

## 实测记录（2026-08-30，本机，macOS 14.5）：后台化的边界

反复被问的一个问题是"能不能做到真正的纯后台，一次焦点都不抢"。答案分两半，
两半都是量出来的，不是推出来的：

- **有 AX 语义的操作已经是纯后台**——`AXPress` / `AXSetAttributeValue` /
  `postToPid` 的键盘，都直达进程，不碰屏幕也不碰焦点。这是绝大多数操作。
- **纯坐标的鼠标操作做不到**。实测把合成鼠标事件用 `CGEventPostToPid` 投给
  **后台**应用，六种组合全部**收不到任何事件**：不盖窗口号、盖公开字段
  `.mouseEventWindowUnderMousePointer`(91)/`…ThatCanHandleThisEvent`(92)、
  再加私有字段 51；目标既试了普通按钮，也试了 `acceptsFirstMouse=true` 的自绘
  视图（后者能区分"事件没到窗口"和"控件因非 key 窗口而拒绝"）——连原始
  `mouseDown` 都没有。说明丢弃发生在 CGEvent→NSEvent 的派发层，比"windowNumber 为
  0 被丢"更靠前，**盖上正确的窗口号也救不回来**。键盘走同一个 API 却一切正常。

  根因是架构性的：一个登录会话只有一套 WindowServer 路由、一个光标、一个 key
  focus。Chrome 能纯后台是因为 CDP 直接把事件打进 renderer，每个 tab 是独立的
  事件宇宙；原生应用没有对应物，AX 就是系统留的那扇"直达进程"的正门。

  顺带否掉的几条路：**Space（虚拟桌面）** 只是窗口的视觉分组，HID 事件只投当前
  可见 Space，切过去还会触发整屏切换动画，比抢焦点更糟；**第二个登录会话**在
  非活动状态下拿不到任何 GUI 事件投递；**虚拟机**确实是独立事件宇宙，但拿不到
  用户的登录态，与本项目"操作你自己的应用"的立身之本冲突。

  所以能做到的上限是：**AX 能覆盖的一律后台完成，剩下的坐标操作微激活借一下
  焦点、立刻还回去，并在借的过程中如实汇报有没有和人撞上**——加上托管遮罩，
  让"人和 agent 同时动"这件事从"检测到冲突"变成"先讲清楚谁在开"。

## 实测记录（2026-08-29，本机）

- 读 Chrome 焦点窗口：10,627 字符 / 75 元素（全部可操作）/ 0 菜单噪音 + handoff 字段
  ——对照 cua-driver 同目标 61,809 字符、99.7% 菜单噪音、0 网页内容 ✅
- 后台 TextEdit 端到端：`open -g` → wait_for → read（AXTextArea ref）→ type
  （unicode+emoji）→ `cmd+s activate:true` → 文件内容逐字节吻合，用户焦点归还 ✅
- 后台计算器端到端：`open`（后台拉起）→ wait_for → find "seven" → click（AXPress）
  → type "+35" → key return → read 显示 **42** ✅
- 后台 `cmd+n` 菜单项路径开出新窗口（应用级命令后台可达的证明）✅
- `menu` Finder 252 项 / TextEdit 快捷键表（`shortcut` 字段）✅
- Screen Recording 未授权时 `screenshot` 干净降级 ✅
- 测试体系十二层、223 项断言，`npm test` 一键全跑（`scripts/test.sh` 负责套件间
  清理——共用真实应用，上一轮的残留窗口足以让下一轮失败），全绿 ✅：
  - `test/takeover.mjs`（57 项，**测试二进制按 mtime 重建**——只在「文件不存在」
    时编译会悄悄留下旧 fixture：实测因此让一批断言自己跳过，套件照样报绿）：
    托管遮罩几何（遮罩与目标窗口逐像素等大、按钮
    落在窗口内、拖动窗口后遮罩跟上）、**拦用户放 agent 的受控对照**（同一个键
    锁上时不落、解锁后必落；同一次点击锁上时不到、解锁后到）、接管/交还状态机
    （按按钮 → `user` 模式 → agent 动作全部 `takeover_by_user`（含 quit/activate、
    以及只给 ref 的 drag）→ **用户在应用里真的干活**（点击穿透、窗口被提升）→
    再按 → 恢复 → agent 接着干）、逃生口（`Esc` 放行、普通键与 Cmd 快捷键都拦，
    两侧都有解锁后的对照）、跨应用不越界（锁 A 时 B 里照常打字、遮罩落在用户当前
    应用之下）、崩溃兜底（`kill -9` 后遮罩全消、用户键盘恢复、锁不残留）。
    菜单栏面板（按对话分组、写出"在干什么"、面板上的接管/交还/全部解除真的生效、
    `lock_status` 与面板同源）、身份标注（`set_label`、面板上标出来自哪个 agent
    与哪段对话）。
    用 `test/fixture/hidkey.swift` 扮演用户硬件——项目自己的通道产生不了用户路径
    的事件，没有它这组断言就只是自说自话；z 序断言问的是窗口服务器
    （`test/fixture/zorder.swift`）、面板断言走 AX 的 `AXExtrasMenuBar`
    （`test/fixture/menubar.swift`），这两样在 MCP 面上都看不见
  - `test/contention.mjs`（14 项）：多个 agent 抢同一台机器。六个 helper 同时起来
    只出一块面板、面板主人被 kill 后别人接手、死掉的 agent 不再挂在别人面板上、
    改会话名不留孤儿状态文件、两边同时抢同一个应用只有一个赢且输的一方知道是谁占着、
    别家托管中的应用能读不能改、放开后能被接手、崩溃的 agent 不会把应用永久锁死、
    同一客户端的两个实例按对话分开显示。**这是唯一能看见这类 bug 的层**——
    单 agent 套件全绿的同时，这里抓出了三个真缺陷（孤儿状态文件导致同一 helper
    在面板里出现两次、两边同时托管一个窗口叠四层遮罩、别家托管中的应用可以随便改）
  - `test/tapstall.mjs`（6 项）：主线程被拖住/碎卡时拦截仍成立（**不变量**，
    新旧构建都绿），以及 helper 卡死超过时限后**放行**（**回归**，改动前必红）。
    走 helper 自己的 JSON 协议，不经 MCP——拖住主线程的钩子刻意不出现在工具面上，
    agent 说什么都不该能把这个进程卡住；钩子另外还要 `AGENT_ON_MAC_TEST_HOOKS=1`
  - `test/efficiency.mjs`（18 项）：默认精简/verbose/roles 过滤/max_texts/diff/
    batch 取值模板（含越界与前向引用的报错）/warm 读取速度/wait_stable，
    **带成本预算断言**——payload 涨回去就报警
  - `test/smoke.mjs`（7 项）：MCP 协议层
  - `test/e2e.mjs`（9 项）：真实应用（TextEdit 文本流 + Calculator 按键等价流）
  - `test/e2e-controls.mjs`（20 项）：**控件全覆盖**，驱动自带 fixture 应用
    （test/fixture/FixtureApp.swift，一个装齐所有 AppKit 控件的 accessory 程序，
    每个操作写状态栏、AX 读回断言）：按钮/禁用件 no-op/复选/单选/滑块(数值
    set_value)/步进器(AX Increment)/下拉选项/组合框/文本域(点击聚焦+unicode
    打字+set_value)/表格选行/滚动(AX 滚动条)/拖拽/坐标单击/双击/右键上下文
    菜单/sheet 确认与取消/wait_for gone/窗口最小化；**末项断言整个套件跑完
    用户前台应用未变**
  - `test/resilience.mjs`（13 项）：helper 被 kill -9 自动重生、崩溃前 ref 干净
    报 stale、双会话并发互不串扰、截断标志、wait_for 超时报文、batch 错停+50 上限、
    应用中途退出、未知应用/键名、set_value 假成功检出、截图降级
- **23 应用全谱覆盖扫描**（同日，本机在跑的所有常规应用）：原生（WeChat 53 元素、
  企业微信 191、OrbStack 32、TeXShop 19、Console 14）、Electron（Claude Desktop 231、
  ZCode 171、Notion 51）、Java（WebStorm 64）全部可读可操作；浏览器（Chrome 75 +
  handoff）按设计移交；无窗口应用返回召回指引；已知读不到的两类——自禁无障碍的
  Electron（VS Code、Bruno）与 Metal 直渲染（Warp、Ghostty）——返回兜底指引 ✅
