// 第三轮：把两个还没排除的假设各钉一次。全程在舞台上。
//   D 应用被激活、窗口成 key 之后，同一发事件记录拖标题栏 → 还是不动吗
//   E 同一扇窗、同一段路，改走 HID（真光标 + 真按钮状态） → 动不动
import { spawn, execSync } from "node:child_process";
import { startClient, sleep, ROOT } from "/Users/simplelife/OpenSource/agent-on-mac/test/lib/client.mjs";
const lines = [];
const p = spawn(ROOT + "/bin/aom-dragprobe", ["300,300,520,380"], { stdio: ["ignore", "pipe", "inherit"] });
p.stdout.on("data", (d) => String(d).split("\n").filter(Boolean).forEach((l) => lines.push(l)));
await sleep(1500);
console.log("probe:", lines[0]);
const c = startClient({ AGENT_ON_MAC_TEST_CONSENT: "session", AGENT_ON_MAC_TEST_FRONT_GATE: "off" });
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "x", version: "1" } });
const APP = { pid: p.pid };
const frame = async () => (await c.tool("desktop_app", { op: "windows", ...APP })).windows?.[0]?.frame;
const front = async () => (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name;
const frontBefore = await front();
console.log("user's frontmost before:", frontBefore);
const st = await c.tool("desktop_session", { op: "stage", stage: "create" });
await c.tool("desktop_session", { op: "stage", stage: "move", ...APP });

async function run(label, dx) {
  const f0 = await frame();
  const mark = lines.length;
  const from = { x: f0[0] + f0[2] / 2, y: f0[1] + 10 };
  const to = { x: from.x + dx, y: from.y };
  let r;
  try { r = await c.tool("desktop_pointer", { op: "drag", ...APP, from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y }); }
  catch (e) { r = { error: String(e.message) }; }
  await sleep(700);
  const f1 = await frame();
  console.log(`\n=== ${label}`);
  console.log(`   drag -> ${JSON.stringify(r)}`);
  console.log(`   frame ${JSON.stringify(f0)} -> ${JSON.stringify(f1)}  moved=${f0[0] !== f1[0]}`);
  lines.slice(mark).slice(0, 3).forEach((l) => console.log("     " + l));
  const last = lines.slice(mark).pop(); if (last) console.log("     last: " + last);
}

await run("A control: not active, record path, drag stays inside the window", 200);
const act = await c.tool("desktop_app", { op: "activate", ...APP });
await sleep(800);
console.log("activated:", JSON.stringify(act), "frontmost now:", await front());
await run("D active + key window, record path", 200);
// dx 大到落点出了窗口 → 事件记录那条路表达不了，产品回落到 HID（真光标 + 真按钮）
await run("E same window, same titlebar, HID path (real cursor and real button state)", 400);

await c.tool("desktop_session", { op: "stage", stage: "release" });
c.kill(); p.kill();
console.log("\nuser's frontmost after:", frontBefore);
