import AppKit
let app = NSWorkspace.shared.runningApplications.first { $0.localizedName == CommandLine.arguments[1] }!
let el = AXUIElementCreateApplication(app.processIdentifier)
var w: CFTypeRef?; let e1 = AXUIElementCopyAttributeValue(el, kAXFocusedWindowAttribute as CFString, &w)
var t: CFTypeRef?; if e1 == .success { AXUIElementCopyAttributeValue(w as! AXUIElement, kAXTitleAttribute as CFString, &t) }
var u: CFTypeRef?; let e2 = AXUIElementCopyAttributeValue(el, kAXFocusedUIElementAttribute as CFString, &u)
var role: CFTypeRef?; if e2 == .success { AXUIElementCopyAttributeValue(u as! AXUIElement, kAXRoleAttribute as CFString, &role) }
var fr: CFTypeRef?; AXUIElementCopyAttributeValue(el, kAXFrontmostAttribute as CFString, &fr)
print(CommandLine.arguments[1], "frontmost=\(fr ?? "?" as CFTypeRef) focusedWindow err=\(e1.rawValue) title=\(t as? String ?? "?") focusedElement err=\(e2.rawValue) role=\(role as? String ?? "?")")
