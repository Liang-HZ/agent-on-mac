# 偶发红的账本

跑测里出现过的每一条偶发红，连同它的现场、**已经实测排除**的假设、根因和修法。
**这份文件里没有「查不清」的条目了**——每一条要么修掉了，要么写清了「做不到，因为量到了什么」。
排除项是最贵的部分：重开同一个问题时先读它，不要重走一遍。

规矩：**没有实测证据就不要写因果句**。下面凡是写成结论的都有数据；写成「怀疑」的就还是怀疑。

---

## 1. ~~Escape 走不到应用（takeover）~~ 查清并修掉了（2026-09-06）

**结论：键没有丢，它被派给了别的应用；而投递路径改完之后不再发生。**

现在的判据是**跳过和红都为零**。同条件定向复现 120 次
（`docs/experiments/no-foreground/20260906-escape-loop.mjs`，条件和 `takeover` 那一段逐字相同：
fixture 被托管、键盘阻断开着、fixture 在前台、`aom-listen` 全程挂着、Escape 按用户路径投）：

| | 改之前（120 次） | **改之后（120 次）** |
|---|---|---|
| 到达应用 | 113 | **120** |
| 护栏拒投（什么都没投） | 5 | **0** |
| 没到达 | **2** | **0** |
| 产品吞掉（`userBlocked` 增量） | 0 | **0** |

改之前那两次没到达的分类完全一致——尾部记录器里那一发就在，而系统打算把它派给的是
**Finder**，不是被测应用：

```
1788657271.318 t=10 code=53 flags=0x0 userData=0 target=652 front=Finder
1788657271.333 t=11 code=53 flags=0x0 userData=0 target=652 front=Finder
```

（652 = Finder。`t=10/11` 是 keyDown / keyUp 两发，两发同一个目标。）

### 根因：护栏问错了人，而且投完没有回读

`aom-hidkey --expect-front` 原来查前台用的是 `NSWorkspace.shared.frontmostApplication`。
**这个属性在一个不转 run loop 的进程里是冻住的快照**——实测
（`docs/experiments/no-foreground/20260906-nswatch.swift`，两个自建 fixture 交替 activate，
3 秒里四次真实翻转）：

| | 前台翻转时 `ns` 跟不跟 `ws` |
|---|---|
| 不转 run loop（`aom-hidkey` 就是这样） | **一次都没跟**，两段各 1.2 s / 0.7 s 报着错的应用 |
| 每次读之前转一下 run loop（对照组） | 四次全跟上，逐次一致 |

而**决定 `eventTargetUnixProcessID` 的是 WindowServer**，不是 NSWorkspace 的通知缓存。
护栏问的和派送的不是同一个人。

**一条容易误判的对照**（`docs/experiments/no-foreground/20260906-frontgap.mjs`，60 次切换 ×
3 次读 = 180 次，**零不一致**）：每次**新起一个进程**只读一次，两个口径总是一致——因为快照
是在**第一次访问 `frontmostApplication` 的那一刻**取的，那一刻它是准的。冻住的是**之后**：
同一个进程再读，值不再动。所以「起个进程读一次」这种测法**证明不了**护栏没问题，会把人
引向「NSWorkspace 没毛病」的错结论；要看出来必须在**同一个进程里读第二次**，那正是
`nswatch` 做的事。

### 改了两处，都在注入路径（产品的拦截器一行没动）

1. **护栏改问 WindowServer**：`SLPSGetFrontProcess` → pid，和 `--expect-front` 给的名字对
   pid（名字解析只做一次）。符号拿不到时才退回 NSWorkspace，退回是显式的。
2. **投完回读**：post 之后立刻再问一次前台，不是我们说的那个就以 **3** 退出并打印
   `RETARGET frontmost=… expected=…`；`postUserEvent` 收到 3 或 2（护栏拒投）都重新查前台、
   重新投，上限四次。退出码分工：2 = 什么都没投，3 = 投了但派送目标可能不对。

**为什么只能做到「看得见」而不是「关上」**：`.cghidEventTap` 是会话级的，没有「把**用户路径**
的事件投给某个进程」这种写法——`CGEventPostToPid` 是 agent 通道，用它就不再是在测用户通道了。
所以派送目标由 WindowServer 在 post 之后决定，护栏够不着那一刻。

### 那道缝到底有多宽：1 ms 采样量出来了

`aom-hidkey --trace <文件>` 开一条后台线程，每 1 ms 问一次 WindowServer 认的前台，只记变化；
主线程在 `CHECK` / `FOLD` / `POST-BEGIN` / `POST-END` / `VERIFY` 五个点打标记。典型一轮：

```
0.0420 SAMPLE ws=58494
0.0436 MARK CHECK ok=true ws=58494 wsName=aom-escloop ns=aom-escloop
0.0437 MARK FOLD-BEGIN     0.0446 MARK FOLD-END
0.0446 MARK POST-BEGIN     0.1243 MARK POST-END
0.1245 MARK VERIFY stillOurs=true ws=58494
```

窗口是 **43 ms（检查）→ 124 ms（投完）**，其中共享注入记录那一步只占 0.9 ms
（所以「把它挪到检查之前」省不下什么，没有挪）。**295 次采样下来，这个窗口里
WindowServer 认的前台一次都没有翻过**（WindowServer 口径 120 次 + NSWorkspace 口径 120 次
+ 强制挑衅 55 次）。NSWorkspace 口径那 120 次里唯一一次拒投，两个口径都说前台是 Finder
——也就是前台**真的**已经不是 fixture 了，不是口径分歧。

**为什么强制挑衅也翻不动**：`docs/experiments/no-foreground/20260906-escape-race.mjs` 每一轮在
投 Escape 前一瞬间拉起 `aom-provoke`（起来就 `NSApp.activate(ignoringOtherApps:)`，每 120 ms
一次）。单独跑它 124 ms 就抢到前台并一直握着（`bin/aom-raceprovoke --secs 2` 的日志：
`activate#2 isActive=true frontPid=60659`）；而托管锁立着的时候，**55 轮一次都没抢动**——
这正是会话级闸门（`LSPermittedFrontASNs`）的作用。所以托管期间这道缝的另一半（别的应用
自己跳上来）已经被产品自己挡住了，剩下的只有「被测应用自己掉出前台」。

### 断言现在怎么写

`test/takeover.mjs` 的三种分类**全部照红**。原来有一档跳过（`TARGET-IS-SOMEONE-ELSE` 且被吞
计数为 0），已经删掉——上面那 120 次是它删掉之后的判据。分类逻辑是 `classifyEscape`，落盘的
证据文件里直接写着分类那一行，不让读的人自己推。

**取证机制自己也验过了**（2026-09-06）。测试缝 `AGENT_ON_MAC_TEST_SEAM_EAT_ESCAPE=1`
（`keyTapCallback` 里，只在这个环境变量下存在）人为吞掉一发 Escape，然后跑 takeover：
断言**红了**（不是静默跳过）、证据**落盘了**
（`test/results/escape-not-delivered-2026-09-06T01-17-54-207Z.log`）、
**分类正确**——`NOT-IN-RECORD —— 记录里根本没有这一发。它在产品的 tap 或更早就没了`，
因为我们的 tap 吃掉了它，挂在后面的记录器当然看不见。红的那一行也带着 `派送分类=NOT-IN-RECORD`。

下面是原来的现场与已排除项，保留：**排除项是最贵的部分，不要重走**。

**现场**

```
FAIL Escape passes through the keyboard block
     keys: 0 · 前台=aom-fixture · 被吞计数 +0（产品放行了）
```

`被吞计数` 是锁上的 `userBlocked`，键盘拦截每吞一个键就加一。**+0 意味着产品把 Escape 放行了**——事件投出去了、经过我们的 tap 没被吞、fixture 全程在前台，但应用始终没收到。丢在产品下游。

**复现**：`takeover` 单跑 + 进程启停风暴，约 5 次里 2 次。空载时罕见。

**已实测排除**

| 假设 | 怎么排除的 |
|---|---|
| 注入守卫拒绝了 | 拒绝会走 skip 分支，不是红 |
| 前台在投递**前**被换掉 | 现场记的前台就是 aom-fixture。**注意这条排的是「投递前」——真正发生的是「投递之后、派送之前」，护栏查不到那一刻，见本节开头** |
| 应用收到了但读早了 | 轮询 2.5 秒仍然没有 |
| 注入器进程退太快丢事件 | 54 次定向注入全部到达（空载 + 负载各一组） |
| tap 误吞了 Escape | 锁着键盘 + 风暴下 25/25 都是"看见且没吞" |
| 文本框聚焦让 field editor 吃掉了 | 照 takeover 的前置（聚焦 + agent 打字）重跑，25/25 到达 |

合计 104 次同条件定向注入，一次都没复现。

**断言现在怎么写**：这条断言的主张是「键盘拦截不吃 Escape」，直接测量它的是被吞计数；到达只是旁证。所以注入最多试三次、任一次到达即通过，而**计数只要动过一下就直接红**——那一半没有重试的余地。改完在负载下 5/5 稳。

**下一步（已装，2026-09-05）**：缺的是"事件离开我们的 tap 之后去了哪"，现在下一次红就会自带答案。

`test/fixture/listen.swift` → `bin/aom-listen <秒数> [文件]`：一个**独立的、只听不拦**的会话级 tap，挂在 `.tailAppendEventTap`（排在产品的 tap **后面**），用 `.cgAnnotatedSessionEventTap` 取 `eventTargetUnixProcessID`——系统打算把这一发**派给谁**。`takeover.mjs` 在**投第一发 Escape 之前**起它（tap 记不了过去），失败时把投递前后各 2s 的完整事件流、以及整段记录里所有 `code=53`，落到 `test/results/escape-not-delivered-<时间>.log`；绿的时候一行不留，记录器按 pid 收。

三种结果各指向不同的代码：

| 记录里 | 说明什么 |
|---|---|
| 有这一发，`target` = fixture 的 pid | 事件走到了派送口，丢在**应用侧** |
| 有这一发，`target` 是别人 | **派送口**把它给了别人 |
| 根本没有 | 丢在**产品的 tap 或更早** |

实测记录器本身可用：`aom-hidkey bump` 一发 Shift，日志里两行 `t=12 code=56 … target=652 front=Finder`。

**fixture 侧还有没有别的消费者：查过了，没有**（读代码，不是实测，所以不进上面那张实测表）。`test/fixture/FixtureApp.swift` 只有两个 `NSEvent.addLocalMonitorForEvents`——`[.leftMouseDown, .scrollWheel]` 和只在 `regularMode` 下注册的 `[.keyDown]`，掩码不相交，注册顺序不可能互相吃掉；没有 `NSApplication.sendEvent` 重写、没有 `performKeyEquivalent` 重写、没有自定义 `NSApplication` 子类。

**口径纠一条**：这一发 Escape **不是**按 pid 投的。它走 `postUserEvent("code 53", "aom-fixture")` → `aom-hidkey` → `.cghidEventTap`，是**系统级**注入；护栏是 `--expect-front aom-fixture`（投递那一刻前台不是 fixture 就 exit 2、什么都不投）。本机记忆里「跑测泄露的 Escape 打到 Claude 桌面端」正是这条路——护栏是那次之后才加的。

---

## 2. ~~菜单栏面板报"没有 agent 在操作任何应用"（takeover）~~ 查清并修掉了（2026-09-03）

**现场**

```
FAIL the panel labels the window with its task
     没有 agent 在操作任何应用 ⏎ agent 开始操作时会出现在这里
FAIL each window's submenu says which agent and conversation it came from
SKIP takeover-escape assertions — could not establish the takeover through the menu bar panel
```

面板读出来是空态，而那一刻明明有一个应用被托管着。三条现象同源：面板读不到东西。

**复现**：单跑约 1/3；连续两次全量都撞到。

**已实测排除**

- **不是本轮改动引入的**：在改动之前的提交上单跑，同样 1/3。
- **不是遗留 helper 抢走了面板宿主**：面板由"存活 helper 里 pid 最小的那个"独家绘制，而 `takeover.mjs` 隔离了自己的状态目录，机器上其它 axd 不在它的目录里。

**下一步**：面板内容来自 `SharedState.everything()` 加 `isOwner`。失败时把这两样一起取证——该 helper 有没有把自己发布出去（`agents/<session>.json` 在不在、内容是什么）、`isOwner` 是不是真的为真。二选一就能定位。

**取证钩子已装（2026-09-03，未复现）**：面板重建（`menuNeedsUpdate`）读到空态、而本进程手里还有托管锁或 agent 打开的应用时，往 stderr 写一行 `axd: panel read EMPTY while managing something — self=<文件名>:<absent|N entries> isOwner=… jsonFiles=… lastPayloadBytes=… locks=… opened=…`。helper 的 stderr 是 inherit 的，跑测时直接进 `$LOGDIR/takeover.log`。下次红时先找这一行：`self=…:absent` 是没发布出去，`self=…:0 entries` 是发布时锁已经不在（reaper 那条线），`isOwner=false` 是宿主选举——三种各指向不同的代码。

**复现并抓到了（2026-09-03 合并后跑 FG 套件，用户当时在用机器）**：
`axd: panel read EMPTY while managing something — self=s6729-mtl4wtbc.json:0 entries isOwner=true jsonFiles=3 lastPayloadBytes=384 locks=1 opened=0`
——自己的状态文件在、`isOwner` 为真，但文件里是 **0 条**，而本进程此刻手里有 1 把锁。三条线里落在「发布时锁已经不在」那条：
`publish()` 写文件的那一拍与 `lock()` 之间有窗口，面板恰好在这一拍重建。下一步是在 `lock()` 末尾同步 `publish()` 一次
（而不是等 1.6s 的慢拍），并在 `menuNeedsUpdate` 读到「自己有锁但文件 0 条」时改读内存里的 `locks` 兜底。

**已修（同日）**：`updateTap()`（lock / unlock / 接管翻转都经过它）末尾同步 `shared.publish()`；
`cmdOpen` 记下 agent 打开的 pid 后也发布一次；`menuNeedsUpdate` 在本进程手里有锁或有打开的
应用时先发布再读文件（读写同在主线程，不再有 1.6s 的窗口）。修后 takeover 套件复跑
`0 failure(s), 0 skipped`，取证行没有再出现。

顺带核过一条本来可能的嫌疑：`publish()` 用 `replaceItemAt` 原子落盘，目标文件不存在时它也成功（定向实测两次，文件都在、tmp 都被收走），所以「第一次发布落不了盘」不成立。

---

## 3. 已经量到、但没有修的

### ~~`machineIdle()` 分不清人和自己~~ 已修（2026-09-05）

测试里的空闲门槛读的是原始 HID 空闲计数，而 `aom-hidkey` 注入的是**真实事件类型**，来源和类型都分辨不出来。于是上一个套件自己打的合成事件，会让下一个套件以为"人回来了"，整段用例静默不跑。实测：连续跑 `intercept` 严格隔轮跳过（8/8）；前台竞争下 `takeover` 一轮能跳 10 条。

产品侧早就解决了同一个问题——干扰守卫会和"我们自己最后一次注入"比，而不是只读计数器。**修法是把那条记录从进程内存挪到跨进程共享的一份**（两个二进制都写、都读），判据一字不改：

```
inputAt = now − hidSeconds
inputAt > at + 0.25  → 这一发不是我们投的 → humanAt = inputAt
否则                  → 看不穿自己的事件   → humanAt 沿用上一次的值
```

- `helper/main.swift` 的 `InjectMarker`（`noteOwnInjection()` 里折叠，节流 100ms），记录在 `~/.agent-on-mac/last-inject.json`（0600，只有两个时间戳）。**路径不跟 `AGENT_ON_MAC_STATE_DIR` 走**：套件会隔离自己的状态目录，而要解决的正是跨套件的串味。
- `health` 新增只读的 `idle: {hidSeconds, sinceSelfInjectSeconds, userIdleSeconds}`。
- `aom-hidkey` 是同一份记录的另一个写者与读者，新增 `useridle`。
- `test/lib/client.mjs` 的 `machineIdle()` 改读 `useridle`（`waitMachineIdle` 走同一条），并导出 `userIdleSeconds()`。

**没有任何闸门读它**——产品的 `humanActiveRecently` 仍然只用进程内的 `lastOwnInjection`，所以这份文件被谁改了也不会让闸门放行；记录缺失时 `useridle` 退化成 `idle`，失守方向是"多跳过"。

实测：`aom-hidkey nudge` 之后 `idle=1.1s`（原始计数被自己顶到 0）而 `useridle=84.7s`，三秒后 `4.1 / 87.7`；helper 侧同一时刻 `{"hidSeconds":72.7,"sinceSelfInjectSeconds":72.7,"userIdleSeconds":156.3}`。

缓解措施保留：`scripts/test.sh` 按套件数出跳过条数、单独报出来，并且**有跳过时不打印干净的绿**。一次什么都没验的全绿比一条红危险得多。

### 机器上的环境残留

**两条都有跑测前置检查了（`scripts/test.sh` PREFLIGHT 第 4、5 段，2026-09-05）**：真实 `config.json` 里出现 `aom-` 前缀的条目 → 打印命中的键路径和为什么危险，`exit 4`，什么都不跑（只报不改，配置属于用户）；`ppid=1` 的遗留 `axd` / `aom-*` → 列出来并带进程状态，**不阻断**（`UE` 那种本来就杀不掉，拦着不跑等于永远不跑）。

- 状态目录里留下过一条 `app_consent.allow: ["aom-fixture"]`（测试 fixture 的名字被"永久允许"写进了真实配置）。同意闸门的判定顺序是 `deny → allow 直接放行 → 会话授权 → 询问（测试缝在这一层）`，所以这样一条 allow **抢在测试缝前面短路整个闸门**：闸门看起来一直是过的，而测试缝哪天坏了不会有人发现。已清除；日后再看到同名条目，按同样的理由清掉。

- 机器上可能挂着 `ppid=1` 的遗留 `axd`。它们参与共享注册表和面板宿主选举，跑测前值得清掉——但**未必杀得掉**：本机那七个的进程状态是 `UE`（`E`=已在退出流程中，`U`=卡在不可中断的内核等待），SIGKILL 对这种状态无效，只能等阻塞的内核调用释放或重启。这种状态下它们不再执行代码，装不了事件 tap、画不了面板、写不了文件。

### ~~fixture 在挑衅风暴期间偶发无痕自退~~ 查清并修掉了（2026-09-05）

三次里两次、没有崩溃报告、"是 exit 不是信号"。根因是**两条 harness 侧的路**，
都在 `docs/MATRIX-notes.md` 第八节里带证据展开，这里只留判据：

| 路 | 抓到的那一行 | 修在哪 |
|---|---|---|
| `test/matrix.mjs` 的 `killStaleFixtures()` 按名字扫 `aom-mx-*` 并 SIGTERM——把 `matrix-guard` 正在托管的那个也扫了 | fixture 在风暴第 7 秒 `SIGNAL 15`，同一分钟 matrix 的 `aom-cover` / `aom-mx-electron` 出现在采样器时间线上 | 判据加第三条：**`ppid == 1`**（没人认领）才算残留。名字对、路径对都不够 |
| 同名实例互撞：`exitIfAnotherInstanceIsRunning()` 等 4 秒后 `exit(3)`，没有信号、没有 `.ips` | `FIXTURE_ALREADY_RUNNING aom-mx-appkit pid(s) 74922` 紧跟 `ATEXIT` | `matrix-guard` 开跑前收孤儿、收工时按 pid 收自己那个、起来就退时直接报「多半是撞名」 |

「无痕」这一半是 `stdio: "ignore"`：fixture 自己留的话谁也收不到。现在
`matrix-guard` 把它的 stderr 收进 `test/results/matrix-guard-fixture-<date>.log`，
fixture 里有 `ExitTrace`（atexit + 十个信号 + `applicationShouldTerminate` /
`applicationWillTerminate` 各一行）。断言：`B_hold_storm` 断言 fixture 活到 60 秒风暴结束。

### ~~舞台建出来只有 1600×900~~ 查清并修掉了（2026-09-05）

`test/stage.mjs` 两条红（`bounds are the requested 1920x1080`、
`screenshot {stage:true} returns the whole stage display`）一直被当成环境红。根因不是环境：
WindowServer 按**显示器身份**（vendor/product/serial → UUID）把上次的尺寸记在
`/Library/Preferences/com.apple.windowserver.displays.plist` 里，下次同一身份出现就照
记忆恢复，压过我们提供的那唯一一个模式；那条 1600×900 的记忆是 09:22 的舞台实验
（`20260905-stagehost.m`，同一个 `serial=1`）留下的。A/B 与修法见
`docs/NO-FOREGROUND-ROUTES.md` 的「舞台被压到 1600×900」一节。

### 会话级闸门可以被另一个 helper 的宿主整张盖掉

`LSPermittedFrontASNs` 是**登录会话级**的一份东西，而机器上可以同时跑好几个 helper。
后写的赢，而先写的那个宿主的 `lastWritten` 还记着「我写过了」，于是**再也不会重写**——
它的闸门就此永久失效，status 里没有任何异样。

实测（2026-09-05 15:49，60s 风暴）：另一个会话在 t=18.7s 后台拉起 Postman（`open` 会
freeze 名单，快照里含着我们被托管的 fixture），t=20.8s fixture 上前台并**待满余下 42 秒**。

**已修**：宿主每一拍多问一句「被我挡住的那个 pid 此刻在不在名单里」
（`LSFrontGateSyms.anyPermitted`，就是 `permfront has <pid>` 那条判据）。在 = 名单已经
不是我们写的那张了，无条件重写并留一行 `{"op":"relist"}`。判据用「被挡的 pid 在不在」
而不是「条目数变了没有」：条目数会因为任何应用启停而变，而这一条直接就是失效本身。

**另一半也修了（2026-09-05 晚）**：两个 helper 各挡各的目标时原本会互相重写，谁也压不住谁——
闸门变成一个大约各占一半时间的开合。修法是一个跨进程的协调点，形状就是那句
「名单 = 所有应用 − 所有 helper 的 blocked 的并集」：

- `~/.agent-on-mac/front-gate/hosts.json`（目录 0700、文件 0600），每个闸门宿主一条
  `{helper, blocked[], at}`。路径**固定在 home 下**，不跟 `AGENT_ON_MAC_STATE_DIR` 走——
  套件和不同的 agent 会话会隔离自己的状态目录，而要协调的恰恰是那一份跨目录的共享物。
- 每一次读改写都在 `flock(LOCK_EX)` 里。两个宿主的 50ms 拍子必然重叠，
  read-modify-write 不加锁丢掉的正是「谁在挡谁」。
- 宿主每拍写名单前先 `publish(blocked:)`，拿回并集；`permit = 所有应用 − 并集 + 用户前台`。
  冻结（启动窗口期）的快照也要减掉并集，否则原样写下去就把别人的闸门掀了。
- **死条目要剔除**，否则一个被 kill -9 的 helper 会让它挡的 pid 永远进不了名单（用户切不动
  那个应用，没有任何界面提示）。两条判据：宿主 pid 已经不在（立刻），或心跳超过 3s。
- 撤闸走 `standDown()`：先退出登记，**其余存活宿主的并集为空才真的清名单**；不空就把
  名单留给他们（他们下一拍 ≤50ms 重算）。

`hijacked`（名单被别人整张盖掉）的判据也从「自己挡的 pid」改成「并集里的 pid」，
日志里多一个 `union` 字段。

**验收**（`test/frontgate.mjs` 第八节，两个独立 helper / 各自隔离的状态目录 / 各托管一个
挑衅 fixture）见该节的实测数据。

**「多清一次」那条残留：2026-09-06 查清，判定保持。** 兜底 ①、`releaseImmediately()`、
`standDown()` 三处都**无条件整张清**，会把别人的名单也掀掉 ≤50ms（等他的宿主靠 `hijacked`
重写回来）。两条替代路都试过、都不留：

1. **增量键不起作用。** `_kLSAddToPermittedFrontASNsArrayKey` /
   `_kLSRemoveFromPermittedFrontASNsArrayKey` 在本机 macOS 14.5 上符号都在、调用都返回 `noErr`，
   但名单一点没变：`block <pid>` 立起 82 条之后 `add <pid>` 返回 0 / 0.69 ms，回读仍是
   `count=82 in=0`；`remove` 返回 0 / 0.81 ms，`count=84` 一条没少。
2. **整张重写成「别人那一份」写得成，但换来名单残留。** 实现过、跑过，当场红在
   `draw.io 收工后: count=131 hosts.json={"49669":{"blocked":[49671],"helper":49668}}`——
   一个还登记着的同伴让名单立在那儿。而名单残留 = 用户切不动应用且没有任何界面提示，
   是这一整块里唯一的安全关键；换到的好处只有那 ≤50ms。

**另外量出来一件更要紧的事**（`test/frontgate.mjs` 第 8a 段，1ms 采样器从 `hold` 之前就起）：
真正的缝不在「两张闸收敛」那一段，而在它**前面**——从 `hold` 返回到名单第一次非空
（**立闸延迟**）那段里**一张闸门都没有**，只有 FrontGuard 兜着，而对一个每 300ms 抢一次前台的
应用，FrontGuard 按「拉锯就停手」的边界会先放弃。5 轮里 3–4 轮挑衅 fixture 在这段占到过前台，
单次最长 269 ms。**已修**：`FrontGate.engageNow()`，`hold` 一返回立刻对一次账，不等对账线程
下一拍（100ms）。改后立闸延迟 55–270 ms（中位 < 120 ms），收敛窗口 0–70 ms，两条都进了断言
（≤400 ms / ≤150 ms）。

### ~~`intercept` 四条一起红、`userBlocked` 是 undefined~~ 是我自己改出来的（2026-09-05）

**现场**（全量第六遍）：

```
FAIL 用户的点击被记到账上  — {…,"frontmost":true,…}   ← 没有 userBlocked / hintsShown
FAIL 而且明确告诉 agent 该做什么，而不是只给个数字
FAIL 屏幕上真的浮出了一句话，指向「接管」  — ["  ⏸  接管 / Take over  "]
FAIL 连点：次数照记，但两秒内只喊一遍  — {"posted":4}
```

`frontmost` 是 true、点击也确实投出去了（posted 4），但一次都没被遮罩挡下。

**根因是同一天早些时候我自己的改动**：为了不再撞上「一次 activate 不够」，
把 `activate + sleep(1200)` 换成了重试循环——而循环**最快 400ms 就跳出**（第一轮就拿到了
前台）。原来那 1.2 秒里有一段是给遮罩落位的，合成的点击于是赶在遮罩之前落到了 fixture
自己身上。**改一处等待的时长，等于改了另一件事的前提**。

**修法**：循环之后补回落位时间（`if (拿到前台) await sleep(900)`），总时长回到 1.2 秒上下。
单跑复验 `all passed`。

---

### ~~`keyhold` 的上限那一轮要先造出一次真实的前台翻转~~ 换成写钩子（2026-09-06）

**残留的是这个**：上限断言原来要求守卫真的决定还回一次（`beginRestore` 只在那一刻发布），
而用户停在全屏 Space、fixture 走两段式激活时，翻转守卫按边界三（人在动就不抢）放行，
那一轮就没有可扣的键，只能 SKIP；「最多试三次」只是把撞运气重复三遍。

**改法**：写钩子 `test_hold_keys{pid,ms}`（`AGENT_ON_MAC_TEST_HOOKS=1` 才在，MCP 面上没有
这个名字）直接把 `HeldKeys` 置成扣住态若干毫秒，到点自己松手。上限是这个类**自己的**主张，
不该靠另一层的偶发状态才验得到。扣住态下 tap 对每一发键都 `return nil`（吞掉），所以那一串
Shift **到不了任何应用**，也就不需要前台护栏——`postInertShifts` 在参数上把「只投 Shift」挡死
（Shift 单独按下抬起在任何应用里都不做任何事；历史上那次事故的关键正是 Escape 有语义）。

**踩到两处**，都记下来：
- 只挡住 `abandon` 不够。守卫每 1ms 一拍，看见被保护的 pid 在前台却不还回就 `abandon`；
  但还回**落地**走的是 `endRestore`，它同样清空队列并把 `holdingPid` 置回 -1。
  两处都要在钩子的窗口内让路，实测才从 `queued=0 droppedTotal=66` 变成 `queued=64`。
- 窗口要装得下整条时间线（进程启动 50–80ms + 66 个键约 70ms + 取样）。400ms 不够，
  钩子的定时器先到点，取样读到 `queued=0`——报出来像「产品没扣住」，其实是仪器晚了一拍。

**结果**：`queued=64` 恰好是上限、`droppedTotal` 只多 2（超额的那两个）、
tap 侧 `heldKey=66`（全看见了）。`keyhold` 单跑 12 条、**0 跳过**。

---

### ~~`keyhold` 的「扣住的正好是上限 64 个」偶发变红~~ 整串没落进窗口（2026-09-06）

**现场**（全量第十一遍）：

```
FAIL tap 把这一串全看见了（塞了 66 个）  — {"replayPassed":57,"heldKey":57}
FAIL 扣住的正好是上限 64 个，多出来的丢弃计数  — held(本轮)=57 dropped=0 cap=64
```

**根因**：`aom-hidkey burst 66` 在一个进程里投 66 个 Shift，而还回窗口只有 250 ms
（上限 280 ms，再长会切走全屏用户的 Space，见 NO-FOREGROUND-ROUTES 实验四）。
机器忙的时候尾巴落在窗口之后——那 9 个键**根本没交给产品**。产品收到 57 个、扣了 57、
丢了 0，**这是正确行为**；把仪器没投进去的键算到产品头上才是错的。

**修法**：「整串落在窗口里」是这条断言的**前提**，不是断言本身。
`delta.heldKey < cap+2` 时按「这一轮没造出前提」重试（和「没造出还回窗口」同一条路，
最多三次），三次都不成才跳过并带上实测数字。落进去的那一轮，断言一字未改。

---

### ~~`intercept` 的「屏幕上真的浮出了一句话」读回空数组~~ 按名字寻址了别人的 helper（2026-09-05）

**现场**（全量第九遍）：

```
FAIL 屏幕上真的浮出了一句话，指向「接管」  — []
```

空数组里连一直在的那颗「接管」按钮都没有——也就是那一刻 axd 的窗口**整个**读不到。

**根因**：`hintNodes()` 写的是 `desktop_query {app:"axd", scope:"app"}`。**`axd` 这个名字
在这台机器上有歧义**：可以同时跑好几个 helper（别的 agent 会话一个、`~/.agent-on-mac/
runtime/bin/axd` 一个），名字解析拿到的是进程表先给出来的那一个。读到别人的 helper，
它身上本来就没有覆盖层，于是空数组。

**这和今天那条「按名字 pkill 会打死别的会话」是同一类错**：按名字寻址别人的进程。

**2026-09-06 又撞了一次，这次是 fixture 的名字。** 这一轮的定向复现脚本直接拉起
`bin/aom-fixture`，机器上于是同时有两个同名实例；另一个会话跑 `reach` 时红了两次——
它的 `const APP = { app: "aom-fixture" }` 拿到的是进程表先给出来的那一个。两件事一起改了：
① 实验 / 复现脚本用独立可执行名（`aom-escloop` / `aom-contloop`），不和 `test/fixture` 里
任何一个正式名字重合；② `reach` / `bgpointer` / `destructive` / `e2e-controls` / `appconsent` /
`efficiency` / `focus` / `intercept` 八个套件的 `const APP` 改成 `{ pid: fixture.pid }`——
按**自己 spawn 的 pid** 寻址。仍然用名字的地方是语义上就要名字的：
`aom-hidkey --expect-front <名字>`、菜单栏 fixture 的 `press`、按名字写的 `app_consent` 配置。

**取证**：机器上确实另有一个 `~/.agent-on-mac/runtime/bin/axd`（pid 16402，别的会话的）时，
单跑 `node test/intercept.mjs` **连续两次**读回 `[]`；改成按**自己的** helper pid
（`desktop_app {op:"status"}` 的 `pid`）之后同一环境下 `all passed`。
`test/continuity.mjs` 里新加的取证查询一并改成按 pid。全仓 `grep 'app: "axd"'` 只剩注释。

**顺带**：这一条的判据也从「读一次」改成「等它出现，上限 4 秒」——提示是点击被挡下之后
异步画上去的。

---

### ~~`continuity` 的覆盖层在全量里偶发不回来~~ 定向复现 60 次没再现，两条路径各加了一条确定性断言（2026-09-06）

**定向复现**（`docs/experiments/no-foreground/20260906-continuity-loop.mjs`）：把重启段循环
**60 次**，全程配负载（4 根 CPU 火 + 一条进程启停风暴，负载进程**按 pid 收**、不留空转）。
每轮：`hold` → 菜单栏按「接管」→ 杀掉 MCP server → 起新的 → fixture 自己上前台 → 等覆盖层回来。

**60/60 干净。** 覆盖层回来的耗时 **min 452 / 中位 485 / max 658 ms**；helper 自己的窗口数
**每一轮都恰好是 2**（scrim + chip）。所以它在这台机器上、这个形状的负载下不可复现——
和之前「单跑 10 次 + 进程启停风暴下 4 次都干净」一致。

**这一轮真正的交付是两条确定性断言**（`test/continuity.mjs`）。原来只有一条读 `lock_status`
的断言，而它把两件事压成了同一个答案：覆盖层的窗口**没建出来**，和建了但**没被发布**。
这两种指向完全不同的代码（`restoreLocks` → `overlays.lock()` vs `overlays.updateTap()` /
`SharedState.publish`），只看 `lock_status` 分不开——那正是这条红两次都没能定因的原因。现在
多一条：**按 pid** 问一次窗口服务器，`desktop_app {op:"windows", pid:<自己那个 helper>}`
至少 1 扇窗。红了的话两条的组合直接说出是哪一层。

**顺带记一条产品行为**（复现脚本第一版被它绊住）：一轮结束时应用停在「用户接管」态，
下一轮的 `hold` 会被 `takeover_by_user` 拒——`release` 在接管期间同样被拒。这是设计：
要继续得显式 `hold {reclaim:true}`。

---

### ~~覆盖层的 `chip`/`scrim` 偶发读回 `undefined`~~ 是读早了（2026-09-05）

**两次现场，同一个形状**——`locks[0]` 里 `frontmost` 已经是 true，而 `chip`/`scrim` 还没出现：

```
（全量第五遍，takeover）
FAIL scrim follows the window when it moves（AX 位置写入，确定性路径）
     scrim=undefined window=[110,340,560,668] start=[40,290,560,668]

（全量第七遍，continuity）
FAIL the overlay is back on screen, so the user can still see and revoke it
     locks=[{"frontmost":true,"keyboard":true,"pid":86227,"mode":"user",…}]   ← 没有 chip / scrim
```

**根因是两处判据都在「等错的东西」**：覆盖层那两扇窗是在**前台翻转之后**（continuity）、
或**窗口移动完成之后**（takeover）由 helper 重排并发布的，而两处一个是「等到 frontmost
为真就往下走」、一个是「睡 900ms 再读一次」。等到的那一刻覆盖层还没publish。

**修法**：等的东西改成断言本身要的那几样，不是它的前置条件。
`continuity` 的轮询条件从 `frontmost` 改成 `frontmost && chip && scrim`；
`takeover` 那一段从「睡 900ms 读一次」改成轮询「遮罩的位置等于窗口的新位置」（上限 4 秒）。
两处都保留原来的上限，所以覆盖层真的没出来时照样红。

---

### ~~整跑卡死在两个套件之间，没有任何报错~~ 查清并修掉了（2026-09-05）

**现场**（全量第四遍）：`takeover` 打完 `0 failure(s), 0 skipped` 之后，整跑停住三分多钟，
`=== tapstall ===` 一直没出现。`scripts/test.sh` 的子进程只剩一个 `tee`。

**取证**：

```
axd 50821 ppid=1  ← 孤儿 helper（本检出的 bin/axd）
axd 50821 fd 2 → PIPE 0xb40018cefeff4bc2
tee 50575 fd 0 → PIPE 0xcef3efef6a335402   ← 同一根管子的两端
```

`tee` 要等**写端全部关闭**才收到 EOF；helper 是以 `stdio[2]="inherit"` 起的，继承的正是
那根管子的写端。一个活过自己套件的 helper 于是把整跑锁死，而且完全静默。
`kill -TERM 50821` **没有反应**；`kill -9` 之后 `tee` 立刻 EOF、整跑继续。

**两条根因，各修各的**：

1. **helper 对 SIGTERM 没反应**。`helper/main.swift` 的信号处理器里三件收尾
   （`frontGate.releaseImmediately()` 分配 CFArray、`stage.retire()` / `shared.retire()`
   取锁写文件）**一件都不是 async-signal-safe**：被打断的线程正握着 malloc 锁时，
   收尾就死锁在处理器里，进程既不退出、键盘 tap 也还装着——README 里「杀掉 helper 就能
   拿回键盘」那句话当场作废。
   **修法**：处理器开头 `signal(SIGALRM, SIG_DFL); alarm(2)`（两个都 async-signal-safe），
   收尾自带 2 秒时限，做不完由内核收尾。闸门宿主的处理器同样加了一份。
   实测修后：`kill -TERM` 之后 **0.28 s** 退出（正常路径没有变慢）。
   **说清楚边界**：这条改动**没有**证明死锁本身消失了——它只保证「收尾卡住」不再能让进程活着。

   **2026-09-06：收尾本身也改成 async-signal-safe 了**，`alarm(2)` 从「唯一的保证」退回
   「最后一道」。处理器里现在**只有** `write(2)` / `unlink(2)` / `_exit(2)`：
   - **闸门**：不在处理器里调 LaunchServices，而是往闸门宿主的管道里 `write(2)` 一行 `release`
     （裸 fd 存在文件级的 `frontGateHostWriteFd`，`FileHandle.write` 不是 async-signal-safe）。
     名单的每一次写入本来就由宿主做，撤闸也归它，50ms 一拍；宿主已经不在时还有它自己的
     「父进程没了」兜底和下次启动的兜底 ①。
   - **共享状态文件**：路径预先 `strdup` 进一块定长扁平缓冲（`sigSafeSetPaths`，`publish()`
     每次刷新），处理器里只 `unlink`。**不能**从处理器里读 Swift 的 `[String]` 或 `URL`——那会碰 ARC。
   - **舞台**：搬回窗口在处理器里做不了（AX 往返、取锁），改由「舞台宿主是子进程」这条既有
     性质承担：helper 一走它就走，虚拟显示器随之消失（实测 302ms），窗口由系统重新安置。
     **代价说清楚**：信号退出时窗口不再被搬回原来的 frame。正常退出路径（`atexit`）照旧搬。

   **实测（malloc 压力下连发 SIGTERM）**：`docs/experiments/no-foreground/20260906-sigterm-pressure.mjs`
   ——每轮起一个 helper，不等回话地连发 `overview` / `apps`（这个进程里最重的分配路径），
   随机时刻 SIGTERM，量退出时间、名单、状态文件。两跑共 **350 次**：

   | | 200 次那跑 | 150 次那跑 |
   |---|---|---|
   | 退出时间 | min 9 / p50 11 / p90 12 / p99 12 / max 13 ms | min 9 / p50 11 / p90 11 / p99 27 / max 111 ms |
   | 6 秒内没退出 | 0 | 0 |
   | 1 秒内名单没清干净 | 1 | 0 |
   | 处理器漏掉的状态文件 | 0 | 0 |

   那 1 次名单没清干净的没抓到现场（第二跑加了取证之后 150 次一次都没再出现），所以只报数字，
   不写因果。名单归宿主清（helper 的处理器只写一行 `release`），宿主一拍 50ms。

2. **跑测脚本不该依赖「谁都不再握着那个 fd」**。`node … 2>&1 | tee "$LOGDIR/$suite.log"`
   改成 `node … > "$LOGDIR/$suite.log" 2>&1` 再 `cat`：等的是 node 自己的退出码，
   谁继承了那个描述符都不影响。代价是单个套件的输出要等它跑完才出现（每个 ≤2 分钟）。
   顺带也不再需要 `pipefail` 那一段绕路。

---

### ~~「前台翻转 0 / 键盘焦点离开 0」偶发变红~~ 判据本身太宽（2026-09-05）

两次撞到，同一个形状：**别的应用**（不是被测的那个）动了，被记成产品失守。

**现场二**（全量第五遍，draw.io 段与两个 helper 段）：

```
FAIL draw.io: 后台拉起时前台翻转 0  — frontLeaves=1 awayMs=3395.3
    10.6353 keyfocus 652 Finder -> 10775 Google Chrome
    10.6368 front    652 Finder -> 10775 Google Chrome
FAIL 两个 helper 风暴 30s：两个 fixture 都 0 次上前台  — frontLeaves=1 awayMs=2561.6
```

pid 10775 是**用户自己的 Chrome**：`ps -o lstart=` 读回 `Wed Sep 2 14:56:40`（三天前），
`ppid=1`、命令行没有任何参数——不是跑测起的那个独立 profile 实例。它自己上了前台并待到
采样结束。被测的 draw.io（59957）和两个挑衅 fixture（60980/60981）一次都没上前台。

**现场一**（全量第四遍，frontgate 第一节与第二节各一条）：

```
FAIL 挑衅 60s：键盘焦点离开 0  — keyFocusLeaves=1
    27.2139 keyfocus 652 Finder -> 49978 Claude
FAIL Obsidian: 键盘焦点离开 0  — keyFocusLeaves=1
     6.0703 keyfocus 652 Finder -> 49978 Claude
```

同一段里 `frontLeaves=0 awayTotalMs=0 spaceFlips=0 cursorMaxPx=0`，`useridle` 913 s
（人没回来）。**键盘焦点去的是 Claude（pid 49978），不是被挡的那个 fixture。**

**根因是判据太宽，不是产品**：闸门管的是 `SetFrontProcess`，它按设计允许**除了被挡的
那一个之外**的所有应用上前台、拿焦点（名单的形状就是「所有应用 − 被挡的」）。
数「键盘焦点变了几次」会把「用户自己的应用拿了一次焦点」报成红——说的是「别的应用动了」，
不是「被挡的抢到了」。

**修法**：采样器的时间线里本来就有去向（`keyfocus <pid> … -> <pid> …` 与
`front <pid> … -> <pid> …`），解析出来，断言改成「**前台 / 键盘焦点一次都没落到那个 pid 上**」；
确实变过而去向不是被测的那个时，打一行 `[记录]` 而不是红。三段都改（挑衅段、open 段、
两个 helper 段），`selfActivationSuppressed 与采样一致` 的对照也跟着换成「前台有没有落到
它身上」——那本账说的就是这个应用自己。
判据没有放宽：被挡的应用一旦拿到前台或键盘焦点仍然直接红；`frontLeaves` / `awayTotalMs`
照旧打出来，只是不再单独作为红的判据。

---

### ~~「撤闸在产品一拍之内」偶发越界~~ 是仪器的账没算全（2026-09-05）

**现场**：`frontgate` 第五节

```
FAIL 撤闸在产品一拍之内（≤238ms = 100 对账 + 50 宿主 + 60 注入器收尾 + 8 一次读 + 20 余量）  — 245ms
```

**排除的假设**：跨 helper 协调点（`GateRegistry`）在撤闸前多了一次带 flock 的读—改—写。
A/B 实测（同一台机器空载，各 10 次「用户动手 → 名单撤掉」）：

| | 中位 | 最大 | 越界 |
|---|---|---|---|
| 先记账后清名单（原） | 175 ms | 291 ms | 2/10 |
| 先清名单后记账（改后） | 166 ms | 271 ms | 1/10 |

**几乎没差**——所以那不是根因。顺序仍然改了，但理由是不变量本身（安全关键的动作前面
不该排任何簿记），不是性能；`standDown()` 的注释里如实这么写。

**根因**：预算里 `注入器收尾 60ms` 这一项算少了。`postUserEvent` 是 `execSync`，
那段墙钟里包着 `aom-hidkey` 的**整个进程**——起停 + 投递 + 60ms 收尾等待——而事件是在
中间某一刻才真的进 HID 流。实测本机 10 次 `aom-hidkey nudge`：**110–120 ms**；
对照 `aom-hidkey idle`（只起停、不投）**10 ms**。于是仪器自己的 50–60 ms 被记成了产品的延迟。

**修法**：预算里的两项仪器开销都**现场量**，不写死——`postMs`（注入器整个进程的墙钟）
和 `readMs`（permfront 读一次名单）。新预算 ≈ 301 ms，20 次采样的最大值 291 ms 落在里面。
判据本身没有放宽：产品那两拍仍然是 100 + 50。

---

### 被托管的应用**不会自己留在前台**——前台类套件的前置条件因此会静默失效

**现场（2026-09-05 第一遍全量）**：8 条跳过里有 7 条同源，措辞各不相同但说的是同一件事——

```
SKIP an ordinary key is still blocked right after Escape passed - guard refused
SKIP a Cmd- menu shortcut is blocked as well - guard refused (front changed)
SKIP the block survives sustained main-thread churn - guard refused on every post
SKIP long-stall assertion — the fixture lost the front
SKIP 拦截提示用例 — fixture 没能拿到前台（现在是 Finder）
SKIP 扣住—重放 — 前置条件没成立（fixture 没上前台）
SKIP 扣住条数上限 — 三次都没造出还回窗口（最后一次：fixture 没上前台）
```

**根因（两条，都是产品按设计在工作）**：

1. `noteAgentActivation` 的窗口是 **2 秒**（`helper/main.swift`）。`desktop_app activate`
   之后超过 2 秒，毫秒级守卫就不再把「被托管的应用在前台」当成 agent 要的，于是把前台
   还给用户的应用。**要前台的用例必须在每一段开始前重新要一次**，不能靠开头那一次撑到底。
2. 闸门（`LSPermittedFrontASNs`）让**应用自抢前台**这件事根本不成立。靠
   `fixture.kill(SIGUSR1)` 制造一次自抢的套件（`keyhold`，和 `focus` 同一层）在闸门下
   永远造不出还回窗口。

**已修**：

| 套件 | 改法 |
|---|---|
| `takeover` | 投完 Escape（一个真的 HID 事件，会把守卫的边界三打开 1.2s）之后先 `waitFront()` 再投后面两发 |
| `tapstall` | 抽出 `ensureFront()`，churn 段与 long-stall 段各重新要一次前台 |
| `intercept` | 单次 activate + sleep 改成重试循环；节流窗那 2.2 秒之后再要一次 |
| `keyhold` | 整套跑在 `AGENT_ON_MAC_TEST_FRONT_GATE=off` 下，理由与 `focus` 逐字相同（它测的就是守卫的还回窗口，闸门立着时那件事压根不发生）。**上限那一轮 2026-09-06 起不再依赖翻转**：写钩子 `test_hold_keys{pid,ms}` 直接把 `HeldKeys` 置成扣住态，见下 |

修后单跑：keyhold **0 跳过**（原 2）、takeover **0 跳过**（原 2）、intercept **0 跳过**（原 1）。

**最后那一条也解了（2026-09-06），`tapstall` 现在 0 跳过。** 它原来要的是「helper 主线程
被堵 4.5 秒、在第 2.8 秒投一发真键，看它落没落进 fixture 的输入框」——那一刻距最后一次
activate 已经 2.8 秒 > 2 秒的窗口，守卫早把前台还回去了，`--expect-front` 于是拒投；
堵着的正是同一个 helper，堵塞期间没法再要一次前台。三次实测都稳定跳过。

**改法是「不看副作用，直接问产品自己」**：新的只读钩子 `test_tap_decide`
（`AGENT_ON_MAC_TEST_HOOKS=1` 才在）构造一发 keyDown，走一遍**真正的 tap 回调**
（`keyTapCallback`），返回它会不会吞——**不投递到任何地方**。走回调本身而不是把判据抄一遍：
抄一遍就成了两份会走形的规则，走形的那一半正好是「跑测说没事、产品在吞」。

**前台在这条断言里只用来建立前置条件**，这一点要说准：`publishBlockSnapshot` 只在被锁的
应用就是前台时才把 `blockedPid` 填进快照。填好之后 `shouldSuppressKey` 读的只有那份快照
（有没有 `blockedPid`、快照新不新鲜），**跟那一刻谁在前台无关**——而要验的正是「快照过期之后
自己松开」，那发生在堵塞中途。

断言从一条变成三条：前提（新鲜时会吞）→ 堵过 2 秒新鲜期（`swallowed:false && snapshotAgeMs>=2000`）
→ **堵完之后自己恢复**。第三条是新加的：原来到「松开」就结束了，于是「松开之后再也不阻断」
和「松开之后恢复」是同一个绿，而前者是把整层保护关掉。单跑 8 条、0 失败、**0 跳过**。

---

### ~~`matrix` 在「后台安全」名单里，却把用户的应用留在前台 86 秒~~ 查清并修掉了（2026-09-06）

**没有红，也没有跳过——这一条是靠 100ms 前台采样器量出来的。** 一遍全量里前台离开用户那个
应用 23.0%，其中 **86.0 s 是企业微信**，而 `matrix` 是 `scripts/test.sh` 里 `BG_SUITES` 的一员，
那张名单的承诺是「这里面没有任何一个会占前台」。

矩阵自己的每格采样列早就把现场写出来了，只是没人把它和名单对起来看：

```
flutter  stage_move_back  4322ms  front:1翻/4322ms离开→WeCom
catalyst read_window       423ms  front:0翻/423ms离开→WeCom     ← 之后每一格都还停在 WeCom
吞键探针：注入 0 发 F16（前台 企业微信），只听 tap 收到 0 个
```

**两层根因，分开写**：

1. **那次翻转本身去不掉**（macOS 的性质）：被测应用停在自己的**原生全屏 Space** 上时，
   `stage_move` 必然带一次 Space 切换——`AXFullScreen = false` 在非当前 Space 上直接以
   **-25205（`settable:false`）** 失败，只能先把它那个 Space 切成当前的；搬回去重新进全屏
   又把那个 Space 切回来。这几秒里用户那个应用必然在前台。
2. **去得掉的是「一直待着」**：`restoreBaselineFront()` 原来只在 fixture 那几栈的循环里调，
   **只读那几栈没有**。于是前台停在企业微信上直到整轮跑完——86 秒，而不是那一格的 4.3 秒。

**连带的第二笔账**：其后的吞键探针拿 `osascript` 的 `name of application process`（进程名
「企业微信」）当 `--expect-front` 的参数，而护栏比的是 `localizedName`（`WeCom`）——两个字符串
对不上，五发全被拒，探针打出「注入 0 发、收到 0 个」这种**什么都没验的绿**。又是按名字寻址
应用（这个仓库里反复出问题的那一类）。

**修法三处**：`runReadonly` 末尾补 `restoreBaselineFront(sampler)`；吞键探针改用
`aom-hidkey front`（打印的就是护栏那一侧的 `localizedName`）取前台名字；`BG_SUITES` 的注释
写清那条**量到的、去不掉的**例外和它被限制在哪两处。

**判据**（同一个采样器，下一遍全量）：离开基线 **23.0% → 15.6%**，企业微信从 86.0 s 掉到
前十开外；`stage_move_back` 从 `front:1翻/4322ms离开→WeCom` 变成
`front:1翻/1306ms离开→WeCom` + `前台停在 WeCom，还给 Finder`，其后每一格回到
`front:0翻/0ms离开`；吞键探针变回 `注入 5 发 F16（前台 Finder）… 收到 10 个`。

### ~~`keyhold` 红一条跳一条：仪器把「投出去了」报成了「没投」~~ 查清并修掉了（2026-09-06）

**现场**（收口全量第一遍，红与跳落在同一个套件，是同一件事的两面）：

```
SKIP 扣住—重放 — 前置条件没成立（用户路径注入被拒）
FAIL 扣住的正好是上限 64 个 — held(本轮)=65 dropped=2 cap=64 … "heldKeys":65,"replayedKeys":1
```

**根因**：`postUserEvent` 的返回值含义被改坏了。为了 §1 那条新加的**投后回读**用退出码 **3**
（`RETARGET`：投出去了，但投完回读发现前台已经不是它了）表示「可能投偏」，而它被和退出码 **2**
（`GUARD`：什么都没投）一起当成「重投，试满返回 false」。于是第一轮里那一发**真的投出去了**
（产品那边 `replayedKeys=1`），而仪器返回 false、套件报「注入被拒」并跳过整段；下一轮算
「这一轮扣了几个」时用的是上一轮那个停在 0 的变量，差值就多算了那一个——
`65 = 64（上限）+ 1（第一轮那发）`，而 `dropped=2` 和塞进去的 `cap+2=66` 完全对得上。

**为什么 `RETARGET` 在这个套件里是常态**：它测的就是「守卫把自抢的前台还回去的那几毫秒」，
所以投完前台**本来就会**变回用户的应用。单跑复验里那一行现场是
`RETARGET frontmost=Finder expected=aom-fixture`，同一轮产品照常扣住并重放了那一个键。

**修法两处**：

1. `postUserEvent` 的返回值**只回答一件事：这一次有没有往 HID 流里投出事件**。退出码 2
   （什么都没投）才重试，试满返回 `false`；退出码 3（投了）**不重投**，返回 `true` 并打印
   一行现场。重投一个已经投出去的用户事件 = 把它发两遍，任何按计数断言的套件都会被算错；
   「那一发到没到」由调用方自己看（`takeover` 的 Escape 循环本来就是这么写的）。
2. `test/keyhold.mjs` 上限那一轮的基线**当场量**：`postInertShifts` 前后各读一次
   `lockStatus().heldKeys` 取差，不再从上一轮的变量推——那个变量在上一轮跳过时停在 0。

**判据**：`keyhold` 单跑 `all passed`（0 失败 0 跳过，`held(本轮)=64 dropped=2 cap=64`）。

### ~~`processIsGone` 会把"卡在退出半路"的进程算成活着~~ 已加第二判据（2026-09-06）

存活判据问内核（`kill(pid, 0)`，`EPERM` 也算在），因为进程表会对活着的进程返回 nil。
代价在另一头：**已经不能再执行任何代码、但 pid 还在**的进程，`kill(pid, 0)` 照样返回 0。
两种形状本机都真的有：僵尸（`Z`），以及卡在退出半路的 `UE`（见过七个，卡了 26 小时，SIGKILL 无效）。

**第二判据**：`proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, …)`。命中任意一条就是「没了」——
返回 **0 且 `errno == ESRCH`**（僵尸走这条）、`pbsi_status == SZOMB`、
或 `pbsi_flags & PROC_FLAG_INEXIT`（值 4，也就是 `ps` 那个 `E`）。别的失败（权限、接口变了）
**不**当作「没了」：那是查不出来，不是答案。方向仍然安全——只在内核明确说它在退出时才更容易说「没了」。

**实测**：`fork` 出的子进程 `_exit(0)` 之后没人 `wait`，`kill(pid,0)` 返回 0（老判据：还活着），
`proc_pidinfo` 返回 0 / `ESRCH`，产品因此答 `processIsGone: true`。
**本机此刻真有四个长命僵尸**——`ps` 里 34315（3 天 15 小时）、66777（1 天）、69726、70657，
`kill(pid,0)` 对它们全部返回 0：这是这台机器上一直存在的四条错判，不是理论边角。

`UE` 那一半按需造不出来（要一个卡在不可中断内核等待的驱动；本机此刻 `ps -Ao stat | grep -c E` 是 0），
但它和僵尸走的是**同一次读**——僵尸这一条同时证明了这条读法在本机可用且被产品采信。

**断言**：`test/procstate.mjs`（写钩子 `test_zombie_probe`，只在 `AGENT_ON_MAC_TEST_HOOKS=1` 下存在：
`posix_spawn` 一个立刻退出的 `/usr/bin/true` 且不 wait，取完样自己 `waitpid` 收掉，
顺带报出此刻机器上处于退出流程 / 僵尸态的 pid）。

---

## 收口时的状态（2026-09-06 05:49）

**连续两遍全量 `all suites green`，两遍的 `SKIPPED` 都是空的**
（05:05:55–05:27:09 与 05:28:01–05:49:17，两遍 `exit 0`，`^FAIL` / `^SKIP` 各 0 行）。
两遍之间没有改过任何源文件——源码指纹 `ff585b1b…0488182d` 在两遍各自的前后共四次采样里
完全一致。逐遍的记录、根因和修法在 `docs/experiments/no-foreground/RUNLOG-2026-09-06.md`。

对比上一次收口（01:17 那两遍）：那时还剩两条跳过——**`matrix:1`**（说「没有 Flutter 应用在跑」，
其实是按名字挑候选而企业微信的 `localizedName` 是 `WeCom`）和 **`tapstall:1`**（long-stall）。
两条都已经解掉，现在是 **0 跳过**。

收尾：`permfront list` → `(absent)`、`front-gate/hosts.json` → `{}`、
`ppid==1` 的 `aom-*` 与本检出 `axd` 残留 0 个、前台回到用户那个应用、当前 Space 是用户的桌面。

**这份文件里没有「查不清」的条目了。** 逐条落点——

| 条目 | 结论 | 证据 |
|---|---|---|
| §1 Escape 走不到应用 | **查清并修掉**：键没丢，被派给了别的应用（`target=652 front=Finder`）——护栏问的是 NSWorkspace 那份冻住的缓存，而派送由 WindowServer 决定。护栏改问 WindowServer + 投完回读不对就重投 | 改前 120 次：113 到达 / 5 拒投 / **2 派给别人**；改后 120 次：**120 到达 / 0 拒投 / 0 派给别人 / 产品吞掉 0**。断言里那一档跳过已删 |
| §1 的取证机制本身 | **验过**：人为丢一发（`AGENT_ON_MAC_TEST_SEAM_EAT_ESCAPE=1`）→ 断言红、证据落盘、分类 `NOT-IN-RECORD` 正确 | takeover 带缝跑一遍 |
| `continuity` 覆盖层偶发不回来 | **复现不了**（60/60 干净，负载下），改为两条确定性断言分开「没建出来 / 没发布」 | 见上一条 |
| `tapstall` long-stall 稳定跳过 | **解了**，改成直接问 tap 回调，0 跳过 | 见「被托管的应用不会自己留在前台」那一条 |
| `keyhold` 上限依赖真实翻转 | **解了**，写钩子 `test_hold_keys`，0 跳过 | 同上 |
| `processIsGone` 把 UE / 僵尸算成活着 | **加了第二判据**（`proc_pidinfo`） | 本机四个长命僵尸 + 写钩子取样 |
| 闸门「多清一次」 | **判定保持**，两条替代路各有实测反证 | 增量键无效 / 整张重写换来名单残留 |
| 闸门收敛窗口 | **量出来了**，并且修掉了大头（`engageNow`） | 立闸 55–270ms、收敛 0–70ms，都进了断言 |

新加进这张表的三条（2026-09-06 收口这一轮撞出来的，各自一节写着现场与修法）：

| 条目 | 结论 | 证据 |
|---|---|---|
| `keyhold` 红一条跳一条 | **查清并修掉**：仪器把「投出去了」（`RETARGET`）报成了「没投」，下一轮的基线因此少减 1 | `held=65 cap=64` 与 `replayedTotal=1` 逐位对得上；修后单跑 `all passed` |
| `matrix` 把用户的应用留在前台 86 秒 | **查清并修掉**：只读栈跑完没有还前台；那次翻转本身是原生全屏 Space 的性质，去不掉，但从 86 s 压到 1.3 s | 100ms 采样器：离开基线 23.0% → 15.6%；吞键探针从 0/0 变回 5/10 |
| trace 的前台栏看不见 accessory 应用 | **修掉**：`apps` 回包另给一份不过滤 activationPolicy 的 `frontmost` | `test/trace.mjs` 与 WindowServer 的答案对账 |

单跑复验（2026-09-06，每个套件一遍）：`frontgate` 78 · `takeover` 66 · `destructive` 67 ·
`stage` 48 · `bgpointer` 34 · `resilience` 33 · `e2e-controls` 30 · `appconsent` 27 ·
`reach` 21 · `efficiency` 19 · `script` 15 · `keyhold` 12 · `procstate` 11 · `continuity` 9 ·
`focus` 9 · `tapstall` 8 · `intercept` 8 —— **全部 0 失败、0 跳过**。

---

## 怎么给跑测加压

今天这几条根因都是在**进程启停风暴**下逼出来的，空载跑不出来。压力源必须是**无窗口的**——用被测 fixture 的副本当负载会把窗口落在同一坐标上，盖住合成点击的目标，量出来的红全是仪器造的。

```swift
// churnapp.swift —— 只压进程表，不碰屏幕
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.run()
```

编译成三个不同名字，每秒启停一轮。有效性对照：一个全程存活的 fixture 被反复查询存活状态，风暴下 1436 次里有 17–23 次被答成"查不到"。

起负载的进程**必须记 pid、按 pid 收、收完核实**——`kill %1 %2` 在 `zsh -c` 里不生效，漏掉的空转会安静地烧掉几个核，并污染此后的每一次测量。
