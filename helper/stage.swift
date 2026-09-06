import AppKit
import ApplicationServices
import ImageIO
import ScreenCaptureKit

// MARK: - 舞台：agent 自己的显示器
//
// agent 开的窗口放到一块用户看不见的显示器上，用户通过一个画中画看过程、随时接管，
// 主屏上什么都不盖。显示器是私有 `CGVirtualDisplay` 系列类建的（原型见
// docs/experiments/no-foreground/vd.m、vdhold.m）：普通进程就能建，进程退出即消失，
// `CGDisplayCreateImage` 能截到完整画面。它还有自己的 Space——用户停在全屏 Space 时，
// 主屏上别的应用的窗口对 AX 一律隐藏（AXWindows=0），搬到舞台后 AX 重新看得见。
//
// 私有类一律 `NSClassFromString` + 运行时选择器调用：系统没有这些类时报
// `stage_unavailable`，绝不在链接期或运行期崩掉。
//
// 搬窗两条路：公开的 AX `kAXPositionAttribute`（AX 看得见窗口时），和 SkyLight 的 Space 桥接
// 操作先把窗口挪进舞台的 Space、让 AX 重新看得见、再由 AX 写位置（AX 看不见时——用户在全屏
// Space 就是这种）。两条都不成就如实报错，不假装搬过去了。事件记录投递拖标题栏试过四次，
// 窗口一次都没动（docs/NO-FOREGROUND-ROUTES.md），没有并进来。

typealias StageMsgSendInitMode = @convention(c) (UnsafeRawPointer, Selector, UInt32, UInt32, Double)
  -> UnsafeRawPointer?
typealias StageMsgSendBoolObj = @convention(c) (UnsafeRawPointer, Selector, UnsafeRawPointer) -> Bool

/// 私有类的入口。这套类没有公开头文件，别人的 macOS 上可能没有、可能改了签名——
/// 所以每一级都在运行时确认：类在不在、选择器响不响应、KVC 的 setter 在不在、
/// init 返不返回对象、applySettings 返回什么、活动显示器列表是不是真的多了一块。
/// 哪一级不成立就在那一级报 `stage_unavailable` 并说缺什么，绝不崩。
struct VirtualDisplayAPI {
  let descriptorClass: AnyClass
  let modeClass: AnyClass
  let settingsClass: AnyClass
  let displayClass: AnyClass
  let msgSend: UnsafeMutableRawPointer

  static let selInitMode = NSSelectorFromString("initWithWidth:height:refreshRate:")
  static let selInitDisplay = NSSelectorFromString("initWithDescriptor:")
  static let selApply = NSSelectorFromString("applySettings:")
  static let selDisplayID = NSSelectorFromString("displayID")

  /// nil 时 `missing` 说明缺的是哪一样。
  static let probe: (api: VirtualDisplayAPI?, missing: String?) = {
    let names = ["CGVirtualDisplayDescriptor", "CGVirtualDisplayMode", "CGVirtualDisplaySettings",
                 "CGVirtualDisplay"]
    let classes: [AnyClass?] = names.map { NSClassFromString($0) }
    if let i = classes.firstIndex(where: { $0 == nil }) {
      return (nil, "class \(names[i]) is not present on this macOS")
    }
    guard let send = dlsym(dlopen(nil, RTLD_NOW), "objc_msgSend") else {
      return (nil, "objc_msgSend could not be resolved")
    }
    let api = VirtualDisplayAPI(
      descriptorClass: classes[0]!, modeClass: classes[1]!, settingsClass: classes[2]!,
      displayClass: classes[3]!, msgSend: send)
    let checks: [(AnyClass, Selector)] = [
      (api.modeClass, selInitMode), (api.displayClass, selInitDisplay),
      (api.displayClass, selApply), (api.displayClass, selDisplayID),
    ]
    for check in checks where !check.0.instancesRespond(to: check.1) {
      return (nil, "\(NSStringFromClass(check.0)) does not respond to \(NSStringFromSelector(check.1))")
    }
    return (api, nil)
  }()

  static var shared: VirtualDisplayAPI? { probe.api }

  /// `alloc` 的 +1 由随后的 init 消耗并原样返回：alloc 的结果按 +0 取、init 的结果按 +1 取。
  private func alloc(_ cls: AnyClass) -> AnyObject? {
    (cls as AnyObject).perform(NSSelectorFromString("alloc"))?.takeUnretainedValue()
  }

  func makeMode(width: UInt32, height: UInt32, refresh: Double) -> AnyObject? {
    guard let raw = alloc(modeClass) else { return nil }
    let f = unsafeBitCast(msgSend, to: StageMsgSendInitMode.self)
    guard let p = f(Unmanaged.passUnretained(raw).toOpaque(), VirtualDisplayAPI.selInitMode, width, height, refresh)
    else { return nil }
    return Unmanaged<AnyObject>.fromOpaque(p).takeRetainedValue()
  }

  /// 描述符不全时这里返回 nil（实测：只给 name/maxPixels 就是 nil），调用方据此报缺什么。
  func makeDisplay(descriptor: AnyObject) -> AnyObject? {
    guard let raw = alloc(displayClass) else { return nil }
    return raw.perform(VirtualDisplayAPI.selInitDisplay, with: descriptor)?.takeRetainedValue()
  }

  func applySettings(_ display: AnyObject, _ settings: AnyObject) -> Bool {
    let f = unsafeBitCast(msgSend, to: StageMsgSendBoolObj.self)
    return f(Unmanaged.passUnretained(display).toOpaque(), VirtualDisplayAPI.selApply,
      Unmanaged.passUnretained(settings).toOpaque())
  }

  /// KVC 写一个 @property。setter 不存在时 `setValue(_:forKey:)` 会抛 ObjC 异常，
  /// Swift 接不住——所以先问 setter 在不在，不在就返回 false 让调用方决定。
  static func kvcSet(_ obj: NSObject, _ key: String, _ value: Any) -> Bool {
    let setter = NSSelectorFromString("set" + key.prefix(1).uppercased() + key.dropFirst() + ":")
    guard obj.responds(to: setter) else { return false }
    obj.setValue(value, forKey: key)
    return true
  }
}

/// 显示器身份里的 serialNum。见下面 descriptor 里那段实测注释：它必须随几何变，
/// 否则 WindowServer 会拿记忆里的旧尺寸盖掉这次要的尺寸。
func stageSerial(width: Int, height: Int, hiDPI: Bool) -> UInt32 {
  UInt32(truncatingIfNeeded: (width &* 4096 &+ height) &* 2 &+ (hiDPI ? 1 : 0))
}

/// 在**当前进程**里建一块虚拟显示器，逐级探测，任何一级不成立就抛 stage_unavailable。
/// 只有舞台宿主进程调它——见 stageHostMain。
func createVirtualDisplayInProcess(width: Int, height: Int, hiDPI: Bool) throws
  -> (holder: AnyObject, id: CGDirectDisplayID, bounds: CGRect, appearedMs: Int)
{
  guard let api = VirtualDisplayAPI.shared else {
    throw HelperError(
      "stage_unavailable: \(VirtualDisplayAPI.probe.missing ?? "the CGVirtualDisplay classes are missing"), "
        + "so a stage cannot be created on this macOS. Windows can still be driven where they are.")
  }
  let w = max(640, min(width, 7680)), h = max(480, min(height, 4320))
  // 描述符和设置都是普通 @property，KVC 写得进去；点/尺寸包成 NSValue 由 KVC 拆箱。
  // 这一整套都是必需的：实测只给 name/maxPixels 时 initWithDescriptor: 返回 nil。
  let desc = (api.descriptorClass as! NSObject.Type).init()
  let mmW = 500.0 * Double(w) / 1920.0  // 物理尺寸按 1920 宽 ≈ 500mm 给，不给会算出离谱的 DPI
  let props: [(String, Any)] = [
    ("name", "agent-on-mac stage"),
    ("maxPixelsWide", NSNumber(value: UInt32(w))),
    ("maxPixelsHigh", NSNumber(value: UInt32(h))),
    ("vendorID", NSNumber(value: UInt32(0x1234))), ("productID", NSNumber(value: UInt32(0x5678))),
    // serialNum **按请求的几何算**，不是固定的 1。这是实测出来的（2026-09-05）：
    // WindowServer 把「这块显示器上次是多大、摆在哪」按显示器身份（vendor/product/serial
    // 推出来的 UUID）记在 /Library/Preferences/com.apple.windowserver.displays.plist 里，
    // 下次同一身份出现就**照记忆恢复**，压过我们只提供的那一个模式。本机的表现是：
    // 舞台实验（20260905-stagehost.m）用同一身份建过一块 1600×900 的，于是此后产品要
    // 1920×1080 拿回来的一律是 1600×900（`CurrentInfo {Wide:1600, High:900, OriginX:-1600}`
    // 就在那份 plist 里）。A/B：同身份要 1920×1080 → 1600×900；换一个没用过的 serial
    // → 1920×1080（两次都是）。按几何算 serial 兼顾两头：同一尺寸的身份是稳定的
    // （plist 不会每次建舞台就长一条），不同尺寸各有自己的身份（要多大就是多大）。
    ("serialNum", NSNumber(value: stageSerial(width: w, height: h, hiDPI: hiDPI))),
    ("sizeInMillimeters", NSValue(size: NSSize(width: mmW, height: mmW * Double(h) / Double(w)))),
    ("redPrimary", NSValue(point: NSPoint(x: 0.64, y: 0.33))),
    ("greenPrimary", NSValue(point: NSPoint(x: 0.30, y: 0.60))),
    ("bluePrimary", NSValue(point: NSPoint(x: 0.15, y: 0.06))),
    ("whitePoint", NSValue(point: NSPoint(x: 0.3127, y: 0.3290))),
    ("queue", DispatchQueue.main),
  ]
  for (k, v) in props where !VirtualDisplayAPI.kvcSet(desc, k, v) {
    throw HelperError("stage_unavailable: CGVirtualDisplayDescriptor has no setter for \(k) on this macOS")
  }
  guard let vd = api.makeDisplay(descriptor: desc) else {
    throw HelperError(
      "stage_unavailable: -[CGVirtualDisplay initWithDescriptor:] returned nil — this macOS wants "
        + "something in the descriptor this build does not set")
  }
  guard let mode = api.makeMode(width: UInt32(w), height: UInt32(h), refresh: 60) else {
    throw HelperError("stage_unavailable: -[CGVirtualDisplayMode initWithWidth:height:refreshRate:] returned nil")
  }
  let settings = (api.settingsClass as! NSObject.Type).init()
  guard VirtualDisplayAPI.kvcSet(settings, "modes", [mode]) else {
    throw HelperError("stage_unavailable: CGVirtualDisplaySettings has no setter for modes on this macOS")
  }
  _ = VirtualDisplayAPI.kvcSet(settings, "hiDPI", NSNumber(value: hiDPI))
  let before = Set(StageManager.activeDisplayIDs())
  guard api.applySettings(vd, settings) else {
    throw HelperError("stage_unavailable: -[CGVirtualDisplay applySettings:] returned NO")
  }
  let id = ((vd.value(forKey: "displayID") as? NSNumber)?.uint32Value) ?? 0
  guard id != 0 else {
    throw HelperError("stage_unavailable: the virtual display reports displayID 0 after applySettings")
  }
  // 显示器要过一次显示重排才真的在活动列表里。轮询到它出现为止，最多 6 秒。
  let t0 = Date()
  var b = CGRect.zero
  while Date().timeIntervalSince(t0) < 6 {
    b = CGDisplayBounds(id)
    if b.width > 0, StageManager.activeDisplayIDs().contains(id) { break }
    usleep(50_000)
  }
  let after = Set(StageManager.activeDisplayIDs())
  guard b.width > 0, after.contains(id), after.count == before.count + 1 else {
    throw HelperError(
      "stage_unavailable: applySettings succeeded but the active display list did not gain a "
        + "display \(id) (before \(before.count), after \(after.count); waited 6s)")
  }
  return (vd, id, b, Int(Date().timeIntervalSince(t0) * 1000))
}

/// 舞台宿主：`axd --stage-host <w> <h> <hiDPI>`，一个只持有一块虚拟显示器的子进程。
///
/// 为什么要单独一个进程：CGVirtualDisplay 没有任何"拆掉"的方法（运行时方法表里只有
/// dealloc），而**释放最后一个引用也不会让显示器消失**——实测在独立进程里把对象置 nil、
/// 等 5 秒，CGGetActiveDisplayList 仍然多一块；进程一退出它才没了。所以"释放舞台"
/// 只能是"结束持有它的进程"，而 helper 自己不能为此退出——托管、守卫、面板都在它身上。
///
/// 宿主每 200ms 看一眼父进程还在不在（被 kill -9 的父进程留不下任何通知，只有 getppid
/// 变成 1 这一个信号），父进程没了就退出——显示器随之消失，用户的桌面不会留下一块幽灵屏。
func stageHostMain(_ args: [String]) -> Never {
  setbuf(stdout, nil)
  signal(SIGTERM) { _ in exit(0) }
  signal(SIGINT) { _ in exit(0) }
  signal(SIGHUP) { _ in exit(0) }
  func say(_ obj: [String: Any]) {
    if let d = try? JSONSerialization.data(withJSONObject: obj) {
      FileHandle.standardOutput.write(d)
      FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    }
  }
  let w = args.count > 2 ? Int(args[2]) ?? 1920 : 1920
  let h = args.count > 3 ? Int(args[3]) ?? 1080 : 1080
  let hi = args.count > 4 ? args[4] == "1" : false
  var holder: AnyObject? = nil
  do {
    let r = try createVirtualDisplayInProcess(width: w, height: h, hiDPI: hi)
    holder = r.holder
    say([
      "displayID": Int(r.id), "appearedAfterMs": r.appearedMs, "pid": Int(getpid()),
      "bounds": [Int(r.bounds.minX), Int(r.bounds.minY), Int(r.bounds.width), Int(r.bounds.height)],
    ])
  } catch let e as HelperError {
    say(["error": e.message])
    exit(1)
  } catch {
    say(["error": "stage_unavailable: \(error)"])
    exit(1)
  }
  let parent = getppid()
  while true {
    RunLoop.main.run(until: Date().addingTimeInterval(0.2))
    if getppid() != parent { break }  // 父进程没了（被 kill -9 也一样）——跟着退
  }
  withExtendedLifetime(holder) {}
  exit(0)
}

// MARK: - 第二条搬窗路：SkyLight 的 Space 桥接操作
//
// 线索来自 Claude 桌面版 app-cu-helper 的静态分析（docs/PRIOR-ART-CLAUDE-CU.md）：它搬窗用
// 的是 Obj-C 对象 `SLSBridgedMoveWindowsToManagedSpaceOperation`（`initWithWindows:spaceID:`），
// 不是实验七里从普通进程调了无效的 C 函数 `SLSMoveWindowsToManagedSpace`。运行时方法表：
// 这个操作只有 `invokeFallback`，执行它的是实现 `SLSWindowManagementBridgeDelegate` 协议的对象
// ——SkyLight 里现成的一个是 `SLSWindowManagementFallbackBridge`（`perform…Operation:`）。
// 两条都试：先交给 FallbackBridge，再直接 invokeFallback；每一步只看
// `SLSCopySpacesForWindows` 有没有变——变了才算数。全部走运行时查找，类不在就报 unavailable。
typealias SLSMainConnFn = @convention(c) () -> Int32
typealias SLSCopyDisplaySpacesFn = @convention(c) (Int32) -> Unmanaged<CFArray>?
typealias SLSCopySpacesForWindowsFn = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
typealias StageMsgSendInitWindows = @convention(c) (UnsafeRawPointer, Selector, UnsafeRawPointer, UInt64)
  -> UnsafeRawPointer?

struct SpaceBridge {
  let cid: Int32
  let copyDisplaySpaces: SLSCopyDisplaySpacesFn
  let copySpacesForWindows: SLSCopySpacesForWindowsFn
  let opClass: AnyClass
  let bridgeClass: AnyClass?
  let msgSend: UnsafeMutableRawPointer

  static let probe: (api: SpaceBridge?, missing: String?) = {
    guard let h = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW),
      let mc = dlsym(h, "SLSMainConnectionID"), let ds = dlsym(h, "SLSCopyManagedDisplaySpaces"),
      let sw = dlsym(h, "SLSCopySpacesForWindows"), let send = dlsym(dlopen(nil, RTLD_NOW), "objc_msgSend")
    else { return (nil, "SkyLight does not export the Space query functions") }
    guard let op = NSClassFromString("SLSBridgedMoveWindowsToManagedSpaceOperation") else {
      return (nil, "class SLSBridgedMoveWindowsToManagedSpaceOperation is not present")
    }
    guard op.instancesRespond(to: NSSelectorFromString("initWithWindows:spaceID:")),
      op.instancesRespond(to: NSSelectorFromString("invokeFallback"))
    else { return (nil, "SLSBridgedMoveWindowsToManagedSpaceOperation changed its selectors") }
    let bridge: AnyClass? = NSClassFromString("SLSWindowManagementFallbackBridge")
    return (SpaceBridge(
      cid: unsafeBitCast(mc, to: SLSMainConnFn.self)(),
      copyDisplaySpaces: unsafeBitCast(ds, to: SLSCopyDisplaySpacesFn.self),
      copySpacesForWindows: unsafeBitCast(sw, to: SLSCopySpacesForWindowsFn.self),
      opClass: op, bridgeClass: bridge, msgSend: send), nil)
  }()

  /// 某块显示器当前 Space 的 id。显示器按 UUID 对，SLSCopyManagedDisplaySpaces 就是这么标的。
  func currentSpace(of display: CGDirectDisplayID) -> UInt64? {
    guard let uuidRef = CGDisplayCreateUUIDFromDisplayID(display)?.takeRetainedValue(),
      let uuid = CFUUIDCreateString(nil, uuidRef) as String?,
      let arr = copyDisplaySpaces(cid)?.takeRetainedValue() as? [[String: Any]]
    else { return nil }
    for d in arr where (d["Display Identifier"] as? String)?.uppercased() == uuid.uppercased() {
      return (d["Current Space"] as? [String: Any])?["id64"] as? UInt64
    }
    return nil
  }

  func spaces(of window: CGWindowID) -> [UInt64] {
    let arr = copySpacesForWindows(cid, 0x7, [NSNumber(value: window)] as CFArray)?.takeRetainedValue()
    return (arr as? [NSNumber])?.map { $0.uint64Value } ?? []
  }

  /// 返回走通的那一步的名字；都没动就 nil。`evidence` 记每一步前后的 Space 列表。
  func move(window: CGWindowID, to space: UInt64, evidence: inout [String]) -> String? {
    guard let raw = (opClass as AnyObject).perform(NSSelectorFromString("alloc"))?.takeUnretainedValue()
    else { evidence.append("alloc returned nil"); return nil }
    let f = unsafeBitCast(msgSend, to: StageMsgSendInitWindows.self)
    let wins = [NSNumber(value: window)] as NSArray
    guard let p = f(Unmanaged.passUnretained(raw).toOpaque(), NSSelectorFromString("initWithWindows:spaceID:"),
      Unmanaged.passUnretained(wins).toOpaque(), space)
    else { evidence.append("initWithWindows:spaceID: returned nil"); return nil }
    let op = Unmanaged<AnyObject>.fromOpaque(p).takeRetainedValue()
    func landed(_ tag: String) -> Bool {
      let t0 = Date()
      var now: [UInt64] = []
      while Date().timeIntervalSince(t0) < 1.0 {
        now = spaces(of: window)
        if now.contains(space) { break }
        usleep(50_000)
      }
      evidence.append("\(tag): window \(window) spaces \(now) (target \(space))")
      return now.contains(space)
    }
    if let bc = bridgeClass, let bridge = (bc as! NSObject.Type).init() as NSObject?,
      bridge.responds(to: NSSelectorFromString("performAsynchronousBridgedWindowManagementOperation:"))
    {
      _ = bridge.perform(NSSelectorFromString("performAsynchronousBridgedWindowManagementOperation:"), with: op)
      if landed("FallbackBridge.performAsynchronous…") { return "space_bridge" }
    } else {
      evidence.append("SLSWindowManagementFallbackBridge unavailable")
    }
    _ = op.perform(NSSelectorFromString("invokeFallback"))
    if landed("op.invokeFallback") { return "space_bridge_fallback" }
    return nil
  }
}

/// 舞台画中画：NON-ACTIVATING 的浮动面板，和 ConfirmPanel 同一条硬规矩——绝不成为
/// key/main，点它不会把 helper 抬到前台、不会把用户正看着的应用挤出前台。
final class StagePanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

/// 搬上舞台的一个窗口：记住它原来在哪，release / 接管时按这个搬回去。
struct StagedWindow {
  let pid: pid_t
  let appName: String
  let windowID: CGWindowID
  let title: String
  let originalFrame: CGRect
  let method: String  // "ax" | "space_bridge+ax" | "space_bridge_fallback+ax"
  /// 搬走之前它是不是原生全屏。**必须记**：给一扇全屏窗口写 AXPosition 会把它踢出全屏，
  /// 而踢出全屏之后它的 frame 已经变了——照那个 frame 搬回去，用户拿回来的是一扇
  /// 「位置对了、但不再全屏、而且矮了一截」的窗口，看起来像应用自己出了毛病。
  /// 实测（2026-09-06，企业微信全屏于 1920×1080）：搬之前 [0,0,1920,1080]，
  /// 一次 stage move 之后 [0,25,1920,989]，move back 之后仍然 [0,25,1920,989]；
  /// 写 AXSize 也拉不回去（应用自己钳制），只有把 AXFullScreen 写回 true 才复原。
  var wasFullScreen = false
}

final class StageManager: NSObject, NSWindowDelegate {
  /// 命令来自 stdin 线程，画中画的「接管」来自 main；搬窗/释放的临界区用它串起来。
  private let mutex = NSLock()
  /// 持有显示器的宿主子进程（见 stageHostMain）。它活着 = 舞台在。
  private var host: Process?
  private(set) var displayID: CGDirectDisplayID = 0
  private(set) var bounds: CGRect = .zero
  private var requested: (width: Int, height: Int, hiDPI: Bool) = (0, 0, false)
  private var createdAt: Date?
  private(set) var staged: [StagedWindow] = []
  private var hostDiedNote: String?

  // 画中画（只在 main 上碰）
  private var panel: StagePanel?
  private var imageView: NSImageView?
  private var captionLabel: NSTextField?
  private var frameTimer: DispatchSourceTimer?
  private var retired = false

  var active: Bool { host?.isRunning == true && displayID != 0 }

  // MARK: 显示器

  static func activeDisplayIDs() -> [CGDirectDisplayID] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var n: UInt32 = 0
    CGGetActiveDisplayList(UInt32(ids.count), &ids, &n)
    return Array(ids.prefix(Int(n)))
  }

  /// 宿主意外死了（被人杀、崩了）：显示器已随之消失，状态跟着清掉，搬上去的窗口
  /// 系统会自己挪回主屏（落点由系统定）；记一句给 status 看。
  private func syncHostLocked() {
    guard let h = host, !h.isRunning else { return }
    hostDiedNote = "the stage host process exited on its own (status \(h.terminationStatus)); the display is gone and its windows were placed back by the system"
    host = nil
    displayID = 0
    bounds = .zero
    createdAt = nil
    onMain { self.hidePanel() }
  }

  func create(width: Int, height: Int, hiDPI: Bool) throws -> [String: Any] {
    // 宿主进程之前先在本进程探一遍类和选择器：缺就地报，不用起进程。
    if let missing = VirtualDisplayAPI.probe.missing {
      throw HelperError(
        "stage_unavailable: \(missing), so a stage cannot be created on this macOS. Windows can "
          + "still be driven where they are.")
    }
    mutex.lock(); defer { mutex.unlock() }
    syncHostLocked()
    if active { return statusLocked(extra: ["alreadyActive": true]) }
    let w = max(640, min(width, 7680)), h = max(480, min(height, 4320))
    guard let exe = Bundle.main.executableURL else {
      throw HelperError("stage_unavailable: cannot locate this helper's own executable to start the stage host")
    }
    let proc = Process()
    proc.executableURL = exe
    proc.arguments = ["--stage-host", String(w), String(h), hiDPI ? "1" : "0"]
    let out = Pipe()
    proc.standardOutput = out
    proc.standardError = FileHandle.nullDevice
    proc.standardInput = FileHandle.nullDevice
    do { try proc.run() } catch {
      throw HelperError("stage_unavailable: could not start the stage host: \(error.localizedDescription)")
    }
    // 宿主的第一行就是答案（显示器号 + bounds，或错误）。最多等 10 秒。
    let sem = DispatchSemaphore(value: 0)
    var firstLine: String?
    Thread {
      var buf = Data()
      while true {
        let chunk = out.fileHandleForReading.availableData
        if chunk.isEmpty { break }
        buf.append(chunk)
        if let nl = buf.firstIndex(of: 0x0A) {
          firstLine = String(data: buf[buf.startIndex..<nl], encoding: .utf8)
          break
        }
      }
      sem.signal()
    }.start()
    if sem.wait(timeout: .now() + 10) == .timedOut || firstLine == nil {
      proc.terminate()
      throw HelperError("stage_unavailable: the stage host did not report within 10s")
    }
    guard let data = firstLine!.data(using: .utf8),
      let rep = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else {
      proc.terminate()
      throw HelperError("stage_unavailable: the stage host answered something unreadable: \(firstLine!)")
    }
    if let err = rep["error"] as? String { throw HelperError(err) }
    guard let idNum = rep["displayID"] as? Int, let arr = rep["bounds"] as? [Int], arr.count == 4 else {
      proc.terminate()
      throw HelperError("stage_unavailable: the stage host reported no display: \(firstLine!)")
    }
    let id = CGDirectDisplayID(idNum)
    var b = CGRect(x: arr[0], y: arr[1], width: arr[2], height: arr[3])
    // 舞台必须落在所有现有显示器之外：系统把它接在哪里我们说了不算（本机接在主屏右侧），
    // 多显示器机器上可能和某块屏重叠，那样窗口"搬到舞台"就还在用户眼前。重叠就用公开的
    // CGConfigureDisplayOrigin 把它挪到所有显示器包围盒的右侧；挪不动就不算建成。
    var relocated: [String: Any]? = nil
    let others = StageManager.activeDisplayIDs().filter { $0 != id }.map { CGDisplayBounds($0) }
    if others.contains(where: { $0.intersects(b) }) {
      let union = others.reduce(CGRect.null) { $0.union($1) }
      let want = CGPoint(x: union.maxX, y: 0)
      var cfg: CGDisplayConfigRef? = nil
      var err = CGBeginDisplayConfiguration(&cfg)
      if err == .success, let cfg = cfg {
        err = CGConfigureDisplayOrigin(cfg, id, Int32(want.x), Int32(want.y))
        if err == .success { err = CGCompleteDisplayConfiguration(cfg, .forSession) } else {
          CGCancelDisplayConfiguration(cfg)
        }
      }
      let t1 = Date()
      while Date().timeIntervalSince(t1) < 3 {
        b = CGDisplayBounds(id)
        if !others.contains(where: { $0.intersects(b) }) { break }
        usleep(100_000)
      }
      let stillOverlaps = others.contains(where: { $0.intersects(b) })
      relocated = ["to": [Int(want.x), Int(want.y)], "error": Int(err.rawValue), "overlapsAfter": stillOverlaps]
      if stillOverlaps {
        proc.terminate()
        throw HelperError(
          "stage_unavailable: the virtual display \(id) overlaps an existing display at "
            + "\(Int(b.minX)),\(Int(b.minY)) and CGConfigureDisplayOrigin could not move it clear "
            + "(error \(err.rawValue)); a stage the user can see is not a stage")
      }
    }
    host = proc
    displayID = id
    bounds = b
    requested = (w, h, hiDPI)
    createdAt = Date()
    hostDiedNote = nil
    var out2 = statusLocked()
    out2["created"] = true
    out2["appearedAfterMs"] = rep["appearedAfterMs"] ?? 0
    out2["hostPid"] = Int(proc.processIdentifier)
    if let r = relocated { out2["relocated"] = r }
    return out2
  }

  func status() -> [String: Any] {
    mutex.lock(); defer { mutex.unlock() }
    syncHostLocked()
    return statusLocked()
  }

  private func statusLocked(extra: [String: Any] = [:]) -> [String: Any] {
    var d: [String: Any] = [
      "active": active,
      "available": VirtualDisplayAPI.shared != nil,
      "unavailableBecause": VirtualDisplayAPI.probe.missing as Any,
      "activeDisplays": StageManager.activeDisplayIDs().count,
      "screenRecording": CGPreflightScreenCaptureAccess(),
      "backgroundPointer": BackgroundPointer.status().available,
    ]
    if active {
      // bounds 每次现读：显示重排后系统可能把它挪到别的位置
      let b = CGDisplayBounds(displayID)
      if b.width > 0 { bounds = b }
      d["displayID"] = Int(displayID)
      d["bounds"] = [Int(bounds.minX), Int(bounds.minY), Int(bounds.width), Int(bounds.height)]
      d["requested"] = ["width": requested.width, "height": requested.height, "hiDPI": requested.hiDPI]
      if let c = createdAt { d["ageSeconds"] = Int(Date().timeIntervalSince(c)) }
      if let h = host { d["hostPid"] = Int(h.processIdentifier) }
    }
    if let n = hostDiedNote { d["hostDied"] = n }
    d["windows"] = staged.map { s -> [String: Any] in
      [
        "pid": Int(s.pid), "app": s.appName, "window": Int(s.windowID), "title": s.title,
        "method": s.method,
        "from": [Int(s.originalFrame.minX), Int(s.originalFrame.minY),
                 Int(s.originalFrame.width), Int(s.originalFrame.height)],
      ]
    }
    let pipVisible = onMain { self.panel?.isVisible ?? false }
    var pip: [String: Any] = ["visible": pipVisible]
    if pipVisible, let f = onMain({ self.panel?.frame }) {
      let H = primaryScreenHeight()  // 唯一一处定义，见 helper/main.swift 的 primaryScreenHeight
      pip["frame"] = [Int(f.minX), Int(H - f.maxY), Int(f.width), Int(f.height)]
    }
    d["pip"] = pip
    for (k, v) in extra { d[k] = v }
    return d
  }

  func release() throws -> [String: Any] {
    mutex.lock(); defer { mutex.unlock() }
    syncHostLocked()
    guard active, let h = host else {
      return statusLocked(extra: ["released": false, "note": "no stage was active"])
    }
    let back = moveBackLocked(pid: nil)
    onMain { self.hidePanel() }
    let id = displayID
    let t0 = Date()
    h.terminate()  // 宿主退出，显示器随之消失（见 stageHostMain 的注释）
    while Date().timeIntervalSince(t0) < 4, StageManager.activeDisplayIDs().contains(id) {
      if Date().timeIntervalSince(t0) > 2, h.isRunning { kill(h.processIdentifier, SIGKILL) }
      usleep(50_000)
    }
    host = nil
    displayID = 0
    bounds = .zero
    createdAt = nil
    var out = statusLocked()
    out["released"] = true
    out["displayGone"] = !StageManager.activeDisplayIDs().contains(id)
    out["goneAfterMs"] = Int(Date().timeIntervalSince(t0) * 1000)
    out["movedBack"] = back.moved
    if !back.failed.isEmpty { out["moveBackFailed"] = back.failed }
    return out
  }

  /// 退出收尾：把窗口搬回去、结束宿主。宿主自己也盯着父进程，helper 被 kill -9 时它照样退。
  func retire() {
    guard !retired else { return }
    retired = true
    guard active else { return }
    _ = moveBackLocked(pid: nil)
    host?.terminate()
  }

  // MARK: 搬窗

  /// `via`: nil 自动（AX → Space 桥接）；"ax" / "space" 强制一条路（测试用）。
  func move(app: NSRunningApplication, window: Any?, via: String?) throws -> [String: Any] {
    mutex.lock(); defer { mutex.unlock() }
    syncHostLocked()
    guard active else {
      throw HelperError("stage_not_active: create the stage first (desktop_session {op:\"stage\", stage:\"create\"})")
    }
    let pid = app.processIdentifier
    let name = app.localizedName ?? "pid \(pid)"
    let stageOrigin = CGPoint(x: bounds.minX, y: displayUsableTop(bounds))
    var results: [[String: Any]] = []
    var failures: [String] = []
    var handledIDs = Set<CGWindowID>()

    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 2.0)
    if let v = via, v != "ax", v != "space" {
      throw HelperError("unknown via \"\(v)\"; use ax | space (or omit to try both)")
    }

    // 1. AX：公开接口，用户在普通 Space 时可用
    var axWins = via == "space" ? [] : allAXWindows(axApp).filter {
      axBool($0, kAXMinimizedAttribute as String) != true
    }
    if let sel = window, !axWins.isEmpty { axWins = pickAX(axWins, sel) }
    let axVisibleCount = axWins.count
    for (i, w) in axWins.enumerated() {
      guard let wid = axWindowID(w), let f = elementFrame(w) else { continue }
      if staged.contains(where: { $0.windowID == wid }) {
        results.append(["window": Int(wid), "alreadyStaged": true])
        handledIDs.insert(wid)
        continue
      }
      let target = CGPoint(x: stageOrigin.x + CGFloat(24 * i), y: stageOrigin.y + CGFloat(24 * i))
      let wasFull = axBool(w, "AXFullScreen") == true
      // 全屏窗口先退出全屏，**并且记住这件事**——不退的话 AXPosition 写不进去（实测
      // 「did not land」），退了不记的话搬回来就还不回全屏。退出要给窗口服务器一点时间
      // 落定（全屏切换有动画，AX 的 frame 要几百毫秒才更新）。
      var origFrame = f
      if wasFull {
        AXUIElementSetAttributeValue(w, "AXFullScreen" as CFString, kCFBooleanFalse)
        let until = Date().addingTimeInterval(2.0)
        while Date() < until {
          usleep(100_000)
          if axBool(w, "AXFullScreen") != true { break }
        }
        usleep(300_000)
        if let nf = elementFrame(w) { origFrame = nf }
      }
      let t0 = Date()
      if setWindowOrigin(w, to: target) {
        let title = axString(w, kAXTitleAttribute as String) ?? ""
        staged.append(StagedWindow(
          pid: pid, appName: name, windowID: wid, title: title, originalFrame: origFrame,
          method: "ax", wasFullScreen: wasFull))
        handledIDs.insert(wid)
        results.append([
          "window": Int(wid), "title": title, "method": "ax", "ms": Int(Date().timeIntervalSince(t0) * 1000),
          "from": rectArr(origFrame), "to": rectArr(elementFrame(w) ?? origFrame),
          "leftFullScreen": wasFull,
        ])
      } else {
        failures.append("ax: window \(wid) did not land at (\(Int(target.x)),\(Int(target.y)))")
        handledIDs.insert(wid)  // AX 写不进多半是应用拒绝，换 Space 也不会让它答应
      }
    }

    var cgCandidates: [(id: CGWindowID, frame: CGRect, layer: Int)] = []
    if via != "ax" {
      cgCandidates = appRealWindows(pid).filter { $0.layer == 0 && !handledIDs.contains($0.id) }
      if let sel = window { cgCandidates = pickCG(cgCandidates, sel, pid: pid) }
    }

    // 2. AX 看不见 → SkyLight 的 Space 桥接操作把窗口挪进舞台的 Space（见 SpaceBridge）。
    //    进了舞台的 Space，AX 就重新看得见它，位置再由 AX 写。每一步都留证据。
    var spaceEvidence: [String] = []
    if via != "ax", !cgCandidates.isEmpty {
      if let sb = SpaceBridge.probe.api, let target = sb.currentSpace(of: displayID) {
        var rest: [(id: CGWindowID, frame: CGRect, layer: Int)] = []
        for (i, c) in cgCandidates.enumerated() {
          if staged.contains(where: { $0.windowID == c.id }) { rest.append(c); continue }
          let t0 = Date()
          spaceEvidence.append("before: window \(c.id) spaces \(sb.spaces(of: c.id))")
          guard let how = sb.move(window: c.id, to: target, evidence: &spaceEvidence) else {
            rest.append(c)
            continue
          }
          // Space 换了，AX 应该看得见了：按窗口号找到它，写位置
          let axNow = allAXWindows(axApp).first(where: { axWindowID($0) == c.id })
          let dest = CGPoint(x: stageOrigin.x + CGFloat(24 * i), y: stageOrigin.y + CGFloat(24 * i))
          if let w = axNow, setWindowOrigin(w, to: dest) {
            let title = axString(w, kAXTitleAttribute as String) ?? cgTitle(c.id, pid: pid)
            staged.append(StagedWindow(
              pid: pid, appName: name, windowID: c.id, title: title, originalFrame: c.frame,
              method: how + "+ax"))
            results.append([
              "window": Int(c.id), "title": title, "method": how + "+ax",
              "ms": Int(Date().timeIntervalSince(t0) * 1000), "from": rectArr(c.frame),
              "to": rectArr(elementFrame(w) ?? c.frame), "spaces": spaceEvidence,
            ])
          } else {
            failures.append(
              "space: window \(c.id) entered space \(target) via \(how) but "
                + (axNow == nil ? "AX still does not list it" : "the AX position write did not land"))
            rest.append(c)
          }
        }
        cgCandidates = rest
      } else {
        spaceEvidence.append(SpaceBridge.probe.missing ?? "could not resolve the stage's current space")
      }
    }

    if results.isEmpty {
      let cgCount = appRealWindows(pid).count
      var msg = "stage_move_failed: no window of \(name) reached the stage. "
      if let v = via { msg += "via:\"\(v)\" was forced. " } else { msg += "AX listed \(axVisibleCount) window(s), " }
      msg += "the window server lists \(cgCount)."
      if !failures.isEmpty { msg += " " + failures.joined(separator: "; ") }
      if !spaceEvidence.isEmpty { msg += " Space bridge: " + spaceEvidence.joined(separator: "; ") + "." }
      if via == nil, axVisibleCount == 0, cgCount > 0 {
        msg += " (AX sees none: the user is probably on a full-screen Space, which hides other apps' "
          + "windows from AX; the Space bridge was the only route left and it did not land.)"
      }
      throw HelperError(msg)
    }
    var out: [String: Any] = ["moved": results, "stage": rectArr(bounds)]
    if !failures.isEmpty { out["failed"] = failures }
    if !spaceEvidence.isEmpty { out["spaceBridge"] = spaceEvidence }
    return out
  }

  func moveBack(pid: pid_t?) -> [String: Any] {
    mutex.lock(); defer { mutex.unlock() }
    let r = moveBackLocked(pid: pid)
    var out: [String: Any] = ["movedBack": r.moved]
    if !r.failed.isEmpty { out["failed"] = r.failed }
    return out
  }

  /// 按记住的原 frame 搬回。舞台上的窗口 AX 看得见（虚拟屏有自己的 Space），AX 写位置就够；
  /// 窗口回到主屏区域后系统会把它归到那块显示器的当前 Space。
  private func moveBackLocked(pid: pid_t?) -> (moved: [[String: Any]], failed: [String]) {
    var moved: [[String: Any]] = []
    var failed: [String] = []
    var remaining: [StagedWindow] = []
    for s in staged {
      if let p = pid, p != s.pid { remaining.append(s); continue }
      if processIsGone(s.pid) { continue }  // 应用没了，没什么可搬
      let axApp = AXUIElementCreateApplication(s.pid)
      AXUIElementSetMessagingTimeout(axApp, 2.0)
      if let w = allAXWindows(axApp).first(where: { axWindowID($0) == s.windowID }),
        setWindowOrigin(w, to: s.originalFrame.origin)
      {
        var entry: [String: Any] = [
          "window": Int(s.windowID), "method": "ax", "to": rectArr(s.originalFrame),
        ]
        // 原来是全屏的就还回全屏：位置搬回去只还了一半，用户看见的是一扇不再全屏的窗口。
        if s.wasFullScreen {
          AXUIElementSetAttributeValue(w, "AXFullScreen" as CFString, kCFBooleanTrue)
          let until = Date().addingTimeInterval(2.0)
          var back = false
          while Date() < until {
            usleep(100_000)
            if axBool(w, "AXFullScreen") == true { back = true; break }
          }
          entry["fullScreenRestored"] = back
          if !back {
            failed.append(
              "window \(s.windowID) of \(s.appName) was full-screen before it was staged and did "
                + "not go back to full screen; it is at \(rectArr(s.originalFrame)) instead")
          }
        }
        moved.append(entry)
        continue
      }
      failed.append("window \(s.windowID) of \(s.appName) could not be moved back to \(rectArr(s.originalFrame))")
      remaining.append(s)
    }
    staged = remaining
    return (moved, failed)
  }

  private func cgTitle(_ id: CGWindowID, pid: pid_t) -> String {
    guard
      let infos = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]]
    else { return "" }
    return infos.first?[kCGWindowName as String] as? String ?? ""
  }

  private func pickAX(_ wins: [AXUIElement], _ sel: Any) -> [AXUIElement] {
    if let i = sel as? Int { return i >= 0 && i < wins.count ? [wins[i]] : [] }
    if let s = (sel as? String)?.lowercased(), !s.isEmpty {
      return wins.filter { (axString($0, kAXTitleAttribute as String) ?? "").lowercased().contains(s) }
    }
    return wins
  }

  private func pickCG(_ wins: [(id: CGWindowID, frame: CGRect, layer: Int)], _ sel: Any, pid: pid_t)
    -> [(id: CGWindowID, frame: CGRect, layer: Int)]
  {
    if let i = sel as? Int { return i >= 0 && i < wins.count ? [wins[i]] : [] }
    if let s = (sel as? String)?.lowercased(), !s.isEmpty {
      return wins.filter { cgTitle($0.id, pid: pid).lowercased().contains(s) }
    }
    return wins
  }

  private func rectArr(_ r: CGRect) -> [Int] {
    [Int(r.minX), Int(r.minY), Int(r.width), Int(r.height)]
  }

  // MARK: 截图

  /// 截整块舞台显示器。
  ///
  /// **这是产品里唯一一条「按显示器抓」的路径**（另一条 `cmdScreenshot` 按窗口抓，
  /// `screencapture -l <windowID>`，天然只含那一扇窗）。按显示器抓的东西不是"只有 agent
  /// 搬上去的窗口"——舞台是一块**真的显示器**，任何进程都能往上面开窗，
  /// `test/fixture/cover.swift`（`bin/aom-cover`）就是这么把一整块舞台盖住的。所以这里
  /// 要按名单排除：**只留 agent 自己搬上舞台的那些 pid**（外加 helper 本身），别人的窗口
  /// 一律排掉。
  ///
  /// 做法是 ScreenCaptureKit 的 `SCContentFilter(display:excludingApplications:exceptingWindows:)`
  /// ——排除是**在合成时**做的，不是事后裁剪，所以被排掉的应用的像素一个都没进过这张图。
  /// SCK 不在（老系统）或出错时退回 `CGDisplayCreateImage`，但**如实报告**：返回体里
  /// `excludedApplications` 为 nil、`foreignWindowsOnStage` 列出此刻舞台上不属于名单的窗口，
  /// 调用方看得见自己拿到的是一张没排除过的图。
  /// `forceCG`（只在 `AGENT_ON_MAC_TEST_HOOKS=1` 下由调用方给）跳过 SCK，直接走
  /// `CGDisplayCreateImage`。存在的理由只有一个：断言要能做 A/B——**排除生效**和
  /// **同一时刻同一块显示器不排除**两张图放在一起，才证明排掉的是那扇窗，而不是
  /// 那扇窗本来就没画上去。
  func screenshot(forceCG: Bool = false) throws -> [String: Any] {
    guard active else {
      throw HelperError("stage_not_active: create the stage first (desktop_session {op:\"stage\", stage:\"create\"})")
    }
    mutex.lock()
    var allowed = Set(staged.map { $0.pid })
    let did = displayID
    mutex.unlock()
    allowed.insert(getpid())

    var excluded: [[String: Any]]? = nil
    var img: CGImage? = nil
    var sckNote: String? = nil
    if forceCG {
      sckNote = "forced onto CGDisplayCreateImage by the test hook (capture:\"cgdisplay\")"
    } else if #available(macOS 14.0, *) {
      do {
        let r = try StageManager.sckCapture(displayID: did, allowedPids: allowed)
        img = r.image
        excluded = r.excluded
      } catch {
        sckNote = "\(error)"
      }
    } else {
      sckNote = "ScreenCaptureKit's per-application exclusion needs macOS 14"
    }
    if img == nil {
      guard let fallback = CGDisplayCreateImage(did) else {
        throw HelperError(
          "stage_screenshot_failed: CGDisplayCreateImage returned nil for display \(did)"
            + (sckNote.map { " (ScreenCaptureKit also failed: \($0))" } ?? ""))
      }
      img = fallback
    }
    guard let img else { throw HelperError("stage_screenshot_failed") }
    let path = NSTemporaryDirectory() + "agent-on-mac-stage-\(Int(Date().timeIntervalSince1970)).png"
    guard
      let dst = CGImageDestinationCreateWithURL(
        URL(fileURLWithPath: path) as CFURL, "public.png" as CFString, 1, nil)
    else { throw HelperError("stage_screenshot_failed: could not open \(path) for writing") }
    CGImageDestinationAddImage(dst, img, nil)
    guard CGImageDestinationFinalize(dst) else {
      throw HelperError("stage_screenshot_failed: PNG encode failed")
    }
    var out: [String: Any] = [
      "path": path, "width": img.width, "height": img.height, "stage": true,
      "permittedPids": allowed.map(Int.init).sorted(),
    ]
    if let excluded {
      out["excludedApplications"] = excluded
      out["capture"] = "screencapturekit"
    } else {
      out["capture"] = "cgdisplay"
      out["excludedApplications"] = NSNull()
      out["captureNote"] =
        "this image is the WHOLE stage display with nothing excluded — "
        + (sckNote ?? "ScreenCaptureKit was unavailable")
        + ". Any window another process put on the stage is in it."
      out["foreignWindowsOnStage"] = StageManager.foreignWindowsOnDisplay(
        did, bounds: bounds, allowedPids: allowed)
    }
    return out
  }

  /// 此刻落在这块显示器上、且不属于名单的窗口（层级 0 以上的可见窗口）。退回
  /// `CGDisplayCreateImage` 时如实报告用。
  static func foreignWindowsOnDisplay(_ id: CGDirectDisplayID, bounds: CGRect, allowedPids: Set<pid_t>)
    -> [[String: Any]]
  {
    guard
      let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]]
    else { return [] }
    var out: [[String: Any]] = []
    for w in infos {
      guard let pid = (w[kCGWindowOwnerPID as String] as? Int).map(pid_t.init),
        !allowedPids.contains(pid),
        let b = w[kCGWindowBounds as String] as? [String: Any],
        let r = CGRect(dictionaryRepresentation: b as CFDictionary),
        bounds.intersects(r)
      else { continue }
      out.append([
        "pid": Int(pid), "app": (w[kCGWindowOwnerName as String] as? String) ?? "",
        "window": (w[kCGWindowNumber as String] as? Int) ?? 0,
      ])
    }
    return out
  }

  /// ScreenCaptureKit 按显示器抓一张，**排除名单外的每一个应用**。
  ///
  /// `SCShareableContent` 和 `SCScreenshotManager` 都是异步的，而这里在 stdin 线程上，
  /// 阻塞等是可以的（也是必须的：命令要同步回话）。两步各有 5 秒上限——SCK 的 XPC
  /// 对面卡住的话，宁可退回 `CGDisplayCreateImage` 并如实说没排除，也不能把命令挂住。
  @available(macOS 14.0, *)
  static func sckCapture(displayID: CGDirectDisplayID, allowedPids: Set<pid_t>) throws
    -> (image: CGImage, excluded: [[String: Any]])
  {
    final class Box<T>: @unchecked Sendable { var value: T?; var err: Error? }
    let cBox = Box<SCShareableContent>()
    let sem = DispatchSemaphore(value: 0)
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { c, e in
      cBox.value = c
      cBox.err = e
      sem.signal()
    }
    guard sem.wait(timeout: .now() + 5) == .success else {
      throw HelperError("SCShareableContent did not answer within 5s")
    }
    if let e = cBox.err { throw HelperError("SCShareableContent failed: \(e)") }
    guard let content = cBox.value else { throw HelperError("SCShareableContent returned nothing") }
    guard let display = content.displays.first(where: { $0.displayID == displayID }) else {
      throw HelperError("ScreenCaptureKit does not list display \(displayID)")
    }
    // 名单**外**的每一个应用都排掉。反过来写（只包含名单内的）在这里是错的：
    // SCK 的 including 形式要求列出窗口/应用，而"名单内但这一刻还没建窗"的应用会
    // 整个消失；排除形式的失手方向是多留一个自己人的窗口，不是漏掉一个外人的。
    let exclude = content.applications.filter { !allowedPids.contains($0.processID) }
    let filter = SCContentFilter(
      display: display, excludingApplications: exclude, exceptingWindows: [])
    let cfg = SCStreamConfiguration()
    cfg.width = Int(filter.contentRect.width * CGFloat(filter.pointPixelScale))
    cfg.height = Int(filter.contentRect.height * CGFloat(filter.pointPixelScale))
    cfg.showsCursor = false
    cfg.capturesAudio = false
    let iBox = Box<CGImage>()
    let sem2 = DispatchSemaphore(value: 0)
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { image, e in
      iBox.value = image
      iBox.err = e
      sem2.signal()
    }
    guard sem2.wait(timeout: .now() + 5) == .success else {
      throw HelperError("SCScreenshotManager did not answer within 5s")
    }
    if let e = iBox.err { throw HelperError("SCScreenshotManager failed: \(e)") }
    guard let image = iBox.value else { throw HelperError("SCScreenshotManager returned no image") }
    // 报出来的只是「排掉的里面此刻真的在舞台上有窗的那几个」——整台机器上百个应用
    // 全列出来对调用方没有意义，而"舞台上本来有谁、被排掉了谁"才是要看的。
    let onStage = Set(
      foreignWindowsOnDisplay(displayID, bounds: CGDisplayBounds(displayID), allowedPids: allowedPids)
        .compactMap { $0["pid"] as? Int })
    let excluded = exclude.filter { onStage.contains(Int($0.processID)) }.map {
      ["pid": Int($0.processID), "app": $0.applicationName] as [String: Any]
    }
    return (image, excluded)
  }

  // MARK: 画中画

  func setPip(show: Bool) throws -> [String: Any] {
    if show {
      guard active else {
        throw HelperError("stage_not_active: create the stage first (desktop_session {op:\"stage\", stage:\"create\"})")
      }
      guard CGPreflightScreenCaptureAccess() else {
        // 先登记再报错：没请求过的宿主根本不出现在设置那张列表里。见
        // helper/main.swift 的 requestScreenRecordingOnce。
        let registered = requestScreenRecordingOnce()
        throw HelperError(
          "screen_recording_not_granted: the picture-in-picture shows the stage's pixels, which needs "
            + "Screen Recording permission. Everything else on the stage (move/do/pointer) works without it."
            + (registered
              ? " This host has now asked the system for it for the first time, which registers it "
                + "under System Settings > Privacy & Security > Screen Recording and raises the "
                + "system prompt."
              : ""))
      }
      onMain { self.showPanel() }
    } else {
      onMain { self.hidePanel() }
    }
    return status()
  }

  private func showPanel() {
    if panel == nil { buildPanel() }
    guard let p = panel else { return }
    p.title = "舞台 · " + (staged.first?.appName ?? "agent-on-mac")
    p.orderFrontRegardless()
    startFrames()
  }

  private func hidePanel() {
    stopFrames()
    panel?.orderOut(nil)
  }

  private func buildPanel() {
    let aspect = bounds.width > 0 ? bounds.width / bounds.height : 16.0 / 9.0
    let w: CGFloat = 480, h = (w / aspect).rounded()
    // 放在原点屏右下角、菜单栏/程序坞之外。Cocoa 坐标。
    let screen = NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main
    let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let rect = NSRect(x: vf.maxX - w - 16, y: vf.minY + 16, width: w, height: h + 36)
    let p = StagePanel(
      contentRect: rect,
      styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
      backing: .buffered, defer: false)
    p.isReleasedWhenClosed = false
    p.level = .floating
    p.isFloatingPanel = true
    p.hidesOnDeactivate = false
    p.isMovableByWindowBackground = true
    p.minSize = NSSize(width: 240, height: 240 / aspect + 36)
    // 用户停在全屏 Space 里也要看得见：随所有 Space、允许盖在全屏应用上（同 ConfirmPanel）
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    p.delegate = self
    p.setAccessibilityLabel("agent-on-mac stage picture-in-picture")

    let content = NSView(frame: NSRect(origin: .zero, size: rect.size))
    content.wantsLayer = true
    content.layer?.backgroundColor = NSColor.black.cgColor

    let iv = NSImageView(frame: NSRect(x: 0, y: 36, width: w, height: h))
    iv.imageScaling = .scaleProportionallyUpOrDown
    iv.autoresizingMask = [.width, .height]
    content.addSubview(iv)

    let bar = NSView(frame: NSRect(x: 0, y: 0, width: w, height: 36))
    bar.autoresizingMask = [.width, .maxYMargin]
    bar.wantsLayer = true
    bar.layer?.backgroundColor = NSColor(calibratedWhite: 0.12, alpha: 1).cgColor
    content.addSubview(bar)

    let caption = NSTextField(labelWithString: "agent 在自己的显示器上操作 · 你的屏幕没被占")
    caption.font = NSFont.systemFont(ofSize: 11)
    caption.textColor = NSColor(calibratedWhite: 0.8, alpha: 1)
    caption.frame = NSRect(x: 12, y: 10, width: w - 180, height: 16)
    caption.autoresizingMask = [.width]
    caption.lineBreakMode = .byTruncatingTail
    bar.addSubview(caption)

    // 「接管」用 FirstMouseButton：面板永远不是 key，普通按钮会把第一下点击吃成"抬前窗"
    let btn = FirstMouseButton(title: "  ⏸  接管 / Take over  ", target: self, action: #selector(takeOverTapped(_:)))
    btn.bezelStyle = .rounded
    btn.controlSize = .small
    btn.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
    btn.sizeToFit()
    btn.frame.origin = NSPoint(x: w - btn.frame.width - 10, y: (36 - btn.frame.height) / 2)
    btn.autoresizingMask = [.minXMargin]
    btn.setAccessibilityLabel("agent-on-mac stage take over")
    bar.addSubview(btn)

    p.contentView = content
    p.contentAspectRatio = NSSize(width: w, height: h + 36)
    panel = p
    imageView = iv
    captionLabel = caption
  }

  /// 每秒 8 帧 `CGDisplayCreateImage`。不用 CGDisplayStream：那条路多一套 IOSurface→
  /// 图层的管道和一个已废弃的 API，而画中画要的只是"看得见过程"，8 帧够。
  /// 抓图在后台队列做，主线程只换图。
  private func startFrames() {
    guard frameTimer == nil else { return }
    let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
    t.schedule(deadline: .now(), repeating: .milliseconds(125))
    t.setEventHandler { [weak self] in
      guard let self = self, self.displayID != 0, let cg = CGDisplayCreateImage(self.displayID) else { return }
      let img = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
      DispatchQueue.main.async { self.imageView?.image = img }
    }
    t.resume()
    frameTimer = t
  }

  private func stopFrames() {
    frameTimer?.cancel()
    frameTimer = nil
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    hidePanel()
    return false
  }

  /// 画中画上的「接管」：窗口搬回主屏，托管交给用户——走 OverlayManager 的接管状态机
  /// （翻到 user 态，agent 的下一步收到 takeover_by_user），不另造一套。
  @objc func takeOverTapped(_ sender: NSButton) {
    hidePanel()
    let pids = Array(Set(staged.map { ($0.pid, $0.appName) }.map { "\($0.0)|\($0.1)" }))
    DispatchQueue.global(qos: .userInitiated).async {
      _ = self.moveBack(pid: nil)
      for key in pids {
        let parts = key.split(separator: "|", maxSplits: 1)
        guard let pid = Int32(parts[0]) else { continue }
        let name = parts.count > 1 ? String(parts[1]) : "app"
        onMain { overlays.takeOverFromStage(pid: pid, name: name) }
      }
    }
  }
}

let stage = StageManager()

// MARK: - 命令

func cmdStageCreate(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  return try stage.create(
    width: (params["width"] as? Int) ?? 1920, height: (params["height"] as? Int) ?? 1080,
    hiDPI: (params["hiDPI"] as? Bool) ?? false)
}

func cmdStageStatus(_ params: [String: Any]) -> [String: Any] {
  var d = stage.status()
  d["ghostCursor"] = GhostCursor.statusFields()
  return d
}

/// 幽灵光标的开关。`show` 省略 = 打开（和 pip 同规矩）。
func cmdStageGhost(_ params: [String: Any]) throws -> [String: Any] {
  GhostCursor.setEnabled((params["show"] as? Bool) ?? true)
  return cmdStageStatus(params)
}

func cmdStageRelease(_ params: [String: Any]) throws -> [String: Any] { try stage.release() }

func cmdStageMove(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  if (params["back"] as? Bool) == true {
    return stage.moveBack(pid: app.processIdentifier)
  }
  return try stage.move(app: app, window: params["window"], via: params["via"] as? String)
}

func cmdStagePip(_ params: [String: Any]) throws -> [String: Any] {
  let show = (params["show"] as? Bool) ?? true
  return try stage.setPip(show: show)
}

// MARK: - 幽灵光标
//
// agent 的指针动作在屏幕上画一个**不是真鼠标**的光标，让人看得见 agent 在点哪。
// 我们的指针动作走事件记录：不动真光标、不激活应用，所以从屏幕上**什么都看不出来**——
// 控件自己变了状态，像窗口在自己动。画中画只覆盖舞台；在原地操作的那一档没有任何可见性。
//
// 四条边界，缺一条它就从"看得见"变成"碍事"：
//
//   1. **不抢前台、不抢键盘**。非激活面板（`.nonactivatingPanel`）、`ignoresMouseEvents`、
//      `hidesOnDeactivate = false`、只 `orderFrontRegardless()`，从不 `makeKey`。
//      断言用现有的 1ms 采样器守（frontLeaves / keyFocusLeaves 必须为 0）。
//   2. **跟着目标窗口所在的显示器走**，包括舞台。面板按屏幕坐标摆，跨显示器由系统
//      自己决定它落在哪块上；舞台是一块真的显示器，所以同一段代码就覆盖了它。
//   3. **不进被测窗口的截图**。按窗口抓（`screencapture -l <windowID>`）天然不含别的窗口；
//      按显示器抓那条（舞台）现在按授权名单排除，helper 自己在名单里——所以幽灵光标
//      **会**出现在舞台截图里，这是对的：那张图是给人看过程的。断言两条都验。
//   4. **自己会消失**。每次动作把它挪过去、亮几秒、淡出。一个不会自己消失的浮层
//      就是一块永久占着屏幕的东西。
//
// 默认**关着**。这个项目的前提是"用户的屏幕不被占"，所以一块会自己出现的浮层必须是
// 调用方明确要的：`desktop_session {op:"stage", stage:"ghost", show:true}`，
// 或环境变量 `AGENT_ON_MAC_GHOST_CURSOR=1`。status 里有 `ghostCursor` 一行说明此刻的状态。

/// 只画、不收事件的那层视图。箭头是自己画的路径，不用系统光标图片——系统光标是
/// 用户此刻那一个，画上去会让人分不清哪个是自己的。
final class GhostCursorView: NSView {
  var kind: String = "click"
  var pulse: CGFloat = 1.0
  override var isFlipped: Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  override func draw(_ dirtyRect: NSRect) {
    guard let ctx = NSGraphicsContext.current?.cgContext else { return }
    let c = NSColor(calibratedRed: 0.44, green: 0.30, blue: 0.90, alpha: 1)
    // 光晕：动作发生的那一点
    let r: CGFloat = 13 * pulse
    ctx.setFillColor(c.withAlphaComponent(0.22).cgColor)
    ctx.fillEllipse(in: CGRect(x: GhostCursor.hot.x - r, y: GhostCursor.hot.y - r, width: r * 2, height: r * 2))
    ctx.setStrokeColor(c.withAlphaComponent(0.55).cgColor)
    ctx.setLineWidth(1.5)
    ctx.strokeEllipse(in: CGRect(x: GhostCursor.hot.x - r, y: GhostCursor.hot.y - r, width: r * 2, height: r * 2))

    // 箭头。热点在 (hot.x, hot.y)，形状往右下画。
    let p = NSBezierPath()
    let o = GhostCursor.hot
    p.move(to: NSPoint(x: o.x, y: o.y))
    p.line(to: NSPoint(x: o.x, y: o.y + 17))
    p.line(to: NSPoint(x: o.x + 4.4, y: o.y + 12.8))
    p.line(to: NSPoint(x: o.x + 7.4, y: o.y + 19.4))
    p.line(to: NSPoint(x: o.x + 10.2, y: o.y + 18.1))
    p.line(to: NSPoint(x: o.x + 7.3, y: o.y + 11.6))
    p.line(to: NSPoint(x: o.x + 13.0, y: o.y + 11.3))
    p.close()
    c.setFill()
    p.fill()
    NSColor.white.withAlphaComponent(0.9).setStroke()
    p.lineWidth = 1.2
    p.stroke()

    // 一行小字：这是谁、在干什么。没有它，用户看到的只是一个跳来跳去的紫箭头。
    let label = "agent · \(kind)"
    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 10, weight: .semibold),
      .foregroundColor: NSColor.white,
    ]
    let size = (label as NSString).size(withAttributes: attrs)
    let box = NSRect(x: o.x + 16, y: o.y + 14, width: size.width + 10, height: size.height + 4)
    let bg = NSBezierPath(roundedRect: box, xRadius: 4, yRadius: 4)
    c.withAlphaComponent(0.92).setFill()
    bg.fill()
    (label as NSString).draw(at: NSPoint(x: box.minX + 5, y: box.minY + 2), withAttributes: attrs)
  }
}

/// 面板本身。永远不成为 key / main：非激活面板 + 这两个覆写，双保险。
final class GhostPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

enum GhostCursor {
  /// 面板里箭头热点的位置（面板左上角起算）。面板要留出光晕和标签的余量。
  static let hot = CGPoint(x: 22, y: 22)
  static let size = CGSize(width: 190, height: 64)

  private static var panel: GhostPanel?
  private static var view: GhostCursorView?
  private static var hideWork: DispatchWorkItem?
  private static let lock = NSLock()
  private static var enabledFlag: Bool =
    ProcessInfo.processInfo.environment["AGENT_ON_MAC_GHOST_CURSOR"] == "1"
  private static var lastPoint: CGPoint?
  private static var lastKind = ""
  private static var lastAt: Date?
  private static var shownCount = 0
  /// 亮多久。够看清一次动作，又不至于在屏幕上赖着。
  static let visibleSeconds = 2.5

  static var enabled: Bool {
    lock.lock(); defer { lock.unlock() }
    return enabledFlag
  }

  static func setEnabled(_ on: Bool) {
    lock.lock()
    enabledFlag = on
    lock.unlock()
    if !on { onMain { hideNow() } }
  }

  /// 一次指针动作发生了：把幽灵光标挪到那一点，亮一会儿。
  /// `point` 是 CG 屏幕坐标（左上原点），和产品里其它指针路径一致。
  /// 关着的时候一分钱不花——这条路在每次点击/拖拽/滚动上都会被走到。
  static func flash(at point: CGPoint, kind: String) {
    guard enabled else { return }
    lock.lock()
    lastPoint = point
    lastKind = kind
    lastAt = Date()
    shownCount += 1
    lock.unlock()
    // 面板是 AppKit 的东西，只能在主线程上碰；指针动作跑在 stdin 线程上。
    // `async` 而不是 `sync`：画一个提示不该让动作本身多等一次主线程往返。
    DispatchQueue.main.async { showLocked(at: point, kind: kind) }
  }

  private static func showLocked(at point: CGPoint, kind: String) {
    let p = panel ?? build()
    guard let p, let v = view else { return }
    v.kind = kind
    v.needsDisplay = true
    // CG（左上原点）→ Cocoa（主屏左下原点）。面板的左上角要落在「热点 = point」的位置。
    let H = primaryScreenHeight()
    let originCocoa = NSPoint(x: point.x - hot.x, y: H - (point.y - hot.y) - size.height)
    p.setFrameOrigin(originCocoa)
    // orderFrontRegardless：把面板抬上来但**不激活本进程**，也不动键盘焦点。
    p.orderFrontRegardless()
    p.alphaValue = 1
    hideWork?.cancel()
    let w = DispatchWorkItem { fade() }
    hideWork = w
    DispatchQueue.main.asyncAfter(deadline: .now() + visibleSeconds, execute: w)
  }

  private static func fade() {
    guard let p = panel else { return }
    NSAnimationContext.runAnimationGroup({ ctx in
      ctx.duration = 0.35
      p.animator().alphaValue = 0
    }, completionHandler: { p.orderOut(nil) })
  }

  static func hideNow() {
    hideWork?.cancel()
    hideWork = nil
    panel?.orderOut(nil)
  }

  private static func build() -> GhostPanel? {
    let rect = NSRect(origin: .zero, size: size)
    let p = GhostPanel(
      contentRect: rect, styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    p.isReleasedWhenClosed = false
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = false
    p.hidesOnDeactivate = false
    // 鼠标事件一律穿过去：用户点到它下面的东西，不该被这块浮层截住。
    p.ignoresMouseEvents = true
    // 盖在普通窗口之上、在系统 UI 之下；随所有 Space，用户停在全屏 Space 也看得见。
    p.level = .statusBar
    p.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
    p.setAccessibilityLabel("agent-on-mac ghost cursor")
    let v = GhostCursorView(frame: rect)
    p.contentView = v
    panel = p
    view = v
    return p
  }

  /// status 里的那一行。**恒在**，这样「关着」和「这一版没有这个功能」分得开。
  static func statusFields() -> [String: Any] {
    lock.lock()
    let on = enabledFlag
    let pt = lastPoint
    let kind = lastKind
    let at = lastAt
    let n = shownCount
    lock.unlock()
    var d: [String: Any] = ["enabled": on, "shown": n, "visibleSeconds": visibleSeconds]
    if let pt {
      d["lastAt"] = [Int(pt.x), Int(pt.y)]
      d["lastKind"] = kind
      // 那一点落在哪块显示器上——舞台也是一块显示器，所以这一行同时回答了
      // 「幽灵光标跟到舞台上去了吗」。
      d["display"] = StageManager.displayIndexContaining(pt)
    }
    if let at { d["secondsAgo"] = Int(Date().timeIntervalSince(at)) }
    d["note"] =
      on
      ? "a non-activating panel marks where the agent's pointer acts. It never takes the "
        + "foreground or the keyboard, ignores mouse events, and fades after "
        + "\(visibleSeconds)s. It is NOT the system cursor — the user's own pointer never moves."
      : "off (default): the agent's pointer actions go through the event-record channel, which "
        + "moves no cursor and activates nothing, so nothing on screen shows where they land. "
        + "Turn it on with desktop_session {op:\"stage\", stage:\"ghost\", show:true} when a person "
        + "is watching, or set AGENT_ON_MAC_GHOST_CURSOR=1."
    return d
  }
}

extension StageManager {
  /// 这个屏幕点落在第几块显示器上（`NSScreen.screens` 的下标），落不到任何一块就是 -1。
  static func displayIndexContaining(_ cg: CGPoint) -> Int {
    let H = primaryScreenHeight()
    let cocoa = NSPoint(x: cg.x, y: H - cg.y)
    for (i, s) in NSScreen.screens.enumerated() where s.frame.contains(cocoa) { return i }
    return -1
  }
}
