// 一个"窗口在屏幕上、无障碍服务却不应答"的应用 —— 用来**可控复现** 2026-09-01
// 那一片红的机制。
//
// 那天的症状是：fixture 明明在跑，13 个套件同时红，全是
//   `no_windows: aom-fixture … exposes none of them through AXFocusedWindow,
//    AXMainWindow or AXWindows`
// 几分钟后不改一行代码自己好了。这句话是**关于应用怎么造的**结构性断言，可当时
// 手里的证据只够说"应用两秒内没回话"。
//
// 机制在 helper 一侧：AXUIElementCopyAttributeValue 的返回码被 axAttr 一律折成
// nil，于是 kAXErrorCannotComplete（超时）和"这个属性不存在"变成同一件事；三个
// 窗口属性全折完，窗口列表为空，窗口服务器那边却还数得出窗口，于是抛出
// no_windows。
//
// 要复现就得有一个**应答不了**的应用。AX 请求由目标进程的主线程 run loop 服务，
// 所以把主线程堵住就够了：窗口还在屏幕上（窗口服务器由 WindowServer 独立维护，
// 不需要应用配合），AX 那边一个字都问不出来。这不是模拟，这就是真机上冷启动的
// Electron、卡住的主线程、以及负载高到 2 秒超时兜不住时发生的同一件事。
//
//   aom-wedged <正常存活秒数> <堵塞秒数>
//
// 默认 3 5：先正常活 3 秒（好让测试确认它本来是读得到的——没有这一步，"读不到"
// 可能只是因为应用还没起来，因果就不成立），再把主线程堵 5 秒。
//
// 附属应用，永不激活：和其他 fixture 一样，绝不碰用户的焦点。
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



let args = CommandLine.arguments.dropFirst()
let healthySeconds = Double(args.first ?? "") ?? 3
let wedgeSeconds = Double(args.dropFirst().first ?? "") ?? 5

final class Delegate: NSObject, NSApplicationDelegate {
  var window: NSWindow!

  func applicationDidFinishLaunching(_ n: Notification) {
    window = NSWindow(
      contentRect: NSRect(x: 300, y: 300, width: 420, height: 240),
      styleMask: [.titled, .closable], backing: .buffered, defer: false)
    window.title = "Wedged"
    let label = NSTextField(labelWithString: "state: healthy")
    label.frame = NSRect(x: 30, y: 180, width: 360, height: 20)
    let button = NSButton(title: "Wedged Button", target: nil, action: nil)
    button.frame = NSRect(x: 30, y: 120, width: 200, height: 32)
    window.contentView?.addSubview(label)
    window.contentView?.addSubview(button)
    window.orderFrontRegardless()  // 可见，但永远不是 key —— 不抢焦点

    // 堵塞必须发生在**主线程**上，而且是在 run loop 里：AX 的服务就在那儿。
    // 从别的线程 sleep 什么都证明不了。
    DispatchQueue.main.asyncAfter(deadline: .now() + healthySeconds) {
      label.stringValue = "state: wedged"
      Thread.sleep(forTimeInterval: wedgeSeconds)
      label.stringValue = "state: recovered"
    }
  }
}

exitIfAnotherInstanceIsRunning()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = Delegate()
app.delegate = delegate
app.run()
