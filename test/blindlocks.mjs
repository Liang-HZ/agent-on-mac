// 进程表对一个活着的进程答 nil 的那一刻，托管锁会怎样。
//
// `processIsGone` 的注释里记着这条实测：`NSRunningApplication(processIdentifier:)` 读的是
// NSWorkspace 那份通知驱动的表，应用启停密集时它会对活得好好的进程返回 nil——一个全程存活
// 的 fixture 被问 1436 次，23 次查不到。审计 A-5 / A-6 修的是两处把那个 nil 读成「它死了」
// 的地方，方向都朝**不安全**那边倒：
//
//   claimApp     `?? true` —— 查不到 = 当成死了 = **抢走别人正持着的托管**，两个 agent
//                同时驱动一个应用，而这道闸存在的全部意义就是不让这件事发生。
//   restoreLocks 查不到 = 直接丢锁 —— 遮罩和「接管」按钮一起消失、键盘阻断解除，
//                而且再也不回来（实测 320 次检查里 295 次锁是空的）。
//
// 两处都改了，但一直写着「未验」：真实的失手要靠几十秒的应用启停风暴撞运气。缝
// `AGENT_ON_MAC_TEST_SEAM_WORKSPACE_BLIND` 把那一刻变成确定的，而且这一轮把它从「整机
// 失明」扩成**可以只对指定 pid 失明**——真实的失手就是这个形状（别的都答得上来，只有这
// 一个 pid 答不上来），整机失明会把同一跑里「是不是同一个应用」也一起打掉，验不出该验的。
//
// 三条：
//   1. 持有者活着（只是进程表答不上来）时，别的 agent claim 被拒——不抢锁
//   2. 同样的失手下，restoreLocks 不丢锁：这一轮留尾巴、锁文件保住，下一轮补上
//   3. 持有者真死（SIGKILL）时，锁确实被回收——安全的那一头不能因此变成永久锁死
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { check, failures, skips, sleep, ROOT } from "./lib/client.mjs";

function ensureBuilt(binName, srcRel) {
  const bin = join(ROOT, "bin", binName);
  const src = join(ROOT, srcRel);
  if (!(existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs)) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${src}"`, {
      stdio: "inherit",
    });
  }
  return bin;
}
const BADGEOM = ensureBuilt("aom-badgeom", "test/fixture/badgeom.swift");
const STATE = join(process.env.TMPDIR || "/tmp", `aom-blindlocks-${process.pid}`);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);

const spawned = new Set();
function finish(code) {
  for (const p of spawned) { try { p.kill("SIGKILL"); } catch {} }
  execSync(`rm -rf "${STATE}"`);
  process.exit(code);
}
process.on("uncaughtException", (e) => {
  console.log(`FAIL 套件自身抛了：${e && e.stack ? e.stack : e}`);
  finish(1);
});

function startHelper(session, { blindPids = null } = {}) {
  const h = spawn(join(ROOT, "bin", "axd"), [], {
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      ...process.env,
      AGENT_ON_MAC_STATE_DIR: STATE,
      AGENT_ON_MAC_SESSION: session,
      AGENT_ON_MAC_TEST_CONSENT: "session",
      ...(blindPids ? { AGENT_ON_MAC_TEST_SEAM_WORKSPACE_BLIND: blindPids.join(",") } : {}),
    },
  });
  spawned.add(h);
  let id = 1;
  const waiting = new Map();
  h.stdout.on("data", (b) => {
    for (const l of b.toString().split("\n").filter(Boolean)) {
      try {
        const m = JSON.parse(l);
        const f = waiting.get(m.id);
        if (f) { waiting.delete(m.id); f(m); }
      } catch {}
    }
  });
  const call = (cmd, params = {}, timeout = 15_000) =>
    new Promise((res) => {
      const i = id++;
      waiting.set(i, res);
      h.stdin.write(JSON.stringify({ id: i, cmd, params }) + "\n");
      setTimeout(() => res({ ok: false, error: "timeout" }), timeout);
    });
  return { h, call, session };
}
const kill9 = (rec) => { try { rec.h.kill("SIGKILL"); } catch {} spawned.delete(rec.h); };

const fixture = spawn(BADGEOM, [], { stdio: ["ignore", "ignore", "inherit"] });
spawned.add(fixture);
await sleep(1400);
check("precondition: fixture 起来了", fixture.exitCode === null, `exit=${fixture.exitCode}`);

const locked = async (rec) =>
  ((await rec.call("lock_status")).data?.locks || []).some((l) => /badgeom/i.test(l.name));

// ---------------------------------------------- 1. 进程表失手时不抢别人的托管
const A = startHelper("sess-A");
await A.call("identify", { agent: "Claude Code", session: "sess-A", startedAt: new Date().toISOString() });
const lockA = await A.call("lock", { app: "aom-badgeom" });
check("A 拿到了托管", lockA.ok === true && (await locked(A)), JSON.stringify(lockA).slice(0, 160));
const appPid = (await A.call("windows", { app: "aom-badgeom" })).data?.app?.pid;
check("precondition: 解析得到 fixture 的 pid", typeof appPid === "number", String(appPid));

// B 的进程表**只对 A 的 helper pid** 失明——就是那条实测过的失手。
const B = startHelper("sess-B", { blindPids: [A.h.pid] });
await B.call("identify", { agent: "Claude Code", session: "sess-B", startedAt: new Date().toISOString() });
const seamsB = (await B.call("health")).data?.testSeams || [];
check("B 的缝真的在（带缝的一跑不能被当成真的）", seamsB.includes("seam_workspace_blind"), JSON.stringify(seamsB));
const stolen = await B.call("lock", { app: "aom-badgeom" });
check(
  "进程表对持有者失明时，B 的 claim 仍然被拒（存活判据问的是内核）",
  // 会话 id 在文案里是**截短**显示的（"会话 …ess-A"），所以匹配尾巴而不是全名。
  stolen.ok !== true && /custody_conflict/.test(stolen.error || "")
    && /ess-A/.test(stolen.error || ""),
  JSON.stringify(stolen).slice(0, 200)
);
check("A 的托管没有被动过", await locked(A), JSON.stringify((await A.call("lock_status")).data?.locks || []).slice(0, 160));

// ---------------------------------------------- 3.（先做）持有者真死，锁被回收
kill9(A);
await sleep(600);
const takenOver = await B.call("lock", { app: "aom-badgeom" });
check(
  "持有者真的死了（SIGKILL）之后，锁被回收，B 拿得到",
  takenOver.ok === true && (await locked(B)),
  JSON.stringify(takenOver).slice(0, 200)
);
kill9(B);
await sleep(400);

// ---------------------------------------------- 2. restoreLocks 不丢锁
execSync(`rm -f "${join(STATE, "agents")}"/*.locks.json "${join(STATE, "agents")}"/claim-* 2>/dev/null || true`);
const C = startHelper("sess-C");
await C.call("identify", { agent: "Claude Code", session: "sess-C", startedAt: new Date().toISOString() });
await C.call("lock", { app: "aom-badgeom" });
check("C 拿到了托管（准备重启）", await locked(C), "");
kill9(C);           // 客户端把闲置的 server 收掉了：helper 跟着死，锁文件留在盘上
await sleep(700);

// C2 的进程表**只对被托管的那个应用**失明——A-6 那条失手的形状。
const C2 = startHelper("sess-C", { blindPids: [appPid] });
const id2 = await C2.call("identify", {
  agent: "Claude Code", session: "sess-C", startedAt: new Date().toISOString(),
});
const report2 = JSON.stringify(id2.data?.restoreReport || []);
check(
  "进程表答不上来时：这一轮不还原，但**明说**是留了尾巴，不是「进程没了」",
  /did not answer/.test(report2) && !/is gone/.test(report2),
  report2.slice(0, 260)
);
check(
  "锁文件保住了（没有被一份缺一条的锁集覆盖掉）",
  existsSync(join(STATE, "agents", "sess-C.locks.json")),
  execSync(`ls "${join(STATE, "agents")}"`).toString().trim()
);
kill9(C2);
await sleep(500);

// 下一轮（进程表恢复正常）把它补上——这才是「不丢」的完整意思。
const C3 = startHelper("sess-C");
const id3 = await C3.call("identify", {
  agent: "Claude Code", session: "sess-C", startedAt: new Date().toISOString(),
});
check(
  "下一轮进程表答得上来时，锁被补回来",
  await locked(C3),
  JSON.stringify(id3.data?.restoreReport || []).slice(0, 260)
);

const f = failures();
const s = skips();
console.log(f ? `\n${f} 条断言失败` : s ? `\n全部通过（${s} 条跳过）` : "\n全部通过");
finish(f > 0 ? 1 : 0);
