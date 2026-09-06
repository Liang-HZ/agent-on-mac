// 两条底层判据，各自都曾经**没有断言**，而两条的失手都不长得像自己。
//
//   1. `processIsGone` —— 「这个进程是不是真的没了」。判据问内核（`kill(pid, 0)`），
//      因为 NSWorkspace 的进程表对活着的进程会返回 nil（实测 1436 次里 23 次）。
//      代价在另一头：**已经不能再执行任何代码、但 pid 还在**的进程，`kill(pid, 0)`
//      照样返回 0，于是被判成「还在」。两种形状本机都真的有：僵尸（`Z`），以及
//      卡在退出半路的 `UE`（本机见过七个，卡了 26 小时，SIGKILL 无效）。
//
//   2. 按名字找应用 —— 原来是「大小写不敏感的精确匹配，然后 contains 取第一个」。
//      `open "Note"` 在装了 Sticky Notes 的机器上命中 Sticky Notes，而且返回体和
//      精确命中一模一样，调用方看不出自己被兜底了。
//
// 两条都是纯后台的：不碰前台、不投任何事件、不动用户的应用。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { check, failures, skips, sleep, ROOT } from "./lib/client.mjs";
import { reapOrphans, killPid } from "./lib/procs.mjs";

const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
function fixtureCopy(name) {
  const bin = join(ROOT, "bin", name);
  if (!existsSync(bin) || statSync(bin).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${FIXTURE_SRC}"`,
      { stdio: "inherit" });
  }
  return bin;
}
// 两个**不同可执行名**的副本：名字里共有一段 `aom-fixture-`，这正是歧义要测的形状。
const B = fixtureCopy("aom-fixture-b");
const C = fixtureCopy("aom-fixture-c");
reapOrphans(["aom-fixture-b", "aom-fixture-c"]);
const pb = spawn(B, [], { stdio: "ignore" });
const pc = spawn(C, [], { stdio: "ignore" });
await sleep(1800);

// 测试钩子不在 MCP 面上，所以整套直接走 helper 的协议：起一个自己的 axd。
const helper = spawn(join(ROOT, "bin", "axd"), [], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, AGENT_ON_MAC_TEST_HOOKS: "1", AGENT_ON_MAC_TEST_CONSENT: "session" },
});
let nextId = 1;
const waiting = new Map();
helper.stdout.on("data", (buf) => {
  for (const line of buf.toString().split("\n").filter(Boolean)) {
    try { const m = JSON.parse(line); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } } catch {}
  }
});
const call = (cmd, params = {}) => new Promise((res) => {
  const id = nextId++;
  waiting.set(id, res);
  helper.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
});
await sleep(1000);
check("前提：helper 答得上话", (await call("health")).ok === true, "");

// ── 1. processIsGone 的第二判据 ─────────────────────────────────────────────
//
// 用一个**真的**僵尸取样：helper `posix_spawn` 一个立刻退出的 /usr/bin/true 且不 wait，
// 取完样再收掉。`UE` 那一半没法按需造（要一个卡在不可中断内核等待的驱动），但它和僵尸
// 走的是同一次读（`proc_pidinfo(PROC_PIDT_SHORTBSDINFO)`），所以这一条同时守住了两者。
const zp = (await call("test_zombie_probe")).data || {};
console.log(`zombie probe: ${JSON.stringify(zp)}`);
check("僵尸：老判据（kill(pid,0)）说它还活着 —— 这就是第二判据存在的理由",
  zp.killZeroSaysAlive === true, JSON.stringify(zp));
check("第二判据认出它已经退出（proc_pidinfo 答 ESRCH）",
  zp.exitingReason === "zombie", JSON.stringify(zp));
check("processIsGone 因此答「没了」",
  zp.processIsGone === true, JSON.stringify(zp));
check("僵尸被收掉，探针不留残留", zp.reaped === zp.pid, JSON.stringify(zp));
// 本机此刻真有几个的话，把它们也报出来——那是「这不是理论边角」的现场证据。
console.log(`此刻机器上处于退出流程 / 僵尸态的 pid：${JSON.stringify(zp.liveExitingPids)}`);
// ── 2. 按名字找应用：精确 > 大小写不敏感精确 > 前缀 > contains，contains 多命中即歧义 ──
const resolve = async (name) => {
  const r = await call("windows", { app: name });
  return r.ok ? { pid: r.data?.app?.pid, name: r.data?.app?.name } : { error: r.error };
};
const exactB = await resolve("aom-fixture-b");
check("精确名字命中那一个（不被别的同前缀应用截胡）",
  exactB.name === "aom-fixture-b" && exactB.pid === pb.pid, JSON.stringify(exactB));
const upper = await resolve("AOM-FIXTURE-C");
check("大小写不敏感的精确匹配照样命中", upper.pid === pc.pid, JSON.stringify(upper));
const amb = await resolve("aom-fixture-");
check("前缀命中多于一个 → ambiguous_app，并列出候选，而不是挑进程表先给出的那个",
  /ambiguous_app/.test(amb.error || "") && /aom-fixture-b/.test(amb.error || "")
    && /aom-fixture-c/.test(amb.error || ""),
  (amb.error || JSON.stringify(amb)).slice(0, 260));
const ambSub = await resolve("fixture-");
check("contains 命中多于一个 → 同样是 ambiguous_app",
  /ambiguous_app/.test(ambSub.error || ""), (ambSub.error || JSON.stringify(ambSub)).slice(0, 200));
const uniqueSub = await resolve("fixture-b");
check("contains 只命中一个时仍然可用（不是把子串匹配整个砍掉）",
  uniqueSub.pid === pb.pid, JSON.stringify(uniqueSub));
const none = await resolve("aom-nothing-like-this");
check("一个都不命中时还是原来那句「没有这个应用在跑」",
  /no running application matching/.test(none.error || ""), (none.error || "").slice(0, 160));

helper.kill();
killPid(pb.pid, "aom-fixture-b", pb);
killPid(pc.pid, "aom-fixture-c", pc);
await sleep(400);
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
