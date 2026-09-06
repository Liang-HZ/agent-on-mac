// 把整台机器的「安全输入」打开一小会儿 —— 键盘围栏第一条与第二条的对照进程。
//
// `IsSecureEventInputEnabled()` 答的是整台机器的状态，而它只能由**另一个进程**调
// `EnableSecureEventInput()` 打开（密码框、锁屏、sudo 提示、密码管理器都是这么做的）。
// helper 自己开一次再问自己，验的是「读得到吗」；要验「开着的时候围栏拒不拒」，
// 必须有第二个进程。这个 fixture 就是那个进程。
//
// ── 关掉这件事，比打开重要得多 ────────────────────────────────────────────
// 安全输入开着的时候，别的进程的事件 tap 收不到键。忘了关，用户这台机器就一直停在
// 那个状态里。所以有三道兜底，从内到外：
//   1. `atexit` + SIGINT / SIGTERM / SIGHUP 处理器里 `DisableSecureEventInput()`；
//   2. **看门狗**：无条件在 `--seconds`（默认 6，上限 20）之后自己关掉并退出，
//      哪怕没人来收——套件崩在断言中间也不会把机器留在安全输入里；
//   3. 进程被 SIGKILL 掉时由系统释放（安全输入是按进程计数的），这条不归我们管，
//      所以上面两条都不能省。
// 打开与关闭各打一行到 stdout（`SECURE_ON` / `SECURE_OFF`），套件靠它同步，不靠 sleep。
import Foundation
import Carbon.HIToolbox

func say(_ s: String) {
  FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
}

var enabled = false
func disableOnce() {
  guard enabled else { return }
  enabled = false
  DisableSecureEventInput()
  say("SECURE_OFF")
}

var seconds = 6.0
var args = Array(CommandLine.arguments.dropFirst())
while let i = args.firstIndex(of: "--seconds") {
  if i + 1 < args.count, let v = Double(args[i + 1]) { seconds = min(max(v, 0.5), 20) }
  args.removeSubrange(i...min(i + 1, args.count - 1))
}

atexit { disableOnce() }
for sig in [SIGINT, SIGTERM, SIGHUP] {
  signal(sig, { _ in
    disableOnce()
    exit(0)
  })
}

EnableSecureEventInput()
enabled = true
say("SECURE_ON")

// 看门狗：到点无条件关掉。DispatchQueue 而不是 sleep，好让信号处理器随时插进来。
DispatchQueue.global().asyncAfter(deadline: .now() + seconds) {
  disableOnce()
  exit(0)
}
// stdin 关掉（套件收工）也当成「收工了」，比看门狗更早。
DispatchQueue.global().async {
  _ = readLine()
  disableOnce()
  exit(0)
}
RunLoop.main.run()
