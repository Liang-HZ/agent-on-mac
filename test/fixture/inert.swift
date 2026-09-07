// 「答应了、什么也没做」的 fixture。
//
// 三样东西挂在一扇窗上，对应三条一直没人钉住的边：
//
//   一、**一个答应 AXPress 却什么也不做的控件**。真机上的原型是 Qt/QML 的自绘控件：
//      实测 2026-09-07，剪映 11.3.0（pid 49283）的 `automationrecycleBinBtn` 对
//      `AXPress` 答 success、界面纹丝不动，而且对一个**根本不存在**的动作名
//      `AXNoSuchActionAtAll` 同样答 success——那座桥对任意动作名都点头。同一时刻
//      AppKit 的按钮对同一个假动作答 AXError -25205。本机造不出 Qt，就用 AppKit
//      造出同样的形状：实现 `accessibilityPerformPress()` 并且返回 true，但不做事。
//
//   二、**一堆不可操作的结构节点**。没有动作、不能选中、不能编辑，于是
//      `desktop_query` 的镜头把它们滤掉——它们不是不存在，而结果里原本一个字都不提。
//
//   三、**一堆散文本**。`max`（节点预算）和 `max_texts`（文本预算）原来是一个：
//      节点预算一满整条走查立刻返回，散文本随之一条不剩。这里放足够多的标签，
//      好让「小 max + 大 max_texts」和「大 max」这一对能比出来。
import AppKit

/// 答应 AXPress、返回 true、什么也不做。见文件头第一条。
final class DeadPressView: NSView {
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .button }
  override func accessibilityLabel() -> String? { "Dead Press Button" }
  /// 返回 true = 无障碍层面的「成功」。而这个函数体是空的，这正是要复现的那件事。
  override func accessibilityPerformPress() -> Bool { true }
  override func draw(_ dirty: NSRect) {
    NSColor.systemGray.setFill()
    dirty.fill()
  }
}

/// 真的做事的那一个：按一下就改自己的标题，于是回读的签名一定变。
final class LivePressView: NSView {
  var presses = 0
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .button }
  override func accessibilityLabel() -> String? { "Live Button pressed \(presses)" }
  override func accessibilityPerformPress() -> Bool {
    presses += 1
    return true
  }
  override func draw(_ dirty: NSRect) {
    NSColor.systemBlue.setFill()
    dirty.fill()
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)  // 不进 Dock、不抢前台

let win = NSWindow(
  contentRect: NSRect(x: 240, y: 240, width: 560, height: 420),
  styleMask: [.titled, .closable], backing: .buffered, defer: false)
win.title = "aom-inert"

let root = NSView(frame: NSRect(x: 0, y: 0, width: 560, height: 420))
win.contentView = root

let dead = DeadPressView(frame: NSRect(x: 20, y: 360, width: 220, height: 32))
root.addSubview(dead)

let live = LivePressView(frame: NSRect(x: 260, y: 360, width: 220, height: 32))
root.addSubview(live)

// 二、不可操作的结构节点。角色报出来、大小是真的，就是没有任何动作。
for i in 0..<6 {
  let g = NSView(frame: NSRect(x: 20, y: 300 - CGFloat(i * 34), width: 500, height: 30))
  g.setAccessibilityElement(true)
  g.setAccessibilityRole(.group)
  g.setAccessibilityLabel("Inert Group \(i)")
  root.addSubview(g)
}

// 三、散文本。数量要大于默认 max 的那几档，好让"小 max 吞掉文字"能被量出来。
for i in 0..<14 {
  let l = NSTextField(labelWithString: "inert-text-\(i)")
  l.frame = NSRect(x: 20 + CGFloat(i % 4) * 130, y: 60 + CGFloat(i / 4) * 22, width: 120, height: 18)
  root.addSubview(l)
}

// 和别的 fixture 同一条规矩：排到前面但**绝不激活应用**，键盘不从用户手里抢。
win.orderFrontRegardless()
app.run()
