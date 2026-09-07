// 往一个屏幕点投一发真的鼠标点击，三条通道各一档，用来判「点不动」卡在哪一层。
//
//   aom-clickprobe pid <pid> <x> <y> [right|scroll|move]   CGEventPostToPid（不动光标）
//   aom-clickprobe hid <x> <y>                             会话级（cghidEventTap，动光标，用完还原）
//   aom-clickprobe tap <x> <y>                             会话级（cgSessionEventTap，同上）
//
// 坐标是 CG 屏幕坐标（左上原点）。投完打一行 JSON：投了什么、光标原位与还原耗时。
import AppKit

let a = CommandLine.arguments
func die(_ s: String) -> Never { print(s); exit(2) }
// cursor：只把此刻的光标位置打出来，什么都不投。断言「转发不动光标」要的就是它。
if a.count >= 2, a[1] == "cursor" {
  let p = CGEvent(source: nil)?.location ?? .zero
  print(String(data: try! JSONSerialization.data(withJSONObject: ["at": [p.x, p.y]]), encoding: .utf8)!)
  exit(0)
}
guard a.count >= 4 else { die("usage: aom-clickprobe pid <pid> <x> <y> | hid <x> <y> | tap <x> <y> | cursor") }

func out(_ d: [String: Any]) {
  print(String(data: try! JSONSerialization.data(withJSONObject: d), encoding: .utf8)!)
}

let mode = a[1]
var pid: pid_t = 0
var x = 0.0, y = 0.0
var kind = "left"
if mode == "pid" {
  guard a.count >= 5, let p = pid_t(a[2]), let px = Double(a[3]), let py = Double(a[4]) else {
    die("usage: aom-clickprobe pid <pid> <x> <y>")
  }
  pid = p; x = px; y = py
  if a.count >= 6 { kind = a[5] }
} else {
  guard let px = Double(a[2]), let py = Double(a[3]) else { die("bad x/y") }
  x = px; y = py
  if a.count >= 5 { kind = a[4] }
}
let pt = CGPoint(x: x, y: y)
let src = CGEventSource(stateID: .hidSystemState)

func mk(_ type: CGEventType, _ btn: CGMouseButton) -> CGEvent? {
  let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: btn)
  e?.setIntegerValueField(.mouseEventClickState, value: 1)
  return e
}

var evs: [CGEvent] = []
switch kind {
case "right":
  evs = [mk(.rightMouseDown, .right), mk(.rightMouseUp, .right)].compactMap { $0 }
case "move":
  evs = [mk(.mouseMoved, .left)].compactMap { $0 }
case "scroll":
  if let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 1, wheel1: -40, wheel2: 0, wheel3: 0) {
    e.location = pt
    evs = [e]
  }
case "sdrag":
  // 分步拖：AppKit 的窗口缩放/拖动是一个跟踪循环，两三发事件它只当成一次微动。
  // 按 24 步插值、每步 12ms，和一只手的速度同量级。
  guard let tx = Double(a[a.count - 2]), let ty = Double(a[a.count - 1]) else { die("sdrag needs to-x to-y") }
  let to = CGPoint(x: tx, y: ty)
  func sv(_ t: CGEventType, _ at: CGPoint) -> CGEvent? {
    let e = CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: at, mouseButton: .left)
    e?.setIntegerValueField(.mouseEventClickState, value: 1)
    return e
  }
  var seq: [CGEvent] = [sv(.mouseMoved, pt), sv(.leftMouseDown, pt)].compactMap { $0 }
  let steps = 24
  var prev = pt
  for i in 1...steps {
    let f = Double(i) / Double(steps)
    let at = CGPoint(x: pt.x + (to.x - pt.x) * f, y: pt.y + (to.y - pt.y) * f)
    if let e = sv(.leftMouseDragged, at) {
      // AppKit 的窗口拖动/缩放跟踪循环按 delta 走，不按绝对坐标。合成事件的
      // deltaX/deltaY 默认是 0，于是一整段拖拽在它眼里等于原地不动。
      e.setDoubleValueField(.mouseEventDeltaX, value: at.x - prev.x)
      e.setDoubleValueField(.mouseEventDeltaY, value: at.y - prev.y)
      seq.append(e)
    }
    prev = at
  }
  if let e = sv(.leftMouseUp, to) {
    e.setDoubleValueField(.mouseEventDeltaX, value: 0)
    e.setDoubleValueField(.mouseEventDeltaY, value: 0)
    seq.append(e)
  }
  evs = seq
case "drag":
  // 按下、拖到 to、抬起。用来验「这扇窗此刻收不收得到鼠标」而不改变任何状态。
  guard let tx = Double(a[a.count - 2]), let ty = Double(a[a.count - 1]) else { die("drag needs to-x to-y") }
  let to = CGPoint(x: tx, y: ty)
  func mv(_ t: CGEventType, _ at: CGPoint) -> CGEvent? {
    let e = CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: at, mouseButton: .left)
    e?.setIntegerValueField(.mouseEventClickState, value: 1)
    return e
  }
  evs = [mv(.mouseMoved, pt), mv(.leftMouseDown, pt), mv(.leftMouseDragged, to), mv(.leftMouseDragged, to),
         mv(.leftMouseUp, to)].compactMap { $0 }
default:
  evs = [mk(.mouseMoved, .left), mk(.leftMouseDown, .left), mk(.leftMouseUp, .left)].compactMap { $0 }
}

/// ── 会话级投递之前/之后要折进那份共享的注入记录 ────────────────────────────
///
/// 这个二进制的 `hid`/`tap` 两档投的是**真实事件类型**的 HID 事件，在空闲计数器里和
/// 一只真手分不出来。不折进记录的话，它自己打的每一发点击都会让紧接着的
/// `aom-hidkey useridle` 以为「人回来了」，于是同一套件里靠空闲门槛守着的下一段
/// 静默跳过——实测：pipinput 第一次跑，转发那一段全绿之后，「点接管按钮」那一段
/// 因为自己刚投的点击而被判成「有人在用机器」跳掉。
///
/// 逻辑与 `test/fixture/hidkey.swift` 的 InjectMarker、helper 的同名段**逐字一致**：
///   inputAt = now − hidSeconds
///   inputAt > at + 0.25 → 不是我们投的 → humanAt = inputAt
///   否则                 → humanAt 沿用上一次的值
/// 路径同样固定在 home 下，不跟 AGENT_ON_MAC_STATE_DIR 走。
enum InjectMarker {
  static let url: URL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent(".agent-on-mac").appendingPathComponent("last-inject.json")

  static func secondsSinceHumanInput() -> CFTimeInterval {
    let types: [CGEventType] = [
      .keyDown, .keyUp, .flagsChanged,
      .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
      .otherMouseDown, .otherMouseUp,
      .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
      .scrollWheel,
    ]
    return types
      .compactMap { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }
      .min() ?? 0
  }

  static func read() -> (at: Date, humanAt: Date)? {
    guard let data = try? Data(contentsOf: url),
      let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let at = o["at"] as? Double, let human = o["humanAt"] as? Double
    else { return nil }
    return (Date(timeIntervalSince1970: at), Date(timeIntervalSince1970: human))
  }

  static func fold() {
    let now = Date()
    let inputAt = Date().addingTimeInterval(-secondsSinceHumanInput())
    let prev = read()
    var humanAt = inputAt
    if let at = prev?.at, !(inputAt > at.addingTimeInterval(0.25)) {
      humanAt = prev?.humanAt ?? inputAt
    }
    let payload: [String: Any] = [
      "at": now.timeIntervalSince1970, "humanAt": humanAt.timeIntervalSince1970,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    try? FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700])
    try? data.write(to: url)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }
}

let t0 = Date()
var restoreMs = -1.0
var home: CGPoint? = nil
if mode == "pid" {
  for e in evs { e.postToPid(pid) }
} else {
  let tapLoc: CGEventTapLocation = mode == "hid" ? .cghidEventTap : .cgSessionEventTap
  home = CGEvent(source: nil)?.location
  InjectMarker.fold()  // 投之前折一次
  for e in evs {
    e.post(tap: tapLoc)
    usleep(12_000)
  }
  InjectMarker.fold()  // 投完再折一次，把 at 推到这一串的末尾
  if let h = home {
    let t1 = Date()
    CGWarpMouseCursorPosition(h)
    CGAssociateMouseAndMouseCursorPosition(1)
    restoreMs = Date().timeIntervalSince(t1) * 1000
  }
}
out([
  "mode": mode, "kind": kind, "at": [x, y], "pid": Int(pid), "events": evs.count,
  "postMs": Int(Date().timeIntervalSince(t0) * 1000),
  "cursorHome": home.map { [$0.x, $0.y] } ?? [],
  "cursorRestoreMs": restoreMs,
])
