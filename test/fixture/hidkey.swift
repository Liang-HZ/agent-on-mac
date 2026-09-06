// Plays the part of the USER's hardware: posts input the way a real keyboard or
// mouse does — session HID events, not CGEventPostToPid. test/takeover.mjs needs
// this because the agent-control block is only meaningful if it stops this channel
// while leaving the agent's own (postToPid / AX) channel working, and nothing in
// the project itself can produce a user-path event.
//
// Usage: aom-hidkey key <char>            (a character, via unicode payload)
//        aom-hidkey code <keycode> [mods] (a raw key, e.g. 53 = Escape;
//                                          mods: comma list of cmd,shift,alt,ctrl)
//        aom-hidkey click <x> <y>         (screen coords, top-left origin)
//        aom-hidkey bump                  (a lone Shift: refreshes the "the user
//                                          just moved" clock, types nothing)
//        aom-hidkey nudge                 (a mouseMoved to where the cursor
//                                          already is: same clock, 0 px, no key)
//        aom-hidkey burst <n>             (n lone Shifts back to back, one process)
//        aom-hidkey useridle              (same, but discounting events WE posted
//                                          — see InjectMarker; posts nothing)
//        aom-hidkey idle                  (print seconds since the last human
//                                          input; posts nothing)
//        aom-hidkey front                 (WindowServer 与 NSWorkspace 两个口径下的
//                                          前台各是谁；posts nothing)
//        --expect-front <name> before any mode: refuse (exit 2, nothing posted)
//                                          unless `name` is the frontmost app
//                                          at the moment of posting; after
//                                          posting, re-read the front and exit 3
//                                          (RETARGET) if it is no longer `name`
//        --trace <path>        append the 1ms front sequence around the post
//                              (guard check → post → read-back) to that file
//
// `code` exists because the interesting keys for the takeover block - Escape and
// the escape-hatch combos - type no character, so a unicode-payload event cannot
// express them and their arrival cannot be observed as text.
//
// The two guards exist because a "user" event is a real keypress in the real
// world. `idle` reads the HID system state, which real input and cghidEventTap
// posts feed but CGEventPostToPid does not - so the agent's own channel can
// never make an attended machine look idle. `--expect-front` narrows the gap
// between the caller's frontmost check and this post: the original incident was
// exactly that gap, an injected Escape reaching the terminal that was running
// the suite, which read it as a user interrupt and killed the run.
//
// 「缩小」，不是「关上」。`.cghidEventTap` 是会话级的：没有「把用户路径的事件投给某个
// 进程」这种写法（`CGEventPostToPid` 是 agent 通道，用它就不再是在测用户通道了）。所以
// 派送目标由 WindowServer 在 post 之后决定，护栏够不着那一刻。剩下的两件事是**问对人**
// 和**看得见**：护栏问 WindowServer（`SLPSGetFrontProcess`，就是给事件盖
// `eventTargetUnixProcessID` 的那一方），投完再回读一次前台，不对就以 3 退出让调用方重投。
import AppKit

/// ── 「扣掉自己注入之后的空闲」的另一半（helper/main.swift 的 InjectMarker）──
///
/// 这个二进制投的是**真实事件类型**的 HID 事件，和一只真手在计数器里分不出来。
/// 于是上一个套件在这里打的键，会让下一个套件的空闲门槛以为「人回来了」，整段用例
/// 静默不跑（实测：连续跑 intercept 严格隔轮跳过 8/8）。
///
/// helper 用一份跨进程的记录把两者分开；这里是同一份记录的另一个写者与读者。
/// 逻辑必须和 helper 里那段**逐字一致**（两个二进制各自编译，没有共享代码的编译点）：
///   inputAt = now − hidSeconds
///   inputAt > at + 0.25 → 这个事件不是我们投的 → humanAt = inputAt
///   否则                 → humanAt 沿用上一次的值
/// 路径固定在 home 下，不跟 AGENT_ON_MAC_STATE_DIR 走 —— 要解决的正是跨套件（而套件
/// 会隔离自己的状态目录）的串味。
enum InjectMarker {
  static let url: URL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent(".agent-on-mac").appendingPathComponent("last-inject.json")

  static func read() -> (at: Date, humanAt: Date)? {
    guard let data = try? Data(contentsOf: url),
      let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let at = o["at"] as? Double, let human = o["humanAt"] as? Double
    else { return nil }
    return (Date(timeIntervalSince1970: at), Date(timeIntervalSince1970: human))
  }

  static func humanLastInput(hidSeconds: Double) -> Date {
    let inputAt = Date().addingTimeInterval(-hidSeconds)
    let prev = read()
    guard let at = prev?.at else { return inputAt }
    if inputAt > at.addingTimeInterval(0.25) { return inputAt }
    return prev?.humanAt ?? inputAt
  }

  /// 投递之前调用一次，投完再调一次（把 at 推到这一串事件的末尾）。
  static func fold() {
    let now = Date()
    let humanAt = humanLastInput(hidSeconds: secondsSinceHumanInput())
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

/// Seconds since the person last touched keyboard or mouse.
func secondsSinceHumanInput() -> CFTimeInterval {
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

/// ── 「谁在前台」问谁 ──────────────────────────────────────────────────
///
/// `NSWorkspace.shared.frontmostApplication` 是一份**通知驱动的缓存**：它的值由
/// `NSWorkspaceDidActivateApplicationNotification` 更新，而通知要 run loop 转起来才收得到。
/// 这个二进制从启动到投递全程不转 run loop，所以它读到的是**进程启动那一刻**的快照
/// ——`--expect-front` 于是在回答一个几十毫秒之前的问题。
///
/// `SLPSGetFrontProcess` 直接问 WindowServer，也就是**决定这一发事件派给谁的那一方**。
/// 同一个进程里两者可以给出不同答案；护栏要的是后者。
typealias PSN = ProcessSerialNumber
private let skylight = dlopen(
  "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
private let getFrontPSN: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus)? =
  dlsym(skylight, "SLPSGetFrontProcess").map {
    unsafeBitCast($0, to: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus).self)
  }
private let psnToPid: (@convention(c) (UnsafeMutablePointer<PSN>, UnsafeMutablePointer<pid_t>) -> OSStatus)? =
  dlsym(dlopen(nil, RTLD_NOW), "GetProcessPID").map {
    unsafeBitCast($0, to: (@convention(c) (UnsafeMutablePointer<PSN>, UnsafeMutablePointer<pid_t>) -> OSStatus).self)
  }

/// WindowServer 此刻认的前台进程 pid。拿不到（符号没了、调用失败）返回 -1，调用方
/// 必须把 -1 当作「问不出来」而不是「不是它」——问不出来时退回 NSWorkspace。
func frontPid() -> pid_t {
  guard let getFrontPSN, let psnToPid else { return -1 }
  var psn = PSN()
  guard getFrontPSN(&psn) == 0 else { return -1 }
  var pid: pid_t = 0
  return psnToPid(&psn, &pid) == 0 ? pid : -1
}

/// 名字→pid 的解析只做一次（NSRunningApplication 的枚举是一次 IPC，不能放进 1ms 采样）。
func pidsNamed(_ name: String) -> Set<pid_t> {
  var out = Set<pid_t>()
  for a in NSWorkspace.shared.runningApplications
  where a.localizedName == name || a.bundleIdentifier == name {
    out.insert(a.processIdentifier)
  }
  return out
}

// --expect-front is pulled out of the argument list before mode dispatch, so it
// can prefix any mode.
//
// --trace <path> 记下「护栏检查 → 投递 → 投递之后」这一段里 WindowServer 认的前台
// 序列（后台线程 1ms 采样，只记变化）。只在取证时加，正式跑测不带。
var args = CommandLine.arguments
var expectFront: String? = nil
if let i = args.firstIndex(of: "--expect-front"), i + 1 < args.count {
  expectFront = args[i + 1]
  args.removeSubrange(i...i + 1)
}
var tracePath: String? = nil
if let i = args.firstIndex(of: "--trace"), i + 1 < args.count {
  tracePath = args[i + 1]
  args.removeSubrange(i...i + 1)
}
let mode = args.count > 1 ? args[1] : "key"
let src = CGEventSource(stateID: .hidSystemState)

if mode == "idle" {
  print(String(format: "%.1f", secondsSinceHumanInput()))
  exit(0)
}

// 谁在前台，两个口径各说一遍。posts nothing。
// `ws` 是 WindowServer 的答案（决定派送的那一方），`ns` 是 NSWorkspace 的缓存。
// 两者不一致就是护栏的那道缝，这一行是它唯一的直接读数。
if mode == "front" {
  let ws = frontPid()
  let wsName = ws >= 0 ? (NSRunningApplication(processIdentifier: ws)?.localizedName ?? "pid\(ws)") : "?"
  let ns = NSWorkspace.shared.frontmostApplication
  print("ws=\(ws) \(wsName) ns=\(ns?.processIdentifier ?? -1) \(ns?.localizedName ?? "none")")
  exit(0)
}

// 扣掉「我们自己投的」之后，人有多久没动了。posts nothing。
if mode == "useridle" {
  let human = InjectMarker.humanLastInput(hidSeconds: secondsSinceHumanInput())
  print(String(format: "%.1f", Date().timeIntervalSince(human)))
  exit(0)
}

/// 取证用的 1ms 前台采样器。只在 `--trace <path>` 下开。
///
/// 后台线程每 1ms 问一次 WindowServer 认的前台 pid，只记**变化**；主线程在关键节点
/// 打标记。要回答的问题只有一个：护栏检查通过之后、事件真的投出去之前，前台有没有
/// 翻过——如果有，是谁翻的、翻在哪一毫秒。
final class FrontTrace {
  static let shared = FrontTrace()
  private let lock = NSLock()
  private var lines: [String] = []
  private let t0 = Date()
  var path: String? = nil

  private func put(_ s: String) {
    lock.lock()
    lines.append(s)
    lock.unlock()
  }
  func mark(_ what: String) {
    guard path != nil else { return }
    put(String(format: "%.4f MARK %@ ws=%d", Date().timeIntervalSince(t0), what, frontPid()))
  }
  func start() {
    guard path != nil else { return }
    Thread.detachNewThread {
      var last: pid_t = -9
      while Date().timeIntervalSince(self.t0) < 3.0 {
        let f = frontPid()
        if f != last {
          self.put(String(format: "%.4f SAMPLE ws=%d", Date().timeIntervalSince(self.t0), f))
          last = f
        }
        usleep(1000)
      }
    }
  }
  func flush() {
    guard let path else { return }
    lock.lock()
    let body = lines.joined(separator: "\n") + "\n"
    lock.unlock()
    if let h = FileHandle(forWritingAtPath: path) {
      h.seekToEndOfFile()
      h.write(Data(body.utf8))
      try? h.close()
    } else {
      try? body.write(toFile: path, atomically: false, encoding: .utf8)
    }
  }
}
FrontTrace.shared.path = tracePath
FrontTrace.shared.start()
atexit { FrontTrace.shared.flush() }

// The last-moment guard: confirm the app that would receive the event is the one
// the caller named. A refusal costs the caller a skip; posting into the wrong
// window costs the person their keystrokes.
//
// **问的是 WindowServer，不是 NSWorkspace。** 见 frontPid() 上面那段：NSWorkspace 的
// frontmostApplication 是通知驱动的缓存，而这个进程从头到尾不转 run loop，读到的是
// 进程启动那一刻的快照。派送给谁由 WindowServer 决定，护栏就得问它。
// `AOM_HIDKEY_GUARD=ns` 把护栏切回旧的 NSWorkspace 口径 —— 只为做 A/B 留着。
let guardSource = ProcessInfo.processInfo.environment["AOM_HIDKEY_GUARD"] ?? "ws"
var expectPids = Set<pid_t>()
if let expect = expectFront {
  let ns = NSWorkspace.shared.frontmostApplication
  let nsMatch = ns?.localizedName == expect || ns?.bundleIdentifier == expect
  expectPids = pidsNamed(expect)
  let ws = guardSource == "ns" ? -1 : frontPid()
  let wsName = ws >= 0 ? (NSRunningApplication(processIdentifier: ws)?.localizedName ?? "pid\(ws)") : "?"
  // ws < 0 = 问不出来（符号没了 / 调用失败），那时才退回 NSWorkspace 的答案。
  // expectPids 为空 = 进程表里没有这个名字（快照也可能是旧的），同样退回名字比对。
  let ok: Bool
  if ws >= 0 && !expectPids.isEmpty {
    ok = expectPids.contains(ws)
  } else if ws >= 0 {
    ok = wsName == expect
  } else {
    ok = nsMatch
  }
  FrontTrace.shared.mark("CHECK ok=\(ok) ws=\(ws) wsName=\(wsName) ns=\(ns?.localizedName ?? "none")")
  if !ok {
    print("GUARD frontmost=\(wsName) ns=\(ns?.localizedName ?? "none") expected=\(expect)")
    exit(2)
  }
}

// 从这里往下每一条路都会往 HID 流投事件。投之前先把「此刻看到的这个事件是谁的」
// 结论折进共享记录 —— 一旦投出去，就再也分不出上一个事件是人还是我们了。
FrontTrace.shared.mark("FOLD-BEGIN")
InjectMarker.fold()
FrontTrace.shared.mark("FOLD-END")
// 投完再折一次（不改 humanAt，只把 at 推到这一串事件的末尾）：一次 click 要 100ms 才
// 投完，读侧的 0.25s 缓冲只够覆盖投递滞后，不够覆盖一整串。
atexit { InjectMarker.fold() }

// 只为把"人刚动过"的时钟顶到 0，不输入任何东西。
//
// 原来调用方用的是 `key 0`（见 test/focus.mjs），它会把一个字符 "0" 敲进**投递那一刻的
// 前台窗口**——跑测时那通常是人正在用的应用，等于往别人的输入框里乱按。
// flagsChanged 同样被 secondsSinceHumanInput() 计为人的输入（见上面的类型表），而单独
// 一个 Shift 不产生字符、不触发任何快捷键，所以拿它顶时钟是无副作用的等价物。
if mode == "bump" {
  for down in [true, false] {
    let ev = CGEvent(keyboardEventSource: src, virtualKey: 56, keyDown: down)  // 56 = Shift
    ev?.flags = down ? .maskShift : []
    ev?.post(tap: .cghidEventTap)
    usleep(20_000)
  }
  usleep(60_000)  // post 是异步的，早退会丢事件
  exit(0)
}

// 比 `bump` 还轻的一档：把光标"移动"到它此刻已经在的那个点。
//
// 为什么需要它：闸门（FrontGate）的边界 3 是「用户 1.2s 内动过硬件就整张撤掉」，要验它
// 就得让 `.hidSystemState` 的时钟归零。`bump` 用的是一个孤立的 Shift——不产生字符、
// 不触发快捷键，但它**仍然是一个真键**，会送进用户此刻的前台应用（本机记忆里有一条：
// 跑测泄露的 Escape 打到了 Claude 桌面端）。mouseMoved 连键都不是。
//
// 实测（/tmp/hidprobe，2026-09-05 15:29）：投这一个事件之后 `.hidSystemState` 从 1589.5s
// 变成 **0.110s**（对照组不投是 1586.5s），而光标坐标一前一后都是 (960.0, 540.0)——
// **0 px 位移**。代价只有「光标下的控件可能亮一下 hover」。
if mode == "nudge" {
  let loc = NSEvent.mouseLocation  // AppKit 左下原点
  let h = CGDisplayBounds(CGMainDisplayID()).height
  let pt = CGPoint(x: loc.x, y: h - loc.y)  // CGEvent 左上原点
  let ev = CGEvent(
    mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)
  ev?.post(tap: .cghidEventTap)
  usleep(60_000)  // post 是异步的，早退会丢事件
  exit(0)
}

// 一串键，一个进程里投完。
//
// 为什么不能用 `bump` 循环：每发一次要起一个进程（实测 50–80ms），而要验的那个窗口
// （扣住—重放的还回窗口）只有一两百毫秒——进程启动就把窗口吃光了。这里一次投 n 个
// flagsChanged（成对的 Shift 按下/抬起，n 向上取偶数，绝不留一个按住的修饰键），
// 间隔 1ms，用来对 HeldKeys 的**条数上限**直接取样：塞满上限，多的该被丢弃计数。
//
// 仍然是 Shift：不产生字符、不触发任何快捷键。而且这一串本来就该被托管 tap 全部
// 吞掉（扣住），一个都不会落进任何窗口。
if mode == "burst", args.count >= 3, let n = Int(args[2]) {
  let pairs = max(1, (n + 1) / 2)
  for _ in 0..<pairs {
    for down in [true, false] {
      let ev = CGEvent(keyboardEventSource: src, virtualKey: 56, keyDown: down)
      ev?.flags = down ? .maskShift : []
      ev?.post(tap: .cghidEventTap)
      usleep(1_000)
    }
  }
  usleep(60_000)  // post 是异步的，早退会丢事件
  print(pairs * 2)
  exit(0)
}

if mode == "click", args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) {
  let pt = CGPoint(x: x, y: y)
  CGWarpMouseCursorPosition(pt)
  usleep(60_000)
  for type in [CGEventType.leftMouseDown, .leftMouseUp] {
    let ev = CGEvent(
      mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: .left)
    ev?.setIntegerValueField(.mouseEventClickState, value: 1)
    ev?.post(tap: .cghidEventTap)
    usleep(40_000)
  }
} else if mode == "code", args.count >= 3, let code = UInt16(args[2]) {
  FrontTrace.shared.mark("POST-BEGIN")
  var flags: CGEventFlags = []
  var modKeys: [CGKeyCode] = []
  for m in (args.count > 3 ? args[3] : "").split(separator: ",") {
    switch m {
    case "cmd": flags.insert(.maskCommand); modKeys.append(55)
    case "shift": flags.insert(.maskShift); modKeys.append(56)
    case "alt": flags.insert(.maskAlternate); modKeys.append(58)
    case "ctrl": flags.insert(.maskControl); modKeys.append(59)
    default: break
    }
  }
  // Menu key equivalents are dispatched from the real modifier key events, not
  // from flags stamped on the keystroke — the helper's own injectKey has the same
  // note. A poster that only set flags could not press Cmd-N at all, which would
  // make an assertion about Cmd-N being blocked meaningless.
  var acc: CGEventFlags = []
  for mk in modKeys {
    acc.insert(
      mk == 55 ? .maskCommand : mk == 56 ? .maskShift : mk == 58 ? .maskAlternate : .maskControl)
    let ev = CGEvent(keyboardEventSource: src, virtualKey: mk, keyDown: true)
    ev?.flags = acc
    ev?.post(tap: .cghidEventTap)
    usleep(15_000)
  }
  for down in [true, false] {
    let ev = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(code), keyDown: down)
    ev?.flags = flags
    ev?.post(tap: .cghidEventTap)
    usleep(25_000)
  }
  for mk in modKeys.reversed() {
    acc.remove(
      mk == 55 ? .maskCommand : mk == 56 ? .maskShift : mk == 58 ? .maskAlternate : .maskControl)
    let ev = CGEvent(keyboardEventSource: src, virtualKey: mk, keyDown: false)
    ev?.flags = acc
    ev?.post(tap: .cghidEventTap)
    usleep(15_000)
  }
  FrontTrace.shared.mark("POST-END")
} else {
  let char = args.count > 2 ? args[2] : "Z"
  for down in [true, false] {
    guard let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down) else {
      continue
    }
    let units = Array(char.utf16)
    ev.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    ev.post(tap: .cghidEventTap)
    usleep(20_000)
  }
  // 发完再停一下才退出。post 是异步的：进程一退，事件有时就没了 —— 实测 30 次快速
  // 注入（间隔 30ms）里有 10 次既没进 session tap 也没进应用，间隔 200ms 时 20/20
  // 全到。这个丢失让 test/tapstall.mjs 里"发一个键看它有没有落地"的断言变成抽奖，
  // 长期约三分之一的跑红在"键丢了"上，而不是红在被测的性质上。
  usleep(60_000)
}

// ── 投完回读：这一发真的落在我们说的那个应用里吗 ────────────────────────
//
// 护栏只能保证「按下投递按钮的那一微秒前台是对的」。事件从 `post` 到 WindowServer
// 决定派给谁之间还有一段，而**这一段关不上**——`.cghidEventTap` 是会话级的，没有
// 「投给某个进程」的用户路径写法（那条路 `CGEventPostToPid` 正是 agent 通道，用它就
// 不再是在测用户通道了）。
//
// 关不上就得**看得见**：投完立刻再问一次 WindowServer。前台已经不是我们说的那个了，
// 就以 3 退出并把现场打出来。调用方（`postUserEvent`）据此重投，上限由它掌握。
// 退出码分工：2 = 什么都没投（护栏拒了），3 = 投了但派送目标可能不对。
if let expect = expectFront, mode != "idle", mode != "useridle" {
  let ws = frontPid()
  let wsName = ws >= 0 ? (NSRunningApplication(processIdentifier: ws)?.localizedName ?? "pid\(ws)") : "?"
  let stillOurs = ws < 0 || (expectPids.isEmpty ? wsName == expect : expectPids.contains(ws))
  FrontTrace.shared.mark("VERIFY stillOurs=\(stillOurs) ws=\(ws) wsName=\(wsName)")
  if !stillOurs {
    print("RETARGET frontmost=\(wsName) expected=\(expect)")
    exit(3)
  }
}
