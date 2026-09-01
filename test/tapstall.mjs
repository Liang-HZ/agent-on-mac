// The keyboard block under a busy or wedged main thread.
//
// Written after a real incident, and worth reading for what it did NOT turn out
// to be. Moving the cross-agent bookkeeping onto the 0.4s timer that shared a run
// loop with the CGEvent tap made three assertions in the takeover suite go red.
// The natural reading — macOS disables a tap whose callback is too slow, so the
// user's keys quietly start landing while the panel still says "blocked" — was
// then TESTED, and it is not what happens: on a build with the tap back on the
// main run loop, both stall assertions below still pass and tapIsEnabled never
// goes false. One of the original three failures was a control case (a key that
// should have landed did not), i.e. test timing knocked sideways by a slow main
// thread, not a hole in the block.
//
// So the assertions here split into two kinds, and the difference matters:
//
//   INVARIANTS (1, 1b) — the block must hold while main is stalled or churning.
//   These pass on both the old and new designs. They are not regression tests for
//   the tap-thread change; they are the property that must never start failing.
//
//   REGRESSION (2) — a helper wedged past the staleness window must hand the
//   keyboard BACK. This one genuinely discriminates: on a pre-change build it
//   fails, because a wedged helper went on swallowing keys for the whole 4.5s
//   stall. Holding a person's keyboard hostage while unable to show them why is
//   the actual defect these changes fixed.
//
// Runs against its own helper over the JSON-lines protocol, because the stall
// hook is deliberately absent from the MCP tool surface: nothing an agent can say
// should be able to wedge this process.
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  check, failures, sleep, ROOT,
  machineIdle, waitMachineIdle, humanIdleSeconds, postUserEvent,
} from "./lib/client.mjs";

let skipped = 0;
const skip = (why) => {
  skipped++;
  console.log(`SKIP ${why}`);
};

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
const POSTER = ensureBuilt("aom-hidkey", "test/fixture/hidkey.swift");
// Asking the helper "is the fixture in front?" is useless precisely when it
// matters here — main is deliberately stalled, so the answer would time out. The
// window server is not stalled, so ask it instead.
const ZORDER = ensureBuilt("aom-zorder", "test/fixture/zorder.swift");
/// Is the fixture the frontmost window a keystroke would reach? The helper's own
/// scrim and chip sit ABOVE it on purpose, so the literal top line is always ours;
/// skip those and look at the first window belonging to anyone else.
const fixtureIsTopmost = () => {
  const stack = execSync(`"${ZORDER}"`).toString().split("\n").filter(Boolean);
  const firstForeign = stack.find((l) => !/^axd /.test(l)) || "";
  return /^aom-fixture /.test(firstForeign);
};

try {
  execSync("pkill -f aom-fixture");
} catch {}
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_REGULAR: "1" },
});
await sleep(1600);

// ---- a direct line to one helper of our own ----
const helper = spawn(join(ROOT, "bin", "axd"), [], {
  stdio: ["pipe", "pipe", "inherit"],
  // The consent seam, explicitly: without it this suite only passed when an
  // earlier suite's session grant for the fixture was still lying in the real
  // state dir — cross-suite leakage, invisible until a standalone run hangs.
  env: { ...process.env, AGENT_ON_MAC_TEST_HOOKS: "1", AGENT_ON_MAC_TEST_CONSENT: "session" },
});
let nextId = 1;
const waiting = new Map();
helper.stdout.on("data", (buf) => {
  for (const line of buf.toString().split("\n").filter(Boolean)) {
    try {
      const m = JSON.parse(line);
      const w = waiting.get(m.id);
      if (w) {
        waiting.delete(m.id);
        w(m);
      }
    } catch {}
  }
});
const call = (cmd, params = {}) =>
  new Promise((res) => {
    const id = nextId++;
    waiting.set(id, res);
    helper.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
    setTimeout(() => res({ ok: false, error: "timeout" }), 9000);
  });

/// The text field's current value, or null if the field could not be read at all.
/// Distinguishing those two is the whole point: "no field came back" must never
/// be mistaken for "the keystroke did not land", or the assertion passes on an
/// empty read and proves nothing.
async function fieldState() {
  for (let i = 0; i < 12; i++) {
    const r = await call("query", { app: "aom-fixture", filter: { roles: ["TextField"] } });
    const f = (r.data?.nodes || []).find((e) => e.name === "Fixture Field");
    if (f) return { value: f.value ?? "" };
    await sleep(400); // main may still be catching up from a stall
  }
  return null;
}
/// tap 自己看见/吞掉了多少 keyDown。stall 前后各读一次取差值——命令循环在 main 上，
/// 卡死期间答不上来，但差值说的正是那个窗口里的事。
async function tapDiag() {
  const d = (await call("test_tap_diag", {})).data || {};
  return { saw: d.sawKeyDown || 0, swallowed: d.swallowedKeyDown || 0 };
}

/// 和 fieldState() 同一个标准：main 可能还在从上一次 stall 里追上来，一次查不到不
/// 等于没有。原来只查一次，一次读失败就静默删掉一条断言。
async function focusField() {
  let ref = null;
  for (let i = 0; i < 12 && !ref; i++) {
    const r = await call("query", { app: "aom-fixture", filter: { roles: ["TextField"] } });
    ref = (r.data?.nodes || []).find((e) => e.name === "Fixture Field")?.ref ?? null;
    if (!ref) await sleep(400);
  }
  if (!ref) return false;
  await call("do", { ref, value: "" });
  await call("click", { ref });
  await sleep(250);
  return true;
}

const locked = await call("lock", { app: "aom-fixture", keyboard: true });
// The stall assertions need the fixture frontmost and the keyboard quiet: a key
// posted while the person is typing lands in THEIR app, which is both a lie
// about the block and a stray keystroke in their work. Same contract as the
// takeover suite: attended machine -> loud skip, not a fight for the focus.
const idleGate = await waitMachineIdle();
if (!idleGate) {
  skip(
    `stall assertions - 人在用机器（最近输入 ${humanIdleSeconds().toFixed(1)}s 前），` +
      `不抢前台。AOM_FG_WAIT_MS 可加长等待。`
  );
}
// Activation is asynchronous and can lose a race with whatever the person at the
// keyboard is doing, so wait for it rather than assuming one sleep is enough.
// Skipped entirely when the gate closed - those retries would fight them for it.
let front = null;
if (idleGate) {
  for (let i = 0; i < 16; i++) {
    await call("activate", { app: "aom-fixture" });
    await sleep(400);
    front = (await call("apps")).data?.apps?.find((a) => a.frontmost);
    if (/fixture/i.test(front?.name || "")) break;
  }
}
// 锁建不起来是产品失败，不是环境条件；它以前和「拿不到前台」挤在同一条 skip 里，
// 一个真红就这么变成了跳过。
check("precondition: 键盘阻断锁建立成功", locked.ok === true, locked.error || "");
const ready = idleGate && locked.ok && /fixture/i.test(front?.name || "");

if (!ready) {
  skip(`stall assertions — 有人在用机器=${!idleGate} · frontmost=${front?.name || "none"}`);
} else {
  // 1) INVARIANT: a short stall must not let the user's keystroke through.
  if (await focusField()) {
    const d0 = await tapDiag();
    await call("test_stall_main", { ms: 1200 });
    await sleep(150); // let the stall actually begin
    const wPosted = postUserEvent("key W", "aom-fixture");
    await sleep(1700); // outlast the stall before reading back
    const d1 = await tapDiag();
    const after = await fieldState();
    check("the field is readable after the stall (precondition)", after !== null);
    if (!wPosted) {
      skip("the block holds while the main thread is stalled - guard refused (front changed)");
    } else
    // 「输入框里没有 W」本身证明不了阻断有效——键根本没送到也是这个结果。所以要
    // 求 tap 确实看见并吞掉了它。
    check(
      "the block holds while the main thread is stalled",
      d1.swallowed > d0.swallowed && after !== null && !after.value.includes("W"),
      `tap 看见 +${d1.saw - d0.saw} 吞掉 +${d1.swallowed - d0.swallowed} · ${JSON.stringify(after)}`
    );
  } else {
    skip("short-stall assertion — 读不到 fixture 的输入框（重试 12 次）");
  }

  // 1b) INVARIANT, under the load shape the incident actually had: a stream of
  // small pieces of work several times a second, rather than one long freeze.
  // (This was written expecting it to reproduce a key leak on the old design. It
  // does not — see the header. It stays as an invariant, not as evidence.)
  if (await focusField()) {
    const dc0 = await tapDiag();
    const churn = (async () => {
      for (let i = 0; i < 14; i++) {
        await call("test_stall_main", { ms: 180 });
        await sleep(200);
      }
    })();
    await sleep(300);
    let churnPosts = 0;
    for (let i = 0; i < 6; i++) {
      if (postUserEvent("key R", "aom-fixture")) churnPosts++;
      await sleep(320);
    }
    await churn;
    await sleep(900);
    const dc1 = await tapDiag();
    const churned = await fieldState();
    check("the field is readable after sustained churn (precondition)", churned !== null);
    if (churnPosts === 0) {
      skip("the block survives sustained main-thread churn - guard refused on every post");
    } else
    check(
      "the block survives sustained main-thread churn",
      dc1.swallowed > dc0.swallowed && churned !== null && !churned.value.includes("R"),
      `tap 看见 +${dc1.saw - dc0.saw} 吞掉 +${dc1.swallowed - dc0.swallowed} · ${JSON.stringify(churned)}`
    );
  } else {
    skip("churn assertion — 读不到 fixture 的输入框（重试 12 次）");
  }

  // 2) REGRESSION: past the staleness deadline the block must release itself.
  // This is the assertion that fails on a pre-change build.
  const stillFront = /fixture/i.test(
    ((await call("apps")).data?.apps?.find((a) => a.frontmost)?.name) || ""
  );
  if (!stillFront) {
    skip(
      "long-stall assertion — the fixture lost the front, so a posted key would land " +
        "in whatever the person switched to, not in the app under test"
    );
  } else if (await focusField()) {
    const dl0 = await tapDiag();
    await call("test_stall_main", { ms: 4500 });
    await sleep(2800); // past the 2s freshness window, still inside the stall
    // Check at the moment of posting, not before the stall: 4.5 seconds is plenty
    // of time for a person to switch apps, and a key posted after that lands
    // wherever they went — which would look exactly like the block holding on.
    const aimed = fixtureIsTopmost();
    // E must land IN THE FIXTURE after the helper releases the keyboard - the
    // guard refuses rather than post into whatever the person switched to.
    const ePosted = postUserEvent("key E", "aom-fixture");
    await sleep(2500);
    const dl1 = await tapDiag();
    const after2 = await fieldState();
    if (!aimed) {
      skip(
        "long-stall assertion - the fixture was not the topmost window when the key was " +
          "posted, so where it landed says nothing about the block"
      );
    } else if (!ePosted) {
      skip("long-stall assertion - guard refused (front changed at the moment of posting)");
    } else {
      check("the field is readable after the long stall (precondition)", after2 !== null);
      // 被断言的性质是「我们没有吞」，直接来自 tap 的计数；键落进输入框是端到端佐证。
      check(
        "a wedged helper releases the keyboard instead of holding it",
        dl1.swallowed === dl0.swallowed && after2 !== null && after2.value.includes("E"),
        `tap 看见 +${dl1.saw - dl0.saw} 吞掉 +${dl1.swallowed - dl0.swallowed} · ${JSON.stringify(after2)}`
      );
    }
  } else {
    skip("long-stall assertion — 读不到 fixture 的输入框（重试 12 次）");
  }
}

await call("unlock", { app: "aom-fixture" });
helper.kill();
fixture.kill();
await sleep(400);
console.log(`\n${failures()} failure(s), ${skipped} skipped`);
process.exit(failures() > 0 ? 1 : 0);
