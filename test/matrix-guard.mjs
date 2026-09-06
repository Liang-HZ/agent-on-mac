// 前台守卫的单独一张小表：矩阵里「挑衅开着」那两轮只回答了「动作还能不能做」，
// 没回答「守卫还得回来吗、多快、什么时候停手」。这里用同一个 AppKit fixture 问三个问题：
//
//   A  托管 + **抢一次**            —— 守卫应当把前台还给用户，量它用了多少毫秒
//   B  托管 + **每 300ms 抢一次**   —— 守卫按设计「10 秒抢 5 次就停手并上报」，
//                                     所以这里量的是它**什么时候放手**、有没有说
//   C  不托管 + 抢一次              —— 守卫按设计不管这个应用，前台应当留在它那儿
//                                     （对照组：没有它，A 的「还回来了」不成立）
//
// 判据全部来自 1ms 采样器（bin/aom-mx-sampler）的时间线，不看截图、不猜。
// 结果写 test/results/matrix-guard-<date>.json，docs/MATRIX.md 会把它接进去。
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync, mkdirSync, writeFileSync, openSync } from "node:fs";
import { join } from "node:path";
import {
  startClient, sleep, ROOT, check, failures, skipHid, skips, humanIdleSeconds,
} from "./lib/client.mjs";

const RESULTS = join(ROOT, "test", "results");
mkdirSync(RESULTS, { recursive: true });
const SAMPLER = join(ROOT, "bin", "aom-mx-sampler");
const FIXTURE = join(ROOT, "bin", "aom-mx-appkit");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(join(ROOT, "test/fixture/appkit/MXAppKit.swift")).mtimeMs) {
  execSync(`bash "${join(ROOT, "test/fixture/appkit/build.sh")}"`, { stdio: "inherit" });
}
if (!existsSync(SAMPLER)) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${SAMPLER}" "${join(ROOT, "test/fixture/mxsampler.swift")}"`, { stdio: "inherit" });
}

function sampler(seconds) {
  const p = spawn(SAMPLER, [String(seconds)], { stdio: ["ignore", "pipe", "inherit"] });
  let text = "";
  p.stdout.on("data", (d) => (text += d));
  return {
    proc: p,
    // `close` 而不是 `exit`：`exit` 触发时管道里可能还有没读完的数据（采样器是全缓冲的，
    // 整份时间线都在退出时才刷出来）。见 test/frontgate.mjs 里同一处的实测注释。
    done: new Promise((r) => p.on("close", r)),
    lines: () => text.split("\n").filter(Boolean),
  };
}
/// 时间线 → 「离开基线之后过了多久回来」。回不来就是 null。
function restores(lines) {
  const start = lines.find((l) => l.startsWith("START"))?.split(/\s+/);
  const basePid = Number(start?.[2]);
  const evs = lines.filter((l) => l.startsWith("F ")).map((l) => {
    const p = l.split(/\s+/);
    return { t: Number(p[1]), pid: Number(p[2]), name: p.slice(3).join(" ") };
  });
  const out = [];
  let awaySince = null;
  for (const e of evs) {
    if (e.pid !== basePid && awaySince === null) awaySince = e;
    else if (e.pid === basePid && awaySince !== null) {
      out.push({ who: awaySince.name, awayMs: e.t - awaySince.t });
      awaySince = null;
    }
  }
  return { basePid, baseName: start?.[3], restores: out, stillAway: awaySince?.name ?? null, flips: evs.length };
}

const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "session" });
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP 整轮：没有 Accessibility 授权。");
  c.kill();
  process.exit(0);
}
console.log(`frontGuard=${JSON.stringify(health.frontGuard)}`);

/// 「fixture 在挑衅风暴里偶发无痕自退」（三次里两次，没有崩溃报告）。2026-09-05 查清了，
/// 两条都不是产品缺陷，都是这个 harness 自己造的，而**「无痕」这一半是这一行造的**：
/// fixture 原来是 `stdio: "ignore"`，它自己留的那句话谁也收不到。
///
///   ① **同名实例互撞**。fixture 开头就有 `exitIfAnotherInstanceIsRunning()`：机器上已经
///      有一个同路径的实例时，它等 4 秒，然后 `exit(3)`。这条路**没有信号、没有崩溃报告**，
///      正是「不是崩溃、是 exit」那个签名。实测抓到（15:44:54 pid 75205）：
///      `FIXTURE_ALREADY_RUNNING aom-mx-appkit pid(s) 74922` 之后 `ATEXIT`。
///      来源是上一跑留下的孤儿——所以开跑前要收孤儿（见下面 reapOrphans）。
///   ② **进程组被一并打死**。fixture 和跑测的 node 在同一个进程组里，谁往这个组发信号
///      （`timeout` 到点、Ctrl-C、外面的 harness 收工）都会连它一起打。SIGKILL 收不到、
///      atexit 不跑、没有 `.ips`——同一个「无痕」签名。实测抓到（pid 74922 只有 START
///      一行，此后 helper 侧 `lock dropped … why=reaper pidAlive=false`）。
///
/// 所以这里做三件事：stderr 收进文件、开跑前收孤儿、每个 case 之前确认它还活着。
let fixture = null;
const T = { pid: 0 };
/// fixture 的 stderr **不能丢**。原来是 `stdio: "ignore"`，于是它自己走的时候留下的
/// 那一行（`applicationShouldTerminate` / `SIGNAL n` / `ATEXIT`，见
/// test/fixture/appkit/MXAppKit.swift 的 ExitTrace）谁也看不见——「偶发无痕自退」里的
/// 「无痕」有一半是这个 ignore 造的。
const FIXTURE_LOG = join(RESULTS, `matrix-guard-fixture-${new Date().toISOString().slice(0, 10)}.log`);
const fixtureLogFd = openSync(FIXTURE_LOG, "a");

/// 收孤儿：上一跑（被 Ctrl-C / timeout / 进程组信号打断的那种）留下的同名 fixture 会让
/// 这一跑新起的那个 `exit(3)`。只收 **ppid == 1** 的——那一定是没人认领的；正在被别的
/// 套件用着的实例有活着的父进程，绝不碰（本机记忆：跑测清理误杀过隔壁 worktree 的 fixture）。
function reapOrphans() {
  let out = "";
  try { out = execSync("pgrep -x aom-mx-appkit || true").toString(); } catch {}
  const pids = out.trim().split(/\s+/).filter(Boolean).map(Number);
  const orphans = [], owned = [];
  for (const pid of pids) {
    let ppid = -1;
    try { ppid = Number(execSync(`ps -o ppid= -p ${pid}`).toString().trim()); } catch { continue; }
    (ppid === 1 ? orphans : owned).push(pid);
  }
  for (const pid of orphans) { try { process.kill(pid, "SIGKILL"); } catch {} }
  if (orphans.length) console.log(`收掉上一跑留下的孤儿 fixture：${orphans.join(" ")}`);
  if (owned.length) {
    console.log(`注意：机器上还有别人在用的 aom-mx-appkit（${owned.join(" ")}），`
      + "不动它；本跑新起的实例会撞名并 exit(3)。");
  }
  return { orphans, owned };
}
reapOrphans();

async function ensureFixture() {
  if (fixture) { try { process.kill(fixture.pid, 0); return; } catch {} }
  fixture = spawn(FIXTURE, [], { stdio: ["ignore", fixtureLogFd, fixtureLogFd] });
  T.pid = fixture.pid;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    if (!(await c.toolErr("desktop_query", { ...T, max: 5 })).error) return;
    // 它已经退了 = 撞名（`exit(3)`）或被谁打死了。空等 12 秒再报一句「起不来」，
    // 会把一个有明确原因的失败讲成一个没有原因的失败。
    try { process.kill(fixture.pid, 0); } catch {
      throw new Error(
        `fixture ${fixture.pid} 起来就退了 — 多半是同名实例互撞（exit 3）。`
        + `它自己的说法在 ${FIXTURE_LOG}`);
    }
  }
  throw new Error("fixture 起不来");
}
/// 无论这一套怎么结束（断言失败、异常、Ctrl-C），fixture 都要收掉——留下的孤儿正是
/// 下一跑「无痕自退」的来源①。
function killFixture() { if (fixture) { try { process.kill(fixture.pid, "SIGKILL"); } catch {} } }
process.on("exit", killFixture);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => { killFixture(); process.exit(1); });
}

await ensureFixture();
const provokeRef = async () =>
  (await c.tool("desktop_query", { ...T, filter: { text: "MX Provoke" }, max: 2000 })).nodes[0]?.ref;
const toggle = async () => c.toolErr("desktop_do", { ref: await provokeRef() });

const out = {
  date: new Date().toISOString(), frontGuard: health.frontGuard,
  frontGate: health.frontGate, cases: {},
};

/// 谁在前台，问 **SkyLight**（`SLPSGetFrontProcess`），不问 `desktop_app {op:"list"}`。
///
/// 这是实测出来的（2026-09-05）：fixture 是 `.accessory` 策略，`NSWorkspace` 的
/// `frontmostApplication` 看不见它——同一刻采样器写着 `baseline=aom-mx-appkit`，而
/// `desktop_app list` 里没有任何一个应用 `frontmost=true`（前置读出来是 `(none)`）。
/// 于是「fixture 在不在前台」这个前置永远答「不在」，前置形同虚设。
/// 采样器的第一行 `START <t> <pid> <name>` 就是同一个 SkyLight 读数。
function frontNowSync() {
  const line = execSync(`"${SAMPLER}" 1`).toString().split("\n").find((l) => l.startsWith("START"));
  const p = line?.split(/\s+/);
  return p ? { pid: Number(p[2]), name: p.slice(3).join(" ") } : null;
}
/// 用户在这一套开始之前待在哪儿。**在起 fixture 之前**记：A / C 用例会让 fixture 上前台，
/// 那之后再问就问不到人真正待的地方了。
const userFront = frontNowSync();
console.log(`用户此刻的前台：${userFront?.name} (pid ${userFront?.pid})`);

/// B 用例的前置：**fixture 不能在前台**。
///
/// 闸门拒的是 `SetFrontProcess` 这个动作，不是「谁在前台」这个状态——一个在闸门立起来
/// 之前就已经占着前台的应用，闸门不会把它赶下来。而 B 的上一个用例（C：不托管 + 抢一次）
/// 按设计正好把 fixture 留在前台，于是 B 那一格量到的不是闸门（2026-09-05 的记录）。
///
/// 处理方式是把**用户原来的那个应用**还回去——这是还给用户，不是抢：目的地是他自己
/// 开场时待的地方，不是我们想要的地方。fixture 本来就不在前台时什么都不做。
async function ensureFixtureNotFront() {
  const f = frontNowSync();
  if (!f || f.pid !== fixture.pid) return { moved: false, front: f?.name ?? "(none)" };
  if (!userFront || userFront.pid === fixture.pid) {
    return { moved: false, front: f.name, note: "开场时问不到用户的前台，不动" };
  }
  await c.toolErr("desktop_app", { op: "activate", pid: userFront.pid });
  for (let i = 0; i < 8; i++) {
    await sleep(200);
    const now = frontNowSync();
    if (now && now.pid !== fixture.pid) return { moved: true, front: now.name };
  }
  return { moved: false, front: frontNowSync()?.name ?? "(none)", note: "还不回去" };
}

/// B 的风暴跑多久。默认 60 秒（任务验收要的那个数）；短一点用 AOM_GUARD_STORM_SECS。
const STORM_SECS = Number(process.env.AOM_GUARD_STORM_SECS || 60);

async function runCase(id, note, { hold, storm }) {
  console.log(`\n=== ${id} — ${note} ===`);
  await ensureFixture();
  let pre = null;
  if (storm) {
    pre = await ensureFixtureNotFront();
    console.log(`  前置（fixture 不在前台）：${JSON.stringify(pre)}`);
  }
  if (hold) console.log("  hold:", JSON.stringify((await c.toolErr("desktop_session", { op: "hold", ...T })).ok || "失败").slice(0, 120));
  const stormMs = STORM_SECS * 1000;
  const s = sampler(storm ? STORM_SECS + 3 : 7);
  await sleep(400);
  await toggle();                       // 打开挑衅
  // 风暴期间有没有硬件输入。**必须记**：闸门按设计一见硬件输入就整张撤掉（边界 3，
  // 因为用户 Cmd-Tab / 点窗口走的正是被闸的那条路），撤着的那 1.2 秒里 fixture 抢得到
  // 前台，守卫也按同一条边界不还——那是设计如此，不是缺陷。实测撞到过一次
  // （2026-09-05 15:40 那跑：8.8s 抢到、962ms 后才还回，962ms 正是 1.2s 让路窗口的形状，
  // 而毫秒级守卫的还回是 3–7ms）。这台机器上并行跑着别的套件，它们会注入 HID 事件。
  let humanMin = Infinity, humanSeen = false;
  const watch = storm
    ? setInterval(() => {
        const v = humanIdleSeconds();
        humanMin = Math.min(humanMin, v);
        if (v < 3) humanSeen = true;
      }, 500)
    : null;
  if (!storm) {
    // 抢一次就收手：开 500ms 足够触发第一次 activate，然后关掉
    await sleep(500);
    await toggle();
  } else {
    await sleep(stormMs);
  }
  if (watch) clearInterval(watch);
  const status = await c.toolErr("desktop_session", { op: "status" });
  let alive = true;
  try { process.kill(fixture.pid, 0); } catch { alive = false; }
  await s.done;
  if (storm && alive) await toggle();   // 关掉挑衅
  if (hold && alive) await c.toolErr("desktop_session", { op: "release", ...T });
  const r = restores(s.lines());
  // 「fixture 上过几次前台」和「前台一共翻了几次」不是一回事。闸门的主张是前者：
  // 别的应用（并行套件的 fixture、loginwindow、屏保）翻前台与它无关，把它们算进来
  // 会让这一格红在别人的动作上（2026-09-05 实测：一次 60s 风暴里 6 次翻转全是
  // `aom-cover` / `aom-mx-electron` / `loginwindow`，被测 fixture 一次都没上来）。
  const fixtureFronts = s.lines()
    .filter((l) => l.startsWith("F ") && Number(l.split(/\s+/)[2]) === fixture.pid).length;
  out.cases[id] = { note, hold: !!hold, storm: !!storm, pre, fixtureAliveAtEnd: alive,
    fixturePid: fixture.pid, fixtureFronts,
    humanInputSeen: humanSeen, humanIdleMin: humanMin === Infinity ? null : humanMin, ...r, sessionStatus: status.ok || status.error, sampler: s.lines() };
  console.log(`  基线=${r.baseName} 翻转=${r.flips} 还回=${JSON.stringify(r.restores)} 结束时仍在=${r.stillAway ?? "基线"}`);
  const st = JSON.stringify(status.ok || status.error);
  const gaveUp = /stop|gave|停手|放弃|grab/i.test(st);
  console.log(`  session status 里有没有「停手/上报」的话：${gaveUp ? "有" : "没有"} — ${st.slice(0, 260)}`);
  await sleep(1500);
}

await runCase("A_hold_single", "托管 + 抢一次：守卫应当还回来", { hold: true, storm: false });
await runCase("C_nohold_single", "不托管 + 抢一次：守卫不管，前台应当留在应用那儿", { hold: false, storm: false });
await runCase(
  "B_hold_storm", `托管 + 每 300ms 抢一次 ${STORM_SECS}s：闸门应当让它一次都抢不成`,
  { hold: true, storm: true });

// ── B 的断言 ────────────────────────────────────────────────────────────────
// 闸门可用时，风暴期间的正确结果是 **0 次翻转**，不是「还回了几次」。前置把 fixture
// 从前台挪开之后，这一格量的才是闸门本身。
{
  const b = out.cases.B_hold_storm;
  check("B 前置成立：风暴开始时 fixture 不在前台",
    b.pre && b.pre.front && !/aom-mx-appkit/.test(b.pre.front), JSON.stringify(b.pre));
  check(`B：fixture 活到风暴（${STORM_SECS}s）结束`, b.fixtureAliveAtEnd === true,
    `见 ${FIXTURE_LOG}`);
  if (health.frontGate === "off" || health.frontGate === "engaged") {
    if (b.fixtureFronts !== 0 && b.humanInputSeen) {
      skipHid(`B：风暴期间有硬件输入（最小 idle=${b.humanIdleMin?.toFixed(1)}s），`
        + `闸门按边界 3 让了路 — fixture 上前台 ${b.fixtureFronts} 次`);
    } else {
      check(`B：闸门下的 ${STORM_SECS}s 风暴，被托管的 fixture 一次都没上过前台`,
        b.fixtureFronts === 0,
        `fixtureFronts=${b.fixtureFronts} 总翻转=${b.flips}（别的应用的不算）`
        + ` restores=${JSON.stringify(b.restores)} idleMin=${b.humanIdleMin}`);
    }
  } else {
    skipHid(`B：闸门 ${health.frontGate}，量到的是守卫的还回而不是闸门（flips=${b.flips}）`);
  }
}

try { process.kill(fixture.pid, "SIGTERM"); } catch {}
const file = join(RESULTS, `matrix-guard-${out.date.slice(0, 10)}.json`);
writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`\n原始数据 → ${file}`);
console.log(`fixture 的 stderr → ${FIXTURE_LOG}`);
c.kill();
console.log(`\n${failures()} failure(s), ${skips()} skipped`);
process.exit(failures() > 0 ? 1 : 0);
