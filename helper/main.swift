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
import QuartzCore

let VERSION = "0.1.0"

let BROWSER_BUNDLES: Set<String> = [
  "com.google.Chrome", "com.google.Chrome.canary", "com.google.Chrome.beta",
  "org.chromium.Chromium", "com.apple.Safari", "org.mozilla.firefox",
  "com.microsoft.edgemac", "com.brave.Browser", "company.thebrowser.Browser",
  "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "com.duckduckgo.macos.browser",
]

// Text-input tier — apps that host a shell. Injecting keystrokes into a TERMINAL
// is arbitrary command execution that never passes the approval the agent's own
// shell/exec tool applies; that is the one input-injection risk the desktop
// channel adds. IDEs host a shell too (the integrated terminal), but they are NOT
// default-denied: people legitimately want the agent to type into their editor,
// and whether an app on THIS machine may be typed into is the user's call, not a
// hardcoded policy. So terminals are the ONLY built-in default deny; IDEs are just
// a named group (@ides) the user can opt into blocking, and browsers are never
// blocked. All of it is overridable both ways by the user's config file — see
// textInputRefused / the config.json read below. Membership is matched
// case-insensitively against bundle id AND localized name (some apps expose only
// one), so these sets are lowercased.
let TERMINAL_BUNDLES: Set<String> = [
  "com.apple.terminal", "com.googlecode.iterm2", "dev.warp.warp-stable",
  "com.mitchellh.ghostty", "io.alacritty", "net.kovidgoyal.kitty",
  "com.github.wez.wezterm", "org.tabby",
]
let TERMINAL_NAMES: Set<String> = [
  "terminal", "iterm2", "warp", "ghostty", "alacritty", "kitty", "wezterm", "tabby",
]
let IDE_BUNDLES: Set<String> = [
  "com.microsoft.vscode", "com.exafunction.windsurf", "dev.zed.zed",
]
let IDE_NAMES: Set<String> = [
  "visual studio code", "code", "webstorm", "intellij idea", "pycharm",
  "pycharm ce", "intellij idea ce", "zed",
]
// JetBrains ships every IDE under com.jetbrains.<product> (Toolbox installs append
// a suffix), so the family is matched by bundle-id prefix rather than enumerated.
let JETBRAINS_BUNDLE_PREFIX = "com.jetbrains."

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

  /// Ref-addressed commands never go through resolveApp, so this is the other
  /// half of the funnel — see enforceBoundaries. Throwing out of a lookup is what
  /// makes the gate unbypassable rather than merely usually-applied.
  ///
  /// The ELEMENT goes through too, not just its pid: whether a click is
  /// destructive is a property of the control's label, and this is the only place
  /// that has it. Passing it here keeps the gate at the one choke point instead of
  /// growing a second copy inside cmdClick.
  func lookup(_ ref: String) throws -> (AXUIElement, pid_t)? {
    guard let el = map[ref], let pid = pidOf[ref] else { return nil }
    noteAction(pid: pid)
    try enforceBoundaries(pid: pid, element: el)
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

// MARK: - what the agent is touching, and what it opened
//
// The menu bar panel answers three questions the per-window chip cannot: which
// apps am I driving, which ones did I open (so the user knows the window is not
// theirs), and what am I doing in each right now. The first is the lock table;
// the other two are recorded here, because nothing else in the process knew.

/// Apps this agent launched. A window the user did not open is exactly the kind
/// they cannot identify among twenty others, so it is worth saying so even when
/// the app is not locked.
var agentOpenedPids: Set<pid_t> = []

/// Last thing the agent did to an app, for the "what is it even doing" column.
var lastActionByPid: [pid_t: (verb: String, at: Date)] = [:]

/// Set by the dispatcher so the recorders below know which command is running.
var currentCommand = ""

/// The params of the command in flight, set by the same dispatcher. The
/// destructive gate needs them: `key` is destructive or not depending on the
/// COMBO (⌘⌫ moves to the trash, a bare ⌫ deletes a character), and the gate hangs
/// off target resolution, which is reached before the command function has parsed
/// anything. Same shape as currentCommand so there is one place to look.
var currentParams: [String: Any] = [:]

/// Commands grouped into something a person would recognize at a glance. The raw
/// command name is the wrong altitude here — "wait_stable" means nothing to the
/// person deciding whether to interrupt.
func actionVerb(_ cmd: String) -> String? {
  switch cmd {
  case "read", "find", "wait_for", "wait_stable", "windows", "menu", "screenshot": return "查看"
  case "click", "click_at": return "点击"
  case "type", "set_value", "type_shell": return "输入"
  case "key": return "按键"
  case "scroll": return "滚动"
  case "drag": return "拖拽"
  case "open": return "打开"
  case "quit": return "退出"
  case "activate": return "切到前台"
  default: return nil  // lock/unlock/health/apps aren't "doing something to an app"
  }
}

func noteAction(pid: pid_t) {
  guard let verb = actionVerb(currentCommand) else { return }
  lastActionByPid[pid] = (verb, Date())
}

func resolveApp(_ params: [String: Any]) throws -> NSRunningApplication {
  let app = try resolveAppUnrecorded(params)
  noteAction(pid: app.processIdentifier)  // every app-addressed command lands here
  try enforceBoundaries(pid: app.processIdentifier)  // ...and so passes the gate
  return app
}

func resolveAppUnrecorded(_ params: [String: Any]) throws -> NSRunningApplication {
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
  // Take only things that are actually windows. AXFocusedWindow and AXMainWindow
  // are NOT guaranteed to hold one: an app with no key window can answer both with
  // an element whose role is AXApplication, and walking that yields the menu bar
  // and a nested app element — an empty read for a window plainly full of
  // controls. (Measured: every read on this machine returned emitted=0 the moment
  // the fixture stopped being key, and `desktop_windows` listed one window titled
  // with the process name and no frame. Nothing about that says "wrong element",
  // which is what made it look like the accessibility grant had broken.)
  func add(_ w: AXUIElement) {
    // Reject the one thing that is definitely not a window — the application
    // element itself — rather than demanding exactly AXWindow. Sheets, drawers and
    // dialogs are legitimately window-like and do come back through these
    // attributes; a strict allow-list would silently drop them, which is the same
    // class of bug in the other direction.
    guard axString(w, kAXRoleAttribute as String) != (kAXApplicationRole as String) else { return }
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
    } else if let w = axAttr(axApp, kAXFocusedWindowAttribute as String),
      axString((w as! AXUIElement), kAXRoleAttribute as String) != (kAXApplicationRole as String)
    {
      // Same trap as allAXWindows: AXFocusedWindow is not always a window. Taking
      // it on faith made every read of an app with no key window come back empty.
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
  guard let (el, pid) = try refs.lookup(ref) else {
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
  withOverlaySuppressed(pid) {
    hidMouse(
      at: center, pid: pid, right: (params["button"] as? String) == "right",
      clickCount: max(1, min((params["clicks"] as? Int) ?? 1, 3)))
  }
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
    // our own overlay windows are not interference — they are hidden for the
    // duration of the click anyway, but the window list can lag by a frame
    if owner == Int(ProcessInfo.processInfo.processIdentifier) { continue }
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
        pointerStillAt(point, "just after the click")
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
  guard let (el, refPid) = try refs.lookup(ref) else {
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

/// desktop_type_shell — the ONE tool permitted to inject into a shell-capable
/// target (see SHELL_INJECTION_COMMANDS / guardTextInputAllowed). Same injection
/// as desktop_type, plus an optional `key` so a terminal can actually be driven
/// (type a line, then press Return) without a second, separately-permissioned
/// tool. It delegates to cmdType/cmdKey, which resolve the target and so pass
/// through the gate — with currentCommand == "type_shell", the gate permits
/// tier targets and refuses non-tier ones. set_value has no shell variant: it is
/// an AX value write, not a keystroke, and is not how a terminal is driven.
func cmdTypeShell(_ params: [String: Any]) throws -> [String: Any] {
  let hasText = params["text"] as? String != nil
  let hasKey = params["key"] as? String != nil
  guard hasText || hasKey else {
    throw HelperError("desktop_type_shell needs `text` to type and/or `key` to press")
  }
  var out: [String: Any] = [:]
  if hasText { out.merge(try cmdType(params)) { _, new in new } }
  if hasKey { out.merge(try cmdKey(params)) { _, new in new } }
  return out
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
  // stealing focus back is exactly what a takeover is meant to prevent
  app.activate()
  return ["activated": app.localizedName ?? "?"]
}

func cmdOpen(_ params: [String: Any]) throws -> [String: Any] {
  guard let name = params["app"] as? String else { throw HelperError("missing app") }
  // already running? just report it (activate only on request)
  if let existing = try? resolveApp(["app": name]) {
    if (params["activate"] as? Bool) == true {
      // same focus steal cmdActivate refuses during a takeover — refuse it here too
      existing.activate()
    }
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
  // The already-running path went through resolveApp and its consent gate; this
  // path just LAUNCHED something the user may never have agreed to let an agent
  // near, so ask now, before reporting success. On 拒绝 the app is left running
  // (quitting it could discard someone's unsaved state) but the agent learns
  // nothing about it and every further command is refused by the same gate.
  try guardAppConsent(app.processIdentifier)
  // remember that this window is ours, not the user's — see agentOpenedPids
  agentOpenedPids.insert(app.processIdentifier)
  noteAction(pid: app.processIdentifier)
  return ["app": appInfo(app), "alreadyRunning": false]
}

func cmdQuit(_ params: [String: Any]) throws -> [String: Any] {
  let app = try resolveApp(params)
  guard params["pid"] != nil || params["app"] != nil else {
    throw HelperError("refusing to quit the frontmost app implicitly; name it explicitly")
  }
  // the user took manual control precisely to stop the agent — quitting the app
  // out from under them is the worst thing that could still get through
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
    guard let (el, p) = try refs.lookup(ref) else {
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
  withOverlaySuppressed(pid) {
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
  // A ref carries the pid it came from. Without adopting it, a drag between two
  // refs with no explicit `app` is attributed to whatever happens to be frontmost
  // — so the takeover guard would check the wrong app and let the drag through,
  // and the wrong app's overlay would be hidden for it. (cmdScroll already takes
  // the pid from its ref; this is the same rule.)
  var pid = app.processIdentifier
  var refPid: pid_t? = nil
  func pointFrom(_ prefix: String) throws -> CGPoint {
    if let ref = params[prefix + "_ref"] as? String {
      guard let (el, p) = try refs.lookup(ref) else { throw HelperError("stale_ref: \(ref)") }
      refPid = p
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
  if params["app"] == nil, params["pid"] == nil, let p = refPid { pid = p }
  withOverlaySuppressed(pid) { hidMouse(at: from, pid: pid, dragTo: to) }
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
  withOverlaySuppressed(app.processIdentifier) {
    hidMouse(
      at: point, pid: app.processIdentifier, right: (params["button"] as? String) == "right",
      clickCount: clicks)
  }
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

// MARK: - takeover overlay + input guard
//
// "Lock" an app the agent is driving: draw a marching-ants overlay over its
// window so the user can see it is under agent control, physically intercept the
// user's mouse clicks on that window, and (optionally) suppress the user's
// keystrokes while that window is frontmost. A corner chip lets the user take
// manual control (agent actions then refuse until handed back) and give it back.
//
// Why this is safe to build on Accessibility alone (all measured on 14.5):
//   - the keyboard block is a SESSION CGEventTap; an AX-trusted process can create
//     a suppressing tap with no Input Monitoring grant.
//   - the agent's own keys go through CGEventPostToPid, which BYPASSES the session
//     tap entirely — so blocking the user never blocks the agent. (kbexp proof.)
//   - the mouse block is just a real window sitting over the target: the user's
//     hardware clicks land on it and do nothing. Agent HID clicks hide it first
//     (`suppress`), and agent AX actions never touch the screen at all.
// The block is a fence, not a cage: Cmd-Tab / Cmd-` / Cmd-Space always pass so the
// user is never trapped, and the on-screen chip is always clickable.

enum LockMode: String { case agent, user }

/// Both overlay windows are NON-ACTIVATING panels. A plain NSWindow would drag
/// the helper forward when clicked, which silently knocks the app the user is
/// looking at out of frontmost — and since the keyboard block is scoped to "the
/// locked app is in front", a single blocked click would have disabled the block.
/// `.nonactivatingPanel` lets the panel take the click without any activation.
final class ScrimWindow: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}
final class ChipWindow: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

/// The chip lives in a window that is never key and never activates its app, so
/// AppKit would otherwise swallow the user's first click as "bring this window
/// forward" and only act on the second. Taking first mouse makes one press do
/// what it looks like it does — measured: without this the hand-over landed a
/// whole interaction late.
final class FirstMouseButton: NSButton {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// The scrim's content view: absorbs the user's clicks (taking first mouse, so it
/// absorbs them even while this app is inactive) instead of letting them reach the
/// app underneath.
final class ScrimView: NSView {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with event: NSEvent) {}
  override func rightMouseDown(with event: NSEvent) {}
}

final class AppLock {
  let pid: pid_t
  let name: String
  var mode: LockMode = .agent
  var blockKeyboard: Bool
  var suppressed = false  // an agent HID op is in flight — keep the overlay hidden

  var scrim: ScrimWindow?
  var chip: ChipWindow?
  var tintLayer: CALayer?
  var borderLayer: CAShapeLayer?
  var chipButton: NSButton?
  var observer: AXObserver?
  var windowEl: AXUIElement?
  /// CGWindowID of the window we are covering, so the overlay can be ordered
  /// directly above THAT window instead of floating above everything.
  var targetWindowNumber: Int?

  init(pid: pid_t, name: String, blockKeyboard: Bool) {
    self.pid = pid
    self.name = name
    self.blockKeyboard = blockKeyboard
  }
}

// AX observer callback (C function pointer — no Swift capture; the AppLock rides
// in refcon). Window moved/resized -> reposition; destroyed -> unlock; the app's
// focused window changed -> re-target.
func axObserverCallback(
  _ observer: AXObserver, _ element: AXUIElement, _ notification: CFString,
  _ refcon: UnsafeMutableRawPointer?
) {
  guard let refcon = refcon else { return }
  let lock = Unmanaged<AppLock>.fromOpaque(refcon).takeUnretainedValue()
  let note = notification as String
  let pid = lock.pid
  // Unlocking and retargeting both mutate the very observer that is mid-callout
  // (unlock deallocates it along with the AppLock; retarget adds/removes its
  // notifications). Doing that while AX is still unwinding its own dispatch is a
  // use-after-free waiting to happen, so hop to the next run-loop turn. Look the
  // lock up again by pid there — it may be gone by then.
  if note == (kAXUIElementDestroyedNotification as String) {
    // The COVERED window went away, which is not the same as the app going away —
    // the agent's own flow closes windows (save-and-close, dismissing a dialog
    // that was the focused window). Dropping the whole lock there would silently
    // tear down the overlay and the block while the agent kept working, believing
    // the app was still locked. Retarget to whatever window remains; unlock only
    // when the app has none left.
    DispatchQueue.main.async {
      guard let l = overlays.locks[pid] else { return }
      overlays.retarget(l)
      if l.windowEl == nil { overlays.unlock(pid) }
    }
    return
  }
  if note == (kAXFocusedWindowChangedNotification as String) {
    DispatchQueue.main.async {
      if let l = overlays.locks[pid] { overlays.retarget(l) }
    }
    return
  }
  overlays.reposition(lock)  // reads geometry only — safe to do inline, and moves
}                            // arrive fast enough that a hop would visibly lag

final class OverlayManager: NSObject {
  var locks: [pid_t: AppLock] = [:]
  var frontPid: pid_t = -1
  private var tap: CFMachPort?
  private var tapSource: CFRunLoopSource?

  /// Re-asserts the overlay's place in the stacking order.
  ///
  /// `order(.above:)` places a window once; it is not a standing relationship.
  /// The covered window can rise above the overlay afterwards with no app switch
  /// and no AX notification we subscribe to — the app re-showing or raising its
  /// own window is enough. Two ways that bites, both measured: in agent mode the
  /// mouse block silently stops working while keys are still swallowed, and in
  /// user mode (where the scrim passes clicks through by design) the user's first
  /// click raises the window over the chip, so 交还 becomes unreachable and they
  /// can never hand control back. Cheap to prevent: re-order against the cached
  /// window id on a timer — no AX calls, no window-list scan.
  private var orderTimer: Timer?

  func start() {
    frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(frontChanged(_:)),
      name: NSWorkspace.didActivateApplicationNotification, object: nil)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(appTerminated(_:)),
      name: NSWorkspace.didTerminateApplicationNotification, object: nil)
  }

  /// Always running, not just while something is locked: it also carries the
  /// cross-agent duties (publishing what we manage, picking up commands other
  /// helpers address to us, and holding or claiming the panel), and those matter
  /// most exactly when this helper has nothing locked — that is when another
  /// agent's panel needs to know we are alive, or when the panel owner has died
  /// and somebody has to take over drawing it.
  private func syncOrderTimer() {
    guard orderTimer == nil else { return }
    orderTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in
      self?.tick()
    }
  }

  private var slowTickAt = Date.distantPast

  private func tick() {
    // Keep the fast path free of I/O. Re-ordering windows is pure memory; the
    // cross-agent bookkeeping is disk, and runs a quarter as often. This split is
    // kept because putting all of it on the 0.4s tick made the takeover suite
    // flaky (three assertions, one of them a control case) — timing, not a broken
    // block; the tap itself now lives on another thread and is not what was at
    // risk. Cheap to keep, and a busy run loop still makes overlays lag.
    reassertOrder()
    // Doubles as the liveness heartbeat the tap thread checks: while this keeps
    // running the snapshot stays fresh, and if main ever wedges it goes stale and
    // the block releases on its own.
    publishBlockSnapshot()
    guard Date().timeIntervalSince(slowTickAt) >= 1.6 else { return }
    slowTickAt = Date()
    shared.drainInbox()
    shared.publish()
    shared.refreshOwnership()
    statusBar.refreshTitle()
  }

  private func reassertOrder() {
    // Reap locks whose app is gone. Neither notification is dependable here: the
    // AX "window destroyed" callback is sent BY the target process, so a killed
    // app never sends it, and the workspace termination notice can be missed.
    // Polling liveness on a timer that is already running costs nothing and makes
    // "the lock outlives the app" impossible — an orphaned overlay with a live
    // keyboard tap is the failure mode worth spending a poll on.
    for pid in locks.keys where NSRunningApplication(processIdentifier: pid)?.isTerminated ?? true {
      unlock(pid)
    }
    for (_, l) in locks {
      guard !l.suppressed, let num = l.targetWindowNumber, let scrim = l.scrim, scrim.isVisible
      else { continue }
      scrim.order(.above, relativeTo: num)
      if let chip = l.chip, chip.parent !== scrim { scrim.addChildWindow(chip, ordered: .above) }
    }
  }

  @objc func frontChanged(_ n: Notification) {
    let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
    frontPid = app?.processIdentifier ?? -1
    for (_, l) in locks { applyVisibility(l) }
    publishBlockSnapshot()  // scoping changed: a different app is in front now
  }

  @objc func appTerminated(_ n: Notification) {
    let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
    if let pid = app?.processIdentifier, locks[pid] != nil { unlock(pid) }
  }

  // ---- public API (always called on the main thread via onMain) ----

  @discardableResult
  func lock(pid: pid_t, name: String, blockKeyboard: Bool) -> LockMode {
    if let existing = locks[pid] {
      existing.blockKeyboard = blockKeyboard
      existing.mode = .agent  // re-asserting a lock reclaims control from the user
      applyVisibility(existing)
      updateTap()
      return existing.mode
    }
    let l = AppLock(pid: pid, name: name, blockKeyboard: blockKeyboard)
    locks[pid] = l
    installObserver(l)
    applyVisibility(l)
    updateTap()
    return l.mode
  }

  func unlock(_ pid: pid_t) {
    shared.releaseApp(pid)  // give up custody so another agent can take the app
    guard let l = locks.removeValue(forKey: pid) else { return }
    if let obs = l.observer {
      CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
    }
    l.scrim?.orderOut(nil)
    l.chip?.orderOut(nil)
    updateTap()
  }

  func status() -> [[String: Any]] {
    locks.values.map { l in
      var d: [String: Any] = [
        "pid": l.pid, "name": l.name, "mode": l.mode.rawValue,
        "keyboard": l.blockKeyboard, "frontmost": l.pid == frontPid,
      ]
      // Where the overlay actually is on screen, in the same top-left coordinate
      // frame as click_at: `chip` so the agent can tell the user where to press,
      // `scrim` so "is the window really covered" is checkable rather than assumed.
      let zeroScreen =
        NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main
      let H = zeroScreen?.frame.height ?? 0
      func axFrame(_ w: NSWindow?) -> [Int]? {
        guard let w = w, w.isVisible else { return nil }
        let f = w.frame
        return [Int(f.minX), Int(H - f.maxY), Int(f.width), Int(f.height)]
      }
      if let c = axFrame(l.chip) { d["chip"] = c }
      if let s = axFrame(l.scrim) { d["scrim"] = s }
      if let a = lastActionByPid[l.pid] {
        d["doing"] = a.verb
        d["secondsAgo"] = Int(Date().timeIntervalSince(a.at))
      }
      d["openedByAgent"] = agentOpenedPids.contains(l.pid)
      return d
    }
  }

  func isUserControlled(_ pid: pid_t) -> Bool { locks[pid]?.mode == .user }

  /// Hide a lock's overlay for the duration of `body` — used around agent HID
  /// injection so the agent's own click does not land on the scrim.
  func setSuppressed(_ pid: pid_t, _ on: Bool) {
    guard let l = locks[pid] else { return }
    l.suppressed = on
    applyVisibility(l)
  }

  // ---- window tracking ----

  func installObserver(_ l: AppLock) {
    var obs: AXObserver?
    if AXObserverCreate(l.pid, axObserverCallback, &obs) == .success, let obs = obs {
      l.observer = obs
      CFRunLoopAddSource(
        CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
      let axApp = AXUIElementCreateApplication(l.pid)
      AXUIElementSetMessagingTimeout(axApp, 1.0)
      let ctx = Unmanaged.passUnretained(l).toOpaque()
      AXObserverAddNotification(obs, axApp, kAXFocusedWindowChangedNotification as CFString, ctx)
    }
    // Always retarget, even with no observer: without it the lock would have no
    // window at all, so nothing would be drawn and the user would get an
    // invisible lock. Losing live tracking is survivable; being invisible is not.
    retarget(l)
  }

  /// (Re)point the overlay at the app's current focused/main window.
  func retarget(_ l: AppLock) {
    let axApp = AXUIElementCreateApplication(l.pid)
    AXUIElementSetMessagingTimeout(axApp, 1.0)
    let win = allAXWindows(axApp).first
    if let obs = l.observer, let prev = l.windowEl {
      AXObserverRemoveNotification(obs, prev, kAXMovedNotification as CFString)
      AXObserverRemoveNotification(obs, prev, kAXResizedNotification as CFString)
      AXObserverRemoveNotification(obs, prev, kAXUIElementDestroyedNotification as CFString)
    }
    // Geometry reads on this element happen on the MAIN thread (observer
    // callbacks, activation changes). At the default 6s-per-attribute timeout a
    // hung app would freeze the overlay — including the code paths that hide it
    // and the chip that dismisses it. Keep it short.
    if let w = win { AXUIElementSetMessagingTimeout(w, 1.0) }
    l.windowEl = win
    if let obs = l.observer, let w = win {
      let ctx = Unmanaged.passUnretained(l).toOpaque()
      AXObserverAddNotification(obs, w, kAXMovedNotification as CFString, ctx)
      AXObserverAddNotification(obs, w, kAXResizedNotification as CFString, ctx)
      AXObserverAddNotification(obs, w, kAXUIElementDestroyedNotification as CFString, ctx)
    }
    applyVisibility(l)
  }

  func targetCocoaFrame(_ l: AppLock) -> CGRect? {
    guard let w = l.windowEl, let p = axPoint(w, kAXPositionAttribute as String),
      let s = axSize(w, kAXSizeAttribute as String), s.width > 1, s.height > 1
    else { return nil }
    // AX is top-left origin, y-down; Cocoa is bottom-left, y-up. The flip constant
    // is the height of the screen at global origin (the one carrying the menu bar).
    let zeroScreen =
      NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main
    let H = zeroScreen?.frame.height ?? 0
    return CGRect(x: p.x, y: H - p.y - s.height, width: s.width, height: s.height)
  }

  func reposition(_ l: AppLock) {
    guard let frame = targetCocoaFrame(l) else { return }
    l.scrim?.setFrame(frame, display: true)
    if let tint = l.tintLayer, let border = l.borderLayer, let content = l.scrim?.contentView {
      tint.frame = content.bounds
      let inset = content.bounds.insetBy(dx: 2, dy: 2)
      border.frame = content.bounds
      border.path = CGPath(roundedRect: inset, cornerWidth: 10, cornerHeight: 10, transform: nil)
    }
    if let chip = l.chip {
      let cw: CGFloat = 132, ch: CGFloat = 34
      chip.setFrame(
        CGRect(x: frame.maxX - cw - 12, y: frame.maxY - ch - 12, width: cw, height: ch),
        display: true)
    }
  }

  // ---- visibility / styling ----

  /// The CGWindowID of the locked app's covered window, if that window is on
  /// screen right now. A window that is minimized, hidden, or on another Space is
  /// absent from the on-screen list — which is exactly when the overlay must not
  /// be drawn, so one lookup answers both "where do we sit in the z-order" and
  /// "should we be visible at all".
  func onscreenTargetWindow(_ l: AppLock) -> Int? {
    // AX positions and CGWindowList bounds are both global, top-left origin, so
    // they compare directly — no screen-height flip, and nothing to get wrong on
    // a second display.
    guard let el = l.windowEl, let pos = axPoint(el, kAXPositionAttribute as String),
      let size = axSize(el, kAXSizeAttribute as String),
      let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
        as? [[String: Any]]
    else { return nil }
    for w in infos {
      guard ((w[kCGWindowLayer as String] as? Int) ?? 1) == 0,
        (w[kCGWindowOwnerPID as String] as? Int) == Int(l.pid),
        let b = w[kCGWindowBounds as String] as? [String: CGFloat]
      else { continue }
      // Match on the full frame, not just pid or origin. This lookup answers two
      // questions at once — where to sit in the z-order, and whether the covered
      // window is on screen at all — so a same-origin sibling matching while the
      // real window is minimized would draw the overlay over the wrong thing.
      if abs((b["X"] ?? 0) - pos.x) < 3, abs((b["Y"] ?? 0) - pos.y) < 3,
        abs((b["Width"] ?? 0) - size.width) < 3, abs((b["Height"] ?? 0) - size.height) < 3
      {
        return w[kCGWindowNumber as String] as? Int
      }
    }
    return nil
  }

  func applyVisibility(_ l: AppLock) {
    // Ordered directly above the covered window rather than floated above the
    // whole screen: a locked BACKGROUND window still shows its marching ants and
    // still eats the user's clicks, while whatever app the user is actually using
    // stays on top of the overlay. (Floating panels are always frontmost — that
    // would paint over the user's work whenever the agent drives something behind.)
    // Both must be readable: the window number says where to sit in the z-order
    // and whether the window is on screen at all, the frame says where to draw.
    // Without the frame the panels would keep their construction rects and appear
    // as a stray box at the screen origin, so hiding is the only honest option.
    let target = l.suppressed ? nil : onscreenTargetWindow(l)
    guard let targetNum = target, targetCocoaFrame(l) != nil else {
      l.scrim?.orderOut(nil)
      l.chip?.orderOut(nil)
      return
    }
    l.targetWindowNumber = targetNum
    ensureWindows(l)
    styleForMode(l)
    reposition(l)
    l.scrim?.order(.above, relativeTo: targetNum)
    // The chip is a CHILD of the scrim, not a sibling ordered above it: clicking
    // the scrim makes AppKit raise it to the front of this app's windows, which
    // buried a sibling chip and ate the user's very next click — the one reaching
    // for 接管, right after they discovered the app was blocked. (Measured and
    // reproducible; re-ordering from the click handler was too late.) A child
    // window is kept above its parent by AppKit through every raise and move.
    if let scrim = l.scrim, let chip = l.chip, chip.parent !== scrim {
      scrim.addChildWindow(chip, ordered: .above)
      reposition(l)  // attaching a child moves it with the parent; re-place it
    }
  }

  func styleForMode(_ l: AppLock) {
    let agent = l.mode == .agent
    l.scrim?.ignoresMouseEvents = !agent  // agent: block clicks; user: pass through
    l.tintLayer?.isHidden = !agent
    let color: CGColor =
      agent
      ? NSColor.systemPurple.withAlphaComponent(0.95).cgColor
      : NSColor.systemGreen.withAlphaComponent(0.9).cgColor
    l.borderLayer?.strokeColor = color
    l.chipButton?.title = agent ? "  ⏸  接管 / Take over  " : "  ▶  交还 / Give back  "
    l.chipButton?.contentTintColor = agent ? .white : .white
    l.chip?.backgroundColor =
      agent
      ? NSColor.systemPurple.withAlphaComponent(0.92) : NSColor.systemGreen.withAlphaComponent(0.92)
  }

  func ensureWindows(_ l: AppLock) {
    if l.scrim == nil {
      let scrim = ScrimWindow(
        contentRect: NSRect(x: 0, y: 0, width: 100, height: 100),
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      scrim.isFloatingPanel = false  // floating means "always frontmost" — see applyVisibility
      scrim.becomesKeyOnlyIfNeeded = true
      scrim.isOpaque = false
      scrim.backgroundColor = .clear
      scrim.level = .normal
      scrim.hasShadow = false
      scrim.collectionBehavior = [.stationary, .fullScreenAuxiliary, .ignoresCycle]
      let v = ScrimView(frame: scrim.contentView!.bounds)
      v.wantsLayer = true
      let tint = CALayer()
      tint.backgroundColor = NSColor.systemPurple.withAlphaComponent(0.10).cgColor
      v.layer?.addSublayer(tint)
      let border = CAShapeLayer()
      border.fillColor = NSColor.clear.cgColor
      border.lineWidth = 3
      border.lineDashPattern = [10, 7]
      v.layer?.addSublayer(border)
      let march = CABasicAnimation(keyPath: "lineDashPhase")
      march.fromValue = 0
      march.toValue = 17  // one dash+gap period, so the loop is seamless
      march.duration = 0.6
      march.repeatCount = .infinity
      border.add(march, forKey: "march")
      scrim.contentView = v
      l.scrim = scrim
      l.tintLayer = tint
      l.borderLayer = border
    }
    if l.chip == nil {
      let chip = ChipWindow(
        contentRect: NSRect(x: 0, y: 0, width: 132, height: 34),
        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      chip.isFloatingPanel = false
      chip.becomesKeyOnlyIfNeeded = true
      chip.isOpaque = false
      chip.level = .normal
      chip.hasShadow = true
      chip.collectionBehavior = [.stationary, .fullScreenAuxiliary, .ignoresCycle]
      chip.isMovableByWindowBackground = false
      let btn = FirstMouseButton(frame: chip.contentView!.bounds)
      btn.isBordered = false
      btn.bezelStyle = .regularSquare
      btn.font = .systemFont(ofSize: 12, weight: .semibold)
      btn.target = self
      btn.action = #selector(chipTapped(_:))
      btn.tag = Int(l.pid)
      btn.wantsLayer = true
      btn.layer?.cornerRadius = 8
      chip.contentView?.wantsLayer = true
      chip.contentView?.layer?.cornerRadius = 8
      chip.contentView?.addSubview(btn)
      l.chip = chip
      l.chipButton = btn
    }
  }

  @objc func chipTapped(_ sender: NSButton) {
    guard let l = locks[pid_t(sender.tag)] else { return }
    l.mode = (l.mode == .agent) ? .user : .agent
    applyVisibility(l)
    updateTap()
  }

  // ---- keyboard tap ----

  /// Whether keys are ACTUALLY being intercepted. A tap that exists but has been
  /// disabled by the system (we deliberately do not re-arm the user-input case)
  /// blocks nothing, and reporting it as active would be exactly the false claim
  /// this is here to avoid.
  var keyboardBlockActive: Bool {
    guard let t = tap else { return false }
    return CGEvent.tapIsEnabled(tap: t)
  }

  func updateTap() {
    syncOrderTimer()  // same lifecycle: both run only while something is locked
    publishBlockSnapshot()
    shared.persistLocks()  // survive this process being reaped — see persistLocks
    statusBar.refreshTitle()  // the badge is the at-a-glance answer; keep it true
    let wantTap = locks.values.contains { $0.blockKeyboard }
    if wantTap && tap == nil { installTap() }
    if !wantTap && tap != nil { removeTap() }
  }

  // The tap lives on its OWN thread and run loop, never the main one.
  //
  // Honest account of why, because the obvious story is not the true one. Putting
  // the cross-agent bookkeeping (a directory scan, some JSON, process-liveness
  // checks) on the same 0.4s main-thread timer made three block assertions go red.
  // The tempting diagnosis — "macOS disabled the slow tap and keys leaked" — was
  // tested afterwards and is NOT what happened: with the tap back on the main run
  // loop, deliberate stalls and sustained churn did not let a single key through,
  // and tapIsEnabled never went false. One of the three failures was a CONTROL
  // case (a key that should have landed did not), which is the signature of test
  // timing disturbed by a slow main thread, not of a hole in the block.
  //
  // So this move is a precaution, not a repair: it makes input handling's latency
  // independent of whatever AppKit is doing, so that class of interference cannot
  // reach the tap at all. What it DID fix is measurable and separate — see the
  // staleness rule in shouldSuppressKey, and test/tapstall.mjs, which fails on a
  // pre-move build precisely there.
  private var tapThread: Thread?
  private var tapRunLoop: CFRunLoop?

  private func installTap() {
    let mask =
      (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)
    guard
      let t = CGEvent.tapCreate(
        tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
        eventsOfInterest: CGEventMask(mask), callback: keyTapCallback, userInfo: nil)
    else { return }
    tap = t
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, t, 0)
    tapSource = source
    let ready = DispatchSemaphore(value: 0)
    let thread = Thread { [weak self] in
      let loop = CFRunLoopGetCurrent()
      self?.tapRunLoop = loop
      CFRunLoopAddSource(loop, source, .commonModes)
      CGEvent.tapEnable(tap: t, enable: true)
      ready.signal()
      // A run loop with only a mach port source still needs something to keep it
      // alive between events; run it in a loop rather than trusting it not to exit.
      while !(Thread.current.isCancelled) {
        CFRunLoopRunInMode(.defaultMode, 0.25, false)
      }
    }
    thread.name = "agent-on-mac.keytap"
    thread.qualityOfService = .userInteractive
    tapThread = thread
    thread.start()
    _ = ready.wait(timeout: .now() + 1.0)
  }

  private func removeTap() {
    tapThread?.cancel()
    if let loop = tapRunLoop, let s = tapSource {
      CFRunLoopRemoveSource(loop, s, .commonModes)
      CFRunLoopWakeUp(loop)
    }
    if let t = tap {
      CGEvent.tapEnable(tap: t, enable: false)
      CFMachPortInvalidate(t)
    }
    tap = nil
    tapSource = nil
    tapThread = nil
    tapRunLoop = nil
  }

  func reenableTap() {
    if let t = tap { CGEvent.tapEnable(tap: t, enable: true) }
  }

  /// What the tap thread is allowed to know. It must not touch `locks`, AppKit,
  /// or anything else main-thread-owned, so the decision is reduced to a tiny
  /// value published by main under a lock.
  struct BlockSnapshot {
    var blockedPid: pid_t = -1  // the app whose keys to swallow, or -1 for none
    var at = Date.distantPast
  }
  private var snapshot = BlockSnapshot()
  private let snapshotLock = NSLock()

  /// Recomputed on main whenever anything that feeds the decision changes.
  func publishBlockSnapshot() {
    var snap = BlockSnapshot(blockedPid: -1, at: Date())
    if let l = locks[frontPid], l.mode == .agent, l.blockKeyboard,
      // Never swallow input without showing the way to stop it. If the chip is
      // not on screen — no window, minimised, another Space, or the overlay
      // failed to draw — the user would face a dead keyboard with no visible
      // cause and no button to press.
      l.chip?.isVisible == true
    {
      snap.blockedPid = l.pid
    }
    snapshotLock.lock()
    snapshot = snap
    snapshotLock.unlock()
  }

  /// Should this key event be suppressed? Runs on the tap thread, so it reads the
  /// published snapshot and nothing else — no AppKit, no locks dictionary.
  func shouldSuppressKey(_ event: CGEvent) -> Bool {
    snapshotLock.lock()
    let snap = snapshot
    snapshotLock.unlock()
    guard snap.blockedPid != -1 else { return false }
    // FAIL OPEN on a stale snapshot. It goes stale only when main has stopped
    // republishing it — a wedged or beachballed helper — and in that state the
    // honest thing is to give the keyboard back rather than hold it hostage on
    // the strength of what was true seconds ago. Blocking is the privilege of a
    // process that is still demonstrably alive.
    //
    // This is the one behaviour here with a demonstrated before/after: on a build
    // without it, a helper wedged for 4.5s kept swallowing the user's keys for the
    // whole stall (test/tapstall.mjs fails exactly on that assertion). That is the
    // real hostage case, and it is what these changes actually fixed.
    guard Date().timeIntervalSince(snap.at) < 2.0 else { return false }
    let keycode = event.getIntegerValueField(.keyboardEventKeycode)
    // Escape always passes: Cmd-Option-Esc is the OS's own Force Quit, and plain
    // Escape dismisses a sheet. Removing the emergency exit is how a fence becomes
    // a cage — and it would be removed exactly when the user most wants it.
    if keycode == 53 { return false }
    if event.flags.contains(.maskCommand) {
      // tab / ` / space — app switcher, window switcher, Spotlight
      if keycode == 48 || keycode == 50 || keycode == 49 { return false }
    }
    return true
  }
}

let overlays = OverlayManager()

// Tap callback: top-level C function (references the `overlays` singleton, no
// captured context). Fast path only — no AX calls, which would deadlock the tap.
func keyTapCallback(
  _ proxy: CGEventTapProxy, _ type: CGEventType, _ event: CGEvent,
  _ refcon: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
  // Re-arm only after a timeout — that is the system telling us we were too slow,
  // and dropping the block silently would be worse than retrying. A tap disabled
  // by user input is the system's own release valve; fighting it is how a stuck
  // tap turns into a stuck keyboard.
  if type == .tapDisabledByTimeout {
    overlays.reenableTap()
    return Unmanaged.passUnretained(event)
  }
  if type == .tapDisabledByUserInput { return Unmanaged.passUnretained(event) }
  if (type == .keyDown || type == .keyUp) && overlays.shouldSuppressKey(event) {
    return nil  // swallow the user's keystroke
  }
  return Unmanaged.passUnretained(event)
}

/// Refuse an agent action when the user has taken manual control of that app.
/// Refuse to touch an app another agent has taken custody of.
///
/// Reads stay free — looking at a window harms nothing, and refusing them would
/// make it impossible to even find out what is going on. Only changes are refused.
func guardNotOtherAgentsApp(_ pid: pid_t) throws {
  guard let other = onMain({ shared.custodian(of: pid) }) else { return }
  throw HelperError(
    "custody_conflict: \(other.name) is under another agent's custody — "
      + "\(other.origin), conversation \"\(other.conversation)\" "
      + "(it is \(other.state == "user" ? "paused by the user there" : "being driven there now")). "
      + "Two agents driving one window fight over focus and undo each other. "
      + "Wait for it to finish, pick a different app, or ask the user to release it "
      + "from the menu bar panel.")
}

func guardNotUserControlled(_ pid: pid_t) throws {
  if onMain({ overlays.isUserControlled(pid) }) {
    throw HelperError(
      "takeover_by_user: the user pressed 接管/Take over on this app (pid \(pid)); agent "
        + "actions are paused. This is a person deciding to drive, not an obstacle to route "
        + "around: do not unlock, do not re-lock, and do not switch to another window to do "
        + "the same work. Wait, and tell them you are waiting — they hand it back with 交还 "
        + "on the window or in the menu bar panel. If they tell you IN CHAT to carry on, "
        + "desktop_lock with reclaim:true is the one way back, and only then.")
  }
}

/// Commands that change something. Reads are deliberately excluded: refusing to
/// let an agent LOOK at a window it does not control would leave it unable to
/// find out what is going on, and looking harms nothing.
let MUTATING_COMMANDS: Set<String> = [
  "click", "click_at", "set_value", "type", "key", "type_shell", "scroll", "drag",
  "open", "quit", "activate",
]

// MARK: - text-input tier gate
//
// The three commands that inject text or keys. Everything else — read, find,
// click, click_at, scroll, drag, menu, windows, activate, open, screenshot, quit
// — is deliberately NOT subject to this gate: observation and plain interaction
// are not the risk; injecting shell commands is.
let INPUT_INJECTION_COMMANDS: Set<String> = ["type", "key", "set_value"]

func parseCsvList(_ s: String?) -> [String] {
  (s ?? "").split(separator: ",").map {
    $0.trimmingCharacters(in: .whitespaces).lowercased()
  }.filter { !$0.isEmpty }
}

// Env hooks, read once (the env is fixed for the helper's lifetime).
//   _TEXT_INPUT_BLOCK / _ALLOW  add entries at the SAME precedence as the config
//                               file's block/allow (exact tokens or @group aliases)
//   _TERMINALS_EXTRA / _IDES_EXTRA  extend built-in @terminals/@ides membership,
//                               so a terminal/IDE the built-in list doesn't know —
//                               or a test fixture standing in for one — classifies
//                               correctly. These are primarily test/automation hooks.
let ENV_TEXT_INPUT_BLOCK = parseCsvList(ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEXT_INPUT_BLOCK"])
let ENV_TEXT_INPUT_ALLOW = parseCsvList(ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEXT_INPUT_ALLOW"])
let ENV_TERMINALS_EXTRA = parseCsvList(ProcessInfo.processInfo.environment["AGENT_ON_MAC_TERMINALS_EXTRA"])
let ENV_IDES_EXTRA = parseCsvList(ProcessInfo.processInfo.environment["AGENT_ON_MAC_IDES_EXTRA"])

/// Built-in @terminals membership (plus the env extension). bid/nm are lowercased.
func isTerminalApp(_ bid: String, _ nm: String) -> Bool {
  if !bid.isEmpty && (TERMINAL_BUNDLES.contains(bid) || ENV_TERMINALS_EXTRA.contains(bid)) { return true }
  if !nm.isEmpty && (TERMINAL_NAMES.contains(nm) || ENV_TERMINALS_EXTRA.contains(nm)) { return true }
  return false
}

/// Built-in @ides membership (plus the JetBrains prefix and the env extension).
func isIDEApp(_ bid: String, _ nm: String) -> Bool {
  if !bid.isEmpty
    && (IDE_BUNDLES.contains(bid) || bid.hasPrefix(JETBRAINS_BUNDLE_PREFIX) || ENV_IDES_EXTRA.contains(bid))
  {
    return true
  }
  if !nm.isEmpty && (IDE_NAMES.contains(nm) || ENV_IDES_EXTRA.contains(nm)) { return true }
  return false
}

/// The user's hand-edited policy from <stateDir>/config.json:
///   { "textInput": { "allow": ["Warp", "com.x.y"], "block": ["ZCode", "@ides"] } }
/// Missing, unreadable, or MALFORMED → ([], []): fall back to built-in defaults,
/// silently. Never crash, never block everything. Returns lowercased entry lists.
/// Read fresh each call so the user's hand-edit takes effect without a restart;
/// this runs only on type/key/set_value, so the read cost is negligible.
func configTextInputLists() -> (block: [String], allow: [String]) {
  guard let data = try? Data(contentsOf: configFileURL()) else { return ([], []) }
  guard
    let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
    let ti = root["textInput"] as? [String: Any]
  else { return ([], []) }
  func list(_ key: String) -> [String] {
    ((ti[key] as? [Any]) ?? []).compactMap {
      ($0 as? String)?.trimmingCharacters(in: .whitespaces).lowercased()
    }.filter { !$0.isEmpty }
  }
  return (list("block"), list("allow"))
}

func entryIsGroupAlias(_ e: String) -> Bool { e.hasPrefix("@") }

func groupAliasMatches(_ alias: String, _ bid: String, _ nm: String) -> Bool {
  switch alias {
  case "@terminals": return isTerminalApp(bid, nm)
  case "@ides": return isIDEApp(bid, nm)
  default: return false  // unknown alias: ignored, not an error
  }
}

/// Is text injection into this app refused? Precedence — FIRST match wins, and
/// this exact order is the contract (block beats allow at equal specificity, so
/// the failure is closed; exact beats @group, so a user can carve one app out of
/// a blocked group):
///   a. exact entry in `block`      -> refuse
///   b. exact entry in `allow`      -> permit
///   c. @group alias in `block`     -> refuse
///   d. @group alias in `allow`     -> permit
///   e. built-in @terminals member  -> refuse   (the ONLY built-in default deny)
///   f. otherwise                   -> permit
/// Env entries sit at the same precedence as the config file's, merged in.
func textInputRefused(_ bid: String, _ nm: String) -> Bool {
  let cfg = configTextInputLists()
  let block = cfg.block + ENV_TEXT_INPUT_BLOCK
  let allow = cfg.allow + ENV_TEXT_INPUT_ALLOW
  func exactHit(_ list: [String]) -> Bool {
    list.contains { !entryIsGroupAlias($0) && ($0 == bid || $0 == nm) }
  }
  func groupHit(_ list: [String]) -> Bool {
    list.contains { entryIsGroupAlias($0) && groupAliasMatches($0, bid, nm) }
  }
  if exactHit(block) { return true }   // a
  if exactHit(allow) { return false }  // b
  if groupHit(block) { return true }   // c
  if groupHit(allow) { return false }  // d
  if isTerminalApp(bid, nm) { return true }  // e — the built-in default deny
  return false  // f
}

/// The dangerous capability — injecting into a shell-capable target — lives
/// behind its OWN tool name, desktop_type_shell (cmd "type_shell"), so the HOST's
/// permission system (which matches rules on TOOL NAME) can prompt for "type into
/// a shell" independently of ordinary typing. It is deliberately a separate tool,
/// not a flag or parameter: a flag is invisible to a name-based gate, and a user
/// who approved desktop_type was thinking "fill in my form", not "run commands in
/// my terminal". Only WE know the target app, so only we can split the two.
let SHELL_INJECTION_COMMANDS: Set<String> = ["type_shell"]

/// The text-input tier gate, both directions. The error IS the UX (it is what the
/// agent sees and what the host may surface), so each names the app, the reason,
/// and the correct path forward:
///   - ordinary type/key/set_value on a shell-tier target -> refuse, and point at
///     desktop_type_shell (and at the config allow list for the user).
///   - type_shell on a NON-tier target -> refuse: it is not a general-purpose
///     alias, or the agent could route everything through the less-restricted name.
func guardTextInputAllowed(_ pid: pid_t) throws {
  let ordinary = INPUT_INJECTION_COMMANDS.contains(currentCommand)
  let shell = SHELL_INJECTION_COMMANDS.contains(currentCommand)
  guard ordinary || shell else { return }
  guard let app = NSRunningApplication(processIdentifier: pid) else { return }
  let bid = (app.bundleIdentifier ?? "").lowercased()
  let nm = (app.localizedName ?? "").lowercased()
  let refused = textInputRefused(bid, nm)
  let who = app.localizedName ?? app.bundleIdentifier ?? "this app"
  if ordinary && refused {
    let token = app.localizedName ?? app.bundleIdentifier ?? "the app"
    throw HelperError(
      "blocked_shell_input: \"\(who)\" is a terminal/shell-capable app, so text injection "
        + "(type / key / set_value) is refused here — typing into it runs shell commands with "
        + "the user's full privileges, bypassing the approval your own shell/exec tool applies. "
        + "Do NOT work around this refusal by other means. If you genuinely need to drive this "
        + "terminal's UI, use the desktop_type_shell tool — the host permission-prompts for it "
        + "separately, for exactly this reason; to RUN a command, prefer your own shell/Bash tool. "
        + "Reading, clicking, scrolling, menus and screenshots still work here. To make ORDINARY "
        + "typing into this app work on this machine, the USER (not the agent — the agent cannot "
        + "edit this file) adds it to the allow list in \(configFileURL().path):  "
        + "{\"textInput\":{\"allow\":[\"\(token)\"]}}  — matched against app name or bundle id, "
        + "case-insensitive. Precedence: an exact allow beats a @group block (e.g. \"@ides\"); an "
        + "exact block beats an exact allow.")
  }
  if shell && !refused {
    throw HelperError(
      "not_shell_target: \"\(who)\" is not a terminal/shell-capable target, so desktop_type_shell "
        + "is refused — it exists ONLY for terminals and apps the user has blocked (block/@ides), so "
        + "the host can permission that dangerous capability on its own. Use the ordinary "
        + "desktop_type / desktop_key / desktop_set_value for this app.")
  }
}

// MARK: - destructive operations: a human confirms, the agent cannot self-approve
//
// Some operations cannot be undone by looking again: quitting an app, moving
// files to the trash, pressing a button labelled 删除. For those a HUMAN answers
// 拒绝 / 允许一次 / 本会话允许, and there is no path by which the agent can answer
// for them — the panel is drawn by this process, the answer is a real mouse click
// on it, and the only non-UI channel is an env-gated test seam that no desktop_*
// command can read or write (same shape as the AGENT_ON_MAC_TEST_HOOKS stall hook).
//
// SCOPE — read this before trusting it with anything:
//
//   Label matching is BEST-EFFORT and is NOT a security guarantee. It reads the
//   control's own title/description, which is all we have. A button labelled
//   「确定」 that deletes a document is not caught; neither is a coordinate click
//   (desktop_click_at has no label to read), nor a delete performed by a script
//   the agent typed somewhere else. This is a SPEED BUMP on the most common
//   irreversible actions, not a fence. Anything that must be un-bypassable
//   belongs in the app or the filesystem, not here. No comment, error string or
//   tool description in this project may imply otherwise.
//
// The one part that IS a hard guarantee is the direction of consent: nothing the
// agent can send over the MCP surface answers a prompt, and a timeout counts as
// 拒绝 rather than as approval.

enum DestructiveMode: String { case ask, allow, deny }
enum ConfirmOutcome: String { case deny, once, session, forever, timeout }
/// What a confirmation is ABOUT decides its wording, its buttons, and which test
/// seam answers it. Destructive prompts have no 永久允许 on purpose — "always
/// delete without asking" is a config-file decision, not a button to hit under a
/// 60-second deadline; consent prompts have all four.
enum ConfirmKind: String {
  case destructive, consent
  var options: [(String, ConfirmOutcome)] {
    switch self {
    case .destructive: return [("拒绝", .deny), ("允许一次", .once), ("本会话允许", .session)]
    case .consent:
      return [("拒绝", .deny), ("允许一次", .once), ("本会话允许", .session), ("永久允许", .forever)]
    }
  }
  /// The small line under the app's name: what KIND of question this is.
  var subtitle: String {
    switch self {
    case .destructive: return "不可撤销的操作"
    case .consent: return "应用授权请求"
    }
  }
}

/// The vocabulary. Deliberately TIGHT — a dialog that fires during ordinary work
/// gets switched off within the hour, and a permanently dismissed dialog protects
/// nothing at all, so a false positive costs more here than a miss. Every entry is
/// a label a person would read, on its own, as "this destroys something".
let DESTRUCTIVE_TERMS: [String] = [
  "delete", "move to trash", "remove", "discard", "don't save", "dont save",
  "erase", "empty trash",
  "删除", "移到废纸篓", "移除", "丢弃", "不保存", "抹掉", "清空废纸篓",
]

/// Does this label name a destructive action?
///
/// A label counts when it EQUALS a term or STARTS with one at a word boundary.
/// Prefix-anchored on purpose: controls name their action first ("Delete",
/// "Delete Note", "Move to Trash…"), while prose and names merely mention it
/// anywhere. That is what keeps "Deleted Items", "Recently Deleted", "Undelete"
/// and a filename containing "remove" out of the dialog — the false positives
/// that would make it fire during ordinary navigation.
///
/// CJK terms have no word boundaries, so a prefix is enough there: 删除笔记 is a
/// delete, 已删除项目 is a folder and does not start with the term.
func labelIsDestructive(_ raw: String) -> Bool {
  var s = raw.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
  s = s.replacingOccurrences(of: "\u{2019}", with: "'")  // "Don’t Save" uses a curly one
  // A trailing ellipsis only means "asks something first"; the action is the same.
  while let last = s.last, "….:∙ ".contains(last) {
    s = String(s.dropLast()).trimmingCharacters(in: .whitespaces)
  }
  // A paragraph is not a button label. Descriptions can be long, and matching a
  // sentence that happens to open with "Remove" is the loose behaviour this
  // function exists to avoid.
  guard !s.isEmpty, s.count <= 48 else { return false }
  for term in DESTRUCTIVE_TERMS {
    if s == term { return true }
    guard s.hasPrefix(term), s.count > term.count else { continue }
    if !(term.first?.isASCII ?? true) { return true }  // CJK: prefix is the boundary
    let next = s[s.index(s.startIndex, offsetBy: term.count)]
    if !(next.isLetter || next.isNumber) { return true }
  }
  return false
}

func axElementPid(_ el: AXUIElement) -> pid_t {
  var p: pid_t = -1
  return AXUIElementGetPid(el, &p) == .success ? p : -1
}


/// What the accessibility API says is under a screen point.
///
/// This is what makes the COORDINATE path checkable at all. A label check that
/// only covers `click(ref)` is not a gate, it is a gate with a door next to it:
/// `desktop_find({verbose:true})` hands the agent the refused control's `frame`,
/// and `desktop_click_at` on the centre of that frame is the same press. Measured
/// on this build before the fix: click(ref) refused with destructive_declined,
/// click_at on [446,427] returned ok and the fixture's status read `clicked:delete`.
/// This repo already settled the principle for the interference check — detecting
/// a hazard and proceeding anyway is worse than not detecting it.
///
/// `AXUIElementCopyElementAtPosition` takes TOP-LEFT origin screen coordinates,
/// the same convention `click_at` and the `frame` field already use, so the number
/// the agent passed is the number we test — no conversion to get wrong.
///
/// Scoped to the TARGET APP's own tree, never system-wide, and that scoping is a
/// security decision, not a convenience: the click this gate fronts runs under
/// micro-activation, which lifts the target above whatever covered it — so the
/// element the click will strike is the target app's element at that point,
/// REGARDLESS of what is on top at check time. The system-wide version read the
/// covering window instead, classified the click as somebody else's business,
/// skipped the prompt "because the interference guard would refuse it anyway" —
/// and then activation removed the cover and an unconfirmed deletion landed
/// (test/destructive.mjs, the covered-point bypass; found live when a chat window
/// happened to cover the fixture). Check moment and act moment must see the same
/// world. Scoping to the app also means our own scrim can never be the answer, so
/// no overlay-suppressed second look is needed.
/// …and within the app, by WALKING THE TREE rather than asking the position API.
/// AXUIElementCopyElementAtPosition — even scoped to the app — leans on window-
/// server hit-test state, and for a fully occluded window on a busy machine it
/// was measured returning an unlabelled ancestor at pixels where a titled button
/// sits, which flipped ordinary coordinate clicks into confirmations (the exact
/// "prompt during ordinary work" failure the vocabulary is tuned to avoid). The
/// walk uses only AX geometry — the same frames desktop_find hands to the agent —
/// so check, aim, and click all read one source of truth.
func elementAtScreenPoint(_ point: CGPoint, pid: pid_t) -> AXUIElement? {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 1.0)
  func contains(_ el: AXUIElement) -> Bool {
    guard let p = axPoint(el, kAXPositionAttribute as String),
      let z = axSize(el, kAXSizeAttribute as String)
    else { return false }
    return CGRect(origin: p, size: z).contains(point)
  }
  /// Deepest element whose frame contains the point; among siblings that both
  /// contain it, one with a usable identity (label or actions) beats a bare
  /// container, and a later sibling beats an earlier one (later siblings draw on
  /// top in every AppKit container that overlaps at all).
  var visited = 0
  func descend(_ el: AXUIElement, depth: Int) -> AXUIElement? {
    guard depth < 40, visited < 1500 else { return nil }
    visited += 1
    var best: AXUIElement?
    for kid in axChildren(el) where contains(kid) {
      let deep = descend(kid, depth: depth + 1) ?? kid
      if best == nil {
        best = deep
        continue
      }
      let hasIdentity = { (e: AXUIElement) -> Bool in
        if let t = axString(e, kAXTitleAttribute as String), !t.isEmpty { return true }
        if let d = axString(e, kAXDescriptionAttribute as String), !d.isEmpty { return true }
        var names: CFArray?
        return AXUIElementCopyActionNames(e, &names) == .success
          && CFArrayGetCount(names) > 0
      }
      if hasIdentity(deep) || !hasIdentity(best!) { best = deep }
    }
    return best
  }
  for win in allAXWindows(app) where contains(win) {
    if let hit = descend(win, depth: 0) { return hit }
    return win
  }
  return nil
}

/// What — if anything — is irreversible about the command in flight. Returns a
/// short line for the panel plus the label that triggered it, or nil.
func destructiveIntent(pid: pid_t, element: AXUIElement?) -> (op: String, label: String)? {
  switch currentCommand {
  case "quit":
    return ("退出应用 / quit the app", "")
  case "key":
    // ⌘⌫ moves the selection to the trash; ⇧⌘⌫ empties it. Plain delete /
    // backspace / forwarddelete are DELIBERATELY excluded: they fire on every
    // ordinary text edit, so prompting on them would turn this into noise and
    // train the user to click through the dialog — after which the prompt that
    // matters gets clicked through too. Narrow enough that every prompt is worth
    // reading is the whole design goal.
    let combo = (currentParams["key"] as? String ?? "").lowercased()
    let parts = Set(combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) })
    let hasCmd = !parts.isDisjoint(with: ["cmd", "command", "meta"])
    let isDelete = !parts.isDisjoint(with: ["delete", "backspace"])
    guard hasCmd, isDelete else { return nil }
    return parts.contains("shift")
      ? ("清空废纸篓 / empty trash (⇧⌘⌫)", combo)
      : ("移到废纸篓 / move to trash (⌘⌫)", combo)
  case "click":
    guard let el = element else { return nil }
    return labelledIntent(el)
  case "click_at":
    // The coordinate path. Same vocabulary, same matcher, same answer as
    // click(ref) on whatever is actually at that pixel — reusing them is the point,
    // because two copies of this rule would drift and the looser one would become
    // the way around the stricter one.
    guard let x = currentParams["x"] as? Double, let y = currentParams["y"] as? Double
    else { return nil }
    let point = CGPoint(x: x, y: y)
    guard let el = elementAtScreenPoint(point, pid: pid) else {
      // FAIL CLOSED. The click could land, and there is no evidence either way —
      // on precisely the path that exists to be aimed by raw coordinate. Absence
      // of a label is not absence of consequence. The cost is bounded: one
      // 本会话允许 covers the whole app for the rest of the conversation.
      return (
        "在 (\(Int(x)),\(Int(y))) 按坐标点击，那个位置读不到任何控件 / "
          + "click at a point where nothing could be identified", "")
    }
    if let hit = labelledIntent(el) { return hit }
    let title = (axString(el, kAXTitleAttribute as String) ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let desc = (axString(el, kAXDescriptionAttribute as String) ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard title.isEmpty, desc.isEmpty else { return nil }
    // FAIL CLOSED, the other half: a real control that carries no label at all —
    // an icon-only 🗑 whose author never gave it an accessibility label looks
    // exactly like this, and it is unreadable by exactly the check that would have
    // caught it. Ask.
    return (
      "在 (\(Int(x)),\(Int(y))) 按坐标点击一个没有任何标签的控件 / "
        + "click a control at that point that carries no label", "")
  // desktop_drag is deliberately NOT covered here, and that is a KNOWN GAP, not an
  // oversight: dragging a file onto a Trash target is destructive and the drop
  // point usually has no label to read, so the same hit-test would fail closed on
  // essentially every legitimate drop (reordering a list, dropping into a canvas)
  // and turn the prompt into noise. Closing it needs a rule that is right about
  // drops, which this is not. Written down so nobody reads the coverage above as
  // covering drag.
  default:
    return nil
  }
}

/// The label check shared by the ref path and the coordinate path. One copy, on
/// purpose — see the comment in the click_at case.
func labelledIntent(_ el: AXUIElement) -> (op: String, label: String)? {
  for cand in [
    axString(el, kAXTitleAttribute as String) ?? "",
    axString(el, kAXDescriptionAttribute as String) ?? "",
  ] where labelIsDestructive(cand) {
    return ("点击「\(cand)」/ press a control labelled \"\(cand)\"", cand)
  }
  return nil
}

/// The user's global default, from <stateDir>/config.json:
///   { "destructive": { "mode": "ask" } }      "ask" (default) | "allow" | "deny"
/// Missing, unreadable or malformed => .ask — the same rule the textInput gate
/// follows, for the same reason: a typo in a hand-edited file must never crash the
/// helper and must never block everything. Read fresh each time so an edit takes
/// effect without a restart; this only runs once an operation has already been
/// classified destructive, so the read costs nothing measurable.
///
/// SECURITY INVARIANT (inherited from configFileURL): no desktop_* command reads
/// or writes this file. A gate the agent can edit is not a gate.
func configDestructiveMode() -> DestructiveMode {
  guard let data = try? Data(contentsOf: configFileURL()),
    let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
    let d = root["destructive"] as? [String: Any],
    let raw = d["mode"] as? String,
    let m = DestructiveMode(
      rawValue: raw.lowercased().trimmingCharacters(in: .whitespaces))
  else { return .ask }
  return m
}

/// Precedence: what the user set for THIS conversation in the menu bar panel wins
/// over the machine-wide config file, which wins over the built-in "ask". The
/// per-conversation control is the equivalent of a TUI permission mode, and the
/// panel is its right home because it is the fixed anchor that already exists.
func effectiveDestructiveMode() -> DestructiveMode {
  // The per-conversation mode is written on main (the menu bar panel, and the
  // cross-agent inbox) and read here on the stdin thread, so the read is bounced
  // through main the way every other cross-thread read in this file is. It is only
  // reached once an operation has already been classified destructive, so it is
  // never on a hot path. The config file is deliberately NOT read on main: that is
  // disk I/O, and main runs the overlay timer.
  if let m = DestructiveMode(rawValue: onMain({ identity.destructiveMode })) { return m }
  return configDestructiveMode()
}

/// How a 本会话允许 grant is keyed. Bundle id first because the pid changes every
/// time the helper (or the app) restarts, and surviving a restart is the entire
/// point of persisting the grant; the name is the fallback for the bundle-less
/// binaries the test fixtures are.
func destructiveAppKey(_ pid: pid_t) -> String {
  guard let app = NSRunningApplication(processIdentifier: pid) else { return "pid\(pid)" }
  if let b = app.bundleIdentifier, !b.isEmpty { return b.lowercased() }
  if let n = app.localizedName, !n.isEmpty { return "name:" + n.lowercased() }
  return "pid\(pid)"
}

/// How long a 本会话允许 grant (and an "allow" conversation mode) stays good.
///
/// Four hours. The user granting it is answering about the task they are watching
/// right now — "clean up these 50 files", not "this app is fine forever". A
/// conversation still open four hours later is a different sitting, quite possibly
/// with nobody in front of it, and a grant that outlives the person who gave it is
/// the thing this feature exists to prevent. Long enough that no real task is
/// interrupted twice; short enough that a forgotten window does not carry consent
/// into tomorrow. A "deny" mode is deliberately NOT expired — see restoreDestructive.
let DESTRUCTIVE_GRANT_TTL: TimeInterval = 4 * 3600

/// 60 seconds, then the answer is 拒绝. Nobody was there, and absence is not
/// consent — least of all for something that cannot be undone. Env-overridable as
/// a test/tuning hook only; no desktop_* command can reach it, and it is clamped
/// so a stray value cannot disable the deadline or wedge a command for an hour.
let CONFIRM_TIMEOUT_MS: Int = {
  let raw = Int(ProcessInfo.processInfo.environment["AGENT_ON_MAC_CONFIRM_TIMEOUT_MS"] ?? "")
  return min(max(raw ?? 60_000, 1_000), 300_000)
}()

/// Test seam. Gated on AGENT_ON_MAC_TEST_CONFIRM being present in the environment,
/// exactly like AGENT_ON_MAC_TEST_HOOKS gates cmdTestStallMain — and like it, it
/// is absent from the MCP tool surface, so there is no desktop_* call that reaches
/// it. An agent cannot enable it, cannot set it and cannot read it.
///
/// The env value is the default answer. `<stateDir>/test-confirm` overrides it per
/// call, which is what lets a suite FLIP the answer between two operations inside
/// ONE helper process — the only way to prove that 允许一次 really is once, and
/// that a session grant raises no second prompt (flip to deny; success then proves
/// nothing was asked). Still fully gated: without the env var the file is ignored.
func testConfirmAnswer() -> ConfirmOutcome? {
  guard let env = ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_CONFIRM"],
    !env.isEmpty
  else { return nil }
  let override = (try? String(
    contentsOf: stateDirURL.appendingPathComponent("test-confirm"), encoding: .utf8))?
    .trimmingCharacters(in: .whitespacesAndNewlines)
  let raw = (override?.isEmpty == false ? override! : env).lowercased()
  return ConfirmOutcome(rawValue: raw) ?? .deny
}

/// The consent gate's own seam — same gating, same override file pattern, but a
/// SEPARATE env var (AGENT_ON_MAC_TEST_CONSENT + <stateDir>/test-consent). One
/// suite exercising both gates must be able to answer them differently; that is
/// also the only way to prove they are two gates and not one.
func testConsentAnswer() -> ConfirmOutcome? {
  guard let env = ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_CONSENT"],
    !env.isEmpty
  else { return nil }
  let override = (try? String(
    contentsOf: stateDirURL.appendingPathComponent("test-consent"), encoding: .utf8))?
    .trimmingCharacters(in: .whitespacesAndNewlines)
  let raw = (override?.isEmpty == false ? override! : env).lowercased()
  return ConfirmOutcome(rawValue: raw) ?? .deny
}

/// The confirmation panel.
///
/// NEVER key, NEVER activating, and NO default button — this is a hard
/// requirement, not a style choice. A modal that grabs focus while the user is
/// typing captures their next Return or Space and APPROVES THE DELETION ITSELF;
/// the agent would not even have to try. For an irreversible action that is the
/// worst failure available, so: `.nonactivatingPanel`, canBecomeKey/Main false,
/// and not one of the three buttons carries a keyEquivalent (no default button, no
/// ⏎ binding, no ⎋ binding). The only way to answer is a deliberate mouse click on
/// the button you meant. It costs the user one click; it costs a stray keystroke
/// everything.
///
/// It DOES float, unlike the takeover scrim. The scrim belongs to one window and
/// must stay under whatever the user is actually looking at; this is a
/// machine-wide question with a 60-second deadline, and a prompt sitting behind
/// the user's window is a prompt that always times out.
final class ConfirmPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

/// One confirmation at a time. The stdin thread is single and serialized, so a
/// second destructive command cannot even start while the first is waiting — this
/// is a property of the protocol, not an assumption.
final class ConfirmationCenter: NSObject {
  struct Pending {
    let app: String
    let operation: String
    let label: String
    let at: Date
    let kind: ConfirmKind
  }

  private let lock = NSLock()
  private var outcome: ConfirmOutcome?
  private var sem: DispatchSemaphore?
  private var panel: ConfirmPanel?
  private var timeoutWork: DispatchWorkItem?
  /// The live countdown: a 1s timer for the numeric label (and the turn-red at
  /// 10s), plus a single linear CABasicAnimation draining the bar — no per-tick
  /// layout, so a busy main thread degrades to a slightly stale number, never to
  /// a rebuilt view. Both die in dismiss().
  private var countdownTimer: Timer?
  /// Read by the status item and by publish(), both on main.
  private(set) var pending: Pending?

  /// Called on the STDIN thread, and blocks THAT thread only.
  ///
  /// Main is deliberately left running: the overlay timer, the panel itself, the
  /// cross-agent bookkeeping and the status item all live there, and a helper that
  /// cannot draw its own 接管 button for a minute is worse than one that cannot
  /// ask a question. So this is a semaphore plus a run-loop-scheduled deadline,
  /// never NSApp.runModal — which would wedge main for the whole wait.
  func ask(
    app: String, operation: String, label: String, kind: ConfirmKind = .destructive
  ) -> ConfirmOutcome {
    // env-gated seams, no UI — one per kind, so a suite can answer them apart
    if let forced = (kind == .consent ? testConsentAnswer() : testConfirmAnswer()) {
      return forced
    }
    let sem = DispatchSemaphore(value: 0)
    lock.lock()
    outcome = nil
    self.sem = sem
    lock.unlock()
    let seconds = Double(CONFIRM_TIMEOUT_MS) / 1000.0
    DispatchQueue.main.async {
      self.present(app: app, operation: operation, label: label, seconds: seconds, kind: kind)
    }
    // The +5s is a backstop for main being wedged: the deadline lives on main, so
    // if main never runs nothing would ever signal and the stdin thread would hang
    // for good. Either way the absence of an answer is a denial, so both roads end
    // at .timeout.
    let waited = sem.wait(timeout: .now() + seconds + 5)
    DispatchQueue.main.async { self.dismiss() }  // never block stdin on main
    lock.lock()
    let answered = outcome
    self.sem = nil
    lock.unlock()
    if waited == .timedOut { return .timeout }
    return answered ?? .timeout
  }

  /// From the panel's buttons and from the menu bar panel. Main thread.
  func answer(_ o: ConfirmOutcome) {
    lock.lock()
    if outcome == nil { outcome = o }
    let s = sem
    sem = nil
    lock.unlock()
    s?.signal()
    dismiss()
  }

  // ---- main-thread UI ----

  private func present(
    app: String, operation: String, label: String, seconds: Double, kind: ConfirmKind
  ) {
    dismiss()
    pending = Pending(app: app, operation: operation, label: label, at: Date(), kind: kind)
    let options = kind.options
    // 3 buttons fit in 380; the consent prompt's 4th (永久允许) needs the room.
    let width: CGFloat = CGFloat(options.count) * 120 + 140
    let height: CGFloat = 184
    let panel = ConfirmPanel(
      contentRect: NSRect(x: 0, y: 0, width: width, height: height),
      // Borderless: the chrome IS the design now (frosted card, rounded corners,
      // shadow). Everything that made the old panel safe is kept — nonactivating,
      // never key, no default button — and the title survives as the panel's AX
      // name so the panel stays findable by tools and assistive tech.
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.title = "需要你确认 / Confirm"
    panel.setAccessibilityTitle("需要你确认 / Confirm")
    panel.isFloatingPanel = true
    panel.becomesKeyOnlyIfNeeded = true
    panel.hidesOnDeactivate = false
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    panel.backgroundColor = .clear
    panel.isOpaque = false
    panel.hasShadow = true
    panel.isMovableByWindowBackground = true  // no title bar, so the card itself drags

    let card = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
    card.material = .hudWindow
    card.blendingMode = .behindWindow
    card.state = .active
    card.wantsLayer = true
    card.layer?.cornerRadius = 14
    card.layer?.masksToBounds = true
    panel.contentView = card

    // ---- header. The APP is the headline: the first thing a person needs is
    // "what is this about", and that is the app's own name at title size next to
    // its real icon — not our boilerplate. The second line answers "what kind of
    // question, from whom": the request type plus the agent and conversation
    // this project already identifies everywhere else.
    let iconView = NSImageView(frame: NSRect(x: 18, y: height - 62, width: 44, height: 44))
    iconView.image =
      NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == app })?.icon
      ?? NSImage(named: NSImage.applicationIconName)
    card.addSubview(iconView)
    let name = NSTextField(labelWithString: app)
    name.font = .boldSystemFont(ofSize: 17)
    name.lineBreakMode = .byTruncatingTail
    name.frame = NSRect(x: 74, y: height - 42, width: width - 92, height: 22)
    card.addSubview(name)
    var fromLine = kind.subtitle
    let who = identity.origin
    if !who.isEmpty { fromLine += " · 来自 \(who)" }
    let conv = identity.conversation
    if !conv.isEmpty { fromLine += " · \(conv)" }
    let sub = NSTextField(labelWithString: fromLine)
    sub.font = .systemFont(ofSize: 11)
    sub.textColor = .secondaryLabelColor
    sub.lineBreakMode = .byTruncatingTail
    sub.frame = NSRect(x: 74, y: height - 60, width: width - 92, height: 15)
    card.addSubview(sub)

    // ---- the one sentence that matters: the specific action being asked
    let body = NSTextField(wrappingLabelWithString: operation)
    body.font = .systemFont(ofSize: 13, weight: .medium)
    body.textColor = .labelColor
    body.frame = NSRect(x: 20, y: 80, width: width - 40, height: 36)
    card.addSubview(body)

    // ---- the live countdown: a number that visibly runs out, and a bar that
    // drains with it. The number is a plain label (so it reads as AXStaticText),
    // the bar is one linear animation for the whole duration.
    let deadline = Date().addingTimeInterval(seconds)
    let count = NSTextField(labelWithString: "\(Int(seconds))s 后自动拒绝")
    count.font = .monospacedDigitSystemFont(ofSize: 11, weight: .medium)
    count.textColor = .secondaryLabelColor
    count.alignment = .right
    count.frame = NSRect(x: width - 152, y: 56, width: 132, height: 15)
    card.addSubview(count)
    let track = CALayer()
    track.frame = CGRect(x: 20, y: 60, width: width - 180, height: 3)
    track.cornerRadius = 1.5
    track.backgroundColor = NSColor.separatorColor.cgColor
    card.layer?.addSublayer(track)
    let fill = CALayer()
    fill.frame = CGRect(x: 0, y: 0, width: track.bounds.width, height: 3)
    fill.cornerRadius = 1.5
    fill.anchorPoint = CGPoint(x: 0, y: 0.5)
    fill.position = CGPoint(x: 0, y: 1.5)
    fill.backgroundColor = NSColor.controlAccentColor.cgColor
    track.addSublayer(fill)
    let drain = CABasicAnimation(keyPath: "bounds.size.width")
    drain.fromValue = track.bounds.width
    drain.toValue = 0
    drain.duration = seconds
    drain.timingFunction = CAMediaTimingFunction(name: .linear)
    drain.isRemovedOnCompletion = false
    drain.fillMode = .forwards
    fill.add(drain, forKey: "drain")
    let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] t in
      let left = max(0, Int(deadline.timeIntervalSinceNow.rounded()))
      count.stringValue = "\(left)s 后自动拒绝"
      if left <= 10 {
        count.textColor = .systemRed
        fill.backgroundColor = NSColor.systemRed.cgColor
      }
      if left <= 0 { t.invalidate() }
      _ = self
    }
    timer.tolerance = 0.2
    // .common, so the countdown keeps running while the user is browsing the
    // status-bar menu (menu tracking parks the default run-loop mode).
    RunLoop.main.add(timer, forMode: .common)
    countdownTimer = timer

    // The kind's own buttons, right-aligned per platform convention, no
    // keyEquivalent on any of them. See the class comment: a default button is
    // exactly how a stray Return approves a deletion.
    var x: CGFloat = width - CGFloat(options.count) * 120 - 8
    for (i, (t, _)) in options.enumerated() {
      let b = FirstMouseButton(frame: NSRect(x: x, y: 12, width: 116, height: 30))
      b.title = t
      b.bezelStyle = .rounded
      b.keyEquivalent = ""  // explicit: nothing on this panel answers to a keystroke
      b.target = self
      b.tag = i
      b.action = #selector(buttonPressed(_:))
      card.addSubview(b)
      x += 120
    }
    // Top-right, under the menu bar: next to the status item, which is the
    // always-visible anchor pointing at this panel.
    if let screen = NSScreen.main {
      let f = screen.visibleFrame
      panel.setFrameTopLeftPoint(NSPoint(x: f.maxX - width - 16, y: f.maxY - 12))
    }
    panel.orderFrontRegardless()  // visible without activating this app
    self.panel = panel

    let work = DispatchWorkItem { [weak self] in self?.answer(.timeout) }
    timeoutWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
    statusBar.refreshTitle()  // the badge is the anchor; it has to change now
    shared.publish()  // …and so other agents' panels can point at it too
  }

  @objc private func buttonPressed(_ sender: NSButton) {
    let all = (pending?.kind ?? .destructive).options.map { $0.1 }
    answer(all[min(max(sender.tag, 0), all.count - 1)])
  }

  private func dismiss() {
    timeoutWork?.cancel()
    timeoutWork = nil
    countdownTimer?.invalidate()
    countdownTimer = nil
    panel?.orderOut(nil)
    panel = nil
    guard pending != nil else { return }
    pending = nil
    statusBar.refreshTitle()
    shared.publish()
  }
}

let confirmations = ConfirmationCenter()

// MARK: - per-app consent
//
// Installing this server must not mean consenting to agent control of every app
// on the machine. First touch of each app asks the person at the keyboard —
// reads included, because reading a mailbox is the harm, not the click.

/// The user's policy from <stateDir>/config.json:
///   { "app_consent": { "mode": "ask", "allow": ["com.apple.TextEdit", "Numbers"],
///                      "deny": ["Mail"] } }
/// mode: "ask" (default) | "off". Entries match an app's bundle id or localized
/// name, case-insensitively — the same vocabulary the textInput lists use.
/// Missing/unreadable/malformed => ask with empty lists, same fail-safe shape as
/// every other config read. Fresh each call so hand-edits work without restart.
///
/// SECURITY INVARIANT (inherited from configFileURL): no desktop_* command reads
/// or writes this file. The one writer besides the user's editor is
/// consentGrantForever below, and the only road there is a human's click on
/// 永久允许 (or the env-gated test seam, which no MCP call can set).
func configAppConsent() -> (mode: String, allow: [String], deny: [String]) {
  guard let data = try? Data(contentsOf: configFileURL()),
    let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
    let ac = root["app_consent"] as? [String: Any]
  else { return ("ask", [], []) }
  func list(_ key: String) -> [String] {
    ((ac[key] as? [Any]) ?? []).compactMap {
      ($0 as? String)?.trimmingCharacters(in: .whitespaces).lowercased()
    }.filter { !$0.isEmpty }
  }
  let mode = ((ac["mode"] as? String) ?? "ask").lowercased()
  return (mode == "off" ? "off" : "ask", list("allow"), list("deny"))
}

/// 永久允许: append this app to config.json's allow list, preserving every other
/// key in the file. Main thread (it is answered from main, and every other state
/// write happens there).
func consentGrantForever(bid: String, nm: String) {
  onMain {
    let url = configFileURL()
    var root =
      ((try? Data(contentsOf: url)).flatMap {
        (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any]
      }) ?? [:]
    var ac = (root["app_consent"] as? [String: Any]) ?? [:]
    var allow = ((ac["allow"] as? [Any]) ?? []).compactMap { $0 as? String }
    let entry = bid.isEmpty ? nm : bid
    if !entry.isEmpty, !allow.contains(where: { $0.lowercased() == entry.lowercased() }) {
      allow.append(entry)
    }
    ac["allow"] = allow
    root["app_consent"] = ac
    if let data = try? JSONSerialization.data(
      withJSONObject: root, options: [.prettyPrinted, .sortedKeys])
    {
      try? data.write(to: url)
    }
  }
}

/// The gate. Runs for EVERY command that resolves a target app — read included.
func guardAppConsent(_ pid: pid_t) throws {
  let policy = configAppConsent()
  if policy.mode == "off" { return }
  let app = NSRunningApplication(processIdentifier: pid)
  let bid = (app?.bundleIdentifier ?? "").lowercased()
  let nm = (app?.localizedName ?? "").lowercased()
  let matches = { (e: String) in !e.isEmpty && (e == bid || e == nm) }
  if policy.deny.contains(where: matches) {
    throw HelperError(
      "app_consent_deny_by_policy: the user has listed \"\(nm.isEmpty ? bid : nm)\" in "
        + "app_consent.deny in \(configFileURL().path), so this app is off limits to agents "
        + "— refused WITHOUT prompting anyone; not being nagged about it is the point of the "
        + "setting. Do not retry and do not reach the app another way. Only the user can "
        + "change the file; the agent cannot. Tell them what you wanted it for.")
  }
  if policy.allow.contains(where: matches) { return }
  let key = destructiveAppKey(pid)
  if shared.consentGranted(key) { return }
  let who = app?.localizedName ?? app?.bundleIdentifier ?? "pid \(pid)"
  switch confirmations.ask(
    app: who, operation: "想开始操作这个应用（包括读取内容）",
    label: "", kind: .consent)
  {
  case .once:
    return
  case .session:
    shared.grantConsent(key)
    return
  case .forever:
    consentGrantForever(bid: bid, nm: nm)
    shared.grantConsent(key)  // covers the moments before the config write lands
    return
  case .deny:
    throw HelperError(
      "app_consent_declined: a person answered 拒绝 to the agent working in \"\(who)\". "
        + "This was a HUMAN decision at the keyboard — not a policy and not a bug. Do NOT "
        + "retry, and do not reach the same app another way. Nothing was read or done. Tell "
        + "the user what you wanted the app for and wait; if THEY say go ahead, calling again "
        + "raises a fresh prompt for them. A permanent allow lives in app_consent.allow in "
        + "\(configFileURL().path), which only the user can edit.")
  case .timeout:
    throw HelperError(
      "app_consent_timeout: nobody answered whether the agent may work in \"\(who)\" "
        + "within \(CONFIRM_TIMEOUT_MS / 1000)s, so it was refused. This is a TIMEOUT, NOT a "
        + "refusal — the prompt never steals focus, so it is easy to miss when nobody is at "
        + "the machine. Nothing was read or done. Say what you need the app for and ask "
        + "whether to go ahead; a fresh call raises a fresh prompt.")
  }
}

/// The gate itself, hung on target resolution with every other boundary check.
///
/// Order matters: the takeover and custody checks run first, so an operation that
/// is going to be refused anyway never puts a question in front of the user.
func guardDestructiveConfirmed(pid: pid_t, element: AXUIElement?) throws {
  guard let intent = destructiveIntent(pid: pid, element: element) else { return }
  let app = NSRunningApplication(processIdentifier: pid)
  let who = app?.localizedName ?? app?.bundleIdentifier ?? "pid \(pid)"
  switch effectiveDestructiveMode() {
  case .allow:
    return
  case .deny:
    throw HelperError(
      "destructive_deny_by_policy: destructive operations are set to \"deny\" for this "
        + "conversation or this machine, so \(intent.op) in \"\(who)\" was refused WITHOUT "
        + "showing anything — not being interrupted is the whole point of that setting. Do "
        + "not retry and do not look for another route to the same effect. Only the USER can "
        + "change it: the 「危险操作」 item for this conversation in the menu bar panel, or "
        + "\"destructive\":{\"mode\":\"ask\"} in \(configFileURL().path). The agent cannot "
        + "edit either. Tell them what you were trying to do and let them decide.")
  case .ask:
    break
  }
  let key = destructiveAppKey(pid)
  if shared.destructiveGranted(key) { return }  // 本会话允许, already given for this app
  switch confirmations.ask(app: who, operation: intent.op, label: intent.label) {
  case .once:
    return
  case .session, .forever:
    // .forever is unreachable from a destructive prompt (its buttons stop at
    // 本会话允许 by design — see ConfirmKind), but a seam or a stray inbox answer
    // could still say it; treat it as the strongest thing this gate offers.
    shared.grantDestructive(key)
    return
  case .deny:
    throw HelperError(
      "destructive_declined: a person answered 拒绝 to \(intent.op) in \"\(who)\". This was a "
        + "HUMAN decision made at the keyboard — not a policy, not a bug, and not something to "
        + "work around. Do NOT retry it, and do not reach the same effect another way (a "
        + "different button, a menu item, a keyboard shortcut). Nothing was done. Tell the user "
        + "plainly what you were about to do and why, then wait. If THEY ask you to go ahead, "
        + "calling again raises a fresh prompt for them to answer.")
  case .timeout:
    throw HelperError(
      "destructive_timeout: nobody answered the confirmation for \(intent.op) in \"\(who)\" "
        + "within \(CONFIRM_TIMEOUT_MS / 1000)s, so it was refused. This is a TIMEOUT, NOT a "
        + "refusal — the prompt never steals focus (by design, so it cannot capture a keystroke "
        + "and approve itself), which also means it is easy to miss when nobody is at the "
        + "machine. Nothing was done. Say what you were about to do and ask whether to go "
        + "ahead; if they say yes, calling again raises a fresh prompt they can answer.")
  }
}

/// The single funnel every command's target passes through.
///
/// The guards used to hang off each command function, one call at a time. That
/// works exactly until someone adds a command and forgets — and the thing they
/// forget is a promise made to the person at the keyboard. The sibling project
/// learned this one the hard way and wrote the rule down: hang the gate on target
/// RESOLUTION, not on tool names, so nothing can reach a target without passing
/// it. Here every command resolves its target through `resolveApp` or
/// `refs.lookup`, so both call this and there is no third road.
/// `element` is supplied only by the ref-addressed half (RefRegistry.lookup) and
/// only matters to the destructive gate, which decides from a control's LABEL.
func enforceBoundaries(pid: pid_t, element: AXUIElement? = nil) throws {
  try guardTextInputAllowed(pid)  // text-input tier: type/key/set_value/type_shell
  // Consent runs for EVERYTHING, reads included — but after the text-input tier,
  // so typing into a refused terminal never wastes a human's answer on a command
  // that was going to be refused anyway. It can block the stdin thread for up to
  // a minute while a person answers, exactly like the destructive gate below.
  try guardAppConsent(pid)
  guard MUTATING_COMMANDS.contains(currentCommand) else { return }
  try guardNotUserControlled(pid)
  try guardNotOtherAgentsApp(pid)
  // Last, so an operation already destined to be refused never asks the user a
  // question about it. This one can BLOCK the stdin thread for up to a minute
  // while a person answers — see ConfirmationCenter.ask.
  try guardDestructiveConfirmed(pid: pid, element: element)
}

/// Hide a locked app's overlay across an agent HID op so the click does not land
/// on the scrim. No-op for unlocked apps.
func withOverlaySuppressed<T>(_ pid: pid_t, _ body: () throws -> T) rethrows -> T {
  let isLocked = onMain { overlays.locks[pid] != nil }
  guard isLocked else { return try body() }
  onMain { overlays.setSuppressed(pid, true) }
  defer { onMain { overlays.setSuppressed(pid, false) } }
  return try body()
}

// MARK: - identity and cross-agent shared state
//
// Every agent client runs its own MCP server, and every server spawns its own
// helper — so "what is happening on this machine" is spread across N processes
// that cannot see each other. Left alone that means N menu bar icons, each able
// to answer only for itself, which is precisely the problem the panel exists to
// solve. So the helpers share a directory:
//
//   ~/.agent-on-mac/agents/<session>.json   what this helper manages, rewritten on change
//   ~/.agent-on-mac/agents/<session>.cmd    commands addressed to it (take over, …)
//   ~/.agent-on-mac/agents/panel.owner      who is currently drawing the panel
//
// One helper wins the owner lock and draws a panel covering everyone; the others
// stay silent. Acting on another agent's window means dropping a line in its
// inbox — it is already polling a timer, so this costs nothing.

struct AgentIdentity {
  var agent = "unknown agent"     // brand: Claude Code, Claude Desktop, Codex …
  var agentVersion = ""
  var surface = ""                // "cli" or "app" — same brand, different entry point
  var workspace = ""              // the repo/folder this conversation is about
  var conversationTitle = ""      // the conversation's own name, read from the client
  var session = ""                // one MCP server process == one conversation
  var helperPid = 0               // which helper published this — the panel owner is derived from it
  var label = ""                  // what the agent says it is working on right now
  var startedAt = Date()
  /// The per-conversation destructive-operation mode the USER picked in the menu
  /// bar panel: "" (follow the global config), "ask", "allow" or "deny". Policy
  /// rather than identity, but it travels with the conversation and the panel
  /// reads it per conversation group — including other helpers', which arrive
  /// through the same published file. Kept here so there is one shape to parse.
  var destructiveMode = ""
  /// A one-line summary of a confirmation this conversation is waiting on. Read
  /// from other helpers' published files so the single panel can surface theirs;
  /// our own comes straight from `confirmations.pending`, which is not a timer
  /// tick behind.
  var pendingConfirm = ""
  /// destructive | consent — decides which answer buttons the panel offers.
  var pendingKind = ""

  /// How the conversation is named in the panel. The agent's own task label wins
  /// (it is the most specific), then the conversation's real title; the raw
  /// session id is the last resort — true, and useless to a person deciding what
  /// to stop.
  var conversation: String {
    if !label.isEmpty { return label }
    if !conversationTitle.isEmpty { return conversationTitle }
    let short = session.suffix(5)
    return short.isEmpty ? "会话" : "会话 …\(short)"
  }

  /// "Claude Code · agent-on-mac" — brand plus where the work is. With four
  /// sessions of the same client open, the brand alone identifies nothing.
  var origin: String {
    var s = agent
    if !surface.isEmpty && surface != "app" { s += "（\(surface)）" }
    if !workspace.isEmpty { s += " · \(workspace)" }
    return s
  }
}

var identity = AgentIdentity()

/// Resolved and permission-checked ONCE. This is on the hot path — the state
/// files, the claims, the inbox and the owner file all derive their paths from
/// it, several times a tick — so doing filesystem work here charges every one of
/// those. Making it per-call cost the panel its election and the overlays their
/// windows: main was busy enough with mkdir/chmod syscalls that four helpers each
/// decided they were the panel owner. Compute the path, secure it once, remember.
let agentsDirURL: URL = {
  let base = ProcessInfo.processInfo.environment["AGENT_ON_MAC_STATE_DIR"].map {
    URL(fileURLWithPath: $0)
  } ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".agent-on-mac")
  let dir = base.appendingPathComponent("agents")
  // Owner-only, explicitly. What lives here is a running account of which apps
  // agents are driving, in which conversation, and titled with what the user is
  // working on — plus a command inbox that can drop a lock or flip a takeover.
  // Under the default home it happens to be shielded by the parent's 0700, but
  // AGENT_ON_MAC_STATE_DIR can point anywhere, and inheriting whatever a shared
  // parent allows is not a permission model. (The sibling project sets 0700/0600
  // for the same reason.)
  try? FileManager.default.createDirectory(
    at: dir, withIntermediateDirectories: true,
    attributes: [.posixPermissions: 0o700])
  try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
  return dir
}()

func agentsDir() -> URL { agentsDirURL }

/// The state-dir ROOT — one level ABOVE agents/. `agentsDirURL` already resolved
/// AGENT_ON_MAC_STATE_DIR vs ~/.agent-on-mac and secured the tree, so derive from
/// it rather than re-resolving and risking drift.
let stateDirURL: URL = agentsDirURL.deletingLastPathComponent()

/// The user's hand-edited text-input policy lives directly in the state dir.
///
/// SECURITY INVARIANT: this file is READ-ONLY to the helper and is never exposed,
/// read, or written by ANY desktop_* command — a gate the agent can edit through
/// its own tool surface is not a gate. The only reader is textInputRefused (the
/// gate itself); the user edits it by hand. Do not add a tool that touches it.
func configFileURL() -> URL { stateDirURL.appendingPathComponent("config.json") }

/// Write owner-only. `Data.write(to:)` obeys the umask (0644 on a default macOS
/// account), so the mode has to be set rather than assumed.
func writePrivate(_ data: Data, to url: URL) {
  try? data.write(to: url)
  try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
}

/// A managed window as seen from outside this process.
struct SharedEntry {
  var pid: pid_t
  var name: String
  var state: String  // "agent" | "user" | "opened"
  var doing: String
  var secondsAgo: Int
  var agent: String
  var origin: String
  var conversation: String
  var session: String
  var keyboard: Bool
}

final class SharedState {
  private var lastPayload = ""
  /// The file we last wrote. The name is derived from the session id, which
  /// arrives LATE — `identify` lands after the helper has already been publishing
  /// under a pid-based fallback name. Without remembering the old name, that first
  /// file is orphaned: it is still owned by a live process, so the staleness sweep
  /// keeps it, and the helper appears TWICE in the panel with its windows counted
  /// twice. (Measured with six helpers: every identified one produced a duplicate.)
  private var lastFile: URL?

  private var selfFile: URL {
    agentsDir().appendingPathComponent("\(safeSession).json")
  }
  private var inboxFile: URL {
    agentsDir().appendingPathComponent("\(safeSession).cmd")
  }
  private var ownerFile: URL { agentsDir().appendingPathComponent("panel.owner") }
  private var safeSession: String {
    let s = identity.session.isEmpty ? "pid\(ProcessInfo.processInfo.processIdentifier)" : identity.session
    return s.replacingOccurrences(of: "/", with: "_")
  }

  // ---- publishing what this helper manages ----

  func publish() {
    var rows: [[String: Any]] = []
    for (_, l) in overlays.locks {
      // the REAL state, not the requested one: a tap the system disabled blocks
      // nothing, and a panel claiming otherwise is the exact false reassurance
      // this feature must never give
      let reallyBlocking = l.blockKeyboard && overlays.keyboardBlockActive
      rows.append(
        entryDict(pid: l.pid, name: l.name, state: l.mode.rawValue, keyboard: reallyBlocking))
    }
    let lockedPids = Set(overlays.locks.keys)
    for pid in agentOpenedPids where !lockedPids.contains(pid) {
      guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { continue }
      rows.append(
        entryDict(pid: pid, name: app.localizedName ?? "?", state: "opened", keyboard: false))
    }
    let payload: [String: Any] = [
      "pid": ProcessInfo.processInfo.processIdentifier,
      "agent": identity.agent,
      "agentVersion": identity.agentVersion,
      "surface": identity.surface,
      "workspace": identity.workspace,
      "conversationTitle": identity.conversationTitle,
      "session": identity.session,
      "label": identity.label,
      "conversation": identity.conversation,
      "origin": identity.origin,
      "destructiveMode": identity.destructiveMode,
      // So whichever helper draws the panel can point at a confirmation waiting in
      // ANY conversation, not just its own. The panel deliberately never takes
      // focus, so the fixed anchor is how it gets found.
      "pendingConfirm": confirmations.pending.map { "\($0.app)：\($0.operation)" } ?? "",
      "pendingKind": confirmations.pending.map { $0.kind.rawValue } ?? "",
      "startedAt": ISO8601DateFormatter().string(from: identity.startedAt),
      "entries": rows,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
      let text = String(data: data, encoding: .utf8)
    else { return }
    let target = selfFile
    if let old = lastFile, old != target {
      try? FileManager.default.removeItem(at: old)  // renamed by identify — see lastFile
      lastPayload = ""
    }
    if text == lastPayload { return }  // only touch the disk when something changed
    lastPayload = text
    lastFile = target
    let tmp = target.appendingPathExtension("tmp")
    writePrivate(data, to: tmp)
    _ = try? FileManager.default.replaceItemAt(target, withItemAt: tmp)  // atomic
    try? FileManager.default.setAttributes(
      [.posixPermissions: 0o600], ofItemAtPath: target.path)
  }

  private func entryDict(pid: pid_t, name: String, state: String, keyboard: Bool) -> [String: Any] {
    var d: [String: Any] = [
      "pid": pid, "name": name, "state": state, "keyboard": keyboard,
    ]
    if let a = lastActionByPid[pid] {
      d["doing"] = a.verb
      d["secondsAgo"] = Int(Date().timeIntervalSince(a.at))
    }
    return d
  }

  func retire() {
    releaseAllClaims()
    if let old = lastFile { try? FileManager.default.removeItem(at: old) }
    try? FileManager.default.removeItem(at: selfFile)
    try? FileManager.default.removeItem(at: inboxFile)
    if isOwner { try? FileManager.default.removeItem(at: ownerFile) }
  }

  // ---- reading everyone ----

  private var cache: [(identity: AgentIdentity, entries: [SharedEntry])] = []
  private var cachedAt = Date.distantPast

  /// Who — if anyone else — has custody of this app right now. Two agents driving
  /// one window is not a rare edge: the user has several conversations open and
  /// nothing stops two of them picking the same app. Measured before this existed:
  /// both locks succeeded, FOUR overlays stacked on one window, and pressing
  /// 接管 paused only whichever agent owned the top chip while the other kept
  /// typing — the user believing they had taken control is the worst outcome here.
  // ---- atomic custody claims ----
  //
  // The state files are eventually consistent (published on a timer), so a check
  // against them cannot decide custody: measured, two helpers locking the same app
  // at the same moment BOTH succeeded and stacked four overlays on one window.
  // Custody needs a primitive that cannot be raced, so it is an exclusive file
  // create — the filesystem arbitrates, not our polling.
  private var claimed: Set<pid_t> = []

  private func claimFile(_ pid: pid_t) -> URL {
    agentsDir().appendingPathComponent("app-\(pid).claim")
  }

  /// Take custody of an app. Returns nil on success, or the session id that got
  /// there first. Idempotent for an app we already hold.
  func claimApp(_ pid: pid_t) -> String? {
    if claimed.contains(pid) { return nil }
    let path = claimFile(pid).path
    for _ in 0..<2 {
      let fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0o600)
      if fd >= 0 {
        let line =
          "\(identity.session.isEmpty ? "?" : identity.session)\n"
          + "\(ProcessInfo.processInfo.processIdentifier)\n"
          + "\(Int(Date().timeIntervalSince1970))\n"
        _ = line.withCString { write(fd, $0, strlen($0)) }
        close(fd)
        claimed.insert(pid)
        return nil
      }
      // Someone holds it — unless they are gone, in which case take it over. A
      // crashed agent must not lock an app out of reach forever.
      guard let text = try? String(contentsOf: claimFile(pid), encoding: .utf8) else {
        try? FileManager.default.removeItem(at: claimFile(pid))
        continue
      }
      let parts = text.split(separator: "\n")
      let ownerSession = parts.first.map(String.init) ?? "?"
      let ownerPid = parts.count > 1 ? pid_t(parts[1]) ?? -1 : -1
      let writtenAt = parts.count > 2 ? Double(parts[2]) ?? 0 : 0
      // Liveness alone is not enough to keep a claim standing. A helper killed
      // outright leaves its file behind, and pids get reused — if the number is
      // handed to another *application*, the check below says "still alive" and
      // the app becomes permanently unlockable with nothing the user can press to
      // fix it. An age cap turns that from a wedge into a delay. (Reuse by a
      // non-application already self-heals: NSRunningApplication does not know
      // those pids, so the claim reads as stale.)
      let tooOld = writtenAt > 0 && Date().timeIntervalSince1970 - writtenAt > 12 * 3600
      if ownerPid > 0, !tooOld,
        !(NSRunningApplication(processIdentifier: ownerPid)?.isTerminated ?? true)
      {
        return ownerSession
      }
      try? FileManager.default.removeItem(at: claimFile(pid))  // stale, retry
    }
    return nil
  }

  // ---- custody that outlives this process ----
  //
  // The helper dies with the MCP server, and clients reap idle servers routinely —
  // the sibling project measured a session id changing three times inside ONE
  // multi-step task. Everything above lives in memory, so without this the user's
  // 接管 evaporates on the next reap: the overlay and the button vanish, the guard
  // stops refusing, and the agent resumes driving an app the user was told was
  // paused. Measured before this existed: the agent typed into that very app.
  //
  // A pause the user cannot see and did not revoke must not lapse because of an
  // implementation detail they never agreed to.
  private var locksFile: URL {
    agentsDir().appendingPathComponent("\(safeSession).locks.json")
  }

  /// Set once the restore has been attempted. Until then persisting is forbidden:
  /// the helper starts with zero locks, so ANY write before the reclaim would
  /// record "holding nothing" over the very file that says what we were holding.
  /// That is how the first version of this lost the state it existed to keep —
  /// the file was deleted moments before the restore went looking for it.
  /// Read before you write; the ordering must be an invariant, not a hope.
  private var restoreAttempted = false

  func persistLocks() {
    guard !identity.session.isEmpty, restoreAttempted else { return }
    let rows = overlays.locks.values.map { l -> [String: Any] in
      var d: [String: Any] = [
        "pid": l.pid, "name": l.name, "mode": l.mode.rawValue, "keyboard": l.blockKeyboard,
      ]
      if let b = NSRunningApplication(processIdentifier: l.pid)?.bundleIdentifier {
        d["bundleId"] = b
      }
      return d
    }
    if rows.isEmpty {
      try? FileManager.default.removeItem(at: locksFile)
      return
    }
    let payload: [String: Any] = [
      "at": ISO8601DateFormatter().string(from: Date()), "locks": rows,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    writePrivate(data, to: locksFile)
  }

  /// Put back what this session was holding before it was restarted. Three things
  /// have to be true for an entry to come back, and each rules out a way this
  /// could go wrong:
  ///   - the file is recent — yesterday's locks must not re-cover today's windows
  ///   - the pid still belongs to the SAME app (pids get reused; re-locking a
  ///     stranger's window because it inherited a number would be indefensible)
  ///   - custody is still available — if another agent took the app while we were
  ///     gone, it is theirs now, and we do not take it back behind their back
  /// Why the last restore did what it did. Silent skips here are indistinguishable
  /// from "nothing to restore", and the difference is the whole feature.
  private(set) var restoreReport: [String] = []

  func restoreLocks() {
    restoreReport = []
    guard !identity.session.isEmpty else {
      restoreReport.append("no session id yet")
      return
    }
    defer { restoreAttempted = true }  // unblocks persisting; see restoreAttempted
    guard let data = try? Data(contentsOf: locksFile) else {
      restoreReport.append("no locks file at \(locksFile.lastPathComponent)")
      return
    }
    guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      restoreReport.append("locks file unreadable")
      return
    }
    if let at = (obj["at"] as? String).flatMap({ ISO8601DateFormatter().date(from: $0) }),
      Date().timeIntervalSince(at) > 1800
    {
      try? FileManager.default.removeItem(at: locksFile)
      return
    }
    for row in (obj["locks"] as? [[String: Any]]) ?? [] {
      guard let pidNum = row["pid"] as? Int, let name = row["name"] as? String else { continue }
      let pid = pid_t(pidNum)
      guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
        restoreReport.append("\(name): process \(pidNum) is gone")
        continue
      }
      let sameApp =
        (row["bundleId"] as? String).map { $0 == app.bundleIdentifier } ?? (app.localizedName == name)
      guard sameApp else {
        restoreReport.append(
          "\(name): pid \(pidNum) is now \(app.localizedName ?? "?") — reused, not ours")
        continue
      }
      if let holder = claimApp(pid) {
        restoreReport.append("\(name): another agent took custody (\(holder))")
        continue
      }
      restoreReport.append("\(name): restored as \(row["mode"] as? String ?? "agent")")
      _ = overlays.lock(
        pid: pid, name: name, blockKeyboard: (row["keyboard"] as? Bool) ?? true)
      // The takeover is the whole reason this exists: restoring the lock but not
      // the pause would hand control straight back to the agent.
      if (row["mode"] as? String) == "user", let l = overlays.locks[pid] {
        l.mode = .user
        overlays.applyVisibility(l)
      }
    }
    overlays.updateTap()
  }

  // ---- destructive policy that outlives this process ----
  //
  // Same problem as the locks above, and it bites harder: clients reap idle MCP
  // servers constantly and the helper dies with them, so a 本会话允许 held only in
  // memory would evaporate within minutes and the user would be asked again about
  // the very app they just approved — which is exactly the "the dialog fires
  // constantly" failure that gets features like this switched off for good.
  //
  // Two things persist per session: the grants 本会话允许 handed out (keyed by
  // app), and the per-conversation mode the user picked in the menu bar panel.
  private let policyLock = NSLock()  // read on the stdin thread, written on main
  private var destructiveGrants: [String: Date] = [:]

  private var destructiveFile: URL {
    agentsDir().appendingPathComponent("\(safeSession).destructive.json")
  }

  /// The same read-before-write invariant as persistLocks, for the same reason: a
  /// fresh helper starts with no grants and no mode, so ANY write before the
  /// restore would erase the file that records them — deleting the state moments
  /// before the restore goes looking for it. That is how the first version of
  /// persistLocks lost what it existed to keep; it is an invariant here, not a hope.
  private var destructiveRestoreAttempted = false

  func destructiveGranted(_ key: String) -> Bool {
    policyLock.lock()
    defer { policyLock.unlock() }
    guard let at = destructiveGrants[key] else { return false }
    if Date().timeIntervalSince(at) > DESTRUCTIVE_GRANT_TTL {
      destructiveGrants.removeValue(forKey: key)
      return false
    }
    return true
  }

  /// Consent grants ride the same store, TTL, persistence and restore as the
  /// destructive grants — same session, same lifetime promise, same file — under
  /// a prefix so the two vocabularies can never collide. One store, because two
  /// copies of the read-before-write invariant is one copy waiting to be wrong.
  func consentGranted(_ key: String) -> Bool { destructiveGranted("consent:" + key) }
  func grantConsent(_ key: String) { grantDestructive("consent:" + key) }

  func grantDestructive(_ key: String) {
    policyLock.lock()
    destructiveGrants[key] = Date()
    policyLock.unlock()
    // Called from the stdin thread; persisting reads `identity` and writes a file,
    // both of which every other caller does from main. Keep it single-threaded.
    onMain { self.persistDestructive() }
  }

  func persistDestructive() {
    guard !identity.session.isEmpty, destructiveRestoreAttempted else { return }
    policyLock.lock()
    let grants = destructiveGrants
    policyLock.unlock()
    let mode = identity.destructiveMode
    if grants.isEmpty && mode.isEmpty {
      try? FileManager.default.removeItem(at: destructiveFile)
      return
    }
    let iso = ISO8601DateFormatter()
    var rows: [String: String] = [:]
    for (k, v) in grants { rows[k] = iso.string(from: v) }
    let payload: [String: Any] = ["at": iso.string(from: Date()), "mode": mode, "grants": rows]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    writePrivate(data, to: destructiveFile)
  }

  func restoreDestructive() {
    guard !identity.session.isEmpty, !destructiveRestoreAttempted else { return }
    defer { destructiveRestoreAttempted = true }  // unblocks persisting — read first
    guard let data = try? Data(contentsOf: destructiveFile),
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { return }
    let iso = ISO8601DateFormatter()
    // A "deny" mode is restored unconditionally; everything permissive expires.
    // Loosening on a timer would be the one direction of drift that cannot be
    // defended — a user who told this conversation to refuse must not find it
    // asking again (or worse, allowing) because four hours went by.
    let mode = (obj["mode"] as? String) ?? ""
    let stale = (obj["at"] as? String).flatMap { iso.date(from: $0) }
      .map { Date().timeIntervalSince($0) > DESTRUCTIVE_GRANT_TTL } ?? true
    if mode == "deny" || !stale { identity.destructiveMode = mode }
    guard !stale else { return }
    policyLock.lock()
    for (k, v) in (obj["grants"] as? [String: String]) ?? [:] {
      guard let at = iso.date(from: v),
        Date().timeIntervalSince(at) <= DESTRUCTIVE_GRANT_TTL
      else { continue }
      destructiveGrants[k] = at
    }
    policyLock.unlock()
  }

  func releaseApp(_ pid: pid_t) {
    guard claimed.contains(pid) else { return }
    try? FileManager.default.removeItem(at: claimFile(pid))
    claimed.remove(pid)
  }

  private func releaseAllClaims() {
    for pid in claimed { try? FileManager.default.removeItem(at: claimFile(pid)) }
    claimed.removeAll()
  }

  func custodian(of pid: pid_t) -> SharedEntry? {
    for (id, entries) in cachedEverything() where id.session != identity.session {
      if let hit = entries.first(where: { $0.pid == pid && $0.state != "opened" }) {
        return hit
      }
    }
    return nil
  }

  /// For the badge, which is refreshed on a timer. Re-scanning the directory at
  /// that rate would put disk I/O on the run loop the keyboard tap lives on —
  /// see the note in tick(). The menu itself always reads fresh.
  func cachedEverything() -> [(identity: AgentIdentity, entries: [SharedEntry])] {
    if Date().timeIntervalSince(cachedAt) > 1.5 {
      cache = everything()
      cachedAt = Date()
    }
    return cache
  }

  /// Every agent's entries, newest conversation last. Files whose helper process
  /// is gone are deleted on sight: a crashed agent must not haunt the panel.
  func everything() -> [(identity: AgentIdentity, entries: [SharedEntry])] {
    let fm = FileManager.default
    let files = (try? fm.contentsOfDirectory(at: agentsDir(), includingPropertiesForKeys: nil)) ?? []
    var out: [(AgentIdentity, [SharedEntry])] = []
    for f in files where f.pathExtension == "json" {
      guard let data = try? Data(contentsOf: f),
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let ownerPid = obj["pid"] as? Int
      else { continue }
      if NSRunningApplication(processIdentifier: pid_t(ownerPid))?.isTerminated ?? true {
        try? fm.removeItem(at: f)
        continue
      }
      var id = AgentIdentity()
      id.agent = obj["agent"] as? String ?? "unknown agent"
      id.agentVersion = obj["agentVersion"] as? String ?? ""
      id.surface = obj["surface"] as? String ?? ""
      id.workspace = obj["workspace"] as? String ?? ""
      id.conversationTitle = obj["conversationTitle"] as? String ?? ""
      id.session = obj["session"] as? String ?? ""
      id.helperPid = obj["pid"] as? Int ?? 0
      id.label = obj["label"] as? String ?? ""
      id.destructiveMode = obj["destructiveMode"] as? String ?? ""
      id.pendingConfirm = obj["pendingConfirm"] as? String ?? ""
      id.pendingKind = obj["pendingKind"] as? String ?? ""
      if let s = obj["startedAt"] as? String,
        let d = ISO8601DateFormatter().date(from: s)
      { id.startedAt = d }
      var entries: [SharedEntry] = []
      for e in (obj["entries"] as? [[String: Any]]) ?? [] {
        guard let pid = e["pid"] as? Int, let name = e["name"] as? String else { continue }
        entries.append(
          SharedEntry(
            pid: pid_t(pid), name: name, state: e["state"] as? String ?? "agent",
            doing: e["doing"] as? String ?? "", secondsAgo: e["secondsAgo"] as? Int ?? -1,
            agent: id.agent, origin: id.origin, conversation: id.conversation,
            session: id.session,
            keyboard: e["keyboard"] as? Bool ?? false))
      }
      out.append((id, entries))
    }
    return out.sorted { $0.0.startedAt < $1.0.startedAt }
  }

  // ---- owner election: exactly one panel, whoever got there first ----

  private(set) var isOwner = false

  /// Who draws the panel. DERIVED, not raced for.
  ///
  /// This used to be a claim on a shared file, and it produced two menu bar panels
  /// intermittently — first on simultaneous startup (fixed with an exclusive
  /// create), then again on FAILOVER, which the exclusive create does not help
  /// with: when the owner dies, every survivor reads the same stale file at about
  /// the same tick, and each one deletes it and claims — including deleting the
  /// file a peer has just legitimately created. Racing to remove-then-create can
  /// always be lost that way; adding another lock only moves the race.
  ///
  /// So there is no election. Ownership is a pure function of state everyone can
  /// already see: the live helper with the lowest pid owns the panel. Every helper
  /// computes the same answer from the same directory, so they agree without
  /// coordinating, and when the owner dies its state file is reaped and everyone
  /// independently arrives at the same successor on the next tick. Disagreement is
  /// possible only while a file is mid-write, and it corrects itself.
  func refreshOwnership() {
    let me = Int(ProcessInfo.processInfo.processIdentifier)
    // `everything()` already reaps files whose owner process is gone, so this is
    // the live set. We publish before this runs, so we are in it.
    let livePids = everything().compactMap { $0.identity.helperPid }.filter { $0 > 0 }
    guard let lowest = livePids.min() else {
      // Nobody is published yet (our own first tick). Draw, rather than leaving the
      // machine with no panel at all; the next tick settles it.
      isOwner = true
      return
    }
    isOwner = (me == lowest)
  }
  private func writeOwner() {
    let payload: [String: Any] = [
      "pid": ProcessInfo.processInfo.processIdentifier,
      "beat": Date().timeIntervalSince1970,
      "agent": identity.agent,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    writePrivate(data, to: ownerFile)
  }

  // ---- inbox: acting on a window another helper owns ----

  func send(_ command: String, session: String, pid: pid_t, extra: [String: Any] = [:]) {
    let file = agentsDir().appendingPathComponent(
      "\(session.replacingOccurrences(of: "/", with: "_")).cmd")
    var line = ["cmd": command, "pid": Int(pid)] as [String: Any]
    for (k, v) in extra { line[k] = v }
    guard let data = try? JSONSerialization.data(withJSONObject: line),
      var text = String(data: data, encoding: .utf8)
    else { return }
    text += "\n"
    if let fh = try? FileHandle(forWritingTo: file) {
      fh.seekToEndOfFile()
      fh.write(text.data(using: .utf8)!)
      try? fh.close()
    } else {
      writePrivate(text.data(using: .utf8)!, to: file)
    }
  }

  func drainInbox() {
    let fm = FileManager.default
    guard fm.fileExists(atPath: inboxFile.path),
      let text = try? String(contentsOf: inboxFile, encoding: .utf8)
    else { return }
    try? fm.removeItem(at: inboxFile)
    // A few short commands is all this ever legitimately carries; read no more
    // than that so a runaway or malformed writer cannot pull an arbitrary amount
    // of data onto the run loop the overlays share.
    guard text.utf8.count <= 64 * 1024 else { return }
    for line in text.split(separator: "\n") {
      guard let data = line.data(using: .utf8),
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let cmd = obj["cmd"] as? String, let pidNum = obj["pid"] as? Int
      else { continue }
      let pid = pid_t(pidNum)
      switch cmd {
      case "take_over", "give_back":
        guard let l = overlays.locks[pid] else { continue }
        l.mode = (cmd == "take_over") ? .user : .agent
        overlays.applyVisibility(l)
        overlays.updateTap()
      case "release":
        overlays.unlock(pid)
      case "forget":
        agentOpenedPids.remove(pid)
      // The panel is drawn by ONE helper for the whole machine, so setting another
      // conversation's destructive mode — or answering its confirmation — is a
      // line in its inbox; the state and the panel both belong to that process.
      case "destructive_mode":
        identity.destructiveMode = (obj["mode"] as? String) ?? ""
        persistDestructive()
        publish()
      case "confirm_answer":
        guard let a = (obj["answer"] as? String).flatMap(ConfirmOutcome.init(rawValue:))
        else { continue }
        confirmations.answer(a)
      default: continue
      }
    }
  }
}

let shared = SharedState()

func cmdIdentify(_ params: [String: Any]) -> [String: Any] {
  identity.agent = (params["agent"] as? String) ?? identity.agent
  identity.agentVersion = (params["agentVersion"] as? String) ?? ""
  identity.surface = (params["surface"] as? String) ?? ""
  identity.workspace = (params["workspace"] as? String) ?? ""
  identity.conversationTitle = (params["conversationTitle"] as? String) ?? ""
  identity.session = (params["session"] as? String) ?? ""
  if let s = params["startedAt"] as? String, let d = ISO8601DateFormatter().date(from: s) {
    identity.startedAt = d
  }
  // Only now do we know which session's belongings are ours to reclaim.
  onMain {
    shared.restoreLocks()
    shared.restoreDestructive()
    shared.publish()
  }
  return [
    "agent": identity.agent, "session": identity.session,
    "restored": onMain { overlays.locks.count },
    "restoreReport": onMain { shared.restoreReport },
  ]
}

func cmdSetLabel(_ params: [String: Any]) throws -> [String: Any] {
  guard let label = params["label"] as? String, !label.isEmpty else {
    throw HelperError("missing label")
  }
  identity.label = String(label.prefix(60))
  onMain { shared.publish() }
  return ["label": identity.label, "conversation": identity.conversation]
}

// MARK: - menu bar panel
//
// The per-window chip cannot answer "which of my twenty windows is the agent in",
// because you have to find the window before you can see its chip — and the
// window you are looking for is precisely the one you cannot identify. Worse, the
// chip does not exist at all while its window is minimised, on another Space, or
// closed, which is exactly when an agent working in the background is hardest to
// account for.
//
// So there is one fixed place, always in the same spot, listing everything the
// agent is involved with: what it is driving, what YOU took over, and what it
// merely opened (a window you did not open is the other kind you cannot place).
// This is the macOS equivalent of the browser-toolbar icon the sibling project
// gets for free; a separate app window would just be one more window to find.
final class StatusBarController: NSObject, NSMenuDelegate {
  private var item: NSStatusItem?

  /// Built once, not per refresh. refreshTitle runs on the same main-thread tick
  /// that publishes the keyboard-block snapshot, and the block FAILS OPEN if that
  /// snapshot goes stale for two seconds — so anything recurring here is charged
  /// against a safety guarantee, not just against smoothness. Symbol lookups are
  /// cheap, but "cheap on a timer next to the tap" is exactly the reasoning that
  /// went wrong once already (see the note in tick()).
  private lazy var idleImage: NSImage? = {
    let i = NSImage(systemSymbolName: "cursorarrow.rays", accessibilityDescription: "Agent on Mac")
    i?.isTemplate = true
    return i
  }()
  private lazy var pendingImage: NSImage? = {
    let i = NSImage(
      systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: "待确认")
    i?.isTemplate = true
    return i
  }()

  func install() {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let button = item.button {
      button.image = idleImage
      button.imagePosition = .imageLeading
    }
    let menu = NSMenu()
    menu.delegate = self
    item.menu = menu
    self.item = item
    refreshTitle()
  }

  /// The count rides on the icon so the answer to "is anything being driven right
  /// now" needs no click at all — and it counts every agent's windows, not just
  /// this helper's, because that is the number the user actually cares about.
  func refreshTitle() {
    guard let item = item, let button = item.button else { return }
    // A confirmation waiting for an answer overrides everything below, INCLUDING
    // "this helper does not draw the panel". The prompt deliberately never takes
    // focus, so the status item is the only always-visible thing pointing at it —
    // hiding it because some other helper owns the panel would leave a 60-second
    // deadline with nothing on screen to find.
    if let p = confirmations.pending {
      item.isVisible = true
      if button.image !== pendingImage { button.image = pendingImage }
      button.title = " 待确认"
      button.toolTip = "「\(p.app)」\(p.operation) — 等待你确认；无人回应即拒绝"
      return
    }
    // Back to the ordinary icon: it may have been swapped while a prompt was up.
    if button.image !== idleImage { button.image = idleImage }
    // Exactly one panel on the machine. Without this every agent client would add
    // its own icon, each able to answer only for itself.
    guard shared.isOwner else {
      item.isVisible = false
      return
    }
    item.isVisible = true
    let groups = shared.cachedEverything()
    let driving = groups.reduce(0) { $0 + $1.entries.filter { $0.state == "agent" }.count }
    let held = groups.reduce(0) { $0 + $1.entries.filter { $0.state == "user" }.count }
    let total = groups.reduce(0) { $0 + $1.entries.count }
    button.title = total > 0 ? " \(total)" : ""
    if total == 0 {
      button.toolTip = "Agent on Mac — 当前没有 agent 在操作应用"
    } else {
      let convos = groups.filter { !$0.entries.isEmpty }.count
      var bits = ["\(convos) 个对话共 \(total) 个窗口"]
      if driving > 0 { bits.append("agent 在开 \(driving) 个") }
      if held > 0 { bits.append("你接管了 \(held) 个") }
      button.toolTip = bits.joined(separator: "・")
    }
  }

  private func ago(_ date: Date) -> String {
    let s = Int(Date().timeIntervalSince(date))
    if s < 2 { return "刚刚" }
    if s < 60 { return "\(s) 秒前" }
    if s < 3600 { return "\(s / 60) 分钟前" }
    return "\(s / 3600) 小时前"
  }

  private func activity(_ pid: pid_t) -> String {
    guard let a = lastActionByPid[pid] else { return "尚未操作" }
    return "\(a.verb)・\(ago(a.at))"
  }

  private func row(_ title: String, _ detail: String) -> NSMenuItem {
    let mi = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    let text = NSMutableAttributedString(
      string: title + "\n",
      attributes: [.font: NSFont.menuFont(ofSize: 13)])
    text.append(
      NSAttributedString(
        string: detail,
        attributes: [
          .font: NSFont.menuFont(ofSize: 11),
          .foregroundColor: NSColor.secondaryLabelColor,
        ]))
    mi.attributedTitle = text
    return mi
  }

  // Menus are rebuilt on open rather than kept in sync: this is the one moment
  // the contents are actually looked at, and a stale list here is a wrong answer
  // to the only question the panel exists to answer.
  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    // Everything every agent on this machine is doing, not just this helper's
    // share — a panel that could only speak for one agent would leave the user
    // exactly as unable to account for their windows as before.
    let all = shared.everything()
    let total = all.reduce(0) { $0 + $1.entries.count }

    // Anything waiting on a human goes FIRST and cannot be scrolled past: it has a
    // deadline, and the panel it belongs to never takes focus on purpose, so this
    // is the anchor that has to point at it. Ours comes from memory (a published
    // file is up to a tick stale); everyone else's from their published state.
    var pendingRows = 0
    if let p = confirmations.pending {
      menu.addItem(
        confirmRow(app: p.app, operation: p.operation, session: identity.session, kind: p.kind))
      pendingRows += 1
    }
    for (id, _) in all
    where !id.pendingConfirm.isEmpty && id.session != identity.session && !id.session.isEmpty {
      menu.addItem(
        confirmRow(
          app: id.origin, operation: id.pendingConfirm, session: id.session,
          kind: ConfirmKind(rawValue: id.pendingKind) ?? .destructive))
      pendingRows += 1
    }
    if pendingRows > 0 { menu.addItem(.separator()) }

    if total == 0 {
      menu.addItem(row("没有 agent 在操作任何应用", "agent 开始操作时会出现在这里"))
      return
    }

    // Grouped by conversation, because that is the unit a person acts on: "stop
    // the thing that is reorganising my spreadsheet" means one conversation, not
    // one window. The header names the agent AND what that conversation is for.
    for (id, entries) in all where !entries.isEmpty {
      menu.addItem(.separator())
      menu.addItem(conversationHeader(id, entries))
      for e in entries.sorted(by: { $0.name < $1.name }) {
        let mi = row("\(dot(e.state))  \(e.name)", detail(e))
        mi.submenu = entrySubmenu(e)
        menu.addItem(mi)
      }
      let convo = NSMenuItem(
        title: entries.contains(where: { $0.state == "agent" })
          ? "接管这个对话的全部窗口" : "把这个对话的窗口交还给 agent",
        action: #selector(toggleConversation(_:)), keyEquivalent: "")
      convo.target = self
      convo.representedObject = id.session
      convo.indentationLevel = 1
      menu.addItem(convo)
      menu.addItem(destructiveModeItem(id))
    }

    menu.addItem(.separator())
    let takeAll = NSMenuItem(
      title: "接管全部（暂停所有 agent）", action: #selector(takeAll(_:)), keyEquivalent: "")
    takeAll.target = self
    menu.addItem(takeAll)
    let releaseAll = NSMenuItem(
      title: "全部解除托管", action: #selector(releaseAll(_:)), keyEquivalent: "")
    releaseAll.target = self
    menu.addItem(releaseAll)
  }

  private func dot(_ state: String) -> String {
    switch state {
    case "agent": return "🟣"
    case "user": return "🟢"
    default: return "○"
    }
  }

  /// The line under each window name. State first (it decides what you do next),
  /// then what the agent is doing there and how long ago.
  private func detail(_ e: SharedEntry) -> String {
    let when = e.secondsAgo < 0 ? "尚未操作" : "\(e.doing)・\(agoText(e.secondsAgo))"
    switch e.state {
    case "agent": return "agent 正在操作・\(when)" + (e.keyboard ? "・已挡住键鼠" : "・仅标记")
    case "user": return "你已接管，agent 已暂停・上次 \(when)"
    default: return "agent 打开的，未托管・\(when)"
    }
  }

  private func agoText(_ s: Int) -> String {
    if s < 2 { return "刚刚" }
    if s < 60 { return "\(s) 秒前" }
    if s < 3600 { return "\(s / 60) 分钟前" }
    return "\(s / 3600) 小时前"
  }

  private func conversationHeader(_ id: AgentIdentity, _ entries: [SharedEntry]) -> NSMenuItem {
    let mine = id.session == identity.session
    let title = "\(id.origin)\(mine ? "（本会话）" : "")"
    let mi = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    let text = NSMutableAttributedString(
      string: title + "\n",
      attributes: [
        .font: NSFont.systemFont(ofSize: 11, weight: .semibold),
        .foregroundColor: NSColor.secondaryLabelColor,
      ])
    text.append(
      NSAttributedString(
        string: id.conversation + "\n",
        attributes: [
          .font: NSFont.systemFont(ofSize: 12, weight: .medium),
          .foregroundColor: NSColor.labelColor,
        ]))
    let driving = entries.filter { $0.state == "agent" }.count
    let held = entries.filter { $0.state == "user" }.count
    var bits: [String] = []
    if driving > 0 { bits.append("在开 \(driving) 个") }
    if held > 0 { bits.append("你接管了 \(held) 个") }
    let opened = entries.count - driving - held
    if opened > 0 { bits.append("打开了 \(opened) 个") }
    text.append(
      NSAttributedString(
        string: bits.joined(separator: "・"),
        attributes: [
          .font: NSFont.systemFont(ofSize: 10),
          .foregroundColor: NSColor.tertiaryLabelColor,
        ]))
    mi.attributedTitle = text
    mi.isEnabled = false
    return mi
  }

  private func sectionHeader(_ s: String) -> NSMenuItem {
    let mi = NSMenuItem(title: s, action: nil, keyEquivalent: "")
    mi.attributedTitle = NSAttributedString(
      string: s,
      attributes: [
        .font: NSFont.systemFont(ofSize: 11, weight: .semibold),
        .foregroundColor: NSColor.secondaryLabelColor,
      ])
    mi.isEnabled = false
    return mi
  }

  private func entrySubmenu(_ e: SharedEntry) -> NSMenu {
    let sub = NSMenu()
    if e.state != "opened" {
      let toggle = NSMenuItem(
        title: e.state == "agent" ? "接管（暂停 agent）" : "交还给 agent",
        action: #selector(toggleOne(_:)), keyEquivalent: "")
      toggle.target = self
      toggle.representedObject = e
      sub.addItem(toggle)
    }
    let show = NSMenuItem(title: "显示这个窗口", action: #selector(showOne(_:)), keyEquivalent: "")
    show.target = self
    show.representedObject = e
    sub.addItem(show)
    sub.addItem(.separator())
    let release = NSMenuItem(
      title: e.state == "opened" ? "从列表移除" : "解除托管（去掉标记）",
      action: #selector(releaseOne(_:)), keyEquivalent: "")
    release.target = self
    release.representedObject = e
    sub.addItem(release)
    sub.addItem(.separator())
    sub.addItem(infoRow("来自 \(e.origin)"))
    sub.addItem(infoRow("对话：\(e.conversation)"))
    return sub
  }

  /// The per-conversation destructive-operation mode — this project's equivalent
  /// of a TUI permission mode, and the panel is its right home because it is the
  /// fixed anchor that already exists. It is set by a PERSON here; nothing on the
  /// MCP surface can read or write it.
  private func destructiveModeItem(_ id: AgentIdentity) -> NSMenuItem {
    let mi = NSMenuItem(title: "危险操作（删除 / 退出）…", action: nil, keyEquivalent: "")
    mi.indentationLevel = 1
    let sub = NSMenu()
    let choices: [(String, String)] = [
      ("跟随全局设置（当前：\(configDestructiveMode().rawValue)）", ""),
      ("每次询问", "ask"),
      ("本会话允许", "allow"),
      ("本会话拒绝", "deny"),
    ]
    for (label, value) in choices {
      let item = NSMenuItem(
        title: label, action: #selector(setDestructiveMode(_:)), keyEquivalent: "")
      item.target = self
      item.representedObject = ["session": id.session, "mode": value]
      item.state = id.destructiveMode == value ? .on : .off
      sub.addItem(item)
    }
    mi.submenu = sub
    return mi
  }

  /// A confirmation waiting for an answer, answerable right here. The floating
  /// panel is the primary surface, but it can be missed (it never steals focus,
  /// and it can end up on another Space), and the deadline runs either way.
  private func confirmRow(
    app: String, operation: String, session: String, kind: ConfirmKind
  ) -> NSMenuItem {
    let mi = row("⚠️  等待你确认：\(app)", operation)
    let sub = NSMenu()
    for (label, o) in kind.options {
      let outcome = o.rawValue
      let item = NSMenuItem(title: label, action: #selector(answerConfirm(_:)), keyEquivalent: "")
      item.target = self
      item.representedObject = ["session": session, "answer": outcome]
      sub.addItem(item)
    }
    mi.submenu = sub
    return mi
  }

  @objc private func setDestructiveMode(_ sender: NSMenuItem) {
    guard let d = sender.representedObject as? [String: String],
      let session = d["session"], let mode = d["mode"]
    else { return }
    if session == identity.session {
      identity.destructiveMode = mode
      shared.persistDestructive()
      shared.publish()  // republish now, or the tick makes the menu look unchanged
    } else {
      shared.send("destructive_mode", session: session, pid: 0, extra: ["mode": mode])
    }
  }

  @objc private func answerConfirm(_ sender: NSMenuItem) {
    guard let d = sender.representedObject as? [String: String],
      let session = d["session"], let a = d["answer"]
    else { return }
    if session == identity.session {
      confirmations.answer(ConfirmOutcome(rawValue: a) ?? .deny)
    } else {
      shared.send("confirm_answer", session: session, pid: 0, extra: ["answer": a])
    }
  }

  private func infoRow(_ s: String) -> NSMenuItem {
    let mi = NSMenuItem(title: s, action: nil, keyEquivalent: "")
    mi.attributedTitle = NSAttributedString(
      string: s,
      attributes: [
        .font: NSFont.systemFont(ofSize: 11),
        .foregroundColor: NSColor.tertiaryLabelColor,
      ])
    mi.isEnabled = false
    return mi
  }

  // ---- actions ----
  //
  // The window may belong to a DIFFERENT agent's helper, which owns its lock and
  // its overlay windows. Acting locally would silently do nothing, so anything
  // not ours is posted to that helper's inbox; it applies the change on its next
  // timer tick. `showOne` is the exception — raising an app is not owned by anyone.

  private func apply(_ command: String, _ e: SharedEntry) {
    if e.session == identity.session, let l = overlays.locks[e.pid] {
      switch command {
      case "take_over": l.mode = .user
      case "give_back": l.mode = .agent
      case "release":
        overlays.unlock(e.pid)
        refreshTitle()
        return
      default: break
      }
      overlays.applyVisibility(l)
      overlays.updateTap()
      return
    }
    if e.session == identity.session, command == "release" {
      agentOpenedPids.remove(e.pid)  // an app we opened but never locked
      return
    }
    shared.send(command == "release" && e.state == "opened" ? "forget" : command,
                session: e.session, pid: e.pid)
  }

  @objc private func toggleOne(_ sender: NSMenuItem) {
    guard let e = sender.representedObject as? SharedEntry else { return }
    apply(e.state == "agent" ? "take_over" : "give_back", e)
  }

  @objc private func toggleConversation(_ sender: NSMenuItem) {
    guard let session = sender.representedObject as? String else { return }
    let group = shared.everything().first { $0.identity.session == session }
    guard let entries = group?.entries else { return }
    let takingOver = entries.contains { $0.state == "agent" }
    for e in entries where e.state != "opened" {
      apply(takingOver ? "take_over" : "give_back", e)
    }
  }

  @objc private func takeAll(_ sender: NSMenuItem) {
    for (_, entries) in shared.everything() {
      for e in entries where e.state == "agent" { apply("take_over", e) }
    }
  }

  @objc private func showOne(_ sender: NSMenuItem) {
    guard let e = sender.representedObject as? SharedEntry else { return }
    NSRunningApplication(processIdentifier: e.pid)?.activate()
  }

  @objc private func releaseOne(_ sender: NSMenuItem) {
    guard let e = sender.representedObject as? SharedEntry else { return }
    apply("release", e)
  }

  @objc private func releaseAll(_ sender: NSMenuItem) {
    for (_, entries) in shared.everything() {
      for e in entries { apply("release", e) }
    }
    refreshTitle()
  }
}

let statusBar = StatusBarController()

func cmdLock(_ params: [String: Any]) throws -> [String: Any] {
  try requireTrust()
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  // A human takeover is not the agent's to cancel. Re-locking used to reset the
  // mode to .agent — "re-asserting a lock reclaims control" — so the single most
  // natural thing for a blocked agent to try silently undid the pause the user had
  // just asked for. Measured: 接管 → desktop_lock → mode back to agent → typing
  // landed, with nothing on screen saying the pause had ended.
  //
  // The way back exists, but it has to be deliberate and it belongs to the user's
  // decision, not the agent's frustration: reclaim:true, documented as "only after
  // the user tells you to carry on".
  if onMain({ overlays.isUserControlled(pid) }), (params["reclaim"] as? Bool) != true {
    throw HelperError(
      "takeover_by_user: the user is driving \(app.localizedName ?? "this app") right now "
        + "(they pressed 接管/Take over). Re-locking would cancel that, so it is refused. "
        + "Wait and tell them you are waiting; they hand control back with 交还. Only if "
        + "they tell you in chat to carry on, call desktop_lock again with reclaim:true.")
  }
  // One custodian per app. Re-locking our own is idempotent; taking an app a
  // different agent already holds is refused, because the alternative is two sets
  // of overlays on one window and a 接管 button that pauses only one of the two
  // agents. The claim is an exclusive file create rather than a check against the
  // published state, which is a timer behind and loses the simultaneous race.
  if let owner = onMain({ shared.claimApp(pid) }) {
    let who = onMain { shared.custodian(of: pid) }
    throw HelperError(
      "custody_conflict: \(app.localizedName ?? "that app") is already under another agent's custody"
        + (who.map { " — \($0.origin), conversation \"\($0.conversation)\"" }
          ?? " (session \(owner))")
        + ". Two agents driving one window fight over focus and undo each other. "
        + "Wait for it to finish, pick a different app, or ask the user to release "
        + "it from the menu bar panel.")
  }
  let kb = (params["keyboard"] as? Bool) ?? true
  let name = app.localizedName ?? "app"
  let mode = onMain { overlays.lock(pid: pid, name: name, blockKeyboard: kb) }
  // Report what actually happened, not what was asked for. Creating the event tap
  // can fail, and "the user's keyboard is blocked" is the one claim this feature
  // is sold on — an agent told that falsely would trust a guard that isn't there.
  let kbActive = onMain { overlays.keyboardBlockActive }
  var out: [String: Any] = ["locked": appInfo(app), "mode": mode.rawValue, "keyboard": kb && kbActive]
  if kb && !kbActive {
    out["keyboardBlockFailed"] =
      "could not create the keyboard event tap; the overlay and the mouse block are "
      + "active but the user's typing still reaches the app"
  }
  // A lock with no visible window has nothing to cover and no button to press —
  // say so rather than leaving an invisible lock the user cannot see or escape.
  if onMain({ overlays.locks[pid]?.chip?.isVisible }) != true {
    out["overlayHidden"] =
      "the app has no window on screen right now (closed, minimized, or on another "
      + "Space), so nothing is drawn and there is no take-over button; the overlay "
      + "appears on its own once a window shows up"
  }
  return out
}

/// Removing the lock while the user is driving would erase the scrim, the 接管
/// button and the guard in one go — the pause would simply cease to exist, with
/// nothing on screen to say so. Measured before this check: unlock → type → the
/// keystroke landed in the app the user had paused. So the marker is not the
/// agent's to remove while a person is holding the app.
func refuseUnlockDuringTakeover(_ pid: pid_t) throws {
  guard onMain({ overlays.isUserControlled(pid) }) else { return }
  let name = onMain { overlays.locks[pid]?.name } ?? "that app"
  throw HelperError(
    "takeover_by_user: the user is driving \(name) right now, so releasing it is refused — "
      + "unlocking would take away the very marker and button they are using. Leave it in "
      + "place and wait; they hand control back with 交还, and they can release it "
      + "themselves from the menu bar panel.")
}

func cmdUnlock(_ params: [String: Any]) throws -> [String: Any] {
  // With no target, resolveApp falls back to the FRONTMOST app — which after a
  // micro-activation is the user's app, not the locked one. Unlocking that
  // reports success while the real lock stays on forever. If exactly one app is
  // locked, that is unambiguously the one meant; otherwise say so.
  if params["app"] == nil, params["pid"] == nil {
    let locked = onMain { overlays.locks.keys.sorted() }
    guard locked.count == 1, let only = locked.first else {
      throw HelperError(
        locked.isEmpty
          ? "nothing is locked"
          : "\(locked.count) apps are locked (pids \(locked.map(String.init).joined(separator: ", "))); "
            + "name the one to unlock explicitly")
    }
    let name = onMain { overlays.locks[only]?.name } ?? "?"
    try refuseUnlockDuringTakeover(only)
    onMain { overlays.unlock(only) }
    return ["unlocked": ["pid": only, "name": name]]
  }
  let app = try resolveApp(params)
  let pid = app.processIdentifier
  let wasLocked = onMain { overlays.locks[pid] != nil }
  try refuseUnlockDuringTakeover(pid)
  onMain { overlays.unlock(pid) }
  return ["unlocked": appInfo(app), "wasLocked": wasLocked]
}

func cmdLockStatus(_ params: [String: Any]) -> [String: Any] {
  // Apps the agent launched but never locked: the user sees these in the menu bar
  // panel as "not yours", so the agent should be able to see the same list rather
  // than losing track of windows it opened.
  let lockedPids = onMain { Set(overlays.locks.keys) }
  let opened = agentOpenedPids
    .filter { !lockedPids.contains($0) }
    .compactMap { NSRunningApplication(processIdentifier: $0) }
    .filter { !$0.isTerminated }
    .map { app -> [String: Any] in
      var d = appInfo(app)
      if let a = lastActionByPid[app.processIdentifier] {
        d["doing"] = a.verb
        d["secondsAgo"] = Int(Date().timeIntervalSince(a.at))
      }
      return d
    }
  // Who this session is, and what every OTHER agent on the machine is holding.
  // An agent that cannot see the others will happily start driving a window a
  // different conversation is already in the middle of.
  let others = onMain { shared.everything() }
    .filter { $0.identity.session != identity.session }
    .map { g -> [String: Any] in
      [
        "agent": g.identity.agent,
        "origin": g.identity.origin,
        "conversation": g.identity.conversation,
        "session": g.identity.session,
        "apps": g.entries.map { e -> [String: Any] in
          ["pid": e.pid, "name": e.name, "state": e.state, "doing": e.doing]
        },
      ]
    }
  return [
    "locks": onMain { overlays.status() },
    "openedByAgent": opened,
    "me": [
      "agent": identity.agent, "session": identity.session,
      "conversation": identity.conversation, "label": identity.label,
      "origin": identity.origin, "workspace": identity.workspace,
      "conversationTitle": identity.conversationTitle,
    ],
    "otherAgents": others,
  ]
}

/// Block the MAIN thread for a while, on purpose.
///
/// The keyboard block's worst failure is invisible: if the tap's callback cannot
/// answer in time the system disables it, the user's keys quietly start landing
/// again, and every indicator still says "blocked". That is not a hypothetical —
/// it happened here the moment some directory scanning was added to a main-thread
/// timer. The only way to keep a regression test honest about it is to reproduce
/// the condition, so this exists purely to let the suite stall main and check that
/// the block survives a short stall and releases after a long one.
///
/// Gated behind an environment variable, and absent from the MCP tool surface: an
/// agent must never be able to wedge the helper's main thread.
func cmdTestStallMain(_ params: [String: Any]) throws -> [String: Any] {
  guard ProcessInfo.processInfo.environment["AGENT_ON_MAC_TEST_HOOKS"] == "1" else {
    throw HelperError("test hooks are not enabled")
  }
  let ms = min((params["ms"] as? Int) ?? 500, 10_000)
  DispatchQueue.main.async { usleep(UInt32(ms) * 1000) }
  return ["stallingMainFor": ms]
}

// MARK: - main loop

func handle(_ cmd: String, _ params: [String: Any]) throws -> [String: Any] {
  currentCommand = cmd  // read by noteAction, via resolveApp / refs.lookup
  currentParams = params  // read by the destructive gate, same funnel
  switch cmd {
  case "health": return cmdHealth(params)
  case "lock": return try cmdLock(params)
  case "unlock": return try cmdUnlock(params)
  case "lock_status": return cmdLockStatus(params)
  case "identify": return cmdIdentify(params)
  case "set_label": return try cmdSetLabel(params)
  case "test_stall_main": return try cmdTestStallMain(params)
  case "apps": return cmdApps(params)
  case "read": return try cmdRead(params)
  case "menu": return try cmdMenu(params)
  case "click": return try cmdClick(params)
  case "set_value": return try cmdSetValue(params)
  case "type": return try cmdType(params)
  case "type_shell": return try cmdTypeShell(params)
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

// The takeover overlay draws real windows, which needs an initialized NSApplication.
// .accessory keeps the helper out of the Dock and out of the Cmd-Tab switcher, and
// stops it from ever becoming frontmost — the overlay must never take the user's focus.
let nsApp = NSApplication.shared
nsApp.setActivationPolicy(.accessory)
overlays.start()
// The one fixed place that answers "what is the agent doing on my machine" —
// see StatusBarController. Installed for the helper's whole life, not just while
// something is locked: a control you have to already be in a certain state to
// find is not a control.
statusBar.install()
overlays.updateTap()  // starts the timer that publishes state and claims the panel
// Leave no ghosts: a helper that exits without clearing its state file would keep
// its windows listed in every other agent's panel forever.
atexit { shared.retire() }
for sig in [SIGTERM, SIGINT, SIGHUP] {
  signal(sig) { _ in
    shared.retire()
    exit(0)
  }
}
nsApp.run()
