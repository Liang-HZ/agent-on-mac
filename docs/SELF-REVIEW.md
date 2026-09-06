# 自查清单（2026-09-03，本机 macOS 14.5）

对仓库自身做的一次对账：README / docs / 代码注释 / 实现 / 测试断言四者之间的矛盾，
线程与生命周期上的 bug，以及不减能力的性能优化。每条写「在哪、证据、处理」。
规矩照旧：没有实测的因果句不写；写成"未修"的都有原因。

性能数字全部来自本机（Apple Silicon，用户同时在用电脑），是两个构建在同一目标上
交替跑出来的中位数，不是绝对值；换台机器要重跑。测量脚本只做只读命令。

---

## 一、宣称对账（README / DESIGN / 注释 / 实现 / 测试）

| # | 宣称 | 实现在哪 | 测试在哪 | 结论 |
|---|---|---|---|---|
| 1 | 不抢焦点、不动鼠标（`do` / `input` / `query`） | AXPress / `postToPid` / 事件记录 | e2e-controls 末项、bgpointer | 一致 |
| 2 | 永不悄悄降级（`do` 走不通就报错） | `cmdDo` 的 `no_ax_path` | e2e-controls | 一致 |
| 3 | ref 跨查询稳定 | `RefRegistry`（按元素去重、编号不复用） | efficiency / resilience | **DESIGN「关键行为」一节仍写着"每次 read/menu 清空注册表重新编号"**——与同文档后面「ref 是持久绑定」自相矛盾。已改 |
| 4 | selector 不受预算限制 | `resolveSelector` 独立于 `maxNodes`，有自己的 IPC 上限 | primitives | 一致 |
| 5 | Esc / Cmd-Tab / Cmd-` / Cmd-Space 永远放行 | `shouldSuppressKey`（键码 53；Cmd+48/50/49） | takeover | 一致 |
| 6 | 终端默认拒绝文本注入 | `textInputRefused` + `guardTextInputAllowed` | tiering | 一致 |
| 7 | 危险操作 25 秒无人回应 = 拒绝（刻意压在调用方 tools/call 超时以内） | `CONFIRM_TIMEOUT_MS` + `ConfirmationCenter.ask` | destructive | 一致；server 侧预算由同一常数推导 |
| 8 | helper 卡死 2 秒键盘拦截自动松开 | `shouldSuppressKey` 的快照时效 | tapstall | 一致 |
| 9 | 共享状态目录 0700、文件 0600 | `agentsDirURL` / `writePrivate` / claim 文件 `O_CREAT 0600`；trace 与 session-id 也是 0700/0600 | contention | 一致。`config.json` 由 `consentGrantForever` 以 umask 写（0644）——它是用户手编的配置，不是账本，不改 |
| 10 | `overview` 永不弹授权面板 | 只对已授权应用问 AX；server `NEVER_PROMPTS` | overview | 一致 |
| 11 | 接管不是 agent 能解除的 | `cmdLock` 拒重锁、`refuseUnlockDuringTakeover` | takeover | 一致 |
| 12 | 接管期间 quit / activate / 输入类一律拒绝 | `enforceBoundaries` 挂在目标解析上 | takeover | **有一条绕道**：`open {activate:true}` 对已被接管的应用——`cmdOpen` 用 `try?` 吞掉 `resolveApp` 的一切错误后走拉起路径，LaunchServices 把它直接抬到前台（详见 二-1）。已修 |
| 13 | 应用抢前台 3–7ms 还回；10 秒 5 次停手 | `FrontGuard` | focus | 一致。DESIGN「四道边界」只写了通知路径的"一分钟三次"，已补一段说明两条路的关系 |
| 14 | 闸挂在目标解析上，没有第三条路 | `resolveApp` / `refs.lookup` | 各套件 | 一致；`cmdScript` 原来在解析之后又手动过一遍闸，现在改成解析（不过闸）→ 静态拒绝 → 过一次闸 |
| 15 | 「路由字段只写一处」 | `writeRecordRouting`，点击/拖拽/滚轮共用 | bgpointer | 一致 |
| 16 | 「所有 `runningApplications` / `frontmostApplication` 的访问统一走 `runningApps()` / `frontmostApp()`」（DESIGN #17） | `governingPids` 直读 `runningApplications`（从 stdin 线程，正是 #17 说会拿到死快照的那条路）；`frontPidFast` 直读 `frontmostApplication`（有实测支撑，见 FIELD-TEST §1） | — | 前者已改走 `runningApps()`；后者保留，DESIGN #17 补了这条有实测的例外 |
| 17 | 「`configFileURL()` 只出现在闸的读取、报错文案和定义处」（DESIGN 分级一节；`configFileURL` 注释说"唯一读者是 textInputRefused"） | 实际有三道闸 + 总览读它，`consentGrantForever` 写它 | — | 陈述过时，已把两处改成实际的读写者清单；「没有任何 desktop_* 命令读写它」这条仍成立 |
| 18 | 工具面「11 个原语」（DESIGN 表） | README 是 14 个；表里没有 overview / read_window / script，pointer 一行还是「HID + 微激活」 | — | 已改成 14 个、pointer 写明两条通道 |
| 19 | 「~600 行 Swift / 136KB」（DESIGN）、「编译产物 476KB」（README） | 现在 9.4k 行、`swiftc -O` 产物 1.1MB（本机 `du -h bin/axd`） | — | 已改 |
| 20 | 「无落盘状态（截图临时文件除外）」（DESIGN 权限一节） | trace、锁、授权、共享注册都落盘 | — | 已改 |
| 21 | 「树走查上限默认 400 / 表格只报行数不展开」（DESIGN 关键行为） | query 默认 200、read_window 400+10s；表格是容器、行是节点 | — | 已改 |
| 22 | README/DESIGN 说 `activate:true` 微激活是文档级快捷键的解法 | `cmdKey` 支持；**server 的 `desktop_input` schema 没有这个参数**（能传过去只因为多余参数被原样转发） | e2e 用它 | schema 补上 `activate`，描述写清是唯一显式抢焦点 |
| 23 | 危险脚本按脚本正文判定 | `cmdScript` 命中词表后冒充 `"quit"` 过闸——确认面板上写的是「退出应用」，一条删邮件的脚本被说成退出 | script | 已修：`destructiveIntent` 加 `"script"` 分支，面板写命中的词 |
| 24 | 「默认只读焦点窗口」 | `unlistedWindowRoots(covered: roots)`：只拿这次的 roots 去比，`scope:"window"` 下应用的第二扇文档窗口会被当成"AX 没交代的"命中进来并入结果（DESIGN 写的是"凡是 AX 没有交代的窗口"） | resilience / seam 的 attachedWindows 断言针对的是 AX 真没交代的窗口，不受影响 | 已修：`covered` 改为 AX 交代过的全部窗口 ∪ roots。本机没能在用户不离开全屏 Space 的前提下复现多窗口场景，这条是按代码推理修的 |
| 25 | `helper/*.cs`（Windows 移植）的宣称 | 各文件头与 mac 侧一致：闸挂目标解析、围栏不是牢笼、Esc/Alt-Tab 放行、helper 死则拦截消失、看不见按钮不拦键盘 | win-* 套件 | 一致；本轮不改 |

## 二、bug（已修）

1. **`cmdOpen` 吞掉闸门错误**（helper/main.swift `cmdOpen`）。`try? resolveApp(...)` 把
   `takeover_by_user` / `custody_conflict` / `app_consent_declined` 全变成 nil，然后按"没在跑"
   走拉起路径：对已被接管的应用 `open {activate:true}` 会被 LaunchServices 抬到前台；被拒的
   授权紧接着再问一遍。改为只把「no running application」当作没跑，其余原样抛出。
2. **`cmdQuit` 先过闸再拒隐式目标**。没点名时 `resolveApp` 落到前台应用、删除类闸门弹「退出应用」
   确认，人点了允许，命令随后因"没点名"被拒——那次确认白问。检查提前到解析之前。
3. **`cmdKey activate:true` 不打「agent 要的前台」标记**。`app.activate()` 后固定睡 250ms（DESIGN
   第 13 条自己说固定 sleep 是竞态）；托管中的应用会在 3–7ms 内被 FrontGuard 还回（原通知路径
   也在半秒内还回），快捷键随后投进一个后台应用，文档级命令空按。改走 `withActivation`（打标记
   + 轮询到真的激活）。未能在本机跑 e2e 验证（要抢用户前台），逻辑与 HID 路径完全同源。
4. **线程安全**：`lastActionByPid`、`agentOpenedPids`、`identity` 由 stdin 线程写、主线程读
   （面板、publish、状态栏）。Swift 字典/结构体不是线程安全的。现在 `noteAction` 异步派到主线程
   写（随后 `onMain` 的同步读排在其后），`cmdOpen` 的 `agentOpenedPids.insert`、`cmdIdentify` /
   `cmdSetLabel` 对 `identity` 的写、`cmdLockStatus` 对三者的读全部归到主线程。没有在本机复现过
   崩溃；这是按共享数据的访问线程对出来的。
5. **`governingPids` 从 stdin 线程直读 `NSWorkspace.shared.runningApplications`**——正是 DESIGN
   #17 实测过的死快照：helper 起来之后启动的宿主永远认不出来，渲染子进程的归属链断一条。改走
   `runningApps()`。
6. **`restoreLocks` 对已持有的锁再走一遍 `lock()`**。server 为拿对话标题会重发 `identify` 最多
   六次；`lock()` 对已有锁先把 mode 重置成 agent 再改回 user，中间那一瞬快照写成「挡键盘」。
   已持有的直接跳过并记进 `restoreReport`。
7. **`FrontGuard.protected` 无界**：限时条目只在那个 pid 上前台时才被顺手清掉，每个菜单动作、
   每次 open 都加一条。超过 32 条时扫掉过期的。
8. **`emit` 遇到 JSON 编不了的结果静默不答**，server 那头要等 30–90 秒超时。现在答一句 helper bug。
9. **`cmdLog` 的 stderr 挂在没人读的 Pipe 上**：`log show` 写满 64KB 就卡住直到看门狗杀它。改
   `nullDevice`。**`cmdScript` 先读完 stdout 再读 stderr**同理会互相等；改成两条管道并行读。
10. **server：helper 退出与下一次写入之间**，往已关闭的 stdin 写会在流上发 `error`（EPIPE），
    没有监听器就是未捕获异常把 server 带崩。加了空监听；`exit` 处理器随后重拉。
11. **顶层全局初始化顺序**（本轮自己造的、构建通过、跑起来段错误）：`NODE_BATCH_ATTRS =
    TIER1 + TIER2` 写在两档之前，main.swift 的顶层按出现顺序初始化，读到的是没初始化的数组，
    helper 一条都答不了（崩溃报告：`Array.append(contentsOf:)` ← `main`）。已调整顺序并加注释。
12. `FrontGuard` AppKit 回退用 `.activateIgnoringOtherApps`——编译器明说在 macOS 14 上无效。改成
    `activate()`，行为不变，构建不再有这条警告。

## 三、未修的问题（写明原因）

- ~~**`desktop_script` 首次触碰一个应用会弹 TCC 面板并抢前台**~~ **已做（2026-09-06 补上断言）**：
  面板是系统弹的（实验六实测：`8.86 s` 处前台变成 `UserNotificationCenter`），产品挡不住它出现，
  能挡的是**不去触发它**。`AEDeterminePermissionToAutomateTarget(askUserIfNeeded:false)` 只查不弹，
  没问过的默认回 `automation_consent_needed`，只有显式 `allow_prompt:true` 才放它弹。
  断言在 `test/script.mjs` 第 3 段，用本机从没被脚本化过的应用（Google Chrome）真的走了一遍：
  被拒、前台没动。
- ~~**`desktop_pointer` 拖拽不在删除类闸门覆盖内**~~ **已修（2026-09-05）**：规则、词表与断言
  见 `docs/TODO.md` 第 15 条与 `docs/DESIGN.md` 那一节。要点是只在**落点**命中词表时弹、
  绝不 fail-closed（放下的落点通常本来就没有标签，照搬点击那一档会让正常拖放每次弹窗）。
- ~~**screenshot 在没有屏幕录制授权的新 Mac 上**~~ **已改（2026-09-06）**：
  `requestScreenRecordingOnce()` —— preflight 为 false 时**调一次** `CGRequestScreenCaptureAccess`，
  把宿主登记进那张列表（列表只列请求过的进程）。三条边界：只在未授权时调、一个进程只调一次
  （面板抢前台）、这一次仍然拒绝。**本机验不到「列表里出现了」**——唯一的验法是一台从未授权过的
  Mac，或 `tccutil reset ScreenCapture`，而后者是改本机的安全设置，不做。能验的那一半验了：
  `health.screenCaptureRequests` 在已授权的机器上恒为 0，断言在 `test/resilience.mjs` 第 12 段。
- ~~**`cmdOpen` 按名字解析用 `contains` 兜底**~~ **已改（2026-09-06）**：四档——精确 >
  大小写不敏感精确 > 前缀 > `contains`，后两档**要求答案唯一**，多于一个就抛 `ambiguous_app`
  并列出候选。断言在新套件 `test/procstate.mjs`。
- **`resolveApp` 每条命令读一次 `config.json`**（`configAppConsent`）：**已判定不做，数字在这里**
  （2026-09-06，`docs/experiments/no-foreground/20260906-configread.swift`）：本机真实配置读一次
  中位 **9.5 µs**（877 字节的配置 37.5 µs），一次 AX 属性读中位 **26.8 µs**（最大 29.5 ms），
  一层走查 327 µs。真实配置下这次读是一次 AX 属性读的三分之一、一次最小走查的 1/35，
  而一条真实命令的 AX 往返是几十到上百次。加缓存省下的在 0.1% 量级，换来的是「手改配置不重启
  不生效」——而「改完就生效」是这个函数现在的一条明确性质。
- **WebStorm（Java 无障碍桥）的 query 全量耗时没法给出可信的前后对比**：跑测时 WebStorm 自己
  占着 68% CPU（索引中），同一构建三次 4.3s / 14.0s / 18.0s。给得出的是它这棵树上的每元素成本
  （见 四-1），量的是同一批 300 个元素、安静循环。
- `OPEN-FLAKES.md` 的偶发红：**2026-09-06 全部有结论**，见那个文件的「收口时的状态」那张表。
  Escape 那条不只查清、还修掉了：护栏原来问的是 `NSWorkspace.frontmostApplication`，而它在一个
  不转 run loop 的进程里是**冻住的快照**（实测：3 秒里四次真实翻转，它一次都没动），派送目标却
  由 WindowServer 决定；改成问 `SLPSGetFrontProcess` + 投完回读不对就重投之后，同条件 120 次
  **全部到达、0 拒投、0 派给别人**，断言里那一档跳过已删。`continuity` 覆盖层 60/60 复现不了但
  补了两条确定性断言；`tapstall` / `keyhold` 的稳定跳过都解了。

## 四、性能（改了什么、前后数据）

测法：`scratchpad/bench.mjs` 直接喂 helper 的 stdin 协议，`AGENT_ON_MAC_TEST_CONSENT=session`、
独立状态目录，只读命令，两个构建在同一目标上交替跑。下面「前」= 本轮起点的构建，「后」= 现在。

### 1. 读树改成一个节点一次批读（`AXBatch`，query / read_window / 命中测试下降）

读树的成本是往返次数，不是属性个数。原来 `queryWalk` 每个节点 role、children、subrole、title、
desc、placeholder、value、enabled、focused、selected、position、size 各一次 IPC，`rwWalk` 再加九个
子列表属性各一次。换成 `AXUIElementCopyMultipleAttributeValues` 一次取一批；语义不变（不支持的
属性批读里回来的是 kCFNull / AXError 型 AXValue，折成 nil，和单读的 nil 同义；整批失败退回单读）。

每元素微基准（300 个元素、同一批、安静循环）：

| 树 | 12 个属性逐个读 | 12 个一次批读 | 4 个逐个读 | 4 个一次批读 |
|---|---|---|---|---|
| Finder | 1.86 ms | 0.34 ms | 0.13 ms | 0.07 ms |
| WeCom | 4.0 ms | 0.61 ms | — | — |
| WebStorm（Java 桥） | 1.9 ms | 0.80–1.1 ms | 0.53–0.64 ms | 0.27–0.36 ms |

Java 桥的批读成本随属性个数涨，而它一次走查 5021 个元素只有 193 个成节点——全量 12 个属性批读
在它身上反而比原来慢一倍（3.1s → 6.7s，一次安静时的对照）。所以 query 分两档：先批 role / 子树 /
正文 / 标题四个（判定"进不进、是不是节点"够用），只有真要描述的节点再批其余八个。read_window
每个节点都要描述，保持全量一批（描述 12 + 子列表 9）。

命令级（中位数；Finder 第一组是有一扇大窗口时量的，后来用户换了 Space、只剩一扇小窗）：

| 命令 | 前 | 后 |
|---|---|---|
| query Finder（301 visited / 122 emitted） | 434 ms | 170 ms |
| query Finder `fields:"frames"` | 1038 ms | 351 ms |
| query WeCom（708 visited / 200 emitted，截断） | 2.1–4.0 s | 1.3–1.4 s |
| query WeCom `fields:"frames"` | 2.9–3.7 s | 1.3–2.2 s |
| read_window Finder（301 节点） | 3.24 s | 0.38 s |
| read_window WeCom（400 节点，截断） | 3.0–5.6 s | 0.55–0.86 s |
| selector（不走批读，对照） | 1.3–1.7 s | 1.1–1.4 s（同量级，噪声） |

`fields:"frames"` 额外省的是每节点一趟 `AXParent` 上溯找窗口 frame：现在走树时从 AXWindow 节点
带下来（`windowFrame`），容器作用域没有窗口节点时退回原来的上溯。

### 2. 全屏 Space 下对 Electron 应用的空等

`cmdQueryOnce` 对接受 `AXManualAccessibility` 的应用冷启动重试 16×0.7s——那是给「窗口在屏、树
还没填」准备的。用户停在全屏 Space（AX 把别的应用的窗口全藏起来）时，Notion 这样等了
**10.6 s** 才报 `no_windows`。现在 AX 一扇窗口都没交代、且窗口服务器在当前 Space 也没有它的
（层级 <25 的）窗口时只试一次：**27–123 ms**。窗口在屏而树为空的冷启动照旧重试。

### 3. 坐标点击的两次树下降

`click_at` 的删除类闸门在目标解析时对该点做一次 `elementAtScreenPoint`（逐层按 frame 包含下降，
每个候选子元素一次往返），紧接着 `cmdClickAt` 为定投递窗口又做一次。现在两秒内复用（隔着确认
面板超过两秒就重算）；同一函数里位置 + 尺寸也改成一次批读。另外 `allow` 模式先判再算意图，
不再为一个不会问的点击走整棵树。没有量命令级数字（要点击）；按 Finder 的每元素成本，一次下降
省的是候选元素数 × 0.13→0.07 ms，外加整整一趟重复下降。

### 4. 主线程定时器上的零碎

- `refreshOwnership()` 扫一次目录，紧接着 `refreshTitle()` 的缓存到期再扫一次——一拍两次扫盘。
  现在前者的结果直接喂缓存。
- 总览对每个应用读一次 `config.json`（20 个应用 20 次），改成一次总览读一次。
- server 侧：trace 关掉时每次工具调用（batch 里每一步）仍然多付一次 `apps` 往返去取上下文，
  现在跳过。

### 5. 量了但不改的

- **FrontGuard 的 1ms 轮询**：helper 空闲时整进程 CPU 0.4–0.6%（`ps` 三次采样、`top` 一次），
  不值得为它做自适应节拍。
- `cmdApps` 5 ms、`overview` 8–25 ms（当前 Space）/ 18 ms（含其它 Space、85 扇窗）、`health` 61 ms
  （首次含后台指针自检）——都不在热路径上。

## 五、分发给别人用：本机事实有没有被写死

逐项过了一遍代码里依赖本机的地方（文档里的实测数字不算——它们标着日期和机器）：

1. **私有符号全部按名解析、缺了就降级**：`SLEventRecordPointer` 等四个（后台指针→报
   unavailable、回落 HID）、`SLPSGetFrontProcess` 等（FrontGuard→unavailable、回落通知路径）、
   `_AXUIElementGetWindow`（回落几何猜测）、`responsibility_get_pid_responsible_for_pid`
   （三条归属线索少一条）。事件记录的三个偏移是实测的，不被信任：`health` 里的 `backgroundPointer`
   是往自己的离屏窗口投一发点击量出来的。
2. **`cmdOpen` 找应用只扫四个目录**（/Applications、/System/Applications、其 Utilities、
   ~/Applications）：Setapp、/Applications 的子文件夹、自定义位置都找不到。已加 LaunchServices
   兜底（`fullPath(forApplication:)`，与 `open -a` 同一份答案；该 API 已废弃但 14 上可用）。
3. **屏幕录制授权**：窗口服务器的标题（`kCGWindowName`）要它才给。新 Mac 上没授权时 `overview`
   里未授权应用的窗口全无题，原来只字不提，读起来像总览坏了。加了一条 note 说明原因和去哪授权。
4. `"Notification Center"`、`"Wallpaper"`、`"Dock"` 等以进程名硬编码：`kCGWindowOwnerName` 是
   进程名不是本地化名——本机是中文环境、输入法和标题都是中文，这个属主名仍是英文（总览实测）。
5. `FOCUS_*` / `FRONT_GUARD_*` 的时长常数是本机量的（注释写明）；慢机器上的后果有界：还回没落地
   会在下一拍重试、计入爆发上限；观察窗漏掉的慢翻转只是少报一条。
6. 键名→键码表是 ANSI 布局硬编码，DESIGN 已声明；`type` 走 unicode 直投不受影响。
7. 测试只依赖系统自带的 TextEdit / Calculator 和自编 fixture；`scripts/install.mjs` 走
   `os.homedir()` / `process.platform`，没有绝对路径。
8. `desktop_script` 描述里「measured on a normal Mac, roughly a quarter of installed apps」改成
   「on the machine this was measured on」。
9. 没找到写死的用户名、pid、端口、`/Users/...` 路径（grep 过 helper、mcp、scripts、bin）。

## 六、改了哪些文件

- `helper/main.swift`：一～四节所有「已修 / 已改」项；新增 `AXBatch`、`NODE_BATCH_TIER1/2`、
  `RW_BATCH_ATTRS`、`elementAtScreenPointCached`、`destructiveIntent` 的 `"script"` 分支。
- `mcp/server.mjs`：stdin `error` 监听；trace 关掉时跳过上下文探测；`desktop_input` schema 加
  `activate`；`desktop_script` 描述措辞。
- `docs/DESIGN.md`：一节里 #3、#13、#16–#21 的陈述。`README.md`：产物大小。

## 七、跑过什么验证

- `./scripts/build.sh` 通过，仅剩 `fullPath(forApplication:)` 的废弃警告；`node --check mcp/server.mjs`。
- `test/smoke.mjs`（协议层，只读 + 一条 stale_ref 反例，隔离状态目录）7/7 绿。
- 对本机在跑的应用做只读命令：`health` / `apps` / `overview`（含 `other_spaces`）/ `query`
  （含 `fields:"frames"`、`diff`、`selector`）/ `read_window`（含 `path`）/ `menu` / `windows` /
  `lock_status` / `set_label` / `script {op:"capabilities"}` / 隐式 `quit`（正确拒绝），前后构建
  返回的 stats 与字节数一致（差异只在标题里的时间之类）。
- 没跑 `npm test` / `npm run test:bg`（另外四个 worktree 并行，套件会互相 pkill fixture），
  没有激活或打开任何应用。二-3、二-4、一-24 三条是按代码推理修的，没有运行期验证——合并后
  跑 e2e / takeover / resilience 时请留意。
