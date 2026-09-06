# 真机试用实录（2026-09-02）

一次完整的 agent 视角试用：ZCode 会话连着已安装的 runtime，跑了五个场景
（计算器端到端、Notes 建笔记并用 AppleScript 读回交叉验证、后台指针坐标点击、
托管 hold→status→release、trace 留痕），全程用户在前台干自己的事。
本文记下**当时观察到的现场**和它后来的落点：五条里每一条都做了，逐条写着改在哪、
断言在哪。规矩与 OPEN-FLAKES 相同——没有实测证据就不要写因果句，写成「怀疑」的就还是怀疑。

试用后发现新人已重装（`scripts/install.mjs --yes --no-agents`），新版
`desktop_overview` / `desktop_read_window` 已实测可用。试用期间连的是旧运行时，
第 1、3 条的场景发生在其上。

---

## 1. Notes 抢前台：已归因——「File > New Note」的动作语义，不是 open（2026-09-02 复测坐实）

**现场（原始 trace 核正后的时间线）**

- 17:15:05 `desktop_app {op:"open"}`（后台，`activates:false`）；17:15:09 起两次 query 报
  `no_windows`（iCloud 同步期 AX 窗口全瞒）。期间前台是 **ZCode**（不是早先以为的 Chrome）。
- 17:16:07 `desktop_query {scope:"menubar"}` 纯读 249 项，读后 9 秒前台仍是 ZCode。
- 17:16:16.888 `desktop_do` 对 "File > New Note" AXPress；**10 毫秒后**的下一条 trace 里
  frontmost 已是 Notes。

**受控复测（runtime 为 HEAD 行为；自拉 server；250ms 轮询 + 45ms burst，样本落盘 /tmp/aom-burst-*.log）**

- R1 冷启动观察：open 后 18s 纯观察，前台零翻转 →「应用启动期自激活」排除。
- R2 完整复刻（退净重开、等 55s 稳态）：menubar 纯读后 8s 零翻转；AXPress
  "File > New Note" 后 **0.23–0.32s** 前台 ZCode→Notes，且是全程唯一翻转。
- R3 机制隔离：对后台 Notes AXPress「Notes > Settings…」，设置窗口打开了而
  **Notes 全程没上前台**（1300+ 样本零翻转）；另一次误中的「系统设置」项把
  System Settings 激活了、菜单属主 Notes 没动 → 激活跟随**动作语义**（新建并展示
  窗口的动作自带激活），不是 AXPress 的通用副作用。
- R4：后台 Notes 上 menubar 纯读再次零翻转 →「读取菜单栏有激活副作用」排除。

**结论与边界**

- 坐实：这次抢前台由那次 AXPress 引起；很可能是「File > New Note」的动作语义
  自带激活。open 本身（三次冷启动共 146s 观察零翻转）与菜单读取均排除。
- 不可测残余：原始事件时 Notes 处 iCloud 同步期（AX 隐藏），复刻时窗口已就绪；
  两种状态下该动作的激活行为是否一致未分别验证。
- 标题要反过来写：**open 是清白的，危险的是对后台应用触发会建窗口的菜单动作**。
  修复方向因此跟着机制走——不是只守 open，而是任何动作之后「应用上了前台且不是
  agent 要的」都如实报告。

**修复实施（2026-09-02 同日，动作层，已重装 runtime、未 commit）**

- 挂点：`observePostActionFocus()`（helper/main.swift:4516），盖住四个 AXPress
  入口——desktop_do（含 batch 每步）、desktop_pointer 语义点击、desktop_input 的
  cmd 组合键菜单翻译、desktop_ax perform——同一扇门同源守卫。只对**菜单域目标**
  付 800ms 观察窗（按三次实测翻转 0.23/0.25–0.35/0.51–0.56s 定标）；窗口按钮、
  表格行等常规目标零附加延迟（八连按 batch 实测 945–965ms vs HEAD 942–1181ms）。
- 还回是**一次性**的，四道边界与托管层同源（agent 要的不看、用户刚动过键鼠不抢
  ——实测 hidkey 注入后确实不还、反复抢/还不上/抖动三种情形都停手并写明）。
  实测 V1：翻转 +0.25s、还回落地 +0.53s，之后 6–14s 零再抢。
- 实测教训两条：① Notes 的激活是**两段**的——动作激活一次、新窗口出现
  （+0.3~0.7s）再激活一次，「翻转即还回」会被第二段抢回；等激活序列稳定 500ms
  再一次还回才粘得住。② 角色要在**动作前**读（动作后 AX IPC 被阻塞数百毫秒），
  前台直读 NSWorkspace 且不经 main 派发（经派发 0.8s 实付 1.3s）。
- open 层加只读上报（600ms 观察窗，报 `tookForeground` 不还回）：首启动/恢复期
  抢回风险大于收益，且 open 路径实测本来就清白。
- 遗留风险：观察窗外的慢翻转静默错过（「安静=没抢」在尾部情形不成立）；工具栏
  按钮按挂点取舍不设防；动作把**第三方**应用顶上前台（实测 Recent Items > 系统
  设置 +0.26s）不触发；settle 期 RPC 最长挂 ~2.3s，期间最多一次可见闪动。

## 2. open 之后应用不建窗口，agent 搁浅（错误语义对了，但少一句提示）

**现场**

旧 runtime：open Notes 后它忙 iCloud 同步，不建窗口；`desktop_query` 报
`no_windows`，错误把三件事都说清了（不是空窗口、是树在撒谎、给出
screenshot+pointer / scope:"menubar" / desktop_ax 三条替代路）。最后是走
菜单栏「文件 > 新建备忘录」救回来的——AXPress 菜单项，窗口出现，继续任务。

**说明什么**

恢复路径完全存在且好使，但**走到那条路是 agent 自己想到的**。从
"应用没窗口"到"去菜单栏按 文件>新建"是可推导的一步，不该留给猜。

**已做**（`helper/main.swift` 的 `no_windows` 文本，2026-09-06 全量里逐字读到）：错误文本
现在直接点名——「an app that is already running and still makes none (document apps restoring
or syncing do this) usually has "File > New …" under `scope:"menubar"` — desktop_do on that item
makes the window」，另外两条替代路（`desktop_app {op:"open"}`、`until:{mode:"appear"}`）也在同
一句里。那条可推导的一步不再留给猜。

## 3. 菜单栏读取一次回了 274 项

**现场**

旧 runtime：`desktop_query {scope:"menubar"}` 对 Notes 返回全量菜单树
（含大量 disabled 的 Format/Font 子菜单项）。是本次试用单次最大的 payload。

**已做**（`helper/main.swift` 的菜单栏读取 + `mcp/server.mjs` 的 `desktop_query` schema，
两个参数都在工具描述里）：`menu`（只读标题包含这个字符串的那一个顶层菜单）与 `enabled_only`
（丢掉灰掉的项连同它们的子菜单）。而且**超过 80 项且两个收窄参数都没给时**会主动截断并把
收窄的办法写进结果里——和窗口树「下钻而不是调大预算」是同一条。

## 4. 带 op 的工具对无关参数静默忽略

**现场**

`desktop_session {label:"…"}`（漏了 `op:"label"`）被当成默认的 `status`
成功执行，label 没设置、无任何报错。agent 以为做了，实际没做。

**已做**：`mcp/server.mjs` 的 `rejectUnknownParams`（在 `routeOp` 里，每条 op 形工具的调用
都过它）——`OP_PARAMS` 逐个 op 列出「这个 op 真正会读的参数」，多出来的一律**拒绝**并点名
它属于哪个 op：

```
desktop_session op:"status" does not take "label" — "label" belongs to op:"label".
Refused rather than ignored: the call would otherwise succeed without doing what the
extra parameter asked for. Nothing was run.
```

`app` / `pid` 对每个 op 都放行（它们是工具级的目标参数，用不到也无害）。

**2026-09-06 补了两件事**：① 舞台那一组子参数（`stage`/`width`/`height`/`hiDPI`/`window`/
`back`/`show`）原来不在表里——`op:"stage"` 在 `routeOp` 里提前返回、本来就不走这条检查，
但表里缺了它们，**漏写 `op:"stage"` 的调用会被告知「`stage` 不是 desktop_session 的参数」，
而它是**；现在补上，拒绝信息说得出正确的 op。② 这条机制一直**没有断言看着**，现在有了。

**断言**（`test/smoke.mjs`）：① 现场那一发 `desktop_session {label:"…"}`（漏了 op）是
`isError`，文本里带 `does not take "label"` 和 `op:"label"`；② `desktop_session {stage:"status"}`
的拒绝信息说得出 `"stage" belongs to op:"stage"`；③ 同一个工具去掉那个参数照常工作；
④ 参数配上它自己的 op（`desktop_app {op:"stack", path:"…"}`）照常通过。

## 5. 运行时会悄悄落后于仓库（部署链路的洞）

**现场**

注册出去的 server 指向 `~/.agent-on-mac/runtime/`。仓库当天新加的两个
工具（overview / read_window），在已连接的客户端里**不存在**——agent
永远测不到最新的东西，而没有任何东西提醒重装。`install.mjs --check`
能发现不一致，但前提是有人想到去跑。

**两条都做了**：README 安装一节写着「跑的是 `~/.agent-on-mac/runtime/` 的那份副本，不是
仓库——**改完源码要重跑 install**，否则已连接的客户端一直用旧版而没有任何提示」；
`desktop_app {op:"status"}` 的 `runtime` 里 server 和 helper 各报一份构建时间戳
（`mcp/server.mjs` 的 `attachRuntimeAge`），两者不一致本身就是信息。

## 6. 试用中按设计工作的部分（同样要记，免得只留下偏见）

- **一次 batch 九步**：八次 AXPress + 一次 diff 读回，计算器算完 123+456=579；
  diff 连「all clear → clear」的按钮态变化都报了。
- **双通道互证**：UI 通道写笔记（71 字符），AppleScript 对象模型读回第一行
  正是写入的标题。动手的和验货的是两条独立路径。
- **后台指针实测可用**：`method:"event_record"`、`activated:false`，
  坐标点击落在后台 Calculator 上，前台没动。
- **托管状态机**：hold→status→release 干净利落；status 里 `me`/`otherAgents`
  （当时机器上另 4 个 agent 会话）/`openedByAgent`（"60 秒前打开了 Notes"）
  同屏给出。
- **trace 纪律**：44 步全留痕、打字内容自动打码成「71 字符」、每步记当时的
  前台应用——第 1 条的前台疑点正是它暴露的，留痕不是合规摆设。
- **新版两工具**：`desktop_overview` 给出显示器/浮层/通知/menuBarExtras/
  axRead 标注/"其他 Space 不在内"提示；`desktop_read_window` 给出带
  path/ref/frame 的惰性全量树。二者均已实测。
- **Notes 的树，新版读到了**（旧 runtime 当时 `AXWindows` 全瞒）。已归因（很可能）：
  read_window 的窗口根解析从来只走 AX 三属性 union（`allAXWindowsChecked`，
  helper/main.swift:8498；union 定义 905–949），新旧版没有差别；真正的窗口服务器
  兜底装在 query/overview 的「枚举+命中测试反查」（`unlistedWindowRoots`，
  helper/main.swift:1587–1633，docs/CROSS-PROCESS-SEAM.md §3.1），read_window
  不走它。差异最可能是 **Notes 的状态时相**——启动+iCloud 同步期 AX 三属性全不答，
  就绪后正常；当时的沉默期无法受控复现，故不标坐实。

## 7. 顺带发现：selector 以窗口为根时，第一步永远匹配不到窗口本身

`desktop_query` 的 selector 解析对 root 跳过匹配（helper/main.swift:1276–1281），
`AXWindow#0/Button[...]` 这类以窗口为根的写法第一步必然落空。寻窗口装饰件应写
单步：`Button[subrole=AXCloseButton]`。归因实验中实测踩到，建议写进 selector 的
文档或错误信息。
