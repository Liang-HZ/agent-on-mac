// aom-warp —— 把真光标放到某处，或沿一条直线一步步挪过去。
// 只给实验用（docs/TODO.md「事件记录拖标题栏搬窗」那条的对照组 C）：要回答的是
// 「窗口服务器的拖窗到底跟的是我们投的事件，还是硬件光标」，而那只能靠真的挪一次光标。
//   aom-warp get                       打印当前位置 "x,y"
//   aom-warp <x> <y>                   放过去
//   aom-warp path <x1,y1> <x2,y2> <步数> <每步毫秒>
import CoreGraphics
import Foundation
let a = Array(CommandLine.arguments.dropFirst())
func loc() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }
if a.first == "get" { let p = loc(); print("\(Int(p.x)),\(Int(p.y))"); exit(0) }
if a.first == "path", a.count >= 5 {
  let s = a[1].split(separator: ",").compactMap { Double($0) }
  let e = a[2].split(separator: ",").compactMap { Double($0) }
  let steps = max(1, Int(a[3]) ?? 8), ms = UInt32((Int(a[4]) ?? 12) * 1000)
  guard s.count == 2, e.count == 2 else { exit(2) }
  CGWarpMouseCursorPosition(CGPoint(x: s[0], y: s[1]))
  for i in 1...steps {
    let t = Double(i) / Double(steps)
    CGWarpMouseCursorPosition(CGPoint(x: s[0] + (e[0] - s[0]) * t, y: s[1] + (e[1] - s[1]) * t))
    usleep(ms)
  }
  // 保持在终点，直到被收掉：拖拽期间光标必须一直在那儿。
  while true { CGWarpMouseCursorPosition(CGPoint(x: e[0], y: e[1])); usleep(20_000) }
}
if a.count >= 2, let x = Double(a[0]), let y = Double(a[1]) {
  CGWarpMouseCursorPosition(CGPoint(x: x, y: y)); exit(0)
}
FileHandle.standardError.write(Data("aom-warp: get | <x> <y> | path <x1,y1> <x2,y2> <steps> <ms>\n".utf8))
exit(2)
