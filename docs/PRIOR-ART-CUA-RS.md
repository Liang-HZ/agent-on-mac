# cua-driver-rs 0.23.2 实测：browser use 与后台不抢焦点

调研日期 2026-09-04。cua-driver 0.12.6 → 0.23.2（官方 `update --apply`，2026-07-27 旧版实测见
agent-in-chrome 仓库 `docs/internal/对比-cua-driver.md`）。

名字澄清：本文件说的是 **Cua AI（trycua）的 cua-driver-rs**，bundle id `com.trycua.driver`；
`PRIOR-ART.md` 里分析的是 **OpenAI 的 CuaDriver**（`com.openai.sky.CUAService` 残留）。
两个产品名字几乎一样，不是同一个东西。

标注约定：**[实测]** = 本机跑过；**[源证]** = 工具 schema/帮助原文；**[未验]** = 尚未验证。

---

## 一句话结论

0.12.6 → 0.23.2 跨了约 20 个 minor 版本，用户的观察属实：

1. **browser use 成了完整闭环**：prepare → bind → 读页（`semantic_v2`，整页 1,852 字符）→
   后台点击/打字 → 无前台截图，全程不抢焦点、不扰用户。
2. **「后台不干扰」成了贯穿性设计**：连桌面动作层都有一个 background → foreground
   显式升级的「尽力后台」梯子，且每个动作都诚实上报 `effect: confirmed | unverifiable | refused`。
3. **但它在「后台起、从未激活」的窗口上有一堵 AX 墙**——同一堵墙 agent-on-mac 能穿过去
   （见第四节），这是本次调研最有价值的对照。

---

## 一、升级记录

- `cua-driver check-update` → 0.23.2；`update --apply` 一次成功 **[实测]**。
  0.12.6 时代官方安装脚本缺 `cua-cursor-theme` 装不上的 bug 已不存在，不再需要手工装。
- TCC 授权（Accessibility + Screen Recording）升级后保留 **[实测]**；遥测仍是 disabled
  （persisted）**[实测]**。签名依旧 `Developer ID Application: Cua AI, Inc. (YCK386LBJ7)`。
- ZCode MCP 注册：`~/.zcode/cli/config.json` → `mcp.servers["cua-driver"]` 一直在，
  原为 `enabled: false`，本次已改 `true`。**首次使用需重载 ZCode 会话才连上。**

## 二、browser use 实测 **[实测]**

隔离 profile 全链路（长连线 MCP stdio，Python 客户端驱动）：

| 步骤 | 结果 |
|---|---|
| `browser_prepare {allow_launch:true, isolated_new}` | 起一个 driver 拥有的隔离 Chromium，`side_effects` 14 项逐项上报（`foregrounded_window:false`、`launched_browser:true`…） |
| `list_windows` | 14 个窗口（1 个主窗 1200×944 + 一堆内部窗），**全部 `is_on_screen:false`**——浏览器彻底不在屏幕上 |
| bind（`get_browser_state` pid+window_id） | 13 个窗口拒绝：`no CDP target correlates — refusing rather than guessing`；主窗绑定成功，产出 session 级 `target_id`/`tab_id`（永不暴露 CDP 原生 id） |
| `browser_navigate` example.com | ok，且上报 `refs_invalidated:true` |
| 读页 `semantic_v2` | **整页 1,852 字符**：`outline`（语义大纲）+ `refs`（带 role/actions/visibility 的动作引用）。对照：旧版 AX 路读 Chrome 61,809 字符零网页内容；agent-in-chrome ~10K |
| 后台点击 `browser_click` 默认 trusted 路线 | **拒绝**：`route_unavailable`——trusted 输入保不住后台姿态时宁可拒也不前台化（schema 原文：refuses rather than foregrounding） |
| 后台点击 `input_route:"dom_event"` | 成功：`delivery:{mode:"background"}`，页面真实跳转 iana.org；同时诚实上报 `effect:"unverifiable"`（派发不等于激活，让调用方自己刷状态验证） |
| 后台打字 `browser_type` | 成功：`delivered_count:17`（"cua driver 0.23.2" 恰好 17 字符），`mode:"background"`，走 CDP Input domain |
| `include_screenshot:true` | 截图成功且不前台化窗口，坐标空间 `viewport_css_px` |

要点：

- **读、导航、打字、截图、合成点击全在后台完成**；可信鼠标输入（trusted）在后台姿态下
  会拒绝——设计上「不前台化」优先于「动作成功」。
- 会话作用域：browser target/tab/ref 全挂在 lifecycle session 上。
- **一次性 CLI `call` 是坑 **[实测]**：每次 `cua-driver call` 是独立 transport lease，
  call 退出 → 隐式 session 结束 → session 名下的 driver 拥有浏览器被回收（表现为
  「prepare 成功后进程秒退」）。正确用法是长连线 MCP（宿主本来就是这么用的）。
- session 名字一次性：进程结束后同名 session 不能复活，要么 `start_session` 显式复活，
  要么换名。复用旧名会得到 `session 'x' has ended` 拒绝 **[实测]**。

## 三、后台桌面线实测 **[实测]**

- `launch_app`：后台起 TextEdit，返回 `launch_state:{process_running, window_ready}` +
  **`self_activation_suppressed:true`**——焦点留在用户当时的 wpsoffice 上，且这是
  「抢焦点压制复核跑过并生效」的诚实上报，不是宣称。
- `type_text`（`AXSetAttribute(kAXSelectedText)`，零键击合成）的
  **尽力后台梯子** [源证]：`background`（AX 写入 → 必要时 CGEvent，不抢焦点）→
  `foreground`（短暂前台化 + 打字 + **还原原前台**，显式最后手段）。
  对网页内容（AXWebArea 祖先）拒绝拿 AXValue 冒充确认，返回 `effect:"unverifiable"`。
- `verify_state` [源证]：确定性谓词校验，「unknown 永不暗示成功」。
- `press_key`/`click`/`scroll` 都按 target pid 投递（`CGEventPostToPid` 一族）。

### 遇到的墙：后台起、从未激活的窗口

后台启动的 TextEdit，其窗口在 WindowServer 里存在（CGWindowID 归属正确），但
**pid 下 0 个 AXWindow 报告这个 CGWindowID**。cua-driver 的处理：

- `get_window_state` **故意返回空树** + `degraded_reason`：「硬给元素会误导下一步动作」
  （misground 预防）；
- `type_text` 即使显式给 window_id 也拒绝：`off_space_or_ax_unresolved`——
  「后台输入被拒，免得落进同进程兄弟窗口」，推荐升级 `delivery_mode:"foreground"`；
- 观察（截图/list_windows）始终可用。

三条后台输入路线（accessibility / window_pointer / pid_keyboard）全部如实拒绝。**诚实，但过不去。**

## 四、关键对照：同一堵墙，agent-on-mac 穿过去了 **[实测]**

同一 pid 61039、同一时刻、同一窗口：

| | cua-driver 0.23.2 | agent-on-mac |
|---|---|---|
| 读 | AX 关联失败 → 故意空树 | `desktop_query` 完整读到 AXWindow + 可编辑 AXTextArea（47 节点，complete） |
| 写 | 全部拒绝，推荐 foreground | `desktop_do {set AXValue}` 一次成功，文本落地已验证 |
| 焦点 | — | 全程无激活、无指针移动 |

原因：cua-driver 要求 CGWindowID↔AXWindow 精确关联才肯给元素（宁拒不猜）；
agent-on-mac 不依赖这层关联，直接走 AX 树（`AXWindows`/focused+main 解析）。
**结论：在「后台起、未激活」这个 seam 上，agent-on-mac 强于 cua-driver 0.23.2，
不需要向它学任何东西；它值得学的是别处（下节）。**

## 五、对 agent-on-mac 有直接参考价值的设计 **[源证]**

1. **副作用清单上报**：`browser_prepare` 返回 14 项 `side_effects` 布尔清单；
   `launch_app` 返回 `self_activation_suppressed`。比单说「成功」信息量大得多，
   可直接套到 helper 的 launch/open 类动作返回里。
2. **effect 三态**：`confirmed | unverifiable | refused`，尤其 `unverifiable`——
   不冒充确认，并附 `escalation`（原因 + 建议）。agent-on-mac 动作层「诚实上报」的
   成熟外部参照。
3. **「宁拒不猜」的拒绝语义**：`refusing rather than guessing`、`ambiguous_window_target`
   带候选列表。拒绝时给「下一步怎么办」（escalation.recommended）。
4. **故意空返回**：AX 关联失败时返回空树 + `degraded:true` + 原因，而不是给错位的元素。
   agent-on-mac 的读树在拿不到窗口时可以借鉴这个形状（现在是报错/空，缺「为什么空」）。
5. **尽力后台梯子**：background → foreground 是显式参数，且 foreground 要「还原原前台」。
   与 agent-on-mac 的 stage/一次性还回同族，但「梯子 + 升级建议」的表述更系统。
6. **session 生命周期管资源**：浏览器、cursor、录制都挂 session，session 死资源清，
   不留孤儿进程。agent-on-mac 的测试产物清理（「实验不动用户窗口，产物验证为空再清」）
   可以机制化成同样的归属关系。
7. **读页契约**：`semantic_v2` = outline（语义大纲）+ refs（动作引用 + visibility）+
   opaque continuation，整页千字符级。agent-in-chrome 的 read_page 可对照压缩。

## 六、分工建议

- agent-on-mac 仍是桌面主场，且在后台未激活窗口这个 seam 上独强。
- cua-driver（已启用）可当**浏览器后台批处理**用：不需要登录态的网页任务，
  全后台跑完不碰用户屏幕；跨平台（Linux/Windows）是它独有。
- 需要用户登录态的网页任务仍归 agent-in-chrome（0.23.2 有 `--grant existing-profile`
  接管已登录 profile 的通道 [源证]，但门槛仍在，**未验**）。

## 七、未验证

- [ ] `--grant existing-profile` 接管已登录 Chrome/Edge 的实际体验
- [ ] trusted 点击在窗口可见时的成功率（本次全在后台姿态）
- [ ] `verify_state` 谓词、`browser_download`/`browser_dialog`/`browser_set_input_files`
- [ ] capability manifest（bounded 模式）限制工具/app/origin 的实际用法
- [ ] macOS 14.5 上 AX 墙是版本行为还是本机状态（agent-on-mac 能读说明 AX 本身可达，
      是 cua-driver 的关联策略过严，未做反证实验）

## 八、补记：基准实测把第二节的结论打了折（2026-09-04）

同日把 cua-driver 0.23.2 放进五家浏览器基准（同一套 4 页 7 任务、同一任务书、subagent 执行、
见证日志核验；报告见 agent-in-chrome 仓库 `docs/internal/五家浏览器自动化基准-完整对比-20260903.md` §9，
证据 `基准证据-20260903/报告-cua-driver.md`）：

- **完成度 6.5/7、292 次调用、85 分钟、58.9M tokens——效率全场垫底**（AIC：7/7、72 次、11 分钟、2.43M）。
  T4 网络取证 partial：它没有网络观测工具，legacy `page` 工具在 standard 模式被拒，token 靠工具外 curl 补。
- **主导因素是稳定性**：driver-owned 浏览器寿命 3–7 分钟，一轮死 7 次、9 实例接力（T2 重做 4 轮）。
  本节第二节「browser use 成了完整闭环」的判断只在我的 happy-path 探索里成立，负载一上就被实例寿命击穿。
- **trusted 输入对自家浏览器是无条件策略拒绝**（置前也不解），可用通道只剩 dom_event 合成 +
  原生 CGEvent（需置前）——「后台不扰」与输入可用性互斥。
- **唯一赢面**：纯 div 滑块全场五家全靠合成事件或失败，cua-driver 是唯一用真实受信任鼠标手势通过的
  （原生 CGEvent 拖拽，见证 finalLeft=328）——桌面血统红利的实证，代价是必须把窗口置前。
- `browser_dialog` 对同步 confirm 自证死锁（向被 confirm 冻结的页面注入 JS 永远超时），只能找原生对话框窗口按 Return。

分工建议（第六节）据此修正：**浏览器任务不要交给 cua-driver**（agent-in-chrome 保留主场）；
它的价值在桌面侧原语设计与「诚实上报」的返回形状（第五节清单不变），
外加一条 agent-on-mac 应当跟进的提醒——**我们自己的浏览器内合成事件路径从未在基准里赢过滑块，
而桌面 CGEvent 手势可以**，这条配方值得写进技能文档防「可发现性缺口」（对照五家报告 §5.3）。
