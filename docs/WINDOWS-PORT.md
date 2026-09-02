# Windows 移植说明（agent-on-win）

Agent on Mac 的 Windows 对等实现。**协议、工具面、分层哲学与 mac 侧完全一致**——
同一个 `mcp/server.mjs`（已按平台选 `bin/axd.exe`）、同一套 `desktop_*` 工具、同一套
错误前缀契约。区别只在 helper：mac 的 Swift + Accessibility API 换成 Windows 的
C# + UI Automation。

## 工具链：零安装

helper 用 `.NET Framework 4.x` 自带的 `csc.exe`（`%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\`）
编译，机器上**不需要装任何东西**（Windows 10/11 预装 .NET Framework 4.8 与 UIA 程序集）。

```powershell
node scripts\build.mjs      # 跨平台分发：win 跑 build.ps1，mac 跑 build.sh
# 或直接
powershell -ExecutionPolicy Bypass -File scripts\build.ps1
```

产物 `bin\axd.exe`。

## mac → win 机制对照

| mac 机制 | Windows 对等物 | 说明 |
|---|---|---|
| Accessibility API (AXUIElement) | UI Automation (`System.Windows.Automation`) | 读树/动作/属性；能力认定映射到 SelectionItem/Value pattern |
| `_AXUIElementGetWindow`（私有） | `AutomationElement.NativeWindowHandle`（公开） | 元素 → 窗口句柄，更简单 |
| CGWindowList（窗口服务器） | `EnumWindows` + DWM cloaked 检测 + `GetWindowRect` | overview 的独立见证：绕过应用自报的窗口列表 |
| SkyLight 事件记录投递 | `PostMessage` 到目标 HWND（客户区坐标） | `method:"event_record"`：不抢焦点、不动光标 |
| `CGEventPostToPid` 键盘 | `WM_CHAR` / UIA ValuePattern | 按应用注入，不碰全局队列 |
| HID 回落（cghidEventTap） | `SendInput` + 短暂前台 | `method:"hid_activated"`：要求窗口可见、可被打断 |
| Session CGEventTap 键盘拦截 | `SetWindowsHookEx(WH_KEYBOARD_LL)` | 靠 `dwExtraInfo` 上我们自己的签名区分 agent 与用户按键（**不能**用 `LLKHF_INJECTED`，见下） |
| CGSession 锁屏/console 检测 | `WTSQuerySessionInformation` | `ax_session_unavailable` 语义 |
| AXObserver 通知 | `WinEventHook` / UIA event handler | `until` 等待由通知驱动 |
| NSPanel 遮罩/角标 | 分层置顶不激活窗口 (`WS_EX_LAYERED|NOACTIVATE|TOOLWINDOW`) | 托管遮罩、接管 UI |
| NSStatusItem 菜单栏 | 托盘图标 `Shell_NotifyIcon` | 全机 agent 面板 |
| `screencapture -l` | `PrintWindow` / Windows.Graphics.Capture | 单窗口截图 |
| Apple Events / osascript | （无通用对等物） | `script` 默认返回 `not_scriptable` |
| 统一日志 `log show` | ETW / `Get-WinEvent` 按 pid | `log` op，能力较弱如实上报 |
| POSIX 0700/0600 + O_EXCL | NTFS ACL + `CREATE_NEW` | 共享状态隐私与托管互斥 |
| 坐标翻转（Cocoa 左下原点） | 无需翻转（Win32 原生左上原点） | 单坐标空间契约保留 |

## 一条总原则：机器相关的量，一律探测，绝不写死

下面每一条的共同点都是「**在我这台机器上成立**」不等于「在所有人的机器上成立」。
分辨率、缩放倍率、显示器数量与摆位（副屏在左边时坐标是**负的**）、系统语言、
键盘布局、输入法状态、Windows 版本、目标进程的完整性级别——没有一个是可以假定的。
代码里因此不该出现任何具体的倍率或尺寸；需要它们的地方一律运行时问系统，
问不到就**降级到明说的兜底**，而不是猜一个。

DPI 是这条原则最好的例子：正确解法不是"检测到 175% 就乘以 1.75"，而是**声明
per-monitor DPI 感知**——于是系统全程只给物理像素，"倍率"这个变量根本不存在，
也就无从写错。只有在自己画界面（确认面板）时才需要问那块屏的 DPI，
而那也是运行时问 `GetDpiForMonitor`，不是常量。

## Windows 独有的八个坑（都是实测踩出来的）

这八条没有一条能从 mac 侧推导出来，也没有一条会在「界面看起来对」的时候暴露。
它们全部由 `test/win-custody.mjs` 那组**受控对照**抓到——同一个键、同一次点击，
锁上时不该落、解锁后必须落。只看其中任何一半都证明不了任何事。

**1. 坐标空间必须三方一致（DPI 感知）。** UI Automation 报的**永远是物理像素**；
而没声明 DPI 感知的进程，它的 `SetCursorPos`/`GetWindowRect` 被系统虚拟化。
本机实测物理 3840×2160、虚拟化后 2194×1234（175%）——helper 报某按钮在 (427,332)，
不感知的进程照这个坐标点下去落在物理 (747,581)，是**另一个窗口**。
helper、hidkey、fixture 三个 exe 必须一起声明感知，否则「用户点了没反应」会被
当成「拦截成功」，受控对照的那一半直接作废。

**2. 激活 ≠ 抬起。** `SetForegroundWindow`（哪怕借了 `AttachThreadInput` 的权限）
会把前台身份和键盘焦点交过来，**Z 序却未必跟着动**：实测窗口拿到了前台
（`GetForegroundWindow` 就是它、按键也进得去），却仍然压在一个全屏窗口底下。
于是「点它的坐标」点到的是盖在上面那个，而且那一下还会把前台抢走。
必须显式 `BringWindowToTop` + `SetWindowPos(HWND_TOP)`，并且**抢没抢到要实测再报**。

**3. 挑窗口不能拿枚举顺序的第一个。** 很多应用带着 1×1 的隐形辅助窗口
（GDI+ 渲染窗、IME 组合窗、消息专用窗），而且往往**还有个像模像样的标题**。
拿它去 activate，前台确实换成了这个进程、pid 也对得上，用户看得见的那扇窗却纹丝不动
——「激活成功了但什么也没发生」。退化窗口要按尺寸挡掉，哪怕它有标题。

**4. `PostMessage` 不做任何派送。** mac 把事件投给窗口，AppKit 自己会派送到该收的
那个 view；Win32 里**每个控件都是独立的子窗口**，消息投给谁就是谁收。把
`WM_LBUTTONDOWN` 投给顶层窗体等于在窗体客户区上点了一下，那颗按钮根本不知道
——`click_at` 回报 `event_record` 成功而 fixture 一个点击都没收到。必须用
`RealChildWindowFromPoint` 逐层下钻到真正落在那个像素上的控件。
（另：滚轮消息的 lParam 是**屏幕坐标**，和其它鼠标消息不一样。）

**5. 键盘拦截不能靠 `LLKHF_INJECTED` 认人。** `SendInput` 产生的事件**一律**带这个
标志，所以「凡是注入的就放行」等于把闸门大开：任何一个自动化工具敲进来的键都会被
当成 agent 自己的放过去，托管期间「挡住用户的键盘」根本不成立。要认就认
`dwExtraInfo` 上我们自己盖的章。顺带这也让测试够得着真实路径——Windows 上没有任何
用户态办法造出「非注入」的按键，hidkey 扮演用户时必然带 `INJECTED`，按旧规则它永远
被放行，那条受控对照只能自欺欺人地过。

**6. UIPI：送不进去要说，不能假装送到了。** 目标以更高完整性级别运行时
（「以管理员身份运行」起的程序、任务管理器、注册表编辑器…），Windows 会把我们的
消息**静默丢掉**：`PostMessage` 返回 false、`GetLastError` 是 `ERROR_ACCESS_DENIED`，
而界面上什么都不会发生。不查返回值就会回报 `typed: 12` 而一个字都没进去。
动手前先投一发 `WM_NULL` 探路——空消息，走**同一条** UIPI 判定且没有副作用
（和 mac 侧「往离屏窗口投一发点击来实测 backgroundPointer」是同一个套路：
实测，不假定）。送不进去就抛 `uipi_blocked`，并说清这是 Windows 的安全边界、
不是这个工具能绕过去的东西。

**7. 面板弹在哪块屏、多大，都得运行时问。** 确认面板原来钉死在
`Screen.PrimaryScreen` 上、尺寸写死 460×190。多显示器的人在副屏上干活时，
一次删除确认会弹到**另一块屏**上；而这个面板**故意不抢焦点**（抢焦点会把用户正在
打的回车吃掉、替他批准一次删除），不抢焦点的代价本来就是「可能被忽略」，
再放到他没看的那块屏上，等于让 60 秒超时静默替他做决定。
现在按「锚点窗口 → 前台窗口 → 光标所在」依次探测该用哪块屏，
再用 `GetDpiForMonitor` 问**那块屏**的实际缩放来定尺寸和字号
（混合 DPI 的多显示器很常见，主屏的 DPI 不代表它）。按钮宽度也改成量文字宽度得来
——中文三个字和英文 "Allow once" 差得远，按固定像素给会把字截掉。

**8. 鼠标消息只在窗口露着时才算数。** 同一个窗口句柄、同一条 `WM_LBUTTONDOWN/UP`，
窗口露着时按钮响应，被别的窗口盖住时**一声不响地丢掉**（不是 UIPI，`PostMessage`
返回真）——控件自己会拿那个像素做命中校验，盖住时命中的是压在上面那位。
排查记录：一度以为是「窗口不活跃」，**实测否掉了**（出问题时 fixture 明明是前台、
主窗口也是 focused；把光标停到按钮正上方也照样不落），真正的变量是 activate 顺带做的
**抬到 Z 序最上**。所以盖住就**拒绝**，不硬投——这正是文档里早写明的
「a point behind another window is refused, not clicked blind」。
键盘不受影响：`WM_CHAR` 投进被盖住的窗口照样进得去。
元素寻址那条路（`desktop_do` / UIA Invoke）完全不受遮挡影响，是这里该指的出路。

### 一轮专项审计又挖出来的（同一类错，不同位置）

- **滚轮的 HID 回落必然误报**：先移光标再断言「光标没动过」，于是**每次**都抛
  `interference_aborted`「有人在用这台机器」——而那是假的。假理由比失败更坏：
  它让调用方为一个不存在的原因收手。（点击路径是先判后移，对的。）
- **托管的键盘拦截对 UWP 应用从不生效**：拿的是窗口宿主的 pid
  （UWP 顶层窗口属于 `ApplicationFrameHost`），而托管是按真正的应用 pid 记的，
  永远查不中——遮罩画着、`lock` 回报 `keyboard:true`，用户的键照样落进去。
- **`ref` 的身份是 32 位哈希**：碰撞就是两个不同元素共用一个 `ref_N`，
  `do{ref}` 按下另一个控件却回报成功。selector 去重同一个毛病，
  碰撞会悄悄吞掉一个命中并让它后面每个 `#N` 错位一格。改用完整 runtime id。
- **数字按当前区域设置解析**：德/法/葡语机器上 `"0.5"` 被当成 **5**（点是千位分隔符），
  滑块设成 5、坐标 1024.5 变成 10245，全程不报错。线上格式一律 InvariantCulture。
- **危险词表只有英文和简体中文**：德语 Löschen、日语 削除、**繁体的「刪除」**
  （和简体「删除」是不同的字）一个都拦不住——这道闸在那些机器上不是降级，是**不存在**。
  已扩到常见界面语言，并且允许用户在 `config.json` 的 `destructive.terms` 里自己加，
  加一门语言不必重新编译。
- **`Environment.OSVersion` 每台机器都错**：.NET Framework 不挂兼容性清单时恒报
  6.2.9200（Windows 8），本机实测正是这个数而机器是 Windows 10。改问 `RtlGetVersion`，
  现在报 `Windows 10.0 build 19045`。
- **最小化窗口的 `-32000` 哨兵值被当坐标用**：往一个谁也看不见的窗口投点击并回报成功。
- **`Custody.Retire()` 从来没被调用过**：`Environment.Exit` 不跑终结器也不触发
  `ProcessExit`，于是每次干净退出都在 `agents/` 里留下认领文件，靠「owner 死了就回收」
  慢慢补——而那条路本来只是给崩溃兜底的。

还有一条不算坑但同样是实测才发现的：**per-container 限额不能作用在根上**。
它本是为了「一个长列表不许吃掉整份预算」，可原来每层都生效，于是列表花掉窗口那份
`max/4` 之后，**排在列表后面的每个兄弟都被 elide 掉**——那个禁用按钮和那颗「删除」
按钮整个消失，而窗口一共才十来个直接子元素；本该被限住的是列表，结果限住了窗口自己，
正好办成了这条规则要防的那件事。并且被挤掉时 `stats.complete` 还回报 `true`，
调用方据此认定「这窗口就这些东西」。现在挤掉了就算没读全。

## 实现进度

分阶段落地，先打通「观察 → AX 动作 → 输入」这条竖切，再补托管/危险确认/菜单栏。
各命令与字段严格对齐 mac 侧（见本仓库 helper/main.swift 与协议清单）。

测试：`node scripts/test.mjs` 跑全部三套（共 89 条）——`test/win-smoke.mjs`（协议层
38 条）、`test/win-protocol.mjs`（观察层语义 30 条）、`test/win-custody.mjs`
（托管受控对照 21 条，需要自带 fixture）。`node scripts/build.mjs` 会连 fixture
一起编出来，不用单独跑 build-fixtures.ps1。

fixture 存在的理由和 mac 侧一样：真实应用只答得出「界面变了没有」，答不出「这一下
到底有没有到达那个控件」，而「没反应」和「打偏了」在界面上长得一模一样。
`aom-fixture` 把收到的每一件事写成一行 JSON；`aom-hidkey` 用 `SendInput` 扮演
「用户的硬件」，因为项目自己的通道（`PostMessage` 直投目标窗口队列）根本产生不了
用户路径的事件。上面八条坑里有六条是这组对照抓出来的。

其中最值得记一笔的是：修好按键投递之后，「锁上时那个键被吞掉」这条断言**从绿转红**——
在那之前它是绿的，但那是因为按键压根没落过，「没反应」被当成了「拦住了」。
这正是受控对照存在的理由：**只看其中任何一半，都证明不了任何事。**
