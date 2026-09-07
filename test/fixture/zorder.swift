// Prints the on-screen windows front-to-back, one "owner x,y,w,h pid" per line.
//
// test/takeover.mjs uses it to assert where the takeover overlay sits in the
// stacking order. That placement is the difference between "the agent marks the
// window it is driving" and "the agent paints over whatever you are doing": the
// overlay must sit directly above the window it covers and below the app the
// user is actually using. Nothing in the MCP surface can see this — it is a
// property of the window server, so the test has to ask the window server.
import AppKit

let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
for w in infos {
  guard ((w[kCGWindowLayer as String] as? Int) ?? 1) == 0 else { continue }
  let owner = w[kCGWindowOwnerName as String] as? String ?? "?"
  let pid = (w[kCGWindowOwnerPID as String] as? Int) ?? 0
  let b = w[kCGWindowBounds as String] as? [String: CGFloat] ?? [:]
  // pid 在**行尾**：所有按 `^owner ` 前缀判断的调用方一个都不用改，而需要区分
  // 「哪一个 axd」的调用方有了唯一的判据。这台机器上常常同时有好几个 agent 会话，
  // 每个都有自己的 helper，而它们全都叫 axd——按名字判断会把别人的覆盖层算进来。
  print(
    "\(owner) \(Int(b["X"] ?? 0)),\(Int(b["Y"] ?? 0)),\(Int(b["Width"] ?? 0)),\(Int(b["Height"] ?? 0)) \(pid)"
  )
}
