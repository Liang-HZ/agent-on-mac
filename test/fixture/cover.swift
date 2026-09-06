// 把一整块显示器盖住 —— 用来把别的窗口**真的**压进 occluded 状态。
//
// 为什么需要它（`docs/TODO.md` 第 3 条）：`captureScreenshot` 对被盖住的 Chromium 窗口
// 会挂住，而 `--disable-backgrounding-occluded-windows` 到底管不管用，一直没量成——
// 2026-09-05 那次用「另一个同尺寸同坐标的 fixture 窗口」去盖，两边的
// `document.visibilityState` 都还是 `"visible"`，**系统压根没把它判成被遮挡**。
// 盖不出那个状态，量什么都没意义。
//
// 这个 fixture 只做一件事：在指定显示器上开一扇**不透明、无边框、盖满整块显示器、
// 层级在普通窗口之上**的窗口。三个条件都是遮挡判定要看的：
//   · 不透明（`isOpaque` + 无 alpha 的背景色）——半透明窗口后面的东西仍然可见
//   · 完整覆盖——遮挡要求**全部**被盖住，差一个像素都不算
//   · 层级更高——同层时先后顺序由窗口服务器说了算，不是我们能保证的
//
// 用法：aom-cover <displayIndex>            按 NSScreen.screens 的下标盖住整块
//       aom-cover x,y,w,h                  按 CG（左上原点）矩形盖
//       aom-cover <目标> fullscreen        同上，但**进原生全屏**（自己占一个 Space）
//       aom-cover list                     只列出各块显示器，不开窗
//
// `fullscreen` 那一档是有原因的：实测（2026-09-05）在虚拟显示器上开一扇不透明、盖满
// 整块、层级更高的普通窗口，被盖住的 Chromium 窗口 `document.visibilityState` **仍然是
// visible**——同一个 Space 里的覆盖不足以让系统判定遮挡。而 docs/NO-FOREGROUND-ROUTES.md
// 实验二那次真的挂住了，遮挡物是**一扇全屏窗口**（全屏 = 自己一个 Space，下面那个 Space
// 整个不再合成）。所以要复现那个状态，遮挡物必须进全屏，不是"很大"。
// 附属应用（accessory）、`orderFrontRegardless`：不进 Cmd-Tab、不抢前台、不激活。
// 收工按 pid 收（起它的人负责），它自己不设超时——盖着的时间由调用方决定。
import AppKit

let arg = CommandLine.arguments.dropFirst().first ?? "0"
let primaryHeight = NSScreen.screens.first?.frame.height ?? 0

/// CG（左上原点）矩形 → Cocoa（主屏左下原点）矩形。
func cocoaRect(_ r: CGRect) -> NSRect {
  NSRect(x: r.minX, y: primaryHeight - r.maxY, width: r.width, height: r.height)
}

if arg == "list" {
  for (i, s) in NSScreen.screens.enumerated() {
    let f = s.frame
    let cg = CGRect(x: f.minX, y: primaryHeight - f.maxY, width: f.width, height: f.height)
    let num = (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.intValue
    print("\(i) displayID=\(num ?? -1) cg=\(Int(cg.minX)),\(Int(cg.minY)),\(Int(cg.width)),\(Int(cg.height))")
  }
  exit(0)
}

let wantFullscreen = CommandLine.arguments.contains("fullscreen")

var target: NSRect
if let idx = Int(arg), idx >= 0, idx < NSScreen.screens.count {
  target = NSScreen.screens[idx].frame
} else {
  let p = arg.split(separator: ",").compactMap { Double($0) }
  guard p.count == 4 else {
    FileHandle.standardError.write(Data("aom-cover: 用法 aom-cover <displayIndex|x,y,w,h|list>\n".utf8))
    exit(2)
  }
  target = cocoaRect(CGRect(x: p[0], y: p[1], width: p[2], height: p[3]))
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

// 全屏档需要一扇**能**进全屏的窗口：borderless 的窗口 AppKit 不让它全屏，
// 所以那一档用 titled + resizable，并且把 collectionBehavior 设成 primary。
let win = NSWindow(
  contentRect: target,
  styleMask: wantFullscreen ? [.titled, .closable, .resizable] : [.borderless],
  backing: .buffered, defer: false)
win.isOpaque = true
win.hasShadow = false
win.backgroundColor = .black
win.alphaValue = 1.0
// 普通窗口（level 0）之上，但在系统 UI 之下。菜单栏和 Dock 不必盖 —— 遮挡判定看的是
// 被测窗口有没有被盖满，不是这扇窗口在不在最顶上。
win.level = wantFullscreen ? .normal : .floating
win.collectionBehavior =
  wantFullscreen
  ? [.fullScreenPrimary]
  : [.canJoinAllSpaces, .stationary, .ignoresCycle]
win.ignoresMouseEvents = false
win.setFrame(target, display: true)
win.orderFrontRegardless()

if wantFullscreen {
  // 全屏是异步的，而且 accessory 应用要先能成为 key 才有得全屏。这里**不 activate 别人、
  // 也不抢用户的前台**：只把自己的窗口设成 key（用户此刻的前台应用会被换掉——这一档只
  // 该在舞台那块看不见的显示器上用，且由调用方决定什么时候用）。
  NSApp.setActivationPolicy(.regular)
  NSApp.activate(ignoringOtherApps: true)
  win.makeKeyAndOrderFront(nil)
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
    win.toggleFullScreen(nil)
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
      let f = win.frame
      print("fullscreen=\(win.styleMask.contains(.fullScreen)) frame=\(Int(f.minX)),\(Int(f.minY)),\(Int(f.width)),\(Int(f.height))")
      fflush(stdout)
    }
  }
}

let f = win.frame
print("covering cocoa=\(Int(f.minX)),\(Int(f.minY)),\(Int(f.width)),\(Int(f.height)) pid=\(ProcessInfo.processInfo.processIdentifier)")
fflush(stdout)
app.run()
