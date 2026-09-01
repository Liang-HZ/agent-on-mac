// 跨进程接缝的单进程仿制品：一个 accessibilityChildren() 返回空、但真实子视图
// 仍在的容器。微信的公众号面板/搜一搜面板就是这个形状（实测 2026-09-01）——
// 接缝元素的 AXParent 链是通的，AXChildren 恒为 0，唯一入口是命中测试。
//
// 为什么可以用单进程仿制：queryWalk 的接缝逻辑只看得到「有尺寸 + 零子节点 +
// 命中测试的下降结果」，跨不跨进程它分辨不了也不关心。真正跨进程才有的部分
// （ownerPid 标注、闸门沿父进程链上溯）在 fixture 里造不出来 —— 那需要
// NSAccessibilityRemoteUIElement 级别的进程间父子链 —— 只能在真实 Chromium
// 应用上手工验证。
//
// Front Door 按钮开关接缝里的内容（真实 removeFromSuperview / addSubview，
// 不是骗 AX）。这不是装饰：可用性会翻转是实测到的（同一应用几分钟内命中测试
// 从可用变 -25208 再变回来），「每次都重新探、绝不缓存」必须是可回归的断言，
// 不能只活在注释里。
//
//   （默认）   接缝里有一个真按钮 —— 零扰动命中测试应该穿进去
//   empty      接缝里什么都没有 —— 命中返回容器自己，必须如实报「没进去」
//
// 附属应用，永不抢前台，和其他 fixture 一个规矩。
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



let mode = CommandLine.arguments.dropFirst().first ?? "seam"

// spawn <子进程二进制路径>：同时启动一个子进程副本（窗口错开位置），扮演
// "渲染进程"。托管锁/授权沿进程链上溯（governingPids）的断言需要一个真实的、
// ppid 指向本 fixture 的子进程——微信的 WeChatAppEx 就是这个关系。
if mode == "spawn", CommandLine.arguments.count > 2 {
  let child = Process()
  child.executableURL = URL(fileURLWithPath: CommandLine.arguments[2])
  child.arguments = ["child"]
  try? child.run()
}

final class SeamView: NSView {
  override func isAccessibilityElement() -> Bool { true }
  // 微信的接缝元素就是 AXUnknown。
  override func accessibilityRole() -> NSAccessibility.Role? { .unknown }
  override func accessibilityChildren() -> [Any]? { [] }
}

final class D: NSObject, NSApplicationDelegate, NSWindowDelegate {
  var window: NSWindow!
  var seam: SeamView!
  var behind: NSButton!
  let btnLabel = NSTextField(labelWithString: "btn: none")
  let seamLabel = NSTextField(labelWithString: "seamstate: full")
  // 窗口自己报自己的位置：第②档挪窗口之后「还原了没有」必须由被挪的进程作证，
  // 从外面读 AXPosition 是在用被测通道验证被测通道。
  let posLabel = NSTextField(labelWithString: "pos: pending")
  @objc func pressed(_ s: Any) { btnLabel.stringValue = "btn: behind-seam" }
  @objc func frontPressed(_ s: Any) {
    if behind.superview != nil {
      behind.removeFromSuperview()
      seamLabel.stringValue = "seamstate: emptied"
    } else {
      seam.addSubview(behind)
      seamLabel.stringValue = "seamstate: full"
    }
  }
  func windowDidMove(_ n: Notification) { reportPos() }
  func reportPos() {
    let f = window.frame
    posLabel.stringValue = "pos: \(Int(f.minX)),\(Int(f.minY))"
  }
  func applicationDidFinishLaunching(_ n: Notification) {
    // child 模式窗口错开：两个窗口重叠会让系统级命中测试打到彼此身上。
    let ox: CGFloat = mode == "child" ? 560 : 0
    window = NSWindow(
      contentRect: NSRect(x: 220 + ox, y: 220, width: 520, height: 430),
      styleMask: [.titled], backing: .buffered, defer: false)
    window.title = "Seam Fixture"
    window.delegate = self
    let front = NSButton(title: "Front Door", target: self, action: #selector(frontPressed(_:)))
    front.frame = NSRect(x: 30, y: 370, width: 150, height: 30)
    btnLabel.frame = NSRect(x: 200, y: 375, width: 300, height: 20)
    seamLabel.frame = NSRect(x: 200, y: 350, width: 300, height: 20)
    posLabel.frame = NSRect(x: 30, y: 350, width: 160, height: 20)
    window.contentView?.addSubview(front)
    window.contentView?.addSubview(btnLabel)
    window.contentView?.addSubview(seamLabel)
    window.contentView?.addSubview(posLabel)
    // 接缝要占窗口的显著面积（产品代码只对 ≥25% 窗口面积的「堵住」如实上报，
    // 这个 fixture 的 440x300/520x430 ≈ 59%，两种模式都够）。
    seam = SeamView(frame: NSRect(x: 30, y: 30, width: 440, height: 300))
    seam.wantsLayer = true
    seam.layer?.backgroundColor = NSColor.systemTeal.cgColor
    behind = NSButton(title: "Behind The Seam", target: self, action: #selector(pressed(_:)))
    behind.frame = NSRect(x: 40, y: 110, width: 340, height: 60)
    if mode != "empty" {
      seam.addSubview(behind)
    } else {
      seamLabel.stringValue = "seamstate: emptied"
    }
    window.contentView?.addSubview(seam)
    window.orderFrontRegardless()
    reportPos()
  }
}
// child 模式是本体自己 spawn 出来的第二个进程，可执行名不同，不算同名实例。
exitIfAnotherInstanceIsRunning()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let d = D()
app.delegate = d
app.run()
