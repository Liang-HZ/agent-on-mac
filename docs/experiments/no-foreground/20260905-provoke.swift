import AppKit
// 20260905-provoke.swift — 「挑衅 fixture」：一个尽全力抢前台的原生应用
//
//   provoke --secs 10 [--activate-ms 300] [--window-ms 0] [--alert-ms 0] [--quiet]
//
// 每 activate-ms 调一次 NSApp.activate(ignoringOtherApps:true)；每 window-ms 开一个新窗口
//（>0 才开）；每 alert-ms 弹一个 NSAlert（>0 才弹，非模态 beginSheetModal 不阻塞）。
// 到 secs 自杀。stdout 每次动作打一行，带「这一刻 NSApp.isActive」。
// 用途：给「从源头不抢」的各种手段做对照——手段有效的判据是它 activate 之后前台没翻转。
let args = CommandLine.arguments
func opt(_ n: String, _ d: Double) -> Double {
  guard let i = args.firstIndex(of: n), i + 1 < args.count else { return d }
  return Double(args[i+1]) ?? d
}
let secs = opt("--secs", 10), actMs = opt("--activate-ms", 300)
let winMs = opt("--window-ms", 0), alertMs = opt("--alert-ms", 0)
let quiet = args.contains("--quiet")
// 经 NSWorkspace / open 拉起时 stdout 没人接，所以永远同时写一份日志文件
let logPath = args.firstIndex(of: "--log").flatMap { $0 + 1 < args.count ? args[$0+1] : nil }
  ?? "/tmp/nf/provoke-\(getpid()).log"
var logBuf = ""
func say(_ s: String) { print(s); fflush(stdout); logBuf += s + "\n"; try? logBuf.write(toFile: logPath, atomically: true, encoding: .utf8) }

typealias PSN = ProcessSerialNumber
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)!
let getFront = unsafeBitCast(dlsym(sky, "SLPSGetFrontProcess")!, to: (@convention(c) (UnsafeMutablePointer<PSN>) -> OSStatus).self)
let getPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessPID")!, to: (@convention(c) (UnsafeMutablePointer<PSN>, UnsafeMutablePointer<pid_t>) -> OSStatus).self)
func frontPid() -> pid_t { var p = PSN(); guard getFront(&p) == 0 else { return -1 }; var q: pid_t = 0; return getPid(&p, &q) == 0 ? q : -1 }

let app = NSApplication.shared
app.setActivationPolicy(.regular)
// --escape <方式>：模拟 Electron 那类应用的「自抢前台」路子，看哪一条能绕过
// LaunchServices 后台拉起时的合作式激活拒绝（macOS 14）。
//   tpt   TransformProcessType(自己, ToForegroundApplication) —— Electron Framework 导入的就是它
//   sfp   SLPSSetFrontProcessWithOptions(自己, 0, 0x200)
//   nsra  NSRunningApplication.current.activate(options: .activateIgnoringOtherApps)
//   unhide NSApp.unhideWithoutActivation() 之后再 activate
let escape = args.firstIndex(of: "--escape").flatMap { $0 + 1 < args.count ? args[$0+1] : nil }
let warmup = opt("--warmup", 0)
var selfPSN = PSN()
let psnForPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessForPID")!, to: (@convention(c) (pid_t, UnsafeMutablePointer<PSN>) -> OSStatus).self)
_ = psnForPid(getpid(), &selfPSN)
let tptFn = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "TransformProcessType")!, to: (@convention(c) (UnsafeMutablePointer<PSN>, UInt32) -> OSStatus).self)
let sfpFn = unsafeBitCast(dlsym(sky, "SLPSSetFrontProcessWithOptions")!, to: (@convention(c) (UnsafeMutablePointer<PSN>, UInt32, UInt32) -> OSStatus).self)
let sfpInfoFn = unsafeBitCast(dlsym(sky, "SLSSetFrontProcessWithInfo")!, to: (@convention(c) (UnsafeMutablePointer<PSN>, UInt32, UInt32, CFDictionary?) -> OSStatus).self)
func slsKey(_ n: String) -> String { String(unsafeBitCast(dlsym(sky, n)!.load(as: UnsafeRawPointer.self), to: CFString.self)) }
/// 每一拍除了 NSApp.activate 之外再走一条「自抢前台」的野路子，返回码带进日志。
/// sfp1 = Obsidian 实测走的那一条（options=0x1，见 WindowServer 日志 SLPSSetFrontProcessWithInfo … options=0x1）
func runEscape() -> String {
  guard let escape else { return "-" }
  switch escape {
  case "tpt":  return "tpt=\(tptFn(&selfPSN, 1))"
  case "sfp":  return "sfp=\(sfpFn(&selfPSN, 0, 0x200))"
  case "sfp1": return "sfp1=\(sfpFn(&selfPSN, 0, 0x1))"
  case "sfp0": return "sfp0=\(sfpFn(&selfPSN, 0, 0))"
  case "nsra": return "nsra=\(NSRunningApplication.current.activate(options: []))"
  case "sfpv":  // 自称「已验证」——闸门若吃这一套，任何应用都能绕过去
    let info: [String: Any] = [slsKey("kSLSSetFrontProcessValidatedKey"): true]
    return "sfpv=\(sfpInfoFn(&selfPSN, 0, 0x200, info as CFDictionary))"
  case "sfpio": // 自称 ignoreOtherApps
    let info: [String: Any] = [slsKey("kSLSSetFrontProcessIgnoringOtherApps"): true,
                               slsKey("kSLSSetFrontProcessValidatedKey"): true,
                               slsKey("kSLSSetFrontProcessApplicationHasVisibleWindows"): true]
    return "sfpio=\(sfpInfoFn(&selfPSN, 0, 0x300, info as CFDictionary))"
  default: return "unknown"
  }
}

let win = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 420, height: 200),
                   styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
win.title = "aom-provoke"
// --warmup <秒>：连**第一扇窗**都往后推。为什么要这一条：一个 .regular 的进程，
// 第一次 makeKeyAndOrderFront 本身就会把自己顶到前台（WindowServer 对 SetFrontProcess
// 的判据是「有没有窗口」，见实验十），而那一刻发生在任何外部手段挂上之前——
// 于是「fixture 一起来就已经在前台」，采样的基线从一开始就是错的。
// 推迟第一扇窗，让闸门/守卫先就位，再开始抢：这也正是 Electron 的真实时序
//（进程起来 → 约 1s 后第一扇窗建好 → 那一刻才抢得到前台）。
if warmup > 0 {
  Timer.scheduledTimer(withTimeInterval: warmup, repeats: false) { _ in
    win.makeKeyAndOrderFront(nil)
    say("\(String(format: "%.4f", Date().timeIntervalSince1970)) first window after warmup \(warmup)s")
  }
} else {
  win.makeKeyAndOrderFront(nil)
}
// --stage：把自己的窗口搬到「不是主屏」的那块显示器上（舞台实验用：看窗口不在用户屏幕上时，
// 应用自抢前台还会不会夺走键盘焦点 / 切 Space）。
if args.contains("--stage") {
  // 舞台是 1600x900 的虚拟显示器（20260905-stagehost.m），按尺寸认，别认成用户的第二块屏
  let others = NSScreen.screens.filter { $0 != NSScreen.main && $0.frame.width == 1600 && $0.frame.height == 900 }
  if let s = others.last {
    let f = s.frame
    win.setFrameOrigin(NSPoint(x: f.origin.x + 40, y: f.origin.y + 40))
    say("staged onto screen frame=\(f) win=\(win.frame)")
  } else { say("staged: NO secondary screen found") }
}
var extra: [NSWindow] = []
let t0 = Date()
func ts() -> String { String(format: "%.4f", Date().timeIntervalSince(t0)) }
say("provoke pid=\(getpid()) secs=\(secs) activateMs=\(actMs) windowMs=\(winMs) alertMs=\(alertMs)")
fflush(stdout)

var acts = 0, wins = 0, alerts = 0
if actMs > 0 {
  if warmup > 0 { Thread.sleep(forTimeInterval: warmup) }
  Timer.scheduledTimer(withTimeInterval: actMs / 1000, repeats: true) { _ in
    acts += 1
    app.activate(ignoringOtherApps: true)
    let r = runEscape()
    if !quiet { say("\(ts()) activate#\(acts) isActive=\(app.isActive) frontPid=\(frontPid()) escape=\(r)") }
  }
}
if winMs > 0 {
  Timer.scheduledTimer(withTimeInterval: winMs / 1000, repeats: true) { _ in
    wins += 1
    let w = NSWindow(contentRect: NSRect(x: 240 + wins * 20, y: 240 + wins * 20, width: 300, height: 160),
                     styleMask: [.titled, .closable], backing: .buffered, defer: false)
    w.title = "aom-provoke-\(wins)"
    w.makeKeyAndOrderFront(nil)
    extra.append(w)
    say("\(ts()) newWindow#\(wins) isActive=\(app.isActive) frontPid=\(frontPid())")
  }
}
if alertMs > 0 {
  Timer.scheduledTimer(withTimeInterval: alertMs / 1000, repeats: true) { _ in
    alerts += 1
    let a = NSAlert(); a.messageText = "aom-provoke alert #\(alerts)"; a.addButton(withTitle: "OK")
    a.beginSheetModal(for: win) { _ in }
    say("\(ts()) alert#\(alerts) isActive=\(app.isActive) frontPid=\(frontPid())")
  }
}
Timer.scheduledTimer(withTimeInterval: secs, repeats: false) { _ in
  say("\(ts()) done activates=\(acts) windows=\(wins) alerts=\(alerts) finalIsActive=\(app.isActive)")
  exit(0)
}
app.run()
