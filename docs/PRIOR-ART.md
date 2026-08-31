# 同类实现对照

本机上装着四家的 computer use：ZCode Computer Use、Claude 桌面版的 `app-cu-helper`、
OpenAI 的 CuaDriver，以及 Codex 桌面版（本机只剩 `com.openai.sky.CUAService` 的容器
目录，二进制不在，无法查看，下面不列它的结论）。对照的目的是找思路，不是抄实现——
下面写的都是从公开的接口面和依赖的系统符号看出来的**设计取向**。

## 各家把赌注押在哪

**ZCode Computer Use**：Node 原生插件（`ax_native.node`）+ 独立 app。接口面最全，
分四块：AX 读写（`readElement` / `performAction` / `setValue` / `selectText` /
`elementAtPoint`）、**按进程和按窗口投递输入**（`typeTextToPid` / `mouseDownToWindow` /
`scrollToWindow` / `dragToWindow`）、**带校验的变体**（`typeTextToPidVerified` /
`pressKeyToPidVerified` / `verifyProcessCodeSignature` / `getPeerCredentials` /
`expectedPid` / `expectedBundleId`）、以及一整套**给人看的东西**：目标窗口的画中画
实时预览（`pipStart` / `pipGetStackTargets` / `pipDismiss`）、幽灵光标和点击涟漪
（`ghostShow` / `ghostMove` / `ghostClickRipple`）、任务完成角标。还有
`preventActivation` / `isFocusStealPrevented` / `reenableActivation`——**主动阻止被
操作的应用抢用户的前台**。截图是按应用/按窗口抓（`captureApp` / `captureWindowImage`），
并且带世代号（`freezeCapture` / `ackCaptureEpoch` / `hideCaptureUntilNextFrame`），
保证 agent 看到的那一帧和它随后动作之间的对应关系，且自己的浮层不会被拍进去。

**Claude 桌面版 `app-cu-helper`**：赌的是 SkyLight/CGS 私有层。二进制里引的符号包括
`SLPSPostEventRecordTo`、`SLPSSetFrontProcessWithOptions`、`SLEventSetAuthenticationMessage`、
`SLSCopyWindowsWithOptionsAndTags`、`CGSCopySpacesForWindows`、`CGSSpaceGetType`、
`move_window_to_space`、`SLSReenableUpdate`、`_AXUIElementGetWindow`、
`CGEventSetWindowLocation`——即**直接把事件记录投给某个进程的某个窗口**，外加把窗口
在 Space 之间搬运的能力。工具面这边是另一种风格：`computer_batch` 把一串动作压成
一次调用、按应用授权且**按类别分档**（浏览器只读、终端只可点、其余全权）、
`open_application` 后台拉起、`switch_display`、剪贴板读写，以及一套"教学模式"
（用气泡一步步教用户自己操作，而不是替他做）。

**OpenAI CuaDriver**：赌的是截图。二进制里 ScreenCaptureKit 出现四十多次，配合
`element_index` / `element_token` / `ht_click`（命中测试点击）/ `key_plan` /
`window_id` / `_skip_window_change_detection`——一条"截图 + 元素索引 + 动作后检测
窗口有没有变"的流水线。输入走公开的 `CGEventPostToPid`。

## 我们的位置

我们是四家里唯一**只用公开接口**的：观察全部走 AX 树，键盘走 `CGEventPostToPid`
投进目标进程，鼠标因为公开通道投不进后台应用（DESIGN 里有实测），退回"微激活
0.5 秒再还回去"。截图 shell 出去调 `screencapture -l <windowId>`，按窗口抓，我们
自己的浮层不在画面里。

差别不在功能多少，在**赌注**：ZCode 和 Claude 都用了 `SLPSPostEventRecordTo`，
CuaDriver 押截图，我们押无障碍树。押 AX 的好处是我们那条"读得省、动得稳、不抢
焦点"的路线天然成立——一次读 1.3k tokens、动作直达进程；代价是 AX 覆盖不到的地方
（自绘控件、Canvas）我们只能退回鼠标，而鼠标那条路上我们是四家里最弱的。

## 可以吸收的（按价值排序）

**一、后台鼠标：`SLPSPostEventRecordTo` 是那条我们判定"做不到"的路。**
我们 DESIGN 里那条实测结论——"合成鼠标事件投给后台应用，六种组合全部收不到"——
说的是公开的 `CGEventPostToPid`。ZCode 和 Claude 都引了 `SLPSPostEventRecordTo`，
那是 AppKit 自己用的那条投递路径，绕开了公开 API 丢弃事件的那一层。如果它在本机
成立，我们就能把"微激活借焦点"整条去掉，鼠标变得和 AX 一样后台安全，
`desktop_pointer` 那三条代价（要可见、抢 0.5 秒、会被人打断）少掉两条。
**为什么它能而公开的不能，挖清楚了**（完整证据在 DESIGN 那一节）：不是权限差别——
`CGEventPostToPid` 本身就是 SkyLight 的 `_SLEventPostToPid` re-export，两条路径都过
同一个 TCC 闸。差别是注入点：公开那条进的是事件服务器/tap 管线，在**路由之前**；
私有那条把编码好的事件记录直接送进目标进程的连接队列，在**路由之后**。探针实测显示
公开路径投进去的鼠标事件确实到达了进程（自己的 tap 和 `sendEvent:` 都看得见），但
`windowNumber == 0`，AppKit 无处可送就丢了；同一个 API 投键盘则一切正常，因为键盘的
目的地是"应用的 key window"由应用自己解析，而鼠标的目的地是个窗口号，本该由
WindowServer 在路由时填。

先用公开接口复测过一次，排除"当年测法不够好"这个可能：当年盖的窗口号是按几何
猜的，这次用 `_AXUIElementGetWindow` 拿到元素真正所在的窗口号（实测 62684）盖上
91/92 两个字段投给后台 fixture，状态标签纹丝不动——和不盖窗口号完全一样。所以这
条差距是接口层面的，不是我们没测对。

代价是私有 API：版本间可能变、签名要求可能变。合适的形状是**加一条实现路径而不是
换掉现有的**：默认仍走公开路径，私有路径在自检里实测通过才启用，退化时自动回落。
事件记录的字节布局我们自己测，不搬别人的。

**二、投递前验明目标身份。** ZCode 的 `expectedBundleId` / `expectedPid` /
`verifyProcessCodeSignature`：pid 是槽位不是身份，应用退出后 pid 会被复用，此后
所有旧 ref 指向的是**另一个程序**——而它照样解析得开、照样看着活着、照样会被操作。
已吸收：ref 现在记住发放时那个 pid 属于哪个 bundle id，对不上就报 `app_gone` 并说明
pid 被复用了。下一步可以让 `desktop_input` / `desktop_pointer` 也接受可选的
`expect_bundle_id`。

**三、同一个应用内部的遮挡也是遮挡。** 我们的遮挡检查原来只验"最上面那个窗口属于
目标应用"，于是**它自己的 sheet 压在上面**照样点下去、照样报成功。已吸收：用
`_AXUIElementGetWindow` 拿到元素真正所在的窗口号，最上层窗口不是它就拒绝，并指出
那多半是个 sheet。`desktop_screenshot` 也顺带能按 `ref` 抓元素所在的那个窗口。

**四、阻止被操作的应用抢前台。** ZCode 的 `preventActivation`。这条正打在我们的
立身之本上：我们保证 agent 不抢焦点，但**被操作的应用自己会抢**（弹窗、下载完成、
它自己 activate）。公开接口能做到近似：托管期间监听 `NSWorkspace` 的激活通知，发现
被托管的应用把自己顶到前面而不是用户点的，就把用户原来那个应用重新激活回去。

**五、把"agent 正在动"变成可看的。** ZCode 的幽灵光标 + 点击涟漪 + 目标窗口画中画。
我们现在是走马灯边框 + 菜单栏面板，回答的是"谁被托管着"；缺的是"它此刻在点哪里"。
幽灵光标很便宜，画中画则能让用户**在不把窗口拿到前台的前提下看着 agent 干活**——
和我们"你继续用你的前台应用"是同一个方向。

**六、动作后的变化检测。** CuaDriver 每个动作后检测窗口有没有变（还留了
`_skip_window_change_detection` 开关）。我们有 `desktop_query {diff:true}`，同一件事，
但由 agent 主动要——更省，也更符合"原语让 agent 组合"。可以考虑给 `desktop_do` 一个
可选的 `verify: true`，返回一个极小的 diff。

**七、能跨进程重启的元素句柄。** CuaDriver 的 `element_token`。我们的 ref 随 helper
进程消失（重启后一律 `stale_ref`）。一个由内容派生的稳定 key（角色 + 名字 + 结构
路径）可以让 agent 在重启后重新找回同一个节点，而不是从头再读一遍。

**八、按应用类别分档授权。** Claude 那套"浏览器只读、终端只可点、其余全权"。我们
现在只有终端的文本注入档 + 应用级同意，方向一致但更窄。要不要泛化成一张类别表，
取决于我们愿不愿意承担"档位越多，用户越说不清自己批准了什么"这个代价。

## 已经吸收进来的

| 想法 | 来自 | 现状 |
|---|---|---|
| ref 与元素永久绑定 | agent-in-chrome | 已做：同一元素跨查询同号，失效分 stale / dead / app_gone 三种 |
| 截断可恢复（总数 + 指路 + 子树作用域） | agent-in-chrome | 已做：单容器配额 + `elided` + `hint` + `complete:false` |
| 闸挂在能力上而不是工具名上 | agent-in-chrome | 已做：`do` / `ax` 按写入的属性自报门类；脚本通道另外堵死 shell 与合成按键两个洞 |
| pid 是槽位不是身份 | ZCode | 已做：ref 记住发放时的 bundle id，pid 被复用时报 `app_gone` |
| 同一应用内部的遮挡也是遮挡 | ZCode | 已做：用 `_AXUIElementGetWindow` 拿元素真实窗口号收紧遮挡检查 |
| 按窗口截图 | ZCode | 已有，并补上按 `ref` 抓元素所在窗口 |
| 不依赖读取的寻址 | agent-in-chrome 的 selector、CuaDriver 的 element_token | 已做：`selector` 表达式，不受预算限制、跨 helper 重启有效 |
| 应用自身的对象模型 | —（这条是 macOS 自己的答案） | 已做：`desktop_script` 走 Apple Events |
| 旁路可观测性 | agent-in-chrome 的 console | 已做：`desktop_app {op:"log"}` 读统一日志 |
| 事件驱动的等待 | —（AXObserver 是公开 API） | 已做：`until` 由通知唤醒，实测等 2.5 秒只读 4 次树 |

| 后台鼠标（事件记录路径） | ZCode / Claude 桌面版都用 `SLPSPostEventRecordTo` | 已做：自己量出记录里的路由字段，实测通过才启用，否则回落 HID |

| 不让被操作的应用抢前台 | ZCode 的 `preventActivation` | 已做，但换了做法：**还回去**而不是**拦住**——拦住会连用户自己也关在外面 |
| 拦下用户操作之后要说话 | agent-in-chrome 的页内屏蔽器提示 | 已做，并且多告诉一个人：agent 也能从 `session status` 看见"有人在敲这个窗口" |

八条都落了地。

不打算吸收的：截图驱动的流水线（和我们"读得省"的取向相反）、教学模式（不是这个
项目要解决的问题）、把窗口在 Space 之间搬运（用户的桌面布局不该被 agent 改）。

## 深不等于通用：兜底层为什么必然是像素

反复会被问到的一个直觉：截图 + 找坐标 + 点鼠标，这么"笨"的方式不该是最终兜底，
底下一定还有更深、更通用的系统接口。前半句对，后半句把两件不同的事混成了一件。

**截图不是最底层，这是对的。** 底下确实还有几层，本机就摆着实现：

- **私有事件路由（SkyLight/CGS）**。Claude 的 `app-cu-helper`
  （`/Applications/Claude.app/Contents/Helpers/`）运行时 `dlsym` 了一整套私有符号——
  `strings` 抓得到原文：`SLPSPostEventRecordTo`、`SLPSSetFrontProcessWithOptions`、
  `SLEventSetAuthenticationMessage`、`move_window_to_space`、`CGSCopySpacesForWindows`
  （`nm -u` 只看得到公开的 `CGEventPostToPid`，因为私有符号是 `dlsym` 拿的，不是静态
  链接）。ZCode 的 `ax_native.node` 同样有 `SLPSPostEventRecordTo` + `preventActivation`。
  这条比公开的 `CGEventPostToPid` 深一层，见"可以吸收的 一"。
- **进程内存直读**。macOS 的 `task_for_pid` → `mach_vm_read`，Windows 的
  `MmCopyVirtualMemory`。游戏外挂的"内存自瞄"就走这条：直接从 RAM 读出敌人坐标、
  读出 view matrix，连屏幕都不看。
- **内核驱动（ring 0）**。最深，读任意进程任意内存，专门用来躲反作弊。

**但"深"和"通用"是两根轴，对语义而言还是反着的。** 每往深走一层，拿到的原始访问权
更大，换取语义的通用性反而更低——代价是逐 app、逐版本的逆向：

| 层 | 拿得到什么 | 通用性代价 |
|---|---|---|
| 内核 / 内存直读 | 敌人精确坐标、血条数值、控件状态——最丰富 | macOS 上要 `task_for_pid-allow` entitlement + 关 SIP + root（且对系统服务无效）；**必须逐 app 逐版本逆向指针偏移**，一打补丁就失效 |
| AX 无障碍树 | 语义结构（这是按钮、那是输入框） | **唯一通用的语义通道，但纯自愿**——游戏、Canvas、VS Code 直接不申报 |
| 私有事件路由（SLPS） | 只是更干净的输入注入 | 信息量不增加，只改善"怎么投递" |
| 截图 + HID | 只有像素和坐标——最贫瘠 | **零**：任何 app、零先验知识、必然可行 |

**外挂圈子独立印证了同一条铁律**，还分裂成一模一样的两派：像素自瞄读屏幕颜色，
任何游戏都能用、外部运行、只看得见像素（就是"截图 + 找坐标 + 移鼠标"）；内存自瞄
读 RAM 拿精确坐标，丰富得多，但逐游戏偏移、每次更新就崩、要内核驱动来隐身。想象中
"专业代打用的那种通用深接口"并不存在——真正什么游戏都能打的，恰恰是像素方案。

**根因：语义从没被广播到任何通用总线上。** "这个矩形是按钮""这堆像素是敌人"这个
判断，只在 app 自己代码里、在它做命中测试或画那一帧的那一微秒里短暂存在过，从不
写进任何共享的、带标签的通用通道。所以想拿回语义只有两条路：(a) 求 app 主动申报
→ 无障碍树，协议通用但遵守自愿；(b) 逆向出 app 把语义藏在自己私有内存的哪个偏移
→ 什么都能读但逐 app 逐版本。没有 (c)"通用语义总线"，因为那份信息在源头就没被放到
任何通用的地方。这不是苹果漏做了一个 API，是结构性的。

**所以像素是"通用性的地板"，不是"深度的地板"。** 它消费的信息恰好等于系统在通用
边界上暴露的全部：像素出、坐标入——而这正是人操作电脑的边界（人玩游戏也是眼睛看
像素、手移鼠标，人也没有语义 API）。当代 computer-use（Claude / OpenAI）不比像素更深，
而是在像素上更聪明：用视觉模型从截图里认出 UI 元素、数着像素点过去，复刻人的做法。
把像素翻译回语义的那份智能长在模型里，不长在系统 API 里——这比"底下有个秘密深接口"
是更强的答案，因为它对任何 app 都成立，不申报也不逆向。

**对本项目的取向意义**：能拿到语义的 app（AX 应用）走最省最稳的语义通道；拿不到的
（游戏、Canvas、自绘控件）没有通用捷径，只能在"逐 app 内存逆向（不通用、不可维护、
还撞反作弊）"和"像素上的视觉智能（通用）"之间选，我们选后者当地板。还能再往上够的
是"可以吸收的 一"那条 SLPS 私有路由——但它改善的是"怎么动"（让输入注入也后台安全），
不是"看得见多少"。看得见多少的地板始终是像素，这一条动不了。
