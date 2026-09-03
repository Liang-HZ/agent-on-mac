import AppKit
// samples frontmost app every 100ms for N seconds, prints transitions
let secs = Double(CommandLine.arguments.dropFirst().first ?? "10") ?? 10
var last = ""
let start = Date()
var n = 0
while Date().timeIntervalSince(start) < secs {
  let f = NSWorkspace.shared.frontmostApplication?.localizedName ?? "?"
  n += 1
  if f != last { print(String(format: "%.2fs front=%@", Date().timeIntervalSince(start), f)); fflush(stdout); last = f }
  RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
print("samples=\(n) done, final front=\(last)")
