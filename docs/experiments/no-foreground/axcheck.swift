import AppKit
for name in CommandLine.arguments.dropFirst() {
  guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: name).first ?? NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == name }) else { print(name, "not running"); continue }
  let el = AXUIElementCreateApplication(app.processIdentifier); var v: CFTypeRef?
  let e = AXUIElementCopyAttributeValue(el, kAXWindowsAttribute as CFString, &v)
  print(name, app.processIdentifier, "err=\(e.rawValue)", "windows=\((v as? [AXUIElement])?.count ?? -1)")
}
