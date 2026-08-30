// Prints the on-screen windows front-to-back, one "owner x,y,w,h" per line.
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
  let b = w[kCGWindowBounds as String] as? [String: CGFloat] ?? [:]
  print(
    "\(owner) \(Int(b["X"] ?? 0)),\(Int(b["Y"] ?? 0)),\(Int(b["Width"] ?? 0)),\(Int(b["Height"] ?? 0))"
  )
}
