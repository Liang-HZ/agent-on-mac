// AOM Fixture — a tiny AppKit app carrying one of every control type, used by
// test/e2e-controls.mjs to prove the driver can operate ANY control ANY way.
// Every interaction writes to the status field, which tests read back via AX.
// Runs as an accessory app and never activates, so the user's focus is untouched.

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


import os

/// The takeover suite needs a fixture that can actually be frontmost and key —
/// the user-input block is scoped to "the locked app is in front", so an
/// accessory fixture could never exercise it. Opt-in, because every other suite
/// depends on this app never taking focus and never changing its layout.
let regularMode = ProcessInfo.processInfo.environment["AOM_FIXTURE_REGULAR"] == "1"

/// The destructive-confirmation suite needs a control the helper's label
/// vocabulary will classify as destructive, plus a DECOY it must not ("Deleted
/// Items" — the exact false positive that would make the dialog fire on ordinary
/// navigation). Behind its own env gate, and the controls are appended to the END
/// of the first HORIZONTAL row: the layout note further down records that adding a
/// vertical row shifts every control below it and tipped a race in the controls
/// suite, so nothing here may move a single existing control. The window is
/// widened in this mode only, so the extra buttons cannot squeeze the three that
/// were already there.
let destructiveMode = ProcessInfo.processInfo.environment["AOM_FIXTURE_DESTRUCTIVE"] == "1"
// AOM_FIXTURE_ORIGIN="x,y" places the window at a Cocoa (bottom-left, y-up) origin
// instead of the default — the multi-display suite uses it to put the window on a
// secondary screen without any AX write from the test process (which has no trust).
let originOverride: NSRect? = {
  let raw = ProcessInfo.processInfo.environment["AOM_FIXTURE_ORIGIN"] ?? ""
  let parts = raw.split(separator: ",").compactMap { Double($0) }
  guard parts.count == 2 else { return nil }
  return NSRect(
    x: parts[0], y: parts[1],
    width: ProcessInfo.processInfo.environment["AOM_FIXTURE_DESTRUCTIVE"] == "1" ? 820 : 560,
    height: 640)
}()

final class DragRecorder: NSView {
  var onEvent: (String) -> Void = { _ in }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with e: NSEvent) {
    let p = convert(e.locationInWindow, from: nil)
    onEvent("drag-down:\(Int(p.x)),\(Int(p.y))")
  }
  override func mouseDragged(with e: NSEvent) {
    onEvent("drag-move")
  }
  override func mouseUp(with e: NSEvent) {
    let p = convert(e.locationInWindow, from: nil)
    onEvent(e.clickCount >= 2 ? "double-up:\(Int(p.x)),\(Int(p.y))" : "drag-up:\(Int(p.x)),\(Int(p.y))")
  }
  override func rightMouseDown(with e: NSEvent) {
    // Report the right-click BEFORE opening the menu. Whether the menu survives
    // depends on focus (micro-activation hands it straight back, which dismisses
    // it), but whether the click was delivered to the right point does not — and
    // that is the part the product is actually responsible for. Reporting both
    // separately is what lets the suite assert the deterministic half.
    let p = convert(e.locationInWindow, from: nil)
    onEvent("rightclick:\(Int(p.x)),\(Int(p.y))")
    let menu = NSMenu()
    let item = NSMenuItem(
      title: "Fixture Context Action", action: #selector(AppDelegate.contextAction(_:)),
      keyEquivalent: "")
    menu.addItem(item)
    NSMenu.popUpContextMenu(menu, with: e, for: self)
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSTableViewDataSource,
  NSTableViewDelegate, NSTextViewDelegate
{
  var window: NSWindow!
  var frontSignal: DispatchSourceSignal?
  var hideSignal: DispatchSourceSignal?
  var status = NSTextField(labelWithString: "status: ready")
  var check = NSButton(checkboxWithTitle: "Fixture Checkbox", target: nil, action: nil)
  var radioA = NSButton(radioButtonWithTitle: "Radio Alpha", target: nil, action: nil)
  var radioB = NSButton(radioButtonWithTitle: "Radio Beta", target: nil, action: nil)
  var slider = NSSlider(value: 20, minValue: 0, maxValue: 100, target: nil, action: nil)
  var popup = NSPopUpButton(frame: .zero, pullsDown: false)
  var combo = NSComboBox()
  var field = NSTextField(string: "")
  var stepper = NSStepper()
  var table = NSTableView()
  /// A list whose CONTENT is far taller than the box it is shown in — the shape
  /// that broke coordinate ops in the field: the AX frame of such a table is the
  /// size of all 40 rows, so its geometric centre lands far below the window, and
  /// a click there hits whatever else is at that point. Rows past the fold are
  /// also the case that proves the AX channel does not care about visibility:
  /// selecting row 30 works while pointing at it cannot.
  var longTable = NSTableView()
  var textView = NSTextView()
  var scrollPos = NSTextField(labelWithString: "scroll: 0")
  var keyLog = NSTextField(labelWithString: "keys: none")
  /// 见 keyDown 监视器里那段：只在 `AOM_FIXTURE_KEYSEQ=1` 时建出来。
  var keySeqLabel: NSTextField? =
    ProcessInfo.processInfo.environment["AOM_FIXTURE_KEYSEQ"] == "1"
    ? NSTextField(labelWithString: "keyseq: 0") : nil
  var keySeq = 0
  var docScroll: NSScrollView!

  func set(_ s: String) {
    status.stringValue = "status: " + s
  }

  /// Emitted so the log channel has something real to find: unified logging is
  /// the desktop's answer to browser_console, and a test that only asserts "the
  /// call returned" would pass against a stub.
  static let log = OSLog(subsystem: "org.liangai.aom-fixture", category: "fixture")
  @objc func plainClick(_ s: Any) {
    os_log("%{public}@", log: AppDelegate.log, type: .default, "AOM_LOG_MARKER plain button")
    set("clicked:plain")
  }
  @objc func deleteClick(_ s: Any) { set("clicked:delete") }
  @objc func decoyClick(_ s: Any) { set("clicked:deleted-items") }
  @objc func blankClick(_ s: Any) { set("clicked:blank") }
  @objc func deleteMenuAction(_ s: Any) { set("menu:delete-thing") }
  @objc func disabledClick(_ s: Any) { set("clicked:disabled-SHOULD-NEVER-HAPPEN") }
  @objc func checkToggled(_ s: NSButton) { set("check:\(s.state == .on ? "on" : "off")") }
  @objc func radioPicked(_ s: NSButton) { set("radio:\(s.title)") }
  @objc func sliderMoved(_ s: NSSlider) { set("slider:\(Int(s.doubleValue))") }
  @objc func popupPicked(_ s: NSPopUpButton) { set("popup:\(s.titleOfSelectedItem ?? "?")") }
  @objc func stepperTicked(_ s: NSStepper) { set("stepper:\(Int(s.doubleValue))") }
  @objc func fieldChanged(_ s: Any) { set("field:\(field.stringValue)") }
  @objc func menuAction(_ s: Any) { set("menu:do-thing") }
  @objc func contextAction(_ s: Any) { set("context:action") }
  /// 自己把自己抢到前台——正是"被操作的应用自作主张"那件事。延迟触发，好让
  /// 触发它的那次 AX 动作先返回，测出来的才是应用的行为而不是我们的。
  @objc func stealFront(_ s: Any) {
    set("steal:once")
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
      NSApp.activate(ignoringOtherApps: true)
    }
  }
  /// 反复抢：用来验"打不过就停手"，而不是无限拉锯。
  @objc func stealFrontRepeatedly(_ s: Any) {
    set("steal:repeat")
    for i in 0..<6 {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5 + Double(i) * 0.7) {
        NSApp.activate(ignoringOtherApps: true)
      }
    }
  }

  @objc func openSheet(_ s: Any) {
    let alert = NSAlert()
    alert.messageText = "Fixture Sheet"
    alert.informativeText = "confirm or cancel"
    alert.addButton(withTitle: "Confirm Fixture")
    alert.addButton(withTitle: "Cancel Fixture")
    alert.beginSheetModal(for: window) { resp in
      self.set(resp == .alertFirstButtonReturn ? "sheet:confirmed" : "sheet:cancelled")
    }
  }

  func numberOfRows(in tableView: NSTableView) -> Int { tableView === longTable ? 40 : 5 }
  func tableView(_ t: NSTableView, objectValueFor c: NSTableColumn?, row: Int) -> Any? {
    if t === longTable { return "Long-\(row)" }
    return "Row-\(["Alpha", "Beta", "Gamma", "Delta", "Epsilon"][row])"
  }
  func tableViewSelectionDidChange(_ n: Notification) {
    guard let t = n.object as? NSTableView else { return }
    set(t === longTable ? "long:row\(longTable.selectedRow)" : "table:row\(table.selectedRow)")
  }
  func textDidChange(_ n: Notification) {
    set("textview:\(textView.string.count)chars")
  }

  func applicationDidFinishLaunching(_ n: Notification) {
    let menubar = NSMenu()
    let appItem = NSMenuItem()
    menubar.addItem(appItem)
    let appMenu = NSMenu()
    appMenu.addItem(
      NSMenuItem(title: "Quit AOM Fixture", action: #selector(NSApp.terminate(_:)), keyEquivalent: "q"))
    appItem.submenu = appMenu
    let actionsItem = NSMenuItem()
    menubar.addItem(actionsItem)
    let actions = NSMenu(title: "FixtureActions")
    let doThing = NSMenuItem(title: "Do Thing", action: #selector(menuAction(_:)), keyEquivalent: "d")
    doThing.target = self
    actions.addItem(doThing)
    // Menu items are the commonest destructive path in real apps (File > Move to
    // Trash), and they reach the driver through the same ref registry as buttons —
    // so the suite needs one to prove the gate covers both.
    if destructiveMode {
      let del = NSMenuItem(
        title: "Delete Thing", action: #selector(deleteMenuAction(_:)), keyEquivalent: "")
      del.target = self
      actions.addItem(del)
    }
    actionsItem.submenu = actions
    NSApp.mainMenu = menubar

    // `AOM_FIXTURE_FULLSCREEN=1`：让这扇窗口**能**进原生全屏（可缩放 + fullScreenPrimary）。
    // 默认关着，因为别的套件对这扇窗口的样式和尺寸有断言。开着时舞台那一套才验得了
    // 「全屏窗口搬走再搬回，还是全屏」——没有这个开关，AXFullScreen 答 settable:false，
    // 那条断言只能跳过。
    let fullScreenCapable = ProcessInfo.processInfo.environment["AOM_FIXTURE_FULLSCREEN"] == "1"
    var style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable]
    if fullScreenCapable { style.insert(.resizable) }
    window = NSWindow(
      contentRect: originOverride ?? NSRect(x: 40, y: 60, width: destructiveMode ? 820 : 560, height: 640),
      styleMask: style, backing: .buffered, defer: false)
    if fullScreenCapable { window.collectionBehavior.insert(.fullScreenPrimary) }
    window.title = "AOM Fixture"

    let content = NSStackView()
    content.orientation = .vertical
    content.alignment = .leading
    content.spacing = 8
    content.edgeInsets = NSEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)

    status.setAccessibilityIdentifier("fixture-status")
    content.addArrangedSubview(status)

    let plain = NSButton(title: "Plain Button", target: self, action: #selector(plainClick(_:)))
    let disabled = NSButton(title: "Disabled Button", target: self, action: #selector(disabledClick(_:)))
    disabled.isEnabled = false
    let sheetBtn = NSButton(title: "Open Sheet", target: self, action: #selector(openSheet(_:)))
    let row1 = NSStackView(views: [plain, disabled, sheetBtn])
    if destructiveMode {
      // "Delete Fixture Item" must be caught; "Deleted Items" must NOT be — the
      // vocabulary is prefix-anchored at a word boundary precisely so a label that
      // merely CONTAINS a destructive word does not fire the dialog.
      row1.addArrangedSubview(
        NSButton(title: "Delete Fixture Item", target: self, action: #selector(deleteClick(_:))))
      row1.addArrangedSubview(
        NSButton(title: "Deleted Items", target: self, action: #selector(decoyClick(_:))))
      // A control with NO usable label at all — no title, no description. The
      // coordinate path decides what a destructive operation is by hit-testing the
      // pixel and reading the label it finds, so "there is no label to read" is a
      // real branch that needs a real control to exercise. An icon-only 🗑 button
      // that its author never gave an accessibility label looks exactly like this.
      let blank = NSButton(title: "", target: self, action: #selector(blankClick(_:)))
      blank.widthAnchor.constraint(equalToConstant: 44).isActive = true
      blank.setAccessibilityLabel("")
      row1.addArrangedSubview(blank)
    }
    content.addArrangedSubview(row1)

    check.target = self
    check.action = #selector(checkToggled(_:))
    radioA.target = self
    radioA.action = #selector(radioPicked(_:))
    radioB.target = self
    radioB.action = #selector(radioPicked(_:))
    radioA.state = .on
    content.addArrangedSubview(NSStackView(views: [check, radioA, radioB]))

    slider.target = self
    slider.action = #selector(sliderMoved(_:))
    slider.widthAnchor.constraint(equalToConstant: 200).isActive = true
    slider.setAccessibilityLabel("Fixture Slider")
    stepper.minValue = 0
    stepper.maxValue = 10
    stepper.target = self
    stepper.action = #selector(stepperTicked(_:))
    stepper.setAccessibilityLabel("Fixture Stepper")
    content.addArrangedSubview(NSStackView(views: [slider, stepper]))

    popup.addItems(withTitles: ["Option Alpha", "Option Beta", "Option Gamma"])
    popup.target = self
    popup.action = #selector(popupPicked(_:))
    combo.addItems(withObjectValues: ["Combo One", "Combo Two", "Combo Three"])
    combo.setAccessibilityLabel("Fixture Combo")
    combo.widthAnchor.constraint(equalToConstant: 140).isActive = true
    content.addArrangedSubview(NSStackView(views: [popup, combo]))

    field.placeholderString = "Fixture Field"
    field.target = self
    field.action = #selector(fieldChanged(_:))
    field.widthAnchor.constraint(equalToConstant: 260).isActive = true
    content.addArrangedSubview(field)

    table.dataSource = self
    table.delegate = self
    let col = NSTableColumn(identifier: .init("c"))
    col.title = "Fixture Rows"
    col.width = 200
    table.addTableColumn(col)
    table.headerView = nil
    let tScroll = NSScrollView()
    tScroll.documentView = table
    tScroll.heightAnchor.constraint(equalToConstant: 110).isActive = true
    tScroll.widthAnchor.constraint(equalToConstant: 220).isActive = true
    content.addArrangedSubview(tScroll)

    let steal = NSButton(title: "Steal Front", target: self, action: #selector(stealFront(_:)))
    content.addArrangedSubview(steal)
    let stealMany = NSButton(
      title: "Steal Front Repeatedly", target: self, action: #selector(stealFrontRepeatedly(_:)))
    content.addArrangedSubview(stealMany)

    longTable.dataSource = self
    longTable.delegate = self
    let lcol = NSTableColumn(identifier: .init("l"))
    lcol.title = "Long List"
    lcol.width = 200
    longTable.addTableColumn(lcol)
    longTable.headerView = nil
    let lScroll = NSScrollView()
    lScroll.documentView = longTable
    lScroll.hasVerticalScroller = true
    // deliberately far shorter than 40 rows: the point is the mismatch
    lScroll.heightAnchor.constraint(equalToConstant: 60).isActive = true
    lScroll.widthAnchor.constraint(equalToConstant: 220).isActive = true
    lScroll.setAccessibilityLabel("Fixture Long List")
    content.addArrangedSubview(lScroll)

    textView.minSize = NSSize(width: 300, height: 60)
    textView.maxSize = NSSize(width: 4000, height: 4000)
    textView.isVerticallyResizable = true
    textView.autoresizingMask = [.width]
    textView.delegate = self
    textView.setAccessibilityLabel("Fixture TextView")
    docScroll = NSScrollView()
    docScroll.documentView = textView
    docScroll.hasVerticalScroller = true
    docScroll.heightAnchor.constraint(equalToConstant: 70).isActive = true
    docScroll.widthAnchor.constraint(equalToConstant: 320).isActive = true
    content.addArrangedSubview(docScroll)
    NotificationCenter.default.addObserver(
      forName: NSView.boundsDidChangeNotification, object: docScroll.contentView, queue: .main
    ) { _ in
      self.scrollPos.stringValue = "scroll: \(Int(self.docScroll.contentView.bounds.origin.y))"
    }
    docScroll.contentView.postsBoundsChangedNotifications = true
    content.addArrangedSubview(scrollPos)
    // Only the takeover suite needs the key log, and adding a row shifts every
    // control below it. That shift alone was enough to tip an existing race in
    // the controls suite (the context menu has to survive until wait_for sees it),
    // so the default layout stays byte-for-byte what the other suites expect.
    if regularMode {
      keyLog.setAccessibilityIdentifier("fixture-keylog")
      content.addArrangedSubview(keyLog)
      if let ks = keySeqLabel {
        ks.setAccessibilityIdentifier("fixture-keyseq")
        content.addArrangedSubview(ks)
      }
    }

    let drag = DragRecorder()
    drag.onEvent = { [weak self] e in self?.set(e) }
    drag.wantsLayer = true
    drag.layer?.backgroundColor = NSColor.systemGray.withAlphaComponent(0.3).cgColor
    drag.heightAnchor.constraint(equalToConstant: 80).isActive = true
    drag.widthAnchor.constraint(equalToConstant: 320).isActive = true
    drag.setAccessibilityElement(true)
    drag.setAccessibilityRole(.button)
    drag.setAccessibilityLabel("Fixture DragPad")
    content.addArrangedSubview(drag)

    window.contentView = content
    // diagnostic channel: prove whether synthetic events reach the app at all
    NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .scrollWheel]) { e in
      let p = e.locationInWindow
      self.scrollPos.stringValue =
        "saw: \(e.type == .scrollWheel ? "scroll" : "down")@\(Int(p.x)),\(Int(p.y)) win:\(e.windowNumber)"
      return e
    }
    // Which keys actually ARRIVED. The takeover suite's whole point is that some
    // keystrokes reach the app and others are swallowed before they do; inferring
    // that from side effects only works for keys that type a visible character,
    // which leaves Escape and the escape-hatch combos untestable. Reporting the
    // raw keycode makes every case directly observable.
    if regularMode {
      NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { e in
        var mods = ""
        if e.modifierFlags.contains(.command) { mods += "cmd+" }
        if e.modifierFlags.contains(.option) { mods += "alt+" }
        if e.modifierFlags.contains(.control) { mods += "ctrl+" }
        self.keyLog.stringValue = "keys: \(mods)\(e.keyCode)"
        // 「同一个键连着来了几发」——只在 AOM_FIXTURE_KEYSEQ=1 时存在的一块额外标签。
        //
        // 为什么要它：`keys:` 只说**最后一个**键是什么。要在一个循环里反复问「这一发
        // 到了没有」，字符串比对就分不开「这一发到了」和「上一发留下的还在那儿」——
        // OPEN-FLAKES §1 的定向复现第一版正是这么把 5 次仪器失手读成产品失手的。
        // 默认**不建**这块标签：它会给每个套件的 AX 树多加一个节点，而节点数是别处
        // 断言的判据。
        if self.keySeqLabel != nil {
          self.keySeq += 1
          self.keySeqLabel?.stringValue = "keyseq: \(self.keySeq)"
        }
        return e
      }
    }
    window.orderFrontRegardless()  // visible, but never key — no focus steal
    // Re-assert the override AFTER the window is on screen: NSWindow.init runs a
    // constrain pass that yanked x back onto the primary display (measured:
    // origin 2040 landed at 920, 2400 at 160 — y untouched). setFrameOrigin on a
    // shown window honors secondary-display coordinates.
    if let o = originOverride { window.setFrameOrigin(NSPoint(x: o.minX, y: o.minY)) }
    // The takeover suite needs a window that can actually BE frontmost and key:
    // the user-input block is scoped to "the locked app is in front", so an
    // accessory fixture could never exercise it. Opt-in only — every other suite
    // keeps the no-focus-steal behavior.
    if regularMode {
      comeToFront()
      // 让测试可以「像人一样」把这个应用叫到前台。为什么需要这条：
      // agent 那条路（desktop_app activate）在用户接管期间是**必然被拒**的
      // ——activate 属于 MUTATING_COMMANDS，guardNotUserControlled 会挡下，这正是
      // 接管要保证的事。于是"这个应用在前台"这个前置条件，过去只能靠上面那一次
      // 启动时的 activate 碰巧生效；它偶尔不生效（实测 37 轮里 2 次），断言就在
      // 15 秒后悄悄降级成 skip，现场什么都不剩。信号是应用自己上前台，绕开
      // agent 的闸而不是打洞——被托管的是 agent，不是这个应用自己。
      signal(SIGUSR1, SIG_IGN)
      let src = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
      src.setEventHandler { [weak self] in self?.comeToFront() }
      src.resume()
      frontSignal = src
      // 反向的一条：SIGUSR2 让它把自己藏起来，前台回到之前那个应用。扣住—重放的
      // 检查要在「用户待在自己的应用里、fixture 稍后自己抢」这个起点上开始，而起动
      // 时那次 activate 已经把前台拿走了；测试不能去 activate 用户的应用来还，
      // 让 fixture 自己让开是唯一不碰别人窗口的路。
      signal(SIGUSR2, SIG_IGN)
      let hide = DispatchSource.makeSignalSource(signal: SIGUSR2, queue: .main)
      hide.setEventHandler { NSApp.hide(nil) }
      hide.resume()
      hideSignal = hide
    }
  }

  /// 上前台。AOM_FIXTURE_NO_FRONT=1 时什么都不做——这条缝是用来**确定性地**
  /// 复现那个偶发跳过的：它把"启动时那次 activate 没生效"变成必然，从而让
  /// 依赖这个前置条件的断言暴露出它到底会不会说话。
  func comeToFront() {
    guard ProcessInfo.processInfo.environment["AOM_FIXTURE_NO_FRONT"] != "1" else { return }
    NSApp.unhide(nil)  // SIGUSR2 藏起来之后还能再被叫上来
    // **上前台不等于在用户看得见的那个 Space 上。**
    //
    // 实测（2026-09-07，本机）：用户的前台应用是全屏的，于是那块显示器当前显示的是
    // 它自己的 Space；这个 fixture 的窗口留在桌面 Space 上。这时候
    // `CGWindowListCopyWindowInfo([.optionOnScreenOnly])` 对这个 pid **一扇窗都不返回**
    // ——现场原话：`the window server has: no on-screen window for this pid at all`，
    // 而同一时刻 AX 照常答 `40,352,560,668`、`frontmost` 照常是 true。
    // 覆盖层因此无处可画（产品的判断是对的：一扇不在当前 Space 上的窗口，用户也看不见），
    // 而依赖「遮罩此刻在屏幕上」的断言就红在一个与它无关的地方。
    //
    // `.moveToActiveSpace` 是真实应用被点一下时的行为：要么窗口跟到当前 Space，
    // 要么系统切到窗口所在的 Space——两种结果都满足那条断言要的前提。
    window.collectionBehavior.insert(.moveToActiveSpace)
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }
}

exitIfAnotherInstanceIsRunning()
let app = NSApplication.shared
app.setActivationPolicy(
  ProcessInfo.processInfo.environment["AOM_FIXTURE_REGULAR"] == "1" ? .regular : .accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
