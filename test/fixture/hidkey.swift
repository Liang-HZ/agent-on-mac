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
//
// `code` exists because the interesting keys for the takeover block — Escape and
// the escape-hatch combos — type no character, so a unicode-payload event cannot
// express them and their arrival cannot be observed as text.
import AppKit

let args = CommandLine.arguments
let mode = args.count > 1 ? args[1] : "key"
let src = CGEventSource(stateID: .hidSystemState)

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
}
