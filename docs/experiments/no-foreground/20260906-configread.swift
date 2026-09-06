// 20260906-configread.swift — 「每条命令读一次 config.json 值不值得加缓存」的量。
//
// 对照的是同一条命令路径上**必然发生**的一次 AX 往返（跨进程 Mach 消息）。
// 用法：swift 20260906-configread.swift <配置路径> [目标 pid]
//   目标 pid 省略时用前台应用。
import AppKit
import ApplicationServices

let args = CommandLine.arguments
let path = args.count > 1 ? args[1] : NSHomeDirectory() + "/.agent-on-mac/config.json"
let url = URL(fileURLWithPath: path)

/// 产品里 configAppConsent 的那三步：读文件、解析 JSON、取三个字段。
@inline(never) func readConfigOnce() {
  guard let data = try? Data(contentsOf: url),
    let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
    let ac = root["app_consent"] as? [String: Any]
  else { return }
  _ = (ac["mode"] as? String) ?? "ask"
  _ = ((ac["allow"] as? [Any]) ?? []).compactMap { $0 as? String }
  _ = ((ac["deny"] as? [Any]) ?? []).compactMap { $0 as? String }
}

func stats(_ xs: [Double]) -> String {
  let s = xs.sorted()
  func pct(_ p: Double) -> Double { s[min(s.count - 1, Int(Double(s.count) * p))] }
  return String(
    format: "n=%d 中位 %.1f µs  p90 %.1f µs  最大 %.1f µs", s.count, pct(0.5), pct(0.9), s.last!)
}

let N = 2000
var cfg: [Double] = []
for _ in 0..<N {
  let t = DispatchTime.now().uptimeNanoseconds
  readConfigOnce()
  cfg.append(Double(DispatchTime.now().uptimeNanoseconds - t) / 1000.0)
}
print("config.json 读一次（\((try? Data(contentsOf: url))?.count ?? -1) 字节）: \(stats(cfg))")

var pid: pid_t = args.count > 2 ? (pid_t(args[2]) ?? 0) : 0
if pid == 0 { pid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0 }
guard pid > 0 else { print("no target pid"); exit(1) }
let axApp = AXUIElementCreateApplication(pid)
var ax: [Double] = []
for _ in 0..<200 {
  var v: CFTypeRef?
  let t = DispatchTime.now().uptimeNanoseconds
  _ = AXUIElementCopyAttributeValue(axApp, kAXRoleAttribute as CFString, &v)
  ax.append(Double(DispatchTime.now().uptimeNanoseconds - t) / 1000.0)
}
print("AX 往返一次（pid \(pid) 的 AXRole）: \(stats(ax))")

// 第三个量：一条**真实命令**在 AX 上花的钱。取前台应用的第一扇窗，按产品的做法
// （kAXChildren + 每个孩子一次多属性批读）走一层，报总耗时和节点数。
var winsRef: CFTypeRef?
AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef)
if let wins = winsRef as? [AXUIElement], let w = wins.first {
  let attrs = ["AXRole", "AXSubrole", "AXTitle", "AXValue", "AXPosition", "AXSize", "AXEnabled"]
  let t = DispatchTime.now().uptimeNanoseconds
  var kids: CFTypeRef?
  AXUIElementCopyAttributeValue(w, kAXChildrenAttribute as CFString, &kids)
  let children = (kids as? [AXUIElement]) ?? []
  for c in children {
    var out: CFArray?
    AXUIElementCopyMultipleAttributeValues(c, attrs as CFArray, AXCopyMultipleAttributeOptions(), &out)
  }
  let us = Double(DispatchTime.now().uptimeNanoseconds - t) / 1000.0
  print(String(format: "一层走查（1 次 AXWindows + %d 个孩子各一次 7 属性批读）: %.0f µs",
               children.count, us))
}
