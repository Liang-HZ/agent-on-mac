// 舞台上的「外来窗口」：**别的进程**开在舞台显示器上的一扇对话框，形状照着系统授权框
// 来（一段说明 + Don't Allow / Allow）。
//
// 它替的是那类真正难办的窗口：不属于任何被 agent 搬上舞台的 pid（所以搬回那一步原来
// 一个都不管它），而且 AX 未必看得见（系统的授权面板就常常如此）。用它做样本而不是
// 去逼出一个真的 TCC 授权框，理由是后者要用户回答、答完就再也弹不出来，而且那扇框
// 应该由**用户**来点，不是被跑测点掉。
//
//   aom-stagealert <cgx> <cgy> [noax]
//     cgx/cgy  窗口左上角的 CG 坐标（把它开到舞台上就传舞台的坐标）
//     noax     尽力让 AX 看不见这扇窗（accessibilityElement=false）
//
// 起来先打一行 {"event":"ready", ...}；哪个按钮被按了就再打一行
// {"event":"pressed","button":"allow"|"deny"}，然后原地待着（不自己退出，
// 收工由启动它的那一方按 pid 收）。
import AppKit

let a = CommandLine.arguments
let x = a.count > 1 ? (Double(a[1]) ?? 0) : 0
let y = a.count > 2 ? (Double(a[2]) ?? 0) : 0
let noax = a.contains("noax")

func log(_ d: [String: Any]) {
  FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: d))
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

final class Sink: NSObject {
  @objc func allow(_ s: Any) { log(["event": "pressed", "button": "allow"]) }
  @objc func deny(_ s: Any) { log(["event": "pressed", "button": "deny"]) }
}
let sink = Sink()

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let W: CGFloat = 380, H: CGFloat = 160
let primaryH = (NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main!).frame.height
let win = NSWindow(
  contentRect: NSRect(x: x, y: primaryH - y - H, width: W, height: H),
  styleMask: [.titled], backing: .buffered, defer: false)
win.title = "aom-stagealert"
win.level = .modalPanel  // 授权框那一类是浮在上面的；层级也进转发的命中判定
win.isReleasedWhenClosed = false

let v = NSView(frame: NSRect(x: 0, y: 0, width: W, height: H))
let label = NSTextField(labelWithString: "\"aom\" would like to access data from other apps.")
label.frame = NSRect(x: 16, y: 96, width: W - 32, height: 40)
label.lineBreakMode = .byWordWrapping
label.maximumNumberOfLines = 2
v.addSubview(label)
let deny = NSButton(title: "Don't Allow", target: sink, action: #selector(Sink.deny(_:)))
deny.frame = NSRect(x: 30, y: 24, width: 140, height: 32)
v.addSubview(deny)
let allow = NSButton(title: "Allow", target: sink, action: #selector(Sink.allow(_:)))
allow.frame = NSRect(x: 210, y: 24, width: 140, height: 32)
v.addSubview(allow)
win.contentView = v
if noax {
  // 尽力而为：AppKit 不保证一扇窗能彻底从 AX 树上消失。真的消失了、还是只是
  // 少了几个属性，由套件自己去读一遍再断言，这里不替它下结论。
  win.contentView?.setAccessibilityElement(false)
  v.subviews.forEach { $0.setAccessibilityElement(false) }
}
win.orderFrontRegardless()

// 摆到位并回读：窗口服务器有时会把刚 order 上来的窗口挪走，挪走了就不在舞台上了，
// 那这个 fixture 就不是它要演的角色。如实报告落点，由套件判定。
win.setFrameOrigin(NSPoint(x: x, y: primaryH - y - H))
let f = win.frame
/// 一个控件此刻的 CG 屏幕矩形。断言要点在按钮正中，坐标由 fixture 自己算——
/// 从外面按"窗口 frame 减去标题栏高度"倒推过一次，标题栏 28pt 这个数就是错的来源。
func cgRect(_ v: NSView) -> [Double] {
  let inWin = v.convert(v.bounds, to: nil)
  let onScreen = win.convertToScreen(inWin)
  return [onScreen.minX, primaryH - onScreen.maxY, onScreen.width, onScreen.height]
}
log([
  "event": "ready", "pid": Int(getpid()),
  "frameCG": [f.minX, primaryH - f.maxY, f.width, f.height],
  "allowCG": cgRect(allow), "denyCG": cgRect(deny),
  "windowNumber": win.windowNumber, "noax": noax,
])
// 每秒报一次自己此刻在哪：「接管之后这扇外来窗口有没有被请回用户看得见的屏幕」
// 这条断言要的就是这个数。
Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { _ in
  let f = win.frame
  log(["event": "frame", "frameCG": [f.minX, primaryH - f.maxY, f.width, f.height]])
}
app.run()
