# prior-art 实测脚本（2026-09-05，本机 macOS 14.5 / 23F79）

`docs/PRIOR-ART-VENDORS.md` 里标 **[实测]** 的数据出自这里。

先编采样器（不入库，产物已 gitignore 之外手工删）：

```sh
swiftc -O -o front ../no-foreground/front.swift
```

候选全部装在 `~/aom-prior-art/`（用户目录，不进系统、不改任何系统设置）：

```sh
mkdir -p ~/aom-prior-art && cd ~/aom-prior-art
printf '{"name":"aom-prior-art","version":"1.0.0","private":true}' > package.json
npm i @steipete/peekaboo @steipete/peekaboo-mcp@2.0.3 @steipete/macos-automator-mcp
git clone https://github.com/mediar-ai/MacosUseSDK && (cd MacosUseSDK && swift build -c release)
# macos-mcp 走 uvx，不落盘：uvx macos-mcp serve
```

| 文件 | 干什么 |
|---|---|
| `run-peekaboo.sh` | Peekaboo 4.3.0 能不能在 14.5 跑 + 2.0.3 的能力面 |
| `peekaboo-ab.sh` | 受控对照：`image --app` 会不会把目标置前（control / capture 各两轮） |
| `run-macosusesdk.sh` | MacosUseSDK 读树的体量、耗时、返回形状 |
| `mcp-probe.mjs` | 通用 MCP stdio 探针：列工具面，可选调一个工具（`node mcp-probe.mjs <cmd> -- <tool> <jsonArgs>`） |

被测目标一律是 `open -g` 后台拉起的 TextEdit，测完 `pkill -x TextEdit`；
不碰用户开着的任何应用。日志里出现过一次 `front=provoke`（0.4s / 9.2s 两次），
那是同机另一个会话正在跑的 `docs/experiments/no-foreground/20260905-provoke.swift`，与本组实验无关。
