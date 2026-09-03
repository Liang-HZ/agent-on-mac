import AppKit
let secs = Double(CommandLine.arguments[1])!; let t0 = Date()
let mask: CGEventMask = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue) | (1 << CGEventType.flagsChanged.rawValue)
let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, ev, _ in
  print(String(format: "%.4fs", Date().timeIntervalSince(t0)), "LISTEN type=\(type.rawValue) code=\(ev.getIntegerValueField(.keyboardEventKeycode)) userData=\(ev.getIntegerValueField(.eventSourceUserData)) front=\(NSWorkspace.shared.frontmostApplication?.localizedName ?? "?")"); return Unmanaged.passUnretained(ev) }, userInfo: nil)!
CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes); CGEvent.tapEnable(tap: tap, enable: true)
DispatchQueue.global().asyncAfter(deadline: .now() + secs) { exit(0) }; CFRunLoopRun()
