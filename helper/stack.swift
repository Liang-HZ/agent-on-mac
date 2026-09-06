// helper/stack.swift — 一个应用是什么技术栈、有哪些非界面通道
//
// 为什么要认栈：AX 树的覆盖度不是「应用」的属性，而是「UI 工具包」的属性——同一
// 台机器上 Electron 要先被 AXManualAccessibility 唤醒、Qt 只发布控件不发布内容、
// Flutter 把整棵语义树挂在一个 AXGroup 下、JetBrains 靠 a11y 桥翻译 Swing 组件——
// agent 拿到一个陌生窗口之前，先知道它是哪一类，才知道该先试哪条通道、
// 一次空树意味着「还没醒」还是「真没有」（各栈的实测数字见 docs/STACKS.md）。
//
// 只用运行时判据：bundle 结构、Info.plist、主二进制的链接表。这个项目分发给别人用，
// 别人机器上装了什么一概不知道，所以判据尽量结构化——任何写死的名字在别的机器上
// 都是错的。判定结果连同证据一起报出去，调用方能看到「凭什么这么说」。
//
// **一个例外，写在这里免得读者以为不存在**：`browser` 这一类用的是
// `main.swift` 的 `BROWSER_BUNDLES`（十二个 bundle id）。浏览器在结构上和一个普通
// 原生应用分不开——Chrome 的主二进制本机 `otool -L` 实测只链 libSystem，既不是
// Electron 也不是 CEF——于是没有名字表就只能把它判成 native，然后把 AppKit 的数字
// （47 节点 / 40 个带动作）报给一个实测 3/19 的应用。名字表在这里是**错得可见**
// （没在表里的浏览器降级成 native，和以前一样），而结构判据是**错得不可见**。
// 同一份表已经是 `read` 跳过 AXWebArea、以及移交 agent-in-chrome 的依据，两处共用
// 一份，不再抄第二遍。
//
// 这里只做静态判定，不读 AX、不弹授权面板：desktop_app {op:"list"} 会对每个应用
// 调一次，一次总览若走 AX 会连问二十几遍同意。唯一的网络动作是 JetBrains REST 的
// 只读探测，且只在 op:"stack" 里做，不在列表里做。

import AppKit
import Foundation

/// 技术栈判定结果。`stack` 是主 UI 工具包；`embeds` 是它另外带着的渲染层
/// （一个 Qt 应用里嵌一块 CEF、一个原生应用里嵌 WKWebView），两者分开报——
/// 前者决定 AX 树长什么样，后者决定树里会有几块「读不出来的区域」。
struct StackInfo {
  var stack: String = "native"  // electron | cef | qt | flutter | jvm | catalyst | tauri | native
  var embeds: [String] = []  // cef | webkit | qt …——嵌在主栈里的渲染层
  var evidence: [String] = []  // 每条判定的依据，原样报出
  var sdef: String? = nil  // 脚本字典的路径，或 "declared in Info.plist"
  var appIntents = false  // Contents/Resources/Metadata.appintents
  var urlSchemes: [String] = []  // CFBundleURLTypes 里的 scheme
  var jetbrains = false  // Contents/jbr 或 JetBrains 的 bundle 前缀——REST 只对它探测
  var bundlePath = ""
}

/// 按 bundle 路径缓存：栈是安装时就定下的，helper 一辈子里不会变，而 list 每次
/// 都要对所有应用算一遍——主二进制的头部要读进来搜字符串，不该每次都读。
enum StackCache {
  static var map: [String: StackInfo] = [:]
  static let lock = NSLock()
  static func get(_ key: String) -> StackInfo? {
    lock.lock()
    defer { lock.unlock() }
    return map[key]
  }
  static func put(_ key: String, _ v: StackInfo) {
    lock.lock()
    map[key] = v
    lock.unlock()
  }
}

/// Mach-O 的链接表：读主二进制头部，找 LC_LOAD_DYLIB 里的路径字符串。不调 otool
/// （每个应用起一个子进程，list 一次要起几十个）。fat 二进制第一个切片的加载命令
/// 也在前几 MB 里，且各切片链接的库相同，所以读前 4MB 够用。
private func binaryHead(_ url: URL, bytes: Int = 4 << 20) -> Data? {
  guard let fh = try? FileHandle(forReadingFrom: url) else { return nil }
  defer { try? fh.close() }
  return try? fh.read(upToCount: bytes)
}

private func contains(_ data: Data, _ needle: String) -> Bool {
  guard let n = needle.data(using: .utf8) else { return false }
  return data.range(of: n) != nil
}

/// 整个文件里搜一个标记。只用于链接表判不出来的那一种情况（Tauri：主二进制链接
/// WebKit，和一个普通原生应用没有区别，能区分它的是 Rust 编进去的 crate 路径）。
/// 内存映射、有上限，且结果会被缓存。
private func binaryContains(_ url: URL, _ needles: [String], limit: Int = 256 << 20) -> String? {
  guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
    let size = attrs[.size] as? Int, size <= limit,
    let data = try? Data(contentsOf: url, options: .alwaysMapped)
  else { return nil }
  for n in needles where contains(data, n) { return n }
  return nil
}

func detectStack(bundleURL url: URL) -> StackInfo {
  if let hit = StackCache.get(url.path) { return hit }

  var info = StackInfo()
  info.bundlePath = url.path
  let fm = FileManager.default
  let contents = url.appendingPathComponent("Contents")
  let plist = NSDictionary(contentsOf: contents.appendingPathComponent("Info.plist")) as? [String: Any]
    ?? [:]
  let frameworks =
    (try? fm.contentsOfDirectory(atPath: contents.appendingPathComponent("Frameworks").path)) ?? []
  let exeName = (plist["CFBundleExecutable"] as? String) ?? url.deletingPathExtension().lastPathComponent
  let exeURL = contents.appendingPathComponent("MacOS").appendingPathComponent(exeName)
  let head = binaryHead(exeURL) ?? Data()
  let links = { (s: String) in contains(head, s) }

  // ---- 主栈：主二进制直接链接什么，就是什么在画界面 ----
  // Frameworks 目录只说明「带着」，链接表才说明「用着」：企业微信的 Frameworks 里
  // 同时有 Qt、CEF、Flutter，主二进制链接的是 Qt 和 Flutter，CEF 是子进程用的。
  let hasElectronFw = frameworks.contains("Electron Framework.framework")
  let hasCEFFw = frameworks.contains("Chromium Embedded Framework.framework")
  let hasFlutterFw = frameworks.contains("FlutterMacOS.framework")
  let qtFws = frameworks.filter { $0.hasPrefix("Qt") && $0.hasSuffix(".framework") }
  let linksFlutter = links("FlutterMacOS.framework/")
  let linksQt = links("QtCore.framework/") || links("QtGui.framework/") || links("QtWidgets.framework/")
    || links("QtCoreKso.framework/")  // 改过名的 Qt（WPS 那种 Qt*Kso）也算
  let linksCEF = links("Chromium Embedded Framework.framework/")
  let linksWebKit = links("WebKit.framework/")
  let linksUIKit = links("/System/iOSSupport/") || links("UIKit.framework/")
  let hasJBR = fm.fileExists(atPath: contents.appendingPathComponent("jbr").path)
  let hasEclipse = fm.fileExists(atPath: contents.appendingPathComponent("Eclipse").path)
  let jvmPlistKeys = plist.keys.filter { $0.hasPrefix("JVM") || $0.hasPrefix("Java") }
  let deviceFamily = (plist["UIDeviceFamily"] as? [Int]) ?? []
  let requiresIPhoneOS = (plist["LSRequiresIPhoneOS"] as? Bool) ?? false
  let bundleId = ((plist["CFBundleIdentifier"] as? String) ?? "").lowercased()
  let rawBundleId = (plist["CFBundleIdentifier"] as? String) ?? ""

  if BROWSER_BUNDLES.contains(rawBundleId) {
    // 排在 Electron 前面：Chromium 系的浏览器带着 Framework 目录，按链接表会被判成
    // 别的东西，而它们该走的路和别的栈都不一样（交给 agent-in-chrome）。
    info.stack = "browser"
    info.evidence.append("bundle id \(rawBundleId) 在浏览器名单里（见文件头：这是唯一一处名字表）")
  } else if hasElectronFw || links("Electron Framework.framework/") {
    info.stack = "electron"
    info.evidence.append("Contents/Frameworks/Electron Framework.framework")
  } else if linksFlutter || hasFlutterFw {
    // Flutter 优先于 Qt：企业微信这类「Qt 壳 + Flutter 画内容」的应用，界面元素在
    // Flutter 的语义树里，Qt 只剩窗口框；把它报成 Qt 会让 agent 按 Qt 的预期去读。
    info.stack = "flutter"
    info.evidence.append(linksFlutter ? "主二进制链接 FlutterMacOS.framework" : "Contents/Frameworks/FlutterMacOS.framework")
    if linksQt || !qtFws.isEmpty { info.embeds.append("qt") }
  } else if hasJBR || !jvmPlistKeys.isEmpty || hasEclipse {
    info.stack = "jvm"
    if hasJBR { info.evidence.append("Contents/jbr（JetBrains Runtime）") }
    if !jvmPlistKeys.isEmpty { info.evidence.append("Info.plist 有 \(jvmPlistKeys.sorted().joined(separator: ", "))") }
    if hasEclipse { info.evidence.append("Contents/Eclipse（SWT / Eclipse RCP）") }
  } else if linksCEF {
    info.stack = "cef"
    info.evidence.append("主二进制链接 Chromium Embedded Framework.framework")
  } else if linksQt || !qtFws.isEmpty {
    info.stack = "qt"
    info.evidence.append(linksQt ? "主二进制链接 QtCore/QtGui/QtWidgets" : "Contents/Frameworks/\(qtFws.first ?? "Qt*")")
  } else if linksUIKit || deviceFamily.contains(6) || requiresIPhoneOS {
    // Catalyst：UIKit 从 /System/iOSSupport 链接进来；Info.plist 的 UIDeviceFamily
    // 含 6 是 Catalyst 的专用值。LSRequiresIPhoneOS 是「iPad 应用直接跑在 Mac 上」
    // 那种包装（Wrapper/ 目录），AX 上和 Catalyst 是同一套 UIKit 桥。
    info.stack = "catalyst"
    if linksUIKit { info.evidence.append("主二进制链接 /System/iOSSupport 下的 UIKit") }
    if deviceFamily.contains(6) { info.evidence.append("Info.plist UIDeviceFamily 含 6") }
    if requiresIPhoneOS { info.evidence.append("Info.plist LSRequiresIPhoneOS") }
  } else if linksWebKit,
    let marker = binaryContains(exeURL, ["tauri-runtime-wry", "tauri-runtime", "/wry-", "tauri://"])
  {
    // 链接 WebKit 的应用绝大多数是「原生应用里有一块网页视图」（Git 客户端的 diff、
    // 邮件正文），不是壳；Tauri 是唯一能从二进制里认出来的整壳，靠的是 Rust 把
    // crate 源路径编进了二进制。
    info.stack = "tauri"
    info.evidence.append("主二进制链接 WebKit，且含 Rust crate 标记 \(marker)")
  } else {
    info.stack = "native"
    if links("SwiftUI.framework/") { info.evidence.append("链接 SwiftUI") }
    if links("AppKit.framework/") { info.evidence.append("链接 AppKit") }
    if info.evidence.isEmpty { info.evidence.append("没有任何跨平台工具包的标记") }
  }
  if info.stack != "cef" && (linksCEF || hasCEFFw) { info.embeds.append("cef") }
  if info.stack != "tauri" && linksWebKit && info.stack != "electron" && info.stack != "cef" {
    info.embeds.append("webkit")
  }
  if info.stack == "electron" && !fm.fileExists(atPath: exeURL.path) {
    info.evidence.append("主二进制 \(exeName) 不在 Contents/MacOS")
  }

  // ---- 对象通道 ----
  let res = contents.appendingPathComponent("Resources")
  let sdefs = ((try? fm.contentsOfDirectory(atPath: res.path)) ?? []).filter { $0.hasSuffix(".sdef") }
  if let first = sdefs.first {
    info.sdef = res.appendingPathComponent(first).path
  } else if (plist["NSAppleScriptEnabled"] as? Bool) == true || plist["OSAScriptingDefinition"] != nil {
    info.sdef = "declared in Info.plist (no .sdef file in the bundle)"
  }
  info.appIntents = fm.fileExists(atPath: res.appendingPathComponent("Metadata.appintents").path)
  if let types = plist["CFBundleURLTypes"] as? [[String: Any]] {
    for t in types {
      for s in (t["CFBundleURLSchemes"] as? [String]) ?? [] where !s.isEmpty {
        if !info.urlSchemes.contains(s) { info.urlSchemes.append(s) }
      }
    }
  }
  info.jetbrains = hasJBR || bundleId.hasPrefix(JETBRAINS_BUNDLE_PREFIX)

  StackCache.put(url.path, info)
  return info
}

/// 挂在 list / overview 每条应用记录上的两个字段。短：列表里几十条，每条只回答
/// 「哪一类、有几条门」，细节留给 op:"stack"。
func stackSummary(_ app: NSRunningApplication) -> (stack: String, channels: [String])? {
  guard let url = app.bundleURL else { return nil }
  let info = detectStack(bundleURL: url)
  var ch: [String] = []
  if info.stack == "browser" { ch.append("handoff:agent-in-chrome") }
  if info.stack == "electron" || info.stack == "cef" { ch.append("cdp") }
  if info.sdef != nil { ch.append("sdef") }
  if info.appIntents { ch.append("app_intents") }
  if !info.urlSchemes.isEmpty { ch.append("url_scheme") }
  if info.jetbrains { ch.append("jetbrains_rest") }
  ch.append("ax")
  return (info.stack, ch)
}

/// 是否装了 `shortcuts` 命令行。App Intents 从外部只能经它调用；系统自带
/// （macOS 12+），但发行的机器可能是更老的系统或被管理策略删掉了。
func shortcutsCLIAvailable() -> Bool {
  FileManager.default.isExecutableFile(atPath: "/usr/bin/shortcuts")
}

/// JetBrains 内置 REST 的只读探测：`GET /api/about`。IDE 从 63342 起占端口，
/// 多开时递增，所以扫一小段。每个端口 300ms 超时；不带 token 的 about 是
/// 公开的（IDE 自己的浏览器插件就靠它认 IDE），不会触发任何写。
/// 返回命中的端口和 about 正文；一个都没答就是 nil——REST 关了或不是它。
func probeJetBrainsREST(range: ClosedRange<Int> = 63342...63352) -> (port: Int, about: [String: Any])? {
  let session = URLSession(configuration: .ephemeral)
  for port in range {
    guard let url = URL(string: "http://127.0.0.1:\(port)/api/about") else { continue }
    var req = URLRequest(url: url, timeoutInterval: 0.3)
    req.httpMethod = "GET"
    let sem = DispatchSemaphore(value: 0)
    var hit: [String: Any]? = nil
    session.dataTask(with: req) { data, resp, _ in
      if let d = data, (resp as? HTTPURLResponse)?.statusCode == 200,
        let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
      {
        hit = j
      }
      sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + 0.6)
    if let h = hit { return (port, h) }
  }
  return nil
}

/// op:"stack" 的完整回答：判定、证据、每条通道的状态，以及按代价排好序的推荐路线。
/// 每条路线都把「要什么授权、抢不抢前台、只对谁有效」写在旁边——别人机器上的授权
/// 状态和已在跑的进程都是未知的，一句「推荐 CDP」在一台 Notion 已经开着的机器上
/// 就是空话。
func stackDetail(_ app: NSRunningApplication) -> [String: Any] {
  var out: [String: Any] = ["app": appInfo(app)]
  guard let url = app.bundleURL else {
    out["stack"] = "unknown"
    out["note"] = "this process has no bundle URL (a bare executable, not an .app) — nothing to inspect"
    return out
  }
  let info = detectStack(bundleURL: url)
  out["stack"] = info.stack
  if !info.embeds.isEmpty { out["embeds"] = info.embeds }
  out["evidence"] = info.evidence
  out["bundle"] = info.bundlePath

  var channels: [[String: Any]] = []
  var routes: [[String: Any]] = []

  // 0 档：对象通道。有就排在最前面——不经过窗口、不抢前台。
  if info.stack == "electron" || info.stack == "cef" {
    // 只对本会话拉起的进程有效：调试端口是启动参数，已经在跑的进程接不上（实验二）。
    let launchedByAgent = agentOpenedPids.contains(app.processIdentifier)
    channels.append([
      "channel": "cdp", "status": "supported",
      "scope": "only a process THIS agent launched with a debugging port (desktop_app open); "
        + "an already-running instance cannot be attached to",
      "usableNow": launchedByAgent,
      "foreground": "none (measured: all 19 main matrix rows of electron-cdp ran with zero "
        + "foreground flips and zero cursor moves)",
      "permission": "none beyond launching the app",
      "limits": [
        "the app opening a window of its own STEALS the target, and the failure does not say so: "
          + "after the fixture popped a second window, click/read answered no_match and \"0 "
          + "elements\" as if the page had changed. op:\"targets\" is the only thing that shows it "
          + "— check it before believing a no_match",
        "a Cmd/Ctrl chord reaches the renderer, but whether it also reaches the app's native "
          + "menu is up to the app; if the item it hits opens a modal panel, the DevTools "
          + "endpoint (same main thread) stops answering until the panel goes away. desktop_web "
          + "answers modal_opened with the panel's text and buttons, read over AX, and "
          + "dismiss:true clears it with one per-pid Escape",
      ],
    ])
    if launchedByAgent {
      routes.append([
        "tier": 0, "channel": "cdp",
        "when": "this process was launched by this agent",
        "foreground": "none", "permission": "none",
      ])
    } else {
      // 已经在跑的实例接不上 CDP，而 AX 那条路**读得到、动不了**（矩阵 electron-ax
      // 主行 7/19；失败的十二条里九条是「动作发出去了、应用的 status 一动不动」：
      // 点、打字×2、复选、单选、切页、拖拽、右键、模态）。所以「重新拉起来拿 CDP」
      // 是一条真正的路线，不该只在 cdp 通道的 when 里带一句。
      routes.append([
        "tier": 0, "channel": "cdp", "tool": "desktop_app {op:\"open\"} then desktop_web",
        "when": "you can afford a SECOND instance: this running one has no debugging port and "
          + "cannot be given one. Launching it through the agent is what turns 7/19 into 19/19",
        "cost": "a second process and whatever the app does about a second instance (some refuse, "
          + "some open a window in the existing one and you get nothing)",
        "foreground": "none", "permission": "none",
      ])
    }
  }
  if let sdef = info.sdef {
    channels.append([
      "channel": "sdef", "status": "available", "dictionary": sdef,
      "foreground": "none for the call itself; the FIRST Apple Event to each app raises the system's "
        + "Automation consent panel, which takes the foreground until answered (measured: 8.9s in, "
        + "stays until the requester exits)",
      "permission": "Automation (Apple Events) consent, per (host app → target app) pair; "
        + "unknown on this machine until the first call",
    ])
    routes.append([
      "tier": 0, "channel": "sdef", "tool": "desktop_script",
      "when": "the thing you want is an OBJECT the dictionary names (a message, a cell, a document)",
      "foreground": "consent panel on first use per app", "permission": "Automation consent",
    ])
  }
  if info.appIntents {
    let cli = shortcutsCLIAvailable()
    channels.append([
      "channel": "app_intents", "status": cli ? "available" : "unavailable",
      "metadata": "Contents/Resources/Metadata.appintents",
      "via": cli ? "/usr/bin/shortcuts (desktop_script {op:\"shortcuts\"} lists; op:\"shortcut_run\" runs one, behind the confirmation gate)" : "/usr/bin/shortcuts is missing on this machine",
      "foreground": "not measured — a shortcut may open the app's UI",
      "permission": "running a shortcut is put to the user like any destructive action; the shortcut's own actions may ask for more",
    ])
    if cli {
      routes.append([
        "tier": 0, "channel": "app_intents", "tool": "desktop_script {op:\"shortcuts\"}",
        "when": "a Shortcut already exists for the effect you need (only user-made shortcuts are runnable; intents are not callable one by one from outside)",
        "foreground": "not measured", "permission": "confirmation per run",
      ])
    }
  }
  if !info.urlSchemes.isEmpty {
    channels.append([
      "channel": "url_scheme", "status": "available", "schemes": info.urlSchemes,
      "foreground": "not measured here; opening a URL is a launch/activate request to LaunchServices, "
        + "so assume it brings the app forward unless the app documents otherwise",
      "permission": "none",
      "note": "what the scheme accepts is the app's own contract; the scheme name alone says nothing about it",
    ])
  }
  if info.jetbrains {
    if let hit = probeJetBrainsREST() {
      channels.append([
        "channel": "jetbrains_rest", "status": "online", "port": hit.port,
        "about": hit.about,
        "foreground": "none (HTTP on 127.0.0.1)",
        "permission": "read endpoints are open; write endpoints require the IDE's own token — this helper only ever reads /api/about",
      ])
      routes.append([
        "tier": 0, "channel": "jetbrains_rest", "port": hit.port,
        "when": "opening files / the IDE's REST endpoints; the helper does not proxy them",
        "foreground": "none", "permission": "IDE token for anything but reads",
      ])
    } else {
      channels.append([
        "channel": "jetbrains_rest", "status": "not answering",
        "probed": "127.0.0.1:63342-63352 /api/about, 300ms each",
        "note": "the built-in server is on by default in JetBrains IDEs; nothing answered, so it is off, on another port, or this is not a JetBrains process",
      ])
    }
  }

  // 1 档起：界面通道，每个栈的实测数字见 docs/STACKS.md。
  // 每条都是本机实测（docs/STACKS.md），不是对工具包的推断；没测到的栈只说没测。
  let axNote: String
  switch info.stack {
  case "electron":
    axNote = "measured: a shell only — 8-9 AXGroup nodes and 1-2 opaque web regions, on three running apps and one launched by the agent and given 15s; one running instance exposed no window at all. AXManualAccessibility is accepted and changes nothing. Content is reachable over CDP only"
  case "cef":
    axNote = "measured on an EMBEDDED sample only — no app on the test machine has CEF as its main toolkit (178 bundles checked; CEF was only ever embedded in a Qt or Flutter app). The embedded panel that was measured (960x640, rendered by a CEF helper process) gives 6 AX nodes: the window, two groups and the three traffic lights, and no page content at all. Typing and clicking over the per-pid event record DO reach the page (proved by the panel screenshot changing, and by one click opening a new window in the app) - so: screenshots for content, event-record coordinates for action"
  case "qt":
    axNote = "measured: controls only — a 950x610 main window gave 24 nodes (12 static texts, 6 buttons); a 104x104 panel gave the window and no children. Content areas need desktop_pointer coordinates"
  case "flutter":
    axNote = "measured: complete but slow — 787 nodes, 132 with actions, in 8-14s per read_window; query with a role filter took 2.4-3.6s. Filter by role or scope with path"
  case "jvm":
    axNote = "measured, and it DEPENDS ON THE WINDOW: one read_window of WebStorm came back in 480ms with 285 nodes and complete=true; another window of the same IDE hit the 30s timeout at 1437 nodes and the 2000-node cap at 24s (query visited 5021). So: READ ONCE FIRST, and only scope with path if that read truncates or times out — paying for segmentation up front costs you a 480ms answer. The JetBrains REST server is a cheaper door for files"
  case "catalyst":
    axNote = "measured: read_window 89 nodes in 437ms, query 31 buttons in 130ms, screenshot 181ms. The SIGTRAP that used to kill this helper on every read is FIXED (2026-09-03): AXPosition answered (+inf,-inf) and the Int() conversion trapped; geometry now goes through axCoordUsable and such elements simply have no frame"
  case "browser":
    axNote = "measured: 3 of 19 matrix operations — a 17-node shell of AXGroups, no page content, selector never matches, click / type / checkbox all report the element is not in the tree. And it is not for want of trying: writing AXManualAccessibility returns -25205 and AXEnhancedUserInterface returns -25208, and a re-read after either still shows the same AXGroups. Page content is NOT in the macOS AX tree — hand it to agent-in-chrome"
  case "tauri":
    axNote = "measured, and it depends on WHETHER THE WINDOW HAS EVER BEEN ACTIVATED. An accessory window that has never been to the front answers no_windows (3 nodes: window, one AXGroup, the title). After one activation the same app reads 164 nodes in 66ms, and selector (25ms), click_button (166ms), type_single (282ms), tabs (104ms), context_menu (238ms), modal (160ms) and shortcut (126ms) all work over AX. What does NOT work over AX even then: checkbox, radio, popup, slider, drag, menubar — those drop to tier 2 coordinates"
  default:
    axNote = info.embeds.contains("webkit")
      ? "measured on one sample: AppKit chrome plus one AXWebArea for the web content (14 nodes, 10 with actions)"
      : "measured: 47 nodes / 40 with actions on a document window, 301 / 128 on a Finder window; reads in 76ms-1.1s"
  }
  channels.append([
    "channel": "ax", "status": AXIsProcessTrusted() ? "available" : "accessibility not granted",
    "foreground": "reads: none. Actions: none from this helper; the APP may raise itself when an "
      + "action creates a window — the front guard gives it back in 3-7ms",
    "permission": "Accessibility for the host app, plus this helper's per-app consent",
    "note": axNote,
  ])
  var axRoute: [String: Any] = [
    "tier": 1, "channel": "ax", "tool": "desktop_query / desktop_read_window / desktop_do",
    "foreground": "none for reads; app-initiated flips are reverted by the front guard",
    "permission": "Accessibility + per-app consent",
  ]
  if info.stack == "electron", !agentOpenedPids.contains(app.processIdentifier) {
    // 「走 AX 那几档」读起来像还能用。实测不是：读得到壳，动作无效。
    axRoute["when"] =
      "READS ONLY on an already-running Electron app. Measured: 12 nodes of shell, query answers "
      + "10 AXButtons, one selector hit — and 12 of 19 matrix operations FAIL, every one of them "
      + "an action (click, type, checkbox, radio, tabs, drag, right-click, modal) that returns "
      + "success while the app's own state does not move. What is actually left is screenshot "
      + "plus tier-2 coordinates"
  }
  if info.stack == "browser" {
    axRoute["when"] =
      "the NATIVE chrome only — file pickers, print sheets, permission dialogs, the tab bar. "
      + "Page content is not in this tree at all (3/19 measured); hand that to agent-in-chrome"
  }
  routes.append(axRoute)
  if info.stack == "browser" {
    routes.insert([
      "tier": 0, "channel": "handoff", "tool": "agent-in-chrome's browser_* tools",
      "when": "anything INSIDE the page — this is not a fallback, it is the primary route for a "
        + "browser window. The macOS AX tree does not carry web content and cannot be made to: "
        + "AXManualAccessibility writes return -25205, AXEnhancedUserInterface -25208",
      "foreground": "none", "permission": "whatever that tool needs",
    ], at: 0)
  }
  routes.append([
    "tier": 2, "channel": "event_record", "tool": "desktop_pointer / desktop_input",
    "when": "the element has a frame but no usable AX action (opaque regions, canvases, Qt lists)",
    "foreground": "none; the window need not be visible (desktop_app status .backgroundPointer says whether this machine supports it)",
    "permission": "Accessibility",
  ])
  routes.append([
    "tier": 3, "channel": "hid", "tool": "desktop_pointer (fallback)",
    "when": "event-record delivery is unavailable or the drag crosses windows",
    "foreground": "TAKES it: the app is activated for the click and the window must be visible",
    "permission": "Accessibility",
  ])
  // 上面三档只覆盖了「怎么动它」。还有两样在 routes 里一直没有名字，而它们各有一条
  // 别处没有的前提条件，agent 撞上去才知道：
  routes.append([
    "tier": "cross-cutting", "channel": "screenshot", "tool": "desktop_screenshot",
    "when": "the tree cannot describe what you need to see (canvases, custom-drawn views, "
      + "anything an opaque region hides). Cuts across every tier — it is not a fallback FROM "
      + "one of them",
    "requires": "THE WINDOW MUST BE ON SCREEN. Minimised, on another Space, or menu-bar-only "
      + "and this returns an error, not a picture (jvm/screenshot is the measured sample)",
    "foreground": "none", "permission": "Screen Recording, on top of Accessibility",
  ])
  routes.append([
    "tier": 4, "channel": "foreground", "tool": "desktop_app {op:\"activate\"} / desktop_input {activate:true}",
    "when": "LAST. Only when a measured tier-1/2/3 route is known not to work — an AppKit table "
      + "row will not take a coordinate click while its window is not key, for instance, though "
      + "desktop_pointer now answers that one by selecting through AX instead",
    "foreground": "TAKES it, and this is the ONLY step that will pull the user out of a full-screen "
      + "Space. Everything above is free of that",
    "permission": "Accessibility",
    "note": "session-level machinery sits underneath this: the front guard hands the foreground "
      + "back in 3-7ms when an APP grabs it, and the stage (a virtual display) can hold a window "
      + "off-screen instead. Neither is something a route chooses — see desktop_session",
  ])
  out["channels"] = channels
  out["routes"] = routes
  out["note"] =
    "HOW TO USE THIS: (1) read `stack` and `routes` — routes are ordered by cost, take the first "
    + "one whose `when` is true for you; (2) if a tier-0 object channel is listed as usableNow, "
    + "use it and stop; (3) otherwise read the AX tree once and look at the SIZE of what came "
    + "back — a window that answers only AXGroups and 12 or fewer nodes means the interface lives "
    + "in a web view, so go back to step 2 for an object channel or hand it to agent-in-chrome; "
    + "(4) a tree with real nodes but no usable action on the thing you want drops to tier 2 "
    + "coordinates, and only then to tier 3/4. Stack is decided from the bundle and the main "
    + "binary's link table, plus one bundle-id list for browsers (see the top of stack.swift for "
    + "why), so the answer is the same on any Mac. Coverage numbers per stack were measured on "
    + "one machine (docs/STACKS.md, docs/MATRIX.md); treat them as what to expect, not a promise."
  return out
}
