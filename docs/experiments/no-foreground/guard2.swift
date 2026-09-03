import AppKit
// guard <targetPid> <seconds> [mode: slps|nsra|none]
// Watches WindowServer front process at 1ms; when target takes front, restores previous front immediately.
typealias PSN = ProcessSerialNumber
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)!
typealias GetFrontT = @convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus
typealias SetFrontT = @convention(c) (UnsafeMutablePointer<PSN>, UInt32, UInt32) -> OSStatus
typealias PidT = @convention(c) (UnsafeMutablePointer<PSN>, UnsafeMutablePointer<pid_t>) -> OSStatus
let getFront = unsafeBitCast(dlsym(sky, "_SLPSGetFrontProcess"), to: GetFrontT.self)
let setFront = unsafeBitCast(dlsym(sky, "_SLPSSetFrontProcessWithOptions"), to: SetFrontT.self)
let getPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessPID"), to: PidT.self)
typealias PsnForPidT = @convention(c) (pid_t, UnsafeMutablePointer<PSN>) -> OSStatus
let psnForPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessForPID"), to: PsnForPidT.self)

typealias SpaceT = @convention(c) (Int32) -> UInt64
let mainConn = unsafeBitCast(dlsym(sky, "SLSMainConnectionID"), to: (@convention(c) () -> Int32).self)()
let activeSpace = unsafeBitCast(dlsym(sky, "SLSGetActiveSpace"), to: SpaceT.self)
var lastSpace = activeSpace(mainConn)
let target = pid_t(CommandLine.arguments[1])!
let secs = Double(CommandLine.arguments[2])!
let mode = CommandLine.arguments.count > 3 ? CommandLine.arguments[3] : "slps"
func frontPid() -> pid_t { var p = PSN(); _ = getFront(&p); var pid: pid_t = 0; _ = getPid(&p, &pid); return pid }
let t0 = Date()
var prev = frontPid(); var last = prev
var prevPSN = PSN(); _ = psnForPid(prev, &prevPSN)
print(String(format: "start front=%d (%@) mode=%@", prev, NSRunningApplication(processIdentifier: prev)?.localizedName ?? "?", mode))
var restores = 0
while Date().timeIntervalSince(t0) < secs {
  let sp = activeSpace(mainConn); if sp != lastSpace { print(String(format: "%.4fs SPACE %llu -> %llu", Date().timeIntervalSince(t0), lastSpace, sp)); lastSpace = sp }
  let f = frontPid()
  if f != last {
    let t = Date().timeIntervalSince(t0)
    print(String(format: "%.4fs front=%d %@", t, f, NSRunningApplication(processIdentifier: f)?.localizedName ?? "?"))
    if f == target && mode != "none" {
      if mode == "slps" { let e = setFront(&prevPSN, 0, 0x200); print(String(format: "  restore via SLPS -> %d", e)) }
      else { NSRunningApplication(processIdentifier: prev)?.activate(options: []); print("  restore via NSRunningApplication") }
      restores += 1
    } else if f != target { prev = f; _ = psnForPid(prev, &prevPSN) }
    last = f
  }
  usleep(1000)
}
print("done restores=\(restores) final front=\(frontPid())")
