# 还没查清的偶发红

跑测里仍然会偶发变红、而根因还没测出来的几条。每条都带着现场、已经**实测排除**的假设、和下一步该做什么——排除项是最贵的部分，不要重新走一遍。

规矩照旧：**没有实测证据就不要写因果句**。下面凡是写成结论的都有数据；写成"怀疑"的就还是怀疑。

---

## 1. Escape 走不到应用（takeover）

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
| 前台在投递前被换掉 | 现场记的前台就是 aom-fixture |
| 应用收到了但读早了 | 轮询 2.5 秒仍然没有 |
| 注入器进程退太快丢事件 | 54 次定向注入全部到达（空载 + 负载各一组） |
| tap 误吞了 Escape | 锁着键盘 + 风暴下 25/25 都是"看见且没吞" |
| 文本框聚焦让 field editor 吃掉了 | 照 takeover 的前置（聚焦 + agent 打字）重跑，25/25 到达 |

合计 104 次同条件定向注入，一次都没复现。

**断言现在怎么写**：这条断言的主张是「键盘拦截不吃 Escape」，直接测量它的是被吞计数；到达只是旁证。所以注入最多试三次、任一次到达即通过，而**计数只要动过一下就直接红**——那一半没有重试的余地。改完在负载下 5/5 稳。

**下一步**：现在缺的是"事件离开我们的 tap 之后去了哪"。可以在失败的那一刻用一个独立的只听不拦的 session tap 记录它有没有再次出现，或者查 fixture 侧 `NSEvent` 本地监视器之前是否还有别的消费者。

---

## 2. 菜单栏面板报"没有 agent 在操作任何应用"（takeover）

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

### `machineIdle()` 分不清人和自己

测试里的空闲门槛读的是原始 HID 空闲计数，而 `aom-hidkey` 注入的是**真实事件类型**，来源和类型都分辨不出来。于是上一个套件自己打的合成事件，会让下一个套件以为"人回来了"，整段用例静默不跑。

产品侧早就解决了同一个问题——干扰守卫会和"我们自己最后一次注入"比，而不是只读计数器。**harness 没有跟上**。要做对需要产品新开一个"扣掉自己注入之后的空闲"的接口。

实测：连续跑 `intercept` 严格隔轮跳过（8/8）；前台竞争下 `takeover` 一轮能跳 10 条。

缓解措施已经到位：`scripts/test.sh` 现在按套件数出跳过条数、单独报出来，并且**有跳过时不再打印干净的绿**。一次什么都没验的全绿比一条红危险得多。

### 机器上的环境残留

- 状态目录里留下过一条 `app_consent.allow: ["aom-fixture"]`（测试 fixture 的名字被"永久允许"写进了真实配置）。同意闸门的判定顺序是 `deny → allow 直接放行 → 会话授权 → 询问（测试缝在这一层）`，所以这样一条 allow **抢在测试缝前面短路整个闸门**：闸门看起来一直是过的，而测试缝哪天坏了不会有人发现。已清除；日后再看到同名条目，按同样的理由清掉。

- 机器上可能挂着 `ppid=1` 的遗留 `axd`。它们参与共享注册表和面板宿主选举，跑测前值得清掉——但**未必杀得掉**：本机那七个的进程状态是 `UE`（`E`=已在退出流程中，`U`=卡在不可中断的内核等待），SIGKILL 对这种状态无效，只能等阻塞的内核调用释放或重启。这种状态下它们不再执行代码，装不了事件 tap、画不了面板、写不了文件。

### `processIsGone` 会把"卡在退出半路"的进程算成活着

存活判据现在问内核（`kill(pid, 0)`，`EPERM` 也算在），因为进程表会对活着的进程返回 nil。代价是另一头：一个状态为 `UE`（已在退出流程、卡在不可中断等待）的进程，`kill(pid, 0)` 仍然返回 0，于是被判成"还在"。

这个方向的失手是**安全的**——它只会让一条记录多留一会儿，不会让闸门放行、也不会摘掉活着的应用的锁。但托管权那条链上，一个卡死退出的 agent 的注册项会一直留着，直到它真的消失。真遇到需要清的情况，判据要加第二个来源（比如比对 `proc_pidpath` 与记录里的可执行文件，或给注册项加时效上限）。

本机实测存在这种进程（七个，卡了 26 小时），所以这不是理论上的边角。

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
