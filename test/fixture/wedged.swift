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

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = Delegate()
app.delegate = delegate
app.run()
