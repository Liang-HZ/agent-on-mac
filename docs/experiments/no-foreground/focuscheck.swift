import AppKit
let sys = AXUIElementCreateSystemWide()
var v: CFTypeRef?
let e1 = AXUIElementCopyAttributeValue(sys, kAXFocusedApplicationAttribute as CFString, &v)
var pid: pid_t = 0; if e1 == .success, let a = v { AXUIElementGetPid(a as! AXUIElement, &pid) }
var u: CFTypeRef?; let e2 = AXUIElementCopyAttributeValue(sys, kAXFocusedUIElementAttribute as CFString, &u)
var role: CFTypeRef?; var upid: pid_t = 0
if e2 == .success, let el = u { AXUIElementGetPid(el as! AXUIElement, &upid); AXUIElementCopyAttributeValue(el as! AXUIElement, kAXRoleAttribute as CFString, &role) }
print("AXFocusedApplication err=\(e1.rawValue) pid=\(pid) \(NSRunningApplication(processIdentifier: pid)?.localizedName ?? "?") | AXFocusedUIElement err=\(e2.rawValue) pid=\(upid) role=\(role as? String ?? "?")")
