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
//        aom-hidkey idle                  (print seconds since the last human
//                                          input; posts nothing)
//        --expect-front <name> before any mode: refuse (exit 2, nothing posted)
//                                          unless `name` is the frontmost app
//                                          at the moment of posting
//
// `code` exists because the interesting keys for the takeover block - Escape and
// the escape-hatch combos - type no character, so a unicode-payload event cannot
// express them and their arrival cannot be observed as text.
//
// The two guards exist because a "user" event is a real keypress in the real
// world. `idle` reads the HID system state, which real input and cghidEventTap
// posts feed but CGEventPostToPid does not - so the agent's own channel can
// never make an attended machine look idle. `--expect-front` closes the gap
// between the caller's frontmost check and this post: the original incident was
// exactly that gap, an injected Escape reaching the terminal that was running
// the suite, which read it as a user interrupt and killed the run.
import AppKit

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

// --expect-front is pulled out of the argument list before mode dispatch, so it
// can prefix any mode.
var args = CommandLine.arguments
var expectFront: String? = nil
if let i = args.firstIndex(of: "--expect-front"), i + 1 < args.count {
  expectFront = args[i + 1]
  args.removeSubrange(i...i + 1)
}
let mode = args.count > 1 ? args[1] : "key"
let src = CGEventSource(stateID: .hidSystemState)

if mode == "idle" {
  print(String(format: "%.1f", secondsSinceHumanInput()))
  exit(0)
}

// The last-moment guard: confirm the app that would receive the event is the one
// the caller named. A refusal costs the caller a skip; posting into the wrong
// window costs the person their keystrokes.
if let expect = expectFront {
  let front = NSWorkspace.shared.frontmostApplication
  if front?.localizedName != expect && front?.bundleIdentifier != expect {
    print("GUARD frontmost=\(front?.localizedName ?? "none") expected=\(expect)")
    exit(2)
  }
}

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
