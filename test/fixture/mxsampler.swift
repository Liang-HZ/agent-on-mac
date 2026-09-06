// aom-mx-sampler — 矩阵跑测期间在旁边看着的采样器。
//
// 每 1ms 问三件事，只在变化时打一行（带 epoch 毫秒，测试脚本按时间把变化归到某一格）：
//   F <epochMs> <pid> <name>   前台进程变了（问 SkyLight 的 SLPSGetFrontProcess，
//                              而不是 NSWorkspace——后者看不见 accessory 应用，也慢一拍）
//   S <epochMs> <space>        用户所在的 Space 变了（不还回前台时，全屏用户会被甩出来）
//   C <epochMs> <x> <y>        鼠标光标动了（事件记录通道不该动它；HID 回落才动）
//
// 只看不动：不还前台、不拦事件。还回是 helper 里守卫的事，这里要测的是守卫的结果。
// 用法：aom-mx-sampler <最多跑几秒>；SIGTERM 也会让它打完 END 再退。
import AppKit

let secs = Double(CommandLine.arguments.dropFirst().first ?? "600") ?? 600
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)!
typealias PSN = ProcessSerialNumber
typealias GetFrontT = @convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus
typealias PidT = @convention(c) (UnsafeMutablePointer<PSN>, UnsafeMutablePointer<pid_t>) -> OSStatus
typealias SpaceT = @convention(c) (Int32) -> UInt64
let getFront = unsafeBitCast(dlsym(sky, "_SLPSGetFrontProcess"), to: GetFrontT.self)
let getPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessPID"), to: PidT.self)
let mainConn = unsafeBitCast(dlsym(sky, "SLSMainConnectionID"), to: (@convention(c) () -> Int32).self)()
let activeSpace = unsafeBitCast(dlsym(sky, "SLSGetActiveSpace"), to: SpaceT.self)

func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
func frontPid() -> pid_t {
  var p = PSN()
  _ = getFront(&p)
  var pid: pid_t = 0
  _ = getPid(&p, &pid)
  return pid
}
/// 名字按 pid 现查。NSRunningApplication 在进程启停密集时会对活着的进程返回 nil
/// （本机记忆里那一格），所以查不到就退回 proc_pidpath 的 basename，而不是打 "?"。
func nameOf(_ pid: pid_t) -> String {
  if let n = NSRunningApplication(processIdentifier: pid)?.localizedName { return n }
  var buf = [CChar](repeating: 0, count: 4096)
  if proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 {
    return (String(cString: buf) as NSString).lastPathComponent
  }
  return "pid\(pid)"
}

var running = true
signal(SIGTERM, SIG_IGN)
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
term.setEventHandler { running = false }
term.resume()
signal(SIGINT, SIG_IGN)
let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
intr.setEventHandler { running = false }
intr.resume()

var lastPid = frontPid()
var lastSpace = activeSpace(mainConn)
var lastCursor = NSEvent.mouseLocation
print("START \(nowMs()) \(lastPid) \(nameOf(lastPid)) space=\(lastSpace) cursor=\(Int(lastCursor.x)),\(Int(lastCursor.y))")
fflush(stdout)

let t0 = Date()
while running && Date().timeIntervalSince(t0) < secs {
  let f = frontPid()
  if f != lastPid {
    print("F \(nowMs()) \(f) \(nameOf(f))")
    fflush(stdout)
    lastPid = f
  }
  let sp = activeSpace(mainConn)
  if sp != lastSpace {
    print("S \(nowMs()) \(sp)")
    fflush(stdout)
    lastSpace = sp
  }
  let c = NSEvent.mouseLocation
  if abs(c.x - lastCursor.x) > 0.5 || abs(c.y - lastCursor.y) > 0.5 {
    print("C \(nowMs()) \(Int(c.x)) \(Int(c.y))")
    fflush(stdout)
    lastCursor = c
  }
  usleep(1000)
}
print("END \(nowMs()) \(lastPid) \(nameOf(lastPid))")
fflush(stdout)
