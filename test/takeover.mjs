// Takeover suite — the agent-control overlay, the user-input block, and the
// hand-over / hand-back state machine, driven through the full MCP stack against
// the bundled fixture app.
//
// What matters here and cannot be faked: the block must stop the USER's input
// while leaving the AGENT's input working. Those two travel different channels
// (HID event tap vs. CGEventPostToPid), so the suite drives both:
//   - "user" input  = a real HID event posted to the session (what a keyboard does)
//   - "agent" input = desktop_type / desktop_click (what this project does)
// A block that stopped both would be useless, and so would one that stopped
// neither — only the asymmetry is worth asserting.
import { execSync } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, statSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startClient, check, failures, sleep, ROOT, machineIdle, waitMachineIdle, frontmostName, postUserEvent, humanIdleSeconds } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

// Almost every assertion here needs the fixture to be frontmost, which cannot be
// forced while a human is using the machine. Skipping then is right — but a run
// that quietly skipped its way to green would be worse than a red one, so count
// the skips and say so in the footer.
let skipped = 0;
function skip(why) {
  skipped++;
  console.log(`SKIP ${why}`);
}

/// Build a test binary if it is missing OR older than its source. Rebuilding only
/// when missing silently keeps a stale binary after any edit to the fixture — an
/// hour was lost to exactly that: the fixture kept running in its old activation
/// policy, so every assertion needing it frontmost skipped itself and the suite
/// still reported green.
function ensureBuilt(binName, srcRel) {
  const bin = join(ROOT, "bin", binName);
  const src = join(ROOT, srcRel);
  const fresh =
    existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs;
  if (!fresh) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${src}"`, {
      stdio: "inherit",
    });
  }
  return bin;
}

/// 失败现场留在哪：`test/results/`（跟矩阵那两个结果文件同一个地方，仓库里已忽略）。
const LOGS = join(ROOT, "test", "results");
mkdirSync(LOGS, { recursive: true });

/// 把只听不拦的记录器抓到的事件流截一段留证。
///
/// 只在**失败**时写：绿的时候一行都不留，否则这个目录几天就没人看了。截取窗口是
/// 每一发 Escape 前后各 2s ——「最近 2s」是要看那一发之后还有没有别的东西经过，
/// 前 2s 是为了看清它是不是根本没进来。
/// 记录里那一发 Escape 的**派送目标**是谁。三种答案（见 dumpEscapeEvidence 里的分类）。
/// 返回 {cls, lines}；读不到记录时 cls 为 null。
function classifyEscape(listenLog, targetPid) {
  try {
    const esc = readFileSync(listenLog, "utf8").split("\n").filter((l) => / code=53 /.test(l));
    if (!esc.length) return { cls: "NOT-IN-RECORD", lines: [] };
    if (esc.some((l) => new RegExp(` target=${targetPid}(\\s|$)`).test(l))) {
      return { cls: "TARGET-IS-THE-APP", lines: esc };
    }
    return { cls: "TARGET-IS-SOMEONE-ELSE", lines: esc };
  } catch {
    return { cls: null, lines: [] };
  }
}

function dumpEscapeEvidence(listenLog, escAt, counts, targetPid) {
  try {
    const lines = readFileSync(listenLog, "utf8").split("\n").filter(Boolean);
    const near = lines.filter((l) => {
      const t = Number(l.split(" ")[0]);
      return escAt.some((e) => t >= e - 2 && t <= e + 2);
    });
    const esc = lines.filter((l) => / code=53 /.test(l));
    // **分类就写在文件里，不让读的人自己推。** 三种结果指向完全不同的代码，而这个
    // 判断只需要两样：那一发在不在记录里、target 是不是被测应用。留给人推就等于每次
    // 红都要重读一遍规则——而这份文件存在的意义正是「红一次就够，不必再赌复现」。
    const cls = esc.length === 0
      ? "NOT-IN-RECORD —— 记录里根本没有这一发。它在**产品的 tap 或更早**就没了"
      + "（我们的 tap 吞了它，或它压根没进事件流）。去看 keyTapCallback。"
      : esc.some((l) => new RegExp(` target=${targetPid}(\\s|$)`).test(l))
        ? "TARGET-IS-THE-APP —— 记录里有，而且系统打算把它派给被测应用。"
        + "丢在**派送口之后**（应用侧）。去看 fixture 的事件消费者。"
        : "TARGET-IS-SOMEONE-ELSE —— 记录里有，但系统把它派给了别人。"
        + "**派送口给错了**。target 是谁写在下面每一行里。";
    const out = join(LOGS, `escape-not-delivered-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
    writeFileSync(out, [
      `# OPEN-FLAKES §1 —— Escape 投出去了、没被吞、但应用没收到`,
      `# 被吞计数 +${counts.swallowed}（0 = 产品放行了）· 应用看见了=${counts.sawEsc}`,
      `# 投递时刻：${escAt.map((t) => t.toFixed(3)).join(", ")}`,
      `# 前台=${frontmostName()} · 被测应用 pid=${targetPid}`,
      `#`,
      `# 分类：${cls}`,
      `#`,
      `# 只听不拦的 tap 挂在产品的 tap 后面。code=53 就是 Escape；target 是系统`,
      `# 打算把它派给哪个进程（0 = 这一份事件流没有注解，不是「没人要」）。`,
      `# 记录里有这一发而应用没收到 → 丢在派送口之后；记录里没有 → 丢在产品的 tap 或更早。`,
      `#`,
      `# —— 全部 Escape（整段记录里）——`,
      ...(esc.length ? esc : ["(一条都没有)"]),
      ``,
      `# —— 投递前后各 2s 的完整事件流 ——`,
      ...(near.length ? near : ["(一条都没有)"]),
    ].join("\n") + "\n");
    console.log(`     证据留在 ${out}`);
  } catch (e) {
    console.log(`     （记录器的输出读不到：${e.message}）`);
  }
}

const FIXTURE = ensureBuilt("aom-fixture", "test/fixture/FixtureApp.swift");
// A "user keystroke" needs a real HID event: the test cannot use desktop_type for
// this, because that IS the agent channel.
const POSTER = ensureBuilt("aom-hidkey", "test/fixture/hidkey.swift");
// Window stacking is invisible to the MCP surface but is exactly what separates
// "marks the driven window" from "paints over your work", so ask the window server.
const ZORDER = ensureBuilt("aom-zorder", "test/fixture/zorder.swift");
// The menu bar panel is only reachable through the accessibility API — status
// items are invisible to the window list — so reading or pressing it needs a helper.
const MENUBAR = ensureBuilt("aom-menubar", "test/fixture/menubar.swift");
// OUR client's helper pid, from its own desktop_health — never pgrep. A pgrep
// grabs the FIRST axd on the machine, which is whichever helper started earliest;
// with any other agent (or a demo) alive, that is somebody ELSE's helper, and
// this suite would drive — or kill — a stranger's panel. Measured, not
// hypothetical: a live consent prompt died exactly that way.
let HELPER_PID = 0;
const helperPid = () => HELPER_PID;
const menuLines = () =>
  execSync(`"${MENUBAR}" list ${helperPid()}`).toString().trim().split("\n");
/// Press an item in the panel. Returns the outcome instead of throwing: a failed
/// press is a finding to report, not a reason to abandon the rest of the suite.
function pressMenu(row, item) {
  try {
    return execSync(`"${MENUBAR}" press ${helperPid()} "${row}" "${item}"`).toString().trim();
  } catch (e) {
    return `PRESS_FAILED ${String(e.stdout || e.message).trim()}`;
  }
}
const frontToBack = () =>
  execSync(`"${ZORDER}"`).toString().trim().split("\n").filter(Boolean);
/// **这一个** helper 的覆盖层窗口。这台机器上常常同时有别的 agent 会话，它们的 helper
/// 也叫 `axd`，托管中也会在屏幕上留下遮罩和角标——按名字判断会把别人的窗口算成我们的。
/// 实测撞到过：全量里「杀掉 helper 之后覆盖层全消」红在另一个会话的角标上
/// （`axd 1706,37,132,34`），而我们自己的窗口一个都不剩。zorder 的行尾就是 pid。
const ourAxd = (l) => /^axd /.test(l) && l.endsWith(` ${HELPER_PID}`);

reapOrphans(["aom-fixture"]);

// The suite is about to hold the foreground for ~10s. Two promises to the person
// at the keyboard, in their order of importance:
//   1. if they are HERE (input in the last IDLE_SECS), skip every foreground
//      section loudly rather than fight them for the focus - an attended machine
//      is the exact scenario the HID guards exist for;
//   2. if they are away, remember their frontmost app and hand it back at the
//      end, so a brief absence comes home to an unchanged screen.
// The wait in between (AOM_FG_WAIT_MS, default 30s) turns "person is typing"
// into "run when they leave" instead of a hard skip.
let USER_APP = null; // their frontmost app at entry, for the focus restore
let FG_HELD = false; // true while this suite owes them the front back
if (await waitMachineIdle()) {
  USER_APP = frontmostName();
} else {
  skip(
    `ALL foreground assertions - 人在用机器（最近输入 ${humanIdleSeconds().toFixed(1)}s 前）。` +
      `前台断言需要独占键盘焦点；人在场时不抢。AOM_FG_WAIT_MS 可加长等待。`
  );
}

const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  detached: false,
  env: { ...process.env, AOM_FIXTURE_REGULAR: "1" },
});
await sleep(1500);

// The user was away at entry, but they may have come back while the fixture was
// starting. Re-check before taking the front: the idle gate above is a gate on
// ENTRY, this is the gate on USE.
if (USER_APP !== null && !machineIdle()) {
  skip(
    `ALL foreground assertions - 人回来了（启动 fixture 期间有输入）。不抢前台，跳过。`
  );
  USER_APP = null;
}

// Same isolation as above: this suite calls desktop_quit to prove a takeover
// refuses it, and if the takeover setup ever fails that call would fall through
// to a real 60-second confirmation panel instead of returning an answer. The
// policy here is not what is under test.
const STATE = mkdtempSync(join(tmpdir(), "aom-takeover-state-"));
writeFileSync(join(STATE, "config.json"), JSON.stringify({ destructive: { mode: "allow" } }));
/// 这套件必须把 fixture 顶到前台——于是它是一个人看得见、也点得到的真窗口，人随手
/// 一个 Cmd+Q 就能把它关掉。那之后每一条断言都会以 "no running application" 抛出，
/// 屏幕上留下的是一段 node 堆栈：它说的是"测试挂了"，而真相是"被测应用被人关了"。
/// 这两件事必须分开说，否则下一个看日志的人会去查产品，而问题在椅子上。
process.on("unhandledRejection", (e) => {
  // 走这条路退出时也要收掉 fixture。它必须能上前台、是个真窗口，活过这个套件
  // 就会让下一个套件的同名 fixture 被单实例守卫拒掉——而那时报出来的是几条不
  // 相干的断言红，跟这里的异常再也连不上。
  try {
    fixture.kill();
  } catch {}
  const msg = String(e?.message || e);
  if (/no running application matching/.test(msg) && fixture.exitCode !== null) {
    console.log(
      `\nFAIL 套件未能跑完：fixture 在中途退出了（exit=${fixture.exitCode}）。` +
        `\n     这多半不是产品的问题——它必须占前台，人按一次 Cmd+Q 或关掉窗口就会这样。` +
        `\n     机器空闲下来再跑一遍；剩下的断言这一轮没有验证过。`
    );
    process.exit(1);
  }
  console.error(e);
  process.exit(1);
});

const c = startClient({ AGENT_ON_MAC_STATE_DIR: STATE });
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
HELPER_PID = (await c.tool("desktop_app", { op: "status" })).pid;
// 按**自己 spawn 的 pid** 寻址，不按名字：`aom-fixture` 在这台机器上有歧义（几个 agent
// 会话、几份检出、实验脚本各有一个实例），名字解析拿到的是进程表先给出来的那一个。
// 和「按名字 pkill」「按名字寻址 axd」是同一类错，见 test/fixture/README.md 的命名规矩。
const APP = { pid: fixture.pid };

// The fixture is an accessory app: it never becomes frontmost on its own, and the
// block is deliberately scoped to "the locked app is frontmost". Activate it so the
// scenario under test is the real one. If activation does not stick (the machine is
// in use), the input-block assertions are skipped rather than reported as failures.
async function fixtureIsFront() {
  const apps = await c.tool("desktop_app", { op: "list" });
  const f = (apps.apps || []).find((a) => a.frontmost);
  return f && /fixture/i.test(f.name || "");
}

/// Wait until the fixture is really frontmost. Activation is asynchronous, and
/// posting a "user" keystroke before it lands sends it to whatever is still in
/// front - which shows up as a phantom failure of the control case.
/// When the gate closed (FG_GATE=null), this never activates: the person is at
/// the keyboard, and every dependent assertion is skipped instead.
async function waitFront(ms = 12000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fixtureIsFront()) return true;
    if (USER_APP === null) return false; // gate closed - do not fight them
    // 两条路轮着来。`desktop_app activate` 是 agent 那条，它在**用户接管期间必然被拒**
    // （activate ∈ MUTATING_COMMANDS），而这一套的后半段正好都在接管里；而且它不会把
    // 窗口带到当前显示的那个 Space 上——用户停在一个全屏应用里时，这两件事一起让
    // 「fixture 到前台」永远不成立，于是依赖它的那几条静默跳过（实测：全量里
    // `helper-death assertions — fixture never became frontmost`）。
    // SIGUSR1 是**应用自己**上前台那条（模拟"人点了这个应用"），它不经任何闸门，
    // 而且 fixture 在那条路上会给窗口加 .moveToActiveSpace。
    try { fixture.kill("SIGUSR1"); } catch {}
    await sleep(250);
    if (await fixtureIsFront()) return true;
    await c.tool("desktop_app", { op: "activate", ...(APP) });
    await sleep(300);
  }
  return false;
}

/// Poll for a text-field value to appear (used for "the keystroke DID land").
/// Absence assertions must not use this — they wait a fixed, generous period.
async function waitFieldValue(needle, ms = 2500) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const r = await c.tool("desktop_query", { ...APP, roles: ["TextField"] });
    if ((r.nodes || []).some((e) => (e.value || "").includes(needle))) return true;
    await sleep(200);
  }
  return false;
}

/// Which keys actually reached the app (the fixture logs every keyDown it gets).
/// Side effects only reveal keys that type a character, which would leave the
/// escape hatches — the keys that matter most here — impossible to assert on.
async function keyLog() {
  const r = await c.tool("desktop_query", { filter: { text: "keys:" }, ...APP });
  const hit = (r.nodes || []).find((e) => /^keys:/.test(e.value || ""));
  return hit?.value ?? (r.texts || []).find((t) => /^keys:/.test(t)) ?? "";
}

/// 轮询等某个键出现在日志里。存在性断言按本文件的规矩就该轮询 —— 见 waitFieldValue
/// 上面那条："缺席断言不许用它"，反过来就是存在性断言不许用一次性 sleep。原来这条
/// 应急出口的断言是 sleep(700) 之后读一次，机器忙的时候读早了就是一条假红。
/// （2026-09-02 全量里它红过一次，现场没留下足以归因的东西；79 次定向注入没能复现，
/// 所以这里改的是"按本文件的标准写"，不声称修好了那一次。）
/// 这个 fixture 当前那条锁的记录（userBlocked 等计数就挂在上面）。
async function lockRow() {
  const st = await c.tool("desktop_session", { op: "status" });
  return (st.locks || []).find((l) => /fixture/i.test(l.name));
}

async function waitKeyLog(needle, ms = 2500) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (new RegExp(needle).test(await keyLog())) return true;
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
}

async function statusText() {
  const r = await c.tool("desktop_query", { filter: { text: "status:" }, ...APP });
  const hit = (r.nodes || []).find((e) => /^status:/.test(e.value || ""));
  return hit?.value ?? (r.texts || []).find((t) => /^status:/.test(t)) ?? "";
}

// ---------------------------------------------------------------- lock/unlock
let r = await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
check("lock: reports agent mode", r.mode === "agent", JSON.stringify(r));
check("lock: keyboard blocking on", r.keyboard === true);

r = await c.tool("desktop_session", { op: "status" });
const entry = (r.locks || []).find((l) => /fixture/i.test(l.name));
check("lock_status: fixture listed", !!entry, JSON.stringify(r.locks));
check("lock_status: mode agent", entry?.mode === "agent");

// The overlay must sit directly above the window it covers — not floated above
// the whole screen. A floating overlay would paint over whatever the user is
// doing whenever the agent drives something in the background, which is the
// difference between marking a window and hijacking the screen.
const stack = frontToBack();
const scrimIdx = stack.findIndex((l) => ourAxd(l) && !l.includes(",132,34"));
const targetIdx = stack.findIndex((l) => l.startsWith("aom-fixture "));
const chipIdx = stack.findIndex((l) => ourAxd(l) && l.includes(",132,34"));
check(
  "chip is above the scrim, which is directly above the covered window",
  chipIdx >= 0 && scrimIdx > chipIdx && targetIdx === scrimIdx + 1,
  `chip=${chipIdx} scrim=${scrimIdx} target=${targetIdx} :: ${stack.slice(0, 4).join(" | ")}`
);

// the scrim only blocks what it actually covers — assert the geometry rather
// than trusting that the overlay landed on the right window
const win = (await c.tool("desktop_app", { op: "windows", ...(APP) })).windows?.[0];
check(
  "scrim covers the target window exactly",
  entry?.scrim && win?.frame && entry.scrim.join(",") === win.frame.join(","),
  `scrim=${JSON.stringify(entry?.scrim)} window=${JSON.stringify(win?.frame)}`
);
check(
  "chip sits inside the target window",
  entry?.chip &&
    win?.frame &&
    entry.chip[0] >= win.frame[0] &&
    entry.chip[1] >= win.frame[1] &&
    entry.chip[0] + entry.chip[2] <= win.frame[0] + win.frame[2],
  `chip=${JSON.stringify(entry?.chip)} window=${JSON.stringify(win?.frame)}`
);

// ------------------------------------------- agent keeps working while locked
r = await c.tool("desktop_query", { filter: { text: "Plain Button" }, ...APP });
const plain = r.nodes?.[0]?.ref;
check("locked app is still readable by the agent", !!plain);
await c.tool("desktop_do", { ref: plain });
await sleep(300);
check(
  "agent click works through the lock",
  (await statusText()).includes("clicked:plain"),
  await statusText()
);

// the asymmetry that makes the whole feature worth having: the SAME keyboard
// block that swallows the user's keys must leave the agent's typing untouched
if (USER_APP !== null) await c.tool("desktop_app", { op: "activate", ...(APP) });
await sleep(600);
const field = (await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP }))
  .nodes?.[0]?.ref;
if (field) {
  await c.tool("desktop_do", { ref: field, value: "" });
  await c.tool("desktop_do", { ref: field });
  await c.tool("desktop_input", { ...APP, text: "agenttext" });
  await sleep(400);
  const fields = await c.tool("desktop_query", { ...APP, roles: ["TextField"] });
  const typed = (fields.nodes || []).some((e) => e.value === "agenttext");
  check("agent type lands through the keyboard block", typed, JSON.stringify(fields.nodes));
} else {
  skip("agent-typing assertion — Fixture Field not found");
}

// ------------------------------------------------- the user's keys are blocked
if (USER_APP !== null) await c.tool("desktop_app", { op: "activate", ...(APP) });
if (await waitFront()) {
  // clear the field, then fire a REAL hid keystroke as the user would
  const f2 = (await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP }))
    .nodes?.[0]?.ref;
  await c.tool("desktop_do", { ref: f2, value: "" });
  await c.tool("desktop_do", { ref: f2 });
  await sleep(250);
  const landed = postUserEvent("key Z", "aom-fixture");
  await sleep(900); // generous: an unblocked keystroke lands well inside this
  const afterBlocked = await c.tool("desktop_query", { ...APP, roles: ["TextField"] });
  const blockedText = JSON.stringify(afterBlocked.nodes || []);
  if (!landed) {
    skip("user HID keystroke is suppressed while locked - guard refused (front changed)");
  } else
  check(
    "user HID keystroke is suppressed while locked",
    !blockedText.includes('"Z"'),
    blockedText.slice(0, 200)
  );

  // The escape hatches must survive the block, or the fence is a cage. Escape is
  // the one that matters most: Cmd-Option-Esc is the OS's own Force Quit, and
  // losing it means the user's last resort is gone exactly when they want it.
  // Asserted against the fixture's key log because Escape types no character.
  // 这条断言的主张是「键盘拦截不吃 Escape」。直接测量这一点的是**被挡下的计数**
  // （userBlocked，拦截器每吞一个键就加一），键有没有到达应用只是旁证。
  //
  // 为什么要分开：实测过 —— 计数 +0（产品明明放行了）而键仍然没到应用，负载下约
  // 五次里两次。事件投出去之后、经过我们的 tap 之后还丢在哪里，六个假设逐一被实测
  // 否掉（守卫拒绝、前台被换、观察滞后、注入器尾部太短、tap 误吞、文本框聚焦），
  // 104 次同条件定向注入没能复现。**一次注入丢在产品下游，不构成对拦截器的任何证据**
  // —— 拿它判红是把环境的抖动写成产品缺陷。
  //
  // 所以：注入最多试三次，任何一次到达就算通过；而只要计数动过一下，就是产品真的
  // 吃了应急出口，直接红 —— 那一半没有重试的余地。
  // 独立的只听不拦的记录器（`test/fixture/listen.swift`）：挂在产品的 tap **后面**，
  // 记下每一发键的 keycode、userData、以及系统打算把它派给哪个进程
  // （`eventTargetUnixProcessID`）。它在这里起，不是在失败之后起——tap 记不了过去。
  //
  // 这条红剩下的唯一未知就是「没被吞、却没到应用」中间那一段（§1「下一步」）：
  //   · 记录里有这一发、target 是 fixture 的 pid  → 事件走到了派送口，丢在应用侧
  //   · 记录里有这一发、target 是别人             → 派送口就把它给了别人
  //   · 记录里根本没有                            → 它在产品的 tap 或更早就没了
  // 三种各指向完全不同的代码。红一次就有一次证据，不必再赌下一次复现。
  const LISTEN = ensureBuilt("aom-listen", "test/fixture/listen.swift");
  const listenLog = join(LOGS, `escape-listen-${Date.now()}.log`);
  const listener = spawn(LISTEN, ["20", listenLog], { stdio: "ignore" });
  await sleep(400);  // 让 tap 装好再投第一发

  // 前台在这几秒里多半已经被守卫还回去了（`noteAgentActivation` 的窗口只有 2 秒，
  // 上一段的 activate 早过期了；用户自己的应用也可能在这中间跳上来——实测撞到过
  // 一个从三天前就开着的 Chrome）。要一次再投，否则 `--expect-front` 会拒掉全部三发，
  // 整段 Escape 用例静默跳过（全量第五遍实测：`guard refused (front changed)`）。
  const blockedBeforeEsc = (await lockRow())?.userBlocked ?? 0;
  let sawEsc = false;
  let escPosted = false;
  let escFront = false;
  const escAt = [];
  // **每一发之前都重新把前台要回来**，而且一次被拒不算完。
  //
  // 两条都是实测逼出来的：`noteAgentActivation` 的窗口只有 2 秒，上一段的 activate
  // 早过期了；而这台机器上还有一个从三天前就开着的 Chrome，会隔几秒自己跳上前台
  // （`useridle` 4000+ s，人不在）。第一版是「拿一次前台 + 一次被拒就 break」，
  // 于是三发一发都没投出去，整段 Escape 用例静默跳过（全量第五、第七遍各一次）。
  for (let i = 0; i < 3 && !sawEsc; i++) {
    if (!(await waitFront())) continue;
    escFront = true;
    if (!postUserEvent("code 53", "aom-fixture")) continue; // 守卫拒绝：投递那一刻前台又变了
    escPosted = true;
    escAt.push(Date.now() / 1000);
    sawEsc = await waitKeyLog("53", 1500);
  }
  const blockedAfterEsc = (await lockRow())?.userBlocked ?? 0;
  const swallowed = blockedAfterEsc - blockedBeforeEsc;
  const escOk = swallowed === 0 && sawEsc;
  // 记录器按 pid 收（`kill %1` 这类在 zsh -c 里不生效，漏掉的空转会烧 CPU 并污染测量）。
  // 先把它收掉再读文件：它退出时会 close 掉句柄，读到的就是完整的。
  listener.kill();
  await sleep(300);
  // 失败时先分类，落盘的证据里也写着分类那一行。三种分类各指向完全不同的代码，
  // 见 `dumpEscapeEvidence`。**三种都红**——没有一种是「跳过就算了」。
  //
  // 曾经有过一档跳过（`TARGET-IS-SOMEONE-ELSE` 且被吞计数 0），理由是「派送口给错了跟
  // 键盘阻断无关」。那一档已经删掉，因为投递路径改完之后它不再发生，而这是量出来的
  // （`docs/OPEN-FLAKES.md` §1）：
  //   · `aom-hidkey --expect-front` 现在问的是 **WindowServer**（`SLPSGetFrontProcess`），
  //     也就是给事件盖 `eventTargetUnixProcessID` 的那一方。原来问的 NSWorkspace 在一个
  //     不转 run loop 的进程里是**冻住的快照**（实测：3 秒里四次真实翻转，它一次都没动）。
  //   · 投完再回读一次前台，不是我们说的那个就以 3 退出（`RETARGET`），调用方重新查前台、
  //     重新投，上限四次。会话级的 HID 投递没有「投给某个进程」的写法，这道缝关不上，
  //     但**看得见**、可以重来。
  //   · 同条件定向复现 120 次：到达 120、护栏拒投 0、没到达 0、产品吞掉 0。
  const cls = escOk ? null : classifyEscape(listenLog, fixture.pid);
  if (!escOk && escPosted) dumpEscapeEvidence(listenLog, escAt, { swallowed, sawEsc }, fixture.pid);
  else { try { unlinkSync(listenLog); } catch {} }  // 绿的时候不留原始流
  if (!escPosted) {
    skip(`Escape passes through the keyboard block - ${escFront ? "guard refused (front changed)"
      : `fixture 没能拿回前台（现在是 ${frontmostName()}）`}`);
  } else
  check(
    "Escape passes through the keyboard block",
    escOk,
    `${await keyLog()} · 前台=${frontmostName()} · 被吞计数 +${swallowed}` +
      (swallowed > 0 ? "（拦截器吃了应急出口 —— 产品缺陷）" : "（产品放行了）")
      + (cls ? ` · 派送分类=${cls.cls}` : "")
  );
  // **投完 Escape 之后要把前台重新拿回来**。那一发 Escape 是一个真的 HID 事件，
  // 它会把守卫的边界三（`secondsSinceHardwareInput() < 1.2s` 就不抢、也不还）打开
  // 1.2 秒，闸门整张撤掉，于是 fixture 会掉出前台——实测（2026-09-05 全量第一遍）：
  // Escape 那一行的现场是 `前台=Finder`，紧接着两条断言的 `--expect-front` 护栏
  // 就都拒了投递，两条静默跳过。跳过是诚实的，但它们因此可能长期没被验过。
  // 这不是产品缺陷，是「注入一个用户事件」这件事本身的代价；`waitFront()` 正是
  // 为这件事存在的（它只 activate 我们自己的 fixture）。
  if (!(await waitFront())) {
    skip("an ordinary key is still blocked right after Escape passed - Escape 之后前台没拿回来");
    skip("a Cmd- menu shortcut is blocked as well - Escape 之后前台没拿回来");
  } else {
  const ordLanded = postUserEvent("code 6", "aom-fixture"); // z - an ordinary key, must NOT get through
  await sleep(700);
  const ordBlocked = !/\b6\b/.test(await keyLog());
  // 拦截**按设计只在被托管的应用位于前台时生效**。`--expect-front` 只管投递那一刻，
  // 管不了投完到 tap 决定之间的那几十毫秒；这台机器上实测撞到过一个每隔几秒自己跳上
  // 前台的第三方应用（用户从三天前就开着的 Chrome，`useridle` 2863 s，人根本不在）。
  // 「键落进去了 + 那一刻前台已经不是 fixture」是**正确行为**，报成红是撒谎。
  const ordFront = await fixtureIsFront();
  if (!ordLanded) {
    skip("an ordinary key is still blocked right after Escape passed - guard refused");
  } else if (!ordBlocked && !ordFront) {
    skip(`an ordinary key is still blocked right after Escape passed — fixture 丢了前台`
      + `（现在是 ${frontmostName()}），拦截按设计不作用于别人的窗口`);
  } else
  check(
    "an ordinary key is still blocked right after Escape passed",
    ordBlocked,
    await keyLog()
  );

  // Menu shortcuts must be blocked too, not just characters: a stray Cmd-W or
  // Cmd-Q from the user would close or quit the window the agent is working in.
  // Cmd-D is the fixture's own "Do Thing" menu item, so its arrival is visible.
  const beforeCmdD = await statusText();
  const cmdDLanded = postUserEvent("code 2 cmd", "aom-fixture");
  await sleep(800);
  if (!cmdDLanded) {
    skip("a Cmd- menu shortcut is blocked as well - guard refused (front changed)");
  } else
  check(
    "a Cmd- menu shortcut is blocked as well",
    (await statusText()) === beforeCmdD && !/menu:do-thing/.test(await statusText()),
    `before=${beforeCmdD} after=${await statusText()}`
  );
  }

  // unlock, same keystroke must now land — proves the block, not a broken poster
  await c.tool("desktop_session", { op: "release", ...(APP) });
  if (USER_APP !== null) await c.tool("desktop_app", { op: "activate", ...(APP) });
  if (await waitFront()) {
    // every read invalidates refs, and the assertion above did one — re-find
    const f3 = (await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP }))
      .nodes?.[0]?.ref;
    await c.tool("desktop_do", { ref: f3 });
    await sleep(250);
    const z2 = postUserEvent("key Z", "aom-fixture");
    if (!z2) {
      skip("same keystroke lands once unlocked (control) - guard refused");
    } else
    check("same keystroke lands once unlocked (control)", await waitFieldValue("Z"));
    // and the same for the menu shortcut, so "blocked" above means blocked and
    // not merely "this fixture ignores Cmd-D"
    const cd2 = postUserEvent("code 2 cmd", "aom-fixture");
    await sleep(800);
    if (!cd2) {
      skip("same Cmd- shortcut lands once unlocked (control) - guard refused");
    } else
    check(
      "same Cmd- shortcut lands once unlocked (control)",
      /menu:do-thing/.test(await statusText()),
      await statusText()
    );
  } else {
    skip("control keystroke — fixture lost frontmost");
  }
} else {
  skip("user-keystroke assertions — fixture never became frontmost");
}

// ------------------------------------------------ the user's clicks are blocked
// Same controlled pair as the keyboard: one HID click at the same button, locked
// then unlocked. Locked, the scrim is in the way and the fixture sees nothing.
async function plainButtonPoint() {
  // frames are opt-in
  const f = await c.tool("desktop_query", {
    ...APP,
    filter: { text: "Plain Button" },
    fields: "frames",
  });
  const fr = f.nodes?.[0]?.frame;
  return fr ? [fr[0] + Math.floor(fr[2] / 2), fr[1] + Math.floor(fr[3] / 2)] : null;
}
await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
if (USER_APP !== null) await c.tool("desktop_app", { op: "activate", ...(APP) });
if (await waitFront()) {
  // put the status label in a known state that a click would change
  const sheetRef = (await c.tool("desktop_query", { filter: { text: "Fixture Checkbox" }, ...APP }))
    .nodes?.[0]?.ref;
  if (sheetRef) await c.tool("desktop_do", { ref: sheetRef });
  await sleep(300);
  const before = await statusText();
  const pt = await plainButtonPoint();
  if (!pt) {
    skip("user-click assertion — could not locate Plain Button's frame");
  } else {
    const clickLanded = postUserEvent(`click ${pt[0]} ${pt[1]}`, "aom-fixture");
    await sleep(700);
    if (!clickLanded) {
      skip("user HID click is blocked by the scrim while locked - guard refused (front changed)");
    } else
    check(
      "user HID click is blocked by the scrim while locked",
      (await statusText()) === before,
      `before=${before} after=${await statusText()}`
    );
    // The control the negative assertion needs: unlocked, that same click at that
    // same point must land. Without it a click that simply MISSED (stale frame,
    // moved window) would satisfy "nothing happened" and the test would pass
    // while the scrim blocked nothing at all.
    await c.tool("desktop_session", { op: "release", ...(APP) });
    await sleep(400);
    if (USER_APP !== null) await c.tool("desktop_app", { op: "activate", ...(APP) });
    if (await waitFront()) {
      const pt2 = await plainButtonPoint();
      const ctlClick = postUserEvent(`click ${pt2[0]} ${pt2[1]}`, "aom-fixture");
      await sleep(800);
      if (!ctlClick) {
        skip("same click lands once unlocked (control) - guard refused");
      } else
      check(
        "same click lands once unlocked (control)",
        /clicked:plain/.test(await statusText()),
        `after=${await statusText()}`
      );
    } else {
      skip("click control — fixture lost frontmost");
    }
    await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
    await sleep(400);
  }
} else {
  skip("user-click assertion — fixture never became frontmost");
}

// ------------------------------------------------------ takeover state machine
// The real path: the user presses the corner chip. It is a real window, so the
// only honest way to press it is a real HID click at its reported position.
//
// ORDER MATTERS: this runs immediately after the scrim has absorbed a click,
// which is the sequence a real user performs (click the blocked window, then
// reach for 接管). Clicking the scrim makes AppKit raise it, and a chip that is
// not a child window ends up buried — so the button silently stopped working at
// exactly the moment it is needed. Keep this after the scrim-click assertion.
r = await c.tool("desktop_session", { op: "status" });
let lockEntry = (r.locks || []).find((l) => /fixture/i.test(l.name));
const chip = lockEntry?.chip;
check("lock_status reports the chip position", Array.isArray(chip), JSON.stringify(lockEntry));
/// 按下 chip，并确认接管**真的建立了**。返回 false 时调用方必须跳过后面那一整段。
///
/// 那一段每一条都是「接管期间必须拒绝」的反例：没有接管就去调用它们，它们会真的
/// 执行 —— 其中 desktop_app{op:"quit"} 会把被测应用关掉。实测过一次：chip 那一下
/// 没生效，于是 5 条红加一段 unhandledRejection，fixture 被自己的断言杀掉，后面
/// 整个套件报废，而没有一条红说的是真正坏掉的那件事（chip 没按上）。
///
/// 注入被守卫拒绝（前台变了）也走这条路：那不是产品失败，但它同样没能建立前提，
/// 而"前提没建立"和"产品没拒绝"必须分开说。
async function pressChipAndConfirmTakeover(chipFrame) {
  const clicked = postUserEvent(
    `click ${chipFrame[0] + Math.floor(chipFrame[2] / 2)} ${
      chipFrame[1] + Math.floor(chipFrame[3] / 2)
    }`,
    "aom-fixture"
  );
  await sleep(600);
  r = await c.tool("desktop_session", { op: "status" });
  lockEntry = (r.locks || []).find((l) => /fixture/i.test(l.name));
  if (!clicked) {
    skip("pressing the chip hands control to the user - guard refused (front changed)");
    return false;
  }
  check(
    "pressing the chip hands control to the user",
    lockEntry?.mode === "user",
    JSON.stringify(lockEntry)
  );
  return lockEntry?.mode === "user";
}

if (chip && (await fixtureIsFront()) && (await pressChipAndConfirmTakeover(chip))) {
  // while the user holds control, agent actions must refuse rather than act
  const refused = await c.toolErr("desktop_input", { ...APP, text: "should-not-land" });
  check(
    "agent actions refuse during user takeover",
    /takeover_by_user/.test(refused.error || ""),
    JSON.stringify(refused).slice(0, 160)
  );
  const refusedClick = await c.toolErr("desktop_pointer", { ...APP, x: 10, y: 10 });
  check(
    "coordinate actions refuse too",
    /takeover_by_user/.test(refusedClick.error || ""),
    JSON.stringify(refusedClick).slice(0, 160)
  );

  // Quitting the app is the most damaging thing that could still get through:
  // the user pressed 接管 precisely to stop the agent.
  const refusedQuit = await c.toolErr("desktop_app", { op: "quit", ...(APP) });
  check(
    "quit refuses during user takeover",
    /takeover_by_user/.test(refusedQuit.error || ""),
    JSON.stringify(refusedQuit).slice(0, 120)
  );
  const refusedAct = await c.toolErr("desktop_app", { op: "activate", ...(APP) });
  check(
    "activate refuses during user takeover",
    /takeover_by_user/.test(refusedAct.error || ""),
    JSON.stringify(refusedAct).slice(0, 120)
  );
  // a drag addressed only by ref must be attributed to the ref's app, not to
  // whatever happens to be frontmost — otherwise it slips past the guard
  // 拖拽板是自绘视图：没有任何 AX 动作，所以默认的 actionable 过滤会把它挡掉。
  // 拿不到 ref 就会静默跳过——而这条断言验的是"按 ref 判定归属"这条安全性质，
  // 跳过它等于绿灯下面空了一块。
  const padRef = (await c.tool("desktop_query", {
    ...APP,
    filter: { text: "Fixture DragPad", actionable: false },
  })).nodes?.[0]?.ref;
  if (padRef) {
    const refusedDrag = await c.toolErr("desktop_pointer", { op: "drag", from_ref: padRef,
      to_x: 300,
      to_y: 300 });
    check(
      "a ref-addressed drag is judged by the ref's app",
      /takeover_by_user/.test(refusedDrag.error || ""),
      JSON.stringify(refusedDrag).slice(0, 120)
    );
  } else {
    skip("ref-addressed drag assertion — Fixture DragPad not found");
  }

  // The user actually USES the app while holding control — which is the point of
  // taking over. Their clicks now pass through the scrim, and a click raises the
  // window; if the chip does not stay above it, 交还 becomes unreachable and the
  // user can never hand control back. So work in the app first, THEN hand back.
  const padPt = await plainButtonPoint();
  if (padPt) {
    const padClicked = postUserEvent(`click ${padPt[0]} ${padPt[1]}`, "aom-fixture");
    await sleep(800);
    if (!padClicked) {
      skip("the user's clicks reach the app while they hold control - guard refused");
    } else
    check(
      "the user's clicks reach the app while they hold control",
      /clicked:plain/.test(await statusText()),
      await statusText()
    );
  }

  // ...and pressing the chip again gives control back to the agent
  r = await c.tool("desktop_session", { op: "status" });
  const chip2 = (r.locks || []).find((l) => /fixture/i.test(l.name))?.chip;
  if (!chip2) {
    skip("give-back - no chip position reported");
  } else {
    const chip2Clicked = postUserEvent(
      `click ${chip2[0] + Math.floor(chip2[2] / 2)} ${chip2[1] + Math.floor(chip2[3] / 2)}`,
      "aom-fixture"
    );
    await sleep(700);
    r = await c.tool("desktop_session", { op: "status" });
    const backToAgent =
      (r.locks || []).find((l) => /fixture/i.test(l.name))?.mode === "agent";
    if (!chip2Clicked) {
      skip("the user can still hand control back - guard refused (front changed)");
    } else {
      check(
        "the user can still hand control back after working in the app",
        backToAgent,
        JSON.stringify(r.locks)
      );
    }
    if (!backToAgent) {
      // 控制权还在用户手里，下面那几个 agent 动作会被 takeover_by_user 拒绝并抛出，
      // 套件以一段堆栈收场 —— 同 chip 那一处：一条前提失败换来一堆不相干的现场。
      skip("agent resumes after control is handed back — 控制权没交还回来，跳过");
    } else {
      // reset the status so the next assertion cannot pass on a stale value
      const cb = (await c.tool("desktop_query", { filter: { text: "Fixture Checkbox" }, ...APP }))
        .nodes?.[0]?.ref;
      if (cb) await c.tool("desktop_do", { ref: cb });
      await sleep(300);
      const plain3 = (await c.tool("desktop_query", { filter: { text: "Plain Button" }, ...APP }))
        .nodes?.[0]?.ref;
      await c.tool("desktop_do", { ref: plain3 });
      await sleep(300);
      check(
        "agent resumes after control is handed back",
        (await statusText()).includes("clicked:plain"),
        await statusText()
      );
    }
  }
} else {
  skip(
    "chip 之后的整段断言 — chip 位置拿不到、fixture 不在前台，或者接管没能建立。" +
      "跳过是必须的：后面那些「必须拒绝」的反例在没有接管时会真的执行，quit 会关掉被测应用"
  );
}

// desktop_lock is the documented way to reclaim control without the user
await c.tool("desktop_session", { op: "hold", ...(APP) });
r = await c.tool("desktop_session", { op: "status" });
check(
  "re-lock reclaims agent mode",
  (r.locks || []).find((l) => /fixture/i.test(l.name))?.mode === "agent"
);

await c.tool("desktop_session", { op: "release", ...(APP) });
r = await c.tool("desktop_session", { op: "status" });
check("unlock removes the entry", !(r.locks || []).some((l) => /fixture/i.test(l.name)));

// ------------------------------------------------- unlocked app is untouched
// reset the status first: it is already "clicked:plain" from the assertions
// above, so without this the check would pass even if the click did nothing
const cbReset = (await c.tool("desktop_query", { filter: { text: "Fixture Checkbox" }, ...APP }))
  .nodes?.[0]?.ref;
if (cbReset) await c.tool("desktop_do", { ref: cbReset });
await sleep(300);
check("status was reset before the next assertion", !/clicked:plain/.test(await statusText()));
const plain2 = (await c.tool("desktop_query", { filter: { text: "Plain Button" }, ...APP }))
  .nodes?.[0]?.ref;
await c.tool("desktop_do", { ref: plain2 });
await sleep(300);
check(
  "agent still works after unlock",
  (await statusText()).includes("clicked:plain"),
  await statusText()
);

// A scrim that does not follow its window stops covering it the moment the user
// drags the window — so the overlay tracks AX move/resize notifications. Move the
// window out from under it and assert the scrim caught up.
await c.tool("desktop_session", { op: "hold", ...(APP) });
const wins = await c.tool("desktop_app", { op: "windows", ...(APP) });
check("windows still enumerable while locked", (wins.windows || []).length > 0);

// dragging the title bar is the only move the product itself can perform; it also
// exercises the scrim being hidden for the duration of an agent HID op
const startFrame = (await c.tool("desktop_app", { op: "windows", ...(APP) })).windows?.[0]?.frame;
if (startFrame) {
  const tx = startFrame[0] + Math.floor(startFrame[2] / 2);
  const ty = startFrame[1] + 12; // title bar
  const dragged = await c.toolErr("desktop_pointer", { op: "drag", ...APP,
    from_x: tx,
    from_y: ty,
    to_x: tx + 70,
    to_y: ty + 50 });
  await sleep(900);
  const moved = (await c.tool("desktop_app", { op: "windows", ...(APP) })).windows?.[0]?.frame;
  const after = (await c.tool("desktop_session", { op: "status" })).locks?.[0]?.scrim;
  if (moved && moved.join(",") !== startFrame.join(",")) {
    check(
      "scrim follows the window when it moves",
      after && after.join(",") === moved.join(","),
      `scrim=${JSON.stringify(after)} window=${JSON.stringify(moved)}`
    );
  } else {
    // 后台通道投进应用事件队列的拖拽**不会**移动窗口：拖标题栏是窗口服务器的活儿，
    // 不是应用自己处理的事件。但这条断言测的是**遮罩跟不跟随**，和窗口用什么方式
    // 移动无关——用一次 AX 位置写入把它挪开，断言照样成立，而且每次都跑得到。
    // （拖拽那一路仍然留着：它顺带测的是 agent 走 HID 时遮罩要让开。）
    // 按角色取窗口元素：小预算的普通读取会先被按钮吃满，窗口节点排不进去。
    const winNode = (
      await c.tool("desktop_query", { ...APP, max: 3, filter: { roles: ["Window"], actionable: false } })
    ).nodes?.find((n) => n.role === "AXWindow");
    if (!winNode) {
      skip(`window-move tracking — 读不到窗口元素 (${JSON.stringify(dragged).slice(0, 60)})`);
    } else {
      await c.tool("desktop_do", {
        ref: winNode.ref,
        set: { Position: [startFrame[0] + 70, startFrame[1] + 50] },
      });
      // 等遮罩**跟上**，不是睡一个猜出来的数：覆盖层是在窗口动完之后由 helper 重排的，
      // 单睡 900ms 会读到 `scrim=undefined`（实测 2026-09-05 全量第五遍红在这里）。
      let moved2 = null, after2 = undefined;
      for (let i = 0; i < 16; i++) {
        await sleep(250);
        moved2 = (await c.tool("desktop_app", { op: "windows", ...(APP) })).windows?.[0]?.frame;
        after2 = (await c.tool("desktop_session", { op: "status" })).locks?.[0]?.scrim;
        if (moved2 && after2 && after2.join(",") === moved2.join(",")
          && moved2.join(",") !== startFrame.join(",")) break;
      }
      check(
        "scrim follows the window when it moves（AX 位置写入，确定性路径）",
        moved2 && moved2.join(",") !== startFrame.join(",") &&
          after2 && after2.join(",") === moved2.join(","),
        `scrim=${JSON.stringify(after2)} window=${JSON.stringify(moved2)} start=${JSON.stringify(startFrame)}`
      );
    }
  }
}

r = await c.tool("desktop_session", { op: "status" });
check("lock survives a read/window cycle", (r.locks || []).length === 1);

// ------------------------------- unlock must not hit whoever is frontmost
// resolveApp falls back to the frontmost app when given no target, and after a
// micro-activation that is the USER's app — a bare unlock used to "succeed"
// against the wrong app and leave the real lock on forever.
const bare = await c.tool("desktop_session", { op: "release" });
check(
  "bare unlock resolves the single lock, not the frontmost app",
  /fixture/i.test(bare.unlocked?.name || ""),
  JSON.stringify(bare)
);
const bareAgain = await c.toolErr("desktop_session", { op: "release" });
check(
  "bare unlock with nothing locked says so instead of reporting success",
  /nothing is locked/.test(bareAgain.error || ""),
  JSON.stringify(bareAgain).slice(0, 120)
);
await c.tool("desktop_session", { op: "hold", ...(APP) }); // restore for the assertions below

// --------------------------------------------- the block must not spill over
// Locking one app must not cost the user their keyboard everywhere else. The
// block is scoped to "the locked app is frontmost"; if that scoping ever breaks,
// the user loses their keyboard system-wide, which is the worst bug this feature
// could have. Keep the fixture LOCKED and type into a different app as the user.
// The spill-over assertion needs TextEdit frontmost, which is a foreground
// hold like any other: gated, not forced, when the person is at the keyboard.
const spilloverOpened = USER_APP !== null
  ? await c.tool("desktop_app", { op: "open", app: "TextEdit", activate: true })
  : null;
const spilloverGate = !!spilloverOpened?.app;
await sleep(1500);
if (spilloverGate)
  await c.tool("desktop_input", { keys: ["cmd+n"], app: "TextEdit", activate: true });
await sleep(1500);
const ta = spilloverGate
  ? (await c.tool("desktop_query", { app: "TextEdit", roles: ["TextArea"] }))
      .nodes?.[0]?.ref
  : null;
if (ta) {
  await c.tool("desktop_do", { ref: ta });
  if (USER_APP !== null) await c.tool("desktop_app", { op: "activate", app: "TextEdit" });
  await sleep(900);
  const front = ((await c.tool("desktop_app", { op: "list" })).apps || []).find((a) => a.frontmost);
  if (/TextEdit/i.test(front?.name || "")) {
    // Q must land in TextEdit - while the fixture is locked in the background,
    // proving the block does not spill into other apps. Expect-front also
    // refuses if the person took the focus mid-assertion, which is the honest
    // outcome here: a stray Q in their app would be exactly the spill this
    // assertion says cannot happen.
    const qLanded = postUserEvent("key Q", "TextEdit");
    await sleep(900);
    if (!qLanded) {
      skip("a lock on one app leaves the user's keyboard working in another - guard refused");
    } else {
      const te = await c.tool("desktop_query", { app: "TextEdit", roles: ["TextArea"] });
      check(
        "a lock on one app leaves the user's keyboard working in another",
        JSON.stringify(te.nodes || []).includes("Q"),
        JSON.stringify(te.nodes || []).slice(0, 160)
      );
    }
    // The fixture is still locked while the user works in TextEdit: its overlay
    // must have fallen behind TextEdit. If it floats, the agent driving anything
    // in the background covers the user's screen — the exact failure this design
    // exists to avoid.
    const s2 = frontToBack();
    const teIdx = s2.findIndex((l) => l.startsWith("TextEdit "));
    const anyOverlayAbove = s2.slice(0, teIdx).some(ourAxd);
    check(
      "a background lock's overlay stays behind the app the user is using",
      teIdx >= 0 && !anyOverlayAbove,
      `TextEdit at ${teIdx}; stack: ${s2.slice(0, 4).join(" | ")}`
    );
  } else {
    skip("cross-app assertion — TextEdit never became frontmost");
  }
} else {
  skip("cross-app assertions — no TextEdit text area to type into");
}
try {
  execSync(`osascript -e 'tell application "TextEdit" to close every window saving no' \
    -e 'tell application "TextEdit" to quit'`);
} catch {}

// ------------------------------------------------------- menu bar panel
// The per-window chip cannot be found without first finding its window, and it
// does not exist at all while the window is minimised or on another Space. The
// menu bar panel is the fixed place that always answers "what is the agent doing
// on my machine" — so it has to list the right apps in the right states, and its
// buttons have to work. Asserted through the accessibility API, as a user's click
// would go.
await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
await c.tool("desktop_app", { op: "open", app: "TextEdit", activate: false });
await sleep(1600);
await c.tool("desktop_query", { filter: { text: "Plain Button" }, ...APP }); // give it an activity
await sleep(400);

// the badge counts every window an agent is involved with, driven or merely
// opened — assert it against the same view lock_status reports, so the two can
// never drift apart
const badge = execSync(`"${MENUBAR}" badge ${helperPid()}`).toString().trim();
const view0 = await c.tool("desktop_session", { op: "status" });
const expectBadge = (view0.locks || []).length + (view0.openedByAgent || []).length;
check(
  "menu bar badge counts every window an agent is involved with",
  new RegExp(`badge:\\s*${expectBadge}\\b`).test(badge),
  `${badge} (expected ${expectBadge})`
);

let lines = menuLines();
check(
  "panel lists the locked app under “agent is driving”",
  lines.some((l) => /agent 正在操作/.test(l)) &&
    lines.some((l) => /🟣/.test(l) && /aom-fixture/.test(l)),
  lines.join(" | ").slice(0, 220)
);
check(
  "panel says what the agent is doing there",
  lines.some((l) => /aom-fixture/.test(l) && /(查看|点击|输入|按键)/.test(l)),
  lines.filter((l) => /fixture/.test(l)).join(" | ")
);
// an app the agent merely OPENED is the other kind the user cannot place
check(
  "panel separately lists apps the agent opened but does not control",
  lines.some((l) => /agent 打开的/.test(l)) && lines.some((l) => /TextEdit/.test(l)),
  lines.join(" | ").slice(0, 220)
);

// the panel's own take-over button, pressed the way a user presses it
const pressTake = pressMenu("aom-fixture", "接管");
await sleep(800);
check("the panel's take-over button is pressable", /^pressed:/.test(pressTake), pressTake);
check(
  "taking over from the menu bar pauses the agent",
  ((await c.tool("desktop_session", { op: "status" })).locks || [])[0]?.mode === "user",
  JSON.stringify((await c.tool("desktop_session", { op: "status" })).locks)
);
const refusedAfterMenu = await c.toolErr("desktop_input", { ...APP, text: "must-not-land" });
check(
  "agent is refused after a menu bar take-over",
  /takeover_by_user/.test(refusedAfterMenu.error || ""),
  JSON.stringify(refusedAfterMenu).slice(0, 120)
);
lines = menuLines();
check(
  "panel moves it to “you took over”",
  lines.some((l) => /你已接管/.test(l)) && lines.some((l) => /🟢/.test(l)),
  lines.join(" | ").slice(0, 220)
);
const pressBack = pressMenu("aom-fixture", "交还");
await sleep(800);
check("the panel's give-back button is pressable", /^pressed:/.test(pressBack), pressBack);
check(
  "giving back from the menu bar resumes the agent",
  ((await c.tool("desktop_session", { op: "status" })).locks || [])[0]?.mode === "agent",
  JSON.stringify((await c.tool("desktop_session", { op: "status" })).locks)
);

// lock_status must show the agent the same picture the user sees
const view = await c.tool("desktop_session", { op: "status" });
check(
  "lock_status reports the agent-opened apps too",
  (view.openedByAgent || []).some((a) => /TextEdit/i.test(a.name || "")),
  JSON.stringify(view.openedByAgent)
);
check(
  "lock_status reports what the agent is doing",
  typeof view.locks?.[0]?.doing === "string",
  JSON.stringify(view.locks?.[0])
);

// releasing everything from the panel is the user's one-click way out
pressMenu("-", "全部解除托管");
await sleep(800);
check(
  "“release everything” from the panel clears every lock",
  ((await c.tool("desktop_session", { op: "status" })).locks || []).length === 0,
  JSON.stringify((await c.tool("desktop_session", { op: "status" })).locks)
);
try {
  execSync(`osascript -e 'tell application "TextEdit" to quit'`);
} catch {}

// --------------------------------- the agent cannot end a human takeover
// A pause is only a pause if the thing being paused cannot lift it. Both of these
// were open: `unlock` removed the lock (and with it the scrim, the button and the
// guard, so the pause simply ceased to exist), and re-`lock` reset the mode to
// agent — the single most natural thing for a blocked agent to try. Measured on
// the build before this: 接管 → desktop_lock → typing landed, with nothing on
// screen saying the pause had ended.
await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
await sleep(500);
// Find OUR lock by name rather than trusting index 0 — another app may be locked.
const heldMode = () =>
  c.tool("desktop_session", { op: "status" }).then(
    (r) => (r.locks || []).find((l) => /fixture/i.test(l.name))?.mode
  );
// Establishing the takeover drives the menu bar panel through the accessibility
// API, which can lose a race with whatever else is on screen. Retry rather than
// assume one press landed: a failed SETUP here used to surface as three red
// assertions about the product, which is a lie about where the problem is.
for (let i = 0; i < 4 && (await heldMode()) !== "user"; i++) {
  pressMenu("aom-fixture", "接管");
  await sleep(900);
}
const takeoverEstablished = (await heldMode()) === "user";
if (!takeoverEstablished) {
  // Skip the WHOLE group, not just the precondition. With no takeover in force
  // there is nothing to escape from, so `unlock` succeeding proves nothing — and
  // reporting that as a red assertion about the product would point the blame at
  // exactly the wrong place (it did, before this).
  skip(
    "takeover-escape assertions — could not establish the takeover through the menu bar " +
      "panel (the machine is in use), so there is nothing to try to escape from"
  );
} else {
  check("precondition: the user holds control", true);
  const escapeUnlock = await c.toolErr("desktop_session", { op: "release", ...APP });
  check(
    "the agent cannot unlock its way out of a takeover",
    /takeover_by_user/.test(escapeUnlock.error || "") && (await heldMode()) === "user",
    JSON.stringify(escapeUnlock).slice(0, 130)
  );
  const escapeRelock = await c.toolErr("desktop_session", { op: "hold", ...APP, keyboard: true });
  check(
    "the agent cannot re-lock its way out of a takeover",
    /takeover_by_user/.test(escapeRelock.error || "") && (await heldMode()) === "user",
    JSON.stringify(escapeRelock).slice(0, 130)
  );
  // The way back exists, but it belongs to the user's decision — the agent may
  // only take it after being told to, which is what the tool description says.
  const sanctioned = await c.toolErr("desktop_session", { op: "hold", ...APP, keyboard: true, reclaim: true });
  await sleep(500);
  check(
    "reclaim:true is the one sanctioned way back",
    sanctioned.ok !== undefined && (await heldMode()) === "agent",
    JSON.stringify(sanctioned).slice(0, 130)
  );
}

// ------------------------------------------------- identity and labelling
// A window the agent touched has to say WHOSE it is: which client, in which
// conversation. Without that, the panel answers "an agent is doing something"
// — which is not usefully different from the twenty unlabelled windows the user
// started with.
// give the panel something to label: the section above released everything
await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
await c.tool("desktop_query", { filter: { text: "Plain Button" }, ...APP });
await sleep(500);
r = await c.tool("desktop_session", { op: "label", label: "整理三季度报表" });
check("set_label reports the task name back", r.label === "整理三季度报表", JSON.stringify(r));
await sleep(600);
const meView = await c.tool("desktop_session", { op: "status" });
check(
  "lock_status names this conversation",
  meView.me?.conversation === "整理三季度报表",
  JSON.stringify(meView.me)
);
check(
  "lock_status names the agent driving",
  typeof meView.me?.agent === "string" && meView.me.agent.length > 0,
  JSON.stringify(meView.me)
);
lines = menuLines();
check(
  "the panel labels the window with its task",
  lines.some((l) => /整理三季度报表/.test(l)),
  lines.join(" | ").slice(0, 200)
);
check(
  "each window's submenu says which agent and conversation it came from",
  lines.some((l) => /来自 /.test(l)) && lines.some((l) => /对话：整理三季度报表/.test(l)),
  lines.filter((l) => /来自|对话/.test(l)).join(" | ")
);

// ------------------------------------------- the block dies with the helper
// The safety claim the README leans on hardest: however wrong things go, killing
// the helper gives the user their keyboard back. Nothing else asserts it, and it
// is the last line of defence behind every other guard here.
await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
if (USER_APP !== null) await c.tool("desktop_app", { op: "activate", ...(APP) });
if (await waitFront()) {
  // Kill OUR helper only — see helperPid above for why never "all of them".
  if (HELPER_PID) {
    execSync(`kill -9 ${HELPER_PID}`);
    await sleep(1500);
    check(
      "killing the helper takes every overlay window with it",
      !frontToBack().some(ourAxd),
      `helper ${HELPER_PID} :: ` + frontToBack().slice(0, 4).join(" | ")
    );
    // the helper respawns on the next call; the user's keyboard must work again
    const fld = (await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP }))
      .nodes?.[0]?.ref;
    await c.tool("desktop_do", { ref: fld });
    await sleep(250);
    const kLanded = postUserEvent("key K", "aom-fixture");
    if (!kLanded) {
      skip("the user's keyboard works again after the helper dies - guard refused");
    } else
    check("the user's keyboard works again after the helper dies", await waitFieldValue("K"));
    check(
      "no lock survives the helper's death",
      ((await c.tool("desktop_session", { op: "status" })).locks || []).length === 0
    );
  } else {
    skip("helper-death assertions — could not find the helper process");
  }
} else {
  // 跳过不是绿：这一段验的是「helper 一死，遮罩和键盘拦截一起消失」，是这个产品的
  // 安全底线之一。前台是可以自己建起来的（见 waitFront 里的 SIGUSR1 那条），所以
  // 建不起来就红，并说出那一刻在前台的是谁。
  check(
    "precondition: fixture 到得了前台（helper 之死那一段要它在前台才有意义）",
    false,
    `此刻前台=${frontmostName()} · USER_APP=${JSON.stringify(USER_APP)}`
  );
}

// ------------------------------------- the lock dies with the app it was on
// A lock whose app is gone would leave an orphan overlay and a live keyboard tap.
// Re-lock first: the helper-death section above deliberately took every lock with
// it, so this section has to establish its own starting state.
await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
await sleep(400);
check("lock still present before the app exits", (await c.tool("desktop_session", { op: "status" })).locks?.length === 1);
fixture.kill();
await sleep(1500);
r = await c.tool("desktop_session", { op: "status" });
check("lock is dropped when the locked app exits", (r.locks || []).length === 0, JSON.stringify(r.locks));

c.kill();

// Give the front back. Only if we still hold it (fixture frontmost): if the
// person took over mid-run, activating their app would STEAL it from them -
// the restore must never be the theft. USER_APP is null exactly when the idle
// gate closed, and then we never held the front at all.
try {
  if (USER_APP && (await fixtureIsFront())) {
    execSync(`osascript -e 'tell application "${USER_APP}" to activate'`);
    await sleep(300);
  }
} catch {}

console.log(`\n${failures()} failure(s), ${skipped} skipped`);
if (skipped > 0) {
  console.log(
    "note: skipped assertions need the fixture frontmost; re-run when the machine is idle"
  );
}
process.exit(failures() > 0 ? 1 : 0);
