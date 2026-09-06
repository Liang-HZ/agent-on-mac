// helper 的信号处理器：async-signal-safe 之后，SIGTERM 在 malloc 压力下的退出时间分布，
// 以及每一次之后闸门名单必须为空。
//
// 压力怎么造：信号处理器里原来那三件收尾都要分配 / 取锁，被信号打断的线程正握着 malloc
// 锁时就死锁在处理器里。所以打信号之前先让 helper 疯狂分配——`overview` / `query` 每次
// 都要走一整棵 AX 树，是这个进程里最重的分配路径；不等回话地连发，然后在随机时刻 SIGTERM。
import { spawn, execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
const ROOT = "/Users/simplelife/OpenSource/agent-on-mac";
const AXD = join(ROOT, "bin", "axd");
const PERMFRONT = "/tmp/permfront";
const N = Number(process.env.N || 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gateCount = () => {
  const out = execFileSync(PERMFRONT, ["has", String(process.pid)]).toString();
  return Number(/count=(-?\d+)/.exec(out)?.[1] ?? NaN);
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const times = [];
let stuck = 0, gateDirty = 0, stateLeft = 0, gateWorst = 0;
for (let i = 0; i < N; i++) {
  const dir = mkdtempSync(join(tmpdir(), "aom-sig-"));
  const h = spawn(AXD, [], {
    stdio: ["pipe", "ignore", "ignore"],
    env: { ...process.env, AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "session" },
  });
  let exited = false;
  h.on("exit", () => (exited = true));
  h.stdin.on("error", () => {});   // 进程走了之后还在写 → EPIPE，忽略（压力源不是断言）
  h.on("error", () => {});
  await sleep(500);
  // 连发不等回话：把主线程和 stdin 线程同时压在分配上
  let id = 1;
  const pump = setInterval(() => {
    for (let k = 0; k < 6; k++) {
      try {
        h.stdin.write(JSON.stringify({ id: id++, cmd: "overview", params: { other_spaces: true } }) + "\n");
        h.stdin.write(JSON.stringify({ id: id++, cmd: "apps", params: {} }) + "\n");
      } catch {}
    }
  }, 5);
  await sleep(200 + Math.random() * 500);
  const t0 = Date.now();
  try { process.kill(h.pid, "SIGTERM"); } catch {}
  let ms = -1;
  for (let w = 0; w < 600; w++) {
    if (exited || !alive(h.pid)) { ms = Date.now() - t0; break; }
    await sleep(10);
  }
  clearInterval(pump);
  if (ms < 0) { stuck++; try { process.kill(h.pid, "SIGKILL"); } catch {} }
  else times.push(ms);
  // 名单归闸门宿主清（helper 的处理器只往它的管道里写一行 release）。宿主一拍 50ms，
  // 加上「父进程没了」那条兜底，给它 1 秒。
  let n = gateCount(), waited = 0;
  while (n > 0 && waited < 1000) { await sleep(50); waited += 50; n = gateCount(); }
  if (n > 0) {
    gateDirty++;
    // 取证：名单立着的时候「谁还在挡」只有协调点答得出，而活着的宿主进程列表说明
    // 是「没人清」还是「有人正在挡」。这两种指向完全不同的代码。
    let hosts = "";
    try { hosts = execFileSync("/bin/cat", [join(process.env.HOME, ".agent-on-mac/front-gate/hosts.json")]).toString(); } catch (e) { hosts = String(e.message); }
    let ps = "";
    try { ps = execFileSync("/bin/ps", ["-Ao", "pid,ppid,stat,etime,command"]).toString()
      .split("\n").filter((l) => /front-gate-host|bin\/axd/.test(l)).join(" | "); } catch {}
    console.log(`round ${i}: gate NOT clear after ${waited}ms, count=${n}\n   helperPid=${h.pid} hosts.json=${hosts.trim()}\n   ps=${ps}`);
    // 等它清干净再往下，否则下一轮的判据被污染
    let extra = 0;
    while (gateCount() > 0 && extra < 5000) { await sleep(100); extra += 100; }
    console.log(`   cleared after a further ${extra}ms`);
  }
  else if (waited > gateWorst) gateWorst = waited;
  // 共享状态文件必须被 unlink 掉（处理器里预先 strdup 好的路径）。
  const ad = join(dir, "agents");
  const left = existsSync(ad) ? readdirSync(ad).filter((f) => f.endsWith(".json")) : [];
  if (left.length) { stateLeft++; console.log(`round ${i}: state files left ${JSON.stringify(left)}`); }
  rmSync(dir, { recursive: true, force: true });
  if (i % 25 === 0) console.log(`… ${i}/${N} exitMs=${ms} gate=${n}`);
}
times.sort((a, b) => a - b);
const p = (q) => times[Math.min(times.length - 1, Math.floor(times.length * q))];
console.log(`\n=== ${N} SIGTERMs under malloc pressure`);
console.log(`exit time: min ${times[0]}ms  p50 ${p(0.5)}ms  p90 ${p(0.9)}ms  p99 ${p(0.99)}ms  max ${times[times.length-1]}ms`);
console.log(`never exited within 6s: ${stuck}`);
console.log(`gate list not empty within 1s after exit: ${gateDirty} (worst wait ${gateWorst}ms)`);
console.log(`state files left behind by the handler: ${stateLeft}`);
