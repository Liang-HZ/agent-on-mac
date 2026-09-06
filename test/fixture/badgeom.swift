// 一个 AX 几何会答非有限值的应用 —— Weather 打崩 helper 的那个形状，做成可复现的。
//
// 2026-09-03 实测（Catalyst 的 Weather）：深度 9 上十个 AXGroup 对 AXPosition 答
// `(+inf, -inf)`、对 AXSize 答 0x0。`Int(Double)` 对非有限值触发 Swift 运行时陷阱——
// SIGTRAP，-O 构建里连一行 Fatal error 都没有——于是**一个节点**杀掉了 read_window，
// 连带整个 helper（托管、拦截一起没）。修法是 `axCoordUsable`：三个几何读口
//（`axPoint` / `axSize` / `AXBatch`）一律拒掉非有限或 |v| ≥ 10^7 的分量，下游看到的是
//「没有 frame」。
//
// 那条修法**没有回归用例**：本机这台机器上的 Weather 现在只有 15 个节点、0 个缺 frame
// 的节点（2026-09-05 复测，读用时 23–31ms），窗口停在初始状态，那十个 AXGroup 根本
// 不出现——「不崩」验到了，「关口真的拦下了 (+inf,-inf)」没有被走到。这个 fixture 就是
// 把那一半变成可以跑的：三种坏几何，各一个节点，永远在。
//
//   inf   AXPosition (+inf, -inf) / AXSize 0x0   —— Weather 的原形
//   nan   四个分量全是 NaN                        —— 非有限的另一半，同样 trap
//   huge  1e9 —— 有限，但比任何显示空间大两个数量级；`axCoordUsable` 的量级上限就是
//         为它设的（有限值也能把下游的整数运算和网格算成天文数字）
//
// 另外三个正常节点（AXButton，真 frame）在同一扇窗口里，好让断言能分辨
//「读到了这棵树、只是坏节点没有 frame」和「整棵树都没读出来」。
//
// 附属应用，永不激活：和别的 fixture 一样，绝不碰用户的焦点。
import AppKit

// ── 不让两个同名实例同时在（与 blindwindows.swift 同一段，见那里的原委）──────
func exitIfAnotherInstanceIsRunning(waitSeconds: Double = 4) {
  guard let mine = Bundle.main.executableURL?.resolvingSymlinksInPath().path else { return }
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
  let msg = "FIXTURE_ALREADY_RUNNING \((mine as NSString).lastPathComponent) pid(s) "
    + "\(seen.map(String.init).joined(separator: ","))\n"
  FileHandle.standardError.write(msg.data(using: .utf8)!)
  exit(3)
}
exitIfAnotherInstanceIsRunning()

/// 一个坐标坏掉的无障碍元素。
///
/// `NSAccessibilityElement` 的 frame 走 `accessibilityFrame()`；覆写它就等于让
/// AXPosition / AXSize 答我们要的那两个值。**AppKit 不做清洗**（本机实测，见套件
/// `test/axgeom.mjs` 的第一条断言：不覆写就读得到真 frame，覆写之后 helper 报的是
/// 「没有 frame」而不是一个数）。
final class BadElement: NSAccessibilityElement {
  enum Kind: String { case inf, nan, huge }
  var kind: Kind = .inf
  override func accessibilityFrame() -> NSRect {
    switch kind {
    case .inf: return NSRect(x: .infinity, y: -.infinity, width: 0, height: 0)
    case .nan: return NSRect(x: CGFloat.nan, y: CGFloat.nan, width: CGFloat.nan, height: CGFloat.nan)
    case .huge: return NSRect(x: 1e9, y: 1e9, width: 1e9, height: 1e9)
    }
  }
  override func isAccessibilityElement() -> Bool { true }
}

/// 内容视图：三个坏节点由它当无障碍父节点挂出去，三个正常按钮是真视图。
final class BadGeomView: NSView {
  var bad: [BadElement] = []
  override func accessibilityChildren() -> [Any]? {
    (super.accessibilityChildren() ?? []) + bad
  }
  override func isAccessibilityElement() -> Bool { false }
  override func accessibilityRole() -> NSAccessibility.Role? { .group }
}

final class Delegate: NSObject, NSApplicationDelegate {
  var window: NSWindow!
  func applicationDidFinishLaunching(_ n: Notification) {
    let view = BadGeomView(frame: NSRect(x: 0, y: 0, width: 420, height: 220))
    for (i, kind) in [BadElement.Kind.inf, .nan, .huge].enumerated() {
      let e = BadElement()
      e.kind = kind
      e.setAccessibilityRole(.button)
      e.setAccessibilityLabel("BAD \(kind.rawValue.uppercased())")
      e.setAccessibilityTitle("BAD \(kind.rawValue.uppercased())")
      e.setAccessibilityParent(view)
      e.setAccessibilityIdentifier("bad-\(kind.rawValue)-\(i)")
      view.bad.append(e)
    }
    let stack = NSStackView()
    stack.orientation = .vertical
    stack.translatesAutoresizingMaskIntoConstraints = false
    for name in ["GOOD One", "GOOD Two", "GOOD Three"] {
      let b = NSButton(title: name, target: nil, action: nil)
      b.setAccessibilityLabel(name)
      stack.addArrangedSubview(b)
    }
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
      stack.topAnchor.constraint(equalTo: view.topAnchor, constant: 20),
    ])

    window = NSWindow(
      contentRect: NSRect(x: 40, y: 120, width: 420, height: 220),
      styleMask: [.titled, .closable], backing: .buffered, defer: false)
    window.title = "aom-badgeom"
    window.contentView = view
    // 不抢前台：orderFront 而不是 makeKeyAndOrderFront，应用也不 activate。
    window.orderFront(nil)
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = Delegate()
app.delegate = delegate
app.run()
