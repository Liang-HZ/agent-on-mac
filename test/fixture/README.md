# fixture 一览

矩阵用的（`test/matrix.mjs`，控件与行为的共同契约见 `CONTRACT.md`）：

| 目录 / 文件 | 是什么 | 怎么建 |
|---|---|---|
| `appkit/MXAppKit.swift` | AppKit 原生，全套控件，accessory 不抢前台 | `appkit/build.sh` → `bin/aom-mx-appkit` |
| `swiftui/MXSwiftUI.swift` | 同一套控件的 SwiftUI 实现 | `swiftui/build.sh` → `bin/aom-mx-swiftui` |
| `mxpage.html` | 同一套控件的网页实现，Electron 与浏览器两栈共用 | 无需构建 |
| `electron/` | 把 npm 的 Electron.app 复制成 `aom-mx-electron.app`，好让 helper 能带调试端口拉起（CDP 只对自己拉起的进程存在） | `electron/build.sh` → `electron/dist/aom-mx-electron.app` |
| `tauri/` | Tauri v2（wry / WKWebView），前端就是 `mxpage.html` | `tauri/build.sh` → `tauri/dist/aom-mx-tauri.app` |
| `browser/run.sh` | 用**独立 profile** 的 Chrome 以 `--app=` 打开 `mxpage.html`，绝不碰用户自己的 Chrome | 无需构建 |
| `mxsampler.swift` | 1ms 采样前台进程 / Space / 光标的旁观者，矩阵靠它判断有没有抢前台 | 由 `test/matrix.mjs` 自动编 → `bin/aom-mx-sampler` |

原有的（其它套件用）：`FixtureApp.swift`、`blindwindows.swift`、`hidkey.swift`、`menubar.swift`、
`panelpress.swift`、`remoteseam.swift`、`screens.swift`、`seam.swift`、`wedged.swift`、
`badgeom.swift`、`cover.swift`、`listen.swift`、`secureinput.swift`、
`dragprobe.swift`（记下目标进程收到的每一个鼠标事件，含 `pressedMouseButtons`）、
`warp.swift`（把真光标放到某处 / 沿一条路挪，只给实验用）。

---

## 命名规矩：**一个进程一个名字，实验脚本不许借用正式 fixture 的名字**

fixture 是裸可执行文件（没有 bundle、没有 Info.plist），所以**可执行名就是它的全部身份**——
`localizedName` 取的就是它。而套件寻址自己那个 fixture 时，最终落到的是这个名字或它的 pid。

两条规矩：

1. **实验 / 定向复现脚本必须用自己的可执行名**，从同一份源码另编一个（`aom-escloop`、
   `aom-contloop` 就是这么来的），不和这个目录里任何一个正式名字重合。
   反例是实测过的：一个复现脚本直接拉起 `bin/aom-fixture`，机器上于是有两个同名实例，
   另一个会话跑 `reach` 时红了两次——它拿到的是进程表先给出来的那一个。
2. **套件寻址自己 spawn 的 fixture 一律按 pid**（`{ pid: fixture.pid }`），不按名字。
   `pid` 是每个 op 都接受的目标参数。仍然可以用名字的地方只有「语义上就要名字」的那几处：
   `aom-hidkey --expect-front <名字>`（它问的就是「前台那个应用叫什么」）、
   `aom-menubar press <helperPid> <应用名> 接管`、按名字写的 `app_consent` 配置。

这两条和「按名字 pkill 会打死别的会话」「按名字寻址 `axd` 读到别人的 helper」是同一类错，
三次都在 `docs/OPEN-FLAKES.md` 里留了现场。
