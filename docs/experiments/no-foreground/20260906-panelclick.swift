// 画中画为什么点不动：把 StagePanel 原样复刻一份，把每一发事件的落点、命中视图、
// 分发结果，和主线程的心跳间隔一起记下来。
//
// 用法：aom-panelclick <seconds> [big]
//   big = 建好就把面板拉到接近全屏（复现用户那次的形态）
// 进程自己每 500ms 打一行 JSON：主线程心跳最大间隔、收到的事件计数。
// 事件由外部注入（CGEventPostToPid 或会话级），这里只负责如实记录。
import AppKit

let args = CommandLine.arguments
let seconds = args.count > 1 ? (Double(args[1]) ?? 20) : 20
let big = args.contains("big")
let noFrames = args.contains("noframes")

func log(_ d: [String: Any]) {
  let j = try! JSONSerialization.data(withJSONObject: d)
  FileHandle.standardOutput.write(j)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

final class FirstMouseButton: NSButton {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

var events: [[String: Any]] = []
var frameTimer: DispatchSourceTimer?
var buttonHits = 0

final class Probe: NSObject {
  @objc func tapped(_ sender: NSButton) {
    buttonHits += 1
    log(["event": "button_action", "count": buttonHits, "t": Date().timeIntervalSince1970])
  }
}
let probe = Probe()

let keyable = CommandLine.arguments.contains("keyable")
final class StagePanel: NSPanel {
  override var canBecomeKey: Bool { keyable }
  override var canBecomeMain: Bool { false }
  override func sendEvent(_ event: NSEvent) {
    let t = event.type
    if t == .leftMouseDown || t == .leftMouseUp || t == .rightMouseDown || t == .scrollWheel
      || t == .keyDown || t == .mouseMoved || t == .leftMouseDragged
    {
      let p = event.locationInWindow
      var hit = "nil"
      if let cv = contentView, let v = cv.hitTest(cv.convert(p, from: nil)) {
        hit = String(describing: type(of: v)) + "/" + (((v as? NSButton)?.title) ?? "")
      }
      log([
        "event": "sendEvent", "type": t.rawValue, "typeName": "\(t)",
        "locInWindow": [p.x, p.y], "hit": hit, "isKey": isKeyWindow,
        "appActive": NSApp.isActive, "t": Date().timeIntervalSince1970,
      ])
    }
    super.sendEvent(event)
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let src = CGMainDisplayID()
let srcB = CGDisplayBounds(src)
let aspect = srcB.width / srcB.height
var w: CGFloat = 480
var h = (w / aspect).rounded()
let screen = NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main
let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
var rect = NSRect(x: vf.maxX - w - 16, y: vf.minY + 16, width: w, height: h + 36)
if big {
  w = (vf.width - 40).rounded()
  h = (w / aspect).rounded()
  if h + 36 > vf.height - 40 { h = (vf.height - 76).rounded(); w = (h * aspect).rounded() }
  rect = NSRect(x: vf.minX + 20, y: vf.minY + 20, width: w, height: h + 36)
}

let p = StagePanel(
  contentRect: rect,
  styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
  backing: .buffered, defer: false)
p.isReleasedWhenClosed = false
p.level = .floating
p.isFloatingPanel = true
p.hidesOnDeactivate = false
p.isMovableByWindowBackground = true
p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
p.title = "panelclick probe"

let content = NSView(frame: NSRect(origin: .zero, size: rect.size))
content.wantsLayer = true
content.layer?.backgroundColor = NSColor.black.cgColor
let iv = NSImageView(frame: NSRect(x: 0, y: 36, width: w, height: h))
iv.imageScaling = .scaleProportionallyUpOrDown
iv.autoresizingMask = [.width, .height]
content.addSubview(iv)
let bar = NSView(frame: NSRect(x: 0, y: 0, width: w, height: 36))
bar.autoresizingMask = [.width, .maxYMargin]
bar.wantsLayer = true
bar.layer?.backgroundColor = NSColor(calibratedWhite: 0.12, alpha: 1).cgColor
content.addSubview(bar)
let btn = FirstMouseButton(title: "  ⏸  接管 / Take over  ", target: probe, action: #selector(Probe.tapped(_:)))
btn.bezelStyle = .rounded
btn.controlSize = .small
btn.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
btn.sizeToFit()
btn.frame.origin = NSPoint(x: w - btn.frame.width - 10, y: (36 - btn.frame.height) / 2)
btn.autoresizingMask = [.minXMargin]
bar.addSubview(btn)
p.contentView = content
if !args.contains("noaspect") { p.contentAspectRatio = NSSize(width: w, height: h + 36) }
// 可以指定摆在哪块屏上：at <cgx> <cgy>（面板左上角的 CG 坐标）
if let i = args.firstIndex(of: "at"), args.count > i + 2,
  let ax = Double(args[i + 1]), let ay = Double(args[i + 2])
{
  let HH = (NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main!).frame.height
  p.setFrameOrigin(NSPoint(x: ax, y: HH - ay - p.frame.height))
}
if keyable { p.makeKeyAndOrderFront(nil) } else { p.orderFrontRegardless() }

// 面板与按钮的屏幕坐标（CG，左上原点），注入方直接用
let H = (NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main!).frame.height
func cgPointOf(_ view: NSView) -> [Double] {
  let inWin = view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil)
  let onScreen = p.convertPoint(toScreen: inWin)
  return [Double(onScreen.x), Double(H - onScreen.y)]
}
let pf = p.frame
log([
  "event": "ready", "pid": Int(getpid()),
  "requestedFrame": [rect.minX, rect.minY, rect.width, rect.height],
  "panelFrame": [pf.minX, pf.minY, pf.width, pf.height],
  "contentSize": [p.contentView?.frame.width ?? 0, p.contentView?.frame.height ?? 0],
  "barFrame": [bar.frame.minX, bar.frame.minY, bar.frame.width, bar.frame.height],
  "btnFrameInBar": [btn.frame.minX, btn.frame.minY, btn.frame.width, btn.frame.height],
  "primaryH": H,
  "screens": NSScreen.screens.map { [$0.frame.minX, $0.frame.minY, $0.frame.width, $0.frame.height] },
  "buttonCG": cgPointOf(btn), "imageCG": cgPointOf(iv),
  "windowNumber": p.windowNumber, "big": big, "frames": !noFrames,
])

// 8fps 抓图，和产品一样
if !noFrames {
  let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
  t.schedule(deadline: .now(), repeating: .milliseconds(125))
  t.setEventHandler {
    guard let cg = CGDisplayCreateImage(src) else { return }
    let img = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
    DispatchQueue.main.async { iv.image = img }
  }
  t.resume()
  frameTimer = t
}

// grow：3 秒后照「用户拖右下角把它拉大」那样改帧——左上角不动，宽度拉到接近屏宽，
// 高度按 contentAspectRatio 跟着涨。问的是：AppKit 会不会让底边掉到可见区之外，
// 掉出去之后那条控件栏（「接管」按钮就在上面）还在不在屏幕上。
if args.contains("grow") {
  DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
    let sc = p.screen ?? NSScreen.main!
    let old = p.frame
    let topLeftY = old.maxY
    let newW = sc.frame.width - 40
    let newH = (newW / (rect.width / rect.height)).rounded()
    let want = NSRect(x: sc.frame.minX + 20, y: topLeftY - newH, width: newW, height: newH)
    p.setFrame(want, display: true)
    let f = p.frame
    let bs = p.convertPoint(toScreen: btn.convert(NSPoint(x: btn.bounds.midX, y: btn.bounds.midY), to: nil))
    log([
      "event": "grew", "wanted": [want.minX, want.minY, want.width, want.height],
      "got": [f.minX, f.minY, f.width, f.height],
      "screenFrame": [sc.frame.minX, sc.frame.minY, sc.frame.width, sc.frame.height],
      "screenVisible": [sc.visibleFrame.minX, sc.visibleFrame.minY, sc.visibleFrame.width, sc.visibleFrame.height],
      "buttonCG": [bs.x, H - bs.y],
      "buttonOnScreen": sc.visibleFrame.contains(bs),
    ])
  }
}

// 主线程心跳：1ms 定时器，记最大间隔。主线程被占住时这个数会跳。
var last = Date()
var maxGap = 0.0
Timer.scheduledTimer(withTimeInterval: 0.001, repeats: true) { _ in
  let now = Date()
  maxGap = max(maxGap, now.timeIntervalSince(last))
  last = now
}
Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
  let f = p.frame
  let front = NSWorkspace.shared.frontmostApplication
  log(["frontApp": front?.localizedName ?? "?", "frontPid": Int(front?.processIdentifier ?? -1),
       "panelIsKey": p.isKeyWindow, "appActive": NSApp.isActive,
       "event2": "keystate"])
  log(["event": "heartbeat", "maxGapMs": Int(maxGap * 1000), "buttonHits": buttonHits,
       "frame": [f.minX, f.minY, f.width, f.height], "t": Date().timeIntervalSince1970])
  maxGap = 0
  last = Date()
}
DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
  log(["event": "done", "buttonHits": buttonHits])
  exit(0)
}
app.run()
