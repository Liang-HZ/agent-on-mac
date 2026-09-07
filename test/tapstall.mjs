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
import { reapOrphans } from "./lib/procs.mjs";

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

reapOrphans(["aom-fixture"]);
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
    const r = await call("query", { pid: fixture.pid, filter: { roles: ["TextField"] } });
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
    const r = await call("query", { pid: fixture.pid, filter: { roles: ["TextField"] } });
    ref = (r.data?.nodes || []).find((e) => e.name === "Fixture Field")?.ref ?? null;
    if (!ref) await sleep(400);
  }
  if (!ref) return false;
  await call("do", { ref, value: "" });
  await call("click", { ref });
  await sleep(250);
  return true;
}

/// 拦截**按设计只在被托管的应用位于前台时生效**。所以「tap 看见了却没吞」这件事，
/// 在「那一刻前台已经不是它了」的情况下是**正确行为**，报成红是撒谎。
/// `--expect-front` 只管投递那一刻，管不了投完到 tap 决定之间的几十毫秒——而这台机器上
/// 实测撞到过一个每隔几秒自己跳上前台的第三方应用（用户从三天前就开着的 Chrome，
/// `useridle` 2863 s，人根本不在），一段跑下来 fixture 反复丢前台。
async function fixtureStillFront() {
  const f = (await call("apps")).data?.apps?.find((a) => a.frontmost)?.name || "(none)";
  return { ok: /fixture/i.test(f), front: f };
}

const locked = await call("lock", { pid: fixture.pid, keyboard: true });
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
/// 「反复要，直到拿到」。被托管的应用**不会自己留在前台**：闸门挡住它自抢，毫秒级
/// 守卫在「agent 要的前台」那个标记过期之后把前台还给用户的应用。所以每一段需要前台
/// 的用例开始之前都要重新要一次，而不是靠开头那一次撑到结尾——实测（2026-09-05 全量
/// 第一遍）churn 那一段 `guard refused on every post`、long-stall 那一段
/// `the fixture lost the front`，两段都是这么静默跳过的。
async function ensureFront(tries = 16) {
  let f = null;
  for (let i = 0; i < tries; i++) {
    await call("activate", { pid: fixture.pid });
    await sleep(400);
    // 顶层 `frontmost` 优先：`apps` 只列 `.regular` 的应用，而前台可以是一个 accessory
    // 应用（`--bg` 下这个 fixture 本身就是），那时按列表找永远找不到。
    const d = (await call("apps")).data;
    f = d?.frontmost ?? d?.apps?.find((a) => a.frontmost);
    if (/fixture/i.test(f?.name || "")) return f;
  }
  return f;
}
let front = null;
if (idleGate) front = await ensureFront();
// 锁建不起来是产品失败，不是环境条件；它以前和「拿不到前台」挤在同一条 skip 里，
// 一个真红就这么变成了跳过。
check("precondition: 键盘阻断锁建立成功", locked.ok === true, locked.error || "");
const ready = idleGate && locked.ok && /fixture/i.test(front?.name || "");

if (!ready) {
  skip(`stall assertions — 有人在用机器=${!idleGate} · frontmost=${front?.name || "none"}`);
} else {
  // 1) INVARIANT: a short stall must not let the user's keystroke through.
  if (await focusField()) {
    // 「拿到前台」和「投出去」之间还有一段，守卫会在那一段里把前台还给用户的应用，
    // 于是 `--expect-front` 拒投、整条断言静默跳过（实测：全量里 `tapstall:1` 那一条
    // 就是它）。**跳过不是绿**，而这里的前置条件是可以重建的：整套「重新激活 → 起
    // 一段 stall → 立刻投」重来几轮就行。机器空闲这件事上面已经判过，所以几轮之后
    // 还投不出去就是一件该查的事，红在这里，并说出每一轮前台是谁。
    let d0 = await tapDiag();
    let wPosted = false;
    const seenFront = [];
    for (let i = 0; i < 6 && !wPosted; i++) {
      const f = await ensureFront(4);
      seenFront.push(f?.name ?? null);
      if (!/fixture/i.test(f?.name || "")) continue;
      await focusField();
      d0 = await tapDiag();
      await call("test_stall_main", { ms: 1200 });
      await sleep(150); // let the stall actually begin
      wPosted = postUserEvent("key W", "aom-fixture");
      if (!wPosted) await sleep(1300); // 让这一段 stall 走完再重来
    }
    check(
      "precondition: 合成的那一下用户按键真的投出去了（每投一次前重新激活一次）",
      wPosted, `六轮里前台依次是 ${JSON.stringify(seenFront)}`
    );
    await sleep(1700); // outlast the stall before reading back
    const d1 = await tapDiag();
    const after = await fieldState();
    check("the field is readable after the stall (precondition)", after !== null);
    const stillW = await fixtureStillFront();
    if (!wPosted) {
      // 上面那条已经红了；下面这条依赖它，没有可断言的现场
    } else if (!stillW.ok && (d1.swallowed - d0.swallowed) === 0) {
      // 看见了没吞 + 前台已经不是 fixture = 拦截按设计让路，不是失守。
      skip(`the block holds while the main thread is stalled — 这一段里 fixture 丢了前台`
        + `（现在是 ${stillW.front}），拦截按设计不作用于别人的窗口`);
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
  // 上一段（1200ms stall + 1700ms 等待）之后前台多半已经被还回去了：先重新要一次。
  await ensureFront(8);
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
    const stillR = await fixtureStillFront();
    if (churnPosts === 0) {
      skip("the block survives sustained main-thread churn - guard refused on every post");
    } else if (!stillR.ok && (dc1.swallowed - dc0.swallowed) === 0) {
      skip(`the block survives sustained main-thread churn — 这一段里 fixture 丢了前台`
        + `（现在是 ${stillR.front}），拦截按设计不作用于别人的窗口`);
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
  //
  // **堵塞期间不再需要前台，也不再投真的 HID 事件。** 原来的验法是在堵塞中途投一发真按键、
  // 看它落没落进 fixture 的输入框——而那需要 fixture 在**投递的那一刻**还在前台。堵着的正是
  // 同一个 helper，`ensureFront()` 那条路走不通，`aom-hidkey --expect-front` 于是拒投，
  // 三次实测都稳定跳过（`guard refused (front changed at the moment of posting)`）。
  //
  // 前台在这条断言里**只用来建立前置条件**：`publishBlockSnapshot` 只在被锁的应用就是
  // 前台时才把 `blockedPid` 填进快照。填好之后，`shouldSuppressKey` 读的就只有那份快照
  // （有没有 blockedPid、快照新不新鲜），**跟那一刻谁在前台无关**。而这条断言要验的正是
  // 「快照过期之后自己松开」——发生在堵塞中途，那时前台早就被守卫还回去了。
  //
  // 所以改成问产品自己：`test_tap_decide` 构造一发 keyDown、走一遍**真正的 tap 回调**、
  // 返回它会不会吞，不投递到任何地方。走回调本身而不是把判据抄一遍——抄一遍就成了两份
  // 会走形的规则，而走形的那一半正好是「跑测说没事、产品在吞」。
  const decide = async () => (await call("test_tap_decide", { key: 14 })).data || {};

  await ensureFront(8);   // 前置条件：快照里要有 blockedPid
  let dec0 = await decide();
  for (let i = 0; i < 8 && dec0.swallowed !== true; i++) {
    await ensureFront(4);
    dec0 = await decide();
  }
  if (dec0.swallowed !== true) {
    skip(`long-stall assertion — 前置条件没建起来（快照里没有 blockedPid：${JSON.stringify(dec0)}）`);
  } else {
    check("前提：锁在、快照新鲜时，产品会吞掉这一发键",
      dec0.swallowed === true && dec0.snapshotAgeMs < 2000, JSON.stringify(dec0));

    await call("test_stall_main", { ms: 4500 });
    await sleep(2800);  // 过了 2s 新鲜期，仍在堵塞中；此刻前台早已被守卫还回用户的应用
    const dec1 = await decide();
    check("a wedged helper releases the keyboard instead of holding it",
      dec1.swallowed === false && dec1.snapshotAgeMs >= 2000,
      JSON.stringify(dec1));

    // 堵完之后必须自己恢复。原来那条断言到「松开」就结束了，于是「松开之后再也不阻断」
    // 和「松开之后恢复」是同一个绿——而前者是把整层保护关掉。
    await sleep(2600);
    await ensureFront(8);
    let dec2 = await decide();
    for (let i = 0; i < 10 && dec2.swallowed !== true; i++) {
      await sleep(300);
      await ensureFront(2);
      dec2 = await decide();
    }
    check("堵塞结束、主线程重新发布快照之后，阻断自己恢复",
      dec2.swallowed === true && dec2.snapshotAgeMs < 2000, JSON.stringify(dec2));
  }
}

await call("unlock", { pid: fixture.pid });
helper.kill();
fixture.kill();
await sleep(400);
console.log(`\n${failures()} failure(s), ${skipped} skipped`);
process.exit(failures() > 0 ? 1 : 0);
