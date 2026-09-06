import AppKit
// 20260905-fsample.swift — 1ms 前台/键盘焦点/Space/光标采样器
//
//   fsample <seconds> [--baseline <pid>] [--tag <name>]
//
// 每 1ms 读四样：
//   front  = SLPSGetFrontProcess        （WindowServer 认的前台进程）
//   keyfoc = SLPSGetKeyFocusProcess     （键盘焦点归谁——舞台实验要的就是这一列）
//   space  = SLSGetActiveSpace          （用户被切 Space 会在这里露出来）
//   mouse  = NSEvent.mouseLocation      （光标位移）
// 打印每一次变化，退出时给汇总：离开 baseline 的次数、每次停留 ms、最长停留、
// Space 切换次数、光标最大位移。baseline 默认取启动那一刻的前台 pid。
typealias PSN = ProcessSerialNumber
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)!
let selfH = dlopen(nil, RTLD_NOW)
func sym(_ h: UnsafeMutableRawPointer?, _ n: String) -> UnsafeMutableRawPointer? { dlsym(h, n) }
let getFront = unsafeBitCast(sym(sky, "SLPSGetFrontProcess")!, to: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus).self)
let getKeyFocus: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus)? =
  sym(sky, "SLPSGetKeyFocusProcess").map { unsafeBitCast($0, to: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus).self) }
let getPid = unsafeBitCast(sym(selfH, "GetProcessPID")!, to: (@convention(c) (UnsafeMutablePointer<PSN>, UnsafeMutablePointer<pid_t>) -> OSStatus).self)
let mainConn = unsafeBitCast(sym(sky, "SLSMainConnectionID")!, to: (@convention(c) () -> Int32).self)()
let activeSpace = unsafeBitCast(sym(sky, "SLSGetActiveSpace")!, to: (@convention(c) (Int32) -> UInt64).self)

func pidOf(_ f: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus)?) -> pid_t {
  guard let f else { return -2 }
  var p = PSN(); guard f(&p) == 0 else { return -1 }
  var pid: pid_t = 0; return getPid(&p, &pid) == 0 ? pid : -1
}
var names: [pid_t: String] = [:]
func name(_ pid: pid_t) -> String {
  if let n = names[pid] { return n }
  let n = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "pid\(pid)"
  names[pid] = n; return n
}

let secs = Double(CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "10") ?? 10
var baseline: pid_t = -1
var tag = "fsample"
var i = 2
while i < CommandLine.arguments.count {
  if CommandLine.arguments[i] == "--baseline", i + 1 < CommandLine.arguments.count { baseline = pid_t(CommandLine.arguments[i+1]) ?? -1; i += 2 }
  else if CommandLine.arguments[i] == "--tag", i + 1 < CommandLine.arguments.count { tag = CommandLine.arguments[i+1]; i += 2 }
  else { i += 1 }
}
let t0 = Date()
func ts() -> Double { Date().timeIntervalSince(t0) }
var lastFront = pidOf(getFront)
if baseline < 0 { baseline = lastFront }
var lastKey = pidOf(getKeyFocus)
var lastSpace = activeSpace(mainConn)
let mouse0 = NSEvent.mouseLocation
var maxMouse = 0.0
var samples = 0, spaceFlips = 0, leaves = 0, totalAway = 0.0, maxDwell = 0.0
var awaySince: Double? = lastFront == baseline ? nil : 0
var keyLeaves = 0, totalKeyAway = 0.0
var keyAwaySince: Double? = lastKey == baseline ? nil : 0
print("# \(tag) baseline=\(baseline) \(name(baseline)) space=\(lastSpace) keyfocus=\(lastKey) \(name(lastKey))")
print(String(format: "%.4f START front=%d %@", 0.0, lastFront, name(lastFront)))
while ts() < secs {
  samples += 1
  let f = pidOf(getFront)
  if f != lastFront {
    let t = ts()
    print(String(format: "%.4f front %d %@ -> %d %@", t, lastFront, name(lastFront), f, name(f)))
    if lastFront == baseline && f != baseline { leaves += 1; awaySince = t }
    if f == baseline, let s = awaySince { let d = t - s; totalAway += d; maxDwell = max(maxDwell, d); awaySince = nil
      print(String(format: "%.4f   ^ away for %.1f ms", t, d * 1000)) }
    lastFront = f
  }
  let k = pidOf(getKeyFocus)
  if k != lastKey {
    let t = ts()
    print(String(format: "%.4f keyfocus %d %@ -> %d %@", t, lastKey, name(lastKey), k, name(k)))
    if lastKey == baseline && k != baseline { keyLeaves += 1; keyAwaySince = t }
    if k == baseline, let s = keyAwaySince { totalKeyAway += t - s; keyAwaySince = nil }
    lastKey = k
  }
  let sp = activeSpace(mainConn)
  if sp != lastSpace { spaceFlips += 1; print(String(format: "%.4f SPACE %llu -> %llu", ts(), lastSpace, sp)); lastSpace = sp }
  if samples % 50 == 0 {
    let m = NSEvent.mouseLocation
    maxMouse = max(maxMouse, hypot(m.x - mouse0.x, m.y - mouse0.y))
  }
  usleep(1000)
}
if let s = awaySince { let d = ts() - s; totalAway += d; maxDwell = max(maxDwell, d) }
if let s = keyAwaySince { totalKeyAway += ts() - s }
print(String(format: "# SUMMARY %@ samples=%d frontLeaves=%d awayTotalMs=%.1f maxDwellMs=%.1f keyFocusLeaves=%d keyAwayTotalMs=%.1f spaceFlips=%d cursorMaxPx=%.1f finalFront=%@",
  tag, samples, leaves, totalAway * 1000, maxDwell * 1000, keyLeaves, totalKeyAway * 1000, spaceFlips, maxMouse, name(lastFront)))
