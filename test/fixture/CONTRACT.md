# 矩阵 fixture 的共同契约

每种技术栈一个 fixture，控件、标识、行为完全相同，`test/matrix.mjs` 因此能对每个栈跑同一张表。
标识在 AX 里是 `AXTitle`/`AXDescription`（AppKit/SwiftUI/Tauri/浏览器），在 DOM 里是同名的
`aria-label` + `id`（Electron/Tauri/浏览器）。前缀一律 `MX `，可执行文件一律 `aom-mx-<stack>`
（本机记忆：同名 fixture 会互撞，所以每个栈的名字唯一）。

## 两块回读用的文本

| 标识 | 内容 |
|---|---|
| `MX Status` | `status: <最后一次交互>` |
| `MX Count` | `count: <MX Button 被按的次数>` |

断言一律回读这两块文本（或控件自身的值），不看截图。

## 控件与它们写出的 status

| 标识 | 控件 | 交互后 status |
|---|---|---|
| `MX Button` | 按钮 | `clicked:button`，且 count +1 |
| `MX Field` | 单行文本框 | `field:<内容>` |
| `MX Multi` | 多行文本框 | `multi:<字符数>` |
| `MX Check` | 复选框 | `check:on` / `check:off` |
| `MX Radio A` / `MX Radio B` | 单选 | `radio:A` / `radio:B` |
| `MX Popup` | 下拉（`MX Opt One/Two/Three`） | `popup:MX Opt Two` |
| `MX Slider` | 滑块 0–100 | `slider:75` |
| `MX List` | 60 行 `MX Row 0` … `MX Row 59`，视口远矮于内容 | `row:49` |
| `MX Tab One` / `MX Tab Two` | 标签页 | `tab:two` |
| `MX DragSrc` → `MX DropTarget` | 拖拽 | `drop:ok`（落点不在目标里则 `drop:miss`） |
| `MX CtxPad` | 右键 | `rightclick:<x>,<y>`；菜单项 `MX Context Action` → `context:action` |
| `MX Modal` | 打开模态 | 对话框里 `MX Confirm` / `MX Cancel` → `modal:confirmed` / `modal:cancelled` |
| `MX Delay` | 按下后 **500ms** 才出现 `MX Delayed` | `delayed:shown` |
| `MX Provoke` | 自激活挑衅开关 | `provoke:on` / `provoke:off` |

菜单栏：`MXActions` 菜单，`MX Do Thing`（cmd+d）→ `menu:do-thing`，`MX Save`（cmd+s）→ `menu:save`。

## 自激活挑衅（`MX Provoke`）

打开后每 300ms 调一次本栈的「把自己弄到前台」（AppKit `NSApp.activate(ignoringOtherApps:)`、
Electron `app.focus({steal:true})` + `win.moveTop()`、Tauri `set_focus`、浏览器 `window.focus()`），
并且每 3 秒弹一扇新窗口（标题 `MX Popup Window <n>`，2 秒后自己关掉）。关掉开关就停。

## 启动约定

- 全部以 accessory / 不抢前台的方式启动（Electron `app.dock.hide()`+`show:false→showInactive`，
  AppKit/SwiftUI `.accessory`，Tauri `focus:false` + `ActivationPolicy::Accessory`）。
- 都能被 `kill(pid, 0)` 检活、`SIGTERM` 干净退出。
- 构建产物进 `.gitignore`（`bin/aom-mx-*`、各 fixture 目录下的 `node_modules/`、`target/`、`dist/`）。
