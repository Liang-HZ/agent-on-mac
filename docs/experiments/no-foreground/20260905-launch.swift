import AppKit
// 20260905-launch.swift — NSWorkspace.openApplication 的开关矩阵 + 可选的「首次激活预防」
//
//   launch <app 路径> [开关…]
//     --activates            OpenConfiguration.activates = true（默认 false）
//     --hides                .hides = true（启动即隐藏）
//     --hidesOthers          .hidesOthers = true
//     --newInstance          .createsNewApplicationInstance = true
//     --prompt               .promptsUserIfNeeded = true
//     --noRecent             .addsToRecentItems = false
//     --allowRunning         .allowsRunningApplicationSubstitution = true（默认 true，写出来是为了能关）
//     --noSubst              .allowsRunningApplicationSubstitution = false
//     --env K=V              追加到 .environment（可多次）
//     --arg X                追加到 .arguments（可多次）
//     --prevent SEC          启动**前**调 SLSSetFrontProcessWithInfo(当前前台 psn, 0, 0x200,
//                            {firstActivationPreventionDuration: SEC[, targetBundleID: BID]})
//     --preventBid BID       给上面的 dict 加 targetBundleID
//     --preventOpts 0x200    覆盖 options
//     --wait SEC             拉起后驻留多久再退出（默认 0，立即退）
//   打印：pid、启动耗时、prevent 的返回值。
typealias PSN = ProcessSerialNumber
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)!
let selfH = dlopen(nil, RTLD_NOW)
let pidToPsn = unsafeBitCast(dlsym(selfH, "GetProcessForPID")!, to: (@convention(c) (pid_t, UnsafeMutablePointer<PSN>) -> OSStatus).self)
let setFrontInfo = unsafeBitCast(dlsym(sky, "SLSSetFrontProcessWithInfo")!, to: (@convention(c) (UnsafeMutablePointer<PSN>, UInt32, UInt32, CFDictionary?) -> OSStatus).self)
func key(_ n: String) -> String { String(unsafeBitCast(dlsym(sky, n)!.load(as: UnsafeRawPointer.self), to: CFString.self)) }

var a = CommandLine.arguments
let path = a[1]
func has(_ f: String) -> Bool { a.contains(f) }
func val(_ f: String) -> String? { a.firstIndex(of: f).flatMap { $0 + 1 < a.count ? a[$0+1] : nil } }
func vals(_ f: String) -> [String] {
  var out: [String] = []
  for (i, x) in a.enumerated() where x == f && i + 1 < a.count { out.append(a[i+1]) }
  return out
}

var preventRc: OSStatus? = nil
if let s = val("--prevent"), let secs = Double(s) {
  let front = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? getpid()
  var psn = PSN(); _ = pidToPsn(front, &psn)
  var info: [String: Any] = [key("kSLSSetFrontProcessFirstActivationPreventionDuration"): secs]
  if let bid = val("--preventBid") { info[key("kSLSSetFrontProcessActivationTokenTargetBundleID")] = bid }
  let opts = UInt32(val("--preventOpts").flatMap { UInt32($0.hasPrefix("0x") ? String($0.dropFirst(2)) : $0, radix: $0.hasPrefix("0x") ? 16 : 10) } ?? 0x200)
  preventRc = setFrontInfo(&psn, 0, opts, info as CFDictionary)
  print("prevent front=\(front) opts=0x\(String(opts, radix: 16)) info=\(info) -> \(preventRc!)")
}

let cfg = NSWorkspace.OpenConfiguration()
cfg.activates = has("--activates")
cfg.hides = has("--hides")
cfg.hidesOthers = has("--hidesOthers")
cfg.createsNewApplicationInstance = has("--newInstance")
cfg.promptsUserIfNeeded = has("--prompt")
cfg.addsToRecentItems = !has("--noRecent")
if has("--noSubst") { cfg.allowsRunningApplicationSubstitution = false }
var env: [String: String] = [:]
for kv in vals("--env") { let p = kv.split(separator: "=", maxSplits: 1); if p.count == 2 { env[String(p[0])] = String(p[1]) } }
if !env.isEmpty { cfg.environment = env }
let extraArgs = vals("--arg")
if !extraArgs.isEmpty { cfg.arguments = extraArgs }

print("config activates=\(cfg.activates) hides=\(cfg.hides) hidesOthers=\(cfg.hidesOthers) newInstance=\(cfg.createsNewApplicationInstance) prompts=\(cfg.promptsUserIfNeeded) recents=\(cfg.addsToRecentItems) subst=\(cfg.allowsRunningApplicationSubstitution) env=\(env) args=\(extraArgs)")
let t0 = Date()
let sem = DispatchSemaphore(value: 0)
var out: NSRunningApplication?
var err: Error?
NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: path), configuration: cfg) { app, e in
  out = app; err = e; sem.signal()
}
_ = sem.wait(timeout: .now() + 20)
let ms = Date().timeIntervalSince(t0) * 1000
if let err { print("ERROR \(err)"); exit(1) }
guard let app = out else { print("TIMEOUT"); exit(1) }
print(String(format: "launched pid=%d %@ in %.0f ms", app.processIdentifier, app.localizedName ?? "?", ms))
if let w = val("--wait"), let s = Double(w) { Thread.sleep(forTimeInterval: s) }
