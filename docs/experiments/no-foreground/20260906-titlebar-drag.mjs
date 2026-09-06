// 事件记录拖标题栏：分层取证第二轮。
// 三组，都在**舞台**（一块用户看不见的虚拟显示器）上做，用户的屏幕全程不受影响：
//   A 标题栏 + 只投事件（产品当初试的那条）
//   B 内容区 + isMovableByWindowBackground（AppKit 的另一条拖窗入口）
//   C 标题栏 + 投事件的同时把**真光标**沿同一条路径挪过去（把「窗口服务器跟的是硬件
//     光标」这个假设变成可证伪的对照）
import { spawn, execSync } from "node:child_process";
import { startClient, sleep, ROOT } from "/Users/simplelife/OpenSource/agent-on-mac/test/lib/client.mjs";

const warp = (x, y) => execSync(`${ROOT}/bin/aom-warp ${x} ${y}`).toString().trim();
const lines = [];
const movableBg = process.argv.includes("--movable-background");
const p = spawn(ROOT + "/bin/aom-dragprobe", movableBg ? ["300,300,520,380", "movable-background"] : ["300,300,520,380"], { stdio: ["ignore", "pipe", "inherit"] });
p.stdout.on("data", (d) => String(d).split("\n").filter(Boolean).forEach((l) => lines.push(l)));
await sleep(1500);
console.log("probe:", lines[0]);
const c = startClient({ AGENT_ON_MAC_TEST_CONSENT: "session", AGENT_ON_MAC_TEST_FRONT_GATE: "off" });
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "x", version: "1" } });
const APP = { pid: p.pid };
const frame = async () => (await c.tool("desktop_app", { op: "windows", ...APP })).windows?.[0]?.frame;

const st = await c.tool("desktop_session", { op: "stage", stage: "create" });
console.log("stage:", JSON.stringify(st.bounds));
const mv = await c.tool("desktop_session", { op: "stage", stage: "move", ...APP });
console.log("moved to stage:", JSON.stringify(mv.moved?.[0]));

async function run(label, spot, withCursor) {
  const f0 = await frame();
  const mark = lines.length;
  const from = spot === "titlebar" ? { x: f0[0] + f0[2] / 2, y: f0[1] + 10 } : { x: f0[0] + f0[2] / 2, y: f0[1] + f0[3] / 2 };
  const to = { x: from.x + 200, y: from.y };
  let cursorBefore = null;
  let mover = null;
  if (withCursor) {
    cursorBefore = warp("get", "");
    mover = spawn(ROOT + "/bin/aom-warp", ["path", `${from.x},${from.y}`, `${to.x},${to.y}`, "9", "12"], { stdio: "ignore" });
    await sleep(30);
  }
  let r;
  try { r = await c.tool("desktop_pointer", { op: "drag", ...APP, from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y }); }
  catch (e) { r = { error: String(e.message) }; }
  if (mover) { mover.kill(); if (cursorBefore) warp(...cursorBefore.split(",")); }
  await sleep(600);
  const f1 = await frame();
  const got = lines.slice(mark);
  console.log(`\n=== ${label}: from ${JSON.stringify(from)} to ${JSON.stringify(to)}`);
  console.log(`   drag -> ${JSON.stringify(r)}`);
  console.log(`   frame ${JSON.stringify(f0)} -> ${JSON.stringify(f1)}  moved=${f0[0] !== f1[0] || f0[1] !== f1[1]}`);
  console.log(`   ${got.length} events/callbacks inside the target process`);
  got.forEach((l) => console.log("     " + l));
}

await run("A titlebar, events only", "titlebar", false);
await run("B content area" + (movableBg ? " (isMovableByWindowBackground=true)" : ""), "content", false);
await run("C titlebar, events + the real cursor warped along the same path", "titlebar", true);

await c.tool("desktop_session", { op: "stage", stage: "release" });
c.kill(); p.kill();
