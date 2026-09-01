// 一个"应用元素自己不承认有窗口"的应用 —— 四种模式，全是实测到的形状。
//
// 2026-09-01 在企业微信（com.tencent.WeWorkMac）和微信（com.tencent.xinWeChat）
// 上量到的：应用元素的 AXWindows 返回空数组，AXFocusedWindow 却是一个活窗口；
// desktop_query {scope:"app"} 从应用元素往下走，什么都走不到，返回 window 缺失、
// nodes 空、texts 空、complete:true —— 和"这个应用根本没有界面"长得一模一样。
//
// 同一天在微信上量到的第二件事更要命：搜索下拉是**另一个窗口**浮在主窗口上，而
// 无障碍树里完全没有它（AXWindows 看不到，desktop_app{op:"windows"} 也列不出）。
// 照着截图算准的坐标点下去，事件按窗口寻址投给了主窗口，穿透到下面的会话列表，
// 打开了错误的会话 —— 返回却是 {"ok": true}。
//
// 复现这两件事都需要一个会这样撒谎的应用，否则断言就得依赖装了微信并且登录着。
// 四种模式：
//
//   （默认）  AXWindows 空、AXFocusedWindow 是活窗口     —— 微信/企业微信的形状
//   none     三个属性全空，什么都不承认，但窗口**还在屏幕上** —— 命中测试进得去，
//            读得到就该读，并在 attachedWindows 里说明是怎么进去的
//   hidden   同上，但窗口 orderOut 不显示 —— 这才是 no_windows：屏幕上有、树里没有、
//            也进不去，此时交空树就是把失败说成"这个应用没界面"
//   blank    同 none，但窗口里一个子视图都没有 —— 绕进去了却什么都没拿出来
//            （Electron 冷启动的形状），空结果必须带着它为什么空
//   nowindow 干脆一个窗口都不开                         —— 真的没有，空结果才是实话
//   overlay  主窗口正常暴露，另一个面板浮在它上面、
//            但对 AX 完全不存在                         —— 搜索下拉的形状
//   offlist  另开一个真实窗口，不在在屏列表里、与主窗口不重叠 —— 跨 Space 的形状
//
// 附属应用，永不成为 key、永不激活：和主 fixture 一样，绝不碰用户的焦点。
import AppKit

/// ── 不让两个同名实例同时在 ──────────────────────────────────────────────
///
/// 这段在五个开窗口的 fixture 里各有一份。**是有意重复的**：每个 fixture 都由
/// `swiftc <单个文件>` 编译，全仓有十八处这样的编译点，为了共享这十几行去改动
/// 全部编译点，代价比重复大得多。改其中一份时记得改全部五份。
///
/// 为什么要挡：两个同名实例同时在跑时，按名字寻址（`app: "aom-…"`）和命中测试
/// 都变成先到先得，A 会话的断言读到 B 会话的窗口。`scripts/test.sh` 的锁只管得住
/// 两轮跑测，管不住**跑测脚本之外的手工探测**——agent 调试时自己起一个 fixture
/// 就在这一格里，2026-09-01 下午两个会话正是这么互杀的。撞上时失败是响的（pid
/// 校验会拒绝并报错），但它红在一个和当次改动毫无关系的地方，两个会话各因此追错
/// 过一次方向。
///
/// 等而不是当场失败，和跑测锁选的是同一条：`pkill` 之后紧接着 spawn 是既有写法，
/// 旧进程还没退完就拒绝，等于把一个偶发的红换成另一个。等不到才退出并说清是谁占着。
///
/// **窗口位置故意不随进程偏移。** 试过，撤了：把 fixture 挪到屏幕中间会压到别的
/// 应用窗口上，`resilience` 那条"拒绝操作别家窗口"的干扰断言测的就不再是它要测的
/// 东西了。而且有了这道守卫，同一个可执行文件根本不会有第二个实例，偏移要解决的
/// 问题已经不存在。同名不同路径的副本（aom-fixture / -b / -c）是有意的两个应用，
/// 各自按名字寻址，不在这道检查里。

func exitIfAnotherInstanceIsRunning(waitSeconds: Double = 4) {
  guard let mine = Bundle.main.executableURL?.resolvingSymlinksInPath().path else { return }
  /// 进程表**每次现取**。第一版用的是 `NSWorkspace.runningApplications`，那是一份
  /// 通知驱动的缓存，而这段代码跑在 `app.run()` 之前——run loop 还没起来，缓存就
  /// 永远不会刷新。后果是：即使占着位置的那个实例立刻退出，这里也会盯着一个已经
  /// 死掉的 pid 等满整个 waitSeconds，然后拒绝启动。实测（A 在 300ms 被 kill）：
  /// 新实例仍然在 4253ms 被拒。等待完全无效，而拒绝是错的。
  ///
  /// 这个错误在跑测里的样子最难查：上一个套件的 fixture 正在退出，下一个套件的
  /// fixture 被拒 → 几条不相干的断言红 → 事后现场什么都不剩，看起来像"偶发"。
  func others() -> [Int32] {
    var pids = [pid_t](repeating: 0, count: 4096)
    let bytes = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    guard bytes > 0 else { return [] }
    let count = Int(bytes) / MemoryLayout<pid_t>.size
    var out: [Int32] = []
    var buf = [CChar](repeating: 0, count: 4096)
    for p in pids[0..<count] where p != 0 && p != getpid() {
      guard proc_pidpath(p, &buf, UInt32(buf.count)) > 0 else { continue }
      if String(cString: buf) == mine { out.append(p) }
    }
    return out
  }
  let deadline = Date().addingTimeInterval(waitSeconds)
  var seen = others()
  while !seen.isEmpty && Date() < deadline {
    usleep(200_000)
    seen = others()
  }
  guard !seen.isEmpty else { return }
  let who = (mine as NSString).lastPathComponent
  let pids = seen.map(String.init).joined(separator: ",")
  var msg = "FIXTURE_ALREADY_RUNNING \(who) pid(s) \(pids)"
  msg += " —— 同名 fixture 已经在跑（另一个会话的套件，或者有人手工起来在探测）。"
  msg += "两个实例会让命中测试和按名字寻址都变成先到先得，红在和当次改动无关的地方。"
  msg += "先确认那些进程是谁的，再决定杀掉还是等它跑完。\n"
  FileHandle.standardError.write(msg.data(using: .utf8)!)
  exit(3)
}



let modeArg = CommandLine.arguments.dropFirst().first ?? ""
/// `none` 和 `hidden` 都"什么属性都不承认"，区别只有一个：窗口在不在屏幕上。
/// 这个区别现在决定了两种完全不同的正确答案——窗口还显示着，命中测试进得去，
/// 读得到就该读（那是 attachedWindows 干的活）；窗口没在显示，命中测试也够不着，
/// 那才是 no_windows：屏幕上有它、树里没有、我们也进不去。
let hideEverything = modeArg == "none" || modeArg == "hidden" || modeArg == "blank"
let hideAndUnmap = modeArg == "hidden"
/// 三个属性全空、窗口在屏幕上、但**内容也是空的**。Electron/Chromium 冷启动的头
/// 10–15 秒就是这个样子：命中测试进得去（窗口真在屏幕上、坐标有效），子树却还没
/// 填充。绕过树成功、却什么都没拿出来——这是最危险的一格，因为它最像"读完了，
/// 就这些"。
let blankContent = modeArg == "blank"
let overlayMode = modeArg == "overlay"
/// 连窗口都不开：用来钉住"真的什么都没有"和"有窗口但 AX 不承认"是两件事。
let noWindowAtAll = modeArg == "nowindow"
/// 主窗口照常，另开一个**不在在屏列表里、但真实存在**的窗口，且和主窗口不重叠。
/// 这是为了钉住投递路由的第二级：CGWindowList 的 `.optionOnScreenOnly` 会被当前
/// Space 过滤（应用被全屏应用挤到别的桌面时就是空的），那时只有 `.optionAll` 还
/// 认得这个窗口。orderOut 的窗口在两个列表里的差异和"在别的 Space"完全一致——
/// 都是"真实窗口、有有效坐标、不在在屏列表里"，正是那一级要处理的东西。
let offListMode = modeArg == "offlist"

final class BlindApp: NSApplication {
  /// 窗口是真的，被压住的只是"通过应用元素对外承认它"这一步 —— 一个应用回答哪个
  /// 属性、回答什么，本来就是应用自己说了算。
  var realWindow: NSWindow?
  /// overlay 模式里浮在主窗口上的那个面板：屏幕上看得见，AX 里根本不存在。
  var hiddenPanel: NSWindow?
  override func accessibilityWindows() -> [Any]? {
    // overlay 模式只承认主窗口 —— 面板是这个模式要藏的东西。
    overlayMode ? (realWindow.map { [$0] } ?? []) : []
  }
  /// AXChildren 也得是空的，否则症状不成立：窗口只要还挂在这儿，从应用元素往下走
  /// 照样能走到它。实测的那两个应用上走不到。overlay 模式同理，只承认主窗口。
  override func accessibilityChildren() -> [Any]? {
    overlayMode ? (realWindow.map { [$0] } ?? []) : []
  }
  override func accessibilityFocusedWindow() -> Any? { hideEverything ? nil : realWindow }
  override func accessibilityMainWindow() -> Any? { hideEverything ? nil : realWindow }
}

/// Cocoa 的全局坐标以主屏左下角为原点、y 向上；AX 和 CGWindowList 用左上角、y 向下。
/// fixture 自己换算，测试就不必在断言里做坐标数学 —— 那种数学错了会伪装成产品 bug。
func screenFrame(_ w: NSWindow) -> CGRect {
  let f = w.frame
  let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
  return CGRect(x: f.minX, y: primaryHeight - f.maxY, width: f.width, height: f.height)
}

final class Delegate: NSObject, NSApplicationDelegate {
  var window: NSWindow!
  var panel: NSPanel?
  /// offlist 模式那个"名单外"的窗口。
  var offList: NSWindow?
  let status = NSTextField(labelWithString: "hit: none")
  let geom = NSTextField(labelWithString: "geom: pending")
  /// 事件进了哪个窗口（status）和哪个控件真的被按了（btn）分开报：前者是投递对不对，
  /// 后者是点击有没有落地。两件事挤进一行的话，先写的那条会被后写的盖掉。
  let btn = NSTextField(labelWithString: "btn: none")
  /// 键盘那一路分成两格报，而且**不能合成一格**：真注入一个 cmd+j，应用既会收到
  /// keyDown、又可能顺带触发自己的菜单快捷键，两者写同一格就会互相覆盖，断言随之
  /// 变成掷骰子。分开之后，"收到过真按键"和"菜单动作跑过"各自可查。
  let key = NSTextField(labelWithString: "key: none")
  let menu = NSTextField(labelWithString: "menu: none")

  @objc func mainButtonPressed(_ sender: Any) { btn.stringValue = "btn: main-button" }
  @objc func panelButtonPressed(_ sender: Any) { btn.stringValue = "btn: panel-button" }
  /// 绑在 cmd+j 上的菜单项。helper 对 `cmd+<单字符>` 会优先去按同键位的菜单项而不是
  /// 发按键——这两件事在语义上不一定是一回事，所以必须能分辨到底发生了哪一件。
  @objc func menuActionFired(_ sender: Any) { menu.stringValue = "menu: fired" }
  @objc func offListPressed(_ sender: Any) { btn.stringValue = "btn: offlist-button" }

  func applicationDidFinishLaunching(_ n: Notification) {
    // 一个窗口都不开的模式：连界面都没有，剩下的全部跳过。
    if noWindowAtAll { return }
    window = NSWindow(
      contentRect: NSRect(x: 200, y: 200, width: 480, height: 320),
      // blank 模式无边框：带标题栏的窗口自带关闭/最小化/缩放三个 AXButton，
      // 那就不是"什么都没读出来"了——要复现的是**真的空**。
      styleMask: blankContent ? [] : [.titled, .closable], backing: .buffered, defer: false)
    window.title = "Blind Windows"

    // 上半部分：AX 读得到的东西 —— 状态、几何、以及一个普通按钮。
    if blankContent {
      window.orderFrontRegardless()
      (NSApp as? BlindApp)?.realWindow = window
      return  // 一个子视图都不加：窗口是真的，里面什么都没有
    }
    let button = NSButton(title: "Blind Button", target: nil, action: nil)
    button.frame = NSRect(x: 30, y: 250, width: 160, height: 32)
    status.frame = NSRect(x: 30, y: 215, width: 420, height: 20)
    geom.frame = NSRect(x: 30, y: 190, width: 420, height: 20)
    btn.frame = NSRect(x: 30, y: 165, width: 420, height: 20)
    key.frame = NSRect(x: 30, y: 140, width: 420, height: 20)
    menu.frame = NSRect(x: 30, y: 115, width: 420, height: 20)
    window.contentView?.addSubview(button)
    window.contentView?.addSubview(status)
    window.contentView?.addSubview(geom)
    window.contentView?.addSubview(btn)
    window.contentView?.addSubview(key)
    window.contentView?.addSubview(menu)

    // 一个带快捷键的真菜单：cmd+j。附属应用的菜单栏不显示给人看，但 AX 里照样在，
    // 这正好让"按菜单项 vs 发按键"能在不抢前台的情况下测。
    let mainMenu = NSMenu()
    let appItem = NSMenuItem()
    mainMenu.addItem(appItem)
    let sub = NSMenu(title: "Blind")
    sub.addItem(
      NSMenuItem(title: "Blind Menu Action", action: #selector(menuActionFired(_:)), keyEquivalent: "j"))
    appItem.submenu = sub
    NSApp.mainMenu = mainMenu

    // 真的收到按键时记一笔。菜单项被按不会走到这里——两条路的区别就是这么看出来的。
    NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] e in
      self?.key.stringValue = "key: keydown-\(e.keyCode)"
      return e
    }

    // 下半部分：会被面板盖住的那个按钮。它就是"下面的会话列表"——事件要是投错了
    // 窗口，落地的就是它，于是"点错了"变成看得见、可断言的事实，而不是靠推断。
    let under = NSButton(title: "Main Under Panel", target: self, action: #selector(mainButtonPressed(_:)))
    under.frame = NSRect(x: 60, y: 60, width: 360, height: 60)
    window.contentView?.addSubview(under)

    window.orderFrontRegardless()  // 可见，但永远不是 key —— 不抢焦点

    if overlayMode {
      // 不激活的浮动面板：微信的搜索下拉就是这么一个东西 —— 屏幕上盖在主窗口上，
      // 无障碍树里完全不存在。
      let p = NSPanel(
        contentRect: NSRect(x: 240, y: 220, width: 400, height: 140),
        styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: false)
      p.level = .floating
      p.isFloatingPanel = true
      p.hidesOnDeactivate = false
      p.backgroundColor = .systemYellow
      let pb = NSButton(title: "Panel Target", target: self, action: #selector(panelButtonPressed(_:)))
      pb.frame = NSRect(x: 20, y: 40, width: 360, height: 60)
      p.contentView?.addSubview(pb)
      p.orderFrontRegardless()
      panel = p
      (NSApp as? BlindApp)?.hiddenPanel = p
    }

    if offListMode {
      // 微信那个形状的忠实复现：两个**重叠**的真窗口，都不在在屏列表里，AX 只认
      // 下面那个。跨 Space 时在屏列表对整个应用都是空的（被全屏应用挤走），所以
      // 主窗口也必须一起离开那个列表，否则第一级就命中它、第二级永远轮不到。
      //
      // orderOut 之后窗口依然真实：坐标有效、进程收得到投给它的事件（实测窗口内
      // 坐标一字不差）。按钮不会被按下——不可见窗口没有鼠标跟踪——所以这条用例断言
      // 的是**投递到了哪个窗口**，那正是第二级负责决定的事，也正是当时投错的那一格。
      let o = NSWindow(
        contentRect: NSRect(x: 260, y: 240, width: 360, height: 200),
        styleMask: [.borderless], backing: .buffered, defer: false)
      o.title = "Off Top"
      o.level = .floating
      o.orderFrontRegardless()
      o.setFrameOrigin(NSPoint(x: 260, y: 240))
      offList = o
      window.orderOut(nil)  // 主窗口也离开在屏列表：跨 Space 时整个应用都不在
      o.orderOut(nil)
    }

    if hideAndUnmap { window.orderOut(nil) }  // 真实存在、坐标有效，但不显示

    (NSApp as? BlindApp)?.realWindow = window

    // 事件到底进了哪个窗口 —— 这是本文件存在的核心证据，推断不出来，只能由收到
    // 事件的进程自己报。windowNumber 就是 CGWindowID，和 helper 投递时写进事件
    // 记录里的那个字段是同一个东西。
    NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] e in
      guard let self else { return e }
      let which: String
      switch e.windowNumber {
      case self.window.windowNumber: which = "main"
      case self.panel?.windowNumber ?? -1: which = "panel"
      case self.offList?.windowNumber ?? -2: which = "offlist"
      default: which = "other"
      }
      let p = e.locationInWindow
      self.status.stringValue = "hit: \(which)@\(Int(p.x)),\(Int(p.y)) win:\(e.windowNumber)"
      return e
    }

    // 几何和窗口号都用 AX 读得到的那条文本报出去。面板的 frame 无论如何都不在 AX
    // 里，测试要点它就必须从这儿拿 —— 这也正是被测应用的真实处境。
    let mainRect = screenFrame(window)
    var line = "geom: main=\(Int(mainRect.minX)),\(Int(mainRect.minY)),"
      + "\(Int(mainRect.width)),\(Int(mainRect.height)) mainwin=\(window.windowNumber)"
    if let p = panel {
      let pr = screenFrame(p)
      line += " panel=\(Int(pr.minX)),\(Int(pr.minY)),\(Int(pr.width)),\(Int(pr.height))"
        + " panelwin=\(p.windowNumber)"
    }
    if let o = offList {
      let orr = screenFrame(o)
      line += " offlist=\(Int(orr.minX)),\(Int(orr.minY)),\(Int(orr.width)),\(Int(orr.height))"
        + " offlistwin=\(o.windowNumber)"
    }
    geom.stringValue = line
  }
}

exitIfAnotherInstanceIsRunning()
let app = BlindApp.shared
app.setActivationPolicy(.accessory)
let delegate = Delegate()
app.delegate = delegate
app.run()
