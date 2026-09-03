// agent-on-mac helper (axd) — AX tree reading + targeted event injection for macOS.
//
// Protocol: JSON lines over stdio. Request {id, cmd, params}, response {id, ok, data|error}.
// The MCP server (mcp/server.mjs) keeps one long-lived instance of this process.
//
// Design constraints (from the cua-driver field test, docs/DESIGN.md):
//   - reads default to the frontmost app's focused window; the menu bar is opt-in
//   - AXWebArea subtrees are skipped with a handoff note pointing at agent-in-chrome
//   - input goes to a specific pid (AXPress / CGEventPostToPid), never the global queue
//   - Accessibility is the only required permission; screenshots degrade cleanly

import AppKit
import ApplicationServices
import Foundation
import MachO
import QuartzCore

// 舞台宿主：同一个二进制以 --stage-host 起一个子进程，只负责持有一块虚拟显示器
// （helper/stage.swift）。放在所有顶层语句之前——main.swift 的全局量是按顺序立即初始化的
// （状态目录、面板、守卫线程……），宿主一个都不该碰。
if CommandLine.arguments.count >= 2, CommandLine.arguments[1] == "--stage-host" {
  stageHostMain(CommandLine.arguments)
}

let VERSION = "0.1.0"

/// 这个二进制是什么时候编出来的。scripts/build.sh 把 UTC 时间戳链进 __TEXT,__aom_stamp
/// 段（-sectcreate），这里从自己的 Mach-O 头里读回来。没有这个段（不是经 build.sh 编的）
/// 就退回可执行文件的 mtime，并标明是哪一种——两者都不该被当成源码的版本号，它们回答的
/// 只是「agent 连着的这份运行时多旧」。
func helperBuildStamp() -> (stamp: String, source: String) {
  if let hdr = _dyld_get_image_header(0) {
    var size: UInt = 0
    let s = hdr.withMemoryRebound(to: mach_header_64.self, capacity: 1) { h -> String? in
      guard let p = getsectiondata(h, "__TEXT", "__aom_stamp", &size), size > 0 else { return nil }
      return String(bytes: UnsafeBufferPointer(start: p, count: Int(size)), encoding: .utf8)
    }
    if let s, !s.isEmpty { return (s.trimmingCharacters(in: .whitespacesAndNewlines), "link_section") }
  }
  let path = _dyld_get_image_name(0).map { String(cString: $0) } ?? CommandLine.arguments[0]
  if let m = (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date {
    return (ISO8601DateFormatter().string(from: m), "file_mtime")
  }
  return ("unknown", "none")
}

let BROWSER_BUNDLES: Set<String> = [
  "com.google.Chrome", "com.google.Chrome.canary", "com.google.Chrome.beta",
  "org.chromium.Chromium", "com.apple.Safari", "org.mozilla.firefox",
  "com.microsoft.edgemac", "com.brave.Browser", "company.thebrowser.Browser",
  "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "com.duckduckgo.macos.browser",
]

// Text-input tier — apps that host a shell. Injecting keystrokes into a TERMINAL
// is arbitrary command execution that never passes the approval the agent's own
// shell/exec tool applies; that is the one input-injection risk the desktop
// channel adds. IDEs host a shell too (the integrated terminal), but they are NOT
// default-denied: people legitimately want the agent to type into their editor,
// and whether an app on THIS machine may be typed into is the user's call, not a
// hardcoded policy. So terminals are the ONLY built-in default deny; IDEs are just
// a named group (@ides) the user can opt into blocking, and browsers are never
// blocked. All of it is overridable both ways by the user's config file — see
// textInputRefused / the config.json read below. Membership is matched
// case-insensitively against bundle id AND localized name (some apps expose only
// one), so these sets are lowercased.
let TERMINAL_BUNDLES: Set<String> = [
  "com.apple.terminal", "com.googlecode.iterm2", "dev.warp.warp-stable",
  "com.mitchellh.ghostty", "io.alacritty", "net.kovidgoyal.kitty",
  "com.github.wez.wezterm", "org.tabby",
]
let TERMINAL_NAMES: Set<String> = [
  "terminal", "iterm2", "warp", "ghostty", "alacritty", "kitty", "wezterm", "tabby",
]
let IDE_BUNDLES: Set<String> = [
  "com.microsoft.vscode", "com.exafunction.windsurf", "dev.zed.zed",
]
let IDE_NAMES: Set<String> = [
  "visual studio code", "code", "webstorm", "intellij idea", "pycharm",
  "pycharm ce", "intellij idea ce", "zed",
]
// JetBrains ships every IDE under com.jetbrains.<product> (Toolbox installs append
// a suffix), so the family is matched by bundle-id prefix rather than enumerated.
let JETBRAINS_BUNDLE_PREFIX = "com.jetbrains."


let CONTAINER_SKIP_ROLES: Set<String> = ["AXMenuBar"]  // skipped unless include_menubar

// MARK: - AX helpers

func axAttr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
  axAttrChecked(el, name).value
}

/// The same read, with the reason it failed still attached.
///
/// `axAttr` collapses every AXError into `nil`, which reads as "this element does
/// not have that attribute". For most callers that is the right simplification.
/// For the three WINDOW attributes it is a lie with consequences: when the target
/// app's accessibility server does not answer inside the messaging timeout, the
/// API returns `.cannotComplete`, `nil` comes back, `allAXWindows` returns an
/// empty array, and the window-server cross-check then reports
/// `no_windows: … exposes none of them through AXFocusedWindow, AXMainWindow or
/// AXWindows` — a claim about how the app is BUILT, made on evidence that only
/// says the app did not answer in two seconds.
///
/// That is what turned a busy machine into thirteen red suites on 2026-09-01 and
/// sent the investigation at the code, which was innocent and identical before
/// and after. So: the errors that mean "ask again later" are kept, and the caller
/// that can tell the difference is given the chance to.
func axAttrChecked(_ el: AXUIElement, _ name: String) -> (value: CFTypeRef?, err: AXError) {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, name as CFString, &value)
  return (err == .success ? value : nil, err)
}

/// AXErrors that describe the CHANNEL, not the element: the app did not answer in
/// time, is mid-launch or mid-teardown, or accessibility is off for this process.
/// None of them is evidence about what the app publishes. `.noValue` and
/// `.attributeUnsupported` are deliberately absent — those are real answers.
func axErrIsTransport(_ e: AXError) -> Bool {
  switch e {
  case .cannotComplete, .apiDisabled, .notImplemented, .invalidUIElement, .failure:
    return true
  default:
    return false
  }
}

func axErrName(_ e: AXError) -> String {
  switch e {
  case .cannotComplete: return "kAXErrorCannotComplete (the app did not answer in time)"
  case .apiDisabled: return "kAXErrorAPIDisabled (accessibility is off for this process)"
  case .notImplemented: return "kAXErrorNotImplemented (the app has no accessibility server)"
  case .invalidUIElement: return "kAXErrorInvalidUIElement (the element died mid-read)"
  case .failure: return "kAXErrorFailure"
  default: return "AXError \(e.rawValue)"
  }
}

func axString(_ el: AXUIElement, _ name: String) -> String? {
  axAttr(el, name).flatMap(axStringValue)
}

/// 一个已经读回来的属性值按字符串解释。单读（axString）和批读（AXBatch）共用这一处，
/// 两条路对 SwiftUI 的 NSAttributedString、数字型 AXValue 的判法才不会走形。
func axStringValue(_ v: CFTypeRef) -> String? {
  if let s = v as? String { return s }
  if let a = v as? NSAttributedString { return a.string }  // SwiftUI apps use these
  if let n = v as? NSNumber { return n.stringValue }
  return nil
}

/// 一次 IPC 读回一个元素的一批属性。
///
/// 读树的成本是**往返次数**，不是属性个数：本机实测（2026-09-03，300 个元素、12 个属性）
/// 逐个读 Finder 1.86ms/元素、WeCom 4.0ms/元素，改成一次 CopyMultiple 后分别是
/// 0.34ms、0.61ms；WebStorm（Java 桥）从 1.9ms 降到 0.85–1.1ms。语义与逐个读完全相同：
/// 应用不支持或答不出的属性在批读里回来的是 kCFNull / AXError 型 AXValue，这里一律折成
/// nil——正是 axAttr 对同一情况的答案。整批调用本身失败（传输层错误）时退回逐个读，
/// 只是慢，不会少读。
struct AXBatch {
  private var vals: [String: CFTypeRef] = [:]
  private var fetched = Set<String>()

  init(_ el: AXUIElement, _ names: [String]) { fetch(el, names) }

  /// 再批一组属性并进来（已经取过的不再取）。query 的走查分两档用它：先取判定「是不是
  /// 节点」要用的那几个，只有真要描述的节点才取其余——Java 桥（WebStorm）的批读成本随属性
  /// 个数涨（12 个 0.8ms、3 个 0.18ms/元素），而它一次走查里 5000 个元素只有 193 个成节点，
  /// 全量批读反而比逐个读慢一倍（实测 3.1s → 6.7s）；分档后见 docs/SELF-REVIEW.md。
  mutating func fetch(_ el: AXUIElement, _ names: [String]) {
    let names = names.filter { !fetched.contains($0) }
    guard !names.isEmpty else { return }
    fetched.formUnion(names)
    var arr: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(
      el, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &arr)
    if err == .success, let a = arr as? [CFTypeRef], a.count == names.count {
      for (n, v) in zip(names, a) {
        if CFGetTypeID(v) == CFNullGetTypeID() { continue }
        if CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetType(v as! AXValue) == .axError { continue }
        vals[n] = v
      }
    } else {
      for n in names { if let v = axAttr(el, n) { vals[n] = v } }
    }
  }

  func raw(_ n: String) -> CFTypeRef? { vals[n] }
  func string(_ n: String) -> String? { vals[n].flatMap(axStringValue) }
  func bool(_ n: String) -> Bool? { (vals[n] as? NSNumber)?.boolValue }
  func elements(_ n: String) -> [AXUIElement] { (vals[n] as? [AXUIElement]) ?? [] }
  func point(_ n: String) -> CGPoint? {
    guard let v = vals[n], CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var pt = CGPoint.zero
    return AXValueGetValue((v as! AXValue), .cgPoint, &pt) ? pt : nil
  }
  func size(_ n: String) -> CGSize? {
    guard let v = vals[n], CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var sz = CGSize.zero
    return AXValueGetValue((v as! AXValue), .cgSize, &sz) ? sz : nil
  }
  /// AXPosition + AXSize，与 elementFrame 同一个定义。
  var frame: CGRect? {
    guard let p = point(kAXPositionAttribute as String), let s = size(kAXSizeAttribute as String)
    else { return nil }
    return CGRect(origin: p, size: s)
  }
}

/// 一个节点在一次读树里会用到的全部属性——role / 子树 / 标签 / 状态 / 几何。
/// query 与 read_window 的每个节点各取一次，代替原来的十几次单读。
/// 第一档：决定「走不走进去、是不是节点」要用的——role、子树、文本节点的正文、能力判定用的值。
let NODE_BATCH_TIER1: [String] = [
  kAXRoleAttribute as String, kAXChildrenAttribute as String,
  kAXValueAttribute as String, kAXTitleAttribute as String,
]
/// 第二档：只有要描述（或命名容器、探接缝）的节点才取——标签其余部分、状态、几何。
let NODE_BATCH_TIER2: [String] = [
  kAXSubroleAttribute as String, kAXDescriptionAttribute as String, "AXPlaceholderValue",
  kAXEnabledAttribute as String, kAXFocusedAttribute as String, kAXSelectedAttribute as String,
  kAXPositionAttribute as String, kAXSizeAttribute as String,
]
// 放在两档之后：main.swift 的顶层全局按出现顺序初始化，写在前面就是读一个还没初始化的数组
//（实测直接段错误，helper 一条都答不了）。
let NODE_BATCH_ATTRS: [String] = NODE_BATCH_TIER1 + NODE_BATCH_TIER2

func axBool(_ el: AXUIElement, _ name: String) -> Bool? {
  guard let v = axAttr(el, name) else { return nil }
  return (v as? NSNumber)?.boolValue
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
  guard let v = axAttr(el, kAXChildrenAttribute as String) else { return [] }
  return (v as? [AXUIElement]) ?? []
}

/// A coordinate this helper can do arithmetic on and hand out as an `Int`.
///
/// Apps do return the other kind. Measured 2026-09-03 on Weather (Catalyst): ten
/// AXGroup nodes at depth 9 answer AXPosition with (+inf, -inf) and AXSize with
/// 0x0. `Int(Double)` traps on a non-finite value — SIGTRAP, and in an -O build
/// not even a Fatal error line — so one such node killed `read_window` and the
/// whole helper with it, custody and interception included. Rejected HERE, at
/// the only two readers of AX geometry, so every consumer (frames in query /
/// read_window / windows, the hit-test grid, click targets) sees "no frame" and
/// degrades to the field being absent. The magnitude bound is for the same trap
/// from the finite side: no display space is 10^7 points across, and a value past
/// that is not a position either.
func axCoordUsable(_ v: CGFloat) -> Bool { v.isFinite && abs(v) < 1e7 }

func axPoint(_ el: AXUIElement, _ name: String) -> CGPoint? {
  guard let v = axAttr(el, name) else { return nil }
  var pt = CGPoint.zero
  guard CFGetTypeID(v) == AXValueGetTypeID(),
    AXValueGetValue((v as! AXValue), .cgPoint, &pt),
    axCoordUsable(pt.x), axCoordUsable(pt.y)
  else { return nil }
  return pt
}

func axSize(_ el: AXUIElement, _ name: String) -> CGSize? {
  guard let v = axAttr(el, name) else { return nil }
  var sz = CGSize.zero
  guard CFGetTypeID(v) == AXValueGetTypeID(),
    AXValueGetValue((v as! AXValue), .cgSize, &sz),
    axCoordUsable(sz.width), axCoordUsable(sz.height)
  else { return nil }
  return sz
}

/// The window an element belongs to, as a CGWindowID.
///
/// Picking the window by GEOMETRY — "the on-screen window of this pid whose bounds
/// contain the point" — is a guess, and it guesses wrong exactly where it matters:
/// a sheet sitting over its parent, a popover, two overlapping documents of the
/// same app. The event then carries the wrong window number and the app routes it
/// to the window underneath. The accessibility API knows the answer exactly;
/// `_AXUIElementGetWindow` is how every window manager asks it. Resolved by name at
/// runtime, so a macOS that no longer exports it degrades to the geometric guess
/// rather than failing to build.
typealias AXGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
let axGetWindow: AXGetWindowFn? = {
  guard let sym = dlsym(dlopen(nil, RTLD_LAZY), "_AXUIElementGetWindow") else { return nil }
  return unsafeBitCast(sym, to: AXGetWindowFn.self)
}()

func axWindowID(_ el: AXUIElement) -> CGWindowID? {
  guard let fn = axGetWindow else { return nil }
  var wid: CGWindowID = 0
  guard fn(el, &wid) == .success, wid != 0 else { return nil }
  return wid
}

func axActions(_ el: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(el, &names) == .success else { return [] }
  return (names as? [String]) ?? []
}

// MARK: - node sense
//
// What makes something worth handing to an agent is not its ROLE — it is whether
// the agent can do anything to it. A role allow-list answers the question for the
// controls Apple shipped in 1998 and gets every list row, card and custom view
// wrong: WeCom's conversation list is 99 AXRows carrying the entire app's
// navigation, none of which is in any allow-list, so it read as `rows: 99` and
// nothing could be selected — while cmdDo's AXSelected path sat there unreachable
// for want of a ref.
//
// So: ask the element. Three cheap questions, in increasing cost, stopping early.

/// Actions every control advertises and nobody navigates by — see BORING_ACTIONS
/// for the display-side twin. AXPress is NOT here: pressing is the whole point.
let TRIVIAL_ACTIONS: Set<String> = ["AXShowDefaultUI", "AXScrollToVisible"]

func axAttrNames(_ el: AXUIElement) -> Set<String> {
  var names: CFArray?
  guard AXUIElementCopyAttributeNames(el, &names) == .success else { return [] }
  return Set((names as? [String]) ?? [])
}

func axSettable(_ el: AXUIElement, _ name: String) -> Bool {
  var settable = DarwinBoolean(false)
  guard AXUIElementIsAttributeSettable(el, name as CFString, &settable) == .success else {
    return false
  }
  return settable.boolValue
}

/// Roles that are content, not controls. Probing them for settable attributes is
/// pure IPC cost — a window full of static text would triple the read.
let INERT_ROLES: Set<String> = [
  "AXStaticText", "AXImage", "AXSeparator", "AXUnknown", "AXProgressIndicator",
  "AXValueIndicator", "AXLayoutItem", "AXLayoutArea", "AXRulerMarker",
]

/// Actions a plain text control advertises. A control whose ENTIRE repertoire is
/// these is a text surface, not a command — which matters because AppKit exposes
/// a table cell and a real input field identically (same role, same actions, both
/// with a writable AXValue). Nothing about the ELEMENT tells them apart; only
/// where it sits does. See the demotion in queryWalk.
let TEXT_CONTROL_ACTIONS: Set<String> = ["AXShowMenu", "AXConfirm"]

struct NodeCapability {
  var actions: [String] = []
  var selectable = false
  var editable = false  // AXValue is writable and holds text — a text entry
  var textLike = false  // ...and it commands nothing else
  var isActionable: Bool { !actions.isEmpty || selectable || editable }
}

/// One AXUIElement, asked what can be done to it. Cost: 1 IPC call for actions,
/// 1 for the attribute-name list, and at most 2 settable probes — and the last
/// three are skipped entirely for elements that already advertise an action.
/// `batch`：调用方已经批读过这个元素时传进来，AXValue 就不再单独读一次；判法不变。
func capability(_ el: AXUIElement, role: String, batch: AXBatch? = nil) -> NodeCapability {
  var cap = NodeCapability()
  cap.actions = axActions(el).filter { !TRIVIAL_ACTIONS.contains($0) }
  let valueRead: () -> CFTypeRef? = {
    if let b = batch { return b.raw(kAXValueAttribute as String) }
    return axAttr(el, kAXValueAttribute as String)
  }
  if !cap.actions.isEmpty {
    if cap.actions.allSatisfy({ TEXT_CONTROL_ACTIONS.contains($0) }),
      axSettable(el, kAXValueAttribute as String),
      valueRead().flatMap(axStringValue) != nil
    {
      cap.editable = true
      cap.textLike = true
    }
    return cap
  }
  if INERT_ROLES.contains(role) { return cap }
  let names = axAttrNames(el)
  // Selection is how rows, cells and list items are driven — no action, no press,
  // just AXSelected. This single line is what makes list-shaped apps addressable.
  if names.contains(kAXSelectedAttribute as String), axSettable(el, kAXSelectedAttribute as String) {
    cap.selectable = true
  }
  // A writable AXValue holding a string is a text entry, whatever the role says.
  // (AXFocused deliberately does NOT qualify: nearly everything accepts focus,
  // so it would put the whole window back in the result.)
  if names.contains(kAXValueAttribute as String), axSettable(el, kAXValueAttribute as String) {
    let v = valueRead()
    if v == nil || v is String || v is NSAttributedString || CFGetTypeID(v!) == CFStringGetTypeID() {
      cap.editable = true
      cap.textLike = true
    }
  }
  return cap
}

// MARK: - background pointer: clicking without borrowing the screen
//
// The public way to synthesise a click is CGEventPost into the session stream:
// WindowServer routes it against the real window stack, which is why it needs the
// target visible, needs it frontmost, and shares one cursor with the person using
// the machine. CGEventPostToPid looks like the way out and is not — measured, its
// mouse events reach the process and arrive with windowNumber 0, so AppKit has no
// window to deliver them to and drops them (docs/DESIGN.md has the probe output).
//
// The missing piece is not permission — CGEventPostToPid IS SkyLight's
// SLEventPostToPid re-exported, and both paths clear the same TCC gate. It is
// POSITION IN THE PIPELINE: the public entry injects before routing, and routing
// is what fills in "which window". SLPSPostEventRecordTo injects after it, into
// the target's own connection queue — so the caller has to do the routing itself.
//
// Doing the routing means writing three fields into the event record. Their
// offsets are not documented anywhere; they were MEASURED here, by dumping the
// 256-byte record of a genuinely routed click and diffing it against an injected
// one (test/fixture has the probe this came from). That makes them a fact about
// one build of macOS, not a contract — so nothing trusts them: `available` is
// decided by actually delivering a click to a window this helper owns and seeing
// whether it arrives. If it does not, every caller falls back to the HID path and
// is told which path ran.

let RECORD_WINDOW_RELATIVE_X = 0x20  // CGFloat, from the window's left edge
let RECORD_WINDOW_RELATIVE_Y = 0x28  // CGFloat, from the window's TOP edge
let RECORD_WINDOW_ID = 0x3c  // UInt32

typealias RecordPtrFn = @convention(c) (CGEvent) -> UnsafeMutableRawPointer?
typealias WindowOwnerFn = @convention(c) (UInt32, UnsafeMutableRawPointer) -> CGError
typealias PostRecordFn = @convention(c) (UnsafeRawPointer, UnsafeRawPointer) -> CGError
typealias MainConnectionFn = @convention(c) () -> Int32

/// The four SkyLight entry points this path needs, resolved by name at runtime so
/// a system that no longer exports them degrades to "unavailable" instead of
/// failing to launch.
struct SkyLightPost {
  let recordPointer: RecordPtrFn
  let windowOwner: WindowOwnerFn
  let postRecord: PostRecordFn

  static let shared: SkyLightPost? = {
    guard let h = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
      let rp = dlsym(h, "SLEventRecordPointer"),
      let wo = dlsym(h, "SLPSGetWindowOwner"),
      let pr = dlsym(h, "SLPSPostEventRecordTo"),
      let mc = dlsym(h, "SLSMainConnectionID")
    else { return nil }
    // The owner lookup refuses (kCGErrorInvalidContext) until this process has a
    // WindowServer connection of its own. Establishing it is the whole reason this
    // call is here.
    _ = unsafeBitCast(mc, to: MainConnectionFn.self)()
    return SkyLightPost(
      recordPointer: unsafeBitCast(rp, to: RecordPtrFn.self),
      windowOwner: unsafeBitCast(wo, to: WindowOwnerFn.self),
      postRecord: unsafeBitCast(pr, to: PostRecordFn.self))
  }()
}

/// Deliver one mouse event to a specific window of a specific process, without
/// touching the cursor, the front app, or the window stack. Returns false if the
/// window has no reachable owner or the post is refused.
func postMouseToWindow(
  type: CGEventType, at point: CGPoint, window: CGWindowID, windowOrigin: CGPoint,
  clickCount: Int = 1, right: Bool = false
) -> Bool {
  guard let sky = SkyLightPost.shared else { return false }
  var psn: (UInt32, UInt32) = (0, 0)
  let ownerErr = withUnsafeMutableBytes(of: &psn) { sky.windowOwner(window, $0.baseAddress!) }
  guard ownerErr == .success, psn != (0, 0) else { return false }
  let button: CGMouseButton = right ? .right : .left
  guard
    let event = CGEvent(
      mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: type,
      mouseCursorPosition: point, mouseButton: button),
    let record = sky.recordPointer(event)
  else { return false }
  event.setIntegerValueField(.mouseEventClickState, value: Int64(max(1, clickCount)))
  writeRecordRouting(record, point: point, window: window, windowOrigin: windowOrigin)
  return withUnsafeBytes(of: &psn) { sky.postRecord($0.baseAddress!, record) } == .success
}

/// 路由字段只写这一处：点击、拖拽、滚轮共用同一份定义。两份拷贝迟早会走形，而走形的
/// 那一半会变成"看起来投出去了、其实没人收到"。
func writeRecordRouting(
  _ record: UnsafeMutableRawPointer, point: CGPoint, window: CGWindowID, windowOrigin: CGPoint
) {
  record.advanced(by: RECORD_WINDOW_RELATIVE_X).assumingMemoryBound(to: CGFloat.self)
    .pointee = point.x - windowOrigin.x
  record.advanced(by: RECORD_WINDOW_RELATIVE_Y).assumingMemoryBound(to: CGFloat.self)
    .pointee = point.y - windowOrigin.y
  record.advanced(by: RECORD_WINDOW_ID).assumingMemoryBound(to: UInt32.self).pointee = window
}



/// A full click (down + up) delivered to one window in the background.
func backgroundClick(
  at point: CGPoint, window: CGWindowID, windowOrigin: CGPoint, clicks: Int = 1, right: Bool = false
) -> Bool {
  for i in 1...max(1, min(clicks, 3)) {
    let down: CGEventType = right ? .rightMouseDown : .leftMouseDown
    let up: CGEventType = right ? .rightMouseUp : .leftMouseUp
    guard
      postMouseToWindow(
        type: down, at: point, window: window, windowOrigin: windowOrigin, clickCount: i,
        right: right)
    else { return false }
    usleep(30_000)
    guard
      postMouseToWindow(
        type: up, at: point, window: window, windowOrigin: windowOrigin, clickCount: i, right: right)
    else { return false }
    if i < clicks { usleep(40_000) }
  }
  return true
}

/// 一次完整的拖拽：按下、若干步移动、抬起。中间的移动步不是装饰——很多控件只在
/// 收到 dragged 事件时才更新，一步到位的拖拽在它们眼里等于"按下然后瞬移"。
func backgroundDrag(
  from: CGPoint, to: CGPoint, window: CGWindowID, windowOrigin: CGPoint, steps: Int = 8
) -> Bool {
  guard
    postMouseToWindow(
      type: .leftMouseDown, at: from, window: window, windowOrigin: windowOrigin)
  else { return false }
  for i in 1...max(1, steps) {
    let t = CGFloat(i) / CGFloat(max(1, steps))
    let p = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
    _ = postMouseToWindow(
      type: .leftMouseDragged, at: p, window: window, windowOrigin: windowOrigin)
    usleep(12_000)
  }
  return postMouseToWindow(
    type: .leftMouseUp, at: to, window: window, windowOrigin: windowOrigin)
}

/// 滚轮同理：事件记录里的路由字段和鼠标事件是同一批，只是事件类型不同。
func backgroundScroll(
  at point: CGPoint, window: CGWindowID, windowOrigin: CGPoint, dx: Int, dy: Int
) -> Bool {
  guard let sky = SkyLightPost.shared else { return false }
  var psn: (UInt32, UInt32) = (0, 0)
  let ownerErr = withUnsafeMutableBytes(of: &psn) { sky.windowOwner(window, $0.baseAddress!) }
  guard ownerErr == .success, psn != (0, 0) else { return false }
  guard
    let event = CGEvent(
      scrollWheelEvent2Source: CGEventSource(stateID: .hidSystemState), units: .line,
      wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0),
    let record = sky.recordPointer(event)
  else { return false }
  event.location = point
  writeRecordRouting(record, point: point, window: window, windowOrigin: windowOrigin)
  return withUnsafeBytes(of: &psn) { sky.postRecord($0.baseAddress!, record) } == .success
}

// MARK: - is this path real on THIS machine?
//
// The offsets above are measured, not promised. So the answer is not "the symbols
// resolved" — it is "a click we sent arrived". The helper opens a window nobody
// can see, clicks it through the record path, and waits for the click to come
// back through its own event handling. Anything less would be a guess wearing a
// status field's clothes.

final class PointerProbeView: NSView {
  var hit = false
  override func mouseDown(with event: NSEvent) { hit = true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

enum BackgroundPointer {
  private static var cached: (available: Bool, note: String)?

  static func status() -> (available: Bool, note: String) {
    if let c = cached { return c }
    let result = measure()
    cached = result
    return result
  }

  private static func measure() -> (Bool, String) {
    guard SkyLightPost.shared != nil else {
      return (false, "SkyLight no longer exports the event-record entry points on this system")
    }
    return onMain {
      // Off-screen on purpose: the point of this path is that delivery does not go
      // through the window stack, so the probe window must never be in front of
      // anything the user is looking at.
      let frame = NSRect(x: -20000, y: -20000, width: 120, height: 80)
      let win = NSWindow(
        contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
      win.level = .normal
      win.ignoresMouseEvents = false
      let view = PointerProbeView(frame: NSRect(origin: .zero, size: frame.size))
      win.contentView = view
      win.orderFront(nil)
      defer { win.orderOut(nil) }
      let wid = CGWindowID(win.windowNumber)
      guard wid != 0 else { return (false, "the probe window has no window number") }
      let origin = CGPoint(x: frame.minX, y: frame.minY)
      let target = CGPoint(x: origin.x + 60, y: origin.y + 40)
      guard
        postMouseToWindow(
          type: .leftMouseDown, at: target, window: wid, windowOrigin: origin)
      else { return (false, "the event-record post was refused") }
      _ = postMouseToWindow(type: .leftMouseUp, at: target, window: wid, windowOrigin: origin)
      // The event lands in AppKit's own event queue, and only NSApp's pump takes it
      // out — running the run loop is not enough, which is what made the first
      // version of this check report "unavailable" on a system where the path
      // works perfectly.
      let deadline = Date().addingTimeInterval(0.6)
      while !view.hit && Date() < deadline {
        if let e = NSApp.nextEvent(
          matching: .any, until: Date().addingTimeInterval(0.02), inMode: .default, dequeue: true)
        {
          NSApp.sendEvent(e)
        }
      }
      return view.hit
        ? (true, "measured: a click delivered through the event-record path arrived")
        : (false, "the post was accepted but the click never arrived — the record layout on this "
            + "system is not the one this build measured")
    }
  }
}

// MARK: - visible geometry
//
// A synthetic click needs a point that is actually ON SCREEN and actually inside
// the target window. The AX frame alone is neither: a scrolled table reports the
// frame of its full CONTENT (WeCom's conversation list: 250x6312), whose centre
// lands 2000pt below the display. Clicking there is not a near miss — it is a
// click on whatever else lives at that coordinate.

/// Screen frames in the AX coordinate space (origin top-left of the zero screen).
func screenRectsAX() -> [CGRect] {
  let zero = NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main
  let H = zero?.frame.height ?? 0
  return NSScreen.screens.map {
    CGRect(x: $0.frame.minX, y: H - $0.frame.maxY, width: $0.frame.width, height: $0.frame.height)
  }
}

func elementFrame(_ el: AXUIElement) -> CGRect? {
  guard let p = axPoint(el, kAXPositionAttribute as String),
    let s = axSize(el, kAXSizeAttribute as String)
  else { return nil }
  return CGRect(origin: p, size: s)
}

/// The window an element lives in, by walking up. Used to clip content frames to
/// what the window actually shows.
func ancestorWindow(_ el: AXUIElement) -> AXUIElement? {
  var cursor = el
  for _ in 0..<40 {
    if axString(cursor, kAXRoleAttribute as String) == (kAXWindowRole as String) { return cursor }
    guard let parent = axAttr(cursor, kAXParentAttribute as String) else { return nil }
    cursor = parent as! AXUIElement
  }
  return nil
}

/// Where to click an element when delivery does not go through the screen.
///
/// The visible-geometry rule exists because a synthetic click travels through the
/// window stack; the event-record path does not, so the only thing that still has
/// to be true is that the point is inside the element's own WINDOW — otherwise the
/// window-relative coordinates would name a spot the element is not at. A row
/// scrolled out of its list fails here, as it should: its pixels are not there.
func windowLocalTarget(_ el: AXUIElement) -> (point: CGPoint, window: CGWindowID, origin: CGPoint)?
{
  guard let frame = elementFrame(el), frame.width > 0, frame.height > 0,
    let win = ancestorWindow(el), let wf = elementFrame(win), let wid = axWindowID(win)
  else { return nil }
  let hit = frame.intersection(wf)
  guard !hit.isEmpty else { return nil }
  return (CGPoint(x: hit.midX, y: hit.midY), wid, wf.origin)
}

/// THE entry point for "where would a pointer land on this element". Every
/// coordinate op goes through it, so the guarantee is the same on all of them:
/// either a point a human could actually hit, or an error — never a plausible
/// coordinate that lands somewhere else. (agent-in-chrome learned this as
/// resolveRef: a text node has quads, so it passes every geometry check and still
/// clicks nothing.)
func pointerPoint(_ el: AXUIElement, ref: String) throws -> CGPoint {
  guard let vis = visibleRect(el) else {
    if elementFrame(el) != nil {
      throw HelperError(
        "offscreen: no part of \(ref) is visible (scrolled out of view, clipped by its window, "
          + "or on another display), so there is no point a click could land on. Bring it into "
          + "view first — desktop_do {action:\"ScrollToVisible\"} — then retry.")
    }
    throw HelperError("\(ref) has no frame, so no coordinate operation can address it")
  }
  return CGPoint(x: vis.midX, y: vis.midY)
}

/// The part of an element a human could actually point at: its own frame, clipped
/// to its window and to a display. Empty intersection => the element is scrolled
/// out of view or off-screen, and NO coordinate operation on it is meaningful.
func visibleRect(_ el: AXUIElement) -> CGRect? {
  guard let f = elementFrame(el) else { return nil }
  return visibleRect(el, frame: f, windowFrame: nil)
}

/// 同一条规则，但 frame 已经批读到手、窗口 frame 也可能已知（走树时从 AXWindow 节点带
/// 下来）：省掉每个节点各自的两次几何读和一趟 AXParent 上溯——那趟上溯是 O(深度) 次
/// IPC，fields:"frames" 下每个节点都要付一次。
func visibleRect(_ el: AXUIElement, frame: CGRect, windowFrame: CGRect?) -> CGRect? {
  guard frame.width > 0, frame.height > 0 else { return nil }
  var r = frame
  if let wf = windowFrame ?? ancestorWindow(el).flatMap(elementFrame) {
    r = r.intersection(wf)
    if r.isEmpty { return nil }
  }
  var best: CGRect? = nil
  for screen in screenRectsAX() {
    let hit = r.intersection(screen)
    if hit.isEmpty { continue }
    if best == nil || hit.width * hit.height > best!.width * best!.height { best = hit }
  }
  return best
}

// MARK: - ref registry
//
// Refs bind DURABLY (agent-in-chrome's contract): the same element keeps the same
// ref across queries, and a ref stays usable until the element itself dies. The
// old registry cleared on every read, which made two things impossible that the
// design depends on — scoping a query to a container you found in the previous
// query, and acting on something you read two steps ago in a batch. It also made
// `stale_ref` the normal outcome of ordinary work rather than a real signal.
//
// Two distinct failures, never conflated:
//   stale_ref  the ref was never issued by this helper (typo, older process)
//   dead_ref   the element it named is gone (window closed, row scrolled away)

/// AXUIElement wrapped for dictionary use — CFEqual/CFHash are the identity the
/// accessibility API itself uses.
/// File-internal rather than `private` because read_window's walk also needs an
/// identity for AXUIElement — deduplicating the union of child lists, and telling
/// "the hit test found something new" from "it found a node I already have".
struct ElementKey: Hashable {
  let el: AXUIElement
  static func == (a: ElementKey, b: ElementKey) -> Bool { CFEqual(a.el, b.el) }
  func hash(into h: inout Hasher) { h.combine(CFHash(el)) }
}

final class RefRegistry {
  private var map: [String: AXUIElement] = [:]
  private var pidOf: [String: pid_t] = [:]
  private var byElement: [ElementKey: String] = [:]
  /// Which app each pid was when we handed out refs for it. A pid is a slot, not
  /// an identity: quit an app and the next launch can land on the same number,
  /// and then every ref from before points into a DIFFERENT program — which would
  /// still resolve, still look alive, and still be acted on. Recording the bundle
  /// id at hand-out time is what turns that into an error instead of an action.
  private var appIdentity: [pid_t: String] = [:]
  private var order: [String] = []  // insertion order, for eviction
  private var counter = 0
  /// Bounded so a long session on a busy app cannot grow without limit. 8000 refs
  /// is roughly 20 full reads of a large app; eviction is oldest-first.
  private let capacity = 8000

  /// Kept as an explicit "forget everything about this app" (used when an app
  /// quits), NOT called per read any more.
  func forget(pid: pid_t) {
    appIdentity.removeValue(forKey: pid)
    let doomed = pidOf.filter { $0.value == pid }.map(\.key)
    for ref in doomed {
      if let el = map[ref] { byElement.removeValue(forKey: ElementKey(el: el)) }
      map.removeValue(forKey: ref)
      pidOf.removeValue(forKey: ref)
    }
    order.removeAll { doomed.contains($0) }
  }

  func reset() {}  // refs are durable now; call sites kept for clarity

  func register(_ el: AXUIElement, pid: pid_t) -> String {
    let key = ElementKey(el: el)
    if let existing = byElement[key] { return existing }
    counter += 1
    let ref = "ref_\(counter)"
    map[ref] = el
    pidOf[ref] = pid
    byElement[key] = ref
    if appIdentity[pid] == nil {
      appIdentity[pid] = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
    }
    order.append(ref)
    while order.count > capacity, let oldest = order.first {
      order.removeFirst()
      if let el = map[oldest] { byElement.removeValue(forKey: ElementKey(el: el)) }
      map.removeValue(forKey: oldest)
      pidOf.removeValue(forKey: oldest)
    }
    return ref
  }

  /// Is the element still there? Any attribute call answers it; role is the one
  /// every element has.
  func isAlive(_ el: AXUIElement) -> Bool {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &v)
      != .invalidUIElement
  }

  /// Ref-addressed commands never go through resolveApp, so this is the other
  /// half of the funnel — see enforceBoundaries. Throwing out of a lookup is what
  /// makes the gate unbypassable rather than merely usually-applied.
  ///
  /// The ELEMENT goes through too, not just its pid: whether a click is
  /// destructive is a property of the control's label, and this is the only place
  /// that has it. Passing it here keeps the gate at the one choke point instead of
  /// growing a second copy inside cmdClick.
  func lookup(_ ref: String) throws -> (AXUIElement, pid_t)? {
    guard let el = map[ref], let pid = pidOf[ref] else { return nil }
    if processIsGone(pid) {
      throw HelperError(
        "app_gone: \(ref) belonged to pid \(pid), which is no longer running. Reopen the app "
          + "(desktop_app {op:\"open\"}) and query again — every ref from that process is void.")
    }
    // pid 复用检查要靠进程表拿 bundle id。查不到时**不能**顺势判成"应用没了"——上面
    // 那句已经问过内核了；这里查不到只意味着这一刻答不出复用与否，那就不答。
    if let was = appIdentity[pid], !was.isEmpty,
      let now = workspaceApp(pid)?.bundleIdentifier, now != was
    {
      throw HelperError(
        "app_gone: \(ref) was issued for \(was) at pid \(pid), and that pid now belongs to "
          + "\(now) — the original app quit and its process number was reused. Query the app "
          + "you meant and use fresh refs.")
    }
    guard isAlive(el) else {
      throw HelperError(
        "dead_ref: \(ref) named an element that no longer exists (window closed, row "
          + "scrolled out of the tree, or view rebuilt). Query again to get a fresh ref.")
    }
    noteAction(pid: pid)
    try enforceBoundaries(pid: pid, element: el)
    return (el, pid)
  }
}

/// 让进程表"查不到" —— 应用启停密集时它本来就会这样。
///
/// 触发条件是**复现过的**（见 processIsGone 上的实测），但要在跑测里撞上它，得持续
/// 制造几十秒的应用启停风暴才等到一次，太慢也太靠运气。这条缝把那一刻变成确定的，
/// 好让"进程表失手时，活着的应用不掉锁、ref 也不报 app_gone"成为一条跑得起来的断言。
/// 和别的缝同规矩：只认 env 变量，任何 MCP 命令都设不了，并在 health.testSeams 里报
/// 出来，带缝的一跑不会被当成真的。
let TEST_SEAM_WORKSPACE_BLIND: Bool = {
  let v = ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_SEAM_WORKSPACE_BLIND"] ?? ""
  return !v.isEmpty
}()

/// 凡是拿进程表回答"这个进程还在吗"的地方，都从这里走。
func workspaceApp(_ pid: pid_t) -> NSRunningApplication? {
  if TEST_SEAM_WORKSPACE_BLIND { return nil }
  return NSRunningApplication(processIdentifier: pid)
}

/// 这个进程是不是真的没了 —— 问内核，不问 NSWorkspace。
///
/// `NSRunningApplication(processIdentifier:)` 读的是 NSWorkspace 那份**通知驱动的**
/// 进程表。应用启停密集时它会对一个活得好好的进程返回 nil：实测一个全程存活的
/// fixture 在启停风暴里被问 1436 次，23 次查不到（isTerminated 一次都没为真，失手的
/// 是查表本身），而同一时刻 kill(pid,0) 每次都说进程在。
///
/// 把那个 nil 读成"应用没了"，两处会当场出事，都已实测：托管锁被 reaper 摘掉——
/// 遮罩和「接管」按钮一起消失、键盘阻断解除、agent 收不到任何说法，而且**再也不会
/// 回来**（320 次检查里 295 次锁是空的）；以及 ref 查找报 app_gone，一句"这个应用
/// 已经不在运行"送给一个就在屏幕上的窗口。
///
/// 注意 EPERM：那是进程在、只是不归我们管，同样不叫"没了"。
func processIsGone(_ pid: pid_t) -> Bool {
  if kill(pid, 0) == 0 { return false }
  return errno != EPERM
}

let refs = RefRegistry()

// MARK: - tree reading

// Apps whose AX tree we have successfully read at least once in this process —
// they don't need the slow Electron cold-start retry any more.
var warmApps: Set<pid_t> = []

// Actions every ordinary control advertises — listing them per element is pure
// noise (they were 20% of a real ZCode read). Only unusual ones are worth naming.
let BORING_ACTIONS: Set<String> = ["AXPress", "AXShowMenu", "AXScrollToVisible", "AXShowDefaultUI"]

// A stable identity for an element across reads, used for diffing.
func signature(_ d: [String: Any]) -> String {
  let parts = ["role", "subrole", "title", "name", "desc", "placeholder", "value", "text"].map {
    (d[$0] as? String) ?? ""
  }
  return parts.joined(separator: "\u{1}")
    + ((d["disabled"] as? Bool) == true ? "\u{1}d" : "")
}

/// Run an AppKit query on the main thread and wait for the answer.
///
/// `NSWorkspace.shared.runningApplications` is a cache that only refreshes while
/// the main queue is being serviced. Reading it from the stdin thread returns a
/// snapshot frozen at process start: measured, an app launched afterwards NEVER
/// appeared, so `open` → `wait_for` could not work for anything this process did
/// not launch itself. Bouncing the read through the main queue both fixes that and
/// is what AppKit asks for (these APIs are main-thread affine).
func onMain<T>(_ body: @escaping () -> T) -> T {
  if Thread.isMainThread { return body() }
  var result: T!
  DispatchQueue.main.sync { result = body() }
  return result
}

/// Every running-application query goes through here — never touch
/// `NSWorkspace.shared.runningApplications` directly (see onMain).
func runningApps() -> [NSRunningApplication] {
  onMain { NSWorkspace.shared.runningApplications }
}

/// Same story as runningApps(): frontmost is part of the same cache, and every
/// interference check depends on it being current.
func frontmostApp() -> NSRunningApplication? {
  onMain { NSWorkspace.shared.frontmostApplication }
}

func appInfo(_ app: NSRunningApplication) -> [String: Any] {
  var d: [String: Any] = ["pid": app.processIdentifier]
  if let n = app.localizedName { d["name"] = n }
  if let b = app.bundleIdentifier { d["bundleId"] = b }
  if app.isActive { d["frontmost"] = true }
  // 带调试端口拉起的 Electron 进程：列表里就能看出哪些走得了 desktop_web
  if let port = cdpPorts[app.processIdentifier] { d["cdpPort"] = port }
  return d
}

// MARK: - what the agent is touching, and what it opened
//
// The menu bar panel answers three questions the per-window chip cannot: which
// apps am I driving, which ones did I open (so the user knows the window is not
// theirs), and what am I doing in each right now. The first is the lock table;
// the other two are recorded here, because nothing else in the process knew.

/// Apps this agent launched. A window the user did not open is exactly the kind
/// they cannot identify among twenty others, so it is worth saying so even when
/// the app is not locked.
var agentOpenedPids: Set<pid_t> = []

/// Last thing the agent did to an app, for the "what is it even doing" column.
var lastActionByPid: [pid_t: (verb: String, at: Date)] = [:]

/// Set by the dispatcher so the recorders below know which command is running.
var currentCommand = ""

/// The params of the command in flight, set by the same dispatcher. The
/// destructive gate needs them: `key` is destructive or not depending on the
/// COMBO (⌘⌫ moves to the trash, a bare ⌫ deletes a character), and the gate hangs
/// off target resolution, which is reached before the command function has parsed
/// anything. Same shape as currentCommand so there is one place to look.
var currentParams: [String: Any] = [:]

/// Commands grouped into something a person would recognize at a glance. The raw
/// command name is the wrong altitude here — "wait_stable" means nothing to the
/// person deciding whether to interrupt.
func actionVerb(_ cmd: String) -> String? {
  switch cmd {
  case "read", "query", "ax", "find", "wait_for", "wait_stable", "windows", "menu", "screenshot",
    "read_window":
    return "查看"
  case "do": return "操作"
  case "click", "click_at": return "点击"
  case "type", "set_value", "type_shell": return "输入"
  case "key": return "按键"
  case "scroll": return "滚动"
  case "drag": return "拖拽"
  case "open": return "打开"
  case "quit": return "退出"
  case "activate": return "切到前台"
  case "script": return "脚本"
  case "stage_move": return "搬窗"
  default: return nil  // lock/unlock/health/apps aren't "doing something to an app"
  }
}

func noteAction(pid: pid_t) {
  guard let verb = actionVerb(currentCommand) else { return }
  // lastActionByPid 由主线程读（面板、publish、status）。写也归到主线程，免得这个字典在
  // stdin 线程和主线程上同时被碰（Swift 字典不是线程安全的）。async 就够：随后任何走
  // onMain 的 sync 读取都排在这条之后。
  let at = Date()
  DispatchQueue.main.async { lastActionByPid[pid] = (verb, at) }
}

func resolveApp(_ params: [String: Any]) throws -> NSRunningApplication {
  let app = try resolveAppUnrecorded(params)
  noteAction(pid: app.processIdentifier)  // every app-addressed command lands here
  try enforceBoundaries(pid: app.processIdentifier)  // ...and so passes the gate
  return app
}

func resolveAppUnrecorded(_ params: [String: Any]) throws -> NSRunningApplication {
  if let pid = params["pid"] as? Int {
    guard let app = workspaceApp(pid_t(pid)) else {
      // 进程还在、只是这一刻查表没答上来，和"这个进程没了"是两件事，而原来这两件
      // 事共用一句话。实测：启停密集时查表会对活着的进程返回 nil，于是一句"没有
      // 这个 pid 的应用"送给一个就在屏幕上的窗口，调用方无从知道该不该重试。
      if !processIsGone(pid_t(pid)) {
        throw HelperError(
          "app_lookup_failed: pid \(pid) IS running, but the system's process table did not "
            + "answer for it just now — this is transient (it happens while apps are launching "
            + "and quitting in bursts), not a statement about the app. Retry the same call.")
      }
      throw HelperError("no running application with pid \(pid)")
    }
    return app
  }
  if let name = params["app"] as? String {
    let lower = name.lowercased()
    // regular apps first; accessory apps (menu-bar utilities, agents) still reachable
    let all = runningApps().filter { $0.activationPolicy != .prohibited }
    let apps = all.filter { $0.activationPolicy == .regular } + all.filter { $0.activationPolicy == .accessory }
    if let hit = apps.first(where: {
      $0.localizedName?.lowercased() == lower || $0.bundleIdentifier?.lowercased() == lower
    }) ?? apps.first(where: { $0.localizedName?.lowercased().contains(lower) == true }) {
      return hit
    }
    throw HelperError("no running application matching \"\(name)\"; use `apps` to list")
  }
  guard let front = frontmostApp() else {
    throw HelperError("no frontmost application")
  }
  return front
}

struct HelperError: Error {
  let message: String
  init(_ m: String) { message = m }
}

// kAXWindowsAttribute is filtered by the user's current Space on modern macOS;
// the focused/main window attributes are not. Union all three so window
// enumeration doesn't depend on which Space the USER happens to be looking at.
func allAXWindows(_ axApp: AXUIElement) -> [AXUIElement] {
  allAXWindowsChecked(axApp).windows
}

/// `allAXWindows` plus the reason the list may be short.
///
/// An empty list has two causes that look identical from here — the app publishes
/// no window, or the app did not answer — and only the second one is a lie when
/// reported as the first. Callers that are about to make a CLAIM about the app
/// (the `no_windows` throw) use this; callers that just want whatever windows
/// exist keep using the plain form.
func allAXWindowsChecked(_ axApp: AXUIElement) -> (windows: [AXUIElement], transportErr: AXError?) {
  var out: [AXUIElement] = []
  var transportErr: AXError? = nil
  // Take only things that are actually windows. AXFocusedWindow and AXMainWindow
  // are NOT guaranteed to hold one: an app with no key window can answer both with
  // an element whose role is AXApplication, and walking that yields the menu bar
  // and a nested app element — an empty read for a window plainly full of
  // controls. (Measured: every read on this machine returned emitted=0 the moment
  // the fixture stopped being key, and `desktop_app {op:"windows"}` listed one window titled
  // with the process name and no frame. Nothing about that says "wrong element",
  // which is what made it look like the accessibility grant had broken.)
  func add(_ w: AXUIElement) {
    // Reject the one thing that is definitely not a window — the application
    // element itself — rather than demanding exactly AXWindow. Sheets, drawers and
    // dialogs are legitimately window-like and do come back through these
    // attributes; a strict allow-list would silently drop them, which is the same
    // class of bug in the other direction.
    guard axString(w, kAXRoleAttribute as String) != (kAXApplicationRole as String) else { return }
    if !out.contains(where: { CFEqual($0, w) }) { out.append(w) }
  }
  for name in [kAXFocusedWindowAttribute as String, kAXMainWindowAttribute as String] {
    let r = axAttrChecked(axApp, name)
    if axErrIsTransport(r.err) { transportErr = transportErr ?? r.err }
    if let w = r.value { add((w as! AXUIElement)) }
  }
  let ws = axAttrChecked(axApp, kAXWindowsAttribute as String)
  if axErrIsTransport(ws.err) { transportErr = transportErr ?? ws.err }
  for w in (ws.value as? [AXUIElement]) ?? [] { add(w) }
  // A transport error that still produced windows is not worth reporting: we got
  // what we came for down another attribute.
  return (out, out.isEmpty ? transportErr : nil)
}

// MARK: - session state (the ground the AX tree stands on)
//
// The accessibility tree is not a property of an app alone; it is a property of
// an app inside a graphics session. When the screen is locked, or this login
// session is not the one attached to the console (fast user switching, a screen
// sharing session that took the console), WindowServer stops serving the tree and
// every app on the machine reads as empty — measured 2026-08-31: whole tree gone,
// region screenshots failed, everything back on unlock.
//
// Nothing in this helper used to be able to SEE that state, so it got reported as
// per-app facts ("this app hides its own windows"). CGSessionCopyCurrentDictionary
// is the cheap, synchronous, permission-free witness.

struct SessionState {
  let onConsole: Bool
  let screenLocked: Bool
  /// nil when the session dictionary itself could not be read — which is not the
  /// same as "everything is fine", and must not be reported as if it were.
  let known: Bool

  /// True when the AX tree cannot be trusted to describe anything, because the
  /// window server is not serving this session's UI right now.
  var axUnusable: Bool { known && (screenLocked || !onConsole) }

  var reason: String? {
    guard axUnusable else { return nil }
    if screenLocked && !onConsole {
      return "the screen is locked AND this login session does not hold the console"
    }
    if screenLocked { return "the screen is locked" }
    return "this login session does not hold the console (fast user switching, or a "
      + "screen sharing session has it)"
  }
}

/// Test seam: report the session as locked / off-console without locking anything.
///
/// The condition being guarded against — a locked screen emptying the whole
/// accessibility tree — is real and was observed on 2026-08-31, but reproducing it
/// honestly means taking the machine away from whoever is using it, and a test
/// suite may not do that. So the TRIGGER is not reproduced and the HANDLING is:
/// this seam makes sessionState() answer the way a locked screen makes it answer,
/// which is the only part of the chain that lives in this code.
///
/// Values: "locked", "offconsole", "both". Gated on an env var no MCP command can
/// set, like AGENT_ON_MAC_TEST_SEAM_NO_TIER1, and reported in health's testSeams
/// so a run with it active can never be mistaken for a real one.
let TEST_SEAM_SESSION: String? = {
  let v = ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_SEAM_SESSION"] ?? ""
  return v.isEmpty ? nil : v
}()

func sessionState() -> SessionState {
  if let seam = TEST_SEAM_SESSION {
    return SessionState(
      onConsole: !(seam == "offconsole" || seam == "both"),
      screenLocked: seam == "locked" || seam == "both",
      known: true)
  }
  guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else {
    return SessionState(onConsole: true, screenLocked: false, known: false)
  }
  // Both keys are addressed by their literal names: neither is exported to Swift
  // (kCGSSessionOnConsoleKey is a C string constant CoreGraphics does not surface,
  // and the lock key has never had a public constant at all). Both spellings have
  // been stable since 10.6. Absent means "not locked" / "on console" — the two
  // keys are only published when they have something to say, so a missing key must
  // read as the benign value or every unlocked machine reports itself broken.
  let onConsole = (d["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue ?? true
  let locked = (d["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false
  return SessionState(onConsole: onConsole, screenLocked: locked, known: true)
}

/// What the machine looked like at the moment a read came back empty.
///
/// A `no_windows` with no context is a dead end for whoever reads it an hour
/// later: it names the app and nothing about the world the app was in. Every one
/// of the three things here has been the actual cause of a red run at least once,
/// and all three are free to collect.
func envSnapshot(pid: pid_t? = nil, name: String? = nil) -> [String: Any] {
  let s = sessionState()
  var out: [String: Any] = [
    "screenLocked": s.known ? (s.screenLocked ? "yes" : "no") : "unknown",
    "sessionOnConsole": s.known ? (s.onConsole ? "yes" : "no") : "unknown",
  ]
  out["frontmost"] = frontmostApp()?.localizedName ?? "(none)"
  if let n = name {
    // Two live processes with the same name is the shape that makes GUI tests
    // fail in a place unrelated to what they are testing: the name resolves to
    // one of them and the window on screen belongs to the other.
    let same = runningApps().filter { $0.localizedName == n }
    if same.count > 1 {
      out["sameNameProcesses"] = same.map { p -> [String: Any] in
        var e: [String: Any] = ["pid": p.processIdentifier]
        if let u = p.executableURL?.path { e["path"] = u }
        if let me = pid, p.processIdentifier == me { e["thisOne"] = true }
        return e
      }
    }
  }
  return out
}

/// The snapshot as one trailing sentence, for error strings.
func envSnapshotText(pid: pid_t? = nil, name: String? = nil) -> String {
  let e = envSnapshot(pid: pid, name: name)
  var bits = [
    "screen locked: \(e["screenLocked"] as? String ?? "?")",
    "session on console: \(e["sessionOnConsole"] as? String ?? "?")",
    "frontmost: \(e["frontmost"] as? String ?? "?")",
  ]
  if let same = e["sameNameProcesses"] as? [[String: Any]] {
    bits.append(
      "\(same.count) LIVE PROCESSES SHARE THIS NAME (pids "
        + same.map { "\($0["pid"] ?? "?")" }.joined(separator: ", ")
        + ") — the name may not have resolved to the one on screen")
  }
  return " [environment at the time — " + bits.joined(separator: "; ") + "]"
}

// MARK: - commands

func cmdHealth(_ params: [String: Any]) -> [String: Any] {
  let bg: (available: Bool, note: String) =
    AXIsProcessTrusted()
    ? BackgroundPointer.status() : (false, "accessibility not granted")
  var out: [String: Any] = [
    "version": VERSION,
    "axTrusted": AXIsProcessTrusted(),
    "screenCapture": CGPreflightScreenCaptureAccess(),
    "pid": ProcessInfo.processInfo.processIdentifier,
    // Measured, not assumed: a click is actually delivered to a window this helper
    // owns, and the answer is whether it arrived. See BackgroundPointer.
    "backgroundPointer": bg.available ? "available" : "unavailable",
    "backgroundPointerNote": bg.note,
    // 毫秒级前台守卫：被托管 / 刚拉起 / 动作观察窗内的应用自己上前台时，1ms 轮询发现、
    // SkyLight 直接还回（实测 3–7ms）。不可用时退回通知路径（+0.5s）。
    "frontGuard": frontGuard.available ? "available" : "unavailable",
    "frontGuardNote": frontGuard.available
      ? "1ms WindowServer poll; a guarded app that takes the foreground is handed back in ms"
      : "\(frontGuard.unavailableReason ?? "not started") — falling back to the notification path (~0.5s to hand the foreground back)",
    // 运行时多旧：客户端跑的是 ~/.agent-on-mac/runtime 那份，改完源码不重跑 install 它
    // 不会变（真机试用里当天新加的两个工具在已连接的客户端里根本不存在，没人提醒）。
    // server 另报自己那份；两者不一致本身也是信息。
    "helperBuiltAt": helperBuildStamp().stamp,
    "helperBuiltAtSource": helperBuildStamp().source,
    "helperPath": _dyld_get_image_name(0).map { String(cString: $0) } ?? CommandLine.arguments[0],
    // Env-gated test seams that CHANGE BEHAVIOUR must be visible wherever health
    // is read: a run with one active must never be mistaken for production
    // behaviour (each affected result also marks itself, e.g. seamsBlocked.why).
    "testSeams": (TEST_SEAM_NO_TIER1 ? ["seam_no_tier1"] : [])
      + (TEST_SEAM_SESSION.map { ["seam_session=\($0)"] } ?? [])
      + (TEST_SEAM_WORKSPACE_BLIND ? ["seam_workspace_blind"] : []),
  ]
  // The session the AX tree lives in. Reported ALWAYS, not only when it is bad:
  // this is the field a caller polls to decide whether an empty read means
  // anything, and a field that only appears sometimes cannot be polled.
  let s = sessionState()
  out["screenLocked"] = s.known ? s.screenLocked : NSNull()
  out["sessionOnConsole"] = s.known ? s.onConsole : NSNull()
  out["axUsable"] = !s.axUnusable
  if let why = s.reason {
    out["axUnusableReason"] =
      why + " — while this is true the accessibility tree is empty for EVERY app on "
      + "the machine and screenshots of it fail. That is the environment, not the apps."
  }
  // Only present when it has actually happened — health is read constantly, and a
  // permanent "no problems here" line is noise that trains people to skim past it.
  if let note = onMain({ shared.unpersistableGrantNote }) {
    out["consentNotPersisted"] = note
  }
  return out
}

func cmdApps(_ params: [String: Any]) -> [String: Any] {
  let apps = runningApps()
    .filter { $0.activationPolicy == .regular }
    .map { a -> [String: Any] in
      var d = appInfo(a)
      // 栈与通道（helper/stack.swift）：只看 bundle 和二进制，不读 AX、不弹面板。
      if let s = stackSummary(a) {
        d["stack"] = s.stack
        d["channels"] = s.channels
      }
      return d
    }
  return ["apps": apps]
}

func requireTrust() throws {
  if !AXIsProcessTrusted() {
    throw HelperError(
      "accessibility_not_granted: this process is not trusted for Accessibility. "
        + "Grant it in System Settings > Privacy & Security > Accessibility "
        + "(the grant attaches to the host app that launched the MCP server).")
  }
}

// MARK: - selector: addressing without a prior read
//
// A ref answers "that thing I just saw". A selector answers "that thing", full
// stop — and those are different questions. agent-in-chrome can click a button
// that read_page's element cap never returned, because a CSS selector does not
// go through the element table; our refs did go through it, so anything past the
// budget, and everything at all after a helper restart, was simply unreachable.
//
// Grammar, deliberately small — it addresses, it does not compute:
//
//   selector := step ("/" step)*
//   step     := Role? ("[" pred ("," pred)* "]")? ("#" index)?
//   pred     := key op value        op: "=" exact · "~=" contains · "^=" prefix
//   key      := role|subrole|name|desc|value|text|focused|selected|editable|enabled
//
// Each step searches the DESCENDANTS of the previous step's matches (not only
// direct children): UI trees are full of anonymous wrapper groups, and a strict
// child axis would make every expression brittle for no gain in precision.
// `#N` picks the Nth match of that step, 0-based.

struct SelectorStep {
  var role: String? = nil
  var preds: [(key: String, op: String, value: String)] = []
  var index: Int? = nil
}

let SELECTOR_KEYS: Set<String> = [
  "role", "subrole", "name", "desc", "value", "text", "focused", "selected",
  "editable", "enabled",
]

func parseSelector(_ raw: String) throws -> [SelectorStep] {
  let grammar =
    " — grammar: Role[key=value,key~=value]#N, steps separated by / "
    + "(keys: \(SELECTOR_KEYS.sorted().joined(separator: ", ")); ops: = exact, ~= contains, ^= prefix)"
  var steps: [SelectorStep] = []
  for part in raw.split(separator: "/", omittingEmptySubsequences: true) {
    var s = String(part).trimmingCharacters(in: .whitespaces)
    guard !s.isEmpty else { continue }
    var step = SelectorStep()
    // trailing #N
    if let hash = s.lastIndex(of: "#") {
      let idxPart = String(s[s.index(after: hash)...])
      guard let n = Int(idxPart), n >= 0 else {
        throw HelperError( "selector: \"#\(idxPart)\" is not a 0-based index" + grammar)
      }
      step.index = n
      s = String(s[..<hash])
    }
    // [preds]
    if let open = s.firstIndex(of: "[") {
      guard s.hasSuffix("]") else {
        throw HelperError( "selector: unclosed [ in \"\(part)\"" + grammar)
      }
      let inner = String(s[s.index(after: open)..<s.index(before: s.endIndex)])
      s = String(s[..<open])
      for p in inner.split(separator: ",") {
        let t = String(p).trimmingCharacters(in: .whitespaces)
        var op = ""
        for candidate in ["~=", "^=", "="] where t.contains(candidate) {
          op = candidate
          break
        }
        guard !op.isEmpty, let r = t.range(of: op) else {
          throw HelperError( "selector: \"\(t)\" is not key=value" + grammar)
        }
        let key = String(t[..<r.lowerBound]).trimmingCharacters(in: .whitespaces).lowercased()
        var value = String(t[r.upperBound...]).trimmingCharacters(in: .whitespaces)
        if value.hasPrefix("\"") && value.hasSuffix("\"") && value.count >= 2 {
          value = String(value.dropFirst().dropLast())
        }
        guard SELECTOR_KEYS.contains(key) else {
          throw HelperError( "selector: unknown key \"\(key)\"" + grammar)
        }
        step.preds.append((key, op, value))
      }
    }
    let role = s.trimmingCharacters(in: .whitespaces)
    if !role.isEmpty { step.role = role.hasPrefix("AX") ? role : "AX" + role }
    steps.append(step)
  }
  guard !steps.isEmpty else { throw HelperError( "selector: empty" + grammar) }
  return steps
}

/// Text this element carries, including the labels of the plain-text descendants
/// it stands for — the same folding the node policy does, bounded, because a
/// predicate should read the row the way the row reads on screen.
/// Accessibility reads are IPC. A `text~=` predicate over a 5000-row table would
/// fold text for every row — a million round trips and a wait long enough to look
/// like a hang. So the whole resolution shares one budget, and running out is an
/// ERROR that says how to narrow the search, not a silent partial answer.
var selectorWork = 0
let SELECTOR_WORK_CAP = 60000

func foldedText(_ el: AXUIElement, depth: Int = 0, budget: inout Int) -> String {
  selectorWork += 1
  if budget <= 0 || depth > 4 { return "" }
  budget -= 1
  var parts: [String] = []
  for k in [kAXValueAttribute as String, kAXTitleAttribute as String, kAXDescriptionAttribute as String] {
    if let v = axString(el, k), !v.isEmpty { parts.append(v) }
  }
  if depth < 4 {
    for c in axChildren(el) {
      let t = foldedText(c, depth: depth + 1, budget: &budget)
      if !t.isEmpty { parts.append(t) }
      if budget <= 0 { break }
    }
  }
  return parts.joined(separator: " | ")
}

func selectorMatches(_ el: AXUIElement, _ step: SelectorStep, role: String) -> Bool {
  if let want = step.role, want != role { return false }
  guard !step.preds.isEmpty else { return true }
  var foldedCache: String? = nil
  for p in step.preds {
    var hay: String
    switch p.key {
    case "role": hay = role
    case "subrole": hay = axString(el, kAXSubroleAttribute as String) ?? ""
    case "name": hay = nodeName(el) ?? ""
    case "desc": hay = axString(el, kAXDescriptionAttribute as String) ?? ""
    case "value": hay = axString(el, kAXValueAttribute as String) ?? ""
    case "text":
      if foldedCache == nil {
        var budget = 200
        foldedCache = foldedText(el, budget: &budget)
      }
      hay = foldedCache ?? ""
    case "focused": hay = (axBool(el, kAXFocusedAttribute as String) == true) ? "true" : "false"
    case "selected": hay = (axBool(el, kAXSelectedAttribute as String) == true) ? "true" : "false"
    case "enabled": hay = (axBool(el, kAXEnabledAttribute as String) == false) ? "false" : "true"
    case "editable":
      hay = capability(el, role: role).editable ? "true" : "false"
    default: hay = ""
    }
    let h = hay.lowercased()
    let v = p.value.lowercased()
    switch p.op {
    case "=": if h != v { return false }
    case "^=": if !h.hasPrefix(v) { return false }
    default: if !h.contains(v) { return false }
    }
  }
  return true
}

/// Resolve a selector against an app. Deliberately NOT subject to the node
/// budget: the whole point is to reach what a budgeted read leaves out.
func resolveSelector(_ raw: String, roots: [AXUIElement], scanCap: Int = 20000) throws
  -> [AXUIElement]
{
  let steps = try parseSelector(raw)
  selectorWork = 0
  var current = roots
  for (i, step) in steps.enumerated() {
    var found: [AXUIElement] = []
    var visited = 0
    func walk(_ el: AXUIElement, _ depth: Int, _ isRoot: Bool) {
      if visited > scanCap || depth > 60 || selectorWork > SELECTOR_WORK_CAP { return }
      visited += 1
      selectorWork += 1
      if !isRoot, let role = axString(el, kAXRoleAttribute as String),
        selectorMatches(el, step, role: role)
      {
        found.append(el)
        // a match is not searched further for THIS step: nested rows inside a
        // matched row are the next step's business, not more of this one
        return
      }
      for c in axChildren(el) { walk(c, depth + 1, false) }
    }
    for r in current { walk(r, 0, true) }
    if let n = step.index {
      guard n < found.count else {
        throw HelperError(
          "selector_no_match: step \(i + 1) of \"\(raw)\" matched \(found.count) element(s), "
            + "so #\(n) does not exist (the index is 0-based)")
      }
      found = [found[n]]
    }
    if selectorWork > SELECTOR_WORK_CAP {
      throw HelperError(
        "selector_too_broad: \"\(raw)\" is still scanning after \(SELECTOR_WORK_CAP) "
          + "accessibility reads. A `text~=` predicate reads every candidate's label, so pair "
          + "it with a role or a path step (Row[text~=…] rather than [text~=…], or "
          + "Table#1/Row[text~=…]) to cut the candidate set first.")
    }
    guard !found.isEmpty else {
      throw HelperError(
        "selector_no_match: nothing matched step \(i + 1) of \"\(raw)\". Query without a "
          + "selector to see what is actually there.")
    }
    current = found
  }
  return current
}

/// Marks the one failure a wait must not die on: "I could not find a window to
/// read". cmdQueryUntil catches it by this prefix, because a window that is not
/// there yet is exactly what `until:{mode:"appear"}` exists to wait for.
let NO_WINDOWS_PREFIX = "no_windows:"

/// The same shape, different cause: there was no window to read because the app's
/// accessibility server did not ANSWER. Kept apart from `no_windows` because the
/// two send a reader to opposite places — one to the app's accessibility support,
/// one to the machine's load — and because `no_windows` states as fact something
/// this code did not observe.
let AX_UNRESPONSIVE_PREFIX = "ax_unresponsive:"

/// The environment is not serving anyone's tree right now (locked screen, console
/// held by another session). Separate again: no amount of retrying inside a
/// 5-second wait fixes it, and it is not the app's fault either.
let AX_SESSION_PREFIX = "ax_session_unavailable:"

/// All three mean "no window to read at this instant", which is the state
/// `until:{mode:"appear"}` exists to sit through — a launching app answers
/// `.cannotComplete` for its first second or two, so treating that as fatal would
/// break every wait-for-launch.
func isNoWindowFailure(_ m: String) -> Bool {
  m.hasPrefix(NO_WINDOWS_PREFIX) || m.hasPrefix(AX_UNRESPONSIVE_PREFIX)
    || m.hasPrefix(AX_SESSION_PREFIX)
}

// MARK: - query (observation primitive)
//
// One traversal, three knobs: WHERE to look (scope / container), WHAT counts as a
// node (capability, then filters), and HOW MUCH to say (fields, budgets). read /
// find / menu / windows were four spellings of this with different hard-coded
// answers.
//
// The folding rule is what keeps it cheap: static text is not a node, it is the
// LABEL of the nearest actionable ancestor. A 99-row conversation list comes back
// as 99 lines that each say what the row is and each carry a ref — instead of 300
// anonymous strings plus one `rows: 99` that nothing can act on.

let CONTAINER_ROLES: Set<String> = [
  "AXSplitGroup", "AXScrollArea", "AXTable", "AXOutline", "AXList", "AXTabGroup",
  "AXToolbar", "AXSheet", "AXPopover", "AXWindow", "AXDrawer",
]
let TEXT_ROLES: Set<String> = ["AXStaticText", "AXHeading"]
/// Subroles that only restate the role — pure payload.
let BORING_SUBROLES: Set<String> = ["AXTableRow", "AXStandardWindow", "AXOutlineRow"]

// MARK: - cross-process seams
//
// Apps that embed another process's rendering (Chromium / WKWebView hosts —
// WeChat's article pages and 搜一搜 panel are the measured case) hang the embedded
// subtree under a host-side element whose AXParent link WORKS (climbing up from
// inside the page reaches the host window) but whose AXChildren is always empty.
// Every top-down traversal walks AXChildren, so the walk sees "nothing" where 801
// readable, pressable nodes exist (measured, WeChat 4.1.x, 2026-09-01) — the same
// read-failure-shaped-like-absence this file just finished stamping out elsewhere.
//
// The one entrance that does not use AXChildren is hit-testing:
// AXUIElementCopyElementAtPosition descends into the seam, and once ANY element
// inside is held, ordinary traversal works in both directions from it.
//
// Two hard-won rules govern the code below (both measured, both replacing earlier
// wrong beliefs):
//
//   · Availability of the zero-disturbance probe FLIPS over time on the same app
//     (usable right after the app was touched, gone after idling, back again) —
//     and "AXWindows is empty" is NOT the cause (a fixture with empty
//     accessibilityWindows() hit-tests fine). So: never predict per app, never
//     cache a verdict in either direction. Try, then validate THIS attempt.
//   · Validation is the ancestor chain, not the hit element's role: the app
//     element answers a failed descent with the MENU BAR, and a role prefix would
//     also misread a probe point that happens to land on the real menu bar.
let SEAM_PROBE_ROLES: Set<String> =
  CONTAINER_ROLES.union(["AXUnknown", "AXGroup", "AXLayoutArea", "AXWebArea"])

/// Test seam: force the zero-disturbance probe to report "blocked" so the suite
/// can exercise the move-window fallback. The genuine tier-1 failure exists (an
/// app element that answers hit tests with its menu bar — measured on WeChat) but
/// its trigger is unknown and could not be reproduced in a fixture, so the
/// fallback's mechanics would otherwise be untestable. Gated on an env var no MCP
/// command can set, like AGENT_ON_MAC_TEST_CONFIRM.
let TEST_SEAM_NO_TIER1: Bool = {
  guard let env = ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_SEAM_NO_TIER1"],
    !env.isEmpty
  else { return false }
  return true
}()

func elementPid(_ el: AXUIElement) -> pid_t {
  var p: pid_t = 0
  AXUIElementGetPid(el, &p)
  return p
}

enum SeamDescent {
  case attached(root: AXUIElement, owner: pid_t)
  case blocked(String)
}

/// Judge one hit-test result: did it actually descend through THIS seam?
func seamJudge(_ hit: AXUIElement, seam: AXUIElement, seamFrame: CGRect, hostPid: pid_t)
  -> SeamDescent
{
  if CFEqual(hit, seam) {
    // The container answered for itself: nothing behind it that hit-testing can
    // reach. Deliberately NOT distinguished from "truly empty" — this code cannot
    // tell those apart, so the report must not pretend to.
    return .blocked("the hit test returned the container itself")
  }
  let hitPid = elementPid(hit)
  var chain: [AXUIElement] = []
  var cur: AXUIElement? = hit
  for _ in 0..<40 {
    guard let c = cur else { break }
    if CFEqual(c, seam) {
      // The chain passes through the seam: a real descent. The subtree root is
      // the topmost element BELOW the seam, so one walk covers everything.
      return .attached(root: chain.last ?? hit, owner: hitPid)
    }
    let r = axString(c, kAXRoleAttribute as String) ?? "?"
    if r == "AXMenuBar" || r == "AXApplication" {
      // The app element's fallback answer when it cannot descend — not a hit.
      return .blocked("the hit test fell back to \(r) instead of descending")
    }
    if r == "AXWindow" {
      // Reached the window without passing the seam. Cross-process, CFEqual may
      // fail to recognise the host-side seam token in a chain fetched through the
      // renderer — there, a differing pid is evidence of a descent, but only if
      // that pid actually BELONGS to the host (its renderer child), proven by
      // the same linkage the boundary gates use. Without that check, another
      // app's window overlapping the probe point during the move-window pass
      // would get its subtree attached as this app's content. Same-process, a
      // chain that skips the seam means the hit landed on a sibling drawn over
      // it: attaching that would duplicate nodes the walk already found — refuse.
      if hitPid != hostPid, governingPids(hitPid).contains(hostPid) {
        var root = hit
        for e in chain where elementPid(e) == hitPid { root = e }
        if let rf = elementFrame(root), rf.intersects(seamFrame.insetBy(dx: -8, dy: -8)) {
          return .attached(root: root, owner: hitPid)
        }
      }
      return .blocked("the hit test landed outside the container")
    }
    chain.append(c)
    cur = axAttr(c, kAXParentAttribute as String).map { $0 as! AXUIElement }
  }
  return .blocked("the hit element's ancestor chain never reached a window")
}

/// The area of the window a blocked seam sits in — the denominator for "does this
/// seam cover a fair share of its window", which decides whether the seam is worth
/// reporting unasked.
///
/// It has to be measured from the seam's OWN window. Taking it from the walk's
/// first root looks equivalent and is not: when the app publishes no window, the
/// first root is the APPLICATION element, and that element answers AXPosition and
/// AXSize with kAXErrorNoValue while still listing both in its attribute names
/// (measured 2026-09-01 on WeCom, flomo, Clash Verge, Free Download Manager and
/// Activity Monitor; Finder is the one that answers). A denominator of 0 fails the
/// share test for every seam, which silently discarded the report in the one shape
/// that most needs it: an app whose window we could reach only by hit test, and
/// then could not read. What came back was a lone AXWindow node and no hint —
/// "here is the app's UI", when the truth was "I could not get into it".
func seamWindowArea(_ el: AXUIElement) -> CGFloat? {
  var cur: AXUIElement? = el
  for _ in 0..<25 {
    guard let c = cur else { break }
    // The seam may BE the window (a window we attached by hit test and could not
    // descend into): then it covers all of itself, and is always worth reporting.
    if axString(c, kAXRoleAttribute as String) == "AXWindow" {
      return elementFrame(c).map { $0.width * $0.height }
    }
    cur = axAttr(c, kAXParentAttribute as String).map { $0 as! AXUIElement }
  }
  return nil
}

/// Zero-disturbance probe: hit-test the APP element at the seam's centre. Costs
/// one AX round-trip, moves nothing, needs no z-order.
func seamProbe(_ seam: AXUIElement, frame f: CGRect, hostPid: pid_t) -> SeamDescent {
  if TEST_SEAM_NO_TIER1 { return .blocked("tier-1 probe disabled by test seam") }
  let app = AXUIElementCreateApplication(hostPid)
  AXUIElementSetMessagingTimeout(app, 2.0)
  var hit: AXUIElement?
  let err = AXUIElementCopyElementAtPosition(app, Float(f.midX), Float(f.midY), &hit)
  guard err == .success, let h = hit else {
    return .blocked("the hit test failed (AXError \(err.rawValue))")
  }
  return seamJudge(h, seam: seam, seamFrame: f, hostPid: hostPid)
}

/// Screen points currently covered by no window at all (desktop excluded), in
/// scan order. Used to park a window where a system-wide hit test must reach it.
/// Several are returned rather than one: whether a parked window really ends up
/// on top cannot be predicted from this snapshot — a window the scan could not
/// see (another Space's, or one that appears in between) can still land over it —
/// so the caller verifies after parking and moves on to the next candidate.
func seamFreePoints(excluding hostPid: pid_t, limit: Int = 3) -> [CGPoint] {
  let list =
    (CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]]) ?? []
  var covers: [CGRect] = []
  for w in list {
    let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
    let owner = (w[kCGWindowOwnerPID as String] as? Int) ?? 0
    // layer < 0 is the desktop; our own overlays and the target's windows do not
    // block the probe (the target is the thing being moved there).
    guard layer >= 0, owner != Int(hostPid), owner != Int(getpid()) else { continue }
    if let b = w[kCGWindowBounds as String] as? [String: CGFloat] {
      covers.append(
        CGRect(
          x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0))
    }
  }
  var out: [CGPoint] = []
  var displays = [CGDirectDisplayID](repeating: 0, count: 8)
  var n: UInt32 = 0
  CGGetActiveDisplayList(8, &displays, &n)
  for i in 0..<Int(n) {
    let b = CGDisplayBounds(displays[i])
    var y = b.minY + 60.0  // below the menu bar
    while y < b.maxY - 40 {
      var x = b.minX + 40.0
      while x < b.maxX - 40 {
        let p = CGPoint(x: x, y: y)
        if !covers.contains(where: { $0.insetBy(dx: -20, dy: -20).contains(p) }) {
          out.append(p)
          if out.count >= limit { return out }
        }
        x += 160
      }
      y += 120
    }
  }
  return out
}

/// Is some OTHER app's window sitting over this point right now? The parked
/// window has to be the topmost thing there, or the system-wide hit test answers
/// for whoever is above it — the same confusion the pointer path's interference
/// check exists to prevent, arriving through a read instead of a click.
func pointIsCovered(_ p: CGPoint, by hostPid: pid_t) -> Bool {
  let list =
    (CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]]) ?? []
  // Front-to-back, so the FIRST window containing the point is the one a hit test
  // would answer for. Whose it is settles the question — checking only "does any
  // other window overlap" would count windows sitting BEHIND ours as covering it.
  for w in list {
    let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
    let owner = (w[kCGWindowOwnerPID as String] as? Int) ?? 0
    guard layer >= 0, owner != Int(getpid()) else { continue }  // our own overlays don't count
    guard let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
    let r = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
    if r.contains(p) { return owner != Int(hostPid) }
  }
  return false  // nothing there at all: not covered
}

/// Windows the WINDOW SERVER has for this app that the accessibility tree does
/// not expose at all — one level up from the seam, same disease.
///
/// Measured (WeChat, 2026-09-01): typing in the main window's search box opens
/// the results panel — 聊天记录 / 联系人 / 网页, the app's most capable search — as
/// a separate 368x308 window at layer 3. AXWindows, AXFocusedWindow, AXMainWindow
/// and the application element's AXChildren all omit it, so a read of "the app"
/// returns the chat list underneath and the results are invisible. The window is
/// real: the window server lists it, and a system-wide hit test into it lands on
/// its AXList of matches, whose AXParent chain terminates at an AXWindow the app
/// never published.
///
/// So: for every window-server window no AX root accounts for, hit-test its
/// centre and take the AXWindow above the hit. Costs one CGWindowList call plus
/// a hit test per unlisted window; nothing moves and nothing is focused.
func unlistedWindowRoots(pid: pid_t, covered: [CGRect], limit: Int = 3)
  -> [(root: AXUIElement, frame: CGRect)]
{
  var out: [(AXUIElement, CGRect)] = []
  let sys = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(sys, 1.0)
  for w in appRealWindows(pid) {
    guard out.count < limit else { break }
    let f = w.frame
    // Too small to hold anything, or already accounted for by an AX root.
    // "Accounted for" means an AX root IS this window — not that one geometrically
    // contains it. A dropdown lives inside its parent window's rectangle, so a
    // containment test skips exactly the windows this function exists to find.
    guard f.width >= 60, f.height >= 60 else { continue }
    if covered.contains(where: {
      abs($0.minX - f.minX) < 4 && abs($0.minY - f.minY) < 4 && abs($0.width - f.width) < 4
        && abs($0.height - f.height) < 4
    }) { continue }
    var hit: AXUIElement?
    guard
      AXUIElementCopyElementAtPosition(sys, Float(f.midX), Float(f.midY), &hit) == .success,
      let h = hit, elementPid(h) == pid
    else { continue }
    // Climb to the window the hit belongs to, and require it to BE this window:
    // a hit that walked out into some other window of the app would otherwise
    // graft that window's tree in twice.
    var cur: AXUIElement? = h
    for _ in 0..<25 {
      guard let c = cur else { break }
      if axString(c, kAXRoleAttribute as String) == "AXWindow" {
        guard let wf = elementFrame(c), abs(wf.minX - f.minX) < 4, abs(wf.minY - f.minY) < 4,
          abs(wf.width - f.width) < 4, abs(wf.height - f.height) < 4
        else { break }
        if !out.contains(where: { CFEqual($0.0, c) }) { out.append((c, wf)) }
        break
      }
      cur = axAttr(c, kAXParentAttribute as String).map { $0 as! AXUIElement }
    }
  }
  return out
}

/// The move-window fallback: a read with a SIDE EFFECT, so it never runs from a
/// plain query — only when the caller asked with reach:"move_window" (§ the
/// query's one promise is that looking costs nothing).
///
/// Escalation inside it is ordered by disturbance: first AXRaise (z-order only,
/// nothing moves), then park the window at an uncovered point and probe there,
/// restoring the position after. Writing AXPosition does not change the frontmost
/// app (measured), but the window visibly flashes — that is the cost the caller
/// opted into.
/// Set a window's top-left and confirm it landed, retrying once. Moving a window
/// is a request to the window server, not a guarantee: the first
/// AXSetAttributeValue can be swallowed while the server is still settling a
/// prior move (measured — a parked window that never came back). Restoring the
/// user's window is not optional, so verify and repeat.
///
/// `exact` is the difference between the two callers. Restoring must land on the
/// pixel. Parking must not demand it: the server legitimately ADJUSTS a request
/// (measured — asking for y=123 on the second display returns 136, because that
/// display's menu bar is 38pt and a title bar may not go under it). Treating that
/// correction as a failed move is how a working park got reported as "the window
/// server did not move the window".
@discardableResult
func setWindowOrigin(_ win: AXUIElement, to origin: CGPoint, exact: Bool = true) -> Bool {
  let before = elementFrame(win)?.origin
  for attempt in 0..<2 {
    var p = origin
    if let v = AXValueCreate(.cgPoint, &p) {
      AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, v)
    }
    usleep(attempt == 0 ? 250_000 : 500_000)
    guard let now = elementFrame(win)?.origin else { continue }
    if abs(now.x - origin.x) <= 2, abs(now.y - origin.y) <= 2 { return true }
    // Not where we asked. For a park, "somewhere else than it was" is enough —
    // the probe point is re-derived from where the window actually IS.
    if !exact, let b = before, abs(now.x - b.x) > 2 || abs(now.y - b.y) > 2 { return true }
  }
  return false
}

/// The top of a display's usable area, in CG (top-left origin) coordinates —
/// i.e. below its menu bar, which is NOT a fixed height across displays.
func displayUsableTop(_ bounds: CGRect) -> CGFloat {
  let primaryHeight = NSScreen.screens.first?.frame.height ?? bounds.maxY
  for s in NSScreen.screens {
    // NSScreen is Cocoa (bottom-left origin, y up); CGDisplayBounds is top-left.
    let cgY = primaryHeight - s.frame.maxY
    guard abs(cgY - bounds.minY) < 2, abs(s.frame.minX - bounds.minX) < 2 else { continue }
    return bounds.minY + (s.frame.maxY - s.visibleFrame.maxY)
  }
  return bounds.minY + 25
}

extension CGEvent {
  /// The ONE way this helper puts an event on the shared HID stream. Going
  /// through a single method is what keeps the ledger below honest: a raw
  /// `post(tap: .cghidEventTap)` added later would inject without recording it,
  /// and the guard that reads the ledger would then mistake us for a person.
  func postAsAgent(tap: CGEventTapLocation = .cghidEventTap) {
    noteOwnInjection()
    post(tap: tap)
  }
}

/// When this helper last posted a synthetic event to the shared HID stream.
/// Every `.cghidEventTap` post updates it — see noteOwnInjection.
var lastOwnInjection = Date.distantPast

/// Call immediately before any post to `.cghidEventTap`. Posts to a specific pid
/// do not need it: they never reach the HID stream and so cannot be mistaken for
/// a person.
func noteOwnInjection() { lastOwnInjection = Date() }

/// Was a PERSON at the keyboard within the last `window` seconds?
///
/// Not the same question as secondsSinceUserInput, and deliberately a separate
/// function rather than a change to it: that one answers "is anything moving",
/// counts our own events on purpose, and is used to decide what NOT to do (never
/// fight the user for focus) — being fooled by our own event costs one unreturned
/// focus, the safe side of its trade-off. This one gates an action we take *on*
/// the user's window, so being fooled by our own event costs the feature.
///
/// It cannot be answered by picking a different event store, either. Our clicks
/// go out through `.cghidEventTap`, which feeds hidSystemState with exactly the
/// event types a real hand produces — indistinguishable by source or type. The
/// only thing that CAN tell them apart is our own record of what we sent, so the
/// test is: real input newer than our last injection.
func humanActiveRecently(window: Double = 1.2) -> Bool {
  let types: [CGEventType] = [
    .keyDown, .keyUp, .flagsChanged,
    .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
    .otherMouseDown, .otherMouseUp,
    .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
    .scrollWheel,
  ]
  let since =
    types
    .compactMap { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }
    .min() ?? Double.greatestFiniteMagnitude
  guard since < window else { return false }
  // Something happened recently. Ours, or theirs? Ours only if we injected at or
  // after that moment; the 0.25s cushion covers the lag between posting and the
  // counter reflecting it. When in doubt this errs toward "a person is here",
  // which costs a refused read rather than a moved window under someone's hand.
  let inputAt = Date().addingTimeInterval(-since)
  return inputAt > lastOwnInjection.addingTimeInterval(0.25)
}

func seamReachByMoving(_ seam: AXUIElement, hostPid: pid_t) throws -> SeamDescent {
  // The user's pointer might be ON this window. Moving it out from under them is
  // the same class of harm the HID interference guard exists for.
  guard !humanActiveRecently() else {
    throw HelperError(
      "interference_aborted: reach:\"move_window\" briefly moves the app's window, and "
        + "someone is using the machine right now. Retry when it is idle, or read without "
        + "reach.")
  }
  guard let winRef = axAttr(seam, kAXWindowAttribute as String) else {
    return .blocked("the container reports no window to move")
  }
  let win = winRef as! AXUIElement
  guard let wf = elementFrame(win), let sf = elementFrame(seam) else {
    return .blocked("the container or its window has no readable frame")
  }
  let sys = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(sys, 2.0)
  func probeAtCurrent() -> SeamDescent? {
    guard let f = elementFrame(seam) else { return nil }
    var hit: AXUIElement?
    guard
      AXUIElementCopyElementAtPosition(sys, Float(f.midX), Float(f.midY), &hit) == .success,
      let h = hit
    else { return nil }
    if case let .attached(root, owner) = seamJudge(h, seam: seam, seamFrame: f, hostPid: hostPid) {
      return .attached(root: root, owner: owner)
    }
    return nil
  }
  // 1. Raise only. If the window is already reachable at its own position, no
  //    movement is needed at all.
  AXUIElementPerformAction(win, "AXRaise" as CFString)
  usleep(350_000)
  if let got = probeAtCurrent() { return got }
  // 2. Park at an uncovered point, probe, restore. Try a few points: whether the
  //    parked window really ends up on top is not predictable from a snapshot,
  //    so each attempt is CHECKED against the window server rather than assumed.
  let candidates = seamFreePoints(excluding: hostPid)
  guard !candidates.isEmpty else {
    return .blocked(
      "every screen point is covered by other windows, so there is nowhere to park the "
        + "window for a system-wide hit test")
  }
  let seamOffset = CGPoint(x: sf.midX - wf.minX, y: sf.midY - wf.minY)
  let orig = wf.origin
  // Registered BEFORE the first move: if anything below throws or returns early,
  // the user's window still goes back. Verified and retried — see setWindowOrigin.
  defer { setWindowOrigin(win, to: orig) }
  var lastWhy = "the hit test could not get in with the window parked clear"
  for free in candidates {
    var park = CGPoint(x: free.x - seamOffset.x, y: free.y - seamOffset.y)
    // Clamp so the whole window still fits on the display holding the probe
    // point. Ask for an origin that would hang off the edge and the window server
    // puts it somewhere else entirely — the verified write then fails and this
    // reports "could not move" when the real fault was our arithmetic. (Measured:
    // a seam near the window's bottom pushes the origin above the menu bar.)
    var displays = [CGDirectDisplayID](repeating: 0, count: 8)
    var dcount: UInt32 = 0
    CGGetActiveDisplayList(8, &displays, &dcount)
    for i in 0..<Int(dcount) {
      let b = CGDisplayBounds(displays[i])
      guard b.contains(free) else { continue }
      let top = displayUsableTop(b)
      park.x = min(max(park.x, b.minX), max(b.minX, b.maxX - wf.width))
      park.y = min(max(park.y, top), max(top, b.maxY - wf.height))
      break
    }
    guard setWindowOrigin(win, to: park, exact: false) else {
      lastWhy = "the window server did not move the window to the probe position"
      continue
    }
    usleep(650_000)  // let the move settle before hit tests are taken at the new spot
    // A system-wide hit test answers for whatever is TOPMOST at the point, so a
    // window that landed under something else would silently hand back another
    // app's element. Ask the window server who is actually on top there first.
    guard let seamNow = elementFrame(seam) else {
      lastWhy = "the container stopped reporting a frame while the window was parked"
      continue
    }
    let mid = CGPoint(x: seamNow.midX, y: seamNow.midY)
    guard topAppWindow(hostPid, at: mid) != nil, !pointIsCovered(mid, by: hostPid) else {
      lastWhy = "another window covered the container at the probe position"
      continue
    }
    if let got = probeAtCurrent() { return got }
    lastWhy = "the hit test could not get in with the window parked clear"
  }
  return .blocked("the container has a size but publishes no children, and " + lastWhy)
}

struct QueryOpts {
  var maxNodes = 200
  /// No single container may eat the whole budget. Without this, one 99-row list
  /// consumes the result and the composer at the other end of the window never
  /// gets a ref — the exact failure the container scope exists to fix, arriving
  /// by a different road.
  var maxPerContainer = 50
  var maxDepth = 40
  var maxTextPerNode = 200
  var maxLooseTexts = 40
  var fields = "compact"
  var roleFilter: Set<String>? = nil
  var textFilter: String? = nil
  var actionableOnly = true
  var focusedOnly = false
  var visibleOnly = false
  var skipWebAreas = false
  var includeMenubar = false
  /// Hit-test probes into seams per query. Each costs one AX round-trip on a
  /// container that already answered "no children", so the cap is small — it
  /// bounds waste on ordinary empty furniture, not on real seams (a window
  /// rarely has more than one embedded panel).
  var maxSeamProbes = 4
}

struct QueryState {
  var nodes: [[String: Any]?] = []
  /// Per-slot: is this node merely a text surface, and what does it read? Kept
  /// alongside `nodes` so a selectable row can absorb its own cells after they
  /// have been walked (their content is the row's label, not five extra targets).
  var meta: [(textLike: Bool, text: String)] = []
  var emitted = 0  // budget counts what the caller RECEIVES, not slots we reserved
  var visited = 0
  var truncated = false
  var webAreasSkipped = 0
  var looseDropped = 0
  var containers: [String: [String: Any]] = [:]  // ref -> {role, name, count}
  var perContainer: [String: Int] = [:]
  var elided: [String: Int] = [:]
  /// Seam bookkeeping. Attempts are counted so the per-query cap holds; blocked
  /// seams keep their element so the move-window pass can come back for them.
  var seamProbes = 0
  var seamsAttached = 0
  var seamsBlocked: [(ref: String, el: AXUIElement, frame: CGRect, role: String, why: String)] = []
}

func nodeName(_ el: AXUIElement) -> String? {
  for k in [kAXTitleAttribute as String, kAXDescriptionAttribute as String, "AXPlaceholderValue"] {
    if let s = axString(el, k), !s.trimmingCharacters(in: .whitespaces).isEmpty { return s }
  }
  return nil
}

/// 同一条 title > description > placeholder 规则，读的是已经批到手的值。
func nodeName(from b: AXBatch) -> String? {
  for k in [kAXTitleAttribute as String, kAXDescriptionAttribute as String, "AXPlaceholderValue"] {
    if let s = b.string(k), !s.trimmingCharacters(in: .whitespaces).isEmpty { return s }
  }
  return nil
}

/// `batch` 是这个元素的一次批读（NODE_BATCH_ATTRS），描述只从它取值，不再逐个 IPC；
/// `windowFrame` 是走树时从最近的 AXWindow 节点带下来的窗口 frame，给 visible 用。
func describeNode(
  _ el: AXUIElement, pid: pid_t, role: String, cap: NodeCapability, text: [String],
  opts: QueryOpts, batch b: AXBatch, windowFrame: CGRect? = nil
) -> [String: Any] {
  var d: [String: Any] = ["ref": refs.register(el, pid: pid), "role": role]
  // Registration is under the pid the user ASKED about (the host app), because
  // that is the pid every boundary gate — consent, takeover lock, destructive
  // confirm — is keyed on; a seam-attached node registered under its renderer
  // pid would slip past a lock the user put on the host. The fact of the other
  // process stays visible: ownership and identity are separately queryable.
  let realPid = elementPid(el)
  if realPid != 0, realPid != pid { d["ownerPid"] = Int(realPid) }
  if let sub = b.string(kAXSubroleAttribute as String), !BORING_SUBROLES.contains(sub) {
    d["subrole"] = sub
  }
  if let n = nodeName(from: b) { d["name"] = String(n.prefix(opts.maxTextPerNode)) }
  // The accessible DESCRIPTION is what a screen reader would say, and for icon
  // controls it is the only human-readable label there is: Calculator's keys are
  // titled "7" and described "seven". Keeping only the title loses the word people
  // actually search by.
  if let desc = b.string(kAXDescriptionAttribute as String), !desc.isEmpty,
    desc != (d["name"] as? String)
  {
    d["desc"] = String(desc.prefix(opts.maxTextPerNode))
  }
  if let v = b.string(kAXValueAttribute as String), !v.isEmpty {
    d["value"] = String(v.prefix(opts.fields == "compact" ? 120 : 400))
  }
  let folded = text.joined(separator: " | ")
  if !folded.isEmpty, folded != (d["name"] as? String), folded != (d["value"] as? String) {
    d["text"] = String(folded.prefix(opts.maxTextPerNode))
  }
  if b.bool(kAXEnabledAttribute as String) == false { d["disabled"] = true }
  if b.bool(kAXFocusedAttribute as String) == true { d["focused"] = true }
  if cap.selectable, b.bool(kAXSelectedAttribute as String) == true { d["selected"] = true }
  if cap.editable { d["editable"] = true }
  let notable = opts.fields == "full" ? cap.actions : cap.actions.filter { !BORING_ACTIONS.contains($0) }
  if !notable.isEmpty { d["actions"] = notable.map { $0.replacingOccurrences(of: "AX", with: "") } }
  if opts.fields != "compact" || opts.visibleOnly {
    let f = b.frame
    if let f {
      d["frame"] = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
    }
    // The honest answer to "can I point at this": not the AX frame, the part of it
    // that survives clipping to the window and to a display.
    if let f, let v = visibleRect(el, frame: f, windowFrame: windowFrame) {
      d["visible"] = [Int(v.minX), Int(v.minY), Int(v.width), Int(v.height)]
    } else {
      d["offscreen"] = true
    }
  }
  return d
}

func passesFilter(_ d: [String: Any], role: String, opts: QueryOpts) -> Bool {
  if let rf = opts.roleFilter, !rf.contains(role) { return false }
  if opts.focusedOnly, (d["focused"] as? Bool) != true { return false }
  if opts.visibleOnly, d["visible"] == nil { return false }
  if let q = opts.textFilter?.lowercased(), !q.isEmpty {
    let hay = [d["name"], d["desc"], d["value"], d["text"]].compactMap { $0 as? String }
      .joined(separator: " ").lowercased()
    if !hay.contains(q) { return false }
  }
  return true
}

/// Returns the text of this subtree that no node inside it claimed.
@discardableResult
/// `windowFrame`：最近一个 AXWindow 祖先的 frame，走到窗口节点时取一次、往下传，
/// 给 fields:"frames" 的 visible 裁剪用；容器作用域的读取没有它，退回逐节点上溯。
func queryWalk(
  _ el: AXUIElement, pid: pid_t, depth: Int, container: String?, opts: QueryOpts,
  state: inout QueryState, windowFrame: CGRect? = nil
) -> [String] {
  if state.truncated { return [] }
  state.visited += 1
  if state.emitted >= opts.maxNodes || state.visited > max(20000, opts.maxNodes * 40) {
    state.truncated = true
    return []
  }
  if depth > opts.maxDepth { return [] }
  // 先批第一档：role、子树、正文（见 AXBatch.fetch 上为什么分两档）。
  var b = AXBatch(el, NODE_BATCH_TIER1)
  guard let role = b.string(kAXRoleAttribute as String) else { return [] }
  if role == "AXWebArea" && opts.skipWebAreas {
    state.webAreasSkipped += 1
    return []
  }
  if role == "AXMenuBar" && !opts.includeMenubar { return [] }

  if TEXT_ROLES.contains(role) {
    if let v = b.string(kAXValueAttribute as String) ?? b.string(kAXTitleAttribute as String),
      !v.trimmingCharacters(in: .whitespaces).isEmpty
    {
      return [v]
    }
    return []
  }

  var childContainer = container
  if CONTAINER_ROLES.contains(role) {
    let ref = refs.register(el, pid: pid)
    childContainer = ref
    if state.containers[ref] == nil {
      b.fetch(el, NODE_BATCH_TIER2)
      state.containers[ref] = [
        "ref": ref, "role": role, "name": nodeName(from: b) ?? "", "nodes": 0,
      ]
    }
  }
  var windowFrame = windowFrame
  if role == (kAXWindowRole as String) {
    b.fetch(el, NODE_BATCH_TIER2)
    if let f = b.frame { windowFrame = f }
  }

  var children = b.elements(kAXChildrenAttribute as String)
  // A sizeable container that answers "no children" is the cross-process seam
  // shape (see MARK: cross-process seams). Probe it — every time, uncached: the
  // probe's availability flips on the same app within minutes, so a remembered
  // verdict is wrong in both directions (a cached "no" pays the fallback for
  // nothing; a cached "yes" silently hands back the menu bar as a result).
  if children.isEmpty, state.seamProbes < opts.maxSeamProbes,
    SEAM_PROBE_ROLES.contains(role), !(role == "AXWebArea" && opts.skipWebAreas),
    let sf = { b.fetch(el, NODE_BATCH_TIER2); return b.frame }(), sf.width >= 80, sf.height >= 80
  {
    state.seamProbes += 1
    let ref = refs.register(el, pid: pid)
    switch seamProbe(el, frame: sf, hostPid: pid) {
    case .attached(let root, let owner):
      children = [root]
      childContainer = ref
      var entry =
        state.containers[ref]
        ?? ["ref": ref, "role": role, "name": nodeName(from: b) ?? "", "nodes": 0]
      // Attached subtrees must say so — a result that pretends the walk found
      // this on its own would hide both the mechanism and its cost from whoever
      // debugs it next.
      entry["seam"] = "hit_test"
      if owner != pid { entry["ownerPid"] = Int(owner) }
      state.containers[ref] = entry
      state.seamsAttached += 1
    case .blocked(let why):
      state.seamsBlocked.append((ref: ref, el: el, frame: sf, role: role, why: why))
    }
  }

  let cap = capability(el, role: role, batch: b)
  let isNode = cap.isActionable || !opts.actionableOnly
  // A window, a scroll area or a table is structure: it is addressable (a window
  // can be raised) but it is not the LABEL of everything inside it. Without this
  // the outermost node swallows the whole window's text and every row's caption
  // arrives twice.
  let claimsText = !CONTAINER_ROLES.contains(role)
  var slot = -1
  if isNode {
    slot = state.nodes.count
    state.nodes.append(nil)  // hold the position; depth-first order stays readable
    state.meta.append((false, ""))
  }
  let firstDescendantSlot = state.nodes.count
  var childText: [String] = []
  for child in children {
    childText += queryWalk(
      child, pid: pid, depth: depth + 1, container: childContainer, opts: opts, state: &state,
      windowFrame: windowFrame)
  }
  guard isNode else { return childText }

  // A selectable row IS the target; the text fields AppKit puts inside it are its
  // columns. Absorb them: one addressable line that reads like the row looks,
  // instead of a row with no label next to cells that select nothing.
  if cap.selectable && firstDescendantSlot < state.nodes.count {
    for i in firstDescendantSlot..<state.nodes.count where state.meta[i].textLike {
      if state.nodes[i] != nil, !(state.nodes[i]!.isEmpty) {
        state.nodes[i] = [:]
        state.emitted -= 1
        if let c = container { state.perContainer[c] = max(0, (state.perContainer[c] ?? 1) - 1) }
      }
      if !state.meta[i].text.isEmpty { childText.append(state.meta[i].text) }
      state.meta[i].textLike = false
    }
  }

  b.fetch(el, NODE_BATCH_TIER2)  // 到这里才确定要描述它
  let d = describeNode(
    el, pid: pid, role: role, cap: cap, text: claimsText ? childText : [], opts: opts,
    batch: b, windowFrame: windowFrame)
  if passesFilter(d, role: role, opts: opts) {
    // The budget is also checked HERE, not only on the way in: a node reserved its
    // slot before walking its children, so an entry-only check overshoots by the
    // depth of the tree.
    if state.emitted >= opts.maxNodes {
      state.truncated = true
      state.nodes[slot] = [:]
      return claimsText ? [] : childText
    }
    let owner = container  // the container this node sits IN, not one it opens
    if let c = owner, (state.perContainer[c] ?? 0) >= opts.maxPerContainer {
      // Over quota: the node is real and reachable, just not spent here. Say so in
      // `containers` so the caller can scope to it instead of guessing.
      state.elided[c] = (state.elided[c] ?? 0) + 1
      state.nodes[slot] = [:]
      return claimsText ? [] : childText
    }
    state.nodes[slot] = d
    state.emitted += 1
    state.meta[slot] = (
      cap.textLike, [d["name"], d["value"], d["text"]].compactMap { $0 as? String }.joined(separator: " ")
    )
    if let c = owner {
      state.perContainer[c] = (state.perContainer[c] ?? 0) + 1
      if var entry = state.containers[c] {
        entry["nodes"] = ((entry["nodes"] as? Int) ?? 0) + 1
        state.containers[c] = entry
      }
    }
    return claimsText ? [] : childText
  }
  // filtered out: it claims nothing, so its text keeps travelling upward
  state.nodes[slot] = [:]
  state.meta[slot] = (false, "")
  return childText
}

/// A modal sheet or popover is the one thing that makes every other node in the
/// window unusable — the desktop twin of agent-in-chrome's activeDialog.
func findActiveSheet(_ roots: [AXUIElement], pid: pid_t) -> [String: Any]? {
  for root in roots {
    for child in axChildren(root) {
      let role = axString(child, kAXRoleAttribute as String) ?? ""
      let sub = axString(child, kAXSubroleAttribute as String) ?? ""
      if role == "AXSheet" || role == "AXPopover" || sub == "AXDialog" || sub == "AXSystemDialog" {
        var d: [String: Any] = ["ref": refs.register(child, pid: pid), "role": role]
        if !sub.isEmpty { d["subrole"] = sub }
        if let n = nodeName(child) { d["name"] = n }
        return d
      }
    }
  }
  return nil
}

var lastQuerySignatures: [pid_t: Set<String>] = [:]

/// Waiting is a query that keeps asking. Folding it in (rather than shipping
/// wait_for / wait_stable as separate tools) means the condition is expressed in
/// the SAME filter language as the look that follows it — the old pair had their
/// own matching rules, so "wait for X then act on X" was two different X's.
// MARK: - waiting by notification, not by polling
//
// Polling a whole accessibility tree every 250ms to find out whether anything
// changed is both slow and expensive: it costs a full walk per tick, and it still
// misses anything that comes and goes between ticks (a context menu queried a
// second time is already gone). The accessibility API has the other half of the
// contract — AXObserver — and it is public. Subscribe, sleep, and look only when
// the app says something happened.
//
// The safety poll stays: not every app posts notifications for everything, and a
// wait that hangs because an app is quiet would be a worse bug than a wasted read.
var axNotificationFired = false

/// Distinct from the overlay's observer callback (which re-positions a lock's
/// chrome): this one only has to answer "did anything happen", so it carries no
/// state and does no work in the callback.
func axChangeCallback(
  _ observer: AXObserver, _ element: AXUIElement, _ notification: CFString,
  _ refcon: UnsafeMutableRawPointer?
) {
  axNotificationFired = true
}

let WATCHED_NOTIFICATIONS: [String] = [
  kAXCreatedNotification as String,
  kAXWindowCreatedNotification as String,
  kAXUIElementDestroyedNotification as String,
  kAXValueChangedNotification as String,
  kAXTitleChangedNotification as String,
  kAXFocusedUIElementChangedNotification as String,
  kAXFocusedWindowChangedNotification as String,
  kAXSelectedChildrenChangedNotification as String,
  kAXRowCountChangedNotification as String,
  kAXMenuOpenedNotification as String,
  kAXSheetCreatedNotification as String,
  kAXWindowMiniaturizedNotification as String,
  kAXWindowDeminiaturizedNotification as String,
]

/// Subscribe to an app's change notifications for the life of one wait.
/// Registration failures are ignored on purpose: apps implement wildly different
/// subsets, and a missing notification means "fall back to the poll", not "fail".
final class ChangeWatch {
  private var observer: AXObserver?
  init(pid: pid_t) {
    var obs: AXObserver?
    guard AXObserverCreate(pid, axChangeCallback, &obs) == .success, let o = obs else { return }
    observer = o
    let axApp = AXUIElementCreateApplication(pid)
    for n in WATCHED_NOTIFICATIONS {
      AXObserverAddNotification(o, axApp, n as CFString, nil)
    }
    for w in allAXWindows(axApp) {
      for n in WATCHED_NOTIFICATIONS {
        AXObserverAddNotification(o, w, n as CFString, nil)
      }
    }
    CFRunLoopAddSource(
      CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(o), .defaultMode)
  }
  /// Wait up to `seconds` for the app to say something changed. Returns true if a
  /// notification woke us, false if the time simply passed.
  func wait(_ seconds: Double) -> Bool {
    axNotificationFired = false
    guard observer != nil else {
      usleep(UInt32(seconds * 1_000_000))
      return false
    }
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
      CFRunLoopRunInMode(.defaultMode, 0.05, true)
      if axNotificationFired { return true }
    }
    return false
  }
  deinit {
    if let o = observer {
      CFRunLoopRemoveSource(
        CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(o), .defaultMode)
    }
  }
}

func cmdQueryUntil(_ params: [String: Any]) throws -> [String: Any] {
  guard let until = params["until"] as? [String: Any] ?? (params["until"] as? String).map({ ["mode": $0] })
  else { return try cmdQueryOnce(params) }
  let mode = (until["mode"] as? String) ?? "appear"
  let timeout = Double((until["timeout_ms"] as? Int) ?? 5000) / 1000.0
  let deadline = Date().addingTimeInterval(timeout)
  let watch = ChangeWatch(pid: (try? resolveAppUnrecorded(params))?.processIdentifier ?? -1)
  var last: [String: Any] = [:]
  var lastSig: Set<String>? = nil
  var attempts = 0
  var wokeOn = "first-look"
  // A window that is not there YET is the normal opening state of `appear` — the
  // app is still launching — so a look that found no window may not kill the wait
  // on the spot. Remember it instead and keep looking; how the wait ENDS is what
  // depends on the mode.
  var noWindow: String? = nil
  while true {
    attempts += 1
    var r: [String: Any]
    do {
      r = try cmdQueryOnce(params)
      noWindow = nil
    } catch let e as HelperError where isNoWindowFailure(e.message) {
      noWindow = e.message
      r = [
        "nodes": [[String: Any]](),
        "stats": ["visited": 0, "emitted": 0, "truncated": false, "complete": false]
          as [String: Any],
      ]
      if let target = try? resolveAppUnrecorded(params) { r["app"] = appInfo(target) }
    }
    last = r
    let nodes = (r["nodes"] as? [[String: Any]]) ?? []
    var texts = (r["texts"] as? [String]) ?? []
    // Loose text is NOT filtered (it belongs to no node), so counting it as a hit
    // makes every `appear` succeed on the first look — the window always says
    // something. When the caller named the thing they are waiting for, only that
    // counts; with no filter at all, any content means the UI exists.
    if let q = ((params["filter"] as? [String: Any])?["text"] as? String)?.lowercased(), !q.isEmpty {
      texts = texts.filter { $0.lowercased().contains(q) }
    }
    switch mode {
    case "appear":
      if !nodes.isEmpty || !texts.isEmpty {
        var out = r
        out["until"] = [
          "mode": mode, "met": true, "attempts": attempts, "looks": attempts, "wokeOn": wokeOn,
        ]
        return out
      }
    case "disappear":
      if nodes.isEmpty && texts.isEmpty {
        var out = r
        // The one mode a missing window legitimately satisfies: waiting for
        // something to go away, and the whole window went away. Still say WHICH
        // of the two happened — "the row is gone" and "there is no window left to
        // look in" lead to very different next steps.
        if let n = noWindow { out["hint"] = n }
        out["until"] = [
          "mode": mode, "met": true, "attempts": attempts, "looks": attempts, "wokeOn": wokeOn,
        ]
        return out
      }
    case "stable":
      // Two identical looks at a tree that was never found is not stability, it is
      // the same nothing twice. Waiting on `stable` is how an agent decides the UI
      // settled, so this is the exact place a missing window becomes "done".
      if noWindow != nil {
        lastSig = nil
        break
      }
      let sig = Set(nodes.map { signature($0) }).union(texts)
      if let prev = lastSig, prev == sig {
        var out = r
        out["until"] = [
          "mode": mode, "met": true, "attempts": attempts, "looks": attempts, "wokeOn": wokeOn,
        ]
        return out
      }
      lastSig = sig
    default:
      throw HelperError("unknown until mode \"\(mode)\"; use appear | disappear | stable")
    }
    if Date() >= deadline { break }
    // Sleep until the app says something happened, or a second passes — whichever
    // comes first. `stable` is the exception: it is waiting for the ABSENCE of
    // change, so it keeps its own steady beat.
    let remaining = deadline.timeIntervalSinceNow
    if remaining <= 0 { break }
    if mode == "stable" {
      usleep(UInt32(min(0.25, remaining) * 1_000_000))
      wokeOn = "poll"
    } else {
      wokeOn = watch.wait(min(1.0, remaining)) ? "notification" : "poll"
    }
  }
  // The wait is over and the last look still found no window. For `appear` and
  // `stable` that is not "the condition did not hold" — there was nothing for it
  // to hold in, and met:false over an empty tree is the same lie one level up.
  if let n = noWindow {
    throw HelperError(
      "\(n) Waited \(Int(timeout * 1000))ms across \(attempts) look(s); no window ever appeared.")
  }
  var out = last
  out["until"] = [
    "mode": mode, "met": false, "attempts": attempts, "looks": attempts, "wokeOn": wokeOn,
    "note": "timed out after \(Int(timeout * 1000))ms — the result below is the last look, "
      + "not a match",
  ]
  return out
}

func cmdQueryOnce(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 2.0)

  var opts = QueryOpts()
  opts.maxNodes = (params["max"] as? Int) ?? 200
  opts.maxPerContainer =
    (params["max_per_container"] as? Int) ?? max(10, opts.maxNodes / 4)
  opts.maxDepth = (params["max_depth"] as? Int) ?? 40
  opts.fields = (params["fields"] as? String) ?? "compact"
  opts.maxLooseTexts = (params["max_texts"] as? Int) ?? 40
  if let f = params["filter"] as? [String: Any] {
    if let roles = f["roles"] as? [String], !roles.isEmpty {
      opts.roleFilter = Set(roles.map { $0.hasPrefix("AX") ? $0 : "AX" + $0 })
    }
    opts.textFilter = f["text"] as? String
    opts.actionableOnly = (f["actionable"] as? Bool) ?? true
    opts.focusedOnly = (f["focused"] as? Bool) ?? false
    opts.visibleOnly = (f["visible"] as? Bool) ?? false
  }
  let scope = (params["scope"] as? String) ?? "window"
  opts.includeMenubar = scope == "menubar"
  opts.skipWebAreas = BROWSER_BUNDLES.contains(app.bundleIdentifier ?? "")

  var roots: [AXUIElement] = []
  var windowTitle: String? = nil
  var scopedTo: String? = nil
  /// 应用通过 AX 交代过的全部窗口（不只是这次要读的 roots）。unlistedWindowRoots 要拿它
  /// 判「哪些窗口 AX 没交代」：只拿 roots 去比，默认 scope:"window" 下应用的第二扇文档
  /// 窗口就会被当成"没交代的"命中进来、并进结果——"默认只读焦点窗口"就不成立了。
  var axKnownWindows: [AXUIElement] = []
  /// No window could be resolved and the walk is starting from the application
  /// element instead. Whatever comes back from there is "nothing I could find",
  /// which must never be handed over in the same shape as "nothing is there".
  var noWindowRoot = false
  /// Why the window list came back empty, when the reason was the CHANNEL rather
  /// than the app. Decides which of two very different errors is thrown below.
  var windowLookupErr: AXError? = nil

  if let containerRef = params["container"] as? String {
    // No silent fall-back to the whole window: a container that cannot be honoured
    // is a wrong assumption, and answering with 10x the payload hides it.
    guard let (el, cpid) = try refs.lookup(containerRef) else {
      throw HelperError(
        "stale_ref: \(containerRef) was never issued by this helper — query first, then pass "
          + "a ref from its `containers` or `nodes`.")
    }
    guard cpid == pid else {
      throw HelperError("container \(containerRef) belongs to pid \(cpid), not \(pid)")
    }
    roots = [el]
    scopedTo = containerRef
  } else if scope == "app" {
    // "app" means every window — not the application element. Walking that element
    // only reaches windows the app also lists in AXChildren, and two measured apps
    // (WeCom com.tencent.WeWorkMac, WeChat com.tencent.xinWeChat, 2026-09-01) list
    // them neither there nor in AXWindows while answering AXFocusedWindow with a
    // live window: the walk emitted nothing and reported complete:true, seconds
    // before the default scope returned the whole tree for the same app.
    // allAXWindows already unions focused/main/AXWindows precisely because
    // AXWindows cannot be trusted on its own — going around it was the bug.
    let checked = allAXWindowsChecked(axApp)
    let all = checked.windows
    windowLookupErr = checked.transportErr
    axKnownWindows = all
    roots = all.isEmpty ? [axApp] : all
    noWindowRoot = all.isEmpty
    // One window: name it, like the window scope does. `window: null` next to an
    // empty tree was the most misleading cell in that result.
    if all.count == 1 { windowTitle = axString(all[0], kAXTitleAttribute as String) }
  } else if scope == "menubar" {
    guard let mb = axAttr(axApp, kAXMenuBarAttribute as String) else {
      throw HelperError("application has no menu bar")
    }
    roots = [(mb as! AXUIElement)]
  } else {
    let checked = allAXWindowsChecked(axApp)
    let all = checked.windows
    windowLookupErr = checked.transportErr
    axKnownWindows = all
    if let idx = params["window"] as? Int {
      guard idx >= 0 && idx < all.count else {
        throw HelperError("window index \(idx) out of range (\(all.count) windows)")
      }
      roots = [all[idx]]
    } else if let q = (params["window"] as? String)?.lowercased() {
      guard
        let hit = all.first(where: {
          axString($0, kAXTitleAttribute as String)?.lowercased().contains(q) == true
        })
      else { throw HelperError("no window with title containing \"\(q)\"") }
      roots = [hit]
    } else if let first = all.first {
      roots = [first]
    } else {
      roots = [axApp]
      noWindowRoot = true
    }
    // Only a real window may name the result: the application element answers
    // AXTitle with the PROCESS name, which reads back as a window that does not
    // exist ("window": "aom-blindwindows" over an empty tree — measured).
    if !noWindowRoot {
      windowTitle = roots.first.flatMap { axString($0, kAXTitleAttribute as String) }
    }
  }

  // A dropdown, popover or results panel the app never published (see
  // unlistedWindowRoots). Skipped for menubar scope and for a container-scoped
  // read, where the caller named exactly what to look at.
  var attachedWindows: [[String: Any]] = []
  if scope != "menubar", params["container"] == nil {
    let covered = (axKnownWindows + roots).compactMap { elementFrame($0) }
    for extra in unlistedWindowRoots(pid: pid, covered: covered) {
      roots.append(extra.root)
      attachedWindows.append([
        "frame": [
          Int(extra.frame.minX), Int(extra.frame.minY),
          Int(extra.frame.width), Int(extra.frame.height),
        ],
        "via": "hit_test",
        "title": axString(extra.root, kAXTitleAttribute as String) ?? "",
      ])
    }
  }

  // Electron/Chromium apps expose their tree only once an assistive client asks,
  // and the FIRST enable after app launch takes 10-15s to populate (measured). A
  // later empty read on an app we have already read is a transient render state,
  // not a cold start — retrying 16x there cost 10.7s for nothing. So: the long
  // retry only while the app is still cold.
  var isChromiumApp = false
  if !opts.skipWebAreas {
    isChromiumApp =
      AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
      == .success
  }
  let cold = isChromiumApp && !warmApps.contains(pid)
  // 重试是给「窗口在屏、树还没填」的冷启动准备的。AX 一扇窗口都没交代、窗口服务器在当前
  // Space 上也没有它的窗口时（用户停在全屏 Space、应用停在别的桌面），再等也不会有东西
  // 渲染出来——实测（2026-09-03，Notion，用户在全屏 Claude）这样空等了 16×0.7s=10.6s 才报
  // no_windows。这种情况一次就够；窗口在屏而树为空的冷启动照旧重试。
  let nothingOnScreen =
    noWindowRoot && appWindows(pid, .optionOnScreenOnly).allSatisfy { $0.layer >= CHROME_WINDOW_LAYER }
  let attempts = (isChromiumApp && !nothingOnScreen) ? (cold ? 16 : 2) : 1

  // A selector answers a different question than a read, so it does not go
  // through the read's budget, folding or filters: it resolves, describes what it
  // resolved, and stops. (Running it through the walk would reintroduce exactly
  // the cap it exists to escape.)
  if let sel = params["selector"] as? String {
    let matched = try resolveSelector(sel, roots: roots)
    var nodes: [[String: Any]] = []
    for el in matched.prefix(opts.maxNodes) {
      let b = AXBatch(el, NODE_BATCH_ATTRS)
      let role = b.string(kAXRoleAttribute as String) ?? "?"
      let cap = capability(el, role: role, batch: b)
      var budget = 200
      let text = foldedText(el, budget: &budget)
      nodes.append(
        describeNode(
          el, pid: pid, role: role, cap: cap, text: text.isEmpty ? [] : [text], opts: opts,
          batch: b))
    }
    var out: [String: Any] = [
      "app": appInfo(app), "nodes": nodes, "selector": sel,
      "stats": ["matched": matched.count, "emitted": nodes.count, "complete": true],
    ]
    if let t = windowTitle { out["window"] = t }
    return out
  }

  var state = QueryState()
  var loose: [String] = []
  for attempt in 0..<attempts {
    if attempt > 0 {
      usleep(cold ? 700_000 : 250_000)
      AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    state = QueryState()
    loose = []
    for root in roots {
      loose += queryWalk(root, pid: pid, depth: 0, container: nil, opts: opts, state: &state)
    }
    if state.emitted > 0 || loose.count > 2 { break }
  }
  if state.emitted > 0 { warmApps.insert(pid) }

  // The move-window fallback for seams the zero-disturbance probe could not
  // enter. Opt-in only: a plain query promises to move nothing, and this moves
  // the app's window (briefly, restored after — the frontmost app is unchanged,
  // measured, but the flash is real). Capped at two seams; each costs ~1s.
  var movedWindow = false
  if (params["reach"] as? String) == "move_window", !state.seamsBlocked.isEmpty {
    var still: [(ref: String, el: AXUIElement, frame: CGRect, role: String, why: String)] = []
    for (i, blocked) in state.seamsBlocked.enumerated() {
      if i >= 2 || state.truncated {
        still.append(blocked)
        continue
      }
      switch try seamReachByMoving(blocked.el, hostPid: pid) {
      case .attached(let root, let owner):
        movedWindow = true
        var entry =
          state.containers[blocked.ref]
          ?? [
            "ref": blocked.ref, "role": blocked.role,
            "name": nodeName(blocked.el) ?? "", "nodes": 0,
          ]
        entry["seam"] = "move_window"
        if owner != pid { entry["ownerPid"] = Int(owner) }
        state.containers[blocked.ref] = entry
        state.seamsAttached += 1
        _ = queryWalk(
          root, pid: pid, depth: 1, container: blocked.ref, opts: opts, state: &state)
      case .blocked(let why):
        still.append((blocked.ref, blocked.el, blocked.frame, blocked.role, why))
      }
    }
    state.seamsBlocked = still
  }
  let nodes = state.nodes.compactMap { $0 }.filter { !$0.isEmpty }
  var texts = Array(loose.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty })
  let droppedTexts = max(0, texts.count - opts.maxLooseTexts)
  if texts.count > opts.maxLooseTexts { texts = Array(texts.prefix(opts.maxLooseTexts)) }

  var noWindowHint: String? = nil
  // Nothing found, and nothing to look inside. Two very different facts arrive
  // here — "I could not find this app's window" and "this app has no window" —
  // and the accessibility tree cannot tell them apart, because it is the thing
  // that might be wrong. The window server is the independent witness.
  if noWindowRoot && nodes.isEmpty && texts.isEmpty, !attachedWindows.isEmpty {
    // Going around the tree WORKED — we are holding a window — and still nothing
    // came out of it. That is neither "no windows" (we have one) nor "this app
    // has no UI". Clearing noWindowRoot here instead would swallow the report in
    // exactly the case that needs it most: an Electron/Chromium app in its first
    // 10-15s answers all three window attributes with nothing, hit-tests fine
    // (the window is on screen), and has an empty subtree — the shape that
    // started this whole investigation. A hint rather than a throw, because a
    // `filter` that matched nothing is an honest empty and this code cannot tell
    // the two apart. The invariant is not "must error"; it is that an empty
    // result never travels without the reason it is empty.
    noWindowHint =
      "this app publishes no window through AXFocusedWindow, AXMainWindow or AXWindows; "
      + "\(attachedWindows.count) was reached by hit test anyway (see `attachedWindows`) and "
      + "NOTHING CAME BACK OUT OF IT. That is a failed read, not an empty window: either the "
      + "tree has not populated yet (Electron/Chromium apps take 10-15s on the first read), or "
      + "`filter` matched nothing. Retry without the filter, then look another way — "
      + "desktop_screenshot plus desktop_pointer coordinates, or desktop_ax on that frame."
  } else if noWindowRoot && nodes.isEmpty && texts.isEmpty {
    let visible = appRealWindows(pid)
    let name = app.localizedName ?? "pid \(pid)"
    let env = envSnapshotText(pid: pid, name: app.localizedName)

    // BEFORE blaming the app, rule out the two things that make EVERY app on the
    // machine read as empty. Both were diagnosed the hard way: the session check
    // after a locked screen emptied the whole tree mid-run (2026-08-31), and the
    // transport check after thirteen suites went red at once on a machine running
    // two test runs against the same fixtures (2026-09-01) and went green again,
    // unchanged, minutes later. In both cases the message said the app hides its
    // own windows — a structural claim, on evidence that supported nothing of the
    // kind, and it sent the investigation into the code for hours.
    let s = sessionState()
    if s.axUnusable {
      throw HelperError(
        "\(AX_SESSION_PREFIX) nothing can be read from the accessibility tree right now: "
          + "\(s.reason ?? "this session is not serving UI"). This is NOT about \(name) — while "
          + "this holds, every app on the machine reads as empty and screenshots of its windows "
          + "fail. Wait for the session to come back (desktop_health reports `axUsable`), then "
          + "retry.\(env)")
    }
    if let e = windowLookupErr {
      throw HelperError(
        "\(AX_UNRESPONSIVE_PREFIX) \(name) did not answer the window attributes: "
          + "\(axErrName(e)). The window server \(visible.isEmpty ? "has no window for it either" : "still lists \(visible.count) window(s) for it"), so this is a "
          + "FAILED READ, not a description of the app — an app mid-launch, an app whose main "
          + "thread is blocked, or a machine under enough load to blow the 2s accessibility "
          + "messaging timeout all land here, and all of them clear on their own. Retry, or wait "
          + "with until:{mode:\"appear\"}. If it never clears, the app's accessibility server is "
          + "genuinely wedged and only relaunching it helps.\(env)")
    }

    if !visible.isEmpty {
      // It is on screen and the tree will not admit it. Handing back an empty
      // success here is what made a live WeChat window read as an app with no UI.
      // Reaching this line now means something it did not used to mean: the app
      // ANSWERED, and answered that it has no windows. That is what makes the
      // structural claim below fair to state.
      throw HelperError(
        "\(NO_WINDOWS_PREFIX) \(name) has \(visible.count) window(s) "
          + "that the window server knows about (on screen, or on another Space), but exposes "
          + "none of them through AXFocusedWindow, AXMainWindow or "
          + "AXWindows, and its application element has nothing under it. NOTHING WAS READ — this "
          + "is not an empty window, it is an app whose accessibility tree hides its own windows. "
          + "(The app answered those attributes; it did not time out, and the screen is not "
          + "locked — both were checked first.) "
          + "Look at it another way: desktop_screenshot plus desktop_pointer coordinates, "
          + "scope:\"menubar\", or desktop_ax to read the elements directly. Document apps "
          + "that are restoring or syncing (Notes during iCloud sync, measured 2026-09-02) sit "
          + "like this until a window is made: scope:\"menubar\" usually has a \"File > New …\" "
          + "item, and desktop_do on it opens one — that action takes the foreground (measured "
          + "+0.23–0.32s), which the guard hands back; the result says whether it did.\(env)")
    }
    // Nothing in the tree and nothing on screen: the app really has nothing open.
    // That is a legitimate answer — an overlay that was torn down, a document app
    // with every window closed — so it stays a success, and says which it is.
    noWindowHint =
      "this app has no window at all right now — the window server has none for it either, on "
      + "this Space or any other, so this is an app with nothing open, not a failed read. Open "
      + "one with desktop_app {op:\"open\"} or wait for one with until:{mode:\"appear\"}; an app "
      + "that is already running and still makes none (document apps restoring or syncing do "
      + "this) usually has \"File > New …\" under scope:\"menubar\" — desktop_do on that item "
      + "makes the window."
  }

  var out: [String: Any] = [
    "app": appInfo(app),
    "nodes": nodes,
    "stats": [
      "visited": state.visited, "emitted": nodes.count, "truncated": state.truncated,
      "textsDropped": droppedTexts,
      // When the walk stopped early, every count here is a LOWER BOUND — saying so
      // is the difference between "that is all there is" and "that is all I looked at".
      "complete": !state.truncated,
    ],
  ]
  if let h = noWindowHint { out["hint"] = h }
  if !texts.isEmpty { out["texts"] = texts }
  if let t = windowTitle { out["window"] = t }
  if let s = scopedTo { out["scopedTo"] = s }
  let containers = state.containers.values
    .map { entry -> [String: Any] in
      var e = entry
      if let ref = e["ref"] as? String, let n = state.elided[ref], n > 0 { e["elided"] = n }
      return e
    }
    .filter {
      (($0["nodes"] as? Int) ?? 0) >= 3 || ($0["elided"] as? Int) != nil || $0["seam"] != nil
    }
    .sorted {
      let a = (($0["nodes"] as? Int) ?? 0) + (($0["elided"] as? Int) ?? 0)
      let b = (($1["nodes"] as? Int) ?? 0) + (($1["elided"] as? Int) ?? 0)
      return a > b
    }
    .prefix(8)
  if !containers.isEmpty { out["containers"] = Array(containers) }
  // Say so when part of the answer came from a window the app does not publish:
  // it is the difference between "this is the app's tree" and "this is the app's
  // tree plus a panel I had to go around the tree to find".
  if !attachedWindows.isEmpty { out["attachedWindows"] = attachedWindows }
  if let sheet = findActiveSheet(roots, pid: pid) { out["activeSheet"] = sheet }
  if movedWindow { out["reach"] = "move_window" }
  if !state.elided.isEmpty {
    let total = state.elided.values.reduce(0, +)
    out["elided"] = total
    out["hint"] =
      "\(total) node(s) were left out to keep one container from spending the whole budget — "
      + "they are listed in `containers` as `elided`. Query again with `container` set to that "
      + "ref to get them (that is the cheap move; raising `max` is not)."
  }
  if state.truncated {
    out["hint"] =
      "budget reached — the nodes left out have NO ref and cannot be acted on (they are not "
      + "absent). Narrow the scope instead of guessing: pass `container` with a ref from "
      + "`containers`, or filter by roles/text."
  }
  // Blocked seams: a container with a real size that publishes no children AND
  // resisted the hit test. Reported only when it plausibly matters — the caller
  // asked to reach, or the container covers a fair share of its window — so
  // ordinary empty furniture does not dress every result in warnings. The report
  // deliberately does not claim the container is empty: this code cannot tell
  // "empty" from "unreadable", and claiming to know which is the exact lie this
  // whole shape exists to avoid. (After the elided/truncated hints, on purpose:
  // this one carries them along instead of being overwritten.)
  if !state.seamsBlocked.isEmpty {
    let reachAsked = (params["reach"] as? String) == "move_window"
    let worth = state.seamsBlocked.filter {
      if reachAsked { return true }
      // Cannot work out what "a fair share" would even be: say it rather than
      // sit on it. Being unable to place the seam in a window is itself odd.
      guard let winArea = seamWindowArea($0.el), winArea > 0 else { return true }
      return $0.frame.width * $0.frame.height >= winArea * 0.25
    }
    if !worth.isEmpty {
      out["seamsBlocked"] = worth.map { b -> [String: Any] in
        [
          "ref": b.ref, "role": b.role, "why": b.why,
          "frame": [Int(b.frame.minX), Int(b.frame.minY), Int(b.frame.width), Int(b.frame.height)],
        ]
      }
      let prior = (out["hint"] as? String).map { $0 + " ALSO: " } ?? ""
      out["hint"] =
        prior
        + (reachAsked
          ? "a container with a size publishes no children, and the hit test could not get in "
            + "even after moving the window. "
          : "a container with a size publishes no children, and the zero-disturbance hit test "
            + "could not get in — this is the cross-process embed shape (web panels in native "
            + "apps), where the subtree exists but is only reachable by hit-testing. Retry with "
            + "reach:\"move_window\" (briefly moves the window, restored after; the frontmost "
            + "app does not change). ")
        + "NOTHING behind it was read — an empty look inside it means \"could not read\", "
        + "not \"nothing there\". A background desktop_pointer click on the app's window "
        + "sometimes wakes its accessibility exposure; that costs a real click, so it is "
        + "your call, not this tool's."
    }
  }
  if state.webAreasSkipped > 0 {
    out["handoff"] = [
      "reason": "web content areas were skipped (\(state.webAreasSkipped))",
      "use": "agent-in-chrome browser_* tools for anything inside the page",
    ]
  }
  if (params["diff"] as? Bool) == true {
    let sigs = Set(nodes.map { signature($0) })
    let prev = lastQuerySignatures[pid]
    lastQuerySignatures[pid] = sigs
    guard let prev = prev else {
      out["diff"] = ["baseline": true]
      return out
    }
    out.removeValue(forKey: "nodes")
    let added = nodes.filter { !prev.contains(signature($0)) }
    let removed = prev.subtracting(sigs)
    out["diff"] = [
      "added": added,
      "removed": Array(removed.prefix(40)).map {
        $0.split(separator: "\u{1}", omittingEmptySubsequences: false).joined(separator: " ")
          .trimmingCharacters(in: .whitespaces)
      },
      "unchanged": added.isEmpty && removed.isEmpty,
    ]
  } else {
    lastQuerySignatures[pid] = Set(nodes.map { signature($0) })
  }
  return out
}

// MARK: - do (AX action primitive)
//
// The AX channel, and ONLY the AX channel: no cursor, no activation, no HID. When
// there is no accessibility path this FAILS and says so, because the alternative
// costs something the caller may not be willing to pay (a visible window, the
// user's focus, a race with their mouse) and that is the caller's call to make,
// not a silent fallback's. desktop_pointer is the other channel, asked for by name.

func coerceAXValue(_ v: Any) throws -> CFTypeRef {
  if let s = v as? String {
    if s.hasPrefix("ref_") {
      guard let (el, _) = try refs.lookup(s) else { throw HelperError("stale_ref: \(s)") }
      return el
    }
    return s as CFTypeRef
  }
  if let b = v as? Bool { return (b ? kCFBooleanTrue : kCFBooleanFalse) as CFTypeRef }
  if let n = v as? NSNumber { return n as CFTypeRef }
  if let arr = v as? [Any] {
    if let strs = arr as? [String], strs.allSatisfy({ $0.hasPrefix("ref_") }) {
      var els: [AXUIElement] = []
      for s in strs {
        guard let (el, _) = try refs.lookup(s) else { throw HelperError("stale_ref: \(s)") }
        els.append(el)
      }
      return els as CFArray
    }
    let nums = arr.compactMap { ($0 as? NSNumber)?.doubleValue }
    if nums.count == 2 {
      var p = CGPoint(x: nums[0], y: nums[1])
      if let av = AXValueCreate(.cgPoint, &p) { return av }
    }
    if nums.count == 4 {
      var r = CGRect(x: nums[0], y: nums[1], width: nums[2], height: nums[3])
      if let av = AXValueCreate(.cgRect, &r) { return av }
    }
  }
  throw HelperError("unsupported value type for AX attribute")
}

func axAttrName(_ raw: String) -> String { raw.hasPrefix("AX") ? raw : "AX" + raw }

/// Writing any of these puts TEXT into the app — which is what the terminal tier
/// exists to gate. Keying the gate on the tool name instead would leave both
/// desktop_do and the desktop_ax escape hatch as ways around it (agent-in-chrome
/// paid for that lesson twice: a gate hung on tool names was bypassable through
/// browser_cdp and through batch's late placeholder substitution).
let TEXT_WRITE_ATTRIBUTES: Set<String> = [
  kAXValueAttribute as String, "AXSelectedText",
]

/// "Why did that fail" is usually "a modal sheet is up, and everything under it is
/// inert". desktop_query reports it as activeSheet; the failure path has to say the
/// same thing in the same words, or the two disagree exactly when it matters.
func blockingSheetNote(_ el: AXUIElement, pid: pid_t) -> String {
  guard let win = ancestorWindow(el), let sheet = findActiveSheet([win], pid: pid) else {
    return ""
  }
  let name = (sheet["name"] as? String) ?? (sheet["role"] as? String) ?? "a sheet"
  let ref = (sheet["ref"] as? String) ?? "?"
  return
    " A modal \(sheet["role"] as? String ?? "sheet") is up over this window (\(name), \(ref)) — "
    + "everything beneath it is inert until it is dismissed; deal with that first."
}

/// Turn a selector into a ref, so everything downstream — the consent gate, the
/// custody check, the destructive-label check — sees exactly what it sees for a
/// ref. A second addressing path that skipped the funnel would be a second set of
/// rules nobody remembers to update.
func refFromSelector(_ params: [String: Any], sel: String, requireOne: Bool) throws -> String {
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 2.0)
  var roots = allAXWindows(axApp)
  if roots.isEmpty { roots = [axApp] }
  let matched = try resolveSelector(sel, roots: roots)
  if requireOne && matched.count > 1 {
    throw HelperError(
      "ambiguous_selector: \"\(sel)\" matched \(matched.count) elements. Acting on a guess is "
        + "how the wrong row gets clicked — disambiguate with #N (0-based, e.g. "
        + "\"\(sel)#0\") or a tighter predicate.")
  }
  guard let el = matched.first else {
    throw HelperError("selector_no_match: nothing matched \"\(sel)\"")
  }
  return refs.register(el, pid: pid)
}

func cmdDo(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  // 前台守卫的基线必须在动作**之前**取：动作后的写入会拖延取点，翻转可能已经发生
  let frontBefore = frontmostApp()
  var refOpt = params["ref"] as? String
  if refOpt == nil, let sel = params["selector"] as? String {
    refOpt = try refFromSelector(params, sel: sel, requireOne: true)
  }
  guard let ref = refOpt else {
    throw HelperError("missing ref (or selector) — pass one of them")
  }

  // Build the work list first: what we are about to write decides which gate the
  // ref lookup has to run. Writing AXValue IS text injection, and must be judged
  // as such — the escape hatch is not a way around the terminal tier.
  var writes: [(String, Any)] = []
  if let set = params["set"] as? [String: Any] {
    for (k, v) in set { writes.append((axAttrName(k), v)) }
  }
  if let v = params["value"] { writes.append((kAXValueAttribute as String, v)) }
  if (params["focus"] as? Bool) == true { writes.append((kAXFocusedAttribute as String, true)) }
  if (params["select"] as? Bool) == true { writes.append((kAXSelectedAttribute as String, true)) }
  var action = (params["action"] as? String).map(axAttrName)
  // Bare {ref}: "activate this, the accessibility way". The ladder is Press →
  // select → focus, decided from what the element actually offers — all three are
  // AX writes, so this stays inside the channel. (The old click had the same
  // ladder with a synthetic mouse click bolted on the end, which is what made the
  // cheap path and the expensive one indistinguishable from the outside.)
  var ladder = false
  if action == nil && writes.isEmpty {
    ladder = true
  }
  currentCommand =
    writes.contains(where: { TEXT_WRITE_ATTRIBUTES.contains($0.0) }) ? "set_value" : "click"

  guard let (el, pid) = try refs.lookup(ref) else {
    throw HelperError("stale_ref: \(ref) was never issued by this helper; query again")
  }
  var applied: [[String: Any]] = []
  // 前台守卫需要的角色必须在**动作前**读（动作后应用正忙，AX IPC 会被阻塞数百毫秒）。
  // 只在将执行 AXPress 或要走梯子时读；梯子本来就要读它，顺带复用。
  let willPress = (action == kAXPressAction as String) || ladder
  let elRole = willPress ? (axString(el, kAXRoleAttribute as String) ?? "") : ""
  if ladder {
    let role = elRole
    let cap = capability(el, role: role)
    if cap.actions.contains(kAXPressAction as String) {
      action = kAXPressAction as String
    } else if cap.selectable {
      writes.append((kAXSelectedAttribute as String, true))
    } else if cap.editable {
      writes.append((kAXFocusedAttribute as String, true))
    } else if let only = cap.actions.first, cap.actions.count == 1 {
      action = only
    } else {
      throw HelperError(
        "no_ax_path: \(ref) (\(role)) advertises no action and accepts no selection or focus"
          + (cap.actions.isEmpty ? "" : " — it does offer [\(cap.actions.joined(separator: ", "))], "
            + "pass one as `action`")
          + ". If it is a custom-drawn control with no accessibility support at all, "
          + "desktop_pointer can click it — that needs the window visible and briefly takes "
          + "the pointer.")
    }
  }
  if let action = action {
    let err = AXUIElementPerformAction(el, action as CFString)
    guard err == .success else {
      let available = axActions(el).joined(separator: ", ")
      throw HelperError(
        "ax_action_failed: \(action) on \(ref) returned AXError \(err.rawValue). "
          + "Available actions: [\(available.isEmpty ? "none" : available)]."
          + blockingSheetNote(el, pid: pid)
          + " If this control has no accessibility path at all, desktop_pointer can click it — "
          + "but that needs the window visible and briefly takes the pointer.")
    }
    applied.append(["action": action])
  }
  for (name, raw) in writes {
    let value = try coerceAXValue(raw)
    let err = AXUIElementSetAttributeValue(el, name as CFString, value)
    if err == .success, name == (kAXValueAttribute as String) {
      // AX reports success even on elements that silently DROP the write — a
      // custom view whose AXValue is nominally writable is the common case. An
      // unverified "ok" here is worse than a failure: the agent goes on believing
      // the field holds text it never received.
      usleep(50_000)
      let after = axAttr(el, kAXValueAttribute as String)
      var stuck = true
      if let want = raw as? String {
        stuck = (after as? String) == want || (after as? NSAttributedString)?.string == want
      } else if let want = raw as? NSNumber {
        stuck = abs(((after as? NSNumber)?.doubleValue ?? .nan) - want.doubleValue) < 0.51
      }
      guard stuck else {
        throw HelperError(
          "ax_set_ignored: \(ref) accepted the AXValue write and did not keep it (the element "
            + "ignores value writes). Do it the way a person would: desktop_do {ref, focus:true} "
            + "then desktop_input — click + type.")
      }
    }
    guard err == .success else {
      let settable = axSettable(el, name)
      throw HelperError(
        "ax_set_failed: \(name) on \(ref) returned AXError \(err.rawValue) "
          + "(attribute is \(settable ? "settable — wrong value type?" : "not settable on this element"))."
          + blockingSheetNote(el, pid: pid)
          + " Use desktop_ax {op:\"attributes\"} to see what this element accepts.")
    }
    applied.append(["set": name])
  }
  var method = "ax"
  if ladder {
    method =
      action != nil
      ? "ax_press"
      : (applied.first?["set"] as? String) == (kAXSelectedAttribute as String)
        ? "ax_select" : "ax_focus"
  }
  var out: [String: Any] = ["ok": true, "method": method, "applied": applied]
  // 动作层前台守卫：AXPress 落在菜单域目标上时观察一个有界窗口，翻转则如实上报并
  // 一次性还回（见 observePostActionFocus 顶部注释）。其他路径安静且零附加成本。
  if applied.contains(where: { ($0["action"] as? String) == kAXPressAction as String }),
    let focus = observePostActionFocus(el: el, pid: pid, before: frontBefore, role: elRole)
  {
    for (k, v) in focus { out[k] = v }
  }
  return out
}

// MARK: - ax (escape hatch)
//
// The raw accessibility API, one call per op. Every wrapper above is a policy;
// this is the mechanism, so that a gap in the policy is an inconvenience rather
// than a dead end (agent-in-chrome's browser_eval plays exactly this role, and
// its absence here is why a real task had to leave the tool set entirely).
// It is NOT a hole in the gates: writes go through the same refs.lookup funnel.

func axValueDescription(_ v: CFTypeRef?, pid: pid_t) -> Any {
  guard let v = v else { return NSNull() }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n }
  if let a = v as? NSAttributedString { return a.string }
  let tid = CFGetTypeID(v)
  if tid == AXUIElementGetTypeID() {
    let el = unsafeBitCast(v, to: AXUIElement.self)
    var d: [String: Any] = ["ref": refs.register(el, pid: pid)]
    if let r = axString(el, kAXRoleAttribute as String) { d["role"] = r }
    if let n = nodeName(el) { d["name"] = n }
    return d
  }
  if tid == AXValueGetTypeID() {
    let av = unsafeBitCast(v, to: AXValue.self)
    switch AXValueGetType(av) {
    case .cgPoint:
      var p = CGPoint.zero
      AXValueGetValue(av, .cgPoint, &p)
      return [p.x, p.y]
    case .cgSize:
      var s = CGSize.zero
      AXValueGetValue(av, .cgSize, &s)
      return [s.width, s.height]
    case .cgRect:
      var r = CGRect.zero
      AXValueGetValue(av, .cgRect, &r)
      return [r.minX, r.minY, r.width, r.height]
    case .cfRange:
      var r = CFRange()
      AXValueGetValue(av, .cfRange, &r)
      return [r.location, r.length]
    default: return "\(v)"
    }
  }
  if tid == CFArrayGetTypeID() {
    let arr = unsafeBitCast(v, to: CFArray.self)
    let n = CFArrayGetCount(arr)
    var out: [Any] = []
    for i in 0..<min(n, 50) {
      guard let p = CFArrayGetValueAtIndex(arr, i) else { continue }
      out.append(axValueDescription(unsafeBitCast(p, to: CFTypeRef.self), pid: pid))
    }
    return ["count": n, "items": out]
  }
  if tid == CFBooleanGetTypeID() { return (v as! CFBoolean) == kCFBooleanTrue }
  return "\(v)"
}

func cmdAx(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let op = (params["op"] as? String) ?? "attributes"
  let mutating = op == "set" || op == "perform"
  if mutating {
    let attr = (params["attribute"] as? String).map(axAttrName) ?? ""
    currentCommand = TEXT_WRITE_ATTRIBUTES.contains(attr) ? "set_value" : "click"
  } else {
    currentCommand = "read"
  }

  var el: AXUIElement
  var pid: pid_t
  if let ref = params["ref"] as? String {
    guard let (e, p) = try refs.lookup(ref) else {
      throw HelperError("stale_ref: \(ref) was never issued by this helper; query again")
    }
    el = e
    pid = p
  } else {
    let app = try resolveApp(params)
    pid = app.processIdentifier
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 2.0)
    switch (params["root"] as? String) ?? "focused" {
    case "app": el = axApp
    case "menubar":
      guard let mb = axAttr(axApp, kAXMenuBarAttribute as String) else {
        throw HelperError("application has no menu bar")
      }
      el = (mb as! AXUIElement)
    default:
      guard let w = allAXWindows(axApp).first else {
        throw HelperError("application exposes no window; use root:\"app\"")
      }
      el = w
    }
    // A raw write through the app root still goes through the gates.
    if mutating { try enforceBoundaries(pid: pid, element: el) }
  }

  switch op {
  case "attributes":
    let names = Array(axAttrNames(el)).sorted()
    var out: [[String: Any]] = []
    for n in names.prefix(60) {
      out.append(["name": n, "settable": axSettable(el, n)])
    }
    var d: [String: Any] = ["attributes": out]
    if let r = axString(el, kAXRoleAttribute as String) { d["role"] = r }
    d["actions"] = axActions(el)
    return d
  case "get":
    let names = (params["names"] as? [String])?.map(axAttrName) ?? Array(axAttrNames(el)).sorted()
    var values: [String: Any] = [:]
    for n in names.prefix(60) { values[n] = axValueDescription(axAttr(el, n), pid: pid) }
    return ["values": values]
  case "set":
    guard let attr = (params["attribute"] as? String).map(axAttrName) else {
      throw HelperError("op set needs `attribute`")
    }
    guard params.index(forKey: "value") != nil else { throw HelperError("op set needs `value`") }
    let err = AXUIElementSetAttributeValue(el, attr as CFString, try coerceAXValue(params["value"]!))
    guard err == .success else {
      throw HelperError(
        "ax_set_failed: \(attr) returned AXError \(err.rawValue) "
          + "(settable: \(axSettable(el, attr)))")
    }
    return ["ok": true, "set": attr]
  case "actions":
    return ["actions": axActions(el)]
  case "perform":
    guard let a = (params["action"] as? String).map(axAttrName) else {
      throw HelperError("op perform needs `action`")
    }
    let frontBefore = frontmostApp()  // 前台守卫基线（动作前取，同 cmdDo）
    // 角色读取在动作前（应用空闲时），见 observePostActionFocus
    let pressRole = a == kAXPressAction as String ? (axString(el, kAXRoleAttribute as String) ?? "") : ""
    let err = AXUIElementPerformAction(el, a as CFString)
    guard err == .success else {
      throw HelperError("ax_action_failed: \(a) returned AXError \(err.rawValue)")
    }
    var out: [String: Any] = ["ok": true, "performed": a]
    if a == kAXPressAction as String,
      let focus = observePostActionFocus(el: el, pid: pid, before: frontBefore, role: pressRole)
    { for (k, v) in focus { out[k] = v } }
    return out
  case "children":
    let limit = (params["limit"] as? Int) ?? 100
    let kids = axChildren(el)
    var out: [[String: Any]] = []
    for (i, c) in kids.prefix(limit).enumerated() {
      var d: [String: Any] = ["index": i, "ref": refs.register(c, pid: pid)]
      d["role"] = axString(c, kAXRoleAttribute as String) ?? "?"
      if let n = nodeName(c) { d["name"] = n }
      if let v = axString(c, kAXValueAttribute as String), !v.isEmpty {
        d["value"] = String(v.prefix(120))
      }
      out.append(d)
    }
    return ["count": kids.count, "children": out]
  case "parent":
    guard let p = axAttr(el, kAXParentAttribute as String) else {
      throw HelperError("element has no parent")
    }
    return ["parent": axValueDescription(p, pid: pid)]
  default:
    throw HelperError(
      "unknown op \"\(op)\"; use attributes | get | set | actions | perform | children | parent")
  }
}

/// 菜单栏读取。全量一次回 274 项（真机试用，Notes，含大段 disabled 的 Format/Font 子菜单）
/// 是单次最大的 payload，所以和窗口树同一哲学——**收窄而不是调大预算**，三个口子：
///   menu         只读标题含这个子串的顶层菜单（"File"、"文件"），大小写不敏感
///   enabled_only 跳过 disabled 的项（连带它下面的子菜单——父项灰掉子项也按不动）
///   container    从上一次结果里某个菜单项的 ref 往下钻，只回它的子菜单
/// 三者可叠加。什么都不给时仍是全量，但超过 80 项会附一句 hint 指回这三条路。
func cmdMenu(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  // container 的 ref 出自上一次读取；必须在 refs.reset() 之前解析，重置后它就不存在了
  var containerRoot: AXUIElement? = nil
  var scopedTo: String? = nil
  if let containerRef = params["container"] as? String {
    guard let (el, cpid) = try refs.lookup(containerRef) else {
      throw HelperError(
        "stale_ref: \(containerRef) was never issued by this helper — read the menu first, then "
          + "pass a ref from its `items`.")
    }
    guard cpid == pid else {
      throw HelperError("container \(containerRef) belongs to pid \(cpid), not \(pid)")
    }
    let role = axString(el, kAXRoleAttribute as String) ?? ""
    guard role == "AXMenuBarItem" || role == "AXMenuItem" || role == "AXMenu" else {
      throw HelperError(
        "container \(containerRef) is \(role.isEmpty ? "not a menu element" : role); scope:\"menubar\" "
          + "drills into menu items only — pass a ref from a previous menubar read.")
    }
    containerRoot = el
    scopedTo = containerRef
  }
  refs.reset()
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 2.0)
  guard let mb = axAttr(axApp, kAXMenuBarAttribute as String) else {
    throw HelperError("application has no menu bar")
  }
  let maxElements = (params["max_elements"] as? Int) ?? 600
  let menuFilter = (params["menu"] as? String)?.lowercased()
  let enabledOnly = (params["enabled_only"] as? Bool) ?? false

  func walkMenu(_ el: AXUIElement, path: [String], out: inout [[String: Any]]) {
    if out.count >= maxElements { return }
    for child in axChildren(el) {
      guard let role = axString(child, kAXRoleAttribute as String) else { continue }
      if role == "AXMenuBarItem" || role == "AXMenuItem" {
        let title = axString(child, kAXTitleAttribute as String) ?? ""
        let sub = axChildren(child)
        if title.isEmpty && sub.isEmpty { continue }
        // 顶层收窄：只在菜单栏这一层（path 为空）按标题挑；挑中的整棵照常走
        if path.isEmpty, let mf = menuFilter, !title.lowercased().contains(mf) { continue }
        let disabled = axBool(child, kAXEnabledAttribute as String) == false
        if enabledOnly && disabled { continue }
        var d: [String: Any] = [
          "ref": refs.register(child, pid: pid),
          "path": (path + [title]).joined(separator: " > "),
        ]
        if disabled { d["disabled"] = true }
        if let mark = axString(child, "AXMenuItemMarkChar"), !mark.isEmpty {
          d["checked"] = true
        }
        if let cmdChar = axString(child, "AXMenuItemCmdChar"), !cmdChar.isEmpty {
          var combo = "cmd"
          let mods = (axAttr(child, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 0
          if mods & 4 != 0 { combo = "ctrl+" + combo }
          if mods & 2 != 0 { combo += "+opt" }
          if mods & 1 != 0 { combo += "+shift" }
          if mods & 8 != 0 { combo = combo.replacingOccurrences(of: "cmd", with: "") }
          d["shortcut"] = combo + "+" + cmdChar.lowercased()
        }
        out.append(d)
        for menu in sub { walkMenu(menu, path: path + [title], out: &out) }
      } else {
        walkMenu(child, path: path, out: &out)
      }
    }
  }

  var items: [[String: Any]] = []
  if let root = containerRoot {
    // 下钻：根本身不再重复列出，路径从它的标题接着写
    let base = axString(root, kAXTitleAttribute as String).map { [$0] } ?? []
    walkMenu(root, path: base, out: &items)
  } else {
    walkMenu((mb as! AXUIElement), path: [], out: &items)
  }
  var out: [String: Any] = ["app": appInfo(app), "items": items]
  if let scopedTo { out["scopedTo"] = scopedTo }
  if let mf = params["menu"] as? String { out["menu"] = mf }
  if enabledOnly { out["enabledOnly"] = true }
  if items.count >= maxElements { out["truncated"] = true }
  if items.count > 80, menuFilter == nil, containerRoot == nil, !enabledOnly {
    out["hint"] =
      "\(items.count) items — narrow instead of paging: menu:\"File\" for one top-level menu, "
      + "enabled_only:true to drop greyed-out items, or container:<ref of an item> for its submenu."
  }
  return out
}

func cmdClick(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  // A selector addresses the same element a ref does, without a read first — and
  // it goes through the same funnel cmdDo uses, so the consent gate, the custody
  // check and the destructive-label check all see exactly what they see for a ref.
  // Addressing that works on one channel and not the other is a footnote nobody
  // remembers at the moment they need it.
  var refOpt = params["ref"] as? String
  if refOpt == nil, let sel = params["selector"] as? String {
    refOpt = try refFromSelector(params, sel: sel, requireOne: true)
  }
  guard let ref = refOpt else { throw HelperError("missing ref (or selector) — pass one of them") }
  guard let (el, pid) = try refs.lookup(ref) else {
    throw HelperError("stale_ref: \(ref) is from an earlier read; call read again")
  }
  // 前台守卫的基线必须在动作之前取（同 cmdDo）
  let frontBefore = frontmostApp()
  let forceMouse = (params["mouse"] as? Bool) == true || (params["button"] as? String) == "right"
  if !forceMouse {
    // an explicitly requested AX action is performed as-is (some elements handle
    // actions they don't advertise — steppers respond to Increment, for example)
    if let requested = params["action"] as? String {
      let name = "AX" + requested
      // 前台守卫的角色读取必须在动作前（应用空闲时），见 observePostActionFocus
      let pressRole =
        name == kAXPressAction as String ? (axString(el, kAXRoleAttribute as String) ?? "") : ""
      let err = AXUIElementPerformAction(el, name as CFString)
      if err == .success {
        var out: [String: Any] = ["method": "ax_action", "action": name]
        if name == kAXPressAction as String,
          let focus = observePostActionFocus(el: el, pid: pid, before: frontBefore, role: pressRole)
        { for (k, v) in focus { out[k] = v } }
        return out
      }
      throw HelperError("action \(name) failed (AXError \(err.rawValue))")
    }
    let role = axString(el, kAXRoleAttribute as String) ?? ""
    // a click on a table row (or a cell inside one) means: select it — AX-native.
    // checked before text-focus so cells that happen to be text fields select
    // their row instead of entering edit mode.
    var rowEl: AXUIElement? = role == "AXRow" ? el : nil
    if rowEl == nil {
      var cursor = el
      for _ in 0..<3 {
        guard let parent = axAttr(cursor, kAXParentAttribute as String) else { break }
        cursor = parent as! AXUIElement
        if axString(cursor, kAXRoleAttribute as String) == "AXRow" {
          rowEl = cursor
          break
        }
      }
    }
    if let row = rowEl {
      if AXUIElementSetAttributeValue(row, kAXSelectedAttribute as CFString, kCFBooleanTrue)
        == .success
      {
        return ["method": "ax_select_row"]
      }
    }
    // clicking a text control means focusing it — that's the AX-native equivalent
    if ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role) {
      if AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        == .success
      {
        return ["method": "ax_focus"]
      }
    }
    if axActions(el).contains(kAXPressAction as String) {
      // 角色读取在动作前（应用空闲时），见 observePostActionFocus
      let elRole = axString(el, kAXRoleAttribute as String) ?? ""
      if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
        var out: [String: Any] = ["method": "ax_action", "action": kAXPressAction as String]
        if let focus = observePostActionFocus(el: el, pid: pid, before: frontBefore, role: elRole) {
          for (k, v) in focus { out[k] = v }
        }
        return out
      }
    }
  }
  // No AX path left, so this has to be a real click. Two channels can carry it,
  // and they cost very different things — try the free one first.
  if BackgroundPointer.status().available, let t = windowLocalTarget(el) {
    let ok = backgroundClick(
      at: t.point, window: t.window, windowOrigin: t.origin,
      clicks: max(1, min((params["clicks"] as? Int) ?? 1, 3)),
      right: (params["button"] as? String) == "right")
    if ok {
      return [
        "method": "event_record", "at": [Int(t.point.x), Int(t.point.y)],
        "activated": false, "window": Int(t.window),
        "note": "delivered into the app's own event queue: no focus taken, no cursor moved, "
          + "and the window did not have to be visible",
      ]
    }
  }

  let center = try pointerPoint(el, ref: ref)
  withOverlaySuppressed(pid) {
    hidMouse(
      at: center, pid: pid, right: (params["button"] as? String) == "right",
      clickCount: max(1, min((params["clicks"] as? Int) ?? 1, 3)),
      expectedWindow: axWindowID(el))
  }
  try throwIfInterfered()
  return [
    "method": "hid_activated", "at": [Int(center.x), Int(center.y)],
    "activated": lastActivationOK,
    "interference": lastInterference as Any,
  ]
}

// Synthetic mouse events delivered to a background app are routed by the
// "window under pointer" event fields — with them unset (0), AppKit cannot map
// the event to a window and drops it. Resolve the target window number from the
// system window list and stamp it on every mouse/scroll event.
/// Which of this app's windows a click at `point` would VISIBLY land on.
///
/// The event-record channel addresses a WINDOW — it writes the window id and the
/// window-relative coordinates into the event itself — so getting that window
/// right IS the correctness of the coordinate path. The accessibility tree cannot
/// be the source of it: an app's own popup, panel or dropdown is routinely absent
/// from that tree while sitting plainly on top on screen. Measured on WeChat
/// (com.tencent.xinWeChat, 2026-09-01): the search dropdown is a separate window,
/// invisible to AXWindows and to desktop_app{op:"windows"}; a click aimed at a row
/// in it was posted into the MAIN window underneath, opened the wrong conversation,
/// and returned {"ok": true}. The window server sees every window there is, so it
/// is the only thing that can answer this question.
///
/// Front-to-back, and deliberately NOT filtered to layer 0 — floating panels and
/// popups live above it, and they are the whole point. Nothing on screen covering
/// the point means the caller keeps its accessibility answer: clicking a window
/// that is not on screen is something the record channel can legitimately do, and
/// the window server has nothing to say about it.
///
/// The list form answers a second question the accessibility tree also cannot be
/// trusted with — "does this app have ANY window on screen right now" — which is
/// what separates "I could not find the window" from "there is no window".
/// Menu-bar status items, open menus and popup chrome live at this layer and
/// above (measured: this helper's own status item is layer 25, 33x24, "Item-0";
/// a freshly started helper carries four such windows and no others). They are
/// windows to the window server and they are NOT what anyone means by "does this
/// app have a window open" — an app whose only window is its menu-bar icon has
/// nothing open.
let CHROME_WINDOW_LAYER = 25

/// This app's windows as the window server sees them, front-to-back.
///
/// `option` picks the source, and the two differ in a way that decides
/// correctness: **`.optionOnScreenOnly` is filtered by the user's current Space**,
/// exactly like `kAXWindowsAttribute` (see DESIGN.md §7). An app sitting on
/// another Space — which is what a full-screen app in front makes of every other
/// app — reports NOTHING through it. Measured on WeChat with a full-screen window
/// in front: 0 windows on-screen against 22 through `.optionAll`, one of which was
/// the very window the click was aimed at.
func appWindows(_ pid: pid_t, _ option: CGWindowListOption)
  -> [(id: CGWindowID, frame: CGRect, layer: Int)]
{
  guard let infos = CGWindowListCopyWindowInfo(option, kCGNullWindowID) as? [[String: Any]]
  else { return [] }
  var out: [(id: CGWindowID, frame: CGRect, layer: Int)] = []
  for w in infos {
    guard (w[kCGWindowOwnerPID as String] as? Int) == Int(pid),
      let num = w[kCGWindowNumber as String] as? Int,
      let b = w[kCGWindowBounds as String] as? [String: CGFloat]
    else { continue }
    // A fully transparent window is not what anyone is pointing at — apps keep
    // invisible helper windows around, and they can be huge.
    if let alpha = w[kCGWindowAlpha as String] as? Double, alpha <= 0.01 { continue }
    let rect = CGRect(
      x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
    // Pinpoint windows are plumbing, not something a person is looking at.
    guard rect.width >= 2, rect.height >= 2 else { continue }
    out.append((CGWindowID(num), rect, (w[kCGWindowLayer as String] as? Int) ?? 0))
  }
  return out
}

/// Which of this app's windows a click at `point` would land on: the frontmost one
/// covering it, at ANY layer — a dropdown or a floating palette is precisely what
/// the caller is aiming at when they pass its coordinates.
///
/// On-screen first, because that list is the trustworthy one: everything in it is
/// real and displayed. `.optionAll` is consulted only when the on-screen list has
/// no answer, because it also carries stale windows an app never tore down (22-24
/// for WeChat against 1 in the accessibility tree). That ordering matters both
/// ways: trading the Space-filtered accessibility tree for the Space-filtered
/// on-screen list would have MOVED this bug rather than fixed it, and reaching for
/// `.optionAll` first would aim clicks at windows nobody can see. Where the second
/// tier is wrong the click lands on a stale window and does nothing; where the old
/// accessibility answer was wrong it landed on the window UNDERNEATH the target
/// and did something to the user's data.
func topAppWindow(_ pid: pid_t, at point: CGPoint) -> (id: CGWindowID, frame: CGRect)? {
  for option in [CGWindowListOption.optionOnScreenOnly, .optionAll] {
    let hits = appWindows(pid, option).enumerated().filter { $0.element.frame.contains(point) }
    // LAYER first, list order second. "First in the list" is only front-to-back for
    // windows the window server is currently DISPLAYING; for the ones it is not, the
    // order means nothing — measured: an app with a layer-0 window and a layer-3
    // panel over it, both off the on-screen list, lists the layer-0 window FIRST,
    // and taking that one delivers the click underneath the panel, which is the very
    // bug this function exists to fix. Layer is the window server's own stacking
    // key, so it is what decides; within one layer the list order is the answer.
    if let best = hits.min(by: {
      $0.element.layer != $1.element.layer
        ? $0.element.layer > $1.element.layer : $0.offset < $1.offset
    }) {
      return (best.element.id, best.element.frame)
    }
  }
  return nil
}

/// Does this app have a real window at all? Chrome does not count, and neither
/// does the current Space: an app parked on another desktop still HAS its windows,
/// and reporting "nothing open" for it is the same lie this check exists to catch.
func appRealWindows(_ pid: pid_t) -> [(id: CGWindowID, frame: CGRect, layer: Int)] {
  for option in [CGWindowListOption.optionOnScreenOnly, .optionAll] {
    let real = appWindows(pid, option).filter { $0.layer < CHROME_WINDOW_LAYER }
    if !real.isEmpty { return real }
  }
  return []
}

// PLATFORM FACT (measured): CGEventPostToPid delivers mouse events to the app,
// but they arrive with windowNumber 0 and AppKit drops them — keyboard events
// route fine, mouse events never do, foreground or background. The reason is not
// permission but POSITION: that entry point injects before WindowServer routes,
// and routing is what decides which window an event belongs to.
//
// There are therefore two ways to land a real click, and they cost differently:
//
//   event_record   write the routing fields ourselves and post into the app's own
//                  connection queue (see BackgroundPointer). No cursor, no
//                  activation, no requirement that the window be visible. Used
//                  whenever the runtime probe says this system's record layout is
//                  the one we measured.
//   hid_activated  the session event stream, which routes normally — and therefore
//                  needs the window visible and frontmost, and shares one cursor
//                  with the person at the keyboard. The fallback, and still the
//                  path for anything with no resolvable window.

/// Set by withActivation so callers can report honestly whether the app really
/// came to the front — synthetic HID events are only meaningful if it did.
var lastActivationOK = true

/// Set by hidMouse when the pointer did not stay where we put it, i.e. something
/// else moved it mid-operation — almost always the person using the machine.
/// The HID path shares one cursor and one focus with the human; when they are
/// working at the same time, clicks land somewhere else and the honest thing is
/// to say so rather than report a success that did not happen.
var lastInterference: String? = nil

/// Confirm the pointer is (still) where we put it. Records interference if not.
/// Checked at several points, not just after the warp: a human who grabs the mouse
/// *between* our warp and our click steals the event just as effectively, and a
/// single check at warp time misses exactly that case (measured — three assertions
/// failed with no interference recorded while the user was working).
@discardableResult
func pointerStillAt(_ point: CGPoint, _ when: String) -> Bool {
  guard lastInterference == nil, let now = CGEvent(source: nil)?.location else { return true }
  if hypot(now.x - point.x, now.y - point.y) > 4 {
    lastInterference =
      "pointer moved to (\(Int(now.x)),\(Int(now.y))) \(when); we had placed it at "
      + "(\(Int(point.x)),\(Int(point.y))) — someone is using the mouse. "
      + "Coordinate operations share one cursor with the user: retry when the machine is "
      + "idle, or use desktop_do with a ref (the AX path — no cursor involved)."
    return false
  }
  return true
}

/// Turn a detected conflict into a real error. A coordinate operation that was
/// aborted did NOT happen, and reporting it as data the caller might skim is how
/// an agent ends up believing it clicked something. Errors are read; fields are not.
func throwIfInterfered() throws {
  if let why = lastInterference {
    throw HelperError("interference_aborted: " + why)
  }
}

/// Put the pointer somewhere and confirm it stayed.
@discardableResult
func warpAndVerify(_ point: CGPoint) -> Bool {
  CGWarpMouseCursorPosition(point)
  usleep(40_000)
  return pointerStillAt(point, "right after we placed it")
}

/// Confirm the topmost on-screen window at `point` belongs to the app we are
/// driving. A cursor check alone is not enough: the user can bring their own
/// window over the target without touching the mouse (Cmd-Tab, a notification,
/// a dialog), and then our click lands on their window instead of ours.
/// `expectedWindow`, when known, tightens this from "the right app" to "the right
/// WINDOW". Same-app occlusion is real and silent: a modal sheet over its parent,
/// a second document window, an app's own floating palette. The click lands, the
/// app accepts it, and the result says success — on the wrong window.
@discardableResult
func targetIsUnderPointer(_ point: CGPoint, pid: pid_t, expectedWindow: CGWindowID? = nil) -> Bool {
  guard lastInterference == nil,
    let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
      as? [[String: Any]]
  else { return true }
  // the list is front-to-back, so the first hit is what a click would reach
  for w in infos {
    guard ((w[kCGWindowLayer as String] as? Int) ?? 1) == 0,
      let b = w[kCGWindowBounds as String] as? [String: CGFloat]
    else { continue }
    let rect = CGRect(
      x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
    guard rect.contains(point) else { continue }
    let owner = w[kCGWindowOwnerPID as String] as? Int
    // our own overlay windows are not interference — they are hidden for the
    // duration of the click anyway, but the window list can lag by a frame
    if owner == Int(ProcessInfo.processInfo.processIdentifier) { continue }
    if owner != Int(pid) {
      let name = w[kCGWindowOwnerName as String] as? String ?? "another app"
      lastInterference =
        "\(name)'s window is on top at (\(Int(point.x)),\(Int(point.y))), so the click would "
        + "go there instead of the target app — the user has something else in front. "
        + "Retry when the machine is idle, or use desktop_do with a ref (the AX path, "
        + "which does not depend on what is visible)."
      return false
    }
    if let want = expectedWindow, let got = w[kCGWindowNumber as String] as? Int,
      CGWindowID(got) != want
    {
      lastInterference =
        "another window of the SAME app is on top at (\(Int(point.x)),\(Int(point.y))) "
        + "(window \(got), the target is in window \(want)) — usually a sheet or dialog over "
        + "its parent. Clicking would hit that window instead. Deal with it first "
        + "(desktop_query reports it as activeSheet), or act through desktop_do, which "
        + "addresses the element rather than the pixel."
      return false
    }
    return true
  }
  return true
}

func withActivation<T>(_ pid: pid_t, _ body: () throws -> T) rethrows -> T {
  let prev = frontmostApp()
  let target = NSRunningApplication(processIdentifier: pid)
  noteAgentActivation(pid)  // 借焦点是我们自己要的，不该被当成应用抢前台
  target?.activate()
  // Wait for the app to ACTUALLY be frontmost — a fixed sleep is a race, and
  // losing it means the synthetic events land in whatever app is still in front.
  // (Measured: this was the cause of intermittent drag/click_at failures.)
  // Activation HELPS but is not required: HID events route by the window under the
  // cursor, so accessory apps (which never become frontmostApplication at all)
  // still receive them. Measured: a fixture with .accessory policy reported
  // activated:false on every call and every click landed anyway. So poll briefly
  // and proceed regardless — waiting the full second bought nothing but latency.
  var activated = false
  for _ in 0..<12 {
    if frontmostApp()?.processIdentifier == pid {
      activated = true
      break
    }
    usleep(25_000)
  }
  lastActivationOK = activated
  usleep(60_000)  // let the app finish becoming key before events arrive
  defer {
    if let prev = prev, prev.processIdentifier != pid {
      usleep(120_000)
      prev.activate()
      // Activation is asynchronous: returning while the switch is still in flight
      // lets the NEXT call's activation race this one, and its events land on a
      // window that is mid-switch. (Measured: a drag followed by a click_at —
      // the click produced no event at all.) Wait for the restore to actually land,
      // but briefly — the user's app may itself be one that never reports frontmost.
      for _ in 0..<12 {
        if frontmostApp()?.processIdentifier == prev.processIdentifier { break }
        usleep(25_000)
      }
    }
  }
  return try body()
}

func hidMouse(
  at point: CGPoint, pid: pid_t, right: Bool = false, clickCount: Int = 1,
  dragTo: CGPoint? = nil, expectedWindow: CGWindowID? = nil
) {
  lastInterference = nil
  withActivation(pid) {
    let savedCursor = CGEvent(source: nil)?.location
    let src = CGEventSource(stateID: .hidSystemState)
    let button: CGMouseButton = right ? .right : .left
    let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
    if let to = dragTo {
      warpAndVerify(point)
      targetIsUnderPointer(point, pid: pid, expectedWindow: expectedWindow)
      // ABORT rather than act. Detecting that someone else's window is in front and
      // then clicking anyway is worse than doing nothing: the events land on THEIR
      // window. A drag is the dangerous one — grabbing a user's window and pulling it
      // 300px tears tabs out into new windows and rearranges their desktop. (Observed:
      // driving a fixture while Claude Desktop was in front produced a stray
      // side-by-side Claude window every time.)
      if lastInterference != nil { return }
      CGEvent(
        mouseEventSource: src, mouseType: downType, mouseCursorPosition: point,
        mouseButton: button)?.postAsAgent()
      usleep(80_000)
      let steps = 12
      for i in 1...steps {
        let t = Double(i) / Double(steps)
        let p = CGPoint(
          x: point.x + (to.x - point.x) * t, y: point.y + (to.y - point.y) * t)
        CGEvent(
          mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: p,
          mouseButton: button)?.postAsAgent()
        usleep(15_000)
      }
      pointerStillAt(to, "at the end of the drag")
      CGEvent(
        mouseEventSource: src, mouseType: upType, mouseCursorPosition: to,
        mouseButton: button)?.postAsAgent()
    } else {
      // Warp first, then click. A click event carries a position, but the window
      // it lands on is resolved from where the pointer actually IS — relying on the
      // embedded position alone made clicks after a drag land nowhere, reproducibly
      // in a full-suite run and not in isolation. Warping makes routing deterministic.
      warpAndVerify(point)
      targetIsUnderPointer(point, pid: pid, expectedWindow: expectedWindow)
      if lastInterference != nil { return }  // see the drag branch — never act on their window
      for n in 1...max(1, clickCount) {
        pointerStillAt(point, "just before we clicked")
        targetIsUnderPointer(point, pid: pid, expectedWindow: expectedWindow)
        if lastInterference != nil { return }
        let down = CGEvent(
          mouseEventSource: src, mouseType: downType, mouseCursorPosition: point,
          mouseButton: button)
        let up = CGEvent(
          mouseEventSource: src, mouseType: upType, mouseCursorPosition: point,
          mouseButton: button)
        for ev in [down, up] { ev?.setIntegerValueField(.mouseEventClickState, value: Int64(n)) }
        down?.postAsAgent()
        usleep(40_000)
        up?.postAsAgent()
        pointerStillAt(point, "while the click was being delivered")
        pointerStillAt(point, "just after the click")
        if n < clickCount { usleep(90_000) }
      }
    }
    usleep(120_000)
    if let s = savedCursor { CGWarpMouseCursorPosition(s) }
  }
}

func cmdType(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  guard let text = params["text"] as? String else { throw HelperError("missing text") }
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let src = CGEventSource(stateID: .combinedSessionState)
  // one event pair per grapheme cluster: text views take the whole string either way,
  // but key-equivalent-driven apps (Calculator-style) only honor one char per event
  for ch in text {
    let units = Array(String(ch).utf16)
    for phase in [true, false] {
      let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: phase)
      ev?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      ev?.postToPid(pid)
    }
    usleep(12_000)
  }
  return ["typed": text.count]
}

/// desktop_type_shell — the ONE tool permitted to inject into a shell-capable
/// target (see SHELL_INJECTION_COMMANDS / guardTextInputAllowed). Same injection
/// as desktop_input, plus an optional `key` so a terminal can actually be driven
/// (type a line, then press Return) without a second, separately-permissioned
/// tool. It delegates to cmdType/cmdKey, which resolve the target and so pass
/// through the gate — with currentCommand == "type_shell", the gate permits
/// tier targets and refuses non-tier ones. set_value has no shell variant: it is
/// an AX value write, not a keystroke, and is not how a terminal is driven.
func cmdTypeShell(_ params: [String: Any]) throws -> [String: Any] {
  let hasText = params["text"] as? String != nil
  let hasKey = params["key"] as? String != nil
  guard hasText || hasKey else {
    throw HelperError("desktop_type_shell needs `text` to type and/or `key` to press")
  }
  var out: [String: Any] = [:]
  if hasText { out.merge(try cmdType(params)) { _, new in new } }
  if hasKey { out.merge(try cmdKey(params)) { _, new in new } }
  return out
}

/// "File > Select All" — the path a person reads off the menu bar. A result that
/// says only `method: "menu_item"` tells the caller a menu item was pressed but
/// not WHICH: "I sent cmd+a" and "I pressed File > Select All" are different
/// facts, and on apps where the menu command is not what the keystroke does in the
/// focused control (measured on WeChat: cmd+a hit File > Select All, which threw
/// focus out of the search field and into the conversation list) the difference is
/// the whole story.
func menuItemPath(_ el: AXUIElement) -> String {
  var parts: [String] = []
  var cursor: AXUIElement? = el
  for _ in 0..<8 {
    guard let c = cursor else { break }
    if axString(c, kAXRoleAttribute as String) == (kAXMenuBarRole as String) { break }
    if let t = axString(c, kAXTitleAttribute as String),
      !t.trimmingCharacters(in: .whitespaces).isEmpty
    {
      parts.append(t)
    }
    cursor = axAttr(c, kAXParentAttribute as String).map { $0 as! AXUIElement }
  }
  return parts.reversed().joined(separator: " > ")
}

func findMenuItem(pid: pid_t, char: String, flags: CGEventFlags) -> AXUIElement? {
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 2.0)
  guard let mb = axAttr(axApp, kAXMenuBarAttribute as String) else { return nil }
  // AXMenuItemCmdModifiers: bit0 shift, bit1 option, bit2 control, bit3 = cmd NOT held
  var want = 0
  if flags.contains(.maskShift) { want |= 1 }
  if flags.contains(.maskAlternate) { want |= 2 }
  if flags.contains(.maskControl) { want |= 4 }
  let target = char.uppercased()
  var found: AXUIElement?
  func search(_ el: AXUIElement, depth: Int) {
    if found != nil || depth > 6 { return }
    for child in axChildren(el) {
      if found != nil { return }
      // NOTE: no enabled-check here — menu validation is lazy, so background apps
      // report stale enabled states; AXPress dispatches through normal menu
      // validation anyway, and a genuinely disabled item is a no-op.
      if let cmdChar = axString(child, "AXMenuItemCmdChar"), cmdChar.uppercased() == target,
        ((axAttr(child, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 8) == want
      {
        found = child
        return
      }
      search(child, depth: depth + 1)
    }
  }
  search((mb as! AXUIElement), depth: 0)
  return found
}

let KEYCODES: [String: CGKeyCode] = [
  "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
  "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126,
  "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "forwarddelete": 117,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
  "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4, "i": 34,
  "j": 38, "k": 40, "l": 37, "m": 46, "n": 45, "o": 31, "p": 35, "q": 12,
  "r": 15, "s": 1, "t": 17, "u": 32, "v": 9, "w": 13, "x": 7, "y": 16, "z": 6,
  "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26,
  "8": 28, "9": 25, ",": 43, ".": 47, "/": 44, ";": 41, "'": 39, "[": 33,
  "]": 30, "\\": 42, "-": 27, "=": 24, "`": 50,
]

func cmdKey(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  guard let combo = params["key"] as? String else { throw HelperError("missing key") }
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  var flags: CGEventFlags = []
  var keyName = ""
  for part in combo.lowercased().split(separator: "+").map(String.init) {
    switch part {
    case "cmd", "command", "meta": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "alt", "option", "opt": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    default: keyName = part
    }
  }
  guard let code = KEYCODES[keyName] else {
    throw HelperError("unknown key \"\(keyName)\"; known: \(KEYCODES.keys.sorted().joined(separator: ","))")
  }
  // Command shortcuts are menu key equivalents. On a background app, injected
  // events never dispatch them, and even AX-pressing the menu item no-ops when the
  // command validates against the key window (Save, Close, Print — a background app
  // has none). Explicit activate:true does the honest thing: micro-activation —
  // activate the target, inject for real, hand focus back to whoever had it.
  if (params["activate"] as? Bool) == true {
    // 走 withActivation，和 HID 路径同一套微激活：它先打「这是 agent 要的前台」的标记——
    // 没有这个标记，托管中的应用刚被激活就会被毫秒级守卫在 3–7ms 内还回去（原来的通知路径
    // 也会在半秒内还回），随后投进去的快捷键落在一个后台应用上，文档级命令空按；
    // 并且它轮询到真的激活为止，而不是固定睡 250ms（DESIGN 第 13 条：固定 sleep 是竞态）。
    return try withActivation(pid) { try injectKey(code: code, flags: flags, pid: pid, combo: combo) }
  }
  // The menu route is a TRANSLATION, not a delivery detail: pressing the item
  // dispatches the app's command, while the keystroke would have gone to whatever
  // the app has focused. Usually the same thing; when it is not, the caller has to
  // be able to see it — hence the item's own path in the result, and `menu:false`
  // for callers who mean the keystroke and nothing else.
  let frontBefore = frontmostApp()  // 动作层前台守卫的基线（同 cmdDo）
  if flags.contains(.maskCommand), keyName.count == 1, (params["menu"] as? Bool) != false,
    let item = findMenuItem(pid: pid, char: keyName, flags: flags)
  {
    // works for app-level commands (New, Quit); document-level ones need activate:true
    if AXUIElementPerformAction(item, kAXPressAction as CFString) == .success {
      let path = menuItemPath(item)
      var out: [String: Any] = [
        "pressed": combo, "method": "menu_item", "menuItem": path,
        "note": "\(combo) was delivered by pressing the menu item \"\(path)\", not as a "
          + "keystroke. An app whose menu command differs from what the key does in the focused "
          + "control will behave differently — pass menu:false to inject the key itself, or "
          + "activate:true for document-level commands.",
      ]
      // 菜单翻译与 desktop_do 的 AXPress 是同一个动作、同一扇门，守卫同源。
      // findMenuItem 只在菜单栏里找，角色必然是 AXMenuItem，无须再读。
      if let focus = observePostActionFocus(el: item, pid: pid, before: frontBefore, role: "AXMenuItem") {
        for (k, v) in focus { out[k] = v }
      }
      return out
    }
  }
  return try injectKey(code: code, flags: flags, pid: pid, combo: combo)
}

func injectKey(code: CGKeyCode, flags: CGEventFlags, pid: pid_t, combo: String) throws
  -> [String: Any]
{
  let src = CGEventSource(stateID: .combinedSessionState)
  // menu key equivalents need the real modifier key events, not just flags on the key
  let modKeys: [(CGEventFlags, CGKeyCode)] = [
    (.maskCommand, 55), (.maskShift, 56), (.maskAlternate, 58), (.maskControl, 59),
  ]
  var held: [CGKeyCode] = []
  var acc: CGEventFlags = []
  for (flag, keyCode) in modKeys where flags.contains(flag) {
    acc.insert(flag)
    let ev = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true)
    ev?.flags = acc
    ev?.postToPid(pid)
    held.append(keyCode)
    usleep(10_000)
  }
  let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true)
  let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)
  down?.flags = flags
  up?.flags = flags
  down?.postToPid(pid)
  usleep(20_000)
  up?.postToPid(pid)
  for keyCode in held.reversed() {
    usleep(10_000)
    let ev = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false)
    acc.remove(modKeys.first(where: { $0.1 == keyCode })!.0)
    ev?.flags = acc
    ev?.postToPid(pid)
  }
  return ["pressed": combo]
}

func cmdActivate(_ params: [String: Any]) throws -> [String: Any] {
  let app = try resolveApp(params)
  // 这是 agent 主动要的前台，不是应用自作主张 —— 打上标记，否则托管期间的
  // 前台归属逻辑会立刻把它还回去（写这条时它真的这么干了一次）。
  noteAgentActivation(app.processIdentifier)
  // stealing focus back is exactly what a takeover is meant to prevent
  app.activate()
  return ["activated": app.localizedName ?? "?"]
}

func cmdOpen(_ params: [String: Any]) throws -> [String: Any] {
  guard let name = params["app"] as? String else { throw HelperError("missing app") }
  // already running? just report it (activate only on request).
  // 只把「没有这个应用在跑」当作没跑；别的错误（用户接管、别家托管、授权被拒）原样抛出。
  // 原来这里是 try?，把它们一并吞成 nil 后接着走拉起路径：对一个用户已接管的应用
  // open {activate:true}，LaunchServices 会把它直接抬到前台——等于绕过了「接管期间
  // activate 一律拒绝」那道闸；被拒的授权也会紧接着再问一遍。
  var existing: NSRunningApplication? = nil
  do {
    existing = try resolveApp(["app": name])
  } catch let e as HelperError where e.message.hasPrefix("no running application") {
    existing = nil
  }
  if let existing {
    if (params["activate"] as? Bool) == true {
      // same focus steal cmdActivate refuses during a takeover — refuse it here too
      noteAgentActivation(existing.processIdentifier)
      existing.activate()
    }
    var out: [String: Any] = ["app": appInfo(existing), "alreadyRunning": true]
    // 应用对象通道的答案在这里就给：有端口给端口；是 Chromium 应用却没端口，如实说这条
    // 通道只对 agent 自己拉起的进程存在，别让调用方到 desktop_web 那里才撞上
    if let port = cdpPorts[existing.processIdentifier] {
      out["cdp"] = ["port": port]
    } else if existing.bundleURL.flatMap(chromiumBundleKind) != nil {
      out["cdp"] = ["unavailable": "cdp_unavailable: \(existing.localizedName ?? name) is already "
        + "running without a DevTools port; the port is a launch argument, so CDP only reaches a "
        + "process this agent launched itself — drive this instance through desktop_query / "
        + "desktop_do, never quit it to relaunch"]
    }
    return out
  }
  let ws = NSWorkspace.shared
  var appURL: URL? = nil
  if name.contains(".") , let u = ws.urlForApplication(withBundleIdentifier: name) {
    appURL = u
  } else {
    // resolve by display name via Launch Services (system's own app database)
    for dir in ["/Applications", "/System/Applications", "/System/Applications/Utilities",
                NSHomeDirectory() + "/Applications"] {
      let candidate = URL(fileURLWithPath: dir).appendingPathComponent(name + ".app")
      if FileManager.default.fileExists(atPath: candidate.path) {
        appURL = candidate
        break
      }
    }
    // 别人的 Mac 上应用不一定装在上面四个目录（Setapp、/Applications 的子文件夹、自定义
    // 位置）。最后问 LaunchServices 自己的数据库——它认得任何注册过的应用，和 `open -a`
    // 用的是同一份答案。
    if appURL == nil, let p = NSWorkspace.shared.fullPath(forApplication: name) {
      appURL = URL(fileURLWithPath: p)
    }
  }
  guard let url = appURL else {
    throw HelperError("application \"\(name)\" not found; pass a bundle id or exact app name")
  }
  // open 层前台守卫的基线（动作前取）。open 路径实测清白（activates:false 三次实验零翻转），
  // 这里只报不还——见 observeOpenForeground 注释。
  let frontBefore = frontmostApp()
  let cfg = NSWorkspace.OpenConfiguration()
  cfg.activates = (params["activate"] as? Bool) ?? false
  // 新拉起来的应用如果被要求上前台，同样是我们要的，不是它自作主张
  var opened: NSRunningApplication?
  var openErr: Error?
  // 应用对象通道：Chromium 内核的应用（Electron / CEF，只看 bundle 结构）默认带调试端口
  // 拉起（cdp:false 关掉）；别的应用要了 cdp:true 就明说做不到，不要默默按普通方式打开
  // 让调用方以后才发现接不上。
  let kind = chromiumBundleKind(url)
  let wantCdp = (params["cdp"] as? Bool) ?? (kind != nil)
  if wantCdp && kind == nil {
    throw HelperError(
      "cdp_unavailable: \(url.lastPathComponent) is neither an Electron nor a CEF app (no "
        + "Electron Framework.framework / Chromium Embedded Framework.framework under "
        + "Contents/Frameworks), so it has no DevTools port to expose; open it without cdp "
        + "and drive it through desktop_query / desktop_do.")
  }
  var cdp: [String: Any]? = nil
  var launchedDirect = false
  if wantCdp {
    switch try launchWithCdp(url) {
    case .up(let app, let port, let readyMs):
      opened = app
      launchedDirect = true
      cdp = ["port": port, "readyMs": readyMs]
    case .noPort(let app, let port, let why):
      // 进程起来了但端口没开（fuse 关掉了开关、或它自己过滤 argv）：应用照常可用，只是
      // 走不了这条通道——如实说，别让调用方去 desktop_web 那里才撞上
      opened = app
      launchedDirect = true
      cdp = ["unavailable": "cdp_unavailable: \(why) (port \(port)); the app is running normally "
        + "and usable through desktop_query / desktop_do, just not through desktop_web"]
    case .exited(let why):
      // 二进制不认这些参数、启动即退：退回 LaunchServices 正常打开，把原因带回去
      cdp = ["unavailable": "cdp_unavailable: \(why); reopened without the debugging flags — "
        + "usable through desktop_query / desktop_do, not desktop_web"]
    }
  }
  if !launchedDirect {
    let sem = DispatchSemaphore(value: 0)
    ws.openApplication(at: url, configuration: cfg) { app, err in
      opened = app
      openErr = err
      sem.signal()
    }
    _ = sem.wait(timeout: .now() + 15)
  }
  if let err = openErr { throw HelperError("launch failed: \(err.localizedDescription)") }
  guard let app = opened else { throw HelperError("launch timed out") }
  if cfg.activates { noteAgentActivation(app.processIdentifier) }
  // 直接 exec 的二进制拿不到 OpenConfiguration.activates；要前台就在它出现后再要
  if cfg.activates && launchedDirect { app.activate() }
  // The already-running path went through resolveApp and its consent gate; this
  // path just LAUNCHED something the user may never have agreed to let an agent
  // near, so ask now, before reporting success. On 拒绝 the app is left running
  // (quitting it could discard someone's unsaved state) but the agent learns
  // nothing about it and every further command is refused by the same gate.
  try guardAppConsent(app.processIdentifier)
  // remember that this window is ours, not the user's — see agentOpenedPids
  // （主线程读它、也在信箱和面板里改它，写就一并归到主线程）
  onMain { _ = agentOpenedPids.insert(app.processIdentifier); shared.publish() }
  // 后台拉起的应用，启动期的自激活由毫秒级守卫还回（Electron 必定自激活，原生看应用）
  if !cfg.activates { frontGuard.protect(app.processIdentifier, seconds: FOCUS_OPEN_GUARD_S) }
  noteAction(pid: app.processIdentifier)
  if let port = cdp?["port"] as? Int { cdpPorts[app.processIdentifier] = port }
  var out: [String: Any] = ["app": appInfo(app), "alreadyRunning": false]
  if let cdp { out["cdp"] = cdp }
  if let focus = observeOpenForeground(pid: app.processIdentifier, before: frontBefore) {
    for (k, v) in focus { out[k] = v }
  }
  return out
}

// MARK: - 应用对象通道（Electron / CDP）
//
// 和 agent-in-chrome 同一条路：Electron 应用带 `--remote-debugging-port` 拉起后，MCP server
// 用 WebSocket 直连渲染进程，读 DOM、点、打字、截图都不经过界面，也就没有前台可抢
//（docs/NO-FOREGROUND-ROUTES.md 实验二：全程 58 个样本零翻转）。端口只能在**启动时**
// 指定，所以这条通道只对 agent 自己拉起的进程存在——已在跑的 Electron 应用接不上，
// `cdp_port` 会如实这么说。pid→端口 记在这里；server 每次动手前都先来问，于是应用
// 同意闸、接管边界对这条通道同样生效（cmdCdpPort 走 resolveApp）。

/// agent 拉起并带了调试端口的 Electron 进程。进程没了就从表里掉（查询时剪）。
var cdpPorts: [pid_t: Int] = [:]
/// 直接 exec 的子进程要留住 Process 对象：释放了它，Foundation 就不再替我们收尸。
var cdpProcesses: [pid_t: Process] = [:]

/// 只看 bundle 结构，不看名字：分发出去的机器上装了什么我们一概不知道。
///   Electron → Contents/Frameworks/Electron Framework.framework
///   CEF      → Contents/Frameworks/Chromium Embedded Framework.framework
/// 两者都吃 Chromium 的 `--remote-debugging-port`。
func chromiumBundleKind(_ url: URL) -> String? {
  let fw = url.appendingPathComponent("Contents/Frameworks")
  let fm = FileManager.default
  if fm.fileExists(atPath: fw.appendingPathComponent("Electron Framework.framework").path) { return "electron" }
  if fm.fileExists(atPath: fw.appendingPathComponent("Chromium Embedded Framework.framework").path) { return "cef" }
  return nil
}

/// 向内核要一个空闲的回环端口：bind 到 0 再读回来。关掉到应用真正监听之间有个窗口，
/// 但本机同时拉起两个 Electron 的概率与这个窗口都很小，撞上了 open 会报 launch 失败。
func freeLoopbackPort() throws -> Int {
  let fd = socket(AF_INET, SOCK_STREAM, 0)
  guard fd >= 0 else { throw HelperError("socket() failed: errno \(errno)") }
  defer { close(fd) }
  var addr = sockaddr_in()
  addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
  addr.sin_family = sa_family_t(AF_INET)
  addr.sin_port = 0
  addr.sin_addr.s_addr = inet_addr("127.0.0.1")
  var len = socklen_t(MemoryLayout<sockaddr_in>.size)
  let bound = withUnsafePointer(to: &addr) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, len) }
  }
  guard bound == 0 else { throw HelperError("bind() failed: errno \(errno)") }
  let got = withUnsafeMutablePointer(to: &addr) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
  }
  guard got == 0 else { throw HelperError("getsockname() failed: errno \(errno)") }
  return Int(UInt16(bigEndian: addr.sin_port))
}

/// 回环端口上有没有人在听：没人听时 connect 立刻 ECONNREFUSED，不会阻塞。
func loopbackPortAccepting(_ port: Int) -> Bool {
  let fd = socket(AF_INET, SOCK_STREAM, 0)
  guard fd >= 0 else { return false }
  defer { close(fd) }
  var addr = sockaddr_in()
  addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
  addr.sin_family = sa_family_t(AF_INET)
  addr.sin_port = UInt16(port).bigEndian
  addr.sin_addr.s_addr = inet_addr("127.0.0.1")
  return withUnsafePointer(to: &addr) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
    }
  } == 0
}

/// 应用注册成功之后，最多再等这么久让 DevTools 端口起来；到点没起来就是它不吃这些参数。
/// 端口通常在窗口出现之前就监听（readyMs 会带回实测值）。
let CDP_PORT_WAIT_S = 8.0

enum CdpLaunch {
  case up(NSRunningApplication, Int, Int)  // app, port, 从 exec 到端口可连的毫秒数
  case noPort(NSRunningApplication, Int, String)  // 进程在、端口没开
  case exited(String)  // 注册成应用之前就退了
}

/// 直接 exec `Contents/MacOS/<CFBundleExecutable>`——LaunchServices 的 open 不把参数交给
/// 应用的 argv（实验二用的就是直接 exec）。仍是后台拉起：不 activate；Electron 启动期的
/// 自激活由 cmdOpen 交给 FrontGuard 还回。两个 disable-* 参数是截图的保命符：被别的
/// 窗口盖住时渲染进程会被节流，`Page.captureScreenshot` 一直挂着；带上之后被遮挡也
/// 119ms 返回（实验二复测两次）。
func launchWithCdp(_ url: URL) throws -> CdpLaunch {
  guard let exe = Bundle(url: url)?.executableURL else {
    throw HelperError("cdp_unavailable: \(url.lastPathComponent) has no CFBundleExecutable")
  }
  let port = try freeLoopbackPort()
  let proc = Process()
  proc.executableURL = exe
  proc.arguments = [
    "--remote-debugging-port=\(port)",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
  ]
  // 子进程继承 stdout 就会把 Electron 的日志混进 helper 的协议流；全部丢掉
  proc.standardOutput = FileHandle.nullDevice
  proc.standardError = FileHandle.nullDevice
  proc.standardInput = FileHandle.nullDevice
  do { try proc.run() } catch {
    throw HelperError("launch failed: \(error.localizedDescription)")
  }
  let t0 = Date()
  let pid = proc.processIdentifier
  cdpProcesses[pid] = proc
  // 直接 exec 的进程要等它向系统注册成应用才查得到（NSRunningApplication 为 nil 的那段
  // 是"还没注册"，不是"没了"——见 processIsGone）
  var app: NSRunningApplication? = nil
  let registerDeadline = Date().addingTimeInterval(15)
  while app == nil && Date() < registerDeadline {
    app = workspaceApp(pid)
    if app == nil {
      if !proc.isRunning {
        cdpProcesses.removeValue(forKey: pid)
        return .exited(
          "\(exe.lastPathComponent) exited with status \(proc.terminationStatus) before registering "
            + "as an app when launched with --remote-debugging-port (a second instance of an "
            + "already-running app usually hands off to the first and exits; some binaries reject "
            + "unknown flags)")
      }
      usleep(50_000)
    }
  }
  guard let app else {
    throw HelperError("launch timed out: \(exe.lastPathComponent) (pid \(pid)) did not register as an app within 15s")
  }
  let portDeadline = Date().addingTimeInterval(CDP_PORT_WAIT_S)
  while Date() < portDeadline {
    if loopbackPortAccepting(port) {
      return .up(app, port, Int(Date().timeIntervalSince(t0) * 1000))
    }
    if processIsGone(pid) { break }
    usleep(50_000)
  }
  return .noPort(
    app, port,
    "\(exe.lastPathComponent) (pid \(pid)) did not open a DevTools port within "
      + "\(Int(CDP_PORT_WAIT_S))s of launch — it ignores --remote-debugging-port (an Electron "
      + "fuse, or the app filters its own argv)")
}

/// server 动手前的查询：这个 pid 有没有我们记下的调试端口。走 resolveApp，所以应用同意闸
/// 和接管边界对 desktop_web 的每一步都生效；`op` 让菜单栏面板的「它在干什么」一栏跟上。
func cmdCdpPort(_ params: [String: Any]) throws -> [String: Any] {
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  for (p, _) in cdpPorts where processIsGone(p) {
    cdpPorts.removeValue(forKey: p)
    cdpProcesses.removeValue(forKey: p)
  }
  guard let port = cdpPorts[pid] else {
    let name = app.localizedName ?? "pid \(pid)"
    let chromium = app.bundleURL.flatMap(chromiumBundleKind) != nil
    throw HelperError(
      chromium
        ? "cdp_unavailable: \(name) (pid \(pid)) is running WITHOUT a DevTools port. CDP only works "
          + "for a process THIS agent launched itself — the port is a launch argument, it cannot be "
          + "attached to a running app — so this channel covers processes opened with desktop_app "
          + "{op:\"open\"} (cdp on by default for Electron / CEF apps) whose open reported cdp:{port}, "
          + "and nothing the user started. Drive this one through desktop_query / desktop_do, or "
          + "ask the user whether it may be quit and reopened by the agent (never quit it yourself)."
        : "cdp_unavailable: \(name) (pid \(pid)) is not an Electron / CEF app; desktop_web only "
          + "speaks to Chromium renderers. Use desktop_query / desktop_do.")
  }
  if let op = params["op"] as? String {
    let verb: String
    switch op {
    case "click": verb = "点击"
    case "type": verb = "输入"
    case "key": verb = "按键"
    default: verb = "查看"
    }
    lastActionByPid[pid] = (verb, Date())
  }
  return ["pid": pid, "port": port, "app": appInfo(app)]
}

func cmdQuit(_ params: [String: Any]) throws -> [String: Any] {
  // 先拒隐式目标，再解析：解析会过闸，闸会为「退出前台应用」弹一个确认面板——人点了允许、
  // 命令却因为没点名被拒，那次确认就白问了（原来的顺序正是这样）。
  guard params["pid"] != nil || params["app"] != nil else {
    throw HelperError("refusing to quit the frontmost app implicitly; name it explicitly")
  }
  let app = try resolveApp(params)
  // the user took manual control precisely to stop the agent — quitting the app
  // out from under them is the worst thing that could still get through
  let ok = app.terminate()  // graceful terminate only — apps may prompt to save; never force
  return ["requested": ok, "app": appInfo(app)]
}

func cmdWindows(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  let axApp = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(axApp, 2.0)
  let ws = allAXWindows(axApp)
  let focused = axAttr(axApp, kAXFocusedWindowAttribute as String).map { $0 as! AXUIElement }
  var out: [[String: Any]] = []
  for (i, w) in ws.enumerated() {
    var d: [String: Any] = ["index": i]
    if let t = axString(w, kAXTitleAttribute as String) { d["title"] = t }
    if axBool(w, kAXMinimizedAttribute as String) == true { d["minimized"] = true }
    if let f = focused, CFEqual(f, w) { d["focused"] = true }
    if let p = axPoint(w, kAXPositionAttribute as String),
      let s = axSize(w, kAXSizeAttribute as String)
    {
      d["frame"] = [Int(p.x), Int(p.y), Int(s.width), Int(s.height)]
    }
    out.append(d)
  }
  return ["app": appInfo(app), "windows": out]
}

func cmdScroll(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  var pid: pid_t
  var point: CGPoint
  var anchor: AXUIElement? = nil
  var refOpt = params["ref"] as? String
  if refOpt == nil, let sel = params["selector"] as? String {
    refOpt = try refFromSelector(params, sel: sel, requireOne: true)
  }
  if let ref = refOpt {
    guard let (el, p) = try refs.lookup(ref) else {
      throw HelperError("stale_ref: \(ref) is from an earlier read; call read again")
    }
    pid = p
    anchor = el
    point = try pointerPoint(el, ref: ref)
  } else {
    let app = try resolveApp(params)
    pid = app.processIdentifier
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 2.0)
    if let w = allAXWindows(axApp).first { anchor = w }
    if let x = params["x"] as? Double, let y = params["y"] as? Double {
      point = CGPoint(x: x, y: y)
    } else if let w = anchor,
      let pos = axPoint(w, kAXPositionAttribute as String),
      let sz = axSize(w, kAXSizeAttribute as String)
    {
      point = CGPoint(x: pos.x + sz.width / 2, y: pos.y + sz.height / 2)
    } else {
      throw HelperError("no window to scroll; pass x/y or ref")
    }
  }
  let dy = (params["dy"] as? Int) ?? -5  // negative = scroll down (content up)
  let dx = (params["dx"] as? Int) ?? 0

  // background-safe path: adjust the enclosing scroll area's scrollbar via AX
  if let start = anchor {
    var cursor: AXUIElement? = start
    var scrollArea: AXUIElement? =
      axString(start, kAXRoleAttribute as String) == "AXScrollArea" ? start : nil
    if scrollArea == nil {
      for _ in 0..<8 {
        guard let c = cursor, let parent = axAttr(c, kAXParentAttribute as String) else { break }
        let p = parent as! AXUIElement
        if axString(p, kAXRoleAttribute as String) == "AXScrollArea" {
          scrollArea = p
          break
        }
        cursor = p
      }
      // a window anchor: look one level down for a scroll area
      if scrollArea == nil, axString(start, kAXRoleAttribute as String) == "AXWindow" {
        scrollArea = axChildren(start).first {
          axString($0, kAXRoleAttribute as String) == "AXScrollArea"
        }
      }
    }
    if let area = scrollArea,
      let bar = axAttr(area, "AXVerticalScrollBar"),
      let current = (axAttr((bar as! AXUIElement), kAXValueAttribute as String) as? NSNumber)?
        .doubleValue
    {
      let next = min(1.0, max(0.0, current + Double(-dy) * 0.05))
      if AXUIElementSetAttributeValue(
        (bar as! AXUIElement), kAXValueAttribute as CFString, NSNumber(value: next))
        == .success
      {
        return ["method": "ax_scrollbar", "from": current, "to": next]
      }
    }
  }

  // AX 里没有滚动条 —— 先试事件记录，不行再借焦点。
  // 有 anchor（调用方点名了元素）时，窗口以那个元素为准；只给了坐标时，窗口以屏幕上
  // 压在最上面的那个为准（见 topAppWindow）——"这个像素上的东西"就是这个意思。
  var scrollDest: (id: CGWindowID, origin: CGPoint)? = nil
  if anchor == nil {
    scrollDest = topAppWindow(pid, at: point).map { (id: $0.id, origin: $0.frame.origin) }
  }
  if scrollDest == nil, let el = anchor ?? elementAtScreenPoint(point, pid: pid),
    let win = ancestorWindow(el), let wf = elementFrame(win), let wid = axWindowID(win),
    wf.contains(point)
  {
    scrollDest = (id: wid, origin: wf.origin)
  }
  if BackgroundPointer.status().available, let d = scrollDest {
    if backgroundScroll(
      at: point, window: d.id, windowOrigin: d.origin, dx: Int(dx), dy: Int(dy))
    {
      return ["method": "event_record", "at": [Int(point.x), Int(point.y)], "activated": false]
    }
  }

  // 事件记录也不成 — real wheel event via micro-activation + HID
  withOverlaySuppressed(pid) {
    withActivation(pid) {
      let savedCursor = CGEvent(source: nil)?.location
      warpAndVerify(point)  // wheel events route by real pointer position
      let src = CGEventSource(stateID: .hidSystemState)
      let ev = CGEvent(
        scrollWheelEvent2Source: src, units: .line, wheelCount: 2, wheel1: Int32(dy),
        wheel2: Int32(dx), wheel3: 0)
      ev?.postAsAgent()
      usleep(80_000)
      if let s = savedCursor { CGWarpMouseCursorPosition(s) }
    }
  }
  try throwIfInterfered()
  return [
    "scrolled": [dx, dy], "at": [Int(point.x), Int(point.y)],
    "method": "hid_activated", "activated": lastActivationOK,
    "interference": lastInterference as Any,
  ]
}

func cmdDrag(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  // A ref carries the pid it came from. Without adopting it, a drag between two
  // refs with no explicit `app` is attributed to whatever happens to be frontmost
  // — so the takeover guard would check the wrong app and let the drag through,
  // and the wrong app's overlay would be hidden for it. (cmdScroll already takes
  // the pid from its ref; this is the same rule.)
  var pid = app.processIdentifier
  var refPid: pid_t? = nil
  func pointFrom(_ prefix: String) throws -> CGPoint {
    var refOpt = params[prefix + "_ref"] as? String
    if refOpt == nil, let sel = params[prefix + "_selector"] as? String {
      refOpt = try refFromSelector(params, sel: sel, requireOne: true)
    }
    if let ref = refOpt {
      guard let (el, p) = try refs.lookup(ref) else { throw HelperError("stale_ref: \(ref)") }
      refPid = p
      return try pointerPoint(el, ref: ref)
    }
    guard let x = params[prefix + "_x"] as? Double, let y = params[prefix + "_y"] as? Double
    else {
      throw HelperError(
        "missing \(prefix)_x/\(prefix)_y, \(prefix)_ref or \(prefix)_selector")
    }
    return CGPoint(x: x, y: y)
  }
  let from = try pointFrom("from")
  let to = try pointFrom("to")
  if params["app"] == nil, params["pid"] == nil, let p = refPid { pid = p }

  // 拖拽和点击是同一件事的两半，没有理由一半后台一半抢焦点。条件是两端落在**同一个
  // 窗口**里：事件记录是按窗口寻址的，跨窗口的拖拽（把东西拖到另一个应用里）没法用
  // 这条路表达，那种情况老老实实回落。
  // Same window question as click_at, same answer: what is on top at the start
  // point. Both ends still have to land in that one window — the record channel
  // addresses a window, so a drag that leaves it cannot be expressed here.
  var dragDest = topAppWindow(pid, at: from).map { (id: $0.id, frame: $0.frame) }
  if dragDest == nil, let el = elementAtScreenPoint(from, pid: pid), let win = ancestorWindow(el),
    let wf = elementFrame(win), let wid = axWindowID(win)
  {
    dragDest = (id: wid, frame: wf)
  }
  if BackgroundPointer.status().available, let d = dragDest,
    d.frame.contains(from), d.frame.contains(to)
  {
    if backgroundDrag(from: from, to: to, window: d.id, windowOrigin: d.frame.origin) {
      return [
        "from": [Int(from.x), Int(from.y)], "to": [Int(to.x), Int(to.y)],
        "method": "event_record", "activated": false, "window": Int(d.id),
      ]
    }
  }

  withOverlaySuppressed(pid) { hidMouse(at: from, pid: pid, dragTo: to) }
  try throwIfInterfered()
  return [
    "from": [Int(from.x), Int(from.y)], "to": [Int(to.x), Int(to.y)],
    "method": "hid_activated", "activated": lastActivationOK,
    "interference": lastInterference as Any,
  ]
}

func matchesQuery(_ d: [String: Any], _ q: String) -> Bool {
  for key in ["title", "value", "desc", "placeholder", "role", "subrole", "path"] {
    if let s = d[key] as? String, s.lowercased().contains(q) { return true }
  }
  return false
}

func cmdClickAt(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  guard let x = params["x"] as? Double, let y = params["y"] as? Double else {
    throw HelperError("missing x/y")
  }
  let point = CGPoint(x: x, y: y)
  let clicks = max(1, min((params["clicks"] as? Int) ?? 1, 3))

  // Same two channels as the ref path. A bare coordinate means "whatever is at
  // this pixel", so the delivery window is the one that is ON TOP there — asked of
  // the window server, which unlike the accessibility tree can see every window an
  // app has (see topAppWindow). The hit test stays as the fallback for the case the
  // window server cannot speak to: a window that is not on screen at all, which
  // this channel is still allowed to click.
  // 删除类闸门刚在 resolveApp 里对同一个点做过这次命中测试，两秒内直接复用
  let hit = elementAtScreenPointCached(point, pid: app.processIdentifier)
  var dest = topAppWindow(app.processIdentifier, at: point).map { (id: $0.id, origin: $0.frame.origin) }
  if dest == nil, let el = hit, let win = ancestorWindow(el), let wf = elementFrame(win),
    let wid = axWindowID(win), wf.contains(point)
  {
    dest = (id: wid, origin: wf.origin)
  }
  if BackgroundPointer.status().available, let d = dest {
    let ok = backgroundClick(
      at: point, window: d.id, windowOrigin: d.origin, clicks: clicks,
      right: (params["button"] as? String) == "right")
    if ok {
      return [
        "clicked": [Int(x), Int(y)], "clicks": clicks, "method": "event_record",
        "activated": false, "window": Int(d.id),
      ]
    }
  }

  withOverlaySuppressed(app.processIdentifier) {
    hidMouse(
      at: point, pid: app.processIdentifier, right: (params["button"] as? String) == "right",
      // The window that is on top at this pixel is the one the click must reach —
      // not merely "some window of this app", and not the one the accessibility
      // tree happened to name when something it cannot see is covering the point.
      clickCount: clicks, expectedWindow: dest?.id ?? hit.flatMap(axWindowID))
  }
  try throwIfInterfered()
  return [
    "clicked": [Int(x), Int(y)], "clicks": clicks, "method": "hid_activated",
    "activated": lastActivationOK,
    "interference": lastInterference as Any,
  ]
}

// MARK: - script: the app's own object model
//
// The accessibility tree describes what the interface LOOKS like. An app's
// scripting dictionary describes what the app HAS: Mail's messages, Numbers'
// cells, Finder's items. That is a whole layer above pixels and rows — the
// closest thing the desktop has to agent-in-chrome's `eval`, and it is public,
// old, and needs no window to be visible.
//
// It is a TIER, not a replacement: measured on this machine, 15 of ~70 installed
// third-party apps ship a dictionary (plus 12 Apple ones). An app without one has
// to be TOLD it has none — an empty result would read as "nothing there".
//
// Permission is Apple Events TCC, granted per (this helper → that app) pair. That
// is the same shape as our own per-app consent, and it is the user's to answer.

/// Does this app expose a scripting interface at all, and where is its dictionary?
func scriptCapabilities(_ app: NSRunningApplication) -> [String: Any] {
  var out: [String: Any] = ["app": appInfo(app), "scriptable": false]
  guard let url = app.bundleURL else { return out }
  let res = url.appendingPathComponent("Contents/Resources")
  let sdefs = (try? FileManager.default.contentsOfDirectory(atPath: res.path))?
    .filter { $0.hasSuffix(".sdef") } ?? []
  var enabled = false
  if let plist = NSDictionary(contentsOf: url.appendingPathComponent("Contents/Info.plist")) {
    enabled = (plist["NSAppleScriptEnabled"] as? Bool) ?? false
      || (plist["OSAScriptingDefinition"] != nil)
  }
  if let first = sdefs.first {
    out["scriptable"] = true
    out["dictionary"] = res.appendingPathComponent(first).path
  } else if enabled {
    out["scriptable"] = true
    out["dictionary"] = "declared in Info.plist (no .sdef file in the bundle)"
  } else {
    out["note"] =
      "\(app.localizedName ?? "this app") ships no scripting dictionary — there is no object "
      + "model to talk to. Drive it through desktop_query / desktop_do instead."
  }
  return out
}

/// Automation（Apple Events）授权现在是什么状态——**不弹面板地**问。
///
/// 实测（2026-09-03，NO-FOREGROUND-ROUTES 实验六）：对一个还没授权的应用发第一条
/// Apple Event，系统在用户屏幕正中弹 TCC 面板，面板**抢前台并一直挡着**，osascript
/// 阻塞到面板被回答或请求进程被杀。「绝不抢前台」在这里只能靠先问：
/// AEDeterminePermissionToAutomateTarget(askUserIfNeeded: false) 只查不弹——
/// noErr 已授权；-1744（errAEEventWouldRequireUserConsent）还没问过，发了就会弹；
/// -1743（errAEEventNotPermitted）发了会直接失败、不再弹：用户拒过，或者宿主在沙盒里
/// 没有 Apple Events 的 entitlement（子进程继承沙盒，两种在这个返回值上分不开，
/// 靠 APP_SANDBOX_CONTAINER_ID 区分说法）。
/// 查的是本进程对目标应用的授权；TCC 记在 responsible process（宿主）头上，
/// osascript 子进程同样算到它，面板和设置里写的也是它的名字（见 responsibleHostName）。
/// 这个 API 10.14 起才有；更老的系统或符号缺失时返回 .unavailable，行为退回「直接发」。
enum AutomationPermission: String {
  case granted, undetermined, denied
  case notRunning = "not_running"
  case unavailable, unknown
}

func automationPermission(pid: pid_t) -> (state: AutomationPermission, status: OSStatus) {
  guard #available(macOS 10.14, *) else { return (.unavailable, 0) }
  let target = NSAppleEventDescriptor(processIdentifier: pid)
  guard let desc = target.aeDesc else { return (.unavailable, -1) }
  let wild = AEEventClass(typeWildCard)
  let status = AEDeterminePermissionToAutomateTarget(desc, wild, AEEventID(wild), false)
  switch status {
  case noErr: return (.granted, status)
  case OSStatus(errAEEventWouldRequireUserConsent): return (.undetermined, status)
  case OSStatus(errAEEventNotPermitted): return (.denied, status)
  case OSStatus(procNotFound): return (.notRunning, status)
  default: return (.unknown, status)
  }
}

/// TCC 把 Apple Events 的授权记在 **responsible process** 上——终端里跑的 agent 是那个
/// 终端，桌面应用里跑的是那个应用；axd 自己从不出现在设置里。名字必须运行时查：
/// 这个项目装到谁的机器上、宿主是什么，事先不知道。先问 libquarantine 的
/// responsibility_get_pid_responsible_for_pid（TCC 用的就是它；私有符号，缺了就退回
/// 沿父进程链找第一个有 bundle 的应用），都问不到就说「宿主应用」。
func responsibleHostName() -> String {
  typealias RespFn = @convention(c) (pid_t) -> pid_t
  var candidates: [pid_t] = []
  if let sym = dlsym(dlopen(nil, RTLD_LAZY), "responsibility_get_pid_responsible_for_pid") {
    let fn = unsafeBitCast(sym, to: RespFn.self)
    let r = fn(getpid())
    if r > 0, r != getpid() { candidates.append(r) }
  }
  var cur: pid_t = getpid()
  for _ in 0..<8 {
    guard let pp = parentPid(cur) else { break }
    candidates.append(pp)
    cur = pp
  }
  for pid in candidates {
    if let app = NSRunningApplication(processIdentifier: pid), app.bundleIdentifier != nil,
      let n = app.localizedName, !n.isEmpty
    {
      return n
    }
  }
  return "the app hosting this agent"
}

func cmdScript(_ params: [String: Any]) throws -> [String: Any] {
  // 先解析目标、后过闸：下面的静态拒绝（shell / 合成按键）和 not_scriptable 不该先让用户
  // 回答一次授权或删除确认——那次回答会白问。闸在检查都通过之后过一次。
  let app = try resolveAppUnrecorded(params)
  let op = (params["op"] as? String) ?? "run"
  if op == "capabilities" {
    currentCommand = "read"  // 只读应用包里的字典，不是动作：过同意闸，不过托管/删除闸
    noteAction(pid: app.processIdentifier)
    try enforceBoundaries(pid: app.processIdentifier)
    var caps = scriptCapabilities(app)
    // 有字典还不够：还得知道发过去会不会弹面板。查是免费的，弹是抢前台。
    if (caps["scriptable"] as? Bool) == true {
      let perm = automationPermission(pid: app.processIdentifier)
      caps["automation"] = perm.state.rawValue
      caps["automationHost"] = responsibleHostName()
      if perm.state == .unavailable || perm.state == .unknown {
        caps["automationNote"] =
          "consent could not be checked without prompting (AE status \(perm.status)); "
          + "run may raise the system's Automation panel"
      }
    }
    return caps
  }
  if op == "shortcuts" { return try cmdShortcuts(params) }
  if op == "shortcut_run" {
    // 换成它自己的命令名再走一遍：确认闸按 currentCommand 认操作，"script" 不在
    // 它的表里，而 shortcut_run 在。
    currentCommand = "shortcut_run"
    return try cmdShortcutRun(params)
  }
  guard op == "run" else {
    throw HelperError("unknown op \"\(op)\" for script; use run | capabilities | shortcuts | shortcut_run")
  }
  guard let script = params["script"] as? String, !script.isEmpty else {
    throw HelperError("script: missing `script`")
  }
  let language = (params["language"] as? String ?? "applescript").lowercased()
  let timeout = Double((params["timeout_ms"] as? Int) ?? 15000) / 1000.0
  let name = app.localizedName ?? app.bundleIdentifier ?? "the app"

  let caps = scriptCapabilities(app)
  if (caps["scriptable"] as? Bool) != true {
    throw HelperError(
      "not_scriptable: \(name) ships no scripting dictionary, so there is nothing to send an "
        + "Apple Event to. Use desktop_query / desktop_do on its interface instead.")
  }

  // Two things a script must NOT be used for, because both walk around a gate that
  // exists for a reason. Refused outright rather than gated: the agent already has
  // a sanctioned way to do each, and a second way with weaker rules is exactly the
  // shape of the hole agent-in-chrome found when its gate hung on tool names.
  let flat = script.replacingOccurrences(of: " ", with: "").lowercased()
  if flat.contains("doshellscript") || flat.contains("$.nstask")
    || flat.contains("objc.import(\"stdlib\")") || flat.contains("doscript")
  {
    throw HelperError(
      "shell_via_script_refused: this script runs SHELL COMMANDS through \(name) "
        + "(do shell script / do script / NSTask). That bypasses the approval your own "
        + "shell tool applies, and it does not need a terminal to do it. To run a command, "
        + "use your own shell/Bash tool. To drive a terminal's UI, desktop_type_shell is the "
        + "one path the host prompts for separately.")
  }
  if flat.contains("keystroke") || flat.contains("keycode") {
    throw HelperError(
      "keystroke_via_script_refused: synthesising keystrokes through a script sends text to "
        + "whatever is frontmost, which is precisely what the per-app text-input tier decides "
        + "(terminals are refused by default). Use desktop_input — it targets one app and is "
        + "judged per app.")
  }

  // A script can do anything the app can do, and the label check that guards
  // clicks has no control to read here — so the SCRIPT TEXT is what gets checked
  // (destructiveIntent 的 "script" 分支，面板上写的是命中的那个词)。原来把命中的脚本
  // 冒充成 "quit" 过闸，确认面板上写的是「退出应用」——一条删邮件的脚本被说成退出。
  // Same gate, same human, different evidence. currentCommand 由 handle() 设成 "script"。
  noteAction(pid: app.processIdentifier)
  try enforceBoundaries(pid: app.processIdentifier)

  // 发之前先查 Automation 授权（见 automationPermission）。还没问过的应用，第一条
  // Apple Event 会在用户屏幕正中弹出抢前台的 TCC 面板并一直挡着——只有 agent 显式带
  // allow_prompt:true 才允许触发；否则结构化拒绝，把授权路径说清楚。
  let allowPrompt = (params["allow_prompt"] as? Bool) == true
  let perm = automationPermission(pid: app.processIdentifier)
  let hostName = responsibleHostName()
  let settingsPath =
    "System Settings > Privacy & Security > Automation > \(hostName) > \(name)"
  let sandboxed = ProcessInfo.processInfo.environment["APP_SANDBOX_CONTAINER_ID"] != nil
  var promptNote: String? = nil
  switch perm.state {
  case .granted, .notRunning:
    break
  case .unavailable, .unknown:
    // 查不了（老系统、符号缺失、意外状态码）就照旧发，但把「可能会弹面板」说出来，
    // 而不是假装查过。
    promptNote =
      "Automation consent could not be checked beforehand (\(perm.state.rawValue), AE status "
      + "\(perm.status)); if \(hostName) had not been granted access to \(name) yet, the "
      + "system's Automation panel may have appeared and taken the foreground"
  case .denied:
    throw HelperError(
      "automation_denied: \(hostName) is not allowed to send Apple Events to \(name) "
        + "(AE status \(perm.status)). "
        + (sandboxed
          ? "\(hostName) runs sandboxed and its sandbox does not allow Apple Events to \(name), "
            + "so no prompt will ever appear and no setting can enable it. "
          : "The user answered the Automation prompt with Don't Allow, and the system will not "
            + "ask again on its own. Ask the user to enable it under \(settingsPath), or to run "
            + "`tccutil reset AppleEvents` for a fresh prompt. ")
        + "Until then, drive \(name) through desktop_query / desktop_do instead.")
  case .undetermined:
    guard allowPrompt else {
      throw HelperError(
        "automation_consent_needed: the user has not yet decided whether \(hostName) may "
          + "automate \(name), so the first Apple Event would pop the system's Automation "
          + "panel in the middle of the screen — it TAKES THE FOREGROUND and stays on top "
          + "until answered (measured; see docs/NO-FOREGROUND-ROUTES.md, experiment 6). "
          + "Not sent. Either tell the user first and call again with allow_prompt:true so "
          + "they can answer the panel, ask them to pre-approve it under \(settingsPath), "
          + "or drive \(name) through desktop_query / desktop_do instead.")
    }
    promptNote =
      "the user had not yet decided on Automation for \(name); this call was allowed to "
      + "raise the system panel (allow_prompt:true), which takes the foreground until answered"
  }

  // Run through osascript rather than in-process OSAKit for one reason: a script
  // that hangs (a modal dialog, a busy app) must be abandonable, and only a
  // subprocess can be. The Apple Events consent prompt names this helper's host.
  let wrapped: String
  if language.hasPrefix("java") {
    wrapped = script
  } else if (params["raw"] as? Bool) == true {
    wrapped = script
  } else {
    // The common case is "do this to that app", so the tell block is implied —
    // pass raw:true when the script has to talk to several apps itself.
    wrapped = "tell application \"\(name)\"\n\(script)\nend tell"
  }

  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
  proc.arguments = language.hasPrefix("java") ? ["-l", "JavaScript", "-"] : ["-"]
  let inPipe = Pipe(), outPipe = Pipe(), errPipe = Pipe()
  proc.standardInput = inPipe
  proc.standardOutput = outPipe
  proc.standardError = errPipe
  try proc.run()
  inPipe.fileHandleForWriting.write(wrapped.data(using: .utf8) ?? Data())
  inPipe.fileHandleForWriting.closeFile()

  var timedOut = false
  let watchdog = DispatchWorkItem {
    if proc.isRunning {
      timedOut = true
      proc.terminate()
    }
  }
  DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: watchdog)
  // 两条管道并行读：先把 stdout 读到头再读 stderr，脚本往 stderr 写满 64KB（管道缓冲）
  // 就会卡住等我们，我们又在等它的 stdout——互相等到看门狗把它杀掉，报成超时。
  var errData = Data()
  let errDone = DispatchSemaphore(value: 0)
  DispatchQueue.global().async {
    errData = errPipe.fileHandleForReading.readDataToEndOfFile()
    errDone.signal()
  }
  let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
  errDone.wait()
  proc.waitUntilExit()
  watchdog.cancel()

  let stdoutText = (String(data: outData, encoding: .utf8) ?? "")
    .trimmingCharacters(in: .whitespacesAndNewlines)
  let stderrText = (String(data: errData, encoding: .utf8) ?? "")
    .trimmingCharacters(in: .whitespacesAndNewlines)

  if timedOut {
    throw HelperError(
      "script_timeout: the script was still running after \(Int(timeout * 1000))ms and was "
        + "stopped. This is a TIMEOUT, not a refusal — the app may be showing a modal dialog "
        + "of its own (desktop_query reports it as activeSheet), or simply be busy.")
  }
  guard proc.terminationStatus == 0 else {
    // The app's own error text, verbatim, including its error number: "it failed"
    // is not an answer, and paraphrasing an error is how the real cause gets lost.
    throw HelperError(
      "script_error: \(name) rejected the script (osascript exit \(proc.terminationStatus)). "
        + "It said: \(stderrText.isEmpty ? "(nothing)" : stderrText)")
  }
  var out: [String: Any] = ["app": appInfo(app), "result": stdoutText, "language": language]
  if !stderrText.isEmpty { out["stderr"] = stderrText }
  if let promptNote { out["automationPrompt"] = promptNote }
  return out
}

// MARK: - stack: which toolkit, which doors
//
// 判定本身在 helper/stack.swift。这里只做两件事：解析目标，和决定用哪条解析——
// resolveAppUnrecorded 而不是 resolveApp，因为这条命令不碰应用（只读它在磁盘上的
// bundle，加一次 127.0.0.1 的只读 HTTP），按应用的同意闸是为「读它的界面」设的，
// 一次静态盘点不该替调用方把那个问题问出去。
func cmdStack(_ params: [String: Any]) throws -> [String: Any] {
  let app = try resolveAppUnrecorded(params)
  return stackDetail(app)
}

// MARK: - shortcuts: App Intents from the outside
//
// App Intents 只有一条对外的门：`shortcuts` 命令行跑一条**用户自己建好的**快捷指令。
// 单个 intent 不能从外部按名字调（那是 Siri / Shortcuts 应用内部的事），所以这里
// 能做的是：① 说清这个应用申报了 intents 没有、这台机器有没有 CLI；② 只读列出
// 现有快捷指令；③ 跑一条——走 shortcut_run，和 quit 一样过确认闸，每次都问。
// 不提供 --input-path 一类的参数：一条能读任意文件的快捷指令加上任意路径，
// 就是又一条绕开 shell 审批的路。

/// 一次 `shortcuts` 子进程，带超时。输出是 Shortcuts 的话，不是 helper 的。
private func runShortcutsCLI(_ args: [String], timeout: Double) throws -> (out: String, err: String, status: Int32, timedOut: Bool) {
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/bin/shortcuts")
  proc.arguments = args
  let outPipe = Pipe(), errPipe = Pipe()
  proc.standardOutput = outPipe
  proc.standardError = errPipe
  proc.standardInput = FileHandle.nullDevice
  try proc.run()
  var timedOut = false
  let watchdog = DispatchWorkItem {
    if proc.isRunning {
      timedOut = true
      proc.terminate()
    }
  }
  DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: watchdog)
  let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
  let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
  proc.waitUntilExit()
  watchdog.cancel()
  return (
    (String(data: outData, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
    (String(data: errData, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
    proc.terminationStatus, timedOut)
}

func cmdShortcuts(_ params: [String: Any]) throws -> [String: Any] {
  let app = try resolveApp(params)
  var out: [String: Any] = ["app": appInfo(app), "available": false]
  guard let url = app.bundleURL, detectStack(bundleURL: url).appIntents else {
    out["note"] =
      "\(app.localizedName ?? "this app") declares no App Intents (no Contents/Resources/"
      + "Metadata.appintents), so no Shortcut can address it as an app; a Shortcut may still drive "
      + "it through AppleScript or the interface, which is not what this channel is for."
    return out
  }
  guard shortcutsCLIAvailable() else {
    out["note"] = "the app declares App Intents, but /usr/bin/shortcuts is missing on this machine — there is no way to invoke them from outside Shortcuts itself."
    return out
  }
  out["available"] = true
  let r = try runShortcutsCLI(["list"], timeout: 10)
  if r.timedOut { throw HelperError("shortcuts_timeout: `shortcuts list` did not answer in 10s") }
  guard r.status == 0 else {
    throw HelperError("shortcuts_error: `shortcuts list` exited \(r.status): \(r.err)")
  }
  out["shortcuts"] = r.out.split(separator: "\n").map(String.init)
  out["note"] =
    "these are the USER's shortcuts, machine-wide — the list does not say which of them touch "
    + "this app. To run one: desktop_script {op:\"shortcut_run\", name}; the user is asked "
    + "every time, by name."
  return out
}

func cmdShortcutRun(_ params: [String: Any]) throws -> [String: Any] {
  guard let name = params["name"] as? String, !name.isEmpty else {
    throw HelperError("shortcut_run: missing `name` (as shown by op shortcuts)")
  }
  guard shortcutsCLIAvailable() else {
    throw HelperError("shortcuts_unavailable: /usr/bin/shortcuts is missing on this machine")
  }
  // resolveApp → enforceBoundaries：按应用同意 + 托管/接管边界 + 确认面板
  // （destructiveIntent 对 shortcut_run 每次都返回 intent，所以每次都问）。
  let app = try resolveApp(params)
  let timeout = Double((params["timeout_ms"] as? Int) ?? 30000) / 1000.0
  let r = try runShortcutsCLI(["run", name], timeout: timeout)
  if r.timedOut {
    throw HelperError(
      "shortcut_timeout: \"\(name)\" was still running after \(Int(timeout * 1000))ms and was "
        + "stopped — a shortcut that waits for input or shows its own UI looks like this.")
  }
  guard r.status == 0 else {
    throw HelperError("shortcut_error: \"\(name)\" exited \(r.status). Shortcuts said: \(r.err.isEmpty ? "(nothing)" : r.err)")
  }
  var out: [String: Any] = ["app": appInfo(app), "shortcut": name, "result": r.out]
  if !r.err.isEmpty { out["stderr"] = r.err }
  return out
}

// MARK: - log: asking the app what happened
//
// "I clicked and nothing happened" has three very different causes — the click
// never landed, the app is busy, the app took it and failed — and the accessibility
// tree cannot tell them apart. Unified logging can: it is the desktop's answer to
// a browser console, it is public, and it needs no extra permission for the user's
// own processes.
func cmdLog(_ params: [String: Any]) throws -> [String: Any] {
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let seconds = min(max((params["seconds"] as? Int) ?? 30, 1), 300)
  let maxLines = min(max((params["lines"] as? Int) ?? 50, 1), 500)

  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/bin/log")
  proc.arguments = [
    "show", "--last", "\(seconds)s", "--predicate", "processID == \(pid)",
    "--style", "compact", "--info",
  ]
  let pipe = Pipe()
  proc.standardOutput = pipe
  // 没人读的 Pipe 写满 64KB 就会让 `log show` 卡住直到看门狗杀它；stderr 这里用不着，直接丢
  proc.standardError = FileHandle.nullDevice
  try proc.run()
  // `log show` occasionally takes a long time on a busy machine; a wait with no
  // ceiling would hand the whole helper over to it.
  let watchdog = DispatchWorkItem { if proc.isRunning { proc.terminate() } }
  DispatchQueue.global().asyncAfter(deadline: .now() + 20, execute: watchdog)
  let data = pipe.fileHandleForReading.readDataToEndOfFile()
  proc.waitUntilExit()
  watchdog.cancel()

  let raw = String(data: data, encoding: .utf8) ?? ""
  // Drop log's own chrome: the filter banner, the column header, and the trailing
  // counts. What is left is what the app actually said.
  let lines = raw.split(separator: "\n", omittingEmptySubsequences: true)
    .map(String.init)
    .filter {
      !$0.hasPrefix("Filtering the log data")
        && !$0.hasPrefix("Timestamp")
        && !$0.hasPrefix("--------")
        && !$0.isEmpty
    }
  let kept = Array(lines.suffix(maxLines))
  var out: [String: Any] = [
    "app": appInfo(app), "pid": Int(pid), "seconds": seconds, "lines": kept,
  ]
  if lines.count > kept.count { out["truncated"] = lines.count - kept.count }
  if kept.isEmpty {
    out["note"] =
      "this process logged nothing in the last \(seconds)s — which is itself an answer "
      + "(it is not stuck in a logging loop, and it did not report an error). Widen "
      + "`seconds` if the action was longer ago."
  }
  return out
}

func cmdScreenshot(_ params: [String: Any]) throws -> [String: Any] {
  guard CGPreflightScreenCaptureAccess() else {
    throw HelperError(
      "screen_recording_not_granted: screenshots need Screen Recording permission. "
        + "Everything else (read/click/type) works without it — prefer `read`.")
  }
  // stage:true 截整块舞台显示器（上面只有 agent 搬上去的窗口）——见 helper/stage.swift
  if (params["stage"] as? Bool) == true { return try stage.screenshot() }
  // With a ref, capture the window that element is actually in. Without one,
  // "the first on-screen window of this pid" is a guess, and it guesses wrong for
  // exactly the case a screenshot is usually being taken for — a sheet or dialog
  // over its parent.
  var winId: Int
  if let ref = params["ref"] as? String {
    guard let (el, _) = try refs.lookup(ref) else {
      throw HelperError("stale_ref: \(ref) was never issued by this helper; query again")
    }
    guard let wid = axWindowID(el) else {
      throw HelperError("could not resolve a window for \(ref); omit `ref` to capture the app")
    }
    winId = Int(wid)
  } else {
    let app = try resolveApp(params)
    let pid = app.processIdentifier
    guard
      let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
        as? [[String: Any]]
    else { throw HelperError("could not list windows") }
    guard
      let win = infos.first(where: {
        ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid)
          && (($0[kCGWindowLayer as String] as? Int) ?? 1) == 0
      }), let n = win[kCGWindowNumber as String] as? Int
    else { throw HelperError("no on-screen window for pid \(pid)") }
    winId = n
  }
  // capture via the system's own screencapture tool (it picks the right backend per OS)
  let path = NSTemporaryDirectory() + "agent-on-mac-\(Int(Date().timeIntervalSince1970)).png"
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  proc.arguments = ["-x", "-o", "-l", String(winId), path]
  try proc.run()
  proc.waitUntilExit()
  guard proc.terminationStatus == 0, FileManager.default.fileExists(atPath: path) else {
    throw HelperError("screencapture failed (exit \(proc.terminationStatus))")
  }
  var size: [Int] = []
  if let img = NSImage(contentsOfFile: path), let rep = img.representations.first {
    size = [rep.pixelsWide, rep.pixelsHigh]
  }
  return ["path": path, "width": size.first ?? 0, "height": size.count > 1 ? size[1] : 0]
}

// MARK: - 前台归属：应用自己抢前台时怎么办
//
// 我们保证 agent 不抢用户的前台。但被操作的**应用自己会抢**——弹窗、下载完成、
// 或者干脆自己调 activate——用户看到的是"窗口自己跳到前面来了"，托管 UI 想避免的
// 那种意外原样发生。
//
// 做法刻意选了「还回去」而不是「拦住」。拦住要走私有接口去禁止一个进程上前台，
// 而那件事有个很坏的失败模式：**用户自己想切过去也切不过去**。还回去只可能把
// 用户放回他原来在的地方，最坏的情况是他看见一次闪动——围栏不会变成牢笼。
//
// 四条边界，缺一条这功能就会碍事：
//   1. 只在托管期间管（那是"agent 正在开这个应用"的明示状态）
//   2. 用户刚动过键鼠 → 不管（这多半就是用户自己切的，跟人抢是最糟的结果）
//   3. 我们自己要的激活 → 不管（微激活、desktop_app{activate} 都是主动要的）
//   4. 反复抢就停手 → 有些应用会一直抢，拉锯只会让屏幕闪个不停；停手并上报

/// 用户最近一次真实输入距今多久。合成事件也会刷新它，所以这只是"有人在动"的信号，
/// 不是身份证明——用它来决定**不做什么**（不跟人抢），而不是决定做什么。
func secondsSinceUserInput() -> Double {
  let anyEvent = CGEventType(rawValue: ~0) ?? .null
  return CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyEvent)
}

/// agent 自己要的激活：在这个时间窗口内到达的前台变更不算"应用自作主张"。
/// 守卫线程也读它，所以加锁（守卫不在 main 上跑，见 FrontGuard）。
var agentActivationUntil: [pid_t: Date] = [:]
let agentActivationLock = NSLock()

func noteAgentActivation(_ pid: pid_t, seconds: Double = 2.0) {
  agentActivationLock.lock(); defer { agentActivationLock.unlock() }
  agentActivationUntil[pid] = Date().addingTimeInterval(seconds)
}

func agentAskedForFront(_ pid: pid_t) -> Bool {
  agentActivationLock.lock(); defer { agentActivationLock.unlock() }
  guard let until = agentActivationUntil[pid] else { return false }
  return Date() < until
}

// MARK: - 毫秒级前台守卫（FrontGuard）
//
// 「被操作的应用自己上前台」从外部**预防不了**（2026-09-03 实测：对别的进程调
// TransformProcessType 返回 -600；SkyLight 的 SLSSetPreventsActivation /
// SLSSetAvoidsActivation / SLSSetDeferActivation 对目标窗口全部返回 0 却毫无作用；
// Electron 无视 `open -g` 与隐藏启动，1 秒内必定自激活）。能做的只有还回去——
// 而还回去的代价完全取决于**多快**。
//
// 原来的两条还回路径都慢：托管层靠 NSWorkspace 通知（经 main 派发）+ activate()，
// 动作层靠 25ms 轮询 + 500ms「等它稳定」，实测落地 +0.53s。那半秒里用户的按键会落进
// 被操作的应用，全屏 Space 的用户还会被整个切走（实测：Obsidian 激活后 +280ms 触发
// Space 29→1 的切换）。
//
// 这里换成：一根独立线程每 1ms 直接问 WindowServer 谁在前台（SLPSGetFrontProcess，
// 不经 NSWorkspace 也不经 main），一翻转就用 SLPSSetFrontProcessWithOptions 把用户
// 原来的应用设回去。实测（本机 14.5，1ms 轮询）：翻转到还回 **3–7ms**，全屏 Space
// 不再被切走，Claude 的焦点窗口原样保留；SLPS 和 NSRunningApplication.activate 两种
// 还法在这个粒度下都是个位数毫秒——慢的从来不是「还」，是「发现」。
//
// 四道边界与托管层同源，缺一不可：
//   1. 只守「被保护」的 pid：托管中且 agent 模式的应用、agent 刚拉起（activate:false）
//      的应用的启动期、以及动作层观察窗内的目标。别的应用上前台一律不管。
//   2. agent 自己要的激活不还（agentAskedForFront）。
//   3. 用户刚有**硬件**输入不还：读的是 HID 系统状态（.hidSystemState），agent 自己的
//      CGEventPostToPid / 事件记录投递不刷新它——所以 agent 一直在打字也不会把守卫
//      关掉；而用户 Cmd-Tab / 点击到那个应用是 HID 事件，守卫因此让路。
//   4. 短时间内还回超过上限就停手并记下来（10 秒 5 次；那边一次还回闪半秒，这边闪
//      5ms，拉锯的代价不同，但一个 10 秒抢 5 次的应用多半在等人回答什么）。
//
// 还回的目标是「用户最后待着的、不受保护的应用」，由守卫自己在同一根线程上跟踪；
// 找不到（已退出 / 本身受保护）就不动手。
struct SkyLightFront {
  typealias GetFrontFn = @convention(c) (UnsafeMutableRawPointer) -> OSStatus
  typealias SetFrontFn = @convention(c) (UnsafeMutableRawPointer, UInt32, UInt32) -> OSStatus
  typealias PsnPidFn = @convention(c) (UnsafeMutableRawPointer, UnsafeMutablePointer<pid_t>) -> OSStatus
  typealias PidPsnFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> OSStatus
  let getFront: GetFrontFn
  let setFront: SetFrontFn
  let psnToPid: PsnPidFn
  let pidToPsn: PidPsnFn
  /// kCPSUserGenerated：让 WindowServer 把这次设置当成用户发起的，别的应用随后的
  /// 「合作式激活」请求不会压过它。
  static let userGenerated: UInt32 = 0x200

  /// 这四个符号全是私有或已弃用的（SkyLight 的两个没有公开头文件；GetProcessPID /
  /// GetProcessForPID 是 Carbon 遗留，随时可能从新版 macOS 里消失）。任何一个解析不到，
  /// `shared` 就是 nil、守卫报 unavailable，托管层退回通知路径——不猜、不崩。
  /// 缺的是哪一个写进 `unavailableReason`，status 里能看见。
  static var unavailableReason: String? = nil
  static let shared: SkyLightFront? = {
    guard let h = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY) else {
      unavailableReason = "SkyLight.framework could not be loaded on this macOS"
      return nil
    }
    let selfHandle = dlopen(nil, RTLD_LAZY)
    var missing: [String] = []
    let gf = dlsym(h, "SLPSGetFrontProcess"); if gf == nil { missing.append("SLPSGetFrontProcess") }
    let sf = dlsym(h, "SLPSSetFrontProcessWithOptions"); if sf == nil { missing.append("SLPSSetFrontProcessWithOptions") }
    let pp = dlsym(selfHandle, "GetProcessPID"); if pp == nil { missing.append("GetProcessPID") }
    let pf = dlsym(selfHandle, "GetProcessForPID"); if pf == nil { missing.append("GetProcessForPID") }
    guard let gf, let sf, let pp, let pf else {
      unavailableReason = "private symbol(s) not found on this macOS: \(missing.joined(separator: ", "))"
      return nil
    }
    return SkyLightFront(
      getFront: unsafeBitCast(gf, to: GetFrontFn.self),
      setFront: unsafeBitCast(sf, to: SetFrontFn.self),
      psnToPid: unsafeBitCast(pp, to: PsnPidFn.self),
      pidToPsn: unsafeBitCast(pf, to: PidPsnFn.self))
  }()

  func frontPid() -> pid_t {
    var psn: (UInt32, UInt32) = (0, 0)
    let e = withUnsafeMutableBytes(of: &psn) { getFront($0.baseAddress!) }
    guard e == 0 else { return -1 }
    var pid: pid_t = 0
    let e2 = withUnsafeMutableBytes(of: &psn) { psnToPid($0.baseAddress!, &pid) }
    return e2 == 0 ? pid : -1
  }

  func bringToFront(_ pid: pid_t) -> Bool {
    var psn: (UInt32, UInt32) = (0, 0)
    guard withUnsafeMutableBytes(of: &psn, { pidToPsn(pid, $0.baseAddress!) }) == 0 else { return false }
    return withUnsafeMutableBytes(of: &psn) { setFront($0.baseAddress!, 0, Self.userGenerated) } == 0
  }
}

/// 硬件输入距今多久。与 secondsSinceUserInput 的区别：这个只数 HID 路径（真键鼠、
/// cghidEventTap 投递），agent 自己的 postToPid / 事件记录不算——所以它能回答
/// "是不是人刚动了"，而不只是"有没有人在动"。
func secondsSinceHardwareInput() -> Double {
  let anyEvent = CGEventType(rawValue: ~0) ?? .null
  return CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyEvent)
}

let FRONT_GUARD_POLL_US: useconds_t = 1_000
/// 用户硬件输入在这之内就不还：Cmd-Tab / 点击到那个应用都是他自己切的。与托管层的
/// 1.2s 同一个数：应用响应用户操作而激活可能晚半秒以上（fixture 的 Steal Front 就是
/// +0.5s），0.5s 会把用户自己引发的切换判成应用自作主张。
let FRONT_GUARD_USER_INPUT_S = 1.2
/// 短时间内的还回上限；超过就停手上报。看的是**爆发**而不是每分钟：Notes 的两段式激活
/// 是 1 秒内 2 次、Electron 启动 1 次，都正常；10 秒内 5 次以上只有「对话框循环」这类
/// 情形——那时应用多半在等人回答，继续还回帮不上忙。
let FRONT_GUARD_MAX_RESTORES = 5
let FRONT_GUARD_BURST_WINDOW_S = 10.0
/// 一次还回最多等它落地多久。实测 3–7ms；50ms 之外就认作没还上。
let FRONT_GUARD_VERIFY_MS = 50

// MARK: - 按键扣住—重放（HeldKeys）
//
// 守卫把应用自抢的前台在几毫秒内还回，但那几毫秒里用户敲的键已经按「当时谁在前台」
// 路由——落进被托管的应用，或者被托管 tap 吞掉。两种都是丢：那几个键本来是给他自己
// 正在用的应用的。这里把它们扣住，等前台还回落地后重放到 HID 流。
//
// 只扣「守卫正要还回」的那种情况：守卫在过完四道边界、决定动手的那一刻发布
// beginRestore，还回落地后 endRestore 重放。用户自己 Cmd-Tab 切过去的（边界 3 放行）
// 守卫不发布，按键走原来的吞掉—提示路径；那是围栏本来的行为。逃生快捷键在 tap 回调
// 里先于扣住判断放行，永远不扣。
//
// 重放事件带 eventSourceUserData 魔数：tap 见到魔数直接放行，第三方 tap 也看得到
// （原型 listen.swift 读到 userData=0x41474E54，front=用户的应用）。重放投到
// **session** tap 而不是原型用的 HID tap：实测（hidprobe，2026-09-03）投 HID 会刷新
// 守卫边界 3 读的 .hidSystemState 时钟，投 session 只刷新 combinedSessionState——
// 用 HID 投时，fixture 紧接着的第二次 activate 被守卫判成「硬件输入 0.08s 前——不跟
// 用户抢」而留在了前台；换 session 投后同一场景两次都还回。路由不受影响：session
// 级事件照样送到此刻的前台应用（用带注解的 session tap 读 eventTargetUnixProcessID
// 验过，落到用户的应用）。
//
// 有界：扣住超过 HELD_KEY_MAX_HOLD_S 没等到还回就丢弃并计数（tap 下一次见到键、或
// 守卫下一次开始/放弃时清）；一次最多扣 HELD_KEY_MAX_COUNT 个，多的丢弃计数。用户的键
// 不能被无限期攥着。
//
// 覆盖不到的缝：守卫每 1ms 轮询，翻转发生到 beginRestore 之间的键仍按旧路由走。
// 原型里人为把还回延到 300ms 才注入到键；真实窗口 3–7ms，这条是保险不是主力。
//
// 线程：tap 线程和守卫线程各自只经这个对象的锁访问，不碰 AppKit、不碰 locks 字典；
// main 只读计数给 status。
//
// 没有毫秒级守卫（SkyLight 私有符号缺失，frontGuard.available=false）时，beginRestore
// 永远不会被调用，offer 一律返回 false——tap 退回原来的纯吞掉行为，不需要另开开关。
let HELD_KEY_MAGIC: Int64 = 0x41474E54  // "AGNT"
let HELD_KEY_MAX_HOLD_S = 0.5
let HELD_KEY_MAX_COUNT = 64

final class HeldKeys {
  private let lock = NSLock()
  /// 扣住上限。默认取常量；测试钩子可以调小，好在不把用户切走 Space 的前提下验「超时丢弃」
  /// （真把还回拖到 500ms 以上会切走全屏用户的 Space，之后的翻转守卫按边界三放行，验不到）。
  var maxHoldS: Double = HELD_KEY_MAX_HOLD_S
  private var holdingPid: pid_t = -1
  private var holdingSince = Date.distantPast
  private var held: [CGEvent] = []
  private var heldCount: [pid_t: Int] = [:]
  private var replayedCount: [pid_t: Int] = [:]
  private var droppedCount: [pid_t: Int] = [:]

  /// 守卫线程：决定还回 pid 的那一刻。重复调用（还回没落地、下一拍重试）不重置起点，
  /// 超时是从第一次算的。
  func beginRestore(_ pid: pid_t) {
    lock.lock(); defer { lock.unlock() }
    if holdingPid == pid { return }
    if holdingPid != -1 { dropLocked() }  // 换了对象：上一个的扣住已经没意义
    holdingPid = pid
    holdingSince = Date()
  }

  /// 守卫线程：还回落地 → 重放；没还上且不再重试 → 丢弃计数。
  /// 返回重放/丢弃的个数，写进守卫的事件记录。
  @discardableResult
  func endRestore(_ pid: pid_t, restored: Bool) -> (replayed: Int, dropped: Int) {
    lock.lock()
    guard holdingPid == pid else { lock.unlock(); return (0, 0) }
    // 落地太晚也不重放：半秒前的键现在才送到，用户多半已经重打过一遍。
    let restored = restored && Date().timeIntervalSince(holdingSince) <= maxHoldS
    holdingPid = -1
    // 原型里 `let replay = held`（-O）拿到的是空数组，`Array(held)` 才对；那里 held 是
    // main.swift 顶层脚本变量、由 @convention(c) 回调和另一根线程共用，没有查到是
    // 优化器的哪条假设让它把跨线程写丢了。这里 held 是类的私有属性、两端都只经方法
    // 和同一把锁访问，并且仍显式复制——用真实 helper 验过 heldKeys == replayedKeys。
    let batch = Array(held)
    held.removeAll()
    if !restored { droppedCount[pid, default: 0] += batch.count }
    lock.unlock()
    guard restored else { return (0, batch.count) }
    for e in batch {
      e.setIntegerValueField(.eventSourceUserData, value: HELD_KEY_MAGIC)
      e.post(tap: .cgSessionEventTap)
    }
    lock.lock()
    replayedCount[pid, default: 0] += batch.count
    lock.unlock()
    return (batch.count, 0)
  }

  /// 守卫线程：看见 pid 在前台却不还（边界放行、拉锯停手、没有还回目标）。不在扣的
  /// pid 上调用是空操作。
  func abandon(_ pid: pid_t) {
    lock.lock(); defer { lock.unlock() }
    guard holdingPid == pid else { return }
    dropLocked()
  }

  /// tap 线程：正在扣住就收下（复制一份），返回 true 让回调吞掉原事件。
  func offer(_ event: CGEvent) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard holdingPid != -1 else { return false }
    if Date().timeIntervalSince(holdingSince) > maxHoldS {
      dropLocked()  // 守卫没在期限内还回：不再攥着，之前扣的作废
      return false
    }
    guard held.count < HELD_KEY_MAX_COUNT, let copy = event.copy() else {
      droppedCount[holdingPid, default: 0] += 1
      return true  // 仍然吞掉：前台此刻是被托管的应用，放过去就落进它
    }
    held.append(copy)
    heldCount[holdingPid, default: 0] += 1
    return true
  }

  func counts(pid: pid_t) -> (held: Int, replayed: Int, dropped: Int) {
    lock.lock(); defer { lock.unlock() }
    return (heldCount[pid] ?? 0, replayedCount[pid] ?? 0, droppedCount[pid] ?? 0)
  }

  private func dropLocked() {
    droppedCount[holdingPid, default: 0] += held.count
    held.removeAll()
    holdingPid = -1
  }
}

let heldKeys = HeldKeys()

final class FrontGuard {
  struct Event {
    let pid: pid_t
    let at: Date
    let restored: Bool
    let restoreMs: Double  // 从翻转被发现到前台回到用户应用
    let note: String
  }
  /// 线程模型：`protect/unprotect/isProtected/events/stats/recentNotes` 从 main 或 stdin
  /// 线程来，`loop()` 在守卫线程上——所有可变状态只在 `lock` 下碰，且持锁期间不做任何
  /// IPC（WindowServer 查询、AX、NSRunningApplication 都在锁外），锁的持有时间是微秒级，
  /// 不会把 1ms 的轮询拖慢。`available` 只在 start() 里写一次（线程起来之前），之后只读。
  private let lock = NSLock()
  private var protected: [pid_t: Date?] = [:]  // nil = 直到显式解除
  private var restoreTimes: [pid_t: [Date]] = [:]
  private var stopped: Set<pid_t> = []
  /// 每个 pid 累计还回次数，独立于 `events` 的滚动上限：events 只留最近 200 条，
  /// 靠过滤它计数会在长托管里悄悄变小。
  private var restoreCounts: [pid_t: Int] = [:]
  /// 最近的事件，滚动保留 200 条（每次翻转最多产生一条，正常托管一小时也到不了；
  /// 到了也只是丢最旧的，不会无界增长）。
  private var events: [Event] = []
  private var thread: Thread?
  private(set) var available = false
  /// 不可用时缺的是什么，给 status 用；可用时为 nil。
  private(set) var unavailableReason: String? = nil
  /// 用户最后待着的不受保护的应用。守卫线程自己维护，不问 NSWorkspace。
  private var lastUserFront: pid_t = -1
  /// 测试钩子：决定还回之后先等这么久再动手。真实窗口只有 3–7ms，从外面没法把
  /// 「用户的键」塞进去；把窗口人为拉长，扣住—重放才测得到。只经 test_guard_delay 设置。
  var testRestoreDelayMs = 0

  func start() {
    guard thread == nil else { return }
    guard let sky = SkyLightFront.shared else {
      unavailableReason = SkyLightFront.unavailableReason ?? "SkyLight symbols unavailable"
      return
    }
    // 符号在不等于能用：没有窗口服务器会话（SSH 登录、登录窗之前）时 SLPSGetFrontProcess
    // 会返回错误。起线程前问一次，答不上来就整个不启用——每 1ms 轮询一个永远失败的调用
    // 只是白烧 CPU，而且守卫「以为」自己在管。
    guard sky.frontPid() != -1 else {
      unavailableReason = "SLPSGetFrontProcess returned no front process (no window server session for this helper?)"
      return
    }
    available = true
    let t = Thread { [weak self] in self?.loop() }
    t.name = "agent-on-mac.frontguard"
    t.qualityOfService = .userInteractive
    thread = t
    t.start()
  }

  /// 把 pid 纳入保护。`seconds` 为 nil 表示直到 unprotect；给了时长就到点自动失效
  ///（启动期、动作观察窗用后者）。已有无限期保护的不会被限时保护缩短。
  func protect(_ pid: pid_t, seconds: Double? = nil) {
    lock.lock(); defer { lock.unlock() }
    let now = Date()
    // 限时条目只在那个 pid 上前台时才会被顺手清掉（protectedNow）；从没上过前台的会留着。
    // 每个菜单动作、每次 open 都加一条，长会话里无界——超过一小把就扫掉过期的。
    if protected.count > 32 {
      protected = protected.filter { $0.value == nil || $0.value! > now }
    }
    let until = seconds.map { now.addingTimeInterval($0) }
    if let existing = protected[pid], existing == nil { return }  // 无限期优先
    if let until, let existing = protected[pid], let e = existing, e > until { return }
    // 新一段保护从零开始数：上一段（比如十分钟前一次菜单动作的观察窗）里触到的拉锯
    // 上限不该让这一段一上来就是「已停手」——原来 stopped/restoreTimes 只在 unprotect
    // 里清，而限时保护到期时不经过 unprotect，同一个 pid 再被保护就永远停着。
    if protected[pid] == nil { forgetEpisode(pid) }
    protected[pid] = until
  }

  func unprotect(_ pid: pid_t) {
    heldKeys.abandon(pid)  // 不再守它，也就没有「还回之后」可等
    lock.lock(); defer { lock.unlock() }
    protected.removeValue(forKey: pid)
    forgetEpisode(pid)
  }

  /// 一段保护结束（显式解除、限时到期、或新一段开始）时清掉它的计数。持锁调用。
  private func forgetEpisode(_ pid: pid_t) {
    stopped.remove(pid)
    restoreTimes.removeValue(forKey: pid)
    restoreCounts.removeValue(forKey: pid)
  }

  func isProtected(_ pid: pid_t) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return protectedNow(pid)
  }

  /// 持锁调用。限时保护到期就地清掉，连同这一段的计数。
  private func protectedNow(_ pid: pid_t) -> Bool {
    guard let entry = protected[pid] else { return false }
    guard let until = entry else { return true }
    if Date() < until { return true }
    protected.removeValue(forKey: pid)
    forgetEpisode(pid)
    return false
  }

  func events(pid: pid_t, since: Date) -> [Event] {
    lock.lock(); defer { lock.unlock() }
    return events.filter { $0.pid == pid && $0.at >= since }
  }

  func stats(pid: pid_t) -> (restores: Int, stopped: Bool) {
    lock.lock(); defer { lock.unlock() }
    return (restoreCounts[pid] ?? 0, stopped.contains(pid))
  }

  /// 最近几条记录的可读形式，给 status 用：「它抢了、我们怎么处理的」要能被看见。
  func recentNotes(pid: pid_t, limit: Int = 5) -> [String] {
    lock.lock(); defer { lock.unlock() }
    return events.filter { $0.pid == pid }.suffix(limit).map { $0.note }
  }

  private func record(_ e: Event) {
    lock.lock(); defer { lock.unlock() }
    if e.restored { restoreCounts[e.pid, default: 0] += 1 }
    events.append(e)
    if events.count > 200 { events.removeFirst(events.count - 200) }
  }

  private func loop() {
    guard let sky = SkyLightFront.shared else { return }
    var last = sky.frontPid()
    lock.lock()
    if last != -1, !protectedNow(last) { lastUserFront = last }
    lock.unlock()
    while true {
      usleep(FRONT_GUARD_POLL_US)
      let f = sky.frontPid()
      guard f != last else { continue }
      let seen = Date()
      lock.lock()
      let protectedPid = protectedNow(f)
      if !protectedPid {
        if f != -1 { lastUserFront = f }
        lock.unlock()
        last = f
        continue
      }
      let target = lastUserFront
      let alreadyStopped = stopped.contains(f)
      lock.unlock()

      // 边界 2：agent 自己要的
      if agentAskedForFront(f) { heldKeys.abandon(f); last = f; continue }
      // 边界 3：人刚动了硬件
      let hid = secondsSinceHardwareInput()
      if hid < FRONT_GUARD_USER_INPUT_S {
        // 上一拍还回没落地、这一拍因为硬件输入放行：扣住的键作废（它们本身就是 HID
        // 事件，会把这个时钟顶到 0——所以重试只可能在没人敲键时继续）。
        heldKeys.abandon(f)
        record(Event(pid: f, at: seen, restored: false, restoreMs: 0,
          note: String(format: "took the foreground; hardware input %.2fs ago — left it (not fighting the user)", hid)))
        last = f; continue
      }
      // 边界 4：拉锯上限
      if alreadyStopped { heldKeys.abandon(f); last = f; continue }
      lock.lock()
      var times = (restoreTimes[f] ?? []).filter { seen.timeIntervalSince($0) < FRONT_GUARD_BURST_WINDOW_S }
      let overLimit = times.count >= FRONT_GUARD_MAX_RESTORES
      if overLimit { stopped.insert(f) } else { times.append(seen) }
      restoreTimes[f] = times
      lock.unlock()
      if overLimit {
        heldKeys.abandon(f)
        record(Event(pid: f, at: seen, restored: false, restoreMs: 0,
          note: "took the foreground \(FRONT_GUARD_MAX_RESTORES) times within \(Int(FRONT_GUARD_BURST_WINDOW_S))s — guard stopped for this app"))
        last = f; continue
      }
      // 还回目标要活着、不受保护、不是它自己。processIsGone 从这根线程调是安全的：
      // 它只做 kill(pid,0)，errno 是线程局部的，不碰 NSWorkspace 那份进程表。
      guard target != -1, target != f, !isProtected(target), !processIsGone(target) else {
        heldKeys.abandon(f)
        record(Event(pid: f, at: seen, restored: false, restoreMs: 0,
          note: "took the foreground; no user app to give it back to"))
        last = f; continue
      }
      // 决定还回了：从这一刻起 tap 把用户的键扣住，落地后重放（见 HeldKeys）。
      heldKeys.beginRestore(f)
      if testRestoreDelayMs > 0 { usleep(UInt32(testRestoreDelayMs) * 1000) }
      // 先走 SkyLight 直设（实测 3–7ms）；半个验证窗内没落地就换 AppKit 的 activate
      //（同一粒度下实测 2ms）——两条路在 focus 套件里各自失手过一次，没查清是 WindowServer
      // 的哪条规则拒了谁，所以两条都走。
      var ok = sky.bringToFront(target)
      var spins = 0
      let half = FRONT_GUARD_VERIFY_MS / 2
      while ok && sky.frontPid() == f && spins < half { usleep(1_000); spins += 1 }
      var via = "SkyLight"
      // NSRunningApplication 从守卫线程用：Apple 文档写明它的属性读取是线程安全的，
      // activate 从这根线程调实测 2.2ms 落地（docs/NO-FOREGROUND-ROUTES.md 实验四）。
      // 启停密集时它会对活着的进程返回 nil（见 processIsGone），那时只是少了这条后备。
      if sky.frontPid() == f, let back = NSRunningApplication(processIdentifier: target) {
        via = "AppKit"
        back.activate()  // .activateIgnoringOtherApps 在 macOS 14 上已无效（编译器明说），不带
        ok = true
        while sky.frontPid() == f && spins < FRONT_GUARD_VERIFY_MS { usleep(1_000); spins += 1 }
      }
      let now = sky.frontPid()
      let restored = ok && now != f
      let ms = Date().timeIntervalSince(seen) * 1000
      // 落地了才重放；没落地就继续扣着等下一拍重试（总时长仍由 HELD_KEY_MAX_HOLD_S 兜底）。
      let replay = restored ? heldKeys.endRestore(f, restored: true) : (replayed: 0, dropped: 0)
      let keysNote = replay.replayed > 0 ? "; replayed \(replay.replayed) held key event(s)" : ""
      record(Event(pid: f, at: seen, restored: restored, restoreMs: ms,
        note: restored
          ? String(format: "took the foreground; gave it back to %@ in %.0fms via %@%@", frontAppName(target), ms, via, keysNote)
          : "took the foreground; restore did not land within \(FRONT_GUARD_VERIFY_MS)ms (will retry on the next tick, bounded by the burst limit)"))
      // 没还上就把 last 留在目标上：下一拍它仍在前台会再被当作一次翻转重试；
      // 重试也计入爆发上限，所以有界。
      last = restored ? now : target
    }
  }
}

let frontGuard = FrontGuard()

// MARK: - 动作层前台守卫（post-action focus guard）
//
// 归因（2026-09-02 真机实验，Notes 本尊，前台 45ms 粒度轮询）：desktop_app{open}
// （activates:false）与菜单栏读取都清白；唯一实测的抢前台路径是「对后台应用触发会建窗口
// 的 UI 动作」——File > New Note 的 AXPress 把 Notes 顶上前台，三次实测翻转点 0.23s /
// 0.25-0.35s / 0.51-0.56s。所以挂点在动作之后，不在 open 层拦。
//
// 做法与托管层 considerRestoringFocus 同源：**还回去，而不是拦住**——拦要走私有接口去禁止
// 一个进程上前台，失败模式是用户自己想切也切不过去；还回去最坏是用户看见一次闪动。
// 四道边界逐条对应托管层那四道：
//   1. 动作前目标已在前台 → 没有「抢」可言，连观察窗都不开（零成本路径）
//   2. agent 自己要的前台（agentAskedForFront：activate / 微激活 / 带 activate 的 open）
//      → 不看、不还、不报
//   3. 用户刚动过键鼠（secondsSinceUserInput < 1.2s，与托管层同一时钟同一阈值）→
//      照看照报，但不动手：跟人抢是最糟的结果
//   4. 还回只做一次：没还上、或还上后它又抢，都停手并如实上报，绝不拉锯
//
// 挂点范围（成本红线）：翻转发生在动作后 ~0.3-0.6s，给每个动作都挂观察窗会让 batch 按
// 步数付钱。所以只有「菜单域目标」（AXMenuItem / AXMenuBarItem——建窗口类动作的实测
// 来源）付一个有界观察窗，检测到翻转即提前返回；窗口按钮/表格行/文本域等常规目标只多付
// 一次角色读取（一次 AX IPC，与动作本身同级），观察窗为零。

/// 翻转实测 0.23-0.56s；观察窗 0.8s 留出慢机器/忙前台的余量（0.5s 会漏掉 0.56s 那次实测）。
let FOCUS_OBSERVE_WINDOW_MS = 800
let FOCUS_OBSERVE_POLL_US = 25_000
/// 还回前等目标「在前台连续稳定」这么久再动手。实测（2026-09-02，Notes > New Note）：
/// 应用的激活序列有**两段**——动作本身激活一次，新窗口出现时（+0.3~0.7s）再激活一次；
/// 第一次翻转后立刻还回会被第二段覆盖（实测 +0.335s 还回、+0.676s 被抢回）。
/// 等它抢完、稳定下来再还，一次就粘住。
let FOCUS_SETTLE_MS = 500
/// 稳定等待的总上限（自翻转检测起）。一直稳不下来说明应用在与我们拉锯，到点仍还一次
///（只还一次的承诺不变），并在结果里如实说明。
let FOCUS_SETTLE_CAP_MS = 1500
/// 还回验证上限。激活是异步的，验证的是「它不在前台了」，不是「基线在前台」——用户此刻
/// 自己点了别的应用也算还成功（与托管层 considerRestoringFocus 同一原则）。
let FOCUS_RESTORE_VERIFY_MS = 600
/// 还上之后的一次确认观察：它若又抢，停手并上报。
let FOCUS_REGRAB_WATCH_MS = 300
/// open 层观察窗：launch 回调返回后应用若要自激活通常立刻发生；更晚的自激活不在此窗内，
/// 命中时 focusNote 会写明这个边界。
let FOCUS_OPEN_WINDOW_MS = 600
/// agent 拉起（activate:false）的应用，启动后这么久之内的自激活都由毫秒级守卫还回。
/// 启动激活实测在 0.4–1.2s，慢机器、恢复窗口多的应用可能更晚；10s 够宽，且到点自动失效。
let FOCUS_OPEN_GUARD_S = 10.0

func frontAppName(_ pid: pid_t) -> String {
  NSRunningApplication(processIdentifier: pid)?.localizedName ?? "pid \(pid)"
}

/// AX 动作应用后的前台观察。没有可说的就返回 nil——任何字段的出现都对应一次真实观测，
/// 「安静」本身就是「没抢」的证据。
///   el     被按的元素（还原守卫要用）
///   pid    目标应用
///   before 动作**之前**的前台应用（调用方必须在动作前取——动作后的写入会拖延取点）
///   role   元素角色，调用方必须在**动作前**读好传入：动作之后应用正忙（开设置窗、建
///          文档），再对它发 AX IPC 会被阻塞数百毫秒（实测）
func observePostActionFocus(el: AXUIElement, pid: pid_t, before: NSRunningApplication?, role: String) -> [String: Any]? {
  // 边界 2：agent 自己要的前台，不算应用自作主张
  guard !agentAskedForFront(pid) else { return nil }
  // 挂点范围：只有菜单域目标付观察窗；常规目标零附加延迟
  guard role == "AXMenuItem" || role == "AXMenuBarItem" else { return nil }
  // 边界 1：动作前已在前台的应用没有可抢的东西；没有前台可保同样无须看
  guard let before, before.processIdentifier != pid, !before.isTerminated else { return nil }

  let step = useconds_t(FOCUS_OBSERVE_POLL_US)
  let t0 = Date()

  // 毫秒级守卫可用时，发现与还回都由它做（3–7ms，见 FrontGuard）；这里只负责把目标纳入
  // 保护、等一个有界的观察窗，然后把守卫的记录如实带回。两段式激活（Notes：动作一次、
  // 新窗口再一次）守卫会各还一次，不需要再「等它稳定」——那是给半秒一次的还回准备的。
  if frontGuard.available {
    let window = Double(FOCUS_OBSERVE_WINDOW_MS + FOCUS_SETTLE_CAP_MS) / 1000.0
    frontGuard.protect(pid, seconds: window)
    let deadline = t0.addingTimeInterval(Double(FOCUS_OBSERVE_WINDOW_MS) / 1000.0)
    while Date() < deadline {
      usleep(step)
      let evs = frontGuard.events(pid: pid, since: t0)
      if let last = evs.last {
        // 第二段激活通常在 +0.3~0.7s；再看一小段，把它也记进去
        usleep(useconds_t(FOCUS_REGRAB_WATCH_MS) * 1000)
        let all = frontGuard.events(pid: pid, since: t0)
        let restored = all.allSatisfy { $0.restored }
        let flipMs = last.at.timeIntervalSince(t0) * 1000
        return [
          "tookForeground": true, "focusRestored": restored,
          "focusNote": String(
            format: "%.0fms after the action, %@ %@%@", flipMs, frontAppName(pid),
            all.last!.note, all.count > 1 ? " (\(all.count) grabs, each handled)" : ""),
        ]
      }
    }
    return nil
  }
  let deadline = t0.addingTimeInterval(Double(FOCUS_OBSERVE_WINDOW_MS) / 1000.0)
  var flipDelayMs = -1
  while Date() < deadline {
    usleep(step)
    if frontPidFast() == pid { flipDelayMs = Int(-t0.timeIntervalSinceNow * 1000); break }
  }
  guard flipDelayMs >= 0 else { return nil }  // 窗口内没翻：不加任何字段

  // 等激活序列稳定：目标「连续稳定在前台」FOCUS_SETTLE_MS 才动手。稳定期内它自己退出
  // 前台（用户点了别的应用、或窗口没能维持）→ 抢夺没有成立，无须还回。
  // 注意：这段轮询的视图取自 NSWorkspace（frontmostApp），它比 lsappinfo 的 LaunchServices
  // 前台更早看见激活——两把尺子在应用激活的抖动期会不一致，所以这里以「连续稳定」为准，
  // 不以单次读数为准。总上限从翻转检测起算（绝对时限），反复抖动不无限顺延。
  let settleDeadline = t0.addingTimeInterval(
    Double(FOCUS_OBSERVE_WINDOW_MS + FOCUS_SETTLE_CAP_MS) / 1000.0)
  var stableSince: Date? = nil
  var leftOnItsOwn = false
  while Date() < settleDeadline {
    usleep(step)
    if frontPidFast() == pid {
      if stableSince == nil { stableSince = Date() }
      if let s = stableSince, -s.timeIntervalSinceNow >= Double(FOCUS_SETTLE_MS) / 1000.0 { break }
    } else if stableSince != nil {
      // 曾到手又失去：回到观察态，继续等（可能还有下一段激活）
      stableSince = nil
    } else if -t0.timeIntervalSinceNow > Double(FOCUS_SETTLE_MS) / 1000.0 {
      // 翻转检测后就一直不在前台且已过了本该稳定的时长：它自己退出了，没有抢夺成立
      leftOnItsOwn = true
      break
    }
  }
  if leftOnItsOwn {
    return [
      "tookForeground": true, "focusRestored": true,
      "focusNote": String(
        format: "%@ took the foreground %.0fms after the action but left it on its own "
          + "before the restore; nothing to give back", frontAppName(pid), Double(flipDelayMs)),
    ]
  }

  // 边界 3：用户刚动过键鼠——多半是他自己切的。照实上报，不动手。
  let sinceInput = secondsSinceUserInput()
  if sinceInput < 1.2 {
    return [
      "tookForeground": true, "focusRestored": false,
      "focusNote": String(
        format: "%.0fms after the action, %@ took the foreground; user input %.1fs ago — "
          + "left it in front (not fighting the user for focus)",
        Double(flipDelayMs), frontAppName(pid), sinceInput),
    ]
  }

  // 边界 4：一次性还回。
  func giveBackOnce() -> (restored: Bool, note: String) {
    before.activate(options: [])
    let vDeadline = Date().addingTimeInterval(Double(FOCUS_RESTORE_VERIFY_MS) / 1000.0)
    while Date() < vDeadline {
      usleep(step)
      if let f = frontmostApp(), f.processIdentifier != pid {
        // 还上了。再做一次确认观察：它若又抢，停手并上报——拉锯只会让屏幕闪个不停。
        let rDeadline = Date().addingTimeInterval(Double(FOCUS_REGRAB_WATCH_MS) / 1000.0)
        while Date() < rDeadline {
          usleep(step)
          if frontPidFast() == pid {
            return (
              false,
              "gave foreground back to \(frontAppName(f.processIdentifier)), "
                + "but it grabbed again — stopping after one restore")
          }
        }
        return (true, "gave foreground back to \(frontAppName(f.processIdentifier))")
      }
    }
    return (
      false, "restore attempt did not land within \(FOCUS_RESTORE_VERIFY_MS)ms — stopping after one try"
    )
  }
  let r = giveBackOnce()
  return [
    "tookForeground": true, "focusRestored": r.restored,
    "focusNote": String(
      format: "%.0fms after the action, %@ took the foreground; %@",
      Double(flipDelayMs), frontAppName(pid), r.note),
  ]
}

/// open 层的只读观察：应用在 open 之后自己上了前台，如实报 `tookForeground`，**不还回**。
/// 还回是动作层的机制——首启动/窗口恢复期把前台抢回来，风险与收益都不成立（实测 open 路径
/// 清白；这里只是把「应用自己上了前台」这件事如实告诉调用方）。
func observeOpenForeground(pid: pid_t, before: NSRunningApplication?) -> [String: Any]? {
  guard !agentAskedForFront(pid) else { return nil }
  guard before?.processIdentifier != pid else { return nil }
  let step = useconds_t(FOCUS_OBSERVE_POLL_US)
  let t0 = Date()
  let deadline = t0.addingTimeInterval(Double(FOCUS_OPEN_WINDOW_MS) / 1000.0)
  // 启动期由毫秒级守卫接管（cmdOpen 已把 pid 纳入限时保护）：Electron 应用无视
  // activates:false，1 秒内必定自激活（实测 Obsidian 0.84–1.15s），原来这里只报不还。
  // 守卫在这里只报它做了什么；观察窗之后的自激活仍由限时保护兜着。
  if frontGuard.available {
    while Date() < deadline {
      usleep(step)
      if let last = frontGuard.events(pid: pid, since: t0).last {
        return [
          "tookForeground": true, "focusRestored": last.restored,
          "focusNote": "\(frontAppName(pid)) \(last.note) (launch-time activation; guarded for \(Int(FOCUS_OPEN_GUARD_S))s)",
        ]
      }
    }
    return nil
  }
  while Date() < deadline {
    usleep(step)
    if frontPidFast() == pid {
      return [
        "tookForeground": true,
        "focusNote": "\(frontAppName(pid)) was frontmost within \(FOCUS_OPEN_WINDOW_MS)ms of "
          + "launch; open reports this but does not restore focus",
      ]
    }
  }
  return nil
}

/// 观察窗热循环用的前台读取：NSWorkspace 线程安全（类文档明示），请求线程直读、
/// 不经 main 派发——onMain 每次同步往返 ~10ms，会把 0.8s 的观察窗实付成 1.3s（实测）。
func frontPidFast() -> pid_t? {
  NSWorkspace.shared.frontmostApplication?.processIdentifier
}

// MARK: - takeover overlay + input guard
//
// "Lock" an app the agent is driving: draw a marching-ants overlay over its
// window so the user can see it is under agent control, physically intercept the
// user's mouse clicks on that window, and (optionally) suppress the user's
// keystrokes while that window is frontmost. A corner chip lets the user take
// manual control (agent actions then refuse until handed back) and give it back.
//
// Why this is safe to build on Accessibility alone (all measured on 14.5):
//   - the keyboard block is a SESSION CGEventTap; an AX-trusted process can create
//     a suppressing tap with no Input Monitoring grant.
//   - the agent's own keys go through CGEventPostToPid, which BYPASSES the session
//     tap entirely — so blocking the user never blocks the agent. (kbexp proof.)
//   - the mouse block is just a real window sitting over the target: the user's
//     hardware clicks land on it and do nothing. Agent HID clicks hide it first
//     (`suppress`), and agent AX actions never touch the screen at all.
// The block is a fence, not a cage: Cmd-Tab / Cmd-` / Cmd-Space always pass so the
// user is never trapped, and the on-screen chip is always clickable.

enum LockMode: String { case agent, user }

/// Both overlay windows are NON-ACTIVATING panels. A plain NSWindow would drag
/// the helper forward when clicked, which silently knocks the app the user is
/// looking at out of frontmost — and since the keyboard block is scoped to "the
/// locked app is in front", a single blocked click would have disabled the block.
/// `.nonactivatingPanel` lets the panel take the click without any activation.
final class ScrimWindow: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}
/// 拦下用户的操作之后，必须说话。
///
/// 挡住而不解释，是这套托管里最容易变成"设备坏了"的一步：用户点一下没反应、
/// 再点一下还是没反应，屏幕上那圈走马灯并不会告诉他"你可以拿回去"。
/// agent-in-chrome 在页面里踩过同一条：它的屏蔽器拦下真人事件之后会当场浮出
/// 「AI 正在操作此页 · 想自己操作：点工具栏扩展图标，选「手动接管」」，两秒内
/// 只说一次。这里是同一条规矩的桌面版。
final class HintWindow: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

final class ChipWindow: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

/// The chip lives in a window that is never key and never activates its app, so
/// AppKit would otherwise swallow the user's first click as "bring this window
/// forward" and only act on the second. Taking first mouse makes one press do
/// what it looks like it does — measured: without this the hand-over landed a
/// whole interaction late.
final class FirstMouseButton: NSButton {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// The scrim's content view: absorbs the user's clicks (taking first mouse, so it
/// absorbs them even while this app is inactive) instead of letting them reach the
/// app underneath.
final class ScrimView: NSView {
  /// 吞掉的这一下是谁的窗口——吞了要报账，否则用户点了没反应而没人知道。
  var lockedPid: pid_t = -1
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with event: NSEvent) { overlays.noteUserBlocked(lockedPid) }
  override func rightMouseDown(with event: NSEvent) { overlays.noteUserBlocked(lockedPid) }
}

final class AppLock {
  let pid: pid_t
  let name: String
  var mode: LockMode = .agent
  var blockKeyboard: Bool
  var suppressed = false  // an agent HID op is in flight — keep the overlay hidden
  /// 这个应用在托管期间自己抢了几次前台、我们还回去了几次，以及有没有已经停手。
  /// 记在锁上而不是全局：它描述的是"这一次托管"，解除托管就该跟着消失。
  var focusRestored = 0
  var focusFightStopped = false
  var focusRestoreTimes: [Date] = []
  /// 用户在这个被托管的窗口上试过多少次操作（点击 + 被吞掉的按键）。
  var userBlocked = 0
  /// 提示实际浮出来了几次。和 userBlocked 分开记，因为它们回答的是两个问题：
  /// "他试了几次"（给 agent）和"我们喊了几遍"（节流是否真的在生效）。
  var hintsShown = 0
  var lastHintAt = Date.distantPast
  var hint: HintWindow?
  var hintLabel: NSTextField?

  var scrim: ScrimWindow?
  var chip: ChipWindow?
  var tintLayer: CALayer?
  var borderLayer: CAShapeLayer?
  var chipButton: NSButton?
  var observer: AXObserver?
  var windowEl: AXUIElement?
  /// CGWindowID of the window we are covering, so the overlay can be ordered
  /// directly above THAT window instead of floating above everything.
  var targetWindowNumber: Int?

  init(pid: pid_t, name: String, blockKeyboard: Bool) {
    self.pid = pid
    self.name = name
    self.blockKeyboard = blockKeyboard
  }
}

// AX observer callback (C function pointer — no Swift capture; the AppLock rides
// in refcon). Window moved/resized -> reposition; destroyed -> unlock; the app's
// focused window changed -> re-target.
func axObserverCallback(
  _ observer: AXObserver, _ element: AXUIElement, _ notification: CFString,
  _ refcon: UnsafeMutableRawPointer?
) {
  guard let refcon = refcon else { return }
  let lock = Unmanaged<AppLock>.fromOpaque(refcon).takeUnretainedValue()
  let note = notification as String
  let pid = lock.pid
  // Unlocking and retargeting both mutate the very observer that is mid-callout
  // (unlock deallocates it along with the AppLock; retarget adds/removes its
  // notifications). Doing that while AX is still unwinding its own dispatch is a
  // use-after-free waiting to happen, so hop to the next run-loop turn. Look the
  // lock up again by pid there — it may be gone by then.
  if note == (kAXUIElementDestroyedNotification as String) {
    // The COVERED window went away, which is not the same as the app going away —
    // the agent's own flow closes windows (save-and-close, dismissing a dialog
    // that was the focused window). Dropping the whole lock there would silently
    // tear down the overlay and the block while the agent kept working, believing
    // the app was still locked. Retarget to whatever window remains; unlock only
    // when the app has none left.
    DispatchQueue.main.async {
      guard let l = overlays.locks[pid] else { return }
      overlays.retarget(l)
      if l.windowEl == nil {
        noteLockDrop(pid, "windowGone")
        overlays.unlock(pid)
      }
    }
    return
  }
  if note == (kAXFocusedWindowChangedNotification as String) {
    DispatchQueue.main.async {
      if let l = overlays.locks[pid] { overlays.retarget(l) }
    }
    return
  }
  overlays.reposition(lock)  // reads geometry only — safe to do inline, and moves
}                            // arrive fast enough that a hop would visibly lag

final class OverlayManager: NSObject {
  var locks: [pid_t: AppLock] = [:]
  var frontPid: pid_t = -1
  private var tap: CFMachPort?
  private var tapSource: CFRunLoopSource?

  /// Re-asserts the overlay's place in the stacking order.
  ///
  /// `order(.above:)` places a window once; it is not a standing relationship.
  /// The covered window can rise above the overlay afterwards with no app switch
  /// and no AX notification we subscribe to — the app re-showing or raising its
  /// own window is enough. Two ways that bites, both measured: in agent mode the
  /// mouse block silently stops working while keys are still swallowed, and in
  /// user mode (where the scrim passes clicks through by design) the user's first
  /// click raises the window over the chip, so 交还 becomes unreachable and they
  /// can never hand control back. Cheap to prevent: re-order against the cached
  /// window id on a timer — no AX calls, no window-list scan.
  private var orderTimer: Timer?

  func start() {
    frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(frontChanged(_:)),
      name: NSWorkspace.didActivateApplicationNotification, object: nil)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(appTerminated(_:)),
      name: NSWorkspace.didTerminateApplicationNotification, object: nil)
  }

  /// Always running, not just while something is locked: it also carries the
  /// cross-agent duties (publishing what we manage, picking up commands other
  /// helpers address to us, and holding or claiming the panel), and those matter
  /// most exactly when this helper has nothing locked — that is when another
  /// agent's panel needs to know we are alive, or when the panel owner has died
  /// and somebody has to take over drawing it.
  private func syncOrderTimer() {
    guard orderTimer == nil else { return }
    orderTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in
      self?.tick()
    }
  }

  private var slowTickAt = Date.distantPast

  private func tick() {
    // Keep the fast path free of I/O. Re-ordering windows is pure memory; the
    // cross-agent bookkeeping is disk, and runs a quarter as often. This split is
    // kept because putting all of it on the 0.4s tick made the takeover suite
    // flaky (three assertions, one of them a control case) — timing, not a broken
    // block; the tap itself now lives on another thread and is not what was at
    // risk. Cheap to keep, and a busy run loop still makes overlays lag.
    reassertOrder()
    // Doubles as the liveness heartbeat the tap thread checks: while this keeps
    // running the snapshot stays fresh, and if main ever wedges it goes stale and
    // the block releases on its own.
    publishBlockSnapshot()
    guard Date().timeIntervalSince(slowTickAt) >= 1.6 else { return }
    slowTickAt = Date()
    shared.drainInbox()
    shared.publish()
    shared.refreshOwnership()
    statusBar.refreshTitle()
  }

  private func reassertOrder() {
    // Reap locks whose app is gone. Neither notification is dependable here: the
    // AX "window destroyed" callback is sent BY the target process, so a killed
    // app never sends it, and the workspace termination notice can be missed.
    // Polling liveness on a timer that is already running costs nothing and makes
    // "the lock outlives the app" impossible — an orphaned overlay with a live
    // keyboard tap is the failure mode worth spending a poll on.
    // 判据是"内核说这个 pid 没了"，或者"进程表说它已终止"——而不是"进程表这一刻
    // 查不到它"。后者在应用启停密集时会对活着的进程为真，见 processIsGone。
    for pid in locks.keys
    where processIsGone(pid) || (workspaceApp(pid)?.isTerminated ?? false)
    {
      noteLockDrop(pid, "reaper")
      unlock(pid)
    }
    for (_, l) in locks {
      guard !l.suppressed, let num = l.targetWindowNumber, let scrim = l.scrim, scrim.isVisible
      else { continue }
      scrim.order(.above, relativeTo: num)
      if let chip = l.chip, chip.parent !== scrim { scrim.addChildWindow(chip, ordered: .above) }
    }
  }

  /// 用户上一次待着的那个应用（不含被我们托管的）。把前台还回去时要还到这里，
  /// 而不是"随便某个应用"——还错地方比不还更糟。
  private var lastUserFront: pid_t = -1

  @objc func frontChanged(_ n: Notification) {
    let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
    let previous = frontPid
    frontPid = app?.processIdentifier ?? -1
    if frontPid != -1, locks[frontPid] == nil { lastUserFront = frontPid }
    if let lock = locks[frontPid] { considerRestoringFocus(lock, cameFrom: previous) }
    for (_, l) in locks { applyVisibility(l) }
    publishBlockSnapshot()  // scoping changed: a different app is in front now
  }

  /// 托管中的应用把自己弄到了前台。四道关，任何一道不过就不插手——这个功能的
  /// 全部风险都在"管多了"，所以每一道都是"宁可不管"。
  private func considerRestoringFocus(_ lock: AppLock, cameFrom previous: pid_t) {
    // 0. 毫秒级守卫在管这个 pid：等这条通知走到这里（经 main 派发）它多半已经还回了，
    //    再还一次就是和守卫抢同一个前台。守卫因边界放行的（用户自己切的、拉锯上限），
    //    这里同样该放行——两处的边界同源。
    if frontGuard.available, frontGuard.isProtected(lock.pid) {
      lock.focusRestored = frontGuard.stats(pid: lock.pid).restores
      return
    }
    // 1. 用户已经接管这个应用：那是他在开，前台归他
    guard lock.mode == .agent else { return }
    // 2. 这次激活是 agent 自己要的（微激活、activate、带 activate 的 open）
    guard !agentAskedForFront(lock.pid) else { return }
    // 3. 用户刚动过键鼠：那多半就是他自己切过来的。合成事件也会刷新这个时钟，
    //    所以它只够用来决定"不做什么"——跟人抢是这里最糟的失败模式。
    guard secondsSinceUserInput() >= 1.2 else { return }
    guard !lock.focusFightStopped else { return }

    // 4. 有些应用会一直抢。拉锯只会让屏幕闪个不停，赢不了也帮不上忙：
    //    一分钟内还三次就停手，并把这件事记下来让人看得见。
    let now = Date()
    lock.focusRestoreTimes = lock.focusRestoreTimes.filter { now.timeIntervalSince($0) < 60 }
    if lock.focusRestoreTimes.count >= 3 {
      lock.focusFightStopped = true
      return
    }

    let target = (previous != -1 && locks[previous] == nil) ? previous : lastUserFront
    guard target != -1, target != lock.pid,
      let back = NSRunningApplication(processIdentifier: target), !back.isTerminated
    else { return }
    lock.focusRestoreTimes.append(now)
    lock.focusRestored += 1
    back.activate(options: [])
  }

  @objc func appTerminated(_ n: Notification) {
    let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
    if let pid = app?.processIdentifier, locks[pid] != nil {
      noteLockDrop(pid, "terminatedNote")
      unlock(pid)
    }
  }

  // ---- public API (always called on the main thread via onMain) ----

  @discardableResult
  func lock(pid: pid_t, name: String, blockKeyboard: Bool) -> LockMode {
    if let existing = locks[pid] {
      existing.blockKeyboard = blockKeyboard
      existing.mode = .agent  // re-asserting a lock reclaims control from the user
      applyVisibility(existing)
      updateTap()
      return existing.mode
    }
    let l = AppLock(pid: pid, name: name, blockKeyboard: blockKeyboard)
    locks[pid] = l
    installObserver(l)
    applyVisibility(l)
    updateTap()
    return l.mode
  }

  func unlock(_ pid: pid_t) {
    shared.releaseApp(pid)  // give up custody so another agent can take the app
    frontGuard.unprotect(pid)
    guard let l = locks.removeValue(forKey: pid) else { return }
    if let obs = l.observer {
      CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
    }
    l.scrim?.orderOut(nil)
    l.chip?.orderOut(nil)
    l.hint?.orderOut(nil)
    updateTap()
  }

  func status() -> [[String: Any]] {
    locks.values.map { l in
      var d: [String: Any] = [
        "pid": l.pid, "name": l.name, "mode": l.mode.rawValue,
        "keyboard": l.blockKeyboard, "frontmost": l.pid == frontPid,
      ]
      // 托管期间这个应用自己抢了几次前台、我们还回去了几次。agent 该看见它：
      // 一个反复把自己顶到前面的应用，多半正在等人回答什么。
      if frontGuard.available {
        let g = frontGuard.stats(pid: l.pid)
        if g.restores > 0 { d["focusRestored"] = g.restores }
        if g.stopped { d["focusFightStopped"] = true }
        let notes = frontGuard.recentNotes(pid: l.pid)
        if !notes.isEmpty { d["focusEvents"] = notes }
        // 还回窗口里扣住了用户几个键、重放了几个、丢了几个（超时/超量）。丢了要看得见。
        let k = heldKeys.counts(pid: l.pid)
        if k.held > 0 || k.dropped > 0 {
          d["heldKeys"] = k.held
          d["replayedKeys"] = k.replayed
          d["droppedKeys"] = k.dropped
        }
      } else {
        if l.focusRestored > 0 { d["focusRestored"] = l.focusRestored }
        if l.focusFightStopped { d["focusFightStopped"] = true }
      }
      // 用户在被托管的窗口上试过几次操作。这不只是给人看的提示——**agent 也该
      // 知道**：有人在敲你正在开的这个窗口，多半是想自己来，该问一句而不是continue。
      if l.userBlocked > 0 {
        d["userBlocked"] = l.userBlocked
        d["hintsShown"] = l.hintsShown
        d["userBlockedNote"] =
          "有人在这个被托管的窗口上试过 \(l.userBlocked) 次操作，被挡下了。他多半是想自己来 —— "
          + "问问要不要交还（他也可以自己按窗口角上的「接管」）。"
      }
      // Where the overlay actually is on screen, in the same top-left coordinate
      // frame as click_at: `chip` so the agent can tell the user where to press,
      // `scrim` so "is the window really covered" is checkable rather than assumed.
      let zeroScreen =
        NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main
      let H = zeroScreen?.frame.height ?? 0
      func axFrame(_ w: NSWindow?) -> [Int]? {
        guard let w = w, w.isVisible else { return nil }
        let f = w.frame
        return [Int(f.minX), Int(H - f.maxY), Int(f.width), Int(f.height)]
      }
      if let c = axFrame(l.chip) { d["chip"] = c }
      if let s = axFrame(l.scrim) { d["scrim"] = s }
      if let a = lastActionByPid[l.pid] {
        d["doing"] = a.verb
        d["secondsAgo"] = Int(Date().timeIntervalSince(a.at))
      }
      d["openedByAgent"] = agentOpenedPids.contains(l.pid)
      return d
    }
  }

  func isUserControlled(_ pid: pid_t) -> Bool { locks[pid]?.mode == .user }

  /// Hide a lock's overlay for the duration of `body` — used around agent HID
  /// injection so the agent's own click does not land on the scrim.
  func setSuppressed(_ pid: pid_t, _ on: Bool) {
    guard let l = locks[pid] else { return }
    l.suppressed = on
    applyVisibility(l)
  }

  // ---- window tracking ----

  func installObserver(_ l: AppLock) {
    var obs: AXObserver?
    if AXObserverCreate(l.pid, axObserverCallback, &obs) == .success, let obs = obs {
      l.observer = obs
      CFRunLoopAddSource(
        CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
      let axApp = AXUIElementCreateApplication(l.pid)
      AXUIElementSetMessagingTimeout(axApp, 1.0)
      let ctx = Unmanaged.passUnretained(l).toOpaque()
      AXObserverAddNotification(obs, axApp, kAXFocusedWindowChangedNotification as CFString, ctx)
    }
    // Always retarget, even with no observer: without it the lock would have no
    // window at all, so nothing would be drawn and the user would get an
    // invisible lock. Losing live tracking is survivable; being invisible is not.
    retarget(l)
  }

  /// (Re)point the overlay at the app's current focused/main window.
  func retarget(_ l: AppLock) {
    let axApp = AXUIElementCreateApplication(l.pid)
    AXUIElementSetMessagingTimeout(axApp, 1.0)
    let win = allAXWindows(axApp).first
    if let obs = l.observer, let prev = l.windowEl {
      AXObserverRemoveNotification(obs, prev, kAXMovedNotification as CFString)
      AXObserverRemoveNotification(obs, prev, kAXResizedNotification as CFString)
      AXObserverRemoveNotification(obs, prev, kAXUIElementDestroyedNotification as CFString)
    }
    // Geometry reads on this element happen on the MAIN thread (observer
    // callbacks, activation changes). At the default 6s-per-attribute timeout a
    // hung app would freeze the overlay — including the code paths that hide it
    // and the chip that dismisses it. Keep it short.
    if let w = win { AXUIElementSetMessagingTimeout(w, 1.0) }
    l.windowEl = win
    if let obs = l.observer, let w = win {
      let ctx = Unmanaged.passUnretained(l).toOpaque()
      AXObserverAddNotification(obs, w, kAXMovedNotification as CFString, ctx)
      AXObserverAddNotification(obs, w, kAXResizedNotification as CFString, ctx)
      AXObserverAddNotification(obs, w, kAXUIElementDestroyedNotification as CFString, ctx)
    }
    applyVisibility(l)
  }

  func targetCocoaFrame(_ l: AppLock) -> CGRect? {
    guard let w = l.windowEl, let p = axPoint(w, kAXPositionAttribute as String),
      let s = axSize(w, kAXSizeAttribute as String), s.width > 1, s.height > 1
    else { return nil }
    // AX is top-left origin, y-down; Cocoa is bottom-left, y-up. The flip constant
    // is the height of the screen at global origin (the one carrying the menu bar).
    let zeroScreen =
      NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main
    let H = zeroScreen?.frame.height ?? 0
    return CGRect(x: p.x, y: H - p.y - s.height, width: s.width, height: s.height)
  }

  func reposition(_ l: AppLock) {
    guard let frame = targetCocoaFrame(l) else { return }
    l.scrim?.setFrame(frame, display: true)
    if let tint = l.tintLayer, let border = l.borderLayer, let content = l.scrim?.contentView {
      tint.frame = content.bounds
      let inset = content.bounds.insetBy(dx: 2, dy: 2)
      border.frame = content.bounds
      border.path = CGPath(roundedRect: inset, cornerWidth: 10, cornerHeight: 10, transform: nil)
    }
    if let chip = l.chip {
      let cw: CGFloat = 132, ch: CGFloat = 34
      chip.setFrame(
        CGRect(x: frame.maxX - cw - 12, y: frame.maxY - ch - 12, width: cw, height: ch),
        display: true)
    }
  }

  // ---- visibility / styling ----

  /// The CGWindowID of the locked app's covered window, if that window is on
  /// screen right now. A window that is minimized, hidden, or on another Space is
  /// absent from the on-screen list — which is exactly when the overlay must not
  /// be drawn, so one lookup answers both "where do we sit in the z-order" and
  /// "should we be visible at all".
  func onscreenTargetWindow(_ l: AppLock) -> Int? {
    // AX positions and CGWindowList bounds are both global, top-left origin, so
    // they compare directly — no screen-height flip, and nothing to get wrong on
    // a second display.
    guard let el = l.windowEl, let pos = axPoint(el, kAXPositionAttribute as String),
      let size = axSize(el, kAXSizeAttribute as String),
      let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
        as? [[String: Any]]
    else { return nil }
    for w in infos {
      guard ((w[kCGWindowLayer as String] as? Int) ?? 1) == 0,
        (w[kCGWindowOwnerPID as String] as? Int) == Int(l.pid),
        let b = w[kCGWindowBounds as String] as? [String: CGFloat]
      else { continue }
      // Match on the full frame, not just pid or origin. This lookup answers two
      // questions at once — where to sit in the z-order, and whether the covered
      // window is on screen at all — so a same-origin sibling matching while the
      // real window is minimized would draw the overlay over the wrong thing.
      if abs((b["X"] ?? 0) - pos.x) < 3, abs((b["Y"] ?? 0) - pos.y) < 3,
        abs((b["Width"] ?? 0) - size.width) < 3, abs((b["Height"] ?? 0) - size.height) < 3
      {
        return w[kCGWindowNumber as String] as? Int
      }
    }
    return nil
  }

  func applyVisibility(_ l: AppLock) {
    // Ordered directly above the covered window rather than floated above the
    // whole screen: a locked BACKGROUND window still shows its marching ants and
    // still eats the user's clicks, while whatever app the user is actually using
    // stays on top of the overlay. (Floating panels are always frontmost — that
    // would paint over the user's work whenever the agent drives something behind.)
    // Both must be readable: the window number says where to sit in the z-order
    // and whether the window is on screen at all, the frame says where to draw.
    // Without the frame the panels would keep their construction rects and appear
    // as a stray box at the screen origin, so hiding is the only honest option.
    let target = l.suppressed ? nil : onscreenTargetWindow(l)
    guard let targetNum = target, targetCocoaFrame(l) != nil else {
      l.scrim?.orderOut(nil)
      l.chip?.orderOut(nil)
      return
    }
    l.targetWindowNumber = targetNum
    ensureWindows(l)
    styleForMode(l)
    reposition(l)
    l.scrim?.order(.above, relativeTo: targetNum)
    // The chip is a CHILD of the scrim, not a sibling ordered above it: clicking
    // the scrim makes AppKit raise it to the front of this app's windows, which
    // buried a sibling chip and ate the user's very next click — the one reaching
    // for 接管, right after they discovered the app was blocked. (Measured and
    // reproducible; re-ordering from the click handler was too late.) A child
    // window is kept above its parent by AppKit through every raise and move.
    if let scrim = l.scrim, let chip = l.chip, chip.parent !== scrim {
      scrim.addChildWindow(chip, ordered: .above)
      reposition(l)  // attaching a child moves it with the parent; re-place it
    }
  }

  func styleForMode(_ l: AppLock) {
    let agent = l.mode == .agent
    l.scrim?.ignoresMouseEvents = !agent  // agent: block clicks; user: pass through
    l.tintLayer?.isHidden = !agent
    let color: CGColor =
      agent
      ? NSColor.systemPurple.withAlphaComponent(0.95).cgColor
      : NSColor.systemGreen.withAlphaComponent(0.9).cgColor
    l.borderLayer?.strokeColor = color
    l.chipButton?.title = agent ? "  ⏸  接管 / Take over  " : "  ▶  交还 / Give back  "
    l.chipButton?.contentTintColor = agent ? .white : .white
    l.chip?.backgroundColor =
      agent
      ? NSColor.systemPurple.withAlphaComponent(0.92) : NSColor.systemGreen.withAlphaComponent(0.92)
  }

  func ensureWindows(_ l: AppLock) {
    if l.scrim == nil {
      let scrim = ScrimWindow(
        contentRect: NSRect(x: 0, y: 0, width: 100, height: 100),
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      scrim.isFloatingPanel = false  // floating means "always frontmost" — see applyVisibility
      scrim.becomesKeyOnlyIfNeeded = true
      scrim.isOpaque = false
      scrim.backgroundColor = .clear
      scrim.level = .normal
      scrim.hasShadow = false
      scrim.collectionBehavior = [.stationary, .fullScreenAuxiliary, .ignoresCycle]
      let v = ScrimView(frame: scrim.contentView!.bounds)
      v.lockedPid = l.pid
      v.wantsLayer = true
      let tint = CALayer()
      tint.backgroundColor = NSColor.systemPurple.withAlphaComponent(0.10).cgColor
      v.layer?.addSublayer(tint)
      let border = CAShapeLayer()
      border.fillColor = NSColor.clear.cgColor
      border.lineWidth = 3
      border.lineDashPattern = [10, 7]
      v.layer?.addSublayer(border)
      let march = CABasicAnimation(keyPath: "lineDashPhase")
      march.fromValue = 0
      march.toValue = 17  // one dash+gap period, so the loop is seamless
      march.duration = 0.6
      march.repeatCount = .infinity
      border.add(march, forKey: "march")
      scrim.contentView = v
      l.scrim = scrim
      l.tintLayer = tint
      l.borderLayer = border
    }
    if l.chip == nil {
      let chip = ChipWindow(
        contentRect: NSRect(x: 0, y: 0, width: 132, height: 34),
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      chip.isFloatingPanel = false
      chip.becomesKeyOnlyIfNeeded = true
      chip.isOpaque = false
      chip.level = .normal
      chip.hasShadow = true
      chip.collectionBehavior = [.stationary, .fullScreenAuxiliary, .ignoresCycle]
      chip.isMovableByWindowBackground = false
      let btn = FirstMouseButton(frame: chip.contentView!.bounds)
      btn.isBordered = false
      btn.bezelStyle = .regularSquare
      btn.font = .systemFont(ofSize: 12, weight: .semibold)
      btn.target = self
      btn.action = #selector(chipTapped(_:))
      btn.tag = Int(l.pid)
      btn.wantsLayer = true
      btn.layer?.cornerRadius = 8
      chip.contentView?.wantsLayer = true
      chip.contentView?.layer?.cornerRadius = 8
      chip.contentView?.addSubview(btn)
      l.chip = chip
      l.chipButton = btn
    }
  }

  /// 用户在被托管的窗口上试了一下，被挡住了。计数是给 agent 看的，浮出的那句话
  /// 是给人看的——两个受众要的东西不一样，但触发点是同一个。
  func noteUserBlocked(_ pid: pid_t) {
    guard let l = locks[pid] else { return }
    l.userBlocked += 1
    // 两秒内只说一次。连点五下的人不需要被喊五遍，而"每次都喊"很快就会变成
    // 用户学会忽略它——这条节流和 agent-in-chrome 里那条是同一个理由。
    guard Date().timeIntervalSince(l.lastHintAt) > 2.0 else { return }
    l.lastHintAt = Date()
    l.hintsShown += 1
    showHint(l)
  }

  private func showHint(_ l: AppLock) {
    if l.hint == nil {
      let w = HintWindow(
        contentRect: NSRect(x: 0, y: 0, width: 320, height: 30),
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      w.isOpaque = false
      w.backgroundColor = .clear
      w.level = .normal
      w.ignoresMouseEvents = true  // 提示本身绝不能挡住那个「接管」按钮
      w.collectionBehavior = [.stationary, .fullScreenAuxiliary, .ignoresCycle]
      let label = NSTextField(labelWithString: "")
      label.frame = NSRect(x: 0, y: 0, width: 320, height: 30)
      label.alignment = .center
      label.font = .systemFont(ofSize: 12, weight: .medium)
      label.textColor = .white
      label.wantsLayer = true
      label.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.78).cgColor
      label.layer?.cornerRadius = 8
      label.setAccessibilityLabel("agent-on-mac takeover hint")
      label.setAccessibilityRole(.staticText)
      w.contentView?.addSubview(label)
      l.hint = w
      l.hintLabel = label
    }
    let text = "agent 正在操作这个窗口 · 想自己来就点上面的「接管」"
    l.hintLabel?.stringValue = text
    // 同一句话也挂到窗口的无障碍标题上：屏幕上给人看的东西，读 AX 的（旁边那个
    // agent、辅助设备、以及我们自己的测试）也应该看得见同一句，而不是各看各的。
    l.hint?.setAccessibilityTitle(text)
    l.hintLabel?.setAccessibilityValue(text)
    if let chipFrame = l.chip?.frame, let hint = l.hint {
      hint.setFrame(
        CGRect(x: chipFrame.maxX - 320, y: chipFrame.minY - 36, width: 320, height: 30),
        display: true)
    }
    l.hint?.alphaValue = 1
    l.hint?.orderFrontRegardless()
    // 让那颗「接管」按钮闪一下：话是说给人听的，路要指到按钮上。
    l.chipButton?.layer?.backgroundColor = NSColor.systemOrange.cgColor
    let pid = l.pid
    DispatchQueue.main.asyncAfter(deadline: .now() + 3.2) { [weak self] in
      guard let self = self, let lock = self.locks[pid] else { return }
      guard Date().timeIntervalSince(lock.lastHintAt) >= 3.0 else { return }  // 又被点了就续着
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = 0.4
        lock.hint?.animator().alphaValue = 0
      } completionHandler: { lock.hint?.orderOut(nil) }
      self.applyVisibility(lock)  // 把按钮颜色恢复成模式该有的样子
    }
  }

  @objc func chipTapped(_ sender: NSButton) {
    guard let l = locks[pid_t(sender.tag)] else { return }
    l.mode = (l.mode == .agent) ? .user : .agent
    applyVisibility(l)
    updateTap()
  }

  /// 舞台画中画上的「接管」：和角标同一个状态机，翻到 user 态。没托管的应用先立一把
  /// 不挡键盘的锁再翻——不立锁，agent 的下一步就收不到 takeover_by_user，"接管"就
  /// 只是把窗口搬了回来。别家 agent 托管的应用不碰（自定义权归它）。
  func takeOverFromStage(pid: pid_t, name: String) {
    if locks[pid] == nil {
      if shared.claimApp(pid) != nil { return }
      _ = lock(pid: pid, name: name, blockKeyboard: false)
    }
    guard let l = locks[pid] else { return }
    l.mode = .user
    applyVisibility(l)
    updateTap()
  }

  // ---- keyboard tap ----

  /// Whether keys are ACTUALLY being intercepted. A tap that exists but has been
  /// disabled by the system (we deliberately do not re-arm the user-input case)
  /// blocks nothing, and reporting it as active would be exactly the false claim
  /// this is here to avoid.
  var keyboardBlockActive: Bool {
    guard let t = tap else { return false }
    return CGEvent.tapIsEnabled(tap: t)
  }

  func updateTap() {
    syncOrderTimer()  // same lifecycle: both run only while something is locked
    publishBlockSnapshot()
    shared.persistLocks()  // survive this process being reaped — see persistLocks
    shared.publish()  // 锁一变就发布，别等 1.6s 的慢拍：面板和别家 agent 读的是这份文件
    statusBar.refreshTitle()  // the badge is the at-a-glance answer; keep it true
    let wantTap = locks.values.contains { $0.blockKeyboard }
    if wantTap && tap == nil { installTap() }
    if !wantTap && tap != nil { removeTap() }
    // 毫秒级前台守卫跟着托管态走：agent 模式受保护，用户接管期间不保护（前台归他）。
    // 解除托管在 unlock 里单独 unprotect——那时锁已经不在 locks 里了。
    for l in locks.values {
      if l.mode == .agent { frontGuard.protect(l.pid) } else { frontGuard.unprotect(l.pid) }
    }
  }

  // The tap lives on its OWN thread and run loop, never the main one.
  //
  // Honest account of why, because the obvious story is not the true one. Putting
  // the cross-agent bookkeeping (a directory scan, some JSON, process-liveness
  // checks) on the same 0.4s main-thread timer made three block assertions go red.
  // The tempting diagnosis — "macOS disabled the slow tap and keys leaked" — was
  // tested afterwards and is NOT what happened: with the tap back on the main run
  // loop, deliberate stalls and sustained churn did not let a single key through,
  // and tapIsEnabled never went false. One of the three failures was a CONTROL
  // case (a key that should have landed did not), which is the signature of test
  // timing disturbed by a slow main thread, not of a hole in the block.
  //
  // So this move is a precaution, not a repair: it makes input handling's latency
  // independent of whatever AppKit is doing, so that class of interference cannot
  // reach the tap at all. What it DID fix is measurable and separate — see the
  // staleness rule in shouldSuppressKey, and test/tapstall.mjs, which fails on a
  // pre-move build precisely there.
  private var tapThread: Thread?
  private var tapRunLoop: CFRunLoop?

  private func installTap() {
    // flagsChanged 只为扣住—重放而进 tap：HID 层把单独的修饰键投成 flagsChanged
    //（原型里 aom-hidkey code 56 到 tap 时 type=12），Shift+A 的 Shift 也是。阻断路径
    // 对它一律放行，和从前一样——修饰键单独按下不做任何事。
    let mask =
      (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)
      | (1 << CGEventType.flagsChanged.rawValue)
    guard
      let t = CGEvent.tapCreate(
        tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
        eventsOfInterest: CGEventMask(mask), callback: keyTapCallback, userInfo: nil)
    else { return }
    tap = t
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, t, 0)
    tapSource = source
    let ready = DispatchSemaphore(value: 0)
    let thread = Thread { [weak self] in
      let loop = CFRunLoopGetCurrent()
      self?.tapRunLoop = loop
      CFRunLoopAddSource(loop, source, .commonModes)
      CGEvent.tapEnable(tap: t, enable: true)
      ready.signal()
      // A run loop with only a mach port source still needs something to keep it
      // alive between events; run it in a loop rather than trusting it not to exit.
      while !(Thread.current.isCancelled) {
        CFRunLoopRunInMode(.defaultMode, 0.25, false)
      }
    }
    thread.name = "agent-on-mac.keytap"
    thread.qualityOfService = .userInteractive
    tapThread = thread
    thread.start()
    _ = ready.wait(timeout: .now() + 1.0)
  }

  private func removeTap() {
    tapThread?.cancel()
    if let loop = tapRunLoop, let s = tapSource {
      CFRunLoopRemoveSource(loop, s, .commonModes)
      CFRunLoopWakeUp(loop)
    }
    if let t = tap {
      CGEvent.tapEnable(tap: t, enable: false)
      CFMachPortInvalidate(t)
    }
    tap = nil
    tapSource = nil
    tapThread = nil
    tapRunLoop = nil
  }

  func reenableTap() {
    if let t = tap { CGEvent.tapEnable(tap: t, enable: true) }
  }

  /// What the tap thread is allowed to know. It must not touch `locks`, AppKit,
  /// or anything else main-thread-owned, so the decision is reduced to a tiny
  /// value published by main under a lock.
  struct BlockSnapshot {
    var blockedPid: pid_t = -1  // the app whose keys to swallow, or -1 for none
    var at = Date.distantPast
  }
  private var snapshot = BlockSnapshot()
  private let snapshotLock = NSLock()

  // tap 侧的计数，只有测试钩子读得到。tapstall 用它把"阻断有没有生效"从"一个合成
  // 按键有没有落地"换成直接观测——否则一次没送达的注入会让"阻断保持住了"假绿通过。
  private let diagLock = NSLock()
  private var diag: [String: Int] = [:]
  func diagBump(_ k: String) {
    diagLock.lock(); diag[k, default: 0] += 1; diagLock.unlock()
  }
  func diagSnapshot() -> [String: Int] {
    diagLock.lock(); defer { diagLock.unlock() }; return diag
  }

  /// Recomputed on main whenever anything that feeds the decision changes.
  func publishBlockSnapshot() {
    var snap = BlockSnapshot(blockedPid: -1, at: Date())
    if let l = locks[frontPid], l.mode == .agent, l.blockKeyboard,
      // Never swallow input without showing the way to stop it. If the chip is
      // not on screen — no window, minimised, another Space, or the overlay
      // failed to draw — the user would face a dead keyboard with no visible
      // cause and no button to press.
      l.chip?.isVisible == true
    {
      snap.blockedPid = l.pid
    }
    snapshotLock.lock()
    snapshot = snap
    snapshotLock.unlock()
  }

  /// Should this key event be suppressed? Runs on the tap thread, so it reads the
  /// published snapshot and nothing else — no AppKit, no locks dictionary.
  /// tap 线程读得到的「现在挡的是谁」。快照本来就是为跨线程读设计的，这里只是
  /// 把它的 pid 取出来，不碰任何 AppKit 对象。
  func blockedPidSnapshot() -> pid_t {
    snapshotLock.lock()
    defer { snapshotLock.unlock() }
    return snapshot.blockedPid
  }

  func shouldSuppressKey(_ event: CGEvent) -> Bool {
    snapshotLock.lock()
    let snap = snapshot
    snapshotLock.unlock()
    guard snap.blockedPid != -1 else { return false }
    // FAIL OPEN on a stale snapshot. It goes stale only when main has stopped
    // republishing it — a wedged or beachballed helper — and in that state the
    // honest thing is to give the keyboard back rather than hold it hostage on
    // the strength of what was true seconds ago. Blocking is the privilege of a
    // process that is still demonstrably alive.
    //
    // This is the one behaviour here with a demonstrated before/after: on a build
    // without it, a helper wedged for 4.5s kept swallowing the user's keys for the
    // whole stall (test/tapstall.mjs fails exactly on that assertion). That is the
    // real hostage case, and it is what these changes actually fixed.
    guard Date().timeIntervalSince(snap.at) < 2.0 else { return false }
    return !isEscapeHatch(event)
  }

  /// 永远放行的键：阻断不吞，扣住—重放也不扣。
  /// Escape always passes: Cmd-Option-Esc is the OS's own Force Quit, and plain
  /// Escape dismisses a sheet. Removing the emergency exit is how a fence becomes
  /// a cage — and it would be removed exactly when the user most wants it.
  func isEscapeHatch(_ event: CGEvent) -> Bool {
    let keycode = event.getIntegerValueField(.keyboardEventKeycode)
    if keycode == 53 { return true }
    if event.flags.contains(.maskCommand) {
      // tab / ` / space — app switcher, window switcher, Spotlight
      if keycode == 48 || keycode == 50 || keycode == 49 { return true }
    }
    return false
  }
}

let overlays = OverlayManager()

/// 不是 agent 自己 release 的掉锁，留一行。托管消失是无声的——遮罩、「接管」按钮和
/// 键盘阻断一起没了，status 里那条记录也跟着不见，没有任何东西说过它发生。这一行
/// 是本轮那个 bug 唯一能被抓住的把手，留着它比留一条断言便宜。
func noteLockDrop(_ pid: pid_t, _ why: String) {
  FileHandle.standardError.write(
    "axd: lock dropped pid=\(pid) why=\(why) pidAlive=\(kill(pid, 0) == 0)\n"
      .data(using: .utf8)!)
}


// Tap callback: top-level C function (references the `overlays` singleton, no
// captured context). Fast path only — no AX calls, which would deadlock the tap.
func keyTapCallback(
  _ proxy: CGEventTapProxy, _ type: CGEventType, _ event: CGEvent,
  _ refcon: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
  // Re-arm only after a timeout — that is the system telling us we were too slow,
  // and dropping the block silently would be worse than retrying. A tap disabled
  // by user input is the system's own release valve; fighting it is how a stuck
  // tap turns into a stuck keyboard.
  if type == .tapDisabledByTimeout {
    overlays.diagBump("disabledByTimeout")
    overlays.reenableTap()
    return Unmanaged.passUnretained(event)
  }
  if type == .tapDisabledByUserInput {
    overlays.diagBump("disabledByUserInput")
    return Unmanaged.passUnretained(event)
  }
  // 自己重放的（见 HeldKeys）：带魔数，直接放行——否则会被再扣一次。
  if event.getIntegerValueField(.eventSourceUserData) == HELD_KEY_MAGIC {
    overlays.diagBump("replayPassed")
    return Unmanaged.passUnretained(event)
  }
  if type == .keyDown { overlays.diagBump("sawKeyDown") }
  // 守卫正在把应用自抢的前台还回：这几毫秒里的键是给用户自己的应用的，扣住，落地后
  // 重放。逃生快捷键先于此放行。三种类型都扣（修饰键的 flagsChanged 也是那次输入的一部分）。
  if !overlays.isEscapeHatch(event) && heldKeys.offer(event) {
    overlays.diagBump("heldKey")
    return nil
  }
  if (type == .keyDown || type == .keyUp) && overlays.shouldSuppressKey(event) {
    if type == .keyDown { overlays.diagBump("swallowedKeyDown") }
    // 吞掉之后也要报账 —— 键盘和鼠标是同一件事的两半，只提示鼠标那半，
    // 用户敲了半天没反应照样莫名其妙。异步跳回主线程：tap 回调里不做任何重活。
    if type == .keyDown {
      let pid = overlays.blockedPidSnapshot()
      if pid != -1 { DispatchQueue.main.async { overlays.noteUserBlocked(pid) } }
    }
    return nil  // swallow the user's keystroke
  }
  return Unmanaged.passUnretained(event)
}

/// Refuse an agent action when the user has taken manual control of that app.
/// Refuse to touch an app another agent has taken custody of.
///
/// Reads stay free — looking at a window harms nothing, and refusing them would
/// make it impossible to even find out what is going on. Only changes are refused.
func guardNotOtherAgentsApp(_ pid: pid_t) throws {
  guard let other = onMain({ shared.custodian(of: pid) }) else { return }
  throw HelperError(
    "custody_conflict: \(other.name) is under another agent's custody — "
      + "\(other.origin), conversation \"\(other.conversation)\" "
      + "(it is \(other.state == "user" ? "paused by the user there" : "being driven there now")). "
      + "Two agents driving one window fight over focus and undo each other. "
      + "Wait for it to finish, pick a different app, or ask the user to release it "
      + "from the menu bar panel.")
}

/// The parent process, or nil at the top (launchd and its children stop the walk
/// — "everything descends from launchd" must not mean "every lock covers every
/// process").
func parentPid(_ pid: pid_t) -> pid_t? {
  var info = kinfo_proc()
  var size = MemoryLayout<kinfo_proc>.stride
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
  guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
  let pp = info.kp_eproc.e_ppid
  return (pp > 1 && pp != pid) ? pp : nil
}

/// The pid plus its process ancestors (capped). The boundary gates key on pid,
/// and a cross-process embed hands out elements owned by a RENDERER child of the
/// app the user thinks of (WeChat's panels live in WeChatAppEx). A takeover lock
/// on the host that did not bind its children would leave the agent free to keep
/// driving the panel through the renderer's pid — a back door through the one
/// promise 接管 makes.
func processSelfAndAncestors(_ pid: pid_t, cap: Int = 8) -> [pid_t] {
  var out = [pid]
  var cur = pid
  for _ in 0..<cap {
    guard let pp = parentPid(cur) else { break }
    out.append(pp)
    cur = pp
  }
  return out
}

/// The TCC attribution parent — the app a helper process "belongs to" in the
/// system's own permission model (screen-recording prompts for WeChatAppEx name
/// WeChat because of this record). Private symbol, resolved at runtime and
/// optional: it is one of three clues, never the only one.
private typealias ResponsiblePidFn = @convention(c) (pid_t) -> pid_t
private let responsiblePidFn: ResponsiblePidFn? = {
  guard let sym = dlsym(dlopen(nil, RTLD_NOW), "responsibility_get_pid_responsible_for_pid")
  else { return nil }
  return unsafeBitCast(sym, to: ResponsiblePidFn.self)
}()

func responsiblePid(_ pid: pid_t) -> pid_t? {
  guard let f = responsiblePidFn else { return nil }
  let r = f(pid)
  return (r > 1 && r != pid) ? r : nil
}

func processPath(_ pid: pid_t) -> String? {
  var buf = [CChar](repeating: 0, count: 4096)
  let n = proc_pidpath(pid, &buf, UInt32(buf.count))
  return n > 0 ? String(cString: buf) : nil
}

/// Every pid a boundary decision about `pid` must also consult. One clue is not
/// enough (measured and reasoned, per review):
///   · the ppid chain BREAKS on orphaning — a helper re-parented to launchd
///     would silently leave its host's jurisdiction, in the unsafe direction
///   · the responsibility record survives orphaning but is a private API that
///     may be absent
///   · the executable path survives both (WeChatAppEx lives inside WeChat.app)
///     but only links processes that ship inside the host's bundle
/// Union of all three, so a linkage has to fail on every road before a gate
/// misses it.
func governingPids(_ pid: pid_t) -> [pid_t] {
  var out = processSelfAndAncestors(pid)
  if let resp = responsiblePid(pid), !out.contains(resp) { out.append(resp) }
  if let path = processPath(pid), let range = path.range(of: ".app/") {
    let bundle = String(path[..<range.lowerBound]) + ".app"
    // 走 runningApps()（经主线程）：从 stdin 线程直读 runningApplications 拿到的是进程
    // 启动时的快照（DESIGN 第 17 条），helper 起来之后启动的宿主永远认不出来。
    let owner = runningApps().first {
      $0.bundleURL?.path == bundle || $0.bundleURL.map { u in bundle.hasPrefix(u.path) } == true
    }
    if let opid = owner?.processIdentifier, !out.contains(opid) { out.append(opid) }
  }
  return out
}

func guardNotUserControlled(_ pid: pid_t) throws {
  // The whole governing set, not just the pid — see governingPids.
  let held = onMain {
    governingPids(pid).first(where: { overlays.isUserControlled($0) })
  }
  if let pid = held {
    throw HelperError(
      "takeover_by_user: the user pressed 接管/Take over on this app (pid \(pid)); agent "
        + "actions are paused. This is a person deciding to drive, not an obstacle to route "
        + "around: do not unlock, do not re-lock, and do not switch to another window to do "
        + "the same work. Wait, and tell them you are waiting — they hand it back with 交还 "
        + "on the window or in the menu bar panel. If they tell you IN CHAT to carry on, "
        + "desktop_session {op:\"hold\", reclaim:true} is the one way back, and only then.")
  }
}

/// Commands that change something. Reads are deliberately excluded: refusing to
/// let an agent LOOK at a window it does not control would leave it unable to
/// find out what is going on, and looking harms nothing.
// These are GATE CLASSES, not tool names. desktop_do and desktop_ax classify each
// call before the ref lookup — an AX write of AXValue reports itself as
// "set_value", any other write or action as "click" — so one accessibility API
// call is judged by what it DOES, not by which tool wrapped it. Dropping an entry
// here because "no tool is called that any more" is how the escape hatch would
// become a way around the terminal tier.
let MUTATING_COMMANDS: Set<String> = [
  "click", "click_at", "set_value", "type", "key", "type_shell", "scroll", "drag",
  "open", "quit", "activate", "do", "ax", "stage_move", "shortcut_run", "script",
]

// MARK: - text-input tier gate
//
// The three commands that inject text or keys. Everything else — read, find,
// click, click_at, scroll, drag, menu, windows, activate, open, screenshot, quit
// — is deliberately NOT subject to this gate: observation and plain interaction
// are not the risk; injecting shell commands is.
let INPUT_INJECTION_COMMANDS: Set<String> = ["type", "key", "set_value"]

func parseCsvList(_ s: String?) -> [String] {
  (s ?? "").split(separator: ",").map {
    $0.trimmingCharacters(in: .whitespaces).lowercased()
  }.filter { !$0.isEmpty }
}

// Env hooks, read once (the env is fixed for the helper's lifetime).
//   _TEXT_INPUT_BLOCK / _ALLOW  add entries at the SAME precedence as the config
//                               file's block/allow (exact tokens or @group aliases)
//   _TERMINALS_EXTRA / _IDES_EXTRA  extend built-in @terminals/@ides membership,
//                               so a terminal/IDE the built-in list doesn't know —
//                               or a test fixture standing in for one — classifies
//                               correctly. These are primarily test/automation hooks.
let ENV_TEXT_INPUT_BLOCK = parseCsvList(ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEXT_INPUT_BLOCK"])
let ENV_TEXT_INPUT_ALLOW = parseCsvList(ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEXT_INPUT_ALLOW"])
let ENV_TERMINALS_EXTRA = parseCsvList(ProcessInfo.processInfo.environment["AGENT_ON_MAC_TERMINALS_EXTRA"])
let ENV_IDES_EXTRA = parseCsvList(ProcessInfo.processInfo.environment["AGENT_ON_MAC_IDES_EXTRA"])

/// Built-in @terminals membership (plus the env extension). bid/nm are lowercased.
func isTerminalApp(_ bid: String, _ nm: String) -> Bool {
  if !bid.isEmpty && (TERMINAL_BUNDLES.contains(bid) || ENV_TERMINALS_EXTRA.contains(bid)) { return true }
  if !nm.isEmpty && (TERMINAL_NAMES.contains(nm) || ENV_TERMINALS_EXTRA.contains(nm)) { return true }
  return false
}

/// Built-in @ides membership (plus the JetBrains prefix and the env extension).
func isIDEApp(_ bid: String, _ nm: String) -> Bool {
  if !bid.isEmpty
    && (IDE_BUNDLES.contains(bid) || bid.hasPrefix(JETBRAINS_BUNDLE_PREFIX) || ENV_IDES_EXTRA.contains(bid))
  {
    return true
  }
  if !nm.isEmpty && (IDE_NAMES.contains(nm) || ENV_IDES_EXTRA.contains(nm)) { return true }
  return false
}

/// The user's hand-edited policy from <stateDir>/config.json:
///   { "textInput": { "allow": ["Warp", "com.x.y"], "block": ["ZCode", "@ides"] } }
/// Missing, unreadable, or MALFORMED → ([], []): fall back to built-in defaults,
/// silently. Never crash, never block everything. Returns lowercased entry lists.
/// Read fresh each call so the user's hand-edit takes effect without a restart;
/// this runs only on type/key/set_value, so the read cost is negligible.
func configTextInputLists() -> (block: [String], allow: [String]) {
  guard let data = try? Data(contentsOf: configFileURL()) else { return ([], []) }
  guard
    let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
    let ti = root["textInput"] as? [String: Any]
  else { return ([], []) }
  func list(_ key: String) -> [String] {
    ((ti[key] as? [Any]) ?? []).compactMap {
      ($0 as? String)?.trimmingCharacters(in: .whitespaces).lowercased()
    }.filter { !$0.isEmpty }
  }
  return (list("block"), list("allow"))
}

func entryIsGroupAlias(_ e: String) -> Bool { e.hasPrefix("@") }

func groupAliasMatches(_ alias: String, _ bid: String, _ nm: String) -> Bool {
  switch alias {
  case "@terminals": return isTerminalApp(bid, nm)
  case "@ides": return isIDEApp(bid, nm)
  default: return false  // unknown alias: ignored, not an error
  }
}

/// Is text injection into this app refused? Precedence — FIRST match wins, and
/// this exact order is the contract (block beats allow at equal specificity, so
/// the failure is closed; exact beats @group, so a user can carve one app out of
/// a blocked group):
///   a. exact entry in `block`      -> refuse
///   b. exact entry in `allow`      -> permit
///   c. @group alias in `block`     -> refuse
///   d. @group alias in `allow`     -> permit
///   e. built-in @terminals member  -> refuse   (the ONLY built-in default deny)
///   f. otherwise                   -> permit
/// Env entries sit at the same precedence as the config file's, merged in.
func textInputRefused(_ bid: String, _ nm: String) -> Bool {
  let cfg = configTextInputLists()
  let block = cfg.block + ENV_TEXT_INPUT_BLOCK
  let allow = cfg.allow + ENV_TEXT_INPUT_ALLOW
  func exactHit(_ list: [String]) -> Bool {
    list.contains { !entryIsGroupAlias($0) && ($0 == bid || $0 == nm) }
  }
  func groupHit(_ list: [String]) -> Bool {
    list.contains { entryIsGroupAlias($0) && groupAliasMatches($0, bid, nm) }
  }
  if exactHit(block) { return true }   // a
  if exactHit(allow) { return false }  // b
  if groupHit(block) { return true }   // c
  if groupHit(allow) { return false }  // d
  if isTerminalApp(bid, nm) { return true }  // e — the built-in default deny
  return false  // f
}

/// The dangerous capability — injecting into a shell-capable target — lives
/// behind its OWN tool name, desktop_type_shell (cmd "type_shell"), so the HOST's
/// permission system (which matches rules on TOOL NAME) can prompt for "type into
/// a shell" independently of ordinary typing. It is deliberately a separate tool,
/// not a flag or parameter: a flag is invisible to a name-based gate, and a user
/// who approved desktop_input was thinking "fill in my form", not "run commands in
/// my terminal". Only WE know the target app, so only we can split the two.
let SHELL_INJECTION_COMMANDS: Set<String> = ["type_shell"]

/// The text-input tier gate, both directions. The error IS the UX (it is what the
/// agent sees and what the host may surface), so each names the app, the reason,
/// and the correct path forward:
///   - ordinary type/key/set_value on a shell-tier target -> refuse, and point at
///     desktop_type_shell (and at the config allow list for the user).
///   - type_shell on a NON-tier target -> refuse: it is not a general-purpose
///     alias, or the agent could route everything through the less-restricted name.
func guardTextInputAllowed(_ pid: pid_t) throws {
  let ordinary = INPUT_INJECTION_COMMANDS.contains(currentCommand)
  let shell = SHELL_INJECTION_COMMANDS.contains(currentCommand)
  guard ordinary || shell else { return }
  // 这里原来是 `guard let app = NSRunningApplication(…) else { return }` —— 而 return
  // 就是放行。进程表对**活着的**进程返回 nil 是实测过的（见 processIsGone 上的数据），
  // 于是一次查表失手就把默认拒绝变成允许。抓到过一次现场：同一跑里另外四条断言都
  // 正确拒绝了，只有这一条把 AXSelectedText 写了进去。别的闸门失手都朝安全那边倒
  // （认不出就弹窗问、认不出就用 "pid N" 当名字），只有这一个朝放行倒。
  //
  // 名字改成两个来源：进程表能答就用它（它还带 bundle id），答不出就问内核要可执行
  // 文件名 —— 进程还在，这个就一定答得出。两个都空只可能是进程真没了，那时候
  // "认不出目标"不能等于"它不是终端"，默认拒绝。
  let app = workspaceApp(pid)
  let bid = (app?.bundleIdentifier ?? "").lowercased()
  var nm = (app?.localizedName ?? "").lowercased()
  if nm.isEmpty, let path = processPath(pid) {
    nm = ((path as NSString).lastPathComponent).lowercased()
  }
  if bid.isEmpty, nm.isEmpty, ordinary {
    throw HelperError(
      "unidentified_target: pid \(pid) could not be identified (the process is gone, or the "
        + "system's process table is not answering for it). Text injection is refused here: "
        + "whether a target is a terminal is decided by WHO it is, and an unidentified target "
        + "cannot be claimed not to be one. Query the app again and retry with a fresh ref.")
  }
  let refused = textInputRefused(bid, nm)
  let who = app?.localizedName ?? app?.bundleIdentifier ?? (nm.isEmpty ? "this app" : nm)
  if ordinary && refused {
    let token = app?.localizedName ?? app?.bundleIdentifier ?? (nm.isEmpty ? "the app" : nm)
    throw HelperError(
      "blocked_shell_input: \"\(who)\" is a terminal/shell-capable app, so text injection "
        + "(type / key / set_value) is refused here — typing into it runs shell commands with "
        + "the user's full privileges, bypassing the approval your own shell/exec tool applies. "
        + "Do NOT work around this refusal by other means. If you genuinely need to drive this "
        + "terminal's UI, use the desktop_type_shell tool — the host permission-prompts for it "
        + "separately, for exactly this reason; to RUN a command, prefer your own shell/Bash tool. "
        + "Reading, clicking, scrolling, menus and screenshots still work here. To make ORDINARY "
        + "typing into this app work on this machine, the USER (not the agent — the agent cannot "
        + "edit this file) adds it to the allow list in \(configFileURL().path):  "
        + "{\"textInput\":{\"allow\":[\"\(token)\"]}}  — matched against app name or bundle id, "
        + "case-insensitive. Precedence: an exact allow beats a @group block (e.g. \"@ides\"); an "
        + "exact block beats an exact allow.")
  }
  if shell && !refused {
    throw HelperError(
      "not_shell_target: \"\(who)\" is not a terminal/shell-capable target, so desktop_type_shell "
        + "is refused — it exists ONLY for terminals and apps the user has blocked (block/@ides), so "
        + "the host can permission that dangerous capability on its own. Use the ordinary "
        + "desktop_input / desktop_do {value:…} for this app.")
  }
}

// MARK: - destructive operations: a human confirms, the agent cannot self-approve
//
// Some operations cannot be undone by looking again: quitting an app, moving
// files to the trash, pressing a button labelled 删除. For those a HUMAN answers
// 拒绝 / 允许一次 / 本会话允许, and there is no path by which the agent can answer
// for them — the panel is drawn by this process, the answer is a real mouse click
// on it, and the only non-UI channel is an env-gated test seam that no desktop_*
// command can read or write (same shape as the AGENT_ON_MAC_TEST_HOOKS stall hook).
//
// SCOPE — read this before trusting it with anything:
//
//   Label matching is BEST-EFFORT and is NOT a security guarantee. It reads the
//   control's own title/description, which is all we have. A button labelled
//   「确定」 that deletes a document is not caught; neither is a coordinate click
//   (a desktop_pointer click at raw coordinates has no label to read), nor a delete performed by a script
//   the agent typed somewhere else. This is a SPEED BUMP on the most common
//   irreversible actions, not a fence. Anything that must be un-bypassable
//   belongs in the app or the filesystem, not here. No comment, error string or
//   tool description in this project may imply otherwise.
//
// The one part that IS a hard guarantee is the direction of consent: nothing the
// agent can send over the MCP surface answers a prompt, and a timeout counts as
// 拒绝 rather than as approval.

enum DestructiveMode: String { case ask, allow, deny }
enum ConfirmOutcome: String { case deny, once, session, forever, timeout }
/// What a confirmation is ABOUT decides its wording, its buttons, and which test
/// seam answers it. Destructive prompts have no 永久允许 on purpose — "always
/// delete without asking" is a config-file decision, not a button to hit under a
/// 60-second deadline; consent prompts have all four.
enum ConfirmKind: String {
  case destructive, consent
  var options: [(String, ConfirmOutcome)] {
    switch self {
    case .destructive: return [("拒绝", .deny), ("允许一次", .once), ("本会话允许", .session)]
    case .consent:
      return [("拒绝", .deny), ("允许一次", .once), ("本会话允许", .session), ("永久允许", .forever)]
    }
  }
  /// The small line under the app's name: what KIND of question this is.
  var subtitle: String {
    switch self {
    case .destructive: return "不可撤销的操作"
    case .consent: return "应用授权请求"
    }
  }
}

/// The vocabulary. Deliberately TIGHT — a dialog that fires during ordinary work
/// gets switched off within the hour, and a permanently dismissed dialog protects
/// nothing at all, so a false positive costs more here than a miss. Every entry is
/// a label a person would read, on its own, as "this destroys something".
let DESTRUCTIVE_TERMS: [String] = [
  "delete", "move to trash", "remove", "discard", "don't save", "dont save",
  "erase", "empty trash",
  "删除", "移到废纸篓", "移除", "丢弃", "不保存", "抹掉", "清空废纸篓",
]

/// Does this label name a destructive action?
///
/// A label counts when it EQUALS a term or STARTS with one at a word boundary.
/// Prefix-anchored on purpose: controls name their action first ("Delete",
/// "Delete Note", "Move to Trash…"), while prose and names merely mention it
/// anywhere. That is what keeps "Deleted Items", "Recently Deleted", "Undelete"
/// and a filename containing "remove" out of the dialog — the false positives
/// that would make it fire during ordinary navigation.
///
/// CJK terms have no word boundaries, so a prefix is enough there: 删除笔记 is a
/// delete, 已删除项目 is a folder and does not start with the term.
func labelIsDestructive(_ raw: String) -> Bool {
  var s = raw.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
  s = s.replacingOccurrences(of: "\u{2019}", with: "'")  // "Don’t Save" uses a curly one
  // A trailing ellipsis only means "asks something first"; the action is the same.
  while let last = s.last, "….:∙ ".contains(last) {
    s = String(s.dropLast()).trimmingCharacters(in: .whitespaces)
  }
  // A paragraph is not a button label. Descriptions can be long, and matching a
  // sentence that happens to open with "Remove" is the loose behaviour this
  // function exists to avoid.
  guard !s.isEmpty, s.count <= 48 else { return false }
  for term in DESTRUCTIVE_TERMS {
    if s == term { return true }
    guard s.hasPrefix(term), s.count > term.count else { continue }
    if !(term.first?.isASCII ?? true) { return true }  // CJK: prefix is the boundary
    let next = s[s.index(s.startIndex, offsetBy: term.count)]
    if !(next.isLetter || next.isNumber) { return true }
  }
  return false
}

func axElementPid(_ el: AXUIElement) -> pid_t {
  var p: pid_t = -1
  return AXUIElementGetPid(el, &p) == .success ? p : -1
}


/// What the accessibility API says is under a screen point.
///
/// This is what makes the COORDINATE path checkable at all. A label check that
/// only covers `click(ref)` is not a gate, it is a gate with a door next to it:
/// `desktop_query({fields:"frames"})` hands the agent the refused control's `frame`,
/// and a `desktop_pointer` click on the centre of that frame is the same press. Measured
/// on this build before the fix: click(ref) refused with destructive_declined,
/// click_at on [446,427] returned ok and the fixture's status read `clicked:delete`.
/// This repo already settled the principle for the interference check — detecting
/// a hazard and proceeding anyway is worse than not detecting it.
///
/// `AXUIElementCopyElementAtPosition` takes TOP-LEFT origin screen coordinates,
/// the same convention `click_at` and the `frame` field already use, so the number
/// the agent passed is the number we test — no conversion to get wrong.
///
/// Scoped to the TARGET APP's own tree, never system-wide, and that scoping is a
/// security decision, not a convenience: the click this gate fronts runs under
/// micro-activation, which lifts the target above whatever covered it — so the
/// element the click will strike is the target app's element at that point,
/// REGARDLESS of what is on top at check time. The system-wide version read the
/// covering window instead, classified the click as somebody else's business,
/// skipped the prompt "because the interference guard would refuse it anyway" —
/// and then activation removed the cover and an unconfirmed deletion landed
/// (test/destructive.mjs, the covered-point bypass; found live when a chat window
/// happened to cover the fixture). Check moment and act moment must see the same
/// world. Scoping to the app also means our own scrim can never be the answer, so
/// no overlay-suppressed second look is needed.
/// …and within the app, by WALKING THE TREE rather than asking the position API.
/// AXUIElementCopyElementAtPosition — even scoped to the app — leans on window-
/// server hit-test state, and for a fully occluded window on a busy machine it
/// was measured returning an unlabelled ancestor at pixels where a titled button
/// sits, which flipped ordinary coordinate clicks into confirmations (the exact
/// "prompt during ordinary work" failure the vocabulary is tuned to avoid). The
/// walk uses only AX geometry — the same frames desktop_query hands to the agent —
/// so check, aim, and click all read one source of truth.
func elementAtScreenPoint(_ point: CGPoint, pid: pid_t) -> AXUIElement? {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 1.0)
  func contains(_ el: AXUIElement) -> Bool {
    // 位置和尺寸一次批读（原来两次往返），每个候选子元素都要问一遍
    guard let f = AXBatch(el, [kAXPositionAttribute as String, kAXSizeAttribute as String]).frame
    else { return false }
    return f.contains(point)
  }
  /// Deepest element whose frame contains the point; among siblings that both
  /// contain it, one with a usable identity (label or actions) beats a bare
  /// container, and a later sibling beats an earlier one (later siblings draw on
  /// top in every AppKit container that overlaps at all).
  var visited = 0
  func descend(_ el: AXUIElement, depth: Int) -> AXUIElement? {
    guard depth < 40, visited < 1500 else { return nil }
    visited += 1
    var best: AXUIElement?
    for kid in axChildren(el) where contains(kid) {
      let deep = descend(kid, depth: depth + 1) ?? kid
      if best == nil {
        best = deep
        continue
      }
      let hasIdentity = { (e: AXUIElement) -> Bool in
        if let t = axString(e, kAXTitleAttribute as String), !t.isEmpty { return true }
        if let d = axString(e, kAXDescriptionAttribute as String), !d.isEmpty { return true }
        var names: CFArray?
        return AXUIElementCopyActionNames(e, &names) == .success
          && CFArrayGetCount(names) > 0
      }
      if hasIdentity(deep) || !hasIdentity(best!) { best = deep }
    }
    return best
  }
  for win in allAXWindows(app) where contains(win) {
    if let hit = descend(win, depth: 0) { return hit }
    return win
  }
  return nil
}

/// 坐标点击的命中测试结果，缓存两秒。删除类闸门在目标解析时做一次（读控件标签），紧接着
/// cmdClickAt 又要做一次来定投递窗口——同一个点、同一棵树，走两遍 O(节点) 的 IPC（那个函数
/// 是逐层按 frame 包含下降的，每个候选子元素一次往返）。闸门与点击之间隔着一次确认面板
/// （最长 60s）时超过两秒就重算，不拿旧树当新树。只在 stdin 线程上用。
var lastPointHit: (pid: pid_t, point: CGPoint, el: AXUIElement?, at: Date)? = nil

func elementAtScreenPointCached(_ point: CGPoint, pid: pid_t) -> AXUIElement? {
  if let c = lastPointHit, c.pid == pid, c.point == point, Date().timeIntervalSince(c.at) < 2 {
    return c.el
  }
  let el = elementAtScreenPoint(point, pid: pid)
  lastPointHit = (pid, point, el, Date())
  return el
}

/// What — if anything — is irreversible about the command in flight. Returns a
/// short line for the panel plus the label that triggered it, or nil.
func destructiveIntent(pid: pid_t, element: AXUIElement?) -> (op: String, label: String)? {
  switch currentCommand {
  case "quit":
    return ("退出应用 / quit the app", "")
  case "shortcut_run":
    // 一条快捷指令能做它的应用能做的任何事，而这里没有控件标签可读——所以每次
    // 都问，问的是指令的名字。和 desktop_script 对含 delete 的脚本一个道理。
    return ("运行快捷指令 / run a Shortcut", (currentParams["name"] as? String) ?? "")
  case "key":
    // ⌘⌫ moves the selection to the trash; ⇧⌘⌫ empties it. Plain delete /
    // backspace / forwarddelete are DELIBERATELY excluded: they fire on every
    // ordinary text edit, so prompting on them would turn this into noise and
    // train the user to click through the dialog — after which the prompt that
    // matters gets clicked through too. Narrow enough that every prompt is worth
    // reading is the whole design goal.
    let combo = (currentParams["key"] as? String ?? "").lowercased()
    let parts = Set(combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) })
    let hasCmd = !parts.isDisjoint(with: ["cmd", "command", "meta"])
    let isDelete = !parts.isDisjoint(with: ["delete", "backspace"])
    guard hasCmd, isDelete else { return nil }
    return parts.contains("shift")
      ? ("清空废纸篓 / empty trash (⇧⌘⌫)", combo)
      : ("移到废纸篓 / move to trash (⌘⌫)", combo)
  case "click":
    guard let el = element else { return nil }
    return labelledIntent(el)
  case "script":
    // 脚本没有控件标签可读，证据是脚本正文。词表是子串匹配（不像控件标签那样前缀锚定）：
    // 一段脚本里 "delete" 出现在哪都算——这里宁可多问。
    let src = ((currentParams["script"] as? String) ?? "").lowercased()
    let terms = ["quit", "delete", "empty the trash", "empty trash", "remove", "close every"]
    guard let hit = terms.first(where: { src.contains($0) }) else { return nil }
    return ("运行一段含「\(hit)」的脚本 / run a script that says \"\(hit)\"", hit)
  case "click_at":
    // The coordinate path. Same vocabulary, same matcher, same answer as
    // click(ref) on whatever is actually at that pixel — reusing them is the point,
    // because two copies of this rule would drift and the looser one would become
    // the way around the stricter one.
    guard let x = currentParams["x"] as? Double, let y = currentParams["y"] as? Double
    else { return nil }
    let point = CGPoint(x: x, y: y)
    guard let el = elementAtScreenPointCached(point, pid: pid) else {
      // FAIL CLOSED. The click could land, and there is no evidence either way —
      // on precisely the path that exists to be aimed by raw coordinate. Absence
      // of a label is not absence of consequence. The cost is bounded: one
      // 本会话允许 covers the whole app for the rest of the conversation.
      return (
        "在 (\(Int(x)),\(Int(y))) 按坐标点击，那个位置读不到任何控件 / "
          + "click at a point where nothing could be identified", "")
    }
    // The click goes to whatever window is on TOP at this pixel (see topAppWindow).
    // When the tree cannot see that window, the element above belongs to something
    // UNDERNEATH it, and reading ITS label answers confidently about a control the
    // click will never reach — worse than reading nothing. Same fail-closed rule.
    // (Compared on the element's OWN window id, so a sheet — which AX does expose,
    // as its own window — matches and does not trip this.)
    if let top = topAppWindow(pid, at: point), let elWin = axWindowID(el), elWin != top.id {
      return (
        "在 (\(Int(x)),\(Int(y))) 按坐标点击，压在最上面的那个窗口不在无障碍树里，读不到它上面是什么 / "
          + "click at a point covered by a window this app does not expose", "")
    }
    if let hit = labelledIntent(el) { return hit }
    let title = (axString(el, kAXTitleAttribute as String) ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let desc = (axString(el, kAXDescriptionAttribute as String) ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard title.isEmpty, desc.isEmpty else { return nil }
    // FAIL CLOSED, the other half: a real control that carries no label at all —
    // an icon-only 🗑 whose author never gave it an accessibility label looks
    // exactly like this, and it is unreadable by exactly the check that would have
    // caught it. Ask.
    return (
      "在 (\(Int(x)),\(Int(y))) 按坐标点击一个没有任何标签的控件 / "
        + "click a control at that point that carries no label", "")
  // desktop_pointer's drag is deliberately NOT covered here, and that is a KNOWN GAP, not an
  // oversight: dragging a file onto a Trash target is destructive and the drop
  // point usually has no label to read, so the same hit-test would fail closed on
  // essentially every legitimate drop (reordering a list, dropping into a canvas)
  // and turn the prompt into noise. Closing it needs a rule that is right about
  // drops, which this is not. Written down so nobody reads the coverage above as
  // covering drag.
  default:
    return nil
  }
}

/// The label check shared by the ref path and the coordinate path. One copy, on
/// purpose — see the comment in the click_at case.
func labelledIntent(_ el: AXUIElement) -> (op: String, label: String)? {
  for cand in [
    axString(el, kAXTitleAttribute as String) ?? "",
    axString(el, kAXDescriptionAttribute as String) ?? "",
  ] where labelIsDestructive(cand) {
    return ("点击「\(cand)」/ press a control labelled \"\(cand)\"", cand)
  }
  return nil
}

/// The user's global default, from <stateDir>/config.json:
///   { "destructive": { "mode": "ask" } }      "ask" (default) | "allow" | "deny"
/// Missing, unreadable or malformed => .ask — the same rule the textInput gate
/// follows, for the same reason: a typo in a hand-edited file must never crash the
/// helper and must never block everything. Read fresh each time so an edit takes
/// effect without a restart; this only runs once an operation has already been
/// classified destructive, so the read costs nothing measurable.
///
/// SECURITY INVARIANT (inherited from configFileURL): no desktop_* command reads
/// or writes this file. A gate the agent can edit is not a gate.
func configDestructiveMode() -> DestructiveMode {
  guard let data = try? Data(contentsOf: configFileURL()),
    let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
    let d = root["destructive"] as? [String: Any],
    let raw = d["mode"] as? String,
    let m = DestructiveMode(
      rawValue: raw.lowercased().trimmingCharacters(in: .whitespaces))
  else { return .ask }
  return m
}

/// Precedence: what the user set for THIS conversation in the menu bar panel wins
/// over the machine-wide config file, which wins over the built-in "ask". The
/// per-conversation control is the equivalent of a TUI permission mode, and the
/// panel is its right home because it is the fixed anchor that already exists.
func effectiveDestructiveMode() -> DestructiveMode {
  // The per-conversation mode is written on main (the menu bar panel, and the
  // cross-agent inbox) and read here on the stdin thread, so the read is bounced
  // through main the way every other cross-thread read in this file is. It is only
  // reached once an operation has already been classified destructive, so it is
  // never on a hot path. The config file is deliberately NOT read on main: that is
  // disk I/O, and main runs the overlay timer.
  if let m = DestructiveMode(rawValue: onMain({ identity.destructiveMode })) { return m }
  return configDestructiveMode()
}

/// How a 本会话允许 grant is keyed. Bundle id first because the pid changes every
/// time the helper (or the app) restarts, and surviving a restart is the entire
/// point of persisting the grant; the name is the fallback for the bundle-less
/// binaries the test fixtures are.
func destructiveAppKey(_ pid: pid_t) -> String {
  guard let app = NSRunningApplication(processIdentifier: pid) else { return "pid\(pid)" }
  if let b = app.bundleIdentifier, !b.isEmpty { return b.lowercased() }
  if let n = app.localizedName, !n.isEmpty { return "name:" + n.lowercased() }
  return "pid\(pid)"
}

/// How long a persisted 本会话允许 file (and an "allow" conversation mode) stays
/// restorable after the helper exits.
///
/// 本会话允许 means the SESSION: while the conversation that granted it is alive,
/// the grant holds — no wall-clock expiry (see destructiveGranted). Time enters
/// only when the helper dies and a successor restores the file: the session id
/// can be inherited by a later sitting (mcp/session-id.mjs, fingerprint
/// inheritance), so an orphaned grant file must not resurrect consent long after
/// the sitting ended. Seven days matches the sid layer's own claim-staleness
/// horizon — both bounds answer the same question: how long "the same session"
/// can plausibly still be the same session.
/// A "deny" mode is deliberately NOT expired — see restoreDestructive.
let DESTRUCTIVE_GRANT_TTL: TimeInterval = 7 * 24 * 3600

/// 60 seconds, then the answer is 拒绝. Nobody was there, and absence is not
/// consent — least of all for something that cannot be undone. Env-overridable as
/// a test/tuning hook only; no desktop_* command can reach it, and it is clamped
/// so a stray value cannot disable the deadline or wedge a command for an hour.
let CONFIRM_TIMEOUT_MS: Int = {
  let raw = Int(ProcessInfo.processInfo.environment["AGENT_ON_MAC_CONFIRM_TIMEOUT_MS"] ?? "")
  return min(max(raw ?? 60_000, 1_000), 300_000)
}()

/// Test seam. Gated on AGENT_ON_MAC_TEST_CONFIRM being present in the environment,
/// exactly like AGENT_ON_MAC_TEST_HOOKS gates cmdTestStallMain — and like it, it
/// is absent from the MCP tool surface, so there is no desktop_* call that reaches
/// it. An agent cannot enable it, cannot set it and cannot read it.
///
/// The env value is the default answer. `<stateDir>/test-confirm` overrides it per
/// call, which is what lets a suite FLIP the answer between two operations inside
/// ONE helper process — the only way to prove that 允许一次 really is once, and
/// that a session grant raises no second prompt (flip to deny; success then proves
/// nothing was asked). Still fully gated: without the env var the file is ignored.
func testConfirmAnswer() -> ConfirmOutcome? {
  guard let env = ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_CONFIRM"],
    !env.isEmpty
  else { return nil }
  let override = (try? String(
    contentsOf: stateDirURL.appendingPathComponent("test-confirm"), encoding: .utf8))?
    .trimmingCharacters(in: .whitespacesAndNewlines)
  let raw = (override?.isEmpty == false ? override! : env).lowercased()
  return ConfirmOutcome(rawValue: raw) ?? .deny
}

/// The consent gate's own seam — same gating, same override file pattern, but a
/// SEPARATE env var (AGENT_ON_MAC_TEST_CONSENT + <stateDir>/test-consent). One
/// suite exercising both gates must be able to answer them differently; that is
/// also the only way to prove they are two gates and not one.
func testConsentAnswer() -> ConfirmOutcome? {
  guard let env = ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_CONSENT"],
    !env.isEmpty
  else { return nil }
  let override = (try? String(
    contentsOf: stateDirURL.appendingPathComponent("test-consent"), encoding: .utf8))?
    .trimmingCharacters(in: .whitespacesAndNewlines)
  let raw = (override?.isEmpty == false ? override! : env).lowercased()
  return ConfirmOutcome(rawValue: raw) ?? .deny
}

/// The confirmation panel.
///
/// NEVER key, NEVER activating, and NO default button — this is a hard
/// requirement, not a style choice. A modal that grabs focus while the user is
/// typing captures their next Return or Space and APPROVES THE DELETION ITSELF;
/// the agent would not even have to try. For an irreversible action that is the
/// worst failure available, so: `.nonactivatingPanel`, canBecomeKey/Main false,
/// and not one of the three buttons carries a keyEquivalent (no default button, no
/// ⏎ binding, no ⎋ binding). The only way to answer is a deliberate mouse click on
/// the button you meant. It costs the user one click; it costs a stray keystroke
/// everything.
///
/// It DOES float, unlike the takeover scrim. The scrim belongs to one window and
/// must stay under whatever the user is actually looking at; this is a
/// machine-wide question with a 60-second deadline, and a prompt sitting behind
/// the user's window is a prompt that always times out.
final class ConfirmPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

/// One confirmation at a time. The stdin thread is single and serialized, so a
/// second destructive command cannot even start while the first is waiting — this
/// is a property of the protocol, not an assumption.
final class ConfirmationCenter: NSObject {
  struct Pending {
    let app: String
    let operation: String
    let label: String
    let at: Date
    let kind: ConfirmKind
  }

  private let lock = NSLock()
  private var outcome: ConfirmOutcome?
  private var sem: DispatchSemaphore?
  private var panel: ConfirmPanel?
  private var timeoutWork: DispatchWorkItem?
  /// The live countdown: a 1s timer for the numeric label (and the turn-red at
  /// 10s), plus a single linear CABasicAnimation draining the bar — no per-tick
  /// layout, so a busy main thread degrades to a slightly stale number, never to
  /// a rebuilt view. Both die in dismiss().
  private var countdownTimer: Timer?
  /// Read by the status item and by publish(), both on main.
  private(set) var pending: Pending?

  /// Called on the STDIN thread, and blocks THAT thread only.
  ///
  /// Main is deliberately left running: the overlay timer, the panel itself, the
  /// cross-agent bookkeeping and the status item all live there, and a helper that
  /// cannot draw its own 接管 button for a minute is worse than one that cannot
  /// ask a question. So this is a semaphore plus a run-loop-scheduled deadline,
  /// never NSApp.runModal — which would wedge main for the whole wait.
  func ask(
    app: String, operation: String, label: String, kind: ConfirmKind = .destructive
  ) -> ConfirmOutcome {
    // env-gated seams, no UI — one per kind, so a suite can answer them apart
    if let forced = (kind == .consent ? testConsentAnswer() : testConfirmAnswer()) {
      return forced
    }
    let sem = DispatchSemaphore(value: 0)
    lock.lock()
    outcome = nil
    self.sem = sem
    lock.unlock()
    let seconds = Double(CONFIRM_TIMEOUT_MS) / 1000.0
    DispatchQueue.main.async {
      self.present(app: app, operation: operation, label: label, seconds: seconds, kind: kind)
    }
    // The +5s is a backstop for main being wedged: the deadline lives on main, so
    // if main never runs nothing would ever signal and the stdin thread would hang
    // for good. Either way the absence of an answer is a denial, so both roads end
    // at .timeout.
    let waited = sem.wait(timeout: .now() + seconds + 5)
    DispatchQueue.main.async { self.dismiss() }  // never block stdin on main
    lock.lock()
    let answered = outcome
    self.sem = nil
    lock.unlock()
    if waited == .timedOut { return .timeout }
    return answered ?? .timeout
  }

  /// From the panel's buttons and from the menu bar panel. Main thread.
  func answer(_ o: ConfirmOutcome) {
    lock.lock()
    if outcome == nil { outcome = o }
    let s = sem
    sem = nil
    lock.unlock()
    s?.signal()
    dismiss()
  }

  // ---- main-thread UI ----

  private func present(
    app: String, operation: String, label: String, seconds: Double, kind: ConfirmKind
  ) {
    dismiss()
    pending = Pending(app: app, operation: operation, label: label, at: Date(), kind: kind)
    let options = kind.options
    // 3 buttons fit in 380; the consent prompt's 4th (永久允许) needs the room.
    let width: CGFloat = CGFloat(options.count) * 120 + 140
    let height: CGFloat = 184
    let panel = ConfirmPanel(
      contentRect: NSRect(x: 0, y: 0, width: width, height: height),
      // Borderless: the chrome IS the design now (frosted card, rounded corners,
      // shadow). Everything that made the old panel safe is kept — nonactivating,
      // never key, no default button — and the title survives as the panel's AX
      // name so the panel stays findable by tools and assistive tech.
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.title = "需要你确认 / Confirm"
    panel.setAccessibilityTitle("需要你确认 / Confirm")
    panel.isFloatingPanel = true
    panel.becomesKeyOnlyIfNeeded = true
    panel.hidesOnDeactivate = false
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    panel.backgroundColor = .clear
    panel.isOpaque = false
    panel.hasShadow = true
    panel.isMovableByWindowBackground = true  // no title bar, so the card itself drags

    let card = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
    card.material = .hudWindow
    card.blendingMode = .behindWindow
    card.state = .active
    card.wantsLayer = true
    card.layer?.cornerRadius = 14
    card.layer?.masksToBounds = true
    panel.contentView = card

    // ---- header. The APP is the headline: the first thing a person needs is
    // "what is this about", and that is the app's own name at title size next to
    // its real icon — not our boilerplate. The second line answers "what kind of
    // question, from whom": the request type plus the agent and conversation
    // this project already identifies everywhere else.
    let iconView = NSImageView(frame: NSRect(x: 18, y: height - 62, width: 44, height: 44))
    iconView.image =
      NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == app })?.icon
      ?? NSImage(named: NSImage.applicationIconName)
    card.addSubview(iconView)
    let name = NSTextField(labelWithString: app)
    name.font = .boldSystemFont(ofSize: 17)
    name.lineBreakMode = .byTruncatingTail
    name.frame = NSRect(x: 74, y: height - 42, width: width - 92, height: 22)
    card.addSubview(name)
    var fromLine = kind.subtitle
    let who = identity.origin
    if !who.isEmpty { fromLine += " · 来自 \(who)" }
    let conv = identity.conversation
    if !conv.isEmpty { fromLine += " · \(conv)" }
    let sub = NSTextField(labelWithString: fromLine)
    sub.font = .systemFont(ofSize: 11)
    sub.textColor = .secondaryLabelColor
    sub.lineBreakMode = .byTruncatingTail
    sub.frame = NSRect(x: 74, y: height - 60, width: width - 92, height: 15)
    card.addSubview(sub)

    // ---- the one sentence that matters: the specific action being asked
    let body = NSTextField(wrappingLabelWithString: operation)
    body.font = .systemFont(ofSize: 13, weight: .medium)
    body.textColor = .labelColor
    body.frame = NSRect(x: 20, y: 80, width: width - 40, height: 36)
    card.addSubview(body)

    // ---- the live countdown: a number that visibly runs out, and a bar that
    // drains with it. The number is a plain label (so it reads as AXStaticText),
    // the bar is one linear animation for the whole duration.
    let deadline = Date().addingTimeInterval(seconds)
    let count = NSTextField(labelWithString: "\(Int(seconds))s 后自动拒绝")
    count.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
    count.textColor = .secondaryLabelColor
    count.alignment = .right
    count.frame = NSRect(x: width - 152, y: 56, width: 132, height: 15)
    card.addSubview(count)
    let track = CALayer()
    track.frame = CGRect(x: 20, y: 60, width: width - 180, height: 3)
    track.cornerRadius = 1.5
    track.backgroundColor = NSColor.separatorColor.cgColor
    card.layer?.addSublayer(track)
    let fill = CALayer()
    fill.frame = CGRect(x: 0, y: 0, width: track.bounds.width, height: 3)
    fill.cornerRadius = 1.5
    fill.anchorPoint = CGPoint(x: 0, y: 0.5)
    fill.position = CGPoint(x: 0, y: 1.5)
    fill.backgroundColor = NSColor.controlAccentColor.cgColor
    track.addSublayer(fill)
    let drain = CABasicAnimation(keyPath: "bounds.size.width")
    drain.fromValue = track.bounds.width
    drain.toValue = 0
    drain.duration = seconds
    drain.timingFunction = CAMediaTimingFunction(name: .linear)
    drain.isRemovedOnCompletion = false
    drain.fillMode = .forwards
    fill.add(drain, forKey: "drain")
    let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] t in
      let left = max(0, Int(deadline.timeIntervalSinceNow.rounded()))
      count.stringValue = "\(left)s 后自动拒绝"
      if left <= 10 {
        count.textColor = .systemRed
        fill.backgroundColor = NSColor.systemRed.cgColor
      }
      if left <= 0 { t.invalidate() }
      _ = self
    }
    timer.tolerance = 0.2
    // .common, so the countdown keeps running while the user is browsing the
    // status-bar menu (menu tracking parks the default run-loop mode).
    RunLoop.main.add(timer, forMode: .common)
    countdownTimer = timer

    // The kind's own buttons, right-aligned per platform convention, no
    // keyEquivalent on any of them. See the class comment: a default button is
    // exactly how a stray Return approves a deletion.
    var x: CGFloat = width - CGFloat(options.count) * 120 - 8
    for (i, (t, _)) in options.enumerated() {
      let b = FirstMouseButton(frame: NSRect(x: x, y: 12, width: 116, height: 30))
      b.title = t
      b.bezelStyle = .rounded
      b.keyEquivalent = ""  // explicit: nothing on this panel answers to a keystroke
      b.target = self
      b.tag = i
      b.action = #selector(buttonPressed(_:))
      card.addSubview(b)
      x += 120
    }
    // Top-right, under the menu bar: next to the status item, which is the
    // always-visible anchor pointing at this panel.
    if let screen = NSScreen.main {
      let f = screen.visibleFrame
      panel.setFrameTopLeftPoint(NSPoint(x: f.maxX - width - 16, y: f.maxY - 12))
    }
    panel.orderFrontRegardless()  // visible without activating this app
    self.panel = panel

    let work = DispatchWorkItem { [weak self] in self?.answer(.timeout) }
    timeoutWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
    statusBar.refreshTitle()  // the badge is the anchor; it has to change now
    shared.publish()  // …and so other agents' panels can point at it too
  }

  @objc private func buttonPressed(_ sender: NSButton) {
    let all = (pending?.kind ?? .destructive).options.map { $0.1 }
    answer(all[min(max(sender.tag, 0), all.count - 1)])
  }

  private func dismiss() {
    timeoutWork?.cancel()
    timeoutWork = nil
    countdownTimer?.invalidate()
    countdownTimer = nil
    panel?.orderOut(nil)
    panel = nil
    guard pending != nil else { return }
    pending = nil
    statusBar.refreshTitle()
    shared.publish()
  }
}

let confirmations = ConfirmationCenter()

// MARK: - per-app consent
//
// Installing this server must not mean consenting to agent control of every app
// on the machine. First touch of each app asks the person at the keyboard —
// reads included, because reading a mailbox is the harm, not the click.

/// The user's policy from <stateDir>/config.json:
///   { "app_consent": { "mode": "ask", "allow": ["com.apple.TextEdit", "Numbers"],
///                      "deny": ["Mail"] } }
/// mode: "ask" (default) | "off". Entries match an app's bundle id or localized
/// name, case-insensitively — the same vocabulary the textInput lists use.
/// Missing/unreadable/malformed => ask with empty lists, same fail-safe shape as
/// every other config read. Fresh each call so hand-edits work without restart.
///
/// SECURITY INVARIANT (inherited from configFileURL): no desktop_* command reads
/// or writes this file. The one writer besides the user's editor is
/// consentGrantForever below, and the only road there is a human's click on
/// 永久允许 (or the env-gated test seam, which no MCP call can set).
func configAppConsent() -> (mode: String, allow: [String], deny: [String]) {
  guard let data = try? Data(contentsOf: configFileURL()),
    let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
    let ac = root["app_consent"] as? [String: Any]
  else { return ("ask", [], []) }
  func list(_ key: String) -> [String] {
    ((ac[key] as? [Any]) ?? []).compactMap {
      ($0 as? String)?.trimmingCharacters(in: .whitespaces).lowercased()
    }.filter { !$0.isEmpty }
  }
  let mode = ((ac["mode"] as? String) ?? "ask").lowercased()
  return (mode == "off" ? "off" : "ask", list("allow"), list("deny"))
}

/// 永久允许: append this app to config.json's allow list, preserving every other
/// key in the file. Main thread (it is answered from main, and every other state
/// write happens there).
func consentGrantForever(bid: String, nm: String) {
  onMain {
    let url = configFileURL()
    var root =
      ((try? Data(contentsOf: url)).flatMap {
        (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any]
      }) ?? [:]
    var ac = (root["app_consent"] as? [String: Any]) ?? [:]
    var allow = ((ac["allow"] as? [Any]) ?? []).compactMap { $0 as? String }
    let entry = bid.isEmpty ? nm : bid
    if !entry.isEmpty, !allow.contains(where: { $0.lowercased() == entry.lowercased() }) {
      allow.append(entry)
    }
    ac["allow"] = allow
    root["app_consent"] = ac
    if let data = try? JSONSerialization.data(
      withJSONObject: root, options: [.prettyPrinted, .sortedKeys])
    {
      try? data.write(to: url)
    }
  }
}

/// The gate. Runs for EVERY command that resolves a target app — read included.
func guardAppConsent(_ pid: pid_t) throws {
  let policy = configAppConsent()
  if policy.mode == "off" { return }
  // A renderer child (WeChatAppEx and kin) has no app identity of its own. In
  // the user's head it IS the host app, so the question — and any standing
  // allow/deny — belongs to the host: asking again about a process name the user
  // has never heard of would be noise, and honouring a consent the host never
  // got would be a hole.
  var pid = pid
  if NSRunningApplication(processIdentifier: pid) == nil {
    for cand in governingPids(pid).dropFirst()
    where NSRunningApplication(processIdentifier: cand) != nil {
      pid = cand
      break
    }
    // All three linkages failing leaves the original pid, and the gate still
    // runs against it: asking the user about an unfamiliar process name is the
    // safe failure; waving it through would not be.
  }
  let app = NSRunningApplication(processIdentifier: pid)
  let bid = (app?.bundleIdentifier ?? "").lowercased()
  let nm = (app?.localizedName ?? "").lowercased()
  let matches = { (e: String) in !e.isEmpty && (e == bid || e == nm) }
  if policy.deny.contains(where: matches) {
    throw HelperError(
      "app_consent_deny_by_policy: the user has listed \"\(nm.isEmpty ? bid : nm)\" in "
        + "app_consent.deny in \(configFileURL().path), so this app is off limits to agents "
        + "— refused WITHOUT prompting anyone; not being nagged about it is the point of the "
        + "setting. Do not retry and do not reach the app another way. Only the user can "
        + "change the file; the agent cannot. Tell them what you wanted it for.")
  }
  if policy.allow.contains(where: matches) { return }
  let key = destructiveAppKey(pid)
  if shared.consentGranted(key) { return }
  let who = app?.localizedName ?? app?.bundleIdentifier ?? "pid \(pid)"
  switch confirmations.ask(
    app: who, operation: "想开始操作这个应用（包括读取内容）",
    label: "", kind: .consent)
  {
  case .once:
    return
  case .session:
    shared.grantConsent(key)
    return
  case .forever:
    consentGrantForever(bid: bid, nm: nm)
    shared.grantConsent(key)  // covers the moments before the config write lands
    return
  case .deny:
    throw HelperError(
      "app_consent_declined: a person answered 拒绝 to the agent working in \"\(who)\". "
        + "This was a HUMAN decision at the keyboard — not a policy and not a bug. Do NOT "
        + "retry, and do not reach the same app another way. Nothing was read or done. Tell "
        + "the user what you wanted the app for and wait; if THEY say go ahead, calling again "
        + "raises a fresh prompt for them. A permanent allow lives in app_consent.allow in "
        + "\(configFileURL().path), which only the user can edit.")
  case .timeout:
    throw HelperError(
      "app_consent_timeout: nobody answered whether the agent may work in \"\(who)\" "
        + "within \(CONFIRM_TIMEOUT_MS / 1000)s, so it was refused. This is a TIMEOUT, NOT a "
        + "refusal — the prompt never steals focus, so it is easy to miss when nobody is at "
        + "the machine. Nothing was read or done. Say what you need the app for and ask "
        + "whether to go ahead; a fresh call raises a fresh prompt.")
  }
}

/// The gate itself, hung on target resolution with every other boundary check.
///
/// Order matters: the takeover and custody checks run first, so an operation that
/// is going to be refused anyway never puts a question in front of the user.
func guardDestructiveConfirmed(pid: pid_t, element: AXUIElement?) throws {
  // allow 模式先判：按坐标点击的意图判定要走一遍应用的树（O(节点) 次 IPC），模式已经是
  // 「不问直接放行」时那趟白走。deny 与 ask 都要意图文案，照旧算意图。
  let mode = effectiveDestructiveMode()
  if mode == .allow { return }
  guard let intent = destructiveIntent(pid: pid, element: element) else { return }
  let app = NSRunningApplication(processIdentifier: pid)
  let who = app?.localizedName ?? app?.bundleIdentifier ?? "pid \(pid)"
  switch mode {
  case .allow:
    return
  case .deny:
    throw HelperError(
      "destructive_deny_by_policy: destructive operations are set to \"deny\" for this "
        + "conversation or this machine, so \(intent.op) in \"\(who)\" was refused WITHOUT "
        + "showing anything — not being interrupted is the whole point of that setting. Do "
        + "not retry and do not look for another route to the same effect. Only the USER can "
        + "change it: the 「危险操作」 item for this conversation in the menu bar panel, or "
        + "\"destructive\":{\"mode\":\"ask\"} in \(configFileURL().path). The agent cannot "
        + "edit either. Tell them what you were trying to do and let them decide.")
  case .ask:
    break
  }
  let key = destructiveAppKey(pid)
  if shared.destructiveGranted(key) { return }  // 本会话允许, already given for this app
  switch confirmations.ask(app: who, operation: intent.op, label: intent.label) {
  case .once:
    return
  case .session, .forever:
    // .forever is unreachable from a destructive prompt (its buttons stop at
    // 本会话允许 by design — see ConfirmKind), but a seam or a stray inbox answer
    // could still say it; treat it as the strongest thing this gate offers.
    shared.grantDestructive(key)
    return
  case .deny:
    throw HelperError(
      "destructive_declined: a person answered 拒绝 to \(intent.op) in \"\(who)\". This was a "
        + "HUMAN decision made at the keyboard — not a policy, not a bug, and not something to "
        + "work around. Do NOT retry it, and do not reach the same effect another way (a "
        + "different button, a menu item, a keyboard shortcut). Nothing was done. Tell the user "
        + "plainly what you were about to do and why, then wait. If THEY ask you to go ahead, "
        + "calling again raises a fresh prompt for them to answer.")
  case .timeout:
    throw HelperError(
      "destructive_timeout: nobody answered the confirmation for \(intent.op) in \"\(who)\" "
        + "within \(CONFIRM_TIMEOUT_MS / 1000)s, so it was refused. This is a TIMEOUT, NOT a "
        + "refusal — the prompt never steals focus (by design, so it cannot capture a keystroke "
        + "and approve itself), which also means it is easy to miss when nobody is at the "
        + "machine. Nothing was done. Say what you were about to do and ask whether to go "
        + "ahead; if they say yes, calling again raises a fresh prompt they can answer.")
  }
}

/// The single funnel every command's target passes through.
///
/// The guards used to hang off each command function, one call at a time. That
/// works exactly until someone adds a command and forgets — and the thing they
/// forget is a promise made to the person at the keyboard. The sibling project
/// learned this one the hard way and wrote the rule down: hang the gate on target
/// RESOLUTION, not on tool names, so nothing can reach a target without passing
/// it. Here every command resolves its target through `resolveApp` or
/// `refs.lookup`, so both call this and there is no third road.
/// `element` is supplied only by the ref-addressed half (RefRegistry.lookup) and
/// only matters to the destructive gate, which decides from a control's LABEL.
func enforceBoundaries(pid: pid_t, element: AXUIElement? = nil) throws {
  try guardTextInputAllowed(pid)  // text-input tier: type/key/set_value/type_shell
  // Consent runs for EVERYTHING, reads included — but after the text-input tier,
  // so typing into a refused terminal never wastes a human's answer on a command
  // that was going to be refused anyway. It can block the stdin thread for up to
  // a minute while a person answers, exactly like the destructive gate below.
  try guardAppConsent(pid)
  guard MUTATING_COMMANDS.contains(currentCommand) else { return }
  try guardNotUserControlled(pid)
  try guardNotOtherAgentsApp(pid)
  // Last, so an operation already destined to be refused never asks the user a
  // question about it. This one can BLOCK the stdin thread for up to a minute
  // while a person answers — see ConfirmationCenter.ask.
  try guardDestructiveConfirmed(pid: pid, element: element)
}

/// Hide a locked app's overlay across an agent HID op so the click does not land
/// on the scrim. No-op for unlocked apps.
func withOverlaySuppressed<T>(_ pid: pid_t, _ body: () throws -> T) rethrows -> T {
  let isLocked = onMain { overlays.locks[pid] != nil }
  guard isLocked else { return try body() }
  onMain { overlays.setSuppressed(pid, true) }
  defer { onMain { overlays.setSuppressed(pid, false) } }
  return try body()
}

// MARK: - identity and cross-agent shared state
//
// Every agent client runs its own MCP server, and every server spawns its own
// helper — so "what is happening on this machine" is spread across N processes
// that cannot see each other. Left alone that means N menu bar icons, each able
// to answer only for itself, which is precisely the problem the panel exists to
// solve. So the helpers share a directory:
//
//   ~/.agent-on-mac/agents/<session>.json   what this helper manages, rewritten on change
//   ~/.agent-on-mac/agents/<session>.cmd    commands addressed to it (take over, …)
//   ~/.agent-on-mac/agents/panel.owner      who is currently drawing the panel
//
// One helper wins the owner lock and draws a panel covering everyone; the others
// stay silent. Acting on another agent's window means dropping a line in its
// inbox — it is already polling a timer, so this costs nothing.

struct AgentIdentity {
  var agent = "unknown agent"     // brand: Claude Code, Claude Desktop, Codex …
  var agentVersion = ""
  var surface = ""                // "cli" or "app" — same brand, different entry point
  var workspace = ""              // the repo/folder this conversation is about
  var conversationTitle = ""      // the conversation's own name, read from the client
  var session = ""                // one MCP server process == one conversation
  var helperPid = 0               // which helper published this — the panel owner is derived from it
  var label = ""                  // what the agent says it is working on right now
  var startedAt = Date()
  /// The per-conversation destructive-operation mode the USER picked in the menu
  /// bar panel: "" (follow the global config), "ask", "allow" or "deny". Policy
  /// rather than identity, but it travels with the conversation and the panel
  /// reads it per conversation group — including other helpers', which arrive
  /// through the same published file. Kept here so there is one shape to parse.
  var destructiveMode = ""
  /// A one-line summary of a confirmation this conversation is waiting on. Read
  /// from other helpers' published files so the single panel can surface theirs;
  /// our own comes straight from `confirmations.pending`, which is not a timer
  /// tick behind.
  var pendingConfirm = ""
  /// destructive | consent — decides which answer buttons the panel offers.
  var pendingKind = ""

  /// How the conversation is named in the panel. The agent's own task label wins
  /// (it is the most specific), then the conversation's real title; the raw
  /// session id is the last resort — true, and useless to a person deciding what
  /// to stop.
  var conversation: String {
    if !label.isEmpty { return label }
    if !conversationTitle.isEmpty { return conversationTitle }
    let short = session.suffix(5)
    return short.isEmpty ? "会话" : "会话 …\(short)"
  }

  /// "Claude Code · agent-on-mac" — brand plus where the work is. With four
  /// sessions of the same client open, the brand alone identifies nothing.
  var origin: String {
    var s = agent
    if !surface.isEmpty && surface != "app" { s += "（\(surface)）" }
    if !workspace.isEmpty { s += " · \(workspace)" }
    return s
  }
}

var identity = AgentIdentity()

/// Resolved and permission-checked ONCE. This is on the hot path — the state
/// files, the claims, the inbox and the owner file all derive their paths from
/// it, several times a tick — so doing filesystem work here charges every one of
/// those. Making it per-call cost the panel its election and the overlays their
/// windows: main was busy enough with mkdir/chmod syscalls that four helpers each
/// decided they were the panel owner. Compute the path, secure it once, remember.
let agentsDirURL: URL = {
  let base = ProcessInfo.processInfo.environment["AGENT_ON_MAC_STATE_DIR"].map {
    URL(fileURLWithPath: $0)
  } ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".agent-on-mac")
  let dir = base.appendingPathComponent("agents")
  // Owner-only, explicitly. What lives here is a running account of which apps
  // agents are driving, in which conversation, and titled with what the user is
  // working on — plus a command inbox that can drop a lock or flip a takeover.
  // Under the default home it happens to be shielded by the parent's 0700, but
  // AGENT_ON_MAC_STATE_DIR can point anywhere, and inheriting whatever a shared
  // parent allows is not a permission model. (The sibling project sets 0700/0600
  // for the same reason.)
  try? FileManager.default.createDirectory(
    at: dir, withIntermediateDirectories: true,
    attributes: [.posixPermissions: 0o700])
  try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
  return dir
}()

func agentsDir() -> URL { agentsDirURL }

/// The state-dir ROOT — one level ABOVE agents/. `agentsDirURL` already resolved
/// AGENT_ON_MAC_STATE_DIR vs ~/.agent-on-mac and secured the tree, so derive from
/// it rather than re-resolving and risking drift.
let stateDirURL: URL = agentsDirURL.deletingLastPathComponent()

/// The user's hand-edited text-input policy lives directly in the state dir.
///
/// SECURITY INVARIANT: this file is never exposed, read, or written by ANY
/// desktop_* command — a gate the agent can edit through its own tool surface is
/// not a gate. Its readers are the three gates themselves (textInputRefused,
/// configDestructiveMode, configAppConsent) and the overview's consent lookup; its
/// one writer besides the user's editor is consentGrantForever, reached only by a
/// human's click on 永久允许. Do not add a tool that touches it.
func configFileURL() -> URL { stateDirURL.appendingPathComponent("config.json") }

/// Write owner-only. `Data.write(to:)` obeys the umask (0644 on a default macOS
/// account), so the mode has to be set rather than assumed.
func writePrivate(_ data: Data, to url: URL) {
  try? data.write(to: url)
  try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
}

/// A managed window as seen from outside this process.
struct SharedEntry {
  var pid: pid_t
  var name: String
  var state: String  // "agent" | "user" | "opened"
  var doing: String
  var secondsAgo: Int
  var agent: String
  var origin: String
  var conversation: String
  var session: String
  var keyboard: Bool
}

final class SharedState {
  private var lastPayload = ""
  /// The file we last wrote. The name is derived from the session id, which
  /// arrives LATE — `identify` lands after the helper has already been publishing
  /// under a pid-based fallback name. Without remembering the old name, that first
  /// file is orphaned: it is still owned by a live process, so the staleness sweep
  /// keeps it, and the helper appears TWICE in the panel with its windows counted
  /// twice. (Measured with six helpers: every identified one produced a duplicate.)
  private var lastFile: URL?

  private var selfFile: URL {
    agentsDir().appendingPathComponent("\(safeSession).json")
  }

  /// 面板读空时的取证行（见 menuNeedsUpdate）：自己的注册文件在不在、里面几条、
  /// 本进程是不是面板宿主、目录里一共几个 json。
  func forensics() -> String {
    let fm = FileManager.default
    let mine = selfFile
    var entries = "absent"
    if let data = try? Data(contentsOf: mine),
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    {
      entries = "\(((obj["entries"] as? [[String: Any]]) ?? []).count) entries"
    }
    let files = ((try? fm.contentsOfDirectory(atPath: agentsDir().path)) ?? []).filter { $0.hasSuffix(".json") }
    return "self=\(mine.lastPathComponent):\(entries) isOwner=\(isOwner) jsonFiles=\(files.count) lastPayloadBytes=\(lastPayload.utf8.count)"
  }
  private var inboxFile: URL {
    agentsDir().appendingPathComponent("\(safeSession).cmd")
  }
  private var ownerFile: URL { agentsDir().appendingPathComponent("panel.owner") }
  private var safeSession: String {
    let s = identity.session.isEmpty ? "pid\(ProcessInfo.processInfo.processIdentifier)" : identity.session
    return s.replacingOccurrences(of: "/", with: "_")
  }

  // ---- publishing what this helper manages ----

  func publish() {
    var rows: [[String: Any]] = []
    for (_, l) in overlays.locks {
      // the REAL state, not the requested one: a tap the system disabled blocks
      // nothing, and a panel claiming otherwise is the exact false reassurance
      // this feature must never give
      let reallyBlocking = l.blockKeyboard && overlays.keyboardBlockActive
      rows.append(
        entryDict(pid: l.pid, name: l.name, state: l.mode.rawValue, keyboard: reallyBlocking))
    }
    let lockedPids = Set(overlays.locks.keys)
    for pid in agentOpenedPids where !lockedPids.contains(pid) {
      guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { continue }
      rows.append(
        entryDict(pid: pid, name: app.localizedName ?? "?", state: "opened", keyboard: false))
    }
    let payload: [String: Any] = [
      "pid": ProcessInfo.processInfo.processIdentifier,
      "agent": identity.agent,
      "agentVersion": identity.agentVersion,
      "surface": identity.surface,
      "workspace": identity.workspace,
      "conversationTitle": identity.conversationTitle,
      "session": identity.session,
      "label": identity.label,
      "conversation": identity.conversation,
      "origin": identity.origin,
      "destructiveMode": identity.destructiveMode,
      // So whichever helper draws the panel can point at a confirmation waiting in
      // ANY conversation, not just its own. The panel deliberately never takes
      // focus, so the fixed anchor is how it gets found.
      "pendingConfirm": confirmations.pending.map { "\($0.app)：\($0.operation)" } ?? "",
      "pendingKind": confirmations.pending.map { $0.kind.rawValue } ?? "",
      "startedAt": ISO8601DateFormatter().string(from: identity.startedAt),
      "entries": rows,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
      let text = String(data: data, encoding: .utf8)
    else { return }
    let target = selfFile
    if let old = lastFile, old != target {
      try? FileManager.default.removeItem(at: old)  // renamed by identify — see lastFile
      lastPayload = ""
    }
    if text == lastPayload { return }  // only touch the disk when something changed
    lastPayload = text
    lastFile = target
    let tmp = target.appendingPathExtension("tmp")
    writePrivate(data, to: tmp)
    _ = try? FileManager.default.replaceItemAt(target, withItemAt: tmp)  // atomic
    try? FileManager.default.setAttributes(
      [.posixPermissions: 0o600], ofItemAtPath: target.path)
  }

  private func entryDict(pid: pid_t, name: String, state: String, keyboard: Bool) -> [String: Any] {
    var d: [String: Any] = [
      "pid": pid, "name": name, "state": state, "keyboard": keyboard,
    ]
    if let a = lastActionByPid[pid] {
      d["doing"] = a.verb
      d["secondsAgo"] = Int(Date().timeIntervalSince(a.at))
    }
    return d
  }

  func retire() {
    releaseAllClaims()
    if let old = lastFile { try? FileManager.default.removeItem(at: old) }
    try? FileManager.default.removeItem(at: selfFile)
    try? FileManager.default.removeItem(at: inboxFile)
    if isOwner { try? FileManager.default.removeItem(at: ownerFile) }
  }

  // ---- reading everyone ----

  private var cache: [(identity: AgentIdentity, entries: [SharedEntry])] = []
  private var cachedAt = Date.distantPast

  /// Who — if anyone else — has custody of this app right now. Two agents driving
  /// one window is not a rare edge: the user has several conversations open and
  /// nothing stops two of them picking the same app. Measured before this existed:
  /// both locks succeeded, FOUR overlays stacked on one window, and pressing
  /// 接管 paused only whichever agent owned the top chip while the other kept
  /// typing — the user believing they had taken control is the worst outcome here.
  // ---- atomic custody claims ----
  //
  // The state files are eventually consistent (published on a timer), so a check
  // against them cannot decide custody: measured, two helpers locking the same app
  // at the same moment BOTH succeeded and stacked four overlays on one window.
  // Custody needs a primitive that cannot be raced, so it is an exclusive file
  // create — the filesystem arbitrates, not our polling.
  private var claimed: Set<pid_t> = []

  private func claimFile(_ pid: pid_t) -> URL {
    agentsDir().appendingPathComponent("app-\(pid).claim")
  }

  /// Take custody of an app. Returns nil on success, or the session id that got
  /// there first. Idempotent for an app we already hold.
  func claimApp(_ pid: pid_t) -> String? {
    if claimed.contains(pid) { return nil }
    let path = claimFile(pid).path
    for _ in 0..<2 {
      let fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0o600)
      if fd >= 0 {
        let line =
          "\(identity.session.isEmpty ? "?" : identity.session)\n"
          + "\(ProcessInfo.processInfo.processIdentifier)\n"
          + "\(Int(Date().timeIntervalSince1970))\n"
        _ = line.withCString { write(fd, $0, strlen($0)) }
        close(fd)
        claimed.insert(pid)
        return nil
      }
      // Someone holds it — unless they are gone, in which case take it over. A
      // crashed agent must not lock an app out of reach forever.
      guard let text = try? String(contentsOf: claimFile(pid), encoding: .utf8) else {
        try? FileManager.default.removeItem(at: claimFile(pid))
        continue
      }
      let parts = text.split(separator: "\n")
      let ownerSession = parts.first.map(String.init) ?? "?"
      let ownerPid = parts.count > 1 ? pid_t(parts[1]) ?? -1 : -1
      let writtenAt = parts.count > 2 ? Double(parts[2]) ?? 0 : 0
      // Liveness alone is not enough to keep a claim standing. A helper killed
      // outright leaves its file behind, and pids get reused — if the number is
      // handed to another *application*, the check below says "still alive" and
      // the app becomes permanently unlockable with nothing the user can press to
      // fix it. An age cap turns that from a wedge into a delay. (Reuse by a
      // non-application already self-heals: NSRunningApplication does not know
      // those pids, so the claim reads as stale.)
      let tooOld = writtenAt > 0 && Date().timeIntervalSince1970 - writtenAt > 12 * 3600
      if ownerPid > 0, !tooOld,
        !(NSRunningApplication(processIdentifier: ownerPid)?.isTerminated ?? true)
      {
        return ownerSession
      }
      try? FileManager.default.removeItem(at: claimFile(pid))  // stale, retry
    }
    return nil
  }

  // ---- custody that outlives this process ----
  //
  // The helper dies with the MCP server, and clients reap idle servers routinely —
  // the sibling project measured a session id changing three times inside ONE
  // multi-step task. Everything above lives in memory, so without this the user's
  // 接管 evaporates on the next reap: the overlay and the button vanish, the guard
  // stops refusing, and the agent resumes driving an app the user was told was
  // paused. Measured before this existed: the agent typed into that very app.
  //
  // A pause the user cannot see and did not revoke must not lapse because of an
  // implementation detail they never agreed to.
  private var locksFile: URL {
    agentsDir().appendingPathComponent("\(safeSession).locks.json")
  }

  /// Set once the restore has been attempted. Until then persisting is forbidden:
  /// the helper starts with zero locks, so ANY write before the reclaim would
  /// record "holding nothing" over the very file that says what we were holding.
  /// That is how the first version of this lost the state it existed to keep —
  /// the file was deleted moments before the restore went looking for it.
  /// Read before you write; the ordering must be an invariant, not a hope.
  private var restoreAttempted = false

  func persistLocks() {
    guard !identity.session.isEmpty, restoreAttempted else { return }
    let rows = overlays.locks.values.map { l -> [String: Any] in
      var d: [String: Any] = [
        "pid": l.pid, "name": l.name, "mode": l.mode.rawValue, "keyboard": l.blockKeyboard,
      ]
      if let b = NSRunningApplication(processIdentifier: l.pid)?.bundleIdentifier {
        d["bundleId"] = b
      }
      return d
    }
    if rows.isEmpty {
      try? FileManager.default.removeItem(at: locksFile)
      return
    }
    let payload: [String: Any] = [
      "at": ISO8601DateFormatter().string(from: Date()), "locks": rows,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    writePrivate(data, to: locksFile)
  }

  /// Put back what this session was holding before it was restarted. Three things
  /// have to be true for an entry to come back, and each rules out a way this
  /// could go wrong:
  ///   - the file is recent — yesterday's locks must not re-cover today's windows
  ///   - the pid still belongs to the SAME app (pids get reused; re-locking a
  ///     stranger's window because it inherited a number would be indefensible)
  ///   - custody is still available — if another agent took the app while we were
  ///     gone, it is theirs now, and we do not take it back behind their back
  /// Why the last restore did what it did. Silent skips here are indistinguishable
  /// from "nothing to restore", and the difference is the whole feature.
  private(set) var restoreReport: [String] = []

  func restoreLocks() {
    restoreReport = []
    guard !identity.session.isEmpty else {
      restoreReport.append("no session id yet")
      return
    }
    defer { restoreAttempted = true }  // unblocks persisting; see restoreAttempted
    guard let data = try? Data(contentsOf: locksFile) else {
      restoreReport.append("no locks file at \(locksFile.lastPathComponent)")
      return
    }
    guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      restoreReport.append("locks file unreadable")
      return
    }
    if let at = (obj["at"] as? String).flatMap({ ISO8601DateFormatter().date(from: $0) }),
      Date().timeIntervalSince(at) > 1800
    {
      try? FileManager.default.removeItem(at: locksFile)
      return
    }
    for row in (obj["locks"] as? [[String: Any]]) ?? [] {
      guard let pidNum = row["pid"] as? Int, let name = row["name"] as? String else { continue }
      let pid = pid_t(pidNum)
      // identify 会来好几次（server 为拿对话标题重发）。已经持有的锁不再走一遍 lock()：
      // 那条路会把 mode 先重置成 agent 再改回 user，中间那一瞬快照写成「挡键盘」。
      if overlays.locks[pid] != nil {
        restoreReport.append("\(name): already held")
        continue
      }
      guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
        restoreReport.append("\(name): process \(pidNum) is gone")
        continue
      }
      let sameApp =
        (row["bundleId"] as? String).map { $0 == app.bundleIdentifier } ?? (app.localizedName == name)
      guard sameApp else {
        restoreReport.append(
          "\(name): pid \(pidNum) is now \(app.localizedName ?? "?") — reused, not ours")
        continue
      }
      if let holder = claimApp(pid) {
        restoreReport.append("\(name): another agent took custody (\(holder))")
        continue
      }
      restoreReport.append("\(name): restored as \(row["mode"] as? String ?? "agent")")
      _ = overlays.lock(
        pid: pid, name: name, blockKeyboard: (row["keyboard"] as? Bool) ?? true)
      // The takeover is the whole reason this exists: restoring the lock but not
      // the pause would hand control straight back to the agent.
      if (row["mode"] as? String) == "user", let l = overlays.locks[pid] {
        l.mode = .user
        overlays.applyVisibility(l)
      }
    }
    overlays.updateTap()
  }

  // ---- destructive policy that outlives this process ----
  //
  // Same problem as the locks above, and it bites harder: clients reap idle MCP
  // servers constantly and the helper dies with them, so a 本会话允许 held only in
  // memory would evaporate within minutes and the user would be asked again about
  // the very app they just approved — which is exactly the "the dialog fires
  // constantly" failure that gets features like this switched off for good.
  //
  // Two things persist per session: the grants 本会话允许 handed out (keyed by
  // app), and the per-conversation mode the user picked in the menu bar panel.
  private let policyLock = NSLock()  // read on the stdin thread, written on main
  private var destructiveGrants: [String: Date] = [:]

  private var destructiveFile: URL {
    agentsDir().appendingPathComponent("\(safeSession).destructive.json")
  }

  /// The same read-before-write invariant as persistLocks, for the same reason: a
  /// fresh helper starts with no grants and no mode, so ANY write before the
  /// restore would erase the file that records them — deleting the state moments
  /// before the restore goes looking for it. That is how the first version of
  /// persistLocks lost what it existed to keep; it is an invariant here, not a hope.
  private var destructiveRestoreAttempted = false

  func destructiveGranted(_ key: String) -> Bool {
    policyLock.lock()
    defer { policyLock.unlock() }
    // 本会话允许 = for the session's lifetime. The helper holding the grant in
    // memory IS the session being alive; no wall-clock check belongs here. The
    // staleness bound applies only when restoring a file after a restart.
    return destructiveGrants[key] != nil
  }

  /// Consent grants ride the same store, TTL, persistence and restore as the
  /// destructive grants — same session, same lifetime promise, same file — under
  /// a prefix so the two vocabularies can never collide. One store, because two
  /// copies of the read-before-write invariant is one copy waiting to be wrong.
  func consentGranted(_ key: String) -> Bool { destructiveGranted("consent:" + key) }
  func grantConsent(_ key: String) { grantDestructive("consent:" + key) }

  func grantDestructive(_ key: String) {
    policyLock.lock()
    destructiveGrants[key] = Date()
    policyLock.unlock()
    // Called from the stdin thread; persisting reads `identity` and writes a file,
    // both of which every other caller does from main. Keep it single-threaded.
    onMain {
      self.noteIfUnpersistable(key)
      self.persistDestructive()
    }
  }

  // ---- why the same question keeps coming back ----
  //
  // Grants are keyed by session, so a client that never sent `identify` has an
  // empty session and nothing can be written down. That is the correct rule —
  // an unidentified caller must not inherit anyone's consent — but it used to be
  // SILENT, and silence here is indistinguishable from a bug: the person clicks
  // 本会话允许, the click works, the next call asks again. With one-shot
  // invocations (`printf … | axd`) every call is a fresh process with a fresh
  // empty session, so it asks *every single time*. That cost hours to diagnose
  // once already. The rule stays; the silence does not.
  private(set) var unpersistableGrants = 0
  private(set) var unpersistableGrantKey = ""
  private var unpersistableWarned = false

  var unpersistableGrantNote: String? {
    guard unpersistableGrants > 0 else { return nil }
    return
      "\(unpersistableGrants) grant(s) — most recently \(unpersistableGrantKey) — "
      + "could not be saved because this client never sent `identify`, so its "
      + "session id is empty. They hold for THIS helper process only; a new "
      + "process asks again. Send `identify` with a stable session id before "
      + "asking for anything that prompts (and keep one long-lived axd process "
      + "rather than piping a command per call)."
  }

  /// Detecting this in persistDestructive would miss it entirely: that function
  /// also requires `destructiveRestoreAttempted`, which only `restoreDestructive`
  /// sets — and that one bails on an empty session too. So the check lives here,
  /// where the human's answer actually lands.
  func noteIfUnpersistable(_ key: String) {
    guard identity.session.isEmpty else { return }
    unpersistableGrants += 1
    unpersistableGrantKey = key
    guard !unpersistableWarned else { return }  // once per process, not per grant
    unpersistableWarned = true
    FileHandle.standardError.write(
      Data(("[consent] " + (unpersistableGrantNote ?? "") + "\n").utf8))
  }

  func persistDestructive() {
    guard !identity.session.isEmpty, destructiveRestoreAttempted else { return }
    policyLock.lock()
    let grants = destructiveGrants
    policyLock.unlock()
    let mode = identity.destructiveMode
    if grants.isEmpty && mode.isEmpty {
      try? FileManager.default.removeItem(at: destructiveFile)
      return
    }
    let iso = ISO8601DateFormatter()
    var rows: [String: String] = [:]
    for (k, v) in grants { rows[k] = iso.string(from: v) }
    let payload: [String: Any] = ["at": iso.string(from: Date()), "mode": mode, "grants": rows]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    writePrivate(data, to: destructiveFile)
  }

  func restoreDestructive() {
    guard !identity.session.isEmpty, !destructiveRestoreAttempted else { return }
    defer { destructiveRestoreAttempted = true }  // unblocks persisting — read first
    guard let data = try? Data(contentsOf: destructiveFile),
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { return }
    let iso = ISO8601DateFormatter()
    // A "deny" mode is restored unconditionally; everything permissive expires.
    // Loosening on a timer would be the one direction of drift that cannot be
    // defended — a user who told this conversation to refuse must not find it
    // asking again (or worse, allowing) because four hours went by.
    let mode = (obj["mode"] as? String) ?? ""
    let stale = (obj["at"] as? String).flatMap { iso.date(from: $0) }
      .map { Date().timeIntervalSince($0) > DESTRUCTIVE_GRANT_TTL } ?? true
    if mode == "deny" || !stale { identity.destructiveMode = mode }
    guard !stale else { return }
    policyLock.lock()
    for (k, v) in (obj["grants"] as? [String: String]) ?? [:] {
      guard let at = iso.date(from: v),
        Date().timeIntervalSince(at) <= DESTRUCTIVE_GRANT_TTL
      else { continue }
      destructiveGrants[k] = at
    }
    policyLock.unlock()
  }

  func releaseApp(_ pid: pid_t) {
    guard claimed.contains(pid) else { return }
    try? FileManager.default.removeItem(at: claimFile(pid))
    claimed.remove(pid)
  }

  private func releaseAllClaims() {
    for pid in claimed { try? FileManager.default.removeItem(at: claimFile(pid)) }
    claimed.removeAll()
  }

  func custodian(of pid: pid_t) -> SharedEntry? {
    for (id, entries) in cachedEverything() where id.session != identity.session {
      if let hit = entries.first(where: { $0.pid == pid && $0.state != "opened" }) {
        return hit
      }
    }
    return nil
  }

  /// For the badge, which is refreshed on a timer. Re-scanning the directory at
  /// that rate would put disk I/O on the run loop the keyboard tap lives on —
  /// see the note in tick(). The menu itself always reads fresh.
  func cachedEverything() -> [(identity: AgentIdentity, entries: [SharedEntry])] {
    if Date().timeIntervalSince(cachedAt) > 1.5 {
      cache = everything()
      cachedAt = Date()
    }
    return cache
  }

  /// Every agent's entries, newest conversation last. Files whose helper process
  /// is gone are deleted on sight: a crashed agent must not haunt the panel.
  func everything() -> [(identity: AgentIdentity, entries: [SharedEntry])] {
    let fm = FileManager.default
    let files = (try? fm.contentsOfDirectory(at: agentsDir(), includingPropertiesForKeys: nil)) ?? []
    var out: [(AgentIdentity, [SharedEntry])] = []
    for f in files where f.pathExtension == "json" {
      guard let data = try? Data(contentsOf: f),
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let ownerPid = obj["pid"] as? Int
      else { continue }
      // 判据是内核，不是进程表那一刻查不查得到。进程表对活着的进程返回 nil 是实测
      // 过的（见 processIsGone），而这里把 nil 读成"这个 agent 没了"要付两份账，都
      // 量到过：另一个 agent 的注册文件**被删掉**，于是 custodian(of:) 返回 nil、
      // guardNotOtherAgentsApp 放行 —— 别的 agent 就往人家托管着的窗口里打字了；
      // 同时 refreshOwnership() 少数一个 live pid，两个 helper 各自算出自己是面板
      // 宿主，一个窗口上叠出两套遮罩。
      let owner = pid_t(ownerPid)
      if processIsGone(owner) || (workspaceApp(owner)?.isTerminated ?? false) {
        try? fm.removeItem(at: f)
        continue
      }
      var id = AgentIdentity()
      id.agent = obj["agent"] as? String ?? "unknown agent"
      id.agentVersion = obj["agentVersion"] as? String ?? ""
      id.surface = obj["surface"] as? String ?? ""
      id.workspace = obj["workspace"] as? String ?? ""
      id.conversationTitle = obj["conversationTitle"] as? String ?? ""
      id.session = obj["session"] as? String ?? ""
      id.helperPid = obj["pid"] as? Int ?? 0
      id.label = obj["label"] as? String ?? ""
      id.destructiveMode = obj["destructiveMode"] as? String ?? ""
      id.pendingConfirm = obj["pendingConfirm"] as? String ?? ""
      id.pendingKind = obj["pendingKind"] as? String ?? ""
      if let s = obj["startedAt"] as? String,
        let d = ISO8601DateFormatter().date(from: s)
      { id.startedAt = d }
      var entries: [SharedEntry] = []
      for e in (obj["entries"] as? [[String: Any]]) ?? [] {
        guard let pid = e["pid"] as? Int, let name = e["name"] as? String else { continue }
        entries.append(
          SharedEntry(
            pid: pid_t(pid), name: name, state: e["state"] as? String ?? "agent",
            doing: e["doing"] as? String ?? "", secondsAgo: e["secondsAgo"] as? Int ?? -1,
            agent: id.agent, origin: id.origin, conversation: id.conversation,
            session: id.session,
            keyboard: e["keyboard"] as? Bool ?? false))
      }
      out.append((id, entries))
    }
    return out.sorted { $0.0.startedAt < $1.0.startedAt }
  }

  // ---- owner election: exactly one panel, whoever got there first ----

  private(set) var isOwner = false

  /// Who draws the panel. DERIVED, not raced for.
  ///
  /// This used to be a claim on a shared file, and it produced two menu bar panels
  /// intermittently — first on simultaneous startup (fixed with an exclusive
  /// create), then again on FAILOVER, which the exclusive create does not help
  /// with: when the owner dies, every survivor reads the same stale file at about
  /// the same tick, and each one deletes it and claims — including deleting the
  /// file a peer has just legitimately created. Racing to remove-then-create can
  /// always be lost that way; adding another lock only moves the race.
  ///
  /// So there is no election. Ownership is a pure function of state everyone can
  /// already see: the live helper with the lowest pid owns the panel. Every helper
  /// computes the same answer from the same directory, so they agree without
  /// coordinating, and when the owner dies its state file is reaped and everyone
  /// independently arrives at the same successor on the next tick. Disagreement is
  /// possible only while a file is mid-write, and it corrects itself.
  func refreshOwnership() {
    let me = Int(ProcessInfo.processInfo.processIdentifier)
    // `everything()` already reaps files whose owner process is gone, so this is
    // the live set. We publish before this runs, so we are in it.
    // 这一趟扫出来的结果顺手喂给徽章的缓存：同一个慢拍里 refreshTitle 紧跟着要读一次，
    // 缓存到期就再扫一遍目录——一拍两次扫盘没有理由。
    let all = everything()
    cache = all
    cachedAt = Date()
    let livePids = all.compactMap { $0.identity.helperPid }.filter { $0 > 0 }
    guard let lowest = livePids.min() else {
      // Nobody is published yet (our own first tick). Draw, rather than leaving the
      // machine with no panel at all; the next tick settles it.
      isOwner = true
      return
    }
    isOwner = (me == lowest)
  }
  private func writeOwner() {
    let payload: [String: Any] = [
      "pid": ProcessInfo.processInfo.processIdentifier,
      "beat": Date().timeIntervalSince1970,
      "agent": identity.agent,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    writePrivate(data, to: ownerFile)
  }

  // ---- inbox: acting on a window another helper owns ----

  func send(_ command: String, session: String, pid: pid_t, extra: [String: Any] = [:]) {
    let file = agentsDir().appendingPathComponent(
      "\(session.replacingOccurrences(of: "/", with: "_")).cmd")
    var line = ["cmd": command, "pid": Int(pid)] as [String: Any]
    for (k, v) in extra { line[k] = v }
    guard let data = try? JSONSerialization.data(withJSONObject: line),
      var text = String(data: data, encoding: .utf8)
    else { return }
    text += "\n"
    if let fh = try? FileHandle(forWritingTo: file) {
      fh.seekToEndOfFile()
      fh.write(text.data(using: .utf8)!)
      try? fh.close()
    } else {
      writePrivate(text.data(using: .utf8)!, to: file)
    }
  }

  func drainInbox() {
    let fm = FileManager.default
    guard fm.fileExists(atPath: inboxFile.path),
      let text = try? String(contentsOf: inboxFile, encoding: .utf8)
    else { return }
    try? fm.removeItem(at: inboxFile)
    // A few short commands is all this ever legitimately carries; read no more
    // than that so a runaway or malformed writer cannot pull an arbitrary amount
    // of data onto the run loop the overlays share.
    guard text.utf8.count <= 64 * 1024 else { return }
    for line in text.split(separator: "\n") {
      guard let data = line.data(using: .utf8),
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let cmd = obj["cmd"] as? String, let pidNum = obj["pid"] as? Int
      else { continue }
      let pid = pid_t(pidNum)
      switch cmd {
      case "take_over", "give_back":
        guard let l = overlays.locks[pid] else { continue }
        l.mode = (cmd == "take_over") ? .user : .agent
        overlays.applyVisibility(l)
        overlays.updateTap()
      case "release":
        overlays.unlock(pid)
      case "forget":
        agentOpenedPids.remove(pid)
      // The panel is drawn by ONE helper for the whole machine, so setting another
      // conversation's destructive mode — or answering its confirmation — is a
      // line in its inbox; the state and the panel both belong to that process.
      case "destructive_mode":
        identity.destructiveMode = (obj["mode"] as? String) ?? ""
        persistDestructive()
        publish()
      case "confirm_answer":
        guard let a = (obj["answer"] as? String).flatMap(ConfirmOutcome.init(rawValue:))
        else { continue }
        confirmations.answer(a)
      default: continue
      }
    }
  }
}

let shared = SharedState()

func cmdIdentify(_ params: [String: Any]) -> [String: Any] {
  // identity 由主线程读（publish、面板、确认面板的来源行）——写也在主线程上做，不在 stdin
  // 线程上改一个主线程正在读的结构体。
  let (agent, session, restored, report): (String, String, Int, [String]) = onMain {
    identity.agent = (params["agent"] as? String) ?? identity.agent
    identity.agentVersion = (params["agentVersion"] as? String) ?? ""
    identity.surface = (params["surface"] as? String) ?? ""
    identity.workspace = (params["workspace"] as? String) ?? ""
    identity.conversationTitle = (params["conversationTitle"] as? String) ?? ""
    identity.session = (params["session"] as? String) ?? ""
    if let s = params["startedAt"] as? String, let d = ISO8601DateFormatter().date(from: s) {
      identity.startedAt = d
    }
    // Only now do we know which session's belongings are ours to reclaim.
    shared.restoreLocks()
    shared.restoreDestructive()
    shared.publish()
    return (identity.agent, identity.session, overlays.locks.count, shared.restoreReport)
  }
  return ["agent": agent, "session": session, "restored": restored, "restoreReport": report]
}

func cmdSetLabel(_ params: [String: Any]) throws -> [String: Any] {
  guard let label = params["label"] as? String, !label.isEmpty else {
    throw HelperError("missing label")
  }
  let (set, conversation): (String, String) = onMain {
    identity.label = String(label.prefix(60))
    shared.publish()
    return (identity.label, identity.conversation)
  }
  return ["label": set, "conversation": conversation]
}

// MARK: - menu bar panel
//
// The per-window chip cannot answer "which of my twenty windows is the agent in",
// because you have to find the window before you can see its chip — and the
// window you are looking for is precisely the one you cannot identify. Worse, the
// chip does not exist at all while its window is minimised, on another Space, or
// closed, which is exactly when an agent working in the background is hardest to
// account for.
//
// So there is one fixed place, always in the same spot, listing everything the
// agent is involved with: what it is driving, what YOU took over, and what it
// merely opened (a window you did not open is the other kind you cannot place).
// This is the macOS equivalent of the browser-toolbar icon the sibling project
// gets for free; a separate app window would just be one more window to find.
final class StatusBarController: NSObject, NSMenuDelegate {
  private var item: NSStatusItem?

  /// Built once, not per refresh. refreshTitle runs on the same main-thread tick
  /// that publishes the keyboard-block snapshot, and the block FAILS OPEN if that
  /// snapshot goes stale for two seconds — so anything recurring here is charged
  /// against a safety guarantee, not just against smoothness. Symbol lookups are
  /// cheap, but "cheap on a timer next to the tap" is exactly the reasoning that
  /// went wrong once already (see the note in tick()).
  private lazy var idleImage: NSImage? = {
    let i = NSImage(systemSymbolName: "cursorarrow.rays", accessibilityDescription: "Agent on Mac")
    i?.isTemplate = true
    return i
  }()
  private lazy var pendingImage: NSImage? = {
    let i = NSImage(
      systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: "待确认")
    i?.isTemplate = true
    return i
  }()

  func install() {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let button = item.button {
      button.image = idleImage
      button.imagePosition = .imageLeading
    }
    let menu = NSMenu()
    menu.delegate = self
    item.menu = menu
    self.item = item
    refreshTitle()
  }

  /// The count rides on the icon so the answer to "is anything being driven right
  /// now" needs no click at all — and it counts every agent's windows, not just
  /// this helper's, because that is the number the user actually cares about.
  func refreshTitle() {
    guard let item = item, let button = item.button else { return }
    // A confirmation waiting for an answer overrides everything below, INCLUDING
    // "this helper does not draw the panel". The prompt deliberately never takes
    // focus, so the status item is the only always-visible thing pointing at it —
    // hiding it because some other helper owns the panel would leave a 60-second
    // deadline with nothing on screen to find.
    if let p = confirmations.pending {
      item.isVisible = true
      if button.image !== pendingImage { button.image = pendingImage }
      button.title = " 待确认"
      button.toolTip = "「\(p.app)」\(p.operation) — 等待你确认；无人回应即拒绝"
      return
    }
    // Back to the ordinary icon: it may have been swapped while a prompt was up.
    if button.image !== idleImage { button.image = idleImage }
    // Exactly one panel on the machine. Without this every agent client would add
    // its own icon, each able to answer only for itself.
    guard shared.isOwner else {
      item.isVisible = false
      return
    }
    item.isVisible = true
    let groups = shared.cachedEverything()
    let driving = groups.reduce(0) { $0 + $1.entries.filter { $0.state == "agent" }.count }
    let held = groups.reduce(0) { $0 + $1.entries.filter { $0.state == "user" }.count }
    let total = groups.reduce(0) { $0 + $1.entries.count }
    button.title = total > 0 ? " \(total)" : ""
    if total == 0 {
      button.toolTip = "Agent on Mac — 当前没有 agent 在操作应用"
    } else {
      let convos = groups.filter { !$0.entries.isEmpty }.count
      var bits = ["\(convos) 个对话共 \(total) 个窗口"]
      if driving > 0 { bits.append("agent 在开 \(driving) 个") }
      if held > 0 { bits.append("你接管了 \(held) 个") }
      button.toolTip = bits.joined(separator: "・")
    }
  }

  private func ago(_ date: Date) -> String {
    let s = Int(Date().timeIntervalSince(date))
    if s < 2 { return "刚刚" }
    if s < 60 { return "\(s) 秒前" }
    if s < 3600 { return "\(s / 60) 分钟前" }
    return "\(s / 3600) 小时前"
  }

  private func activity(_ pid: pid_t) -> String {
    guard let a = lastActionByPid[pid] else { return "尚未操作" }
    return "\(a.verb)・\(ago(a.at))"
  }

  private func row(_ title: String, _ detail: String) -> NSMenuItem {
    let mi = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    let text = NSMutableAttributedString(
      string: title + "\n",
      attributes: [.font: NSFont.menuFont(ofSize: 13)])
    text.append(
      NSAttributedString(
        string: detail,
        attributes: [
          .font: NSFont.menuFont(ofSize: 11),
          .foregroundColor: NSColor.secondaryLabelColor,
        ]))
    mi.attributedTitle = text
    return mi
  }

  // Menus are rebuilt on open rather than kept in sync: this is the one moment
  // the contents are actually looked at, and a stale list here is a wrong answer
  // to the only question the panel exists to answer.
  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    // Everything every agent on this machine is doing, not just this helper's
    // share — a panel that could only speak for one agent would leave the user
    // exactly as unable to account for their windows as before.
    // 面板读的是落盘的共享状态，而锁是先进内存、下一个慢拍（1.6s）才发布的；面板恰好在
    // 这个窗口里重建就会读到「自己 0 条」（OPEN-FLAKES §2，取证行抓到过两次：
    // `self=…:0 entries isOwner=true locks=1`）。手里有东西就先发布一次再读，读写同在主线程。
    if !overlays.locks.isEmpty || !agentOpenedPids.isEmpty { shared.publish() }
    let all = shared.everything()
    let total = all.reduce(0) { $0 + $1.entries.count }

    // Anything waiting on a human goes FIRST and cannot be scrolled past: it has a
    // deadline, and the panel it belongs to never takes focus on purpose, so this
    // is the anchor that has to point at it. Ours comes from memory (a published
    // file is up to a tick stale); everyone else's from their published state.
    var pendingRows = 0
    if let p = confirmations.pending {
      menu.addItem(
        confirmRow(app: p.app, operation: p.operation, session: identity.session, kind: p.kind))
      pendingRows += 1
    }
    for (id, _) in all
    where !id.pendingConfirm.isEmpty && id.session != identity.session && !id.session.isEmpty {
      menu.addItem(
        confirmRow(
          app: id.origin, operation: id.pendingConfirm, session: id.session,
          kind: ConfirmKind(rawValue: id.pendingKind) ?? .destructive))
      pendingRows += 1
    }
    if pendingRows > 0 { menu.addItem(.separator()) }

    if total == 0 {
      // 面板空态本该只在真没托管时出现。takeover 套件里它偶发在托管着一个应用的时候
      // 出现（约 1/3，docs/OPEN-FLAKES.md §2），而那一刻缺的正是「本进程有没有把自己
      // 发布出去、isOwner 是不是真的」这两样。留一行到 stderr（跑测时进套件日志），
      // 下次红时直接读它，不用再复现。
      if !overlays.locks.isEmpty || !agentOpenedPids.isEmpty {
        FileHandle.standardError.write(
          ("axd: panel read EMPTY while managing something — " + shared.forensics()
            + " locks=\(overlays.locks.count) opened=\(agentOpenedPids.count)\n").data(using: .utf8)!)
      }
      menu.addItem(row("没有 agent 在操作任何应用", "agent 开始操作时会出现在这里"))
      return
    }

    // Grouped by conversation, because that is the unit a person acts on: "stop
    // the thing that is reorganising my spreadsheet" means one conversation, not
    // one window. The header names the agent AND what that conversation is for.
    for (id, entries) in all where !entries.isEmpty {
      menu.addItem(.separator())
      menu.addItem(conversationHeader(id, entries))
      for e in entries.sorted(by: { $0.name < $1.name }) {
        let mi = row("\(dot(e.state))  \(e.name)", detail(e))
        mi.submenu = entrySubmenu(e)
        menu.addItem(mi)
      }
      let convo = NSMenuItem(
        title: entries.contains(where: { $0.state == "agent" })
          ? "接管这个对话的全部窗口" : "把这个对话的窗口交还给 agent",
        action: #selector(toggleConversation(_:)), keyEquivalent: "")
      convo.target = self
      convo.representedObject = id.session
      convo.indentationLevel = 1
      menu.addItem(convo)
      menu.addItem(destructiveModeItem(id))
    }

    menu.addItem(.separator())
    let takeAll = NSMenuItem(
      title: "接管全部（暂停所有 agent）", action: #selector(takeAll(_:)), keyEquivalent: "")
    takeAll.target = self
    menu.addItem(takeAll)
    let releaseAll = NSMenuItem(
      title: "全部解除托管", action: #selector(releaseAll(_:)), keyEquivalent: "")
    releaseAll.target = self
    menu.addItem(releaseAll)
  }

  private func dot(_ state: String) -> String {
    switch state {
    case "agent": return "🟣"
    case "user": return "🟢"
    default: return "○"
    }
  }

  /// The line under each window name. State first (it decides what you do next),
  /// then what the agent is doing there and how long ago.
  private func detail(_ e: SharedEntry) -> String {
    let when = e.secondsAgo < 0 ? "尚未操作" : "\(e.doing)・\(agoText(e.secondsAgo))"
    switch e.state {
    case "agent": return "agent 正在操作・\(when)" + (e.keyboard ? "・已挡住键鼠" : "・仅标记")
    case "user": return "你已接管，agent 已暂停・上次 \(when)"
    default: return "agent 打开的，未托管・\(when)"
    }
  }

  private func agoText(_ s: Int) -> String {
    if s < 2 { return "刚刚" }
    if s < 60 { return "\(s) 秒前" }
    if s < 3600 { return "\(s / 60) 分钟前" }
    return "\(s / 3600) 小时前"
  }

  private func conversationHeader(_ id: AgentIdentity, _ entries: [SharedEntry]) -> NSMenuItem {
    let mine = id.session == identity.session
    let title = "\(id.origin)\(mine ? "（本会话）" : "")"
    let mi = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    let text = NSMutableAttributedString(
      string: title + "\n",
      attributes: [
        .font: NSFont.systemFont(ofSize: 11, weight: .semibold),
        .foregroundColor: NSColor.secondaryLabelColor,
      ])
    text.append(
      NSAttributedString(
        string: id.conversation + "\n",
        attributes: [
          .font: NSFont.systemFont(ofSize: 12, weight: .medium),
          .foregroundColor: NSColor.labelColor,
        ]))
    let driving = entries.filter { $0.state == "agent" }.count
    let held = entries.filter { $0.state == "user" }.count
    var bits: [String] = []
    if driving > 0 { bits.append("在开 \(driving) 个") }
    if held > 0 { bits.append("你接管了 \(held) 个") }
    let opened = entries.count - driving - held
    if opened > 0 { bits.append("打开了 \(opened) 个") }
    text.append(
      NSAttributedString(
        string: bits.joined(separator: "・"),
        attributes: [
          .font: NSFont.systemFont(ofSize: 10),
          .foregroundColor: NSColor.tertiaryLabelColor,
        ]))
    mi.attributedTitle = text
    mi.isEnabled = false
    return mi
  }

  private func sectionHeader(_ s: String) -> NSMenuItem {
    let mi = NSMenuItem(title: s, action: nil, keyEquivalent: "")
    mi.attributedTitle = NSAttributedString(
      string: s,
      attributes: [
        .font: NSFont.systemFont(ofSize: 11, weight: .semibold),
        .foregroundColor: NSColor.secondaryLabelColor,
      ])
    mi.isEnabled = false
    return mi
  }

  private func entrySubmenu(_ e: SharedEntry) -> NSMenu {
    let sub = NSMenu()
    if e.state != "opened" {
      let toggle = NSMenuItem(
        title: e.state == "agent" ? "接管（暂停 agent）" : "交还给 agent",
        action: #selector(toggleOne(_:)), keyEquivalent: "")
      toggle.target = self
      toggle.representedObject = e
      sub.addItem(toggle)
    }
    let show = NSMenuItem(title: "显示这个窗口", action: #selector(showOne(_:)), keyEquivalent: "")
    show.target = self
    show.representedObject = e
    sub.addItem(show)
    sub.addItem(.separator())
    let release = NSMenuItem(
      title: e.state == "opened" ? "从列表移除" : "解除托管（去掉标记）",
      action: #selector(releaseOne(_:)), keyEquivalent: "")
    release.target = self
    release.representedObject = e
    sub.addItem(release)
    sub.addItem(.separator())
    sub.addItem(infoRow("来自 \(e.origin)"))
    sub.addItem(infoRow("对话：\(e.conversation)"))
    return sub
  }

  /// The per-conversation destructive-operation mode — this project's equivalent
  /// of a TUI permission mode, and the panel is its right home because it is the
  /// fixed anchor that already exists. It is set by a PERSON here; nothing on the
  /// MCP surface can read or write it.
  private func destructiveModeItem(_ id: AgentIdentity) -> NSMenuItem {
    let mi = NSMenuItem(title: "危险操作（删除 / 退出）…", action: nil, keyEquivalent: "")
    mi.indentationLevel = 1
    let sub = NSMenu()
    let choices: [(String, String)] = [
      ("跟随全局设置（当前：\(configDestructiveMode().rawValue)）", ""),
      ("每次询问", "ask"),
      ("本会话允许", "allow"),
      ("本会话拒绝", "deny"),
    ]
    for (label, value) in choices {
      let item = NSMenuItem(
        title: label, action: #selector(setDestructiveMode(_:)), keyEquivalent: "")
      item.target = self
      item.representedObject = ["session": id.session, "mode": value]
      item.state = id.destructiveMode == value ? .on : .off
      sub.addItem(item)
    }
    mi.submenu = sub
    return mi
  }

  /// A confirmation waiting for an answer, answerable right here. The floating
  /// panel is the primary surface, but it can be missed (it never steals focus,
  /// and it can end up on another Space), and the deadline runs either way.
  private func confirmRow(
    app: String, operation: String, session: String, kind: ConfirmKind
  ) -> NSMenuItem {
    let mi = row("⚠️  等待你确认：\(app)", operation)
    let sub = NSMenu()
    for (label, o) in kind.options {
      let outcome = o.rawValue
      let item = NSMenuItem(title: label, action: #selector(answerConfirm(_:)), keyEquivalent: "")
      item.target = self
      item.representedObject = ["session": session, "answer": outcome]
      sub.addItem(item)
    }
    mi.submenu = sub
    return mi
  }

  @objc private func setDestructiveMode(_ sender: NSMenuItem) {
    guard let d = sender.representedObject as? [String: String],
      let session = d["session"], let mode = d["mode"]
    else { return }
    if session == identity.session {
      identity.destructiveMode = mode
      shared.persistDestructive()
      shared.publish()  // republish now, or the tick makes the menu look unchanged
    } else {
      shared.send("destructive_mode", session: session, pid: 0, extra: ["mode": mode])
    }
  }

  @objc private func answerConfirm(_ sender: NSMenuItem) {
    guard let d = sender.representedObject as? [String: String],
      let session = d["session"], let a = d["answer"]
    else { return }
    if session == identity.session {
      confirmations.answer(ConfirmOutcome(rawValue: a) ?? .deny)
    } else {
      shared.send("confirm_answer", session: session, pid: 0, extra: ["answer": a])
    }
  }

  private func infoRow(_ s: String) -> NSMenuItem {
    let mi = NSMenuItem(title: s, action: nil, keyEquivalent: "")
    mi.attributedTitle = NSAttributedString(
      string: s,
      attributes: [
        .font: NSFont.systemFont(ofSize: 11),
        .foregroundColor: NSColor.tertiaryLabelColor,
      ])
    mi.isEnabled = false
    return mi
  }

  // ---- actions ----
  //
  // The window may belong to a DIFFERENT agent's helper, which owns its lock and
  // its overlay windows. Acting locally would silently do nothing, so anything
  // not ours is posted to that helper's inbox; it applies the change on its next
  // timer tick. `showOne` is the exception — raising an app is not owned by anyone.

  private func apply(_ command: String, _ e: SharedEntry) {
    if e.session == identity.session, let l = overlays.locks[e.pid] {
      switch command {
      case "take_over": l.mode = .user
      case "give_back": l.mode = .agent
      case "release":
        overlays.unlock(e.pid)
        refreshTitle()
        return
      default: break
      }
      overlays.applyVisibility(l)
      overlays.updateTap()
      return
    }
    if e.session == identity.session, command == "release" {
      agentOpenedPids.remove(e.pid)  // an app we opened but never locked
      return
    }
    shared.send(command == "release" && e.state == "opened" ? "forget" : command,
                session: e.session, pid: e.pid)
  }

  @objc private func toggleOne(_ sender: NSMenuItem) {
    guard let e = sender.representedObject as? SharedEntry else { return }
    apply(e.state == "agent" ? "take_over" : "give_back", e)
  }

  @objc private func toggleConversation(_ sender: NSMenuItem) {
    guard let session = sender.representedObject as? String else { return }
    let group = shared.everything().first { $0.identity.session == session }
    guard let entries = group?.entries else { return }
    let takingOver = entries.contains { $0.state == "agent" }
    for e in entries where e.state != "opened" {
      apply(takingOver ? "take_over" : "give_back", e)
    }
  }

  @objc private func takeAll(_ sender: NSMenuItem) {
    for (_, entries) in shared.everything() {
      for e in entries where e.state == "agent" { apply("take_over", e) }
    }
  }

  @objc private func showOne(_ sender: NSMenuItem) {
    guard let e = sender.representedObject as? SharedEntry else { return }
    NSRunningApplication(processIdentifier: e.pid)?.activate()
  }

  @objc private func releaseOne(_ sender: NSMenuItem) {
    guard let e = sender.representedObject as? SharedEntry else { return }
    apply("release", e)
  }

  @objc private func releaseAll(_ sender: NSMenuItem) {
    for (_, entries) in shared.everything() {
      for e in entries { apply("release", e) }
    }
    refreshTitle()
  }
}

let statusBar = StatusBarController()

func cmdLock(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  // A human takeover is not the agent's to cancel. Re-locking used to reset the
  // mode to .agent — "re-asserting a lock reclaims control" — so the single most
  // natural thing for a blocked agent to try silently undid the pause the user had
  // just asked for. Measured: 接管 → desktop_session hold → mode back to agent → typing
  // landed, with nothing on screen saying the pause had ended.
  //
  // The way back exists, but it has to be deliberate and it belongs to the user's
  // decision, not the agent's frustration: reclaim:true, documented as "only after
  // the user tells you to carry on".
  if onMain({ overlays.isUserControlled(pid) }), (params["reclaim"] as? Bool) != true {
    throw HelperError(
      "takeover_by_user: the user is driving \(app.localizedName ?? "this app") right now "
        + "(they pressed 接管/Take over). Re-locking would cancel that, so it is refused. "
        + "Wait and tell them you are waiting; they hand control back with 交还. Only if "
        + "they tell you in chat to carry on, call desktop_session {op:\"hold\", reclaim:true}.")
  }
  // One custodian per app. Re-locking our own is idempotent; taking an app a
  // different agent already holds is refused, because the alternative is two sets
  // of overlays on one window and a 接管 button that pauses only one of the two
  // agents. The claim is an exclusive file create rather than a check against the
  // published state, which is a timer behind and loses the simultaneous race.
  if let owner = onMain({ shared.claimApp(pid) }) {
    let who = onMain { shared.custodian(of: pid) }
    throw HelperError(
      "custody_conflict: \(app.localizedName ?? "that app") is already under another agent's custody"
        + (who.map { " — \($0.origin), conversation \"\($0.conversation)\"" }
          ?? " (session \(owner))")
        + ". Two agents driving one window fight over focus and undo each other. "
        + "Wait for it to finish, pick a different app, or ask the user to release "
        + "it from the menu bar panel.")
  }
  let kb = (params["keyboard"] as? Bool) ?? true
  let name = app.localizedName ?? "app"
  let mode = onMain { overlays.lock(pid: pid, name: name, blockKeyboard: kb) }
  // Report what actually happened, not what was asked for. Creating the event tap
  // can fail, and "the user's keyboard is blocked" is the one claim this feature
  // is sold on — an agent told that falsely would trust a guard that isn't there.
  let kbActive = onMain { overlays.keyboardBlockActive }
  var out: [String: Any] = ["locked": appInfo(app), "mode": mode.rawValue, "keyboard": kb && kbActive]
  if kb && !kbActive {
    out["keyboardBlockFailed"] =
      "could not create the keyboard event tap; the overlay and the mouse block are "
      + "active but the user's typing still reaches the app"
  }
  // A lock with no visible window has nothing to cover and no button to press —
  // say so rather than leaving an invisible lock the user cannot see or escape.
  if onMain({ overlays.locks[pid]?.chip?.isVisible }) != true {
    out["overlayHidden"] =
      "the app has no window on screen right now (closed, minimized, or on another "
      + "Space), so nothing is drawn and there is no take-over button; the overlay "
      + "appears on its own once a window shows up"
  }
  return out
}

/// Removing the lock while the user is driving would erase the scrim, the 接管
/// button and the guard in one go — the pause would simply cease to exist, with
/// nothing on screen to say so. Measured before this check: unlock → type → the
/// keystroke landed in the app the user had paused. So the marker is not the
/// agent's to remove while a person is holding the app.
func refuseUnlockDuringTakeover(_ pid: pid_t) throws {
  guard onMain({ overlays.isUserControlled(pid) }) else { return }
  let name = onMain { overlays.locks[pid]?.name } ?? "that app"
  throw HelperError(
    "takeover_by_user: the user is driving \(name) right now, so releasing it is refused — "
      + "unlocking would take away the very marker and button they are using. Leave it in "
      + "place and wait; they hand control back with 交还, and they can release it "
      + "themselves from the menu bar panel.")
}

func cmdUnlock(_ params: [String: Any]) throws -> [String: Any] {
  // With no target, resolveApp falls back to the FRONTMOST app — which after a
  // micro-activation is the user's app, not the locked one. Unlocking that
  // reports success while the real lock stays on forever. If exactly one app is
  // locked, that is unambiguously the one meant; otherwise say so.
  if params["app"] == nil, params["pid"] == nil {
    let locked = onMain { overlays.locks.keys.sorted() }
    guard locked.count == 1, let only = locked.first else {
      throw HelperError(
        locked.isEmpty
          ? "nothing is locked"
          : "\(locked.count) apps are locked (pids \(locked.map(String.init).joined(separator: ", "))); "
            + "name the one to unlock explicitly")
    }
    let name = onMain { overlays.locks[only]?.name } ?? "?"
    try refuseUnlockDuringTakeover(only)
    onMain { overlays.unlock(only) }
    return ["unlocked": ["pid": only, "name": name]]
  }
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let wasLocked = onMain { overlays.locks[pid] != nil }
  try refuseUnlockDuringTakeover(pid)
  onMain { overlays.unlock(pid) }
  return ["unlocked": appInfo(app), "wasLocked": wasLocked]
}

func cmdLockStatus(_ params: [String: Any]) -> [String: Any] {
  // Apps the agent launched but never locked: the user sees these in the menu bar
  // panel as "not yours", so the agent should be able to see the same list rather
  // than losing track of windows it opened.
  // agentOpenedPids / lastActionByPid / identity 都是主线程的东西，整段在主线程上读
  let opened: [[String: Any]] = onMain {
    let lockedPids = Set(overlays.locks.keys)
    return agentOpenedPids
      .filter { !lockedPids.contains($0) }
      .compactMap { NSRunningApplication(processIdentifier: $0) }
      .filter { !$0.isTerminated }
      .map { app -> [String: Any] in
        var d = appInfo(app)
        if let a = lastActionByPid[app.processIdentifier] {
          d["doing"] = a.verb
          d["secondsAgo"] = Int(Date().timeIntervalSince(a.at))
        }
        return d
      }
  }
  // Who this session is, and what every OTHER agent on the machine is holding.
  // An agent that cannot see the others will happily start driving a window a
  // different conversation is already in the middle of.
  let (me, others): ([String: Any], [[String: Any]]) = onMain {
    let others = shared.everything()
      .filter { $0.identity.session != identity.session }
      .map { g -> [String: Any] in
        [
          "agent": g.identity.agent,
          "origin": g.identity.origin,
          "conversation": g.identity.conversation,
          "session": g.identity.session,
          "apps": g.entries.map { e -> [String: Any] in
            ["pid": e.pid, "name": e.name, "state": e.state, "doing": e.doing]
          },
        ]
      }
    let me: [String: Any] = [
      "agent": identity.agent, "session": identity.session,
      "conversation": identity.conversation, "label": identity.label,
      "origin": identity.origin, "workspace": identity.workspace,
      "conversationTitle": identity.conversationTitle,
    ]
    return (me, others)
  }
  return [
    "locks": onMain { overlays.status() },
    "openedByAgent": opened,
    "me": me,
    "otherAgents": others,
  ]
}

// MARK: - overview: the whole desktop in one look
//
// Everything above answers "what is in THIS app". Nothing answered the question
// an agent actually opens with — what is on the screen right now, whose window is
// in front, is there a dialog waiting for someone. Without it the opening move is
// a screenshot, and a screenshot cannot be acted on: it has no refs, no pids and
// no window identity, so the next call is a guess about which app to read.
//
// THIS COMMAND NEVER PROMPTS, and that is a design constraint, not an accident.
// Reading a window's contents goes through the per-app consent gate (§app
// consent); a survey across two dozen apps would therefore raise two dozen
// prompts before the agent has learned anything — the exact "prompt during
// ordinary work" failure the vocabulary is tuned to avoid. So the survey is built
// from sources that are NOT the app's accessibility tree:
//
//   window server   CGWindowList — owner pid, layer, bounds, on-screen, title.
//                   Titles come from the Screen Recording grant this helper
//                   already holds for desktop_screenshot.
//   NSWorkspace     identity and who is frontmost (cmdApps' source).
//
// Accessibility is consulted for exactly the apps whose consent is ALREADY
// granted (or allowed by policy) — free extra truth for apps the agent is already
// working in, and silence for the rest. Which apps got it is reported per app, so
// "no title" never has to be guessed at.

/// A display, in the AX/window-server coordinate space (origin top-left of the
/// zero screen) — the same space every frame in this helper is quoted in.
struct DisplayInfo {
  let index: Int
  let id: Int
  let name: String
  let frame: CGRect
  let visible: CGRect
  let main: Bool
  let scale: Double
}

func displaysAX() -> [DisplayInfo] {
  let screens = NSScreen.screens
  let zero = screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main
  let H = zero?.frame.height ?? 0
  let mainScreen = NSScreen.main
  func flip(_ r: CGRect) -> CGRect {
    CGRect(x: r.minX, y: H - r.maxY, width: r.width, height: r.height)
  }
  return screens.enumerated().map { (i, s) in
    DisplayInfo(
      index: i,
      id: (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.intValue ?? 0,
      name: s.localizedName,
      frame: flip(s.frame),
      visible: flip(s.visibleFrame),
      main: mainScreen.map { $0 === s } ?? false,
      scale: Double(s.backingScaleFactor))
  }
}

/// Which display a rect mostly lives on. Overlap area, not the origin: a window
/// straddling two screens belongs to the one showing more of it, and a window
/// whose origin is off-screen still belongs somewhere.
func displayIndexFor(_ r: CGRect, _ ds: [DisplayInfo]) -> Int? {
  var best: (i: Int, area: CGFloat)? = nil
  for d in ds {
    let hit = r.intersection(d.frame)
    if hit.isEmpty { continue }
    let a = hit.width * hit.height
    if best == nil || a > best!.area { best = (d.index, a) }
  }
  return best?.i
}

/// One window as the window server sees it. This is the only enumeration that is
/// not filtered by the app's own accessibility implementation, which is why the
/// survey is built on it: an app whose AXWindows lies (§7) still shows up here.
struct WSWindow {
  let id: CGWindowID
  let pid: pid_t
  let owner: String
  let title: String
  let layer: Int
  let frame: CGRect
  let onScreen: Bool
}

/// Window levels asked of the system rather than hard-coded — the numbers are
/// stable in practice but they are the window server's to define, and a wrong
/// constant here would silently reclassify every menu as an ordinary window.
let LEVEL_FLOATING = Int(CGWindowLevelForKey(.floatingWindow))
let LEVEL_POPUP = Int(CGWindowLevelForKey(.popUpMenuWindow))
let LEVEL_STATUS = Int(CGWindowLevelForKey(.statusWindow))

func windowServerWindows(includeOtherSpaces: Bool) -> [WSWindow] {
  var onScreenIDs = Set<CGWindowID>()
  var out: [WSWindow] = []
  var seen = Set<CGWindowID>()
  func collect(_ option: CGWindowListOption, onScreen: Bool) {
    guard let infos = CGWindowListCopyWindowInfo(option, kCGNullWindowID) as? [[String: Any]]
    else { return }
    for w in infos {
      guard let num = w[kCGWindowNumber as String] as? Int,
        let pid = w[kCGWindowOwnerPID as String] as? Int,
        let b = w[kCGWindowBounds as String] as? [String: CGFloat]
      else { continue }
      let wid = CGWindowID(num)
      if onScreen { onScreenIDs.insert(wid) }
      if seen.contains(wid) { continue }
      // Fully transparent and pinpoint windows are plumbing — same rule appWindows
      // uses for aiming clicks, for the same reason: nobody is looking at them.
      if let alpha = w[kCGWindowAlpha as String] as? Double, alpha <= 0.01 { continue }
      let rect = CGRect(
        x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
      guard rect.width >= 2, rect.height >= 2 else { continue }
      seen.insert(wid)
      out.append(
        WSWindow(
          id: wid, pid: pid_t(pid), owner: (w[kCGWindowOwnerName as String] as? String) ?? "",
          title: (w[kCGWindowName as String] as? String) ?? "",
          layer: (w[kCGWindowLayer as String] as? Int) ?? 0, frame: rect,
          onScreen: onScreenIDs.contains(wid)))
    }
  }
  collect(.optionOnScreenOnly, onScreen: true)
  // `.optionAll` is the ONLY way to see an app parked on another Space — and it
  // also carries windows an app never tore down (measured: 22-24 stale ones for
  // WeChat). So it is opt-in, and everything it adds is marked onScreen:false,
  // never mixed in as if it were on the glass.
  if includeOtherSpaces { collect(.optionAll, onScreen: false) }
  return out
}

/// Has this app's consent already been answered, WITHOUT asking anybody?
/// Deliberately not a call into guardAppConsent: that function's job is to put the
/// question to a person, and the survey's whole contract is that it never does.
func appConsentAlreadyGranted(
  _ pid: pid_t, policy: (mode: String, allow: [String], deny: [String])? = nil
) -> Bool {
  // 总览对每个应用问一次；配置文件读一遍就够，调用方可以把读好的传进来
  let policy = policy ?? configAppConsent()
  if policy.mode == "off" { return true }
  let app = NSRunningApplication(processIdentifier: pid)
  let bid = (app?.bundleIdentifier ?? "").lowercased()
  let nm = (app?.localizedName ?? "").lowercased()
  let matches = { (e: String) in !e.isEmpty && (e == bid || e == nm) }
  if policy.deny.contains(where: matches) { return false }
  if policy.allow.contains(where: matches) { return true }
  return shared.consentGranted(destructiveAppKey(pid))
}

/// What a window at this level IS, in words an agent can branch on. Layer is the
/// window server's own answer to "what kind of surface is this", and it is the
/// only one available without reading into the app.
func overlayKind(owner: String, layer: Int) -> String? {
  if owner == "Notification Center" { return "notification" }
  if layer >= LEVEL_POPUP { return "menu" }
  if layer >= LEVEL_STATUS { return "statusitem" }
  if layer >= LEVEL_FLOATING { return "floating" }
  return nil
}

/// Owners whose "windows" are the desktop itself. Listing them would put the
/// wallpaper and the Dock's backing store in every survey.
let DESKTOP_CHROME_OWNERS: Set<String> = [
  "Window Server", "Wallpaper", "Dock", "Spotlight", "loginwindow",
]

func cmdOverview(_ params: [String: Any]) throws -> [String: Any] {
  let includeOtherSpaces = (params["other_spaces"] as? Bool) ?? false
  let includeWindowless = (params["windowless"] as? Bool) ?? false
  let maxPerApp = min((params["max_windows_per_app"] as? Int) ?? 12, 200)
  let displays = displaysAX()
  let onlyDisplay = params["display"] as? Int

  let ws = windowServerWindows(includeOtherSpaces: includeOtherSpaces)
  let running = runningApps()
  var byPid: [pid_t: NSRunningApplication] = [:]
  for a in running { byPid[a.processIdentifier] = a }

  // ---- overlays first: they are the reason a survey exists at all ----
  var overlays: [[String: Any]] = []
  var statusItems = 0
  for w in ws where w.layer > 0 || w.owner == "Notification Center" {
    guard let kind = overlayKind(owner: w.owner, layer: w.layer) else { continue }
    if kind == "statusitem" {
      statusItems += 1
      continue
    }
    if DESKTOP_CHROME_OWNERS.contains(w.owner) { continue }
    if !w.onScreen && !includeOtherSpaces { continue }
    var d: [String: Any] = [
      "kind": kind, "app": w.owner, "pid": Int(w.pid),
      "frame": [Int(w.frame.minX), Int(w.frame.minY), Int(w.frame.width), Int(w.frame.height)],
    ]
    if !w.title.isEmpty { d["title"] = w.title }
    if let di = displayIndexFor(w.frame, displays) { d["display"] = di }
    if onlyDisplay == nil || (d["display"] as? Int) == onlyDisplay { overlays.append(d) }
  }

  // ---- ordinary windows, grouped by app ----
  var windowsByPid: [pid_t: [WSWindow]] = [:]
  // Level 0 exactly. Below it are the desktop, the wallpaper and the icon layer —
  // real windows to the window server, and not what anyone means by "a window".
  for w in ws where w.layer == 0 {
    if DESKTOP_CHROME_OWNERS.contains(w.owner) { continue }
    windowsByPid[w.pid, default: []].append(w)
  }

  let front = frontmostApp()
  var apps: [[String: Any]] = []
  var axReadCount = 0
  var consentPending = 0
  let consentPolicy = configAppConsent()  // 一次总览读一遍配置，不是每个应用读一遍
  let trusted = AXIsProcessTrusted()

  // Every app the window server knows a window for, plus every ordinary app —
  // union, because either list alone lies in a direction that matters: an app can
  // own a window under a pid NSWorkspace calls accessory, and an app can be
  // running with nothing open.
  var pids = Set(windowsByPid.keys)
  for a in running where a.activationPolicy == .regular { pids.insert(a.processIdentifier) }

  // The app in front is never omitted, whatever the window server says about it.
  // A survey whose `frontmost` names an app that does not appear in `apps` reads
  // as a bug in the survey; the real situation — full-screen on another Space, so
  // none of its windows are on this one — is a fact worth stating out loud.
  let frontPid = front?.processIdentifier
  if let f = frontPid { pids.insert(f) }

  for pid in pids {
    let app = byPid[pid]
    let isFront = pid == frontPid
    // Accessory processes with no window of their own are menu-bar plumbing.
    if app == nil && windowsByPid[pid] == nil && !isFront { continue }
    var wins = windowsByPid[pid] ?? []

    // AX enrichment, only where it costs nobody an interruption.
    var axByID: [CGWindowID: AXUIElement] = [:]
    var axExtra: [AXUIElement] = []
    var focusedID: CGWindowID? = nil
    let mayRead = trusted && appConsentAlreadyGranted(pid, policy: consentPolicy)
    if mayRead && (!wins.isEmpty || includeWindowless || isFront) {
      axReadCount += 1
      let axApp = AXUIElementCreateApplication(pid)
      AXUIElementSetMessagingTimeout(axApp, 0.8)
      for w in allAXWindows(axApp) {
        if let wid = axWindowID(w) { axByID[wid] = w } else { axExtra.append(w) }
      }
      if let f = axAttr(axApp, kAXFocusedWindowAttribute as String) {
        focusedID = axWindowID(f as! AXUIElement)
      }
    } else if !wins.isEmpty {
      consentPending += 1
    }

    // A window AX knows about but the window server did not list (another Space,
    // and `other_spaces` off) still belongs in the answer — it is the app's own
    // account of itself. Including the ones with no window id at all: an app that
    // answers AXFocusedWindow with something _AXUIElementGetWindow cannot number
    // is still telling us a window is there, and dropping it for want of an id
    // would be the same omission this survey exists to catch.
    // Windows the app describes but _AXUIElementGetWindow cannot number get a
    // local placeholder id so the rest of this loop can look them up; the
    // placeholder is stripped from the output, because an id the caller cannot
    // pass to anything is worse than no id.
    var synthetic = Set<CGWindowID>()
    var nextSynthetic: CGWindowID = 0xFFFF_0000
    for el in Array(axByID.values) + axExtra {
      let wid = axWindowID(el)
      if let wid = wid, wins.contains(where: { $0.id == wid }) { continue }
      guard let f = elementFrame(el) else { continue }
      var id = wid
      if id == nil {
        id = nextSynthetic
        synthetic.insert(nextSynthetic)
        axByID[nextSynthetic] = el
        nextSynthetic += 1
      }
      wins.append(
        WSWindow(
          id: id!, pid: pid, owner: app?.localizedName ?? "",
          title: axString(el, kAXTitleAttribute as String) ?? "", layer: 0, frame: f,
          onScreen: false))
    }

    if wins.isEmpty && !includeWindowless && !isFront { continue }

    var wd: [[String: Any]] = []
    // Frontmost app's windows first, then bigger before smaller: an agent reading
    // top-down should meet the window it is most likely to want first.
    wins.sort { ($0.onScreen ? 1 : 0, $0.frame.width * $0.frame.height)
      > ($1.onScreen ? 1 : 0, $1.frame.width * $1.frame.height) }
    var elided = 0
    for w in wins {
      let di = displayIndexFor(w.frame, displays)
      if let want = onlyDisplay, di != want { continue }
      if wd.count >= maxPerApp {
        elided += 1
        continue
      }
      var d: [String: Any] = [
        "frame": [Int(w.frame.minX), Int(w.frame.minY), Int(w.frame.width), Int(w.frame.height)]
      ]
      if !synthetic.contains(w.id) { d["id"] = Int(w.id) }
      var title = w.title
      let el = axByID[w.id]
      if let el = el {
        if title.isEmpty { title = axString(el, kAXTitleAttribute as String) ?? "" }
        if axBool(el, kAXMinimizedAttribute as String) == true { d["minimized"] = true }
        if axBool(el, kAXModalAttribute as String) == true { d["modal"] = true }
        let role = axString(el, kAXRoleAttribute as String) ?? ""
        if role != (kAXWindowRole as String) { d["role"] = role }
        if let sub = axString(el, kAXSubroleAttribute as String), sub != "AXStandardWindow" {
          d["subrole"] = sub
        }
        if axBool(el, kAXMainAttribute as String) == true { d["main"] = true }
        if let f = focusedID, f == w.id { d["focused"] = true }
      } else if mayRead {
        // AX was available and still did not admit to this window. That is the §7
        // failure — say so here rather than let a caller read the omission as
        // "there is nothing there".
        d["axHidden"] = true
      }
      if !title.isEmpty { d["title"] = title }
      if let di = di { d["display"] = di }
      if !w.onScreen { d["offScreen"] = true }
      wd.append(d)
    }
    if wd.isEmpty && !includeWindowless && !isFront { continue }

    var ad: [String: Any] = ["pid": Int(pid), "windows": wd]
    ad["name"] = app?.localizedName ?? wins.first?.owner ?? "pid \(pid)"
    if let b = app?.bundleIdentifier { ad["bundleId"] = b }
    if app?.isActive == true { ad["frontmost"] = true }
    if app?.activationPolicy == .accessory { ad["accessory"] = true }
    if let a = app, let s = stackSummary(a) {
      ad["stack"] = s.stack
      ad["channels"] = s.channels
    }
    if elided > 0 { ad["moreWindows"] = elided }
    if wd.isEmpty && isFront {
      // Named as frontmost with nothing listed. Say which of the two reasons it
      // is, because the agent's next move differs: a full-screen app on another
      // Space is read normally, an app with nothing open has to be opened.
      ad["noWindowsListed"] =
        appRealWindows(pid).isEmpty
        ? "this app has no window at all — the window server has none for it either"
        : "in front but none of its windows are on a Space listed here (full-screen or another "
          + "desktop); pass other_spaces:true, or read it directly — desktop_read_window resolves "
          + "windows through the app's own tree, which is not Space-filtered"
    }
    if !mayRead && !wd.isEmpty { ad["axRead"] = false }
    apps.append(ad)
  }

  // Frontmost first, then the apps with the most windows. Name breaks ties so two
  // runs a second apart do not reorder the list — the pid set is a Set, and an
  // answer an agent has to re-read because it shuffled is a worse answer.
  apps.sort {
    let a = (($0["frontmost"] as? Bool) == true ? 1 : 0, ($0["windows"] as? [Any])?.count ?? 0)
    let b = (($1["frontmost"] as? Bool) == true ? 1 : 0, ($1["windows"] as? [Any])?.count ?? 0)
    if a != b { return a > b }
    return (($0["name"] as? String) ?? "") < (($1["name"] as? String) ?? "")
  }

  var notes: [String] = []
  if !trusted {
    notes.append(
      "accessibility is NOT granted, so every window here is the window server's account only: "
        + "no titles from the app, no modal/minimized flags, and nothing can be read or clicked "
        + "until it is granted in System Settings > Privacy & Security > Accessibility.")
  }
  // 窗口服务器的标题（kCGWindowName）要屏幕录制授权才给。一台新 Mac 上没这项授权时，
  // 未授权应用的窗口全是无题的——不说清楚，读起来像总览自己坏了。
  if !CGPreflightScreenCaptureAccess() {
    notes.append(
      "Screen Recording is NOT granted, so the window server returns no window titles: only "
        + "apps read through accessibility (axRead) carry a title here. Granting it (System Settings "
        + "> Privacy & Security > Screen Recording, to the host app that launched the MCP server) "
        + "fills titles in for every app; nothing else in this tool needs that grant.")
  }
  if consentPending > 0 {
    notes.append(
      "\(consentPending) app(s) carry axRead:false — this survey never raises the per-app consent "
        + "prompt, so their windows are listed from the window server alone (a title may be "
        + "missing, and modal/minimized are unknown). Reading one with desktop_read_window or "
        + "desktop_query is what asks the user about that app.")
  }
  if !includeOtherSpaces {
    notes.append(
      "current Space only (plus whatever each consented app's own tree admits to). An app parked "
        + "on another Space or in full-screen behind this one is NOT here: pass "
        + "other_spaces:true, which also brings in stale windows apps never tore down.")
  }

  var out: [String: Any] = [
    "displays": displays.map { d -> [String: Any] in
      var e: [String: Any] = [
        "index": d.index, "id": d.id, "name": d.name,
        "frame": [Int(d.frame.minX), Int(d.frame.minY), Int(d.frame.width), Int(d.frame.height)],
        "scale": d.scale,
      ]
      if d.main { e["main"] = true }
      return e
    },
    "apps": apps,
    "overlays": overlays,
    "stats": [
      "apps": apps.count, "windows": apps.reduce(0) { $0 + (($1["windows"] as? [Any])?.count ?? 0) },
      "overlays": overlays.count, "menuBarExtras": statusItems, "appsReadThroughAX": axReadCount,
    ],
    "notes": notes,
  ]
  if let f = front { out["frontmost"] = appInfo(f) }
  return out
}

// MARK: - read_window: one window, as a tree
//
// desktop_query answers "what can I ACT on here" and answers it as a flat list —
// the right shape for finding a button, the wrong one for understanding a window
// you have never seen. Two things it deliberately does are exactly what a first
// look must not do:
//
//   1. It keeps only ACTIONABLE nodes. Measured on 剪映 11.3.0 (Qt), 2026-09-01:
//      a 1920x1080 editor read as 22 nodes and reported complete:true. The window
//      really does expose 67 direct children — but Qt's bridge publishes the
//      player's transport, the timeline root and every clip on it as bare
//      AXStaticText with no actions and no AXSelected, so the actionable lens
//      dropped them and the folding turned them into loose text, where the
//      `max_texts` cap dropped them AGAIN. Nothing was under-enumerated; the
//      whole timeline was filtered away by policy and then reported as complete.
//      So: read_window keeps inert structure by default, and folds nothing.
//   2. It flattens. A flat list cannot say what is inside what, which is the one
//      question "give me a window I have never seen" is asking.
//
// Enumeration is also widened, because AXChildren is not the only child list an
// app can implement — a table that answers AXRows and an empty AXChildren is a
// real and common shape. childrenUnion asks all of them; it costs one IPC call
// per attribute name and it is the difference between a table and an empty box.
//
// And when the geometry says a large part of the window is covered by nothing the
// walk found, the walk is not believed: a bounded hit-test sweep asks the one API
// that does not go through AXChildren at all. That is how a window an app hides
// from AXWindows gets seen (measured, same session: 剪映's 用户协议 dialog).

let RW_CHILD_ATTRS: [String] = [
  kAXChildrenAttribute as String,
  "AXChildrenInNavigationOrder",
  kAXVisibleChildrenAttribute as String,
  kAXRowsAttribute as String,
  kAXColumnsAttribute as String,
  "AXSections",
  kAXContentsAttribute as String,
  kAXSplittersAttribute as String,
  kAXTabsAttribute as String,
]

/// Every child list this element implements, deduplicated, AXChildren order kept
/// first so the tree still reads in the order the app draws it.
func childrenUnion(_ el: AXUIElement) -> [AXUIElement] {
  childrenUnion(from: AXBatch(el, RW_CHILD_ATTRS))
}

/// 九个子列表属性一次批读（原来是九次往返，其中多数答 attributeUnsupported）。
func childrenUnion(from b: AXBatch) -> [AXUIElement] {
  var out: [AXUIElement] = []
  var seen = Set<ElementKey>()
  for name in RW_CHILD_ATTRS {
    for k in b.elements(name) where seen.insert(ElementKey(el: k)).inserted { out.append(k) }
  }
  return out
}

/// read_window 每个节点的一次批读：描述用的那批加九个子列表。
let RW_BATCH_ATTRS: [String] = NODE_BATCH_ATTRS + RW_CHILD_ATTRS.filter { !NODE_BATCH_ATTRS.contains($0) }

/// Roles that are legitimately opaque leaves versus roles that should have had
/// something inside them. A big empty AXGroup is the signature of a rendering
/// surface with its semantics switched off (Chromium before AXManualAccessibility,
/// a WKWebView that never asked, a Metal canvas).
let RW_SHOULD_HAVE_CHILDREN: Set<String> = [
  "AXWebArea", "AXGroup", "AXUnknown", "AXScrollArea", "AXSplitGroup", "AXLayoutArea",
]

struct ReadWindowOpts {
  var maxNodes = 400
  var maxDepth = 30
  var includeInert = true
  var full = false
  var hitTest = true
  /// Wall clock, not just a node count. Every field of every node is an IPC call
  /// into another process, and how long that takes is the APP's to decide:
  /// measured 2026-09-01, 306 nodes of Notion cost 1.9s while 400 nodes of WeCom
  /// had not come back after 30 seconds and killed the call. A budget expressed
  /// only in nodes cannot bound that, and a read that never returns is worse than
  /// a partial one that says it is partial.
  var deadline = Date().addingTimeInterval(10)
  /// The window being read, so per-node visibility does not have to re-derive it
  /// by walking AXParent — that walk is O(depth) IPC calls PER NODE and was most
  /// of the cost of a deep read.
  var windowFrame: CGRect? = nil
  var screens: [CGRect] = []
}

struct ReadWindowState {
  var emitted = 0
  var visited = 0
  var truncated = false
  var timedOut = false
  var seen = Set<ElementKey>()
  var opaque: [[String: Any]] = []
}

/// One node, described for a structural read: what it is, where it is, what can
/// be done to it, and how to get back to it.
func rwDescribe(
  _ el: AXUIElement, pid: pid_t, role: String, path: String, opts: ReadWindowOpts,
  batch b: AXBatch
) -> [String: Any] {
  var d: [String: Any] = ["ref": refs.register(el, pid: pid), "role": role, "path": path]
  if let sub = b.string(kAXSubroleAttribute as String), !BORING_SUBROLES.contains(sub) {
    d["subrole"] = sub
  }
  if let n = nodeName(from: b) { d["name"] = String(n.prefix(opts.full ? 400 : 160)) }
  if let desc = b.string(kAXDescriptionAttribute as String), !desc.isEmpty,
    desc != (d["name"] as? String)
  {
    d["desc"] = String(desc.prefix(opts.full ? 400 : 160))
  }
  if let v = b.string(kAXValueAttribute as String), !v.isEmpty {
    d["value"] = String(v.prefix(opts.full ? 400 : 160))
  }
  // Same rule visibleRect applies — clipped to the window, then to a display —
  // but with the window handed in rather than rediscovered per node.
  if let f = b.frame {
    d["frame"] = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
    var r = f
    if let wf = opts.windowFrame {
      r = r.intersection(wf)
    }
    if r.isEmpty || !opts.screens.contains(where: { !$0.intersection(r).isEmpty }) {
      d["offscreen"] = true
    }
  } else {
    d["offscreen"] = true
  }
  let cap = capability(el, role: role, batch: b)
  // Deduplicated: Qt's bridge advertises AXIncrement/AXDecrement twice on every
  // scroll bar (measured on 剪映), and a list that repeats itself reads as two
  // different things an agent could do.
  var notable: [String] = []
  for a in (opts.full ? cap.actions : cap.actions.filter { $0 != "AXShowDefaultUI" })
  where !notable.contains(a) { notable.append(a) }
  if !notable.isEmpty { d["actions"] = notable.map { $0.replacingOccurrences(of: "AX", with: "") } }
  if cap.selectable { d["selectable"] = true }
  if cap.editable { d["editable"] = true }
  if b.bool(kAXEnabledAttribute as String) == false { d["disabled"] = true }
  if b.bool(kAXFocusedAttribute as String) == true { d["focused"] = true }
  if cap.selectable, b.bool(kAXSelectedAttribute as String) == true { d["selected"] = true }
  return d
}

func rwWalk(
  _ el: AXUIElement, pid: pid_t, depth: Int, path: String, opts: ReadWindowOpts,
  state: inout ReadWindowState
) -> [String: Any]? {
  // 一个节点一次批读（描述属性 + 九个子列表），原来是二十来次往返——见 AXBatch。
  let b = AXBatch(el, RW_BATCH_ATTRS)
  guard let role = b.string(kAXRoleAttribute as String) else { return nil }
  state.visited += 1
  state.seen.insert(ElementKey(el: el))
  // Checked on EVERY node, not every Nth. A single attribute read can block for
  // the messaging timeout, so a coarse check overshoots by (stride x that) —
  // measured 28s on the first contact with an app parked on another Space, where
  // every node cost ~180ms. Date() is free next to an IPC round trip.
  if Date() > opts.deadline {
    state.truncated = true
    state.timedOut = true
  }
  if state.emitted >= opts.maxNodes || state.timedOut {
    state.truncated = true
    return nil
  }
  let kids = childrenUnion(from: b)
  // include_inert:false is the desktop_query lens — actionable things only. It is
  // NOT the default here, and the comment above says why: on a Qt app that lens
  // deletes the entire timeline and then reports the read as complete.
  if !opts.includeInert, kids.isEmpty, !capability(el, role: role, batch: b).isActionable { return nil }
  var d = rwDescribe(el, pid: pid, role: role, path: path, opts: opts, batch: b)
  state.emitted += 1

  if kids.isEmpty {
    // A leaf that covers real estate and whose role promises structure is not a
    // leaf — it is a region this API cannot see into. Reported as such, never as
    // "empty": those are different facts and only one of them is knowable here.
    if RW_SHOULD_HAVE_CHILDREN.contains(role), let f = b.frame,
      f.width * f.height >= 40000
    {
      d["opaque"] = true
      state.opaque.append(d)
    }
    return d
  }
  if depth >= opts.maxDepth {
    d["deeper"] = kids.count
    return d
  }
  var children: [[String: Any]] = []
  for (i, k) in kids.enumerated() {
    if state.emitted >= opts.maxNodes || state.timedOut {
      state.truncated = true
      d["more"] = kids.count - i
      break
    }
    if state.seen.contains(ElementKey(el: k)) { continue }  // a cycle, or two lists sharing a child
    let childPath = path.isEmpty ? String(i) : path + "." + String(i)
    if let cd = rwWalk(k, pid: pid, depth: depth + 1, path: childPath, opts: opts, state: &state) {
      children.append(cd)
    }
  }
  if !children.isEmpty { d["children"] = children }
  return d
}

/// Follow a `path` from a previous read back down to the node it named.
func rwResolvePath(_ root: AXUIElement, _ path: String) throws -> AXUIElement {
  var cur = root
  for seg in path.split(separator: ".") {
    guard let i = Int(seg) else {
      throw HelperError("path: \"\(path)\" is not a dot-separated chain of child indexes")
    }
    let kids = childrenUnion(cur)
    guard i >= 0 && i < kids.count else {
      throw HelperError(
        "path_no_match: \"\(path)\" ran off the tree at index \(i) (that node has \(kids.count) "
          + "children now). Paths describe the tree as it WAS — read the window again and take a "
          + "fresh one, or address the node by its ref or a selector, which do not depend on "
          + "position.")
    }
    cur = kids[i]
  }
  return cur
}

/// The bounded sweep that does not go through AXChildren.
///
/// Cost is one hit test per grid point, and the grid is coarse on purpose: this is
/// a check on the walk, not a second way to read the window. Anything it finds is
/// marked `via: "hit_test"` — a subtree recovered this way is a fact about the
/// app's accessibility implementation, and dressing it up as an ordinary child
/// would hide that.
func rwHitTestSweep(
  window: AXUIElement, area: AXUIElement, pid: pid_t, opts: ReadWindowOpts,
  state: inout ReadWindowState
) -> (missed: [[String: Any]], otherWindows: [[String: Any]]) {
  // The grid covers what was WALKED, not the whole window: a read scoped with
  // `path` walked one subtree, and sweeping the rest of the window would report
  // every element outside that subtree as a discovery — and the window itself as
  // a window sitting on top of itself.
  guard let wf = elementFrame(area), wf.width > 4, wf.height > 4 else { return ([], []) }
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 1.0)
  var missed: [[String: Any]] = []
  var others: [String: [String: Any]] = [:]
  let cols = 8, rows = 6
  // The sweep gets its own, shorter clock: it is a CHECK on the walk, and a check
  // that can double the cost of the thing it checks would just be turned off.
  let sweepDeadline = Date().addingTimeInterval(4)
  for r in 0..<rows {
    for c in 0..<cols {
      if Date() > sweepDeadline { return (missed, Array(others.values)) }
      let x = wf.minX + wf.width * (Double(c) + 0.5) / Double(cols)
      let y = wf.minY + wf.height * (Double(r) + 0.5) / Double(rows)
      var hit: AXUIElement?
      guard AXUIElementCopyElementAtPosition(axApp, Float(x), Float(y), &hit) == .success,
        let e = hit
      else { continue }
      if state.seen.contains(ElementKey(el: e)) { continue }
      // Which window does it belong to? The parent chain is the only honest
      // answer — the hit test is scoped to the APP, so a dialog the walk never
      // saw comes back here, and attaching it under the window we were asked for
      // would be a lie about where it lives.
      var cursor: AXUIElement? = e
      var owner: AXUIElement? = nil
      var reachedWalked = false
      for _ in 0..<40 {
        guard let cu = cursor else { break }
        if state.seen.contains(ElementKey(el: cu)) {
          reachedWalked = true
          break
        }
        if axString(cu, kAXRoleAttribute as String) == (kAXWindowRole as String) { owner = cu }
        cursor = axAttr(cu, kAXParentAttribute as String).map { $0 as! AXUIElement }
      }
      if reachedWalked {
        // Inside the window we walked, and the walk never reached it: this is the
        // enumeration gap, caught.
        let eb = AXBatch(e, NODE_BATCH_ATTRS)
        let role = eb.string(kAXRoleAttribute as String) ?? "?"
        var d = rwDescribe(e, pid: pid, role: role, path: "", opts: opts, batch: eb)
        d["via"] = "hit_test"
        d["at"] = [Int(x), Int(y)]
        d.removeValue(forKey: "path")
        state.seen.insert(ElementKey(el: e))
        missed.append(d)
        continue
      }
      // The window we were asked to read is not "another window over this one",
      // however the chain got there.
      guard let w = owner, !CFEqual(w, window) else { continue }
      let key = "\(CFHash(w))"
      if others[key] != nil { continue }
      var d: [String: Any] = [
        "ref": refs.register(w, pid: pid),
        "role": axString(w, kAXRoleAttribute as String) ?? "AXWindow",
      ]
      if let t = axString(w, kAXTitleAttribute as String) { d["title"] = t }
      if let f = elementFrame(w) {
        d["frame"] = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
      }
      if axBool(w, kAXModalAttribute as String) == true { d["modal"] = true }
      d["at"] = [Int(x), Int(y)]
      others[key] = d
    }
  }
  return (missed, Array(others.values))
}

func cmdReadWindow(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 2.0)

  var opts = ReadWindowOpts()
  opts.maxNodes = min((params["max_nodes"] as? Int) ?? 400, 5000)
  opts.maxDepth = min((params["max_depth"] as? Int) ?? 30, 60)
  opts.includeInert = (params["include_inert"] as? Bool) ?? true
  opts.full = (params["fields"] as? String) == "full"
  opts.hitTest = (params["hit_test"] as? Bool) ?? true
  // Floor of 1ms, not a "sensible" 500: a caller who asks for a millisecond gets
  // an honest empty answer that says timedOut, which is a better contract than
  // silently giving them half a second and calling the result complete. It is
  // also the only way to test the clock without a slow app to hand.
  let budgetMs = min(max((params["timeout_ms"] as? Int) ?? 10_000, 1), 60_000)
  opts.screens = screenRectsAX()

  // Chromium/Electron publish nothing until an assistive client asks. Same switch
  // desktop_query throws, thrown from the same place, so the two commands cannot
  // disagree about whether an app is readable.
  var isChromiumApp = false
  if !BROWSER_BUNDLES.contains(app.bundleIdentifier ?? "") {
    isChromiumApp =
      AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
      == .success
  }

  let allChecked = allAXWindowsChecked(axApp)
  let all = allChecked.windows
  var window: AXUIElement
  if let idx = params["window"] as? Int {
    guard idx >= 0 && idx < all.count else {
      throw HelperError(
        "window index \(idx) out of range (\(all.count) window(s) — desktop_overview lists them, "
          + "and its per-window `id` plus `title` are what to address by).")
    }
    window = all[idx]
  } else if let q = (params["window"] as? String)?.lowercased() {
    guard
      let hit = all.first(where: {
        axString($0, kAXTitleAttribute as String)?.lowercased().contains(q) == true
      })
    else {
      let titles = all.compactMap { axString($0, kAXTitleAttribute as String) }
      throw HelperError(
        "no window with title containing \"\(q)\" — this app's tree offers "
          + (titles.isEmpty ? "no titled window at all" : titles.map { "\"\($0)\"" }.joined(separator: ", "))
          + ". desktop_overview sees windows through the window server too, including ones an "
          + "app hides from its own AXWindows.")
    }
    window = hit
  } else if let wid = params["window_id"] as? Int {
    guard let hit = all.first(where: { axWindowID($0) == CGWindowID(wid) }) else {
      throw HelperError(
        "window_id \(wid) is not among the \(all.count) window(s) this app exposes through "
          + "accessibility. desktop_overview marks such a window axHidden:true — the window "
          + "server can see it and the app will not describe it; read it by title or index, or "
          + "look at it with desktop_screenshot.")
    }
    window = hit
  } else if let first = all.first {
    window = first
  } else {
    let visible = appRealWindows(pid)
    let name = app.localizedName ?? "pid \(pid)"
    let env = envSnapshotText(pid: pid, name: app.localizedName)
    // Same ordering as cmdQueryOnce, for the same reason: rule out the whole
    // machine, then the channel, before saying anything about the app.
    let s = sessionState()
    if s.axUnusable {
      throw HelperError(
        "\(AX_SESSION_PREFIX) nothing can be read from the accessibility tree right now: "
          + "\(s.reason ?? "this session is not serving UI"). This is NOT about \(name).\(env)")
    }
    if let e = allChecked.transportErr {
      throw HelperError(
        "\(AX_UNRESPONSIVE_PREFIX) \(name) did not answer the window attributes: "
          + "\(axErrName(e)). A failed read, not a description of the app — retry.\(env)")
    }
    throw HelperError(
      "\(NO_WINDOWS_PREFIX) \(name) exposes no window through "
        + "AXFocusedWindow, AXMainWindow or AXWindows"
        + (visible.isEmpty
          ? " and the window server has none for it either — this app really has nothing open."
          : ", while the window server counts \(visible.count). NOTHING WAS READ.")
        + env)
  }

  var state = ReadWindowState()
  var root: [String: Any]? = nil
  // Cold Electron apps answer with an empty tree for 10-15s after launch; the
  // retry is the same one desktop_query does, for the same measured reason.
  let cold = isChromiumApp && !warmApps.contains(pid)
  var scopedPath: String? = nil
  var sweepArea = window
  for attempt in 0..<(isChromiumApp ? (cold ? 12 : 2) : 1) {
    if attempt > 0 {
      usleep(cold ? 700_000 : 250_000)
      AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    state = ReadWindowState()
    opts.deadline = Date().addingTimeInterval(Double(budgetMs) / 1000.0)
    opts.windowFrame = elementFrame(window)
    var start = window
    if let p = params["path"] as? String, !p.isEmpty {
      start = try rwResolvePath(window, p)
      scopedPath = p
    }
    root = rwWalk(start, pid: pid, depth: 0, path: scopedPath ?? "", opts: opts, state: &state)
    sweepArea = start
    if state.emitted > 1 { break }
  }
  if state.emitted > 1 { warmApps.insert(pid) }

  var out: [String: Any] = ["app": appInfo(app)]
  var wd: [String: Any] = [:]
  if let t = axString(window, kAXTitleAttribute as String) { wd["title"] = t }
  if let f = elementFrame(window) {
    wd["frame"] = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
    if let di = displayIndexFor(f, displaysAX()) { wd["display"] = di }
  }
  if let wid = axWindowID(window) { wd["id"] = Int(wid) }
  if axBool(window, kAXModalAttribute as String) == true { wd["modal"] = true }
  if axBool(window, kAXMinimizedAttribute as String) == true { wd["minimized"] = true }
  wd["index"] = all.firstIndex(where: { CFEqual($0, window) }) ?? 0
  out["window"] = wd
  if let s = scopedPath { out["scopedToPath"] = s }
  if let r = root { out["tree"] = r }

  var notes: [String] = []
  if opts.hitTest && !state.truncated {  // an incomplete walk has nothing to audit
    let sweep = rwHitTestSweep(
      window: window, area: sweepArea, pid: pid, opts: opts, state: &state)
    if !sweep.missed.isEmpty {
      out["hitTestFound"] = sweep.missed
      notes.append(
        "\(sweep.missed.count) element(s) in `hitTestFound` are inside this window but are NOT "
          + "reachable by walking child lists from the root — the app publishes them to a hit "
          + "test and not to AXChildren. They have refs and frames like any other node, so they "
          + "can be acted on; what they do not have is a `path`, because there is no path to "
          + "them. Their presence means the tree above is a LOWER BOUND on what is in this "
          + "window.")
    }
    if !sweep.otherWindows.isEmpty {
      out["otherWindowsOverThis"] = sweep.otherWindows
      notes.append(
        "\(sweep.otherWindows.count) other window(s) of this same app cover part of the area this "
          + "window occupies — a dialog, sheet or panel sitting on top. Anything clicked at those "
          + "coordinates hits THEM, not this window. Read them by title with desktop_read_window.")
    }
  }
  if !state.opaque.isEmpty {
    out["opaqueRegions"] = state.opaque.map { d -> [String: Any] in
      var e: [String: Any] = ["ref": d["ref"] ?? "", "role": d["role"] ?? "", "frame": d["frame"] ?? []]
      if let p = d["path"] { e["path"] = p }
      if let n = d["name"] { e["name"] = n }
      return e
    }
    notes.append(
      "\(state.opaque.count) region(s) in `opaqueRegions` cover real screen area and expose NO "
        + "elements at all — accessibility semantics are OFF for them, which is what a web view "
        + "(CEF / Electron / WKWebView) or a directly-rendered canvas looks like from here. This "
        + "is NOT an empty region: nothing can be read from it through this API and this command "
        + "cannot tell \"empty\" from \"unreadable\". For a web view inside a browser use "
        + "agent-in-chrome's browser_* tools; otherwise look with desktop_screenshot and act with "
        + "desktop_pointer coordinates inside the region's frame.")
  }
  if state.timedOut {
    notes.append(
      "TIMED OUT after \(budgetMs)ms with \(state.emitted) node(s) read — this app answers "
        + "accessibility calls slowly (every field is an IPC call into it), NOT necessarily "
        + "because the window is large. What is below is real and usable; what is missing is "
        + "unknown. Scope with `path` to a subtree, or raise timeout_ms if you are willing to "
        + "wait. Never read the counts here as \"that is all there is\".")
  } else if state.truncated {
    notes.append(
      "TRUNCATED at max_nodes=\(opts.maxNodes): every count below is a lower bound, and `more` on "
        + "a node says how many of its children were never opened. The answer is to scope, not to "
        + "raise the budget — read again with `path` set to the subtree you care about.")
  }
  if isChromiumApp {
    notes.append(
      "AXManualAccessibility was accepted by this app (Chromium/Electron), so its tree is being "
        + "published on request; the first read after launch can take 10-15s to fill in.")
  }
  out["stats"] = [
    "visited": state.visited, "emitted": state.emitted, "truncated": state.truncated,
    "complete": !state.truncated, "maxDepth": opts.maxDepth, "timedOut": state.timedOut,
  ]
  out["notes"] = notes
  return out
}

/// Block the MAIN thread for a while, on purpose.
///
/// The keyboard block's worst failure is invisible: if the tap's callback cannot
/// answer in time the system disables it, the user's keys quietly start landing
/// again, and every indicator still says "blocked". That is not a hypothetical —
/// it happened here the moment some directory scanning was added to a main-thread
/// timer. The only way to keep a regression test honest about it is to reproduce
/// the condition, so this exists purely to let the suite stall main and check that
/// the block survives a short stall and releases after a long one.
///
/// Gated behind an environment variable, and absent from the MCP tool surface: an
/// agent must never be able to wedge the helper's main thread.
/// tap 看见/吞掉了多少按键。**故意不经过 main** —— 这个命令存在的全部意义就是在
/// main 卡死时也能问出"那个键到底有没有进到 tap、是不是我们吞的"。经过 main 的话
/// 它在唯一需要它的时刻恰好答不上来。
func cmdTestTapDiag(_ params: [String: Any]) throws -> [String: Any] {
  guard ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_HOOKS"] == "1" else {
    throw HelperError("test hooks are not enabled")
  }
  return overlays.diagSnapshot().mapValues { $0 as Any }
}

/// 把毫秒级守卫的还回人为延后 ms，好让「用户在还回窗口里敲键」从外面能构造出来
/// （真实窗口 3–7ms，aom-hidkey 从另一个进程瞄不进去）。同样只在测试钩子下存在。
func cmdTestGuardDelay(_ params: [String: Any]) throws -> [String: Any] {
  guard ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_HOOKS"] == "1" else {
    throw HelperError("test hooks are not enabled")
  }
  let ms = max(0, min((params["ms"] as? Int) ?? 0, 2_000))
  frontGuard.testRestoreDelayMs = ms
  // hold_timeout_ms：扣住上限（0 = 回到默认）。见 HeldKeys.maxHoldS。
  let hold = max(0, min((params["hold_timeout_ms"] as? Int) ?? 0, 5_000))
  heldKeys.maxHoldS = hold > 0 ? Double(hold) / 1000.0 : HELD_KEY_MAX_HOLD_S
  return ["guardRestoreDelayMs": ms, "heldKeyMaxHoldMs": Int(heldKeys.maxHoldS * 1000)]
}

func cmdTestStallMain(_ params: [String: Any]) throws -> [String: Any] {
  guard ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_HOOKS"] == "1" else {
    throw HelperError("test hooks are not enabled")
  }
  let ms = min((params["ms"] as? Int) ?? 500, 10_000)
  DispatchQueue.main.async { usleep(UInt32(ms) * 1000) }
  return ["stallingMainFor": ms]
}

// MARK: - main loop

func handle(_ cmd: String, _ params: [String: Any]) throws -> [String: Any] {
  currentCommand = cmd  // read by noteAction, via resolveApp / refs.lookup
  currentParams = params  // read by the destructive gate, same funnel
  switch cmd {
  case "health": return cmdHealth(params)
  case "lock": return try cmdLock(params)
  case "unlock": return try cmdUnlock(params)
  case "lock_status": return cmdLockStatus(params)
  case "identify": return cmdIdentify(params)
  case "set_label": return try cmdSetLabel(params)
  case "test_stall_main": return try cmdTestStallMain(params)
  case "test_tap_diag": return try cmdTestTapDiag(params)
  case "test_guard_delay": return try cmdTestGuardDelay(params)
  case "apps": return cmdApps(params)
  case "query": return try cmdQueryUntil(params)
  case "do": return try cmdDo(params)
  case "ax": return try cmdAx(params)
  case "menu": return try cmdMenu(params)
  case "click": return try cmdClick(params)
  case "type": return try cmdType(params)
  case "type_shell": return try cmdTypeShell(params)
  case "key": return try cmdKey(params)
  case "activate": return try cmdActivate(params)
  case "open": return try cmdOpen(params)
  case "cdp_port": return try cmdCdpPort(params)
  case "quit": return try cmdQuit(params)
  case "windows": return try cmdWindows(params)
  case "overview": return try cmdOverview(params)
  case "read_window": return try cmdReadWindow(params)
  case "scroll": return try cmdScroll(params)
  case "drag": return try cmdDrag(params)
  case "click_at": return try cmdClickAt(params)
  case "script": return try cmdScript(params)
  case "stack": return try cmdStack(params)
  case "shortcuts": return try cmdShortcuts(params)
  case "shortcut_run": return try cmdShortcutRun(params)
  case "log": return try cmdLog(params)
  case "screenshot": return try cmdScreenshot(params)
  // 舞台：helper/stage.swift
  case "stage_create": return try cmdStageCreate(params)
  case "stage_status": return cmdStageStatus(params)
  case "stage_release": return try cmdStageRelease(params)
  case "stage_move": return try cmdStageMove(params)
  case "stage_pip": return try cmdStagePip(params)
  default: throw HelperError("unknown command \"\(cmd)\"")
  }
}

func emit(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj) {
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    return
  }
  // 结果里混进了 JSON 放不下的值（NaN、非字符串键……）。原来这里静默不答，server 那头要等到
  // 30–90 秒超时才知道；一句错误比一次无声的等待强。
  let fallback: [String: Any] = [
    "id": obj["id"] ?? NSNull(), "ok": false,
    "error": "helper produced a result JSON cannot encode; this is a helper bug — report the command",
  ]
  if let data = try? JSONSerialization.data(withJSONObject: fallback) {
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  }
}

setbuf(stdout, nil)
// AppKit APIs (NSWorkspace's live app list, openApplication callbacks) assume a
// serviced run loop. Keep the main thread on the run loop; read stdin on a thread.
let stdinThread = Thread {
  while let line = readLine(strippingNewline: true) {
    guard !line.isEmpty else { continue }
    guard let data = line.data(using: .utf8),
      let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let cmd = req["cmd"] as? String
    else {
      emit(["ok": false, "error": "bad request line"])
      continue
    }
    let id = req["id"] ?? NSNull()
    let params = (req["params"] as? [String: Any]) ?? [:]
    do {
      let result = try handle(cmd, params)
      emit(["id": id, "ok": true, "data": result])
    } catch let e as HelperError {
      emit(["id": id, "ok": false, "error": e.message])
    } catch {
      emit(["id": id, "ok": false, "error": "\(error)"])
    }
  }
  exit(0)  // stdin closed — parent is gone
}
stdinThread.stackSize = 4 << 20  // AX tree walks recurse; default thread stack is 512KB
stdinThread.start()

// The takeover overlay draws real windows, which needs an initialized NSApplication.
// .accessory keeps the helper out of the Dock and out of the Cmd-Tab switcher, and
// stops it from ever becoming frontmost — the overlay must never take the user's focus.
let nsApp = NSApplication.shared
nsApp.setActivationPolicy(.accessory)
overlays.start()
// 毫秒级前台守卫常驻：它只对被保护的 pid 动手，其余时间只是每 1ms 读一次前台。
frontGuard.start()
// The one fixed place that answers "what is the agent doing on my machine" —
// see StatusBarController. Installed for the helper's whole life, not just while
// something is locked: a control you have to already be in a certain state to
// find is not a control.
statusBar.install()
overlays.updateTap()  // starts the timer that publishes state and claims the panel
// Leave no ghosts: a helper that exits without clearing its state file would keep
// its windows listed in every other agent's panel forever.
// 舞台上的窗口在退出前搬回原位；显示器本身随进程消失（实测见 docs/NO-FOREGROUND-ROUTES.md）。
atexit { stage.retire(); shared.retire() }
for sig in [SIGTERM, SIGINT, SIGHUP] {
  signal(sig) { _ in
    stage.retire()
    shared.retire()
    exit(0)
  }
}
nsApp.run()
