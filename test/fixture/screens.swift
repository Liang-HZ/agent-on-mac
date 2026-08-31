// Print the display layout as JSON, one object per screen:
//   cocoa  — NSScreen.frame (bottom-left origin, y-up)
//   global — the same rect in the CG/AX frame (top-left origin, y-down), i.e.
//            the coordinate system every desktop_* tool speaks
// The test process has no AX trust and node cannot ask AppKit, so this tiny
// binary is the suite's only way to know where the second display actually is.
import AppKit
let H = (NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main)?
  .frame.height ?? 0
var out: [[String: Any]] = []
for s in NSScreen.screens {
  let f = s.frame
  out.append([
    "cocoa": [f.minX, f.minY, f.width, f.height],
    "global": [f.minX, H - f.minY - f.height, f.width, f.height],
    "originZero": f.origin == .zero,
  ])
}
let data = try JSONSerialization.data(withJSONObject: out)
print(String(data: data, encoding: .utf8)!)
