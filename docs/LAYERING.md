# 分层：一件事该走哪一层

一个 agent 拿到一扇陌生的 macOS 窗口，要按什么顺序试哪条路、每条路要付什么、什么时候
该往下降一层。全文只用本仓库已有的实测：**2026-09-05 的 173 格矩阵**
（`docs/MATRIX.md` + `docs/MATRIX-notes.md`，原始数据 `test/results/matrix-2026-09-05.json`）、
**按栈只读实测**（`docs/STACKS.md`，2026-09-03）、**前台路线实验一～十四**
（`docs/NO-FOREGROUND-ROUTES.md`）、**厂商与开源对照**（`docs/PRIOR-ART-VENDORS.md`）。

引用约定：矩阵的格子写成 `栈/case`（例：`tauri/read_window`），JSON 里
`stacks.<栈>.cells.<case>` 一一对应；其余写文件名 + 章节。没有实测的写 **[未验]**，
不写因果句。

---

## 零、一句话结论

**层不是按功能分的，是按代价分的；而选层的自变量不是「应用」，是「界面运行时（栈）」。**
本机九种栈里，同一个动作在不同栈上要走的层能差三档：同一个 Electron 进程、同一时刻，
CDP 那条路主行 19/19 通过（点一下 69ms），AX 那条路主行只有 7/19（点一下 4244ms，
`status` 一动不动）——不是「AX 慢一点」，是**AX 那边压根没有这些控件**。

---

## 一、层的定义

五层，从便宜到贵。分界是**代价**（前台、光标、权限面、可见性要求），不是功能。

| 层 | 名字 | 能读什么 | 能写什么 | 前台代价（实测） | 可靠性（实测） | 适用栈 |
|---|---|---|---|---|---|---|
| **L0** | 应用对象通道<br>CDP / Apple Events / REST / URL scheme / Shortcuts | 应用自己的对象模型：DOM 与可交互元素表（CDP）、message/cell/item（sdef）、IDE 的 `/api/about`（REST） | 点、打字、按键、求值、截图（CDP）；对象级写（sdef） | **CDP：0**。`electron-cdp` 19 条主行全部 `前台0 · 光标0`；实验二 58 样本零翻转。<br>**Apple Events：首次触碰一个应用会弹抢前台的 TCC 面板**（实验六：8.86s 处前台变 `UserNotificationCenter`，阻塞到请求进程被杀）。<br>**REST：0**（127.0.0.1 上的 HTTP）。<br>**URL scheme：未测**，按「等于一次 LaunchServices 激活请求」处理 | CDP 主行 **19/19**（`electron-cdp`；其中 `menubar` 借 L1、`shortcut` 被 CDP 拒后借 L1、`popup`/`slider`/`drag` 靠 `eval` 而不是真通道） | Electron / CEF（**只对本会话拉起的进程**）；有 sdef 的应用（本机 78 里 15）；JetBrains（本机 4，WebStorm 实测 63342 在线） |
| **L1** | AX 语义树<br>`read_window` / `query` / `do` / `ax` | 角色、名字、frame、能做什么、状态、ref/path | `AXPress`、选中、聚焦、`AXValue` 写 | **读：0**（173 格里读树/query/selector 从未由 agent 引发翻转）。**动作：0**，但**应用可能因动作自抢**——守卫 2–3ms 还回（`matrix-guard` `A_hold_single`：采样器量到 2ms、2ms 两段） | 按栈差三档，见 §二：`appkit` 19/19、`swiftui` 16/19、`tauri` 12/19、`electron-ax` 7/19、`browser` 3/19 | 所有申报了 AX 的应用；覆盖度是**运行时**的属性不是应用的属性 |
| **L2** | 事件记录坐标投递<br>`desktop_pointer` / `desktop_input` | —（不读，只投） | 点、右键、拖拽、滚轮、按键；按窗口号 + 窗口内坐标直投目标进程队列 | **0 前台、0 光标**：173 格里光标一次都没动过（1ms 采样，0.5pt 就记一行）。窗口**不需要可见** | `appkit/drag` ✅540ms、`appkit/context_menu` ✅1229ms、`swiftui/context_menu` ✅1611ms、`tauri/context_menu` ✅238ms；失败：`swiftui/drag` ❌4628ms、`tauri/drag` ❌4319ms、`electron-ax/context_menu` ❌4237ms | 任何有窗口的应用。`desktop_app {op:"status"}` 的 `backgroundPointer` 是**实测**出来的（本轮 `available`） |
| **L3** | HID 回落 | — | 同 L2，但走全局队列 | **必抢**：窗口要可见、借焦点、可能被用户的鼠标打断（`method:"hid_activated"`） | **本轮矩阵一格都没回落到这里**——所有指针格记的都是 `event_record`。所以 L3 的代价是设计声明，不是本轮实测 | 跨窗口拖拽、事件记录不可用的机器 |
| **L4** | 前台化 | — | `desktop_app {op:"activate"}`、文档级快捷键的 `activate:true` | **必抢，且是唯一会把用户从全屏 Space 甩出去的一步**：不还回时 +280ms 触发 Space 切换（实验四） | — | 任何应用 |

**横切一层：截图。** `screencapture` 109–181ms、前台 0（`appkit/screenshot` 134ms、
`catalyst/screenshot` 181ms、`qt/screenshot` 136ms）；CDP 侧 64ms 且窗口被盖住也出帧。
它和 L1/L2 的分界是**窗口必须在屏**：`jvm/screenshot` ❌23ms，helper 明说
`no on-screen window for pid 628 — it may be on another Space, minimized…`。
AX 读和事件记录投递都不要求在屏，截图要求。

**两条把 L4 变成可选的机制**（都在 `docs/NO-FOREGROUND-ROUTES.md`）：

- **舞台**（`CGVirtualDisplay`）：把窗口挪到用户看不见的显示器上。**它不解决「谁在前台」**
  （实验十四：窗口搬上舞台后 fixture 照样抢走前台 7.52s），它解决的是「窗口盖脸」和
  「用户停在全屏 Space 时别的应用的窗口 AX 一律隐藏」（实验七：搬上舞台后 `AXWindows` 0→1）。
- **`LSPermittedFrontASNs` 闸门**：立闸 0.92–1.10ms、撤闸 0.55–0.67ms；带闸时挑衅 fixture
  20 秒里 66 次 activate + 66 次 SetFrontProcess，**前台 0 翻转、键盘焦点 0、光标 0px**
  （实验十三）。代价是会话级——立着的时候用户点过去和 agent 自己要的前台也一并被拒
  （实验十二），所以是按秒开合的闸，不是常开开关。

### 与 README「十五个原语分四层」的对齐

README 那张表按**原语**分层，本文按**代价**分层，两者能对上，但有三处该改：

| README 的说法 | 矩阵实测 | 判 |
|---|---|---|
| 「应用对象通道 / 观察 / AX 动作 / 逃生舱 / 应用自身接口 / 物理通道 / 生命周期 / 治理 / 例外」共九行，标题写「分四层」 | — | **数字对不上正文**：表里九行、层名九个。要么把标题改成「按代价分档」，要么把九行归并到本文的 L0–L4 |
| 「AX 动作：代价 无——不抢焦点、不动鼠标」 | 成立（125 格 0 翻转），但**动作会引发应用自抢**：`matrix-guard` 里守卫 2–3ms 还回；`swiftui/hold+provoke:type_single` 一格内 30 次翻转 | 该在这一行补一句「应用可能因动作自抢，守卫毫秒级还回」——README 别处写了，表里没有 |
| 生命周期 `app` 一行的备注「activate 会抢前台，其余不会」 | 前台化是**本轮唯一必抢的一档**，也是唯一切走用户全屏 Space 的一档 | 建议把「前台化」提成独立一层（本文 L4），而不是藏在一行的备注里 |
| 「Electron 应用有一档更便宜的……用户开着的实例如实报 `cdp_unavailable`，**走 AX 那几档**」 | 「走 AX 那几档」读起来像还能用。实测 `electron-ax`：读得到 12 节点的壳、`query` 10 个 AXButton、`selector` 一次命中，**但主行 14/19 失败**，点、打字、复选、单选、切页、拖拽、右键、模态全部 `status` 一动不动 | 该改成「读得到壳，动作实测无效」，并指向截图 + 坐标 |
| 「浏览器窗口自动给出移交提示而不是硬啃」 | 成立，且有数：`browser` 3/19，AX 树 17 节点无网页内容；`AXManualAccessibility` 写入返回 **-25205**、`AXEnhancedUserInterface` 返回 **-25208**，写完再读还是那些 AXGroup | 可以补上这两个错误码——它把「还没点亮」和「点不亮」区分开了 |

### 该改的代码 / 文档（第一节）

> **已落（2026-09-05）**：README 的表按 §五 换成了五档 + 横切，三处一句话补丁也进去了；
> DESIGN 的工具面表补了「应用自抢 → 守卫毫秒级还回」、把前台化提成单独一行、
> 给 `pointer` 的 L3 标了「代价是声明不是实测（173 格里一格都没回落到 HID）」，
> `web` 一行补了矩阵的零翻转数与两条边界；`NO-FOREGROUND-ROUTES` 的四档表补了
> L4 与横切的截图（含「窗口必须在屏」这条分界）。

| 文件 | 位置 | 改什么 |
|---|---|---|
| `README.md` | 「十五个原语，分四层」表 | 标题的「四层」与表里九行不一致；`AX 动作` 行补「应用自抢 → 守卫毫秒级还回」；把「前台化」提成独立一层；Electron 已在跑实例那句改成「读得到壳、动作实测无效」；浏览器那句补 -25205 / -25208。**具体建议见本文 §五** |
| `docs/DESIGN.md` | §「工具面（15 个原语，按代价分层）」表 | 同上三条；另 `pointer` 行的「不成立才 HID」应注明**本轮矩阵一格都没回落到 HID**，L3 的代价是声明不是实测 |
| `docs/NO-FOREGROUND-ROUTES.md` | §「路线判断」的四档表 | 四档表缺「截图」这条横切层，也缺「窗口必须在屏」这条与 L1/L2 的分界（`jvm/screenshot` 是唯一样本） |

---

## 二、栈 × 交互 → 首选层

**读法**：每格 `层 · 通道 · 耗时 · 通过与否`。`L1→L2` 表示首选层实测失败、备选层是 L2。
「未测」后面写缺什么样本。所有数字来自 `test/results/matrix-2026-09-05.json`，
格子 id 就是行名后面括号里的那个。

### 表 A：有可写实测的六栈

| 交互（case id） | `appkit` | `swiftui` | `tauri` | `electron` 自起（CDP） | `electron` 已在跑（AX） | 浏览器外壳（`browser`） |
|---|---|---|---|---|---|---|
| 读树（`read_window`） | **L1** ax 85ms ✅（158 节点） | **L1** ax 228ms ✅（220 节点） | **L1** ax 66ms ✅（**164 节点**，前提见下） | **L0** cdp 37ms ✅（51 元素） | **L1** ax 29ms ✅ 但只有 **12 节点的壳** | **L1** ax 35ms ✅ 但只有 **17 节点**，无网页内容 |
| query 过滤（`query`） | **L1** 80ms ✅ | **L1** 185ms ✅ | **L1** 65ms ✅ | **L0** 13ms ✅ | **L1** 47ms ✅（10 个 AXButton，都是壳上的） | **L1** 139ms ✅（3 个 AXButton） |
| selector 寻址（`selector`） | **L1** 29ms ✅ | **L1** 106ms ✅ | **L1** 25ms ✅ | **L0** 75ms ✅ | **L1** 41ms ✅ | **L1** 22ms ❌ `selector_no_match` |
| 点按钮（`click_button`） | **L1** 356ms ✅ | **L1** 694ms ✅ | **L1** 166ms ✅ | **L0** 69ms ✅ | L1 4244ms ❌ → **截图+L2** | L1 150ms ❌ → **交给 agent-in-chrome** |
| 单行打字（`type_single`） | **L1** 313ms ✅ | **L1** 571ms ✅ | **L1** 282ms ✅ | **L0** 48ms ✅ | L1 4280ms ❌ → 同上 | L1 110ms ❌ → 同上 |
| 多行打字（`type_multi`） | **L1** 185ms ✅ | **L1** 928ms ✅ | **L1** 606ms ✅ | **L0** 43ms ✅ | L1 4139ms ❌ | L1 139ms ❌ |
| 复选（`checkbox`） | **L1** 233ms ✅ | **L1** 367ms ✅ | L1 4085ms ❌ → **L2 坐标** | **L0** 40ms ✅ | L1 4113ms ❌ | L1 91ms ❌ |
| 单选（`radio`） | **L1** 234ms ✅ | **L1** 364ms ✅ | L1 4190ms ❌ → **L2 坐标** | **L0** 37ms ✅ | L1 4121ms ❌ | L1 90ms ❌ |
| 下拉选项（`popup`） | **L1** 1096ms ✅ | **L1** 1535ms ✅ | L1 2827ms ❌（菜单开了，树里没有目标项） | **L0** cdp/eval 36ms ✅（原生 select 弹层不在 DOM 里，**只能设值**，不是真通道） | L1 2781ms ❌（同上） | L1 93ms ❌ |
| 滑块设值（`slider`） | **L1** 182ms ✅ | L1 178ms ❌ `AXError -25200`（**不可写**）→ **L2 拖拽** | L1 114ms ❌ `ax_set_ignored`（收下写入不保留）→ **L2** | **L0** cdp/eval 36ms ✅（同为设值） | L1 110ms ❌ `ax_set_ignored` | L1 109ms ❌ |
| 滚动到第 50 行并点它（`list_row50`） | **L1 select** 2760ms ✅——**坐标点击送达但没选中**，AX select 立刻成 | L2 pointer/scroll 5295ms ❌（滚 13 轮没进视口） | L2 pointer/scroll 3228ms ❌（同上） | **L0** cdp 258ms ✅ | L1 5865ms ❌（滚 0 轮，树里没有可滚的东西） | L1 136ms ❌ |
| 切标签页（`tabs`） | **L1** 124ms ✅ | **L1** 465ms ✅ | **L1** 104ms ✅ | **L0** 40ms ✅ | L1 4101ms ❌ | L1 94ms ❌ |
| 拖拽（`drag`） | **L2** event_record 540ms ✅ | L2 4628ms ❌（`DragGesture` 收不到合成拖拽） | L2 4319ms ❌ | **L0** cdp/eval 35ms ✅（**`desktop_web` 没有 drag 动词**，用 eval 派发的，通道未真测） | L2 4248ms ❌ | L1 291ms ❌（两端至少一端没有 frame） |
| 右键菜单（`context_menu`） | **L2** 1229ms ✅ | **L2** 1611ms ✅ | **L2** 238ms ✅ | **L0** 74ms ✅ | L2 4237ms ❌（事件送达了，应用没反应） | L1 142ms ❌ |
| 模态（`modal`） | **L1** 711ms ✅ | **L1** 975ms ✅ | **L1** 160ms ✅ | **L0** 262ms ✅ | L1 5271ms ❌（模态开了，树里没有确认按钮） | L1 94ms ❌ |
| 菜单栏项（`menubar`） | **L1/menubar** 890ms ✅ | **L1/menubar** 1032ms ✅ | 12ms ❌（菜单里 0 项） | **L1/menubar** 861ms ✅——**CDP 够不到，必须借 L1** | **L1/menubar** 874ms ✅ | 16ms ❌ |
| 快捷键 cmd+s（`shortcut`） | **L1** menu_item 909ms ✅ | **L1** menu_item 1046ms ✅ | **L2** key 126ms ✅ | **L0 拒发 → L1/L2** 886ms ✅（Cmd 组合按设计不经 CDP） | **L1** menu_item 876ms ✅ | menu_item 5872ms ❌，且被翻成 `File > Save Page As…` |
| 等待元素出现（`wait_delayed`） | **L1** until 646ms ✅ `wokeOn=notification` | **L1** until 1061ms ✅ notification | **L1** until 592ms ✅ notification | **L0** cdp/poll 530ms ✅（**CDP 侧没有通知驱动的 until，只能轮询**） | **L1** until 96ms ✅ | 14117ms ❌ ——最贵的一格 |
| 截图（`screenshot`） | **横切** 134ms ✅ | **横切** 109ms ✅ | **横切** 135ms ✅ | **L0** cdp 64ms ✅ | **横切** 154ms ✅ | **横切** 160ms ✅ |
| **主行通过** | **19/19** | **16/19** | **12/19** | **19/19** | **7/19** | **3/19** |

**`tauri` 的前提**：矩阵这一轮读到 164 个节点，与 `docs/STACKS.md` 记的
「Clash Verge 3 个节点、网页内容不发布」不一致。差别在**窗口有没有被激活过至少一次**：
同一个 fixture 以 `.accessory` 起、从未上过前台时 `read_window` 报 `no_windows`
（应用元素下面只有一个 AXMenuBar）；改成 Regular（启动自激活一次）之后整棵树就出来了
（`docs/MATRIX-notes.md` §二）。所以 Tauri 的正确路由是
**「先确认它被激活过（或用舞台/闸门把这一次激活的代价压掉），再走 L1」**，
而不是「壳，只能坐标」。

**挑衅轮的两条**（应用每 300ms 自己 `NSApp.activate`、每 3 秒弹一扇新窗口）：

- **L0/CDP 完全不受前台争夺影响**：`electron-cdp/provoke:*` 点、打字、下拉、读全部
  ≤60ms 成功。但**新窗口会把 CDP 的 target 抢走且不说**：`hold+provoke:*` 五格全灭，
  `no_match: nothing visible matches #mx-button`、`read` 返回 **0 个元素**。
- **L1/AX 侧的同一个问题表现成「树里没有那个元素」**：新弹的窗口成了焦点窗口，默认镜头下
  主窗口的树整个消失。矩阵的解法是退一步读 `scope:"app"`，代价是多一次读；对一棵读不出
  内容的树这么兜底，每次 3 秒以上（`browser/wait_delayed` 14117ms 里有两次）。

### 表 B：只读实测的四栈 + 一栈无样本

| 交互 | `qt`（FDM） | `jvm`（WebStorm） | `catalyst`（Weather / Stocks / Clock / Podcasts） | `flutter`（企业微信） | `cef`（企业微信内嵌面板） |
|---|---|---|---|---|---|
| 读树 | **L1** 82ms ✅ 24 节点——**只有控件**，自绘/列表区不在树里 | **L1** 470–526ms ✅ 291 节点（2026-09-06 复测；`docs/STACKS.md` 里 2026-09-03 那次 30s 超时、撞 2000 上限） | **L1** 131–536ms ✅ 13–89 节点 | **L1** 101–120ms ✅ 181 节点 / 41 可操作 | **L1** 330ms ✅ 21 节点 / 12 可操作 |
| query | **L1** 37ms ✅ 6 个 AXButton | **L1** 142–172ms ✅ 51–101 个节点 | **L1** 26–152ms ✅ 8–81 个节点 | **L1** 60–93ms ✅ 63 节点（按角色过滤 63ms / 32 节点） | 同左（面板一起在树里） |
| 截图 | **横切** 136ms ✅ | ❌ 23ms——窗口不在屏，helper 说明了 | **横切** 181ms ✅ | **横切** 122ms ✅ | 同左 |
| 点 | 未测 | 未测 | 未测 | **AX 动作只做到「选中」**（`ax_select` 13ms，会话不换）；**L2 背景指针坐标才真的换会话**（114ms，`activated:false`） | 未测 |
| 打字 | 未测 | 未测 | 未测 | **L2 按 pid 事件记录 ✅**（8 字符 154ms，读回一致）；**L1 写 `AXValue` 也 ✅**（14ms） | 未测 |
| 快捷键 / 清空 | 未测 | 未测 | 未测 | **L2 ✅** `cmd+a` + `delete` 70ms，字段读回空串；Escape 42ms（**副作用：会把原生全屏窗口踢出全屏**） | 未测 |
| 拖拽 | 未测 | 未测 | 未测 | **L2 ✅** 背景指针拖分隔条 145ms，`activated:false` | 未测 |
| 菜单栏 | 未测 | 未测 | 未测 | **L1 ✅** `desktop_query scope:"menubar"` 110 条路径 61ms | 未测 |
| 搬上舞台 / 搬回 | 未测 | 未测 | 未测 | **✅** AX 路 259/254ms，两扇窗 frame 逐位还原 | 未测 |
| 点 / 选项 / 滑块 / 滚动 / 右键 / 模态 / 等待 | **未测**：本机没有 Qt SDK，只读样本不能写 | **未测**：没有本地 JDK 工程，样本是用户正在用的 WebStorm | **未测**：`xcrun --sdk iphoneos` 报 `SDK "iphoneos" cannot be located`（无 Xcode），建不出 Catalyst target | 未测（会话正文那一块不在 AX 树里，这几样没有可寻址的目标） | 未测 |
| **缺什么样本** | 一个能自己建的 Qt fixture（需 Qt SDK） | 一个本地 JDK/Swing 工程 | **Xcode**（Catalyst target） | **本机只有一个 Flutter 应用**——178 个 bundle 全扫过（`desktop_app {op:"stack", path}`），主二进制链 `FlutterMacOS.framework` 的只有企业微信 | **本机没有以 CEF 为主栈的应用**（同一次普查：VideoFusion 是 `qt+cef/webkit`，企业微信是 `flutter+qt/cef/webkit`） |

**`flutter` 那一行整个换过了**（2026-09-06，样本是用户自己开着的企业微信，全程走产品路径、
不 activate、不 quit、窗口用完搬回原位，100ms 采样器全程零翻转）。三条结论：

- **「Flutter 慢」不成立**：同一台机器同一个应用，2026-09-03 是 787 节点 8–14 秒，
  2026-09-06 是 181 节点 101–120 毫秒。差的是**那一刻窗口里有多少东西**，不是栈。
  每节点代价 0.6ms，是五种栈里最低的一档。
- **Flutter 的短板是覆盖，不是速度**：左侧栏、会话列表每一行、搜索框、按钮都在树里；
  **会话正文基本不发布**（开一个会话前后 171 → 181 个节点）。要正文就截图 + 坐标。
- **AX 动作 ≠ 点击**：会话行的 AX 动作是 `AXSelected`，`desktop_do` 返回 ok 而界面不动；
  换会话要 L2 的背景指针坐标。判据必须看树，不能看返回值。

完整那张表在 `docs/STACKS.md` §「Flutter 完整交互矩阵」，复现脚本
`docs/experiments/stacks/20260906-flutter-wecom.mjs`。

### 与 `helper/stack.swift` 现有推荐路线的差异

`stackDetail()` 里的 `axNote` 和 `routes` 是 agent 唯一能问到的路由建议。逐条对账：

| # | `stack.swift` 现在说 | 矩阵/其它实测 | 该改成 |
|---|---|---|---|
| 1 | `case "tauri"`：「window, one AXGroup and the title — 3 nodes; the WKWebView publishes nothing…**desktop_pointer coordinates and screenshots**」 | `tauri/read_window` 164 节点 66ms、`selector` 25ms 一次命中、`click_button` 166ms、`type_single` 282ms、`tabs` 104ms、`context_menu` 238ms、`modal` 160ms、`shortcut` 126ms 全部 ✅ | 「**看窗口有没有被激活过**：从未上过前台的 accessory 窗口 `read_window` 报 `no_windows`；激活过一次之后实测 164 节点、读/点/打字/切页/右键/模态/快捷键都成。**不成的是** checkbox / radio / popup / slider / drag / menubar——这几样降到 L2 坐标」。`routes` 里 tier 1 要带这个前提条件 |
| 2 | `case "catalyst"`：「`read_window` **crashed this helper (SIGTRAP) on all three tries — known, unfixed**. Use desktop_query until it is」 | 崩溃已修（`docs/STACKS.md` catalyst 行：根因 `AXPosition` 答 `(+inf,-inf)`，修法 `axCoordUsable`，复测 90 节点、退出码 0）；`catalyst/read_window` ✅437ms 89 节点 | 删掉 `unfixed`，改成「已修（2026-09-03）；实测 89 节点 437ms、`query` 31 个按钮 130ms、截图 181ms」。**这是文档与代码目前唯一一处直接矛盾** |
| 3 | 没有 `browser` 这一类：Chrome 的主二进制只链 `libSystem`（本机 `otool -L` 实测），既不是 Electron 也不是 CEF，`detectStack` 落到 `default`，于是 `axNote` 报的是 **AppKit 的数字**「47 nodes / 40 with actions… 76ms-1.1s」 | `browser` 3/19：17 节点的壳、`selector` 不命中、`click`/`type`/`checkbox` 全部「树里没有」、`AXManualAccessibility` 写返回 **-25205**、`AXEnhancedUserInterface` 写返回 **-25208** | 加一类判定，`axNote` 写实测的 3/19 与两个错误码，`routes` 首选写「**交给 agent-in-chrome**」。**这条冲突已经判了（2026-09-05）**：`stack.swift` 的文件头承诺「这里没有应用名表」，而 `helper/main.swift` 的 `BROWSER_BUNDLES` 就是一张名字表。**采纳名字表，把文件头那句话改准**——理由写在 `stack.swift` 头上：浏览器在结构上和一个普通原生应用分不开（Chrome 的主二进制本机 `otool -L` 实测只链 libSystem，既不是 Electron 也不是 CEF），所以结构判据（「Frameworks 里有 `* Framework.framework`」）会把一堆普通应用也判成浏览器，**错得不可见**；名字表**错得可见**（没在表里的浏览器降级成 native，和以前一样）。结构判据那条路因此不做 |
| 4 | `case "electron"` 的 `routes`：不论 `launchedByAgent` 真假，tier 1 的 `ax` 路线一律照发，只在 `axNote` 里说「a shell only」 | `electron-ax` 主行 **7/19**；失败的十二条里有九条是「动作发出去了，`status` 一动不动」（点、打字×2、复选、单选、切页、拖拽、右键、模态） | `launchedByAgent == false` 时，tier 1 要写明「**读得到壳（12 节点），AX 动作实测无效**」，并把「重新用 `desktop_app open` 拉起以拿到 CDP」提成一条显式路线，而不是只在 `cdp` 通道的 `when` 里提一句 |
| 5 | `case "jvm"`：「read_window hit the 30s timeout at 1437 nodes and the 2000-node cap at 24s… **Scope with `path`**」 | `jvm/read_window` ✅**480ms / 285 节点 / complete=true**（同一个 WebStorm，不同窗口状态） | 改成「视窗口而定：实测一次 285 节点 480ms 读完，一次 30s 超时。**先读一次，超了再分段**」——现在的措辞会让 agent 对一个 480ms 能读完的窗口先付分段的成本 |
| 6 | `cdp` 通道的 `foreground`：「measured: 58 samples, zero flips while driving over CDP」 | 矩阵给了更强的数：`electron-cdp` 19 条主行全部 `前台0 · 光标0` | 换成矩阵的数；并补两条已知边界：**应用自己弹新窗口会把 target 抢走且失败信息里不提**（`hold+provoke:*` 五格全灭）、**Cmd/Ctrl 组合键不发**（会挂死 DevTools 端点） |
| 7 | `routes` 只有 tier 0–3（对象通道 / ax / event_record / hid） | 本文 L4（前台化）、横切的截图层、以及舞台与 `LSPermittedFrontASNs` 闸门都不在里面 | 至少把「截图（要求窗口在屏）」和「前台化（唯一切走全屏 Space 的一步）」补进 `routes`；舞台/闸门属于会话级机制，可以只在 `note` 里指一句 |

### 该改的代码 / 文档（第二节）

> **已落（2026-09-05）**：`helper/stack.swift` 七条全改了（tauri 的激活前提与 164 节点、
> catalyst 的 SIGTRAP 改成已修、新增 `browser` 类并把文件头那句「没有应用名表」改准、
> electron 已在跑时 tier 1 写明「读得到壳、动作实测无效」并把「重新 open 拿 CDP」提成
> 显式路线、jvm 改成「先读一次超了再分段」、cdp 通道换上矩阵的数并补两条边界、
> routes 补 L4 与截图层）；`docs/STACKS.md` 与 `docs/NO-FOREGROUND-ROUTES.md` 的
> tauri 行同步。

| 文件 | 位置 | 改什么 |
|---|---|---|
| `helper/stack.swift` | `stackDetail()` 的 `axNote` switch，`case "tauri"` / `case "catalyst"` / `case "jvm"` / `default` | 上表 1、2、3、5 |
| `helper/stack.swift` | `stackDetail()` 的 `routes` 数组、`detectStack()` 的分类分支 | 上表 3（新增 browser 类）、4（electron 已在跑时的 tier 1 措辞）、7（补 L4 与截图层） |
| `helper/stack.swift` | 文件头注释「这里没有应用名表」 | 已改准：那句话现在写着「一个例外……`browser` 这一类用的是 `BROWSER_BUNDLES`」，并附上为什么名字表在这里比结构判据好 |
| `docs/STACKS.md` | 实测表 `tauri` 行、`### 读表的几点` 第四条 | 「Tauri 和 Electron 一样是壳」这条要加上「窗口激活过一次之后不成立」的前提与 164 节点的数 |
| `docs/NO-FOREGROUND-ROUTES.md` | §「按栈实测」表 `tauri` 行的「该走哪档：2（坐标）」 | 同上 |

---

## 三、第一性原理：这个直觉哪一半是对的

原话：「所有在电脑上能操作的事情，必然能从底层接口找到对应的处理方式，而且不是每个应用
都要定制，一定有一套机制可以阅读、实现，像 CDP 对每个 HTML 页面先读元素再操作那样。」

### 成立的部分

| 成立 | 依据 |
|---|---|
| **确实存在一条不用逐应用定制的通用机制，它就是 AX。** AXUIElement 是**协议**：系统规定树的形状和属性名，任何进程只要有 TCC Accessibility 就能对**任何**应用问同一套问题，不需要 entitlement、不需要关 SIP | `docs/PRIOR-ART-VENDORS.md` §一判决表：AXUIElement 是「唯一官方支持的通用跨进程 UI 读写通道」，10.2 起至今无变化 |
| **投递也有通用的一条**：事件记录按窗口号 + 窗口内坐标直投目标进程队列，对任何有窗口的应用成立，不抢前台、不动光标 | 矩阵 173 格 **0 次光标移动**；`backgroundPointer` 是实测出来的能力位而不是假定 |
| **对象通道确实比 AX 丰富，且 CDP 就是其中一员** | `electron-cdp` 19/19 vs 同一进程 `electron-ax` 7/19 |
| **「不逐应用定制」在「按栈定制」这个粒度上是真的做到了** | `helper/stack.swift` 的判据全部是 bundle 结构、Info.plist、主二进制链接表；**没有任何应用名**（除了 `main.swift` 的 `BROWSER_BUNDLES`，见 §二第 3 条）。本机九种栈，一套判据发行到别人机器上答案不变 |

### 不成立的部分

| 不成立 | 依据 |
|---|---|
| **「CDP 是操作系统层的通用机制」——错。** CDP 通用不是因为它更底层，而是因为**所有网页跑在同一个实现里**：Blink 一家把 DOM / a11y 树 / 命中测试建成一等公民的运行时对象，然后**自愿开了一个调试端口**导出来。它是「一个运行时的自愿导出」，不是「一条操作系统的通用总线」 | `docs/PRIOR-ART-VENDORS.md` §6.1 |
| **macOS 上没有「一个运行时」。** 本机 76 个应用分属至少九种界面运行时，所以对应 CDP 的东西不是一个，是一族 | `docs/STACKS.md` 判据表 |
| **没有一条总线广播所有应用的语义。** 「这个矩形是按钮」这个判断只在应用自己的代码里、在它做命中测试或画那一帧的那一微秒里短暂存在过。拿回它只有两条路：求它主动申报（AX，协议通用、遵守自愿），或逆向出它藏在哪个偏移（什么都能读，但逐应用逐版本） | `docs/PRIOR-ART-VENDORS.md` §6.3 |
| **「更底层 = 更通用」——反了。** 深度和通用性反相关：SkyLight/CGS 私有事件路由只是更干净的输入投递与窗口搬运，**语义信息量为零**；Core Animation / WindowServer 图层只有几何与像素；`task_for_pid` + `mach_vm_read` 最丰富，但要逐应用逐版本逆向指针偏移 | 同上 |
| **注入这条路对现代签名应用关死了。** `DYLD_INSERT_LIBRARIES`：本机 75 个应用里 **68 个开了 hardened runtime、6 个开了 library-validation** | `docs/PRIOR-ART-VENDORS.md` §6.3 [实测] |
| **AX 的通用性是「协议通用」，不是「覆盖通用」。** 同一套 API 问下去，AppKit 全答、Qt 只答控件、Flutter 答得全但一次 8–14 秒、Electron 只答一个壳、Chrome 的网页内容干脆不答，而且**点不亮**（-25205 / -25208） | `docs/STACKS.md` 覆盖表 + 矩阵表 A 最后一行 |
| **Electron / Tauri 的壳只给壳。** 它们把界面画在一块网页上，AX 那边只剩窗口框；Electron 还有 CDP 可接（且只对本会话拉起的进程），**Tauri 连这个都没有**——WKWebView 不对外开调试端口 | `docs/STACKS.md`；`tauri` 那 164 个节点是 Tauri 自己的 a11y 桥给的，不是 WebKit 的调试端口 |
| **Apple 那边不会补上这个洞。** App Intents / Assistant Schemas / View Annotations 全是「目标应用主动申报给系统」的合作式模型，消费方永远是 Siri / Spotlight / Shortcuts，第三方枚举并调用别人的 intent **无任何公开 API** | `docs/PRIOR-ART-VENDORS.md` §一判决表 + Omni Group 在 WWDC26 后的公开表态 |

**一句话**：语义的地板是 AX（申报了才有），通用性的地板是像素（永远有），**中间没有第三个东西**。

### 通用决策流程：agent 面对一扇陌生窗口

每一步写清**判定信号**、**代价**、**什么时候往下降**。

| 步 | 做什么 | 判定信号 | 代价（实测） | 下降条件 |
|---|---|---|---|---|
| **① 识栈** | `desktop_app {op:"stack", app}` | Electron Framework / 链接 FlutterMacOS / `Contents/jbr` / 链接 CEF / 链接 Qt* / 从 `/System/iOSSupport` 链接 UIKit / 链接 WebKit 且二进制含 `tauri-runtime-wry` / 其余 native | 只读磁盘（bundle + 主二进制头 4MB），按 bundle 路径缓存；**不读 AX、不弹授权面板**——一次总览若走 AX 会连问二十几遍同意 | 不下降，这一步永远先做 |
| **② 探 L0 对象通道** | 看 `channels` | `cdp` 且 `usableNow:true`（= 本会话 `desktop_app open` 拉起的）／`sdef` 且 `automation: granted`／`jetbrains_rest: online`／`app_intents` 且有现成快捷指令 | CDP 0；REST 0；**Apple Events 未授权 = 没有这扇门**（第一次发会弹抢前台面板，实验六）；URL scheme 按「会激活」处理 | `cdp_unavailable`（用户自己开着的实例 / 非 Chromium / 端口 8 秒没起）、`not_scriptable`、`automation_consent_needed`、REST 不答 → 降 L1 |
| **③ L1 读 AX** | `read_window` / `query` | **节点数与可操作占比**就是判据本身：`appkit` 158 / `swiftui` 220 / `tauri` 164 / `catalyst` 89 / `jvm` 285 / `qt` 24 / **`electron-ax` 12** / **`browser` 17** | 85ms–1.1s（`flutter` 8–14s，`jvm` 有一次 30s 超时）；前台 0 | 读到「只有 AXGroup 的壳」→ 认出这是 Electron/浏览器一类，回 ② 或转交 agent-in-chrome。`tauri` 报 `no_windows` → 先让窗口被激活过一次 |
| **④ L1 动作** | `do` / `input` | 元素带非空 `actions`，或 `AXSelected` 可写，或 `AXValue` 可写 | 166–1535ms；前台 0，应用自抢由守卫 2–3ms 还回 | 三种失败要分开看：`ax_set_failed -25200`（属性**不可写**，`swiftui/slider`）、`ax_set_ignored`（收下写入不保留，`tauri/slider`、`electron-ax/slider`）、**动作发了 `status` 一动不动**（`electron-ax` 九条）。前两种降 L2；第三种说明整棵树是影子，回 ② 换通道 |
| **⑤ L2 事件记录** | `desktop_pointer` / `desktop_input` | 元素有 frame，且 `frame ∩ 窗口 ∩ 屏幕` 非空 | 238–1611ms；前台 0、光标 0、窗口不需可见 | 已知不吃这一层的：**NSTableView 的行**（`appkit/list_row50` 通道记「坐标点击不生效」——同一发点击让文本框结束了编辑，说明事件真的送到了，是表格不接受 first mouse；同一行 `do {select:true}` 立刻成功）、**SwiftUI 的 `DragGesture`**（`swiftui/drag` ❌）。碰到这两类回 L1 用 `select` |
| **⑥ 截图 + 坐标** | `desktop_screenshot` | 窗口在屏 | 109–181ms | 窗口最小化 / 在别的 Space → `jvm/screenshot` 那条错误信息；此时只剩 L4 或舞台 |
| **⑦ L3 / L4** | HID 回落；`activate` | 前面全部不成立 | **必抢前台**，且 L4 是唯一会把用户从全屏 Space 甩出去的一步（+280ms，实验四） | 降到这里之前先考虑：**舞台**（把窗口搬到虚拟显示器，用户全屏时 AX 重新可见）、**`LSPermittedFrontASNs` 闸门**（按秒开合，20 秒 66 次自抢 0 翻转）、**经 LaunchServices 后台拉起**（走 AppKit 激活 API 的应用 24/24 被 WindowServer 拒） |

**两条贯穿全流程的纪律**（本仓库已经在守，写在这里是因为它们决定这个流程能不能被信任）：

- **永不隐式降级。** `do` 走不通就报错并列出这个元素接受什么，不自己掉到合成点击上——
  L2/L3 各自的代价该由调用方决定付不付。
- **闸挂在能力上，不挂在工具名上。** `docs/AUDIT-2026-09-05.md` A-1 是这条的反例：
  `desktop_web` 曾经只过应用同意闸，接管 / 别家托管 / 终端档 / 删除确认四道全部跳过，
  于是「往 Electron 终端里打字 + 回车」成了一条绕开 `desktop_type_shell` 的执行路径。
  **每加一层通道，就要问一遍这四道闸在这层上还成不成立。**

### 该改的代码 / 文档（第三节）

> **已落一半（2026-09-05）**：`desktop_app {op:"stack"}` 的工具描述加了那套七步调用指引，
> `stackDetail` 的 `out["note"]` 也换成了同一段（含「只有 AXGroup 的壳 ≤12 节点 → 回换
> 对象通道或转交 agent-in-chrome」）。**A-7 / A-8 仍未修**：前者归 `desktop_web` 那一路，
> 后者（`desktop_pointer` 的拖拽不在删除闸内）是写在代码注释里的已知缺口，需要一条
> 「对放手点判得准」的规则，这一轮没有。

| 文件 | 位置 | 改什么 |
|---|---|---|
| `mcp/server.mjs` | `desktop_app {op:"stack"}` 的工具描述 | 把上面这张七步流程写成一句话的调用指引（「先 stack、再 L0、再读 AX、看节点数决定要不要换通道」），现在 agent 只拿得到一份 `routes` 数组，拿不到「怎么用它」 |
| `helper/stack.swift` | `stackDetail()` 的 `out["note"]` | 补一句「读到只有 AXGroup 的壳（≤12 节点）时，说明界面在网页里，回 ② 换对象通道或转交 agent-in-chrome」 |
| `docs/AUDIT-2026-09-05.md` | A-7（`desktop_web` 的点击不过删除类确认）、A-8（`desktop_pointer` 的拖拽不在删除闸内） | 两条仍未修；按「闸挂在能力上」的原则，它们是 L0 与 L2 上各缺一道闸 |

---

## 四、Windows 对照

只引 `docs/PRIOR-ART-VENDORS.md` §二 与 `docs/WINDOWS-PORT.md` 里有的。

| 本文的层 | Windows 对等物 | 强弱与代价 |
|---|---|---|
| **L1 AX 语义树** | **UI Automation**：`TreeWalker` 的 Raw / Control / Content **三视图**（系统层就有剪枝语义）、**18 个 control pattern**（Invoke/Value/Toggle/Selection/Scroll/Text，能力可查询不必靠字符串猜）、**CacheRequest** 一次调用取回整棵子树的属性与 pattern、`NativeWindowHandle` 是**公开**的（mac 侧 `_AXUIElementGetWindow` 是私有） | **UIA 明显强于 AX**。代价：`WINDOWS-PORT.md` 目前把 UIA 当 AX 的平移，**漏了三视图、control pattern、CacheRequest** 这三样系统级红利。CacheRequest 实际能省多少往返**只有文档没有量**，移植时先量再写 |
| **L2 事件记录坐标投递** | `PostMessage` 到目标 HWND（客户区坐标） | **AX 侧强**。Windows 的 `PostMessage` **不做任何派送**：Win32 每个控件是独立子窗口，投给顶层窗体等于在客户区点了一下，按钮根本不知道——必须 `RealChildWindowFromPoint` 逐层下钻。另有 UIPI：目标完整性级别更高时消息被**静默丢掉**，必须先投一发 `WM_NULL` 探路（和 mac 侧「往离屏窗口投一发点击来实测 `backgroundPointer`」同一个套路） |
| **L3 HID 回落** | `SendInput` | 全局、抢前台。**UIA 本身没有输入 API**，这是 Windows 侧结构性的缺口 |
| **键盘按进程投递（mac 独有）** | 无对等物 | `CGEventPostToPid` 在 Windows 上没有对应。**WinUI 3 / UWP 的 `PostMessage` 键盘路径结构性失效**——windowless XAML 控件没有子 HWND，`WM_CHAR` 无处落地被丢弃，只能如实报「此应用只能走抢前台的 `SendInput`」。mac 侧没有这一整类降级 |
| **L0 对象通道** | 无通用对等物（只有按应用的 COM）；`script` 默认返回 `not_scriptable` | 但 **Electron / Flutter 的 UIA 覆盖比 mac 更差**（winappCli 框架表：Electron `invoke` ⚠️、Flutter `invoke` ❌）——**「Electron 走 CDP」这条在 Windows 上不是优化，是必需** |
| **舞台（虚拟显示器）** | **不要移植 `CGVirtualDisplay`，改走会话隔离** | 微软官方 **Agent Workspace**：独立 Windows session + 独立标准账户，微软把它认定为**正式安全边界**（private preview）。微软研究院 **UFO²**（MIT）用 **RDP loopback 做 PiP 虚拟桌面**，论文明说 RDP 子系统天然维持独立的输入队列与设备上下文，PiP 内的事件**不可能**溢到主桌面——这直接消灭了 mac 侧最难缠的一类 bug（注入事件泄漏到用户前台）。**代价必须早决策**：跨会话后 UIA 只看得见本会话的窗口，**「把用户的窗口搬上舞台」这个 mac 侧动作在 Windows 上不成立**，只能在 agent 会话里另起一份应用 |

**winappCli 的动词分类**（`microsoft/winappCli`，MIT，自我定位原文 `Used by AI agents`）——
微软自己把动词按前台需求分了两档，这是「元素寻址不抢前台、坐标输入必抢」在 Windows 上的白纸黑字：

| 档 | 动词 | 条件 |
|---|---|---|
| **headless / locked-session friendly** | `inspect` `search` `get-value` `set-value` `invoke` `scroll` `screenshot` `focus` | 锁屏会话与后台窗口都能跑 |
| **需要交互式桌面 + 目标窗口在前台** | `click` `hover` `drag` `send-keys --via send-input` | 否则报 `foreground_not_target` / `no_interactive_desktop` |

对照本文：它的第一档 ≈ 我们的 L1（外加 `screenshot` 横切），第二档 ≈ 我们的 L3。
**差别是我们的 L2（事件记录按窗口投递）在 Windows 上被拆成了两半**——`PostMessage` 落在第一档
的语义里但要自己下钻，`send-input` 落在第二档。另：截图默认走 Windows Graphics Capture，
**窗口被遮挡也能出帧**，比 mac 侧 `screencapture` 的「窗口必须在屏」宽松。

微软自家旗舰 RPA 的取向也值得记一笔：Power Automate Desktop 的读取类动作有 `Bring to front`
参数（**默认 True**，可关，文档坦承 not all UI elements are compatible），写入类只有
`Populate text field` 和 `Click UI element` 有 `Simulate action`，其余交互动作**没有前台开关**。
→ **不抢前台在 Windows 上技术可行，但不是默认路径；我们「默认不抢、抢是显式降级」在 Windows 侧仍是差异化主张。**

### 该改的代码 / 文档（第四节）

| 文件 | 位置 | 改什么 |
|---|---|---|
| `docs/WINDOWS-PORT.md` | 「mac → win 机制对照」表 | 补三行：UIA 的 **Raw/Control/Content 三视图**、**18 个 control pattern 作为能力认定**（对应 mac 侧「靠 `AXActions` 字符串猜」）、**CacheRequest 批量读**。这三样现在整张表一个字都没有 |
| `docs/WINDOWS-PORT.md` | 「Windows 独有的八个坑」之后 | 新增两条：**WinUI 3 / UWP 的 `PostMessage` 键盘路径结构性失效**（必须探测并如实报「只能走 SendInput」，不能静默丢字）；**Electron / Flutter 的 UIA 覆盖差**（Electron `invoke` ⚠️、Flutter `invoke` ❌）→ CDP 通道在 Windows 是必需项而非优化 |
| `docs/WINDOWS-PORT.md` | 新增一节「舞台在 Windows 上换实现」 | 会话隔离（Agent Workspace / UFO² 的 RDP loopback）代替虚拟显示器，**并写明代价**：跨会话后「把用户的窗口搬上舞台」不成立 |
| `docs/WINDOWS-PORT.md` | 新增一节「动词分档的外部书证」 | 引 winappCli 的两档表——「元素寻址不抢前台、坐标输入必抢」有微软的白纸黑字，比自证有力 |
| `docs/WINDOWS-PORT.md` | 视觉回落若打算用 OmniParser | **许可有雷**：README 挂 MIT 徽章但 LICENSE 文件是 CC-BY-4.0，早期 icon detector 权重继承 Ultralytics YOLOv8 的 **AGPL**，商用前必须自行核实 |

---

## 五、给 README 的修改建议（不直接改，避免与并行改动冲突）

只动「**十五个原语，分四层**」那一段。建议把表头那句改成「十五个原语，按代价分档」，
并把现在的九行归到五档上；下面是可以直接替换的版本：

```markdown
**十五个原语，按代价分五档。** 档与档的分界是**代价**，不是功能：

| 档 | 原语 | 代价 |
|---|---|---|
| L0 应用对象通道 | `web`（Electron / CEF 渲染进程：CDP 读 DOM、点、打字、求值、截图）、`script`（Apple Events：应用的对象模型） | `web` 无——不读树、不投事件、不录屏，窗口甚至不需要在前；只对 agent 自己 `open` 的进程存在。`script` 需要 Apple Events 授权，且**没问过的应用第一条 Apple Event 会弹抢前台的系统面板**，所以默认拒绝并说明去哪授权 |
| L1 AX 语义树 | `overview`、`read_window`、`query`、`do`、`input`、`ax` | 读无。动作无——不抢焦点、不动鼠标；但**应用可能因动作自抢**（建窗口、弹窗、干脆自己 activate），守卫毫秒级还回 |
| L2 事件记录 | `pointer`（点击 / 拖拽 / 滚轮）、`input` 的按键路径 | 无：不借焦点、不动光标、窗口不需要可见 |
| L3 HID 回落 | `pointer` 的 `hid_activated` 分支 | 要求窗口可见、短暂抬起、可能被你的鼠标打断；`method` 写明走的是哪条 |
| L4 前台化 | `app {op:"activate"}`、`input` 的 `activate:true` | **必抢**，且是唯一会把你从全屏 Space 甩出去的一步 |
| 横切 | `screenshot`（要求窗口在屏）、`session` / `trace` / `batch`（治理）、`type_shell`（终端专用，宿主单独授权） | 截图另需屏幕录制授权；治理无 |
```

另外三处**一句话级**的补丁（位置见 §一的对齐表）：

1. Electron 那段的「用户开着的实例如实报 `cdp_unavailable`，走 AX 那几档」
   → 「……**读得到 12 个节点的壳，但 AX 动作实测无效**（矩阵 19 条主行里 12 条失败），
   实际可用的只剩截图 + 坐标」。
2. 浏览器那句「浏览器窗口自动给出移交提示而不是硬啃」
   → 补「——不是没试：`AXManualAccessibility` 写入返回 -25205、`AXEnhancedUserInterface`
   返回 -25208，写完再读还是那些 AXGroup」。
3. 「连坐标操作也不抢焦点了」那段可以加一个数：**173 格矩阵里光标 0 次移动、
   agent 自己的动作 0 次前台翻转**（离开前台的 48 格来源只有三种：Chrome 自己不还、
   fixture 的挑衅开关、另一个会话的跑测）。

---

## 六、这份分层还缺的实测

- **Flutter 的可写侧已经测完**（2026-09-06，企业微信：点、打字、快捷键、拖拽、菜单、
  截图、搬舞台全做过，见表 B）。**Catalyst / Qt / JVM 的可写侧仍未测**——卡在没有 Xcode
  或没有 SDK，而只读样本是用户正在用的应用。**CEF 的整壳形态本机没有样本**：178 个
  bundle 全扫过，主栈是 cef 的零个；能测的只有内嵌形态（企业微信的 Smart Search 面板，
  21 个节点 330ms，AX 只给面板骨架、页面内容不发布）。
- **L3（HID 回落）本轮一格都没触发**，它的代价是设计声明不是实测。
- **`tauri` 的 164 节点与「必须激活过一次」这个前提，只有一个 fixture 的样本**；
  Clash Verge 那次的 3 节点没有在同一条件下复测。
- **`browser` 一栈只有 Chrome**，Safari / Edge / Arc 未测。
- **URL scheme 与 App Intents 的前台代价未测**（`stack.swift` 自己也写着 `not measured`）。
