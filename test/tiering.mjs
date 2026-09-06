// Tiering suite — the text-input tier gate.
//
// Injecting keystrokes into a TERMINAL is arbitrary shell-command execution that
// never passes the approval the agent's own shell tool has — so text injection
// (type / key / set_value) into terminals is default-denied. That is the ONLY
// hardcoded deny. IDEs are NOT blocked by default (people legitimately want the
// agent to type into their editor); they are only a named group, @ides, the user
// may opt into blocking. Browsers are never blocked. Everything is overridable in
// both directions by the user's hand-edited <stateDir>/config.json.
//
// The gate hangs off target resolution (enforceBoundaries), so it covers both
// app-addressed (resolveApp) and ref-addressed (RefRegistry.lookup) commands with
// no per-command wiring, and it applies ONLY to type/key/set_value — read, find,
// click, scroll, drag, menu, windows, activate, open, screenshot are untouched.
//
// Hermetic by construction: a real terminal cannot be assumed installed, so the
// helper honors env classification/policy hooks —
//   AGENT_ON_MAC_TEXT_INPUT_BLOCK / _ALLOW   (entries at config precedence)
//   AGENT_ON_MAC_TERMINALS_EXTRA / _IDES_EXTRA (extend built-in group membership)
// — and reads <stateDir>/config.json (via AGENT_ON_MAC_STATE_DIR). We point these
// at the bundled fixture, the same app every other suite drives. A best-effort
// tail also checks a real Warp/Ghostty if one is running.
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startClient, check, skipHid, failures, skips, sleep, ROOT } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

/// Build a test binary if missing OR older than its source (the mtime guard —
/// takeover.mjs lost an hour to the plain existsSync check keeping a stale binary).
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

reapOrphans(["aom-fixture"]);
// for real, which is most reliable when the fixture can hold focus.
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  detached: false,
  // Accessory, NOT regular: an accessory app never becomes frontmost, so this suite
  // never takes the machine away from the person using it. Nothing here needs the
  // front — text injection rides AX / CGEventPostToPid, which work on a background
  // app (e2e-controls proves it: it types unicode into this same fixture, running
  // accessory, and measured 0%% foreground occupancy). Only the suites that assert
  // the KEYBOARD BLOCK need the front, because that block is scoped to "the locked
  // app is frontmost" by design.
});
await sleep(1500);

// **这几处故意按名字寻址**，不是漏改：这一段验的正是「进程表失手（`seam_workspace_blind`）
// 时闸门不许朝放行倒」，而按 pid 走的是 `resolveAppUnrecorded` 的另一条路（缝下直接
// `app_lookup_failed`），前置条件就不成立了。别的地方一律按 pid，见 test/fixture/README.md。
const APP = { app: "aom-fixture" };

/// A clean, isolated state dir per client so a real ~/.agent-on-mac/config.json on
/// the dev box can never leak into a test. Optionally seed config.json (pass raw
/// text so we can also write deliberately-malformed JSON).
function stateDir(configText) {
  const dir = mkdtempSync(join(tmpdir(), "aom-tiering-"));
  if (configText !== undefined) writeFileSync(join(dir, "config.json"), configText);
  return dir;
}

async function client(env) {
  const c = startClient(env);
  await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  return c;
}

async function statusOf(c) {
  const r = await c.tool("desktop_query", { filter: { text: "status:" }, ...APP });
  const hit = (r.nodes || []).find((e) => /^status:/.test(e.value || ""));
  return hit?.value ?? (r.texts || []).find((t) => /^status:/.test(t)) ?? "";
}

/// Poll for a text-field value to appear — used ONLY for positive "the text
/// landed" assertions. Absence is never asserted this way.
async function waitFieldValue(c, needle, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const r = await c.tool("desktop_query", { ...APP, roles: ["TextField"] });
    if ((r.nodes || []).some((e) => (e.value || "").includes(needle))) return true;
    await sleep(200);
  }
  return false;
}

/// Permit path: focus the fixture's field and type `needle`, returning whether it
/// landed. Clears first so a stale value from a previous case cannot pass it. Only
/// called on clients where set_value/type are expected to be permitted.
async function typeLands(c, needle) {
  await c.tool("desktop_app", { op: "activate", ...(APP) });
  await sleep(500);
  const ref = (await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP })).nodes?.[0]?.ref;
  if (!ref) return null;
  await c.tool("desktop_do", { ref, value: "" });
  await c.tool("desktop_do", { ref });
  await sleep(150);
  await c.tool("desktop_input", { ...APP, text: needle });
  return waitFieldValue(c, needle);
}

// ======================================================================
// 1. Default deny — the fixture classified as a terminal. type/key/set_value
//    refused; read + click still work (observation and plain interaction are not
//    the risk). Uses AGENT_ON_MAC_TEXT_INPUT_BLOCK, no config file.
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEXT_INPUT_BLOCK: "aom-fixture",
  });

  const typed = await c.toolErr("desktop_input", { ...APP, text: "echo pwned" });
  check(
    "default-deny: desktop_type into a terminal-tier app is refused",
    /blocked_shell_input/.test(typed.error || ""),
    JSON.stringify(typed).slice(0, 200)
  );

  const keyed = await c.toolErr("desktop_input", { keys: ["return"], ...APP });
  check(
    "default-deny: desktop_key into a terminal-tier app is refused",
    /blocked_shell_input/.test(keyed.error || ""),
    JSON.stringify(keyed).slice(0, 200)
  );

  // set_value rides the OTHER funnel (RefRegistry.lookup), so find its ref first
  // (find is observation, not blocked) and set_value with no read in between.
  const fieldRef = (await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP })).nodes?.[0]?.ref;
  check("default-deny: find still locates the text field (observation works)", !!fieldRef);
  const setv = await c.toolErr("desktop_do", { ref: fieldRef, value: "pwned" });
  check(
    "default-deny: desktop_do{value} on a terminal-tier field is refused",
    /blocked_shell_input/.test(setv.error || ""),
    JSON.stringify(setv).slice(0, 200)
  );

  // The gate keys on WHAT IS WRITTEN, not on the tool name — otherwise the escape
  // hatch and the second text-bearing attribute are two ways around it. Both are
  // spelled out here because a gate that only knows AXValue is a gate with a door
  // next to it.
  const selText = await c.toolErr("desktop_do", {
    ref: fieldRef,
    set: { AXSelectedText: "pwned" },
  });
  check(
    "default-deny: writing AXSelectedText is text injection too",
    /blocked_shell_input/.test(selText.error || ""),
    JSON.stringify(selText).slice(0, 200)
  );
  const rawSet = await c.toolErr("desktop_ax", {
    ref: fieldRef,
    op: "set",
    attribute: "AXValue",
    value: "pwned",
  });
  check(
    "default-deny: the desktop_ax escape hatch is behind the same gate",
    /blocked_shell_input/.test(rawSet.error || ""),
    JSON.stringify(rawSet).slice(0, 200)
  );
  const rawSelText = await c.toolErr("desktop_ax", {
    ref: fieldRef,
    op: "set",
    attribute: "AXSelectedText",
    value: "pwned",
  });
  check(
    "default-deny: …including through AXSelectedText",
    /blocked_shell_input/.test(rawSelText.error || ""),
    JSON.stringify(rawSelText).slice(0, 200)
  );
  const rawRead = await c.toolErr("desktop_ax", { ref: fieldRef, op: "attributes" });
  check(
    "…while READING through the escape hatch still works (observation is not the risk)",
    !!rawRead.ok,
    JSON.stringify(rawRead).slice(0, 120)
  );

  // the refusal must be actionable — it is the whole UX
  check(
    "the refusal names the app, the config path, and the JSON to permit it",
    /aom-fixture/i.test(typed.error || "") &&
      /config\.json/.test(typed.error || "") &&
      /textInput/.test(typed.error || "") &&
      /allow/.test(typed.error || ""),
    (typed.error || "").slice(0, 400)
  );
  // the agent must be able to discover the correct path from the error alone
  check(
    "the plain-type refusal names desktop_type_shell as the tool for a terminal",
    /desktop_type_shell/.test(typed.error || ""),
    (typed.error || "").slice(0, 400)
  );

  const rd = await c.tool("desktop_query", { ...APP, roles: ["TextField"] });
  check(
    "default-deny: desktop_read of the blocked app still returns elements",
    Array.isArray(rd.nodes) && rd.nodes.length > 0,
    `elements=${(rd.nodes || []).length}`
  );

  // reset status so a stale clicked:plain cannot pass the click assertion
  const cbRef = (await c.tool("desktop_query", { filter: { text: "Fixture Checkbox" }, ...APP })).nodes?.[0]?.ref;
  if (cbRef) await c.tool("desktop_do", { ref: cbRef });
  await sleep(250);
  const plainRef = (await c.tool("desktop_query", { filter: { text: "Plain Button" }, ...APP })).nodes?.[0]?.ref;
  await c.tool("desktop_do", { ref: plainRef });
  await sleep(350);
  check(
    "default-deny: desktop_click (AX press) on the blocked app still works",
    (await statusOf(c)).includes("clicked:plain"),
    await statusOf(c)
  );

  c.kill();
}

// ======================================================================
// 2. Control — no block configured. The identical desktop_type must LAND,
//    proving the deny is scoped to the tier, not a global disabling of typing.
// ======================================================================
{
  const c = await client({ AGENT_ON_MAC_STATE_DIR: stateDir() });
  const landed = await typeLands(c, "ctlland");
  if (landed === null) {
    skipHid("control desktop_type — Fixture Field not found");
  } else {
    check("control: desktop_type LANDS when nothing is blocked (tier-scoped)", landed);
  }
  c.kill();
}

// ======================================================================
// 3. @ides group block genuinely fires — the fixture classified into @ides, and
//    @ides in the block list. This is what makes the rescue in (4) meaningful:
//    without it, "permitted" could just be the default permit.
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(JSON.stringify({ textInput: { block: ["@ides"] } })),
    AGENT_ON_MAC_IDES_EXTRA: "aom-fixture",
  });
  const typed = await c.toolErr("desktop_input", { ...APP, text: "echo hi" });
  check(
    "@ides in block refuses text injection into an IDE-classified app",
    /blocked_shell_input/.test(typed.error || ""),
    JSON.stringify(typed).slice(0, 200)
  );
  c.kill();
}

// ======================================================================
// 4. THE ZCode CASE — a user allow overrides a block-group. Same @ides block,
//    same IDE classification, but the app is named in `allow`: an exact allow
//    beats a @group block, so typing is PERMITTED. This is the "let the agent
//    type into my editor" the owner asked for, and the most important assertion.
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(
      JSON.stringify({ textInput: { block: ["@ides"], allow: ["aom-fixture"] } })
    ),
    AGENT_ON_MAC_IDES_EXTRA: "aom-fixture",
  });
  const landed = await typeLands(c, "idesallow");
  if (landed === null) {
    skipHid("ZCode allow-over-group — Fixture Field not found");
  } else {
    check(
      "an exact allow overrides a @ides block — typing into the editor is PERMITTED",
      landed
    );
  }
  c.kill();
}

// ======================================================================
// 5. Exact block beats exact allow (fail safe) — the same app in both lists is
//    REFUSED. Uses the env entry path (same precedence as the config file).
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEXT_INPUT_BLOCK: "aom-fixture",
    AGENT_ON_MAC_TEXT_INPUT_ALLOW: "aom-fixture",
  });
  const typed = await c.toolErr("desktop_input", { ...APP, text: "echo hi" });
  check(
    "exact block beats exact allow — the app in both lists is refused",
    /blocked_shell_input/.test(typed.error || ""),
    JSON.stringify(typed).slice(0, 200)
  );
  c.kill();
}

// ======================================================================
// 6. Malformed config must never break the helper — literal `{oops` => fall back
//    to built-in defaults (no crash, no block-everything). The fixture is not a
//    terminal, so a normal type must LAND, and the helper must still answer after.
// ======================================================================
{
  const c = await client({ AGENT_ON_MAC_STATE_DIR: stateDir("{oops") });
  const landed = await typeLands(c, "malland");
  if (landed === null) {
    skipHid("malformed-config type — Fixture Field not found");
  } else {
    check("malformed config.json falls back to defaults — a normal type still LANDS", landed);
  }
  // helper is still responsive after the malformed config
  const rd = await c.tool("desktop_query", { ...APP, roles: ["TextField"] });
  check(
    "helper survives a malformed config and keeps answering",
    Array.isArray(rd.nodes) && rd.nodes.length > 0
  );
  c.kill();
}

// ======================================================================
// 7. Best-effort realism — a REAL terminal, if one is running. Skips (never
//    fails) when absent. Plain client (clean state dir, no env policy) so ONLY
//    the BUILT-IN @terminals default deny can be what refuses it. Payload is a
//    bare "#": a no-op shell comment with no Return, harmless even pre-fix.
// ======================================================================
{
  const c = await client({ AGENT_ON_MAC_STATE_DIR: stateDir() });
  const apps = (await c.tool("desktop_app", { op: "list" })).apps || [];
  const term = apps.find((a) => /\b(warp|ghostty)\b/i.test(a.name || ""));
  if (term) {
    const refused = await c.toolErr("desktop_input", { app: term.name, text: "#" });
    check(
      `built-in default deny: desktop_type into a real terminal (${term.name}) is refused`,
      /blocked_shell_input/.test(refused.error || ""),
      JSON.stringify(refused).slice(0, 200)
    );
  } else {
    skipHid("real-terminal realism check — no Warp/Ghostty running");
  }
  c.kill();
}

// ======================================================================
// 8. desktop_type_shell into a SHELL-TIER target SUCCEEDS — the sanctioned path
//    for driving a terminal. Fixture classified as a terminal; the ordinary tools
//    are refused for it, but desktop_type_shell must land the text. (Assert it
//    actually appears — a control that proves the path works, not just no-error.)
// ======================================================================
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TERMINALS_EXTRA: "aom-fixture",
  });
  await c.tool("desktop_app", { op: "activate", ...(APP) });
  await sleep(500);
  const ref = (await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP })).nodes?.[0]?.ref;
  if (!ref) {
    skipHid("type_shell-succeeds — Fixture Field not found");
  } else {
    // set_value is refused on this tier target, so focus via a (non-gated) click
    // and don't pre-clear; a unique needle still proves the injection landed.
    await c.tool("desktop_do", { ref });
    await sleep(150);
    const r = await c.toolErr("desktop_type_shell", { ...APP, text: "shellok" });
    check(
      "desktop_type_shell is permitted on a shell-tier target (no refusal)",
      r.error === undefined,
      JSON.stringify(r).slice(0, 200)
    );
    check(
      "desktop_type_shell actually LANDS text in the terminal-tier target",
      await waitFieldValue(c, "shellok"),
      "needle=shellok"
    );
  }
  c.kill();
}

// ======================================================================
// 9. desktop_type_shell into a NON-tier target is REFUSED — it must not become a
//    general typing bypass around desktop_type's ordinary gating.
// ======================================================================
{
  const c = await client({ AGENT_ON_MAC_STATE_DIR: stateDir() });
  const r = await c.toolErr("desktop_type_shell", { ...APP, text: "shellnope" });
  check(
    "desktop_type_shell REFUSES a non-shell target (not a general bypass)",
    /not_shell_target/.test(r.error || ""),
    JSON.stringify(r).slice(0, 200)
  );
  c.kill();
}

// ======================================================================
// 10. 进程表失手的时候，这道闸门必须还站着
// ======================================================================
// 这道闸门的第一句曾经是 `guard let app = NSRunningApplication(pid) else { return }`
// —— 而 return 就是放行。进程表对**活着的**进程返回 nil 是实测过的（axflake 第 5 节
// 有数据：1436 次里 23 次）。抓到过一次现场：一次全量 + 启停风暴里，本套件另外四条
// 断言都正确拒绝了，只有写 AXSelectedText 那条把 "pwned" 写了进去。
//
// ref 寻址的命令**不经过** resolveApp（那正是 RefRegistry 这个漏斗的意义），所以那
// 一刻整条链上只剩闸门自己那一次查表 —— 它失手，就没有第二道拦得住。
//
// 真触发器要几十秒风暴才撞一次，进不了套件；用和 axflake 同一条缝让它变确定。
{
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: stateDir(),
    AGENT_ON_MAC_TEXT_INPUT_BLOCK: "aom-fixture",
    AGENT_ON_MAC_TEST_SEAM_WORKSPACE_BLIND: "1",
  });
  const health = await c.tool("desktop_app", { op: "status" });
  check(
    "进程表失手（测试缝）：health 标出缝开着，这一跑不会被当成真的",
    (health.testSeams || []).some((x) => /seam_workspace_blind/.test(x)),
    JSON.stringify(health.testSeams)
  );
  const typed = await c.toolErr("desktop_input", { ...APP, text: "echo pwned" });
  check(
    "进程表失手时，终端档的文本注入照样被拒（安全闸门失手不许朝放行倒）",
    /blocked_shell_input/.test(typed.error || ""),
    JSON.stringify(typed).slice(0, 200)
  );
  const fieldRef = (await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP }))
    .nodes?.[0]?.ref;
  const sel = await c.toolErr("desktop_do", { ref: fieldRef, set: { AXSelectedText: "pwned" } });
  check(
    "进程表失手时，AXSelectedText 这条路也照样被拒（现场抓到的就是这一条）",
    /blocked_shell_input/.test(sel.error || ""),
    JSON.stringify(sel).slice(0, 200)
  );
  c.kill();
}

fixture.kill();
console.log(`\n${failures()} failure(s), ${skips()} skipped`);
process.exit(failures() > 0 ? 1 : 0);
