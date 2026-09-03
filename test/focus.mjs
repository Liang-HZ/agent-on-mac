// 被操作的应用自己抢前台时，谁说了算。
//
// 我们保证的是「agent 不抢你的前台」，但**应用自己会抢**：弹个窗、下载完了、
// 或者干脆自己调 activate。托管期间发生这件事，用户看到的就是"窗口自己跳到前面
// 来了"——正是托管 UI 存在的理由被绕过。
//
// 这套断言把边界钉死，因为这个功能唯一的风险就是越界：
//   · 没托管 → 一概不管（不是所有碰过的应用都归我们管）
//   · 用户自己切过去 → 绝不撤销（围栏不能变成牢笼）
//   · agent 自己要的激活 → 绝不撤销（是我们主动要的）
//   · 应用反复抢 → 打不过就停手，并如实上报（不做无限拉锯）
//   · 解除托管之后 → 立刻不管了
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  startClient, sleep, check, skipHid, failures, skips, ROOT, postUserEvent, waitMachineIdle,
  frontmostName,
} from "./lib/client.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}
// 在动任何东西之前记下你待在哪儿：fixture 一起来就会自己抢前台，那之后再问就晚了。
const realFront = (() => {
  try {
    return frontmostName();
  } catch {
    // 问不出来就**不还**。猜一个（比如 Finder）等于把人塞进一个他没在用的应用里，
    // 比不还更讨厌。
    return null;
  }
})();

try {
  execSync("pkill -f aom-fixture");
} catch {}
// 前台相关的断言必须让 fixture 真的能上前台：accessory 策略下它永远拿不到前台，
// 于是"点击落到遮罩上""按键被吞"这些全都测不到（takeover 用的是同一个开关）。
//
// 还需要第二个应用来扮演"用户待着的那个"。**不能拿用户自己的应用当替身**——
// 早先用的是 Finder，代价是跑一次测试就往人家桌面上弹一个 Finder 窗口，而他压根
// 没在用 Finder。第二个 fixture 顶这个角色：全程只碰我们自己的进程，跑完一起收掉。
const FIXTURE_B = join(ROOT, "bin", "aom-fixture-b");
execSync(`cp -f "${FIXTURE}" "${FIXTURE_B}"`);
const other = spawn(FIXTURE_B, [], {
  stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_REGULAR: "1" },
});
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_REGULAR: "1" },
});
await sleep(1500);

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const APP = { app: "aom-fixture" };
const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  other.kill();  // 替身也是我们起的：跳过路径漏掉它，它就活过这个套件
  c.kill();
  process.exit(0);
}
const front = async () =>
  (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name ?? "(none)";
/// 两个 fixture 都叫 fixture，所以"被托管的那个在不在前台"必须精确匹配，
/// 否则替身在前台也会被误判成"没还回去"。
const isFixtureFront = async () => {
  const f = await front();
  return /aom-fixture$/.test(f) || f === "aom-fixture";
};
const steal = (which = "Steal Front") =>
  c.tool("desktop_do", { ...APP, selector: `Button[name=${which}]` });
const holdStatus = async () =>
  (await c.tool("desktop_session", { op: "status" })).locks?.find((l) => /fixture/i.test(l.name));

// regular 模式的 fixture 启动时会自己上前台（它得能上前台，这套才测得成），
// 所以"用户待着的那个应用"这个角色交给第二个 fixture —— 全程只碰我们自己的进程。
//
// 收工还给 realFront，那是在起任何 fixture 之前记下的、你真正待着的地方。
const userApp = "aom-fixture-b";
await c.tool("desktop_app", { op: "activate", app: userApp });
await sleep(1200);
check(
  "前提：用户待在自己的应用里，被托管的那个不在前台",
  !(await isFixtureFront()),
  await front()
);

// ─────────────────────────────────── 1. 没托管：一概不管
await steal();
await sleep(1800);
const afterFree = await isFixtureFront();
check(
  "没托管时，应用自己抢前台我们不插手",
  afterFree === true,
  `frontmost = ${await front()}`
);
// 把前台还回去，后面的用例才有意义
await c.tool("desktop_app", { op: "activate", app: userApp });
await sleep(900);

// ─────────────────────────────────── 2. 托管中：撤销应用的自作主张
//
// 只有在**没人碰机器**的时候，这条断言才成立——因为"用户刚动过手就不跟他抢"是
// 这个功能明写的边界。人在场时它不还前台是对的，把那种情况判成失败，等于要求
// 功能违反自己的设计。（全量跑里真撞上过一次：那一刻有人在点，userBlocked 就记着。）
await c.tool("desktop_session", { op: "hold", ...APP, keyboard: false });
if (!(await waitMachineIdle())) {
  skipHid("前台归还用例 — 机器上有人在动，而「有人在动就不抢」正是这个功能的边界");
} else {
  const beforeHeld = await front();
  await steal();
  // 毫秒级守卫（frontGuard）可用时，还回实测 3–7ms：fixture 的抢在 +0.5s 左右发生，
  // 0.9s 后前台必须已经回到用户的应用。通知路径的旧还法要 +0.5s 才落地，这条会红——
  // 它断言的正是「快到用户察觉不到」，不只是「最终还回来了」。
  if (health.frontGuard === "available") {
    await sleep(900);
    const quick = await front();
    check(
      "毫秒级守卫：抢走后 0.9s 内前台已经回到用户的应用",
      quick === userApp,
      `${beforeHeld} -> ${quick}（应回到 ${userApp}）`
    );
    await sleep(1300);
  } else {
    await sleep(2200);
  }
  const afterHeld = await front();
  check(
    "托管期间，应用抢走的前台被还回来",
    afterHeld === userApp,
    `${beforeHeld} -> ${afterHeld}（应回到 ${userApp}）`
  );
  const st = await holdStatus();
  check(
    "托管状态里如实记着这件事发生过几次",
    (st?.focusRestored ?? 0) >= 1,
    JSON.stringify(st)
  );
}

// ─────────────────────────────────── 3. agent 自己要的激活不撤销
await c.tool("desktop_app", { op: "activate", ...APP });
await sleep(1600);
check(
  "agent 自己要的 activate 不会被自己撤销",
  await isFixtureFront(),
  `frontmost = ${await front()}`
);
await c.tool("desktop_app", { op: "activate", app: userApp });
await sleep(900);

// ─────────────────────────────────── 4. 用户刚动过手，就不跟用户较劲
if (await waitMachineIdle()) {
  // 顶一下"人刚动过"的时钟。用 bump（单独一个 Shift）而不是 `key 0`：后者会把一个
  // "0" 敲进当时的前台窗口，而这里根本不需要输入任何字符。
  const posted = postUserEvent("bump", null);
  if (posted) {
    await steal();
    await sleep(2000);
    check(
      "用户刚敲过键盘时，不撤销这次切换（宁可不管，也不跟人抢）",
      await isFixtureFront(),
      `frontmost = ${await front()}`
    );
    await c.tool("desktop_app", { op: "activate", app: userApp });
    await sleep(900);
  } else {
    skipHid("用户活动窗口用例 — 守卫拒绝了合成事件");
  }
} else {
  skipHid("用户活动窗口用例 — 机器上有人在动，测不准");
}

// ─────────────────────────────────── 5. 打不过就停手
// 同样只在没人碰机器时成立：一次都不还，自然也谈不上"还了三次才停手"。
if (!(await waitMachineIdle())) {
  skipHid("停手用例 — 机器上有人在动，此时本来就不该去抢");
} else {
  await steal("Steal Front Repeatedly");
  await sleep(6000);
  const fought = await holdStatus();
  check(
    "应用反复抢时，我们停手并说明，而不是无限拉锯",
    fought?.focusFightStopped === true,
    JSON.stringify(fought)
  );
}

// ─────────────────────────────────── 6. 解除托管之后立刻不管
await c.tool("desktop_session", { op: "release", ...APP });
await c.tool("desktop_app", { op: "activate", app: userApp });
await sleep(900);
await steal();
await sleep(1800);
check(
  "解除托管之后，应用抢前台又变回我们不管的事",
  await isFixtureFront(),
  `frontmost = ${await front()}`
);

// 收工把前台还给用户。这套必须占前台才测得成，但"必须占"不等于"占完就扔在那儿"——
// 让人跑完测试之后还得自己切回去，是最容易积累的那种烦躁。
try {
  if (realFront) {
    execSync(`osascript -e 'tell application "${realFront}" to activate' 2>/dev/null || true`);
  }
} catch {}

fixture.kill();
other.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
