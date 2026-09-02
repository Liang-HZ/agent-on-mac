// Reads and drives the helper's menu bar panel the way a person would.
//
// Status items are invisible to CGWindowList, so the only way to see one — or to
// press something inside it — is the accessibility API, via the owning process's
// AXExtrasMenuBar. test/takeover.mjs uses this to assert that the panel lists the
// right apps in the right states and that its buttons actually work; without it
// the panel would be the one part of the takeover story with no coverage.
//
// Usage: aom-menubar list  <helper-pid>
//        aom-menubar press <helper-pid> <row-substring|-> <item-substring>
import AppKit
import ApplicationServices

let args = CommandLine.arguments
guard args.count >= 3, let pid = pid_t(args[2]) else {
  print("usage: aom-menubar list|press <pid> [row] [item]")
  exit(2)
}
let axApp = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(axApp, 3.0)

func attr(_ el: AXUIElement, _ n: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, n as CFString, &v) == .success ? v : nil
}
func kids(_ el: AXUIElement) -> [AXUIElement] {
  (attr(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}
func title(_ el: AXUIElement) -> String { attr(el, kAXTitleAttribute as String) as? String ?? "" }

/// 关掉一个**确实开着**的状态栏菜单。
///
/// 这里发的 Escape 走 `.cghidEventTap`，是**系统级**的：它不投给某个 pid，而是落到投递
/// 那一刻的前台应用。原来的写法无条件发——包括"先关掉可能残留的菜单"这种防御性调用，
/// 而绝大多数时候根本没有菜单开着。于是那个 Escape 落到了当时的前台应用身上。
///
/// 实测（2026-09-02）：跑测时前台通常是 Claude 桌面端，而 Escape 在它那里就是"中断当前
/// 会话"。直接注入一个 Escape 可复现：`LocalSessions.interrupt` 当场触发，同一秒里
/// HID 空闲计时器被清零（58ms），看起来就像"用户拒绝了这次工具调用"。四天里累计 60 余次，
/// 每次都掐掉一个正在执行的工具调用，而人根本没碰键盘。
///
/// 两道闸门，缺一不可：
///   1. 菜单没开就什么都不发 —— 没有要关的东西，这个 Escape 只会误伤别人。这是主闸门，
///      用 AX 直接看状态项下面有没有 AXMenu，是权威判据。
///   2. 前台不是被驱动的那个 helper 就不发 —— 菜单开着时它的宿主必然在前台；不在前台
///      就说明我们要关的菜单不在那儿。这是兜底。
/// 两道都过不去时**静默返回**：没关成最多让后续查找落空（本来就有重试和 NOT_FOUND 路径），
/// 而误发一个 Escape 是在别人的窗口上乱按。
func menuIsOpen(_ item: AXUIElement) -> Bool {
  kids(item).contains { (attr($0, kAXRoleAttribute as String) as? String) == "AXMenu" }
}

func closeMenu(_ item: AXUIElement) {
  guard menuIsOpen(item) else { return }
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
  let src = CGEventSource(stateID: .hidSystemState)
  for down in [true, false] {
    CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: down)?.post(tap: .cghidEventTap)
    usleep(20_000)
  }
}

guard let extras = attr(axApp, "AXExtrasMenuBar"),
  let statusItem = kids(extras as! AXUIElement).first
else {
  print("NO_STATUS_ITEM")
  exit(1)
}

// The badge is readable without opening anything — it is the at-a-glance answer.
if args[1] == "badge" {
  print("badge:\(title(statusItem))")
  exit(0)
}

// Start from a closed menu. A menu left open by a previous invocation swallows
// the press that is meant to open ours, and the item lookup then fails against a
// stale tree — which showed up as an intermittent NOT_FOUND.
closeMenu(statusItem)
usleep(300_000)
AXUIElementPerformAction(statusItem, kAXPressAction as CFString)
usleep(700_000)

func find(_ root: AXUIElement, _ needle: String, depth: Int = 0) -> AXUIElement? {
  if depth > 4 { return nil }
  for c in kids(root) {
    if title(c).contains(needle) { return c }
    if let hit = find(c, needle, depth: depth + 1) { return hit }
  }
  return nil
}

/// 按序收集**全部**匹配。press 只取第一个匹配是不够的：对话头的标题是
/// 「agent · 工作区路径（本会话）」，而测试常在以应用目录命名的工作区里跑
/// （aom-fixture-collisions），头的标题就含有 "aom-fixture" 这个子串，会
/// 抢在真正的行之前被匹配到——2026-09-01 下午 continuity 在 worktree 里
/// 三次必现的 NOT_FOUND 就是它。press 拿到候选列表后按「是否带子菜单」
/// 过滤出真正的条目行（见 press 分支内的注释），头这种纯展示的假命中
/// 根本不去按。
func findAll(_ root: AXUIElement, _ needle: String, into out: inout [AXUIElement], depth: Int = 0) {
  if depth > 4 { return }
  for c in kids(root) {
    if title(c).contains(needle) { out.append(c) }
    findAll(c, needle, into: &out, depth: depth + 1)
  }
}

if args[1] == "list" {
  func dump(_ el: AXUIElement, _ indent: String, _ depth: Int) {
    if depth > 3 { return }
    for c in kids(el) {
      let t = title(c)
      if !t.isEmpty { print("\(indent)\(t.replacingOccurrences(of: "\n", with: " ⏎ "))") }
      dump(c, indent + "  ", depth + 1)
    }
  }
  dump(statusItem, "", 0)
  closeMenu(statusItem)
  exit(0)
}

if args[1] == "press", args.count >= 5 {
  let rowNeedle = args[3]
  let itemNeedle = args[4]
  // Opening a submenu is asynchronous, so poll for the item instead of pressing
  // once and hoping the tree has caught up.
  func pressRowAndHunt(_ row: AXUIElement) -> AXUIElement? {
    AXUIElementPerformAction(row, kAXPressAction as CFString)
    for _ in 0..<10 {
      usleep(200_000)
      if let hit = find(row, itemNeedle) { return hit }
    }
    return nil
  }
  if rowNeedle == "-" {
    if let t = find(statusItem, itemNeedle) {
      AXUIElementPerformAction(t, kAXPressAction as CFString)
      print("pressed:\(title(t))")
      exit(0)
    }
    print("NOT_FOUND item=\(itemNeedle)")
    closeMenu(statusItem)
    exit(1)
  }
  // 候选必须在同一次打开的菜单里逐个试：关掉重开会让 menuNeedsUpdate 重建
  // 全部条目，手里的 AX 句柄全部作废。行候选只认带子菜单的（实测：条目行
  // kids=1，对话头与「来自…」信息行 kids=0）——无动作的展示行按下不但无
  // 效，还会终结菜单跟踪，让后续候选全部落空，所以直接不按它们。
  var candidates: [AXUIElement] = []
  findAll(statusItem, rowNeedle, into: &candidates)
  let rows = candidates.filter { !kids($0).isEmpty }
  for row in rows {
    if let hit = pressRowAndHunt(row) {
      AXUIElementPerformAction(hit, kAXPressAction as CFString)
      print("pressed:\(title(hit))")
      exit(0)
    }
  }
  print("NOT_FOUND row=\(rowNeedle) item=\(itemNeedle) matched=\(candidates.count) rows=\(rows.count)")
  closeMenu(statusItem)
  exit(1)
}

closeMenu(statusItem)
print("bad arguments")
exit(2)
