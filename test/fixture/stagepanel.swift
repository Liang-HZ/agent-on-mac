// 画中画面板的几何与控件，按 AX 读出来，给套件用真实鼠标去点。
//
//   aom-stagepanel dump <helper-pid>              面板与每个控件的 CG 屏幕矩形（JSON）
//   aom-stagepanel resize <helper-pid> <w> <h>    把面板改成这么大（AXSize），用来复现「拉大之后」
//   aom-stagepanel press <helper-pid> <title>     AXPress 某个按钮（对照组：不经鼠标）
//
// 坐标一律 CG（左上原点），和 helper 的 pip.frame、clickprobe 的入参同一套。
import AppKit
import ApplicationServices

let a = CommandLine.arguments
guard a.count >= 3, let pid = pid_t(a[2]) else {
  print("usage: aom-stagepanel dump|resize|press <helper-pid> [...]")
  exit(2)
}
let axApp = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(axApp, 3.0)

func attr(_ el: AXUIElement, _ n: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, n as CFString, &v) == .success ? v : nil
}
func str(_ el: AXUIElement, _ n: String) -> String { attr(el, n) as? String ?? "" }
func kids(_ el: AXUIElement) -> [AXUIElement] {
  (attr(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}
func rect(_ el: AXUIElement) -> [Double]? {
  guard let pv = attr(el, kAXPositionAttribute as String),
    let sv = attr(el, kAXSizeAttribute as String)
  else { return nil }
  var p = CGPoint.zero, s = CGSize.zero
  AXValueGetValue(pv as! AXValue, .cgPoint, &p)
  AXValueGetValue(sv as! AXValue, .cgSize, &s)
  return [p.x, p.y, s.width, s.height]
}

let wins = (attr(axApp, kAXWindowsAttribute as String) as? [AXUIElement]) ?? []
let titles = wins.map { str($0, kAXTitleAttribute as String) }
guard let panel = wins.first(where: { str($0, kAXTitleAttribute as String).hasPrefix("舞台") })
else {
  print(#"{"error":"no_stage_panel","windows":\#(titles)}"#.replacingOccurrences(of: "\\#", with: ""))
  print("windows=\(titles)")
  exit(1)
}

func walk(_ el: AXUIElement, _ depth: Int, _ out: inout [[String: Any]]) {
  guard depth < 8 else { return }
  let role = str(el, kAXRoleAttribute as String)
  var d: [String: Any] = ["role": role, "depth": depth]
  let t = str(el, kAXTitleAttribute as String)
  if !t.isEmpty { d["title"] = t }
  let lbl = str(el, "AXDescription")
  if !lbl.isEmpty { d["desc"] = lbl }
  if let r = rect(el) { d["rect"] = r }
  out.append(d)
  for k in kids(el) { walk(k, depth + 1, &out) }
}

switch a[1] {
case "dump":
  var nodes: [[String: Any]] = []
  walk(panel, 0, &nodes)
  let j: [String: Any] = ["panel": rect(panel) as Any, "title": str(panel, kAXTitleAttribute as String),
                          "nodes": nodes]
  print(String(data: try! JSONSerialization.data(withJSONObject: j), encoding: .utf8)!)
case "resize":
  guard a.count >= 5, let w = Double(a[3]), let h = Double(a[4]) else { exit(2) }
  var s = CGSize(width: w, height: h)
  let v = AXValueCreate(.cgSize, &s)!
  let e = AXUIElementSetAttributeValue(panel, kAXSizeAttribute as CFString, v)
  print("resize -> \(e.rawValue) now=\(rect(panel) ?? [])")
  exit(e == .success ? 0 : 1)
case "press":
  guard a.count >= 4 else { exit(2) }
  var found: AXUIElement? = nil
  func find(_ el: AXUIElement, _ d: Int) {
    guard d < 8, found == nil else { return }
    if str(el, kAXRoleAttribute as String) == (kAXButtonRole as String),
      str(el, kAXTitleAttribute as String).contains(a[3]) { found = el; return }
    for k in kids(el) { find(k, d + 1) }
  }
  find(panel, 0)
  guard let b = found else { print("NO_BUTTON"); exit(1) }
  let e = AXUIElementPerformAction(b, kAXPressAction as CFString)
  print("press -> \(e.rawValue)")
  exit(e == .success ? 0 : 1)
default:
  exit(2)
}
