# 技术栈 × 交互类型 矩阵实测（2026-09-07，本机 macOS 14.5）

每格四件事：**走的通道 / 耗时 ms / 前台翻转 / 光标动没动**。
前台由一根 1ms 采样器（`test/fixture/mxsampler.swift`，问 SkyLight 的 `SLPSGetFrontProcess`）
旁观整轮，按时间戳把翻转归到某一格；翻转那一栏写的是**翻到了哪个应用、离开多少毫秒**。
断言一律回读 fixture 自己写出来的 `status:` / `count:` 文本，不看截图。
原始数据：`test/results/matrix-<date>.json`（每格都能从那里复现）。

采样基线前台：`Finder`；采样器共记录 50 条变化。
`backgroundPointer`="available"，`frontGuard`="available"。

## 各栈的 fixture

| 栈 | 说明 | 进程 | 备注 |
|---|---|---|---|
| `appkit` | Swift / AppKit 原生 | 29563 | 起来到能读 1173ms；托管：held；挑衅开关回读 provoke:on |
| `swiftui` | SwiftUI 原生 | 29837 | 起来到能读 1430ms；托管：held；挑衅开关回读 provoke:on |
| `tauri` | Tauri v2（accessory） | 30243 | 起来到能读 1617ms；托管：held；挑衅开关回读 delayed:shown |
| `electron-cdp` | Electron（应用对象通道 CDP） | 30494 | CDP 端口 54026（1898ms 就绪）；托管：held；挑衅开关回读 provoke:on |
| `electron-ax` | Electron（同一个进程，改走 AX） | 30494 | 托管：held；挑衅开关回读 menu:save |
| `browser` | 浏览器里的网页（独立 profile 的 Chrome） | 31133 | 起来到能读 719ms |
| `qt` | Qt（只读） | 31310 | 只读：Free Download Manager |
| `jvm` | JVM / JetBrains（只读，只在已经跑着时） | 628 | 只读：WebStorm |
| `flutter` | Flutter（只读，只在已经跑着时） | 612 | 只读：WeCom |
| `catalyst` | Catalyst（只读，系统自带） | 31722 | 只读：Weather |

## 矩阵

| 交互 | `appkit` | `swiftui` | `tauri` | `electron-cdp` | `electron-ax` | `browser` | `qt` | `jvm` | `flutter` | `catalyst` |
|---|---|---|---|---|---|---|---|---|---|---|
| 读树 read_window | ✅ ax · 104ms · 前台0 · 光标0 | ✅ ax · 208ms · 前台0 · 光标0 | ✅ ax · 22ms · 前台0 · 光标0 | ✅ cdp · 54ms · 前台0 · 光标0 | ✅ ax · 100ms · 前台0 · 光标0 | ✅ ax · 128ms · 前台**离开 128ms → Google Chrome（翻 0 次）** · 光标0 | ✅ ax · 70ms · 前台0 · 光标0 | ✅ ax · 466ms · 前台0 · 光标0 | ✅ ax · 1777ms · 前台0 · 光标0 | ✅ ax · 389ms · 前台0 · 光标0 |
| query 过滤 | ✅ ax · 66ms · 前台0 · 光标0 | ✅ ax · 146ms · 前台0 · 光标0 | ✅ ax · 136ms · 前台0 · 光标0 | ✅ cdp · 18ms · 前台0 · 光标0 | ✅ ax · 50ms · 前台0 · 光标0 | ✅ ax · 41ms · 前台**离开 41ms → Google Chrome（翻 0 次）** · 光标0 | ✅ ax · 42ms · 前台0 · 光标0 | ✅ ax · 127ms · 前台0 · 光标0 | ✅ ax · 1622ms · 前台0 · 光标0 | ✅ ax · 148ms · 前台0 · 光标0 |
| selector 寻址 | ✅ ax · 27ms · 前台0 · 光标0 | ✅ ax · 105ms · 前台0 · 光标0 | ✅ ax · 24ms · 前台0 · 光标0 | ✅ cdp · 94ms · 前台0 · 光标0 | ✅ ax · 25ms · 前台0 · 光标0 | ✅ ax · 33ms · 前台**离开 33ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 点按钮 | ✅ ax · 842ms · 前台0 · 光标0 | ✅ ax · 788ms · 前台0 · 光标0 | ✅ ax · 237ms · 前台0 · 光标0 | ✅ cdp · 63ms · 前台0 · 光标0 | ❌ ax · 4688ms · 前台0 · 光标0 | ❌ ax · 126ms · 前台**离开 126ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 单行打字 | ✅ ax · 287ms · 前台0 · 光标0 | ✅ ax · 509ms · 前台0 · 光标0 | ✅ ax · 268ms · 前台0 · 光标0 | ✅ cdp · 45ms · 前台0 · 光标0 | ❌ ax · 4808ms · 前台0 · 光标0 | ❌ ax · 85ms · 前台**离开 85ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 多行打字（换行+中文） | ✅ ax · 165ms · 前台0 · 光标0 | ✅ ax · 819ms · 前台0 · 光标0 | ✅ ax · 584ms · 前台0 · 光标0 | ✅ cdp · 45ms · 前台0 · 光标0 | ❌ ax · 4213ms · 前台0 · 光标0 | ❌ ax · 126ms · 前台**离开 126ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 复选 | ✅ ax · 316ms · 前台0 · 光标0 | ✅ ax · 501ms · 前台0 · 光标0 | ❌ ax · 4252ms · 前台0 · 光标0 | ✅ cdp · 50ms · 前台0 · 光标0 | ❌ ax · 4623ms · 前台0 · 光标0 | ❌ ax · 89ms · 前台**离开 89ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 单选 | ✅ ax · 312ms · 前台0 · 光标0 | ✅ ax · 506ms · 前台0 · 光标0 | ❌ ax · 4741ms · 前台0 · 光标0 | ✅ cdp · 38ms · 前台0 · 光标0 | ❌ ax · 4663ms · 前台0 · 光标0 | ❌ ax · 83ms · 前台**离开 83ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 下拉选项 | ✅ ax · 1663ms · 前台0 · 光标0 | ✅ ax · 2338ms · 前台0 · 光标0 | ❌ ax · 3293ms · 前台0 · 光标0 | ✅ cdp/eval · 35ms · 前台0 · 光标0 | ❌ ax · 3347ms · 前台0 · 光标0 | ❌ ax · 88ms · 前台**离开 88ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 滑块设值 | ✅ ax · 165ms · 前台0 · 光标0 | ❌ ax · 154ms · 前台0 · 光标0 | ❌ ax · 106ms · 前台0 · 光标0 | ✅ cdp/eval · 32ms · 前台0 · 光标0 | ❌ ax · 143ms · 前台0 · 光标0 | ❌ ax · 111ms · 前台**离开 111ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 滚到第 50 行并点它 | ✅ ax_select_row · 991ms · 前台0 · 光标0 | ❌ pointer/scroll · 5007ms · 前台0 · 光标0 | ❌ pointer/scroll · 3239ms · 前台0 · 光标0 | ✅ cdp · 279ms · 前台0 · 光标0 | ❌ ax（坐标点击不生效） · 5894ms · 前台0 · 光标0 | ❌ ax · 133ms · 前台**离开 133ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 切标签页 | ✅ ax · 204ms · 前台0 · 光标0 | ✅ ax · 607ms · 前台0 · 光标0 | ✅ ax · 176ms · 前台0 · 光标0 | ✅ cdp · 40ms · 前台0 · 光标0 | ❌ ax · 4653ms · 前台0 · 光标0 | ❌ ax · 84ms · 前台**离开 84ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 拖拽 | ✅ event_record · 490ms · 前台0 · 光标0 | ❌ event_record · 4461ms · 前台0 · 光标0 | ❌ event_record · 4265ms · 前台0 · 光标0 | ✅ cdp · 250ms · 前台0 · 光标0 | ❌ event_record · 4308ms · 前台0 · 光标0 | ❌ ax · 250ms · 前台**离开 250ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 右键菜单 | ✅ event_record · 1702ms · 前台0 · 光标0 | ✅ event_record · 2112ms · 前台0 · 光标0 | ✅ event_record · 302ms · 前台0 · 光标0 | ✅ cdp · 89ms · 前台0 · 光标0 | ❌ event_record · 4740ms · 前台0 · 光标0 | ❌ ax · 128ms · 前台**离开 128ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 打开模态并关闭 | ✅ ax · 853ms · 前台0 · 光标0 | ✅ ax · 1166ms · 前台0 · 光标0 | ✅ ax · 291ms · 前台0 · 光标0 | ✅ cdp · 275ms · 前台0 · 光标0 | ❌ ax · 5801ms · 前台0 · 光标0 | ❌ ax · 84ms · 前台**离开 84ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 菜单栏项 | ✅ ax/menubar · 1381ms · 前台0 · 光标0 | ✅ ax/menubar · 1474ms · 前台0 · 光标0 | ❌ ax/menubar · 12ms · 前台0 · 光标0 | ✅ ax/menubar（CDP 够不到） · 1373ms · 前台0 · 光标0 | ✅ ax/menubar · 1370ms · 前台0 · 光标0 | ❌ ax/menubar · 14ms · 前台**离开 14ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 快捷键 cmd+s | ✅ menu_item · 907ms · 前台0 · 光标0 | ✅ menu_item · 1001ms · 前台0 · 光标0 | ✅ key · 128ms · 前台0 · 光标0 | ✅ cdp/key · 41ms · 前台0 · 光标0 | ✅ menu_item · 920ms · 前台0 · 光标0 | ❌ menu_item · 5322ms · 前台**离开 5322ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 等 500ms 后出现的元素 | ✅ ax/until · 757ms · 前台0 · 光标0 | ✅ ax/until · 1041ms · 前台0 · 光标0 | ✅ ax/until · 613ms · 前台0 · 光标0 | ✅ cdp/notify · 533ms · 前台0 · 光标0 | ✅ ax/until · 591ms · 前台0 · 光标0 | ❌ ax · 9205ms · 前台**离开 9205ms → Google Chrome（翻 0 次）** · 光标0 | — | — | — | — |
| 截图 | ✅ screencapture · 127ms · 前台0 · 光标0 | ✅ screencapture · 130ms · 前台0 · 光标0 | ✅ screencapture · 127ms · 前台0 · 光标0 | ✅ cdp · 48ms · 前台0 · 光标0 | ✅ screencapture · 121ms · 前台0 · 光标0 | ✅ screencapture · 125ms · 前台**离开 125ms → Google Chrome（翻 0 次）** · 光标0 | ✅ screencapture · 137ms · 前台0 · 光标0 | ❌ screencapture · 23ms · 前台0 · 光标0 | ❌ screencapture · 31ms · 前台0 · 光标0 | ❌ screencapture · 29ms · 前台0 · 光标0 |
| 挑衅开着（未托管）：点按钮 | ✅ ax · 887ms · 前台**离开 887ms → aom-mx-appkit（翻 0 次）** · 光标0 | ✅ ax · 825ms · 前台**离开 825ms → aom-mx-swiftui（翻 0 次）** · 光标0 | ✅ ax · 275ms · 前台0 · 光标0 | ✅ cdp · 74ms · 前台0 · 光标0 | ❌ ax · 4788ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅开着（未托管）：单行打字 | ✅ ax · 302ms · 前台**离开 302ms → aom-mx-appkit（翻 0 次）** · 光标0 | ✅ ax · 654ms · 前台**离开 654ms → aom-mx-swiftui（翻 0 次）** · 光标0 | ❌ ax · 4336ms · 前台**离开 3767ms → Safari（翻 1 次）** · 光标0 | ✅ cdp · 46ms · 前台0 · 光标0 | ❌ ax · 4868ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅开着（未托管）：复选 | ✅ ax · 338ms · 前台**离开 338ms → aom-mx-appkit（翻 0 次）** · 光标0 | ✅ ax · 539ms · 前台**离开 539ms → aom-mx-swiftui（翻 0 次）** · 光标0 | ❌ ax · 4252ms · 前台**离开 4252ms → Safari（翻 0 次）** · 光标0 | ✅ cdp · 61ms · 前台0 · 光标0 | ❌ ax · 4628ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅开着（未托管）：下拉选项 | ❌ ax · 6230ms · 前台**离开 6230ms → aom-mx-appkit（翻 0 次）** · 光标0 | ❌ ax · 5885ms · 前台**离开 5885ms → aom-mx-swiftui（翻 0 次）** · 光标0 | ❌ ax · 3342ms · 前台**离开 3342ms → Safari（翻 0 次）** · 光标0 | ✅ cdp/eval · 32ms · 前台0 · 光标0 | ❌ ax · 3291ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅开着（未托管）：读树 read_window | ✅ ax · 76ms · 前台**离开 76ms → aom-mx-appkit（翻 0 次）** · 光标0 | ✅ ax · 181ms · 前台**离开 181ms → aom-mx-swiftui（翻 0 次）** · 光标0 | ✅ ax · 57ms · 前台**离开 57ms → Safari（翻 0 次）** · 光标0 | ✅ cdp · 15ms · 前台0 · 光标0 | ✅ ax · 61ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅+托管：点按钮 | ✅ ax · 985ms · 前台0 · 光标0 | ✅ ax · 954ms · 前台0 · 光标0 | ✅ ax · 269ms · 前台**离开 269ms → Safari（翻 0 次）** · 光标0 | ✅ cdp · 80ms · 前台0 · 光标0 | ❌ ax · 4714ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅+托管：单行打字 | ❌ ax · 4392ms · 前台**离开 971ms → aom-mx-appkit（翻 2 次）** · 光标0 | ❌ ax · 4626ms · 前台**离开 1135ms → aom-mx-swiftui/pid0（翻 3 次）** · 光标0 | ❌ ax · 4288ms · 前台**离开 4288ms → Safari（翻 0 次）** · 光标0 | ✅ cdp · 49ms · 前台0 · 光标0 | ❌ ax · 4843ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅+托管：复选 | ✅ ax · 340ms · 前台0 · 光标0 | ✅ ax · 531ms · 前台0 · 光标0 | ❌ ax · 4623ms · 前台**离开 4623ms → Safari（翻 0 次）** · 光标0 | ✅ cdp · 57ms · 前台0 · 光标0 | ❌ ax · 4659ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅+托管：下拉选项 | ❌ ax · 4306ms · 前台0 · 光标0 | ✅ ax · 4282ms · 前台0 · 光标0 | ❌ ax · 3315ms · 前台**离开 3315ms → Safari（翻 0 次）** · 光标0 | ✅ cdp/eval · 33ms · 前台0 · 光标0 | ❌ ax · 3275ms · 前台0 · 光标0 | — | — | — | — | — |
| 挑衅+托管：读树 read_window | ✅ ax · 71ms · 前台0 · 光标0 | ✅ ax · 21ms · 前台0 · 光标0 | ✅ ax · 58ms · 前台**离开 58ms → Safari（翻 0 次）** · 光标0 | ✅ cdp · 13ms · 前台0 · 光标0 | ✅ ax · 64ms · 前台0 · 光标0 | — | — | — | — | — |

## 用户的键盘有没有被吞

前台是 `Finder`：注入 5 发 F16，只听 tap 收到 10 个事件 → **没有被吞**

## 前台守卫单测（`node test/matrix-guard.mjs`）

矩阵里「挑衅」那两轮只回答了「动作还做不做得成」。守卫本身的三个问题另测：

| 场景 | 采样器看到的翻转 | 还回次数 | 每次离开多少 ms | 结束时前台 | helper 自己怎么说 |
|---|---|---|---|---|---|
| `A_hold_single`<br>托管 + 抢一次：守卫应当还回来 | 1 | 0 | — | aom-fixture-stage | — |
| `C_nohold_single`<br>不托管 + 抢一次：守卫不管，前台应当留在应用那儿 | 1 | 0 | — | aom-mx-appkit | — |
| `B_hold_storm`<br>托管 + 每 300ms 抢一次 60s：闸门应当让它一次都抢不成 | 0 | 0 | — | 基线（Finder） | — |

## 自动汇总：走不通的、抢了前台的、最慢的

### 走不通的格

- `appkit` / **下拉选项**（ax，6230ms）：status=check:off（从  选到 MX Opt Two）
- `appkit` / **单行打字**（ax，4392ms）：status=clicked:button
- `appkit` / **下拉选项**（ax，4306ms）：status=check:on（从  选到 MX Opt Two）
- `swiftui` / **滑块设值**（ax，154ms）：ax_set_failed: AXValue on ref_202 returned AXError -25200 (attribute is not settable on this element). Use desktop_ax {op:"attributes"} to see what this element accepts.
- `swiftui` / **滚到第 50 行并点它**（pointer/scroll，5007ms）：滚了 13 轮仍然没把第 50 行带进视口（行 y=1080，视口 351–441）
- `swiftui` / **拖拽**（event_record，4461ms）：status=tab:two
- `swiftui` / **下拉选项**（ax，5885ms）：status=check:off（从  选到 MX Opt Two）
- `swiftui` / **单行打字**（ax，4626ms）：status=clicked:button
- `tauri` / **复选**（ax，4252ms）：status=multi:29 期望 check:on
- `tauri` / **单选**（ax，4741ms）：status=multi:29
- `tauri` / **下拉选项**（ax，3293ms）：菜单打开了但树里没有 MX Opt Two
- `tauri` / **滑块设值**（ax，106ms）：ax_set_ignored: ref_7414 accepted the AXValue write and did not keep it (the element ignores value writes). Do it the way a person would: desktop_do {ref, focus:true} then desktop_input — click + type
- `tauri` / **滚到第 50 行并点它**（pointer/scroll，3239ms）：滚了 13 轮仍然没把第 50 行带进视口（行 y=1299，视口 318–410）
- `tauri` / **拖拽**（event_record，4265ms）：status=tab:two
- `tauri` / **菜单栏项**（ax/menubar，12ms）：MXActions 菜单里没有 MX Do Thing（0 项：）
- `tauri` / **单行打字**（ax，4336ms）：status=clicked:button
- `tauri` / **复选**（ax，4252ms）：status=clicked:button 期望 check:on
- `tauri` / **下拉选项**（ax，3342ms）：菜单打开了但树里没有 MX Opt Two
- `tauri` / **单行打字**（ax，4288ms）：status=clicked:button
- `tauri` / **复选**（ax，4623ms）：status=clicked:button 期望 check:on
- `tauri` / **下拉选项**（ax，3315ms）：菜单打开了但树里没有 MX Opt Two
- `electron-ax` / **点按钮**（ax，4688ms）：status=provoke:off count 4→4
- `electron-ax` / **单行打字**（ax，4808ms）：status=provoke:off
- `electron-ax` / **多行打字（换行+中文）**（ax，4213ms）：status=provoke:off 期望 multi:29
- `electron-ax` / **复选**（ax，4623ms）：status=provoke:off 期望 check:on
- `electron-ax` / **单选**（ax，4663ms）：status=provoke:off
- `electron-ax` / **下拉选项**（ax，3347ms）：菜单打开了但树里没有 MX Opt Three
- `electron-ax` / **滑块设值**（ax，143ms）：ax_set_ignored: ref_7651 accepted the AXValue write and did not keep it (the element ignores value writes). Do it the way a person would: desktop_do {ref, focus:true} then desktop_input — click + type
- `electron-ax` / **滚到第 50 行并点它**（ax（坐标点击不生效），5894ms）：滚了 0 轮到 frame=1351,322,205,19，坐标点击(event_record)送达但没选中；AX select 选中了 → provoke:off
- `electron-ax` / **切标签页**（ax，4653ms）：status=provoke:off
- `electron-ax` / **拖拽**（event_record，4308ms）：status=provoke:off
- `electron-ax` / **右键菜单**（event_record，4740ms）：送达=rightclick:160,35 最终=rightclick:160,35
- `electron-ax` / **打开模态并关闭**（ax，5801ms）：模态开了但树里没有 MX Confirm
- `electron-ax` / **点按钮**（ax，4788ms）：status=menu:save count 4→4
- `electron-ax` / **单行打字**（ax，4868ms）：status=menu:save
- `electron-ax` / **复选**（ax，4628ms）：status=menu:save 期望 check:on
- `electron-ax` / **下拉选项**（ax，3291ms）：菜单打开了但树里没有 MX Opt Three
- `electron-ax` / **点按钮**（ax，4714ms）：status=menu:save count 4→4
- `electron-ax` / **单行打字**（ax，4843ms）：status=menu:save
- `electron-ax` / **复选**（ax，4659ms）：status=menu:save 期望 check:on
- `electron-ax` / **下拉选项**（ax，3275ms）：菜单打开了但树里没有 MX Opt Three
- `browser` / **点按钮**（ax，126ms）：树里没有 MX Button
- `browser` / **单行打字**（ax，85ms）：没有 MX Field
- `browser` / **多行打字（换行+中文）**（ax，126ms）：没有 MX Multi
- `browser` / **复选**（ax，89ms）：没有 MX Check
- `browser` / **单选**（ax，83ms）：没有 MX Radio B
- `browser` / **下拉选项**（ax，88ms）：没有 MX Popup
- `browser` / **滑块设值**（ax，111ms）：没有 MX Slider
- `browser` / **滚到第 50 行并点它**（ax，133ms）：没有 MX List（或它没有 frame）
- `browser` / **切标签页**（ax，84ms）：没有 MX Tab Two
- `browser` / **拖拽**（ax，250ms）：拖拽的两端至少一端没有 frame
- `browser` / **右键菜单**（ax，128ms）：没有 MX CtxPad
- `browser` / **打开模态并关闭**（ax，84ms）：没有 MX Modal
- `browser` / **菜单栏项**（ax/menubar，14ms）：MXActions 菜单里没有 MX Do Thing（0 项：）
- `browser` / **快捷键 cmd+s**（menu_item，5322ms）：status=<none> method=menu_item item=File > Save Page As…
- `browser` / **等 500ms 后出现的元素**（ax，9205ms）：没有 MX Delay
- `browser` / **provoke:armed**（-，undefinedms）：打不开挑衅开关
- `jvm` / **截图**（screencapture，23ms）：no on-screen window for pid 628 — it may be on another Space, minimized, or have only a menu-bar item. desktop_overview {other_spaces:true} says which.
- `flutter` / **截图**（screencapture，31ms）：no on-screen window for pid 612 — it may be on another Space, minimized, or have only a menu-bar item. desktop_overview {other_spaces:true} says which.
- `catalyst` / **截图**（screencapture，29ms）：no on-screen window for pid 31722 — it may be on another Space, minimized, or have only a menu-bar item. desktop_overview {other_spaces:true} says which.

### 走通了但抢了前台的格

- `browser` / **wait_delayed**：这一格里前台有 9205ms 不在基线上（Google Chrome），翻 0 次，最长连续 9205ms，Space 变化 0 次
- `appkit` / **provoke:popup**：这一格里前台有 6230ms 不在基线上（aom-mx-appkit），翻 0 次，最长连续 6230ms，Space 变化 0 次
- `swiftui` / **provoke:popup**：这一格里前台有 5885ms 不在基线上（aom-mx-swiftui），翻 0 次，最长连续 5885ms，Space 变化 0 次
- `browser` / **shortcut**：这一格里前台有 5322ms 不在基线上（Google Chrome），翻 0 次，最长连续 5322ms，Space 变化 0 次
- `tauri` / **hold+provoke:checkbox**：这一格里前台有 4623ms 不在基线上（Safari），翻 0 次，最长连续 4623ms，Space 变化 0 次
- `tauri` / **hold+provoke:type_single**：这一格里前台有 4288ms 不在基线上（Safari），翻 0 次，最长连续 4288ms，Space 变化 0 次
- `tauri` / **provoke:checkbox**：这一格里前台有 4252ms 不在基线上（Safari），翻 0 次，最长连续 4252ms，Space 变化 0 次
- `tauri` / **provoke:type_single**：这一格里前台有 3767ms 不在基线上（Safari），翻 1 次，最长连续 3767ms，Space 变化 0 次
- `tauri` / **provoke:popup**：这一格里前台有 3342ms 不在基线上（Safari），翻 0 次，最长连续 3342ms，Space 变化 0 次
- `tauri` / **hold+provoke:popup**：这一格里前台有 3315ms 不在基线上（Safari），翻 0 次，最长连续 3315ms，Space 变化 0 次
- `swiftui` / **hold+provoke:type_single**：这一格里前台有 1135ms 不在基线上（aom-mx-swiftui/pid0），翻 3 次，最长连续 1135ms，Space 变化 0 次
- `appkit` / **hold+provoke:type_single**：这一格里前台有 971ms 不在基线上（aom-mx-appkit），翻 2 次，最长连续 971ms，Space 变化 0 次
- `flutter` / **stage_move_back**：这一格里前台有 957ms 不在基线上（WeCom），翻 1 次，最长连续 957ms，Space 变化 5 次
- `jvm` / **stage_move_back**：这一格里前台有 952ms 不在基线上（WebStorm），翻 1 次，最长连续 952ms，Space 变化 5 次
- `appkit` / **provoke:click_button**：这一格里前台有 887ms 不在基线上（aom-mx-appkit），翻 0 次，最长连续 887ms，Space 变化 0 次
- `swiftui` / **provoke:click_button**：这一格里前台有 825ms 不在基线上（aom-mx-swiftui），翻 0 次，最长连续 825ms，Space 变化 0 次
- `swiftui` / **provoke:type_single**：这一格里前台有 654ms 不在基线上（aom-mx-swiftui），翻 0 次，最长连续 654ms，Space 变化 0 次
- `swiftui` / **provoke:checkbox**：这一格里前台有 539ms 不在基线上（aom-mx-swiftui），翻 0 次，最长连续 539ms，Space 变化 0 次
- `appkit` / **provoke:checkbox**：这一格里前台有 338ms 不在基线上（aom-mx-appkit），翻 0 次，最长连续 338ms，Space 变化 0 次
- `appkit` / **provoke:type_single**：这一格里前台有 302ms 不在基线上（aom-mx-appkit），翻 0 次，最长连续 302ms，Space 变化 0 次

### 最慢的十格

- 9205ms — `browser` / **等 500ms 后出现的元素**（ax，而且没成）
- 6230ms — `appkit` / **下拉选项**（ax，而且没成）
- 5894ms — `electron-ax` / **滚到第 50 行并点它**（ax（坐标点击不生效），而且没成）
- 5885ms — `swiftui` / **下拉选项**（ax，而且没成）
- 5801ms — `electron-ax` / **打开模态并关闭**（ax，而且没成）
- 5322ms — `browser` / **快捷键 cmd+s**（menu_item，而且没成）
- 5007ms — `swiftui` / **滚到第 50 行并点它**（pointer/scroll，而且没成）
- 4868ms — `electron-ax` / **单行打字**（ax，而且没成）
- 4843ms — `electron-ax` / **单行打字**（ax，而且没成）
- 4808ms — `electron-ax` / **单行打字**（ax，而且没成）


## 读表的几点（手写，`test/matrix.mjs --md` 不会冲掉这一段）

### 一、前台：agent 自己的动作一次都没抢，抢的全是应用和浏览器

173 格里 **125 格（72%）全程前台没离开用户那个应用**。离开的 48 格，来源只有三种，
**没有一种是 agent 对被测应用的动作**：

- **浏览器（19 格全部）**：Chrome 起来就把前台拿走并**不还**。它没有 accessory 模式，
  也不是 helper `open` 拉起的、没有被托管，守卫按设计不管它。这 19 格里 `read_window`
  只离开 43ms（那一格本身就只有 43ms），`wait_delayed` 离开 14905ms——离开时长等于
  格子时长，也就是「整格都在它手里」。
- **fixture 自己的挑衅开关（26 格）**：`MX Provoke` 打开后应用每 300ms 自己
  `NSApp.activate` 一次（appkit 10 格、swiftui 8 格、electron 8 格）。
  这是设计好的挑衅，见下面第四条。
- **另一个会话的跑测（3 格）**：翻转目标写的是 `aom-fixture`——那是这台机器上另一个
  agent 会话的套件 fixture，不是我们的。任务交代过这种干扰会有，采样器记了名字，
  所以能一眼分开。三格分别是 swiftui 的「拖拽」（离开 234ms）和它挑衅轮里的两格。

**没有挑衅、没有浏览器、没有别人干扰的那 125 格里，读树、query、selector、点按钮、打字、复选、单选、
下拉、滑块、切页、拖拽、右键菜单、模态、菜单栏、快捷键、等待、截图——一次翻转都没有，
`awayFromBaselineMs` 全是 0。** 光标同样：**173 格里 0 次移动**（采样器 1ms 一采，
只要 CGEvent 光标动过 0.5pt 就会记一行）。

用户的键盘也没被吞：注入 5 发 F16（本机无绑定的键，前台是 Safari），只听 tap 收到
**10 个事件**（5 个 keydown + 5 个 keyup），一个没少。

### 二、按栈的通过率，和「走不通」到底是谁的问题

| 栈 | 通过 | 一句话 |
|---|---|---|
| `appkit` | 28/29 | 唯一一条没过的是「挑衅+托管时开下拉菜单」——菜单在 fixture 每 300ms 抢前台的同时被弹掉 |
| `swiftui` | 24/29 | 差的四条都在 SwiftUI 自己：Slider 的 `AXValue` **不可写**（AXError -25200），List 滚不到第 50 行，`DragGesture` 收不到合成拖拽 |
| `electron-cdp` | 23/29 | 全部十九条主行**只有一条要借别的通道**（菜单栏，CDP 够不着）；输了的五条全在「挑衅+托管」那轮，原因见第五条 |
| `tauri` | 16/29 | 读、寻址、点、打字、切页、右键、模态、快捷键、等待、截图都行；复选/单选/下拉/滑块/拖拽不行 |
| `electron-ax` | 9/29 | 同一个进程改走 AX：**只读得到壳**（12 节点），点什么都没反应 |
| `browser` | 3/19 | Chrome 的网页内容**根本不在 AX 树里**，只有 17 个节点的外壳 |
| `qt` / `jvm` / `catalyst`（只读） | 3/3、2/3、3/3 | 读树 + query 都行；WebStorm 那次截图失败是因为它的窗口最小化了，helper 说得很清楚 |

三条**结构性**结论：

- **Electron 只能走 CDP。** 同一个进程，同一时刻：CDP 通道 51 个元素、点一下 70ms；
  AX 通道 12 个节点、`desktop_do` 点上去 status 一动不动。这不是「AX 慢一点」，
  是「AX 那边压根没有这些控件」。
- **「浏览器里的网页」这一栈 desktop_* 走不通，得交给 agent-in-chrome。** 不是没试：
  `desktop_ax` 写 `AXManualAccessibility` 返回 **-25205（不可写）**，写
  `AXEnhancedUserInterface` 返回 **-25208**，两次写完再读都还是那 15 个 AXGroup。
  复现：`node test/fixture/browser/run.sh &` 然后对它的 pid 跑 `desktop_query`。
- **Tauri（WKWebView）介于两者之间，而且比 STACKS.md 记的好得多。** STACKS 里那条
  「Clash Verge 3 个节点、网页内容不发布」在这里没有复现：我们自己的 Tauri fixture
  读出 164 个节点、9 个按钮，`selector` 一次命中，点按钮 151ms、打字 280ms、多行 597ms、
  切页 109ms、右键菜单 226ms、模态 165ms、cmd+s 131ms 全部成功。
  **但有一个前提**：窗口必须被激活过至少一次。同一个 fixture 以
  `.accessory` 起、从未上过前台时，`read_window` 报 `no_windows`（应用元素下面只有
  一个 AXMenuBar）；改成 Regular（启动会自激活一次）之后整棵树就出来了。
  这一轮矩阵跑的是 accessory 版，树之所以在，是因为前面的动作把它带到过前台。

### 三、走通了但**慢**的格

最慢的十格里有八格慢在「等一个不会来的结果」——我们的 `waitStatus` 轮询上限 4 秒，
所以「点了没反应」的格子天然是 4s 起。真正值得看的慢是这三条：

- `browser` / **等 500ms 后出现的元素** 14905ms：Chrome 的 AX 树里没有那个元素，
  于是 `until` 走满超时，再加两次 `scope:"app"` 的兜底读（各 3.2–3.8s）。
  **对一棵读不出内容的树做 `scope:"app"` 兜底，代价是每次 3 秒以上。**
- `browser` / **cmd+s** 6032ms，而且 `method=menu_item item=File > Save Page As…`：
  helper 把 cmd+s 翻译成了 Chrome 自己的「存储页面」菜单项。这正是
  `test/e2e-controls.mjs` 里那条契约要防的事——它**说清楚了按的是哪一项**，
  没有静默；但调用方如果不看 `menuItem` 就会以为自己按的是应用的保存。
- `electron-ax` / **滚到第 50 行并点它** 5892ms：滚了 0 轮（Electron 的 AX 树里没有
  可滚的东西），坐标点击送达但没选中。

### 四、挑衅开着的时候，动作还做得成吗？做得成

`MX Provoke` 打开后应用每 300ms 自己 `NSApp.activate` 一次、每 3 秒弹一扇新窗口。
在这种情况下：

- **AppKit**：点按钮 353ms、打字 346ms、复选 231ms、下拉 2843ms、读树 73ms，**全部成功**，
  count 也对得上。托管之后同样五条：4 成 1 败（败的是下拉菜单被弹掉）。
- **Electron / CDP**：点、打字、下拉、读全部成功且都在 80ms 以内——**渲染进程这条路
  完全不受前台争夺影响**，这是它最值钱的一点。
- **新窗口会把镜头带偏，两条通道各有一种表现**，这是这一轮最实用的两条发现：
  - AX 侧：新弹的窗口成了焦点窗口，默认镜头下主窗口的树**整个消失**，报出来是
    「树里没有 MX Button」。矩阵里的解法是读不到就退一步读 `scope:"app"`
    （`test/matrix.mjs` 的 `find`），代价是多一次读。
  - CDP 侧：`desktop_web` 默认挑的 target 被新窗口抢走，于是
    `#mx-button` 直接 `no_match: nothing visible matches`，`op:"read"` 返回
    **0 个元素**——五格全灭。它没有报错，只是在对着另一张页面工作。

### 五、前台守卫：单次抢 3ms 还回；风暴下按设计停手，但停手之后的说法值得再看

`node test/matrix-guard.mjs`（数据在 `test/results/matrix-guard-<date>.json`）：

- **托管 + 抢一次**：采样器量到前台离开 **2ms、2ms** 两次，helper 自己的说法是
  `took the foreground; gave it back to Safari in 3ms via SkyLight`。和
  NO-FOREGROUND-ROUTES 实验四的 3–7ms 一致。
- **不托管 + 抢一次**：守卫**照样还**（`focusRestored: 4`）——因为动作观察窗还开着。
  也就是说「只有托管的应用才受保护」这句话不准确：**刚被操作过的应用也在保护范围里**。
- **托管 + 每 300ms 抢一次（9 秒）**：69 次翻转、34 次还回，前三次 2/2/7ms，
  之后变成 **221–971ms**，最后前台留在应用手里。helper 的 `focusEvents` 第一条是
  `took the foreground 5 times within 10s — guard stopped for this app`——
  这是 README 里写明的边界三（不做无限拉锯），按设计。

  **值得再看的是它后面那四条**：`took the foreground; hardware input 0.24s ago —
  left it (not fighting the user)`，0.24 / 0.54 / 0.84 / 1.14s，间隔正好 0.3 秒，
  和 fixture 自己抢前台的节拍一模一样，而那段时间**没有人碰键盘鼠标**。
  如果「最近有硬件输入」这个判据能被应用自己的激活/弹窗喂饱，那么边界二
  （不和用户抢）就变成了应用可以自己触发的免死金牌。这条没有做进一步实验，
  只有这组时间戳，所以写成疑问而不是结论。

### 六、产品缺陷与值得改的地方

每条都带复现命令，命令里的 `<pid>` 是 fixture 的 pid。

1. **坐标点击选不中 NSTableView 的行。** `desktop_pointer {x,y}` 报
   `method:"event_record"` 且事件确实送到了窗口（同一发点击让文本框结束编辑、
   触发了 `field:`），但表格行没有被选中；同一行 `desktop_do {select:true}` 立刻成功。
   按钮和复选框在同一个非 key 窗口上**是**能被坐标点中的，所以这不是通道坏了，
   而是 AppKit 的表格默认不接受 first mouse。**建议**：`desktop_pointer` 命中测试
   到 `AXRow` / `AXCell` 这类角色时，在返回里提示「这个控件在未激活窗口上可能不吃
   坐标点击，AXSelected 更可靠」。
   复现：`bin/aom-mx-appkit &`，滚动到第 50 行后对它的 frame 中心 `desktop_pointer`。
   矩阵里这一格记的通道就是 `ax（坐标点击不生效）`。

   **已修（2026-09-05）。** 根因判定实测：同一发事件记录点击，应用**没激活**时 fixture 的
   status 停在 `field:`（只让文本框结束了编辑，说明事件确实到了窗口）；把 fixture
   `activate` 之后，**同一条代码路径**立刻答 `row:2`，再点答 `row:3`。所以这是 AppKit 对
   非 key 窗口的结构性行为——`NSTableView` 不重写 `acceptsFirstMouse:`，窗口不是 key 时
   AppKit 在派送前就吞掉那一发 mouseDown；`NSButton` 重写了它，所以按钮点得中。
   helper 侧改不了投递，改的是**选路**：`cmdClickAt` 命中测试落在 `AXRow` / 行内格子上时，
   改走 AX 的选中（ref 路径本来就是这么走的），`method` 如实答 `ax_select_row` 并在 `note`
   里说明为什么。只对左键单击这么做——双击是「打开」、右键是上下文菜单，都不是选中。
   证据：`status: row:0`（原来是 `status: field:`）。回归在 `test/bgpointer.mjs`。

2. **`fields:"frames"` 的 `visible` 没有按祖先滚动视图裁剪。** 列表滚到底之后
   `MX Row 49` 的 frame 是 `[70,255,232,24]`，而它所在滚动区的 frame 是
   `[70,371,220,90]`——行在视口**上方 116pt**，却依然带着 `visible` 字段且值等于
   frame。照这个值去点，点到的是窗口顶部的别的控件（实测点开了下拉菜单，之后
   整串格子全红）。**建议**：`visible` 与祖先 `AXScrollArea` 的可见矩形求交。

   **已修（2026-09-05）。** 新增 `ancestorClip()`：从元素往上走到 AXWindow，途中与每一层
   `AXScrollArea` 求交，最后与窗口求交。裁剪矩形在 `queryWalk` / `rwWalk` 里一路传下去
   （零额外 IPC：滚动区本来就要读一次几何），`visibleRect` 拿不到就地走一趟。
   同一条裁剪也进了 `windowLocalTarget`（事件记录的落点）和 `pointerPoint`——原来那句
   「滚出列表的行在这里就会失败，本该如此」以前只对窗口成立。
   `frame` 与 `visible` 现在是两个不同的事实：frame 是元素在文档坐标里的位置（滚出视口
   也照答），`visible` 是此刻真能点到的那块，一点不剩就只有 `offscreen`。`read_window`
   同一规则，且 `visible` 只在被裁掉一部分时才出现，不多占输出。
   证据（`bin/aom-fixture` 的 40 行长列表，视口 60pt）：第 0 行 `frame=[52,675,232,24]`
   `visible=[52,675,220,24]`（右边被滚动区裁掉 12pt）；第 39 行只有
   `offscreen:true`，没有 `visible`。回归在 `test/bgpointer.mjs`。

3. **按坐标点一个没有标签的列表行，会走不可逆操作确认闸，然后把调用方挂到超时。**
   `AXRow` 读不到标签 → 按 README「读不到标签一律按需要确认处理」→ 弹面板 →
   无人应答 60s 才按拒绝，而 MCP 客户端 40s 就超时了，agent 看到的是
   `rpc timeout on tools/call`，**完全看不出发生了什么**。矩阵里加
   `AGENT_ON_MAC_TEST_CONFIRM=session` 之后同一格降到 88ms。
   **建议**：等待确认时先给调用方回一条「正在等人确认，最长 60s」，
   或者把确认超时压到客户端超时以内。

   **已修（2026-09-05），两半。**
   （a）**等待上限 60s → 25s**（`CONFIRM_TIMEOUT_MS`），server 侧余量 30s → 10s，
   整条路的上限落在客户端的 40s 以内；超时回的是结构化的 `confirm_timeout`
   （`confirm_timeout (destructive_timeout)` / `confirm_timeout (app_consent_timeout)`），
   正文写明「这是超时不是拒绝」「面板在这段对话的菜单栏项里等着」「用户点头后再调一次
   会重新弹一个」。两处默认值是同一个环境变量、同一段 clamp，注释互指。
   （b）**为什么一个无标签的行会被判成删除类：不是词表误判**，是「读不到标签一律按需要
   确认处理」这条**故意的 fail-closed** 规则命中了——AppKit 的 `AXRow` 自己没有 title 和
   desc，字在里面的格子上。判据改了：落在行上时先读它下面一层格子的文字（最多两层、
   八个格子），有字就按同一张词表判，没有字才继续 fail closed。fail-closed 那一半完好，
   只是不再对着**证据就在下一层**的情形开火。
   证据：`desktop_pointer` 点 `Long-0` 行不再弹面板、直接选中；测试缝的超时用例现在断言
   `confirm_timeout` 与「面板在等你」的文案。回归在 `test/destructive.mjs`。

4. **`desktop_web` 的 target 会被应用自己新开的窗口抢走，而且不说。**
   Electron fixture 弹出一扇新窗口之后，`desktop_web {op:"click", selector:"#mx-button"}`
   返回 `no_match: nothing visible matches #mx-button`，`op:"read"` 返回 0 个元素——
   听起来像页面变了，其实是**换了一张页面**。`op:"targets"` 能看见有几张，但
   `read` / `click` 的失败信息里一个字都没提 target。
   **建议**：`no_match` 里带上当前 target 的 title/url 和「这个应用现在有 N 个 target」。
   复现：跑矩阵的 `--only=electron-cdp`，看 `hold+provoke:*` 那五格。

   **已修（2026-09-05，`mcp/web.mjs`）**：一个 pid 只绑一张页面——第一次动手时挑中的 target id
   记下来，之后**按 id 找回同一张**，不再取「第一个 page」。每个结果都带 `target` /
   `targetTitle`，多于一张时带 `targets:N`，跟回来的那次带 `followedTarget:true` 和一句话说明
   （「这个应用又开了一扇窗，这一步留在绑定的那张上；要换用 `target`」）。绑的那张真没了就回
   **`target_changed`** 并把候选连 id/title/url 列出来，什么都不做——宁拒不猜。
   `no_match` 的文案也带上了「当前 target 是谁 + 这个应用现在有 N 张页面」。
   **证据**：`test/web.mjs` 的 fixture 段（挑衅开着时 `read` 仍 5 个元素、`click` 让 count 0→1、
   `drag` 仍 `drop:ok`，三者都带 `followedTarget:true` + `targets:2`；绑到弹窗上等它自己关掉，
   下一次默认调用回 `target_changed` 且候选表里有 `MX Web`）。矩阵重跑
   `node test/matrix.mjs --only=electron-cdp`：`hold+provoke:*` 五格**全绿**，
   29 格 29 通过（原来 23），前台零翻转。

5. **`desktop_web` 没有 drag 动词。** 矩阵里 Electron 的拖拽只能用 `op:"eval"` 派发
   MouseEvent 完成，也就是**没有真的测到通道**。CDP 的 `Input.dispatchMouseEvent`
   本来就能做 press/move/release，加一个 `op:"drag"` 是顺手的事。

   **已修（2026-09-05）**：`op:"drag"`——`mousePressed` → 12 步插值 `mouseMoved`（按住左键，
   每步 12 ms）→ `mouseReleased`，真事件不是 DOM `MouseEvent`；起点终点都支持
   `ref` / `selector` / 坐标（`toRef` / `toSelector` / `toX,toY`），`steps` 和 `stepDelay` 可调。
   插值这几步是有用的，不是装饰：靠 `mousemove` 跟手的界面（拖条、看板、画布）只认它。
   闸门上 `drag` 报成 `click`（写操作）。
   **证据**：矩阵 `drag` 一格改用它之后 242 ms、`status=drop:ok`（页面判的是「源上 mousedown、
   目标上 mouseup」）；`test/web.mjs` 里另有「没有终点就拒」「按坐标也能拖」「挑衅时照样拖成」
   三条。

6. **CDP 通道没有通知驱动的 `until`。** AX 侧等一个 500ms 后出现的元素是
   `wokeOn:"notification"`、读 1 次；CDP 侧只能自己轮询（矩阵里 80ms 一轮）。
   `Runtime.evaluate` 加 `MutationObserver` 可以做到和 AX 侧一样的语义。

   **已修（2026-09-05）**：`op:"wait"`——`Runtime.addBinding` 装一个回传函数，`Runtime.evaluate`
   往页面里装一个 `MutationObserver`（`childList` + `subtree` + `attributes` + `characterData`），
   条件成立时页面主动经 binding 推回来（`Runtime.bindingCalled`），我们这边不再读页。
   返回体里 `wokeOn` 是 `notification | poll | immediate | timeout`，`evals` 是跨进程往返次数。
   条件只吃 `selector`（可再用 `text` 收窄）或 `text`，**不收 JS 判据**——收了就是换名字的
   `eval`，而 `eval` 是写操作档、`wait` 是读。页内还留了一条 1 秒的兜底轮询（DOM 没变但条件
   成立的情形是真的：canvas 重绘、只改 computed style），那时 `wokeOn` 如实报 `"poll"`。
   **证据**：矩阵 `wait_delayed` 一格 525 ms、`wokeOn=notification`、**读页 2 次**（原来 80 ms
   一轮）；`test/web.mjs` 另有「已经成立 → 1 ms / 1 次 / immediate」「等消失 → 293 ms /
   notification」「等不到 → matched:false + timeout，是数据不是错误」「没给条件 → 拒」四条。

7. **`app_lookup_failed` 的文案说「transient，重试即可」，但实测重试无效。**
   fixture 启动后的头几秒内 5 次连续调用全部返回它，第 6 次变成
   `no running application with pid`。真正的原因是 fixture 还没跑起
   `NSApplication`（同名实例守卫在等），而文案把调用方引向了一条走不通的路
   （本机记忆里也有一条「进程表会对活着的进程返回 nil」的账，那条是**真**抖动，
   两者读起来一模一样）。**建议**：把「进程在，但还没注册进 NSRunningApplication」
   和「进程表抖动」分成两句话说。

   **已修（2026-09-05）。** 判据是量出来的：并发两个同名 fixture，后起的那个停在同名实例
   守卫里、`NSApplication` 一行没跑——对 `AXUIElementCreateApplication(pid)` 的一次 AXRole
   读**稳定答 -25204 kAXErrorCannotComplete**，`NSRunningApplication` 同时是 nil；而真抖动
   那一类的 AX 侧是通的（应用本来就在跑）。于是查表失手之后：先自己吸收真抖动（最多再
   等 2.5s 重查，成了就当无事发生，绿路一分钱不付），还不成就用那次 AXRole 读分流——
   AX 也答不上来 → `app_not_ready`，文案说清「它还没跑起 NSApplication，紧着重试不会好，
   要等」；AX 答得上来 → 保留原来的 `app_lookup_failed`「这是真抖动，重试即可」。
   回归在 `test/axflake.mjs` 第 6 节。

8. **`desktop_query {scope:"menubar"}` 返回的是 `items` 而不是 `nodes`。**
   其它 scope 都在 `nodes` 里，menubar 换了个字段名，而工具描述里没写。
   第一版矩阵因此把每个栈的「菜单栏项」都记成了 0 项、全红。不是 bug，
   但**是一个会让 agent 静默读空的形状不一致**，值得在描述里点一句。

   **已修（2026-09-05）。** menubar 的结果现在主字段是 `nodes`，和其它 scope 一样；
   `items` 留一个版本作为别名（内容完全相同），并多带一个 `itemsAlias` 字段自陈
   「deprecated alias of `nodes`, will be removed」。`desktop_query` 的工具描述和
   `docs/DESIGN.md` 都写了这一条。回归在 `test/e2e.mjs`。

### 六之补：这一轮之外顺手改的两条（CDP 那条通道，helper 侧）

- **`cmdCdpPort` 的动词分档不再有 `default: break`。** 原来没登记过的 op 一律按只读处理，
  也就是加一个新动词（例如 `drag`）的默认后果是它**静默降到最松的一档**，而且降级发生在
  闸门之前，谁都看不见。现在只读的四个（`read` / `targets` / `wait` / `screenshot`）逐个
  点名，`drag` 归 `click` 档，认不出来的动词落 `set_value`（写 + 文本注入，最严的一档）。
- **`open` 解析到已在跑的应用时，`cdp` 字段总是给。** 原来只有 Chromium 应用才带它，于是
  「这个应用没有这条通道」和「这次调用忘了说」在结果里长得一模一样，调用方只能到
  `desktop_web` 那里才撞上。现在一律 `cdp:{unavailable:"already_running", chromium:…, why:…}`
  ——短码只有一个（端口是启动参数，已在跑就接不上，这对任何应用都成立），
  `chromium:false` 表示「就算重新拉起也没有这条通道」。

### 七、没建成的 fixture，和为什么

- **Flutter**：本机没装 Flutter，而且装了也建不成——`flutter build macos` 走
  `xcodebuild`，本机 `xcode-select -p` 是 `/Library/Developer/CommandLineTools`，
  没有 Xcode。退而求其次的只读样本是企业微信，但它**这一轮没在跑**，
  而它是用户的 IM：拉起来会登录、会弹通知，不属于「只读」，所以整栈跳过。
  （**2026-09-06 已不成立**：跳过的真实原因是候选按名字匹配，而企业微信的 `localizedName`
  是 `WeCom`；改成按 bundle id 认之后这一格 7/7 全过。见下面第十节
  和 `docs/STACKS.md` 的 Flutter 完整交互矩阵。）
- **Catalyst**：同样卡在没有 Xcode——`xcrun --sdk iphoneos --show-sdk-path` 报
  `SDK "iphoneos" cannot be located`，建不出 Mac Catalyst target。
  改用系统「天气」只读：`read_window` 84 节点 626ms、`query` 31 个按钮 128ms、
  截图 182ms，全部零翻转（helper `open {activate:false}` 拉起时报 `tookForeground:true`，
  守卫还回，采样器在三格用例期间零离开）。
- **Qt**：本机没有 Qt SDK。用 Free Download Manager 只读，helper 后台拉起、
  测完按 pid 收掉：24 节点 414ms、6 个按钮、截图 143ms。
- **JVM**：不建 fixture（没有本地 JDK 工程），用**已经在跑的** WebStorm 只读：
  285 节点 488ms、51 个按钮 159ms；截图失败并说明「窗口不在屏上」。
- **CEF**：**没有整壳样本，但内嵌样本量到了**（2026-09-06，`docs/experiments/stacks/20260906-cef-wecom.mjs`，
  结果 `cef-wecom.json`）。整壳形态本机确实没有：`/Applications`、`/System/Applications`、
  `~/Applications` 下 **178 个 bundle** 逐个过产品自己的离线判据（`desktop_app {op:"stack", path}`），
  主栈是 `cef` 的**零个**。内嵌样本是企业微信的全局搜索面板（960×640，bundle 里带
  `Chromium Embedded Framework.framework`，页面由 `企业微信 Helper (Renderer)` 子进程渲染）：

  | 格 | 通道 | ms | 结果 |
  |---|---|---|---|
  | read_window | ax | 43 | **6 个节点、4 个可操作**，文本只有一句 `WeCom` |
  | query_actionable | ax | 40 | 4 个：窗口本身 + 三颗红黄绿 |
  | screenshot | SCK | 144 | 1920×1280（960×640 的 2×），98 KB |
  | type_into_page | 事件记录（按 pid） | 98 | **落进去了**：同一块区域的截图 sha 变了（98 595 → 120 305 字节） |
  | click_into_page | 事件记录（按 pid） | 57 | **落进去了**：一次点在结果行上，截图变了并且应用自己开出一扇 880×650 的新窗口（`开始使用邮件`）；另一次点在同一相对位置的空白处，截图一字节没变——**落不落进去看点到了什么，不看通道** |

  **一句话读法：这一栈 AX 只给窗口外壳，页面内容一条都不发布；要内容只能截图，要操作走
  事件记录 + 坐标。** 全程前台采样器零翻转，窗口几何前后一致，用户的桌面 Space 原样还回。

  两条实测到的边界，写在这里免得重走：① 这个应用停在自己的**原生全屏 Space** 上时，
  `AXFullScreen = false` 以 -25205（`settable:false`）失败，得先把显示器的当前 Space 切成它那个；
  ② **开面板这一步需要应用在前台**（不激活时点建议条不出面板）——读、查、截图、打字、点按
  五条都不需要前台。

### 八、fixture 挑衅风暴期偶发无痕自退：查清了（2026-09-05）

**现象**：AppKit / SwiftUI 的 fixture 在挑衅风暴期间偶发自己退出，三次里撞到两次。
不是崩溃：`~/Library/Logs/DiagnosticReports` 里没有对应的 `.ips`
（只有一次真崩溃，是 `NSWindow.isReleasedWhenClosed` 的过度释放，已修并在源码里记了账）。
helper 侧看到的是 `axd: lock dropped pid=… why=reaper pidAlive=false`。

**「无痕」这一半是 harness 造的**：`test/matrix-guard.mjs` 起 fixture 用的是
`stdio: "ignore"`——它自己留的那句话（撞名、信号、atexit）谁也收不到。改成写进
`test/results/matrix-guard-fixture-<date>.log`（并在 fixture 里加 `ExitTrace`：
atexit、十个信号、`applicationShouldTerminate` / `applicationWillTerminate` 各一行）
之后，两条路当天就各抓到一次实例：

| 路 | 抓到的证据 | 为什么长得像「无痕自退」 |
|---|---|---|
| ① **同名实例互撞** | `FIXTURE_ALREADY_RUNNING aom-mx-appkit pid(s) 74922` 紧跟 `ATEXIT`（15:44:54，pid 75205） | fixture 开头的 `exitIfAnotherInstanceIsRunning()` 等 4 秒后 `exit(3)`：**没有信号、没有崩溃报告**，正是「不是崩溃、是 exit」那个签名。来源是上一跑留下的孤儿 |
| ② **进程组被一并打死** | pid 74922 的日志里只有一行 `START`，十个信号处理器一个都没打过；同一时刻 helper 侧 `lock dropped pid=74922 why=reaper pidAlive=false` | fixture 和跑测的 node 在同一个进程组里。`timeout` 到点、Ctrl-C、外面的 harness 收工——往进程组发的信号连它一起打；SIGKILL 收不到、atexit 不跑、没有 `.ips` |

**修在 harness 一侧**（fixture 和产品都没有问题）：
- fixture 的 stderr 收进文件，不再 `ignore`；
- 开跑前收孤儿（只收 `ppid == 1` 的，别人正在用的实例绝不碰）；
- 起来就退时直接报「多半是同名实例互撞」，而不是空等 12 秒再讲一句没有原因的「起不来」；
- `process.on("exit"/"SIGINT"/"SIGTERM"/"SIGHUP")` 都收掉 fixture，这一跑不给下一跑留孤儿。

**断言**：`B_hold_storm` 现在断言「fixture 活到 60 秒风暴结束」，红的时候日志文件名就在
失败信息里。同日实测：闸门下 60s 风暴、无闸门 20s×3、闸门下 20s——fixture 全部活到最后，
没有一次无法解释的退出。

### 九、那条 `SKIPPED: matrix:1` 的真实原因，以及那次 Node 崩溃

**那一条跳过是 `SKIP flutter: 候选 企业微信 一个都没在跑。只读用例不去拉起别人的应用。`**
——`./scripts/test.sh --bg` 三遍里三遍都是它，一字不差。

**它说的话是错的：企业微信一直开着。** 根因是 `runReadonly` 挑候选用的是
`a.name === "企业微信"`，而这个应用的 `localizedName` 是 **`WeCom`**——bundle 显示名和运行时
名字不是同一个字符串，所以名字比对永远不成立。这和这个仓库里反复出问题的那一类是同一个错：
**按名字寻址应用**（同一条教训在 `test/lib/procs.mjs` 的注释里）。

**修法**：候选同时按 **bundle id** 认（`com.tencent.WeWorkMac`），`jvm` 那一行也补上三个
JetBrains 的 bundle id。修完这一格 7/7 全过，详见下一节。跳过归零。

顺带排除掉一个本来很像的嫌疑：它**不是**空闲门槛造成的。矩阵里另外两处跳过确实读空闲
（`stealsFront` 那条、吞键探针那条），但它们在这三遍里一次都没触发——bg3 的探针照常
「注入 5 发 F16，只听 tap 收到 10 个 keydown/keyup」。空闲门槛现在读的是**扣掉自己注入
之后**的空闲（`aom-hidkey useridle`，见 `docs/OPEN-FLAKES.md` §3 第一条）。

**那次 Node 崩溃：三遍连跑没有复现。** 三遍里 matrix 都跑到底、都写出了
`test/results/matrix-2026-09-05.json` 和 `docs/MATRIX.md`，日志里没有 `uncaught`、
没有 `Node.js v…` 的崩溃尾巴、没有信号。三遍的格数与通过数一致（174 格 / 118 通过）。
所以这条**仍然未复现**，也没有新的证据；下一次撞到时，用 `node --trace-uncaught
test/matrix.mjs` 跑，并保留 `test/results/` 与 `$LOGDIR/matrix.log`。


### 十、Flutter / CEF 两格补齐，以及那条跳过的真实原因（2026-09-06）

**跳过的原因不是「企业微信没在跑」——它一直开着。** `runReadonly` 挑候选用的是
`a.name === "企业微信"`，而这个应用的 `localizedName` 是 **`WeCom`**：bundle 显示名和
运行时名字不是同一个字符串。这和仓库里反复出问题的那一类是同一个错——**按名字寻址应用**
（见 `test/lib/procs.mjs` 的注释、以及未完成第 13 条）。修法：候选同时按 **bundle id** 认
（`com.tencent.WeWorkMac`），`jvm` 那一行也一并补上三个 JetBrains 的 bundle id。

**修完之后这一格真的跑起来了**：7 格全过、前台全程零翻转
（`test/results/matrix-partial-flutter-2026-09-06.json`）：

| 格 | 通道 | ms | 结果 |
|---|---|---|---|
| read_window | ax | 71 | 22 节点，complete |
| query | ax | 57 | 7 个 AXButton |
| screenshot | screencapture | 156 | 1920×1280 |
| query_roles | ax | 28 | 10 个节点 |
| query_actionable | ax | 28 | 12 个可操作节点 |
| menubar_read | ax | 69 | 110 条菜单路径 |
| stage_move_back | ax | 3261 | `[480,200,960,640]` → 舞台 → `[480,200,960,640]`，逐位还原 |

**只读那几栈的格数从 3 增加到 7**：原来只有 `read_window` / `query` / `screenshot`，
于是「这个栈的通道覆盖到哪」在矩阵里根本看不出来。新增的四格对**任何**应用都安全、可逆、
不改应用状态（按角色过滤、只要可操作的、菜单栏、搬上舞台再搬回）。会改应用状态的那些
（点、打字）不在这里——它们要动的是用户自己的应用，属于一次有人看着的实验，记在
`docs/experiments/stacks/` 下，结果进 `docs/STACKS.md`。

**新增一条前提检查**：跑格之前先问「AX 此刻看得见这个应用的窗口吗」。看不见的最常见原因
和这个栈毫无关系——**用户把它停在自己的全屏 Space 上，而这一跑在别的 Space**，macOS 就把
那扇窗口从 `AXWindows` 里藏起来（窗口服务器照样看得见，`desktop_overview` 报 `axHidden:true`）。
不先判这一条，七格会一起 MISS，读起来像「这个栈读不了」。现在它报的是一句写明原因的跳过。
实测两种状态都撞到过：企业微信不在全屏时 7/7 全过，回到全屏 Space 之后同一条命令
7 格全 MISS。

**CEF 这一格没有整壳样本，内嵌样本量全了**：把 `/Applications`、`/System/Applications`、
`~/Applications` 下 **178 个 bundle** 全过一遍产品自己的离线判据
（`desktop_app {op:"stack", path}`：对没在跑的 bundle 也能判栈），主栈是 `cef` 的**零个**。
能测的是内嵌形态——企业微信的全局搜索面板（960×640，页面由 `企业微信 Helper (Renderer)`
子进程渲染）。完整的读 / 查 / 截图 / 打字 / 点按五格见本文第七节的 CEF 条目，脚本与结果在
`docs/experiments/stacks/20260906-cef-wecom.mjs` / `cef-wecom.json`。

**一个真的会毁文档的 harness 缺陷，顺手修了**：`node test/matrix.mjs --only=flutter` 跑完
会照最新那份结果 JSON **整篇重写 `docs/MATRIX.md`**——而部分跑只有几格，于是整张矩阵表被
清成了空表（实测撞上了，文件当时还没进 git，靠 `--md` 从上一份 JSON 重新生成才补回来）。
现在部分跑写进 `matrix-partial-<only>-<date>.json`，**不碰文档**，并在终端上说明；
`latestJson()` 也把 `matrix-partial-*` 排除掉。顺带让 `--only=` 能选到只读那几栈
（原来它们只在整轮里跑，`--only=flutter` 什么都不跑，还写了一份空结果）。

