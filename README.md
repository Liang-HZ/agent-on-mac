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

21 个工具：观察（read / find / wait_for / wait_stable / windows / menu /
screenshot / apps / health）、动作（click / click_at / set_value / type / key /
scroll / drag）、生命周期（open / quit / activate）、组合（batch）、
留痕（trace）。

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
- **权限面小**：只需要 Accessibility；Screen Recording 可选（只影响截图）
- **可通读**：一个 Swift 源文件 + 一个零依赖 Node 文件，编译产物 172KB，无遥测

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
npm test              # 五个套件、67 项断言，含套件间清理
```

单跑：`test/smoke.mjs`（协议层）、`test/e2e.mjs`（TextEdit + 计算器）、
`test/e2e-controls.mjs`（自带 fixture 应用，每类控件每种操作）、
`test/resilience.mjs`（崩溃恢复、并发、错误语义）、
`test/efficiency.mjs`（payload 成本预算、batch 取值、wait_stable）。
除 smoke 外都需要 Accessibility 授权。

## 安全边界

- 事件注入只面向明确指定的应用；`quit` 必须显式点名且只走优雅退出
- 需要抢焦点的操作（文档级快捷键的 `activate:true`）永远显式，做完把焦点还给你
- 无网络访问、无遥测、无持久化状态

## License

Apache-2.0
