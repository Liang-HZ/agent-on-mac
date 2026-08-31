// Reads and presses the helper's floating confirmation panel the way a person
// would — through the accessibility API, the same target/action a mouse click
// drives. The panel deliberately never takes focus and has no key bindings, so
// AXPress on a named button is the closest scriptable stand-in for the one
// sanctioned way to answer it: a deliberate click on the button you meant.
//
// Usage: aom-panelpress list  <helper-pid>              — dump the panel's buttons
//        aom-panelpress text  <helper-pid>              — dump its static texts
//        aom-panelpress press <helper-pid> <button-title>
import AppKit
import ApplicationServices

let args = CommandLine.arguments
guard args.count >= 3, let pid = pid_t(args[2]) else {
  print("usage: aom-panelpress list|press <pid> [button-title]")
  exit(2)
}
let axApp = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(axApp, 3.0)

func attr(_ el: AXUIElement, _ n: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, n as CFString, &v) == .success ? v : nil
}
func kids(_ el: AXUIElement) -> [AXUIElement] {
  (attr(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}
func str(_ el: AXUIElement, _ n: String) -> String { attr(el, n) as? String ?? "" }

func buttons(in root: AXUIElement, depth: Int = 0) -> [AXUIElement] {
  guard depth < 8 else { return [] }
  var out: [AXUIElement] = []
  if str(root, kAXRoleAttribute as String) == (kAXButtonRole as String) { out.append(root) }
  for k in kids(root) { out += buttons(in: k, depth: depth + 1) }
  return out
}

let wins = (attr(axApp, kAXWindowsAttribute as String) as? [AXUIElement]) ?? []
guard
  let panel = wins.first(where: { str($0, kAXTitleAttribute as String).contains("需要你确认") })
else {
  print("NO_PANEL windows=\(wins.map { str($0, kAXTitleAttribute as String) })")
  exit(1)
}
func texts(in root: AXUIElement, depth: Int = 0) -> [String] {
  guard depth < 8 else { return [] }
  var out: [String] = []
  if str(root, kAXRoleAttribute as String) == (kAXStaticTextRole as String) {
    let v = (attr(root, kAXValueAttribute as String) as? String) ?? ""
    out.append(v.isEmpty ? str(root, kAXTitleAttribute as String) : v)
  }
  for k in kids(root) { out += texts(in: k, depth: depth + 1) }
  return out
}
let btns = buttons(in: panel)
if args[1] == "text" {
  print("texts:" + texts(in: panel).joined(separator: "|").replacingOccurrences(of: "\n", with: "⏎"))
  exit(0)
}
if args[1] == "list" {
  print("buttons:" + btns.map { str($0, kAXTitleAttribute as String) }.joined(separator: "|"))
  exit(0)
}
guard args.count >= 4 else { print("missing button title"); exit(2) }
guard let hit = btns.first(where: { str($0, kAXTitleAttribute as String) == args[3] }) else {
  print("NOT_FOUND buttons=\(btns.map { str($0, kAXTitleAttribute as String) })")
  exit(1)
}
let err = AXUIElementPerformAction(hit, kAXPressAction as CFString)
print(err == .success ? "PRESSED \(args[3])" : "PRESS_FAILED \(err.rawValue)")
exit(err == .success ? 0 : 1)
