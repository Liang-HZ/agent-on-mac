// 还回前台的那几毫秒里，用户敲的键去了哪。
//
// 毫秒级守卫把应用自抢的前台在 3–7ms 内还回；那几毫秒里用户敲的键本来是给他自己
// 应用的，按「当时谁在前台」路由就落进被托管的应用，或被托管 tap 吞掉——两种都是丢。
// HeldKeys 把它们扣住，落地后重放。这套断言钉的是：
//   · 守卫会还回的那种翻转：键被扣住，落地后**全部**重放（heldKeys == replayedKeys）
//   · 还回超过上限还没落地：丢弃并计数，不攥着用户的键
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
  sleep, check, skipHid, failures, skips, ROOT, postUserEvent, waitMachineIdle,
} from "./lib/client.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}

// ---- a direct line to one helper of our own (test hooks live below the MCP surface) ----
const helper = spawn(join(ROOT, "bin", "axd"), [], {
  stdio: ["pipe", "pipe", "inherit"],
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
  const r = await call("lock", { app: "aom-fixture", keyboard: true });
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
async function round(delayMs, holdTimeoutMs = 0) {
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
  const posted = postUserEvent("code 56", "aom-fixture");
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
let roundOneReplayed = 0;
{
  const r = await round(150);
  if (r.noFlip || !r.posted) {
    skipHid(`扣住—重放 — 前置条件没成立（${r.noFlip ? "fixture 没上前台" : "用户路径注入被拒"}）`);
  } else {
    const s = r.status;
    // 一个 Shift 是两个 flagsChanged；第二个可能落在还回落地之后（那时它该原样放行，
    // 不是扣住）。所以断言的是「至少扣到一个、扣到的全部重放」，不是恰好两个。
    check("还回窗口里用户的键被 tap 扣住（一个 Shift = 两个 flagsChanged，至少扣到一个）", (r.delta.heldKey || 0) >= 1, JSON.stringify(r.delta));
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
    roundOneReplayed = s.replayedKeys;
    check("还回之后前台不在被托管的应用上，或事件如实写明是因用户输入而放行",
      r.frontAfter !== "aom-fixture" || leftForUser, `${r.frontAfter} events=${JSON.stringify(s.focusEvents)}`);
  }
}

// ─────────────────────────────────── 2. 超过上限还没落地：丢弃并计数，不攥着
// 验的是「不无限期攥着键」。不能真把还回拖到 500ms 以上：那会切走全屏用户的 Space，
// 切换过程里有事件把 HID 时钟归零，之后的翻转守卫按边界三放行，这轮就验不到了（合并后
// 跑 FG 套件两次都栽在这里）。所以用钩子把扣住上限调到 50ms、还回照旧延后 150ms：
// 落地时已经超过上限，键该被丢弃计数。
await sleep(1500);
if (!(await waitMachineIdle())) {
  skipHid("扣住上限 — 机器上有人在动");
} else {
  const r = await round(150, 50);
  if (r.noFlip || !r.posted) {
    skipHid(`扣住上限 — 前置条件没成立（${r.noFlip ? "fixture 没上前台" : "用户路径注入被拒"}）`);
  } else {
    const s = r.status;
    const leftForUser = (s.focusEvents || []).slice(-1).some((n) => /hardware input .* left it/.test(n));
    if ((r.delta.heldKey || 0) === 0 && leftForUser) {
      skipHid("扣住上限 — 这轮的翻转守卫按边界三放行了（fixture 两段式激活撞上刚注入的用户按键），没有可扣的键");
    } else {
    check("超过扣住上限才落地：这轮的键被丢弃计数而不是迟到重放",
      (s.droppedKeys || 0) >= 1 && s.replayedKeys === roundOneReplayed,
      `held=${s.heldKeys} replayed=${s.replayedKeys} dropped=${s.droppedKeys}`);
    check("丢弃的没有被重放（replayPassed 这轮为 0）", (r.delta.replayPassed || 0) === 0, JSON.stringify(r.delta));
    }
  }
}

await call("test_guard_delay", { ms: 0 });
await call("unlock", { app: "aom-fixture" });
finish();
