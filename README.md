# Agent on Mac

让 AI agent 操作你桌面上的任意 macOS 应用——走系统给辅助工具留的正门
（Accessibility API），事件只投进目标应用的事件队列，**你继续用你的前台应用，
agent 在后台干它的活**。

[agent-in-chrome](https://github.com/Liang-HZ/agent-in-chrome) 的姊妹项目：
那边管网页里面（DOM、你的登录态），这边管网页外面（原生应用、系统弹窗、菜单）。
分工与联动见 [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)。

## 它能做什么

```
desktop_open  { app: "Numbers" }                 # 后台拉起，不打扰你
desktop_wait_for { app: "Numbers", query: "..." }# 等 UI 就绪
desktop_find  { app: "Numbers", query: "新建" }   # 找到元素，拿 ref
desktop_click { ref: "ref_3" }                    # AX 动作优先，零鼠标
desktop_type  { app: "Numbers", text: "第三季度" } # unicode 直投，含 emoji
desktop_read  { app: "Numbers" }                  # 结构化读回结果
```

19 个工具：观察（read / find / wait_for / windows / menu / screenshot / apps /
health）、动作（click / click_at / set_value / type / key / scroll / drag）、
生命周期（open / quit / activate）、组合（batch）。

设计取向（详见 [docs/DESIGN.md](docs/DESIGN.md)）：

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
node test/smoke.mjs   # MCP 协议层（无权限也能跑大半）
node test/e2e.mjs     # 真应用端到端（TextEdit + 计算器，需要 Accessibility）
```

## 安全边界

- 事件注入只面向明确指定的应用；`quit` 必须显式点名且只走优雅退出
- 需要抢焦点的操作（文档级快捷键的 `activate:true`）永远显式，做完把焦点还给你
- 无网络访问、无遥测、无持久化状态

## License

Apache-2.0
