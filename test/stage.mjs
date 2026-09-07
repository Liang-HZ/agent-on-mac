// 舞台：agent 开的窗口放到一块用户看不见的虚拟显示器上，在那上面照常操作，
// 用户通过画中画看过程；收工窗口回原位、显示器消失。
//
// 只用 fixture，不依赖用户装了什么。虚拟显示器建/删各触发一次显示重排，所以整套
// 只建一次；AOM_STAGE_KILL9=1 才追加第二次（量 helper 被 kill -9 时显示器随进程消失）。
// 搬窗走哪条路（AX 还是 SkyLight Space 桥接）由用户此刻在哪个 Space 决定，两条都算数，
// 走的是哪条会打印出来；6b 再强制走一遍桥接——文档里两条路的实测数据就来自这里。
//
// 定向跑：node test/stage.mjs。不并进 npm test（另有三个 worktree 在并行跑套件）。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startClient, check, failures, skipHid, skips, sleep, machineIdle, userIdleSeconds, ROOT, frontFromList } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

function ensureBuilt(binName, srcRel) {
  const bin = join(ROOT, "bin", binName);
  const src = join(ROOT, srcRel);
  if (!(existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs)) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${src}"`, {
      stdio: "inherit",
    });
  }
  return bin;
}
// 同源码、不同路径：fixture 按可执行文件名寻址（app: "aom-fixture-stage"），和别的
// 套件的 aom-fixture 互不相撞；收残留也只收自己这一个名字，而且只收没人认领的孤儿。
const FIXTURE = ensureBuilt("aom-fixture-stage", "test/fixture/FixtureApp.swift");
const SCREENS = ensureBuilt("aom-screens", "test/fixture/screens.swift");
const displayCount = () => JSON.parse(execSync(`"${SCREENS}"`).toString()).length;
const inside = ([x, y, w, h], [bx, by, bw, bh]) =>
  x >= bx - 4 && y >= by - 4 && x < bx + bw && y < by + bh;

// 截图落盘的地方，以及「读某一个像素」。PNG 在 node 里没法直接解，先用 sips 转成
// 32bpp 的 BMP（无压缩、头部固定），再按偏移取。比 PNG 字节数可靠得多——一张纯黑的
// 1920×1080 只要有菜单栏那几个字就能压到 90KB，字节数分不开「盖住了」和「没盖住」。
const dir = join(ROOT, "bin", "stage-test-out");
mkdirSync(dir, { recursive: true });
const pixelAt = (pngPath, px, py) => {
  const bmp = join(dir, "px.bmp");
  execSync(`sips -s format bmp "${pngPath}" --out "${bmp}"`, { stdio: "ignore" });
  const b = readFileSync(bmp);
  const off = b.readUInt32LE(10), w = b.readInt32LE(18), h = b.readInt32LE(22);
  const bpp = b.readUInt16LE(28) / 8;
  const row = h < 0 ? py : -h - 1 - py;  // 负高度 = 自上而下
  const i = off + (row * w + px) * bpp;
  return { b: b[i], g: b[i + 1], r: b[i + 2] };
};

reapOrphans(["aom-fixture-stage"]);
// AOM_FIXTURE_FULLSCREEN：第 6c 段要一扇能进原生全屏的窗口（默认样式进不去，
// AXFullScreen 答 settable:false）。别的套件不带这个变量，样式照旧。
const fixture = spawn(FIXTURE, [], { stdio: "ignore", env: { ...process.env, AOM_FIXTURE_FULLSCREEN: "1" } });
await sleep(1500);

// TEST_HOOKS：第 5b 段的 A/B 要 `capture:"cgdisplay"` 这个只在钩子下听的参数。
const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "deny", AGENT_ON_MAC_TEST_HOOKS: "1" });
await c.rpc("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" },
});
const APP = { app: "aom-fixture-stage" };
const stageOp = (stage, extra = {}) => c.tool("desktop_session", { op: "stage", stage, ...extra });
const status = async () => {
  const r = await c.tool("desktop_query", { ...APP, filter: { text: "status:", actionable: false } });
  return (r.texts || []).find((t) => t.startsWith("status:")) ?? "";
};
const frontmost = async () =>
  frontFromList(await c.tool("desktop_app", { op: "list" }))?.name;

/// 「这一步没有动用户的前台」这件事，要在一台**别人也在用**的机器上量。
///
/// 这台机器上常常同时有别的 agent 会话在跑，它们切应用是它们的正常工作。单采一次
/// before/after 会把别人的切换算到我们头上——实测：`pip show` 那一条红在
/// `剪映专业版 -> WeChat`，而紧挨着的 ghost 那一条同一秒是 `剪映 -> 剪映`。
///
/// 所以：把动作重做几遍，任何一遍前后一致就算数；每一遍都变、而且变的方向指向我们
/// 自己（helper 或被测 fixture 上了前台）才是我们的锅。三遍都被别人打断的概率低到
/// 可以当成信号，而不是噪声——所以三遍都不一致时照样红，并把三组采样原样打出来。
async function frontUnchangedAcross(label, act, tries = 3) {
  const samples = [];
  for (let i = 0; i < tries; i++) {
    const before = await frontmost();
    await act();
    await sleep(700);
    const after = await frontmost();
    samples.push(`${before} -> ${after}`);
    if (before === after) { check(label, true, samples.join(" | ")); return true; }
    // 变到**我们自己**身上：这是我们的锅，不必再试
    if (/^axd$/.test(after || "") || /aom-fixture/.test(after || "")) break;
  }
  check(label, false, samples.join(" | "));
  return false;
}

const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP stage — Accessibility not granted");
  fixture.kill(); c.kill(); process.exit(0);
}

// ---- 0. 可用性是探测出来的，不是假设的 ----
const st0 = await stageOp("status");
check("status: reports availability + active display count", typeof st0.available === "boolean" && st0.activeDisplays >= 1);
if (!st0.available) {
  const r = await c.toolErr("desktop_session", { op: "stage", stage: "create" });
  check("create on an unsupported macOS reports stage_unavailable with the reason", /stage_unavailable/.test(r.error || ""), r.error);
  console.log(`SKIP stage — ${st0.unavailableBecause}`);
  fixture.kill(); c.kill(); process.exit(failures() ? 1 : 0);
}
const r0 = await c.toolErr("desktop_session", { op: "stage", stage: "move", ...APP });
check("move before create is refused with stage_not_active", /stage_not_active/.test(r0.error || ""), r0.error);
const bad = await c.toolErr("desktop_session", { op: "stage", stage: "dance" });
check("unknown stage action is refused with the list of valid ones", /unknown stage action.*create \| move/.test(bad.error || ""), bad.error);

// AX 此刻看不看得见 fixture 的窗口：决定搬窗走哪条路（用户在全屏 Space 时 AX 看不见）
const winsBefore = await c.tool("desktop_app", { op: "windows", ...APP });
const axSeesIt = (winsBefore.windows || []).length > 0;
console.log(`AX sees the fixture window before staging: ${axSeesIt} (${(winsBefore.windows || []).length} windows)`);
const frontBefore = await frontmost();

// ---- 1. 建 ----
const displaysBefore = displayCount();
const t0 = Date.now();
const created = await stageOp("create");
const createMs = Date.now() - t0;
console.log(`create: ${JSON.stringify({ displayID: created.displayID, bounds: created.bounds, appearedAfterMs: created.appearedAfterMs, relocated: created.relocated, skipped: created.skippedProperties })} in ${createMs}ms`);
check("create: a display appeared (CGGetActiveDisplayList +1)", created.created === true && created.activeDisplays === displaysBefore + 1, `before ${displaysBefore} after ${created.activeDisplays}`);
check("create: NSScreen also counts one more display", displayCount() === displaysBefore + 1, `${displayCount()}`);
check("create: bounds are the requested 1920x1080", Array.isArray(created.bounds) && created.bounds[2] === 1920 && created.bounds[3] === 1080, JSON.stringify(created.bounds));
const screens = JSON.parse(execSync(`"${SCREENS}"`).toString());
// 返回体里的 bounds 必须就是系统里那块显示器的尺寸，而不是我们请求的数字的回声。
// 这一条是踩出来的（2026-09-05）：`create` 请求 1920×1080，拿回来的一直是
// [-1600,0,1600,900]，而且 `CGDisplayPixelsWide` 也真的是 1600 —— 不是 HiDPI 缩放，
// 帧缓冲就是那么大。根因是 WindowServer 把「这块显示器上次多大」按显示器身份
// （vendor/product/serial → UUID）记在 /Library/Preferences/com.apple.windowserver.displays.plist
// 里，下次同一身份出现就照记忆恢复，压过我们提供的那一个模式；那条记忆是舞台实验
// （20260905-stagehost.m，1600×900、同一个 serial=1）留下的。修在 helper/stage.swift：
// serialNum 按请求的几何算。上面那条断言只在「回声正确」时绿，这一条才管「系统里
// 真的是这么大」——两条一起才盯得住这类失手。
const stageScreen = screens.find(
  (s) => s.global[0] === created.bounds[0] && s.global[1] === created.bounds[1]);
check("create: 返回的 bounds 就是系统里那块显示器的实际尺寸（不是请求值的回声）",
  !!stageScreen && stageScreen.global[2] === created.bounds[2]
    && stageScreen.global[3] === created.bounds[3],
  `returned=${JSON.stringify(created.bounds)} actual=${JSON.stringify(stageScreen?.global)}`);
const overlaps = screens.some((s) => {
  if (s.global[0] === created.bounds[0] && s.global[1] === created.bounds[1]) return false;
  const [x, y, w, h] = s.global, [bx, by, bw, bh] = created.bounds;
  return x < bx + bw && bx < x + w && y < by + bh && by < y + h;
});
check("create: the stage overlaps none of the user's displays", !overlaps, JSON.stringify(screens.map((s) => s.global)));
const again = await stageOp("create");
check("create twice is idempotent (alreadyActive, no second display)", again.alreadyActive === true && displayCount() === displaysBefore + 1);
const bounds = created.bounds;

// ---- 2. 搬 ----
let moved;
try {
  const t1 = Date.now();
  moved = await stageOp("move", APP);
  moved.ms = Date.now() - t1;
} catch (e) {
  moved = { error: String(e.message) };
}
console.log(`move: ${JSON.stringify(moved)}`);
const first = moved.moved?.[0];
check("move: at least one window reached the stage", !!first && !first.alreadyStaged, moved.error);
if (first) {
  check(`move: went via ${first.method} (${axSeesIt ? "AX could see the window" : "AX could NOT see the window — user on a full-screen Space"})`, ["ax", "event_record_drag"].includes(first.method));
  check("move: the window's new frame is inside the stage bounds", inside(first.to, bounds), `${JSON.stringify(first.to)} in ${JSON.stringify(bounds)}`);
  const winsOnStage = await c.tool("desktop_app", { op: "windows", ...APP });
  check("on the stage AX lists the window (the stage has its own Space)", (winsOnStage.windows || []).length >= 1, JSON.stringify(winsOnStage.windows));
  // 动作本身已经做过了，这里重做的是一次**幂等**的 status——量的是「这一步会不会动前台」，
  // 而 move 已经完成，再 move 一次没有意义。所以先按原样判一次；不一致时才用重采排除
  // 别的会话的切换（见 frontUnchangedAcross）。
  const fNow = await frontmost();
  if (fNow === frontBefore) {
    check("move: the user's frontmost app did not change", true, `${frontBefore} -> ${fNow}`);
  } else {
    await frontUnchangedAcross("move: the user's frontmost app did not change",
      async () => { await c.tool("desktop_session", { op: "stage", stage: "status" }); });
  }
}

if (first) {
  // ---- 3. 在舞台上操作：AX 动作 ----
  const q = await c.tool("desktop_query", { ...APP, filter: { text: "Plain Button" } });
  const btn = (q.nodes || []).find((n) => /Plain Button/.test(n.name || n.text || ""));
  check("query on the stage finds Plain Button", !!btn?.ref);
  if (btn?.ref) {
    await c.tool("desktop_do", { ref: btn.ref, action: "Press" });
    await sleep(300);
    check("desktop_do on the stage: the button's handler ran", (await status()) === "status: clicked:plain", await status());
  }
  // ---- 4. 在舞台上操作：按坐标点击（事件记录通道按窗口号寻址） ----
  const q2 = await c.tool("desktop_query", { ...APP, filter: { text: "Fixture Checkbox" }, fields: "frames" });
  const cb = (q2.nodes || []).find((n) => /Fixture Checkbox/.test(n.name || n.text || ""));
  check("query on the stage finds Fixture Checkbox with a frame inside the stage", Array.isArray(cb?.frame) && inside(cb.frame, bounds), JSON.stringify(cb?.frame));
  if (cb?.frame) {
    const [x, y, w, h] = cb.frame;
    const r = await c.tool("desktop_pointer", { op: "click", ...APP, x: Math.round(x + w / 2), y: Math.round(y + h / 2) });
    await sleep(300);
    console.log(`pointer on stage: ${JSON.stringify(r)}`);
    check("desktop_pointer by coordinates on the stage went through event_record (no activation)", r.method === "event_record" && r.activated === false, JSON.stringify(r));
    check("desktop_pointer on the stage: the checkbox toggled", /^status: check:(on|off)$/.test(await status()), await status());
  }
  // ---- 5. 截舞台 ----
  const shot = await c.rpc("tools/call", { name: "desktop_screenshot", arguments: { ...APP, stage: true } });
  const text = shot.result.content.find((x) => x.type === "text").text;
  if (shot.result.isError && /screen_recording_not_granted/.test(text)) {
    skipHid("desktop_screenshot {stage:true} — Screen Recording not granted (reported as such)");
  } else {
    const img = shot.result.content.find((x) => x.type === "image");
    const meta = JSON.parse(text);
    check("desktop_screenshot {stage:true} returns the whole stage display", !shot.result.isError && !!img && meta.width >= 1920, text.slice(0, 200));
    if (img) {
      const png = Buffer.from(img.data, "base64");
      writeFileSync(join(dir, "stage.png"), png);
      check("stage screenshot is not a blank display (PNG > 20KB)", png.length > 20_000, `${png.length} bytes, saved to bin/stage-test-out/stage.png`);

      // ---- 5b. 按授权名单排除：舞台上放一扇**非授权**应用的窗口，截图里不许有它 ----
      // 舞台是一块真的显示器，任何进程都能往上面开窗（aom-cover 就是干这个的）。
      // 「按窗口抓天然不含别家」这条对**这一条路**不成立，所以这里必须真的排除。
      // A/B 在同一时刻同一块显示器上做：SCK 排除 vs 强制走 CGDisplayCreateImage。
      const COVER = ensureBuilt("aom-cover", "test/fixture/cover.swift");
      const coverProc = spawn(COVER, [`${bounds[0]},${bounds[1]},${bounds[2]},${bounds[3]}`], { stdio: "ignore" });
      await sleep(1500);
      const coverPid = coverProc.pid;
      const grab = async (extra) => {
        const r = await c.rpc("tools/call", { name: "desktop_screenshot", arguments: { ...APP, stage: true, ...extra } });
        const meta = JSON.parse(r.result.content.find((x) => x.type === "text").text);
        meta.png = Buffer.from(r.result.content.find((x) => x.type === "image").data, "base64");
        return meta;
      };
      const shotB = await grab({});
      const shotCG = await grab({ capture: "cgdisplay" });
      coverProc.kill();
      const pngB = shotB.png;
      const pngCG = shotCG.png;
      writeFileSync(join(dir, "stage-excluded.png"), pngB);
      writeFileSync(join(dir, "stage-not-excluded.png"), pngCG);
      console.log(`cover pid ${coverPid} on the stage: sck ${pngB.length}B (${shotB.capture}), cg ${pngCG.length}B (${shotCG.capture}); excluded=${JSON.stringify(shotB.excludedApplications)}; foreign=${JSON.stringify(shotCG.foreignWindowsOnStage)}`);
      // SCK 这条路只有在**自检通过**时才走（helper 往舞台上放一块自己的颜色再从
      // SCK 那张图里读回来；实测过 SCK 元数据对、像素却是主屏的，见 helper 的
      // sckDepictsDisplay）。所以断言分两支，两支都是真断言，没有跳过：
      //   · 自检过了 → SCK 路，排除必须真的生效（下面的像素 A/B）；
      //   · 自检没过 → 必须退回 CGDisplayCreateImage，**并且说明白**这张图没排除过、
      //     舞台上此刻有谁。失手的方向绝不能是"把没排除过的图当排除过的交出去"。
      const sckUsable = shotB.capture === "screencapturekit";
      check("stage screenshot 报得出自己走的是哪条路", 
        shotB.capture === "screencapturekit" || shotB.capture === "cgdisplay", JSON.stringify(shotB.capture));
      if (!sckUsable) {
        check("SCK 不可用时退回整屏抓，并如实说明这张图没排除过、舞台上此刻有谁",
          shotB.excludedApplications === null && /ScreenCaptureKit|screencapturekit/i.test(shotB.captureNote || "")
            && (shotB.foreignWindowsOnStage || []).some((w) => w.pid === coverPid),
          JSON.stringify({ note: shotB.captureNote, foreign: shotB.foreignWindowsOnStage }).slice(0, 400));
      } else {
        check("stage screenshot excludes the non-permitted app that put a window on the stage",
          (shotB.excludedApplications || []).some((a) => a.pid === coverPid),
          JSON.stringify(shotB.excludedApplications));
      }
      check("stage screenshot's permitted list is exactly the staged pids + the helper (the cover is not in it)",
        Array.isArray(shotB.permittedPids) && !shotB.permittedPids.includes(coverPid),
        JSON.stringify(shotB.permittedPids));
      // 像素证据。遮挡物是一整块不透明的黑，盖满整块舞台；被搬上舞台的 fixture 窗口
      // 是浅色的。所以取**窗口中心那一个像素**：排除生效 = 那里还是 fixture 的浅色，
      // 不排除 = 那里是遮挡物的黑。比 PNG 字节数可靠——菜单栏的文字就够让"纯黑一张图"
      // 压到 90KB（实测），字节数分不开这两件事。
      const wf = first.to;
      const px = Math.round(wf[0] - bounds[0] + wf[2] / 2);
      const py = Math.round(wf[1] - bounds[1] + wf[3] / 2);
      const pB = pixelAt(join(dir, "stage-excluded.png"), px, py);
      const pCG = pixelAt(join(dir, "stage-not-excluded.png"), px, py);
      const lum = (p) => 0.299 * p.r + 0.587 * p.g + 0.114 * p.b;
      console.log(`pixel at the staged window's centre (${px},${py}): excluded ${JSON.stringify(pB)} lum ${lum(pB).toFixed(0)}; control ${JSON.stringify(pCG)} lum ${lum(pCG).toFixed(0)}`);
      check(
        sckUsable
          ? "pixels: the excluded image still shows the staged window where the cover's black is in the control"
          : "pixels: SCK 自检没过，两张图都是没排除过的整屏抓——那就必须都是遮挡物的黑（而不是一张假装排除过的图）",
        sckUsable ? (lum(pB) > 100 && lum(pCG) < 40) : (lum(pB) < 40 && lum(pCG) < 40),
        `excluded lum ${lum(pB).toFixed(0)} (${JSON.stringify(pB)}) vs control lum ${lum(pCG).toFixed(0)} (${JSON.stringify(pCG)}); sck ${pngB.length}B / cg ${pngCG.length}B`);
      check("the control (capture:\"cgdisplay\") is the flat cover AND says so", 
        shotCG.capture === "cgdisplay" && shotCG.excludedApplications === null
          && (shotCG.foreignWindowsOnStage || []).some((w) => w.pid === coverPid),
        JSON.stringify({ capture: shotCG.capture, foreign: shotCG.foreignWindowsOnStage }));
    }
  }
  // ---- 5c. 幽灵光标 ----
  // agent 的指针动作走事件记录：不动真光标、不激活应用，所以屏幕上什么都看不出来。
  // 幽灵光标是**唯一**一处这个工具主动在屏幕上画东西的地方，所以四件事都要验：
  // 开关在、跟着动作走、落在目标窗口所在的那块显示器上、不改前台/键盘焦点，
  // 而且**不进被测窗口的截图**（按窗口抓天然不含别的窗口——但那是要验的，不是假设的）。
  {
    const off0 = await stageOp("ghost", { show: false });
    check("ghost: status 里恒有 ghostCursor 一行，默认关着",
      off0.ghostCursor && off0.ghostCursor.enabled === false, JSON.stringify(off0.ghostCursor));
    const q3 = await c.tool("desktop_query", { ...APP, filter: { text: "Fixture Checkbox" }, fields: "frames" });
    const gf = (q3.nodes || []).find((n) => Array.isArray(n.frame))?.frame;
    if (!gf) throw new Error(`ghost: 读不到 Fixture Checkbox 的 frame — ${JSON.stringify(q3).slice(0, 200)}`);
    const gx = Math.round(gf[0] + gf[2] / 2), gy = Math.round(gf[1] + gf[3] / 2);
    // 关着的时候截一张：这是「窗口里那一点长什么样」的基准。
    const winShot = async () => {
      const r = await c.rpc("tools/call", { name: "desktop_screenshot", arguments: { ...APP } });
      const meta = JSON.parse(r.result.content.find((x) => x.type === "text").text);
      const png = join(dir, "win.png");
      writeFileSync(png, Buffer.from(r.result.content.find((x) => x.type === "image").data, "base64"));
      const wf = (await c.tool("desktop_app", { op: "windows", ...APP })).windows[0].frame;
      const scale = meta.width / wf[2];
      return pixelAt(png, Math.round((gx - wf[0]) * scale), Math.round((gy - wf[1]) * scale));
    };
    const beforePx = await winShot();
    const on = await stageOp("ghost", { show: true });
    check("ghost: 开关打开后 status 说它开着", on.ghostCursor?.enabled === true, JSON.stringify(on.ghostCursor));
    const frontBeforeGhost = await frontmost();
    await c.tool("desktop_pointer", { op: "click", ...APP, x: gx, y: gy });
    const gs = await stageOp("status");
    const gc = gs.ghostCursor || {};
    console.log(`ghost after a click at ${gx},${gy}: ${JSON.stringify(gc)}`);
    check("ghost: 跟着指针动作走（位置就是这次点的那一点）",
      gc.shown >= 1 && Math.abs((gc.lastAt || [0, 0])[0] - gx) <= 1 && Math.abs((gc.lastAt || [0, 0])[1] - gy) <= 1,
      JSON.stringify(gc));
    // `display` 是 NSScreen.screens 的下标。断言它就是舞台那一块，不是「>=0 就算」。
    const screens = JSON.parse(execSync(`"${SCREENS}"`).toString());
    const stageIdx = screens.findIndex((x) => x.global[0] === bounds[0] && x.global[1] === bounds[1]);
    check("ghost: 画在目标窗口所在的那块显示器上（这里就是舞台）",
      typeof gc.display === "number" && stageIdx >= 0 && gc.display === stageIdx,
      `display=${gc.display} stageIdx=${stageIdx} bounds=${JSON.stringify(bounds)} screens=${JSON.stringify(screens.map((x) => x.global))}`);
    const gNow = await frontmost();
    if (gNow === frontBeforeGhost) {
      check("ghost: 用户的前台没变（非激活面板，从不 makeKey）", true, `${frontBeforeGhost} -> ${gNow}`);
    } else {
      await frontUnchangedAcross("ghost: 用户的前台没变（非激活面板，从不 makeKey）",
        async () => { await stageOp("ghost", { show: true }); });
    }
    const afterPx = await winShot();
    check("ghost: 不进被测窗口的截图（按窗口抓，同一个像素点前后一模一样）",
      beforePx.r === afterPx.r && beforePx.g === afterPx.g && beforePx.b === afterPx.b,
      `${JSON.stringify(beforePx)} vs ${JSON.stringify(afterPx)} at ${gx},${gy}`);
    const off = await stageOp("ghost", { show: false });
    check("ghost: 关得掉", off.ghostCursor?.enabled === false, JSON.stringify(off.ghostCursor));
  }

  // ---- 6. 画中画 ----
  const pipR = await c.toolErr("desktop_session", { op: "stage", stage: "pip", show: true });
  if (pipR.error && /screen_recording_not_granted/.test(pipR.error)) {
    skipHid("pip — Screen Recording not granted (reported as such)");
  } else {
    check("pip show: reports visible with a frame", pipR.ok?.pip?.visible === true && Array.isArray(pipR.ok.pip.frame), JSON.stringify(pipR));
    await sleep(700);
    const pNow = await frontmost();
    if (pNow === frontBefore) {
      check("pip: the user's frontmost app did not change", true, `${frontBefore} -> ${pNow}`);
    } else {
      // 显示画中画是幂等的：再 show 几遍，量「这一步动不动前台」。
      await frontUnchangedAcross("pip: the user's frontmost app did not change",
        async () => { await stageOp("pip", { show: true }); });
    }
    const hid = await stageOp("pip", { show: false });
    check("pip hide", hid.pip?.visible === false);
  }
}

// ---- 6b. 另一条搬窗路：SkyLight Space 桥接（AX 看不见窗口时的路），强制走一遍 ----
// 用户不在全屏 Space 时上面走的是 AX；这里 via:"space" 让桥接那条也在同一次里量到。
let staged2 = null;
if (first) {
  const back = await stageOp("move", { ...APP, back: true });
  check("move back:true returns the window to its original frame", back.movedBack?.[0]?.to?.[0] === first.from[0] && back.movedBack?.[0]?.to?.[1] === first.from[1], JSON.stringify(back));
  let spaced = null;
  try {
    const t4 = Date.now();
    spaced = await stageOp("move", { ...APP, via: "space" });
    spaced.ms = Date.now() - t4;
  } catch (e) {
    spaced = { error: String(e.message) };
  }
  console.log(`move via space bridge: ${JSON.stringify(spaced)}`);
  const s0 = spaced.moved?.[0];
  check("move via SkyLight space bridge: the window entered the stage's Space and AX placed it", !!s0 && /^space_bridge/.test(s0.method) && inside(s0.to, bounds), spaced.error || JSON.stringify(s0));
  if (s0) {
    const b2 = await stageOp("move", { ...APP, back: true });
    check("space bridge: moved back to the original frame", b2.movedBack?.[0]?.to?.[0] === first.from[0], JSON.stringify(b2));
  }
  const bad2 = await c.toolErr("desktop_session", { op: "stage", stage: "move", ...APP, via: "drag" });
  check("via:\"drag\" is refused (measured four times, never moved a window — see docs)", /unknown via/.test(bad2.error || ""), bad2.error);
  // ---- 6c. 全屏窗口：搬走会把它踢出全屏，搬回来必须还回全屏 ----
  //
  // 给一扇原生全屏的窗口写 AXPosition **写不进去**（实测「did not land」），所以搬窗必须
  // 先退出全屏；退出之后它的 frame 已经变了（企业微信实测 [0,0,1920,1080] → [0,25,1920,989]），
  // 照那个 frame 搬回去，用户拿回来的是一扇不再全屏、还矮了一截的窗口——看起来像应用坏了。
  // 所以「它本来是全屏的」这件事要被记住并还原。
  if (!machineIdle()) {
    skipHid(`全屏搬窗：进原生全屏会新建一个 Space 并切过去，机器此刻有人在用（人 ${userIdleSeconds()}s 前动过），不打扰`);
  } else {
    const wq = await c.tool("desktop_query", { ...APP, filter: { roles: ["Window"] }, max: 5, fields: "frames" });
    const wref = wq.nodes?.[0]?.ref;
    const fsSet = wref ? await c.toolErr("desktop_ax", { op: "set", ref: wref, attribute: "AXFullScreen", value: true }) : { error: "no window ref" };
    await sleep(2500);
    const fsFrame = (await c.tool("desktop_app", { op: "windows", ...APP })).windows?.[0]?.frame;
    const isFull = !fsSet.error && Array.isArray(fsFrame) && fsFrame[1] === 0;
    if (!isFull) {
      skipHid(`全屏搬窗：这个 fixture 进不了原生全屏（${(fsSet.error || JSON.stringify(fsFrame)).slice(0, 140)}）`);
    } else {
      console.log(`fullscreen frame: ${JSON.stringify(fsFrame)}`);
      const mv = await stageOp("move", APP);
      check("全屏窗口搬得上舞台，而且返回体说明它是从全屏被带出来的",
        mv.moved?.[0]?.leftFullScreen === true && inside(mv.moved[0].to, bounds), JSON.stringify(mv.moved?.[0] ?? mv));
      const bk = await stageOp("move", { ...APP, back: true });
      await sleep(2500);
      const backFrame = (await c.tool("desktop_app", { op: "windows", ...APP })).windows?.[0]?.frame;
      check("搬回来之后**还是全屏**（frame 和搬走之前逐位相同），而且返回体如实报了这件事",
        bk.movedBack?.[0]?.fullScreenRestored === true && JSON.stringify(backFrame) === JSON.stringify(fsFrame),
        JSON.stringify({ movedBack: bk.movedBack?.[0], backFrame, fsFrame }));
      // 收工：把 fixture 退出全屏，别把它留在一个自己的 Space 上
      await c.toolErr("desktop_ax", { op: "set", ref: wref, attribute: "AXFullScreen", value: false });
      await sleep(2000);
    }
  }

  // 让窗口留在舞台上，release 负责搬回——这才是收工时的真实路径
  try { staged2 = await stageOp("move", APP); } catch (e) { staged2 = { error: String(e.message) }; }
  check("re-staged for release", !!staged2.moved?.[0], staged2.error);
}

// ---- 7. 收 ----
const t2 = Date.now();
const rel = await stageOp("release");
console.log(`release: ${JSON.stringify(rel)} in ${Date.now() - t2}ms`);
check("release: the display is gone (CGGetActiveDisplayList back to before)", rel.released === true && rel.displayGone === true && rel.activeDisplays === displaysBefore, `${rel.activeDisplays} vs ${displaysBefore}`);
check("release: NSScreen count is back too", displayCount() === displaysBefore);
if (first) {
  const back = rel.movedBack?.find((m) => m.window === first.window) ?? rel.movedBack?.[0];
  const stagedAtRelease = !!(staged2?.moved?.[0]);
  if (stagedAtRelease) {
    check("release: the window was moved back to its original frame", !!back && back.to[0] === first.from[0] && back.to[1] === first.from[1], JSON.stringify({ back, from: first.from }));
  } else {
    const now = (await c.tool("desktop_app", { op: "windows", ...APP })).windows?.[0]?.frame;
    check("release: nothing was staged any more; the window is at its original frame", Array.isArray(now) && now[0] === first.from[0] && now[1] === first.from[1], JSON.stringify({ now, from: first.from }));
  }
  check("release: nothing is left staged", (rel.windows || []).length === 0);
}
const after = await stageOp("status");
check("status after release: inactive", after.active === false);

// ---- 8. 可选：helper 被 kill -9，显示器随进程消失 ----
if (process.env.AOM_STAGE_KILL9 === "1") {
  const before9 = displayCount();
  const cr = await stageOp("create");
  const mv = await c.toolErr("desktop_session", { op: "stage", stage: "move", ...APP });
  const from = mv.ok?.moved?.[0]?.from;
  const helperPid = execSync(`pgrep -P ${c.server.pid} -x axd`).toString().trim().split("\n")[0];
  console.log(`kill -9: display ${cr.displayID}, helper pid ${helperPid}, window from ${JSON.stringify(from)}`);
  const tk = Date.now();
  execSync(`kill -9 ${helperPid}`);
  let goneMs = -1;
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    if (displayCount() === before9) { goneMs = Date.now() - tk; break; }
  }
  check("kill -9: the virtual display disappeared with the helper process", goneMs >= 0, `after ${goneMs}ms`);
  console.log(`kill -9: display gone after ${goneMs}ms`);
  c.kill();
  const c2 = startClient();
  await c2.rpc("initialize", { protocolVersion: "2024-11-05" });
  const w2 = await c2.tool("desktop_app", { op: "windows", ...APP });
  console.log(`kill -9: fixture window now at ${JSON.stringify(w2.windows?.[0]?.frame)} (was ${JSON.stringify(from)}; nobody moved it back — the system placed it)`);
  c2.kill();
} else {
  c.kill();
}

fixture.kill();
console.log(failures() ? `\n${failures()} FAILED` : `\nall green${skips() ? ` (${skips()} skipped)` : ""}`);
process.exit(failures() ? 1 : 0);
