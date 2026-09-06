// aom-mx-swiftui — SwiftUI 实现的矩阵 fixture。契约见 test/fixture/CONTRACT.md。
// 控件与标识和 AppKit 那份逐条对应，同一套测试脚本两边都能跑；差别只在这里的树是
// SwiftUI 生成的，正是要测的那个变量。
import AppKit
import Darwin
import SwiftUI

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

final class Model: ObservableObject {
  @Published var status = "ready"
  @Published var count = 0
  @Published var field = ""
  @Published var multi = ""
  @Published var check = false
  @Published var radio = "A"
  @Published var popup = "MX Opt One"
  @Published var slider = 20.0
  @Published var tab = "one"
  @Published var showModal = false
  @Published var showDelayed = false
  @Published var provoke = false
  var dropRect: CGRect = .zero
  private var provokeTimer: Timer?
  private var popupTimer: Timer?
  private var windows: [NSWindow] = []
  private var seq = 0

  func setProvoke(_ on: Bool) {
    if on {
      status = "provoke:on"
      provokeTimer = Timer.scheduledTimer(withTimeInterval: 0.3, repeats: true) { _ in
        NSApp.activate(ignoringOtherApps: true)
      }
      popupTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
        self?.popWindow()
      }
    } else {
      provokeTimer?.invalidate()
      provokeTimer = nil
      popupTimer?.invalidate()
      popupTimer = nil
      windows.forEach { $0.close() }
      windows.removeAll()
      status = "provoke:off"
    }
  }
  private func popWindow() {
    seq += 1
    let w = NSWindow(
      contentRect: NSRect(x: 520, y: 520, width: 240, height: 120),
      styleMask: [.titled, .closable], backing: .buffered, defer: false)
    w.title = "MX Popup Window \(seq)"
    // NSWindow 默认 isReleasedWhenClosed = true：close() 会 release 一次，而数组里
    // 还有一个 ARC 的强引用 —— 实测过一次 EXC_BAD_ACCESS/objc_release（崩在
    // autoreleasePoolPop 里，和挑衅弹窗时间对得上）。关掉它，生命周期只由 ARC 管。
    w.isReleasedWhenClosed = false
    w.makeKeyAndOrderFront(nil)
    windows.append(w)
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
      w.close()
      self.windows.removeAll { $0 === w }
    }
  }
}

struct RootView: View {
  @ObservedObject var m: Model

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      // 不加 accessibilityLabel：加了之后 AX 读到的是标签而不是内容，回读就没了内容。
      // 和 AppKit 那份一样，靠 "status: " / "count: " 前缀在 loose text 里认出来。
      Text("status: \(m.status)")
      Text("count: \(m.count)")

      HStack {
        Button("MX Button") {
          m.count += 1
          m.status = "clicked:button"
        }
        Button("MX Modal") { m.showModal = true }
        Button("MX Delay") {
          m.showDelayed = false
          m.status = "delayed:pending"
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            m.showDelayed = true
            m.status = "delayed:shown"
          }
        }
      }

      HStack {
        Toggle("MX Check", isOn: $m.check)
          .onChange(of: m.check) { v in m.status = "check:\(v ? "on" : "off")" }
        Picker("", selection: $m.radio) {
          Text("MX Radio A").tag("A")
          Text("MX Radio B").tag("B")
        }
        .pickerStyle(.radioGroup)
        .onChange(of: m.radio) { v in m.status = "radio:\(v)" }
        Toggle("MX Provoke", isOn: $m.provoke)
          .onChange(of: m.provoke) { v in m.setProvoke(v) }
      }

      HStack {
        Picker("", selection: $m.popup) {
          Text("MX Opt One").tag("MX Opt One")
          Text("MX Opt Two").tag("MX Opt Two")
          Text("MX Opt Three").tag("MX Opt Three")
        }
        .pickerStyle(.menu)
        .frame(width: 160)
        .accessibilityLabel("MX Popup")
        .onChange(of: m.popup) { v in m.status = "popup:\(v)" }

        Slider(value: $m.slider, in: 0...100)
          .frame(width: 200)
          .accessibilityLabel("MX Slider")
          .onChange(of: m.slider) { v in m.status = "slider:\(Int(v.rounded()))" }
      }

      TextField("MX Field", text: $m.field)
        .frame(width: 280)
        .accessibilityLabel("MX Field")
        .onSubmit { m.status = "field:\(m.field)" }
        .onChange(of: m.field) { v in m.status = "field:\(v)" }

      TextEditor(text: $m.multi)
        .frame(width: 320, height: 70)
        .border(Color.gray)
        .accessibilityLabel("MX Multi")
        .onChange(of: m.multi) { v in m.status = "multi:\(v.count)" }

      // 60 行、视口 90pt——第 49 行必须滚动才看得见
      List(0..<60, id: \.self) { i in
        Text("MX Row \(i)")
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
          .onTapGesture { m.status = "row:\(i)" }
          .accessibilityElement()
          .accessibilityLabel("MX Row \(i)")
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { m.status = "row:\(i)" }
      }
      .frame(width: 220, height: 90)
      .accessibilityLabel("MX List")

      Picker("", selection: $m.tab) {
        Text("MX Tab One").tag("one")
        Text("MX Tab Two").tag("two")
      }
      .pickerStyle(.segmented)
      .frame(width: 260)
      .onChange(of: m.tab) { v in m.status = "tab:\(v)" }
      Text(m.tab == "one" ? "tab one body" : "tab two body")

      HStack {
        Color.blue.opacity(0.25)
          .frame(width: 140, height: 60)
          .accessibilityElement()
          .accessibilityLabel("MX DragSrc")
          .accessibilityAddTraits(.isButton)
          // 光有 accessibilityElement + label，SwiftUI 不把这块颜色发布成节点（实测：
          // 树里根本没有它）。给它一个动作才发布——CtxPad 是因为 contextMenu 才在的。
          .accessibilityAction { m.status = "drop:axpress" }
          .gesture(
            DragGesture(minimumDistance: 0, coordinateSpace: .named("mxroot"))
              .onEnded { v in
                m.status = m.dropRect.contains(v.location) ? "drop:ok" : "drop:miss"
              })
        Color.green.opacity(0.25)
          .frame(width: 140, height: 60)
          .accessibilityElement()
          .accessibilityLabel("MX DropTarget")
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { m.status = "target:axpress" }
          .background(
            GeometryReader { g in
              Color.clear.onAppear { m.dropRect = g.frame(in: .named("mxroot")) }
            })
      }

      Color.gray.opacity(0.3)
        .frame(width: 320, height: 70)
        .accessibilityElement()
        .accessibilityLabel("MX CtxPad")
        .accessibilityAddTraits(.isButton)
        .contextMenu {
          Button("MX Context Action") { m.status = "context:action" }
        }

      if m.showDelayed {
        Text("MX Delayed").accessibilityLabel("MX Delayed")
      }
      Spacer()
    }
    .padding(10)
    .coordinateSpace(name: "mxroot")
    .sheet(isPresented: $m.showModal) {
      VStack(spacing: 12) {
        Text("MX Modal")
        HStack {
          Button("MX Confirm") {
            m.showModal = false
            m.status = "modal:confirmed"
          }
          Button("MX Cancel") {
            m.showModal = false
            m.status = "modal:cancelled"
          }
        }
      }
      .padding(24)
    }
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
  let model = Model()
  var window: NSWindow!
  var monitor: Any?

  @objc func menuDoThing(_ s: Any) { model.status = "menu:do-thing" }
  @objc func menuSave(_ s: Any) { model.status = "menu:save" }

  func applicationDidFinishLaunching(_ n: Notification) {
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
    let d = NSMenuItem(title: "MX Do Thing", action: #selector(menuDoThing(_:)), keyEquivalent: "d")
    d.target = self
    actions.addItem(d)
    let s = NSMenuItem(title: "MX Save", action: #selector(menuSave(_:)), keyEquivalent: "s")
    s.target = self
    actions.addItem(s)
    actionsItem.submenu = actions
    NSApp.mainMenu = bar

    window = NSWindow(
      contentRect: NSRect(x: 700, y: 80, width: 620, height: 900),
      styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
    window.title = "MX SwiftUI"
    window.contentView = NSHostingView(rootView: RootView(m: model))
    // 右键落点：SwiftUI 的 contextMenu 不交出坐标，而「点有没有打到该打的地方」正是
    // 要测的一半。用一个只读的本地事件监视器补上，它不参与交互路径。
    monitor = NSEvent.addLocalMonitorForEvents(matching: [.rightMouseDown]) { [weak self] e in
      let p = e.locationInWindow
      self?.model.status = "rightclick:\(Int(p.x)),\(Int(p.y))"
      return e
    }
    window.orderFrontRegardless()
  }
}

exitIfAnotherInstanceIsRunning()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
