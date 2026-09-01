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

/// ── 不让两个同名实例同时在 ──────────────────────────────────────────────
///
/// 这段在五个开窗口的 fixture 里各有一份。**是有意重复的**：每个 fixture 都由
/// `swiftc <单个文件>` 编译，全仓有十八处这样的编译点，为了共享这十几行去改动
/// 全部编译点，代价比重复大得多。改其中一份时记得改全部五份。
///
/// 为什么要挡：两个同名实例同时在跑时，按名字寻址（`app: "aom-…"`）和命中测试
/// 都变成先到先得，A 会话的断言读到 B 会话的窗口。`scripts/test.sh` 的锁只管得住
/// 两轮跑测，管不住**跑测脚本之外的手工探测**——agent 调试时自己起一个 fixture
/// 就在这一格里，2026-09-01 下午两个会话正是这么互杀的。撞上时失败是响的（pid
/// 校验会拒绝并报错），但它红在一个和当次改动毫无关系的地方，两个会话各因此追错
/// 过一次方向。
///
/// 等而不是当场失败，和跑测锁选的是同一条：`pkill` 之后紧接着 spawn 是既有写法，
/// 旧进程还没退完就拒绝，等于把一个偶发的红换成另一个。等不到才退出并说清是谁占着。
///
/// **窗口位置故意不随进程偏移。** 试过，撤了：把 fixture 挪到屏幕中间会压到别的
/// 应用窗口上，`resilience` 那条"拒绝操作别家窗口"的干扰断言测的就不再是它要测的
/// 东西了。而且有了这道守卫，同一个可执行文件根本不会有第二个实例，偏移要解决的
/// 问题已经不存在。同名不同路径的副本（aom-fixture / -b / -c）是有意的两个应用，
/// 各自按名字寻址，不在这道检查里。

func exitIfAnotherInstanceIsRunning(waitSeconds: Double = 4) {
  guard let mine = Bundle.main.executableURL?.resolvingSymlinksInPath().path else { return }
  /// 进程表**每次现取**。第一版用的是 `NSWorkspace.runningApplications`，那是一份
  /// 通知驱动的缓存，而这段代码跑在 `app.run()` 之前——run loop 还没起来，缓存就
  /// 永远不会刷新。后果是：即使占着位置的那个实例立刻退出，这里也会盯着一个已经
  /// 死掉的 pid 等满整个 waitSeconds，然后拒绝启动。实测（A 在 300ms 被 kill）：
  /// 新实例仍然在 4253ms 被拒。等待完全无效，而拒绝是错的。
  ///
  /// 这个错误在跑测里的样子最难查：上一个套件的 fixture 正在退出，下一个套件的
  /// fixture 被拒 → 几条不相干的断言红 → 事后现场什么都不剩，看起来像"偶发"。
  func others() -> [Int32] {
    var pids = [pid_t](repeating: 0, count: 4096)
    let bytes = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    guard bytes > 0 else { return [] }
    let count = Int(bytes) / MemoryLayout<pid_t>.size
    var out: [Int32] = []
    var buf = [CChar](repeating: 0, count: 4096)
    for p in pids[0..<count] where p != 0 && p != getpid() {
      guard proc_pidpath(p, &buf, UInt32(buf.count)) > 0 else { continue }
      if String(cString: buf) == mine { out.append(p) }
    }
    return out
  }
  let deadline = Date().addingTimeInterval(waitSeconds)
  var seen = others()
  while !seen.isEmpty && Date() < deadline {
    usleep(200_000)
    seen = others()
  }
  guard !seen.isEmpty else { return }
  let who = (mine as NSString).lastPathComponent
  let pids = seen.map(String.init).joined(separator: ",")
  var msg = "FIXTURE_ALREADY_RUNNING \(who) pid(s) \(pids)"
  msg += " —— 同名 fixture 已经在跑（另一个会话的套件，或者有人手工起来在探测）。"
  msg += "两个实例会让命中测试和按名字寻址都变成先到先得，红在和当次改动无关的地方。"
  msg += "先确认那些进程是谁的，再决定杀掉还是等它跑完。\n"
  FileHandle.standardError.write(msg.data(using: .utf8)!)
  exit(3)
}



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

// 只有宿主检查：渲染进程是宿主自己起的，而且**必须**用另一个可执行名（同名时
// 按名字寻址会解析到它自己），所以它天然不在这道检查的范围里。
if !isRenderer { exitIfAnotherInstanceIsRunning() }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate: NSObject = isRenderer ? RendererDelegate() : HostDelegate()
app.delegate = delegate as? NSApplicationDelegate
app.run()
