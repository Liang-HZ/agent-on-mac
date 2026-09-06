// Does any of this survive a second display?
//
// Every coordinate in the product is global top-left (CG/AX); Cocoa windows are
// global bottom-left; and the flip between them uses ONE constant — the height
// of the screen at global origin. That rule is correct for all displays, but it
// is exactly the kind of correctness that is easy to break (using the wrong
// screen's height puts everything on a non-origin display off by the difference
// in screen heights — 98px on the rig this was written against). Nothing else
// in the test system ever left display 1, so until this suite, multi-display
// was an untested claim in a code comment.
//
// Exercised with the fixture window actually ON a secondary display:
//   1. desktop_windows / desktop_find report frames inside that display
//   2. desktop_click_at lands a real HID click there (the button's handler runs)
//   3. the lock overlay covers the window there (scrim == window frame — this is
//      the one that fails 98px off if the flip constant is wrong)
//   4. the destructive gate's hit-test resolves the element there (a labelled
//      delete button is refused by coordinate, same as on display 1)
//   5. desktop_screenshot captures the window there
//
// SKIPs as a whole on a single-display machine — a claim this suite cannot test
// there, and says so rather than passing vacuously.
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, check, failures, sleep, ROOT } from "./lib/client.mjs";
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
const FIXTURE = ensureBuilt("aom-fixture", "test/fixture/FixtureApp.swift");
const SCREENS = ensureBuilt("aom-screens", "test/fixture/screens.swift");

const screens = JSON.parse(execSync(`"${SCREENS}"`).toString());
const second = screens.find((s) => !s.originZero);
if (!second) {
  console.log("SKIP multidisplay — only one display attached; nothing to test");
  process.exit(0);
}
const [gx, gy, gw, gh] = second.global;
const [cx, cy] = second.cocoa;
console.log(`second display: global rect (${gx},${gy}) ${gw}x${gh}`);

// Put the window well inside the secondary display. destructive mode → 820x640.
const originX = cx + 120, originY = cy + 120;
reapOrphans(["aom-fixture"]);
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  env: {
    ...process.env,
    AOM_FIXTURE_DESTRUCTIVE: "1",
    AOM_FIXTURE_REGULAR: "1", // the overlay assertion needs a frontmost-capable app
    AOM_FIXTURE_ORIGIN: `${originX},${originY}`,
  },
});
await sleep(1800);

const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "deny" });
await c.rpc("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" },
});
// 按**自己 spawn 的 pid** 寻址，不按名字：`aom-fixture` 在这台机器上有歧义（几个 agent
// 会话、几份检出、实验脚本各有一个实例），名字解析拿到的是进程表先给出来的那一个。
// 和「按名字 pkill」「按名字寻址 axd」是同一类错，见 test/fixture/README.md 的命名规矩。
const APP = { pid: fixture.pid };
const inside = ([x, y, w, h]) =>
  x >= gx && y >= gy && x + w <= gx + gw && y + h <= gy + gh;

// ---- 1. reported geometry is on the second display ----
const wins = await c.tool("desktop_app", { op: "windows", ...(APP) });
const wframe = wins.windows?.[0]?.frame;
check(
  "app{windows}: the window's frame is inside the second display",
  Array.isArray(wframe) && inside(wframe),
  JSON.stringify({ wframe, display: second.global })
);
const find = await c.tool("desktop_query", { filter: { text: "Plain Button" }, fields: "frames", ...APP });
const btn = (find.nodes || []).find((e) => e.name === "Plain Button");
check(
  "query: a node's frame is inside the second display",
  !!btn?.frame && inside(btn.frame),
  JSON.stringify(btn)
);

// ---- 2. a coordinate click actually lands there ----
async function status() {
  const r = await c.tool("desktop_query", APP);
  const line = (r.texts || []).find((t) => t.startsWith("status: "));
  return line ? line.slice(8) : "<no status>";
}
if (btn?.frame) {
  const [bx, by, bw, bh] = btn.frame;
  const r = await c.toolErr("desktop_pointer", {
    ...APP,
    x: bx + Math.floor(bw / 2),
    y: by + Math.floor(bh / 2),
  });
  await sleep(500);
  const st = await status();
  if (r.error && /interference_aborted/.test(r.error)) {
    console.log(`SKIP click_at on display 2 — 人在用机器，HID 让位: ${r.error.slice(0, 80)}`);
  } else {
    check(
      "desktop_click_at: the HID click LANDED on the second display (handler ran)",
      st === "clicked:plain",
      JSON.stringify({ status: st, result: r })
    );
  }
}

// ---- 3. the lock overlay covers the window there ----
await c.toolErr("desktop_app", { op: "activate", ...(APP) }); // overlay draws only for a resolvable front window
await sleep(700);
await c.tool("desktop_session", { op: "hold", ...(APP) });
await sleep(900);
const lock = (await c.tool("desktop_session", { op: "status" })).locks?.find((l) =>
  /fixture/i.test(l.name)
);
const near = (a, b, tol = 4) =>
  a && b && a.length === 4 && a.every((v, i) => Math.abs(v - b[i]) <= tol);
const winNow = (await c.tool("desktop_app", { op: "windows", ...(APP) })).windows?.[0]?.frame;
check(
  "lock overlay: the scrim frame equals the window frame ON the second display",
  near(lock?.scrim, winNow),
  JSON.stringify({ scrim: lock?.scrim, window: winNow })
);
check(
  "lock overlay: the chip sits inside the second display",
  Array.isArray(lock?.chip) && inside(lock.chip),
  JSON.stringify(lock?.chip)
);
await c.toolErr("desktop_session", { op: "release", ...(APP) });
await sleep(400);

// ---- 4. the destructive gate's hit-test resolves elements there ----
const df = await c.tool("desktop_query", { filter: { text: "Delete Fixture Item" }, fields: "frames", ...APP });
const del = (df.nodes || []).find((e) => e.name === "Delete Fixture Item");
if (del?.frame) {
  const [dx, dy, dw, dh] = del.frame;
  const r = await c.toolErr("desktop_pointer", {
    ...APP,
    x: dx + Math.floor(dw / 2),
    y: dy + Math.floor(dh / 2),
  });
  check(
    "destructive gate: a delete button on the second display is still caught by coordinate",
    /destructive_declined|destructive_confirm/.test(r.error || ""),
    JSON.stringify(r).slice(0, 160)
  );
  const st = await status();
  check("…and the deletion did NOT happen", st !== "clicked:delete", st);
} else {
  check("setup: the delete button is findable", false, JSON.stringify(df).slice(0, 160));
}

// ---- 5. screenshots still work there ----
const shot = await c.toolErr("desktop_screenshot", APP);
if (shot.error && /screen_recording_not_granted/.test(shot.error)) {
  console.log("SKIP screenshot on display 2 — Screen Recording not granted on this machine");
} else {
  check(
    "desktop_screenshot: captures the window on the second display",
    !!shot.ok && (shot.ok.width || 0) > 100,
    JSON.stringify({ w: shot.ok?.width, h: shot.ok?.height, error: shot.error }).slice(0, 120)
  );
}

c.kill();
fixture.kill();
await sleep(300);
console.log(`\n${failures()} failure(s)`);
process.exit(failures() > 0 ? 1 : 0);
