// desktop_overview + desktop_read_window: the two "look before you act" reads.
//
// What they exist to fix, and therefore what is asserted here:
//
//   overview      An agent's first call used to be a screenshot, which has no
//                 pids, no window ids and no refs — so the second call was a
//                 guess about which app to read. And it must never interrupt
//                 anyone: a survey that raised the per-app consent prompt once
//                 per app would ask two dozen questions before the agent had
//                 learned anything. That is asserted with the gate wired to
//                 REFUSE — if overview consulted it, the call would fail.
//
//   read_window   desktop_query keeps only ACTIONABLE nodes and flattens them.
//                 Measured on 剪映 11.3.0 (Qt), 2026-09-01: a 1920x1080 editor
//                 read as 22 nodes, complete:true, with the entire timeline
//                 missing — not under-enumerated, FILTERED, because that app
//                 publishes its transport, timeline and clips as label-shaped
//                 elements with no actions. read_window keeps inert structure and
//                 returns a tree; the same window read as 153 nodes. The fixture
//                 stands in for the shape: labels that are not buttons must
//                 survive the read, and include_inert:false must be the thing
//                 that removes them.
//
// Nothing here takes the foreground: the fixture is an accessory app and every
// read is an AX read. The suite asserts that too, at the end.
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, skips, ROOT } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}
reapOrphans(["aom-fixture"]);
const fixture = spawn(FIXTURE, [], { stdio: "ignore", detached: false });
await sleep(1500);

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });

const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}
// Both ends of this comparison are retried: between one app resigning and the
// next becoming active there is a moment when NOTHING is frontmost, and sampling
// inside it would fail a suite that did nothing wrong.
async function frontmostNow() {
  for (let i = 0; i < 15; i++) {
    const n = (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name;
    if (n) return n;
    await sleep(200);
  }
  return undefined;
}
const frontBefore = await frontmostNow();

// ── desktop_overview ─────────────────────────────────────────────────────────
const ov = await c.tool("desktop_overview", {});

check(
  "overview lists every display with a frame",
  Array.isArray(ov.displays) &&
    ov.displays.length >= 1 &&
    ov.displays.every((d) => Array.isArray(d.frame) && d.frame.length === 4 && d.frame[2] > 0),
  JSON.stringify(ov.displays)
);
check(
  "exactly one display is main",
  ov.displays.filter((d) => d.main).length === 1,
  JSON.stringify(ov.displays.map((d) => [d.index, !!d.main]))
);

const fx = (ov.apps || []).find((a) => a.name === "aom-fixture");
check("overview lists the fixture app", !!fx, JSON.stringify((ov.apps || []).map((a) => a.name)));
const fxWin = fx && (fx.windows || []).find((w) => w.title === "AOM Fixture");
check("…with its window, by title", !!fxWin, JSON.stringify(fx?.windows));
check(
  "…and the window carries a frame, a display and a window-server id",
  !!fxWin &&
    Array.isArray(fxWin.frame) &&
    fxWin.frame[2] > 0 &&
    Number.isInteger(fxWin.display) &&
    Number.isInteger(fxWin.id),
  JSON.stringify(fxWin)
);

// The frame must be the SAME window, not a plausible rectangle: cross-check
// against the app's own accessibility answer.
const axWins = await c.tool("desktop_app", { op: "windows", pid: fixture.pid });
const axWin = (axWins.windows || []).find((w) => w.title === "AOM Fixture");
check(
  "overview's frame agrees with the app's own AX frame",
  !!axWin && !!fxWin && axWin.frame.every((v, i) => Math.abs(v - fxWin.frame[i]) <= 1),
  `ax ${JSON.stringify(axWin?.frame)} vs overview ${JSON.stringify(fxWin?.frame)}`
);
check(
  "the window's display index is one of the listed displays",
  !!fxWin && ov.displays.some((d) => d.index === fxWin.display),
  JSON.stringify(fxWin?.display)
);

check(
  "overview names the frontmost app",
  !!ov.frontmost && typeof ov.frontmost.pid === "number",
  JSON.stringify(ov.frontmost)
);
check(
  "…and that app is also in the apps list (never named without being listed)",
  (ov.apps || []).some((a) => a.pid === ov.frontmost?.pid),
  `${ov.frontmost?.name} not among ${(ov.apps || []).map((a) => a.name).join(",")}`
);
check("overview reports overlays as their own list", Array.isArray(ov.overlays));
// Window titles are strings the APP chose. A survey that hands back one per
// window across the whole machine is a prime injection surface, and it has to
// arrive marked as content rather than as the helper speaking.
check(
  "overview marks the app-authored fields",
  (ov._fromApp || []).includes("apps") && (ov._fromApp || []).includes("overlays"),
  JSON.stringify(ov._fromApp)
);
check(
  "overview counts what it saw",
  ov.stats && ov.stats.apps === ov.apps.length && typeof ov.stats.menuBarExtras === "number",
  JSON.stringify(ov.stats)
);
check(
  "overview says out loud that it is current-Space only",
  (ov.notes || []).some((n) => /Space/.test(n)),
  JSON.stringify(ov.notes)
);

// display filter
const one = await c.tool("desktop_overview", { display: fxWin?.display ?? 0 });
check(
  "display filter keeps only that display's windows",
  (one.apps || []).every((a) => (a.windows || []).every((w) => w.display === (fxWin?.display ?? 0))),
  JSON.stringify((one.apps || []).flatMap((a) => (a.windows || []).map((w) => w.display)))
);

// ── the promise that makes it usable: it never asks anybody anything ─────────
//
// A second client whose consent gate is wired to REFUSE. Any command that
// resolves a target app through the gate fails against it; overview must not.
// A fresh session id as well as a refusing gate: consent grants are restored per
// session, so reusing this suite's own session would hand the second client the
// grant the first one earned and there would be nothing to refuse.
const denyC = startClient({
  AGENT_ON_MAC_TEST_CONSENT: "deny",
  AGENT_ON_MAC_SESSION: `overview-deny-${process.pid}-${Date.now()}`,
});
await denyC.rpc("initialize", { protocolVersion: "2024-11-05" });
// Finder, not the fixture: this machine's config.json may permanently allow the
// fixture (the other suites are easier to run that way), and an app the gate
// waves through cannot demonstrate that the gate was skipped.
const denied = await denyC.toolErr("desktop_read_window", { app: "Finder" });
if (denied.error && /app_consent_declined/.test(denied.error)) {
  const survey = await denyC.toolErr("desktop_overview", {});
  check(
    "overview works with the consent gate set to refuse — it never consults it",
    !!survey.ok && Array.isArray(survey.ok.apps) && survey.ok.apps.length > 0,
    survey.error || `${survey.ok?.apps?.length} apps`
  );
  check(
    "…and marks the apps it did not read through AX",
    (survey.ok?.apps || []).some((a) => a.axRead === false),
    JSON.stringify((survey.ok?.apps || []).map((a) => [a.name, a.axRead]))
  );
} else {
  // Consent for Finder is permanently allowed on this machine, so there is no
  // refusal to skip past. Say so rather than assert something weaker.
  console.log(
    `skip: the consent gate cannot be made to refuse here` +
      ` (${(denied.error || "no error").slice(0, 100)})`
  );
}
denyC.kill();

// ── desktop_read_window ──────────────────────────────────────────────────────
const rw = await c.tool("desktop_read_window", { pid: fixture.pid });

check(
  "read_window names the window it read",
  rw.window?.title === "AOM Fixture" && Array.isArray(rw.window.frame),
  JSON.stringify(rw.window)
);
check("the tree's root is the window", rw.tree?.role === "AXWindow", JSON.stringify(rw.tree?.role));
check(
  "read_window marks the tree as app-authored content",
  (rw._fromApp || []).includes("tree") && (rw._fromApp || []).includes("window"),
  JSON.stringify(rw._fromApp)
);

const flat = [];
(function walk(n) {
  if (!n) return;
  flat.push(n);
  for (const k of n.children || []) walk(k);
})(rw.tree);

check("the tree is a tree, not a list", flat.length > (rw.tree.children || []).length + 1,
  `${flat.length} nodes, ${(rw.tree.children || []).length} at the root`);
check(
  "every node is addressable by ref and by path",
  flat.every((n) => /^ref_\d+$/.test(n.ref) && typeof n.path === "string"),
  JSON.stringify(flat.find((n) => !/^ref_\d+$/.test(n.ref) || typeof n.path !== "string"))
);

const named = (s) => flat.find((n) => (n.name || "") === s || (n.desc || "") === s);
check("known control: Plain Button", !!named("Plain Button"), JSON.stringify(named("Plain Button")));
check(
  "…comes back with its Press action",
  (named("Plain Button")?.actions || []).includes("Press"),
  JSON.stringify(named("Plain Button")?.actions)
);
check("known control: Fixture Checkbox", !!named("Fixture Checkbox"));
check("known control: Fixture Slider", !!named("Fixture Slider"));
check(
  "the disabled button is present AND marked disabled",
  named("Disabled Button")?.disabled === true,
  JSON.stringify(named("Disabled Button"))
);
check(
  "table rows are in the tree with their labels",
  flat.filter((n) => /Row-(Alpha|Beta|Gamma|Delta|Epsilon)/.test(n.name || n.value || "")).length >= 5,
  `${flat.filter((n) => /Row-/.test(n.name || n.value || "")).length} rows`
);
check(
  "every node carries a frame",
  flat.filter((n) => Array.isArray(n.frame)).length >= flat.length - 1,
  `${flat.filter((n) => !Array.isArray(n.frame)).length} without`
);

// ── the 剪映 regression, in miniature ────────────────────────────────────────
//
// Labels that command nothing are what the actionable lens deletes. They must be
// in the default read, and include_inert:false must be the ONLY thing that
// removes them — that is the difference between a lens the caller chose and a
// silent one.
const inertLabels = flat.filter(
  (n) => n.role === "AXStaticText" && !n.actions && !n.selectable && !n.editable
);
check(
  "inert labels survive the default read (the lens that lost 剪映's timeline is OFF)",
  inertLabels.length > 0,
  `${inertLabels.length} inert text nodes`
);
const lean = await c.tool("desktop_read_window", { pid: fixture.pid, include_inert: false });
const leanCount = (function count(n) {
  return n ? 1 + (n.children || []).reduce((a, k) => a + count(k), 0) : 0;
})(lean.tree);
check(
  "include_inert:false is what removes them, and says so by being smaller",
  leanCount < flat.length,
  `${leanCount} vs ${flat.length}`
);

// ── path: the address that survives a helper restart ─────────────────────────
const deep = flat.find((n) => (n.path || "").split(".").filter(Boolean).length >= 2 && n.name);
if (deep) {
  const scoped = await c.tool("desktop_read_window", { pid: fixture.pid, path: deep.path });
  check(
    "a path re-reads exactly that subtree",
    scoped.tree?.ref === deep.ref && scoped.scopedToPath === deep.path,
    `${deep.path} -> ${JSON.stringify({ ref: scoped.tree?.ref, want: deep.ref })}`
  );
} else {
  check("a path re-reads exactly that subtree", false, "no nested named node to test with");
}
const badPath = await c.toolErr("desktop_read_window", { pid: fixture.pid, path: "0.999" });
check(
  "a path that no longer resolves is an error that says what to do",
  /path_no_match/.test(badPath.error || "") && /ref or a selector/.test(badPath.error || ""),
  (badPath.error || JSON.stringify(badPath.ok)).slice(0, 160)
);

// ── truncation is stated, not hidden ─────────────────────────────────────────
const tiny = await c.tool("desktop_read_window", { pid: fixture.pid, max_nodes: 6 });
check(
  "a budgeted read reports truncated / complete:false",
  tiny.stats?.truncated === true && tiny.stats?.complete === false,
  JSON.stringify(tiny.stats)
);
check(
  "…and points at scoping rather than a bigger budget",
  (tiny.notes || []).some((n) => /TRUNCATED/.test(n) && /scope/.test(n)),
  JSON.stringify(tiny.notes)
);
const hasMore = (function find(n) {
  return n ? Number.isInteger(n.more) || (n.children || []).some(find) : false;
})(tiny.tree);
check("…and says how many children it never opened", hasMore, JSON.stringify(tiny.tree).slice(0, 200));

// ── error shapes ─────────────────────────────────────────────────────────────
const noWin = await c.toolErr("desktop_read_window", { pid: fixture.pid, window: "no-such-window" });
check(
  "an unmatched window title lists what IS there",
  /no window with title containing/.test(noWin.error || "") && /AOM Fixture/.test(noWin.error || ""),
  (noWin.error || "").slice(0, 200)
);

// ── none of this touched the user's machine ──────────────────────────────────
const frontEnd = await frontmostNow();
check(
  "not one read in this suite moved the user's frontmost app",
  frontEnd === frontBefore,
  `${frontBefore} -> ${frontEnd}`
);

// ── the budget that a node count cannot express ─────────────────────────────
const timed = await c.tool("desktop_read_window", { pid: fixture.pid, timeout_ms: 30000 });
check(
  "every read says whether it ran out of wall clock, not just out of nodes",
  timed.stats?.timedOut === false && timed.stats?.complete === true,
  JSON.stringify(timed.stats)
);
const starved = await c.tool("desktop_read_window", { pid: fixture.pid, timeout_ms: 1 });
check(
  "a read given no time says timedOut and does not pretend to be complete",
  starved.stats?.timedOut === true && starved.stats?.complete === false,
  JSON.stringify(starved.stats)
);
check(
  "…and whatever it did manage to read says how much it never opened",
  starved.tree === undefined || Number.isInteger(starved.tree.more),
  // detail 是**先求值**再传进去的：树真的一个节点都没读出来时（timeout_ms:1 下常有），
  // JSON.stringify(undefined) 是 undefined，.slice 当场抛异常——断言本身没错，整个套件
  // 却在这里崩掉，后面的用例一条都不跑。
  JSON.stringify(starved.tree ?? null).slice(0, 140)
);
check(
  "…and says the missing part is UNKNOWN, not absent",
  (starved.notes || []).some((n) => /TIMED OUT/.test(n) && /unknown/.test(n)),
  JSON.stringify(starved.notes)
);

// ── a sheet is part of the window's tree, and the read shows it ──────────────
//
// LAST, and deliberately after the frontmost assertion above: opening a sheet is
// an ACTION, and a window-modal sheet legitimately changes what is active. Mixed
// in earlier it would make the non-interference check meaningless — a read suite
// has to be able to say "none of these reads touched anything" without an action
// of its own muddying it.
const sheetBtn = named("Open Sheet");
if (sheetBtn) {
  await c.tool("desktop_do", { ref: sheetBtn.ref });
  await sleep(700);
  const withSheet = await c.tool("desktop_read_window", { pid: fixture.pid });
  const sheetFlat = [];
  (function walk(n) {
    if (!n) return;
    sheetFlat.push(n);
    for (const k of n.children || []) walk(k);
  })(withSheet.tree);
  check(
    "after opening a sheet, re-reading the window shows it — the new tree IS the new state",
    sheetFlat.some((n) => n.role === "AXSheet"),
    JSON.stringify(sheetFlat.map((n) => n.role).slice(0, 20))
  );
  const close = sheetFlat.find((n) => /Cancel Fixture/.test(n.name || ""));
  check("…and the sheet's own buttons are addressable in it", !!close,
    JSON.stringify(sheetFlat.map((n) => n.name).filter(Boolean).slice(0, 10)));
  if (close) {
    await c.tool("desktop_do", { ref: close.ref });
    await sleep(800);
    const after = await c.tool("desktop_read_window", { pid: fixture.pid });
    const stillSheet = (function find(n) {
      return n ? n.role === "AXSheet" || (n.children || []).some(find) : false;
    })(after.tree);
    check("…and it is gone from the next read once dismissed", !stillSheet);
  }
}


fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
