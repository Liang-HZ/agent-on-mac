// 源头闸门（FrontGate）：LaunchServices 的 `LSPermittedFrontASNs` 会话级白名单。
//
// FrontGuard 是「抢了再还」（3–7ms）。这里是「抢不成」：WindowServer 每次 SetFrontProcess
// 都查这张名单（SkyLight`isProcessEligibleForSetFront → isProcessInPermittedFrontApplications），
// 名单非空且不含请求方就直接拒，返回 -13066，日志里写
// `CPS: Denying <app> the right to be in front because it is not in the list of permittedFrontASNs`。
// 名单不存在或为空 = 不限制。写它不需要任何 entitlement。
//
// 实测（`docs/experiments/no-foreground/20260905-permfront.m`，本机 macOS 14.5）：
// 立闸 0.92–1.10 ms（82 个 ASN）、撤闸 0.55–0.67 ms、增量加一个 ASN 1.49 ms；
// 挑衅 fixture 20 秒 66 次 `NSApp.activate` + 66 次 Carbon `SetFrontProcess` + 10 个新窗口 +
// 4 个 NSAlert，带闸时 14691 个 1ms 样本**前台 0 次翻转、键盘焦点 0 次离开、Space 0 次切换**；
// 同一挑衅不带闸 6 秒就占了前台 5.73 s、切了 3 次 Space。被闸的应用往 info 字典里自称
// `isValidated` 也绕不过去——名单是 WindowServer 侧查的。
//
// 三件必须记住的事：
//
// 1. **名单是会话级的，不是进程级的**。立着的那几秒里，任何不在名单上的进程都上不了前台。
//    所以名单的形状是「当前所有应用 **减去** 被守卫保护的那几个」，不是「只允许 agent」——
//    用户点别的应用照样过得去，被拒的只有 agent 正在动的那一个（实测见
//    docs/NO-FOREGROUND-ROUTES.md 实验十二）。
//
// 2. **用户一动手就撤闸**。第三方替目标设前台（Cmd-Tab / 点窗口走的就是这条）在闸门期
//    一样被拒，所以边界与 FrontGuard 的边界 3 同源：`secondsSinceHardwareInput()` 一进
//    1.2s 就整张撤掉。撤闸 0.6ms，来得及。
//
// 3. **闸门残留 = 用户切不动应用，而且没有任何界面提示**。这是本文件里唯一的安全关键。
//    三道兜底，缺一不可，且互不依赖：
//      ① helper 启动时无条件清一次（清掉上一条命留下的残留）——`FrontGate.start()`。
//      ② atexit + SIGTERM/SIGINT/SIGHUP/SIGSEGV/SIGABRT/SIGILL/SIGBUS 都清——helper 侧和宿主侧各一份。
//      ③ 闸门**由一个子进程持有**（`axd --front-gate-host`），它每 200ms 看一眼
//         `getppid() == 1`，父进程被 `kill -9` 也留不下通知，只有这一个信号。
//         沿用 `helper/stage.swift` 的舞台宿主模式（实测 helper 被 kill -9 后 302ms 显示器消失）。
//    再加一条**心跳**：宿主超过 FRONT_GATE_HEARTBEAT_S 没收到新的 engage 就自己撤闸。
//    ③ 管的是「父进程没了」，心跳管的是「父进程还在但卡死了」——两种失效方式不一样。

import AppKit
import Foundation

/// 宿主多久没收到 engage 就自己撤闸。helper 侧的对账线程是 100ms 一拍，2s 是 20 拍的余量。
let FRONT_GATE_HEARTBEAT_S = 2.0
/// helper 侧对账周期。立闸/撤闸各 ~1ms，这个周期下闸门的开合延迟上界就是它。
let FRONT_GATE_TICK_US: useconds_t = 100_000
/// 宿主自查父进程、收信箱、重算名单的周期。50ms 而不是 200ms：冻结要在
/// LaunchServices 把新进程注册上去之前落地（实测 draw.io 在 open 回调返回之前就抢过
/// 一次前台），而这个周期就是它的上界。同时也是 `kill -9` 之后闸门多久被撤的上界。
let FRONT_GATE_HOST_TICK_S = 0.05
/// 冻结（启动窗口期）最长立多久。超过就自己解除——冻结期内用户新开的应用也上不了前台，
/// 这一档不能因为 helper 忘了收尾就一直立着。
let FRONT_GATE_FREEZE_MAX_S = 12.0
/// 宿主没了之后最多重拉几次。不是无限：如果它每次起来都立刻死，重拉只是在刷日志，
/// 而真正该发生的是 status 如实说「不再拉了」——一个安静降级的闸门比一个红的更难查。
let FRONT_GATE_MAX_HOST_RESTARTS = 5
/// 两次重拉之间至少隔多久。也是「宿主被打死之后多久会有新的」的上界。
let FRONT_GATE_HOST_RESTART_DELAY_S = 5.0
/// 跨 helper 协调点里，一个宿主条目多久没心跳就算它死了。
/// 3s = 宿主 tick（50ms）的 60 倍，也是 helper 对账周期（100ms）的 30 倍：一个还在
/// 跑的宿主不可能连着 3 秒写不上一行；而一个被 `kill -9` 的宿主的条目最多留 3 秒。
/// pid 已经不在时立刻剔除（不等心跳），所以这 3s 只覆盖「进程还在但不再对账」。
let FRONT_GATE_REGISTRY_STALE_S = 3.0
/// 条目内容没变时多久刷一次心跳。必须远小于 STALE。
let FRONT_GATE_REGISTRY_HEARTBEAT_S = 1.0

// MARK: - 跨 helper 的闸门协调点（front-gate/hosts.json）
//
// `LSPermittedFrontASNs` 是**登录会话级**的一份东西，而机器上可以同时跑好几个 helper
// （一个 agent 会话一个）。名单只有一张，后写的赢——两个宿主各写各的，结果是
// **互相盖写**：每一方的闸门都只在自己刚写完的那一小段里有效，从外面看是一个大约
// 各占一半时间的开合（2026-09-05 实测记在 docs/OPEN-FLAKES.md）。
//
// 正确的形状是**一张名单，所有人共用**：
//
//     名单 = 此刻所有应用 − ⋃(每个存活 helper 要挡的 pid) + 用户的前台
//
// 于是谁写都一样，谁写都不会掀掉别人。这个文件就是那个 ⋃ 的所在地：每个宿主在里面
// 登记「我此刻要挡这几个 pid」+ 一个心跳时间戳，写名单之前先读一遍合起来。
//
// 三条不变量：
//   · **路径固定在 home 下**，不跟 `AGENT_ON_MAC_STATE_DIR` 走。理由和 `InjectMarker`
//     一样：套件（和不同的 agent 会话）会隔离自己的状态目录，而要解决的恰恰是跨目录的
//     那一份共享物。跟着隔离走 = 每个人一份自己的并集 = 等于没协调。
//   · **每一次读改写都在 `flock(LOCK_EX)` 里**。两个宿主的 50ms 拍子必然重叠，
//     read-modify-write 不加锁就会丢条目——丢掉的那一条正是「谁在挡谁」。
//   · **死条目要剔除**，否则一个被 kill -9 的 helper 会让它挡的那个 pid 永远进不了名单
//     （用户切不动那个应用，且没有任何界面提示）。两条判据：宿主 pid 已经不在（立刻），
//     或者心跳超过 FRONT_GATE_REGISTRY_STALE_S（进程还在但不再对账）。
//
// 文件 0600，目录 0700，内容只有 pid 和时间戳，没有应用名或会话信息。
final class GateRegistry {
  private let url: URL
  private let me: pid_t
  private let helper: pid_t
  private var lastEntry: [pid_t]? = nil
  private var lastWriteAt = Date.distantPast

  init(host: pid_t, helper: pid_t) {
    self.me = host
    self.helper = helper
    let dir = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".agent-on-mac").appendingPathComponent("front-gate")
    try? FileManager.default.createDirectory(
      at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try? FileManager.default.setAttributes(
      [.posixPermissions: 0o700], ofItemAtPath: dir.path)
    self.url = dir.appendingPathComponent("hosts.json")
  }

  /// 登记「我此刻要挡这几个 pid」，返回**全体存活宿主**要挡的并集（含自己）。
  @discardableResult
  func publish(blocked: Set<pid_t>) -> Set<pid_t> {
    let mine = blocked.sorted()
    let refresh = mine != lastEntry
      || Date().timeIntervalSince(lastWriteAt) > FRONT_GATE_REGISTRY_HEARTBEAT_S
    return update { table in
      guard refresh else { return false }
      table[String(self.me)] = [
        "helper": Int(self.helper), "blocked": mine.map(Int.init),
        "at": Date().timeIntervalSince1970,
      ]
      self.lastEntry = mine
      self.lastWriteAt = Date()
      return true
    }
  }

  /// 撤销登记，返回**其余存活宿主**要挡的并集，以及**自己刚撤掉的那一条**挡的是谁。
  /// others 空 = 现在没人在挡任何东西，于是整张清是安全的；非空 = 别人还挡着，
  /// 这一份名单不是我们能清的，只能把 mine 增量放回去（见 standDown）。
  ///
  /// mine 从**表里那一条**取，不从调用方的内存取：撤闸的几条路径（release / 心跳过期 /
  /// engage 空）各自在调用之前就把内存里的 `blocked` 清了，拿它去增量放回就是放回一个空集，
  /// 等于又退回整张清。
  @discardableResult
  func withdraw() -> (others: Set<pid_t>, mine: Set<pid_t>) {
    lastEntry = nil
    lastWriteAt = .distantPast
    var mine: Set<pid_t> = []
    let others = update { table in
      guard let gone = table.removeValue(forKey: String(self.me)) else { return false }
      for v in (gone["blocked"] as? [Int]) ?? [] { mine.insert(pid_t(v)) }
      return true
    }
    return (others, mine)
  }

  /// 协调点此刻的样子：**只读**，不写、不剔（剔除要写，写就要独占锁）。
  /// 返回 (全体存活宿主的并集, 除 `excludingHelper` 之外的那部分)。
  /// 死条目在内存里过滤掉——判据和 `update()` 里那两条一样（pid 没了 / 心跳过期）。
  ///
  /// 给两处用：helper 启动时的兜底 ①（「现在还有没有别人在挡」决定要不要整张清），
  /// 和面板要报的「别的会话在挡几个」。
  static func liveUnion(excludingHelper: pid_t = 0) -> (all: Set<pid_t>, others: Set<pid_t>) {
    let url = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".agent-on-mac").appendingPathComponent("front-gate")
      .appendingPathComponent("hosts.json")
    guard let data = try? Data(contentsOf: url),
      let table = (try? JSONSerialization.jsonObject(with: data)) as? [String: [String: Any]]
    else { return ([], []) }
    let now = Date().timeIntervalSince1970
    var all: Set<pid_t> = []
    var others: Set<pid_t> = []
    for (key, entry) in table {
      guard let p = pid_t(key) else { continue }
      if kill(p, 0) != 0 && errno == ESRCH { continue }
      if now - ((entry["at"] as? Double) ?? 0) > FRONT_GATE_REGISTRY_STALE_S { continue }
      let mineHost = (entry["helper"] as? Int) == Int(excludingHelper)
      for v in (entry["blocked"] as? [Int]) ?? [] {
        all.insert(pid_t(v))
        if !mineHost { others.insert(pid_t(v)) }
      }
    }
    return (all, others)
  }

  /// 读—改—写一遍，顺带剔除死条目；返回写完之后表里所有条目的 blocked 并集。
  private func update(_ body: (inout [String: [String: Any]]) -> Bool) -> Set<pid_t> {
    let fd = open(url.path, O_RDWR | O_CREAT, 0o600)
    guard fd >= 0 else { return [] }
    defer { close(fd) }
    guard flock(fd, LOCK_EX) == 0 else { return [] }
    defer { flock(fd, LOCK_UN) }
    fchmod(fd, 0o600)

    var data = Data()
    var buf = [UInt8](repeating: 0, count: 8192)
    lseek(fd, 0, SEEK_SET)
    while true {
      let n = read(fd, &buf, buf.count)
      if n <= 0 { break }
      data.append(contentsOf: buf[0..<n])
    }
    var table = ((try? JSONSerialization.jsonObject(with: data)) as? [String: [String: Any]]) ?? [:]

    // 剔除死条目。这一步在**每一次**读里都做，不只在写的时候——一个被 kill -9 的
    // helper 留下的条目会让它挡的 pid 永远进不了名单。
    let now = Date().timeIntervalSince1970
    var pruned = false
    for (key, entry) in table {
      guard let p = pid_t(key) else { table.removeValue(forKey: key); pruned = true; continue }
      let at = (entry["at"] as? Double) ?? 0
      // `kill(pid, 0)` 对僵尸和「卡在退出半路」的进程照样成功，所以心跳是第二道；
      // 反过来 pid 没了就不必等心跳过期。
      let dead = (p != me) && (kill(p, 0) != 0 && errno == ESRCH)
      if dead || now - at > FRONT_GATE_REGISTRY_STALE_S {
        table.removeValue(forKey: key)
        pruned = true
      }
    }

    let changed = body(&table)
    if changed || pruned {
      if let out = try? JSONSerialization.data(withJSONObject: table) {
        ftruncate(fd, 0)
        lseek(fd, 0, SEEK_SET)
        _ = out.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
      }
    }

    var union: Set<pid_t> = []
    for (_, entry) in table {
      for v in (entry["blocked"] as? [Int]) ?? [] { union.insert(pid_t(v)) }
    }
    return union
  }
}

// MARK: - LaunchServices 的三个私有符号

/// 全部 `dlsym` 自 CoreServices。缺任何一个就报 unavailable，产品退回只有 FrontGuard 的
/// 老路径——不猜、不崩（形状照抄 `SkyLightFront`）。
struct LSFrontGateSyms {
  typealias SetItemFn = @convention(c) (Int32, CFString, CFTypeRef?) -> OSStatus
  typealias CopyItemFn = @convention(c) (Int32, CFString) -> Unmanaged<CFTypeRef>?
  typealias AsnForPidFn = @convention(c) (CFAllocator?, pid_t) -> Unmanaged<CFTypeRef>?

  let setItem: SetItemFn
  let copyItem: CopyItemFn
  let asnForPid: AsnForPidFn
  let permittedKey: CFString

  /// kLSDefaultSessionID：当前登录会话。
  static let session: Int32 = -2
  static var unavailableReason: String? = nil

  static let shared: LSFrontGateSyms? = {
    guard
      let h = dlopen(
        "/System/Library/Frameworks/CoreServices.framework/CoreServices", RTLD_LAZY)
    else {
      unavailableReason = "CoreServices could not be loaded on this macOS"
      return nil
    }
    var missing: [String] = []
    let si = dlsym(h, "_LSSetMetaApplicationInformationItem")
    if si == nil { missing.append("_LSSetMetaApplicationInformationItem") }
    let ci = dlsym(h, "_LSCopyMetaApplicationInformationItem")
    if ci == nil { missing.append("_LSCopyMetaApplicationInformationItem") }
    let ap = dlsym(h, "_LSASNCreateWithPid")
    if ap == nil { missing.append("_LSASNCreateWithPid") }
    let kp = dlsym(h, "_kLSPermittedFrontASNsArrayKey")
    if kp == nil { missing.append("_kLSPermittedFrontASNsArrayKey") }
    guard let si, let ci, let ap, let kp else {
      unavailableReason =
        "private symbol(s) not found on this macOS: \(missing.joined(separator: ", "))"
      return nil
    }
    return LSFrontGateSyms(
      setItem: unsafeBitCast(si, to: SetItemFn.self),
      copyItem: unsafeBitCast(ci, to: CopyItemFn.self),
      asnForPid: unsafeBitCast(ap, to: AsnForPidFn.self),
      permittedKey: kp.assumingMemoryBound(to: CFString.self).pointee)
  }()

  /// 把这些 pid 的 ASN 写成名单。返回 (LS 的返回码, 真正写进去几个)。
  ///
  /// **不让 ARC 碰这些对象**，这一条是踩出来的：原来的写法是
  /// `asnForPid(...)!.takeRetainedValue()` 收进 `[CFTypeRef]` 再 `as CFArray`，
  /// 实测把宿主打崩——名单每变一次就是 129 个 ASN 过一遍 ARC，跑几十秒之内必崩，
  /// 崩的位置在 `frontGateHostMain` 的主线程，两种签名都见过（`SIGTRAP` 的 Swift
  /// 陷阱和 `SIGSEGV`），是堆被写坏的样子。`_LSASNCreateWithPid` 是私有函数，它到底
  /// 按不按 Create 规则返回 +1、返回的是不是每次都是新对象，都不是我们能假设的
  /// （实测见过两个不同 pid 拿到同一个指针）。
  ///
  /// 所以走和实验工具 `20260905-permfront.m` 同一条 C 路径：自己拿 `Unmanaged`，
  /// `CFArrayCreate` 用 `kCFTypeArrayCallBacks` 各 retain 一次，写完再逐个 `release`
  /// 抵消 Create 的那次 +1。宿主崩掉 = 闸门没了，这不是可以"多半没事"的地方。
  func writeASNs(forPids pids: [pid_t]) -> (status: OSStatus, count: Int) {
    var status: OSStatus = 0
    var n = 0
    autoreleasepool {
      let list = NSMutableArray()
      for p in pids {
        guard let u = asnForPid(kCFAllocatorDefault, p) else { continue }
        list.add(u.takeRetainedValue())  // +1 交给数组，数组自己 retain/release
      }
      n = list.count
      guard n > 0 else { return }
      status = setItem(Self.session, permittedKey, list as CFArray)
    }
    return (status, n)
  }

  /// 写空数组 = 解除限制（实测写空之后 copy 回来是 `(absent)`，是干净的撤销）。
  ///
  /// **整张清会把别人的闸门也掀掉**。只在「确实没有别的存活宿主在挡人」时用它；
  /// 有别人时走 `permit(pids:)` 的增量形式。
  @discardableResult
  func clear() -> OSStatus {
    setItem(Self.session, permittedKey, [] as CFArray)
  }

  // 「撤自己那一份闸时不要掀掉别人的」——试过两条，两条都不留，理由都是实测：
  //
  // 1. **增量键不起作用。** `_kLSAddToPermittedFrontASNsArrayKey` /
  //    `_kLSRemoveFromPermittedFrontASNsArrayKey` 在本机 macOS 14.5 上符号都在，调用也都
  //    返回 `noErr`，但名单一点没变（2026-09-06，`20260905-permfront.m` 的 `add` / `remove`）：
  //    `block <pid>` 立起 82 条之后 `add <pid>` 返回 0 / 0.69ms，回读仍是 `count=82 in=0`；
  //    `remove` 返回 0 / 0.81ms，`count=84` 一条没少。
  // 2. **整张重写成「别人那一份」会换来名单残留。** 这条能写成（写整张名单是有实据的路，
  //    0.92–1.10ms），但它把「撤闸」的正确性拴在了**别人**的心跳上：跑测里立刻抓到——
  //    `draw.io 收工后: count=131 hosts.json={"49669":{"blocked":[49671],"helper":49668}}`，
  //    一个还登记着的同伴让名单立在那儿，而名单残留 = 用户切不动应用且没有任何界面提示，
  //    是这一整块里唯一的安全关键。换到的好处只有 ≤50ms：那正是同伴的宿主靠 `hijacked`
  //    判据把名单重新写回去所需的时间。
  //
  // 所以这里保持**无条件整张清**，方向和 `FrontGate.start()` 的兜底 ①、
  // `releaseImmediately()` 一致：宁可多清一次、让别人晚立一拍。

  /// 这几个 pid 里有没有谁**此刻在名单里**。用来发现「名单被别人改过了」。
  ///
  /// 为什么需要它：`LSPermittedFrontASNs` 是**登录会话级**的一份东西，而机器上可以同时
  /// 跑好几个 helper（每个 agent 会话一个）。两个宿主都写这一份，后写的赢——于是 A 的
  /// 闸门会被 B 的一次写入悄悄掀掉，而 A 自己的 `lastWritten` 还记着「我写过了」，
  /// 于是**再也不会重写**，A 的闸门就此永久失效。
  ///
  /// 实测（2026-09-05 15:49 那跑，60s 风暴）：另一个 subagent 的 helper 在 t=18.7s 后台
  /// 拉起 Postman（`open` 会 freeze 名单，快照里含着我们的 fixture），t=20.8s 我们被托管的
  /// fixture 就上了前台，并且**一直待到风暴结束（42 秒）**——我们的宿主一次都没重写。
  ///
  /// 判据用「被挡的那个 pid 在不在名单里」而不是「条目数变了没有」：条目数会因为任何
  /// 应用启停而变，而这一条直接就是失效本身。
  func anyPermitted(pids: [pid_t]) -> Bool {
    guard !pids.isEmpty else { return false }
    guard let v = copyItem(Self.session, permittedKey) else { return true }  // item 没了 = 不限制
    defer { v.release() }
    let obj = v.takeUnretainedValue()
    guard CFGetTypeID(obj) == CFArrayGetTypeID() else { return true }
    let arr = unsafeBitCast(obj, to: CFArray.self)
    let n = CFArrayGetCount(arr)
    // 空数组同样 = 不限制。我们正挡着人的时候名单不该是空的——空了就是「闸门没了」的
    // 另一种形状（别的 helper 撤过闸、或者谁清了它），和「被挡的 pid 回到名单里」一样
    // 要立刻写回去。
    guard n > 0 else { return true }
    var hit = false
    autoreleasepool {
      for p in pids {
        guard let u = asnForPid(kCFAllocatorDefault, p) else { continue }
        let a = u.takeRetainedValue()
        if CFArrayContainsValue(arr, CFRangeMake(0, n), Unmanaged.passUnretained(a).toOpaque()) {
          hit = true
        }
      }
    }
    return hit
  }

  /// 当前名单有几个条目；`nil` = item 不存在（也是「不限制」）。测试靠它核实闸门已清。
  func currentCount() -> Int? {
    guard let v = copyItem(Self.session, permittedKey) else { return nil }
    defer { v.release() }
    let obj = v.takeUnretainedValue()
    guard CFGetTypeID(obj) == CFArrayGetTypeID() else { return nil }
    return CFArrayGetCount(unsafeBitCast(obj, to: CFArray.self))
  }
}

// MARK: - 宿主子进程：`axd --front-gate-host <parentPid>`
//
// 名单的每一次写入都由这个进程做。helper 只在它的 stdin 上说「现在挡住这几个 pid」或
// 「撤闸」，于是 helper 无论怎么死（exit / 信号 / kill -9 / 卡死不响应），闸门都有人负责撤。

/// 宿主侧的全局状态。信号处理器要够得到，所以是文件级的。
private var gateHostSyms: LSFrontGateSyms? = nil

/// **最后一道**：`atexit` 与信号处理器走这里。它只会整张清——那两条路上没有余裕再去
/// 读一次协调点（信号处理器里更不行），而「我死了但名单还立着」比「掀掉别人 ≤50ms」
/// 严重得多。正常的撤闸走 `standDown()`，那条是增量的。
private func gateHostRestore() {
  if let s = gateHostSyms { _ = s.clear() }
}

private func gateHostOnSignal(_ sig: Int32) {
  // 和 helper 侧同一条理由（见 helper/main.swift 的信号处理器）：`gateHostRestore()`
  // 要分配一个 CFArray，不是 async-signal-safe，被打断的线程握着 malloc 锁时会死锁在
  // 这里；而一个卡在信号处理器里的宿主既撤不了名单，也不会退出。先上闹钟再收尾：
  // 2 秒内做完就照常 `_exit`，做不完由内核收尾（名单那一层还有 helper 侧的兜底 ②
  // 和下次启动的兜底 ①）。
  signal(SIGALRM, SIG_DFL)
  alarm(2)
  gateHostRestore()
  _exit(128 + sig)
}

func frontGateHostMain(_ args: [String]) -> Never {
  setbuf(stdout, nil)
  /// 日志是**尽力而为**的：管道满了、对面不读了，都不该影响名单。直接 write(2)，
  /// 失败就算了——`FileHandle.write` 在管道出问题时抛的是 ObjC 异常，Swift 接不住，
  /// 会把宿主整个带走。
  func say(_ obj: [String: Any]) {
    guard var d = try? JSONSerialization.data(withJSONObject: obj) else { return }
    d.append(0x0A)
    _ = d.withUnsafeBytes { p in write(1, p.baseAddress, p.count) }
  }
  guard let syms = LSFrontGateSyms.shared else {
    say(["error": LSFrontGateSyms.unavailableReason ?? "front_gate_unavailable"])
    exit(1)
  }
  gateHostSyms = syms
  atexit { gateHostRestore() }
  // SIGSEGV / SIGABRT / SIGILL / SIGBUS 也接：宿主自己崩了同样不能把名单留着。
  // 信号处理器里调 CF 不是 async-signal-safe，但「留着名单」的后果（用户切不动应用）
  // 比「清理时崩在处理器里」严重得多，而且 `_exit` 紧随其后。
  for sig in [SIGTERM, SIGINT, SIGHUP, SIGSEGV, SIGABRT, SIGILL, SIGBUS] {
    signal(sig, gateHostOnSignal)
  }
  // SIGPIPE **忽略**，不是处理。宿主往 stdout 写日志；helper 那头读得慢或不读了，
  // 一次写就能把宿主打死——而宿主死了 = 闸门没了。日志写不出去是可以接受的损失。
  signal(SIGPIPE, SIG_IGN)

  // 线程模型：**所有状态只在主线程上**。
  //
  // 这是踩出来的。第一版把 blocked / engaged / frozen / lastWrittenPids 这些
  // `Set<pid_t>` 直接让两个线程在 NSLock 下共享，跑几十秒必崩：lldb 停在
  // `EXC_BAD_ACCESS`，指令是读位图再测位——Swift 的 `Set.contains` 在一个被并发改写过的
  // 缓冲区上。症状还包括名单里凭空出现 `blocked:[]`（明明每 100ms 都送着非空 pid），
  // 那是同一份坏掉的内存的另一面。锁写对了几处、漏掉几处，就是这个结果——而这个进程
  // 崩掉 = 闸门没人守。
  //
  // 所以线程之间只传**不可变的字符串**：读 stdin 的线程只负责把整行塞进信箱，
  // 主循环取走自己解析。跨线程的可变状态只剩一个 `[String]` 和一个 `Bool`，
  // 而且两边每一次访问都在同一把锁里。
  let inboxLock = NSLock()
  var inbox: [String] = []
  var stdinClosed = false

  let stdinThread = Thread {
    while let line = readLine(strippingNewline: true) {
      inboxLock.lock()
      inbox.append(line)
      if inbox.count > 64 { inbox.removeFirst(inbox.count - 64) }  // 只有最后一条算数
      inboxLock.unlock()
    }
    // stdin 关了 = 父进程没了（正常退出的那条路）。
    // 为什么要报出来：这条路和「父进程消失」「心跳过期」从外面看一模一样——闸门没了。
    inboxLock.lock(); stdinClosed = true; inboxLock.unlock()
  }
  stdinThread.start()

  // 以下全部只在主线程上碰。
  var blocked: Set<pid_t> = []
  var engaged = false
  var frozen = false
  var frozenAt = Date.distantPast
  /// 冻结那一刻 helper 送来的应用集合。冻结期内名单就写它，一次，不再重算。
  var frozenSnapshot: Set<pid_t> = []
  var lastEngageAt = Date.distantPast
  var userFront: pid_t? = nil
  var lastWritten: Set<pid_t> = []
  var lastRelistLogAt = Date.distantPast
  let parent: pid_t = args.count > 2 ? (pid_t(args[2]) ?? getppid()) : getppid()
  /// 跨 helper 协调点。名单的每一次写入都先经它合并一次；每一次撤闸都先问它
  /// 「还有没有别人在挡」——别人还挡着的时候，这张名单不是我们能清的。
  let registry = GateRegistry(host: getpid(), helper: parent)
  /// 撤闸的唯一入口。
  ///
  /// 名单立着 = 用户切不动应用，而且没有任何界面提示——这是这一整块里唯一的安全关键。
  /// 所以这里有一条硬性要求：**这个函数返回时，我这一份闸一定已经撤掉**，不管走的是
  /// 哪条路，也不管中间那次读—改—写有多慢（实测它不慢：同一台机器空载各 10 次
  /// 「用户动手 → 名单撤掉」，中位 166–175ms / 最大 271–291ms，两种顺序几乎无差）。
  ///
  /// 两条路，按「有没有别人在挡」分：
  /// **顺序是刻意的：先清名单，再记账。** 名单立着是唯一的安全关键，它排在任何簿记之前。
  ///
  /// 代价说清楚：别的 helper 此刻若正挡着人，这一清会把他的名单也掀掉一瞬间。他的宿主
  /// 下一拍（≤50ms）会靠 `hijacked` 判据写回来。「只撤自己那一份」的两种写法都试过、
  /// 都不留，理由见 LSFrontGateSyms 里那段实测。
  func standDown() -> Set<pid_t> {
    // 撤自己这一份闸，**尽量不动别人的**。
    //
    // 原来是无条件 `syms.clear()`：整张清掉，别的 helper 此刻正挡着的人也一并放行
    // 一瞬间，等他的宿主下一拍（≤50ms）靠 `hijacked` 判据写回来。方向是安全的
    // （名单残留 = 用户切不动应用，宁可多清一次），但那 ≤50ms 是**真的没人挡**。
    //
    // 现在分两条：
    //   · 先问协调点「除我之外还有谁在挡」。**空** → 没有别人，整张清（最干净，
    //     而且是本文件里唯一的安全关键项，不该绕弯）。
    //   · **非空** → 只把**我自己**挡的那几个 pid 增量放回名单
    //     （`kLSAddToPermittedFrontASNsArrayKey`），别人的原样留着。
    // 增量那条写完回读核实；核实不过就退回整张清——宁可掀掉别人一瞬间，
    // 也不能让我这一份闸留着。
    _ = syms.clear()
    return registry.withdraw().others
  }

  say(["ready": true, "pid": Int(getpid()), "parent": Int(parent)])

  while true {
    RunLoop.main.run(until: Date().addingTimeInterval(FRONT_GATE_HOST_TICK_S))

    // 1) 收信箱
    inboxLock.lock()
    let lines = inbox
    inbox.removeAll(keepingCapacity: true)
    let closed = stdinClosed
    inboxLock.unlock()
    for line in lines {
      let parts = line.split(separator: " ", maxSplits: 2).map(String.init)
      guard let cmd = parts.first else { continue }
      switch cmd {
      case "freeze":
        // freeze <此刻在跑的 pid，逗号分隔>
        //
        // 启动窗口期专用：名单 = **helper 发出这条命令那一刻**的应用集合，之后不再补新
        // 应用。于是接下来被拉起的那个进程一出生就在名单外，它的第一扇窗建好、第一次
        // SetFrontProcess 发出去时就已经被拒——不需要先知道它的 pid（`engage` 那条路要
        // pid，而 pid 要等 LaunchServices 回调，实测那时候 draw.io 已经抢过一次了）。
        //
        // 快照**必须由 helper 现场取**，不能由宿主在下一拍自己取：宿主最快也要等一个
        // tick，那时被拉起的应用往往已经注册进 `runningApplications` 了，自己就进了名单，
        // 冻结等于白冻（实测：这么写的时候 Obsidian / draw.io 照样各抢到一次前台）。
        //
        // 代价：这几百毫秒里**用户自己新开的应用**也上不了前台，所以它有上限。
        // 带快照 = 一次**新的**冻结；不带 = 心跳，快照原样保留。心跳要是也换快照，
        // 刚被拉起的那个应用一注册进 `runningApplications` 就会被补进名单——冻结白冻。
        if parts.count > 1 {
          frozenSnapshot = Set(parts[1].split(separator: ",").compactMap { pid_t($0) })
          frozenAt = Date()
          lastWritten = []
        }
        blocked = []
        engaged = true
        frozen = true
        lastEngageAt = Date()
      case "engage":
        // engage <被挡的 pid，逗号分隔> <用户此刻的前台 pid>
        let pids: Set<pid_t> =
          parts.count > 1 ? Set(parts[1].split(separator: ",").compactMap { pid_t($0) }) : []
        userFront = parts.count > 2 ? pid_t(parts[2]) : nil
        blocked = pids
        engaged = !pids.isEmpty
        frozen = false
        lastEngageAt = Date()
        if pids.isEmpty { lastWritten = []; _ = standDown() }
        // engage 每 100ms 来一次（它同时是心跳），所以**不回话**——回了就是每秒十行噪音。
      case "release":
        engaged = false
        frozen = false
        blocked = []
        lastWritten = []
        let others = standDown()
        say([
          "ok": true, "op": "release", "othersBlocking": others.count,
          "count": syms.currentCount() ?? -1,
        ])
      case "count":
        say(["ok": true, "op": "count", "count": syms.currentCount() ?? -1])
      default:
        say(["ok": false, "error": "unknown command \(cmd)"])
      }
    }
    if closed {
      say(["op": "stdin_eof", "note": "stdin closed — treating the parent as gone"])
      break
    }

    // 2) 兜底 ③：父进程被 kill -9 留不下任何通知，只有 getppid 变成 1（或换了爹）这一个信号。
    //    parent == 0 是给调试用的「不检查」（lldb 会插在中间当爹）。
    if parent != 0, getppid() != parent || kill(parent, 0) != 0 {
      say(["op": "parent_gone", "getppid": Int(getppid()), "parent": Int(parent)])
      break
    }

    // 3) 冻结有上限：这一档连用户新开的应用也挡，不能因为 helper 忘了收尾就一直立着。
    if frozen, Date().timeIntervalSince(frozenAt) > FRONT_GATE_FREEZE_MAX_S {
      engaged = false; frozen = false; lastWritten = []
      let others = standDown()
      say(["ok": true, "op": "freeze_expired", "othersBlocking": others.count])
      continue
    }
    // 4) 心跳：父进程还在但不再对账（卡死、线程挂了）——闸门不能就这么立着。
    if engaged, Date().timeIntervalSince(lastEngageAt) > FRONT_GATE_HEARTBEAT_S {
      engaged = false; frozen = false; blocked = []; lastWritten = []
      let others = standDown()
      say(["ok": true, "op": "heartbeat_release", "othersBlocking": others.count])
      continue
    }
    guard engaged else { continue }

    // 4.5) 跨 helper 合并。名单只有一张，所以要挡的 pid 也只能有一份**并集**——
    //      两个宿主各写各的 = 互相盖写 = 两边的闸门各占一半时间（见 GateRegistry）。
    //      自己的那一份登记同时是心跳：这一拍写不上，3 秒后别人就把我们剔除。
    let union = registry.publish(blocked: blocked)

    // 5) 名单 = 此刻所有应用 − 全体存活 helper 要挡的 pid + 用户的前台 + 自己 + 父进程。
    //    每拍重算：闸门期内用户新开的应用会自动进名单，不用另外挂通知。
    var permit: Set<pid_t> = []
    if frozen {
      // 冻结期的快照也要减掉别人正在挡的那几个：快照是「那一刻在跑的应用」，
      // 里面照样含着别的 helper 的目标，原样写下去就把人家的闸门掀了。
      permit = frozenSnapshot.subtracting(union)
    } else {
    for r in NSWorkspace.shared.runningApplications {
      // **不按 activationPolicy 过滤**。实验里的 permfront 跳过了 `.prohibited`，
      // 看起来无害（一个本来就不能上前台的进程放不放进名单都一样），实测却漏人：本机
      // macOS 14.5 上 **Safari 自己**（Cryptex 里那个二进制）报的 activationPolicy
      // 就是 `.prohibited(2)`，于是它被漏在名单外——闸门一立，用户点 Safari 会被拒。
      // 名单收全（127 条而不是 83 条）没有代价：本来就上不了前台的进程，在名单里也上不了。
      let p = r.processIdentifier
      if union.contains(p) { continue }
      permit.insert(p)
    }
    }
    // 用户此刻待着的应用（helper 送过来的；宿主自己问不出来——实测这个非 GUI 子进程里
    // `NSWorkspace.frontmostApplication` 恒为 nil）。只要它不是被挡的那个就无条件进名单：
    // 名单里少了他正在用的那个应用是这里最糟的失效方式。
    var frontAdded: pid_t? = nil
    if let f = userFront, !union.contains(f) {
      frontAdded = f
      permit.insert(f)
    }
    permit.insert(getpid())
    permit.insert(parent)
    // 名单被别人改过了吗。会话级的这一份可以被另一个 helper 的宿主整张盖掉，而我们的
    // `lastWritten` 还记着「写过了」——不查这一下，闸门就此永久失效且无声（见 anyPermitted
    // 上的实测）。查到就无条件重写（`frozen` 那条「只写一次」的规矩也让位：让位的理由
    // 是名单已经不是我们写的那张了）。
    let hijacked = !union.isEmpty && syms.anyPermitted(pids: Array(union))
    if hijacked {
      // 日志**限流到 1 秒一行**。两个 helper 各挡各的目标时会互相重写，这一拍一行的话
      // 20 行/秒就把 helper 那边只留 20 行的 hostLog 冲干净了——那正是要靠它看的东西。
      if Date().timeIntervalSince(lastRelistLogAt) > 1 {
        lastRelistLogAt = Date()
        say([
          "ok": false, "op": "relist", "note": "the session list was rewritten by someone else "
            + "(a blocked pid is permitted again) — writing the merged list back",
          "blocked": blocked.map(Int.init).sorted(),
          "union": union.map(Int.init).sorted(),
        ])
      }
      lastWritten = []
    }
    // 冻结时名单只写一次：再写就会把「刚被拉起的那个应用」补进去，正好破坏冻结的用意。
    if frozen && !lastWritten.isEmpty { continue }
    guard permit != lastWritten else { continue }
    let r = syms.writeASNs(forPids: Array(permit))
    // 一个 ASN 都拿不到时写下去等于「谁都不许上前台」——宁可不立闸。
    guard r.count > 0 else { continue }
    lastWritten = permit
    // 名单的每一次写入都留一行。写错的后果（用户切不动应用、或该挡的没挡住）从外面
    // 看是一样的「什么都没发生」，只有这一行能分开两者——helper 把它收进 status 的
    // `frontGateHostLog`。
    say([
      "ok": true, "op": frozen ? "applied_frozen" : "applied", "permitted": r.count,
      "blocked": blocked.map(Int.init).sorted(), "union": union.map(Int.init).sorted(),
      "frontAdded": frontAdded.map(Int.init) ?? -1, "status": Int(r.status),
    ])
  }
  // 走到这里 = 父进程没了 / stdin 关了。走同一条 `standDown()`：退出登记，
  // 然后按「还有没有别人在挡」决定整张清还是只把自己那几个增量放回。
  // 原来这里是「withdraw 之后无条件 clear」，那会把别的 helper 正挡着的人
  // 一并放行 ≤50ms。
  _ = standDown()
  exit(0)
}

// MARK: - helper 侧的闸门控制器

/// 闸门此刻的状态，给 status / open 的返回体用。
enum FrontGateState: String {
  case engaged  // 名单立着
  case off  // 可用但此刻没立
  case unavailable  // 符号缺失或宿主起不来
  case disabled  // 被测试缝或环境变量关掉
}

/// 测试缝：`AGENT_ON_MAC_TEST_FRONT_GATE=off` 把闸门整个关掉，只留 FrontGuard。
/// focus 套件用它——那套断言测的就是「守卫还得回来吗、多快」，闸门立着的话它整段
/// 变成「什么都没发生」，一个绿得没验任何东西的套件比红更糟。
/// 与别的测试缝一样在 health 的 `testSeams` 里露出来。
let TEST_SEAM_FRONT_GATE_OFF: Bool = {
  let v = ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_FRONT_GATE"] ?? ""
  return v == "off" || v == "0"
}()

/// 闸门宿主 stdin 那一头的**裸 fd**。信号处理器要够得到（`write(2)` 是 async-signal-safe
/// 的，`FileHandle.write` 不是），所以是文件级的一个 Int32，不是 `FileHandle`。
/// -1 = 此刻没有宿主。
var frontGateHostWriteFd: Int32 = -1

final class FrontGate {
  private let lock = NSLock()
  private var host: Process?
  private var hostIn: FileHandle?
  private var hostPid: pid_t = -1
  private var engagedSince: Date?
  private var blocked: Set<pid_t> = []
  /// 启动窗口期：`open` 从「发出 LaunchServices 请求」到「拿到 pid 并纳入守卫保护」之间
  /// 的那几百毫秒。这段时间里**没有 pid 可挡**，只能反过来冻结名单（见宿主的 freeze）。
  /// 实测这段缝是真的：draw.io 在 `openApplication` 的回调返回**之前**就抢过一次前台
  /// （0.66s 抢，0.73s 才拿到 pid），所以先立后拉是唯一来得及的顺序。
  private var launchWindowUntil: Date?
  /// 立闸/撤闸各发生过几次（status 用；「闸门到底动没动」要能被看见）。
  private var engagements = 0
  private(set) var available = false
  private(set) var unavailableReason: String? = nil
  private var thread: Thread?
  /// 上一次把宿主拉起来是什么时候（重启限流用）。
  private var lastHostStartAt = Date.distantPast
  private var hostRestarts = 0
  /// 重拉次数用完之后不再拉。status 要能把这件事说出来。
  private var hostRestartsExhausted = false
  /// 宿主最近说过的话（每次真的写名单都有一行）。
  fileprivate var hostLog: [String] = []

  /// 兜底 ①：启动时**无条件**清一次，再启动。清的是上一条命留下的残留——helper 崩在
  /// 三道兜底都没跑到的地方（SIGKILL 打在宿主和 helper 上），名单会活过进程。
  ///
  /// 「先问协调点还有没有别人在挡、有就不清」这条改法试过，不留：它把启动时的正确性
  /// 拴在别人的心跳上，而失手方向是**名单残留**（用户切不动应用、没有任何界面提示）。
  /// 换到的只有 ≤50ms——同伴的宿主靠 `hijacked` 判据把名单重新写回去所需的时间。
  /// 详见 LSFrontGateSyms 里那段实测。
  func start() {
    guard thread == nil else { return }
    guard let syms = LSFrontGateSyms.shared else {
      unavailableReason = LSFrontGateSyms.unavailableReason ?? "LaunchServices symbols unavailable"
      return
    }
    _ = syms.clear()
    if TEST_SEAM_FRONT_GATE_OFF {
      unavailableReason = "disabled by AGENT_ON_MAC_TEST_FRONT_GATE=off"
      return
    }
    guard spawnHost() else { return }
    let t = Thread { [weak self] in self?.loop() }
    t.name = "agent-on-mac.frontgate"
    t.qualityOfService = .utility
    thread = t
    t.start()
  }

  /// 宿主没了之后重新拉一个。对账线程调，限流在那边。
  private func restartHost() {
    _ = spawnHost()
  }

  /// 起 `axd --front-gate-host <自己的 pid>`，等它的第一行。成功返回 true。
  @discardableResult
  private func spawnHost() -> Bool {
    guard let exe = Bundle.main.executableURL else {
      lock.lock()
      unavailableReason = "cannot locate this helper's own executable to start the gate host"
      lock.unlock()
      return false
    }
    let proc = Process()
    proc.executableURL = exe
    proc.arguments = ["--front-gate-host", String(getpid())]
    let inPipe = Pipe()
    let outPipe = Pipe()
    proc.standardInput = inPipe
    proc.standardOutput = outPipe
    // stderr 也进同一根管子：Swift 运行时的崩溃信息只往 stderr 写，丢掉它就等于
    // 「宿主没了」永远查不出为什么。它和逐拍日志一起进 `frontGateHostLog`。
    proc.standardError = outPipe
    do { try proc.run() } catch {
      lock.lock()
      unavailableReason = "could not start the gate host: \(error.localizedDescription)"
      lock.unlock()
      return false
    }
    // 宿主的第一行是 ready 或 error。等 3 秒；等不到就当它不可用（并收掉它）。
    let sem = DispatchSemaphore(value: 0)
    var first: String?
    let firstLock = NSLock()
    Thread { [weak self] in
      var buf = Data()
      while true {
        let d = outPipe.fileHandleForReading.availableData
        if d.isEmpty { break }
        buf.append(d)
        if let nl = buf.firstIndex(of: 0x0A) {
          firstLock.lock(); first = String(data: buf[..<nl], encoding: .utf8); firstLock.unlock()
          buf = buf[buf.index(after: nl)...]  // 第一行之后的部分不能丢：下面的尾巴要接着读
          break
        }
      }
      sem.signal()
      // 宿主的逐拍日志（以及它的 stderr）不进 helper 的协议流，但也不该丢：写错名单和
      // 没写名单从外面看一样安静。留最近 20 行，status 里报出来。
      var tail = Data(buf)
      while true {
        let d = outPipe.fileHandleForReading.availableData
        if d.isEmpty { break }
        tail.append(d)
        guard let text = String(data: tail, encoding: .utf8) else { tail = Data(); continue }
        var lines = text.split(separator: "\n", omittingEmptySubsequences: true).map(String.init)
        if !text.hasSuffix("\n"), let last = lines.popLast() {
          tail = Data(last.utf8)
        } else {
          tail = Data()
        }
        guard let self else { return }
        self.lock.lock()
        self.hostLog.append(contentsOf: lines)
        if self.hostLog.count > 20 { self.hostLog.removeFirst(self.hostLog.count - 20) }
        self.lock.unlock()
      }
      // 读到 EOF = 宿主走了。它是**怎么**走的要写下来：干净退出（自己判断父进程没了、
      // 心跳过期）和被信号打死是两种完全不同的故障，而从「闸门没了」这一个现象上分不开。
      proc.waitUntilExit()
      let how =
        proc.terminationReason == .uncaughtSignal
        ? "killed by signal \(proc.terminationStatus)"
        : "exited with status \(proc.terminationStatus)"
      guard let self else { return }
      // 宿主是被 SIGKILL 打死的话，它的 atexit 和信号处理器**一个都没跑**——名单原样
      // 立在那儿，而 helper 还活着（三道兜底管的都是 helper 自己死）。这时候没人会去撤它：
      // 重拉起来的新宿主会重写，但**重拉次数用完之后就再也没有新宿主了**，名单就此永久
      // 立着，用户切不动那个应用而且没有任何提示。实测（2026-09-05 16:1x，frontgate 第六节
      // 连打六次宿主）：第 6 次之后 `permfront` 读回 count=129。
      // 所以 helper 这边一发现宿主没了就自己清一次——它有同一套符号，不需要经宿主。
      // 紧接着还会重拉的话，新宿主下一拍就把名单重新立起来（≤50ms），不影响遮挡。
      _ = LSFrontGateSyms.shared?.clear()
      self.lock.lock()
      self.hostLog.append("{\"op\":\"host_gone\",\"pid\":\(proc.processIdentifier),\"how\":\"\(how)\"}")
      if self.hostLog.count > 20 { self.hostLog.removeFirst(self.hostLog.count - 20) }
      if self.hostPid == proc.processIdentifier {
        frontGateHostWriteFd = -1  // 宿主没了：处理器不该再往一根断掉的管子里写
        self.available = false
        self.unavailableReason =
          "gate host (pid \(proc.processIdentifier)) \(how) — the millisecond guard is still "
          + "covering; a new host is started within 5s"
      }
      self.lock.unlock()
    }.start()
    let timedOut = sem.wait(timeout: .now() + 3) == .timedOut
    firstLock.lock(); let firstLine = first; firstLock.unlock()
    if timedOut || firstLine == nil || firstLine!.contains("\"error\"") {
      lock.lock()
      unavailableReason = "gate host did not come up: \(firstLine ?? "no answer within 3s")"
      lock.unlock()
      proc.terminate()
      return false
    }
    lock.lock()
    host = proc
    hostIn = inPipe.fileHandleForWriting
    frontGateHostWriteFd = inPipe.fileHandleForWriting.fileDescriptor
    hostPid = proc.processIdentifier
    available = true
    unavailableReason = nil
    lastHostStartAt = Date()
    lock.unlock()
    return true
  }

  /// 兜底 ②的 helper 侧：`atexit` 调它。**不经宿主**——宿主可能已经先走了。
  ///
  /// 信号处理器**不再**走这里（它不是 async-signal-safe）：处理器改成只往宿主的管道里
  /// `write(2)` 一行 `release`，见 helper/main.swift 里那段处理器和 `sigSafeSetPaths`。
  ///
  /// 和 `standDown()` 同一条规矩：有别的存活宿主在挡人时**不整张清**，只把自己挡的那
  /// 几个 pid 增量放回；增量走不通再退回整张清。
  func releaseImmediately() {
    lock.lock()
    let mine = blocked
    let h = hostIn
    lock.unlock()
    _ = mine  // 「只撤自己那一份」两种写法都试过、都不留，见 LSFrontGateSyms 里那段实测
    if let syms = LSFrontGateSyms.shared { _ = syms.clear() }
    if let h { try? h.write(contentsOf: Data("release\n".utf8)) }
  }

  /// `open` 拉起之前调：冻结名单，让「即将出生的那个进程」天生在名单外。
  /// 用户按 activate:true 明确要前台时**不要**调它（那时前台是我们要的）。
  func beginLaunchWindow(_ seconds: Double = FRONT_GATE_FREEZE_MAX_S) {
    guard available, !TEST_SEAM_FRONT_GATE_OFF else { return }
    // 边界 3 同样适用：人刚动过手就不冻——冻结连他自己新开的应用也挡。
    guard secondsSinceHardwareInput() >= FRONT_GUARD_USER_INPUT_S else { return }
    lock.lock()
    launchWindowUntil = Date().addingTimeInterval(min(seconds, FRONT_GATE_FREEZE_MAX_S))
    if engagedSince == nil { engagedSince = Date(); engagements += 1 }
    lock.unlock()
    send("freeze " + snapshotPids())
  }

  /// 此刻在跑的应用 pid。冻结的快照必须在**这里**取——调用方紧接着就发拉起请求，
  /// 晚一拍取到的快照会把刚出生的那个进程也含进去，冻结就白冻了。
  private func snapshotPids() -> String {
    var pids = NSWorkspace.shared.runningApplications.map { $0.processIdentifier }
    pids.append(getpid())
    return pids.map(String.init).joined(separator: ",")
  }

  /// pid 已经拿到、已经纳入守卫保护，冻结可以退回普通的「按 pid 挡」了。
  ///
  /// 这里**不直接撤闸**：撤了之后到对账线程下一拍（≤100ms）之间是一个没有任何遮挡的窗口，
  /// 而刚拉起的那个应用正好在这几十毫秒里建第一扇窗。交给下一拍按 `gatePids()` 重立。
  func endLaunchWindow() {
    lock.lock()
    launchWindowUntil = nil
    lock.unlock()
  }

  func state() -> FrontGateState {
    if TEST_SEAM_FRONT_GATE_OFF { return .disabled }
    guard available else { return .unavailable }
    lock.lock(); defer { lock.unlock() }
    return engagedSince == nil ? .off : .engaged
  }

  func statusFields() -> [String: Any] {
    lock.lock()
    let since = engagedSince
    let b = blocked.map(Int.init).sorted()
    let n = engagements
    let hp = hostPid
    let restarts = hostRestarts
    let exhausted = hostRestartsExhausted
    let log = hostLog
    lock.unlock()
    var out: [String: Any] = [
      "frontGate": state().rawValue,
      "frontGateEngagements": n,
      // 「宿主死过几次、还拉不拉」必须能被看见：宿主没了的用户侧现象是「闸门偶尔不
      // 起作用」，和「这个应用抢得比较狠」长得一模一样（2026-09-05 差点被记成后者）。
      "frontGateHostRestarts": restarts,
      "frontGateHostPid": Int(hp),
    ]
    if exhausted {
      out["frontGateHostRestartsExhausted"] = true
    }
    if !log.isEmpty { out["frontGateHostLog"] = log }
    // 别的 agent 会话此刻在挡几个 pid。恒在（0 也报），这样「没有别人」和「这一版
    // 不报这个字段」在结果里分得开。
    out["frontGateOthersBlocked"] = frontGateOthersBlockedCount()
    switch state() {
    case .engaged:
      out["frontGateNote"] =
        b.isEmpty
        ? "LSPermittedFrontASNs is up in its FROZEN form: the list is a snapshot of the apps that "
          + "existed when an open started, so the app being launched right now is born outside it "
          + "and cannot reach the front. Anything the USER launches in this window is held out too, "
          + "which is why it is bounded (\(Int(FRONT_GATE_FREEZE_MAX_S))s) and dropped as soon as "
          + "the launched pid is known."
        : "LSPermittedFrontASNs is up: everything on this login session may come to the front "
          + "EXCEPT pid(s) \(b.map(String.init).joined(separator: ", ")) — their SetFrontProcess "
          + "returns -13066. It drops within \(Int(FRONT_GATE_TICK_US / 1000))ms of the agent "
          + "finishing, and immediately on any hardware input from you."
      out["frontGateBlocked"] = b
      // 「挡的是谁」——只对本会话自己挡的那几个给名字。别人挡的只给个数，
      // 名字一个不给（协调点文件是会话级共享的，见 frontGateBlockedIdentities）。
      out["frontGateBlockedApps"] = frontGateBlockedIdentities(b)
      out["frontGateEngagedForMs"] = since.map { Int(Date().timeIntervalSince($0) * 1000) } ?? 0
    case .off:
      out["frontGateNote"] =
        "available and not engaged; the list is empty, so nothing is restricted. Held by gate "
        + "host pid \(hp), which clears the list if this helper dies (including SIGKILL)."
    case .unavailable:
      out["frontGateNote"] =
        "\(unavailableReason ?? "not started") — apps that grab the front are still handed back "
        + "by the millisecond guard (frontGuard), just after the fact instead of at the source."
        + (exhausted
          ? " GAVE UP restarting the gate host after \(FRONT_GATE_MAX_HOST_RESTARTS) attempts: "
            + "this helper will not try again, so the source-level gate is off for the rest of "
            + "its life and only frontGuard is covering. Restart the helper to get it back."
          : "")
    case .disabled:
      out["frontGateNote"] = "turned off by AGENT_ON_MAC_TEST_FRONT_GATE=off (test seam)"
    }
    return out
  }

  private func send(_ line: String) {
    guard let h = hostIn else { return }
    // 宿主没了（被人 kill 掉）时写管道会 SIGPIPE；Foundation 的 write 会抛，接住即可。
    do { try h.write(contentsOf: Data((line + "\n").utf8)) } catch {
      lock.lock(); available = false; unavailableReason = "gate host is gone"; lock.unlock()
    }
  }

  /// 对账线程。100ms 一拍，每拍回答一个问题：**此刻该挡住谁**。
  ///
  ///   · 守卫此刻保护着的 pid（托管中的、刚 open 的启动窗口期、动作观察窗内的）→ 该挡
  ///   · 其中「agent 自己要它上前台」的（activate / 带 activate 的 open）→ 不挡，先撤闸
  ///     （实验十四b 实测：闸门立着时 `activates:true` 拉新应用也上不了前台）
  ///   · 用户 1.2s 内动过硬件 → 整张撤掉。第三方替目标设前台（Cmd-Tab / 点窗口走的就是
  ///     这条）在闸门期一样被拒（实验十二），所以这条边界不能只是「不还回」。
  ///   · 一个都不用挡 → 撤闸
  ///
  /// 每拍都发 engage 兼作心跳：宿主超过 FRONT_GATE_HEARTBEAT_S 没收到就自己撤。
  private func loop() {
    while true {
      usleep(FRONT_GATE_TICK_US)
      reconcileOnce()
    }
  }

  /// 立刻对一次账，不等下一拍。
  ///
  /// `hold` 之后调。为什么需要它（2026-09-06 实测，`test/frontgate.mjs` 第 8a 段）：
  /// 从 `hold` 返回到名单真的立起来之间，1ms 采样器量到 **130–234 ms** 的空窗——
  /// 那段里**一张闸门都没有**，只有 FrontGuard 在兜，而对一个每 300ms 抢一次前台的
  /// 挑衅 fixture，FrontGuard 按「反复抢就停手」的边界会先放弃，于是它真的占到了前台
  /// （5 轮里 4 轮，单次最长 269ms）。空窗的大头是对账周期本身（100ms）。
  /// 这一下把它砍掉：`hold` 一返回，engage 就已经在去宿主的路上了。
  func engageNow() {
    // 闸门被测试缝关掉、或者从来没起来过（符号缺失 / 宿主起不来）时**什么都不做**。
    // 少了这道守卫会出事，而且实测出过：`reconcileOnce()` 里有「宿主没了就重拉」那一段，
    // 而缝下 `available` 恒为 false、`lastHostStartAt` 是 distantPast，于是第一次
    // `hold` 就把一个闸门宿主拉了起来——`AGENT_ON_MAC_TEST_FRONT_GATE=off` 当场作废
    // （test/frontgate.mjs 第七节：「缝下没有闸门宿主子进程 — frontGateHostPid=53399」）。
    if TEST_SEAM_FRONT_GATE_OFF { return }
    lock.lock()
    let started = thread != nil
    lock.unlock()
    guard started else { return }
    reconcileOnce()
  }

  /// 一拍：回答「此刻该挡住谁」，把答案送给宿主。对账线程每 100ms 调一次，
  /// `hold` 之后立刻再调一次（`engageNow`）。
  private func reconcileOnce() {
      // 宿主没了（被人 kill、自己崩了）：闸门也就没了。守卫仍在兜，但少了一层——
      // 隔 5 秒重拉一次，最多 5 次。不重拉的话，一次偶发的宿主死亡会让这台机器
      // 剩下的整个会话都退回「抢了再还」，而 status 里只有一行 unavailable。
      lock.lock()
      let waited = Date().timeIntervalSince(lastHostStartAt) > FRONT_GATE_HOST_RESTART_DELAY_S
      let needRestart = !available && hostRestarts < FRONT_GATE_MAX_HOST_RESTARTS && waited
      // 次数用完了就记下来，让 status 能说「放弃」而不是永远一行 unavailable。
      if !available, hostRestarts >= FRONT_GATE_MAX_HOST_RESTARTS, !hostRestartsExhausted {
        hostRestartsExhausted = true
        unavailableReason =
          "gate host died \(hostRestarts) times and was restarted \(hostRestarts) times; "
          + "giving up on it"
      }
      lock.unlock()
      if needRestart {
        lock.lock(); hostRestarts += 1; lastHostStartAt = Date(); lock.unlock()
        restartHost()
      }
      // 死掉的 pid 留在名单的排除项里没有意义，还会让「闸门立着」这个状态在应用退出后
      // 挂着不掉（实测过一次：fixture 被 kill -9 之后托管锁要等下一次巡检才掉）。
      var want = frontGuard.gatePids().filter { !processIsGone($0) }
      want = want.filter { !agentAskedForFront($0) }
      let humanJustMoved = secondsSinceHardwareInput() < FRONT_GUARD_USER_INPUT_S
      if humanJustMoved { want = [] }
      lock.lock()
      let freezing = (launchWindowUntil.map { Date() < $0 } ?? false) && !humanJustMoved
      if !freezing { launchWindowUntil = nil }
      let was = engagedSince != nil
      if want.isEmpty && !freezing {
        engagedSince = nil
        blocked = []
      } else {
        if !was { engagedSince = Date(); engagements += 1 }
        blocked = want
      }
      lock.unlock()
      if freezing {
        // 心跳用**不带快照**的 freeze：快照只在 beginLaunchWindow 那一刻取一次。
        send("freeze")
        return
      }
      if want.isEmpty {
        if was { send("release") }
        return
      }
      let front = SkyLightFront.shared?.frontPid() ?? -1
      send("engage " + want.map(String.init).sorted().joined(separator: ",") + " \(front)")
  }
}

let frontGate = FrontGate()
