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
import { startClient, sleep, check, skipHid, failures, skips, ROOT } from "./lib/client.mjs";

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
try {
  execSync("pkill -f aom-fixture");
} catch {}
const fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);

const c = startClient({ AGENT_ON_MAC_STATE_DIR: STATE });
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const APP = { app: "aom-fixture" };
const status = async () => {
  const r = await c.tool("desktop_query", { ...APP, filter: { text: "status:", actionable: false } });
  return (r.texts || []).find((t) => t.startsWith("status:")) ?? "";
};
const frontmost = async () =>
  (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name;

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
try {
  execSync("pkill -f aom-blindwindows");
} catch {}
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

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
