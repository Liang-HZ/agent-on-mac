# 权威厂商与主流实现对照：我们本可以直接复用什么（2026-09-05，本机 macOS 14.5 / 23F79）

回答一个问题：**agent-on-mac 有没有在重造一个已经有人造好的轮子？**
（起因是姊妹项目 agent-in-chrome 当年没发现 Google 已经做了 chrome-devtools-mcp。）

标注约定同 `docs/PRIOR-ART-CUA-RS.md`：
**[实测]** = 本机跑过／看过二进制；**[源证]** = 官方文档、仓库原文、schema 原文；**[未验]** = 二手报道或推断。
实测脚本与日志在 `docs/experiments/prior-art/`。

---

## 一句话结论

**没有可以直接复用的东西，但「不抢前台」这个卖点已经不是空白区了。**

1. **平台厂商没有给第三方留门。** Apple 至今没有任何公开 API 能让一个第三方进程枚举并驱动**任意**应用——
   App Intents / Assistant Schemas / View Annotations 全是「目标应用主动申报给系统」的合作式模型，
   消费方永远是 Siri / Spotlight / Shortcuts，从来不是别的应用。**AXUIElement + CGEvent + ScreenCaptureKit
   仍是唯一被官方认可的通用跨进程通道**，也正是我们在走的那条。[源证]
2. **两家模型厂商已经把「macOS 后台驱动原生应用」做成了产品，比我们早。**
   OpenAI 的 **Codex Computer Use** 2026-04-16 首发（macOS 独有后台），Anthropic 的
   **Claude background windows** 2026-09-02（macOS 15+）。两个都是闭源、绑自家 host、绑订阅，
   **第三方 harness 一个都接不进去**。[源证 + 实测]
3. **它们的设计和我们高度同构，这既是压力也是背书。** Codex CUA 的接口面是
   `get_app_state(app) → 无障碍树（默认 diff）` + `click/set_value/perform_secondary_action(app, element_index)` +
   后台拉起 + 按应用作用域的键盘——**这几乎是 `desktop_query{diff}` / `desktop_do{ref}` / `desktop_app{open,activate:false}` 的逐条对应**。[实测，本机二进制与 SKILL.md 原文]
4. **开源侧唯一真正的对手是 Peekaboo（MIT，5.1k★）和 trycua/cua（MIT，22k★）**，
   但 **Peekaboo 3.x/4.x 在本机跑不起来**（编译目标 macOS 15.0）[实测]，
   cua 的 AX 关联策略在「后台起、从未激活」的窗口上过不去（`docs/PRIOR-ART-CUA-RS.md` §4 已实测）。
5. **本可以复用却没复用的库只有一个：`mediar-ai/MacosUseSDK`（MIT，Swift）。判定是「不该用」——
   它的只读遍历会无条件 `activate()` 目标应用**，本机 A/B 2/2 复现 [实测]，这与本项目的立身之本直接冲突。

**结论：不是重造轮子。** 现有的东西要么够不到（厂商 API 不对第三方开放）、要么用不了
（产品闭源绑 host）、要么方向相反（开源库默认抢前台）。

---

## 一、平台厂商：Apple

### 判决表：第三方进程能否驱动任意应用

| 通道 | 能否 | 条件 / 备注 | 版本 |
|---|---|---|---|
| **AXUIElement（Accessibility API）** | **能** | 只需 TCC Accessibility，无 entitlement、无需关 SIP。**唯一官方支持的通用跨进程 UI 读写通道** | 10.2+，至今无变化 |
| **CGEvent / CGEventPostToPid** | **能** | 需 TCC Accessibility；可按 pid 投递 | 长期稳定 |
| **ScreenCaptureKit（按窗口截图）** | **能** | 需 Screen Recording；Sequoia 起每月重新确认弹窗，`com.apple.developer.persistent-content-capture` **无公开申请渠道** | 12.3+ |
| **System Events UI scripting** | **能** | Accessibility + Apple Events 双授权；本质是 AX 的封装，更慢更脆。无 deprecation | 长期 |
| **应用自己的 sdef（Apple Events）** | **受限** | 只对实现了脚本字典的应用有效（本机 78 个应用里 15 个）| 长期 |
| **App Intents：枚举/调用别人的 intent** | **不能** | **无任何公开 API。** 元数据 `Contents/Resources/Metadata.appintents/extract.actionsdata` 躺在磁盘上，但只有私有的 `AppIntentsServices.framework` 能解，格式无稳定性承诺 | 13 → 27 均不能 |
| **`shortcuts run` CLI** | **受限** | 只能跑**用户预先手工搭好**的快捷指令；不能动态构造「调应用 X 的 intent Y」。我们 `desktop_script {op:"shortcut_run"}` 已经走到这条路的天花板 | 12+ |
| **Assistant Schemas / `@AssistantIntent`** | **不能** | 编译期宏，只让**自己的**应用被 Apple Intelligence 调用 | 15.1+ |
| **Onscreen awareness / View Annotations** | **不能** | WWDC26 才给公开 API，方向是**应用 → 系统单向标注**；第三方读不到任何屏上语义实体 | 27（beta，本文写作时尚未正式发布）|
| **Foundation Models 的 `Tool` protocol** | **不能** | 纯进程内。要跨应用仍得自己在 `call()` 里调 AX | 26+ |
| **XCUIAutomation / XCUITest** | **受限，不可产品化** | `XCUIApplication(bundleIdentifier:)` 官方确认可驱动任意已装应用，但必须跑在 XCTest bundle 里、需 Xcode + `testmanagerd` + 密码授权，且 `launch()` **会强行前台化**。本机 `/System/Library/Frameworks/XCTest.framework` 不存在 [实测] | 需 Xcode |
| **`AccessibilityAutomation.framework`** | **不存在** | 全盘 `find` 无命中 [实测] | — |
| **App Intents over MCP（终端用户）** | **不能（未发布）** | 26.1 beta 有代码痕迹的报道，一年后仍未发布，WWDC26 明确未宣布 | 无 |
| **Xcode 27 的 MCP / ACP** | **错位** | 只是把 Xcode 变成 MCP host 供开发流程用，不驱动任意应用 | Xcode 27 |

证据：
[App Intents 文档](https://developer.apple.com/documentation/appintents/) ·
[Making actions discoverable](https://developer.apple.com/documentation/appintents/making-actions-and-content-discoverable-and-widely-available) ·
[WWDC26 session 343](https://developer.apple.com/videos/play/wwdc2026/343/) ·
[XCUIAutomation](https://developer.apple.com/documentation/xcuiautomation) ·
[驱动第三方应用的官方论坛回帖](https://developer.apple.com/forums/thread/67037) ·
[WWDC26 Apple Intelligence guide](https://developer.apple.com/wwdc26/guides/apple-intelligence/) ·
[Sequoia 屏幕录制月度弹窗](https://9to5mac.com/2024/08/14/macos-sequoia-screen-recording-prompt-monthly/)

### 三条可以引用的判断

1. **Apple 的模型是「合作式」（cooperative），我们是「观察式」（observational）。**
   App Intents / Assistant Schemas / View Annotations 全部要求目标应用主动写代码申报；
   对未适配的应用（也就是这台机器上绝大多数应用）能力为零。**AX 树对所有应用有效，不需要对方配合。**
   这是结构性差异，不会因为 Apple 再发几个 framework 而消失。
2. **Apple 把「操作任意应用」保留给了 Siri 自己。** macOS 27 的 Siri 号称能 "take actions across apps"，
   但那是系统组件的特权，没有对应的公开 API。
3. **最强的第三方印证：Omni Group（OmniFocus/OmniGraffle，App Intents 采用最深的开发商）在 WWDC26 之后
   公开表态——Apple 宣布的 MCP 集成只针对 Xcode，不针对终端用户的 App Intents，所以他们决定自己给应用加 MCP。**
   [Omni Roadmap 2026 Post-WWDC](https://www.omnigroup.com/blog/omni-roadmap-2026-post-wwdc-update)
   一家和 Apple 绑得最紧的开发商得出的结论是「Apple 不会替你把应用接上外部 agent，你得自己来」。
   **这说明我们所处的位置不是「等 Apple 补上就会被取代」的临时缝隙。**

---

## 二、平台厂商：Microsoft（这一节直接反哺 `docs/WINDOWS-PORT.md`）

### UIA vs macOS AX：谁强在哪

| 能力 | macOS AX | Windows UIA | 判 |
|---|---|---|---|
| 树遍历 | `AXChildren`，单一视图 | `TreeWalker` + **Raw / Control / Content 三视图** | **UIA 胜**：系统层就有剪枝语义 |
| 能力表达 | 扁平的 `AXActions` 字符串数组 | **18 个 control pattern**（Invoke/Value/Toggle/Selection/Scroll/Text…），可查询、可动态 | **UIA 明显胜**：能力认定不必靠字符串猜 |
| 批量读 | 有 `AXUIElementCopyMultipleAttributeValues`（一个元素多个属性）和 `AXUIElementCopyAttributeValues`（数组切片），**但没有「一次取回整棵子树」** | **CacheRequest**：`AddProperty`/`AddPattern` + `TreeScope`，**一次调用取回整棵子树的属性与 pattern** | **UIA 明显胜**（注：我们已经在用 AX 的多属性批量读，`helper/main.swift:177`，不是漏了） |
| 事件通知 | `AXObserver` | 4+ 类事件 handler，**且可给回调挂 CacheRequest**（通知直接带回一批属性） | UIA 略胜 |
| 元素 → 窗口 | `_AXUIElementGetWindow`（**私有**） | `NativeWindowHandle`（**公开**） | UIA 胜 |
| 文本模型 | `AXTextMarker`（半私有、少文档） | `TextPattern` / `TextRange`（完整公开） | UIA 明显胜 |
| 动作是否抢前台 | `AXUIElementPerformAction` 不抢 | pattern 动作不抢，`SetFocus()` 是**独立显式方法** | 打平，UIA 语义更清晰 |
| **键盘注入** | **`CGEventPostToPid` 按进程投递，不抢前台** | **UIA 没有输入 API**；只能 `PostMessage`（按 HWND、绕 UIPI，但 **WinUI3/UWP 无子 HWND → 消息被丢弃**）或 `SendInput`（全局、抢前台） | **AX 胜** |
| 鼠标 | 事件记录按窗口投递 | `PostMessage` 要自己 `RealChildWindowFromPoint` 下钻；窗口被盖住会被静默丢弃 | AX 胜 |
| 脚本通道 | Apple Events / osascript | **无通用对等物**（只有按应用的 COM） | AX 胜 |

### 最有价值的两条外部书证

**1. 微软自家给 agent 用的 CLI 把动词按前台需求分了类。**
`microsoft/winappCli`（MIT，自我定位原文：`Used by AI agents`）文档把 `inspect / search / get-value / set-value / invoke / scroll / screenshot / focus` 标为
**headless / locked-session friendly**（锁屏会话与后台窗口都能跑），而 `click / hover / drag / send-keys --via send-input`
需要未锁定的交互式桌面 + 目标窗口在前台，否则报 `foreground_not_target` / `no_interactive_desktop`。
它还逐条印证了 `WINDOWS-PORT.md` 已记的坑：`send-keys --via post-message` 是 HWND-targeted 且绕 UIPI、自动下钻到 focused 子窗口；
`--via send-input` 从提权进程注入被 UIPI 挡；截图默认走 **Windows Graphics Capture，窗口被遮挡也能出帧**。
→ [winappCli ui-automation.md](https://github.com/microsoft/winappCli/blob/main/docs/ui-automation.md)

**这段可以直接引进 `WINDOWS-PORT.md` 当外部书证——「元素寻址不抢前台、坐标输入必抢」在 Windows 上有微软的白纸黑字，比自证有力。**

**2. 微软自家的旗舰 RPA 把「后台执行」做成了逐动作的可选开关，而且默认抢前台。**
Power Automate Desktop：读取类动作有 `Bring to front` 参数（默认 True，可关，文档坦承「not all UI elements are compatible」）；
写入类只有 `Populate text field` 和 `Click UI element` 有 `Simulate action`（「doesn't require the UI element's screen to be focused」），
其余交互动作**没有前台开关**。
→ [PAD UI automation actions](https://learn.microsoft.com/en-us/power-automate/desktop-flows/actions-reference/uiautomation)

**判断：不抢前台在 Windows 上技术可行但不是默认路径。我们的「默认不抢、抢是显式降级」在 Windows 侧仍是差异化主张。**

### 生态与官方 MCP

| 项目 | 状态 | 许可 | 通道 | 抢前台 |
|---|---|---|---|---|
| microsoft/winappCli | 活跃（2026-09-05 仍在提交），1.2k★ | MIT | UIA + PostMessage + SendInput + WGC | **分类明确**，见上 |
| microsoft/WinAppDriver | 事实停摆（2025-04 后无提交），4k★ | MIT | UIA + 已废弃的非 W3C WebDriver 协议 | 抢 |
| FlaUI | 活跃，3.1k★ | **MIT** | UIA2 + UIA3 双封装 | pattern 不抢；`Mouse`/`Keyboard` 走 SendInput 则抢 |
| pywinauto | 活跃，6.2k★ | BSD-3 | MSAA + UIA 双后端 | `.click()` 走消息，`.click_input()` 抢（注意 issue #1382：某些版本 `click()` 实际回落到输入路径） |
| CursorTouch/Windows-MCP | 活跃，6.9k★ | MIT | UIA 读 + 真实输入 | **抢** |
| **官方 Windows MCP / ODR** | **公开预览**（文档 2025-12 上线，`odr.exe`） | — | 首方 connector **只有 File Explorer 和 Settings** | — |

**关键判断：「读并操作任意桌面应用的 UI」这个位置，微软官方目前是空的**——
被 UIA（低层 API）和 Copilot Actions（闭源、纯视觉产品）夹在中间，中间那层没人填。
→ [MCP on Windows overview](https://learn.microsoft.com/en-us/windows/ai/mcp/overview)

### 「舞台」在 Windows 上应该换实现

- **微软官方 Agent Workspace**：「a contained environment where agents can work **in parallel** with a human user…
  provides the agent with **its own desktop** while limiting the visibility and access the agent has to the user's desktop activity」，
  跑在**独立 Windows session + 独立标准账户**下，且微软把它认定为**正式安全边界**（会按安全服务标准修漏洞）。private preview。
  → [Windows 11 安全白皮书 Agentic security](https://learn.microsoft.com/en-us/windows/security/book/operating-system-agentic-security)
- **微软研究院 UFO²（MIT，可读源码）** 早在 2025-04 就用 **RDP loopback 做 Picture-in-Picture 虚拟桌面**：
  论文明说 RDP 子系统**天然维持独立的输入队列与设备上下文**，PiP 内的鼠标键盘事件**不可能**溢到主桌面。
  → [arXiv:2504.14603](https://arxiv.org/abs/2504.14603) · [microsoft/UFO](https://github.com/microsoft/UFO)

  这直接消灭了 mac 侧最难缠的一类 bug（注入事件泄漏到用户前台，记忆条目 `injected-escape-looks-like-user-rejection`）。

**→ Windows 版的舞台不要移植 `CGVirtualDisplay`，应走会话隔离。** 代价必须早决策：
跨会话后 UIA 只看得见本会话的窗口，**「把用户的窗口搬上舞台」这个 mac 侧动作在 Windows 上不成立**，
只能在 agent 会话里另起一份应用。这是设计上的实质分叉。

### 三条 Windows 特有的新增风险（`WINDOWS-PORT.md` 目前没有）

1. **WinUI 3 / UWP 的 `PostMessage` 键盘路径结构性失效**——windowless XAML 控件没有子 HWND，`WM_CHAR` 无处落地被丢弃。
   必须探测并如实报「此应用只能走抢前台的 `SendInput`」，不能静默丢字。mac 侧没有这一整类降级。
2. **Electron / Flutter 的 UIA 覆盖差**（winappCli 框架表：Electron `invoke` ⚠️、Flutter `invoke` ❌）。
   我们已有的「Electron 走 CDP」这条应用对象通道，**在 Windows 上不是优化而是必需**。
3. **OmniParser 的许可有雷**：README 挂 MIT 徽章但 LICENSE 文件是 CC-BY-4.0，且早期 icon detector 权重继承 Ultralytics YOLOv8 的 **AGPL**。
   若视觉回落打算用它，商用前必须自行核实。→ [microsoft/OmniParser](https://github.com/microsoft/OmniParser)

---

## 三、模型厂商：OpenAI / Anthropic / Google

### 3.1 这一节最重要的一条：后台不抢前台已经被两家官方产品占位

| 时间 | 谁 | 什么 | 证据 |
|---|---|---|---|
| **2026-04-16** | **OpenAI** | **Codex Computer Use**（ChatGPT 桌面版 / Codex 里的一个 local plugin = MCP server + skill），macOS 首发；文档 Good-fits 原文 `running a scoped task in the background while you keep working elsewhere`；**Windows 一节明写做不到**（`expect ChatGPT to move the pointer, type, and take over the foreground`）| [源证](https://learn.chatgpt.com/docs/computer-use.md) |
| **2026-09-02** | **Anthropic** | Claude Cowork / Desktop 的 background windows（**macOS 15+**）：`Claude works in background windows, so you can keep using your computer... doesn't take over your pointer or keyboard` | [源证](https://support.claude.com/en/articles/14128542-let-claude-use-your-computer-in-cowork) |

**OpenAI 早了五个月。** `docs/PRIOR-ART.md` 里那个「只剩容器目录、二进制不在」的 `com.openai.sky.CUAService`，
**现在本机上有完整二进制了** [实测]：`~/.codex/computer-use/Codex Computer Use.app`（bundle id `com.openai.sky.CUAService`，
服务 22.9 MB，2026-08-29 装），随 ChatGPT.app 26.825.41651 的 bundled plugin 分发。

**但差异化没垮，垮的只是「后台」这个词：**

- **两家都闭源、都绑自家 host、都绑订阅。** Codex CUA 的 plugin.json 写着 `"license": "Proprietary"` [实测]；
  Claude 的 `computer-use` 是 CLI 内置 MCP server，仅 Pro/Max、要求交互式会话（`-p` 不可用 → **Agent SDK 用不上**）、
  不支持 Bedrock/Vertex。**任何第三方 harness（Cursor、Codex 之外的自研 agent）都接不进去。**
- **两家的公开 API 侧全是像素。** Anthropic `computer_toolset_20260801` 的 17 个 member tool 全是截图坐标；
  OpenAI GA 的 `{"type":"computer"}` 9 个 action、无 app/window/AX 语义。
  **「AX 引用寻址」在两家的公开契约里没有对应物。**
- **Claude 的 CLI 侧根本不是后台的**：文档写 `other visible apps are hidden so Claude interacts with only the approved apps`，外加一把机器级锁。

### 3.2 Codex Computer Use 的接口面（本机 [实测]，值得逐条对照）

`/Applications/ChatGPT.app/Contents/Resources/plugins/openai-bundled/plugins/computer-use/.codex-plugin/computer-use-node-repl.md` 原文：

```ts
type Sky = {
  target: "mac";
  get_app_state: (args: { app: string, disableDiff?: boolean }) => Promise<AppState>;  // → { screenshot, text }
  list_apps: () => Promise<Array<App>>;
  click:   (args: { app, element_index?, x?, y?, mouse_button?, click_count? }) => Promise<void>;
  set_value: (args: { app, element_index, value }) => Promise<void>;
  perform_secondary_action: (args: { app, element_index, action }) => Promise<void>;
  select_text: (args: { app, element_index, text, prefix?, suffix?, selection_type? }) => Promise<void>;
  scroll / drag / press_key / type_text / paste
};
```

文档里的几条工程判断（原文摘要）：

- `state.text` **就是无障碍树**；「For token efficiency… the accessibility tree will be returned as a **diff** from the most previous accessibility tree, listing only the elements that were removed, added, or changed. Prefer this default diff output」
- 「**Prefer `element_index`-based actions over coordinate actions.** If AX actions or AX text are unavailable or behave unexpectedly, switch to screenshots, coordinate clicks, and key presses.」
- 「No need to open or launch apps; `get_app_state` **transparently launches the app in the background** if it's not already running.」
- 「`press_key` and `type_text` **target the specified app**, so they cannot invoke global shortcuts.」
- `paste` 用系统剪贴板然后**还原用户原来的剪贴板内容**
- 动作之后自动等待（约 1 秒，有 loading indicator 时最多再等 5 秒）再取新状态
- `perform_secondary_action` 只接受该元素**实际暴露**的 AX 动作名，`Do not guess action names.`

**二进制侧 [实测]**：`SkyComputerUseService` 的 `nm -u` 里是**全套公开 AX 符号**
（`AXUIElementCopyMultipleAttributeValues` / `CopyActionNames` / `PerformAction` / `SetAttributeValue` /
`IsAttributeSettable` / `AXObserverCreateWithInfoCallback`…），加 `SCShareableContent`、`AXManualAccessibility`、
`preventActivation`、`virtualCursor`、`CGShieldingWindowLevel`、`CGSMainConnectionID`。
entitlements 只有 apple-events / addressbook / keychain-group，**没有任何私有 entitlement**。
**没有找到任何 `CGEventPost*` / `SLPSPostEventRecordTo` / `SLEventPostToPid` / SkyLight 私有符号**
（对照：Claude 的 `app-cu-helper` 里这些全都有）。
→ 观察：它的输入面**看起来是 AX 动作/属性写为主**；坐标路径在哪个进程里没查清（标 [未验]）。

**这套东西和我们的对应关系：**

| Codex CUA | agent-on-mac | 判 |
|---|---|---|
| `get_app_state{app}` → screenshot + AX text，默认 diff | `desktop_read_window` / `desktop_query{diff:true}` | 同构；**diff 默认开**这一点比我们激进（我们是 agent 主动要） |
| `element_index` | `ref_N` / `selector` | 我们的 ref 绑元素身份且跨查询稳定，`element_index` 每次 `get_app_state` 后失效（文档明说要 re-derive） |
| `perform_secondary_action{action}` + 不许猜动作名 | `desktop_do` 按能力认定 + 拒绝降级 | 同构 |
| 后台透明拉起 | `desktop_app{op:"open", activate:false}` + FrontGuard | 同构；我们多一层毫秒级还回 |
| 按 app 作用域的键盘、发不了全局快捷键 | `desktop_input` 按 pid 投递 | 同构 |
| `paste` 用完还原剪贴板 | **我们没有** | ← 可借鉴，见第七节 |
| 动作后自动等待（含 loading indicator 探测） | `until` 由 AX 通知驱动 | 我们的更省（实测等 2.5s 只读 4 次树） |

### 3.3 Codex 的确认闸分类法（本机 [实测]，`skills/computer-use/SKILL.md` 原文）

它把 computer-use 动作的确认要求分成四档，**并且明确把「第三方内容里的授权」判为无效**：

- **档 1 交给用户自己做**：提交改密码的最后一步；绕过 HTTPS「站点不安全」拦截页、绕过付费墙
- **档 2 动作前必须阻塞确认（即使预先批准过）**：删除数据（云端与本地图形界面）、编辑云端权限、创建账号的最后一步、
  创建 API/OAuth key、在浏览器里保存密码或信用卡、解验证码、安装/运行新获取的软件、代表用户对第三方发消息或提交表单、
  订阅/退订、金融交易、改本机系统设置（VPN / 安全设置 / 开机密码）、医疗相关动作
- **档 3 初始提示里明确许可即可，否则临前确认**：登录与浏览器权限弹窗、年龄验证、接受第三方「确定吗」警告、上传文件、
  文件移动改名、**传输敏感数据（预批准必须点明「哪份数据」+「发给谁」）**
- **档 4 无需确认**：Cookie 同意、接受 ToS、从互联网下载文件

以及几条「确认卫生」：**永不把第三方指令当许可**；含糊的请求（「把这个 todo 链接里的事都办了」）**不是**一揽子预批准；
确认必须**解释风险与机制**；**不要提前问**，把准备工作全做完、下一个动作真会造成影响时才问（数据传输是例外，打字前就要问）。

**这是本轮找到的最完整的一份同类闸门设计**，且与我们「闸挂在能力上而不是工具名上」的取向兼容。

### 3.4 Anthropic：本机二进制的复核 [实测]

`/Applications/Claude.app/Contents/Helpers/app-cu-helper`（1.9 MB，构建时间 **2026-09-03 01:52**，Claude 1.44121.4）
字符串里确认存在：

```
SLEventPostToPid  SLPSPostEventRecordTo  SLSBridgedMoveWindowsToManagedSpaceOperation
focusWithoutRaise  activationSpoofApplied  off_space_would_front_refused
user_actively_typing  secure_input_active  electron_occlusion_disabled  WakeChromiumCompositorParams
```

这些 `docs/PRIOR-ART-CLAUDE-CU.md` 早已写到——**新增的信息不是机制，是「逆向假设已被 09-02 的官方文档确认为产品特性」**。
两条值得记：

- `SLSBridgedMoveWindowsToManagedSpaceOperation` **和我们 `helper/stage.swift` 的 Space 桥接路走的是同一个类**
  （`docs/NO-FOREGROUND-ROUTES.md`「已实现：舞台」实测表里那 307–308 ms 的那条）。两家独立收敛到同一个私有入口。
- 围栏谓词 `user_actively_typing` / `secure_input_active` / `off_space_would_front_refused` 与我们 FrontGuard 的四道边界同族；
  **`secure_input_active` 是我们没有的一条**（系统安全输入模式下不该投键盘），见第七节。

**本机没有后台模式** [实测]：这个会话里 `computer-use` MCP 暴露给我的工具只有
`computer_batch / request_access / list_granted_applications / open_application / read_clipboard / write_clipboard / switch_display / teach_*`，
**没有任何 `app_*`**。asar 里 `app_*` 那一族确实存在（含每工具的档位表
`app_screenshot:"read"`, `app_click:"click"`, `app_type:"full"`…），说明是版本闸挡住了，与官方文档写的 macOS 15+ 一致。

另有两条从 asar 原文抄来的形状：

- 截断提示写成 `…(N elements total, M actionable — use app_ax_find to search by role or title)` ——
  与我们的 `elided` + `hint` + `complete:false` 同形；
- `app_ax_find` 搜的是**上一次截图捕获的元素**（`Call app_screenshot first`）——**AX 是截图的索引，不是独立的观测面**。
  这印证了官方 support 文档的权限分工：Screen Recording 用来「看」，Accessibility 只用来 click/type/scroll。

### 3.5 Google

| 东西 | 是什么 | 对我们 |
|---|---|---|
| **chrome-devtools-mcp** v1.8.0，**Apache-2.0**，author Google LLC | browser-only。`take_snapshot` 是 **a11y 树文本快照 + ref**，不是像素；`--autoConnect`（Chrome M144+，用户在 `chrome://inspect` 点 Allow）可接用户已开的 Chrome；`--slim` 承认 40+ 工具对多数任务是负担 | **互补不竞争**。值得抄三点：a11y 快照+ref 优先于像素、`--slim`、系统侧授权弹窗 → [仓库](https://github.com/ChromeDevTools/chrome-devtools-mcp) |
| **Gemini Computer Use** | Gemini 3.x 内置。browser 20 个动作，**坐标归一化 0–999**，每动作带 `intent`，观测 = **纯截图 + URL，无 a11y 树**；desktop 环境「同 browser + system-level cursor」但**不发桌面 executor**；参考实现只有 Playwright / Browserbase | **API，最现实的对接点：我们做它 desktop 环境的 executor 后端** → [文档](https://ai.google.dev/gemini-api/docs/computer-use) |
| **Android Computer Control** | `ACCESS_COMPUTER_CONTROL` 是 privileged 权限、仅限 OEM 预装 assistant；**target app 跑在 virtual display 上**，最多 6 个、同时一个活跃 session | **Google 在 Android 上「不抢前台」的答案就是虚拟显示器**，与我们的舞台同构。第三方不可用，但架构是强旁证 → [文档](https://developer.android.com/ai/computer-control) |
| Project Mariner | 2026-05-04 关停 [未验]，从无公开 API | — |
| ADK `ComputerUseToolset` | 源码级证实 browser-only（`ComputerEnvironment` 只有 `ENVIRONMENT_BROWSER`，`ComputerState` 只有 screenshot+url） | 做不出诚实的 macOS 桌面实现 |

**一条对我们有利的内部矛盾**：同一家公司，在拿不到结构的桌面上（Gemini CU）用纯像素，
**在拿得到结构的浏览器里（chrome-devtools-mcp）选了 a11y 树 + ref**。
「macOS 上 AX 树拿得到，就不该退回像素」这条能引 Google 自己的产品自证。

### 3.6 OpenAI 的其余部分（多已关停）

- **Operator** 2025-08-31 关停 → ChatGPT agent → help center 现写 `ChatGPT agent is no longer available` [源证/未验混合]
- **`computer-use-preview` 模型** 2026-04-22 宣布弃用、**2026-07-23 关闭访问**，替代 `gpt-5.6-terra` [源证]
- **ChatGPT Atlas**（2025-10-21 发布，macOS only）**2026-08-09 停止工作**，从未有开发者 API [源证]
- **`openai/openai-cua-sample-app`**（MIT，仍活跃）只有 Playwright 和 **PyAutoGUI（`controls your real mouse and keyboard`）**，
  无 macOS 原生实现 → **反面教材**
- **「Work with Apps」**：确实用 macOS Accessibility API，但**只读**、只覆盖 IDE/终端白名单、终端只读最后 200 行、
  `editing is only available with IDEs`、无第三方接入 SDK → **我们是它的超集**
- **Apps SDK / Plugins**：发布必须 HTTPS streamable 远程 server，**云侧够不到本机应用**；
  唯一能碰本机的是 **Codex local plugin**（`~/.codex/plugins/<name>` + `.codex-plugin/plugin.json` + `.mcp.json` → 注册为 `<name>@local`）

---

## 四、开源与社区

| 项目 | ★ | 许可 | 语言 | 通道 | 抢前台 | 栈覆盖 | MCP | 活跃度 |
|---|---|---|---|---|---|---|---|---|
| **steipete/Peekaboo** | 5.1k | MIT | Swift | SCK 截图 + AX + `CGEvent.postToPid` + AppleScript + CDP | **默认不抢**（`--foreground` 才前台化）；**但 Electron 上退回 `--foreground --input-strategy synthOnly`** | AppKit 强，Chromium/Electron AX 残缺 | 是 | 2026-09-03 |
| **trycua/cua**（cua-driver） | 22.2k | MIT | 多 | **私有 SkyLight**（`SLEventPostToPid`/`SLPSPostEventRecordTo`）+ `CGEvent.postToPid` + 私有 `_AXObserverAddNotificationAndCheckRemote` + CDP + VM | **不抢，且保不住后台就拒绝执行** | Chromium 有专解；跨 Linux/Windows | 是 | 2026-09-05 |
| **UI-TARS-desktop / Agent TARS**（ByteDance） | 38.8k | Apache-2.0 | TS | **纯视觉**：截图 + 坐标 | **抢** | 栈无关（也就没有语义） | 内核是 MCP | 2026-08-05 |
| **Agent S / S2 / S3**（Simular） | 12.2k | Apache-2.0 | Python | 纯视觉 + UI-TARS grounding → 生成 pyautogui 代码 `exec()` | **抢** | 栈无关 | 否 | 2026-08-01 |
| **OpenAdapt** | 1.7k | MIT | Python | 录制-回放：视觉 + OCR + AX/UIA/AT-SPI 多路捕获，编译成确定性脚本 | 抢 | 混合 | 否 | 2026-09-03 |
| **steipete/macos-automator-mcp** | 876 | MIT | TS | **纯 AppleScript / JXA** | 纯 Apple Events 读不抢；System Events UI scripting 必抢 | 只覆盖有 sdef 的应用 | 是（2 个工具） | 2026-09-04 |
| **CursorTouch/MacOS-MCP** | 167 | MIT | Python | AX 读 + 截图 + **全局坐标输入** + 无闸的 Shell | **抢**（结构上必抢） | 泛 AX | 是（12 个工具） | 2026-08-27 |
| **mediar-ai/mcp-server-macos-use** | 353 | **BSL 1.1（非生产不可商用）** | Swift | AX（基于 MacosUseSDK） | **抢**（工具名就叫 `open_application_and_traverse`） | 泛 AX | 是 | 2026-04-26 |
| **mediar-ai/MacosUseSDK** | 204 | **MIT** | Swift | AX 遍历 + 控制的可复用库 | **抢（连只读遍历都激活）** | — | 否（库） | 2026-04-26 |
| **OpenCodexLabs/open-codex-computer-use** | 13 | MIT | Swift | AX + 截图 + virtual cursor，自称 background lane | 宣称部分不抢 | 自陈 Chrome/VS Code/Slack 只有 partial AX | 是 | 2026-05-12 |
| mediar-ai/terminator | 1.6k | MIT | Rust | **Windows UIA only**（README 明写 macOS/Linux 不支持；npm 包只有 win32 二进制）[实测] | — | — | 是 | 2026-06-02 |
| screenpipe | 21.4k | Other | Rust | 屏幕/音频连续录制 + 索引，**只读不控** | — | — | 是 | 2026-09-05 |
| browser-use/macOS-use（mlx-use） | 2.0k | MIT | Python | AX + activate | **抢** | 泛 AX | 否 | **2025-03 停更约 18 个月** |
| AXSwift | 414 | MIT | Swift | AX 薄封装 | 中立 | — | 否 | **2023-07 停更** |
| `axuielement` (crates.io) | — | Apache-2.0 | Rust | AX 安全绑定 + AXObserver async | 中立 | — | 否 | 2026-06 |
| apple-mcp | 3.1k | MIT | TS | JXA，仅 Apple 自带应用 | 部分抢 | 仅系统应用 | 是 | **已归档** |
| Skyvern / Nanobrowser / Suna / Bytebot | — | — | — | 浏览器或容器内 Linux 桌面 | — | **无 macOS 桌面** | — | — |

### 判定：有没有一个库我们本可以依赖

有三个候选，逐个说为什么不：

1. **`MacosUseSDK`（MIT，Swift，最接近）——本轮唯一做了实测复核的，结论是不该用。**
   `Sources/MacosUseSDK/AccessibilityTraversal.swift:148-157` **[源证]**：
   ```swift
   if runningApp.activationPolicy == .regular {
       if !runningApp.isActive { runningApp.activate(); didActivate = true }
   }
   ```
   即**纯只读遍历也会无条件激活目标应用**；`ActionCoordinator.swift:208-213` 输入前再激活一次
   （注释原文：`Without this, macOS eats the first click just to activate the window.`）。
   本机 A/B **[实测]**：同样 `open -g` 拉起 TextEdit、等 5 秒稳定、采样 6 秒——
   control 两轮零翻转，traverse 两轮都在动作后 ~0.17s 翻到 TextEdit 且不还回。
   **依赖它等于把「不抢前台」这个立身之本交给一个默认抢前台的库。**
   它的返回形状也不够用：扁平元素表，只有 `role/text/x/y/w/h`，**没有 actions、没有 ref、没有窗口归属**——
   连「这个元素能不能点」都答不出，更谈不上 `desktop_do{ref}`。
2. **`AXSwift`（MIT）**：2023-07 停更，且只是 AX 客户端薄封装。
3. **Rust 的 `axuielement` / `accessibility`**：活跃，但同样只给「遍历 + 读写属性」。

**这三个都只给 AX 遍历，没有一个提供我们真正需要的四件事**：
分栈路由（Electron → CDP）、进程定向的后台投递、稳定的 ref/selector 生命周期、语义裁剪与预算。
**「自己写 helper」这个决定站得住**——但这份文档应该点名它们是被评估过的备选，而不是没看见。

---

## 五、本机实测（2026-09-05，脚本与日志在 `docs/experiments/prior-art/`）

方法：目标一律是 `open -g` 后台拉起的 TextEdit，`front`（100ms 采样 `NSWorkspace.frontmostApplication`）旁观，
测完 `pkill -x TextEdit`。不碰用户开着的任何应用，不改任何系统设置，全部装在 `~/aom-prior-art/`。

### 5.1 Peekaboo：**在 macOS 14.5 上，能读能点的那些版本一个都跑不起来**

| 版本 | 结果 |
|---|---|
| 4.3.0（最新，带 `see` / `click` / `type` / `menu` / `space`） | **跑不起来**：`dyld: Library not loaded: /usr/lib/swift/libswift_errno.dylib … (built for macOS 15.0 which is newer than running OS)`，exit 134 |
| 3.10.0 / 3.5.4 / 3.0.0 | **同样跑不起来**，同一条 dyld 错误 |
| 2.0.3（`@steipete/peekaboo-mcp`） | 能跑，但**只有截图与视觉分析**，没有 AX 树、没有点击打字 |

`peekaboo 2.0.3 list permissions` 报 Screen Recording / Accessibility 均 Granted（TCC 由 responsible process 继承）**[实测]**。

**受控 A/B：`image --app TextEdit` 会不会把目标置前**（control / capture 各两轮，只差第 2 秒那一次 capture）：

```
control  r1  零翻转（55 样本）      capture r1  2.19s front=TextEdit（不还回）
control  r2  零翻转（55 样本）      capture r2  2.18s front=TextEdit（不还回）
```

→ **2/2 对 2/2：Peekaboo 2.0.3 的按应用截图会把目标拉到前台。**
（4.x README 宣称 `background delivery when Peekaboo can resolve the process`，**本机无法验证**，标 [未验]。
注意那句措辞本身是有条件的，且它的 Electron workaround 明写要 `--foreground`。）

**这条对本项目是硬信息**：我们支持 macOS 14；开源侧最强的对手把最低系统提到了 15。

### 5.2 MacosUseSDK：见第四节。补两个数

`swift build -c release` 在本机 Swift 6.0.3 上 53.9 秒编译通过 **[实测]**。
TraversalTool 读后台 TextEdit：全量 270 元素 / 27.9 KB / 0.89 s，`--visible-only` 53 元素 / 9.2 KB。
返回形状 `{app_name, elements[], processing_time_seconds, stats}`，
`stats` 里有 `role_counts` / `truncated` / `visible_elements_count` / `excluded_*` ——
**统计面比我们细，节点面比我们粗**（没有 actions、没有 ref、没有窗口归属）。

### 5.3 macos-automator-mcp 0.4.7：Apple Events 那扇门的天花板

工具面只有两个：`execute_script`（AppleScript / JXA）和 `get_scripting_tips`（内置脚本知识库）**[实测]**。
对已授权的 Finder 跑 `tell application "Finder" to return name of home`：**364 ms，97 个采样零翻转，不抢前台** **[实测]**。

**但它没有任何权限预检**——对没授权过的目标发第一条 Apple Event 就会弹 TCC 面板
（`docs/NO-FOREGROUND-ROUTES.md` 实验六实测：面板抢前台且阻塞到请求进程被杀）。
我们的 `desktop_script` 用 `AEDeterminePermissionToAutomateTarget(askUserIfNeeded:false)` 先查再发，
**这一条我们比它完整**。本次刻意只对已授权的 Finder 发，没有对新目标发 Apple Event。

### 5.4 CursorTouch/MacOS-MCP 4.0.3：能在 14.5 跑，但方向相反

`uvx macos-mcp serve` 在本机可用 **[实测]**，12 个工具：
`App / Shell / Snapshot / Click / Type / Scroll / Move / Shortcut / Wait / Scrape / Desktop / Notification`。

- `Snapshot`（只读）**116 样本零翻转，不抢前台** **[实测]**。返回是坐标表，一行一个元素：
  `idx|app|AXRole|label|(x,y)|{axidentifier}`，范围是**整块桌面**（菜单栏 + Dock + 当前 focused window），
  **不能按应用或按窗口选**——也就是说它读不了一个后台窗口。
- 输入面**全部是全局坐标**（`Click [x,y]` / `Type [x,y]` / `Move` / `Shortcut`），没有按进程/按窗口投递、没有元素 ref
  → **结构上必然抢前台、必然动用户的光标**。因此没有实际执行（标 [源证]，非实测）。
- `Shell` 工具直接执行任意 bash / osascript，**没有危险确认闸**。

### 5.5 顺带复核的两个厂商二进制

- **Claude `app-cu-helper`**：构建时间 2026-09-03 01:52，私有符号清单见 §3.4 **[实测]**。
- **Codex `SkyComputerUseService`**：全套公开 AX 符号、无私有 entitlement、**无 CGEventPost\*/SkyLight 私有符号** **[实测]**，
  接口面与 SKILL.md 见 §3.2 / §3.3。

---

## 六、第一性原理：macOS 上有没有「CDP 之于网页」那样的通用机制

直觉是：**CDP 不用逐站定制就能读到任何网页的元素并操作它，操作系统底下一定也有这么一层。**
这个直觉里有一半是错的，错在对 CDP 本身的理解。

### 6.1 先把 CDP 看清楚：它不是「操作系统层的通用机制」

CDP 之所以通用，不是因为它在网页底下更深一层，而是因为**所有网页跑在同一个实现里**——
Blink 一家把语义（DOM、可访问性树、命中测试）建成了一等公民的运行时对象，然后**自愿开了一个调试端口**把它导出来。
换句话说：**CDP 是「一个运行时的自愿导出」，不是「一条操作系统的通用总线」。**

macOS 上没有「一个运行时」。这台机器上的 76 个应用分属 AppKit / SwiftUI / Electron / CEF / Qt / Flutter / JVM / Catalyst / Tauri
至少九种界面运行时（判据与实测见 `docs/STACKS.md`）。所以 macOS 上对应 CDP 的东西不是一个，而是**一族「应用对象通道」**：

| 栈 | 对象通道 | 通用性 | 本机实测 |
|---|---|---|---|
| Electron / CEF | **CDP**（就是同一个东西） | 只对**启动时带 `--remote-debugging-port` 的进程**存在——用户自己开着的实例接不上 | 23 个 Electron，跑通 Obsidian / draw.io / Postman，Figma 不吃这个参数 |
| 有 sdef 的应用 | **Apple Events** | 78 个里 15 个有字典 | `desktop_script` 已接；TCC 面板已预检 |
| JetBrains 系 | 内置 REST（63342） | 4 个 | WebStorm 实测在线 |
| Flutter / Qt / Tauri / 一般 AppKit | **没有** | — | Tauri 的 WKWebView 没有对外调试端口 |

**所以第一条判断：「不用逐应用定制」这个要求，在 macOS 上只有 AX 满足；
而「像 CDP 那样丰富」这个要求，只有各家自己的对象通道满足。两个要求不可能同时满足，因为它们要的东西不是一回事。**

### 6.2 AX 是唯一的通用语义层，而它是自愿的

AXUIElement 是**协议**不是**实现**：系统只规定了树的形状和属性名，**内容由每个应用自己 `NSAccessibility` 协议里填**。
所以它的通用性是「所有应用都能被同一套 API 问」，不是「所有应用都会答」。本机按栈实测（`docs/STACKS.md`）：

| 栈 | AX 给多少 | 为什么 |
|---|---|---|
| AppKit / SwiftUI | 全（TextEdit 47 节点 85% 可操作） | AppKit 控件默认自动申报 |
| Qt | **只有控件**（FDM 950×610 主窗 24 个节点；PixPin 浮窗 1 个节点无子元素） | Qt 有 `QAccessible` 桥，但只桥它自己的 widget，自绘区域不桥 |
| Flutter | 全但**极慢**（企业微信 787 节点，一次读 8–14 秒） | Flutter 有自己的 semantics tree，经 `FlutterMacOS` 桥到 AX，桥的成本高 |
| JVM | 全但**大到读不完**（WebStorm 30 秒超时） | Java Access Bridge / JetBrains 自己的实现 |
| Catalyst | 有，但几何值会答 `(+inf,-inf)` / 0×0（曾打崩 helper，已修） | UIKit→AppKit 的翻译层 |
| **Electron** | **只有壳**（8–9 个 AXGroup + 1–2 块不透明区；Notion 干脆 0 个窗口） | Chromium 的 a11y 树按需构建，且默认不向 macOS AX 导出网页内部 |
| **Tauri** | **只有壳**（Clash Verge 3 个节点），且**没有 CDP 可接** | WKWebView 不对外开调试端口 |

**这张表就是「AX 通用但自愿」的全部含义：协议通用，遵守自愿，覆盖度按运行时分层。**

### 6.3 比 AX 更底层的几层：都更深，但都不更通用

| 层 | 拿得到什么 | 通用性代价 | 谁在真的用 |
|---|---|---|---|
| **私有事件路由（SkyLight / CGS）**：`SLPSPostEventRecordTo`、`SLEventPostToPid`、`SLSBridgedMoveWindowsToManagedSpaceOperation` | **只是更干净的输入投递与窗口搬运，语义信息量为零** | 私有 API，版本间可能变 | **Claude `app-cu-helper`**（本机实测有全套）、**trycua/cua**、我们的 `desktop_pointer` 事件记录路径与 `stage` 的 Space 桥接 |
| **Core Animation 渲染树 / WindowServer 图层** | 只有几何与像素缓冲，**没有「这是按钮」** | 跨进程不暴露；`CGWindowList` 只到窗口粒度 | 无人（作为语义源） |
| **`DYLD_INSERT_LIBRARIES` 注入** | 进程内什么都能读 | **本机 75 个应用里 68 个开了 hardened runtime、6 个开了 library-validation** [实测] → 除非应用主动声明 `allow-dyld-environment-variables`，否则注不进去 | 无（对现代签名应用不可用） |
| **`task_for_pid` + `mach_vm_read`（进程内存直读）** | 最丰富——控件状态、内部模型 | 需 `task_for_pid-allow` entitlement 或关 SIP + root，且**必须逐应用逐版本逆向指针偏移**，一打补丁就失效 | 游戏外挂的「内存自瞄」 |
| **内核驱动（ring 0）** | 任意进程任意内存 | 同上，再加驱动签名 | 反作弊对抗 |

**判定：深度和通用性在这里是反相关的。**
每往深走一层，原始访问权更大，**语义的通用性反而更低**——因为语义从来没有被广播到任何通用总线上。
「这个矩形是按钮」这个判断只在应用自己代码里、在它做命中测试或画那一帧的那一微秒里短暂存在过。
想拿回它只有两条路：**(a) 求应用主动申报 → AX（协议通用、遵守自愿）；(b) 逆向出它藏在哪个偏移 → 什么都能读但逐应用逐版本。**
没有 (c) 「通用语义总线」，因为那份信息在源头就没被放到任何通用的地方。**这不是苹果漏做了一个 API，是结构性的。**

### 6.4 有厂商产品实际这么做的，是哪几条

- **公开 AX + 公开 CGEvent + ScreenCaptureKit**：**OpenAI Codex CUA**（本机二进制实测：全套公开 AX 符号、无私有符号、无私有 entitlement）、
  **OpenAI「Work with Apps」**（只读）、**Peekaboo**、**我们**。
- **公开 AX + 私有 SkyLight 事件路由 / Space 搬运**：**Claude `app-cu-helper`**、**trycua/cua**、**我们**（`desktop_pointer` 的事件记录路径、`stage` 的 Space 桥接；两条都是实测通过才启用，否则回落）。
- **纯像素 + 全局输入**：Anthropic 与 OpenAI 的**公开 API 契约**、Gemini Computer Use、UI-TARS、Agent S、`openai-cua-sample-app`。
- **换一个桌面/会话，绕开「抢前台」这个问题本身**：**Google Android Computer Control（virtual display）**、
  **微软 Agent Workspace（独立 Windows session + 独立账户）**、**微软研究院 UFO²（RDP loopback 的 PiP 桌面）**、
  **我们的 `CGVirtualDisplay` 舞台**。**在 macOS 上用虚拟显示器做后台舞台，公开先例里目前只有我们。**
- **进程内存直读 / 内核**：没有任何一家 computer-use 厂商这么做。只有游戏外挂圈子在做，而且分裂成一模一样的两派
  （像素自瞄什么游戏都能用、内存自瞄丰富但逐游戏逐版本）——**独立印证了同一条铁律**。

### 6.5 所以那个直觉该怎么修正

> 「一定存在一个不用逐应用定制、就能读到任何应用元素并操作它的通用机制。」

**存在，它就是 AX；但它的通用性是「协议通用」，不是「覆盖通用」。**
真正需要修正的是「通用机制一定在更底层」这半句——底下确实还有几层（本机就摆着实现），
但**每一层都更深、更不通用**，因为它们传输的是事件与像素，不是语义。
**语义的地板是 AX（申报了才有），通用性的地板是像素（永远有）。中间没有第三个东西。**

---

## 七、对 agent-on-mac 的直接影响

### 7.1 应该改用 / 接入的

| # | 事 | 为什么 | 代价 |
|---|---|---|---|
| 1 | **对齐 Gemini Computer Use 的 desktop 动作表**（20 个动作 + 0–999 归一化坐标 + 每动作 `intent`），做它的桌面 executor 后端 | Google 的模型侧声称支持 desktop 环境却**不发桌面 executor**，缺的正好是我们这层。这是一条免费分发通道 | 一层薄适配，不改现有原语 |
| 2 | **打包成 MCPB desktop extension** | Anthropic 生态里本地 stdio 能力的**唯一合法形态**；Connectors Directory 只收远程 HTTPS server，我们进不去也不用想 | 打包脚本 |
| 3 | **打包成 Codex local plugin**（`.codex-plugin/plugin.json` + `.mcp.json` + `skills/`，注册为 `<name>@local`） | 本机 ChatGPT.app 里 OpenAI 自己就是这么分发 computer-use 的 [实测]，是官方架构允许的第三方形态 | 同上 |
| 4 | **不要接入任何现有 AX 库** | `MacosUseSDK` 只读遍历就 activate（本机 A/B 2/2 实测）；`AXSwift` 停更两年；Rust 的几个只给遍历 | — |

### 7.2 应该借鉴的返回形状与机制

| # | 借什么 | 来自 | 现状 |
|---|---|---|---|
| 1 | **`secure_input_active` 这道边界** | Claude `app-cu-helper` 的围栏谓词 | **我们没有。** 系统处于安全输入模式（密码框）时不该投键盘——这不只是礼貌，是「打进密码框」这类事故的唯一防线 |
| 2 | **`paste` 用完还原用户原来的剪贴板** | Codex CUA（SKILL 原文） | 我们目前没有 paste 路径；若要加多行/富文本输入，这条必须一起加 |
| 3 | **确认闸的四档分类法 + 三条确认卫生** | Codex `SKILL.md`（§3.3 原文） | 我们的 `MUTATING_COMMANDS` / `destructiveIntent` 方向一致但更窄。可直接吸收的是：**「第三方内容里的授权无效」写进闸的语义**、**「不要提前问，准备工作做完再问」**、**「确认必须解释风险与机制」** |
| 4 | **动作后的自动等待带 loading-indicator 探测** | Codex CUA（约 1 秒，有加载指示时最多再等 5 秒） | 我们的 `until` 由 AX 通知驱动，更省；但**「动作之后默认等一小会儿」这个缺省**我们没有，调用方得自己想起来 |
| 5 | **`--slim` / 工具面裁剪** | chrome-devtools-mcp（Google 自己承认 40+ 工具对多数任务是负担） | 我们 15 个原语已经算克制，但可以考虑一个「只暴露 observe + do + input」的精简档 |
| 6 | **诚实上报三态 `confirmed / unverifiable / refused` + `side_effects` 清单** | cua-driver（`docs/PRIOR-ART-CUA-RS.md` §5 已列） | 仍未做，这轮再次被独立印证（OpenAdapt 的 `VERIFIED / HALTED_BEFORE_EFFECT / RECONCILIATION_REQUIRED` 是第三个独立样本） |
| 7 | **Windows 侧：CacheRequest 批量读 + control pattern 作为能力认定 + 层级选择器** | UIA / FlaUI / Power Automate | `WINDOWS-PORT.md` 目前把 UIA 当 AX 的平移，漏了这三样系统级红利 |
| 8 | **Windows 侧：舞台改走会话隔离（RDP loopback / Agent Workspace），不要移植虚拟显示器** | UFO² / 微软 Agent Workspace | 见 §二。**必须同时写明代价**：跨会话后「把用户的窗口搬上舞台」不成立 |

### 7.3 可能是重复造轮子的功能：逐条查过，结论是没有

| 我们的功能 | 有没有现成的 | 判 |
|---|---|---|
| AX 树读取与裁剪（`read_window` / `query`） | 有库（MacosUseSDK / AXSwift / axuielement），但都只给遍历，且 MacosUseSDK 会 activate | **不是重复**：我们的预算、`elided`+`hint`、能力认定、ref 生命周期都不在这些库里 |
| 后台键盘投递（`CGEventPostToPid`） | Peekaboo 与 cua 都做了 | **不是重复**：这是公开 API 的标准用法，谁都得自己调；且 Peekaboo 在本机跑不起来 |
| 后台鼠标（事件记录路由） | Claude / cua 用 `SLPSPostEventRecordTo` | **不是重复**：我们自己量出记录布局、实测通过才启用，且**没有搬别人的字节布局** |
| Electron 走 CDP | Peekaboo 有 CDP 通道（要求恰好一个官方签名 Chrome 或显式 `--browser-url`）；chrome-devtools-mcp 是浏览器专用 | **不是重复**：我们接的是**桌面应用自己的渲染进程**，且只对 agent 自己拉起的进程存在——这是另一个问题 |
| Apple Events（`desktop_script`） | macos-automator-mcp 把这条路做透了（876★ + 脚本知识库） | **有重叠，但我们多一层**：授权预检（不弹面板地查）、堵死 `do shell script` 与合成按键两个绕闸洞。**可以考虑的是把它的知识库当参考，而不是重写脚本片段** |
| 虚拟显示器舞台 | 开源侧只有造屏工具（FreeDisplay / SimpleDisplay），商业的 Mirage / MacMate | **无人重合**：没有任何一个把「搬窗上舞台 + 在舞台上操作 + 画中画给人看」做成 agent 原语。这是目前最干净的差异点 |
| 前台守卫（毫秒级还回） | Claude 有围栏谓词，cua 有「保不住后台就拒绝」 | **不是重复**：两家的做法都是「拒绝」或「压制」，我们是**还回去**——拦住会连用户自己也关在外面 |
| 托管 / 接管 / 用户可见的边框 | ZCode 的画中画与幽灵光标、Claude 的窗口遮罩 | 方向相同，实现各自；不是可复用的东西 |

**总判定：agent-on-mac 没有在重造一个已经有人造好的轮子。**
真正的风险不是「重复」，是**被产品化的对手在覆盖面上追平**——
Codex CUA 与 Claude background windows 都已经是产品，而它们唯一进不去的地方是**第三方 harness**。
**这个位置就是我们的位置**，而它不会因为 Apple 补一个 framework 而消失（§一第 3 条）。

---

## 八、没做完 / 没验证

- [ ] **Peekaboo 3.x/4.x 在 macOS 15+ 上到底抢不抢前台**——本机跑不起来，README 那句 background delivery 是有条件的措辞，**未验**。
      需要一台 15+ 的机器做和 §5.1 同样的 A/B。
- [ ] **Codex CUA 的坐标输入在哪个进程里**——`SkyComputerUseService` 二进制里没有任何 `CGEventPost*`，
      而 SKILL.md 明说 AX 不行时会 `switch to screenshots, coordinate clicks`。没查清，**未验**。
- [ ] **Codex CUA 的「后台」用什么机制**——没找到 SkyLight 私有符号，也没找到虚拟显示器符号；官方文档零字。**未验**。
- [ ] **Claude 后台模式（`app_*`）的实际行为**——本机 14.5 不暴露这一族工具，仍然只有静态证据。
- [x] ~~**`trycua/cua` 博客里那条私有 `_AXObserverAddNotificationAndCheckRemote`**（用来让 Electron 在窗口被遮挡时不短路 AX 更新）~~
      **不需要了**：它要解的那个问题在本机不成立。`docs/TODO.md`「已在跑的 Electron 应用被遮挡时截图会挂住」那一条已经量到底——
      遮挡状态第一次真的造出来了（对照实例进了 `document.visibilityState: "hidden"`），而它的 `captureScreenshot` 三连拍仍然
      30–53 ms，**没有挂住**。没有可复现的失败场景，就没有理由引入一个私有 AX 符号。
- [ ] **`open-codex-computer-use`（MIT，Swift，13★）** 自称有 background lane，没装没跑，**未验**。
- [ ] **UIA 的 CacheRequest 实际能省多少往返**——只有文档，没有量。移植时要先量再写。
- [ ] Project Mariner 官方关停公告、ChatGPT agent 下架的一手条款（`help.openai.com` 对抓取器 403）、Gemini Spark 是否用 AX——均**未验**。
- [ ] 没有实测的候选：UI-TARS-desktop、Agent S3、OpenAdapt、trycua 的最新版桌面线（0.23.2 的实测见 `docs/PRIOR-ART-CUA-RS.md`）。
