// 真·跨进程接缝：两个进程，AX 树跨进程连起来 —— 微信 / Chromium 用的就是这套。
//
// 之前判断过"这个形状造不出 fixture，需要 NSAccessibilityRemoteUIElement 那类
// 结构"。前半句是错的：那个类在 macOS 14.5 的运行时里就有（只是没有公开头文件），
// 五个类方法、十八个实例方法齐全，用 Objective-C 运行时就能调。造得出来。
//
//   宿主进程（本体）    窗口 + 一个 AXChildren 恒为 0 的接缝容器
//   渲染进程（--render）一个按钮，宿主自顶向下永远走不到
//
// 令牌双向交换（和 Chromium 一样）：
//   渲染进程 setRemoteUIApp(true) → remoteTokenForLocalUIElement(按钮) → 交给宿主
//   宿主 registerRemoteUIProcessIdentifier(渲染 pid) → initWithRemoteToken(令牌)
//        → setWindowUIElement / setTopLevelUIElement 指回宿主窗口
//   接缝容器只在 accessibilityHitTest: 里交出这个远端元素，accessibilityChildren
//        照旧返回空 —— 这就是"只有一半的链接"
//
// 令牌走 stdout/stdin 传，因为它就是一段 NSData；用 base64 避免二进制被 shell 截断。
import AppKit

let isRenderer = CommandLine.arguments.contains("--render")

// MARK: - 运行时桥：这个类没有公开头文件，全部经由 selector 调用
let RemoteClass: AnyClass = NSClassFromString("NSAccessibilityRemoteUIElement")!

func setRemoteUIApp(_ on: Bool) {
  typealias Fn = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
  let sel = NSSelectorFromString("setRemoteUIApp:")
  let imp = method_getImplementation(class_getClassMethod(RemoteClass, sel)!)
  unsafeBitCast(imp, to: Fn.self)(RemoteClass, sel, ObjCBool(on))
}
func registerRemotePid(_ pid: pid_t) {
  typealias Fn = @convention(c) (AnyObject, Selector, Int32) -> Void
  let sel = NSSelectorFromString("registerRemoteUIProcessIdentifier:")
  let imp = method_getImplementation(class_getClassMethod(RemoteClass, sel)!)
  unsafeBitCast(imp, to: Fn.self)(RemoteClass, sel, Int32(pid))
}
func remoteToken(for element: Any) -> Data? {
  typealias Fn = @convention(c) (AnyObject, Selector, Any) -> NSData?
  let sel = NSSelectorFromString("remoteTokenForLocalUIElement:")
  let imp = method_getImplementation(class_getClassMethod(RemoteClass, sel)!)
  return unsafeBitCast(imp, to: Fn.self)(RemoteClass, sel, element) as Data?
}
func remoteElement(token: Data) -> AnyObject? {
  // alloc + initWithRemoteToken: 都得走运行时：Swift 不让直接 alloc，而这个类没有
  // 公开初始化器。
  typealias AllocFn = @convention(c) (AnyObject, Selector) -> AnyObject?
  let allocSel = NSSelectorFromString("alloc")
  guard let am = class_getClassMethod(RemoteClass, allocSel),
    let obj = unsafeBitCast(method_getImplementation(am), to: AllocFn.self)(RemoteClass, allocSel)
  else { return nil }
  typealias Fn = @convention(c) (AnyObject, Selector, NSData) -> AnyObject?
  let sel = NSSelectorFromString("initWithRemoteToken:")
  guard let m = class_getInstanceMethod(RemoteClass, sel) else { return nil }
  return unsafeBitCast(method_getImplementation(m), to: Fn.self)(obj, sel, token as NSData)
}
func setOn(_ obj: AnyObject, _ selName: String, _ value: Any) {
  typealias Fn = @convention(c) (AnyObject, Selector, Any) -> Void
  let sel = NSSelectorFromString(selName)
  guard let m = class_getInstanceMethod(type(of: obj), sel) else { return }
  unsafeBitCast(method_getImplementation(m), to: Fn.self)(obj, sel, value)
}

// MARK: - 渲染进程：一个按钮，一个令牌
//
// 元素必须在一个真实窗口里才有几何（命中测试按坐标找），但这个窗口对**用户**是
// 不可见的：Chromium 的渲染进程也没有自己的窗口，画面由宿主合成。这里让它离屏，
// 位置由宿主通过参数告诉它 —— 宿主把它摆在接缝的位置上，几何才对得上。
final class RendererDelegate: NSObject, NSApplicationDelegate {
  var window: NSWindow!
  let label = NSTextField(labelWithString: "renderer")
  weak var button: NSButton?
  /// 按下的效果写在**按钮自己的标题**上：那是唯一穿过接缝能被宿主那边读到的东西
  /// （渲染进程的窗口不属于宿主，普通读取看不见它）。这样"按到了没有"就是可断言
  /// 的事实，而不是靠推断。
  @objc func pressed(_ s: Any) {
    label.stringValue = "pressed"
    button?.title = "Seam Pressed"
  }
  func applicationDidFinishLaunching(_ n: Notification) {
    setRemoteUIApp(true)
    var rect = NSRect(x: 0, y: 0, width: 440, height: 300)
    if let i = CommandLine.arguments.firstIndex(of: "--frame"),
      i + 1 < CommandLine.arguments.count {
      let p = CommandLine.arguments[i + 1].split(separator: ",").compactMap { Double($0) }
      if p.count == 4 { rect = NSRect(x: p[0], y: p[1], width: p[2], height: p[3]) }
    }
    window = NSWindow(contentRect: rect, styleMask: [.borderless], backing: .buffered, defer: false)
    window.backgroundColor = .systemPink
    window.level = .floating
    let b = NSButton(title: "Behind The Seam", target: self, action: #selector(pressed(_:)))
    b.frame = NSRect(x: 40, y: 110, width: 340, height: 60)
    window.contentView?.addSubview(b)
    button = b
    label.frame = NSRect(x: 40, y: 40, width: 300, height: 20)
    window.contentView?.addSubview(label)
    window.orderFrontRegardless()

    guard let tok = remoteToken(for: b) else {
      FileHandle.standardOutput.write("TOKEN_FAILED\n".data(using: .utf8)!)
      exit(2)
    }
    FileHandle.standardOutput.write(("TOKEN " + tok.base64EncodedString() + "\n").data(using: .utf8)!)
    // 宿主把自己的窗口令牌回传，渲染进程用它当父节点 —— 父链才是通的那一半。
    DispatchQueue.global().async {
      while let line = readLine() {
        guard line.hasPrefix("HOST "), let d = Data(base64Encoded: String(line.dropFirst(5))),
          let hostEl = remoteElement(token: d)
        else { continue }
        DispatchQueue.main.async {
          setOn(b, "setAccessibilityParent:", hostEl)
          setOn(b, "setAccessibilityTopLevelUIElement:", hostEl)
        }
      }
    }
  }
}

// MARK: - 宿主进程：窗口 + 接缝
final class SeamView: NSView {
  var remote: AnyObject?
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .unknown }
  /// 恒为空 —— 自顶向下遍历到此为止，正是微信实测到的形状。
  override func accessibilityChildren() -> [Any]? { [] }
  /// 唯一的入口。命中测试不走 AXChildren，所以它能把远端子树交出来。
  override func accessibilityHitTest(_ point: NSPoint) -> Any? { remote ?? self }
}

final class HostDelegate: NSObject, NSApplicationDelegate {
  var window: NSWindow!
  var seam: SeamView!
  var child: Process?
  let status = NSTextField(labelWithString: "remote: pending")
  func applicationDidFinishLaunching(_ n: Notification) {
    window = NSWindow(contentRect: NSRect(x: 220, y: 220, width: 520, height: 430),
      styleMask: [.titled], backing: .buffered, defer: false)
    window.title = "Remote Seam"
    status.frame = NSRect(x: 30, y: 370, width: 400, height: 20)
    window.contentView?.addSubview(status)
    seam = SeamView(frame: NSRect(x: 30, y: 30, width: 440, height: 300))
    seam.wantsLayer = true
    seam.layer?.backgroundColor = NSColor.systemTeal.cgColor
    window.contentView?.addSubview(seam)
    window.orderFrontRegardless()

    // 渲染进程的窗口摆在接缝的屏幕位置上：几何对齐，命中测试才落在同一块地方。
    let f = window.frame
    let sx = f.minX + 30, sy = f.minY + 30
    // 渲染进程必须用**另一个名字**跑：两个进程同名时，按名字寻址的 app:"…" 会解析
    // 到渲染进程自己，于是那个按钮变成它自己窗口里的普通子节点——跨进程的断言全部
    // 落空，而且落得很像"功能没生效"。真实的微信正是两个不同的可执行名
    // （WeChat / WeChatAppEx）。
    let renderBin =
      CommandLine.arguments.firstIndex(of: "--render-bin").map { CommandLine.arguments[$0 + 1] }
      ?? CommandLine.arguments[0]
    let p = Process()
    p.executableURL = URL(fileURLWithPath: renderBin)
    p.arguments = ["--render", "--frame", "\(sx),\(sy),440,300"]
    let toChild = Pipe(), fromChild = Pipe()
    p.standardInput = toChild
    p.standardOutput = fromChild
    try? p.run()
    child = p
    registerRemotePid(p.processIdentifier)

    fromChild.fileHandleForReading.readabilityHandler = { [weak self] h in
      guard let self else { return }
      let text = String(data: h.availableData, encoding: .utf8) ?? ""
      for line in text.split(separator: "\n") where line.hasPrefix("TOKEN ") {
        guard let d = Data(base64Encoded: String(line.dropFirst(6))),
          let el = remoteElement(token: d)
        else { continue }
        DispatchQueue.main.async {
          // 远端元素的窗口/顶层都指回宿主窗口 —— 从子树往上爬能回到这里。
          setOn(el, "setWindowUIElement:", self.window as Any)
          setOn(el, "setTopLevelUIElement:", self.window as Any)
          self.seam.remote = el
          self.status.stringValue = "remote: attached pid \(p.processIdentifier)"
          // 回传宿主窗口的令牌，让渲染进程把父节点指过来。
          if let ht = remoteToken(for: self.window as Any) {
            toChild.fileHandleForWriting.write(("HOST " + ht.base64EncodedString() + "\n").data(using: .utf8)!)
          }
        }
      }
    }
  }
  func applicationWillTerminate(_ n: Notification) { child?.terminate() }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate: NSObject = isRenderer ? RendererDelegate() : HostDelegate()
app.delegate = delegate as? NSApplicationDelegate
app.run()
