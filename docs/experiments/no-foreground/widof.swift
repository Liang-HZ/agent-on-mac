import CoreGraphics
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as! [[String: Any]]
for w in list where (w["kCGWindowOwnerName"] as? String) == CommandLine.arguments[1] && ((w["kCGWindowName"] as? String) ?? "").contains(CommandLine.arguments[2]) {
  let b = w["kCGWindowBounds"] as! [String: Any]; print(w["kCGWindowNumber"]!, b["X"]!, b["Y"]!, b["Width"]!, b["Height"]!); break }
