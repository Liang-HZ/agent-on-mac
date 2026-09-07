// 2026-09-01 那一片红的**可控复现**，外加针对它的三道防线的验证。
//
// 那天的事实：跑 --bg 时 contention 偶发一条红；把代码 detach 回旧提交跑基线，
// 同一时段 13 个套件红，症状统一为
//   `no_windows: aom-fixture … exposes none of them`
// ——fixture 明明在跑，AX 侧却看不到它的窗口；几分钟后不改一行代码自愈。
//
// 这个套件的存在理由是：**没有复现的修复是一厢情愿**。所以每一条都先制造条件、
// 拿到"条件 → 症状"的因果，再验证修完之后症状变成了什么。
//
// 四组断言，分别对应四件事：
//
//   1. 机制（已复现）  主线程被堵住的应用 → 旧代码给出 no_windows 的结构性断言，
//                      新代码给出 ax_unresponsive 并说明是超时。
//   2. 环境快照（已复现）每一条这类红都必须自带当时的环境：锁屏否、前台是谁、
//                      有没有同名进程。
//   3. 同名进程（已复现）两个同名 fixture 同时在跑时，报错要说出来，不能让人去
//                      猜为什么断言落在了另一个进程的窗口上。
//   4. 锁屏（**未复现触发条件**）真锁屏会打断使用者，测试不许干这事。所以只用
//                      测试缝复现**处理**：sessionState() 报告锁屏时，报错必须
//                      把责任归给环境而不是应用。触发条件本身没有复现，对应的
//                      改动只能算防御性加固。
import { spawn, execSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, cpSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, ROOT } from "./lib/client.mjs";

function build(name, src) {
  const bin = join(ROOT, "bin", name);
  if (!existsSync(bin)) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${join(ROOT, src)}"`, {
      stdio: "inherit",
    });
  }
  return bin;
}
const WEDGED = build("aom-wedged", "test/fixture/wedged.swift");
const FIXTURE = build("aom-fixture", "test/fixture/FixtureApp.swift");

const spawned = [];
function launch(bin, args = []) {
  const p = spawn(bin, args, { stdio: "ignore" });
  spawned.push(p);
  return p;
}

/// 相对**墙钟**等到某一刻，而不是 sleep 一个猜出来的间隔。
///
/// 这条不是讲究，是踩过的：第一版用 `await sleep(2200)` 把"堵塞中的那次读"排在
/// 前一次读之后，而前一次读要花多久取决于机器，结果那次读落到了堵塞窗口外面，
/// 拿回一个漂亮的成功——一个什么都没测到的绿。复现套件给出假绿比给出假红更糟，
/// 因为没人会去查一条绿。堵塞窗口开得很宽，查询锚在窗口正中，两头都留足余量。
async function at(t0, ms) {
  while (Date.now() - t0 < ms) await sleep(200);
}
function killAll() {
  for (const p of spawned) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
}

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
if (!(await c.tool("desktop_app", { op: "status" })).axTrusted) {
  console.log("SKIP: Accessibility not granted");
  c.kill();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 1. 机制复现：主线程堵住 → AX 三个窗口属性超时 → 从前变成 no_windows
// ---------------------------------------------------------------------------
// 先确认它**本来读得到**。少了这一步，后面的"读不到"可能只是应用还没起来，
// 因果就不成立——这正是那天最初把嫌疑指向代码的原因。
// 正常活 8 秒，然后把主线程堵 30 秒：堵塞窗口 t=8s..38s。
const T0 = Date.now();
const wedged = launch(WEDGED, ["8", "30"]);
await at(T0, 2000);
const healthy = await c
  .tool("desktop_query", { app: "aom-wedged", scope: "app", max: 20 })
  .catch((e) => ({ error: String(e) }));
check(
  "前提：没堵住的时候，这个应用是读得到的",
  !healthy.error && (healthy.nodes || []).length > 0,
  JSON.stringify({ nodes: (healthy.nodes || []).length, err: healthy.error }).slice(0, 200)
);

// 现在主线程被 Thread.sleep 堵住。窗口还在屏幕上（WindowServer 自己维护，不需要
// 应用配合），AX 一个字都问不出来。t=14s 提问，答案大约 t=26s 回来——两头离
// 8s/38s 这两个边界都还有六秒以上，机器再抖也落不出去。
await at(T0, 14000);
const wedgedRead = await c
  .tool("desktop_query", { app: "aom-wedged", scope: "app", max: 20 })
  .catch((e) => ({ error: String(e) }));

// 复现成立的判据：这一次**必须**失败。失败不了就说明这个套件没测到东西，
// 后面所有断言都是空转——所以先钉住这一条。
check(
  "复现：主线程堵住时，这个读一定失败（否则下面全是空转）",
  !!wedgedRead.error,
  JSON.stringify(wedgedRead).slice(0, 200)
);
// 这就是修复的核心：同一个条件，从前抛的是关于应用怎么造的结构性断言
// （no_windows: … exposes none of them），现在抛的是关于这次读的事实。
check(
  "修复：超时报成 ax_unresponsive，不再报成 no_windows",
  /ax_unresponsive/.test(wedgedRead.error || "") &&
    !/exposes none of them/.test(wedgedRead.error || ""),
  (wedgedRead.error || "").slice(0, 300)
);
check(
  "修复：报错说出是哪个错误码，以及它会自己好",
  /CannotComplete|did not answer/.test(wedgedRead.error || "") &&
    /FAILED READ/.test(wedgedRead.error || ""),
  (wedgedRead.error || "").slice(0, 300)
);

// ---------------------------------------------------------------------------
// 2. 环境快照：这类红必须自带当时的环境
// ---------------------------------------------------------------------------
check(
  "自解释：报错带上当时的环境快照（锁屏否 / 前台是谁）",
  /environment at the time/.test(wedgedRead.error || "") &&
    /screen locked:/.test(wedgedRead.error || "") &&
    /frontmost:/.test(wedgedRead.error || ""),
  (wedgedRead.error || "").slice(0, 300)
);

// 堵塞结束后应该自己恢复——"几分钟后自愈"那一格，也钉住它确实是暂时的。
await at(T0, 42000);
const recovered = await c
  .tool("desktop_query", { app: "aom-wedged", scope: "app", max: 20 })
  .catch((e) => ({ error: String(e) }));
check(
  "复现：堵塞结束后不改一行代码就自己好了（和当天一样）",
  !recovered.error && (recovered.nodes || []).length > 0,
  JSON.stringify({ nodes: (recovered.nodes || []).length, err: recovered.error }).slice(0, 200)
);
wedged.kill("SIGKILL");
await sleep(500);

// ---------------------------------------------------------------------------
// 3. 同名进程：两个 aom-fixture 同时在跑
// ---------------------------------------------------------------------------
// 两个测试运行同时进行时的真实形状：同名、同坐标，按名字解析只会拿到其中一个，
// 而断言关心的窗口属于另一个。从前的报错对此只字不提。
//
// 用一份复制到别处的可执行文件来造第二个：进程名一样，路径不一样——正是两个
// 检出各自跑测试时的样子。
const ALT_DIR = join(ROOT, "bin", "altcheckout", "bin");
mkdirSync(ALT_DIR, { recursive: true });
const ALT_WEDGED = join(ALT_DIR, "aom-wedged");
cpSync(WEDGED, ALT_WEDGED);
execSync(`chmod +x "${ALT_WEDGED}"`);

// 两个都堵住：这样报错路径一定会走到，而快照里两个 pid 都得在。
// 堵塞窗口 t=4s..40s，t=8s 提问——同样锚在墙钟上。
const T1 = Date.now();
const twinA = launch(WEDGED, ["4", "36"]);
const twinB = launch(ALT_WEDGED, ["4", "36"]);
await at(T1, 8000);
const twinRead = await c
  .tool("desktop_query", { app: "aom-wedged", scope: "app", max: 20 })
  .catch((e) => ({ error: String(e) }));
check(
  "复现：两个同名 fixture 同时在跑时，报错点名说出来",
  /LIVE PROCESSES SHARE THIS NAME/.test(twinRead.error || ""),
  (twinRead.error || "").slice(0, 400)
);
twinA.kill("SIGKILL");
twinB.kill("SIGKILL");
await sleep(500);
rmSync(join(ROOT, "bin", "altcheckout"), { recursive: true, force: true });

// ---------------------------------------------------------------------------
// 4. 锁屏：只复现处理，不复现触发条件
// ---------------------------------------------------------------------------
// 真锁屏会把机器从使用者手里拿走，测试不许干这事。所以这里用测试缝让
// sessionState() 按锁屏时的样子作答——链条上唯一落在本仓库代码里的那一段。
// 触发条件（真的锁屏）没有复现，因此这一条只证明"处理是对的"，不证明"根因已修"。
const locked = startClient({ AGENT_ON_MAC_TEST_SEAM_SESSION: "locked" });
await locked.rpc("initialize", { protocolVersion: "2024-11-05" });
const health = await locked.tool("desktop_app", { op: "status" });
check(
  "锁屏（测试缝）：health 说环境不可用，并说明是哪一种",
  health.axUsable === false && /screen is locked/.test(health.axUnusableReason || ""),
  JSON.stringify({ axUsable: health.axUsable, why: health.axUnusableReason }).slice(0, 200)
);
check(
  "锁屏（测试缝）：health 标出测试缝开着，这一跑不会被当成真的",
  (health.testSeams || []).some((s) => /seam_session/.test(s)),
  JSON.stringify(health.testSeams)
);

// 光有测试缝还不够：要走到那条报错，读**本身**也得是空的。真锁屏时这两件事是同
// 一个原因造成的；这里把它们拼起来——用 blindwindows 的 `hidden` 档制造"窗口服务器
// 数得出、AX 里一个都没有"的空读，再让会话报告自己是锁着的。
const BLIND = build("aom-blindwindows", "test/fixture/blindwindows.swift");
const lockedFixture = launch(BLIND, ["hidden"]);
await sleep(1800);
const lockedRead = await locked
  .tool("desktop_query", { app: "aom-blindwindows", scope: "app", max: 20 })
  .catch((e) => ({ error: String(e) }));
check(
  "锁屏（测试缝）：读不到时把责任归给环境，明说不是这个应用的事",
  /ax_session_unavailable/.test(lockedRead.error || "") &&
    /NOT about/.test(lockedRead.error || ""),
  (lockedRead.error || "").slice(0, 300)
);
locked.kill();

// 对照，也是**顺序**的断言：同一个 fixture、同一个查询，没有测试缝时，报的仍然是
// no_windows —— 应用确实回答了，回答的就是"我没有窗口"，那句结构性断言这时才站得住。
// 少了这一条，上面那条绿只说明报错变了，不说明它变得更准；而"先怪环境、再怪信道、
// 最后才怪应用"这个顺序，正是这次修复的全部内容。
const plainRead = await c
  .tool("desktop_query", { app: "aom-blindwindows", scope: "app", max: 20 })
  .catch((e) => ({ error: String(e) }));
check(
  "对照：环境正常时，真正的 no_windows 还是照常报（没有把有用的诊断一起改没）",
  /no_windows/.test(plainRead.error || "") &&
    /exposes none of them/.test(plainRead.error || ""),
  (plainRead.error || "").slice(0, 300)
);
check(
  "自解释：连 no_windows 也带上了环境快照",
  /environment at the time/.test(plainRead.error || ""),
  (plainRead.error || "").slice(0, 300)
);
lockedFixture.kill("SIGKILL");
await sleep(500);

// 最后一条对照：一个正常的 fixture，正常读得到。缺了它，上面所有的红都可能只是
// 因为这台机器此刻根本读不了任何东西。
const control = launch(FIXTURE, []);
await sleep(1800);
const controlRead = await c
  .tool("desktop_query", { app: "aom-fixture", scope: "app", max: 20 })
  .catch((e) => ({ error: String(e) }));
check(
  "对照：正常 fixture 正常读得到（否则上面的红全部不作数）",
  !controlRead.error && (controlRead.nodes || []).length > 0,
  JSON.stringify({ nodes: (controlRead.nodes || []).length, err: controlRead.error }).slice(0, 200)
);
control.kill("SIGKILL");

// ---------------------------------------------------------------------------
// 5. 进程表失手：触发条件已复现，缝只是让它变成确定的
// ---------------------------------------------------------------------------
// `NSRunningApplication(processIdentifier:)` 读的是 NSWorkspace 那份通知驱动的进程
// 表。应用启停密集时，它会对一个**活得好好的**进程返回 nil —— 实测：一个全程存活的
// fixture 在启停风暴里被问 1436 次，23 次查不到（isTerminated 一次都没为真，失手的是
// 查表本身），同一时刻 kill(pid,0) 每次都说进程在。
//
// 那个 nil 曾被读成"应用没了"，两个后果都在同一场风暴里量到过：托管锁被摘掉（一次
// 之后就再也不回来，320 次检查里 295 次锁是空的），以及 ref 查找报 app_gone —— 一句
// "这个应用已经不在运行"送给一个就在屏幕上的窗口。跑测里的样子是几条换着套件出现
// 的红，查了很久。
//
// 撞上真触发器要几十秒风暴等一次，进不了套件；这条缝把那一刻变成确定的。
const blind = startClient({ AGENT_ON_MAC_TEST_SEAM_WORKSPACE_BLIND: "1" });
await blind.rpc("initialize", { protocolVersion: "2024-11-05" });
const blindHealth = await blind.tool("desktop_app", { op: "status" });
check(
  "进程表失手（测试缝）：health 标出缝开着，这一跑不会被当成真的",
  (blindHealth.testSeams || []).some((x) => /seam_workspace_blind/.test(x)),
  JSON.stringify(blindHealth.testSeams)
);
const blindFixture = launch(FIXTURE, []);
await sleep(1800);
await blind.tool("desktop_session", { op: "hold", app: "aom-fixture", keyboard: true });
const blindRef = (await blind.tool("desktop_query", { app: "aom-fixture", scope: "app", max: 5 }))
  .nodes?.[0]?.ref;
await sleep(2000); // reaper 每 0.4s 跑一次，这里给它五次机会
const stillLocked = await blind.tool("desktop_session", { op: "status" });
check(
  "进程表失手时，活着的应用不掉锁（掉了就是遮罩和键盘阻断一起无声消失）",
  (stillLocked.locks || []).length === 1,
  JSON.stringify(stillLocked.locks)
);
const blindLook = await blind
  .toolErr("desktop_do", { ref: blindRef, op: "read" });
check(
  "进程表失手时，ref 不会被判成 app_gone（应用就在屏幕上）",
  !/app_gone/.test(blindLook.error || ""),
  (blindLook.error || "ok").slice(0, 160)
);
// 反向那一半，必须同样成立：应用真的没了，锁就得摘掉。少了这条，"别摘锁"可以
// 用"永远不摘"来满足，而孤儿遮罩配一个还活着的键盘拦截比原来的毛病更糟。
blindFixture.kill("SIGKILL");
// 定睡取样会红在机器忙的时候：收割器每 0.4s 跑一次，但它要先等进程真的被内核回收，
// 而 SIGKILL 之后那一步不是同步的。**轮询到位再取样**，到不了才红——和 continuity 里
// 那条锁恢复断言同一个教训（定睡 2800ms 撞到过一次「其实回来了，只是晚了」）。
let afterExit = await blind.tool("desktop_session", { op: "status" });
{
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && (afterExit.locks || []).length > 0) {
    await sleep(250);
    afterExit = await blind.tool("desktop_session", { op: "status" });
  }
}
check(
  "应用真的退出时，锁照样被摘掉（缝只蒙住进程表，没蒙住内核）",
  (afterExit.locks || []).length === 0,
  JSON.stringify(afterExit.locks)
);
blind.kill();

// ---------------------------------------------------------------------------
// 6. 「进程在，但还没跑 NSApplication」和「进程表抖动」不是一件事
// ---------------------------------------------------------------------------
// 上面第 5 条是**真抖动**：应用注册过，查表这一刻失手，重试就好。矩阵里撞到的是
// 另一件长得一模一样的事：fixture 刚 exec、卡在同名实例守卫里，NSApplication 一行
// 都还没跑。那时连续 5 次调用全部答 `app_lookup_failed`，而那句话写着「transient，
// 重试即可」——把调用方引上一条走不通的路，直到第 6 次变成「no running application」。
//
// 判据是量出来的（2026-09-05）：还没跑 NSApplication 的活进程，对
// AXUIElementCreateApplication 的一次 AXRole 读稳定答 -25204 kAXErrorCannotComplete；
// 真抖动那一类的 AX 侧是通的。
{
  const first = launch(FIXTURE, []);
  await sleep(1800);
  const second = launch(FIXTURE, []);  // 同名守卫会让它停在 NSApplication 之前
  await sleep(300);
  const r = await c.toolErr("desktop_query", { pid: second.pid, max: 5 });
  check(
    "还没跑起 NSApplication 的进程报 app_not_ready，不再冒充可重试的进程表抖动",
    /app_not_ready/.test(r.error || "") && !/app_lookup_failed/.test(r.error || ""),
    (r.error || JSON.stringify(r)).slice(0, 220)
  );
  check(
    "…而且文案说清了该等（不是叫人紧着重试）",
    /has not started its NSApplication|will not fix it/.test(r.error || ""),
    (r.error || "").slice(0, 240)
  );
  second.kill("SIGKILL");
  first.kill("SIGKILL");
  await sleep(400);
}

killAll();
c.kill();
console.log(failures() ? `\n${failures()} FAILED` : "\nall green");
process.exit(failures() ? 1 : 0);
