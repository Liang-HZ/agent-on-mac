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

/// 此刻已经在用的舞台序列号。
///
/// 这台机器上可以同时有好几个会话，每个会话一块舞台。序列号按几何算（上面那条），
/// 于是**两个会话要同样大的舞台就会撞身份**——实测（2026-09-07）：一个会话已经持有
/// 1920×1080 的舞台时，另一个会话要 1920×1080，`-[CGVirtualDisplay initWithDescriptor:]`
/// 直接返回 nil，而错误里说的是「描述符里少了什么」——完全指错了方向。
/// 所以身份要在**活着的显示器**里避让：从几何那个值起步，撞上就 +1。
func stageSerialsInUse() -> Set<UInt32> {
  var out: Set<UInt32> = []
  for id in StageManager.activeDisplayIDs() where StageManager.isStageDisplay(id) {
    out.insert(CGDisplaySerialNumber(id))
  }
  return out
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
  // 身份先避让已经在用的（见 stageSerialsInUse）：同一台机器上别的会话的舞台占着
  // 同一个序列号时，initWithDescriptor: 会直接返回 nil。
  let inUse = stageSerialsInUse()
  var serial = stageSerial(width: w, height: h, hiDPI: hiDPI)
  var bumped = 0
  while inUse.contains(serial), bumped < 32 {
    serial &+= 1
    bumped += 1
  }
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
    ("serialNum", NSNumber(value: serial)),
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
    var msg = "stage_unavailable: -[CGVirtualDisplay initWithDescriptor:] returned nil"
    if !inUse.isEmpty {
      msg += " — \(inUse.count) stage display(s) are already active on this machine "
      msg += "(serials \(inUse.sorted().map(String.init).joined(separator: ", ")); this one asked "
      msg += "for \(serial) after \(bumped) bump(s)). Another agent session may be holding one; "
      msg += "each stage needs an identity of its own."
    } else {
      msg += " — this macOS wants something in the descriptor this build does not set"
    }
    throw HelperError(msg)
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

/// 舞台画中画：NON-ACTIVATING 的浮动面板。硬规矩只有一条——**绝不改变前台应用**。
///
/// 它和 ConfirmPanel 的区别在键盘：画中画要能把用户的按键转给舞台上的窗口，而
/// `keyDown` 只送给 key window，所以它必须**能**成为 key。非激活面板做得到这件事而
/// 不动前台：实测（本机，用户前台停在 WeChat）`makeKeyAndOrderFront` 之后面板
/// `isKeyWindow=true`、`keyDown` 照常送到，`NSWorkspace.frontmostApplication` 在之前、
/// 之中、之后三次采样都还是 WeChat。
///
/// `canBecomeMain` 仍然是 false，而 key 是**要来的、不是白拿的**：`wantsKey` 默认
/// false，只有用户在镜像里点过一下才打开。不这样的话，用户随手点一下面板边框就把
/// 键盘从他自己的应用那里拿走了——那和抢前台一样讨厌，只是更难看出来。
final class StagePanel: NSPanel {
  /// 见上：只有用户在镜像里点过之后才允许成为 key。
  var wantsKey = false
  override var canBecomeKey: Bool { wantsKey }
  override var canBecomeMain: Bool { false }
  override func sendEvent(_ event: NSEvent) {
    StageInput.note(event, panel: self)
    super.sendEvent(event)
  }
}

/// 画中画收到过什么、落在哪、有没有被转出去。
///
/// 「面板点不动」这句话，光靠猜是回答不了的：一发点击可能压根没送到这个进程、可能
/// 送到了却落在留白上、可能落对了地方而舞台上那一点没有窗口。这三种都长成同一个样子。
/// 所以面板把每一发指点/按键事件都记一条，`desktop_session {op:"stage", stage:"status"}`
/// 的 `pip.input` 原样报出来——下次再出现同样的话，看的是数据，不是推测。
enum StageInput {
  struct Entry {
    let at: Date
    let kind: String
    let inWindow: CGPoint
    let hit: String
    let stagePoint: CGPoint?
    let target: String
    let delivered: Bool
    /// 从面板收到这一发到投递返回花了多久。转发这条路值不值得用，看的是这个数。
    let ms: Double
    let why: String
  }
  private static let lock = NSLock()
  private static var entries: [Entry] = []
  private static let cap = 24

  static func record(_ e: Entry) {
    lock.lock(); defer { lock.unlock() }
    entries.append(e)
    if entries.count > cap { entries.removeFirst(entries.count - cap) }
  }

  /// 面板自己收到的一发事件。`delivered` 这一层只说"送到了面板"，转发的结果由
  /// 镜像视图另记一条——两件事分开记，才分得开"没送到"和"送到了没转出去"。
  static func note(_ event: NSEvent, panel: NSPanel) {
    switch event.type {
    case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .scrollWheel, .keyDown,
      .leftMouseDragged:
      break
    default: return
    }
    let p = event.locationInWindow
    var hit = "nil"
    if let cv = panel.contentView, let v = cv.hitTest(cv.convert(p, from: nil)) {
      hit = String(describing: type(of: v))
      if let b = v as? NSButton, !b.title.isEmpty { hit += "(\(b.title.trimmingCharacters(in: .whitespaces)))" }
    }
    record(Entry(
      at: Date(), kind: "panel:\(event.type.rawValue)", inWindow: p, hit: hit, stagePoint: nil,
      target: "", delivered: true, ms: 0,
      why: "reached the panel; panel isKey=\(panel.isKeyWindow)"))
  }

  static func report() -> [[String: Any]] {
    lock.lock(); defer { lock.unlock() }
    let f = ISO8601DateFormatter()
    return entries.map { e in
      var d: [String: Any] = [
        "at": f.string(from: e.at), "kind": e.kind,
        "inPanel": [Int(e.inWindow.x), Int(e.inWindow.y)], "hit": e.hit,
        "delivered": e.delivered, "ms": (e.ms * 100).rounded() / 100, "why": e.why,
      ]
      if let sp = e.stagePoint { d["onStage"] = [Int(sp.x), Int(sp.y)] }
      if !e.target.isEmpty { d["target"] = e.target }
      return d
    }
  }
}

/// 画中画里点一下 = 舞台上点一下。
///
/// 面板中间是一张 8fps 的舞台截图贴在 image view 上，所以「点面板」天然什么也不做——
/// 一张图片不是界面。这个视图把落在图上的点换算回舞台显示器的**全局坐标**，再用
/// `postMouseToWindow`（SkyLight 的按窗口投递，`desktop_pointer` 的后台通道走的同一条）
/// 投给那一点上最靠前的那扇窗。
///
/// 这条路的三个性质都是它被选中的原因：
///   · **不动光标**——事件带着目标窗口号直接进那扇窗，用户的指针留在原处；
///   · **不换前台**——不经过 activate，也不经过托管状态机（接管仍然只有那个按钮一条路）；
///   · **不要求那扇窗是 agent 搬上去的**——系统弹窗（授权框那一类）、别的应用自己开到
///     舞台上的窗口，只要窗口服务器认得它、SkyLight 问得出它的 owner，就点得到。
///     舞台上「不属于任何 staged pid、AX 也未必看得见」的窗口，这是唯一通得过的一条。
final class StageMirrorView: NSImageView {
  weak var manager: StageManager?
  /// 一次按下—拖动—抬起要落在同一扇窗上：中途窗口顺序变了也不该把 up 投到别处。
  private var dragTarget: (id: CGWindowID, origin: CGPoint, pid: pid_t, app: String)?

  /// 面板永远不是 key（或者刚成为 key），第一下点击会被 AppKit 吃成「抬前这扇窗」。
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  /// 按键**不按落点派送**，只送给第一响应者。面板成为 key 还不够——镜像得是那个
  /// 响应者，否则 keyDown 停在窗口这一层，`hit` 是 nil，转发根本看不到它（实测过一次：
  /// 面板 isKey=true，keyDown 到了窗口，落点 (-589, 846) 在内容视图之外）。
  override var acceptsFirstResponder: Bool { true }
  /// 面板整块背景可拖动的话，落在镜像上的每一下按压都会变成「拖窗口」而不是点击。
  /// 这一条和转发是互斥的，所以镜像明确说自己不是拖拽把手（面板另外也不再开
  /// `isMovableByWindowBackground`，标题栏仍然照常拖）。
  override var mouseDownCanMoveWindow: Bool { false }

  /// 图上的一点落在舞台显示器的哪里。
  ///
  /// 两层换算叠在一起：`imageScaling = .scaleProportionallyUpOrDown` 等比缩放并**居中留白**，
  /// 所以视图坐标和画面之间既有缩放又有偏移；视图是 Cocoa 坐标（y 向上），显示器是 CG
  /// 坐标（y 向下），还要翻一次。落在留白上返回 nil——那里没有舞台，不该瞎投。
  /// 只用图像的宽高比，不用它的像素数：hiDPI 的舞台抓回来是两倍像素，而窗口坐标要的是点。
  static func stagePoint(
    viewPoint v: CGPoint, viewSize: CGSize, imagePixels: CGSize, displayBounds b: CGRect
  ) -> CGPoint? {
    guard viewSize.width > 0, viewSize.height > 0, imagePixels.width > 0, imagePixels.height > 0,
      b.width > 0, b.height > 0
    else { return nil }
    let s = min(viewSize.width / imagePixels.width, viewSize.height / imagePixels.height)
    let drawnW = imagePixels.width * s, drawnH = imagePixels.height * s
    let inX = v.x - (viewSize.width - drawnW) / 2
    let inY = v.y - (viewSize.height - drawnH) / 2
    guard inX >= 0, inX <= drawnW, inY >= 0, inY <= drawnH else { return nil }
    return CGPoint(
      x: b.minX + (inX / drawnW) * b.width,
      y: b.minY + (1 - inY / drawnH) * b.height)
  }

  private func mapped(_ event: NSEvent) -> (CGPoint, (id: CGWindowID, origin: CGPoint, pid: pid_t, app: String)?)? {
    guard let m = manager, m.active, let img = image else { return nil }
    let v = convert(event.locationInWindow, from: nil)
    guard
      let sp = StageMirrorView.stagePoint(
        viewPoint: v, viewSize: bounds.size,
        imagePixels: CGSize(width: img.size.width, height: img.size.height),
        displayBounds: m.bounds)
    else { return nil }
    return (sp, StageManager.topWindow(at: sp, excludingPid: getpid()))
  }

  private func log(_ event: NSEvent, _ sp: CGPoint?, _ t: (id: CGWindowID, origin: CGPoint, pid: pid_t, app: String)?,
                   _ ok: Bool, _ why: String, _ began: Date) {
    StageInput.record(StageInput.Entry(
      at: Date(), kind: "forward:\(event.type.rawValue)", inWindow: event.locationInWindow,
      hit: "StageMirrorView", stagePoint: sp,
      target: t.map { "\($0.app) window \($0.id) (pid \($0.pid))" } ?? "", delivered: ok,
      ms: Date().timeIntervalSince(began) * 1000, why: why))
  }

  /// 转发一发指点事件。失败的每一种都留下自己的话，不合并成一句「没转出去」。
  @discardableResult
  private func forward(_ event: NSEvent, _ type: CGEventType, reuseTarget: Bool = false) -> Bool {
    let began = Date()
    guard let m = manager, m.active else {
      log(event, nil, nil, false, "the stage is not active", began)
      return false
    }
    guard let (sp, found) = mapped(event) else {
      log(event, nil, nil, false, "the point is in the letterboxing, not on the stage image", began)
      return false
    }
    let target = reuseTarget ? (dragTarget ?? found) : found
    guard let t = target else {
      log(event, sp, nil, false, "no window of any app is at that point on the stage", began)
      return false
    }
    if !reuseTarget { dragTarget = t; lastKeyTarget = t }
    let ok = postMouseToWindow(type: type, at: sp, window: t.id, windowOrigin: t.origin)
    log(event, sp, t, ok,
      ok
        ? "posted to that window (SkyLight per-window record; cursor and front app untouched)"
        : "SkyLight refused the post — that window has no reachable owner", began)
    return ok
  }

  override func mouseDown(with event: NSEvent) {
    // 用户在舞台画面里点了：从这一刻起把键盘也接过来（见 StagePanel.wantsKey）。
    if let p = window as? StagePanel {
      if !p.isKeyWindow {
        p.wantsKey = true
        p.makeKeyAndOrderFront(nil)
      }
      // key 之外还要**是第一响应者**：按键只送给它，不按落点派送。
      if p.firstResponder !== self { p.makeFirstResponder(self) }
      // **要来了没有，回读一遍。** 拿不到 key 的后果是无声的：用户照样打字，字一个也
      // 到不了舞台，而面板看不出任何异样。所以成不成都记一条，`pip.input` 里看得见。
      let gotKey = p.isKeyWindow
      let firstResponder = p.firstResponder === self
      StageInput.record(StageInput.Entry(
        at: Date(), kind: "keyboard", inWindow: event.locationInWindow, hit: "StageMirrorView",
        stagePoint: nil, target: "", delivered: gotKey && firstResponder, ms: 0,
        why: gotKey && firstResponder
          ? "the panel took the keyboard on this click (key window + first responder); the front app was not touched"
          : "the panel did NOT take the keyboard on this click (isKeyWindow=\(gotKey), "
            + "firstResponder=\(firstResponder)) — typing will not reach the stage until it does"))
    }
    forward(event, .leftMouseDown)
  }
  override func mouseDragged(with event: NSEvent) { forward(event, .leftMouseDragged, reuseTarget: true) }
  override func mouseUp(with event: NSEvent) {
    forward(event, .leftMouseUp, reuseTarget: true)
    dragTarget = nil
  }
  override func rightMouseDown(with event: NSEvent) { forward(event, .rightMouseDown) }
  override func rightMouseUp(with event: NSEvent) { forward(event, .rightMouseUp, reuseTarget: true) }

  override func scrollWheel(with event: NSEvent) {
    let began = Date()
    guard let m = manager, m.active, let (sp, found) = mapped(event), let t = found else {
      log(event, nil, nil, false, "no window at that point on the stage (or off the image)", began)
      return
    }
    _ = m
    let ok = backgroundScroll(
      at: sp, window: t.id, windowOrigin: t.origin,
      dx: Int(event.scrollingDeltaX.rounded()), dy: Int(event.scrollingDeltaY.rounded()))
    log(event, sp, t, ok,
      ok ? "scroll posted to that window" : "SkyLight refused the scroll post", began)
  }

  /// 键盘：面板成为 key 之后 `keyDown` 才会到这里（见 StagePanel）。按 **pid** 投——
  /// 键盘事件没有「投给某扇窗」这一说，谁有键盘焦点谁收，而舞台上那个应用的焦点
  /// 就在它自己那扇窗里。目标取最后一次点过的那扇窗的 pid：用户点哪儿就打给哪儿，
  /// 没点过就没有目标，如实记一条而不是乱投。
  override func keyDown(with event: NSEvent) { forwardKey(event) }
  override func keyUp(with event: NSEvent) { forwardKey(event) }
  override func flagsChanged(with event: NSEvent) { forwardKey(event) }
  private func forwardKey(_ event: NSEvent) {
    let began = Date()
    guard let t = lastKeyTarget else {
      StageInput.record(StageInput.Entry(
        at: Date(), kind: "forward:key", inWindow: .zero, hit: "StageMirrorView", stagePoint: nil,
        target: "", delivered: false, ms: 0,
        why: "no window has been clicked in the mirror yet, so there is nothing to type into"))
      return
    }
    let ok = event.cgEvent != nil
    event.cgEvent?.postToPid(t.pid)
    StageInput.record(StageInput.Entry(
      at: Date(), kind: "forward:key", inWindow: .zero, hit: "StageMirrorView", stagePoint: nil,
      target: "\(t.app) (pid \(t.pid))", delivered: ok,
      ms: Date().timeIntervalSince(began) * 1000,
      why: ok ? "posted to that app (CGEventPostToPid; the user's front app is untouched)"
              : "this key event has no CGEvent to post"))
  }
  /// 最后一次点中的窗口，键盘按它的 pid 投。和 `dragTarget` 分开：拖拽结束就清空，
  /// 键盘目标要留到下一次点击。
  fileprivate var lastKeyTarget: (id: CGWindowID, origin: CGPoint, pid: pid_t, app: String)?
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
  /// SCK 在这块显示器上可不可信（见 sckDepictsDisplay）。一块舞台只试一次；
  /// 舞台换了（displayID 变了）重试。
  private var sckVerdict: (display: CGDirectDisplayID, ok: Bool, why: String)?

  // 画中画（只在 main 上碰）
  private var panel: StagePanel?
  private var imageView: StageMirrorView?
  /// 最近一次摆放的结果（见 enforcePlacement），status 原样报。
  private var placement: [String: Any] = [:]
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
    if pipVisible {
      // 面板摆在哪块屏上、有没有被窗口服务器挪走过、此刻是不是落在舞台上（落在舞台上
      // 就等于用户点不到任何东西）——见 enforcePlacement。
      pip["placement"] = onMain { self.enforcePlacement("status") }
      pip["keyboard"] = onMain { self.panel?.isKeyWindow ?? false }
      pip["keyboardNote"] =
        "the panel holds the keyboard only after the user clicks inside the picture, and gives it "
        + "back as soon as they click anything else. Whether the last such click actually got it "
        + "is the `keyboard` entry in `pip.input`."
      pip["interactive"] = true
      pip["howToUse"] =
        "clicks, drags, right-clicks and the scroll wheel inside the picture are forwarded to "
        + "whatever window is under that point ON THE STAGE — the agent's windows and anything "
        + "else that opened there, system dialogs included. Nothing about it moves the cursor or "
        + "changes the front app. Typing works after one click in the picture: the panel takes "
        + "the keyboard (not the foreground) and keys go to the app that click landed in."
    }
    // 面板收到过什么、转到哪去了。「点不动」这句话只有这一份数据能回答。
    pip["input"] = StageInput.report()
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
    if pid == nil {
      let sweep = sweepForeignLocked()
      moved += sweep.moved
      failed += sweep.failed
    }
    return (moved, failed)
  }

  /// 舞台上**不是 agent 搬上去的**那些窗口，一并请回用户看得见的屏幕。
  ///
  /// 舞台是一块真的显示器，任何进程都能往上面开窗：agent 托管的应用自己弹的对话框、
  /// 系统的授权面板、别的应用碰巧落过去的窗口。它们不在 `staged` 里，所以搬回那一步
  /// 原来一个都不管——收工之后它们留在一块马上就要消失的显示器上，用户看不见也点不到。
  /// 判据只有一条：窗口此刻和舞台的范围相交，而且不是 helper 自己的（画中画就在
  /// 这个进程里，扫掉它等于把面板搬走）。
  ///
  /// 两条路，和搬上舞台时同一对：AX 看得见就 AX 写位置；看不见（弹窗那一类常常如此）
  /// 就先用 SkyLight 的 Space 桥接把它挪进目标屏的当前 Space，AX 随即看得见，再写位置。
  /// 两条都不成就如实记一条，写清楚卡在哪一层。
  private func sweepForeignLocked() -> (moved: [[String: Any]], failed: [String]) {
    guard displayID != 0, bounds.width > 0 else { return ([], []) }
    let me = getpid()
    guard
      let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]]
    else { return ([], []) }
    let home = onMain { self.pipScreen() }
    let vf = home.visibleFrame
    var moved: [[String: Any]] = []
    var failed: [String] = []
    var i = 0
    for w in infos {
      // 层级窄到「真的是一扇窗」：0 普通、3 浮动、8 模态面板（系统的授权框就在这一档）。
      // 再往上是**每块显示器各有一份**的系统装饰——20 程序坞、24 菜单栏、25 菜单栏项、
      // 101 弹出菜单。舞台是一块真显示器，所以它也有自己的一整条菜单栏；不卡这一刀的
      // 话，一次接管会去搬十几个菜单栏图标，然后报十几条搬不动（实测：Control Center、
      // Spotlight、输入法、Window Server 的菜单栏条全在里面）。
      guard let owner = (w[kCGWindowOwnerPID as String] as? Int).map(pid_t.init), owner != me,
        let layer = w[kCGWindowLayer as String] as? Int, layer >= 0, layer <= 8,
        let id = (w[kCGWindowNumber as String] as? Int).map(CGWindowID.init),
        let bd = w[kCGWindowBounds as String] as? [String: Any],
        let r = CGRect(dictionaryRepresentation: bd as CFDictionary), bounds.intersects(r)
      else { continue }
      let app = (w[kCGWindowOwnerName as String] as? String) ?? "pid \(owner)"
      // Cocoa 坐标的落点：右下角起，一扇一扇错开，整扇都在可见区里。
      let step = CGFloat(28 * i)
      let wantX: CGFloat = vf.minX + 40 + step
      let maxX: CGFloat = max(vf.minX, vf.maxX - r.width)
      let wantY: CGFloat = vf.maxY - r.height - 40 - step
      let maxY: CGFloat = max(vf.minY, vf.maxY - r.height)
      let tx: CGFloat = min(max(wantX, vf.minX), maxX)
      let ty: CGFloat = min(max(wantY, vf.minY), maxY)
      let target = CGPoint(x: tx, y: ty)
      // setWindowOrigin 写的是 AX 的坐标系（CG，左上原点）
      let cgTarget = CGPoint(x: target.x, y: primaryScreenHeight() - target.y - r.height)
      i += 1
      let axApp = AXUIElementCreateApplication(owner)
      AXUIElementSetMessagingTimeout(axApp, 2.0)
      func write() -> Bool {
        guard let el = allAXWindows(axApp).first(where: { axWindowID($0) == id }) else { return false }
        return setWindowOrigin(el, to: cgTarget)
      }
      if write() {
        moved.append(["window": Int(id), "app": app, "pid": Int(owner), "method": "ax",
                      "foreign": true, "to": rectArr(CGRect(origin: cgTarget, size: r.size))])
        continue
      }
      var evidence: [String] = []
      if let sb = SpaceBridge.probe.api,
        let space = sb.currentSpace(of: StageManager.screenDisplayID(home)),
        sb.move(window: id, to: space, evidence: &evidence) != nil, write()
      {
        moved.append(["window": Int(id), "app": app, "pid": Int(owner), "method": "space_bridge+ax",
                      "foreign": true, "to": rectArr(CGRect(origin: cgTarget, size: r.size)),
                      "spaces": evidence])
        continue
      }
      let axSees: Bool = allAXWindows(axApp).contains(where: { axWindowID($0) == id })
      let axNote: String = axSees ? "lists it but refused the position write" : "does not list it"
      let bridgeNote: String =
        evidence.isEmpty ? "the space bridge was unavailable" : "space bridge: " + evidence.joined(separator: "; ")
      var msg = "a window that is NOT one the agent staged is still on the stage and could not be "
      msg += "brought back: \(app) window \(id) (pid \(owner)) at \(rectArr(r)). "
      msg += "AX \(axNote); \(bridgeNote). "
      msg += "Until the stage is released it can still be driven by clicking it in the "
      msg += "picture-in-picture, which posts straight to that window."
      failed.append(msg)
    }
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
      // 先确认 SCK 这条路在这块显示器上捕的确实是这块显示器（见 sckDepictsDisplay）。
      // 不确认的话，失手的方向是把**用户自己的屏幕**当成舞台交出去。
      let verdict = sckUsable(did)
      if verdict.ok {
        do {
          let r = try StageManager.sckCapture(displayID: did, allowedPids: allowed)
          img = r.image
          excluded = r.excluded
        } catch {
          sckNote = "\(error)"
        }
      } else {
        sckNote = verdict.why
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

  /// 舞台上落在这一点、**最靠前**的那扇窗。窗口服务器返回的列表本身就是从前到后的，
  /// 所以第一条命中的就是答案。排掉自己（画中画本身不该是转发的目标）和层级为负的
  /// 桌面元素；层级为正的（弹窗、菜单、系统面板）**留着**——舞台上要点的常常正是它们。
  static func topWindow(at p: CGPoint, excludingPid: pid_t)
    -> (id: CGWindowID, origin: CGPoint, pid: pid_t, app: String)?
  {
    guard
      let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]]
    else { return nil }
    for w in infos {
      guard let layer = w[kCGWindowLayer as String] as? Int, layer >= 0,
        let pid = (w[kCGWindowOwnerPID as String] as? Int).map(pid_t.init), pid != excludingPid,
        let id = (w[kCGWindowNumber as String] as? Int).map(CGWindowID.init),
        let bd = w[kCGWindowBounds as String] as? [String: Any],
        let r = CGRect(dictionaryRepresentation: bd as CFDictionary), r.contains(p)
      else { continue }
      return (id, r.origin, pid, (w[kCGWindowOwnerName as String] as? String) ?? "")
    }
    return nil
  }

  /// 这块显示器是不是一块舞台。判据是身份，不是"是不是我建的那块"：这台机器上可能有
  /// 好几个会话各开着自己的舞台，而画中画落到**任何一块**舞台上，用户都同样看不见、
  /// 点不到。descriptor 里写死的 vendor/product 就是这个身份（见 createVirtualDisplayInProcess）。
  static func isStageDisplay(_ id: CGDirectDisplayID) -> Bool {
    CGDisplayVendorNumber(id) == 0x1234 && CGDisplayModelNumber(id) == 0x5678
  }

  /// 一块 NSScreen 背后的显示器号。
  static func screenDisplayID(_ s: NSScreen) -> CGDirectDisplayID {
    (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
  }

  /// SCK 在这块显示器上可不可信，带缓存。只在处理命令的那根线程上调（`screenshot`
  /// 是它唯一的调用点），所以缓存不上锁——上锁反而糟：自检要在 main 上开一扇窗再等
  /// 350ms，那段时间里画中画上的「接管」会被这把锁挡住。
  func sckUsable(_ did: CGDirectDisplayID) -> (ok: Bool, why: String) {
    if let v = sckVerdict, v.display == did { return (v.ok, v.why) }
    guard #available(macOS 14.0, *) else {
      return (false, "ScreenCaptureKit's per-application exclusion needs macOS 14")
    }
    let v = StageManager.sckDepictsDisplay(did)
    sckVerdict = (did, v.ok, v.why)
    return v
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
  /// ScreenCaptureKit 在**这块**显示器上捕到的，是不是真的这块显示器。
  ///
  /// 这不是多虑：实测（2026-09-07，本机同时有两块舞台虚拟显示器）——
  /// `SCShareableContent` 把显示器 155 的 `frame` 报成 `(-1920, 0, 1920, 1080)`，和
  /// `CGDisplayBounds(155)` 逐位相同，可是 `SCContentFilter(display:)` 抓回来的像素是
  /// **主屏**的（图里是用户的 Finder 窗口）；同一时刻 `CGDisplayCreateImage(155)` 抓回来
  /// 的是舞台，fixture 好端端在上面。`including:` 只包含舞台上那扇窗的形式同样是一张空图。
  /// 也就是说元数据对、像素错——而错的方向最坏：`desktop_screenshot {stage:true}`
  /// 会把**用户自己的屏幕**当成舞台交出去。
  ///
  /// 所以这条路和 `postMouseToWindow` 一样，`available` 是**试出来的**，不是符号解析
  /// 出来的：往舞台上放一块自己的、颜色写死的小窗，用同一条 SCK 路径抓一张，再从图里
  /// 把那个像素读回来。读到那个颜色才算这条路捕的是这块显示器。一块舞台只试一次。
  private static let probeColor = (r: UInt8(37), g: UInt8(211), b: UInt8(102))

  static func sckDepictsDisplay(_ displayID: CGDirectDisplayID) -> (ok: Bool, why: String) {
    let b = CGDisplayBounds(displayID)
    guard b.width > 200, b.height > 200 else { return (false, "display \(displayID) has no usable bounds") }
    let side: CGFloat = 120
    let centreCG = CGPoint(x: b.midX - side / 2, y: b.midY - side / 2)
    let H = primaryScreenHeight()
    let rect = NSRect(x: centreCG.x, y: H - centreCG.y - side, width: side, height: side)
    let panel: NSPanel = onMain {
      let p = NSPanel(
        contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
        defer: false)
      p.isReleasedWhenClosed = false
      p.level = .normal
      p.hidesOnDeactivate = false
      p.isOpaque = true
      p.ignoresMouseEvents = true
      p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
      p.backgroundColor = NSColor(
        srgbRed: CGFloat(probeColor.r) / 255, green: CGFloat(probeColor.g) / 255,
        blue: CGFloat(probeColor.b) / 255, alpha: 1)
      p.setFrame(rect, display: true)
      p.orderFrontRegardless()
      return p
    }
    defer { onMain { panel.orderOut(nil) } }
    usleep(350_000)  // 让窗口服务器把它合成上去
    guard let img = try? sckCapture(displayID: displayID, allowedPids: [getpid()]).image else {
      return (false, "the ScreenCaptureKit capture itself failed")
    }
    // 图像像素 ↔ 显示器点：hiDPI 时不是 1:1
    let sx = CGFloat(img.width) / b.width, sy = CGFloat(img.height) / b.height
    let px = Int((b.midX - b.minX) * sx), py = Int((b.midY - b.minY) * sy)
    guard let c = pixel(of: img, x: px, y: py) else {
      return (false, "could not read pixel (\(px), \(py)) out of the capture")
    }
    let near = abs(Int(c.r) - Int(probeColor.r)) <= 12 && abs(Int(c.g) - Int(probeColor.g)) <= 12
      && abs(Int(c.b) - Int(probeColor.b)) <= 12
    if near { return (true, "verified: a probe window on this display comes back in the capture") }
    return (
      false,
      "ScreenCaptureKit reports display \(displayID) at \(Int(b.minX)),\(Int(b.minY)) "
        + "\(Int(b.width))x\(Int(b.height)) but the pixels it returns are not this display's: a "
        + "probe window painted rgb(\(probeColor.r),\(probeColor.g),\(probeColor.b)) at its centre "
        + "reads back rgb(\(c.r),\(c.g),\(c.b))")
  }

  /// 一张 CGImage 上某个像素的颜色。画进一个 1×1 的位图上下文取，不假设图的
  /// 色彩空间、alpha 顺序或每行字节数。
  static func pixel(of img: CGImage, x: Int, y: Int) -> (r: UInt8, g: UInt8, b: UInt8)? {
    guard x >= 0, y >= 0, x < img.width, y < img.height,
      let crop = img.cropping(to: CGRect(x: x, y: y, width: 1, height: 1))
    else { return nil }
    var buf = [UInt8](repeating: 0, count: 4)
    guard
      let ctx = CGContext(
        data: &buf, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    ctx.draw(crop, in: CGRect(x: 0, y: 0, width: 1, height: 1))
    return (buf[0], buf[1], buf[2])
  }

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

  func setPip(show: Bool, width: Int? = nil) throws -> [String: Any] {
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
      onMain { self.showPanel(width: width) }
    } else {
      onMain { self.hidePanel() }
    }
    return status()
  }

  private func showPanel(width: Int? = nil) {
    if panel == nil { buildPanel() }
    guard let p = panel else { return }
    if let want = width { resizePanel(to: CGFloat(want)) }
    p.title = "舞台 · " + (staged.first?.appName ?? "agent-on-mac")
    p.orderFrontRegardless()
    enforcePlacement("shown")
    startFrames()
  }

  private func hidePanel() {
    stopFrames()
    // 键盘要还回去：面板藏起来了还占着 key，用户的按键会掉进一扇看不见的窗口里。
    panel?.wantsKey = false
    if panel?.isKeyWindow == true { panel?.resignKey() }
    panel?.orderOut(nil)
  }

  /// 画中画该摆在哪块屏上：**绝不能是舞台**。
  ///
  /// 舞台是一块虚拟显示器——用户面前没有对应的屏幕。面板落到那上面的后果不是"看不见"
  /// 那么简单：它照样在窗口列表里、照样被截图截到，用户在截图里看得清清楚楚，可是
  /// 光标没有办法走过去，于是面板上的一切——包括那个「接管」按钮——一下也点不动。
  /// 所以候选屏先按身份排掉所有舞台（`isStageDisplay`，别的会话开的也算），再取主屏。
  private func pipScreen() -> NSScreen {
    let usable = NSScreen.screens.filter { !StageManager.isStageDisplay(StageManager.screenDisplayID($0)) }
    return usable.first(where: { $0.frame.origin == .zero })
      ?? usable.first
      ?? NSScreen.main
      ?? NSScreen.screens[0]
  }

  /// 摆好之后**回读一遍**，不对就再摆。
  ///
  /// 位置不是"设过就算数"：本机实测，同一段代码请求主屏右下角 (1424, 82)，
  /// `orderFrontRegardless()` 之后回读到的是另一块显示器上的 (2936, 98)——窗口服务器
  /// 自己挪的。挪到别的可见屏上只是难看，挪到舞台上就是"面板在、什么也点不动"。
  /// 所以设完读回来对一遍，不在目标屏上就再设，最多三次；三次还不对就把实情写进
  /// status（`pip.placement`），不假装摆好了。
  @discardableResult
  private func enforcePlacement(_ why: String) -> [String: Any] {
    guard let p = panel else { return [:] }
    let target = pipScreen()
    var corrections: [[String: Any]] = []
    for _ in 0..<3 {
      let f = p.frame
      // 判据只有一条：**别在舞台上**。不是"必须待在主屏"——用户把面板拖到第二块真显示器
      // 上是他的自由，把它拽回来就成了和用户抢位置。`p.screen` 为 nil（面板落在所有
      // 屏之外）同样要救。
      let onScreen = p.screen
      let onTarget = onScreen != nil
        && !StageManager.isStageDisplay(StageManager.screenDisplayID(onScreen!))
      if onTarget { break }
      let vf = target.visibleFrame
      let want = NSRect(
        x: min(max(f.minX, vf.minX), max(vf.minX, vf.maxX - f.width)),
        y: min(max(f.minY, vf.minY), max(vf.minY, vf.maxY - f.height)),
        width: min(f.width, vf.width), height: min(f.height, vf.height))
      corrections.append([
        "from": [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)],
        "to": [Int(want.minX), Int(want.minY), Int(want.width), Int(want.height)],
      ])
      p.setFrame(want, display: true)
    }
    let f = p.frame
    let did = StageManager.screenDisplayID(p.screen ?? target)
    var d: [String: Any] = [
      "display": Int(did), "onStageDisplay": StageManager.isStageDisplay(did),
      "corrections": corrections, "reason": why,
    ]
    if StageManager.isStageDisplay(did) {
      d["note"] =
        "the picture-in-picture is sitting ON a stage display, which no physical screen shows: "
        + "it is visible in screenshots and completely unclickable, take-over button included. "
        + "Three attempts to move it onto \(Int(StageManager.screenDisplayID(target))) did not land."
    }
    d["frame"] = [Int(f.minX), Int(f.minY), Int(f.width), Int(f.height)]
    placement = d
    return d
  }

  private func buildPanel() {
    let aspect = bounds.width > 0 ? bounds.width / bounds.height : 16.0 / 9.0
    let w: CGFloat = 480, h = (w / aspect).rounded()
    // 放在候选屏右下角、菜单栏/程序坞之外。Cocoa 坐标。
    let screen = pipScreen()
    let vf = screen.visibleFrame
    let rect = NSRect(x: vf.maxX - w - 16, y: vf.minY + 16, width: w, height: h + 36)
    let p = StagePanel(
      contentRect: rect,
      styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
      backing: .buffered, defer: false)
    p.isReleasedWhenClosed = false
    p.level = .floating
    p.isFloatingPanel = true
    p.hidesOnDeactivate = false
    // **不**开 isMovableByWindowBackground：开着的话落在镜像上的每一下按压都会被
    // AppKit 当成"拖窗口"而不是点击，转发就永远没有机会看到它。标题栏照常能拖。
    p.isMovableByWindowBackground = false
    p.minSize = NSSize(width: 240, height: 240 / aspect + 36)
    // 用户停在全屏 Space 里也要看得见：随所有 Space、允许盖在全屏应用上（同 ConfirmPanel）
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    p.delegate = self
    p.setAccessibilityLabel("agent-on-mac stage picture-in-picture")

    let content = NSView(frame: NSRect(origin: .zero, size: rect.size))
    content.wantsLayer = true
    content.layer?.backgroundColor = NSColor.black.cgColor

    let iv = StageMirrorView(frame: NSRect(x: 0, y: 36, width: w, height: h))
    iv.manager = self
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
    // 显示器重排（插拔、别的会话建/撤舞台）会把窗口挪到别处——挪到舞台上就是
    // "面板在、什么也点不动"。每次重排都重新对一遍位置。
    NotificationCenter.default.addObserver(
      self, selector: #selector(screensChanged),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
  }

  /// 把画中画改成这么宽（点）。高度按舞台的宽高比加上那条 36pt 的控件栏算出来，
  /// 再由 AppKit 的 `constrainFrameRect` 收进目标屏的可见区——所以"要多大"是上限，
  /// 拿到多大以 status 里的 `pip.frame` 为准。左上角钉住，长大的方向是右下，
  /// 控件栏和「接管」按钮因此始终留在可见区里。
  private func resizePanel(to width: CGFloat) {
    guard let p = panel else { return }
    let aspect = bounds.width > 0 ? bounds.width / bounds.height : 16.0 / 9.0
    let h0 = { (w: CGFloat) in (w / aspect).rounded() + 36 }
    // 落在哪块屏上就在哪块屏里长——用户把面板挪到第二块真显示器上是他的自由，
    // 只有那块屏是舞台（或者面板不在任何屏上）时才拉回候选屏。
    let onNow = p.screen
    let host =
      (onNow != nil && !StageManager.isStageDisplay(StageManager.screenDisplayID(onNow!)))
      ? onNow! : pipScreen()
    let vf = host.visibleFrame
    // **要多大是上限，可见区才是硬边界。** 原来这里只按宽高比算完就 setFrame，指望
    // AppKit 的 constrainFrameRect 收着——它只管顶边不越过菜单栏，**不管宽度**。
    // 实测（2026-09-07）：pip width:4000 之后面板 frame 是 [2616,98,1451,944]，而那块屏
    // 的可见区是 [1920,32,1512,950]——面板右边缘 4067 已经出界 635 点，「接管」按钮
    // 落在 [3919,950,138,27]，光标根本走不到。所以宽高都先收进可见区，再把原点挪回去。
    var w = max(240, min(width, 8192))
    w = min(w, vf.width)
    var h = h0(w)
    if h > vf.height {
      // 高度是宽度换算出来的，所以收高度要反过来收宽度，不然画面比例就不对了。
      w = max(240, ((vf.height - 36) * aspect).rounded())
      h = min(h0(w), vf.height)
    }
    let old = p.frame
    // 左上角钉住，长大的方向是右下；顶到边就整体往回挪，保证整扇面板都在可见区里。
    let x = min(max(old.minX, vf.minX), max(vf.minX, vf.maxX - w))
    let y = min(max(old.maxY - h, vf.minY), max(vf.minY, vf.maxY - h))
    p.setFrame(NSRect(x: x, y: y, width: w, height: h), display: true)
    enforcePlacement("resized")
  }

  @objc private func screensChanged() {
    guard panel?.isVisible == true else { return }
    enforcePlacement("displays were rearranged")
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
  return try stage.setPip(show: show, width: params["width"] as? Int)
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
