// AOM Fixture — a tiny AppKit app carrying one of every control type, used by
// test/e2e-controls.mjs to prove the driver can operate ANY control ANY way.
// Every interaction writes to the status field, which tests read back via AX.
// Runs as an accessory app and never activates, so the user's focus is untouched.

import AppKit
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

    window = NSWindow(
      contentRect: originOverride ?? NSRect(x: 40, y: 60, width: destructiveMode ? 820 : 560, height: 640),
      styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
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
      window.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(
  ProcessInfo.processInfo.environment["AOM_FIXTURE_REGULAR"] == "1" ? .regular : .accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
