// Destructive-operation confirmation — a HUMAN decides, and the agent has no
// route to its own approval.
//
// What counts as destructive is deliberately narrow (see helper/main.swift):
//   - quit
//   - key cmd+delete (move to trash) / shift+cmd+delete (empty trash); PLAIN
//     delete/backspace are NOT destructive, because they fire on every ordinary
//     text edit and a dialog that interrupts typing is one the user switches off
//   - click on a control whose title/description starts with a destructive term
//     ("Delete", "删除", "Move to Trash", "Don't Save" …)
//
// Label matching is BEST-EFFORT, never a security guarantee — a button labelled
// 「确定」 that deletes a document is not caught, and a coordinate click has no
// label to read at all. These assertions pin the speed bump, not a fence.
//
// Three layers of policy, all set by the human: per-conversation mode (menu bar
// panel) > <stateDir>/config.json {"destructive":{"mode":…}} > default "ask".
//
// TEST SEAM. A suite cannot click a real panel, so the helper honours
// AGENT_ON_MAC_TEST_CONFIRM=deny|once|session|timeout — env-gated exactly like the
// AGENT_ON_MAC_TEST_HOOKS stall hook, and, like it, absent from the MCP tool
// surface so no desktop_* call can reach it. The env value is the default answer;
// <stateDir>/test-confirm overrides it per call, which is what lets a case FLIP
// the answer between two operations inside ONE helper process — the only way to
// prove "允许一次" really is once, and that a session grant raises no second
// prompt (flip to deny, and success proves nothing was asked).
//
// The last case deliberately uses NO seam at all: a real panel, a real deadline,
// a real timeout, through the real MCP timeout budget.
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  startClient, check, checkHid, skipHid, failures, skips, sleep, ROOT, waitMachineIdle,
  humanIdleSeconds, frontFromList } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

/// Build when the binary is missing OR older than its source. The plain
/// existsSync check keeps a stale fixture running after every edit, and the
/// failure that produces looks like a product bug (takeover.mjs lost an hour).
function ensureBuilt(binName, srcRel) {
  const bin = join(ROOT, "bin", binName);
  const src = join(ROOT, srcRel);
  const fresh = existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs;
  if (!fresh) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${src}"`, {
      stdio: "inherit",
    });
  }
  return bin;
}

const FIXTURE = ensureBuilt("aom-fixture", "test/fixture/FixtureApp.swift");
// A SECOND app, needed by exactly one property: 本会话允许 grants for
// (session × app), so the same session acting on a DIFFERENT app must still be
// asked. A copy rather than a second source file — it is the same fixture, and a
// copy can never drift from it.
const FIXTURE_B = join(ROOT, "bin", "aom-fixture-b");
execSync(`cp -f "${FIXTURE}" "${FIXTURE_B}"`);

reapOrphans(["aom-fixture", "aom-fixture-b", "aom-fixture-c"]);
const ENV_FIXTURE = { ...process.env, AOM_FIXTURE_DESTRUCTIVE: "1" };
const fixture = spawn(FIXTURE, [], { stdio: "ignore", env: ENV_FIXTURE });
let fixtureB = spawn(FIXTURE_B, [], { stdio: "ignore", env: ENV_FIXTURE });
await sleep(1800);

/// Is the second fixture still running? Straight from the process table:
/// desktop_apps lists only .regular applications and the fixtures are .accessory,
/// so the MCP surface genuinely cannot see them.
const pgrepB = () => {
  try {
    return execSync("pgrep -f aom-fixture-b || true").toString().trim();
  } catch {
    return "";
  }
};
const fixtureBAlive = () => pgrepB().length > 0;

/// Bring the second fixture back if an earlier case actually managed to quit it.
/// Without this, one leaked quit turns every later case into a cascade of red
/// assertions about "no running application" — a red light pointing at the wrong
/// place, which is worse than no test.
async function ensureFixtureB() {
  if (fixtureBAlive()) return;
  fixtureB = spawn(FIXTURE_B, [], { stdio: "ignore", env: ENV_FIXTURE });
  await sleep(1500);
}

// **按自己 spawn 的 pid 寻址，不按名字。** `aom-fixture` 这个名字在这台机器上有歧义：
// 可以同时跑好几个 agent 会话、好几份检出，还有实验脚本会拉起自己的 fixture 实例。
// 名字解析拿到的是进程表先给出来的那一个——读到别人的实例，断言读回的就是别人的状态
// （2026-09-06 实测：一个并行会话的复现脚本拉起了第二个同名 fixture，reach 因此红了两次）。
// 这和「按名字 pkill」是同一类错：按名字寻址别人的进程。
const APP = { pid: fixture.pid };
const APP_B = { app: "aom-fixture-b" };
const stateDirs = [];

/// An isolated state dir per client, so the developer's real
/// ~/.agent-on-mac/config.json can never decide the outcome of a test.
function stateDir(configText) {
  const dir = mkdtempSync(join(tmpdir(), "aom-destructive-"));
  if (configText !== undefined) writeFileSync(join(dir, "config.json"), configText);
  stateDirs.push(dir);
  return dir;
}

/// Flip what the (env-gated) confirmation seam answers next.
function answer(dir, what) {
  writeFileSync(join(dir, "test-confirm"), what);
}

async function client(env) {
  const c = startClient(env);
  await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  return c;
}

async function refOf(c, query, target = APP) {
  const r = await c.tool("desktop_query", { ...target, filter: { text: query } });
  // An exact label first, and NO fall-back to "whatever came back first": this
  // suite asserts that a DELETE button is gated, so silently testing the window's
  // Raise action instead would report a passing gate that never ran.
  return (r.nodes || []).find((e) => (e.name || "") === query)?.ref;
}

async function statusOf(c) {
  const r = await c.tool("desktop_query", { ...APP, filter: { text: "status:", actionable: false } });
  const hit = (r.nodes || []).find((e) => /^status:/.test(e.value || ""));
  return hit?.value ?? (r.texts || []).find((t) => /^status:/.test(t)) ?? "";
}

/// Put the status label in a known non-"delete" state, so a stale value from an
/// earlier case can never be mistaken for a click that got through.
async function resetStatus(c) {
  const ref = await refOf(c, "Fixture Checkbox");
  if (ref) await c.tool("desktop_do", { ref });
  await sleep(250);
  return statusOf(c);
}

// toolErr returns {ok}|{error}; flatten so checkHid sees one shape either way and
// a contended machine (interference_aborted on the HID path) reports SKIP.
const unwrap = (r) => (r.error ? { error: r.error } : r.ok);

/// The centre of a control's own frame — exactly what an agent gets for free from
/// desktop_query({fields:"frames"}) and can hand straight to desktop_pointer. That
/// is the whole point of these cases: the coordinates are not secret.
async function centreOf(c, title) {
  const r = await c.tool("desktop_query", { ...APP, filter: { text: title }, fields: "frames" });
  const hit = (r.nodes || []).find((e) => (e.name || "") === title);
  if (!hit?.frame) return null;
  const [x, y, w, h] = hit.frame;
  return { x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) };
}

/// The fixture's deliberately unlabelled button: an AXButton with no title and no
/// description, on the same row as "Plain Button". The window's own close/minimise
/// buttons are also title-less, hence the row and width filters.
async function blankCentre(c) {
  const plain = await c.tool("desktop_query", { ...APP, filter: { text: "Plain Button" }, fields: "frames" });
  const row = (plain.nodes || []).find((e) => (e.name || "") === "Plain Button")?.frame?.[1];
  if (row == null) return null;
  const r = await c.tool("desktop_query", { ...APP, filter: { roles: ["Button"] }, fields: "frames" });
  const hit = (r.nodes || []).find(
    (e) => !e.name && !e.desc && e.frame && e.frame[1] === row && e.frame[2] > 30
  );
  if (!hit) return null;
  const [x, y, w, h] = hit.frame;
  return { x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) };
}

/// Click the destructive button, returning {error} or {ok}. Returns null when the
/// control could not be located — a SETUP failure, which must be reported as a
/// skip and never as a red assertion about the product.
async function clickDelete(c) {
  const ref = await refOf(c, "Delete Fixture Item");
  if (!ref) return null;
  return c.toolErr("desktop_do", { ref });
}

const health = await client({ AGENT_ON_MAC_STATE_DIR: stateDir() });
const h = await health.tool("desktop_app", { op: "status" });
health.kill();
if (!h.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  fixtureB.kill();
  process.exit(0);
}

// ======================================================================
// 1. mode ask + 拒绝 — refused, and the error says a HUMAN said no.
// ======================================================================
{
  const dir = stateDir();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  const before = await resetStatus(c);
  const r = await clickDelete(c);
  if (r === null) {
    skipHid("ask+deny — setup failed: 'Delete Fixture Item' not found in the fixture");
  } else {
    check(
      "ask + 拒绝: the destructive click is REFUSED",
      /destructive_declined/.test(r.error || ""),
      JSON.stringify(r).slice(0, 220)
    );
    check(
      "ask + 拒绝: the error says a HUMAN declined and not to retry on your own",
      /human/i.test(r.error || "") && /(do not retry|不要重试|do NOT retry)/i.test(r.error || ""),
      (r.error || "").slice(0, 400)
    );
    check(
      "ask + 拒绝: the click really did not happen",
      (await statusOf(c)) === before && !(await statusOf(c)).includes("clicked:delete"),
      `before=${before} after=${await statusOf(c)}`
    );
  }
  c.kill();
}

// ======================================================================
// 2. mode ask + timeout — refused, and DISTINGUISHABLE from a refusal. Nobody
//    was there; the next call must be allowed to raise a fresh prompt, which is
//    the opposite of the advice after an explicit 拒绝.
// ======================================================================
{
  const dir = stateDir();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "timeout",
  });
  await resetStatus(c);
  const r = await clickDelete(c);
  if (r === null) {
    skipHid("ask+timeout — setup failed: 'Delete Fixture Item' not found");
  } else {
    check(
      "ask + 超时: the destructive click is refused",
      /destructive_timeout/.test(r.error || ""),
      JSON.stringify(r).slice(0, 220)
    );
    check(
      "ask + 超时: the error says TIMEOUT, not a refusal",
      /timed out|timeout|超时/i.test(r.error || "") && !/destructive_declined/.test(r.error || ""),
      (r.error || "").slice(0, 400)
    );
    check(
      "ask + 超时: the error says calling again raises a FRESH prompt",
      /fresh|again/i.test(r.error || ""),
      (r.error || "").slice(0, 400)
    );
    // 矩阵实测（2026-09-05）：60 秒的等待上限比 MCP 客户端的 tools/call 超时（40s）
    // 还长，于是「有人得去点那块面板」这件事根本传不回调用方——agent 看到的只是
    // `rpc timeout on tools/call`。超时必须是一条**说得清**的回答，而且要赶在
    // 调用方断线之前答出来。
    check(
      "ask + 超时: 结构化的 confirm_timeout，而不是一通断线",
      /confirm_timeout/.test(r.error || ""),
      (r.error || "").slice(0, 400)
    );
    check(
      "ask + 超时: 文案说了用户没应答之后能怎么办（去点面板 / 再调一次）",
      /panel is waiting|menu bar/i.test(r.error || ""),
      (r.error || "").slice(0, 400)
    );
    check(
      "ask + 超时: the click really did not happen",
      !(await statusOf(c)).includes("clicked:delete"),
      await statusOf(c)
    );
  }
  c.kill();
}

// ======================================================================
// 3. mode ask + 允许一次 — permitted, and ONCE MEANS ONCE. The second identical
//    operation must consult the human again; flipping the seam to deny and
//    seeing a refusal is what proves a second prompt was actually raised.
// ======================================================================
{
  const dir = stateDir();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "once",
  });
  await resetStatus(c);
  const first = await clickDelete(c);
  if (first === null) {
    skipHid("ask+once — setup failed: 'Delete Fixture Item' not found");
  } else {
    check(
      "ask + 允许一次: the destructive click is PERMITTED",
      first.error === undefined,
      JSON.stringify(first).slice(0, 220)
    );
    await sleep(300);
    check(
      "ask + 允许一次: the click actually landed in the app",
      (await statusOf(c)).includes("clicked:delete"),
      await statusOf(c)
    );
    answer(dir, "deny");
    await resetStatus(c);
    const second = await clickDelete(c);
    check(
      "ask + 允许一次: a SECOND identical operation is asked again (once is once)",
      /destructive_declined/.test(second?.error || ""),
      JSON.stringify(second).slice(0, 220)
    );
  }
  c.kill();
}

// ======================================================================
// 4. mode ask + 本会话允许 — permitted, and the grant covers (session × app):
//    the same app is never asked again (seam flipped to deny, still succeeds =
//    no prompt was raised), a DIFFERENT app still is.
// ======================================================================
{
  const dir = stateDir();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "session",
  });
  await resetStatus(c);
  const first = await clickDelete(c);
  if (first === null) {
    skipHid("ask+session — setup failed: 'Delete Fixture Item' not found");
  } else {
    check(
      "ask + 本会话允许: the destructive click is PERMITTED",
      first.error === undefined,
      JSON.stringify(first).slice(0, 220)
    );
    // From here on the seam would REFUSE if it were consulted at all.
    answer(dir, "deny");
    await resetStatus(c);
    const second = await clickDelete(c);
    check(
      "本会话允许: the SAME app is not asked again (50 files, one question)",
      second?.error === undefined,
      JSON.stringify(second).slice(0, 220)
    );
    await sleep(300);
    check(
      "本会话允许: the un-prompted second click actually landed",
      (await statusOf(c)).includes("clicked:delete"),
      await statusOf(c)
    );
    const other = await c.toolErr("desktop_app", { op: "quit", ...(APP_B) });
    check(
      "本会话允许 is scoped to the app: a DIFFERENT app still prompts",
      /destructive_declined/.test(other.error || ""),
      JSON.stringify(other).slice(0, 220)
    );
    await sleep(700);
    check("…and the different app was not quit", fixtureBAlive(), `pgrep=${pgrepB()}`);
  }
  c.kill();
}

// ======================================================================
// 5. config mode "allow" — no prompt at all. The seam is set to deny, so success
//    proves the confirmation path was never entered.
// ======================================================================
{
  const dir = stateDir(JSON.stringify({ destructive: { mode: "allow" } }));
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  await resetStatus(c);
  const r = await clickDelete(c);
  if (r === null) {
    skipHid("config allow — setup failed: 'Delete Fixture Item' not found");
  } else {
    check(
      'config {"destructive":{"mode":"allow"}}: permitted with NO prompt',
      r.error === undefined,
      JSON.stringify(r).slice(0, 220)
    );
    await sleep(300);
    check(
      "config allow: the click actually landed",
      (await statusOf(c)).includes("clicked:delete"),
      await statusOf(c)
    );
  }
  c.kill();
}

// ======================================================================
// 6. config mode "deny" — refused WITHOUT a dialog. The seam is set to "once"
//    (which would PERMIT if consulted), so a refusal proves nothing was asked:
//    the whole point of deny is not being interrupted.
// ======================================================================
{
  const dir = stateDir(JSON.stringify({ destructive: { mode: "deny" } }));
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "once",
  });
  await resetStatus(c);
  const r = await clickDelete(c);
  if (r === null) {
    skipHid("config deny — setup failed: 'Delete Fixture Item' not found");
  } else {
    check(
      'config {"destructive":{"mode":"deny"}}: refused, and NO prompt was raised',
      /destructive_deny_by_policy/.test(r.error || ""),
      JSON.stringify(r).slice(0, 220)
    );
    check(
      "config deny: the refusal tells the USER (not the agent) how to change it",
      /config\.json/.test(r.error || "") && /destructive/.test(r.error || ""),
      (r.error || "").slice(0, 400)
    );
  }
  c.kill();
}

// ======================================================================
// 7. Ordinary work is completely untouched, with the seam set to deny throughout.
//    This is the assertion that decides whether the feature is usable at all: a
//    dialog that fires on plain clicks and plain typing gets switched off, after
//    which it protects nothing.
// ======================================================================
{
  const dir = stateDir();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  await resetStatus(c);
  const plain = await refOf(c, "Plain Button");
  if (!plain) {
    skipHid("non-destructive control case — setup failed: 'Plain Button' not found");
  } else {
    const r = await c.toolErr("desktop_do", { ref: plain });
    await sleep(300);
    check(
      "an ordinary click is never confirmed",
      r.error === undefined && (await statusOf(c)).includes("clicked:plain"),
      `${JSON.stringify(r).slice(0, 120)} status=${await statusOf(c)}`
    );
  }

  // The decoy: "Deleted Items" merely CONTAINS a destructive word. Prefix-anchored
  // matching is what keeps folders, filenames and "Recently Deleted" out.
  const decoy = await refOf(c, "Deleted Items");
  if (!decoy) {
    skipHid("decoy label case — setup failed: 'Deleted Items' not found");
  } else {
    const r = await c.toolErr("desktop_do", { ref: decoy });
    await sleep(300);
    check(
      '"Deleted Items" is NOT treated as destructive (no loose substring match)',
      r.error === undefined && (await statusOf(c)).includes("clicked:deleted-items"),
      `${JSON.stringify(r).slice(0, 160)} status=${await statusOf(c)}`
    );
  }

  const typed = await c.toolErr("desktop_input", { ...APP, text: "hello" });
  check(
    "ordinary typing is never confirmed",
    typed.error === undefined,
    JSON.stringify(typed).slice(0, 200)
  );

  // Plain delete is DELIBERATELY not destructive: it is the key every text edit
  // uses, and prompting on it would train the user to click through the dialog.
  const plainDel = await c.toolErr("desktop_input", { keys: ["delete"], ...APP });
  check(
    "plain `delete` is NOT destructive (it is ordinary text editing)",
    plainDel.error === undefined,
    JSON.stringify(plainDel).slice(0, 200)
  );
  const fwdDel = await c.toolErr("desktop_input", { keys: ["forwarddelete"], ...APP });
  check(
    "plain `forwarddelete` is NOT destructive",
    fwdDel.error === undefined,
    JSON.stringify(fwdDel).slice(0, 200)
  );

  const trash = await c.toolErr("desktop_input", { keys: ["cmd+delete"], ...APP });
  check(
    "cmd+delete (move to trash) IS destructive",
    /destructive_declined/.test(trash.error || ""),
    JSON.stringify(trash).slice(0, 220)
  );
  const empty = await c.toolErr("desktop_input", { keys: ["shift+cmd+delete"], ...APP });
  check(
    "shift+cmd+delete (empty trash) IS destructive",
    /destructive_declined/.test(empty.error || ""),
    JSON.stringify(empty).slice(0, 220)
  );
  c.kill();
}

// ======================================================================
// 8. quit is destructive by the command itself — no label involved. Asserted on
//    the SECOND fixture so a refusal that leaks cannot take the main one down.
// ======================================================================
{
  await ensureFixtureB();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  const r = await c.toolErr("desktop_app", { op: "quit", ...(APP_B) });
  check(
    "desktop_quit is treated as destructive",
    /destructive_declined/.test(r.error || ""),
    JSON.stringify(r).slice(0, 220)
  );
  await sleep(700);
  check("the refused quit did not terminate the app", fixtureBAlive(), `pgrep=${pgrepB()}`);
  c.kill();
}

// ======================================================================
// 9. A destructive MENU item is gated too — menu items reach the driver through
//    the same ref registry as buttons, and File > Move to Trash is the commonest
//    destructive control in real apps.
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  const menu = await c.tool("desktop_query", { scope: "menubar", ...(APP) });
  const item = (menu.nodes || menu.items || []).find((i) => /Delete Thing/.test(i.path || ""));
  if (!item) {
    skipHid("destructive menu item — setup failed: 'Delete Thing' not in the fixture's menu");
  } else {
    const r = await c.toolErr("desktop_do", { ref: item.ref });
    check(
      "a destructive MENU item is confirmed like any other control",
      /destructive_declined/.test(r.error || ""),
      JSON.stringify(r).slice(0, 220)
    );
  }
  c.kill();
}

// ======================================================================
// 9b. …and inside desktop_batch, which is how an agent actually works (find →
//     click in one round trip). The gate hangs off target resolution, so a batch
//     step reaches it like any other call — and the batch must STOP there rather
//     than carrying on to whatever came after the delete.
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  await resetStatus(c);
  const r = await c.tool("desktop_batch", {
    actions: [
      { tool: "desktop_query", params: { ...APP, filter: { text: "Delete Fixture Item" } } },
      { tool: "desktop_do", params: { ref: "$0.nodes[0].ref" } },
      { tool: "desktop_do", params: { ref: "$0.nodes[0].ref" } },
    ],
  });
  check(
    "a destructive step inside desktop_batch is confirmed and stops the batch",
    r.stoppedAt === 1 && /destructive_declined/.test(r.steps?.[1]?.error || ""),
    JSON.stringify(r).slice(0, 220)
  );
  check(
    "…and the batch's destructive step did not land",
    !(await statusOf(c)).includes("clicked:delete"),
    await statusOf(c)
  );
  c.kill();
}

// ======================================================================
// 9c. THE COORDINATE BYPASS. desktop_click_at takes screen pixels, and the pixels
//     of the control that was just refused are free: desktop_find({verbose:true})
//     hands back its `frame`. Before this was closed, A) click(ref) refused and
//     B) click_at on the centre of that same frame went through and the deletion
//     happened. A refusal an agent can step around in one call protects only the
//     honest path — and this repo already settled that principle for the
//     interference check ("检测而不拦截，比不检测更糟").
//
//     There IS a label to read: hit-test the pixel. The same vocabulary and the
//     same anchored matcher then decide, so the two paths cannot drift apart.
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  const del = await centreOf(c, "Delete Fixture Item");
  if (!del) {
    skipHid("click_at bypass — setup failed: no frame for 'Delete Fixture Item'");
  } else {
    const before = await resetStatus(c);
    const r = await c.toolErr("desktop_pointer", { ...APP, x: del.x, y: del.y });
    // A covered target is handed to the INTERFERENCE guard instead (the click
    // cannot land, so there is nothing to confirm) — that is the product yielding
    // to a human using the machine, and checkHid reports it as a skip rather than
    // as a red assertion pointed at the wrong place.
    checkHid(
      "click_at on a destructive control's OWN pixels is confirmed, not a bypass",
      /destructive_declined/.test(r.error || ""),
      r,
      JSON.stringify(r).slice(0, 220)
    );
    await sleep(400);
    check(
      "click_at bypass: the deletion really did not happen",
      (await statusOf(c)) === before && !(await statusOf(c)).includes("clicked:delete"),
      `before=${before} after=${await statusOf(c)}`
    );
  }

  // 9d. THE COVERED-POINT BYPASS (TOCTOU). The hit-test used to run against the
  // SYSTEM-WIDE topmost element: put any other window over the pixel at CHECK
  // time and the gate read that window instead, classified the click as somebody
  // else's business, and skipped the prompt "because the interference guard will
  // refuse it anyway" — but the click itself then MICRO-ACTIVATES the target,
  // which lifts it above the covering window, so nothing interferes and the
  // deletion lands unconfirmed. Found live: a chat window happened to cover the
  // fixture during a full-suite run and the unlabelled-control case sailed
  // through. Check moment and act moment must see the same world: the hit-test
  // is scoped to the target app's own tree, exactly what the click will strike.
  const del2 = await centreOf(c, "Delete Fixture Item");
  if (!del2) {
    skipHid("covered-point bypass — setup failed: no frame for 'Delete Fixture Item'");
  } else {
    // A third fixture, NON-destructive (so its own tree carries no delete label
    // anywhere near the point), accessory (orderFrontRegardless puts its window
    // above A's without taking anyone's focus), positioned so it covers the
    // delete button's pixel. Cocoa x == global x; cocoa y 60 puts its top at
    // ~352 on a 1080 primary, above the button row either way — and if the
    // geometry ever misses, the case degrades to 9c (still a refusal), never to
    // a false green: the assertion is that the deletion must not happen.
    const FIXTURE_C = join(ROOT, "bin", "aom-fixture-c");
    execSync(`cp -f "${FIXTURE}" "${FIXTURE_C}"`);
    const fx3 = spawn(FIXTURE_C, [], {
      stdio: "ignore",
      env: { ...process.env, AOM_FIXTURE_ORIGIN: `${del2.x - 280},60` },
    });
    await sleep(1500);
    const before = await resetStatus(c);
    const r = await c.toolErr("desktop_pointer", { ...APP, x: del2.x, y: del2.y });
    checkHid(
      "a delete button whose pixel is COVERED by another window is still confirmed",
      /destructive_declined/.test(r.error || ""),
      r,
      JSON.stringify(r).slice(0, 220)
    );
    await sleep(400);
    check(
      "covered-point bypass: the deletion really did not happen",
      (await statusOf(c)) === before && !(await statusOf(c)).includes("clicked:delete"),
      `before=${before} after=${await statusOf(c)}`
    );
    fx3.kill();
    await sleep(400);
  }

  // The gate must stay TARGET-specific. If click_at simply started confirming
  // everything, the cure would be worse than the disease: ordinary coordinate
  // work would prompt, and the prompt would be switched off.
  const plain = await centreOf(c, "Plain Button");
  if (!plain) {
    skipHid("click_at ordinary control — setup failed: no frame for 'Plain Button'");
  } else {
    await resetStatus(c);
    const r = unwrap(await c.toolErr("desktop_pointer", { ...APP, x: plain.x, y: plain.y }));
    await sleep(500);
    // NOTE the shape: this must not become "any error is fine". A
    // destructive_declined here would be the gate turning coordinate work into a
    // blanket confirm, and that is a real failure — only interference skips.
    checkHid(
      "click_at on an ORDINARY control still works (the gate is target-specific)",
      (await statusOf(c)).includes("clicked:plain"),
      r,
      `${JSON.stringify(r).slice(0, 140)} status=${await statusOf(c)}`
    );
  }

  // The anchored matcher applies identically on this path — "Deleted Items" is
  // not a delete here either.
  const decoy = await centreOf(c, "Deleted Items");
  if (!decoy) {
    skipHid("click_at decoy — setup failed: no frame for 'Deleted Items'");
  } else {
    await resetStatus(c);
    const r = unwrap(await c.toolErr("desktop_pointer", { ...APP, x: decoy.x, y: decoy.y }));
    await sleep(500);
    checkHid(
      'click_at on "Deleted Items" is NOT confirmed (same anchored matcher)',
      (await statusOf(c)).includes("clicked:deleted-items"),
      r,
      `${JSON.stringify(r).slice(0, 140)} status=${await statusOf(c)}`
    );
  }

  // FAIL CLOSED, case 1: a control with no usable label. We cannot tell what it
  // does, and this is the path that exists to be clicked by coordinate — so the
  // answer is a question, not a silent yes.
  const blank = await blankCentre(c);
  if (!blank) {
    skipHid("click_at unlabelled control — setup failed: the blank AXButton was not found");
  } else {
    await resetStatus(c);
    const r = await c.toolErr("desktop_pointer", { ...APP, x: blank.x, y: blank.y });
    checkHid(
      "click_at on an UNLABELLED control fails closed (confirmation required)",
      /destructive_declined/.test(r.error || ""),
      r,
      JSON.stringify(r).slice(0, 220)
    );
    await sleep(400);
    check(
      "…and that unlabelled click did not land either",
      !(await statusOf(c)).includes("clicked:blank"),
      await statusOf(c)
    );
  }

  // 一行不是「读不到标签的控件」。AppKit 的 AXRow 自己没有 title / desc（字在里面的
  // 格子上），于是「没标签就问」这条规矩曾经把**在列表里选一行**也判成不可逆操作，
  // 弹面板、没人答、调用方只看到 rpc timeout（矩阵实测 2026-09-05）。证据就在下一层，
  // 读出来按同一张词表判就行；真的一个字都没有才继续 fail closed。
  {
    const q = await c.tool("desktop_query", { ...APP, fields: "frames", max: 3000 });
    const row = (q.nodes || []).find((n) => n.role === "AXRow" && /^Long-0$/.test(String(n.text ?? "")) && n.visible);
    if (!row) {
      skipHid("click_at on a labelled row — setup failed: 'Long-0' 没有可见的 frame");
    } else {
      await resetStatus(c);
      const r = await c.toolErr("desktop_pointer", {
        ...APP, x: row.visible[0] + row.visible[2] / 2, y: row.visible[1] + row.visible[3] / 2,
      });
      await sleep(500);
      check(
        "click_at 在一个有字的列表行上不弹确认面板（行的标签在格子里，读得到）",
        !/destructive_declined|confirm_timeout/.test(r.error || ""),
        JSON.stringify(r).slice(0, 220)
      );
      check(
        "…而且那一下真的选中了行",
        (await statusOf(c)).includes("long:row0"),
        await statusOf(c)
      );
    }
  }

  // FAIL CLOSED, case 2: the hit-test finds nothing at all at that point.
  const nowhere = await c.toolErr("desktop_pointer", { ...APP, x: 99999, y: 99999 });
  check(
    "click_at where hit-testing finds NOTHING fails closed too",
    /destructive_declined/.test(nowhere.error || ""),
    JSON.stringify(nowhere).slice(0, 220)
  );

  // FAIL CLOSED, case 3: the pixel is covered by a window the tree cannot see.
  //
  // 事件是按窗口寻址投递的，投给的是屏幕上压在最上面的那个窗口。当那个窗口不在无障碍
  // 树里（微信的搜索下拉正是如此），命中测试读到的是它**下面**那个控件的标签——于是
  // 闸门对着一个点击永远到不了的控件做判断。那比什么都没读到更糟：它会自信地答错。
  // 读不到就问，是这条路上早就定好的规矩，这一格只是把它补齐。
  const blindBin = ensureBuilt("aom-blindwindows", "test/fixture/blindwindows.swift");
  reapOrphans(["aom-blindwindows"]);
  const overlay = spawn(blindBin, ["overlay"], { stdio: "ignore" });
  await sleep(1500);
  const OV = { app: "aom-blindwindows" };
  const ovGeom = ((await c.tool("desktop_query", { ...OV, max: 60 })).texts || []).find((t) =>
    t.startsWith("geom:")
  );
  const pr = ((ovGeom || "").match(/panel=(-?\d+),(-?\d+),(-?\d+),(-?\d+)/) || [])
    .slice(1)
    .map(Number);
  if (pr.length !== 4) {
    skipHid("click_at 被隐藏窗口盖住 — setup failed: fixture 没报出面板几何");
  } else {
    const covered = await c.toolErr("desktop_pointer", {
      ...OV,
      x: pr[0] + Math.floor(pr[2] / 2),
      y: pr[1] + Math.floor(pr[3] / 2),
    });
    check(
      "click_at 落点被一个 AX 看不见的窗口盖住时，同样失败偏安全",
      /destructive_declined/.test(covered.error || ""),
      JSON.stringify(covered).slice(0, 220)
    );
    check(
      "…理由说的是「最上面那个窗口不在无障碍树里」，不是随便一句读不到",
      /不在无障碍树里|does not expose/.test(covered.error || ""),
      (covered.error || "").slice(0, 200)
    );
    // 而同一个应用里没有被盖住的点照常放行 —— 这一格必须是 target-specific 的，
    // 否则"有个藏起来的窗口"就变成了整个应用的坐标点击都要问一遍。
    const mr = ((ovGeom || "").match(/main=(-?\d+),(-?\d+),(-?\d+),(-?\d+)/) || [])
      .slice(1)
      .map(Number);
    const clear = await c.toolErr("desktop_pointer", {
      ...OV,
      x: mr[0] + mr[2] - 40,
      y: mr[1] + 40,
    });
    check(
      "…同一个应用里没被盖住的点照常放行（闸门只针对那个落点）",
      !/destructive_declined/.test(clear.error || ""),
      JSON.stringify(clear).slice(0, 200)
    );
  }
  overlay.kill();
  c.kill();
}

// ======================================================================
// 9d. …and 允许一次 permits the coordinate click for real — the gate has to be a
//     question, not a wall, or the coordinate path becomes unusable.
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEST_CONFIRM: "once",
  });
  const del = await centreOf(c, "Delete Fixture Item");
  if (!del) {
    skipHid("click_at + 允许一次 — setup failed: no frame for 'Delete Fixture Item'");
  } else {
    await resetStatus(c);
    const r = unwrap(await c.toolErr("desktop_pointer", { ...APP, x: del.x, y: del.y }));
    await sleep(500);
    checkHid(
      "click_at + 允许一次: permitted, and the click actually lands",
      (await statusOf(c)).includes("clicked:delete"),
      r,
      `${JSON.stringify(r).slice(0, 140)} status=${await statusOf(c)}`
    );
  }
  c.kill();
}

// ======================================================================
// 9e. …and the covered-point rule stays TARGET-specific: a sheet is a window of
//     the same app sitting over its parent, and the tree DOES expose it, so the
//     hit test reads the control that will actually receive the click. Confirming
//     there would be a false alarm on the most ordinary modal in AppKit — and a
//     gate that fires on ordinary work is a gate people switch off.
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  await c.tool("desktop_do", { ...APP, selector: "Button[name=Open Sheet]" });
  await sleep(900);
  const cancel = await centreOf(c, "Cancel Fixture");
  if (!cancel) {
    skipHid("click_at 落在 sheet 上 — setup failed: sheet 没打开或读不到按钮");
  } else {
    await resetStatus(c);
    const r = await c.toolErr("desktop_pointer", { ...APP, x: cancel.x, y: cancel.y });
    await sleep(500);
    check(
      "click_at 落在自家 sheet 上不误报（AX 认得这个窗口，读到的就是会被点到的控件）",
      !/destructive_declined/.test(r.error || ""),
      JSON.stringify(r).slice(0, 200)
    );
    checkHid(
      "…而且那一下真的落在 sheet 上，把它关掉了",
      (await statusOf(c)).includes("sheet:cancelled"),
      r,
      await statusOf(c)
    );
  }
  // sheet 必须收工关掉：留着它，后面每个块的第一次读都会被一个模态挡住。
  if ((await statusOf(c)).includes("sheet:") === false) {
    await c.toolErr("desktop_do", { ...APP, selector: "Button[name=Cancel Fixture]" });
    await sleep(500);
  }
  c.kill();
}

// ======================================================================
// 10. 本会话允许 survives the MCP server being reaped and restarted. Clients reap
//     idle servers constantly and the helper dies with them, so an in-memory
//     grant would make the button useless within minutes. Same session id, same
//     state dir, new process — and the seam flipped to deny, so a second prompt
//     would show up as a refusal.
// ======================================================================
{
  const dir = stateDir();
  const SESSION = `aom-destructive-${process.pid}`;
  const base = { AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_SESSION: SESSION };
  const c1 = await client({ ...base, AGENT_ON_MAC_TEST_CONFIRM: "session" });
  await resetStatus(c1);
  const granted = await clickDelete(c1);
  if (granted === null || granted.error !== undefined) {
    skipHid(
      `session-grant persistence — setup failed to grant: ${JSON.stringify(granted).slice(0, 160)}`
    );
    c1.kill();
  } else {
    c1.kill();
    await sleep(1200); // let the helper die with its server
    answer(dir, "deny");
    const c2 = await client({ ...base, AGENT_ON_MAC_TEST_CONFIRM: "deny" });
    await sleep(800); // identify (and the restore it triggers) lands just after initialize
    await resetStatus(c2);
    const after = await clickDelete(c2);
    check(
      "本会话允许 survives an MCP server restart (no second prompt)",
      after?.error === undefined,
      JSON.stringify(after).slice(0, 220)
    );
    await sleep(300);
    check(
      "…and the click after the restart actually landed",
      (await statusOf(c2)).includes("clicked:delete"),
      await statusOf(c2)
    );
    c2.kill();
  }
}

// ======================================================================
// 11. A malformed config.json must fall back to "ask" — never crash the helper,
//     never block everything on a typo. Same rule as the textInput gate.
// ======================================================================
{
  const dir = stateDir("{oops");
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  await resetStatus(c);
  const r = await clickDelete(c);
  if (r === null) {
    skipHid("malformed config — setup failed: 'Delete Fixture Item' not found");
  } else {
    check(
      "malformed config.json falls back to ASK (it asked, and the answer was 拒绝)",
      /destructive_declined/.test(r.error || ""),
      JSON.stringify(r).slice(0, 220)
    );
  }
  const rd = await c.toolErr("desktop_query", { ...APP, roles: ["Button"] });
  check(
    "the helper survives a malformed config and keeps answering",
    rd.error === undefined && (rd.ok?.nodes || []).length > 0,
    JSON.stringify(rd).slice(0, 160)
  );
  c.kill();
}

// ======================================================================
// 11b. 新的寻址方式不许是新的绕过方式。
//
//      这一轮加了两条新路能走到同一个删除按钮上：selector（不先读就寻址）和
//      desktop_ax（原始 AX 逃生舱）。两条都**设计成**走同一个漏斗（先注册成 ref，
//      再由 refs.lookup 过闸），但"设计成"不是证据——本轮刚吃过一次教训：一条断言
//      因为查找失效而静默跳过，红灯下面空了一块谁也没发现。所以这里各钉一条。
//
//      这正是 agent-in-chrome 那条教训的桌面版：闸挂在能力上，不挂在名字上，
//      于是任何新入口都必须自己证明它也在闸后面。
// ======================================================================
{
  const dir = stateDir();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  const before = await resetStatus(c);
  const bySelector = await c.toolErr("desktop_do", {
    ...APP,
    selector: "Button[name=Delete Fixture Item]",
  });
  check(
    "selector 寻址的删除同样要过确认闸",
    /destructive_declined/.test(bySelector.error || ""),
    JSON.stringify(bySelector).slice(0, 200)
  );
  check("…而且什么都没做", (await statusOf(c)) === before, await statusOf(c));

  const ref = await refOf(c, "Delete Fixture Item");
  if (ref) {
    const byAx = await c.toolErr("desktop_ax", { ref, op: "perform", action: "Press" });
    check(
      "逃生舱 desktop_ax 的 Press 同样要过确认闸",
      /destructive_declined/.test(byAx.error || ""),
      JSON.stringify(byAx).slice(0, 200)
    );
    check("…同样什么都没做", (await statusOf(c)) === before, await statusOf(c));
  } else {
    skipHid("逃生舱用例 — 'Delete Fixture Item' not found");
  }
  c.kill();
}

// ======================================================================
// 12. The REAL panel, end to end, with NO test seam: a real non-activating panel
//     is drawn, the deadline really expires, and the answer that comes back is
//     the helper's own timeout — not the MCP server killing the call.
//
//     The deadline is shortened to 33s by env (the only thing this case fakes).
//     33s is chosen on purpose: it is longer than the OLD 30s HELPER_TIMEOUT_MS,
//     so on a server that had not raised its budget this case fails with
//     "helper timeout after 30000ms" instead of a real answer. That is the whole
//     point — a confirmation nobody can ever answer is worse than none.
//
//     It also asserts the hard UI requirement empirically: a panel that took
//     focus could capture the user's next Return and approve a deletion itself.
// ======================================================================
{
  // 这条要 33 秒**没有人**应答才测得到时限，而面板是真的浮在屏幕上等人答的。
  // 人在机器前的时候，他多半会答——那是产品的正确行为，可这条断言就测不成了。
  // 先等他离开（最多 FG_WAIT_MS），等到了就真跑，等不到才跳过：比一见到有人
  // 就跳过多测到很多次。appconsent 的真面板用例同理。
  const idleForPanel = await waitMachineIdle();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_CONFIRM_TIMEOUT_MS: "33000",
  });
  const frontBefore = frontFromList(await c.tool("desktop_app", { op: "list" }))?.name;
  const t0 = Date.now();
  const r = await clickDelete(c);
  const elapsed = Date.now() - t0;
  // A REAL panel on an occupied machine can be answered by the REAL human before
  // the deadline — measured: it happened at ~5s during a run while the developer
  // was at the keyboard, and their click is a correct product outcome, not a red
  // assertion about timeouts. Only an early answer can look like that; an early
  // MCP-side kill still reads "helper timeout after" and still fails below.
  const humanAnswered =
    elapsed < 30_000 && (r?.ok || /destructive_declined/.test(r?.error || ""));
  if (r === null) {
    skipHid("real-panel end-to-end — setup failed: 'Delete Fixture Item' not found");
  } else if (humanAnswered) {
    skipHid(
      `real-panel timeout — a human answered the live panel at ${elapsed}ms` +
        `（开始前机器${idleForPanel ? "是空闲的" : "上就有人在动"}，空闲 ${humanIdleSeconds()}s），` +
        "so the deadline cannot be measured on this run"
    );
  } else {
    check(
      "real panel: the answer is the HELPER's timeout, not the MCP server killing the call",
      /destructive_timeout/.test(r.error || "") && !/helper timeout after/.test(r.error || ""),
      `${elapsed}ms ${JSON.stringify(r).slice(0, 220)}`
    );
    check(
      "real panel: it waited for the deadline instead of failing fast",
      elapsed > 30_000,
      `${elapsed}ms`
    );
    // 「谁在前台」偶尔答不出来（`NSWorkspace` 的那份缓存要 run loop 转过才更新，
    // 见 helper 里 frontmostApp 上的实测），而答不出来和「人换了应用」是两件事——
    // 原来两者都落进同一条 skip，报出来是「人在 33 秒里换了应用（WeChat -> undefined）」，
    // 把一次读不到说成了一次人的动作。**答不出来就再问**，最多 5 秒；还是答不出来
    // 就红在这里，因为那时候连"前台有没有被抢"这件事都没法回答。
    // `apps` 只列 `.regular` 的应用（那是这个列表自己的契约），而前台**可以是一个
    // accessory 应用**——菜单栏应用，以及跑测时的 fixture 本身。所以先问顶层那一栏
    // `frontmost`：它正是为这件事存在的，不按 activationPolicy 过滤。
    let frontAfter;
    for (let i = 0; i < 20; i++) {
      const list = await c.tool("desktop_app", { op: "list" });
      frontAfter = frontFromList(list)?.name;
      if (frontAfter) break;
      await sleep(250);
    }
    check(
      "real panel: 收工时问得出「谁在前台」（问不出来就没法判断前台有没有被抢）",
      !!frontAfter,
      `frontmost=${JSON.stringify(frontAfter)}`
    );
    // The hard requirement, asserted unconditionally: a panel that took focus
    // would capture the user's next Return and approve the deletion itself.
    check(
      "real panel: the helper NEVER becomes frontmost while the prompt is up",
      !/axd/.test(frontAfter || ""),
      `frontmost=${frontAfter}`
    );
    if (frontBefore !== frontAfter) {
      skipHid(
        `focus-steal check — the human switched apps during the 33s wait (${frontBefore} -> ${frontAfter})`
      );
    } else {
      check(
        "real panel: the frontmost app is untouched — the panel never took focus",
        true,
        `frontmost stayed ${frontAfter}`
      );
    }
  }
  c.kill();
}

// ---------------------------------------------------------------------------
// 拖拽的「放下」这一档（审计 A-8 / docs/TODO.md 第 15 条）
//
// 这条以前不在闸内，三处文档如实声明过。缺的是一条**对放下成立**的规则：落点通常没有
// 标签，照搬按坐标点击那一档的 fail-closed 会让每一次正常拖放都弹窗，而天天弹的对话框
// 保护不了任何东西。现在的规则只在**词表命中**时弹（落点元素及其 ≤2 层祖先的 title /
// desc / roleDescription，外加落点那扇窗口的标题），所以这里要两条对照：
//   · 拖到一块普通落区（MX DropTarget）——不弹，正常拖放不受影响
//   · 拖到一块标着「删除」的落区——弹，deny 缝下返回 destructive_declined，而且**没有放下**
{
  const MXAPPKIT = join(ROOT, "bin", "aom-mx-appkit");
  const MXSRC = join(ROOT, "test/fixture/appkit/MXAppKit.swift");
  if (!(existsSync(MXAPPKIT) && statSync(MXAPPKIT).mtimeMs >= statSync(MXSRC).mtimeMs)) {
    execSync(`bash "${join(ROOT, "test/fixture/appkit/build.sh")}"`, { stdio: "inherit" });
  }
  const mx = spawn(MXAPPKIT, [], { stdio: ["ignore", "ignore", "inherit"] });
  await sleep(1600);
  const MX = { app: "aom-mx-appkit" };
  const dir = stateDir();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
    AGENT_ON_MAC_TEST_CONSENT: "session",
  });
  // 先读焦点窗口，读不到再读整个应用——这个 fixture 会弹自己的小窗口，那一刻焦点窗口
  // 不是主窗，默认镜头下整棵主窗树凭空消失（matrix.mjs 里踩过同一条）。
  const mxQuery = async (extra) => {
    let r = await c.tool("desktop_query", { ...MX, fields: "frames", max: 2000, ...extra });
    if (!(r.nodes || []).length) {
      r = await c.tool("desktop_query", { ...MX, scope: "app", fields: "frames", max: 2000, ...extra });
    }
    return r;
  };
  const mxRef = async (label) => {
    const r = await mxQuery({ filter: { text: label, actionable: false } });
    return ((r.nodes || []).find((e) => (e.name || e.title || "") === label) || (r.nodes || [])[0])?.ref;
  };
  const mxStatus = async () => {
    const r = await mxQuery({ filter: { text: "status:", actionable: false }, max_texts: 300 });
    return (r.nodes || []).find((e) => /^status:/.test(e.value || ""))?.value
      ?? (r.nodes || []).map((e) => e.name || e.value || "").find((t) => /^status:/.test(t))
      ?? (r.texts || []).find((t) => /^status:/.test(t)) ?? "";
  };
  const src = await mxRef("MX DragSrc");
  const plain = await mxRef("MX DropTarget");
  const del = await mxRef("删除");
  check(
    "precondition: 三块区都找得到（拖源、普通落区、删除落区）",
    !!src && !!plain && !!del, `src=${src} plain=${plain} del=${del}`
  );

  if (src && plain && del) {
    // (1) 普通落区：不弹。这一条是这条规则的**代价上限**——它一红，就说明规则把正常
    //     拖放也拦下了，那比不做还糟。
    const okDrop = unwrap(
      await c.toolErr("desktop_pointer", { op: "drag", from_ref: src, to_ref: plain })
    );
    await sleep(350);
    const s1 = await mxStatus();
    checkHid(
      "拖到普通落区：不弹确认，放下真的发生了",
      !okDrop.error && /drop:ok/.test(s1), okDrop,
      `${JSON.stringify(okDrop).slice(0, 120)} · ${s1}`
    );

    // (2) 删除落区：弹，而且 deny 缝下拒掉。断言两半——回的是 destructive_declined，
    //     以及 DOM 侧（这里是 fixture 的 status）**没有变成 drop:deleted**：只看错误文案
    //     不看副作用，等于没验「什么都没做」。
    const before = await mxStatus();
    const denied = unwrap(
      await c.toolErr("desktop_pointer", { op: "drag", from_ref: src, to_ref: del })
    );
    await sleep(350);
    const s2 = await mxStatus();
    check(
      "拖到标着「删除」的落区：走确认闸，deny 缝下回 destructive_declined",
      /destructive_declined/.test(denied.error || ""),
      (denied.error || JSON.stringify(denied)).slice(0, 180)
    );
    check(
      "被拒的那一次什么都没放下（status 没变成 drop:deleted）",
      !/drop:deleted/.test(s2), `之前=${before} 之后=${s2}`
    );

    // (3) 人点了「允许一次」：同一发拖拽就该真的发生——闸是一道问，不是一条禁令。
    answer(dir, "once");
    const allowed = unwrap(
      await c.toolErr("desktop_pointer", { op: "drag", from_ref: src, to_ref: del })
    );
    await sleep(350);
    const s3 = await mxStatus();
    checkHid(
      "人答了「允许一次」之后，同一发拖拽真的放下了",
      !allowed.error && /drop:deleted/.test(s3), allowed,
      `${JSON.stringify(allowed).slice(0, 120)} · ${s3}`
    );
  }
  c.kill();
  mx.kill();  // 自己起的按 pid 收
  await sleep(300);
}

fixture.kill();
fixtureB.kill();
for (const d of stateDirs) rmSync(d, { recursive: true, force: true });
console.log(`\n${failures()} failure(s), ${skips()} skipped`);
process.exit(failures() > 0 ? 1 : 0);
