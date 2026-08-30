// agent-on-mac helper (axd) — AX tree reading + targeted event injection for macOS.
//
// Protocol: JSON lines over stdio. Request {id, cmd, params}, response {id, ok, data|error}.
// The MCP server (mcp/server.mjs) keeps one long-lived instance of this process.
//
// Design constraints (from the cua-driver field test, docs/DESIGN.md):
//   - reads default to the frontmost app's focused window; the menu bar is opt-in
//   - AXWebArea subtrees are skipped with a handoff note pointing at agent-in-chrome
//   - input goes to a specific pid (AXPress / CGEventPostToPid), never the global queue
//   - Accessibility is the only required permission; screenshots degrade cleanly

import AppKit
import ApplicationServices
import Foundation

let VERSION = "0.1.0"

let BROWSER_BUNDLES: Set<String> = [
  "com.google.Chrome", "com.google.Chrome.canary", "com.google.Chrome.beta",
  "org.chromium.Chromium", "com.apple.Safari", "org.mozilla.firefox",
  "com.microsoft.edgemac", "com.brave.Browser", "company.thebrowser.Browser",
  "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "com.duckduckgo.macos.browser",
]

let INTERACTIVE_ROLES: Set<String> = [
  "AXButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXTextField",
  "AXTextArea", "AXComboBox", "AXSlider", "AXLink", "AXMenuItem", "AXMenuBarItem",
  "AXMenuButton", "AXIncrementor", "AXDisclosureTriangle", "AXSegmentedControl",
  "AXColorWell", "AXDateField", "AXTimeField", "AXStepper", "AXSwitch",
]

let CONTAINER_SKIP_ROLES: Set<String> = ["AXMenuBar"]  // skipped unless include_menubar

// MARK: - AX helpers

func axAttr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, name as CFString, &value)
  return err == .success ? value : nil
}

func axString(_ el: AXUIElement, _ name: String) -> String? {
  guard let v = axAttr(el, name) else { return nil }
  if let s = v as? String { return s }
  if let a = v as? NSAttributedString { return a.string }  // SwiftUI apps use these
  if let n = v as? NSNumber { return n.stringValue }
  return nil
}

func axBool(_ el: AXUIElement, _ name: String) -> Bool? {
  guard let v = axAttr(el, name) else { return nil }
  return (v as? NSNumber)?.boolValue
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
  guard let v = axAttr(el, kAXChildrenAttribute as String) else { return [] }
  return (v as? [AXUIElement]) ?? []
}

func axPoint(_ el: AXUIElement, _ name: String) -> CGPoint? {
  guard let v = axAttr(el, name) else { return nil }
  var pt = CGPoint.zero
  guard CFGetTypeID(v) == AXValueGetTypeID(),
    AXValueGetValue((v as! AXValue), .cgPoint, &pt)
  else { return nil }
  return pt
}

func axSize(_ el: AXUIElement, _ name: String) -> CGSize? {
  guard let v = axAttr(el, name) else { return nil }
  var sz = CGSize.zero
  guard CFGetTypeID(v) == AXValueGetTypeID(),
    AXValueGetValue((v as! AXValue), .cgSize, &sz)
  else { return nil }
  return sz
}

func axActions(_ el: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(el, &names) == .success else { return [] }
  return (names as? [String]) ?? []
}

// MARK: - ref registry (invalidated on every read)

final class RefRegistry {
  private var map: [String: AXUIElement] = [:]
  private var pidOf: [String: pid_t] = [:]
  private var counter = 0
  private var generation = 0

  func reset() {
    map.removeAll()
    pidOf.removeAll()
    counter = 0
    generation += 1
  }

  func register(_ el: AXUIElement, pid: pid_t) -> String {
    counter += 1
    let ref = "ref_\(counter)"
    map[ref] = el
    pidOf[ref] = pid
    return ref
  }

  func lookup(_ ref: String) -> (AXUIElement, pid_t)? {
    guard let el = map[ref], let pid = pidOf[ref] else { return nil }
    return (el, pid)
  }
}

let refs = RefRegistry()

// MARK: - tree reading

struct ReadStats {
  var visited = 0
  var emitted = 0
  var webAreasSkipped = 0
  var textsDropped = 0
  var truncated = false
}

// Last successful read per pid, for `diff:true` and for wait_stable.
var lastReadSignatures: [pid_t: (elements: Set<String>, texts: Set<String>)] = [:]
// Apps whose AX tree we have successfully read at least once in this process —
// they don't need the slow Electron cold-start retry any more.
var warmApps: Set<pid_t> = []

// Actions every ordinary control advertises — listing them per element is pure
// noise (they were 20% of a real ZCode read). Only unusual ones are worth naming.
let BORING_ACTIONS: Set<String> = ["AXPress", "AXShowMenu", "AXScrollToVisible", "AXShowDefaultUI"]

func describeElement(_ el: AXUIElement, pid: pid_t, role: String, verbose: Bool = false)
  -> [String: Any]
{
  var d: [String: Any] = ["ref": refs.register(el, pid: pid), "role": role]
  if let sub = axString(el, kAXSubroleAttribute as String) { d["subrole"] = sub }
  if let t = axString(el, kAXTitleAttribute as String), !t.isEmpty { d["title"] = t }
  if let v = axString(el, kAXValueAttribute as String), !v.isEmpty {
    d["value"] = String(v.prefix(verbose ? 400 : 120))
  }
  if let desc = axString(el, kAXDescriptionAttribute as String), !desc.isEmpty {
    d["desc"] = desc
  }
  if let ph = axString(el, "AXPlaceholderValue"), !ph.isEmpty { d["placeholder"] = ph }
  if axBool(el, kAXEnabledAttribute as String) == false { d["disabled"] = true }
  if axBool(el, kAXFocusedAttribute as String) == true { d["focused"] = true }
  // frames only matter for coordinate ops (click_at/drag/scroll) — opt in
  if verbose, let p = axPoint(el, kAXPositionAttribute as String),
    let s = axSize(el, kAXSizeAttribute as String)
  {
    d["frame"] = [Int(p.x), Int(p.y), Int(s.width), Int(s.height)]
  }
  let actions = axActions(el)
  let notable = verbose ? actions : actions.filter { !BORING_ACTIONS.contains($0) }
  if !notable.isEmpty {
    d["actions"] = notable.map { $0.replacingOccurrences(of: "AX", with: "") }
  }
  return d
}

// A stable identity for an element across reads, used for diffing.
func signature(_ d: [String: Any]) -> String {
  let parts = ["role", "subrole", "title", "desc", "placeholder", "value"].map {
    (d[$0] as? String) ?? ""
  }
  return parts.joined(separator: "\u{1}")
    + ((d["disabled"] as? Bool) == true ? "\u{1}d" : "")
}

func walk(
  _ el: AXUIElement, pid: pid_t, depth: Int, maxDepth: Int, maxElements: Int,
  includeMenubar: Bool, allRoles: Bool = false, skipWebAreas: Bool = false,
  verbose: Bool = false, roleFilter: Set<String>? = nil, maxTexts: Int = 40,
  elements: inout [[String: Any]], texts: inout [String], stats: inout ReadStats
) {
  if stats.truncated { return }
  stats.visited += 1
  if elements.count >= maxElements || texts.count >= maxElements * 2
    || stats.visited > maxElements * 20 || depth > maxDepth
  {
    stats.truncated = true
    return
  }
  guard let role = axString(el, kAXRoleAttribute as String) else { return }

  if allRoles {
    elements.append(describeElement(el, pid: pid, role: role, verbose: verbose))
    stats.emitted += 1
    for child in axChildren(el) {
      walk(
        child, pid: pid, depth: depth + 1, maxDepth: maxDepth, maxElements: maxElements,
        includeMenubar: includeMenubar, allRoles: allRoles, skipWebAreas: skipWebAreas,
        verbose: verbose, roleFilter: roleFilter, maxTexts: maxTexts,
        elements: &elements, texts: &texts, stats: &stats)
    }
    return
  }

  if role == "AXWebArea" && skipWebAreas {
    // browsers only: page content belongs to agent-in-chrome (see handoff note).
    // Electron/WebView apps are NOT skipped — their whole UI is a web area and
    // there is no browser extension to hand off to.
    stats.webAreasSkipped += 1
    return
  }
  if CONTAINER_SKIP_ROLES.contains(role) && !includeMenubar { return }

  let wanted = roleFilter.map { $0.contains(role) } ?? true

  if INTERACTIVE_ROLES.contains(role) {
    if wanted {
      elements.append(describeElement(el, pid: pid, role: role, verbose: verbose))
      stats.emitted += 1
    }
    // menu items and popup buttons can nest further interactive children
  } else if role == "AXStaticText" {
    // texts are capped: a sidebar's full history list is not what the caller asked for
    if roleFilter == nil, texts.count < maxTexts,
      let v = axString(el, kAXValueAttribute as String), !v.isEmpty
    {
      texts.append(String(v.prefix(verbose ? 400 : 120)))
    } else if texts.count >= maxTexts {
      stats.textsDropped += 1
    }
    return
  } else if role == "AXTable" || role == "AXOutline" {
    // tables get a single entry; rows are usually too many to enumerate blindly
    if wanted {
      var d = describeElement(el, pid: pid, role: role, verbose: verbose)
      d["rows"] = axChildren(el).count
      elements.append(d)
      stats.emitted += 1
    }
    if depth + 2 > maxDepth { return }
  }

  for child in axChildren(el) {
    walk(
      child, pid: pid, depth: depth + 1, maxDepth: maxDepth, maxElements: maxElements,
      includeMenubar: includeMenubar, skipWebAreas: skipWebAreas, verbose: verbose,
      roleFilter: roleFilter, maxTexts: maxTexts, elements: &elements,
      texts: &texts, stats: &stats)
  }
}

/// Run an AppKit query on the main thread and wait for the answer.
///
/// `NSWorkspace.shared.runningApplications` is a cache that only refreshes while
/// the main queue is being serviced. Reading it from the stdin thread returns a
/// snapshot frozen at process start: measured, an app launched afterwards NEVER
/// appeared, so `open` → `wait_for` could not work for anything this process did
/// not launch itself. Bouncing the read through the main queue both fixes that and
/// is what AppKit asks for (these APIs are main-thread affine).
func onMain<T>(_ body: @escaping () -> T) -> T {
  if Thread.isMainThread { return body() }
  var result: T!
  DispatchQueue.main.sync { result = body() }
  return result
}

/// Every running-application query goes through here — never touch
/// `NSWorkspace.shared.runningApplications` directly (see onMain).
func runningApps() -> [NSRunningApplication] {
  onMain { NSWorkspace.shared.runningApplications }
}

/// Same story as runningApps(): frontmost is part of the same cache, and every
/// interference check depends on it being current.
func frontmostApp() -> NSRunningApplication? {
  onMain { NSWorkspace.shared.frontmostApplication }
}

func appInfo(_ app: NSRunningApplication) -> [String: Any] {
  var d: [String: Any] = ["pid": app.processIdentifier]
  if let n = app.localizedName { d["name"] = n }
  if let b = app.bundleIdentifier { d["bundleId"] = b }
  if app.isActive { d["frontmost"] = true }
  return d
}

func resolveApp(_ params: [String: Any]) throws -> NSRunningApplication {
  if let pid = params["pid"] as? Int {
    guard let app = NSRunningApplication(processIdentifier: pid_t(pid)) else {
      throw HelperError("no running application with pid \(pid)")
    }
    return app
  }
  if let name = params["app"] as? String {
    let lower = name.lowercased()
    // regular apps first; accessory apps (menu-bar utilities, agents) still reachable
    let all = runningApps().filter { $0.activationPolicy != .prohibited }
    let apps = all.filter { $0.activationPolicy == .regular } + all.filter { $0.activationPolicy == .accessory }
    if let hit = apps.first(where: {
      $0.localizedName?.lowercased() == lower || $0.bundleIdentifier?.lowercased() == lower
    }) ?? apps.first(where: { $0.localizedName?.lowercased().contains(lower) == true }) {
      return hit
    }
    throw HelperError("no running application matching \"\(name)\"; use `apps` to list")
  }
  guard let front = frontmostApp() else {
    throw HelperError("no frontmost application")
  }
  return front
}

struct HelperError: Error {
  let message: String
  init(_ m: String) { message = m }
}

// kAXWindowsAttribute is filtered by the user's current Space on modern macOS;
// the focused/main window attributes are not. Union all three so window
// enumeration doesn't depend on which Space the USER happens to be looking at.
func allAXWindows(_ axApp: AXUIElement) -> [AXUIElement] {
  var out: [AXUIElement] = []
  func add(_ w: AXUIElement) {
    if !out.contains(where: { CFEqual($0, w) }) { out.append(w) }
  }
  for name in [kAXFocusedWindowAttribute as String, kAXMainWindowAttribute as String] {
    if let w = axAttr(axApp, name) { add((w as! AXUIElement)) }
  }
  for w in (axAttr(axApp, kAXWindowsAttribute as String) as? [AXUIElement]) ?? [] { add(w) }
  return out
}

// MARK: - commands

func cmdHealth(_ params: [String: Any]) -> [String: Any] {
  return [
    "version": VERSION,
    "axTrusted": AXIsProcessTrusted(),
    "screenCapture": CGPreflightScreenCaptureAccess(),
    "pid": ProcessInfo.processInfo.processIdentifier,
  ]
}

func cmdApps(_ params: [String: Any]) -> [String: Any] {
  let apps = runningApps()
    .filter { $0.activationPolicy == .regular }
    .map(appInfo)
  return ["apps": apps]
}

func requireTrust() throws {
  if !AXIsProcessTrusted() {
    throw HelperError(
      "accessibility_not_granted: this process is not trusted for Accessibility. "
        + "Grant it in System Settings > Privacy & Security > Accessibility "
        + "(the grant attaches to the host app that launched the MCP server).")
  }
}

func cmdRead(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  refs.reset()
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let axApp = AXUIElementCreateApplication(pid)
  // a busy/hung app must not stall us for the default 6s per attribute
  AXUIElementSetMessagingTimeout(axApp, 2.0)
  let includeMenubar = (params["include_menubar"] as? Bool) ?? false
  let maxElements = (params["max_elements"] as? Int) ?? 400
  let maxDepth = (params["max_depth"] as? Int) ?? 40
  let wholeApp = (params["all_windows"] as? Bool) ?? false

  var roots: [AXUIElement] = []
  var windowTitle: String? = nil
  if wholeApp {
    roots = [axApp]
  } else {
    let allWindows = allAXWindows(axApp)
    if let idx = params["window"] as? Int {
      guard idx >= 0 && idx < allWindows.count else {
        throw HelperError("window index \(idx) out of range (\(allWindows.count) windows)")
      }
      roots = [allWindows[idx]]
    } else if let titleQ = (params["window"] as? String)?.lowercased() {
      // window titles are set asynchronously after creation — retry briefly
      var hit: AXUIElement? = nil
      for attempt in 0..<10 {
        if attempt > 0 { usleep(300_000) }
        let ws = allAXWindows(axApp)
        hit = ws.first(where: {
          axString($0, kAXTitleAttribute as String)?.lowercased().contains(titleQ) == true
        })
        if hit != nil { break }
      }
      guard let found = hit else {
        throw HelperError("no window with title containing \"\(titleQ)\"; use `windows`")
      }
      roots = [found]
    } else if let w = axAttr(axApp, kAXFocusedWindowAttribute as String) {
      roots = [(w as! AXUIElement)]
    } else if let first = allWindows.first {
      roots = [first]
    } else {
      roots = [axApp]  // apps with no window (menu-bar apps) — read what exists
    }
    if let w = roots.first, let t = axString(w, kAXTitleAttribute as String) {
      windowTitle = t
    }
    if includeMenubar, let mb = axAttr(axApp, kAXMenuBarAttribute as String) {
      roots.append((mb as! AXUIElement))
    }
  }

  let isBrowser = BROWSER_BUNDLES.contains(app.bundleIdentifier ?? "")
  var isChromiumApp = false
  if !isBrowser {
    // Electron/Chromium-embedding apps expose their web-area tree only once an
    // assistive client asks for it; this attribute is Electron's official switch.
    // Only such apps accept it (.success) — native apps error out, which doubles
    // as a cheap Electron detector for the retry policy below.
    isChromiumApp =
      AXUIElementSetAttributeValue(
        axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
  }

  var elements: [[String: Any]] = []
  var texts: [String] = []
  var stats = ReadStats()
  let allRoles = (params["all_roles"] as? Bool) ?? false
  let verbose = (params["verbose"] as? Bool) ?? false
  let maxTexts = (params["max_texts"] as? Int) ?? 40
  var roleFilter: Set<String>? = nil
  if let roles = params["roles"] as? [String], !roles.isEmpty {
    roleFilter = Set(roles.map { $0.hasPrefix("AX") ? $0 : "AX" + $0 })
  }
  // Electron/Chromium apps populate their AX tree asynchronously after
  // AXManualAccessibility is set; the FIRST enable after app LAUNCH takes 10-15s
  // (measured). But once we've read this pid successfully, a later empty read is a
  // transient render state, not a cold start — retrying 16x there cost 10.7s for
  // nothing. So: long retry only while the app is still cold, short retry after.
  let hasWindows = !allAXWindows(axApp).isEmpty
  let cold = isChromiumApp && !warmApps.contains(pid)
  let maxAttempts = hasWindows && isChromiumApp ? (cold ? 16 : 2) : 1
  for attempt in 0..<maxAttempts {
    if attempt > 0 {
      usleep(cold ? 700_000 : 250_000)
      AXUIElementSetAttributeValue(
        axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    elements.removeAll()
    texts.removeAll()
    stats = ReadStats()
    refs.reset()
    for root in roots {
      walk(
        root, pid: pid, depth: 0, maxDepth: maxDepth, maxElements: maxElements,
        includeMenubar: includeMenubar, allRoles: allRoles, skipWebAreas: isBrowser,
        verbose: verbose, roleFilter: roleFilter, maxTexts: maxTexts,
        elements: &elements, texts: &texts, stats: &stats)
    }
    if !elements.isEmpty || texts.count > 2 { break }
  }
  if !elements.isEmpty { warmApps.insert(pid) }

  // diff mode: report only what changed since this process's last read of the app
  let wantDiff = (params["diff"] as? Bool) ?? false
  let elemSigs = Set(elements.map(signature))
  let textSigs = Set(texts)
  let previous = lastReadSignatures[pid]
  if roleFilter == nil { lastReadSignatures[pid] = (elemSigs, textSigs) }

  var out: [String: Any] = [
    "app": appInfo(app),
    "elements": elements,
    "texts": texts,
    "stats": [
      "visited": stats.visited, "emitted": elements.count,
      "truncated": stats.truncated, "textsDropped": stats.textsDropped,
    ],
  ]
  if wantDiff {
    guard let prev = previous else {
      out["diff"] = ["baseline": true, "note": "no earlier read of this app; full result returned"]
      return out
    }
    let addedEls = elements.filter { !prev.elements.contains(signature($0)) }
    let removedEls = prev.elements.subtracting(elemSigs).map {
      $0.split(separator: "\u{1}", omittingEmptySubsequences: false).joined(separator: " ")
        .trimmingCharacters(in: .whitespaces)
    }
    let addedTexts = texts.filter { !prev.texts.contains($0) }
    let removedTexts = Array(prev.texts.subtracting(textSigs))
    out.removeValue(forKey: "elements")
    out.removeValue(forKey: "texts")
    out["diff"] = [
      "addedElements": addedEls,
      "removedElements": Array(removedEls.prefix(40)),
      "addedTexts": addedTexts,
      "removedTexts": Array(removedTexts.prefix(40)),
      "unchanged": addedEls.isEmpty && removedEls.isEmpty && addedTexts.isEmpty
        && removedTexts.isEmpty,
    ]
    return out
  }
  if let t = windowTitle { out["window"] = t }
  if elements.isEmpty && texts.isEmpty {
    if allAXWindows(axApp).isEmpty {
      out["hint"] =
        "the app is running but exposes no windows (closed, minimized to Dock, or hidden). "
        + "Reopen its window with `open` + activate:true, then read again."
    } else {
      out["hint"] =
        "the window exposes an empty accessibility tree. Some apps (Electron) take "
        + "~15s to build their tree on the first read after launch — read again; "
        + "a few suppress accessibility entirely, where screenshot + click_at is the fallback"
    }
  }
  if isBrowser {
    out["handoff"] = [
      "reason": stats.webAreasSkipped > 0
        ? "web content areas were skipped (\(stats.webAreasSkipped))"
        : "this is a browser window; page content is not in the AX tree",
      "use": "agent-in-chrome browser_* tools for anything inside the page",
      "note":
        "native chrome around the page (dialogs, sheets, permission prompts, file pickers) IS in this tree and can be driven here",
    ]
  }
  return out
}

func cmdMenu(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  refs.reset()
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 2.0)
  guard let mb = axAttr(axApp, kAXMenuBarAttribute as String) else {
    throw HelperError("application has no menu bar")
  }
  let maxElements = (params["max_elements"] as? Int) ?? 600

  func walkMenu(_ el: AXUIElement, path: [String], out: inout [[String: Any]]) {
    if out.count >= maxElements { return }
    for child in axChildren(el) {
      guard let role = axString(child, kAXRoleAttribute as String) else { continue }
      if role == "AXMenuBarItem" || role == "AXMenuItem" {
        let title = axString(child, kAXTitleAttribute as String) ?? ""
        let sub = axChildren(child)
        if title.isEmpty && sub.isEmpty { continue }
        var d: [String: Any] = [
          "ref": refs.register(child, pid: pid),
          "path": (path + [title]).joined(separator: " > "),
        ]
        if axBool(child, kAXEnabledAttribute as String) == false { d["disabled"] = true }
        if let mark = axString(child, "AXMenuItemMarkChar"), !mark.isEmpty {
          d["checked"] = true
        }
        if let cmdChar = axString(child, "AXMenuItemCmdChar"), !cmdChar.isEmpty {
          var combo = "cmd"
          let mods = (axAttr(child, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 0
          if mods & 4 != 0 { combo = "ctrl+" + combo }
          if mods & 2 != 0 { combo += "+opt" }
          if mods & 1 != 0 { combo += "+shift" }
          if mods & 8 != 0 { combo = combo.replacingOccurrences(of: "cmd", with: "") }
          d["shortcut"] = combo + "+" + cmdChar.lowercased()
        }
        out.append(d)
        for menu in sub { walkMenu(menu, path: path + [title], out: &out) }
      } else {
        walkMenu(child, path: path, out: &out)
      }
    }
  }

  var items: [[String: Any]] = []
  walkMenu((mb as! AXUIElement), path: [], out: &items)
  return ["app": appInfo(app), "items": items]
}

func cmdClick(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  guard let ref = params["ref"] as? String else { throw HelperError("missing ref") }
  guard let (el, pid) = refs.lookup(ref) else {
    throw HelperError("stale_ref: \(ref) is from an earlier read; call read again")
  }
  let forceMouse = (params["mouse"] as? Bool) == true || (params["button"] as? String) == "right"
  if !forceMouse {
    // an explicitly requested AX action is performed as-is (some elements handle
    // actions they don't advertise — steppers respond to Increment, for example)
    if let requested = params["action"] as? String {
      let name = "AX" + requested
      let err = AXUIElementPerformAction(el, name as CFString)
      if err == .success { return ["method": "ax_action", "action": name] }
      throw HelperError("action \(name) failed (AXError \(err.rawValue))")
    }
    let role = axString(el, kAXRoleAttribute as String) ?? ""
    // a click on a table row (or a cell inside one) means: select it — AX-native.
    // checked before text-focus so cells that happen to be text fields select
    // their row instead of entering edit mode.
    var rowEl: AXUIElement? = role == "AXRow" ? el : nil
    if rowEl == nil {
      var cursor = el
      for _ in 0..<3 {
        guard let parent = axAttr(cursor, kAXParentAttribute as String) else { break }
        cursor = parent as! AXUIElement
        if axString(cursor, kAXRoleAttribute as String) == "AXRow" {
          rowEl = cursor
          break
        }
      }
    }
    if let row = rowEl {
      if AXUIElementSetAttributeValue(row, kAXSelectedAttribute as CFString, kCFBooleanTrue)
        == .success
      {
        return ["method": "ax_select_row"]
      }
    }
    // clicking a text control means focusing it — that's the AX-native equivalent
    if ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role) {
      if AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        == .success
      {
        return ["method": "ax_focus"]
      }
    }
    if axActions(el).contains(kAXPressAction as String) {
      if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
        return ["method": "ax_action", "action": kAXPressAction as String]
      }
    }
  }
  // no AX path left — real mouse click via micro-activation + HID injection
  guard let p = axPoint(el, kAXPositionAttribute as String),
    let s = axSize(el, kAXSizeAttribute as String)
  else {
    throw HelperError("element has no frame and no press action")
  }
  let center = CGPoint(x: p.x + s.width / 2, y: p.y + s.height / 2)
  hidMouse(
    at: center, pid: pid, right: (params["button"] as? String) == "right",
    clickCount: max(1, min((params["clicks"] as? Int) ?? 1, 3)))
  try throwIfInterfered()
  return [
    "method": "hid_activated", "at": [Int(center.x), Int(center.y)],
    "activated": lastActivationOK,
    "interference": lastInterference as Any,
  ]
}

// Synthetic mouse events delivered to a background app are routed by the
// "window under pointer" event fields — with them unset (0), AppKit cannot map
// the event to a window and drops it. Resolve the target window number from the
// system window list and stamp it on every mouse/scroll event.
func windowNumber(pid: pid_t, containing point: CGPoint) -> Int? {
  guard
    let infos = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID)
      as? [[String: Any]]
  else { return nil }
  let candidates = infos.filter {
    ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid)
      && (($0[kCGWindowLayer as String] as? Int) ?? 1) == 0
  }
  func contains(_ w: [String: Any]) -> Bool {
    guard let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { return false }
    return CGRect(
      x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0
    ).contains(point)
  }
  func onscreen(_ w: [String: Any]) -> Bool {
    (w[kCGWindowIsOnscreen as String] as? Bool) == true
  }
  // apps keep phantom offscreen windows (buffers, panels) whose bounds can overlap
  // the real one — an onscreen window containing the point always wins
  let pick =
    candidates.first(where: { onscreen($0) && contains($0) })
    ?? candidates.first(where: contains)
    ?? candidates.first(where: onscreen)
    ?? candidates.first
  return pick?[kCGWindowNumber as String] as? Int
}

// PLATFORM FACT (measured): CGEventPostToPid delivers mouse events to the app,
// but they arrive with windowNumber 0 and AppKit drops them — keyboard events
// route fine, mouse events never do, foreground or background, and the private
// window field (51) breaks coordinates instead. So raw-coordinate operations use
// the only channel macOS actually honors: real HID injection, wrapped in
// micro-activation (bring app forward, act, put the user's focus and cursor back).

/// Set by withActivation so callers can report honestly whether the app really
/// came to the front — synthetic HID events are only meaningful if it did.
var lastActivationOK = true

/// Set by hidMouse when the pointer did not stay where we put it, i.e. something
/// else moved it mid-operation — almost always the person using the machine.
/// The HID path shares one cursor and one focus with the human; when they are
/// working at the same time, clicks land somewhere else and the honest thing is
/// to say so rather than report a success that did not happen.
var lastInterference: String? = nil

/// Confirm the pointer is (still) where we put it. Records interference if not.
/// Checked at several points, not just after the warp: a human who grabs the mouse
/// *between* our warp and our click steals the event just as effectively, and a
/// single check at warp time misses exactly that case (measured — three assertions
/// failed with no interference recorded while the user was working).
@discardableResult
func pointerStillAt(_ point: CGPoint, _ when: String) -> Bool {
  guard lastInterference == nil, let now = CGEvent(source: nil)?.location else { return true }
  if hypot(now.x - point.x, now.y - point.y) > 4 {
    lastInterference =
      "pointer moved to (\(Int(now.x)),\(Int(now.y))) \(when); we had placed it at "
      + "(\(Int(point.x)),\(Int(point.y))) — someone is using the mouse. "
      + "Coordinate operations share one cursor with the user: retry when the machine is "
      + "idle, or use desktop_click with a ref (AX path, no cursor involved)."
    return false
  }
  return true
}

/// Turn a detected conflict into a real error. A coordinate operation that was
/// aborted did NOT happen, and reporting it as data the caller might skim is how
/// an agent ends up believing it clicked something. Errors are read; fields are not.
func throwIfInterfered() throws {
  if let why = lastInterference {
    throw HelperError("interference_aborted: " + why)
  }
}

/// Put the pointer somewhere and confirm it stayed.
@discardableResult
func warpAndVerify(_ point: CGPoint) -> Bool {
  CGWarpMouseCursorPosition(point)
  usleep(40_000)
  return pointerStillAt(point, "right after we placed it")
}

/// Confirm the topmost on-screen window at `point` belongs to the app we are
/// driving. A cursor check alone is not enough: the user can bring their own
/// window over the target without touching the mouse (Cmd-Tab, a notification,
/// a dialog), and then our click lands on their window instead of ours.
@discardableResult
func targetIsUnderPointer(_ point: CGPoint, pid: pid_t) -> Bool {
  guard lastInterference == nil,
    let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
      as? [[String: Any]]
  else { return true }
  // the list is front-to-back, so the first hit is what a click would reach
  for w in infos {
    guard ((w[kCGWindowLayer as String] as? Int) ?? 1) == 0,
      let b = w[kCGWindowBounds as String] as? [String: CGFloat]
    else { continue }
    let rect = CGRect(
      x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
    guard rect.contains(point) else { continue }
    let owner = w[kCGWindowOwnerPID as String] as? Int
    if owner != Int(pid) {
      let name = w[kCGWindowOwnerName as String] as? String ?? "another app"
      lastInterference =
        "\(name)'s window is on top at (\(Int(point.x)),\(Int(point.y))), so the click would "
        + "go there instead of the target app — the user has something else in front. "
        + "Retry when the machine is idle, or use desktop_click with a ref (AX path, "
        + "which does not depend on what is visible)."
      return false
    }
    return true
  }
  return true
}

func withActivation<T>(_ pid: pid_t, _ body: () throws -> T) rethrows -> T {
  let prev = frontmostApp()
  let target = NSRunningApplication(processIdentifier: pid)
  target?.activate()
  // Wait for the app to ACTUALLY be frontmost — a fixed sleep is a race, and
  // losing it means the synthetic events land in whatever app is still in front.
  // (Measured: this was the cause of intermittent drag/click_at failures.)
  // Activation HELPS but is not required: HID events route by the window under the
  // cursor, so accessory apps (which never become frontmostApplication at all)
  // still receive them. Measured: a fixture with .accessory policy reported
  // activated:false on every call and every click landed anyway. So poll briefly
  // and proceed regardless — waiting the full second bought nothing but latency.
  var activated = false
  for _ in 0..<12 {
    if frontmostApp()?.processIdentifier == pid {
      activated = true
      break
    }
    usleep(25_000)
  }
  lastActivationOK = activated
  usleep(60_000)  // let the app finish becoming key before events arrive
  defer {
    if let prev = prev, prev.processIdentifier != pid {
      usleep(120_000)
      prev.activate()
      // Activation is asynchronous: returning while the switch is still in flight
      // lets the NEXT call's activation race this one, and its events land on a
      // window that is mid-switch. (Measured: a drag followed by a click_at —
      // the click produced no event at all.) Wait for the restore to actually land,
      // but briefly — the user's app may itself be one that never reports frontmost.
      for _ in 0..<12 {
        if frontmostApp()?.processIdentifier == prev.processIdentifier { break }
        usleep(25_000)
      }
    }
  }
  return try body()
}

func hidMouse(
  at point: CGPoint, pid: pid_t, right: Bool = false, clickCount: Int = 1,
  dragTo: CGPoint? = nil
) {
  lastInterference = nil
  withActivation(pid) {
    let savedCursor = CGEvent(source: nil)?.location
    let src = CGEventSource(stateID: .hidSystemState)
    let button: CGMouseButton = right ? .right : .left
    let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
    if let to = dragTo {
      warpAndVerify(point)
      targetIsUnderPointer(point, pid: pid)
      // ABORT rather than act. Detecting that someone else's window is in front and
      // then clicking anyway is worse than doing nothing: the events land on THEIR
      // window. A drag is the dangerous one — grabbing a user's window and pulling it
      // 300px tears tabs out into new windows and rearranges their desktop. (Observed:
      // driving a fixture while Claude Desktop was in front produced a stray
      // side-by-side Claude window every time.)
      if lastInterference != nil { return }
      CGEvent(
        mouseEventSource: src, mouseType: downType, mouseCursorPosition: point,
        mouseButton: button)?.post(tap: .cghidEventTap)
      usleep(80_000)
      let steps = 12
      for i in 1...steps {
        let t = Double(i) / Double(steps)
        let p = CGPoint(
          x: point.x + (to.x - point.x) * t, y: point.y + (to.y - point.y) * t)
        CGEvent(
          mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: p,
          mouseButton: button)?.post(tap: .cghidEventTap)
        usleep(15_000)
      }
      pointerStillAt(to, "at the end of the drag")
      CGEvent(
        mouseEventSource: src, mouseType: upType, mouseCursorPosition: to,
        mouseButton: button)?.post(tap: .cghidEventTap)
    } else {
      // Warp first, then click. A click event carries a position, but the window
      // it lands on is resolved from where the pointer actually IS — relying on the
      // embedded position alone made clicks after a drag land nowhere, reproducibly
      // in a full-suite run and not in isolation. Warping makes routing deterministic.
      warpAndVerify(point)
      targetIsUnderPointer(point, pid: pid)
      if lastInterference != nil { return }  // see the drag branch — never act on their window
      for n in 1...max(1, clickCount) {
        pointerStillAt(point, "just before we clicked")
        targetIsUnderPointer(point, pid: pid)
        if lastInterference != nil { return }
        let down = CGEvent(
          mouseEventSource: src, mouseType: downType, mouseCursorPosition: point,
          mouseButton: button)
        let up = CGEvent(
          mouseEventSource: src, mouseType: upType, mouseCursorPosition: point,
          mouseButton: button)
        for ev in [down, up] { ev?.setIntegerValueField(.mouseEventClickState, value: Int64(n)) }
        down?.post(tap: .cghidEventTap)
        usleep(40_000)
        up?.post(tap: .cghidEventTap)
        pointerStillAt(point, "while the click was being delivered")
        if n < clickCount { usleep(90_000) }
      }
    }
    usleep(120_000)
    if let s = savedCursor { CGWarpMouseCursorPosition(s) }
  }
}

func cmdSetValue(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  guard let ref = params["ref"] as? String else { throw HelperError("missing ref") }
  guard let (el, _) = refs.lookup(ref) else {
    throw HelperError("stale_ref: \(ref) is from an earlier read; call read again")
  }
  // strings for text controls, numbers for sliders/steppers — pass through as-is
  let value: CFTypeRef
  if let s = params["value"] as? String {
    value = s as CFTypeRef
  } else if let n = params["value"] as? NSNumber {
    value = n
  } else {
    throw HelperError("missing value (string or number)")
  }
  let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, value)
  guard err == .success else {
    throw HelperError("set_value failed (AXError \(err.rawValue)); try click + type instead")
  }
  // AX reports success even on elements that silently ignore the write — verify
  usleep(50_000)
  let after = axAttr(el, kAXValueAttribute as String)
  let stuck: Bool
  if let s = params["value"] as? String {
    stuck = (after as? String) == s || ((after as? NSAttributedString)?.string) == s
  } else if let n = params["value"] as? NSNumber {
    stuck = abs(((after as? NSNumber)?.doubleValue ?? .nan) - n.doubleValue) < 0.51
  } else {
    stuck = false
  }
  guard stuck else {
    throw HelperError(
      "set_value was accepted but did not stick (element ignores AXValue writes);"
        + " try click + type instead")
  }
  return ["set": true]
}

func cmdType(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  guard let text = params["text"] as? String else { throw HelperError("missing text") }
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let src = CGEventSource(stateID: .combinedSessionState)
  // one event pair per grapheme cluster: text views take the whole string either way,
  // but key-equivalent-driven apps (Calculator-style) only honor one char per event
  for ch in text {
    let units = Array(String(ch).utf16)
    for phase in [true, false] {
      let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: phase)
      ev?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      ev?.postToPid(pid)
    }
    usleep(12_000)
  }
  return ["typed": text.count]
}

func findMenuItem(pid: pid_t, char: String, flags: CGEventFlags) -> AXUIElement? {
  let axApp = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(axApp, 2.0)
  guard let mb = axAttr(axApp, kAXMenuBarAttribute as String) else { return nil }
  // AXMenuItemCmdModifiers: bit0 shift, bit1 option, bit2 control, bit3 = cmd NOT held
  var want = 0
  if flags.contains(.maskShift) { want |= 1 }
  if flags.contains(.maskAlternate) { want |= 2 }
  if flags.contains(.maskControl) { want |= 4 }
  let target = char.uppercased()
  var found: AXUIElement?
  func search(_ el: AXUIElement, depth: Int) {
    if found != nil || depth > 6 { return }
    for child in axChildren(el) {
      if found != nil { return }
      // NOTE: no enabled-check here — menu validation is lazy, so background apps
      // report stale enabled states; AXPress dispatches through normal menu
      // validation anyway, and a genuinely disabled item is a no-op.
      if let cmdChar = axString(child, "AXMenuItemCmdChar"), cmdChar.uppercased() == target,
        ((axAttr(child, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 8) == want
      {
        found = child
        return
      }
      search(child, depth: depth + 1)
    }
  }
  search((mb as! AXUIElement), depth: 0)
  return found
}

let KEYCODES: [String: CGKeyCode] = [
  "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
  "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126,
  "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "forwarddelete": 117,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
  "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4, "i": 34,
  "j": 38, "k": 40, "l": 37, "m": 46, "n": 45, "o": 31, "p": 35, "q": 12,
  "r": 15, "s": 1, "t": 17, "u": 32, "v": 9, "w": 13, "x": 7, "y": 16, "z": 6,
  "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26,
  "8": 28, "9": 25, ",": 43, ".": 47, "/": 44, ";": 41, "'": 39, "[": 33,
  "]": 30, "\\": 42, "-": 27, "=": 24, "`": 50,
]

func cmdKey(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  guard let combo = params["key"] as? String else { throw HelperError("missing key") }
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  var flags: CGEventFlags = []
  var keyName = ""
  for part in combo.lowercased().split(separator: "+").map(String.init) {
    switch part {
    case "cmd", "command", "meta": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "alt", "option", "opt": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    default: keyName = part
    }
  }
  guard let code = KEYCODES[keyName] else {
    throw HelperError("unknown key \"\(keyName)\"; known: \(KEYCODES.keys.sorted().joined(separator: ","))")
  }
  // Command shortcuts are menu key equivalents. On a background app, injected
  // events never dispatch them, and even AX-pressing the menu item no-ops when the
  // command validates against the key window (Save, Close, Print — a background app
  // has none). Explicit activate:true does the honest thing: micro-activation —
  // activate the target, inject for real, hand focus back to whoever had it.
  if (params["activate"] as? Bool) == true {
    let previous = frontmostApp()
    app.activate()
    usleep(250_000)
    defer {
      if let prev = previous, prev.processIdentifier != pid {
        usleep(150_000)
        prev.activate()
      }
    }
    return try injectKey(code: code, flags: flags, pid: pid, combo: combo)
  }
  if flags.contains(.maskCommand), keyName.count == 1,
    let item = findMenuItem(pid: pid, char: keyName, flags: flags)
  {
    // works for app-level commands (New, Quit); document-level ones need activate:true
    if AXUIElementPerformAction(item, kAXPressAction as CFString) == .success {
      return ["pressed": combo, "method": "menu_item"]
    }
  }
  return try injectKey(code: code, flags: flags, pid: pid, combo: combo)
}

func injectKey(code: CGKeyCode, flags: CGEventFlags, pid: pid_t, combo: String) throws
  -> [String: Any]
{
  let src = CGEventSource(stateID: .combinedSessionState)
  // menu key equivalents need the real modifier key events, not just flags on the key
  let modKeys: [(CGEventFlags, CGKeyCode)] = [
    (.maskCommand, 55), (.maskShift, 56), (.maskAlternate, 58), (.maskControl, 59),
  ]
  var held: [CGKeyCode] = []
  var acc: CGEventFlags = []
  for (flag, keyCode) in modKeys where flags.contains(flag) {
    acc.insert(flag)
    let ev = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true)
    ev?.flags = acc
    ev?.postToPid(pid)
    held.append(keyCode)
    usleep(10_000)
  }
  let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true)
  let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)
  down?.flags = flags
  up?.flags = flags
  down?.postToPid(pid)
  usleep(20_000)
  up?.postToPid(pid)
  for keyCode in held.reversed() {
    usleep(10_000)
    let ev = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false)
    acc.remove(modKeys.first(where: { $0.1 == keyCode })!.0)
    ev?.flags = acc
    ev?.postToPid(pid)
  }
  return ["pressed": combo]
}

func cmdActivate(_ params: [String: Any]) throws -> [String: Any] {
  let app = try resolveApp(params)
  app.activate()
  return ["activated": app.localizedName ?? "?"]
}

func cmdOpen(_ params: [String: Any]) throws -> [String: Any] {
  guard let name = params["app"] as? String else { throw HelperError("missing app") }
  // already running? just report it (activate only on request)
  if let existing = try? resolveApp(["app": name]) {
    if (params["activate"] as? Bool) == true { existing.activate() }
    return ["app": appInfo(existing), "alreadyRunning": true]
  }
  let ws = NSWorkspace.shared
  var appURL: URL? = nil
  if name.contains(".") , let u = ws.urlForApplication(withBundleIdentifier: name) {
    appURL = u
  } else {
    // resolve by display name via Launch Services (system's own app database)
    for dir in ["/Applications", "/System/Applications", "/System/Applications/Utilities",
                NSHomeDirectory() + "/Applications"] {
      let candidate = URL(fileURLWithPath: dir).appendingPathComponent(name + ".app")
      if FileManager.default.fileExists(atPath: candidate.path) {
        appURL = candidate
        break
      }
    }
  }
  guard let url = appURL else {
    throw HelperError("application \"\(name)\" not found; pass a bundle id or exact app name")
  }
  let cfg = NSWorkspace.OpenConfiguration()
  cfg.activates = (params["activate"] as? Bool) ?? false
  var opened: NSRunningApplication?
  var openErr: Error?
  let sem = DispatchSemaphore(value: 0)
  ws.openApplication(at: url, configuration: cfg) { app, err in
    opened = app
    openErr = err
    sem.signal()
  }
  _ = sem.wait(timeout: .now() + 15)
  if let err = openErr { throw HelperError("launch failed: \(err.localizedDescription)") }
  guard let app = opened else { throw HelperError("launch timed out") }
  return ["app": appInfo(app), "alreadyRunning": false]
}

func cmdQuit(_ params: [String: Any]) throws -> [String: Any] {
  let app = try resolveApp(params)
  guard params["pid"] != nil || params["app"] != nil else {
    throw HelperError("refusing to quit the frontmost app implicitly; name it explicitly")
  }
  let ok = app.terminate()  // graceful terminate only — apps may prompt to save; never force
  return ["requested": ok, "app": appInfo(app)]
}

func cmdWindows(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  let axApp = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(axApp, 2.0)
  let ws = allAXWindows(axApp)
  let focused = axAttr(axApp, kAXFocusedWindowAttribute as String).map { $0 as! AXUIElement }
  var out: [[String: Any]] = []
  for (i, w) in ws.enumerated() {
    var d: [String: Any] = ["index": i]
    if let t = axString(w, kAXTitleAttribute as String) { d["title"] = t }
    if axBool(w, kAXMinimizedAttribute as String) == true { d["minimized"] = true }
    if let f = focused, CFEqual(f, w) { d["focused"] = true }
    if let p = axPoint(w, kAXPositionAttribute as String),
      let s = axSize(w, kAXSizeAttribute as String)
    {
      d["frame"] = [Int(p.x), Int(p.y), Int(s.width), Int(s.height)]
    }
    out.append(d)
  }
  return ["app": appInfo(app), "windows": out]
}

func cmdScroll(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  var pid: pid_t
  var point: CGPoint
  var anchor: AXUIElement? = nil
  if let ref = params["ref"] as? String {
    guard let (el, p) = refs.lookup(ref) else {
      throw HelperError("stale_ref: \(ref) is from an earlier read; call read again")
    }
    pid = p
    anchor = el
    guard let pos = axPoint(el, kAXPositionAttribute as String),
      let sz = axSize(el, kAXSizeAttribute as String)
    else { throw HelperError("element has no frame") }
    point = CGPoint(x: pos.x + sz.width / 2, y: pos.y + sz.height / 2)
  } else {
    let app = try resolveApp(params)
    pid = app.processIdentifier
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 2.0)
    if let w = allAXWindows(axApp).first { anchor = w }
    if let x = params["x"] as? Double, let y = params["y"] as? Double {
      point = CGPoint(x: x, y: y)
    } else if let w = anchor,
      let pos = axPoint(w, kAXPositionAttribute as String),
      let sz = axSize(w, kAXSizeAttribute as String)
    {
      point = CGPoint(x: pos.x + sz.width / 2, y: pos.y + sz.height / 2)
    } else {
      throw HelperError("no window to scroll; pass x/y or ref")
    }
  }
  let dy = (params["dy"] as? Int) ?? -5  // negative = scroll down (content up)
  let dx = (params["dx"] as? Int) ?? 0

  // background-safe path: adjust the enclosing scroll area's scrollbar via AX
  if let start = anchor {
    var cursor: AXUIElement? = start
    var scrollArea: AXUIElement? =
      axString(start, kAXRoleAttribute as String) == "AXScrollArea" ? start : nil
    if scrollArea == nil {
      for _ in 0..<8 {
        guard let c = cursor, let parent = axAttr(c, kAXParentAttribute as String) else { break }
        let p = parent as! AXUIElement
        if axString(p, kAXRoleAttribute as String) == "AXScrollArea" {
          scrollArea = p
          break
        }
        cursor = p
      }
      // a window anchor: look one level down for a scroll area
      if scrollArea == nil, axString(start, kAXRoleAttribute as String) == "AXWindow" {
        scrollArea = axChildren(start).first {
          axString($0, kAXRoleAttribute as String) == "AXScrollArea"
        }
      }
    }
    if let area = scrollArea,
      let bar = axAttr(area, "AXVerticalScrollBar"),
      let current = (axAttr((bar as! AXUIElement), kAXValueAttribute as String) as? NSNumber)?
        .doubleValue
    {
      let next = min(1.0, max(0.0, current + Double(-dy) * 0.05))
      if AXUIElementSetAttributeValue(
        (bar as! AXUIElement), kAXValueAttribute as CFString, NSNumber(value: next))
        == .success
      {
        return ["method": "ax_scrollbar", "from": current, "to": next]
      }
    }
  }

  // no scrollbar in the AX tree — real wheel event via micro-activation + HID
  withActivation(pid) {
    let savedCursor = CGEvent(source: nil)?.location
    warpAndVerify(point)  // wheel events route by real pointer position
    let src = CGEventSource(stateID: .hidSystemState)
    let ev = CGEvent(
      scrollWheelEvent2Source: src, units: .line, wheelCount: 2, wheel1: Int32(dy),
      wheel2: Int32(dx), wheel3: 0)
    ev?.post(tap: .cghidEventTap)
    usleep(80_000)
    if let s = savedCursor { CGWarpMouseCursorPosition(s) }
  }
  try throwIfInterfered()
  return [
    "scrolled": [dx, dy], "at": [Int(point.x), Int(point.y)],
    "method": "hid_activated", "activated": lastActivationOK,
    "interference": lastInterference as Any,
  ]
}

func cmdDrag(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  func pointFrom(_ prefix: String) throws -> CGPoint {
    if let ref = params[prefix + "_ref"] as? String {
      guard let (el, _) = refs.lookup(ref) else { throw HelperError("stale_ref: \(ref)") }
      guard let pos = axPoint(el, kAXPositionAttribute as String),
        let sz = axSize(el, kAXSizeAttribute as String)
      else { throw HelperError("element has no frame") }
      return CGPoint(x: pos.x + sz.width / 2, y: pos.y + sz.height / 2)
    }
    guard let x = params[prefix + "_x"] as? Double, let y = params[prefix + "_y"] as? Double
    else { throw HelperError("missing \(prefix)_x/\(prefix)_y or \(prefix)_ref") }
    return CGPoint(x: x, y: y)
  }
  let from = try pointFrom("from")
  let to = try pointFrom("to")
  hidMouse(at: from, pid: pid, dragTo: to)
  try throwIfInterfered()
  return [
    "from": [Int(from.x), Int(from.y)], "to": [Int(to.x), Int(to.y)],
    "method": "hid_activated", "activated": lastActivationOK,
    "interference": lastInterference as Any,
  ]
}

func matchesQuery(_ d: [String: Any], _ q: String) -> Bool {
  for key in ["title", "value", "desc", "placeholder", "role", "subrole", "path"] {
    if let s = d[key] as? String, s.lowercased().contains(q) { return true }
  }
  return false
}

func cmdFind(_ params: [String: Any]) throws -> [String: Any] {
  guard let query = (params["query"] as? String)?.lowercased(), !query.isEmpty else {
    throw HelperError("missing query")
  }
  var readParams = params
  readParams["max_elements"] = params["max_elements"] ?? 1500
  let result = try cmdRead(readParams)
  var out = result
  let elements = (result["elements"] as? [[String: Any]]) ?? []
  out["elements"] = elements.filter { matchesQuery($0, query) }
  out["texts"] = ((result["texts"] as? [String]) ?? []).filter {
    $0.lowercased().contains(query)
  }
  out["matched"] = (out["elements"] as? [[String: Any]])?.count ?? 0
  return out
}

func cmdWaitFor(_ params: [String: Any]) throws -> [String: Any] {
  guard let query = (params["query"] as? String)?.lowercased(), !query.isEmpty else {
    throw HelperError("missing query")
  }
  let timeoutMs = min((params["timeout_ms"] as? Int) ?? 5000, 20000)
  let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
  let gone = (params["gone"] as? Bool) ?? false
  while true {
    // "the app is not running yet" is the normal state at the start of a wait —
    // `open` then `wait_for` is the documented sequence — so keep waiting instead
    // of failing on it. Any other error is real and propagates immediately.
    var result: [String: Any]
    do {
      result = try cmdFind(params)
    } catch let e as HelperError where e.message.hasPrefix("no running application") {
      if Date() > deadline {
        throw HelperError(
          "wait_for timeout: the app never appeared within \(timeoutMs)ms (\(e.message))")
      }
      usleep(250_000)
      continue
    }
    let matched = (result["matched"] as? Int) ?? 0
    let textHits = ((result["texts"] as? [String]) ?? []).count
    let present = matched > 0 || textHits > 0
    if present != gone { return result }
    if Date() > deadline {
      throw HelperError(
        gone
          ? "wait_for timeout: \"\(query)\" still present after \(timeoutMs)ms"
          : "wait_for timeout: \"\(query)\" not found after \(timeoutMs)ms")
    }
    usleep(250_000)
  }
}

func cmdWaitStable(_ params: [String: Any]) throws -> [String: Any] {
  let timeoutMs = min((params["timeout_ms"] as? Int) ?? 15000, 120_000)
  let quietMs = (params["quiet_ms"] as? Int) ?? 1200
  let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
  var readParams = params
  readParams["diff"] = false
  var lastSig = ""
  var stableSince = Date()
  var polls = 0
  var result: [String: Any] = [:]
  while true {
    result = try cmdRead(readParams)
    polls += 1
    let els = (result["elements"] as? [[String: Any]]) ?? []
    let txt = (result["texts"] as? [String]) ?? []
    let sig = els.map(signature).sorted().joined(separator: "|") + "##"
      + txt.sorted().joined(separator: "|")
    if sig != lastSig {
      lastSig = sig
      stableSince = Date()
    } else if Date().timeIntervalSince(stableSince) * 1000 >= Double(quietMs) {
      result["stable"] = ["polls": polls, "quietMs": quietMs]
      return result
    }
    if Date() > deadline {
      result["stable"] = ["polls": polls, "timedOut": true]
      return result
    }
    usleep(400_000)
  }
}

func cmdClickAt(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  guard let x = params["x"] as? Double, let y = params["y"] as? Double else {
    throw HelperError("missing x/y")
  }
  let point = CGPoint(x: x, y: y)
  let clicks = max(1, min((params["clicks"] as? Int) ?? 1, 3))
  hidMouse(
    at: point, pid: app.processIdentifier, right: (params["button"] as? String) == "right",
    clickCount: clicks)
  try throwIfInterfered()
  return [
    "clicked": [Int(x), Int(y)], "clicks": clicks, "method": "hid_activated",
    "activated": lastActivationOK,
    "interference": lastInterference as Any,
  ]
}

func cmdScreenshot(_ params: [String: Any]) throws -> [String: Any] {
  guard CGPreflightScreenCaptureAccess() else {
    throw HelperError(
      "screen_recording_not_granted: screenshots need Screen Recording permission. "
        + "Everything else (read/click/type) works without it — prefer `read`.")
  }
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  guard
    let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
      as? [[String: Any]]
  else { throw HelperError("could not list windows") }
  guard
    let win = infos.first(where: {
      ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid)
        && (($0[kCGWindowLayer as String] as? Int) ?? 1) == 0
    }), let winId = win[kCGWindowNumber as String] as? Int
  else { throw HelperError("no on-screen window for pid \(pid)") }
  // capture via the system's own screencapture tool (it picks the right backend per OS)
  let path = NSTemporaryDirectory() + "agent-on-mac-\(Int(Date().timeIntervalSince1970)).png"
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  proc.arguments = ["-x", "-o", "-l", String(winId), path]
  try proc.run()
  proc.waitUntilExit()
  guard proc.terminationStatus == 0, FileManager.default.fileExists(atPath: path) else {
    throw HelperError("screencapture failed (exit \(proc.terminationStatus))")
  }
  var size: [Int] = []
  if let img = NSImage(contentsOfFile: path), let rep = img.representations.first {
    size = [rep.pixelsWide, rep.pixelsHigh]
  }
  return ["path": path, "width": size.first ?? 0, "height": size.count > 1 ? size[1] : 0]
}

// MARK: - main loop

func handle(_ cmd: String, _ params: [String: Any]) throws -> [String: Any] {
  switch cmd {
  case "health": return cmdHealth(params)
  case "apps": return cmdApps(params)
  case "read": return try cmdRead(params)
  case "menu": return try cmdMenu(params)
  case "click": return try cmdClick(params)
  case "set_value": return try cmdSetValue(params)
  case "type": return try cmdType(params)
  case "key": return try cmdKey(params)
  case "activate": return try cmdActivate(params)
  case "open": return try cmdOpen(params)
  case "quit": return try cmdQuit(params)
  case "windows": return try cmdWindows(params)
  case "scroll": return try cmdScroll(params)
  case "drag": return try cmdDrag(params)
  case "find": return try cmdFind(params)
  case "wait_for": return try cmdWaitFor(params)
  case "wait_stable": return try cmdWaitStable(params)
  case "click_at": return try cmdClickAt(params)
  case "screenshot": return try cmdScreenshot(params)
  default: throw HelperError("unknown command \"\(cmd)\"")
  }
}

func emit(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

setbuf(stdout, nil)
// AppKit APIs (NSWorkspace's live app list, openApplication callbacks) assume a
// serviced run loop. Keep the main thread on the run loop; read stdin on a thread.
let stdinThread = Thread {
  while let line = readLine(strippingNewline: true) {
    guard !line.isEmpty else { continue }
    guard let data = line.data(using: .utf8),
      let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let cmd = req["cmd"] as? String
    else {
      emit(["ok": false, "error": "bad request line"])
      continue
    }
    let id = req["id"] ?? NSNull()
    let params = (req["params"] as? [String: Any]) ?? [:]
    do {
      let result = try handle(cmd, params)
      emit(["id": id, "ok": true, "data": result])
    } catch let e as HelperError {
      emit(["id": id, "ok": false, "error": e.message])
    } catch {
      emit(["id": id, "ok": false, "error": "\(error)"])
    }
  }
  exit(0)  // stdin closed — parent is gone
}
stdinThread.stackSize = 4 << 20  // AX tree walks recurse; default thread stack is 512KB
stdinThread.start()
RunLoop.main.run()
