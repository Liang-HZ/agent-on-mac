// Control-coverage suite: drives one of EVERY AppKit control type in the
// bundled fixture app (test/fixture/FixtureApp.swift) through the full MCP
// stack, asserting each interaction via the fixture's own status label.
// The fixture runs as an accessory app and never takes focus — the suite also
// asserts the user's frontmost app is untouched at the end.
import { spawn, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, checkHid, failures, skips, ROOT } from "./lib/client.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
if (!existsSync(FIXTURE)) {
  execSync(
    `swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${join(
      ROOT,
      "test/fixture/FixtureApp.swift"
    )}"`,
    { stdio: "inherit" }
  );
}
try {
  execSync("pkill -f aom-fixture");
} catch {}
const fixture = spawn(FIXTURE, [], { stdio: "ignore", detached: false });
await sleep(1500);

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const APP = { app: "aom-fixture" };

const health = await c.tool("desktop_health");
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}
const frontBefore = (await c.tool("desktop_apps")).apps.find((a) => a.frontmost)?.name;

// toolErr returns {ok}|{error}; flatten so checkHid sees one shape either way
const unwrap = (r) => (r.error ? { error: r.error } : r.ok);

async function refOf(query, verbose = false) {
  const r = await c.tool("desktop_find", { ...APP, query, verbose });
  if (!r.elements.length) throw new Error(`no element matching "${query}"`);
  return r.elements[0];
}
async function status() {
  const r = await c.tool("desktop_read", APP);
  const line = r.texts.find((t) => t.startsWith("status: "));
  return line ? line.slice(8) : "<no status>";
}
async function waitStatus(expect, ms = 4000) {
  const deadline = Date.now() + ms;
  let last = "";
  while (Date.now() < deadline) {
    last = await status();
    if (last === expect) return last;
    await sleep(150);
  }
  return last;
}

// 1. plain button — AXPress path
await c.tool("desktop_click", { ref: (await refOf("Plain Button")).ref });
check("button: AXPress", (await waitStatus("clicked:plain")) === "clicked:plain");

// 2. disabled button — must be a no-op
await c.tool("desktop_click", { ref: (await refOf("Disabled Button")).ref });
await sleep(400);
check("disabled button: no-op", (await status()) === "clicked:plain", await status());

// 3. checkbox on/off
await c.tool("desktop_click", { ref: (await refOf("Fixture Checkbox")).ref });
check("checkbox: on", (await waitStatus("check:on")) === "check:on");
await c.tool("desktop_click", { ref: (await refOf("Fixture Checkbox")).ref });
check("checkbox: off", (await waitStatus("check:off")) === "check:off");

// 4. radio buttons
await c.tool("desktop_click", { ref: (await refOf("Radio Beta")).ref });
check("radio: pick Beta", (await waitStatus("radio:Radio Beta")) === "radio:Radio Beta");
const radioB = await refOf("Radio Beta");
check("radio: state readable", radioB.value === "1", JSON.stringify(radioB.value));

// 5. slider — numeric set_value
await c.tool("desktop_set_value", { ref: (await refOf("Fixture Slider")).ref, value: 75 });
check("slider: set_value 75", (await waitStatus("slider:75")) === "slider:75");

// 6. stepper — AX Increment action
// AX Increment changes the control's value (the target-action doesn't fire via AX,
// so assert the value itself)
const stepper = await refOf("incrementor"); // located by role
await c.tool("desktop_click", { ref: stepper.ref, action: "Increment" });
await sleep(300);
check("stepper: Increment action", (await refOf("incrementor")).value === "1");

// 7. popup button — open menu, pick an item
await c.tool("desktop_click", { ref: (await refOf("Option Alpha")).ref });
await sleep(400);
const beta = await refOf("Option Beta"); // menu items join the tree while open
await c.tool("desktop_click", { ref: beta.ref });
check("popup: pick from menu", (await waitStatus("popup:Option Beta")) === "popup:Option Beta");

// 8. combo box — direct value write
const combo = await refOf("Fixture Combo");
await c.tool("desktop_set_value", { ref: combo.ref, value: "Combo Two" });
const comboAfter = await refOf("Fixture Combo");
check("combo: set_value", comboAfter.value === "Combo Two", JSON.stringify(comboAfter.value));

// 9. text field — click to focus, type unicode, commit
await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_click", params: { ref: (await refOf("Fixture Field")).ref } },
    { tool: "desktop_type", params: { ...APP, text: "Héllo 中文🙂" } },
    { tool: "desktop_key", params: { ...APP, key: "return" } },
  ],
});
check(
  "text field: click+type+enter (unicode)",
  (await waitStatus("field:Héllo 中文🙂")) === "field:Héllo 中文🙂"
);

// 10. text field — set_value overwrite
const field = await refOf("Héllo");
await c.tool("desktop_set_value", { ref: field.ref, value: "overwritten" });
check("text field: set_value", (await refOf("overwritten")).value === "overwritten");

// 11. table — clicking a cell selects its row (AX-native, background-safe)
await c.tool("desktop_click", { ref: (await refOf("Row-Gamma")).ref });
check("table: select row", (await waitStatus("table:row2")) === "table:row2");

// 12. text view — set_value bulk, then scroll and verify position moved
const tv = await refOf("Fixture TextView");
await c.tool("desktop_set_value", {
  ref: tv.ref,
  value: Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"),
});
await sleep(300);
await c.tool("desktop_scroll", { ref: (await refOf("Fixture TextView")).ref, dy: -8 });
await sleep(500);
const scrollLine = (await c.tool("desktop_read", APP)).texts.find((t) => t.startsWith("scroll:"));
check("scroll: viewport moved", scrollLine && scrollLine !== "scroll: 0", scrollLine);

// 13-15. coordinate ops on the drag pad. Each assertion pins the EXACT coordinates
// the pad reports, not just the event kind: a prefix-only check silently passes on
// the *previous* step's leftover status, which is how a real regression once hid here.
const pad = await refOf("Fixture DragPad", true); // frames are opt-in (verbose)
const [px, py, pw, ph] = pad.frame;
// the pad's view coords are bottom-left origin, so a screen point maps to
// (sx - px, ph - (sy - py))
const local = (sx, sy) => `${sx - px},${ph - (sy - py)}`;

const dragTo = [px + pw - 15, py + ph - 15];
// HID ops can now REFUSE (interference_aborted) — use toolErr so a refusal is data,
// not an exception that takes the rest of the suite down with it.
const dragRes = unwrap(await c.toolErr("desktop_drag", {
  ...APP, from_x: px + 15, from_y: py + 15, to_x: dragTo[0], to_y: dragTo[1],
}));
const wantDrag = `drag-up:${local(dragTo[0], dragTo[1])}`;
checkHid("drag: down/move/up delivered at the right point",
  (await waitStatus(wantDrag)) === wantDrag, dragRes, `want ${wantDrag}`);

const clickPt = [px + 20, py + 60];
const clickRes = unwrap(await c.toolErr("desktop_click_at", { ...APP, x: clickPt[0], y: clickPt[1] }));
const wantClick = `drag-up:${local(clickPt[0], clickPt[1])}`;
checkHid("click_at: coordinate click",
  (await waitStatus(wantClick)) === wantClick, clickRes, `want ${wantClick}`);

const dblRes = unwrap(await c.toolErr("desktop_click_at", { ...APP, x: clickPt[0], y: clickPt[1], clicks: 2 }));
const wantDbl = `double-up:${local(clickPt[0], clickPt[1])}`;
checkHid("click_at: double click",
  (await waitStatus(wantDbl)) === wantDbl, dblRes, `want ${wantDbl}`);

// 15b. right-click context menu — open, pick the item. Right-click has no AX path,
// so it rides HID too and yields to a human at the keyboard.
// A context menu cannot survive micro-activation's focus restore.
//
// Every HID click activates the target, clicks, and hands focus straight back to
// whoever had it — which is the whole point of this project, but it also dismisses
// any menu the click just opened. Measured on this machine: the menu survived 2 of
// 3 right-clicks with the restore, and 3 of 3 with the fixture already frontmost
// (prev == target, so there is nothing to restore). That is a real platform
// constraint, not a flake to paper over, so the test states its precondition:
// bring the fixture to the front first, then put the user's app back afterwards —
// the suite's closing assertion still checks focus was returned.
await c.tool("desktop_activate", APP);
await sleep(500);
const rightRes = unwrap(await c.toolErr("desktop_click", {
  ref: (await refOf("Fixture DragPad")).ref, button: "right",
}));
const menuUp = await c.toolErr("desktop_wait_for", {
  ...APP, query: "Fixture Context Action", timeout_ms: 5000,
});
if (menuUp.error) {
  checkHid("context menu: right-click + pick", false, rightRes, menuUp.error);
} else {
  await c.tool("desktop_click", { ref: (await refOf("Fixture Context Action")).ref });
  checkHid("context menu: right-click + pick",
    (await waitStatus("context:action")) === "context:action", rightRes);
}
// hand the machine back to whoever was using it before this block borrowed focus
if (frontBefore) {
  await c.tool("desktop_activate", { app: frontBefore });
  await sleep(600);
}

// 16. sheet — open, wait_for, confirm
await c.tool("desktop_click", { ref: (await refOf("Open Sheet")).ref });
await c.tool("desktop_wait_for", { ...APP, query: "Confirm Fixture", timeout_ms: 5000 });
await c.tool("desktop_click", { ref: (await refOf("Confirm Fixture")).ref });
check("sheet: open→confirm", (await waitStatus("sheet:confirmed")) === "sheet:confirmed");

// 17. sheet again — cancel + wait_for gone
await c.tool("desktop_click", { ref: (await refOf("Open Sheet")).ref });
await c.tool("desktop_wait_for", { ...APP, query: "Cancel Fixture", timeout_ms: 5000 });
await c.tool("desktop_click", { ref: (await refOf("Cancel Fixture")).ref });
await c.tool("desktop_wait_for", { ...APP, query: "Cancel Fixture", gone: true, timeout_ms: 5000 });
check("sheet: cancel + wait_for gone", (await waitStatus("sheet:cancelled")) === "sheet:cancelled");

// 18. windows + minimize via window control (last — hides the window)
const wins = await c.tool("desktop_windows", APP);
check("windows: fixture listed", wins.windows.some((w) => w.title === "AOM Fixture"));
const all = await c.tool("desktop_read", { ...APP, max_elements: 100 });
const minBtn = all.elements.find((e) => e.subrole === "AXMinimizeButton");
if (!minBtn) throw new Error("no minimize button in tree");
await c.tool("desktop_click", { ref: minBtn.ref });
await sleep(800);
const winsAfter = await c.tool("desktop_windows", APP);
check(
  "windows: minimized state visible",
  winsAfter.windows.some((w) => w.minimized),
  JSON.stringify(winsAfter.windows)
);

// 19. focus never stolen across the whole suite
const frontAfter = (await c.tool("desktop_apps")).apps.find((a) => a.frontmost)?.name;
check("focus: frontmost app untouched", frontAfter === frontBefore, `${frontBefore} -> ${frontAfter}`);

fixture.kill();
c.kill();
console.log(
  failures()
    ? `\n${failures()} FAILED`
    : `\nall green${skips() ? ` (${skips()} skipped: 机器被占用)` : ""}`
);
process.exit(failures() ? 1 : 0);
