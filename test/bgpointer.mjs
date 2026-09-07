// 后台鼠标：不抢焦点、不借光标，也能把点击送进去。
//
// 为什么需要它：AX 够不着的控件（自绘视图、Canvas）只能靠坐标点击，而公开接口的
// 坐标点击必须走完 WindowServer 的完整路由——那条路要求窗口可见、要短暂抢前台、
// 并且和人共用同一个光标。实测过：`CGEventPostToPid` 的鼠标事件到得了进程，却带着
// windowNumber 0，AppKit 无处可送就丢了（见 docs/DESIGN.md）。
//
// 这套断言不假设实现方式，只钉住三件事：
//   1. 这条路能不能用，必须是**实测出来的**，不是"符号在就算有"；
//   2. 能用的时候，点击必须在「前台没变、没有借焦点」的前提下真的生效；
//   3. 不能用的时候，必须回落到原来的路并**明说走的是哪条**——绝不假装。
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startClient, sleep, check, skipHid, failures, skips, ROOT, frontFromList } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

// 隔离的状态目录，理由和 resilience/destructive 一样：坐标点击要过危险操作闸门，
// 而闸门的默认策略是 ask。这里有一个落点**故意**被一个 AX 看不见的窗口盖住（下面
// 那段窗口寻址用例），闸门对它失败偏安全 —— 用真实状态目录跑的话，那一下会弹出真
// 的确认面板，然后在没人应答的 60 秒里挂死。带上机器主人在无人值守时会写的那条设
// 置（allow），这套断言测的才是"投给哪个窗口"，而不是闸门。
const STATE = mkdtempSync(join(tmpdir(), "aom-bgpointer-"));
writeFileSync(join(STATE, "config.json"), JSON.stringify({ destructive: { mode: "allow" } }));

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}
reapOrphans(["aom-fixture"]);
const fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);

const c = startClient({ AGENT_ON_MAC_STATE_DIR: STATE });
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
// **按自己 spawn 的 pid 寻址，不按名字。** `aom-fixture` 这个名字在这台机器上有歧义：
// 可以同时跑好几个 agent 会话、好几份检出，还有实验脚本会拉起自己的 fixture 实例。
// 名字解析拿到的是进程表先给出来的那一个——读到别人的实例，断言读回的就是别人的状态
// （2026-09-06 实测：一个并行会话的复现脚本拉起了第二个同名 fixture，reach 因此红了两次）。
// 这和「按名字 pkill」是同一类错：按名字寻址别人的进程。
const APP = { pid: fixture.pid };
const status = async () => {
  const r = await c.tool("desktop_query", { ...APP, filter: { text: "status:", actionable: false } });
  return (r.texts || []).find((t) => t.startsWith("status:")) ?? "";
};
const frontmost = async () =>
  frontFromList(await c.tool("desktop_app", { op: "list" }))?.name;

const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}

// 1. 自检必须回答这条路能不能用，而且答案是量出来的
check(
  "status: 报告后台指针通道可不可用",
  typeof health.backgroundPointer === "string" &&
    ["available", "unavailable"].includes(health.backgroundPointer),
  JSON.stringify(health)
);

const before = await frontmost();
// 用一个没有任何 AX 动作的目标：拖拽板是自绘视图，AX 通道对它无能为力，
// 正是坐标点击存在的理由。按钮反而会被 AX 路径抢走，测不到我们要测的东西。
const pad = (
  await c.tool("desktop_query", {
    ...APP,
    filter: { text: "Fixture DragPad", actionable: false },
    fields: "frames",
  })
).nodes.find((n) => n.frame && n.frame[2] > 50);
check("前提：找得到自绘的拖拽板", !!pad, JSON.stringify(pad || {}));

if (pad) {
  const [x, y, w, h] = pad.frame;
  const res = await c
    .tool("desktop_pointer", { ...APP, x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) })
    .catch((e) => ({ error: String(e.message) }));
  await sleep(500);
  const after = await frontmost();
  const st = await status();

  check("pointer: 结果里明说走的是哪条通道", typeof res.method === "string", JSON.stringify(res).slice(0, 200));

  if (health.backgroundPointer === "available") {
    check("pointer: 走的是事件记录通道", res.method === "event_record", JSON.stringify(res).slice(0, 200));
    check("pointer: 没有借焦点", res.activated === false, JSON.stringify(res).slice(0, 160));
    check("pointer: 用户的前台应用没被动过", after === before, `${before} -> ${after}`);
    check("pointer: 点击真的落进了应用", /click|down|up/.test(st), st);
  } else {
    skipHid(`后台指针通道在这台机器上不可用（${health.backgroundPointerNote || "无说明"}）——回落路径仍须自报家门`);
    check(
      "pointer: 不可用时回落，并明说走的是老路",
      res.method === "hid_activated" || /interference|offscreen/.test(res.error || ""),
      JSON.stringify(res).slice(0, 200)
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 点击只是鼠标的一半。拖拽和滚轮如果还借焦点，"后台鼠标"这个说法就是半句真话——
// 而半句真话在这个项目里比没做更糟。
const before2 = await frontmost();
if (pad) {
  const [x, y, w, h] = pad.frame;
  const drag = await c
    .tool("desktop_pointer", {
      ...APP,
      op: "drag",
      from_x: x + 20,
      from_y: y + 20,
      to_x: x + w - 20,
      to_y: y + h - 20,
    })
    .catch((e) => ({ error: String(e.message) }));
  await sleep(500);
  // 点击那条已经按「这台机器上这条通道可不可用」决定跳过还是断言；拖拽和滚轮当初漏了
  // 同一道门，于是通道不可用时它们**必红**——而那时产品回落到 hid_activated 是**正确
  // 行为**，判红等于要求功能违反自己的设计。实测撞到过（三遍 --bg 的第三遍：
  // `通道=unavailable … method:"hid_activated"`，同一跑里点击那两条老老实实跳过了）。
  if (health.backgroundPointer !== "available") {
    skipHid(`拖拽走后台通道 — 这台机器上后台指针通道不可用（${health.backgroundPointerNote || "无说明"}），回落到 hid_activated 是对的`);
  } else
  check(
    "拖拽也走后台通道，不借焦点",
    drag.method === "event_record" && drag.activated === false,
    // 自检的答案一起带上：这条红是"产品走错了路"还是"这台机器上这条路本来就不可用"，
    // 分辨点只有它，而点击那条是靠它来决定跳过的。缺了它，现场无法归因。
    `通道=${health.backgroundPointer} ${JSON.stringify(drag).slice(0, 180)}`
  );
  check(
    "拖拽真的落进了应用（自绘板报出了终点坐标）",
    /drag-up:/.test(await status()),
    await status()
  );
}

const scroll = await c
  .tool("desktop_pointer", { ...APP, op: "scroll", ref: pad?.ref, dy: -3 })
  .catch((e) => ({ error: String(e.message) }));
if (health.backgroundPointer !== "available") {
  skipHid(`滚轮不借焦点 — 这台机器上后台指针通道不可用（${health.backgroundPointerNote || "无说明"}），回落到 hid_activated 是对的`);
} else
check(
  "滚轮不借焦点（走 AX 滚动条或事件记录，就是不走微激活）",
  scroll.method !== "hid_activated",
  `通道=${health.backgroundPointer} ${JSON.stringify(scroll).slice(0, 180)}`
);
check(
  "整段鼠标操作下来，用户的前台一次都没被动过",
  (await frontmost()) === before2,
  `${before2} -> ${await frontmost()}`
);

// ─────────────────────────────────────────────────────────────────────────
// 事件记录是**按窗口寻址**的，所以"投给哪个窗口"就是这条路的全部正确性。
//
// 微信实测（2026-09-01）：搜索下拉是另一个窗口浮在主窗口上，无障碍树里完全没有它
// （AXWindows 看不到，desktop_app{op:"windows"} 也列不出）。照着截图算准的坐标点
// 下去，事件被投给了 AX 唯一看得见的那个窗口——主窗口——于是穿透到下面的会话列表，
// 打开了错误的会话；返回是 {"ok": true, "method": "event_record"}。
//
// 「点错了还报成功」正是这个仓库写死不许发生的那一类。裸坐标的意思是"这个像素上的
// 东西"，那就必须以屏幕上压在最上面的窗口为准——那是窗口服务器才知道的事，AX 不知道。
const BLIND = join(ROOT, "bin", "aom-blindwindows");
const BLIND_SRC = join(ROOT, "test/fixture/blindwindows.swift");
if (!existsSync(BLIND) || statSync(BLIND).mtimeMs < statSync(BLIND_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${BLIND}" "${BLIND_SRC}"`, {
    stdio: "inherit",
  });
}
reapOrphans(["aom-blindwindows"]);
const overlay = spawn(BLIND, ["overlay"], { stdio: "ignore" });
await sleep(1500);
// 按 pid 寻址，不按名字。名字在两个实例同时在跑时是歧义的（另一个会话的套件、
// 或者有人手工起了一个 fixture 在探测），而 spawn() 返回的 pid 一点都不歧义——
// 我们手里本来就有它，之前只是没用。撞上时旧写法不会静默出错，但会红在一个和
// 当次改动毫无关系的地方，查的成本远高于修的成本。
const OV = { pid: overlay.pid };
const ovTexts = async () => (await c.tool("desktop_query", { ...OV, max: 60 })).texts || [];
const ovLine = async (prefix) => (await ovTexts()).find((t) => t.startsWith(prefix)) ?? "";

const geom = await ovLine("geom:");
const num = (k) => Number((geom.match(new RegExp(`${k}=(-?\\d+)`)) || [])[1]);
const rect = (k) =>
  (geom.match(new RegExp(`${k}=(-?\\d+),(-?\\d+),(-?\\d+),(-?\\d+)`)) || [])
    .slice(1)
    .map(Number);
const panelRect = rect("panel");
const panelWin = num("panelwin");
const mainWin = num("mainwin");
check(
  "前提：fixture 报出了面板的位置和两个窗口号",
  panelRect.length === 4 && Number.isFinite(panelWin) && Number.isFinite(mainWin),
  geom
);

// 前提之二：这个面板对 AX 完全不存在——正是微信下拉的处境。拿不到这个前提，
// 下面测的就是别的东西了。
const listed = await c.tool("desktop_app", { op: "windows", ...OV });
check(
  "前提：AX 只承认主窗口，浮在上面的面板它看不见",
  (listed.windows || []).length === 1 && /Blind Windows/.test(listed.windows[0].title || ""),
  JSON.stringify(listed.windows)
);

if (panelRect.length === 4 && health.backgroundPointer === "available") {
  const [px, py, pw, ph] = panelRect;
  const cx = px + Math.floor(pw / 2);
  const cy = py + Math.floor(ph / 2);
  const beforeFront = await frontmost();
  const hit = await c
    .tool("desktop_pointer", { ...OV, x: cx, y: cy })
    .catch((e) => ({ error: String(e.message) }));
  await sleep(600);
  const where = await ovLine("hit:");
  const which = await ovLine("btn:");
  check(
    "裸坐标点击落进屏幕上压在最上面的那个窗口（面板），不是 AX 唯一看得见的主窗口",
    /^hit: panel/.test(where),
    `${where} | ${JSON.stringify(hit).slice(0, 120)}`
  );
  check(
    "…下面那个按钮一次都没被按到（这正是当时点开错误会话的那一下）",
    which === "btn: panel-button",
    `${which} | ${where}`
  );
  check(
    "…而且结果里报出的投递窗口就是面板那个窗口",
    hit.window === panelWin,
    `报的是 ${hit.window}，面板是 ${panelWin}，主窗口是 ${mainWin}`
  );
  check("…这一下依然没有借焦点", hit.activated === false && (await frontmost()) === beforeFront, JSON.stringify(hit).slice(0, 140));

  // 拖拽和滚轮走的是同一套窗口寻址。点击修好了而它们没修，等于"半句真话"——
  // 三条路各有各的调用点，共用的只是那个查窗口的函数，回归不会互相提醒。
  const [dx0, dy0] = [px + 60, py + 40];
  const drag2 = await c
    .tool("desktop_pointer", { ...OV, op: "drag", from_x: dx0, from_y: dy0, to_x: dx0 + 120, to_y: dy0 + 50 })
    .catch((e) => ({ error: String(e.message) }));
  check(
    "拖拽也投给最上面那个窗口（面板），不是 AX 看得见的主窗口",
    drag2.window === panelWin,
    `${JSON.stringify(drag2).slice(0, 140)} 面板=${panelWin} 主窗口=${mainWin}`
  );
  const scroll2 = await c
    .tool("desktop_pointer", { ...OV, op: "scroll", x: dx0, y: dy0, dy: -2 })
    .catch((e) => ({ error: String(e.message) }));
  await sleep(300);
  check(
    "滚轮同理：走事件记录，且没有借焦点",
    scroll2.method === "event_record" && scroll2.activated === false,
    JSON.stringify(scroll2).slice(0, 160)
  );
} else if (health.backgroundPointer !== "available") {
  skipHid("窗口寻址用例 — 后台指针通道在这台机器上不可用");
}
// 无 ref 的截图该截哪一扇：这个 fixture 正好是「主窗口 480×348 在 layer 0，上面浮着
// 一块 400×140 的 .floating 面板」。B-2 那轮把层级判据统一成 `< CHROME_WINDOW_LAYER`
// 之后，截到的变成了那块 140pt 高的浮层（实测 2026-09-05）——浮层、下拉、气泡都在
// layer 0 之上，而 sheet 和对话框就在 layer 0，所以「先在 layer 0 里取最前的一扇」
// 两头都对。
{
  const shot = await c.toolErr("desktop_screenshot", { ...OV });
  const s = shot.ok ?? shot;
  if (shot.error && /screen_recording_not_granted/.test(shot.error)) {
    skips();
    console.log("skip 截图选窗 — 没有屏幕录制授权");
  } else {
    // 判据是**哪一扇窗**，不是这台机器的缩放。原来写死 960x696（480×348 @2x），
    // 于是窗口落在一块 1x 显示器上时（外接显示器、或者机器此刻的主显示器是一块虚拟屏）
    // 这条就红，红的理由和它要验的事情毫无关系。现在按「窗口的点尺寸 × 这块屏的缩放」
    // 判，1x 和 2x 都算对，而那块浮层（400×140 点）在任何缩放下都不会被误判成它。
    const scale = s.width && s.height ? s.width / 480 : 0;
    check(
      "无 ref 的截图截的是应用的窗口（480x348 点），不是浮在上面的那块面板（400x140 点）",
      (scale === 1 || scale === 2) && s.height === 348 * scale,
      `${s.width}x${s.height} → 缩放 ${scale}（面板在同样缩放下会是 ${400 * (scale || 1)}x${140 * (scale || 1)}）`
    );
  }
}

overlay.kill();
await sleep(500);

// ── 第二级：应用一个窗口都不在「在屏列表」里的时候 ─────────────────────────
//
// `CGWindowListCopyWindowInfo` 的 `.optionOnScreenOnly` 会被**当前 Space 过滤**，
// 和 `kAXWindowsAttribute` 一模一样（DESIGN.md §7）。前台是个全屏应用时，其余应用
// 整个掉出那个列表——真微信实测：在屏 0 个、全量 22 个。只用在屏列表的话，等于把一个
// 被 Space 过滤的源换成了另一个，bug 只是挪了个位置。
//
// fixture 用 orderOut 造出同一个结构：两个**重叠**的真窗口都不在在屏列表里，AX 只
// 认下面那个。不可见窗口没有鼠标跟踪，所以按钮不会被按下——这条断言钉的是**投递到了
// 哪个窗口**，那正是这一级负责决定、也正是当时投错的那一格。
const ZORDER = join(ROOT, "bin", "aom-zorder");
if (!existsSync(ZORDER) || statSync(ZORDER).mtimeMs < statSync(join(ROOT, "test/fixture/zorder.swift")).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${ZORDER}" "${join(ROOT, "test/fixture/zorder.swift")}"`, { stdio: "inherit" });
}
const offlist = spawn(BLIND, ["offlist"], { stdio: "ignore" });
const OFF = { pid: offlist.pid };
await sleep(1500);
// 这一段读的是 **offlist 实例**的几何，不是 overlay 的：overlay 在上面已经被
// 杀掉了。按名字寻址时这个区别是隐形的（名字会解析到还活着的那个），换成按 pid
// 之后它就是显式的 —— 这正是按 pid 寻址的价值：谁在被读，代码上写得出来。
const offLine = async (prefix) =>
  ((await c.tool("desktop_query", { ...OFF, max: 60 })).texts || []).find((t) =>
    t.startsWith(prefix)
  ) ?? "";
const offGeom = await offLine("geom:");
const offRect = ((offGeom.match(/offlist=(-?\d+),(-?\d+),(-?\d+),(-?\d+)/) || []).slice(1)).map(Number);
const offWin = Number((offGeom.match(/offlistwin=(\d+)/) || [])[1]);
const offMain = Number((offGeom.match(/mainwin=(\d+)/) || [])[1]);
// 前提：这个应用在「在屏列表」里一个窗口都没有。aom-zorder 读的就是那个列表。
const onScreenOwners = execSync(`"${ZORDER}"`).toString();
check(
  "前提：这个应用一个窗口都不在在屏列表里（跨 Space 时就是这个样子）",
  !/aom-blindwindows/.test(onScreenOwners) && offRect.length === 4,
  `${offGeom} | zorder 里有没有它: ${/aom-blindwindows/.test(onScreenOwners)}`
);
if (offRect.length === 4 && health.backgroundPointer === "available") {
  const ox = offRect[0] + Math.floor(offRect[2] / 2);
  const oy = offRect[1] + Math.floor(offRect[3] / 2);
  const offHit = await c
    .tool("desktop_pointer", { ...OFF, x: ox, y: oy })
    .catch((e) => ({ error: String(e.message) }));
  await sleep(600);
  const offWhere = await offLine("hit:");
  check(
    "在屏列表为空时，仍然投给真正压在上面的那个窗口，而不是 AX 认得的那个",
    offHit.window === offWin,
    `报的是 ${offHit.window}，上面那个是 ${offWin}，AX 认的主窗口是 ${offMain}`
  );
  check(
    "…应用确认事件进的就是那个窗口，窗口内坐标也对得上",
    new RegExp(`^hit: offlist@${ox - offRect[0]},${oy - offRect[1]} win:${offWin}$`).test(offWhere),
    offWhere
  );
}
offlist.kill();

// ---------------------------------------------------------------------------
// 表格行：坐标点击选不中，和 visible 没按滚动区裁剪
//
// 两条都是 2026-09-05 的矩阵实测出来的（docs/MATRIX-notes.md 第六节 1、2）：
//
//   1. 同一发事件记录点击，落在 NSButton 上点得中、落在 NSTableView 的行上点不中。
//      根因是 AppKit 的派送：NSTableView 不重写 `acceptsFirstMouse:`，窗口不是 key
//      的时候这一发 mouseDown 在到达视图之前就被吞了。判决实测：把 fixture activate
//      之后同一条代码路径立刻选中（`row:2`、`row:3`）。helper 侧改不了投递，改的是
//      选路——落在行上就走 AX 的选中，`method` 写 `ax_select_row`。
//   2. 滚出视口的行，AXPosition 照样答它在文档坐标里的位置，只跟窗口 frame 求交
//      拦不住（实测：行在滚动区上方 116pt 仍被报成 visible，照那个坐标点下去点开了
//      窗口顶部的另一个控件）。裁剪要把祖先方向上的 AXScrollArea 也算进去。
{
  const rows = async () => {
    const q = await c.tool("desktop_query", { ...APP, fields: "frames", max: 3000 });
    return (q.nodes || []).filter((n) => /^Long-/.test(String(n.text ?? n.name ?? "")));
  };
  const list = await rows();
  check("长列表的 40 行都读得到", list.length === 40, `读到 ${list.length} 行`);
  if (list.length === 40) {
    const first = list[0];
    const last = list[39];
    check(
      "视口里的第一行有 visible",
      Array.isArray(first.visible) && !first.offscreen,
      JSON.stringify(first)
    );
    check(
      "…而且 visible 比 frame 窄（被滚动区裁掉了右边），不是原样抄一份",
      Array.isArray(first.visible) && first.visible[2] <= first.frame[2],
      `frame=${JSON.stringify(first.frame)} visible=${JSON.stringify(first.visible)}`
    );
    check(
      "没滚动到的最后一行不给 visible，只给 offscreen —— 它在视口外，没有能点的坐标",
      last.visible === undefined && last.offscreen === true,
      JSON.stringify(last)
    );

    // 坐标点击落在视口内的第一行上：不该静默失效
    const v = first.visible;
    const hit = await c
      .tool("desktop_pointer", {
        ...APP, x: v[0] + v[2] / 2, y: v[1] + v[3] / 2,
      })
      .catch((e) => ({ error: String(e.message) }));
    await sleep(600);
    const where = await status();
    check(
      "坐标点在表格行上：选中它，而且 method 如实说走的是 AX 不是事件记录",
      hit.method === "ax_select_row",
      JSON.stringify(hit).slice(0, 200)
    );
    check(
      "…应用那边确认行真的被选中了（这一条以前是静默失效）",
      where === "status: long:row0",
      where
    );
  }

  // read_window 侧同一条裁剪规则
  const rw = await c.tool("desktop_read_window", { ...APP });
  const flat = [];
  (function walk(n) { if (!n) return; flat.push(n); (n.children || []).forEach(walk); })(rw.root ?? rw.tree ?? rw);
  const rwRows = flat.filter((n) => /^Long-/.test(String(n.value ?? n.name ?? "")));
  check(
    "read_window 也按滚动区裁剪：滚出视口的行报 offscreen",
    rwRows.length > 0 && rwRows[rwRows.length - 1].offscreen === true,
    `${rwRows.length} 行，最后一行 ${JSON.stringify(rwRows[rwRows.length - 1] ?? null)}`
  );
}

// ---- 事件记录搬不动窗口：判据是「按钮按着」这个状态，不是事件有没有送到 ----
//
// 这条守的是一个**已经查清的不可能**（docs/NO-FOREGROUND-ROUTES.md「事件记录拖标题栏
// 为什么搬不动窗口」）。为什么值得留一条断言：它是一条随时可能被人重新拾起的路
// （"按住标题栏拖过去"听起来是最自然的搬窗方式），而失败的样子——窗口纹丝不动、
// 没有任何错误——会让人以为是坐标算错了、步数不够、间隔太短，然后再试一遍。
// 这一条把真正的判据钉住：**事件全都送到了，`pressedMouseButtons` 全程是 0。**
{
  const PROBE = join(ROOT, "bin", "aom-dragprobe");
  const PROBE_SRC = join(ROOT, "test/fixture/dragprobe.swift");
  if (!existsSync(PROBE) || statSync(PROBE).mtimeMs < statSync(PROBE_SRC).mtimeMs) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${PROBE}" "${PROBE_SRC}"`,
      { stdio: "inherit" });
  }
  reapOrphans(["aom-dragprobe"]);
  const seen = [];
  const probe = spawn(PROBE, ["300,320,520,380"], { stdio: ["ignore", "pipe", "inherit"] });
  probe.stdout.on("data", (d) =>
    String(d).split("\n").filter(Boolean).forEach((l) => seen.push(l)));
  const P = { pid: probe.pid };
  const frame = async () => (await c.tool("desktop_app", { op: "windows", ...P })).windows?.[0]?.frame;
  // 定睡 1600ms 取一次，机器忙的时候探针还没开出窗口，于是整段静默跳过——**跳过不是绿**，
  // 而这是我们自己 spawn 的进程，它开不出窗口是一件该查的事，不是环境条件。
  // 轮询到位再取样（上限 15s），到不了就红，并说清是没起来还是起来了读不到。
  let f0 = null;
  for (let i = 0; i < 60 && !Array.isArray(f0); i++) {
    await sleep(250);
    f0 = await frame();
  }
  check(
    "precondition: 拖拽探针开出窗口了（我们自己 spawn 的进程，读不到就是该查的事）",
    Array.isArray(f0),
    `probe pid ${probe.pid} exit=${probe.exitCode} · 它自己报的行：${JSON.stringify(seen.slice(0, 3))}`
  );
  if (!Array.isArray(f0)) {
    // 上面那条已经红了；下面几条依赖它，没有可断言的现场
  } else {
    const mark = seen.length;
    const from = { x: f0[0] + f0[2] / 2, y: f0[1] + 10 };   // 标题栏中点 +10px
    const to = { x: from.x + 180, y: from.y };
    const r = await c.tool("desktop_pointer", {
      op: "drag", ...P, from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y,
    });
    await sleep(600);
    const f1 = await frame();
    const got = seen.slice(mark);
    const kinds = got.map((l) => Number(/type=(\d+)/.exec(l)?.[1]));
    const buttons = [...new Set(got.map((l) => Number(/buttons=(\d+)/.exec(l)?.[1])))];
    console.log(`drag on the titlebar: ${got.length} events in the target, buttons=${JSON.stringify(buttons)}, `
      + `frame ${JSON.stringify(f0)} -> ${JSON.stringify(f1)}`);
    check("拖标题栏走的是事件记录（不激活、不动真光标）",
      r.method === "event_record" && r.activated === false, JSON.stringify(r));
    check("事件**全都送到了**目标进程（down + 若干 dragged + up，窗口号正确）",
      kinds.includes(1) && kinds.includes(2) && kinds.filter((k) => k === 6).length >= 4
        && got.every((l) => l.includes(`win=`)),
      `types=${JSON.stringify(kinds)}`);
    check("而 pressedMouseButtons 全程是 0 —— 这条路按设计不碰窗口服务器的按钮状态",
      buttons.length === 1 && buttons[0] === 0, JSON.stringify(buttons));
    check("所以窗口没动，而且 AppKit 一次都没自己改过窗口位置（setFrame/setFrameOrigin 无痕）",
      f1[0] === f0[0] && f1[1] === f0[1] && !got.some((l) => /setFrame/.test(l)),
      `${JSON.stringify(f0)} -> ${JSON.stringify(f1)}`);
  }
  probe.kill();
}

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
