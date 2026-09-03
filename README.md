# Agent on Mac

让 AI agent 操作你桌面上的任意 macOS 应用——走系统给辅助工具留的正门
（Accessibility API），事件只投进目标应用的事件队列，**你继续用你的前台应用，
agent 在后台干它的活**。

[agent-in-chrome](https://github.com/Liang-HZ/agent-in-chrome) 的姊妹项目：
那边管网页里面（DOM、你的登录态），这边管网页外面（原生应用、系统弹窗、菜单）。
分工与联动见 [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)。

## 它能做什么

```jsonc
// 整个「找到输入框 → 点它 → 打字 → 回车」是一次调用，不是四次往返
desktop_batch { actions: [
  { tool: "desktop_query", params: { app: "Numbers", filter: { text: "新建" } } },
  { tool: "desktop_do",    params: { ref: "$0.nodes[0].ref" } },      // ← 取上一步的结果
  { tool: "desktop_input", params: { app: "Numbers", text: "第三季度" } },
  { tool: "desktop_input", params: { app: "Numbers", keys: ["return"] } },
]}

desktop_overview {}                                                // 开场白：所有显示器 / 所有窗口 / 谁在前台 / 有没有浮层
desktop_read_window { app: "Numbers" }                             // 一个窗口的元素树，带 ref 和 path
desktop_read_window { app: "Numbers", path: "3.1" }                // 截断了就往下钻，不是把预算调大

desktop_query { app: "Numbers", filter: { roles: ["TextField"] } }  // 只要你关心的角色
desktop_query { app: "Numbers", container: "ref_41" }              // 只扫这棵子树
desktop_query { app: "Numbers", selector: "Row[text~=三季度]" }      // 不先读就寻址，且不受预算限制
desktop_query { app: "Numbers", diff: true }                       // 只回报「刚才那下改变了什么」
desktop_query { app: "Numbers", until: { mode: "appear" } }        // 由通知唤醒，不是每 250ms 读一遍

desktop_do  { app: "Numbers", selector: "Button[name=保存]" }        // 省掉「先读再点」那一轮
desktop_app { op: "log", app: "Numbers", seconds: 30 }             // 它自己说它怎么了

desktop_script { app: "Numbers", op: "capabilities" }              // 它有没有对象模型可谈
desktop_script { app: "Numbers", script: "name of every sheet of document 1" }
desktop_app { op: "stack", app: "WebStorm" }                       // 它是什么栈、有哪几扇门、先走哪扇（实测见 docs/STACKS.md）

// Electron / CEF 应用：直接打进渲染进程，和 agent-in-chrome 一条路，完全不经过界面
desktop_app { op: "open", app: "Obsidian" }                        // Chromium 内核的应用默认带调试端口拉起 → cdp:{port}
desktop_web { app: "Obsidian", op: "read" }                        // 页面里的可交互元素，带 ref
desktop_web { app: "Obsidian", op: "click", ref: "ref_7" }         // 真鼠标事件；被遮挡会拒绝并说是谁盖着
desktop_web { app: "Obsidian", op: "type", text: "daily" }
desktop_web { app: "Obsidian", op: "eval", expression: "app.vault.getFiles().length" }
```

**十五个原语，分四层。** 层与层的分界是**代价**，不是功能：

| 层 | 原语 | 代价 |
|---|---|---|
| 应用对象通道 | `web`（Electron / CEF 应用的渲染进程：DevTools 协议读 DOM、点、打字、求值、截图） | 无——不读树、不投事件、不录屏，窗口甚至不需要在前；只对 agent 自己 `open` 的进程存在 |
| 观察 | `overview`（整台机器：显示器 / 应用 / 窗口 / 弹层）、`read_window`（一个窗口的元素树）、`query`（读树 / 寻址 / 等待 / 菜单，一个工具）、`screenshot` | 无 |
| AX 动作 | `do`（Press / 选中 / 聚焦 / 写属性）、`input`（打字与按键） | 无——不抢焦点、不动鼠标 |
| 逃生舱 | `ax`（原始属性读写、动作、父子导航） | 无 |
| 应用自身接口 | `script`（Apple Events：应用的对象模型，不是它的界面） | 需要 Apple Events 授权；只有约四分之一的应用有字典。发送前先不弹面板地查授权：没问过的应用第一条 Apple Event 会弹出**抢前台**的系统面板，所以默认拒绝并说明去哪授权，带 `allow_prompt:true` 才让它弹 |
| 物理通道 | `pointer`（点击 / 拖拽 / 滚轮，三者都走后台通道） | 走事件记录时无代价；只有它不成立时才回落到 HID，那时才要窗口可见、短暂抬起、可能被你的鼠标打断 |
| 生命周期 | `app`（列表 / 窗口 / 打开 / 切前台 / 退出 / 自检 / 日志） | activate 会抢前台，其余不会 |
| 治理 | `session`（托管 / 交还 / 状态 / 任务名）、`trace`、`batch` | 无 |
| 例外 | `type_shell` | 终端专用，宿主单独授权 |

**连坐标操作也不抢焦点了——点击、拖拽、滚轮都是。** 公开接口投给后台应用的鼠标事件会带着 windowNumber 0
到达，AppKit 无处可送就丢掉——缺的不是权限，是**路由**。所以自己路由：把窗口号和
窗口内坐标写进事件记录，直接投进目标进程的队列。结果是**不借焦点、不动光标、窗口甚至不需要可见**，`method` 会写明是 `event_record`
还是回落的 `hid_activated`。拖拽要求起点和终点落在同一个窗口里（事件记录按窗口寻址，
跨窗口拖拽表达不了），跨窗口的那种才回落。
这条路依赖一个没有文档的记录布局，所以 `desktop_app {op:"status"}` 里的
`backgroundPointer` 是**实测**的：往一个你看不见的离屏窗口投一发点击，收到才启用。

**永远不会悄悄降级。** `do` 走不通就报错，并告诉你这个元素接受什么——要不要
为一次点击付出「窗口必须可见 + 抢 0.5 秒焦点 + 可能被你的鼠标打断」的代价，
是调用方的判断，不是封装替它做的选择。

**先看整台机器，再看一个窗口。** `overview` 是开场白：所有显示器、每个应用的每个窗口
（标题、frame、在哪块屏、是否模态）、谁在前台，以及**单独一栏的弹层**——菜单、浮层、
通知。盖在你要点的窗口上的下拉菜单，是"操作打到别处"最常见的单一原因。它建立在
**窗口服务器**而不是各应用的无障碍树上：应用对自己 `AXWindows` 撒谎照样会被列出来，
而且**它永远不会弹授权面板**（按应用的授权闸对读取也生效，一次总览若走那条路会连问
二十几遍）。没授权过的应用标 `axRead: false`，缺什么如实写在 notes 里。

`read_window` 是下钻：一个窗口的**元素树**，每个节点带角色、名字、frame、能做什么、
状态，以及两种回址方式——`ref`（`do`/`pointer` 直接吃）和 `path`（子元素下标链，
helper 重启后仍然有效，回传即可只读那棵子树）。每次点击、开菜单、弹对话框之后再读
一次，**新的树就是新的状态**。它和 `query` 的分工是镜头不同：`query` 只留**可操作**
的、给你扁平清单，适合"找到发送按钮"；`read_window` **保留惰性结构、不折叠文本**，
适合"这窗口到底是什么"。实测剪映（Qt）1920×1080 编辑窗口：`query` 22 个节点并报
complete（整条时间轴被"只留可操作"的镜头删掉了），`read_window` 153 个，片段各自带
ref 和 frame。它还不信自己——走完树再用命中测试扫一遍窗口区域，捞出任何子列表都走不
到的元素（`hitTestFound`），以及**压在这个窗口上的同应用其他窗口**
（`otherWindowsOverThis`，实测当场抓到一个三个窗口属性都不承认的模态对话框）。

**不先读也能寻址。** ref 回答的是"我刚才看见的那个东西"，而 `selector` 回答的是
"那个东西"——两者不是一回事。表达式 `Row[text~=张良]`、`Table#1/Row#0` 不经过节点
预算，因此够得着一次读取放不下的元素；也不依赖任何一次读取，因此 **helper 重启之后
照样有效**（ref 全废）。命中多个时 `do` 直接拒绝并要求消歧——照着猜点下去，就是"点错
了行还报成功"。

**等待由通知驱动，不是轮询。** `until: {mode: "appear"}` 订阅无障碍通知
（`AXCreated` / `AXWindowCreated` / `AXValueChanged` / `AXMenuOpened` …），应用说变了
才去看。实测等一个 2.5 秒后出现的 sheet：**读了 4 次树**，而不是每 250ms 读一次的十几次；
返回里写明 `wokeOn: "notification"` 还是 `"poll"`。等不到也不是异常——`met: false`
外加最后一眼。

**够得着界面之上的那一层。** 无障碍树说的是"界面长什么样"，而应用的脚本字典说的是
"这个应用有什么对象"——Mail 的 message、Numbers 的 cell、Finder 的 item。
`desktop_script` 走这条路：不经过窗口、不抢焦点、也不要求那个东西正显示在屏幕上。
它是**一个档位不是通解**：本机实测 70 个第三方应用里 15 个有字典（加系统自带 12 个），
没有字典的应用会被明确告知 `not_scriptable`，而不是给个空结果假装成功。
两件事这条通道**不许做**：`do shell script`（那是绕开你自己 shell 工具的审批）和脚本
合成按键（那是绕开按应用分档的文本注入闸）——两条都直接拒绝，并指回该走的那条路。

**Electron 应用有一档更便宜的：应用对象通道。** 本机 `/Applications` 里 78 个应用有 23 个是
Electron（Notion、Obsidian、VS Code、Discord、draw.io……），它们的界面是网页，AX 树是那张网页的
影子。`desktop_app {op:"open"}` 对 bundle 里带 Electron / CEF 框架的应用默认带
`--remote-debugging-port` 拉起，`desktop_web` 直接连渲染进程——和姊妹项目 agent-in-chrome
驱动 Chrome 是同一条路、同一套动词（`read` 出带 ref 的元素表、`click`、`type`、`key`、`eval`、
`screenshot`），只是那边经扩展、这边直连。实测 Obsidian：`read` 38 个元素 3 KB、`click` 56 ms、
`type` 7 ms、被别的窗口盖着 `screenshot` 140 ms；100ms 采样器旁观全程零翻转。端口只能在
启动时给，所以**只对 agent 自己拉起的进程存在**——用户开着的实例如实报 `cdp_unavailable`，
走 AX 那几档，绝不为了接上而退出它。Cmd/Ctrl 组合键这条通道不发（实测会把渲染进程的调试
端点挂死），`key_refused` 会指回 `eval` 或 `desktop_input`。

**问得出"它到底怎么了"。** `desktop_app { op: "log" }` 给出这个应用自己写进统一日志
的内容——浏览器那边是 console，桌面这边就是它。"点了没反应"分三种：没送到、它在忙、
它收到了但抛了——界面看不出区别，日志能。

**节点靠能力认定，不靠角色白名单。** 有 AX 动作、可选中、或值可写的，都是节点：
表格行、列表项、自定义卡片因此天然带 ref。静态文本不单列，而是折叠成最近那个
可操作祖先的标签——99 行会话列表读出来就是 99 行「谁 + 最后一条消息 + 时间」，
每行都能直接 `do { select: true }` 打开。

**托管与接管**：长任务开始前 `desktop_session { op: "hold" }` 把应用标记为「agent 正在开」——
窗口上浮出一层走马灯边框，用户一眼看得见；用户对这个窗口的**点击被实体挡住**、
**键盘输入被吞掉**，而 agent 自己照常操作（两者走的根本不是同一条通道，见下）。
窗口角上有个按钮，用户随时可以**接管**：按下之后 agent 的每个动作都会收到
`takeover_by_user` 而不是照做；再按一下**交还**，agent 接着干。
**接管不是 agent 能自己解除的**——解锁被拒、重新上锁也被拒（这两条原来都能把暂停
静默取消掉）；回来的路是 `desktop_session { op: "hold", reclaim: true }`，只在你亲口让它继续时才用。
接管还会**熬过 MCP server 被回收重启**：锁和接管态落盘，helper 重启后按会话认回，
否则你按下的暂停会随着一次闲置回收悄悄失效。
`Esc`（连着 Cmd-Option-Esc 强制退出）、`Cmd-Tab`/`` Cmd-` ``/`Cmd-Space` 永远放行；
且**看不见按钮就不拦键盘**——窗口没显示时拦截自动失效，不存在「键盘死了又找不到
原因」的处境。

**挡住之后要说话。** 用户在被托管的窗口上点一下、敲一下，会被挡住——这本来就有；
缺的是**告诉他**：点了没反应、再点还是没反应，那圈走马灯并不会说"你可以拿回去"，
于是"被托管"看起来就像"这台机器坏了"。现在拦下的那一刻会浮出一句话指向那颗
「接管」按钮（两秒内只说一次，连点五下不会被喊五遍），而且**agent 也看得见**：
`session status` 里带着 `userBlocked` 和一句"他多半是想自己来，问问要不要交还"——
有人在敲你正开着的窗口，该问一句，而不是继续埋头干。

**应用自己抢前台，会在几毫秒内被还回去。** 我们保证 agent 不抢你的前台，但被操作的应用
自己会抢（Electron 应用启动必抢、Notes「新建」这类建窗口的动作、弹窗、干脆自己 activate）。
从外部**预防不了**——对别的进程改激活策略返回 -600，SkyLight 私有的 PreventsActivation
标志返回成功却没作用（实测见 [docs/NO-FOREGROUND-ROUTES.md](docs/NO-FOREGROUND-ROUTES.md)）
——所以做的是**还回去，但快到你察觉不到**：一根 1ms 轮询 WindowServer 的守卫线程，
被托管的应用、agent 后台拉起的应用（启动期）、动作观察窗内的目标一上前台就直接设回你
原来的应用，实测 3–7ms 落地；你停在全屏 Space 里也不会被切走（不还的话 +280ms 就切）。
四道边界一道都不越：用户自己切过去的不撤销（围栏不能变成牢笼；看的是**硬件**输入，agent
自己打字不算）、agent 自己要的激活不撤销、10 秒内抢 5 次就**停手并上报**，不做无限拉锯。
`desktop_app {op:"status"}` 里 `frontGuard` 写明这条路可不可用；不可用时退回通知路径
（+0.5s 才落地）。还回的那几毫秒里你敲的键本来是给自己应用的：托管的键盘 tap 把它们扣住，
落地后重放到你原来的应用（session status 里 `heldKeys` / `replayedKeys` / `droppedKeys`），
半秒内没还回就丢弃并计数，不会攥着你的键不放。

```jsonc
desktop_session { op: "hold", app: "Numbers" }   // 走马灯 + 挡住用户的鼠标和键盘
desktop_session { op: "hold", app: "Numbers", keyboard: false }  // 只挡鼠标，键盘留给用户
desktop_session { op: "status" }                 // 谁被托管着、现在是 agent 还是 user 在开
desktop_session { op: "release", app: "Numbers" }  // 收工
```

**舞台：agent 自己的显示器。** 托管解决的是"窗口在你眼前动"，舞台把窗口从你眼前拿走：
helper 建一块你看不见的虚拟显示器（私有 `CGVirtualDisplay`，默认 1920×1080），把 agent 要开的
窗口搬上去，`desktop_do` / `desktop_pointer` / `desktop_screenshot { stage: true }` 都在那上面
照常工作，主屏上什么都不盖；你通过一个**永不抢焦点**的浮动画中画看过程，角上有「接管」——
按下窗口搬回主屏、托管翻到你手里（和角标同一个状态机，agent 的下一步收到 `takeover_by_user`）。
收工 `release`：窗口回原位，显示器消失。显示器由一个子进程持有：`CGVirtualDisplay` 没有"拆掉"
的方法，释放对象也不消失（实测），只有进程退出才消失——所以子进程退出就是释放，helper 被
`kill -9` 它也跟着退（实测 302ms 内显示器消失），不会留下一块幽灵屏。搬窗两条路：AX 位置写入；
AX 看不见窗口时（你停在全屏 Space 里，别的应用的窗口对 AX 一律隐藏）走 SkyLight 的 Space 桥接
操作把窗口挪进舞台的 Space——它有自己的 Space，AX 因此重新看得见，位置再由 AX 写。舞台落在所有
现有显示器之外（重叠就用 `CGConfigureDisplayOrigin` 挪开，挪不开不算建成）。私有类逐级在运行时
探测，别人的 macOS 上缺哪一级就报 `stage_unavailable` 说缺什么，不崩、不假装。实测数据见
[docs/NO-FOREGROUND-ROUTES.md](docs/NO-FOREGROUND-ROUTES.md)。

```jsonc
desktop_session { op: "stage", stage: "create" }                  // 一次任务建一次（触发一次显示重排）
desktop_session { op: "stage", stage: "move", app: "Numbers" }    // 搬上去；window 可选（序号或标题）
desktop_session { op: "stage", stage: "pip", show: true }         // 画中画（需要 Screen Recording）
desktop_screenshot { app: "Numbers", stage: true }                // 截整块舞台
desktop_session { op: "stage", stage: "move", app: "Numbers", back: true }  // 搬回
desktop_session { op: "stage", stage: "release" }                 // 收工：窗口回原位、显示器消失
```

**菜单栏面板**：窗口上的角标只能回答"这一个窗口怎么了"，而你要找的恰恰是
"二十个窗口里哪个被 agent 开着" —— 得先找到那个窗口才能看见它的角标，是个死循环；
窗口最小化或在别的桌面时角标干脆不存在。所以菜单栏上常驻一个图标（位置固定，
相当于 Chrome 插件图标），角标数字就是当前被托管的应用数，点开是一张全景清单：

```
Claude Code · agent-on-mac（本会话）
整理三季度报表                          在开 2 个・你接管了 1 个
  🟣 Numbers      agent 正在操作・输入・刚刚・已挡住键鼠
  🟢 Safari       你已接管，agent 已暂停・上次 点击・2 分钟前
  接管这个对话的全部窗口

Claude Desktop · flomo-agent
修构建脚本                              打开了 1 个
  ○  TextEdit     agent 打开的，未托管・打开・5 分钟前
  把这个对话的窗口交还给 agent

接管全部（暂停所有 agent） / 全部解除托管
```

**按对话分组，每组标明是谁**：第一行是「哪个 agent · 哪个仓库」，第二行是**这段
对话叫什么**；每个窗口下面那句是它此刻在干什么。这样"停掉正在动我表格的那个"是
一次点击，而不是先去二十个窗口里找。每个窗口的子菜单里还写着「来自 X」「对话：Y」。

覆盖**本机所有 agent**，不只是当前这个：每个 agent 客户端各跑一个 MCP server、各拉
一个 helper，它们通过 `~/.agent-on-mac/agents/` 共享状态，其中一个赢得面板所有权
负责画，其余的沉默；对别家 agent 的窗口点「接管」会投进它的信箱由它执行。
`desktop_session { op: "status" }` 返回同一份数据（`me` + `otherAgents`），人看到的和 agent
看到的是一回事——agent 也因此能知道"这个窗口另一个对话正在用"。

`desktop_session { op: "label" }` 让 agent 给当前任务起个名（对应 agent-in-chrome 的
`browser_set_label`），没起名就用对话本身的标题。

**操作留痕**：每次调用都记下入参、成败、耗时、结果摘要，以及**驱动了哪个应用、
当时谁在前台**。长任务断在哪、为什么断（比如「你把别的窗口切到前面了」），
`desktop_trace` 一问便知；记录落盘，agent 重启后还在。输入内容一律只记长度——
密码不会进磁盘。`AGENT_ON_MAC_TRACE=off` 可整体关闭。

同类实现（ZCode Computer Use、Claude 桌面版的 app-cu-helper、OpenAI CuaDriver）的
对照，以及从它们身上吸收了什么，见 [docs/PRIOR-ART.md](docs/PRIOR-ART.md)。

一次完整的真机试用实录（agent 视角的第一手反馈：五个场景、按设计工作的部分、
踩到的边界与待修清单）见 [docs/FIELD-TEST.md](docs/FIELD-TEST.md)。

设计取向（详见 [docs/DESIGN.md](docs/DESIGN.md)）：

- **为 agent 的成本而设计**：一次读取默认 ~1.3k tokens，按角色过滤降到 ~0.2k，
  `diff` 模式在界面没变时只要 ~66 tokens；`batch` 能在步骤间取值，
  把 find→click→type 从三轮往返压成一次调用。这是实测驱动的——
  最初版本读一个真实应用要 3.5k tokens，其中 89% 是调用方不关心的内容
- **读得省**：默认只读焦点窗口的可交互元素；菜单栏独立成 `menu`；浏览器窗口
  自动给出移交提示而不是硬啃
- **动得稳**：优先 AX 动作（`Press`），退而求其次才是投递给目标 pid 的合成事件；
  永不碰全局输入队列
- **托管是围栏，不是牢笼**：挡用户的输入靠「一块盖在窗口上的面板」和「一个只在
  被托管应用位于前台时才丢事件的键盘 tap」，逃生快捷键永远放行，helper 进程一死
  拦截立刻全部失效
- **权限面小**：只需要 Accessibility（托管的键盘拦截也是它，不额外要
  Input Monitoring）；Screen Recording 可选（只影响截图）
- **可通读**：一个 Swift 源文件 + 一个零依赖 Node 文件（外加移植来的身份 / trace 模块），
  编译产物约 1.1MB，无遥测

## 安装

需要 macOS 14+、Node 18+、Xcode Command Line Tools（编译一次 helper）。

```bash
git clone https://github.com/Liang-HZ/agent-on-mac && cd agent-on-mac
./scripts/build.sh
```

注册到 Claude Code：

```bash
claude mcp add agent-on-mac -s user -- node "$(pwd)/mcp/server.mjs"
```

其他 MCP 客户端：命令为 `node <仓库路径>/mcp/server.mjs`，stdio 传输。

用 `node scripts/install.mjs`（或 `npx agent-on-mac install`）装的话，客户端跑的是同步到
`~/.agent-on-mac/runtime/` 的那份副本，不是仓库——**改完源码要重跑 install**，否则已连接的
客户端一直用旧版而没有任何提示。`desktop_app { op: "status" }` 的 `runtime` 里有 server 和
helper 各自的时间戳，agent 一问便知自己多旧；`node scripts/install.mjs --check` 会比对仓库与运行时。

**授权（按一台全新的 Mac 来说）**。三种 TCC 权限都记在「拉起 MCP server 的宿主应用」
名下（终端、Claude 桌面版、IDE……），换一个宿主就要再给一次；`desktop_app { op: "status" }`
报告当前状态（`axTrusted` / `screenCapture`）。

- **辅助功能（Accessibility）——必需，且要手动开**：系统设置 → 隐私与安全性 → 辅助功能，
  给宿主应用打开开关，然后重启该应用。macOS 不会为此自动弹窗；没给之前每个工具都返回
  `accessibility_not_granted`。托管时的键盘拦截也走这一项，不另外要「输入监控」。
- **屏幕录制（Screen Recording）——可选**：只有 `desktop_screenshot` 用得到。第一次截图时
  系统会弹授权提示；不给的话只是截图失败，其余工具照常。
- **自动化（Automation / Apple Events）——按目标应用逐个问**：只有 `desktop_script` 用得到。
  对某个应用第一次发 Apple Event 时，macOS 会弹「X 想要控制 Y」的面板——实测它会抢前台、
  并让这次调用挂着直到有人回答（见 docs/NO-FOREGROUND-ROUTES.md 实验六）。同意一次后
  这对（宿主，目标）就记住了。

## 测试

```bash
npm test              # 十六个套件，含套件间清理
npm run test:bg       # 只跑不占前台的那些——你正在用电脑时用这个
```

**测试默认不该抢你的电脑。** 实测(每 250ms 采样一次前台应用):整套跑下来原本约
**64%** 的时间前台被测试占着,而其中大部分是**意外**——三个套件出于习惯把 fixture
起成了 regular 应用。改成 accessory 后 **89% / 92% / 46% → 全部 0%**,断言一条没少。
`npm run test:bg` 现在**全程 0% 占用前台**(388 次采样、一次都没碰)。

真正必须占前台的只有三个,原因是结构性的:`takeover` 和 `tapstall` 断言的就是
"用户的按键被吞掉",而这个拦截**按设计只在被托管应用位于前台时生效**——不到前台,
要测的那件事根本不发生;`e2e` 驱动真实 TextEdit/Calculator,文档级快捷键(cmd+s)
在 macOS 上必须微激活。完整跑**仍然是默认**,并且开跑前会告诉你要占多久——
把 `--bg` 设成默认,等于让最要紧的安全套件对着"只敲 npm test"的人悄悄不跑了。

单跑：`test/smoke.mjs`（协议层）、`test/e2e.mjs`（TextEdit + 计算器）、
`test/e2e-controls.mjs`（自带 fixture 应用，每类控件每种操作）、
`test/resilience.mjs`（崩溃恢复、并发、错误语义）、
`test/efficiency.mjs`（payload 成本预算、batch 取值、wait_stable）、
`test/trace.mjs`（留痕、脱敏、跨会话读取）、
`test/takeover.mjs`（托管遮罩、拦用户放 agent、接管/交还状态机、菜单栏面板、
身份标注）、`test/tapstall.mjs`（主线程被拖住/卡死时，拦截该守住的守住、该松开的松开）、
`test/contention.mjs`（多 agent 抢同一台机器：面板唯一性、托管互斥、崩溃回收、
状态文件权限）、`test/continuity.mjs`（server 被回收重启后，会话身份与用户的接管
都还在）、`test/tiering.mjs`（终端默认拒绝文本注入、配置能双向覆盖、
`desktop_type_shell` 不可当万能绕过）、
`test/untrusted.mjs`（应用写的内容在结果里带 `_fromApp` 标注——是数据不是指令，
注入文本原样带回供引用，绝不静默改写）、
`test/multidisplay.mjs`（窗口真的放到副屏上：几何、坐标点击、遮罩、删除闸门；
单屏机器整体 SKIP 并明说）、
`test/web.mjs`（应用对象通道：运行时探测一个没在跑的 Electron / CEF 应用，经 DevTools
协议 open → targets → read → click → type → key → screenshot，探针元素塞进页面验完删掉，
100ms 采样器旁观前台；一个都没装就整套 SKIP 并明说）、
`test/appconsent.mjs`（应用级同意：首次触碰任何应用先问人，拒绝/允许一次/
本会话允许/永久允许四档，永久档写进 config.json；deny 名单不弹窗直接拒；
读也算触碰）、
`test/destructive.mjs`（不可逆操作必须由人确认：三种答案、三层策略、超时视为拒绝、
会话授权跨重启还在、按坐标点不能绕过、真面板不抢焦点）。
除 smoke 外都需要 Accessibility 授权。

`takeover` 套件里最要紧的一组断言是**受控对照**：同一个键、同一次点击、同一个
Cmd 快捷键，锁上时不该落，解锁后必须落——单看任何一半都证明不了拦截真的发生过
（只看「没反应」的话，一次**打偏**的点击也能让测试通过）。它用
`test/fixture/hidkey.swift` 扮演「用户的硬件」，因为项目自己的通道
（`CGEventPostToPid`）根本产生不了用户路径的事件。

## 安全边界

- 事件注入只面向明确指定的应用；`quit` 必须显式点名且只走优雅退出
- 需要抢焦点的操作（文档级快捷键的 `activate:true`）永远显式，做完把焦点还给你
- 托管拦截随 helper 进程存亡：进程一退，遮罩和键盘 tap 一起消失，不会把用户的
  输入永久锁住（有实测：`kill -9` 后键盘立刻恢复）
- 拦键盘的前提是「接管按钮此刻看得见」：窗口关了、最小化了、在别的桌面，拦截
  自动停手——不show 出口就不锁门
- **helper 卡死时松手，不是攥紧**：键盘拦截读的是主线程定期刷新的一份快照，
  快照超过 2 秒没更新（helper 卡住/转菊花）就自动停止拦截。拦人输入是「还活着的
  进程」才有的权力（`test/tapstall.mjs` 有实测：改动前卡死 4.5 秒期间键盘一直被吞）
- `Esc`、`Cmd-Tab`、`` Cmd-` ``、`Cmd-Space` 在托管期间始终放行
- 用户接管期间，agent 的 `quit`/`activate`/输入类调用一律拒绝执行
- **一个应用同时只有一个 agent 托管**：抢同一个应用会被 `custody_conflict` 拒绝，
  并告诉你是谁、哪段对话占着；别家托管中的应用**能读不能改**。互斥用的是文件的
  原子独占创建，不是查一眼共享状态——后者慢一个心跳，实测会让两边都拿到托管、
  一个窗口上叠四层遮罩，而「接管」只暂停其中一个 agent
- **只有人能结束人的接管**：agent 的 unlock / 重新 lock 一律拒绝，
  `reclaim:true` 是唯一的回头路且只在用户开口后才允许；这些闸挂在**目标解析**上
  而不是逐个命令上，加新命令绕不过去
- **终端默认拒绝文本注入**：往终端里打字等于以你的全部权限执行命令，绕开 agent
  自己那套命令审批——所以 `type`/`key`/`set_value` 对终端类应用一律拒绝，读、点、
  菜单、截图照常。要驱动终端 UI 只能走**单独的工具名** `desktop_type_shell`，
  宿主(如 Claude Code)按工具名授权，于是它会为这一项**单独问你一次**；
  bypass 模式的用户不受打扰——**执行者是宿主，不是我们去猜它的权限模式**
- **不可逆的操作要人点头**：`quit`、`cmd+delete` / `shift+cmd+delete`、以及点击
  标着「删除 / Delete / 移到废纸篓 / Don't Save」这类控件，都会弹出一个确认面板，
  三个答案：**拒绝 / 允许一次 / 本会话允许**（后者按「这段对话 × 这个应用」授权，
  清 50 个文件只问一次，换个应用重新问）。**60 秒无人回应＝拒绝**——没人在，
  不等于同意。面板**不抢焦点、没有默认按钮**：一个抢走焦点的确认框会把你正在打的
  下一个回车吃掉，替你批准一次删除，这是不可逆操作最坏的失败方式；代价是它可能被
  忽略，所以菜单栏图标在等待确认时会变成 ⚠️ 并可以直接在那里回答。
  普通的 `delete`/`backspace` **刻意不算**——每次改字都会按到，天天弹窗只会让人
  学会闭眼点掉，那样真正该拦的那次也会被点掉。
  **按坐标点也算**：`desktop_pointer` 会先对那个像素做 AX 命中测试，读出真正落在
  那里的控件的标签，走同一套词表——因为控件的坐标是白给的（`desktop_query` 带
  `verbose` 就返回 `frame`），只拦 ref 那条路等于把闸旁边留了扇门。**读不到控件、
  或控件根本没有标签，一律按需要确认处理**（失败偏安全；一次「本会话允许」就把这
  个应用在这段对话里放行）。
  **靠标签识别是尽力而为，不是安全保证**：一个写着「确定」却在删东西的按钮拦不住；
  **`desktop_pointer` 的拖拽目前不在覆盖范围内**（把文件拖进废纸篓是不可逆的，但落点通常
  没有标签，用同一套规则会让几乎每次正常拖放都弹窗）。它是减速带，不是围栏
- 危险操作的默认策略由**你**定：`~/.agent-on-mac/config.json` 里
  `{"destructive":{"mode":"ask"}}`（缺省 / 写坏都按 `ask`），
  `allow` 不问直接放行、`deny` 不弹窗直接拒绝；单段对话可以在**菜单栏面板**里
  单独设（对话设置 > 全局配置 > 默认 `ask`）。这两处都只有人能改，
  **agent 没有任何工具能读写它们**
- 谁能打字由**你**说了算：`~/.agent-on-mac/config.json` 里
  `textInput.allow` / `block` 双向覆盖（支持 `@terminals` / `@ides` 组），
  精确条目 > 组 > 内置默认；**任何 desktop_* 工具都不许读写这个文件**
- 共享状态目录 0700、文件 0600（不靠父目录的权限兜底）
- 无网络访问、无遥测

这一轮没做完的事（每条写清是什么、为什么没做、从哪里接手）见 [docs/TODO.md](docs/TODO.md)。

## License

Apache-2.0
