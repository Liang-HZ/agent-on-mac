// 跨进程接缝：自顶向下走不进去的子树，命中测试接回来。
//
// 这套断言钉四件事：
//   · 零扰动入口默认开启：接缝后面的按钮读得到、按得动，且结果标明是接上来的
//   · 可用性翻转时不缓存：内容被掏空立刻如实报堵住，装回来立刻接上——两个方向
//     的缓存都是错的（缓存「支持」会静默交出菜单栏，缓存「不支持」会白付降级代价）
//   · 堵住必须像堵住：seamsBlocked + 指路的 hint，不是一棵安静的空树
//   · 第②档（挪窗口）是显式索取的有副作用读取：挪完必须还原，前台必须不变
//
// 真正跨进程的部分（ownerPid 标注、闸门沿父进程链上溯到宿主）在单进程 fixture
// 里造不出来，只能在真实 Chromium 应用上手工验证——见 docs/DESIGN.md 的实测记录。
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  startClient, sleep, check, skipHid, failures, skips, ROOT, waitMachineIdle, frontmostName,
} from "./lib/client.mjs";

function ensureBuilt(binName, srcRel) {
  const bin = join(ROOT, "bin", binName);
  const src = join(ROOT, srcRel);
  if (!existsSync(bin) || statSync(bin).mtimeMs < statSync(src).mtimeMs) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${src}"`, {
      stdio: "inherit",
    });
  }
  return bin;
}
const FIXTURE = ensureBuilt("aom-seamfixture", "test/fixture/seam.swift");
// waitMachineIdle 走 aom-hidkey；新检出里它可能还没建
ensureBuilt("aom-hidkey", "test/fixture/hidkey.swift");
// 模拟"渲染进程"的子进程副本：另一个名字，ppid 指向 fixture 本体——托管锁沿
// 进程链上溯的断言（微信 / WeChatAppEx 的关系）用它来钉。
const CHILD = join(ROOT, "bin", "aom-seamchild");
execSync(`cp -f "${FIXTURE}" "${CHILD}"`);
try {
  execSync("pkill -f aom-seamfixture");
} catch {}
try {
  execSync("pkill -f aom-seamchild");
} catch {}
const fixture = spawn(FIXTURE, ["spawn", CHILD], { stdio: "ignore" });
await sleep(1800);

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const APP = { app: "aom-seamfixture" };
const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}

const behindOf = (q) => (q.nodes || []).find((n) => n.name === "Behind The Seam");
const textOf = (q) => JSON.stringify(q);

// ─────────────────────────────── 1. 零扰动入口默认开启
let q = await c.tool("desktop_query", APP);
const behind = behindOf(q);
check("接缝后面的按钮自顶向下读得到（命中测试自动接回）", !!behind, textOf(q).slice(0, 600));
const seamC = (q.containers || []).find((x) => x.seam === "hit_test");
check(
  "接上来的子树标明了来路（containers 里 seam: hit_test），不伪装成普通遍历",
  !!seamC,
  JSON.stringify(q.containers)
);

// ─────────────────────────────── 2. 接缝后面的东西按得动
if (behind) {
  await c.tool("desktop_do", { ref: behind.ref });
  await sleep(300);
  const after = await c.tool("desktop_query", APP);
  check(
    "按下去真的落在接缝后面的按钮上（fixture 自己作证）",
    textOf(after).includes("btn: behind-seam"),
    (after.texts || []).join(" | ")
  );
}

// ─────────────────────────────── 3. container 定位到接缝 ref
if (seamC) {
  const scoped = await c.tool("desktop_query", { ...APP, container: seamC.ref });
  check(
    "container 传接缝 ref 时只走接缝子树，照常进得去",
    !!behindOf(scoped),
    textOf(scoped).slice(0, 400)
  );
}

// ─────────────────────────────── 4. 可用性翻转，两个方向都不缓存
const frontDoor = (q.nodes || []).find((n) => n.name === "Front Door");
check("对照前提：接缝外的普通按钮也在", !!frontDoor, textOf(q).slice(0, 400));
if (frontDoor) {
  await c.tool("desktop_do", { ref: frontDoor.ref }); // 掏空接缝
  await sleep(400);
  const emptied = await c.tool("desktop_query", APP);
  check(
    "内容被掏空后立刻如实报堵住（没有缓存「支持」，也没有安静的空树）",
    !behindOf(emptied) && Array.isArray(emptied.seamsBlocked) && emptied.seamsBlocked.length > 0,
    textOf(emptied).slice(0, 600)
  );
  check(
    "堵住的报告说明了原因，且 hint 指路而不是下结论说「里面没东西」",
    (emptied.seamsBlocked?.[0]?.why || "").length > 0 && /reach/.test(emptied.hint || ""),
    JSON.stringify({ blocked: emptied.seamsBlocked, hint: emptied.hint })
  );
  await c.tool("desktop_do", { ref: frontDoor.ref }); // 装回来
  await sleep(400);
  const restored = await c.tool("desktop_query", APP);
  check(
    "内容装回来立刻接上（没有缓存「不支持」）",
    !!behindOf(restored),
    textOf(restored).slice(0, 400)
  );
}

// ─────────────────────────────── 5. 托管锁沿进程链上溯
// 接缝后面的元素属于渲染进程，ref 登记在宿主 pid 上，所以 ref 一路的闸自动
// 覆盖。真正的后门是**直接寻址渲染进程**（{app:"WeChatAppEx"}）：用户接管了
// 宿主，agent 换个 pid 继续开——governingPids 把这扇门关上。子进程副本就是
// 这里的"渲染进程"。
// 走跨 helper 的命令收件箱，不走菜单栏面板：面板全机只有一个 helper 在画，
// 这台机器上通常是别的会话的 helper，我们自己的没有状态项（NO_STATUS_ITEM）。
// 收件箱是面板本来就用的那条路，不依赖谁是面板主人。
const takeOver = async (client, pid, cmd) => {
  const sid = (await client.tool("desktop_session", { op: "status" })).me?.session;
  if (!sid) return false;
  const dir = process.env.AGENT_ON_MAC_STATE_DIR || join(homedir(), ".agent-on-mac");
  writeFileSync(join(dir, "agents", `${sid}.cmd`), JSON.stringify({ cmd, pid }) + "\n");
  // helper 在自己的慢速定时器上取（约 1.6s 一轮），所以是等状态变化，不是睡固定时长
  const want = cmd === "take_over" ? "user" : "agent";
  for (let i = 0; i < 12; i++) {
    await sleep(500);
    const locks = (await client.tool("desktop_session", { op: "status" })).locks || [];
    if (locks.some((l) => l.pid === pid && l.mode === want)) return true;
  }
  return false;
};
const childQ = await c.tool("desktop_query", { app: "aom-seamchild" });
const childFront = (childQ.nodes || []).find((n) => n.name === "Front Door");
check("对照前提：子进程（扮演渲染进程）自己的窗口读得到", !!childFront, textOf(childQ).slice(0, 300));
if (childFront) {
  const okBefore = await c.tool("desktop_do", { ref: childFront.ref });
  check("接管前，agent 可以操作子进程", okBefore.ok !== false, JSON.stringify(okBefore));
  await c.tool("desktop_session", { op: "hold", app: "aom-seamfixture", keyboard: false });
  const hostPid = (await c.tool("desktop_query", { app: "aom-seamfixture" })).app?.pid;
  await takeOver(c, hostPid, "take_over");
  const st = await c.tool("desktop_session", { op: "status" });
  const userHeld = (st.locks || []).some((l) => /seamfixture/i.test(l.name) && l.mode === "user");
  check("对照前提：用户对宿主的接管已生效", userHeld, JSON.stringify(st.locks));
  if (userHeld) {
    const refused = await c.toolErr("desktop_do", { ref: childFront.ref });
    check(
      "用户接管宿主后，agent 从渲染进程那条路也被挡住（锁沿进程链上溯）",
      /takeover_by_user/.test(refused.error || ""),
      JSON.stringify(refused)
    );
  }
  // 收尾必须先「交还」再解除：用户在开车时 agent 解不了锁——那正是这把锁的意义，
  // 直接 release 会被 takeover_by_user 拒绝（第一版就是这么写的，被自己挡了）。
  await takeOver(c, hostPid, "give_back");
  await c.tool("desktop_session", { op: "release", app: "aom-seamfixture" });
  await sleep(400);
  const okAfter = await c.tool("desktop_do", { ref: childFront.ref });
  check("解除托管后，子进程恢复可操作", okAfter.ok !== false, JSON.stringify(okAfter));
}

// ─────────────────────────────── 6. 第②档：显式索取、挪完还原、前台不变
// 真实的第①档失效（应用元素拿命中测试兜底回菜单栏）成因未知、fixture 里造不出
// ——AXWindows 清空都不行（实测）——所以这里用测试缝强制第①档报堵，只为检验
// 第②档自己的机制。
c.kill();
const c2 = startClient({ AGENT_ON_MAC_TEST_SEAM_NO_TIER1: "1" });
await c2.rpc("initialize", { protocolVersion: "2024-11-05" });
const blockedLook = await c2.tool("desktop_query", APP);
check(
  "第①档进不去时，普通 query 如实报堵住并指向 reach:\"move_window\"",
  !behindOf(blockedLook) && /move_window/.test(blockedLook.hint || ""),
  textOf(blockedLook).slice(0, 600)
);
const origPos = (textOf(blockedLook).match(/pos: (-?\d+,-?\d+)/) || [])[1];
check("对照前提：fixture 报出了自己的窗口位置", !!origPos, textOf(blockedLook).slice(0, 400));

// 自伤检查：agent 自己的 HID 点击也会刷新 hidSystemState 的空闲计数（我们注入
// 的就是真实事件类型，从来源和类型都分辨不出来）。所以守卫不能只读计数器，必须
// 和「我们自己最后一次注入」比——否则每次 desktop_pointer 之后第②档都会把自己
// 关在门外。这里先真点一下，再立刻索取第②档：能进去才算守卫记对了账。
// 点窗口标题栏下方的空白，不点 Front Door —— 那个按钮会掏空接缝，等于把后面
// 那一档要读的东西自己删掉（第一版就是这么写的，两条断言红在"读不到"上，而
// 真实原因是测试自己动了被测对象）。
{
  const win = (await c2.tool("desktop_query", { ...APP, fields: "frames" })).nodes?.find(
    (n) => n.role === "AXWindow"
  )?.visible;
  if (win) {
    await c2.tool("desktop_pointer", {
      ...APP, x: win[0] + win[2] - 12, y: win[1] + 8,
    }).catch(() => {});
    const rightAfter = await c2
      .tool("desktop_query", { ...APP, reach: "move_window" })
      .catch((e) => ({ error: String(e) }));
    check(
      "agent 自己刚点过之后，第②档不把自己当成「有人在动」挡在门外",
      !/interference_aborted/.test(JSON.stringify(rightAfter)),
      JSON.stringify(rightAfter).slice(0, 300)
    );
  }
}

if (!(await waitMachineIdle())) {
  skipHid("第②档用例 — 机器上有人在动，而「有人在动就不挪窗口」正是它自己的边界");
} else {
  const frontBefore = frontmostName();
  // helper 的干扰守卫比 waitMachineIdle 更严也更实时：两次判断之间来一下真实
  // 输入（人、或另一个会话的测试在注入事件），它就该拒绝——那是功能在履约，
  // 不是测试失败。等一等重试，还不行就跳过。
  let reached = null;
  for (let i = 0; i < 3 && !reached; i++) {
    try {
      reached = await c2.tool("desktop_query", { ...APP, reach: "move_window" });
    } catch (e) {
      if (!/interference_aborted/.test(String(e))) throw e;
      if (!(await waitMachineIdle())) break;
    }
  }
  if (!reached) {
    skipHid("第②档用例 — 干扰守卫一直在拒绝：机器上确实有人/别的会话在动");
  } else {
  check(
    "reach:\"move_window\" 之后接缝后面的按钮读得到",
    !!behindOf(reached),
    textOf(reached).slice(0, 600)
  );
  check(
    "结果标明这次动了什么（reach: move_window + containers 里 seam: move_window）",
    reached.reach === "move_window" &&
      (reached.containers || []).some((x) => x.seam === "move_window"),
    JSON.stringify({ reach: reached.reach, containers: reached.containers })
  );
  check(
    "前台应用没有因为挪窗口而改变",
    frontmostName() === frontBefore,
    `${frontBefore} -> ${frontmostName()}`
  );
  await sleep(800); // 归位是窗口服务器的活儿,给它一拍
  const settled = await c2.tool("desktop_query", APP);
  const finalPos = (textOf(settled).match(/pos: (-?\d+,-?\d+)/) || [])[1];
  check(
    "窗口被还原到原来的位置（被挪的进程自己作证）",
    finalPos === origPos,
    `${origPos} -> ${finalPos}`
  );
  }
}

fixture.kill();
try {
  execSync("pkill -f aom-seamchild");
} catch {}
c2.kill();
console.log(
  failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`
);
process.exit(failures() ? 1 : 0);
