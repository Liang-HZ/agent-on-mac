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
  // seamchild 是 fixture 自己 spawn 的**孙进程**，kill 父进程到不了它。
  try {
    execSync("pkill -f aom-seamchild");
  } catch {}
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

// ─────────────────────────────── 5. 真·跨进程：AX 树跨两个进程连起来
//
// 这一节曾被判定为"造不出 fixture"。判错了：NSAccessibilityRemoteUIElement 在
// 运行时就有（只是没有公开头文件），Chromium 用的就是它，令牌双向交换之后得到的
// 是和微信一模一样的形状——命中元素属于**另一个 pid**，父链跨进程回到宿主窗口，
// 而宿主侧接缝在那条链上 CFEqual **认不出来**。产品代码里那条跨进程分支
// （pid 不同 + governingPids 含宿主）到这里才第一次被真正跑到。
const REMOTE = ensureBuilt("aom-remoteseam", "test/fixture/remoteseam.swift");
try {
  execSync("pkill -f aom-remoteseam");
} catch {}
// 渲染进程换个可执行名，否则按名字寻址会解析到它自己（真实微信是 WeChat /
// WeChatAppEx 两个名字，这里照做）。
const RENDER = join(ROOT, "bin", "aom-remoterender");
execSync(`cp -f "${REMOTE}" "${RENDER}"`);
try {
  execSync("pkill -f aom-remoterender");
} catch {}
const remote = spawn(REMOTE, ["--render-bin", RENDER], { stdio: "ignore" });
await sleep(2500); // 两个进程 + 令牌交换
const RAPP = { app: "aom-remoteseam" };
const rq = await c.tool("desktop_query", RAPP).catch((e) => ({ error: String(e) }));
// 按 role + 精确名字挑，别用宽松匹配：窗口标题「Remote Seam」也含 Seam，会先被
// 选中，于是断言去读窗口的 ownerPid（没有）、去按窗口（只是 Raise）——两条红得
// 像功能没生效，实际是测试指错了对象。
const rBtn = (rq.nodes || []).find(
  (n) => n.role === "AXButton" && /^(Behind The Seam|Seam Pressed)$/.test(n.name || "")
);
check("跨进程：接缝后面的按钮读得到（自顶向下走不到它）", !!rBtn, textOf(rq).slice(0, 500));
check(
  "跨进程：节点标出真实归属 ownerPid，且它不是宿主 pid",
  !!rBtn?.ownerPid && rBtn.ownerPid !== rq.app?.pid,
  `ownerPid=${rBtn?.ownerPid} host=${rq.app?.pid}`
);
check(
  "跨进程：容器也标明来路和归属",
  (rq.containers || []).some((x) => x.seam === "hit_test" && x.ownerPid),
  JSON.stringify(rq.containers)
);
if (rBtn) {
  await c.tool("desktop_do", { ref: rBtn.ref });
  await sleep(500);
  const rAfter = await c.tool("desktop_query", RAPP);
  check(
    "跨进程：按下去真的落在另一个进程的按钮上",
    (rAfter.nodes || []).some((n) => n.name === "Seam Pressed"),
    JSON.stringify((rAfter.nodes || []).map((n) => n.name))
  );
}
for (const n of ["aom-remoteseam", "aom-remoterender"]) {
  try {
    execSync(`pkill -f ${n}`);
  } catch {}
}
remote.kill();

// ─────────────────────────────── 6. 应用根本不发布的窗口
//
// 比接缝高一层的同一个病：整扇窗口对 AX 不存在。微信实测（2026-09-01）：首页左上角
// 搜索框打字后弹出的结果面板（聊天记录/联系人/网页——这个应用最强的搜索入口）是一扇
// 368x680 的独立窗口，AXWindows / AXFocusedWindow / 应用元素的 AXChildren 全都不列
// 它，于是读到的是它下面的会话列表，结果一条都看不见。窗口服务器认得它，系统级命中
// 测试进得去。blindwindows 的 overlay 模式就是这个形状。
const BLIND = ensureBuilt("aom-blindwindows", "test/fixture/blindwindows.swift");
try {
  execSync("pkill -f aom-blindwindows");
} catch {}
const blind = spawn(BLIND, ["overlay"], { stdio: "ignore" });
await sleep(1500);
// 前提：这个功能只在窗口**真的在当前 Space 上显示**时成立——命中测试问的是屏幕。
// 前台是全屏应用时，别的应用整个被 Space 过滤掉（在屏列表 0 个），那时读不到浮层
// 是实话，不是回归。aom-zorder 读的就是在屏列表。
const ZORDER = ensureBuilt("aom-zorder", "test/fixture/zorder.swift");
const onScreen = execSync(`"${ZORDER}"`).toString();
const blindOnScreen = /aom-blindwindows/.test(onScreen);
// 按 pid 寻址，不按名字。名字在两个实例同时在跑时是歧义的（另一个会话的套件、
// 或者有人手工起了一个 fixture 在探测），而 spawn() 返回的 pid 一点都不歧义——
// 我们手里本来就有它，之前只是没用。撞上时旧写法不会静默出错，但会红在一个和
// 当次改动毫无关系的地方，查的成本远高于修的成本。
const bq = blindOnScreen
  ? await c.tool("desktop_query", { pid: blind.pid, max: 100 }).catch((e) => ({
      error: String(e),
    }))
  : {};
if (!blindOnScreen) {
  skipHid("浮层窗口用例 — fixture 的窗口不在当前 Space 的在屏列表里（前台是全屏应用），命中测试本来就够不着");
} else {
check(
  "应用不发布的浮层窗口被接了回来（窗口服务器认得，AX 不认）",
  (bq.attachedWindows || []).length > 0,
  JSON.stringify({ attached: bq.attachedWindows, err: bq.error })
);
check(
  "浮层里的按钮读得到，并且结果标明它是命中测试接来的",
  (bq.nodes || []).some((n) => n.name === "Panel Target") &&
    (bq.attachedWindows || []).every((w) => w.via === "hit_test"),
  JSON.stringify((bq.nodes || []).map((n) => n.name))
);
const panelBtn = (bq.nodes || []).find((n) => n.name === "Panel Target");
if (panelBtn) {
  await c.tool("desktop_do", { ref: panelBtn.ref });
  await sleep(400);
  const bAfter = await c.tool("desktop_query", { pid: blind.pid, max: 100 });
  check(
    "按下去落在浮层自己的按钮上，没有穿透到下面的主窗口",
    textOf(bAfter).includes("btn: panel-button"),
    (bAfter.texts || []).join(" | ").slice(0, 200)
  );
}
}
try {
  execSync("pkill -f aom-blindwindows");
} catch {}
blind.kill();

// ─────────────────────────────── 7. 托管锁沿进程链上溯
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

// ─────────────────────────────── 8. 第②档：显式索取、挪完还原、前台不变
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
    // 重试两次：这台机器上可能有别的会话在注入真实事件，那种情况下守卫拒绝是**对**的，
    // 分辨不出来。所以判据是"连着几次紧跟自己的点击都被拒"才算记账没生效。
    let rightAfter = null;
    for (let i = 0; i < 3; i++) {
      rightAfter = await c2
        .tool("desktop_query", { ...APP, reach: "move_window" })
        .catch((e) => ({ error: String(e) }));
      if (!/interference_aborted/.test(JSON.stringify(rightAfter))) break;
      await waitMachineIdle();
      await c2
        .tool("desktop_pointer", { ...APP, x: win[0] + win[2] - 12, y: win[1] + 8 })
        .catch(() => {});
    }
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
    // 两个字段都缺时 JSON.stringify 会把它们丢掉、打印成 {}，看起来像"结果是空的"。
    // 把实际有哪些键也带上，才分得清是没报告还是报告错了。
    JSON.stringify({
      reach: reached.reach ?? null,
      containers: reached.containers ?? null,
      keys: Object.keys(reached),
    })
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
