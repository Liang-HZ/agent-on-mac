// 只听不拦：事件离开我们的 tap 之后，去了哪。
//
// 为什么存在（`docs/OPEN-FLAKES.md` §1）：takeover 套件里偶发过一种红——Escape 投出去了、
// 经过产品的托管 tap **没被吞**（`userBlocked` +0），fixture 全程在前台，但应用始终没收到。
// 六个假设已经逐条实测排除，104 次同条件定向注入一次都没复现，所以缺的不是又一个假设，
// 是**证据**：那一发事件在离开产品的 tap 之后，到底还在不在事件流里、系统把它派给了谁。
//
// 这个二进制装一个**独立**的、`.listenOnly` 的会话级 tap，挂在 `.tailAppendEventTap`
// ——也就是排在产品的 tap **后面**。于是：
//   · 事件出现在这里 = 它活着走过了产品的 tap（没被吞）
//   · 事件不出现     = 它在产品的 tap 或更前面就没了
//   · `target` 字段（`eventTargetUnixProcessID`）= 系统打算把它派给哪个进程
// 最后一条是关键：它回答的正是「没被吞、却没到应用」中间那一段。
//
// 只听不拦：回调原样把事件传回去（`passUnretained`），不返回 nil，也不改任何字段。
// 装这个 tap 不需要额外授权（跑测的终端已经有 Accessibility），装不上就说清楚为什么
// 并以非零退出——一个装不上的记录器安静地记 0 条，比没有记录器更坏。
//
// 用法：aom-listen <秒数>            记到 stdout，一行一条，到点自己退出
//       aom-listen <秒数> <文件>     同时写文件（takeover 用这个，失败时截最近 2s）
//
// 行格式（先时间，好按 2s 窗口截取）：
//   1788593477.412 t=10 code=53 flags=0x100 userData=0 target=4711 front=aom-fixture
import AppKit

let secs = CommandLine.arguments.count > 1 ? Double(CommandLine.arguments[1]) ?? 12 : 12
let outPath = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : nil

// @convention(c) 的 tap 回调捕获不了局部变量，所以文件句柄走一个全局。
var sinkGlobal: FileHandle? = nil
if let p = outPath {
  FileManager.default.createFile(atPath: p, contents: nil)
  sinkGlobal = FileHandle(forWritingAtPath: p)
}

func emit(_ line: String) {
  print(line)
  if let s = sinkGlobal, let d = (line + "\n").data(using: .utf8) { s.write(d) }
}

// 键盘三类都要：Escape 是 keyDown/keyUp，修饰键是 flagsChanged，而「应急出口有没有
// 走完整一发」要两头都看得见。
let mask: CGEventMask =
  (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)
  | (1 << CGEventType.flagsChanged.rawValue)

let callback: CGEventTapCallBack = { _, type, ev, _ in
  // 回调跑在这个进程的 run loop 线程上；这里只做取字段和写一行，不碰 AppKit 的重活。
  // frontmostApplication 是一次 IPC，慢，但这个进程除了记录什么都不做。
  let line = String(
    format: "%.3f t=%d code=%d flags=0x%llx userData=%lld target=%lld front=%@",
    Date().timeIntervalSince1970,
    type.rawValue,
    ev.getIntegerValueField(.keyboardEventKeycode),
    ev.flags.rawValue,
    ev.getIntegerValueField(.eventSourceUserData),
    ev.getIntegerValueField(.eventTargetUnixProcessID),
    NSWorkspace.shared.frontmostApplication?.localizedName ?? "?")
  emit(line)
  return Unmanaged.passUnretained(ev)
}

// `.cgAnnotatedSessionEventTap` 而不是 `.cgSessionEventTap`：只有带注解的那一份会填
// `eventTargetUnixProcessID`（实测：不带注解时这个字段恒为 0，也就问不出「派给了谁」）。
guard
  let tap = CGEvent.tapCreate(
    tap: .cgAnnotatedSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
    eventsOfInterest: mask, callback: callback, userInfo: nil)
else {
  FileHandle.standardError.write(
    Data(
      ("aom-listen: CGEvent.tapCreate returned nil — 装不上 tap。多半是这个二进制没有 "
        + "Accessibility（跑测时它继承终端的授权），也可能是安全输入正开着。"
        + "没有记录器就没有证据，这里以 3 退出而不是安静地记 0 条。\n").utf8))
  exit(3)
}
CFRunLoopAddSource(
  CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
emit(String(format: "%.3f listener up (%.1fs)", Date().timeIntervalSince1970, secs))
DispatchQueue.global().asyncAfter(deadline: .now() + secs) {
  emit(String(format: "%.3f listener done", Date().timeIntervalSince1970))
  try? sinkGlobal?.close()
  exit(0)
}
CFRunLoopRun()
