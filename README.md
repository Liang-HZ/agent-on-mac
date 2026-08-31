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
  { tool: "desktop_find",  params: { app: "Numbers", query: "新建" } },
  { tool: "desktop_click", params: { ref: "$0.elements[0].ref" } },   // ← 取上一步的结果
  { tool: "desktop_type",  params: { app: "Numbers", text: "第三季度" } },
  { tool: "desktop_key",   params: { app: "Numbers", key: "return" } },
]}

desktop_read { app: "Numbers", roles: ["TextField"] }  // 只读你要的角色
desktop_read { app: "Numbers", diff: true }            // 只回报「刚才那下改变了什么」
desktop_wait_stable { app: "Numbers" }                 // 等界面不再变，别猜 sleep 多久
```

26 个工具：观察（read / find / wait_for / wait_stable / windows / menu /
screenshot / apps / health）、动作（click / click_at / set_value / type / key /
scroll / drag）、生命周期（open / quit / activate）、托管（lock / unlock /
lock_status / set_label）、组合（batch）、留痕（trace）。

**托管与接管**：长任务开始前 `desktop_lock` 把应用标记为「agent 正在开」——
窗口上浮出一层走马灯边框，用户一眼看得见；用户对这个窗口的**点击被实体挡住**、
**键盘输入被吞掉**，而 agent 自己照常操作（两者走的根本不是同一条通道，见下）。
窗口角上有个按钮，用户随时可以**接管**：按下之后 agent 的每个动作都会收到
`takeover_by_user` 而不是照做；再按一下**交还**，agent 接着干。
**接管不是 agent 能自己解除的**——解锁被拒、重新上锁也被拒（这两条原来都能把暂停
静默取消掉）；回来的路是 `desktop_lock({reclaim:true})`，只在你亲口让它继续时才用。
接管还会**熬过 MCP server 被回收重启**：锁和接管态落盘，helper 重启后按会话认回，
否则你按下的暂停会随着一次闲置回收悄悄失效。
`Esc`（连着 Cmd-Option-Esc 强制退出）、`Cmd-Tab`/`` Cmd-` ``/`Cmd-Space` 永远放行；
且**看不见按钮就不拦键盘**——窗口没显示时拦截自动失效，不存在「键盘死了又找不到
原因」的处境。

```jsonc
desktop_lock { app: "Numbers" }            // 走马灯 + 挡住用户的鼠标和键盘
desktop_lock { app: "Numbers", keyboard: false }  // 只挡鼠标，键盘留给用户
desktop_lock_status {}                     // 谁被托管着、现在是 agent 还是 user 在开
desktop_unlock { app: "Numbers" }          // 收工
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
`desktop_lock_status` 返回同一份数据（`me` + `otherAgents`），人看到的和 agent
看到的是一回事——agent 也因此能知道"这个窗口另一个对话正在用"。

`desktop_set_label` 让 agent 给当前任务起个名（对应 agent-in-chrome 的
`browser_set_label`），没起名就用对话本身的标题。

**操作留痕**：每次调用都记下入参、成败、耗时、结果摘要，以及**驱动了哪个应用、
当时谁在前台**。长任务断在哪、为什么断（比如「你把别的窗口切到前面了」），
`desktop_trace` 一问便知；记录落盘，agent 重启后还在。输入内容一律只记长度——
密码不会进磁盘。`AGENT_ON_MAC_TRACE=off` 可整体关闭。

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
- **可通读**：一个 Swift 源文件 + 一个零依赖 Node 文件，编译产物 476KB，无遥测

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

**授权**：首次使用时给「拉起 MCP server 的宿主应用」（终端 / Claude 等）授
Accessibility 权限：系统设置 → 隐私与安全性 → 辅助功能。`desktop_health`
会报告当前权限状态。想用 `desktop_screenshot` 再补 Screen Recording，不用可以不给。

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
  **按坐标点也算**：`desktop_click_at` 会先对那个像素做 AX 命中测试，读出真正落在
  那里的控件的标签，走同一套词表——因为控件的坐标是白给的（`desktop_find` 带
  `verbose` 就返回 `frame`），只拦 ref 那条路等于把闸旁边留了扇门。**读不到控件、
  或控件根本没有标签，一律按需要确认处理**（失败偏安全；一次「本会话允许」就把这
  个应用在这段对话里放行）。
  **靠标签识别是尽力而为，不是安全保证**：一个写着「确定」却在删东西的按钮拦不住；
  **`desktop_drag` 目前不在覆盖范围内**（把文件拖进废纸篓是不可逆的，但落点通常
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

## License

Apache-2.0
