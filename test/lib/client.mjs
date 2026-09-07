// Minimal MCP client over stdio, shared by the test suites.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export function startClient(env = {}) {
  const server = spawn("node", [join(ROOT, "mcp", "server.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
    // Every suite predating the per-app consent gate exercises everything BUT
    // that gate, so its prompts are auto-answered 本会话允许 through the env
    // seam — the gate's own suite (appconsent.mjs) overrides this with real
    // answers. A default here, not in each suite, so a new suite cannot forget
    // and hang 60s on a prompt nobody is there to see.
    env: { AGENT_ON_MAC_TEST_CONSENT: "session", ...process.env, ...env },
  });
  const rl = createInterface({ input: server.stdout });
  const waiters = new Map();
  rl.on("line", (l) => {
    let msg;
    try {
      msg = JSON.parse(l);
    } catch {
      return;
    }
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      w(msg);
    }
  });
  let nextId = 1;
  function rpc(method, params) {
    const id = nextId++;
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((res, rej) => {
      waiters.set(id, res);
      setTimeout(() => rej(new Error(`rpc timeout on ${method}`)), 40000);
    });
  }
  async function tool(name, args = {}) {
    const r = await rpc("tools/call", { name, arguments: args });
    const text = r.result.content.find((c) => c.type === "text").text;
    if (r.result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  // like tool(), but returns {error} instead of throwing — for negative tests
  async function toolErr(name, args = {}) {
    const r = await rpc("tools/call", { name, arguments: args });
    const text = r.result.content.find((c) => c.type === "text").text;
    return r.result.isError ? { error: text } : { ok: JSON.parse(text) };
  }
  return { server, rpc, tool, toolErr, kill: () => server.kill() };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// 「谁在前台」，按 `desktop_app {op:"list"}` 的两栏读。
///
/// 顶层 `frontmost` **不按 activationPolicy 过滤**；`apps` 只列 `.regular` 的应用，那是
/// 它自己的契约。只读后者的话，前台恰好是一个 accessory 应用的那一刻（菜单栏应用，以及
/// 跑测时好几个 fixture 本身）会读到 `undefined`——而 `undefined` 和「前台是别人」在调用方
/// 看来一模一样，于是一次读不到被写成一次人的动作。这个函数是那件事的唯一读法。
export const frontFromList = (list) =>
  list.frontmost ?? (list.apps || []).find((a) => a.frontmost);


// ---------------------------------------------------------------------------
// Foreground sessions for the suites whose assertions NEED the front (takeover,
// tapstall, e2e's cmd+s micro-activations). Three layers, all sharing the same
// goal: an attended machine is left alone.
//
//   idle gate     - aom-hidkey useridle reads seconds since the last human input
//                   from the HID system state, MINUS the events we posted
//                   ourselves (see userIdleSeconds below). The suite asks before
//                   entering a foreground section and skips (loudly, counted) if
//                   the person is at the keyboard. CGEventPostToPid does not feed
//                   that state, so the agent channel cannot make an attended
//                   machine look idle; the events that CAN (our own cghidEventTap
//                   posts) are the ones the shared record subtracts.
//   expect-front  - aom-hidkey --expect-front refuses (exit 2, posts nothing)
//                   unless the named app is frontmost at the instant of posting.
//                   The caller's own frontmost check runs 1-2s earlier and the
//                   race in between is exactly how an injected Escape once
//                   reached the terminal running the suite, which read it as a
//                   user interrupt and killed the run.
//   focus restore - snapshot the person's frontmost app before taking the front
//                   and activate it back after, so a brief absence comes home to
//                   an unchanged screen.
import { execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";

export const HIDKEY = join(ROOT, "bin", "aom-hidkey");

/// aom-hidkey 属于这个模块：humanIdleSeconds / machineIdle / postUserEvent 全靠它。
/// 建在这里，而不是各套件各建一次 —— 六个用得到它的套件里有两个（intercept、focus）
/// 从来没建过，全量里靠前面的套件顺手建好，所以看不见；新检出里单独跑它们，崩在
/// 一句 `Command failed: … aom-hidkey idle` 上，读不出缺的是一个二进制。放在这里，
/// 以后新套件不可能漏。
let hidkeyReady = false;
function ensureHidkey() {
  if (hidkeyReady) return;
  const src = join(ROOT, "test/fixture/hidkey.swift");
  if (!existsSync(HIDKEY) || statSync(HIDKEY).mtimeMs < statSync(src).mtimeMs) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${HIDKEY}" "${src}"`, {
      stdio: "inherit",
    });
  }
  hidkeyReady = true;
}

export function humanIdleSeconds() {
  ensureHidkey();
  return Number(execSync(`"${HIDKEY}" idle`).toString().trim());
}

/// 同一个问题的**扣掉自己之后**的答案：距离**人**最后一次输入多久。
///
/// 为什么要有两个数：`idle` 读的是原始 HID 空闲计数，而我们自己投的键鼠是真实事件
/// 类型，在那个计数器里和一只真手分不出来。于是**上一个套件自己打的合成事件会让
/// 下一个套件以为「人回来了」**，整段用例静默不跑——实测连续跑 intercept 严格隔轮
/// 跳过（8/8），前台竞争下 takeover 一轮能跳 10 条。
///
/// 修法不在这里，在共享的注入记录里（helper 的 `InjectMarker`、`aom-hidkey` 的同名
/// 段、`health.idle` 的三个字段）：谁往 HID 流投事件谁就在投之前把「此刻最新那个
/// 事件是谁的」折进一份跨进程的记录，于是任何一方都能算出「人最后一次输入」。
/// 判据仍然是产品早就用的那条（真实输入比我们最后一次注入更新 + 0.25s 滞后缓冲），
/// 只是记录从进程内存挪到了两个二进制共用的地方。
///
/// 失守的方向是**安全**的：记录缺失或读不出时它退化成 `humanIdleSeconds()`，也就是
/// 今天的行为——多跳过，不会多跑。
export function userIdleSeconds() {
  ensureHidkey();
  return Number(execSync(`"${HIDKEY}" useridle`).toString().trim());
}

/// True when the person is away: no key, click, move or scroll for IDLE_SECS.
/// Exported so a suite can warn once ("fg assertions will wait for idle") and a
/// caller can decide to sleep-and-retry instead of skipping outright.
export const IDLE_SECS = 8;
export const machineIdle = () => userIdleSeconds() >= IDLE_SECS;

/// How long a foreground section may wait for the machine to go idle before
/// giving up and skipping (default 30s). Idle-wait turns "person is typing" from
/// a hard skip into "run when they leave", which is the whole point.
export const FG_WAIT_MS = Number(process.env.AOM_FG_WAIT_MS || 30_000);

export async function waitMachineIdle(ms = FG_WAIT_MS, everyMs = 500) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (machineIdle()) return true;
    await sleep(everyMs);
  }
  return machineIdle();
}

/// The person's app before a suite takes the foreground. Null = nothing to
/// restore (also the answer while they are away, when frontmost is whatever
/// they left open - still worth restoring, so null only on lookup failure).
export function frontmostName() {
  return execSync(
    `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`
  ).toString().trim();
}

/// Snapshot the frontmost app, then run `body`, then put it back. The restore is
/// best-effort: activate() is asynchronous and the person may have taken the
/// focus back themselves mid-body (in which case restoring would steal THEIR
/// focus - so only restore if we still hold the front via the fixture).
/// `isOurs` is the suite's own "the fixture is frontmost right now" check.
export async function withForegroundRestored(snapshotName, isOurs, body) {
  try {
    await body();
  } finally {
    if (snapshotName && (await isOurs())) {
      try {
        execSync(`osascript -e 'tell application "${snapshotName}" to activate'`);
      } catch {}
    }
  }
}

/// Post a "user" HID event through aom-hidkey with both guards armed. Returns
/// true if the event was posted, false if a guard refused (caller decides to
/// skip the dependent assertion). `front` is the app name the event must land
/// in, e.g. "aom-fixture" for the locked-fixture assertions.
export function postUserEvent(args, front) {
  ensureHidkey();
  const guarded = front ? `--expect-front "${front}" ` : "";
  // 取证：AOM_HIDKEY_TRACE=<文件> 时把「护栏检查 → 投递 → 回读」之间 WindowServer 认的
  // 前台序列追加到那个文件（1ms 采样，只记变化）。正式跑测不设这个变量。
  const trace = process.env.AOM_HIDKEY_TRACE ? `--trace "${process.env.AOM_HIDKEY_TRACE}" ` : "";
  // **返回值的含义只有一个：这一次调用有没有往 HID 流里投出事件。**
  // 调用方（keyhold 数扣住了几个键、intercept 数点了几下）拿它当「投了没有」用，所以
  // 「投过但可能偏了」绝不能报成 false——那会让调用方以为什么都没发生，而计数器里已经
  // 多了一发。实测代价：2026-09-06 全量第一遍，`keyhold` 因此红一条、跳一条——round 1
  // 报「用户路径注入被拒」而产品那边 `replayedKeys=1`（键其实投出去了、也被扣住重放了），
  // 于是下一轮的基线少减了 1，上限那条断言读出 `held=65 cap=64`。
  //
  //   · 退出码 2（GUARD）  = **什么都没投**。前台被守卫还回来只要几十毫秒，值得重试；
  //     试满了返回 false，调用方跳过依赖它的断言。
  //   · 退出码 3（RETARGET）= **投了**，只是投完回读发现前台已经不是它了，这一发的派送
  //     目标可能是别人。**不重投**——重投等于把一个用户事件发两遍，而调用方自己会看
  //     「那一发到没到」（takeover 的 Escape 循环就是这么写的：没到就再来一轮）。
  const tries = front ? Number(process.env.AOM_HIDKEY_TRIES || 4) : 1;
  for (let i = 0; i < tries; i++) {
    try {
      execSync(`"${HIDKEY}" ${guarded}${trace}${args}`);
      return true;
    } catch (e) {
      const out = String(e.stdout || e.stderr || e.message);
      if (e.status === 3 && /RETARGET/.test(out)) {
        console.log(`     （投出去了，但投完回读前台已经变了：${out.trim().split("\n")[0]}）`);
        return true; // 投了就是投了
      }
      if (!(e.status === 2 && /GUARD/.test(out))) {
        throw e; // a real posting failure - the suite must hear about it
      }
      if (i < tries - 1) execSync("sleep 0.3");
    }
  }
  return false; // 试满了还是没拿到前台，一发都没投出去
}

/// 一串**无副作用的** Shift，**不带前台护栏**。只给一种场合用：产品此刻正扣着键
/// （`test_hold_keys` 把 `HeldKeys` 置成扣住态），tap 一律 `return nil` 吞掉，
/// 所以这些事件**到不了任何应用**。
///
/// 为什么要有这条没护栏的路：`--expect-front` 是「投递那一刻某个应用必须在前台」，
/// 而这一整条断言存在的意义正是**不再依赖一次真实的前台翻转**（见 helper 的
/// `HeldKeys.testBeginHold`）。带着护栏就等于把刚去掉的依赖又加回来。
///
/// 三条边界，缺一条就不该用它：
///   1. **只投 Shift**（`code 56` / `burst n`）。Shift 单独按下抬起在任何应用里都不做任何事，
///      所以就算这一发真的落到了用户的窗口里，也不会改变任何东西。本文件历史上那次事故
///      （跑测泄漏的 **Escape** 打到前台的 Claude 桌面端，报出来是「用户拒绝了工具调用」）
///      的关键正是 Escape 有语义；这里在参数上把它挡死。
///   2. 调用方必须**先**让产品进入扣住态，否则这些事件会照常派送。
///   3. 只在测试钩子开着的 helper 上用。
export function postInertShifts(args) {
  if (!/^(code 56|burst \d+)$/.test(String(args).trim())) {
    throw new Error(
      `postInertShifts refuses ${JSON.stringify(args)} — this path has NO front guard, so it ` +
        `only ever posts Shift (code 56 / burst n), which does nothing in any app.`
    );
  }
  ensureHidkey();
  execSync(`"${HIDKEY}" ${args}`);
  return true;
}

let failed = 0;
let skipped = 0;
export function check(name, cond, extra = "") {
  console.log(`${cond ? "ok " : "FAIL"} ${name}${extra ? "  — " + extra : ""}`);
  if (!cond) failed++;
}
/**
 * For assertions that ride the HID path (click_at / drag / scroll fallback).
 * That path shares one cursor and one focus with whoever is using the machine,
 * so a human moving the mouse mid-run makes the click land elsewhere. That is a
 * real property of the product, not a defect, and a red test would be a lie —
 * report it as skipped, with the helper's own interference message as evidence.
 */
export function checkHid(name, cond, result, extra = "") {
  // the op either reported interference in its result, or was refused outright
  const interference =
    result?.interference ||
    (/interference_aborted/.test(result?.error || "") ? result.error : null);
  if (!cond && interference) {
    console.log(`SKIP ${name}  — 人在用机器，HID 路径让位：${String(interference).slice(0, 90)}`);
    skipped++;
    return;
  }
  check(name, cond, extra);
}
/// Record an environment-dependent step that did not happen, without pretending
/// it passed and without blaming the product for it.
export function skipHid(name) {
  console.log(`SKIP ${name}`);
  skipped++;
}
export function skips() {
  return skipped;
}
export function failures() {
  return failed;
}
