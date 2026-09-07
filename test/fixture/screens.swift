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
  let v = s.visibleFrame
  let did = (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
  out.append([
    "cocoa": [f.minX, f.minY, f.width, f.height],
    "global": [f.minX, H - f.minY - f.height, f.width, f.height],
    // 可见区（菜单栏与程序坞之外）的同一套坐标。"这个控件用户点得到吗"要的是它。
    "visibleGlobal": [v.minX, H - v.minY - v.height, v.width, v.height],
    "displayID": Int(did),
    // 这块屏是不是一块舞台。舞台是虚拟显示器，用户面前没有对应的屏幕——落在它上面的
    // 东西看得见（截图里）却点不着。身份判据和 helper 里的 isStageDisplay 逐字一致。
    "isStage": CGDisplayVendorNumber(did) == 0x1234 && CGDisplayModelNumber(did) == 0x5678,
    "originZero": f.origin == .zero,
  ])
}
let data = try JSONSerialization.data(withJSONObject: out)
print(String(data: data, encoding: .utf8)!)
