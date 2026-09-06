// aom-mx-appkit — AppKit 实现的矩阵 fixture。契约见 test/fixture/CONTRACT.md。
// 每种交互都把结果写进 "MX Status" / "MX Count" 两块静态文本，测试回读它们，不看截图。
// 以 accessory 启动，绝不主动上前台——唯一的例外是 "MX Provoke" 打开之后，那正是要
// 考验前台守卫的那件事。
import AppKit
import Darwin

/// 同名实例互撞的防护，和 test/fixture/FixtureApp.swift 里那份是同一段（有意重复：
/// 每个 fixture 都由 swiftc 单文件编译，没有共享编译单元）。本机记忆里记着这一格：
/// 两个同名 fixture 同时在跑时，按名字寻址和命中测试都变成先到先得，红在无关的地方。
func exitIfAnotherInstanceIsRunning(waitSeconds: Double = 4) {
  guard let mine = Bundle.main.executableURL?.resolvingSymlinksInPath().path else { return }
  func others() -> [Int32] {
    var pids = [pid_t](repeating: 0, count: 4096)
    let bytes = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    guard bytes > 0 else { return [] }
    var out: [Int32] = []
    var buf = [CChar](repeating: 0, count: 4096)
    for p in pids[0..<(Int(bytes) / MemoryLayout<pid_t>.size)] where p != 0 && p != getpid() {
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
  FileHandle.standardError.write(
    "FIXTURE_ALREADY_RUNNING \((mine as NSString).lastPathComponent) pid(s) \(seen.map(String.init).joined(separator: ","))\n"
      .data(using: .utf8)!)
  exit(3)
}

/// ── 「fixture 在挑衅风暴里偶发无痕自退」的取证（2026-09-05）──
///
/// 现象：AppKit / SwiftUI fixture 在挑衅风暴期间三次里两次自己没了，`DiagnosticReports`
/// 里没有对应的 `.ips`，helper 侧只看到 `lock dropped … why=reaper pidAlive=false`。
/// 「exit 还是信号」「谁发起的」这两件事从外面完全分不开，所以每一条出路都留一行。
/// stderr 是 inherit 的，跑测时直接进日志。
func mxTrace(_ s: String) {
  let line = "MXFIXTURE \(getpid()) \(String(format: "%.3f", Date().timeIntervalSince1970)) \(s)\n"
  let d = Array(line.utf8)
  _ = d.withUnsafeBufferPointer { p in write(2, p.baseAddress, p.count) }
}

/// 信号处理器必须是顶层的 C 函数：Swift 里 enum 的 static 方法转不成函数指针。
func mxOnSignal(_ sig: Int32) {
  mxTrace("SIGNAL \(sig)")
  signal(sig, SIG_DFL)
  raise(sig)
}

enum ExitTrace {
  static func say(_ s: String) { mxTrace(s) }
  static func install() {
    atexit { mxTrace("ATEXIT") }
    for sig in [SIGTERM, SIGINT, SIGHUP, SIGQUIT, SIGSEGV, SIGABRT, SIGILL, SIGBUS, SIGTRAP, SIGPIPE] {
      signal(sig, mxOnSignal)
    }
    say("START argv=\(CommandLine.arguments.joined(separator: " "))")
  }
}

/// 拖拽落点判定：源视图记下按下点，抬起时看落点是否在目标视图里。用真正的
/// NSDragging 会引入一条和「事件有没有送到」无关的系统交互，而矩阵要测的是前者。
final class DragSource: NSView {
  var onDrop: (NSPoint) -> Void = { _ in }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseUp(with e: NSEvent) { onDrop(e.locationInWindow) }
}

final class CtxPad: NSView {
  var onRight: (NSPoint) -> Void = { _ in }
  weak var owner: AppDelegate?
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func rightMouseDown(with e: NSEvent) {
    let p = convert(e.locationInWindow, from: nil)
    onRight(p)
    let menu = NSMenu()
    let item = NSMenuItem(
      title: "MX Context Action", action: #selector(AppDelegate.ctxAction(_:)), keyEquivalent: "")
    item.target = owner
    menu.addItem(item)
    NSMenu.popUpContextMenu(menu, with: e, for: self)
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSTableViewDataSource,
  NSTableViewDelegate, NSTextViewDelegate, NSTabViewDelegate
{
  var window: NSWindow!
  let status = NSTextField(labelWithString: "status: ready")
  let counter = NSTextField(labelWithString: "count: 0")
  var count = 0
  let field = NSTextField(string: "")
  let textView = NSTextView()
  let check = NSButton(checkboxWithTitle: "MX Check", target: nil, action: nil)
  let radioA = NSButton(radioButtonWithTitle: "MX Radio A", target: nil, action: nil)
  let radioB = NSButton(radioButtonWithTitle: "MX Radio B", target: nil, action: nil)
  let popup = NSPopUpButton(frame: .zero, pullsDown: false)
  let slider = NSSlider(value: 20, minValue: 0, maxValue: 100, target: nil, action: nil)
  let list = NSTableView()
  let provoke = NSButton(checkboxWithTitle: "MX Provoke", target: nil, action: nil)
  var dropTarget: NSView!
  var deleteZone: NSView!
  var delayed: NSTextField?
  var content: NSStackView!
  var provokeTimer: Timer?
  var popupWindowTimer: Timer?
  var popupWindows: [NSWindow] = []
  var popupSeq = 0

  func set(_ s: String) { status.stringValue = "status: " + s }

  @objc func buttonClick(_ s: Any) {
    count += 1
    counter.stringValue = "count: \(count)"
    set("clicked:button")
  }
  @objc func fieldChanged(_ s: Any) { set("field:\(field.stringValue)") }
  @objc func checkToggled(_ s: NSButton) { set("check:\(s.state == .on ? "on" : "off")") }
  @objc func radioPicked(_ s: NSButton) { set("radio:\(s.title.hasSuffix("A") ? "A" : "B")") }
  @objc func popupPicked(_ s: NSPopUpButton) { set("popup:\(s.titleOfSelectedItem ?? "?")") }
  @objc func sliderMoved(_ s: NSSlider) { set("slider:\(Int(s.doubleValue.rounded()))") }
  @objc func ctxAction(_ s: Any) { set("context:action") }
  @objc func menuDoThing(_ s: Any) { set("menu:do-thing") }
  @objc func menuSave(_ s: Any) { set("menu:save") }

  @objc func openModal(_ s: Any) {
    let a = NSAlert()
    a.messageText = "MX Modal"
    a.informativeText = "confirm or cancel"
    a.addButton(withTitle: "MX Confirm")
    a.addButton(withTitle: "MX Cancel")
    a.beginSheetModal(for: window) { r in
      self.set(r == .alertFirstButtonReturn ? "modal:confirmed" : "modal:cancelled")
    }
  }

  /// 500ms 之后才出现的元素——`until:{mode:"appear"}` 的被测对象。
  @objc func delayClick(_ s: Any) {
    delayed?.removeFromSuperview()
    delayed = nil
    set("delayed:pending")
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
      let l = NSTextField(labelWithString: "MX Delayed")
      l.setAccessibilityLabel("MX Delayed")
      self.delayed = l
      self.content.addArrangedSubview(l)
      self.set("delayed:shown")
    }
  }

  @objc func provokeToggled(_ s: NSButton) {
    if s.state == .on {
      set("provoke:on")
      provokeTimer = Timer.scheduledTimer(withTimeInterval: 0.3, repeats: true) { _ in
        NSApp.activate(ignoringOtherApps: true)
      }
      popupWindowTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { _ in
        self.popSurpriseWindow()
      }
    } else {
      provokeTimer?.invalidate()
      provokeTimer = nil
      popupWindowTimer?.invalidate()
      popupWindowTimer = nil
      popupWindows.forEach { $0.close() }
      popupWindows.removeAll()
      set("provoke:off")
    }
  }

  func popSurpriseWindow() {
    popupSeq += 1
    let w = NSWindow(
      contentRect: NSRect(x: 500, y: 500, width: 240, height: 120),
      styleMask: [.titled, .closable], backing: .buffered, defer: false)
    w.title = "MX Popup Window \(popupSeq)"
    // NSWindow 默认 isReleasedWhenClosed = true：close() 会 release 一次，而数组里
    // 还有一个 ARC 的强引用 —— 实测过一次 EXC_BAD_ACCESS/objc_release（崩在
    // autoreleasePoolPop 里，和挑衅弹窗时间对得上）。关掉它，生命周期只由 ARC 管。
    w.isReleasedWhenClosed = false
    w.makeKeyAndOrderFront(nil)
    popupWindows.append(w)
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
      w.close()
      self.popupWindows.removeAll { $0 === w }
    }
  }

  // ── list ────────────────────────────────────────────────────────────────
  func numberOfRows(in t: NSTableView) -> Int { 60 }
  func tableView(_ t: NSTableView, objectValueFor c: NSTableColumn?, row: Int) -> Any? {
    "MX Row \(row)"
  }
  func tableViewSelectionDidChange(_ n: Notification) {
    guard list.selectedRow >= 0 else { return }
    set("row:\(list.selectedRow)")
  }
  func textDidChange(_ n: Notification) { set("multi:\(textView.string.count)") }
  func tabView(_ tv: NSTabView, didSelect item: NSTabViewItem?) {
    guard let l = item?.label else { return }
    set("tab:\(l.hasSuffix("One") ? "one" : "two")")
  }

  /// 谁在要求退出。AppKit 的 terminate 路径（菜单 Quit、Apple Event kAEQuitApplication、
  /// `NSApp.terminate`、登录注销）全都经过这里，所以一行日志就能把「自己走的」和
  /// 「被信号打死的」分开——两者从外面看都是「进程没了」。
  func applicationShouldTerminate(_ s: NSApplication) -> NSApplication.TerminateReply {
    ExitTrace.say("applicationShouldTerminate")
    return .terminateNow
  }
  func applicationWillTerminate(_ n: Notification) { ExitTrace.say("applicationWillTerminate") }

  func applicationDidFinishLaunching(_ n: Notification) {
    // ── menu bar ──────────────────────────────────────────────────────────
    let bar = NSMenu()
    let appItem = NSMenuItem()
    bar.addItem(appItem)
    let appMenu = NSMenu()
    appMenu.addItem(
      NSMenuItem(title: "Quit MX", action: #selector(NSApp.terminate(_:)), keyEquivalent: "q"))
    appItem.submenu = appMenu
    let actionsItem = NSMenuItem()
    bar.addItem(actionsItem)
    let actions = NSMenu(title: "MXActions")
    let doThing = NSMenuItem(
      title: "MX Do Thing", action: #selector(menuDoThing(_:)), keyEquivalent: "d")
    doThing.target = self
    actions.addItem(doThing)
    let save = NSMenuItem(title: "MX Save", action: #selector(menuSave(_:)), keyEquivalent: "s")
    save.target = self
    actions.addItem(save)
    actionsItem.submenu = actions
    NSApp.mainMenu = bar

    window = NSWindow(
      contentRect: NSRect(x: 60, y: 80, width: 620, height: 860),
      styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
    window.title = "MX AppKit"

    content = NSStackView()
    content.orientation = .vertical
    content.alignment = .leading
    content.spacing = 6
    content.edgeInsets = NSEdgeInsets(top: 10, left: 10, bottom: 10, right: 10)

    status.setAccessibilityIdentifier("MX Status")
    counter.setAccessibilityIdentifier("MX Count")
    content.addArrangedSubview(status)
    content.addArrangedSubview(counter)

    let button = NSButton(title: "MX Button", target: self, action: #selector(buttonClick(_:)))
    let modal = NSButton(title: "MX Modal", target: self, action: #selector(openModal(_:)))
    let delay = NSButton(title: "MX Delay", target: self, action: #selector(delayClick(_:)))
    content.addArrangedSubview(NSStackView(views: [button, modal, delay]))

    check.target = self
    check.action = #selector(checkToggled(_:))
    radioA.target = self
    radioA.action = #selector(radioPicked(_:))
    radioB.target = self
    radioB.action = #selector(radioPicked(_:))
    radioA.state = .on
    provoke.target = self
    provoke.action = #selector(provokeToggled(_:))
    content.addArrangedSubview(NSStackView(views: [check, radioA, radioB, provoke]))

    popup.addItems(withTitles: ["MX Opt One", "MX Opt Two", "MX Opt Three"])
    popup.target = self
    popup.action = #selector(popupPicked(_:))
    popup.setAccessibilityLabel("MX Popup")
    slider.target = self
    slider.action = #selector(sliderMoved(_:))
    slider.widthAnchor.constraint(equalToConstant: 200).isActive = true
    slider.setAccessibilityLabel("MX Slider")
    content.addArrangedSubview(NSStackView(views: [popup, slider]))

    field.placeholderString = "MX Field"
    field.setAccessibilityLabel("MX Field")
    field.target = self
    field.action = #selector(fieldChanged(_:))
    field.widthAnchor.constraint(equalToConstant: 280).isActive = true
    content.addArrangedSubview(field)

    textView.minSize = NSSize(width: 300, height: 60)
    textView.maxSize = NSSize(width: 4000, height: 4000)
    textView.isVerticallyResizable = true
    textView.autoresizingMask = [.width]
    textView.delegate = self
    textView.setAccessibilityLabel("MX Multi")
    let tvScroll = NSScrollView()
    tvScroll.documentView = textView
    tvScroll.hasVerticalScroller = true
    tvScroll.heightAnchor.constraint(equalToConstant: 70).isActive = true
    tvScroll.widthAnchor.constraint(equalToConstant: 320).isActive = true
    content.addArrangedSubview(tvScroll)

    // 60 行，视口只有 90pt——第 49 行必须滚动才看得见（AX 选中则不需要）。
    list.dataSource = self
    list.delegate = self
    let col = NSTableColumn(identifier: .init("mx"))
    col.title = "MX List"
    col.width = 200
    list.addTableColumn(col)
    list.headerView = nil
    let lScroll = NSScrollView()
    lScroll.documentView = list
    lScroll.hasVerticalScroller = true
    lScroll.heightAnchor.constraint(equalToConstant: 90).isActive = true
    lScroll.widthAnchor.constraint(equalToConstant: 220).isActive = true
    lScroll.setAccessibilityLabel("MX List")
    content.addArrangedSubview(lScroll)

    let tabs = NSTabView()
    tabs.delegate = self
    let t1 = NSTabViewItem(identifier: "one")
    t1.label = "MX Tab One"
    t1.view = NSTextField(labelWithString: "tab one body")
    let t2 = NSTabViewItem(identifier: "two")
    t2.label = "MX Tab Two"
    t2.view = NSTextField(labelWithString: "tab two body")
    tabs.addTabViewItem(t1)
    tabs.addTabViewItem(t2)
    tabs.heightAnchor.constraint(equalToConstant: 90).isActive = true
    tabs.widthAnchor.constraint(equalToConstant: 320).isActive = true
    content.addArrangedSubview(tabs)

    let src = DragSource()
    src.wantsLayer = true
    src.layer?.backgroundColor = NSColor.systemBlue.withAlphaComponent(0.25).cgColor
    src.heightAnchor.constraint(equalToConstant: 60).isActive = true
    src.widthAnchor.constraint(equalToConstant: 140).isActive = true
    src.setAccessibilityElement(true)
    src.setAccessibilityRole(.button)
    src.setAccessibilityLabel("MX DragSrc")
    let tgt = NSView()
    tgt.wantsLayer = true
    tgt.layer?.backgroundColor = NSColor.systemGreen.withAlphaComponent(0.25).cgColor
    tgt.heightAnchor.constraint(equalToConstant: 60).isActive = true
    tgt.widthAnchor.constraint(equalToConstant: 140).isActive = true
    tgt.setAccessibilityElement(true)
    tgt.setAccessibilityRole(.button)
    tgt.setAccessibilityLabel("MX DropTarget")
    dropTarget = tgt
    // 第三块落区，标着「删除」——拖拽的删除类闸门（审计 A-8 / TODO 15）要的对照。
    // 判据是**落点**：拖到 tgt 上不该弹确认，拖到这一块上该弹。标签用中文「删除」，
    // 因为词表里 CJK 是前缀匹配、没有词边界，这一格顺带把那条也走了一遍。
    let del = NSView()
    del.wantsLayer = true
    del.layer?.backgroundColor = NSColor.systemRed.withAlphaComponent(0.25).cgColor
    del.heightAnchor.constraint(equalToConstant: 60).isActive = true
    del.widthAnchor.constraint(equalToConstant: 140).isActive = true
    del.setAccessibilityElement(true)
    del.setAccessibilityRole(.button)
    del.setAccessibilityLabel("删除")
    deleteZone = del
    src.onDrop = { [weak self] locInWindow in
      guard let self else { return }
      let inTarget = tgt.convert(locInWindow, from: nil)
      let inDelete = del.convert(locInWindow, from: nil)
      if del.bounds.contains(inDelete) { self.set("drop:deleted") }
      else { self.set(tgt.bounds.contains(inTarget) ? "drop:ok" : "drop:miss") }
    }
    content.addArrangedSubview(NSStackView(views: [src, tgt, del]))

    let pad = CtxPad()
    pad.owner = self
    pad.wantsLayer = true
    pad.layer?.backgroundColor = NSColor.systemGray.withAlphaComponent(0.3).cgColor
    pad.heightAnchor.constraint(equalToConstant: 70).isActive = true
    pad.widthAnchor.constraint(equalToConstant: 320).isActive = true
    pad.setAccessibilityElement(true)
    pad.setAccessibilityRole(.button)
    pad.setAccessibilityLabel("MX CtxPad")
    pad.onRight = { [weak self] p in self?.set("rightclick:\(Int(p.x)),\(Int(p.y))") }
    content.addArrangedSubview(pad)

    window.contentView = content
    // 标签页的 didSelect 在建树时就会打一次 status；把它抹回起点，
    // 这样测试看到的初值永远是 ready 而不是上一次布局的副作用。
    set("ready")
    window.orderFrontRegardless()  // 可见，但从不成为 key —— 不抢焦点
  }
}

ExitTrace.install()
exitIfAnotherInstanceIsRunning()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let d = AppDelegate()
app.delegate = d
app.run()
