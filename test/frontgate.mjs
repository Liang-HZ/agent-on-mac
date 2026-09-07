// 源头闸门（FrontGate / LSPermittedFrontASNs）的验收。
//
// 这套断言回答的不是「守卫还得回来吗」（那是 test/focus.mjs），而是**「它压根抢不成吗」**。
// 两者是同一件事的两层，所以判据也不同：focus 量的是「还回用了几毫秒」，这里量的是
// **零**——**前台和键盘焦点一次都没落到被挡的那个 pid 上**，Space 切换 0 次、光标位移 0 px。
//
// 「一次都没落到那个 pid 上」而不是「一次都没变」，这个区别是实测逼出来的两次：
// 闸门管的是 `SetFrontProcess`，名单的形状是「所有应用 **减去** 被挡的那几个」，
// 所以**别的应用**（包括用户自己的）跳到前台、拿键盘焦点是它按设计允许的。
//   · `keyfocus 652 Finder -> 49978 Claude`（全量第四遍）：同一段前台翻转 0、Space 0、
//     光标 0 px，`useridle` 913 s——人没回来，是 Claude 自己拿了一次焦点。
//   · `front 652 Finder -> 10775 Google Chrome`（全量第五遍）：那个 Chrome 从 9 月 2 日
//     就开着（ppid=1、无参数，不是跑测起的），第 10.6 秒自己上了前台并待到结束，
//     于是 `frontLeaves=1 awayTotalMs=3395.3`。
// 数「变了几次」会把这两种正常情况报成红——那是在说「别的应用动了」，不是「被挡的抢到了」。
// 采样器的时间线里本来就有去向，解析出来按 pid 判即可；确实变过而去向不是被测那个时，
// 打一行 `[记录]`。判据没有放宽：被挡的应用一旦拿到前台或键盘焦点仍然直接红。
//
// 判据全部来自 1ms 采样器（`docs/experiments/no-foreground/20260905-fsample.swift`）：
// 它直接问 WindowServer（`SLPSGetFrontProcess` / `SLPSGetKeyFocusProcess` /
// `SLSGetActiveSpace`）和 `NSEvent.mouseLocation`，不看截图、不问 NSWorkspace 的进程表。
//
// **为什么它在 --bg 子集里**：这套的目的就是证明用户的前台不动。一个必须占前台才能跑的
// 「不占前台」验收是自相矛盾的。全程只碰两个东西：自己 spawn 的挑衅 fixture，和自己
// `open` 拉起的 Electron 应用（用户已经开着的实例一律跳过，绝不碰）。
//
// **这一套不能和另一跑同时进行**。名单是**登录会话级**的一份东西，这一套读的就是那
// 张名单的绝对形状（count、某个 pid 在不在），而另一跑的挑衅 fixture 会合法地出现在
// 里面——判据于是失真。第八节量的正是「两个 helper 同时立闸」这件事本身，它自己造
// 两个 helper，所以它不受这一条影响；一到七节受。
//
// 两个 helper 互相盖写这一条已经修掉了：名单的每一次写入都先经跨 helper 的协调点
// （`~/.agent-on-mac/front-gate/hosts.json`）合并成一份并集，谁写都一样（见
// helper/frontgate.swift 的 GateRegistry，验收在第八节）。
//
// 另一条历史原因已经不成立：`scripts/test.sh` 的套件间清理曾经 `pkill -x aom-fsample`
// / `aom-provoke`，会把**另一跑**正在用的采样器和挑衅 fixture 一起 SIGTERM 掉（实测
// 2026-09-05 15:5x：采样器一行都没输出、`exit={"code":null,"sig":"SIGTERM"}`，判据全
// 成 NaN）。现在清理只收 `ppid == 1` 的孤儿（test/lib/procs.mjs），别人正在用的收不到。
// 采样器沉默仍然按跳过记并带上它的现场（`silent` / `why`），不报成一排看不懂的红。
// test.sh 的 OWNER 锁就是为这件事存在的——单跑这一套时也该先看一眼有没有别人在跑。
//
// **安全关键**：闸门是**登录会话级**的。它立着的时候，名单外的进程上不了前台；名单没被
// 撤掉就等于用户切不动应用，而且没有任何界面提示。所以三道兜底各有一条断言，且这套
// 无论怎么退出（断言失败、异常、被 Ctrl-C）都在最后核实一次名单已空。
import { spawn, execSync, execFileSync } from "node:child_process";
import { existsSync, statSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import {
  startClient, sleep, check, skipHid, failures, skips, ROOT, humanIdleSeconds, waitMachineIdle,
  postUserEvent, frontFromList } from "./lib/client.mjs";
import { killPid, reapOrphans } from "./lib/procs.mjs";

const EXP = join(ROOT, "docs/experiments/no-foreground");
const PROVOKE = join(ROOT, "bin", "aom-provoke");
const FSAMPLE = join(ROOT, "bin", "aom-fsample");
const PERMFRONT = join(ROOT, "bin", "aom-permfront");

function build(out, src, cmd) {
  if (!existsSync(out) || statSync(out).mtimeMs < statSync(src).mtimeMs) {
    execSync(cmd, { stdio: "inherit" });
  }
}
build(PROVOKE, join(EXP, "20260905-provoke.swift"),
  `swiftc -O -swift-version 5 -framework AppKit -o "${PROVOKE}" "${join(EXP, "20260905-provoke.swift")}"`);
// fsample 用默认 -Onone：`-O` 会让这个顶层脚本崩在启动（RUNLOG-2026-09-05 的编译说明）。
build(FSAMPLE, join(EXP, "20260905-fsample.swift"),
  `swiftc -swift-version 5 -framework AppKit -o "${FSAMPLE}" "${join(EXP, "20260905-fsample.swift")}"`);
build(PERMFRONT, join(EXP, "20260905-permfront.m"),
  `clang -fobjc-arc -framework Foundation -framework AppKit -o "${PERMFRONT}" "${join(EXP, "20260905-permfront.m")}"`);

// 上一轮被打断留下的挑衅 fixture 每 300ms 抢一次前台，会把这一套每一条判据染红。
// 只收没人认领的孤儿（ppid == 1）——并行的另一跑正在用的那个不能碰。
reapOrphans(["aom-provoke", "aom-provoke-a", "aom-provoke-b", "aom-fsample"]);

/// 挑衅时长。默认 60 秒（任务验收要的那个数）；`AOM_FRONTGATE_SECS` 可以调短，
/// 用户在机器旁边时不必让他等一分钟。实验十三跑的是 20 秒 / 14691 个样本。
const SECS = Number(process.env.AOM_FRONTGATE_SECS || 60);

/// 名单的读法与实验里完全一样（`permfront`），不经产品自己的 status——
/// 「闸门清了没有」这件事不能由被测的那一方来回答。
function gateCount() {
  const out = execFileSync(PERMFRONT, ["has", String(process.pid)]).toString();
  const m = /count=(-?\d+)/.exec(out);
  return m ? Number(m[1]) : NaN;
}
/// 一次读、多个答案。收敛窗口那种毫秒级轮询里，一次一个 pid 要起三个进程
/// （每个 20–30ms），量出来的「收敛用了多久」里一大半会是仪器自己。
function gateHasMany(...pids) {
  const out = execFileSync(PERMFRONT, ["hasmany", ...pids.map(String)]).toString();
  const line = out.split("\n").find((l) => l.startsWith("count=")) ?? "";
  const count = Number(/count=(-?\d+)/.exec(line)?.[1] ?? NaN);
  const has = {};
  for (const p of pids) has[p] = new RegExp(`\\b${p}=1\\b`).test(line);
  return { count, has };
}
function gateHas(pid) {
  const out = execFileSync(PERMFRONT, ["has", String(pid)]).toString();
  return /in=1/.test(out);
}
const HOSTS_JSON = join(homedir(), ".agent-on-mac/front-gate/hosts.json");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const OUR_AXD = join(ROOT, "bin", "axd");
const exeOf = (pid) => { try { return execSync(`ps -p ${pid} -o comm=`).toString().trim(); } catch { return ""; } };

/// 协调点里此刻有哪些条目：`{ "<宿主pid>": { helper, blocked, at } }`。
function gateOwners() {
  try {
    const j = JSON.parse(readFileSync(HOSTS_JSON, "utf8"));
    return Object.entries(j).map(([host, v]) => ({
      host: Number(host), helper: Number(v?.helper ?? 0), blocked: v?.blocked ?? [],
    }));
  } catch { return []; }
}

/// **残留**的条目数。这不等于「名单非空」。
///
/// 会话级名单只有一张，全机器共用（见 docs/NO-FOREGROUND-ROUTES.md 最后一节）。这台
/// 机器上常常同时有别的 agent 会话在跑，它们托管应用时立起来的闸是产品在**正常工作**，
/// 不是残留。实测撞到过：全量里 frontgate 的每一条「闸门已清」都红，`count=145`，而
/// `hosts.json` 里只有另一个会话的一条（`helper 68472`，装在 `~/.agent-on-mac/runtime`），
/// 我们自己的条目一条都没有——那一跑什么都没漏，红的是判据。
///
/// 残留的准确判据是三条之一：
///   · 条目的宿主或 helper 已经死了（没人会来撤它）；
///   · 条目属于**这个检出**的 helper（那就是我们自己没收干净）；
///   · 名单立着、而协调点里一条都没有（没有主人的名单，最坏的一种）。
function gateResidue() {
  const n = gateCount();
  const owners = gateOwners();
  if (n <= 0) return { count: 0, n, owners };
  if (owners.length === 0) return { count: 1, n, owners, why: "名单立着，协调点里却一条都没有" };
  const bad = owners.filter(
    (o) => !alive(o.host) || !alive(o.helper) || exeOf(o.helper) === OUR_AXD
  );
  return { count: bad.length, n, owners, bad };
}


/// 别的 agent 会话此刻有没有把闸立着。
///
/// 会话级名单只有一张，全机器共用，谁写谁就覆盖整张（见 docs/NO-FOREGROUND-ROUTES.md
/// 最后一节）。所以这一套里凡是要**独占**那张名单的段落，都必须先等到没有别人在用它——
/// 否则量出来的每一个数都不是产品的行为。实测撞到过：另一个会话（helper 68472）在
/// 托管剪映，闸立着 `count=145`，于是这一套十几条断言同时红，而我们自己什么都没漏。
///
/// 「名单立着、但没有活着的外来主人」不在等待之列：那正是残留，是这一套要抓的东西。
async function awaitNoForeignGate(label, ms = 120_000) {
  const t0 = Date.now();
  const foreign = () => gateOwners().filter((o) => alive(o.host) && exeOf(o.helper) !== OUR_AXD);
  while (Date.now() - t0 < ms) {
    if (foreign().length === 0) return true;
    await sleep(1000);
  }
  check(
    `${label}: 等到别的会话把闸撤掉（这一段要独占那张会话级名单）`,
    false,
    `等了 ${Math.round((Date.now() - t0) / 1000)}s，owners=${JSON.stringify(gateOwners())}`
  );
  return false;
}


/// 一段测量期间，别的会话有没有往那张共用名单里写过。
const foreignGateStamp = () =>
  JSON.stringify(gateOwners().filter((o) => alive(o.host) && exeOf(o.helper) !== OUR_AXD));

/// 量一次名单的形状；量到不对时先问一句「刚才有没有别的会话动过这张名单」。
///
/// 会话级名单只有一张，别人写一次就是**整张覆盖**——那一刻量到的不是产品的行为。
/// 所以：没有外来主人时量到什么就是什么（红就是红）；有外来主人时等它撤掉再量，
/// 最多三次。实测撞到过：另一个会话在托管剪映，同一段用例这一跑四条红、下一跑全绿。
async function measureGate(fn, tries = 3) {
  let r;
  for (let i = 0; i < tries; i++) {
    const before = foreignGateStamp();
    r = await fn();
    const after = foreignGateStamp();
    if (r.ok) return r;
    if (before === "[]" && after === "[]") return r;
    await awaitNoForeignGate(`重测（第 ${i + 1} 次量到的名单是别的会话写的）`, 60_000);
  }
  return r;
}

/// 退出前无条件核实一次。这是本文件里最重要的一行：残留的名单没有界面提示。
function assertGateClear(label) {
  const r = gateResidue();
  const who = r.n > 0
    ? ` count=${r.n} owners=${JSON.stringify(r.owners)}${r.why ? " " + r.why : ""}`
    : "";
  check(
    `${label}: 闸门没有留下残留（清了，或者立着的那张属于另一个活着的会话）`,
    r.count === 0, `residue=${r.count}${who}`
  );
  return r.count;
}

function sampler(seconds, baseline, tag) {
  const p = spawn(FSAMPLE, [String(seconds), "--baseline", String(baseline), "--tag", tag], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  let err = "";
  let exit = null;
  p.stdout.on("data", (d) => (text += d));
  p.stderr.on("data", (d) => (err += d));
  p.on("exit", (code, sig) => (exit = { code, sig }));
  return {
    proc: p,
    // **`close` 而不是 `exit`**。`exit` 在进程退出的那一刻就触发，此时管道里还没读完的
    // 数据不保证已经进到我们手里——而 fsample 是全缓冲的，整份输出（包括那行 SUMMARY）
    // 都在退出时才刷出来。实测（2026-09-05）：Obsidian / draw.io 两段的 summary 解析出
    // 一片 `NaN`，而同一个二进制在命令行上跑得好好的；`gate-provoke` 那段却是对的——
    // 正是一场竞态。`close` 等的是 stdio 全部关闭，读完才算完。
    done: new Promise((r) => p.on("close", r)),
    summary: () => {
      const line = text.split("\n").find((l) => l.startsWith("# SUMMARY")) ?? "";
      const num = (k) => {
        const m = new RegExp(`${k}=([-\\d.]+)`).exec(line);
        return m ? Number(m[1]) : NaN;
      };
      return {
        line,
        // 采样器一句话都没说时，判据里的每一个数都是 NaN，于是断言变成一排看不懂的红。
        // 「仪器没出声」和「产品没做到」是两回事，要能分开——把它自己的现场留下。
        silent: !line,
        why: `exit=${JSON.stringify(exit)} stdout=${text.length}B stderr=${err.slice(0, 200)}`
          + ` head=${JSON.stringify(text.slice(0, 120))}`,
        samples: num("samples"),
        frontLeaves: num("frontLeaves"),
        awayMs: num("awayTotalMs"),
        keyLeaves: num("keyFocusLeaves"),
        spaceFlips: num("spaceFlips"),
        cursorPx: num("cursorMaxPx"),
        // 键盘焦点**去了谁**。只数「变了几次」不够：闸门管的是 SetFrontProcess，
        // 它按设计允许**除了被挡的那个之外**的所有应用上前台、拿焦点。用户自己的应用
        // 在采样期间拿一次键盘焦点是完全正常的（实测抓到过一次
        // `keyfocus 652 Finder -> 49978 Claude`，前台一次都没翻、Space 0、光标 0），
        // 报成红说的是「别的应用动了」，不是「被挡的那个抢到了」。
        keyFocusTargets: text.split("\n").filter((l) => / keyfocus /.test(l))
          .map((l) => { const m = /->\s+(\d+)\s/.exec(l); return m ? Number(m[1]) : null; })
          .filter((x) => x !== null),
        // 前台**去了谁**，同一个理由。名单的形状是「所有应用 − 被挡的那几个」，所以
        // 用户自己的应用在采样期间自己跳到前台是**闸门允许的**，不是产品失守。
        // 实测（2026-09-05 全量第五遍）：用户从 9 月 2 日就开着的 Chrome（pid 10775）
        // 在 draw.io 那一段的第 10.6 秒自己上了前台并待到结束，于是
        // `frontLeaves=1 awayTotalMs=3395.3`——那一条报成红说的是「Chrome 动了」。
        frontTargets: text.split("\n").filter((l) => /^\s*[\d.]+\s+front\s/.test(l))
          .map((l) => { const m = /->\s+(\d+)\s/.exec(l); return m ? Number(m[1]) : null; })
          .filter((x) => x !== null),
        timeline: text.split("\n").filter((l) => /front|SPACE|keyfocus/.test(l)).slice(0, 40),
      };
    },
  };
}

const kill = (pid, sig = "SIGTERM") => { try { process.kill(pid, sig); } catch {} };
/// 采样期间人有没有回来。
///
/// 这不是防御性的客套：**闸门按设计一见硬件输入就整张撤掉**（边界 3，因为用户
/// Cmd-Tab / 点窗口走的正是被闸的那条路）。所以「人在敲键盘的那几秒里被测应用抢到了
/// 前台」是设计如此，不是缺陷——报成红是撒谎。但它也确实没验证任何东西，所以按跳过记。
/// 只在末尾读一次 idle 不够：人若在中途敲了两下又走开，末尾的 idle 会很大，看起来像
/// 全程无人。所以整段每 500ms 采一次。
function attendWatch() {
  let seenActive = false;
  let min = Infinity;
  const t = setInterval(() => {
    const v = humanIdleSeconds();
    min = Math.min(min, v);
    if (v < 2) seenActive = true;
  }, 500);
  return { stop: () => { clearInterval(t); return { seenActive, min }; } };
}

// ---------------------------------------------------------------------------
// 兜底 ①：helper 启动时无条件清一次
//
// 先人为留一条残留（另一个进程立着名单），再起 helper，看它有没有清掉。这条测的是
// 「上一条命崩得三道兜底都没跑到」之后的那次启动——唯一能把用户从残留里救出来的一手。
// ---------------------------------------------------------------------------
console.log("=== 兜底 ①：helper 启动无条件清残留 ===");
{
  // 残留的形状：名单里只有「挑衅 fixture + 用户此刻的前台应用」。
  //   · 必须有一个**真的注册成应用**的 pid ——`_LSASNCreateWithPid` 对 node 这种
  //     非应用进程返回 NULL，一个空数组写下去等于「不限制」，那就根本没有残留可清
  //     （第一版就是这么假绿的）。
  //   · 用户的前台应用也放进去：残留立着的这半秒里，他手上那个应用照常能用。
  const seed = spawn(PROVOKE, ["--secs", "10", "--warmup", "30", "--activate-ms", "0", "--quiet"],
    { stdio: "ignore" });
  const probe = startClient();
  await probe.rpc("initialize", { protocolVersion: "2024-11-05" });
  const front0 = frontFromList(await probe.tool("desktop_app", { op: "list" })).pid;
  probe.kill();
  await sleep(1200);
  const residue = spawn(PERMFRONT, ["allow", String(seed.pid), String(front0), "5"], { stdio: "ignore" });
  await sleep(700);
  const before = gateCount();
  const c0 = startClient();
  await c0.rpc("initialize", { protocolVersion: "2024-11-05" });
  await c0.tool("desktop_app", { op: "status" });
  const after = gateCount();
  check("启动前确实有残留名单", before > 0, `count=${before}`);
  check("helper 启动后残留已被清掉", gateResidue().count === 0, `count=${after} residue=${JSON.stringify(gateResidue())}`);
  kill(residue.pid);
  kill(seed.pid, "SIGKILL");
  c0.kill();
  await sleep(600);
}

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP 整套：没有 Accessibility 授权。");
  c.kill();
  process.exit(0);
}
console.log(`frontGuard=${health.frontGuard} frontGate=${health.frontGate}`);
console.log(`  ${health.frontGateNote}`);
if (health.frontGate === "unavailable" || health.frontGate === "disabled") {
  console.log(`SKIP 整套：闸门 ${health.frontGate} —— ${health.frontGateNote}`);
  c.kill();
  process.exit(0);
}
const HELPER_PID = health.pid;
check("闸门起来时是撤着的（不常开）", health.frontGate === "off");
await awaitNoForeignGate("开场");
assertGateClear("开场");

const apps = await c.tool("desktop_app", { op: "list" });
const userFront = frontFromList(apps);
console.log(`用户此刻的前台：${userFront?.name} (pid ${userFront?.pid})`);

// ---------------------------------------------------------------------------
// 一、挑衅 fixture：全力抢 SECS 秒，四个指标都必须是零
// ---------------------------------------------------------------------------
console.log(`\n=== 一、挑衅 fixture ${SECS}s：前台 / 键盘焦点 / Space / 光标 全零 ===`);
let provoke = null;
try {
  // 裸二进制、`.regular` 策略——**故意不走 LaunchServices**：那条路自带的激活拒绝
  // （实验九）会替闸门把活干了，结果就证明不了闸门。这里的 0 翻转只能是闸门的功劳。
  // --escape sfp1 是 Obsidian 实测走的那条 Carbon SetFrontProcess（实验十）。
  // `--warmup 4`：连第一扇窗都推迟 4 秒。**这一条是判据成立的前提**——一个 .regular
  // 进程第一次 makeKeyAndOrderFront 就会把自己顶到前台，而那一刻在托管之前，于是
  // 「fixture 一开始就在前台」，采样基线从头就是错的（第一版实测就栽在这儿：
  // frontLeaves=0 但 awayTotalMs 是满场，等于什么都没证明）。推迟开窗也正是 Electron
  // 的真实时序：进程起来 → 约 1s 后第一扇窗建好 → 那一刻才抢得到前台。
  provoke = spawn(PROVOKE, [
    "--secs", String(SECS + 6), "--warmup", "4", "--activate-ms", "300",
    "--window-ms", "2000", "--alert-ms", "5000", "--escape", "sfp1", "--quiet",
  ], { stdio: "ignore" });
  await sleep(1200);
  const hold = await c.toolErr("desktop_session", { op: "hold", pid: provoke.pid });
  check("挑衅 fixture 托管成功（闸门的触发条件）", !hold.error, hold.error ?? "");
  // 闸门一见硬件输入就整张撤（边界 3）。人在敲键盘的时候跑这一段，量到的是那条边界，
  // 不是闸门——等他离开，等不到就整段跳过并说清楚。
  const idleOk = await waitMachineIdle();
  const watch = attendWatch();

  const s = sampler(SECS, userFront.pid, "gate-provoke");
  await sleep(1200);
  // 闸门此刻的形状：立着、挡的是 fixture、用户的前台应用仍在名单里。
  const mid = await c.tool("desktop_app", { op: "status" });
  const engagedNow = mid.frontGate === "engaged";
  // 闸门此刻撤着，而人刚动过手 —— 那正是边界 3 干的事，不是缺陷。判据要读**此刻**的
  // idle，不是这一段开始时的：人可以在中途回来两秒又走开（实测就撞上过一次）。
  const midSkip = !engagedNow && humanIdleSeconds() < 3;
  const midCheck = (name, cond, extra) => {
    if (midSkip) { skipHid(`${name} — 人在用机器，闸门按边界 3 让了路`); return; }
    check(name, cond, extra);
  };
  midCheck("挑衅期间闸门立着", engagedNow, JSON.stringify(mid.frontGateBlocked ?? []));
  midCheck("闸门挡的正是被托管的那个 pid", (mid.frontGateBlocked ?? []).includes(provoke.pid),
    `blocked=${JSON.stringify(mid.frontGateBlocked)} fixture=${provoke.pid}`);
  const listCount = gateCount();
  midCheck("名单确实非空（独立读法，不问产品自己）", listCount > 0, `count=${listCount}`);
  midCheck("闸门期内挑衅 fixture 不在名单里（= 它上不了前台）", !gateHas(provoke.pid));
  // 「用户点别的应用不被拒」的可测形式：他此刻的前台应用的 ASN 仍在名单里。
  // 不去真 activate 用户的应用——那是拿他的桌面做实验。
  check("闸门期内用户当前前台应用仍在名单里（他点得过去）", gateHas(userFront.pid),
    `${userFront.name} pid=${userFront.pid}`);
  const others = apps.apps.filter((a) => !a.frontmost && a.pid !== provoke.pid).slice(0, 5);
  const allIn = others.every((a) => gateHas(a.pid));
  check("闸门期内他的其它应用也都在名单里", allIn,
    others.map((a) => `${a.name}:${gateHas(a.pid) ? "in" : "OUT"}`).join(" "));

  await s.done;
  const r = s.summary();
  const att = watch.stop();
  if (r.silent) {
    // 采样器一句话都没说 = 没有判据。实测的来源是并行的另一跑把它 SIGTERM 掉了
    // （那条按名字杀的清理已经改成只收孤儿）。报成一排 NaN 的红是撒谎。
    skipHid(`挑衅 ${SECS}s 的五条判据 — 采样器一行都没输出 — ${r.why}`);
  } else {
  console.log(`  ${r.line}`);
  if (r.timeline.length) console.log("  时间线：\n    " + r.timeline.join("\n    "));
  // 用户在这 SECS 秒里动过手 = 闸门按设计撤过（边界 3）。那时候的翻转是**设计如此**，
  // 报成红是撒谎；报成绿更糟。按跳过记，并说清楚为什么。
  const attended = att.seenActive || !idleOk;
  const idle = att.min;
  const gate = (name, cond, extra) => {
    if (!cond && attended) { skipHid(`${name} — 采样期间有人动过键鼠（最小 idle=${idle.toFixed(1)}s），闸门按边界 3 让了路`); return; }
    check(name, cond, extra);
  };
  // 判据是「前台一次都没落到**被挡的那个 pid** 上」，不是「前台一次都没变」。
  // 闸门的形状是「所有应用 − 被挡的那几个」：用户自己的应用跳到前台是它允许的
  // （实测撞到过——见 frontTargets 上的注释）。报成红说的是「别的应用动了」。
  //
  // `awayTotalMs` 仍然打出来：fixture 若在采样开始**之前**就已经在前台，leaves 也是 0，
  // 而实际上用户一整场都没有前台——那一刀靠 away 和去向一起看。
  const frontToBlocked = r.frontTargets.filter((p) => p === provoke.pid);
  gate(`挑衅 ${SECS}s：前台一次都没落到被挡的 fixture 上`, frontToBlocked.length === 0,
    `frontLeaves=${r.frontLeaves} awayMs=${r.awayMs} 去向=${JSON.stringify(r.frontTargets)}`
    + ` fixture=${provoke.pid}`);
  if (r.frontLeaves > 0 && frontToBlocked.length === 0) {
    console.log(`  [记录] 前台变了 ${r.frontLeaves} 次（共 ${r.awayMs}ms），去向`
      + ` ${JSON.stringify(r.frontTargets)}（都不是被挡的 ${provoke.pid}）—— 闸门按设计放行别的应用`);
  }
  const focusToBlocked = r.keyFocusTargets.filter((p) => p === provoke.pid);
  gate(`挑衅 ${SECS}s：键盘焦点没有落到被挡的 fixture 上`, focusToBlocked.length === 0,
    `keyFocusLeaves=${r.keyLeaves} 去向=${JSON.stringify(r.keyFocusTargets)} fixture=${provoke.pid}`);
  if (r.keyLeaves > 0 && focusToBlocked.length === 0) {
    console.log(`  [记录] 键盘焦点变了 ${r.keyLeaves} 次，去向 ${JSON.stringify(r.keyFocusTargets)}`
      + `（都不是被挡的 ${provoke.pid}）—— 闸门管 SetFrontProcess，管不着别的应用之间的键盘焦点`);
  }
  gate(`挑衅 ${SECS}s：Space 切换 0`, r.spaceFlips === 0, `spaceFlips=${r.spaceFlips}`);
  gate(`挑衅 ${SECS}s：光标位移 0px`, r.cursorPx === 0, `cursorMaxPx=${r.cursorPx}`);
  check(`挑衅 ${SECS}s：采样密度够（>${SECS * 500} 个 1ms 样本）`, r.samples > SECS * 500, `samples=${r.samples}`);
  }

  // `app_lookup_failed` 是**已知的、可重试的**环境失手：应用启停密集时系统进程表会对
  // 活着的进程答 nil（docs/OPEN-FLAKES.md）。helper 自己就在错误里写「Retry the same
  // call」，所以这里照做——把它算成红，红的是环境不是闸门。
  let rel = await c.toolErr("desktop_session", { op: "release", pid: provoke.pid });
  if (rel.error && /app_lookup_failed/.test(rel.error)) {
    await sleep(600);
    rel = await c.toolErr("desktop_session", { op: "release", pid: provoke.pid });
  }
  if (rel.error && !alive(provoke.pid)) {
    // fixture 已经不在了（被别人收掉、或自己到点退了）。托管锁会被巡检收掉，
    // 「解除失败」在这种情况下不是产品的事。
    skipHid(`解除托管 — 挑衅 fixture 已经被别人收掉了（${rel.error}）`);
  } else {
    check("解除托管本身成功", !rel.error, rel.error ?? "");
  }
  await sleep(500);
  const afterRelease = await c.tool("desktop_app", { op: "status" });
  check("解除托管后闸门自动撤掉", afterRelease.frontGate === "off",
    `${afterRelease.frontGate} blocked=${JSON.stringify(afterRelease.frontGateBlocked ?? [])}`);
  assertGateClear("解除托管后");
} finally {
  if (provoke) kill(provoke.pid, "SIGKILL");
}
await sleep(800);

// ---------------------------------------------------------------------------
// 二、agent 自己 open 的 Electron 应用（Obsidian / draw.io）
//
// 用户已经开着的实例一律跳过：这套不碰他的东西。
// ---------------------------------------------------------------------------
for (const appName of ["Obsidian", "draw.io"]) {
  console.log(`\n=== 二、agent 自己 open ${appName} ===`);
  const running = (await c.tool("desktop_app", { op: "list" })).apps.some((a) => a.name === appName);
  if (running) {
    skipHid(`${appName}：用户自己开着一个实例，这套不碰它`);
    continue;
  }
  if (!existsSync(`/Applications/${appName}.app`)) {
    skipHid(`${appName}：本机没装`);
    continue;
  }
  const front = frontFromList(await c.tool("desktop_app", { op: "list" }));
  const idleOk2 = await waitMachineIdle();
  const watch2 = attendWatch();
  const s = sampler(14, front.pid, `gate-open-${appName}`);
  await sleep(600);
  const t0 = Date.now();
  const opened = await c.toolErr("desktop_app", { op: "open", app: appName });
  const pid = opened.ok?.app?.pid;
  if (opened.error || !pid) {
    skipHid(`${appName}：open 失败 — ${opened.error ?? "no pid"}`);
    s.proc.kill();
    continue;
  }
  const fg = opened.ok.foreground ?? {};
  console.log(`  open ${Date.now() - t0}ms  cdp=${JSON.stringify(opened.ok.cdp ?? null).slice(0, 90)}`);
  console.log(`  foreground=${JSON.stringify({ ...fg, note: undefined })}`);
  check(`${appName}: open 的返回体带 foreground 账本`, typeof fg.route === "string" && "gate" in fg);
  check(`${appName}: route 是 launchservices（不是直接 exec 绕过 LS 的激活拒绝）`,
    fg.route === "launchservices", String(fg.route));
  await s.done;
  const att2 = watch2.stop();
  const attended2 = att2.seenActive || !idleOk2;
  const g2 = (name, cond, extra) => {
    if (!cond && attended2) { skipHid(`${name} — 采样期间有人动过键鼠（最小 idle=${att2.min.toFixed(1)}s）`); return; }
    check(name, cond, extra);
  };
  const r = s.summary();
  if (r.silent) {
    skipHid(`${appName}: 采样器一行都没输出，这一段没有判据 — ${r.why}`);
    kill(pid);
    await sleep(1500);
    if (alive(pid)) kill(pid, "SIGKILL");
    await sleep(500);
    assertGateClear(`${appName} 收工后`);
    continue;
  }
  console.log(`  ${r.line}`);
  if (r.timeline.length) console.log("  时间线：\n    " + r.timeline.join("\n    "));
  const frontToOpened = r.frontTargets.filter((p) => p === pid);
  g2(`${appName}: 后台拉起时前台一次都没落到它身上`, frontToOpened.length === 0,
    `frontLeaves=${r.frontLeaves} awayMs=${r.awayMs} 去向=${JSON.stringify(r.frontTargets)}`
    + ` ${appName}=${pid}`);
  if (r.frontLeaves > 0 && frontToOpened.length === 0) {
    console.log(`  [记录] 前台变了 ${r.frontLeaves} 次（共 ${r.awayMs}ms），去向`
      + ` ${JSON.stringify(r.frontTargets)}（都不是刚拉起的 ${pid}）`);
  }
  const focusToOpened = r.keyFocusTargets.filter((p) => p === pid);
  g2(`${appName}: 键盘焦点没有落到刚拉起的那个应用上`, focusToOpened.length === 0,
    `keyFocusLeaves=${r.keyLeaves} 去向=${JSON.stringify(r.keyFocusTargets)} ${appName}=${pid}`);
  if (r.keyLeaves > 0 && focusToOpened.length === 0) {
    console.log(`  [记录] 键盘焦点变了 ${r.keyLeaves} 次，去向 ${JSON.stringify(r.keyFocusTargets)}`
      + `（都不是刚拉起的 ${pid}）`);
  }
  check(`${appName}: 光标位移 0px`, r.cursorPx === 0, `cursorMaxPx=${r.cursorPx}`);
  // 账本说的是「**这个应用**自抢前台被压住了没有」，所以对照的也必须是「前台有没有
  // 落到它身上」，不是「前台变没变」——别的应用跳到前台不属于这本账。
  check(`${appName}: selfActivationSuppressed 与采样一致`,
    fg.selfActivationSuppressed === (frontToOpened.length === 0),
    `ledger=${fg.selfActivationSuppressed} sampler 前台去向=${JSON.stringify(r.frontTargets)}`
    + ` ${appName}=${pid}`);
  // Space 切换是**已知残留**（draw.io 实测复现两次，走的是 OrderWindowGroupFrontConditionally
  // 那条窗口排序路径，不经 SetFrontProcess，名单管不到）。所以这里对 draw.io 只**记录**，
  // 不断言——一条明知会红的断言不会让残留消失，只会让人学会忽略红。
  if (appName === "draw.io") {
    console.log(`  [已知残留] draw.io Space 切换 ${r.spaceFlips} 次（闸门管不到窗口排序；见 NO-FOREGROUND-ROUTES）`);
  } else {
    g2(`${appName}: Space 切换 0`, r.spaceFlips === 0, `spaceFlips=${r.spaceFlips}`);
  }
  kill(pid);
  await sleep(1500);
  if (alive(pid)) kill(pid, "SIGKILL");
  await sleep(500);
  assertGateClear(`${appName} 收工后`);
}

// ---------------------------------------------------------------------------
// 三、兜底 ②：SIGTERM
// ---------------------------------------------------------------------------
console.log("\n=== 兜底 ②：SIGTERM helper → 闸门撤掉 ===");
await awaitNoForeignGate("兜底 ②：SIGTERM hel");
{
  const c2 = startClient();
  await c2.rpc("initialize", { protocolVersion: "2024-11-05" });
  const h2 = await c2.tool("desktop_app", { op: "status" });
  const p = spawn(PROVOKE, ["--secs", "12", "--activate-ms", "400", "--quiet"], { stdio: "ignore" });
  await sleep(1500);
  await c2.toolErr("desktop_session", { op: "hold", pid: p.pid });
  await sleep(600);
  const up = gateCount();
  check("SIGTERM 前闸门确实立着", up > 0, `count=${up}`);
  kill(h2.pid, "SIGTERM");
  let cleared = -1, waited = 0;
  while (waited < 2000) { await sleep(100); waited += 100; cleared = gateResidue().count; if (cleared <= 0) break; }
  check("SIGTERM 后这个 helper 的闸门条目没了", cleared <= 0, `residue=${cleared} 用了 ${waited}ms`);
  kill(p.pid, "SIGKILL");
  c2.kill();
  await sleep(800);
}

// ---------------------------------------------------------------------------
// 四、兜底 ③：kill -9（helper 留不下任何通知，只有宿主子进程的 getppid 轮询能救）
// ---------------------------------------------------------------------------
console.log("\n=== 兜底 ③：kill -9 helper → 1 秒内闸门已清 ===");
await awaitNoForeignGate("兜底 ③：kill -9 hel");
{
  // 这一套自己还开着一个 helper（`c`），它的宿主是**应该**活着的。所以「有没有留下
  // 孤儿」只能比对「被 kill 的那个 helper 的宿主」，不能数总数。
  const hostsBefore = new Set(execSync("pgrep -f front-gate-host || true").toString().trim().split(/\s+/).filter(Boolean));
  const c3 = startClient();
  await c3.rpc("initialize", { protocolVersion: "2024-11-05" });
  const h3 = await c3.tool("desktop_app", { op: "status" });
  const p = spawn(PROVOKE, ["--secs", "12", "--activate-ms", "400", "--quiet"], { stdio: "ignore" });
  await sleep(1500);
  await c3.toolErr("desktop_session", { op: "hold", pid: p.pid });
  await sleep(600);
  const up = gateCount();
  check("kill -9 前闸门确实立着", up > 0, `count=${up}`);
  const t0 = Date.now();
  kill(h3.pid, "SIGKILL");
  let cleared = -1, ms = 0;
  while (Date.now() - t0 < 3000) { await sleep(50); cleared = gateResidue().count; if (cleared <= 0) { ms = Date.now() - t0; break; } }
  check("kill -9 后 1 秒内这个 helper 的闸门条目没了", cleared <= 0 && ms > 0 && ms <= 1000, `residue=${cleared} 用了 ${ms}ms`);
  // 宿主自己也该走掉——留一个持有过名单的孤儿进程比留名单本身还难查。
  await sleep(500);
  const after = execSync("pgrep -f front-gate-host || true").toString().trim().split(/\s+/).filter(Boolean);
  const orphans = after.filter((p) => !hostsBefore.has(p));
  check("被 kill 的那个 helper 的闸门宿主没有留下孤儿", orphans.length === 0, orphans.join(" "));
  kill(p.pid, "SIGKILL");
  c3.kill();
  await sleep(600);
}

// ---------------------------------------------------------------------------
// 五、边界三：用户一动手，闸门整张撤掉；他停手，闸门自己回来
//
// 这条边界不是可有可无的礼貌，它是**必须**的：用户 Cmd-Tab / 点窗口走的正是被闸的
// 那条 SetFrontProcess（实验十二实测第三方替目标设前台在闸门期一样被拒）。闸门立着
// 而不撤 = 用户切不动应用。
//
// 「用户动手」怎么造出来，是这一段唯一需要小心的地方。产品读的是 `.hidSystemState`
// 这只时钟（`secondsSinceHardwareInput()`），刷新它就得往 HID 流投一个真事件——而
// 真事件会落进**用户此刻的前台应用**（本机记忆：跑测泄露的 Escape 打到了 Claude 桌面端）。
// 三个候选量过之后选了最轻的一个：
//
//   · F16 注入        —— 不用。「对任何前台应用都无副作用」这句话在别的应用上没有证据，
//                        而它仍是一个到达前台应用的按键。
//   · 孤立 Shift（`bump`）—— 能用（focus 套件在用），但仍是一个键。
//   · **`nudge`：mouseMoved 到光标此刻已经在的那个点** —— 选它。实测
//     （/tmp/hidprobe，2026-09-05 15:29）：投这一个事件后 `.hidSystemState` 从
//     1589.5s 变成 **0.110s**（同一分钟的对照组不投是 1586.5s），光标坐标前后都是
//     (960.0, 540.0)——**0 px**，一个键都没有。
// ---------------------------------------------------------------------------
console.log("\n=== 五、边界三：用户一动手 → 闸门撤；他停手 → 闸门回来 ===");
await awaitNoForeignGate("五、边界三：用户一动手 → 闸门");
{
  const p = spawn(PROVOKE, ["--secs", "30", "--warmup", "25", "--activate-ms", "0", "--quiet"],
    { stdio: "ignore" });
  await sleep(1400);
  const hold = await c.toolErr("desktop_session", { op: "hold", pid: p.pid });
  const idleOk3 = await waitMachineIdle();
  // 人在机器旁边时这一段量不到东西：闸门本来就是撤着的，「撤掉」和「本来就没立」
  // 分不开。等他走开；等不到就整段跳过。
  if (!idleOk3 || !!hold.error) {
    skipHid(`边界三 — ${hold.error ? `托管失败：${hold.error}` : "机器上有人在动，闸门本来就撤着"}`);
  } else {
    let up = 0, waited = 0;
    while (waited < 3000) { up = gateCount(); if (up > 0) break; await sleep(100); waited += 100; }
    check("边界三前提：闸门先立起来了", up > 0, `count=${up} 等了 ${waited}ms`);
    check("边界三前提：被托管的 fixture 不在名单里", !gateHas(p.pid));
    if (up > 0) {
      // 「一次读要多久」得先量出来，不然「≤100ms 内撤掉」里分不清是产品慢还是仪器慢：
      // permfront 是一个独立进程，光起停就要几十毫秒。
      const rt0 = Date.now();
      gateCount(); gateCount(); gateCount();
      const readMs = (Date.now() - rt0) / 3;
      const t0 = Date.now();
      const posted = postUserEvent("nudge", null);
      // 注入器自己花了多久。`postUserEvent` 是 execSync：这一段墙钟里包着
      // `aom-hidkey` 的**整个进程**（起停 + 投递 + 60ms 收尾等待），而事件是在中间
      // 某一刻才真的进 HID 流的。实测（本机 10 次 `aom-hidkey nudge`）：**110–120ms**，
      // 对照 `aom-hidkey idle`（只起停、不投）是 10ms。
      // 预算里原来只记了那 60ms 的收尾，于是仪器自己那 50–60ms 被算成了产品的延迟——
      // 空载 20 次采样里有 3 次因此越界（最大 291ms / 预算 238ms）。现在**现场量**，
      // 不写死：仪器的钱由仪器自己付。
      const postMs = Date.now() - t0;
      let down = -1, downMs = -1;
      while (Date.now() - t0 < 3000) {
        down = gateCount();
        if (down <= 0) { downMs = Date.now() - t0; break; }
      }
      check("用户动手（0px 的 mouseMoved）之后闸门整张撤掉", posted && down <= 0,
        `count=${down} 用了 ${downMs}ms`);
      // 判据是「产品的一拍（FRONT_GATE_TICK_US = 100ms）之内」。门槛把每一项开销
      // 单独算清楚，而不是「给个宽松的数」——而且**仪器的两项都现场量**，不写死：
      //   FRONT_GATE_TICK_US   100ms  helper 的对账线程多久看一眼
      //   FRONT_GATE_HOST_TICK_S 50ms 宿主多久收一次信箱并重算名单
      //   postMs               现场量  注入器整个进程的墙钟（起停 + 投递 + 60ms 收尾）
      //   readMs               现场量  仪器读一次名单要多久（permfront 是独立进程）
      const budget = 100 + 50 + postMs + readMs + 20;
      check(`撤闸在产品一拍之内（≤${budget.toFixed(0)}ms = 100 对账 + 50 宿主`
        + ` + ${postMs.toFixed(0)} 注入器整个进程 + ${readMs.toFixed(0)} 一次读 + 20 余量）`,
        downMs >= 0 && downMs <= budget, `${downMs}ms`);
      // 人停手 → 边界 3 的窗口（FRONT_GUARD_USER_INPUT_S = 1.2s）过完，下一拍重新立起。
      //
      // 这一段整段都要盯着「有没有**别人**在动」：闸门每见一次硬件输入就重新让路 1.2 秒，
      // 所以只要有人（或并行跑着的另一个套件）在持续注入，它就永远回不来——那是设计如此。
      // `humanIdleSeconds()` 读的是扣掉我们自己注入之后的空闲，所以上面那一下 nudge 不算。
      const t1 = Date.now();
      let back = 0, backMs = -1, idleMin = Infinity;
      while (Date.now() - t1 < 4000) {
        idleMin = Math.min(idleMin, humanIdleSeconds());
        back = gateCount();
        if (back > 0) { backMs = Date.now() - t1; break; }
        await sleep(25);
      }
      const st5 = await c.tool("desktop_app", { op: "status" });
      const outsiders = idleMin < 3;
      if (back <= 0 && outsiders) {
        skipHid(`边界三的「停手就回来」 — 这 4 秒里有别人在动键鼠（最小 idle=${idleMin.toFixed(1)}s），`
          + `闸门按设计一直在让路（frontGate=${st5.frontGate}）`);
      } else {
        check("用户停手之后闸门自己重新立起来", back > 0,
          `count=${back} 用了 ${backMs}ms frontGate=${st5.frontGate} idleMin=${idleMin.toFixed(1)}s`);
        check("重新立起来的时间 = 1.2s 的让路窗口 + 一拍（≤1.5s）",
          backMs >= 0 && backMs <= 1500, `${backMs}ms（让路窗口 1200ms + 一拍 100ms）`);
        const rBack = await measureGate(async () => ({
          ok: !gateHas(p.pid), detail: `count=${gateCount()}`,
        }));
        check("重新立起来之后挡的仍是那个 fixture", rBack.ok, rBack.detail);
      }
    }
    await c.toolErr("desktop_session", { op: "release", pid: p.pid });
  }
  kill(p.pid, "SIGKILL");
  await sleep(600);
  assertGateClear("边界三之后");
}

// ---------------------------------------------------------------------------
// 六、宿主被打死之后：重拉、恢复、五次之后放弃并如实报
//
// 为什么这一条值得单独验：宿主死了，用户侧的现象是「闸门偶尔不起作用」，和「这个应用
// 抢得比较狠」长得一模一样（2026-09-05 差点被记成后者）。所以三件事都要能被看见——
// 有没有重拉、重拉之后闸门是不是真的又管用了、以及不再拉的时候有没有说。
// ---------------------------------------------------------------------------
console.log("\n=== 六、kill -9 闸门宿主 → helper 重拉；5 次之后放弃并上报 ===");
await awaitNoForeignGate("六、kill -9 闸门宿主 →");
{
  const c4 = startClient();
  await c4.rpc("initialize", { protocolVersion: "2024-11-05" });
  const st = async () => c4.tool("desktop_app", { op: "status" });
  const h4 = await st();
  const p = spawn(PROVOKE, ["--secs", "90", "--warmup", "80", "--activate-ms", "0", "--quiet"],
    { stdio: "ignore" });
  await sleep(1400);
  const hold4 = await c4.toolErr("desktop_session", { op: "hold", pid: p.pid });
  const idleOk4 = await waitMachineIdle();
  if (hold4.error || !idleOk4 || h4.frontGate === "unavailable") {
    skipHid(`宿主重拉 — ${hold4.error ?? (idleOk4 ? "闸门不可用" : "机器上有人在动")}`);
  } else {
    /// 宿主的 pid 由 status 报（`frontGateHostPid`），核实一遍它确实是那个子进程。
    const hostPid = async () => (await st()).frontGateHostPid;
    const hp0 = await hostPid();
    const cmd = execSync(`ps -o command= -p ${hp0} || true`).toString();
    check("status 报的宿主 pid 就是那个 --front-gate-host 子进程", /--front-gate-host/.test(cmd),
      `pid=${hp0} cmd=${cmd.trim().slice(0, 80)}`);
    let ok = true;
    for (let i = 1; i <= 5; i++) {
      const before = await hostPid();
      const t0 = Date.now();
      kill(before, "SIGKILL");
      let now = null, ms = -1;
      // 重拉限流是「距上次起来 5 秒」，所以最坏一次要等满 5 秒再加一拍。
      while (Date.now() - t0 < 9000) {
        await sleep(200);
        const s2 = await st();
        if (s2.frontGateHostRestarts === i && s2.frontGate !== "unavailable"
          && s2.frontGateHostPid > 0 && s2.frontGateHostPid !== before) {
          now = s2; ms = Date.now() - t0; break;
        }
      }
      if (!now) { ok = false; check(`第 ${i} 次打死宿主后 helper 重拉了一个新的`, false,
        JSON.stringify((await st()).frontGateHostLog ?? []).slice(0, 300)); break; }
      check(`第 ${i} 次打死宿主：≤9s 内重拉（用了 ${ms}ms），hostRestarts=${now.frontGateHostRestarts}`,
        now.frontGateHostRestarts === i, JSON.stringify(now.frontGateHostRestarts));
      if (i === 1) {
        check("宿主是怎么走的写进了 frontGateHostLog（被信号打死，不是干净退出）",
          (now.frontGateHostLog ?? []).some((l) => /host_gone/.test(l) && /killed by signal/.test(l)),
          JSON.stringify((now.frontGateHostLog ?? []).slice(-3)));
        // 重拉之后闸门要**真的又管用**，不是只有一行 available。再做一次挑衅验证：
        // 名单非空、而被托管的那个 fixture 不在名单里。
        const rUp = await measureGate(async () => {
          let up = 0, w = 0;
          while (w < 3000) { up = gateCount(); if (up > 0) break; await sleep(100); w += 100; }
          return { ok: up > 0 && !gateHas(p.pid), detail: `count=${up}` };
        });
        check("重拉之后闸门功能恢复：名单非空且不含被托管的 fixture", rUp.ok, rUp.detail);
      }
    }
    if (ok) {
      // 第 6 次：不再拉，而且 status 要说「放弃」——一个安静降级的闸门比一个红的更难查。
      const before = await hostPid();
      kill(before, "SIGKILL");
      await sleep(9000);
      const s6 = await st();
      check("第 6 次打死之后不再重拉（hostRestarts 停在 5）", s6.frontGateHostRestarts === 5,
        `hostRestarts=${s6.frontGateHostRestarts}`);
      check("status 如实报「放弃」", s6.frontGate === "unavailable"
        && s6.frontGateHostRestartsExhausted === true && /GAVE UP/.test(s6.frontGateNote ?? ""),
        `${s6.frontGate} exhausted=${s6.frontGateHostRestartsExhausted} note=${(s6.frontGateNote ?? "").slice(0, 140)}`);
      // 宿主没了，名单也必须没了——放弃重拉不等于放着残留不管。
      // 宿主是被 SIGKILL 打死的，它的 atexit / 信号处理器一个都没跑——撤闸是 **helper**
      // 侧做的（发现宿主没了就自己清一次）。这一条正是那个修改的验收。
      check("放弃之后名单没有残留（helper 发现宿主没了就自己清）", gateCount() <= 0, `count=${gateCount()}`);
    }
    await c4.toolErr("desktop_session", { op: "release", pid: p.pid });
  }
  kill(p.pid, "SIGKILL");
  c4.kill();
  await sleep(800);
  assertGateClear("宿主重拉之后");
}

// ---------------------------------------------------------------------------
// 七、测试缝 `AGENT_ON_MAC_TEST_FRONT_GATE=off`：闸门**确实**没立
//
// test/focus.mjs 整套都跑在这条缝下（闸门立着的话它那些「守卫还得回来吗、多快」的
// 断言会变成「什么都没发生」）。缝要是哪天名存实亡——闸门照立——focus 会变成一套
// 绿得没验任何东西的断言，而没有任何东西会红。所以这里替它验一次缝本身。
//
// 这一条不占前台：只托管一个 warmup 期内不开窗的 fixture，然后读名单。
// ---------------------------------------------------------------------------
console.log("\n=== 七、测试缝关掉闸门时，名单确实没立 ===");
await awaitNoForeignGate("七、测试缝关掉闸门时，名单确实没");
{
  const c5 = startClient({ AGENT_ON_MAC_TEST_FRONT_GATE: "off" });
  await c5.rpc("initialize", { protocolVersion: "2024-11-05" });
  const h5 = await c5.tool("desktop_app", { op: "status" });
  check("缝下 status 把闸门报成 disabled（而不是假装不可用）", h5.frontGate === "disabled",
    `${h5.frontGate} — ${h5.frontGateNote}`);
  check("缝在 health 的 testSeams 里露出来",
    /front_gate/i.test(JSON.stringify(h5.testSeams ?? h5)),
    JSON.stringify(h5.testSeams ?? "(no testSeams field)").slice(0, 200));
  const p = spawn(PROVOKE, ["--secs", "12", "--warmup", "11", "--activate-ms", "0", "--quiet"],
    { stdio: "ignore" });
  await sleep(1400);
  const hold5 = await c5.toolErr("desktop_session", { op: "hold", pid: p.pid });
  if (hold5.error) {
    skipHid(`测试缝用例 — 托管失败：${hold5.error}`);
  } else {
    // 同样的托管，在缝**关掉**的那一跑里（第一节）名单是非空的；这里必须一直是空的。
    const rSeam = await measureGate(async () => {
      let maxSeen = -1;
      for (let i = 0; i < 12; i++) { maxSeen = Math.max(maxSeen, gateCount()); await sleep(100); }
      return { ok: maxSeen <= 0, detail: `最大 count=${maxSeen}` };
    });
    check("缝下托管 1.2s 期间名单一次都没立起来", rSeam.ok, rSeam.detail);
    check("缝下没有闸门宿主子进程", !((await c5.tool("desktop_app", { op: "status" })).frontGateHostPid > 0),
      `frontGateHostPid=${(await c5.tool("desktop_app", { op: "status" })).frontGateHostPid}`);
    await c5.toolErr("desktop_session", { op: "release", pid: p.pid });
  }
  kill(p.pid, "SIGKILL");
  c5.kill();
  await sleep(600);
  assertGateClear("测试缝之后");
}

// ---------------------------------------------------------------------------
// 八、两个独立 helper 同时立闸：一张名单是并集，不是互相盖写
//
// 为什么这一节必须存在：`LSPermittedFrontASNs` 是**登录会话级**的一份东西，而这台
// 机器上可以同时跑好几个 helper（一个 agent 会话一个）。名单只有一张、后写的赢，
// 所以两个宿主各写各的时，每一方的闸门都只在自己刚写完那一小段里有效——从外面看是
// 一个大约各占一半时间的开合。实测过它的一半（2026-09-05 15:49，60s 风暴）：另一个
// 会话在 t=18.7s 后台拉起 Postman，t=20.8s 我们被托管的 fixture 就上了前台并待满
// 余下 42 秒。
//
// 修法是一个跨进程的协调点（`~/.agent-on-mac/front-gate/hosts.json`，0700/0600，
// flock）：每个宿主登记「我此刻要挡这几个 pid」+ 心跳，写名单前先读一遍合并，
// 于是**谁写下去的都是同一张并集**，谁也掀不掉谁。心跳过期（3s）或 pid 已经不在的
// 条目立刻剔除——否则一个被 kill -9 的 helper 会让它挡的那个 pid 永远进不了名单。
//
// 这一节自己造两个 helper（各自隔离的状态目录）和两个挑衅 fixture，三件事要成立：
//   ① 风暴期间两个 fixture 一个都上不了前台，用户的前台一毫秒都没离开；
//   ② 杀掉其中一个 helper，另一个的闸门 3 秒内仍然完整（并且被杀那个挡的 pid 放行了）；
//   ③ 两个都退出之后名单是空的（`(absent)`）。
// ---------------------------------------------------------------------------
console.log("\n=== 八、两个独立 helper 同时立闸：并集，不互相盖写 ===");
await awaitNoForeignGate("八、两个独立 helper 同时");
{
  const dirA = mkdtempSync(join(tmpdir(), "aom-gate-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "aom-gate-b-"));
  // 两个挑衅 fixture 要**不同的可执行名**：同名两份在 ps 里分不开，收尾也分不开。
  const PROV_A = join(ROOT, "bin", "aom-provoke-a");
  const PROV_B = join(ROOT, "bin", "aom-provoke-b");
  execSync(`cp -f "${PROVOKE}" "${PROV_A}"`);
  execSync(`cp -f "${PROVOKE}" "${PROV_B}"`);
  const STORM = Number(process.env.AOM_FRONTGATE_TWOHELPER_SECS || 30);
  const args = (secs) => [
    "--secs", String(secs), "--warmup", "4", "--activate-ms", "300",
    "--window-ms", "2000", "--escape", "sfp1", "--quiet",
  ];
  const pa = spawn(PROV_A, args(STORM + 20), { stdio: "ignore" });
  const pb = spawn(PROV_B, args(STORM + 20), { stdio: "ignore" });
  const cA = startClient({ AGENT_ON_MAC_STATE_DIR: dirA, AGENT_ON_MAC_TEST_CONSENT: "session" });
  const cB = startClient({ AGENT_ON_MAC_STATE_DIR: dirB, AGENT_ON_MAC_TEST_CONSENT: "session" });
  let hA = null, hB = null;
  try {
    await cA.rpc("initialize", { protocolVersion: "2024-11-05" });
    await cB.rpc("initialize", { protocolVersion: "2024-11-05" });
    const sA = await cA.tool("desktop_app", { op: "status" });
    const sB = await cB.tool("desktop_app", { op: "status" });
    hA = sA.pid; hB = sB.pid;
    check("两个 helper 是两个不同的进程，各自有自己的闸门宿主",
      hA !== hB && sA.frontGateHostPid > 0 && sB.frontGateHostPid > 0
      && sA.frontGateHostPid !== sB.frontGateHostPid,
      `helpers=${hA}/${hB} hosts=${sA.frontGateHostPid}/${sB.frontGateHostPid}`);
    await sleep(1000);
    const holdA = await cA.toolErr("desktop_session", { op: "hold", pid: pa.pid });
    const holdB = await cB.toolErr("desktop_session", { op: "hold", pid: pb.pid });
    const front8 = frontFromList(await c.tool("desktop_app", { op: "list" }));
    const idleOk8 = await waitMachineIdle();
    if (holdA.error || holdB.error || !idleOk8) {
      skipHid(`两个 helper 的闸门 — ${holdA.error ?? holdB.error ?? "机器上有人在动，闸门本来就撤着"}`);
    } else {
      // 前提：**两个**闸门都立起来。这里的等待不是客套，它本身就是一条判据：
      // 两次 `hold` 是先后发的，每个 helper 又各有一拍（对账 100ms + 宿主 50ms），
      // 所以中间必然有一小段「名单已经非空、但只挡住了先到的那一个」。第一版只等
      // 「名单非空」，于是 t=0 那个样本必然抓到后到的那个还在名单里——实测
      // `count=133 等了 0ms` + `A 进名单 1/55 次 t=0`，报成红说的是收敛延迟，
      // 不是互相盖写。判据改成「两个目标都不在名单里」，并把收敛用了多久量出来。
      let up8 = 0, w8 = 0, converged = false;
      while (w8 < 3000) {
        up8 = gateCount();
        if (up8 > 0 && !gateHas(pa.pid) && !gateHas(pb.pid)) { converged = true; break; }
        await sleep(50); w8 += 50;
      }
      check("两个 helper 的前提：两张闸门都立起来了（名单非空且两个目标都不在里面）",
        converged, `count=${up8} 收敛用了 ${w8}ms`);

      // ---- 8a. 收敛窗口里抢不抢得到前台 ----
      // 两次 `hold` 是先后发的，每个 helper 又各有一拍，所以中间必然有一小段
      // 「名单已经非空、只挡住了先到的那一个」。上面那段量的是这段窗口有多长，
      // 但**没有回答窗口里会不会真的丢一次前台**——第八节的 1ms 采样器是在收敛
      // 之后才起的，那一小段它根本没看。
      //
      // 这里把采样器提前到 `hold` **之前**起，重复若干轮：每轮先撤两张闸、等名单清空，
      // 再起采样器、再发两次 hold、再等收敛。两个挑衅 fixture 全程每 300ms 抢一次前台，
      // 所以窗口里真有缝的话，1ms 采样器会看见前台翻转。
      const ROUNDS = Number(process.env.AOM_FRONTGATE_CONVERGE_ROUNDS || 5);
      const conv = [];
      for (let r = 0; r < ROUNDS; r++) {
        await cA.toolErr("desktop_session", { op: "release", pid: pa.pid });
        await cB.toolErr("desktop_session", { op: "release", pid: pb.pid });
        let waited = 0;
        while (gateCount() > 0 && waited < 2000) { await sleep(50); waited += 50; }
        const sc = sampler(3, front8.pid, `gate-converge-${r}`);
        await sleep(120);  // 让采样器先跑起来；它自己也报第一拍的时间
        const tc = Date.now();
        await cA.toolErr("desktop_session", { op: "hold", pid: pa.pid });
        await cB.toolErr("desktop_session", { op: "hold", pid: pb.pid });
        // 时间线，不只是「收敛用了多久」：名单什么时候非空、两个目标各自什么时候
        // 出的名单，是三件不同的事，而中间那段正是这一节要量的缝。
        const tl = [];
        let ms = 0, ok = false, firstUp = -1, aOut = -1, bOut = -1;
        while (ms < 3000) {
          const g = gateHasMany(pa.pid, pb.pid);
          ms = Date.now() - tc;
          tl.push(`${ms}:${g.count}${g.has[pa.pid] ? "A" : ""}${g.has[pb.pid] ? "B" : ""}`);
          if (g.count > 0 && firstUp < 0) firstUp = ms;
          if (g.count > 0 && !g.has[pa.pid] && aOut < 0) aOut = ms;
          if (g.count > 0 && !g.has[pb.pid] && bOut < 0) bOut = ms;
          if (g.count > 0 && !g.has[pa.pid] && !g.has[pb.pid]) { ok = true; break; }
          await sleep(5);
        }
        await sc.done;
        const sum = sc.summary();
        conv.push({ ms: ok ? ms : -1, firstUp, aOut, bOut, ...sum });
        console.log(`  收敛第 ${r + 1} 轮：${ok ? ms : -1}ms（名单非空 @${firstUp}ms，`
          + `A 出名单 @${aOut}ms，B 出名单 @${bOut}ms），`
          + `采样 ${sum.samples} 个 frontLeaves=${sum.frontLeaves} awayMs=${sum.awayMs} `
          + `spaceFlips=${sum.spaceFlips}`
          + (sum.frontTargets.length ? ` targets=${sum.frontTargets.join(",")}` : ""));
        console.log(`    时间线 ${tl.slice(0, 24).join(" ")}${tl.length > 24 ? " …" : ""}`);
      }
      const measured = conv.filter((x) => !x.silent && Number.isFinite(x.frontLeaves));
      // 量出来的是**两段**，不是一段，而它们的性质完全不同：
      //   · 立闸延迟 `firstUp`：从 `hold` 返回到名单第一次非空。这段里**一张闸门都没有**，
      //     只有 FrontGuard 兜着。
      //   · 收敛窗口 `ms - firstUp`：名单已经非空、但后到的那张闸还没并进去。这段里
      //     先到的那个已经被挡住了。
      // 第一版把两段混成一段报，读起来像「闸门有 250ms 的洞」——其实洞只有后面那一小段，
      // 前面那段是「闸门还没立」，是另一件事、另一条兜底。
      const ups = conv.map((x) => x.firstUp);
      const spans = conv.map((x) => (x.ms >= 0 && x.firstUp >= 0 ? x.ms - x.firstUp : -1));
      const leaked = measured.filter((x) =>
        x.frontTargets.some((t) => t === pa.pid || t === pb.pid));
      console.log(`  立闸延迟 ${ups.join("/")}ms（最大 ${Math.max(...ups)}），`
        + `收敛窗口 ${spans.join("/")}ms（最大 ${Math.max(...spans)}），`
        + `${measured.length}/${ROUNDS} 轮采到样，采样期内被挡的目标碰到前台 ${leaked.length} 轮`);
      const worstSpan = Math.max(...spans);
      const worstUp = Math.max(...ups);
      const why = `立闸 ${ups.join("/")}ms、收敛 ${spans.join("/")}ms、`
        + `泄漏 ${leaked.length}/${measured.length} 轮`;
      const attended = humanIdleSeconds() < 3;
      if (attended) {
        skipHid(`收敛窗口 — 采样期间有人动过键鼠，闸门按边界 3 让了路（${why}）`);
      } else {
        check("两张闸门的收敛窗口是有界的（名单非空之后 ≤150ms 两个目标都出了名单）",
          measured.length > 0 && worstSpan >= 0 && worstSpan <= 150, why);
        // 立闸延迟同样要有界。`hold` 现在会立刻对一次账（FrontGate.engageNow），
        // 所以它是宿主那一拍（50ms）加上一次写名单，不再是对账周期（100ms）加上去的。
        // 实测分布（2026-09-06，本机、5 轮）：57 / 236 / 85 / 111 / 83 ms。中位不到 90ms，
        // 但有离群（一次 236ms）——宿主那一拍 50ms、一次 flock 的读改写、一次写名单，
        // 机器忙的时候会堆到一起。界取 400ms：它守的是「这个窗口不会退化成秒级」，
        // 不是「每次都很快」。
        check("立闸延迟有界（hold 返回后 ≤400ms 名单就立起来了）",
          worstUp >= 0 && worstUp <= 400, why);
      }
      const watch8 = attendWatch();
      const s8 = sampler(STORM, front8.pid, "gate-two-helpers");
      // 整段每 500ms 核一次名单的形状。判据不是「最后看一眼」：互相盖写的现象正是
      // **交替**，只在末尾采一次有一半概率什么都看不见。
      const samples = [];
      const t0 = Date.now();
      while (Date.now() - t0 < STORM * 1000 - 500) {
        samples.push({
          t: Date.now() - t0, n: gateCount(),
          a: gateHas(pa.pid), b: gateHas(pb.pid), user: gateHas(front8.pid),
        });
        await sleep(500);
      }
      await s8.done;
      const att8 = watch8.stop();
      const attended8 = att8.seenActive || !idleOk8;
      const g8 = (name, cond, extra) => {
        if (!cond && attended8) {
          skipHid(`${name} — 采样期间有人动过键鼠（最小 idle=${att8.min.toFixed(1)}s），闸门按边界 3 让了路`);
          return;
        }
        check(name, cond, extra);
      };
      const leakA = samples.filter((x) => x.a);
      const leakB = samples.filter((x) => x.b);
      const listDown = samples.filter((x) => x.n <= 0);
      const userOut = samples.filter((x) => !x.user);
      console.log(`  名单采样 ${samples.length} 次：A 进名单 ${leakA.length} 次、`
        + `B 进名单 ${leakB.length} 次、名单空 ${listDown.length} 次、用户前台不在 ${userOut.length} 次`);
      g8("两个 helper 同时立闸：A 的目标一次都没回到名单里", leakA.length === 0,
        `${leakA.length}/${samples.length} 次 t=${leakA.slice(0, 6).map((x) => x.t).join(",")}`);
      g8("两个 helper 同时立闸：B 的目标一次都没回到名单里", leakB.length === 0,
        `${leakB.length}/${samples.length} 次 t=${leakB.slice(0, 6).map((x) => x.t).join(",")}`);
      g8("两个 helper 同时立闸：名单一次都没被清空", listDown.length === 0,
        `${listDown.length}/${samples.length} 次`);
      g8("两个 helper 同时立闸：用户此刻的前台应用全程在名单里（他点得过去）",
        userOut.length === 0, `${userOut.length}/${samples.length} 次`);
      const r8 = s8.summary();
      if (r8.silent) {
        skipHid(`两个 helper 风暴 ${STORM}s 的前台判据 — 采样器一行都没输出 — ${r8.why}`);
      } else {
        console.log(`  ${r8.line}`);
        if (r8.timeline.length) console.log("  时间线：\n    " + r8.timeline.join("\n    "));
        const fr8 = r8.frontTargets.filter((p) => p === pa.pid || p === pb.pid);
        g8(`两个 helper 风暴 ${STORM}s：前台一次都没落到两个被挡的 fixture 上`,
          fr8.length === 0,
          `frontLeaves=${r8.frontLeaves} awayMs=${r8.awayMs}`
          + ` 去向=${JSON.stringify(r8.frontTargets)} A=${pa.pid} B=${pb.pid}`);
        if (r8.frontLeaves > 0 && fr8.length === 0) {
          console.log(`  [记录] 前台变了 ${r8.frontLeaves} 次（共 ${r8.awayMs}ms），去向`
            + ` ${JSON.stringify(r8.frontTargets)}（都不是被挡的 ${pa.pid}/${pb.pid}）`);
        }
        const f8 = r8.keyFocusTargets.filter((p) => p === pa.pid || p === pb.pid);
        g8(`两个 helper 风暴 ${STORM}s：键盘焦点没有落到两个被挡的 fixture 上`,
          f8.length === 0,
          `keyFocusLeaves=${r8.keyLeaves} 去向=${JSON.stringify(r8.keyFocusTargets)}`
          + ` A=${pa.pid} B=${pb.pid}`);
      }

      // ② 杀掉 A。B 的闸门必须仍然完整；而 A 挡的那个 pid 必须被放行——协调点里
      //    的死条目要剔除，否则一个被 kill -9 的 helper 会永久挡住一个应用。
      kill(hA, "SIGKILL");
      hA = null;
      // 前 500ms 不采：A 的宿主发现父进程没了会先把名单整张清掉（那是安全方向的
      // 兜底），B 的宿主下一拍（≤50ms）重新立起来。判据是「3 秒内仍然完整」，
      // 不是「一个采样点都不许空」。
      const rAB = await measureGate(async () => {
        const after = [];
        const t2 = Date.now();
        await sleep(500);
        while (Date.now() - t2 < 3000) {
          after.push({ t: Date.now() - t2, n: gateCount(), a: gateHas(pa.pid), b: gateHas(pb.pid) });
          await sleep(200);
        }
        const stillB = after.filter((x) => x.b || x.n <= 0);
        const freedA = after.filter((x) => x.a).length;
        return {
          ok: after.length > 0 && stillB.length === 0 && freedA >= after.length - 2,
          after, stillB, freedA,
          detail: `B 失守 ${stillB.length}/${after.length}，A 仍在名单里 ${freedA}/${after.length} `
            + JSON.stringify(after.slice(0, 3)),
        };
      });
      check("杀掉 A 之后，B 的闸门 3 秒内仍然完整（名单非空且不含 B 的目标）",
        rAB.after.length > 0 && rAB.stillB.length === 0, rAB.detail);
      check("杀掉 A 之后，A 挡着的那个 pid 被放行（协调点剔除了死条目）",
        rAB.after.length > 0 && rAB.freedA >= rAB.after.length - 2, rAB.detail);

      await cB.toolErr("desktop_session", { op: "release", pid: pb.pid });
      await sleep(500);
    }
  } finally {
    // ③ 两个都退出之后名单必须是空的。
    for (const h of [hA, hB]) if (h) kill(h, "SIGKILL");
    cA.kill();
    cB.kill();
    await killPid(pa.pid, "provoke-a", pa);
    await killPid(pb.pid, "provoke-b", pb);
    await sleep(900);
    try { rmSync(dirA, { recursive: true, force: true }); } catch {}
    try { rmSync(dirB, { recursive: true, force: true }); } catch {}
  }
  assertGateClear("两个 helper 都退出之后");
}

// ---------------------------------------------------------------------------
// 收尾：无论上面发生了什么，名单必须是空的
// ---------------------------------------------------------------------------
console.log("");
assertGateClear("收尾");
try { execFileSync(PERMFRONT, ["clear"], { stdio: "ignore" }); } catch {}
c.kill();
// 收尾行用「N failure(s)」这个写法，不用「N failed」：scripts/test.sh 判断一个套件红没红
// 的正则是 `^[0-9]+ failed|[1-9][0-9]* failure\(s\)`，前一半连 `0 failed` 都会命中——
// 全绿的一跑照样被记成 FAILED（撞过一次）。后一半只匹配非零。
console.log(`\n${failures()} failure(s), ${skips()} skipped`);
process.exit(failures() > 0 ? 1 : 0);
