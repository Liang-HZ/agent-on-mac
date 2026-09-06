// continuity「覆盖层重新出现」偶发红的定向复现。
//   · 重启段循环 N 次（默认 60），每次：hold → 接管 → 重启 MCP server → 等覆盖层回来
//   · 全程配 CPU 负载 + 进程启停风暴（负载进程**按 pid 收**，绝不留空转）
//   · 每一轮都记：等了多久、chip/scrim 有没有出现、helper 自己有几扇窗
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, ROOT } from "/Users/simplelife/OpenSource/agent-on-mac/test/lib/client.mjs";
import { reapOrphans, killPid } from "/Users/simplelife/OpenSource/agent-on-mac/test/lib/procs.mjs";

const N = Number(process.env.N || 60);
const LOAD = process.env.LOAD !== "0";
const STATE = join(process.env.TMPDIR || "/tmp", `aom-contloop-${process.pid}`);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);
const ENV = { AGENT_ON_MAC_STATE_DIR: STATE };
// 独立可执行名，理由同 escloop：别和正式套件按名字寻址的 `aom-fixture` 撞。
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
const FIXTURE = join(ROOT, "bin", "aom-contloop");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, { stdio: "inherit" });
}
const MENUBAR = join(ROOT, "bin", "aom-menubar");

reapOrphans(["aom-contloop"]);
const fixture = spawn(FIXTURE, [], { stdio: "ignore", env: { ...process.env, AOM_FIXTURE_REGULAR: "1" } });
await sleep(1600);

// 负载：4 根 CPU 火 + 一条进程启停风暴。全部按 pid 收。
const loaders = [];
if (LOAD) {
  for (let i = 0; i < 4; i++) {
    loaders.push(spawn("/bin/sh", ["-c", "while :; do :; done"], { stdio: "ignore" }));
  }
  loaders.push(spawn("/bin/sh", ["-c", "while :; do /usr/bin/true; /bin/echo -n ''; done"], { stdio: "ignore" }));
}
const stopLoad = () => { for (const p of loaders) { try { process.kill(p.pid, "SIGKILL"); } catch {} } };
process.on("exit", stopLoad);

let bad = 0, setupFailed = 0;
const rows = [];
for (let r = 0; r < N; r++) {
  let c = startClient(ENV);
  try {
    await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {},
      clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" } });
    // 上一轮结束时应用还停在「用户接管」态（release 在接管期间是被拒的，这是产品的设计）。
    // 下一轮要重新托管就得显式 reclaim——那正是用户在聊天里说「继续」之后 agent 该做的事。
    let h = await c.toolErr("desktop_session", { op: "hold", app: "aom-contloop", keyboard: true });
    if (h.error && /takeover_by_user/.test(h.error)) {
      h = await c.toolErr("desktop_session", { op: "hold", app: "aom-contloop", keyboard: true, reclaim: true });
    }
    if (h.error) { setupFailed++; continue; }
    // 用户按「接管」：菜单栏 fixture 替我们点那一下
    const hp0 = (await c.tool("desktop_app", { op: "status" })).pid;
    // 面板上的那一项是**异步画上去的**（SharedState 每 1.6s 发布一次），press 太早就找不到它。
    // 按不到 ≠ 覆盖层没回来：这两件事要分开数，否则一个仪器问题会把 55/60 报成产品失手。
    let pressed = false;
    for (let k = 0; k < 8 && !pressed; k++) {
      await sleep(900);
      try { execSync(`"${MENUBAR}" press ${hp0} "aom-contloop" "接管"`, { stdio: "ignore" }); pressed = true; }
      catch {}
    }
    if (!pressed) { setupFailed++; await c.toolErr("desktop_session", { op: "release", app: "aom-contloop" }); continue; }
    await sleep(500);
    // 重启 server
    c.kill();
    await sleep(600);
    c = startClient(ENV);
    await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {},
      clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" } });
    fixture.kill("SIGUSR1");   // 应用自己上前台：覆盖层要跟着重建
    const t0 = Date.now();
    let view = null, ok = false;
    for (let i = 0; i < 24; i++) {
      await sleep(250);
      view = await c.tool("desktop_session", { op: "status" });
      const l = view.locks?.[0];
      if (l?.frontmost && Array.isArray(l.chip) && Array.isArray(l.scrim)) { ok = true; break; }
    }
    const hp = (await c.tool("desktop_app", { op: "status" })).pid;
    let wins = null;
    try { wins = (await c.tool("desktop_app", { op: "windows", pid: hp })).windows?.length; } catch (e) { wins = String(e.message).slice(0, 60); }
    rows.push({ r, ok, ms: Date.now() - t0, wins, lock: JSON.stringify(view?.locks?.[0] ?? null).slice(0, 200) });
    if (!ok) { bad++; console.log(`ROUND ${r} BAD ms=${Date.now() - t0} helperWindows=${wins} lock=${rows[rows.length-1].lock}`); }
    else if (r % 10 === 0) console.log(`round ${r} ok in ${Date.now() - t0}ms, helper windows=${wins}`);
    await c.toolErr("desktop_session", { op: "release", app: "aom-contloop" });
  } catch (e) {
    bad++;
    console.log(`ROUND ${r} ERROR ${String(e.message).slice(0, 160)}`);
  } finally {
    c.kill();
    await sleep(250);
  }
}
stopLoad();
fixture.kill();
execSync(`rm -rf "${STATE}"`);
const oks = rows.filter((x) => x.ok);
const ms = oks.map((x) => x.ms).sort((a, b) => a - b);
console.log(`\n=== ${N} rounds, load=${LOAD}: ${bad} bad, ${setupFailed} setup-failed（面板上按不到「接管」，不算产品失手）`);
if (ms.length) console.log(`overlay back after: min ${ms[0]}ms median ${ms[Math.floor(ms.length/2)]}ms max ${ms[ms.length-1]}ms`);
console.log(`helper window counts seen: ${JSON.stringify([...new Set(rows.map((x) => x.wins))])}`);
