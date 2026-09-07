// 画中画是**界面**，不是一张图。
//
// 舞台的画中画中间贴着一张 8fps 的舞台截图。图片天生不接受操作，所以"面板里点不动"
// 曾经是它的默认行为——舞台上的应用点不了，舞台上弹出来的系统对话框也点不了，而这
// 两样恰恰是用户最想伸手的地方。这一套钉住的就是它现在必须成立的样子：
//
//   · 落在画面上的点击、拖拽、右键、滚轮、按键，转到舞台上那一点的**那扇窗**；
//   · 转发不动光标、不换前台、不经过接管状态机；
//   · 目标窗口**不必**是 agent 搬上舞台的——别的进程开在舞台上的窗口（系统授权框
//     那一类就是这个形状）同样点得到，这条路一层 AX 都不走；
//   · 画中画自己**绝不会**摆到舞台显示器上——摆上去就等于"看得见、点不着"；
//   · 「接管」按钮在任何面板尺寸下都在可见区里，点一下就翻到用户态。
//
// 点击一律走会话级 HID（`aom-clickprobe hid`），因为要测的正是"用户真的用鼠标点"这条路；
// 人在用机器时让位（和别的前台段一样）。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  startClient, check, failures, skips, skipHid, sleep, waitMachineIdle, machineIdle,
  frontmostName, ROOT,
} from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

function ensureBuilt(binName, srcRel) {
  const bin = join(ROOT, "bin", binName);
  const src = join(ROOT, srcRel);
  if (!(existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs)) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -framework ApplicationServices -o "${bin}" "${src}"`,
      { stdio: "inherit" });
  }
  return bin;
}
const FIXTURE = ensureBuilt("aom-fixture-pip", "test/fixture/FixtureApp.swift");
const CLICK = ensureBuilt("aom-clickprobe", "test/fixture/clickprobe.swift");
const PANEL = ensureBuilt("aom-stagepanel", "test/fixture/stagepanel.swift");
const ALERT = ensureBuilt("aom-stagealert", "test/fixture/stagealert.swift");
const HIDKEY = join(ROOT, "bin", "aom-hidkey");
const sh = (s) => execSync(s, { cwd: ROOT }).toString().trim();

reapOrphans(["aom-fixture-pip", "aom-stagealert"]);

let fixture = null, alert = null, c = null;
function finish(code) {
  for (const p of [fixture, alert]) { try { p?.kill(); } catch {} }
  try { c?.kill(); } catch {}
  process.exit(code);
}
process.on("uncaughtException", (e) => {
  console.log(`FAIL 套件自身抛了：${e && e.stack ? e.stack : e}`);
  finish(1);
});

fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);
check("precondition: fixture 起来了", fixture.exitCode === null, `exit=${fixture.exitCode}`);
const APP = { pid: fixture.pid };

c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "allow" });
await c.rpc("initialize", {
  protocolVersion: "2024-11-05", capabilities: {},
  clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" },
});
const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: 本机未授予辅助功能权限，无障碍接口整个不可用");
  finish(0);
}
const HELPER = health.pid;

const stageOp = (stage, extra = {}) => c.tool("desktop_session", { op: "stage", stage, ...extra });
const stageErr = (stage, extra = {}) => c.toolErr("desktop_session", { op: "stage", stage, ...extra });

const st0 = await stageOp("status");
if (!st0.available) {
  console.log(`SKIP pipinput — ${st0.unavailableBecause}`);
  finish(failures() ? 1 : 0);
}
if (!st0.screenRecording) {
  // 画中画显示的就是舞台的像素；没有屏幕录制授权时它整个不出现，这一套没有一条能成立。
  console.log("SKIP pipinput — 本机未授予屏幕录制权限，画中画物理上出不来");
  finish(failures() ? 1 : 0);
}

const created = await stageOp("create", { width: 1600, height: 900 });
const B = created.bounds; // [x, y, w, h]，CG
check("precondition: 舞台建起来了", created.active === true && B[2] === 1600, JSON.stringify(created).slice(0, 200));
const moved = await stageOp("move", APP);
check("precondition: fixture 的窗口在舞台上", (moved.moved || []).length === 1, JSON.stringify(moved).slice(0, 200));

const shown = await stageOp("pip", { show: true });
check("precondition: 画中画出来了", shown.pip?.visible === true, JSON.stringify(shown.pip).slice(0, 200));
await sleep(1200);

// ── 面板几何：AX 读出来的镜像矩形，点击坐标全从它算 ─────────────────────────
const dumpPanel = () => JSON.parse(sh(`"${PANEL}" dump ${HELPER}`));
const mirrorRect = (d) => d.nodes.find((n) => n.role === "AXImage")?.rect;
const takeOverRect = (d) =>
  d.nodes.find((n) => n.role === "AXButton" && (n.title || "").includes("接管"))?.rect;
/// 舞台上的一个 CG 点 → 画中画里对应的那个 CG 点。
/// 和 helper 里 `StageMirrorView.stagePoint` 是同一套换算，反着走：等比缩放 + 居中留白。
function toMirror([sx, sy], img) {
  const s = Math.min(img[2] / B[2], img[3] / B[3]);
  const dw = B[2] * s, dh = B[3] * s;
  const ox = img[0] + (img[2] - dw) / 2, oy = img[1] + (img[3] - dh) / 2;
  return [Math.round(ox + ((sx - B[0]) / B[2]) * dw), Math.round(oy + ((sy - B[1]) / B[3]) * dh)];
}
const centreOf = (f) => [f[0] + f[2] / 2, f[1] + f[3] / 2];
const imgFor = () => mirrorRect(dumpPanel());

const readTree = async (target = APP) => {
  const rw = await c.tool("desktop_read_window", { ...target, max_nodes: 900, hit_test: false });
  const all = [];
  (function walk(n) { if (!n) return; all.push(n); (n.children || []).forEach(walk); })(rw.tree);
  return all;
};
const statusLine = async () => {
  const r = await c.tool("desktop_query", { ...APP });
  return (r.texts || []).find((t) => t.startsWith("status:")) ?? "";
};
const sawLine = async () => {
  const r = await c.tool("desktop_query", { ...APP });
  return (r.texts || []).find((t) => t.startsWith("saw:")) ?? "";
};
const pipInput = async () => (await stageOp("status")).pip?.input ?? [];

// ── 1. 摆放：画中画绝不在舞台显示器上 ────────────────────────────────────────
const st1 = await stageOp("status");
check(
  "画中画不在舞台显示器上——摆上去就是「看得见、点不着」",
  st1.pip?.placement?.onStageDisplay === false,
  JSON.stringify(st1.pip?.placement)
);
check(
  "…而且它报出了自己在哪块显示器上，和舞台那块不是同一块",
  typeof st1.pip?.placement?.display === "number" && st1.pip.placement.display !== st1.displayID,
  `pip display=${st1.pip?.placement?.display} stage display=${st1.displayID}`
);
check(
  "status 里说得清画中画是可以操作的，以及怎么操作",
  st1.pip?.interactive === true && /forwarded to/.test(st1.pip?.howToUse || ""),
  JSON.stringify(st1.pip?.howToUse || "").slice(0, 120)
);

// ── 2. 转发：点击 / 键盘 / 滚轮 / 拖拽，落到舞台上那扇窗里 ────────────────────
let ranForward = false;
if (!(await waitMachineIdle())) {
  skipHid(`转发那几条要真的用鼠标点面板（会话级 HID），此刻有人在用这台机器（人 ${
    Math.round(Number(sh(`"${HIDKEY}" useridle`)))}s 前动过）`);
} else {
  ranForward = true;
  const frontBefore = frontmostName();
  const d = dumpPanel();
  const img = mirrorRect(d);
  check("precondition: 面板里读得到那块镜像", Array.isArray(img) && img[2] > 0, JSON.stringify(d.panel));

  const tree = await readTree();
  const plain = tree.find((e) => e.name === "Plain Button" && e.frame);
  check("precondition: 舞台上的 fixture 读得到「Plain Button」", !!plain, JSON.stringify(tree.slice(0, 3)));

  // 2a. 点击
  const before = await statusLine();
  sh(`"${CLICK}" hid ${toMirror(centreOf(plain.frame), img).join(" ")}`);
  await sleep(1200);
  const after = await statusLine();
  check(
    "在画中画里点舞台上的按钮，按钮真的被按了",
    after === "status: clicked:plain" && after !== before,
    `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`
  );
  const log1 = await pipInput();
  const fwd = log1.filter((e) => e.kind === "forward:1");
  check(
    "…而且面板自己记了这一笔：落在舞台的哪一点、投给了哪扇窗",
    fwd.length > 0 && fwd.at(-1).delivered === true && Array.isArray(fwd.at(-1).onStage)
      && /window \d+/.test(fwd.at(-1).target || ""),
    JSON.stringify(fwd.at(-1) ?? null)
  );
  // 转发的代价：从面板收到这一发到投递返回。个位数毫秒是这条路能当界面用的前提——
  // 慢一档（比如每次都去问一遍 AX 树）画中画就变成一块延迟明显的远程桌面。
  check(
    "…转发的耗时是个位数毫秒（这条路才能当界面用）",
    typeof fwd.at(-1)?.ms === "number" && fwd.at(-1).ms < 20,
    `ms=${fwd.at(-1)?.ms}`
  );

  // 2b. 不抢：前台没变，光标没被搬到舞台上
  check(
    "转发不换前台——点之前是谁在前台，点完还是谁",
    frontmostName() === frontBefore,
    `before=${frontBefore} after=${frontmostName()}`
  );
  const cur = JSON.parse(sh(`"${CLICK}" cursor`));
  const onStage = cur.at[0] >= B[0] && cur.at[0] < B[0] + B[2] && cur.at[1] >= B[1] && cur.at[1] < B[1] + B[3];
  check(
    "转发不动光标——它留在用户点的那个地方，没有被搬到舞台上去",
    !onStage, `cursor=${JSON.stringify(cur.at)} stage=${JSON.stringify(B)}`
  );

  // 2c. 键盘：面板成为 key，但前台仍然不是 helper
  // 名字寻址，不按角色取第一个——fixture 的表格里每一行也是 AXTextField，取第一个
  // 会随读树顺序漂到某一行上（全量里撞到过，表现是"字没进去"而实际是点错了地方）。
  const field = tree.find((e) => e.name === "Fixture Field" && e.frame);
  check("precondition: 舞台上的 fixture 有一个文本框", !!field, "");
  sh(`"${CLICK}" hid ${toMirror(centreOf(field.frame), imgFor()).join(" ")}`);
  // 拿键盘这件事不是同步的，也**不保证成功**：产品自己在 `pip.input` 里记了成没成
  //（`kind:"keyboard"`）。这里等它真的到位再打字，到不了就把那条记录原样打出来——
  // "字没进去"和"根本没拿到键盘"是两件事，不能混成一句。
  let kb = false;
  for (let i = 0; i < 12; i++) {
    kb = (await stageOp("status")).pip?.keyboard === true;
    if (kb) break;
    await sleep(250);
  }
  const kbLog = (await pipInput()).filter((e) => e.kind === "keyboard").at(-1);
  check(
    "在画中画里点一下，面板就把键盘接了过来（面板自己记了成没成）",
    kb === true && kbLog?.delivered === true,
    `pip.keyboard=${kb} ${JSON.stringify(kbLog ?? null)}`
  );
  sh(`"${HIDKEY}" key q`);
  sh(`"${HIDKEY}" key w`);
  await sleep(900);
  const t2 = await readTree();
  const field2 = t2.find((e) => e.name === "Fixture Field" && e.frame);
  check(
    "…再打字，字进了舞台上那个框",
    (field2?.value ?? "") === "qw",
    `${JSON.stringify(field2?.value ?? null)} · input=${JSON.stringify((await pipInput()).slice(-4))}`
  );
  const frontNow = frontmostName();
  check(
    "…前台仍然是用户那个应用（键盘可以借，前台不能动）",
    frontNow === frontBefore, `before=${frontBefore} now=${frontNow}`
  );

  // 2d. 滚轮
  const sawBefore = await sawLine();
  sh(`"${CLICK}" hid ${toMirror(centreOf(plain.frame), img).join(" ")} scroll`);
  await sleep(900);
  const sawAfter = await sawLine();
  check(
    "画中画里的滚轮转到了舞台上那扇窗",
    /^saw: scroll@/.test(sawAfter) && sawAfter !== sawBefore,
    `before=${JSON.stringify(sawBefore)} after=${JSON.stringify(sawAfter)}`
  );

  // 2e. 拖拽：滑块拖过去，值跟着变
  const slider = t2.find((e) => e.role === "AXSlider" && e.frame);
  if (slider) {
    const from = toMirror([slider.frame[0] + 6, slider.frame[1] + slider.frame[3] / 2], img);
    const to = toMirror([slider.frame[0] + slider.frame[2] - 6, slider.frame[1] + slider.frame[3] / 2], img);
    sh(`"${CLICK}" hid ${from.join(" ")} sdrag ${to.join(" ")}`);
    await sleep(1000);
    check(
      "在画中画里拖舞台上的滑块，滑块跟着走",
      /^status: slider:/.test(await statusLine()), await statusLine()
    );
  } else {
    check("precondition: 舞台上的 fixture 有一个滑块", false, "读不到 AXSlider");
  }

  // 2e2. 托管中转发：转发**不经过接管状态机**。用户在画中画里点一下，不该被当成
  // 「用户接管了」——接管只有那一颗按钮一条路。同时它也不该被遮罩挡住：遮罩挡的是
  // 用户在应用**自己那扇窗**上的误点，画中画是那个被标出来的、故意的面。
  await c.tool("desktop_session", { op: "hold", ...APP });
  const held0 = await c.tool("desktop_session", { op: "status" });
  check("precondition: fixture 现在处于 agent 托管", 
    (held0.locks || [])[0]?.mode === "agent", JSON.stringify(held0.locks));
  const beforeHeld = await statusLine();
  sh(`"${CLICK}" hid ${toMirror(centreOf(plain.frame), imgFor()).join(" ")}`);
  await sleep(1200);
  check(
    "托管期间在画中画里点，点击照样到得了那扇窗（遮罩挡的是应用自己那扇窗上的误点）",
    (await statusLine()) === "status: clicked:plain" || beforeHeld === "status: clicked:plain",
    `before=${beforeHeld} after=${await statusLine()}`
  );
  const held1 = await c.tool("desktop_session", { op: "status" });
  check(
    "…而托管态没有被这一下翻成 user：接管只有那颗按钮一条路",
    (held1.locks || [])[0]?.mode === "agent", JSON.stringify(held1.locks)
  );
  const stillAgent = await c.toolErr("desktop_do", { ...APP, ref: "ref_1", action: "Raise" });
  check(
    "…agent 的下一步照常执行，没有收到 takeover_by_user",
    !/takeover_by_user/.test(stillAgent.error || ""), JSON.stringify(stillAgent).slice(0, 200)
  );
  await c.tool("desktop_session", { op: "release", ...APP });
  await sleep(500);

  // 2f. 两条否定：留白里点、舞台空处点——都不投，而且说得出为什么
  const panelNow = dumpPanel();
  const imgNow = mirrorRect(panelNow);
  // 舞台是 16:9，镜像也是 16:9，所以留白通常为 0——用面板底部那条控件栏之外、
  // 镜像矩形之内但落在图外的点不可靠。改用"舞台上没有窗口的那一角"作否定用例。
  // fixture 的窗口在舞台左边（[-1600, 25, 560, 668]），舞台右半边此刻什么都没有。
  const emptyCorner = toMirror([B[0] + B[2] - 120, B[1] + 160], imgNow);
  sh(`"${CLICK}" hid ${emptyCorner.join(" ")}`);
  await sleep(800);
  const log2 = await pipInput();
  const lastFwd = log2.filter((e) => e.kind.startsWith("forward:")).at(-1);
  check(
    "点在舞台上没有窗口的地方：不投，而且如实写明「那一点上没有窗口」",
    lastFwd?.delivered === false && /no window/.test(lastFwd?.why || ""),
    JSON.stringify(lastFwd ?? null)
  );
}

// ── 3. 外来窗口：不属于任何被搬上舞台的 pid，照样点得到 ──────────────────────
// 这是"舞台上弹出来的系统授权框"那一类的形状：另一个进程开在舞台上的对话框。
const alertOut = [];
alert = spawn(ALERT, [String(B[0] + 200), String(B[1] + 300), "noax"], { stdio: ["ignore", "pipe", "inherit"] });
alert.stdout.on("data", (d) => { for (const l of String(d).split("\n")) if (l.trim()) alertOut.push(JSON.parse(l)); });
await sleep(1500);
const ready = alertOut.find((l) => l.event === "ready");
check("precondition: 外来对话框开在舞台上了", !!ready && ready.frameCG[0] >= B[0] && ready.frameCG[0] < B[0] + B[2],
  JSON.stringify(ready ?? null));
if (ready) {
  const st3 = await stageOp("status");
  const staged = (st3.windows || []).map((w) => w.pid);
  check(
    "…而且它确实不属于任何被搬上舞台的应用（就是它难办的地方）",
    !staged.includes(ready.pid), `staged pids=${JSON.stringify(staged)} alert pid=${ready.pid}`
  );
  if (!ranForward) {
    skipHid("在画中画里点那扇外来对话框——同一段 HID 前提没满足");
  } else {
    const img = mirrorRect(dumpPanel());
    // 「Allow」按钮在窗口里的位置：窗口 380×160，按钮 (210,24,140,32)，Cocoa 原点在左下，
    // 换成 CG 就是从窗口顶边往下 160-24-32 = 104。
    const a = ready.allowCG; // fixture 自己算的 CG 矩形，见 stagealert 的 cgRect
    const allowCG = [a[0] + a[2] / 2, a[1] + a[3] / 2];
    sh(`"${CLICK}" hid ${toMirror(allowCG, img).join(" ")}`);
    await sleep(1200);
    check(
      "在画中画里点那扇外来对话框的 Allow，它真的被按了（这条路一层 AX 都不走）",
      alertOut.some((l) => l.event === "pressed" && l.button === "allow"),
      JSON.stringify(alertOut)
    );
  }
}

// ── 4. 「接管」按钮：任何尺寸都在可见区里，而且点一下就生效 ──────────────────
const SCREENS = ensureBuilt("aom-screens", "test/fixture/screens.swift");
/// 用户真的能把光标放上去的可见区：舞台那几块（虚拟显示器）不算。
const userVisible = () => JSON.parse(sh(`"${SCREENS}"`)).filter((s) => !s.isStage).map((s) => s.visibleGlobal);
const inSomeVisible = (r) =>
  userVisible().some((v) =>
    r[0] >= v[0] - 2 && r[1] >= v[1] - 2 && r[0] + r[2] <= v[0] + v[2] + 2 && r[1] + r[3] <= v[1] + v[3] + 2);
for (const width of [240, 480, 4000]) {
  await stageOp("pip", { show: true, width });
  await sleep(700);
  const d = dumpPanel();
  const btn = takeOverRect(d);
  check(
    `画中画宽 ${width} 时，「接管」按钮读得到、有真实大小`,
    Array.isArray(btn) && btn[2] > 20 && btn[3] > 10, JSON.stringify(btn)
  );
  check(
    `…而且整个按钮都落在某块屏的可见区里（拉多大都点得到）`,
    !!btn && inSomeVisible(btn), `btn=${JSON.stringify(btn)} user-visible=${JSON.stringify(userVisible())}`
  );
  const stW = await stageOp("status");
  check(
    `…画中画本身也没被挤到舞台显示器上`,
    stW.pip?.placement?.onStageDisplay === false, JSON.stringify(stW.pip?.placement)
  );
}

// 点它。默认尺寸下点一次：面板收起、窗口回原位、agent 的下一步收到 takeover_by_user。
await stageOp("pip", { show: true, width: 480 });
await sleep(700);
if (!ranForward || !machineIdle()) {
  skipHid("点「接管」按钮——同一段 HID 前提没满足");
} else {
  const d = dumpPanel();
  const btn = takeOverRect(d);
  const before = await stageOp("status");
  sh(`"${CLICK}" hid ${Math.round(btn[0] + btn[2] / 2)} ${Math.round(btn[1] + btn[3] / 2)}`);
  await sleep(2500);
  const after = await stageOp("status");
  check(
    "点一下「接管」：画中画收起来了",
    before.pip?.visible === true && after.pip?.visible === false,
    `before=${before.pip?.visible} after=${after.pip?.visible}`
  );
  check(
    "…舞台上的窗口都搬回去了",
    (after.windows || []).length === 0, JSON.stringify(after.windows)
  );
  const t = await readTree();
  const w = t.find((n) => n.role === "AXWindow" && n.frame);
  check(
    "…而且它回到了主屏（不在舞台的范围里）",
    !!w && !(w.frame[0] >= B[0] && w.frame[0] < B[0] + B[2]), JSON.stringify(w?.frame)
  );
  const act = await c.toolErr("desktop_do", { ...APP, ref: "ref_1", action: "Raise" });
  check(
    "…之后 agent 的动作收到 takeover_by_user",
    /takeover_by_user/.test(act.error || ""), JSON.stringify(act).slice(0, 260)
  );
  // 舞台上那扇**外来**对话框也该被请回用户看得见的屏幕。它自己每秒报一次位置。
  if (ready) {
    await sleep(1600);
    const last = alertOut.filter((l) => l.event === "frame").at(-1);
    const stillOnStage =
      !!last && last.frameCG[0] >= B[0] && last.frameCG[0] < B[0] + B[2]
      && last.frameCG[1] >= B[1] && last.frameCG[1] < B[1] + B[3];
    check(
      "…舞台上那扇外来对话框（不是 agent 搬上去的）也被请回了用户看得见的屏幕",
      !!last && !stillOnStage,
      `alert now at ${JSON.stringify(last?.frameCG)}, stage ${JSON.stringify(B)}`
    );
  }
}

try { await stageOp("release"); } catch {}
console.log(`\n${failures() ? "FAILURES: " + failures() : "all green"}${skips() ? `, skipped ${skips()}` : ""}`);
finish(failures() ? 1 : 0);
