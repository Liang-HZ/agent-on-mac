// OPEN-FLAKES §1「Escape 走不到应用」的定向复现。
//
// 条件和 takeover 那一段逐字相同：fixture 被托管（键盘阻断开着）、fixture 在前台、
// `aom-listen`（只听不拦、挂在产品的 tap 后面）全程挂着、Escape 按用户路径投
// （`aom-hidkey --expect-front aom-escloop code 53`）。循环 N 次。
//
// 每一发都记三样：产品有没有吞（userBlocked 增量）、fixture 有没有收到（它的按键日志）、
// 以及尾部记录器里那一发的 target 是谁。
//
// 用法：N=120 node escloop.mjs      SEAM=1 时开 AGENT_ON_MAC_TEST_SEAM_EAT_ESCAPE
import { execSync, spawn, execFileSync } from "node:child_process";
import { join } from "node:path";
import { readFileSync, existsSync, statSync, unlinkSync } from "node:fs";
import { startClient, sleep, ROOT, postUserEvent, frontmostName, waitMachineIdle } from "/Users/simplelife/OpenSource/agent-on-mac/test/lib/client.mjs";
import { reapOrphans } from "/Users/simplelife/OpenSource/agent-on-mac/test/lib/procs.mjs";

const N = Number(process.env.N || 120);
const SEAM = process.env.SEAM === "1";
const STATE = join(process.env.TMPDIR || "/tmp", `aom-escloop-${process.pid}`);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);
// **独立的可执行名。** 实验脚本拉起的 fixture 实例不能叫 `aom-fixture`：那个名字是
// 正式套件（reach / bgpointer / …）用来寻址**它们自己**那一个的，同名两份在名字解析里
// 分不开，读到谁由进程表的顺序决定。2026-09-06 实测：这个脚本在后台跑的时候，另一个
// 会话的 reach 红了两次。fixture 是裸可执行文件（没有 bundle、没有 Info.plist），
// 所以可执行名就是它的全部身份——换名字就够。
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
const FIXTURE = join(ROOT, "bin", "aom-escloop");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, { stdio: "inherit" });
}
const LISTEN = join(ROOT, "bin", "aom-listen");
reapOrphans(["aom-escloop"]);
const fixture = spawn(FIXTURE, [], { stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_REGULAR: "1", AOM_FIXTURE_KEYSEQ: "1" } });
await sleep(1600);

const env = { AGENT_ON_MAC_STATE_DIR: STATE, AGENT_ON_MAC_TEST_CONSENT: "session" };
if (SEAM) env.AGENT_ON_MAC_TEST_SEAM_EAT_ESCAPE = "1";
const c = startClient(env);
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {},
  clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" } });
const h = await c.tool("desktop_app", { op: "status" });
console.log(`helper pid ${h.pid} seams=${JSON.stringify(h.testSeams)}`);
await c.tool("desktop_session", { op: "hold", app: "aom-escloop", keyboard: true });
const lockRow = async () => (await c.tool("desktop_session", { op: "status" })).locks?.[0];
// **计数**，不是最后一个键是什么。`keys:` 只说最后一个键，字符串比对分不开
// 「这一发到了」和「上一发留下的还在那儿」——第一版正是这么把 5 次仪器失手读成产品失手。
const keySeq = async () => {
  const r = await c.tool("desktop_query", { app: "aom-escloop", filter: { text: "keyseq:", actionable: false } });
  const t = (r.texts || []).find((x) => x.startsWith("keyseq:")) ?? "";
  return Number(t.replace("keyseq:", "").trim());
};
const keyLog = async () => {
  const r = await c.tool("desktop_query", { app: "aom-escloop", filter: { text: "keys:", actionable: false } });
  return (r.texts || []).find((t) => t.startsWith("keys:")) ?? "";
};
const front = async () => !!(await lockRow())?.frontmost;
// 和 takeover 的 waitFront 同一条路：反复 `activate` 直到拿到。SIGUSR1 那条
// （让应用自己抢）在闸门立着时**必然**不成立——闸门的全部作用就是让自抢不成立。
const waitFront = async () => {
  for (let i = 0; i < 12; i++) {
    if (await front()) return true;
    await c.toolErr("desktop_app", { op: "activate", app: "aom-escloop" });
    await sleep(300);
  }
  return await front();
};

const logPath = join(STATE, "listen.log");
let delivered = 0, swallowedTotal = 0, refused = 0, notDelivered = 0, noFront = 0;
const badRounds = [];
for (let r = 0; r < N; r++) {
  if (!(await waitMachineIdle())) { console.log(`round ${r}: 有人在动，停`); break; }
  if (!(await waitFront())) { noFront++; continue; }
  if (existsSync(logPath)) unlinkSync(logPath);
  const listener = spawn(LISTEN, ["6", logPath], { stdio: "ignore" });
  await sleep(400);
  const before = (await lockRow())?.userBlocked ?? 0;
  const seqBefore = await keySeq();
  if (!postUserEvent("code 53", "aom-escloop")) { refused++; listener.kill(); await sleep(150); continue; }
  const t0 = Date.now();
  let saw = false;
  while (Date.now() - t0 < 1500) {
    await sleep(120);
    if ((await keySeq()) > seqBefore && /(^|\D)53(\D|$)/.test(await keyLog())) { saw = true; break; }
  }
  const after = (await lockRow())?.userBlocked ?? 0;
  listener.kill();
  await sleep(250);
  const sw = after - before;
  swallowedTotal += sw;
  if (saw) { delivered++; }
  else {
    notDelivered++;
    let esc = [];
    try {
      esc = readFileSync(logPath, "utf8").split("\n").filter((l) => /code=53/.test(l));
    } catch {}
    const cls = esc.length === 0 ? "NOT-IN-RECORD"
      : esc.some((l) => new RegExp(`target=${fixture.pid}\\b`).test(l)) ? "TARGET-IS-FIXTURE" : "TARGET-IS-SOMEONE-ELSE";
    badRounds.push({ r, sw, cls, esc: esc.slice(0, 4) });
    console.log(`ROUND ${r} NOT DELIVERED swallowed=+${sw} class=${cls} front=${frontmostName()}`);
    esc.slice(0, 4).forEach((l) => console.log("   " + l));
  }
  if (r % 20 === 0) console.log(`… round ${r}: delivered=${delivered} notDelivered=${notDelivered} refused=${refused} noFront=${noFront}`);
}
await c.toolErr("desktop_session", { op: "release", app: "aom-escloop" });
c.kill(); fixture.kill();
execSync(`rm -rf "${STATE}"`);
console.log(`\n=== ${N} attempts, seam=${SEAM}: delivered=${delivered} notDelivered=${notDelivered} `
  + `refused=${refused} noFront=${noFront} swallowedTotal=${swallowedTotal}`);
if (badRounds.length) console.log(JSON.stringify(badRounds.slice(0, 10), null, 1));
