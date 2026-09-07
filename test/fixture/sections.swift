// 侧门子树 fixture：一扇窗上挂两样「向下走查看不见」的东西，各钉一条回归。
//
//   一、AXSections 里的 section 对象。它的值不是元素数组，是**字典数组**
//      （每条 {SectionDescription, SectionObject = <AXUIElement>, SectionUniqueID}），
//      而 helper 原来按 `as? [AXUIElement]` 取，整条属性因此等于不存在——
//      内嵌 CEF 的窗口在读树里就此变成一块黑箱（2026-09-06 实测企业微信 pid 612）。
//   二、只有一条**向上**边的元素：窗口的 accessibilityChildren 里没有它，
//      而它的 AXParent 一路上溯就是这扇窗。焦点是唯一还剩的入口。
//
// 真机上这两样都出自内嵌 CEF，本机造不出 CEF，就用 AppKit 造出**同样的形状**：
// 一个自报 AXSections 的窗口，和一个从孩子列表里摘掉、但仍可获得焦点的输入框。
import AppKit

final class SectionsWindow: NSWindow {
  var sectionRoots: [NSView] = []
  /// key 是这扇窗必须有的：应用级 AXFocusedUIElement 由 key window 的第一响应者算出来，
  /// canBecomeKey 关掉之后它直接答不出（实测：parentEdgeFound 空数组，三条断言全红）。
  /// 但**绝不激活应用**——见文件末尾 orderFrontRegardless 那段。键盘事件走的是「当前
  /// 活跃应用的 key window」，应用不活跃就收不到，用户打的字不会落进来。
  override var canBecomeMain: Bool { false }

  // 旧式（10.10 之前）的属性接口。AppKit 至今仍会把这两个覆写并进 AXUIElement 的
  // 属性表里——现代的 NSAccessibility 协议没有 sections 的对应物，而这正是需要造的形状。
  override func accessibilityAttributeNames() -> [NSAccessibility.Attribute] {
    var n = super.accessibilityAttributeNames()
    let sections = NSAccessibility.Attribute(rawValue: "AXSections")
    if !n.contains(sections) { n.append(sections) }
    return n
  }

  override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
    if attribute.rawValue == "AXSections" {
      return sectionRoots.enumerated().map { (i, v) -> [String: Any] in
        [
          "SectionDescription": i == 0 ? "Content" : "Container",
          "SectionObject": v,
          "SectionUniqueID": i == 0 ? "AXContent" : "AXContainer",
        ]
      }
    }
    return super.accessibilityAttributeValue(attribute)
  }
}

/// 只在 accessibilityChildren 里报出白名单里的那几个，其余的孩子照常存在、照常可点、
/// 照常能拿焦点——**只是走查看不见**。真机上的等价物是内嵌 CEF 窗口：原生输入框挂在
/// 窗口上，九个子列表里一个都不提它。
final class HidingView: NSView {
  var shown: [NSView] = []
  override func accessibilityChildren() -> [Any]? { shown }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)  // 不进 Dock、不抢前台

let win = SectionsWindow(
  contentRect: NSRect(x: 200, y: 200, width: 520, height: 360),
  styleMask: [.titled, .closable], backing: .buffered, defer: false)
// 从不成为 key window：见下面 orderFrontRegardless 那段的实测。
win.title = "aom-sections"

let root = HidingView(frame: NSRect(x: 0, y: 0, width: 520, height: 360))
win.contentView = root

// 走查看得见的那一个
let plain = NSButton(frame: NSRect(x: 20, y: 300, width: 200, height: 28))
plain.title = "Walkable Button"
plain.setAccessibilityLabel("Walkable Button")
root.addSubview(plain)

// 只有 AXSections 提到它的那一棵
let sectionBox = NSView(frame: NSRect(x: 20, y: 180, width: 480, height: 100))
sectionBox.setAccessibilityRole(.group)
sectionBox.setAccessibilityLabel("SectionRoot")
sectionBox.setAccessibilityElement(true)
let sectionBtn = NSButton(frame: NSRect(x: 10, y: 10, width: 200, height: 28))
sectionBtn.title = "Section Only Button"
sectionBtn.setAccessibilityLabel("Section Only Button")
sectionBox.addSubview(sectionBtn)
root.addSubview(sectionBox)

// 只有「焦点 → AXParent 上溯」够得着的那一个
let hidden = NSTextField(frame: NSRect(x: 20, y: 60, width: 300, height: 24))
hidden.stringValue = "parent-edge-only"
hidden.setAccessibilityLabel("ParentEdgeOnlyField")
root.addSubview(hidden)

// 孩子列表里只留第一个：另外两棵只能从 sections / 焦点那两条边够到
root.shown = [plain]
win.sectionRoots = [sectionBox]

// **绝不能把键盘从正在打字的人手里抢走**。实测过一次 makeKeyAndOrderFront 的版本：
// 跑套件期间外面敲的字落进了这个输入框（断言读回的 AXValue 变成了一个汉字）。
// accessory 策略挡的是 Dock 和 Cmd-Tab，挡不住激活。
// orderFrontRegardless + makeKey：窗口成为**本应用的** key window（AXFocusedUIElement
// 要它），而应用自己从不活跃——键盘事件只发给当前活跃应用的 key window。
win.orderFrontRegardless()  // 排到前面但不激活应用；makeKeyAndOrderFront 会把应用抢到前台
win.makeKey()
win.makeFirstResponder(hidden)  // 焦点落在只有向上边的那个控件上
app.run()
