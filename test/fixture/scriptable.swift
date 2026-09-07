// 一个**有脚本字典、而且从没被脚本化过**的应用。
//
// `test/script.mjs` 的 Automation 授权闸那一段要这么一个样本：产品必须在发出第一条
// Apple Event **之前**就拒绝（`AEDeterminePermissionToAutomateTarget(askUserIfNeeded:false)`
// 只查不弹），否则系统会在用户屏幕正中弹一扇抢前台的授权面板。
//
// 以前这个样本靠"本机此刻碰巧有没有这样的应用在跑"，于是这一段会随机整段跳过——
// 而跳过和通过在输出里长得差不多。现在自己造：套件把这个二进制打进一个最小 .app
// 包，Info.plist 里写 `NSAppleScriptEnabled = true`（`scriptCapabilities` 就是读它），
// bundle id 是这个项目专用的、从没在任何机器上被授权过的一个 → `automation` 恒为
// `undetermined`。
//
// 它**不会**引发任何授权面板：产品在那一步之前就拒绝了，一条 Apple Event 都没发出去。
// 后台附属应用，不进 Dock、不抢前台、没有窗口。
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
app.run()
