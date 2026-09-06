// NSWorkspace 的 frontmostApplication 在一个**不转 run loop** 的进程里，是活的还是冻的。
//
// 为什么问这个：`aom-hidkey --expect-front` 原来就是这么查前台的，而这个二进制从启动到
// 投递全程不转 run loop。如果那个属性的值靠激活通知更新，它在这里就永远停在第一次取到的
// 那个快照上——护栏于是在回答一个过时的问题，而事件派给谁由 WindowServer 说了算。
//
//   nswatch <秒数>       每 20ms 打一行：ws（SLPSGetFrontProcess）/ ns（NSWorkspace）
//                        全程**不进 run loop**
//   nswatch <秒数> loop  同上，但每次读之前把 run loop 转一下（对照组）
//
// 判读：外面有人切前台时，ws 一定跟着变。ns 也跟着变 = 活的；ns 一直不动 = 冻的。
import AppKit

typealias PSN = ProcessSerialNumber
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)!
let getFront = unsafeBitCast(dlsym(sky, "SLPSGetFrontProcess")!, to: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus).self)
let getPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessPID")!, to: (@convention(c) (UnsafeMutablePointer<PSN>, UnsafeMutablePointer<pid_t>) -> OSStatus).self)
func wsFront() -> pid_t { var p = PSN(); guard getFront(&p) == 0 else { return -1 }; var q: pid_t = 0; return getPid(&p, &q) == 0 ? q : -1 }

let secs = Double(CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "3") ?? 3
let spin = CommandLine.arguments.contains("loop")
let t0 = Date()
// 第一次碰 NSWorkspace.shared 是有代价的（框架初始化 + 一次 IPC）；把它单独计时，
// 因为护栏的那道缝正好有这么宽。
let tPre = Date()
_ = NSWorkspace.shared
let initMs = Date().timeIntervalSince(tPre) * 1000
print(String(format: "# NSWorkspace.shared 首次访问 %.1f ms · spin=%@", initMs, spin ? "yes" : "no"))
var lastWs: pid_t = -9, lastNs: pid_t = -9
while Date().timeIntervalSince(t0) < secs {
  if spin { RunLoop.current.run(until: Date().addingTimeInterval(0.001)) }
  let w = wsFront()
  let n = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
  if w != lastWs || n != lastNs {
    print(String(format: "%.3f ws=%d ns=%d%@", Date().timeIntervalSince(t0), w, n, w == n ? "" : "   <-- 不一致"))
    lastWs = w; lastNs = n
  }
  usleep(20_000)
}
print("# done")
