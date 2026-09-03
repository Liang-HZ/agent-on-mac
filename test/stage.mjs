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
import { existsSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { startClient, check, failures, skipHid, skips, sleep, ROOT } from "./lib/client.mjs";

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
// 套件的 aom-fixture 互不相撞，pkill 也只杀自己这一个。
const FIXTURE = ensureBuilt("aom-fixture-stage", "test/fixture/FixtureApp.swift");
const SCREENS = ensureBuilt("aom-screens", "test/fixture/screens.swift");
const displayCount = () => JSON.parse(execSync(`"${SCREENS}"`).toString()).length;
const inside = ([x, y, w, h], [bx, by, bw, bh]) =>
  x >= bx - 4 && y >= by - 4 && x < bx + bw && y < by + bh;

try { execSync("pkill -x aom-fixture-stage"); } catch {}
const fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);

const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "deny" });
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
  (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name;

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
  check("move: the user's frontmost app did not change", (await frontmost()) === frontBefore, `${frontBefore} -> ${await frontmost()}`);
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
      const dir = join(ROOT, "bin", "stage-test-out");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "stage.png"), png);
      check("stage screenshot is not a blank display (PNG > 20KB)", png.length > 20_000, `${png.length} bytes, saved to bin/stage-test-out/stage.png`);
    }
  }
  // ---- 6. 画中画 ----
  const pipR = await c.toolErr("desktop_session", { op: "stage", stage: "pip", show: true });
  if (pipR.error && /screen_recording_not_granted/.test(pipR.error)) {
    skipHid("pip — Screen Recording not granted (reported as such)");
  } else {
    check("pip show: reports visible with a frame", pipR.ok?.pip?.visible === true && Array.isArray(pipR.ok.pip.frame), JSON.stringify(pipR));
    await sleep(700);
    check("pip: the user's frontmost app did not change", (await frontmost()) === frontBefore, `${frontBefore} -> ${await frontmost()}`);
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
try { execSync("pkill -x aom-fixture-stage"); } catch {}
console.log(failures() ? `\n${failures()} FAILED` : `\nall green${skips() ? ` (${skips()} skipped)` : ""}`);
process.exit(failures() ? 1 : 0);
