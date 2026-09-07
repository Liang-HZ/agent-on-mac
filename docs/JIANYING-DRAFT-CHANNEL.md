# 剪映:文件通道为主,agent-on-mac 只做判据

一份实测记录:驱动剪映专业版 macOS 11.3.0 剪视频时,agent-on-mac 扮演什么角色。
结论先说——**它不是驱动通道,是判据通道**。

## 分工

剪映的时间线是文件:`~/Movies/JianyingPro/User Data/Projects/com.lveditor.draft/
<草稿名>/draft_info.json`。要让剪映做一件事,最短的路是把那件事**写成文件**,
而不是在界面上把它点出来。所以:

| 做什么 | 走哪条路 |
|---|---|
| 建时间线、放素材、变速、加特效/转场/文字/关键帧… | **写文件**(agentcut 的 `capcut_driver/draft.py`) |
| 确认"写进去的东西剪映真的认了" | **agent-on-mac** |
| 联网资源真的下下来、导出、以及写法确实没找到的功能 | **agent-on-mac 的 UI 操作**(见下面「UI 通道」) |

## 判据是怎么取的

剪映 11.3.0 打开一份草稿时,会先把它**归一化重写**成一份明文 JSON——只保留
非缺省值,不认识的字段整段丢掉——然后才进入自动保存(自动保存写的是密文)。
那份归一化结果就是"剪映认了什么"的第一手证据。

于是每验一个功能,只要:

1. 生成草稿(明文,放进草稿库)。
2. **用 agent-on-mac 把它打开**。
3. 读回那份归一化明文。

**这条缝只朝一个方向开**(2026-09-07 补测):加载路径的重写是明文,**保存路径才
加密**。所以"我们写进去的东西"读得回来,"剪映自己在界面上做出来的东西"读不回来
——它一落盘就是密文。想从 UI 反推剪映自己怎么写某个结构,这条路是断的。

这条循环跑一次约 90 秒,一次能同时验十几个字段——本轮 61 项功能就是这么定下
来的。

## 用到的工具,和实测数据

| 工具 | 干什么 | 实测 |
|---|---|---|
| `desktop_app {op:"open", activate:false}` | 后台起剪映 | 不抢前台;返回 `cdp:{port}`(剪映内嵌 CEF,但主界面是 Qt,够不到) |
| `desktop_session {op:"stage"}` | 建虚拟显示器,把剪映窗口搬过去 | 用户在全屏 Space 上时,剪映窗口 AX 读不到也截不了图;搬到 stage 上之后 3840x1978 的编辑器截图完整可用 |
| `desktop_read_window` | 读首页草稿卡片的 frame | **每次点之前都要重读**:首页列表顺序会变,新建的草稿要等刷新才出现。按固定坐标点会点到别的草稿上,表现是"莫名其妙报草稿损坏"——本轮在这上面白跑了六轮 |
| `desktop_pointer {op:"click", clicks:2, ref}` | 双击草稿卡片打开 | `method:"event_record"`,不抢前台、不动光标 |
| `desktop_query {scope:"menubar"}` | 找「剪映专业版 > 返回首页」 | 编辑器没有可寻址的返回按钮,菜单项有 `AXPress`,是唯一稳的回首页方式 |
| `desktop_screenshot` | 看时间轴/预览 | 剪映是 Qt 自绘,`desktop_query` 只返回 20 来个节点,时间轴上的片段一个都不暴露;**要确认画面就得截图** |
| `desktop_input {keys:["escape"]}` | 关弹窗 | 对「无法打开草稿」那个弹窗**无效**,它只有一个 `automationconfirmBtn`(文案「立即反馈」),按下去会开「消息」窗口,再关掉 |

## 前台

全程 `activate:false`,用户的前台没被抢走。两次例外都被工具自己拦下并记了下来:

```
"tookForeground": true,
"focusNote": "247ms after the action, 剪映专业版 took the foreground;
              hardware input 0.00s ago — left it (not fighting the user)"
```

——用户正在敲键盘的瞬间按菜单项,剪映会自己抢到前台,`frontGuard` 判断"用户
刚碰过硬件"就不去抢回来。两次都在几秒内由用户自己切回,没有造成干扰。

另有一次 `desktop_session {stage:"move"}` 报了 `leftFullScreen: true`:剪映的
编辑器窗口是全屏开的,把它搬到 stage 上等于让它退出全屏。这是预期内的——搬窗
本来就是为了让它离开用户的 Space。

## 别的东西

* 生成的草稿里,素材路径**必须在 `~/Movies` 下**。剪映是沙盒应用,只有
  `com.apple.security.assets.movies.read-write` 这一项无条件的文件权限;写在
  别处的绝对路径会弹「媒体丢失」。
* 草稿被打开过之后目录里会多出 `Timelines/`、`subdraft/`、`.locked`,时间线
  搬进 `Timelines/<timeline-id>/`。根目录的 `draft_info.json` 仍是加载入口。
* 完整的功能清单、直写覆盖率和缺口在 agentcut 那边:
  `capcut_driver/FEATURES.md`、`capcut_driver/GAPS.md`。


---

## UI 通道:直写做不到的那一半怎么点

2026-09-07 把剪映的 UI 通道整条打通了(在剪映里开草稿、按中文名从资源面板加素材、
设导出参数、导出、等落盘),**全程没抢用户前台**。驱动代码在 agentcut 的
`capcut_driver/jianying.py`,导航表和坑在 `capcut_driver/UI-CHANNEL.md`。
这里只记与 agent-on-mac 有关的部分。

### 对 agent-on-mac 通用能力的三条实测反馈

**1. `desktop_do` 的 AXPress 在 Qt/QML 应用上会"成功但没发生"。**
剪映的 QML 按钮(`LVButton` 那一族)在 AX 树里带着 `AXPress`,`desktop_do` 调用
返回 `ok:true`、`method:"ax_press"`,但界面纹丝不动。实测:「草稿列表异常」弹窗的
`automationcancelBtn` 连按两次 AXPress 弹窗都在,按同一个 frame 的中心点一次
`desktop_pointer` 就关掉了。**同一个应用里窗口自己的原生按钮(`AXCloseButton`)
AXPress 是有效的**,所以这不是"这个 app 不支持 AXPress",而是自绘控件把 action
声明了却没实现。

这不是 agent-on-mac 的缺陷(它如实转发了 API 的返回值),但**对使用者是个陷阱**:
`ok:true` 会让人以为点到了。可行的改进方向是在 `desktop_do` 之后做一次 diff 回读
并在无变化时提示——本轮没有改 agent-on-mac 的代码去实现它(`mcp/server.mjs` 正被
另一位 agent 改着),把现象记在这里。

**2. `desktop_query` 不带 selector 在 Qt 应用上会漏掉大半棵树。**
剪映编辑器里,不带 selector 的 `query` 走到几十个节点就 `complete:true` 收工
(`max` 开到 5000、`max_texts` 开到 5000 也一样,`truncated:false`),时间线整棵
子树、资源面板的格子全都不在里面;同一时刻用 `selector:"[name~=MTLSVideoP:]"`
稳定命中并给得出 AXFrame。`desktop_read_window` 的文档里已经写了这件事
(「measured on a Qt editor: query returned 22 nodes and said complete」),
**这次是同一现象在另一个 Qt 应用上的独立复现**。实用结论:Qt 应用一律走 selector。

**3. 一个节点预算的坑:`max` 太小会把散文本也一起吞掉。**
`desktop_query {max:3, max_texts:400}` 在剪映上回的 `texts` 是空数组,同一时刻
`max:400` 回 30+ 条。看起来是遍历在收集散文本之前就被节点预算截断了。
用它读"界面上现在有哪些文字"的时候,`max` 也得给足。

### 用到的工具(在第一张表之外)

| 工具 | 干什么 | 实测 |
|---|---|---|
| `desktop_pointer {op:"click", x, y}` | 点没有 AX 节点的东西 | 促销弹窗的关闭 ×、「链接媒体」弹窗的按钮、资源格子悬停才出现的「＋」,全靠它。坐标一律从**相邻节点的 AXFrame** 算,不写死 |
| `desktop_input {keys, activate:true}` | 快捷键 | **不带 `activate` 的按键在后台应用上会被丢掉**:⌘Z 不带 activate 片段数不变,带了立刻撤销。所以能点按钮就别用按键 |
| `desktop_app {op:"log"}` | 想看剪映为什么报错 | **没用**:剪映的引擎日志走它自己的 alog(`User Data/Log/alog/log/*.alog.hot`,压缩格式),统一日志里只有 CFNetwork/TCC 这类系统噪声 |
| `desktop_screenshot` | 看没有 AX 的界面 | 用户切到全屏 Space 之后会 `no on-screen window`。这时候 AX 读写照常有效,只是看不了像素 |

### 自己起 helper,而不是走 MCP

`capcut_driver/axbridge.py` 直接 spawn `~/.agent-on-mac/runtime/bin/axd` 并说
newline-delimited JSON(`{id, cmd, params}` → 一行响应),没有经过 MCP server。
好处是脚本可以独立跑(`showcase.py --run` 一条命令做完全流程),坏处是拿不到
MCP 那一层的 frontGuard/frontGate 编排——所以脚本里所有动作都必须**自己**不抢前台。

两件必须注意的:

* **用 `~/.agent-on-mac/runtime/bin/axd`,不要用仓库里的 `bin/axd`**。仓库那份会
  被 agent-on-mac 自己的构建覆盖,编译中途它可能是半成品甚至不存在。
* **MCP 会话对某个应用 `desktop_session {op:"hold"}` 之后,自己起的 helper 会被
  `custody_conflict` 拒掉**(「is under another agent's custody」)。同一个人的两条
  通道也算两个 agent,要先 `release`。这条拒绝是对的,记下来免得下次困惑。
