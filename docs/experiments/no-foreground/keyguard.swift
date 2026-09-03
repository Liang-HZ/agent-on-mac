import AppKit
// keyguard <targetPid> <seconds> <restoreDelayMs>
// 1ms front-process watch + SLPS restore, plus a session event tap that holds the user's
// keyboard events while the target is (wrongly) front and replays them after restore.
typealias PSN = ProcessSerialNumber
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)!
let getFront = unsafeBitCast(dlsym(sky, "SLPSGetFrontProcess"), to: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus).self)
let setFront = unsafeBitCast(dlsym(sky, "SLPSSetFrontProcessWithOptions"), to: (@convention(c) (UnsafeMutablePointer<PSN>, UInt32, UInt32) -> OSStatus).self)
let getPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessPID"), to: (@convention(c) (UnsafeMutablePointer<PSN>, UnsafeMutablePointer<pid_t>) -> OSStatus).self)
let psnForPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessForPID"), to: (@convention(c) (pid_t, UnsafeMutablePointer<PSN>) -> OSStatus).self)
func frontPid() -> pid_t { var p = PSN(); _ = getFront(&p); var pid: pid_t = 0; _ = getPid(&p, &pid); return pid }

let target = pid_t(CommandLine.arguments[1])!, secs = Double(CommandLine.arguments[2])!, delayMs = Int(CommandLine.arguments[3])!
let magic: Int64 = 0x41474e54 // "AGNT": marks our own replays so the tap lets them through
let lock = NSLock(); var holding = false; var held: [CGEvent] = []
let t0 = Date(); func ts() -> String { String(format: "%.4fs", Date().timeIntervalSince(t0)) }

let mask: CGEventMask = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue) | (1 << CGEventType.flagsChanged.rawValue)
let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask, callback: { _, type, ev, _ in
  if ev.getIntegerValueField(.eventSourceUserData) == magic { return Unmanaged.passUnretained(ev) }
  lock.lock(); defer { lock.unlock() }
  if holding { held.append(ev.copy()!); print(ts(), "HELD user key type=\(type.rawValue) code=\(ev.getIntegerValueField(.keyboardEventKeycode)) held.count=\(held.count)"); return nil }
  return Unmanaged.passUnretained(ev)
}, userInfo: nil)!
CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)

DispatchQueue.global().async {
  let userApp = NSWorkspace.shared.runningApplications.first { $0.localizedName == CommandLine.arguments[4] }!
  var userPSN = PSN(); _ = psnForPid(userApp.processIdentifier, &userPSN)
  var tries = 0; while frontPid() != userApp.processIdentifier && tries < 20 { _ = setFront(&userPSN, 0, 0x200); usleep(50_000); tries += 1 }
  print("pre-state: front=\(frontPid()) after \(tries) setFront tries")
  var prev = frontPid(); var last = prev; var prevPSN = PSN(); _ = psnForPid(prev, &prevPSN)
  print("start front=\(prev) delay=\(delayMs)ms")
  while Date().timeIntervalSince(t0) < secs {
    let f = frontPid()
    if f != last {
      print(ts(), "front=\(f) \(NSRunningApplication(processIdentifier: f)?.localizedName ?? "?")")
      if f == target {
        lock.lock(); holding = true; lock.unlock()
        if delayMs > 0 { usleep(UInt32(delayMs) * 1000) }
        _ = setFront(&prevPSN, 0, 0x200)
        var spins = 0; while frontPid() != prev && spins < 500 { usleep(1000); spins += 1 }
        print(ts(), "restored to \(prev) after \(spins)ms of waiting")
        lock.lock(); let replay = Array(held); print(ts(), "held.count=\(held.count) replay.count=\(replay.count)"); held.removeAll(); holding = false; lock.unlock()
        for e in replay { e.setIntegerValueField(.eventSourceUserData, value: magic); e.post(tap: .cghidEventTap) }
        print(ts(), "REPLAYED \(replay.count) events to front=\(frontPid())")
        last = prev; continue
      } else { prev = f; _ = psnForPid(prev, &prevPSN) }
      last = f
    }
    usleep(1000)
  }
  print("done"); exit(0)
}
CFRunLoopRun()
