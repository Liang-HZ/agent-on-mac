// 还回前台的那几毫秒里，用户敲的键去了哪。
//
// 毫秒级守卫把应用自抢的前台在 3–7ms 内还回；那几毫秒里用户敲的键本来是给他自己
// 应用的，按「当时谁在前台」路由就落进被托管的应用，或被托管 tap 吞掉——两种都是丢。
// HeldKeys 把它们扣住，落地后重放。这套断言钉的是：
//   · 守卫会还回的那种翻转：键被扣住，落地后**全部**重放（heldKeys == replayedKeys）
//   · 一个窗口里塞超过条数上限：只扣上限那么多，多的丢弃并计数，不攥着也不越界
//   · 重放带自家魔数，tap 见到直接放行（replayPassed），不会再扣一次
//
// 真实窗口只有几毫秒，从另一个进程瞄不进去，所以走测试钩子 test_guard_delay 把还回
// 人为延后。延后必须 < 280ms：再长用户的全屏 Space 会被切走（NO-FOREGROUND-ROUTES
// 实验四），切换过程里的系统事件会把守卫边界 3 读的 HID 时钟归零，之后的翻转守卫
// 会放行——那是另一件事，不是这里要测的。
//
// 前台类套件：fixture 要真的能上前台。**只碰自己的进程**：让 fixture 自己藏起来
//（SIGUSR2）把前台还给用户原来的应用，而不是去 activate 任何别人的应用。
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  sleep, check, skipHid, failures, skips, ROOT, postUserEvent, postInertShifts, waitMachineIdle,
} from "./lib/client.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}

// ---- a direct line to one helper of our own (test hooks live below the MCP surface) ----
// 闸门（FrontGate，见 helper/frontgate.swift）在这一套里**必须关掉**，理由和
// test/focus.mjs 完全一样：这套的每一轮都靠 `fixture.kill(SIGUSR1)` 让**应用自己**
// 抢前台，再看守卫还回的那几毫秒里用户的键去了哪。而闸门的全部作用就是让那次自抢
// 压根不成立——闸门立着时 fixture 永远上不了前台，于是「没有可扣的键」，整套变成
// 一串静默跳过。实测（2026-09-05 全量第一遍）：两轮都是
// `扣住—重放 — 前置条件没成立（fixture 没上前台）` / `三次都没造出还回窗口`。
// 闸门本身另有验收（test/frontgate.mjs），这条缝的「确实关掉了」也在那里验（第七节）。
const helper = spawn(join(ROOT, "bin", "axd"), [], {
  stdio: ["pipe", "pipe", "inherit"],
  env: {
    ...process.env, AGENT_ON_MAC_TEST_HOOKS: "1", AGENT_ON_MAC_TEST_CONSENT: "session",
    AGENT_ON_MAC_TEST_FRONT_GATE: "off",
  },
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
const frontName = async () =>
  ((await call("apps")).data?.apps || []).find((a) => a.frontmost)?.name ?? "(none)";
const lockStatus = async () =>
  ((await call("lock_status")).data?.locks || []).find((l) => l.name === "aom-fixture") || {};
const tapDiag = async () => (await call("test_tap_diag")).data || {};

let fixture = null;
function finish() {
  fixture?.kill();  // 只收自己起的那个，按 pid
  helper.stdin.end();
  const f = failures(), s = skips();
  console.log(
    f ? `\n${f} assertion(s) failed` : s ? `\nall passed (${s} skipped)` : "\nall passed"
  );
  process.exit(f ? 1 : 0);
}

const health = (await call("health")).data || {};
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  finish();
}
if (health.frontGuard !== "available") {
  // 没有毫秒级守卫就没有「还回窗口」，扣住—重放退回纯吞掉；这里没有东西可测。
  skipHid("按键扣住—重放 — frontGuard unavailable on this machine (private SkyLight symbols missing)");
  finish();
}

// fixture 起来时会自己抢一次前台（regular 模式的既有行为）；尽快托管它，让守卫把那次
// 也还回去。它拒绝「同名实例已在跑」，起不来就是别的套件/worktree 在用它——跳过，不抢。
fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_REGULAR: "1" },
});
let locked = false;
for (let i = 0; i < 60 && !locked; i++) {
  const r = await call("lock", { pid: fixture.pid, keyboard: true });
  locked = r.ok === true;
  if (!locked) await sleep(30);
}
if (!locked) {
  skipHid("按键扣住—重放 — fixture 起不来（多半已有同名实例在跑）");
  finish();
}
await sleep(1200);
fixture.kill("SIGUSR2");  // 藏起来：前台回到用户原来的应用
await sleep(800);
if ((await frontName()) === "aom-fixture") {
  skipHid("按键扣住—重放 — fixture 藏起来之后前台没有回到用户的应用，起点不成立");
  finish();
}

/// 一轮：把还回延后 delayMs，让 fixture 自己 activate，在窗口里以用户路径注入一个
/// 单独的 Shift（无副作用），然后看账。返回 status 与 tap 计数的差值。
async function round(delayMs, holdTimeoutMs = 0, post = "code 56") {
  await call("test_guard_delay", { ms: delayMs, hold_timeout_ms: holdTimeoutMs });
  const before = await tapDiag();
  const t0 = Date.now();
  fixture.kill("SIGUSR1");  // 应用自作主张：立刻 activate
  // 用 helper 的 lock_status.frontmost 探翻转，不用 osascript 的 frontName（每问一次几十到
  // 一百多毫秒——合并后跑 FG 套件时，注入的 Shift 因此落在 150ms 还回窗口之后，一个都扣不到）。
  let front = "";
  while (Date.now() - t0 < 600) {
    if ((await lockStatus()).frontmost === true) { front = "aom-fixture"; break; }
    await sleep(5);
  }
  if (front !== "aom-fixture") return { noFlip: true, front: await frontName() };
  // --expect-front：投递那一刻 fixture 必须在前台，否则这个键会敲进别人的窗口
  const posted = postUserEvent(post, "aom-fixture");
  await sleep(delayMs + 700);
  const after = await tapDiag();
  const delta = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)]))
    delta[k] = (after[k] || 0) - (before[k] || 0);
  return { posted, status: await lockStatus(), delta, frontAfter: await frontName() };
}

// 「有人在动就不抢」是守卫的边界；人在场时它不还前台是对的，判成失败等于要求功能
// 违反自己的设计。
if (!(await waitMachineIdle())) {
  skipHid("按键扣住—重放 — 机器上有人在动，而「有人在动就不抢」正是守卫的边界");
  finish();
}

// ─────────────────────────────────── 1. 还回落地：扣住的键全部重放
{
  // **这一轮是有竞态的，所以要重试，不能跳过。**
  //
  // 还回窗口是测试缝撑开的（`test_guard_delay`），而「探到翻转」和「键真的投出去」之间
  // 还隔着一次 `aom-hidkey` 的进程启动——机器忙的时候这段就吃掉了整个窗口，键落在还回
  // 之后，一个都扣不到。实测（全量）：`投出去了，但投完回读前台已经变了：
  // RETARGET frontmost=Finder expected=aom-fixture`，于是两条断言红在一个与被测代码
  // 无关的地方。
  //
  // 窗口从 150ms 放到 350ms：仍然**远小于**扣住上限 500ms（超过上限的键该被丢弃而不是
  // 重放，那是另一条断言的事），所以验的还是同一条路径，只是不再和进程启动赛跑。
  // 再加最多四轮重试；四轮都没扣到就**红**，并把每一轮的现场原样打出来。
  let r = null;
  const tries = [];
  for (let i = 0; i < 4; i++) {
    r = await round(350);
    tries.push({ noFlip: r.noFlip ?? false, posted: r.posted ?? false, held: r.delta?.heldKey ?? 0 });
    if (!r.noFlip && r.posted && (r.delta?.heldKey || 0) >= 1) break;
    await sleep(400);
  }
  if (r.noFlip || !r.posted) {
    check(
      "precondition: fixture 上得了前台，且用户路径的注入投得出去（四轮）",
      false,
      JSON.stringify(tries)
    );
  } else {
    const s = r.status;
    // 一个 Shift 是两个 flagsChanged；第二个可能落在还回落地之后（那时它该原样放行，
    // 不是扣住）。所以断言的是「至少扣到一个、扣到的全部重放」，不是恰好两个。
    check("还回窗口里用户的键被 tap 扣住（一个 Shift = 两个 flagsChanged，至少扣到一个）",
      (r.delta.heldKey || 0) >= 1, `${JSON.stringify(r.delta)} · 四轮=${JSON.stringify(tries)}`);
    check("status 记下了 heldKeys（与 tap 侧一致）", s.heldKeys === r.delta.heldKey, JSON.stringify(s));
    check("落地后全部重放：replayedKeys == heldKeys，droppedKeys=0",
      s.replayedKeys === s.heldKeys && (s.droppedKeys || 0) === 0,
      `held=${s.heldKeys} replayed=${s.replayedKeys} dropped=${s.droppedKeys}`);
    check("重放带魔数、tap 直接放行（replayPassed 等于重放数）", r.delta.replayPassed === s.replayedKeys, JSON.stringify(r.delta));
    check("还回事件写明重放了几个键", (s.focusEvents || []).some((n) => /replayed \d+ held key/.test(n)), JSON.stringify(s.focusEvents));
    // fixture 的 comeToFront 是 unhide + activate 两段；第二段落在我们注入的那个「用户」Shift
    // 之后 1.2s 内，守卫按边界三放行是**对的**（事件里写明 hardware input … left it）。
    // 所以这条接受两种结果：前台已回到用户的应用，或事件里如实写着为什么没还。
    const leftForUser = (s.focusEvents || []).some((n) => /hardware input .* left it/.test(n));
    check("还回之后前台不在被托管的应用上，或事件如实写明是因用户输入而放行",
      r.frontAfter !== "aom-fixture" || leftForUser, `${r.frontAfter} events=${JSON.stringify(s.focusEvents)}`);
  }
}

// ─────────────────────────────────── 2. 条数上限：塞满就丢弃计数，不无限期攥着
//
// 原来这一轮验的是**时间**上限（把扣住上限调到 50ms、还回延后 150ms，落地时已超时），
// 而它在这台机器上会**必然** SKIP：用户停在全屏 Space、fixture 走两段式激活时，那一轮
// 的翻转守卫按边界三（人在动就不抢）放行，于是根本没有可扣的键。跳过是诚实的，但这条
// 断言因此可能长期没被验过。
//
// 改成对**条数上限**直接取样：一个还回窗口里一口气塞 cap+2 个键，看产品到底扣住几个。
//   · cap 从 helper 只读答（test_heldkeys），不写死在这里——上限改了断言跟着改
//   · tap 看见的（delta.heldKey）应该是全部 cap+2 个：offer() 对超额的也返回 true，
//     因为此刻前台是被托管的应用，放过去就落进它
//   · 产品扣住的（status.heldKeys）应该恰好 cap 个，其余进 droppedKeys
// 一次投完靠 `aom-hidkey burst`（一个进程投 n 个 Shift，间隔 1ms）——每发起一个进程要
// 50–80ms，逐发投连窗口都进不去。
//
// 翻转仍然要真的发生（beginRestore 只在守卫决定还回的那一刻发布，没有只读的替代品），
// 但边界三放行不再等于放弃：最多试三次，三次都撞上才 SKIP。
await sleep(1500);
const caps = (await call("test_heldkeys")).data || {};
const cap = caps.cap || 64;
check("扣住上限是可读的（不必从测试里猜）", typeof caps.cap === "number" && caps.queued === 0,
  JSON.stringify(caps));
// **不再依赖一次真实的前台翻转。** 写钩子 `test_hold_keys{pid,ms}` 直接把 HeldKeys 置成
// 扣住态若干毫秒（只在 AGENT_ON_MAC_TEST_HOOKS=1 下存在，MCP 面上没有这个名字，
// 见 helper 的 HeldKeys.testBeginHold）。上限是这个类**自己的**主张，不该靠另一层的
// 偶发状态才验得到——原来那条路要守卫真的决定还回，而用户停在全屏 Space 时守卫按
// 边界三放行，那一轮就没有可扣的键，只能跳过；三次重试也只是把撞运气重复三遍。
//
// 扣住态下 tap 对每一个键都 `return nil`（吞掉），所以这一串 Shift **到不了任何应用**，
// 也就不需要前台护栏——`postInertShifts` 在参数上把「只投 Shift」挡死，理由见那里。
// 窗口要**装得下整条时间线**：一次进程启动（50–80ms）+ cap+2 个键（约 70ms）+ 取样。
// 400ms 不够——实测钩子的定时器先到点 `abandon`，取样读到 `queued=0 droppedTotal=66`，
// 报出来像「产品没扣住」，其实是仪器晚了一拍。
// 上限 2s（钩子自己钳的），这里取 1200ms。
const HOLD_MS = 1200;
const held0 = (await call("test_hold_keys", { pid: fixture.pid, ms: HOLD_MS })).data || {};
check("写钩子把扣住队列置成了扣住态（holdingPid 就是 fixture）",
  held0.holdingPid === fixture.pid && held0.queued === 0 && held0.testHoldMs === HOLD_MS,
  JSON.stringify(held0));
const before2 = await tapDiag();
// 基线**当场量**，不从上一轮的变量推。
//
// 原来这里用的是 `roundOneReplayed`（第一轮断言块里赋的值）。第一轮一旦跳过，那个变量
// 停在 0，而产品的 `heldKeys` 计数器里可能已经有第一轮扣住的那一个——差值于是多算 1，
// 上限断言读出 `held=65 cap=64` 并报红（实测：2026-09-06 全量第一遍就是这么红的）。
// 「这一轮扣住了几个」的唯一诚实判据是**这一轮开始前后各读一次**。
const heldBefore = (await lockStatus()).heldKeys || 0;
postInertShifts(`burst ${cap + 2}`);
// 取样要在钩子的窗口**还开着**的时候做：`queued` 是「此刻手里攥着几个」，窗口一关就清零。
await sleep(120);
const mid = (await call("test_heldkeys")).data || {};
const after2 = await tapDiag();
const d2 = {};
for (const k of new Set([...Object.keys(before2), ...Object.keys(after2)]))
  d2[k] = (after2[k] || 0) - (before2[k] || 0);
const s2 = await lockStatus();
const heldThisRound = s2.heldKeys - heldBefore;
const droppedThisRound = s2.droppedKeys || 0;
console.log(`cap round: cap=${cap} tap delta=${JSON.stringify(d2)} snapshot=${JSON.stringify(mid)}`);
// 「整串落在扣住窗口里」仍然是前提，但现在窗口是我们自己开的 900ms，不是守卫给的
// 250ms，所以它不再靠运气。真没落进去（机器极忙）就说清楚，不冒充产品的错。
if ((d2.heldKey || 0) < cap + 2) {
  skipHid(`扣住条数上限 — 整串没落在扣住窗口里（塞 ${cap + 2} 个，tap 只看见 ${d2.heldKey || 0} 个）`);
} else {
  check(`tap 把这一串全看见了（塞了 ${cap + 2} 个）`, (d2.heldKey || 0) >= cap + 2, JSON.stringify(d2));
  check(`扣住的正好是上限 ${cap} 个，多出来的丢弃计数（不无限期攥着，也不越界）`,
    heldThisRound === cap && droppedThisRound >= 2,
    `held(本轮)=${heldThisRound} dropped=${droppedThisRound} cap=${cap} status=${JSON.stringify(s2)}`);
  check("扣住期间队列长度就是上限（直接对 HeldKeys 取样，不看副作用）",
    mid.queued === cap, JSON.stringify(mid));
}
// 钩子到点自己松手（abandon → 丢弃，不重放）。这一条守的是「钩子不会把用户的键盘
// 扣住不放」——它自己有上限，而且上限到了队列必须空。
await sleep(HOLD_MS + 200);
const after = (await call("test_heldkeys")).data || {};
check("窗口结束后队列清空、也不再扣（钩子自己松手，没有键被留在手里）",
  after.queued === 0 && after.holdingPid === null, JSON.stringify(after));

await call("test_guard_delay", { ms: 0 });
await call("unlock", { pid: fixture.pid });
finish();
