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
19. **测试残留会污染后续轮次**。TextEdit 的状态恢复把历史窗口全带回来，Save 作用到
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

## 权限与安全

- helper 的 TCC 归属跟随拉起 MCP server 的宿主应用（终端 / Claude 等）。
  宿主已有 Accessibility 授权则直接继承——`health` 报 `axTrusted`。
- Accessibility 权限等于全局键鼠注入能力，这是本项目权限面的**全部**；
  不要求 Screen Recording（缺了只有 `screenshot` 失败，报错会引导用 `read`）。
- 无网络、无遥测、无落盘状态（截图临时文件除外）。

## 工具面（20 个 desktop_* 工具）

观察：health / apps / read / find / wait_for / wait_stable / windows / menu / screenshot
动作：click / click_at / set_value / type / key / scroll / drag
生命周期：open / quit / activate
组合：batch（顺序执行、错停、步骤间取值）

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
- 测试体系五层、约 67 项断言，`npm test` 一键全跑（`scripts/test.sh` 负责套件间
  清理——共用真实应用，上一轮的残留窗口足以让下一轮失败），全绿 ✅：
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
