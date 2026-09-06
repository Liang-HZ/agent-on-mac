// aom-dragprobe —— 一扇**带标题栏**的普通窗口，把它收到的每一个鼠标事件原样记下来。
//
// 存在的理由（docs/TODO.md「事件记录拖标题栏搬窗，四次都没动」）：窗口不动有两种完全
// 不同的原因——**拖拽事件根本没送到目标进程**，还是**送到了但窗口管理器不认这一路的拖**。
// 从外面（回读 CGWindowList 位置）分不开这两件事，只有在目标进程里看才分得开。
//
// 记的是 `NSApplication.sendEvent` 这一层：标题栏的点击和内容区的点击都从这里过
// （标题栏由窗口的 frame view 处理，仍然是同一条派发路径），所以这一层能同时覆盖
// 「投给内容区」的对照组和「投给标题栏」的被测组。
//
// 输出：每行一个事件，`t=<毫秒> type=<原始类型> win=<windowNumber> loc=<x,y> frame=<窗口此刻的 CG frame>`。
// 收工按 pid 收。用法：aom-dragprobe [x,y,w,h]
import AppKit

let t0 = Date()
final class ProbeApp: NSApplication {
  override func sendEvent(_ e: NSEvent) {
    switch e.type {
    case .leftMouseDown, .leftMouseUp, .leftMouseDragged, .mouseMoved, .otherMouseDown:
      let f = ProbeApp.frameOfMainWindow()
      print(String(
        format: "t=%.0f type=%ld win=%ld loc=%.0f,%.0f clicks=%ld buttons=%lu keyWin=%ld active=%d frame=%.0f,%.0f,%.0f,%.0f",
        Date().timeIntervalSince(t0) * 1000, e.type.rawValue, e.windowNumber,
        e.locationInWindow.x, e.locationInWindow.y,
        (e.type == .leftMouseDown || e.type == .leftMouseUp) ? e.clickCount : -1,
        NSEvent.pressedMouseButtons, NSApp.keyWindow?.windowNumber ?? -1,
        NSApp.isActive ? 1 : 0, f.minX, f.minY, f.width, f.height))
      fflush(stdout)
    default: break
    }
    super.sendEvent(e)
  }
  static func frameOfMainWindow() -> CGRect {
    guard let w = NSApp.windows.first else { return .zero }
    let f = w.frame
    let H = NSScreen.screens.first?.frame.height ?? 0
    return CGRect(x: f.minX, y: H - f.maxY, width: f.width, height: f.height)
  }
}

let app = ProbeApp.shared
app.setActivationPolicy(.regular)
var rect = NSRect(x: 200, y: 300, width: 520, height: 380)
if let a = CommandLine.arguments.dropFirst().first {
  let p = a.split(separator: ",").compactMap { Double($0) }
  if p.count == 4 {
    let H = NSScreen.screens.first?.frame.height ?? 0
    rect = NSRect(x: p[0], y: H - p[1] - p[3], width: p[2], height: p[3])
  }
}
/// 第二层取证：窗口的位置**有没有被 AppKit 自己改过**。拖标题栏如果走的是
/// 「AppKit 收到事件 → 自己算新位置 → setFrameOrigin」，这两个覆写里就会留下痕迹；
/// 一行都没有就说明位置根本不是在这个进程里决定的。
final class ProbeWindow: NSWindow {
  override func setFrame(_ frameRect: NSRect, display: Bool) {
    print(String(format: "t=%.0f setFrame %.0f,%.0f,%.0f,%.0f",
                 Date().timeIntervalSince(t0) * 1000, frameRect.minX, frameRect.minY,
                 frameRect.width, frameRect.height))
    fflush(stdout)
    super.setFrame(frameRect, display: display)
  }
  override func setFrameOrigin(_ point: NSPoint) {
    print(String(format: "t=%.0f setFrameOrigin %.0f,%.0f",
                 Date().timeIntervalSince(t0) * 1000, point.x, point.y))
    fflush(stdout)
    super.setFrameOrigin(point)
  }
}

let win = ProbeWindow(
  contentRect: rect, styleMask: [.titled, .closable, .miniaturizable, .resizable],
  backing: .buffered, defer: false)
win.title = "AOM DragProbe"
win.isMovableByWindowBackground = CommandLine.arguments.contains("movable-background")
win.orderFrontRegardless()
let f = ProbeApp.frameOfMainWindow()
print(String(format: "ready pid=%d win=%ld frame=%.0f,%.0f,%.0f,%.0f",
             ProcessInfo.processInfo.processIdentifier, win.windowNumber,
             f.minX, f.minY, f.width, f.height))
fflush(stdout)
app.run()
