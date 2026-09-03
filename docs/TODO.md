# 待办：这一轮没做完的事（2026-09-03）

每条写清三件事：**是什么**、**为什么没做**、**从哪里接手**（文件 / 函数 / 文档章节）。
规矩照旧：没有实测证据的因果句不写；写成「怀疑」的就还是怀疑。

顺序按「拿到手能不能直接干」排，不按重要性——重要性在各条里自己说。

---

## 一、应用对象通道（CDP / `desktop_web`）

### 1. Cmd / Ctrl 组合键经 CDP 会让 Obsidian 的 DevTools 端点挂死

**是什么**：窗口不在前台时，`Input.dispatchKeyEvent` 投一个 `meta+a` 或 `ctrl+a` 的 keyDown，
Obsidian 的整个 DevTools 端点就挂死——同一连接和新开连接的 `Runtime.evaluate` 全部不再应答，
进程只能 kill。`shift+a` / `alt+a` 正常（12–37 ms）。

**为什么没做**：根因没查清。当前的处理是**堵住而不是修好**：`desktop_web {op:"key"}` 对带
`meta` / `ctrl` 的组合直接回 `key_refused`，把人指回 `eval`（应用自己的命令 API）或
`desktop_input keys:["cmd+…"]`（走事件记录，不经 CDP）。功能上有替代路，所以没有卡住谁。

**怀疑**（未验证）：主进程的菜单加速器在等一个不会来的回应。

**从哪里接手**：`mcp/web.mjs` 的 `key` 分支（`key_refused` 的判定处）；
`docs/NO-FOREGROUND-ROUTES.md` §「已实现：应用对象通道」里「两条边界，都是量出来的」第一条。
下一步的验法：挂死时抓 Obsidian 主进程的调用栈，或换一个不带菜单加速器的 Electron 应用做
A/B，先确定是 Electron 通病还是 Obsidian 一家。

### 2. 其余 Electron / CEF 应用的 CDP 可用性没测

**是什么**：本机 23 个 Electron 应用，只跑了 Obsidian、draw.io、Postman 三个（Figma 是第四个，
结论是**不吃 `--remote-debugging-port`**：进程起来、注册成应用，8 秒内端口始终没开，走
`cdp.unavailable` 的 noPort 分支——这也是那条分支的第一个真实样本）。其余没测。

**为什么没做**：每个应用要单独拉起一次、量启动自激活和端口就绪，且不能碰用户自己开着的实例；
时间不够，且已有样本已经覆盖了「成 / 不成」两种形态。

**从哪里接手**：`test/web.mjs`（被测应用运行时探测，用户开着的实例不碰）；
`docs/NO-FOREGROUND-ROUTES.md` 的实测表照着往下填。CEF 一格现在是 SKIP——本机没有 CEF 主栈
的应用，见 `docs/STACKS.md` 实测表。

### 3. 已在跑的 Electron 应用被遮挡时截图会挂住

**是什么**：`captureScreenshot` 对被别的窗口盖住的 Chromium 窗口会挂住（实验二）。当前的启动
参数方案（`--disable-backgrounding-occluded-windows` / `--disable-renderer-backgrounding`）只对
**agent 自己拉起的**进程有效，用户自己开着的实例没有。

**为什么没做**：可试的方向来自静态分析、没有实测。

**从哪里接手**：Claude 桌面版 app-cu-helper 的 `wakeChromiumCompositor` 做法——截图前在
WindowServer 层戳一下被遮挡窗口（SkyLight 的 `SLSDisableUpdate` / `SLSReenableUpdate`），见
`docs/PRIOR-ART-CLAUDE-CU.md` §10 第 3 条。**先量再写**：对被 Claude 盖住的 Obsidian 调一下，
看 `screencapture -l` 是不是出新帧。注意即使出帧也只解决截图，没有端口仍然没有 CDP，对那类实例
的输入还是 AX / 事件记录那几档。

### 4. 运行时 CDP 端口只记在内存，helper 重启就丢

**是什么**：`cdpPorts`（`helper/main.swift`，pid → 端口）是内存字典。helper 重启后，那些还活着
的、由上一个 helper 拉起的带端口进程就再也查不到端口，`desktop_web` 一律回 `cdp_unavailable`。

**为什么没做**：**还没判断该不该修**。端口只在启动参数里给，进程活着端口就还在，落盘技术上可行；
但落盘等于把「哪个 pid 上开着一个调试端口」写进文件，是一条新的信息暴露面，而收益只在
「helper 重启但被拉起的应用没退」这个窄场景。

**从哪里接手**：`helper/main.swift` 的 `cdpPorts` 声明处（附近就是按 `processIsGone` 清理的循环）
和 `cmdOpen` 里写入端口的那一行。先定结论：这个场景实际发生频率多高（helper 崩了会被 server 重拉，
被拉起的 Electron 应用通常还在），再决定落盘还是就地记一条「重启即失效」的说明。

---

## 二、前台与激活

### 5. 两个没试的 SkyLight 符号

**是什么**：`SLSDonateActivationToken` 和 `SLSSetWindowLevelsForActivation`。想问的问题是：
**能不能从源头阻止应用自激活**，而不是像现在这样等它抢了再毫秒级还回。

**为什么没做**：实验三里试过的三种手段（Transparency/`tpt.c`、SkyLight 层的两条路/`sls.c`）
**全部无效**，这两个符号是那次没轮到的候选，没有排上。

**从哪里接手**：`docs/experiments/no-foreground/` 下的 `sls.c`（同一套加载符号 + 独立进程试的骨架
可以直接复用）；`docs/NO-FOREGROUND-ROUTES.md` 实验三与「下一步（按价值排）」第 5 条。
如果真能从源头阻止，`FrontGuard` 那套还回逻辑就从「必要」降级成「兜底」。

### 6. 投递前的围栏比 Claude 桌面版粗

**是什么**：四条我们没有的前置检查——
- `user_actively_typing`：HID 最近有键盘输入就退避（它是 6×400ms）；
- `secure_input_active`：安全输入模式开着（`kCGSSessionSecureInputPID`）就**不投键盘**；
- 长文本分块投递时**块间重查焦点**（`focused_pid_drift_mid_string` / `secure_input_mid_string`）；
- 目标窗口上有 sheet / 模态时不投（`sheet_or_modal_on_target_window`）。

我们现在有遮挡检查和 `.hidSystemState` 边界，缺的是上面这四条。

**为什么没做**：这一轮的精力在守卫和通道上。**成本低、价值高**——错投一次密码框就是事故，
建议优先级排在本文件最前面。

**从哪里接手**：`docs/PRIOR-ART-CLAUDE-CU.md` §10「它有、我们没有、值得吸收的」第 1 条（有各条
对应的原始检查名）；实现落在 `helper/main.swift` 的输入投递路径上（`cmdType` / `cmdKey` /
`postToPid` 之前的守卫处，与现有的干扰守卫同一层）。

### 7. SCK 截图的 `excludingApplications:`

**是什么**：截图时按授权名单排除其它应用。我们按窗口抓，天然不含别家，所以现在不缺；但
`desktop_overview` / 全屏截图若日后要做，这是现成的隐私做法。

**为什么没做**：现在没有全屏截图路径，做了没有用武之地。

**从哪里接手**：`docs/PRIOR-ART-CLAUDE-CU.md` §6（截图）与 §10 第 5 条。做全屏截图之前先看这条。

### 8. 幽灵光标

**是什么**：agent 的指针动作在屏幕上画一个「不是真鼠标」的光标，让人看得见 agent 在点哪。
Claude 桌面版有，`docs/PRIOR-ART.md` 第五条也列过，两处印证是标配。

**为什么没做**：属于可见性 / 可解释性，不属于能力；这一轮没排。我们有画中画（舞台），方向相近
但解决的不是同一件事。

**从哪里接手**：`docs/PRIOR-ART-CLAUDE-CU.md` §10 第 7 条；实现上离 `helper/stage.swift` 的
画中画面板最近（同样是 non-activating `NSPanel` + `canJoinAllSpaces`）。

---

## 三、舞台

### 9. 事件记录拖标题栏搬窗，四次都没动

**是什么**：想用事件记录路径按住标题栏把窗口拖到舞台上。24 步 dragged、12ms 间隔、按在标题栏
中点 +10px，回读 `CGWindowList` 位置**四次全部不变**。

**为什么没做**：原因没查。代码已经砍掉（`docs/OPEN-FLAKES.md` 的规矩：没有实测支撑的代码不留），
只留一条实测记录。搬窗现在走 AX（254–256 ms）和 Space 桥接（307–308 ms），两条都能用，所以
这条不阻塞任何事。

**从哪里接手**：`docs/NO-FOREGROUND-ROUTES.md` §「已实现：舞台」实测表的「`move`，事件记录拖标题栏」
一行（记着完整参数，可照着复现）。要查的第一件事：拖拽事件到底有没有被目标进程收到（窗口
不动可能是没收到，也可能是收到了但窗口管理器不认这一路的拖），两者指向完全不同的代码。

### 10. Electron 窗口用 CDP `setBounds` 搬

**是什么**：现在搬 Electron 窗口走 AX / Space 桥接，能成；CDP `setBounds` 只是更快。

**为什么没做**：现有路径够用，纯优化。

**从哪里接手**：`mcp/web.mjs`（加一个 op）+ `helper/stage.swift` 的 `move`；
`docs/NO-FOREGROUND-ROUTES.md`「下一步（按价值排）」第 2 条。

---

## 四、按栈的 AX 覆盖

### 11. Flutter 应用的 AX 读取没做过专门优化

**是什么**：只读了企业微信**一次**：AX 首读 **8–14 s**，787 个节点里只有 17% 可操作。结论是
「靠按角色过滤 / 分段解决，不需要新通道」，但这个优化**没有做**。

**为什么没做**：样本只有一个应用一次读，不足以定过滤规则；本机没有第二个 Flutter 主栈应用。

**从哪里接手**：`docs/STACKS.md` 实测表 flutter 一行与「读表的几点」；实现落在
`helper/main.swift` 的 `queryWalk`（分档批读已经在了，`NODE_BATCH_TIER1/2`），要加的是按栈
选择走查策略。先补样本：再找一两个 Flutter 应用确认 17% 这个比例是不是普遍。

### 12. JVM 同理，且 WebStorm 的 `read_window` 会 30 s 超时

**是什么**：WebStorm（Java 无障碍桥）一次走查 5021 个元素只有 193 个成节点，`read_window` 30 s
超时；`query` 靠分档批读救回来一部分，但仍然是秒级。

**为什么没做**：一是同上（要按角色过滤 / 分段，没做）；二是**没法给出可信的前后对比**——跑测时
WebStorm 自己占着 68% CPU（在索引），同一构建三次 4.3 / 14.0 / 18.0 s。

**从哪里接手**：`docs/SELF-REVIEW.md` §三（未修）里 WebStorm 那条、§四-1 的每元素成本表
（那张表是安静循环量的，可信）；`docs/STACKS.md` jvm 一行。JetBrains 还有一条 REST 在线通道
（档 0），接法见 `docs/STACKS.md` §「App Intents 与 JetBrains REST 的最小接法」——对 JVM 来说
那条可能比优化 AX 更划算。

### 13. Catalyst：`read_window` 打崩 helper

**是什么**：见 `docs/STACKS.md` catalyst 一行（Weather：`query` 449 ms 正常，`read_window`
**打崩 helper**），标的是「待修」。

**为什么没做**：这一轮的 Catalyst 崩溃修复只覆盖了已定位的那一处；这条要重新取证。

**从哪里接手**：`docs/STACKS.md` 实测表 catalyst 行；崩了以后先看崩溃报告的栈顶落在哪个属性读上
（`RW_BATCH_ATTRS` 里的九个子列表属性是第一嫌疑）。

---

## 五、自查里标「未修」的（`docs/SELF-REVIEW.md` §三逐条搬来）

### 14. `desktop_script` 首次触碰一个应用会弹 TCC 面板并抢前台

**为什么没做**：Automation 权限预检这一轮已经做了（NO-FOREGROUND-ROUTES 下一步第 4 条），
但**预检不能消除首次授权时的那次面板**——面板是系统弹的。这一条是「已知代价」，不是遗漏。
**从哪里接手**：`docs/NO-FOREGROUND-ROUTES.md` 实验六；`docs/SELF-REVIEW.md` §三第 1 条。

### 15. `desktop_pointer` 的拖拽不在删除类闸门覆盖内

**为什么没做**：README / DESIGN / 工具描述三处都已如实声明，不算矛盾。缺的是一条对「放下」
成立的判定规则（落点通常没有标签，套用现有词表会让几乎每次正常拖放都弹窗）。没想清就不造。
**从哪里接手**：`helper/main.swift` 的 `destructiveIntent`；`docs/SELF-REVIEW.md` §三第 2 条。

### 16. 没有屏幕录制授权的新 Mac 上，用户可能在设置里找不到宿主

**是什么**：只查 `CGPreflightScreenCaptureAccess`，从不 `CGRequestScreenCaptureAccess`——宿主
可能根本不出现在「屏幕录制」列表里，用户照 README 去设置也找不到它。
**为什么没做**：`screencapture` 子进程会不会替宿主触发登记，**本机已授权、无法验证**，所以没改
代码；只在总览里加了一条说明（没有屏幕录制授权时窗口服务器不给标题）。
**从哪里接手**：`docs/SELF-REVIEW.md` §三第 3 条、§五-3。要一台没授权过的机器才能验。

### 17. `cmdOpen` 按名字解析用 `contains` 兜底

**是什么**：`open "Note"` 可能命中 "Sticky Notes"。
**为什么没做**：已有行为，改了会动测试对名字的假设。只记下。
**从哪里接手**：`helper/main.swift` 的 `cmdOpen`；`docs/SELF-REVIEW.md` §三第 4 条。

### 18. `resolveApp` 每条命令读一次 `config.json`

**为什么没做**：量了一下，量级远低于任何一次 AX 往返，**不值得加缓存**。这条是「已判定不做」，
留着是免得下次有人重新量一遍。
**从哪里接手**：`helper/main.swift` 的 `configAppConsent`；`docs/SELF-REVIEW.md` §三第 5 条。

### 19. WebStorm 的 query 全量耗时没有可信前后对比

见上面第 12 条（同一件事，从性能角度记在 SELF-REVIEW，从栈角度记在 STACKS）。

---

## 六、偶发红（`docs/OPEN-FLAKES.md`）

### 20. Escape 走不到应用（§1）

**是什么**：`takeover` 套件里，Escape 投出去了、经过我们的 tap **没被吞**（`userBlocked` +0）、
fixture 全程在前台，但应用始终没收到。丢在**产品下游**。
**为什么没做**：合计 104 次同条件定向注入一次都没复现（六个假设已逐条实测排除，见 §1 的表——
**排除项是最贵的部分，不要重走**）。断言已经改成测量它自己的主张（被吞计数动一下就红，到达
最多试三次），负载下 5/5 稳，所以不再是红，但**根因仍未知**。
**从哪里接手**：`docs/OPEN-FLAKES.md` §1「下一步」——缺的是「事件离开我们的 tap 之后去了哪」。
在失败那一刻用一个独立的只听不拦的 session tap 记录它有没有再次出现，或者查 fixture 侧
`NSEvent` 本地监视器之前还有没有别的消费者。

### 21. `machineIdle()` 分不清人和自己（§3）

**是什么**：测试里的空闲门槛读原始 HID 空闲计数，而 `aom-hidkey` 注入的是**真实事件类型**，
来源和类型都分辨不出来——上一个套件自己打的事件让下一个套件以为「人回来了」，整段静默不跑。
实测：连续跑 `intercept` 严格隔轮跳过（8/8）；前台竞争下 `takeover` 一轮能跳 10 条。
**为什么没做**：产品侧早解决了同一问题（干扰守卫和「我们自己最后一次注入」比），**harness 没跟上**；
要做对需要产品新开一个「扣掉自己注入之后的空闲」的接口。缓解已到位：`scripts/test.sh` 按套件数
出跳过条数、单独报出来，有跳过时不打印干净的绿。
**从哪里接手**：`helper/main.swift` 的干扰守卫（读它已有的「最后一次自注入」时间戳）+ 一条新的
只读命令；`test/lib.mjs` 的 `waitMachineIdle` / `machineIdle`；`docs/OPEN-FLAKES.md` §3 第 1 条。

### 22. `processIsGone` 把「卡在退出半路」的进程算成活着（§3）

**是什么**：存活判据问内核（`kill(pid, 0)`，`EPERM` 也算在），因为进程表会对活着的进程返回 nil。
代价在另一头：状态为 `UE` 的进程（已在退出流程、卡在不可中断等待）`kill(pid, 0)` 仍返回 0，
被判成「还在」。本机实测存在这种进程（七个，卡了 26 小时），不是理论边角。
**为什么没做**：这个方向的失手是**安全的**——只会让一条记录多留一会儿，不会让闸门放行、也不会
摘掉活着的应用的锁。
**从哪里接手**：`helper/main.swift` 的 `processIsGone`；真要清就要加第二个来源（比对
`proc_pidpath` 与记录里的可执行文件，或给注册项加时效上限）。`docs/OPEN-FLAKES.md` §3 第 3 条。

### 23. 机器上的环境残留（§3）

**是什么**：两类。一是状态目录里出现过 `app_consent.allow: ["aom-fixture"]`——测试 fixture 的名字
被「永久允许」写进真实配置，它**抢在测试缝前面短路整个闸门**（判定顺序 `deny → allow 直接放行 →
会话授权 → 询问`），于是闸门看起来一直是过的，测试缝哪天坏了没人发现。二是机器上挂着 `ppid=1` 的
遗留 `axd`。
**为什么没做**：两处都已清掉，但**没有自动防线**。`UE` 状态的遗留 axd 连 SIGKILL 都无效（见上条），
只能等或重启，这部分本来也修不了。
**从哪里接手**：可做的是一条跑测前置检查——发现真实 `config.json` 里有 fixture 名字（`aom-` 前缀）
就直接红，而不是等人肉眼发现。落在 `scripts/test.sh`。`docs/OPEN-FLAKES.md` §3 第 2 条。

---

## 七、测试

### 24. `test/keyhold.mjs` 第二轮（扣住上限）在特定条件下必 SKIP

**是什么**：用户停在全屏 Space、而 fixture 走两段式激活时，那一轮的翻转守卫会按**边界三**
（人在动就不抢）放行，于是没有可扣的键，用例只能 SKIP（`test/keyhold.mjs` 里
`skipHid("扣住上限 — 这轮的翻转守卫按边界三放行了…")`）。

**为什么没做**：现在的验法**依赖一次真实的前台翻转**，而这台机器上用户是否在全屏 Space、
fixture 激活是几段，都不是套件能控制的。跳过是诚实的（跳过会被 `scripts/test.sh` 单独报出来，
不会伪装成绿），但这条断言因此可能长期没被验过。

**从哪里接手**：`test/keyhold.mjs` 第二轮（第 176–190 行一带）。要的是**一个不依赖真实前台
翻转的验法**——例如让 helper 暴露一条只读的「当前扣住队列长度 / 已丢弃计数」，直接对上限本身
取样，而不是先造一次翻转再看副作用。参考 `docs/OPEN-FLAKES.md` §1 改断言的思路：
**断言要测量它自己的主张**。

---

条目数：24。
