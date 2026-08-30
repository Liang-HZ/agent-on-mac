// Reads and drives the helper's menu bar panel the way a person would.
//
// Status items are invisible to CGWindowList, so the only way to see one — or to
// press something inside it — is the accessibility API, via the owning process's
// AXExtrasMenuBar. test/takeover.mjs uses this to assert that the panel lists the
// right apps in the right states and that its buttons actually work; without it
// the panel would be the one part of the takeover story with no coverage.
//
// Usage: aom-menubar list  <helper-pid>
//        aom-menubar press <helper-pid> <row-substring|-> <item-substring>
import AppKit
import ApplicationServices

let args = CommandLine.arguments
guard args.count >= 3, let pid = pid_t(args[2]) else {
  print("usage: aom-menubar list|press <pid> [row] [item]")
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
func title(_ el: AXUIElement) -> String { attr(el, kAXTitleAttribute as String) as? String ?? "" }

func closeMenu() {
  let src = CGEventSource(stateID: .hidSystemState)
  for down in [true, false] {
    CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: down)?.post(tap: .cghidEventTap)
    usleep(20_000)
  }
}

guard let extras = attr(axApp, "AXExtrasMenuBar"),
  let statusItem = kids(extras as! AXUIElement).first
else {
  print("NO_STATUS_ITEM")
  exit(1)
}

// The badge is readable without opening anything — it is the at-a-glance answer.
if args[1] == "badge" {
  print("badge:\(title(statusItem))")
  exit(0)
}

// Start from a closed menu. A menu left open by a previous invocation swallows
// the press that is meant to open ours, and the item lookup then fails against a
// stale tree — which showed up as an intermittent NOT_FOUND.
closeMenu()
usleep(300_000)
AXUIElementPerformAction(statusItem, kAXPressAction as CFString)
usleep(700_000)

func find(_ root: AXUIElement, _ needle: String, depth: Int = 0) -> AXUIElement? {
  if depth > 4 { return nil }
  for c in kids(root) {
    if title(c).contains(needle) { return c }
    if let hit = find(c, needle, depth: depth + 1) { return hit }
  }
  return nil
}

if args[1] == "list" {
  func dump(_ el: AXUIElement, _ indent: String, _ depth: Int) {
    if depth > 3 { return }
    for c in kids(el) {
      let t = title(c)
      if !t.isEmpty { print("\(indent)\(t.replacingOccurrences(of: "\n", with: " ⏎ "))") }
      dump(c, indent + "  ", depth + 1)
    }
  }
  dump(statusItem, "", 0)
  closeMenu()
  exit(0)
}

if args[1] == "press", args.count >= 5 {
  let rowNeedle = args[3]
  let itemNeedle = args[4]
  var target: AXUIElement?
  if rowNeedle == "-" {
    target = find(statusItem, itemNeedle)
  } else if let row = find(statusItem, rowNeedle) {
    // Opening a submenu is asynchronous, so poll for the item instead of pressing
    // once and hoping the tree has caught up.
    AXUIElementPerformAction(row, kAXPressAction as CFString)
    for _ in 0..<10 {
      usleep(200_000)
      if let hit = find(row, itemNeedle) {
        target = hit
        break
      }
    }
  }
  if let t = target {
    AXUIElementPerformAction(t, kAXPressAction as CFString)
    print("pressed:\(title(t))")
    exit(0)
  }
  print("NOT_FOUND row=\(rowNeedle) item=\(itemNeedle)")
  closeMenu()
  exit(1)
}

closeMenu()
print("bad arguments")
exit(2)
