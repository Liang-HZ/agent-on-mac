// 后台鼠标：不抢焦点、不借光标，也能把点击送进去。
//
// 为什么需要它：AX 够不着的控件（自绘视图、Canvas）只能靠坐标点击，而公开接口的
// 坐标点击必须走完 WindowServer 的完整路由——那条路要求窗口可见、要短暂抢前台、
// 并且和人共用同一个光标。实测过：`CGEventPostToPid` 的鼠标事件到得了进程，却带着
// windowNumber 0，AppKit 无处可送就丢了（见 docs/DESIGN.md）。
//
// 这套断言不假设实现方式，只钉住三件事：
//   1. 这条路能不能用，必须是**实测出来的**，不是"符号在就算有"；
//   2. 能用的时候，点击必须在「前台没变、没有借焦点」的前提下真的生效；
//   3. 不能用的时候，必须回落到原来的路并**明说走的是哪条**——绝不假装。
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, skipHid, failures, skips, ROOT } from "./lib/client.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}
try {
  execSync("pkill -f aom-fixture");
} catch {}
const fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const APP = { app: "aom-fixture" };
const status = async () => {
  const r = await c.tool("desktop_query", { ...APP, filter: { text: "status:", actionable: false } });
  return (r.texts || []).find((t) => t.startsWith("status:")) ?? "";
};
const frontmost = async () =>
  (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name;

const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}

// 1. 自检必须回答这条路能不能用，而且答案是量出来的
check(
  "status: 报告后台指针通道可不可用",
  typeof health.backgroundPointer === "string" &&
    ["available", "unavailable"].includes(health.backgroundPointer),
  JSON.stringify(health)
);

const before = await frontmost();
// 用一个没有任何 AX 动作的目标：拖拽板是自绘视图，AX 通道对它无能为力，
// 正是坐标点击存在的理由。按钮反而会被 AX 路径抢走，测不到我们要测的东西。
const pad = (
  await c.tool("desktop_query", {
    ...APP,
    filter: { text: "Fixture DragPad", actionable: false },
    fields: "frames",
  })
).nodes.find((n) => n.frame && n.frame[2] > 50);
check("前提：找得到自绘的拖拽板", !!pad, JSON.stringify(pad || {}));

if (pad) {
  const [x, y, w, h] = pad.frame;
  const res = await c
    .tool("desktop_pointer", { ...APP, x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) })
    .catch((e) => ({ error: String(e.message) }));
  await sleep(500);
  const after = await frontmost();
  const st = await status();

  check("pointer: 结果里明说走的是哪条通道", typeof res.method === "string", JSON.stringify(res).slice(0, 200));

  if (health.backgroundPointer === "available") {
    check("pointer: 走的是事件记录通道", res.method === "event_record", JSON.stringify(res).slice(0, 200));
    check("pointer: 没有借焦点", res.activated === false, JSON.stringify(res).slice(0, 160));
    check("pointer: 用户的前台应用没被动过", after === before, `${before} -> ${after}`);
    check("pointer: 点击真的落进了应用", /click|down|up/.test(st), st);
  } else {
    skipHid(`后台指针通道在这台机器上不可用（${health.backgroundPointerNote || "无说明"}）——回落路径仍须自报家门`);
    check(
      "pointer: 不可用时回落，并明说走的是老路",
      res.method === "hid_activated" || /interference|offscreen/.test(res.error || ""),
      JSON.stringify(res).slice(0, 200)
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 点击只是鼠标的一半。拖拽和滚轮如果还借焦点，"后台鼠标"这个说法就是半句真话——
// 而半句真话在这个项目里比没做更糟。
const before2 = await frontmost();
if (pad) {
  const [x, y, w, h] = pad.frame;
  const drag = await c
    .tool("desktop_pointer", {
      ...APP,
      op: "drag",
      from_x: x + 20,
      from_y: y + 20,
      to_x: x + w - 20,
      to_y: y + h - 20,
    })
    .catch((e) => ({ error: String(e.message) }));
  await sleep(500);
  check(
    "拖拽也走后台通道，不借焦点",
    drag.method === "event_record" && drag.activated === false,
    JSON.stringify(drag).slice(0, 180)
  );
  check(
    "拖拽真的落进了应用（自绘板报出了终点坐标）",
    /drag-up:/.test(await status()),
    await status()
  );
}

const scroll = await c
  .tool("desktop_pointer", { ...APP, op: "scroll", ref: pad?.ref, dy: -3 })
  .catch((e) => ({ error: String(e.message) }));
check(
  "滚轮不借焦点（走 AX 滚动条或事件记录，就是不走微激活）",
  scroll.method !== "hid_activated",
  JSON.stringify(scroll).slice(0, 180)
);
check(
  "整段鼠标操作下来，用户的前台一次都没被动过",
  (await frontmost()) === before2,
  `${before2} -> ${await frontmost()}`
);

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
