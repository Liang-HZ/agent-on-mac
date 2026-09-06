// 「护栏查完、事件还没派送出去」这道缝到底有多宽，以及关它的两件事管不管用。
//
// 背景：`docs/OPEN-FLAKES.md` §1 那条偶发红的现场是——`aom-hidkey --expect-front` 过了、
// 产品的拦截器一个键都没吞，而尾部记录器里那一发 Escape 的 `eventTargetUnixProcessID`
// 指向 **Finder**。两次 / 120。空载复跑不出来（本文件的对照跑：WindowServer 口径 120/120
// 到达、NSWorkspace 口径 119/120 到达 1 次拒投，两跑的 1ms 采样里前台一次都没在
// 「检查 → 投递」之间翻过）。
//
// 空载复不出来，就**把那一翻造出来**：每一轮在投 Escape 之前一瞬间拉起挑衅 fixture
// （`aom-provoke`，起来就 `NSApp.activate(ignoringOtherApps:)`）。进程启动 50–80 ms，
// 正好落在 `--expect-front` 检查（进程起来后约 35 ms）和 HID post（约 45–125 ms）中间。
//
// 三组对照（`GUARD` × `TRIES`）：
//   ns  / 1   护栏问 NSWorkspace（旧口径），不重投
//   ws  / 1   护栏问 WindowServer（现在的口径），不重投
//   ws  / 4   现在的产品行为：问 WindowServer + 投完回读、不对就重投
//
// 每一发都记：产品吞没吞（`userBlocked` 增量）、fixture 收没收到、尾部记录器里那一发的
// target 是谁、以及 1ms 采样下「检查 → 投递 → 回读」之间的前台序列。
//
// 挑衅 fixture 是**自己的**进程，所以就算这一发真的投偏了，偏到的也是它，不是用户的窗口。
//
// 用法：N=40 GUARD=ws TRIES=4 node docs/experiments/no-foreground/20260906-escape-race.mjs
import { execSync, spawn } from "node:child_process";
import { join } from "node:path";
import { readFileSync, existsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { startClient, sleep, ROOT, postUserEvent, frontmostName, waitMachineIdle } from "/Users/simplelife/OpenSource/agent-on-mac/test/lib/client.mjs";
import { reapOrphans } from "/Users/simplelife/OpenSource/agent-on-mac/test/lib/procs.mjs";

const N = Number(process.env.N || 40);
const GUARD = process.env.GUARD || "ws";
const TRIES = process.env.TRIES || "1";
process.env.AOM_HIDKEY_GUARD = GUARD;
process.env.AOM_HIDKEY_TRIES = TRIES;

const STATE = join(process.env.TMPDIR || "/tmp", `aom-escrace-${process.pid}`);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);
const TRACE = join(STATE, "trace.log");
process.env.AOM_HIDKEY_TRACE = TRACE;

// 独立可执行名：正式套件按名字寻址自家 fixture，实验脚本绝不能叫同一个名字。
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
const FIXTURE = join(ROOT, "bin", "aom-escrace");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, { stdio: "inherit" });
}
const PROVOKE_SRC = join(ROOT, "docs/experiments/no-foreground/20260905-provoke.swift");
const PROVOKE = join(ROOT, "bin", "aom-raceprovoke");
if (!existsSync(PROVOKE) || statSync(PROVOKE).mtimeMs < statSync(PROVOKE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${PROVOKE}" "${PROVOKE_SRC}"`, { stdio: "inherit" });
}
const LISTEN = join(ROOT, "bin", "aom-listen");

reapOrphans(["aom-escrace", "aom-raceprovoke"]);
const fixture = spawn(FIXTURE, [], { stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_REGULAR: "1", AOM_FIXTURE_KEYSEQ: "1" } });
await sleep(1600);

const env = { AGENT_ON_MAC_STATE_DIR: STATE, AGENT_ON_MAC_TEST_CONSENT: "session" };
const c = startClient(env);
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {},
  clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" } });
await c.tool("desktop_session", { op: "hold", app: "aom-escrace", keyboard: true });
const lockRow = async () => (await c.tool("desktop_session", { op: "status" })).locks?.[0];
const keySeq = async () => {
  const r = await c.tool("desktop_query", { app: "aom-escrace", filter: { text: "keyseq:", actionable: false } });
  return Number(((r.texts || []).find((x) => x.startsWith("keyseq:")) ?? "").replace("keyseq:", "").trim());
};
const keyLog = async () => {
  const r = await c.tool("desktop_query", { app: "aom-escrace", filter: { text: "keys:", actionable: false } });
  return (r.texts || []).find((t) => t.startsWith("keys:")) ?? "";
};
const front = async () => !!(await lockRow())?.frontmost;
const waitFront = async () => {
  for (let i = 0; i < 15; i++) {
    if (await front()) return true;
    await c.toolErr("desktop_app", { op: "activate", app: "aom-escrace" });
    await sleep(300);
  }
  return await front();
};

const logPath = join(STATE, "listen.log");
let delivered = 0, refused = 0, notDelivered = 0, noFront = 0, swallowedTotal = 0;
let flipsInWindow = 0;
const bad = [];
for (let r = 0; r < N; r++) {
  if (!(await waitMachineIdle())) { console.log(`round ${r}: 有人在动，停`); break; }
  if (!(await waitFront())) { noFront++; continue; }
  if (existsSync(logPath)) unlinkSync(logPath);
  writeFileSync(TRACE, "");
  const listener = spawn(LISTEN, ["6", logPath], { stdio: "ignore" });
  await sleep(400);
  const before = (await lockRow())?.userBlocked ?? 0;
  const seqBefore = await keySeq();
  // 挑衅进程：起来就抢前台，1.5 秒后自杀。它的启动开销正好把那一抢送进
  // 「护栏检查 → HID post」中间。
  // `DROPGATE=1`：投 Escape 之前先投一发 `nudge`（0 px 的 mouseMoved，真实 HID 事件）。
  // 守卫的边界三是「用户 1.2s 内动过硬件就把整张闸门撤掉」，所以这一发让接下来的挑衅
  // **真的抢得到前台**——不撤闸门时挑衅一次都抢不动（本文件 30 轮实测 flips=0）。
  // 每一发真的 Escape 自己也会撤掉闸门，所以这不是造一个不存在的状态，是把跑测里
  // 「上一发 Escape 刚撤掉闸门」那一刻搬到可控的位置。
  if (process.env.DROPGATE === "1") { try { execSync(`"${join(ROOT, "bin/aom-hidkey")}" nudge`); } catch {} }
  const prov = spawn(PROVOKE, ["--secs", "1.5", "--activate-ms", "120", "--quiet",
    "--log", join(STATE, "provoke.log")], { stdio: "ignore" });
  const posted = postUserEvent("code 53", "aom-escrace");
  const t0 = Date.now();
  let saw = false;
  while (posted && Date.now() - t0 < 1500) {
    await sleep(120);
    if ((await keySeq()) > seqBefore && /(^|\D)53(\D|$)/.test(await keyLog())) { saw = true; break; }
  }
  const after = (await lockRow())?.userBlocked ?? 0;
  try { process.kill(prov.pid, "SIGKILL"); } catch {}
  listener.kill();
  await sleep(250);
  const sw = after - before;
  swallowedTotal += sw;
  // 1ms 采样：这一轮里 WindowServer 认的前台变过几次
  let trace = "";
  try { trace = readFileSync(TRACE, "utf8"); } catch {}
  const samples = trace.split("\n").filter((l) => /SAMPLE/.test(l));
  const distinct = new Set(samples.map((l) => l.split("ws=")[1]));
  if (distinct.size > 1) flipsInWindow++;
  if (!posted) { refused++; continue; }
  if (saw) { delivered++; continue; }
  notDelivered++;
  let esc = [];
  try { esc = readFileSync(logPath, "utf8").split("\n").filter((l) => /code=53/.test(l)); } catch {}
  const cls = esc.length === 0 ? "NOT-IN-RECORD"
    : esc.some((l) => new RegExp(`target=${fixture.pid}\\b`).test(l)) ? "TARGET-IS-FIXTURE" : "TARGET-IS-SOMEONE-ELSE";
  bad.push({ r, sw, cls, esc: esc.slice(0, 3), trace: trace.trim().split("\n") });
  console.log(`ROUND ${r} NOT DELIVERED swallowed=+${sw} class=${cls} front=${frontmostName()}`);
  esc.slice(0, 3).forEach((l) => console.log("   " + l));
  trace.trim().split("\n").forEach((l) => console.log("   | " + l));
  if (r % 10 === 0) console.log(`… round ${r}: delivered=${delivered} notDelivered=${notDelivered} refused=${refused} flips=${flipsInWindow}`);
}
await c.toolErr("desktop_session", { op: "release", app: "aom-escrace" });
c.kill();
try { process.kill(fixture.pid, "SIGKILL"); } catch {}
console.log(`\n=== GUARD=${GUARD} TRIES=${TRIES} N=${N}: delivered=${delivered} notDelivered=${notDelivered} `
  + `refused=${refused} noFront=${noFront} swallowedTotal=${swallowedTotal} 采样里前台翻转的轮数=${flipsInWindow}`);
if (bad.length) console.log(JSON.stringify(bad.slice(0, 6), null, 1));
execSync(`rm -rf "${STATE}"`);
