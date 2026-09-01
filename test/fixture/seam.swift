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
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let d = D()
app.delegate = d
app.run()
