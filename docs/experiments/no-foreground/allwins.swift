import CoreGraphics
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as! [[String: Any]]
for w in list where (w["kCGWindowOwnerName"] as? String) == CommandLine.arguments[1] { print(w["kCGWindowNumber"]!, w["kCGWindowLayer"]!, w["kCGWindowIsOnscreen"] ?? "off", w["kCGWindowAlpha"]!, w["kCGWindowBounds"]!, w["kCGWindowName"] ?? "") }
