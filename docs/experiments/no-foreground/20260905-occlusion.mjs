// 被遮挡的 Electron 窗口：截图会不会挂住，那两个 disable-* 参数管不管用。
//
// 背景（docs/TODO.md 第 3 条）：上一次想量这件事，卡在**造不出遮挡**——用另一个同尺寸
// 同坐标的 fixture 窗口去盖，两边的 document.visibilityState 都还是 "visible"。
// 盖不出那个状态，两组一样快的数字什么都不能证明。
//
// 这一轮换一个盖法，并且带上一个**控制组**（回答「在这台机器上 visibilityState 到底能不能
// 变」——上一次没有这个对照，所以分不清是「没盖住」还是「这个信号根本不动」）：
//
//   起两个 Electron 实例：A 带产品的两个 disable-* 参数，B 只带 --remote-debugging-port
//   ① 基线      两个都在屏幕上，读 visibilityState，各测三次 captureScreenshot
//   ② 应用隐藏  NSRunningApplication.hide()（控制组：不是遮挡，但一定不可见）
//   ③ 盖住      aom-cover 开一扇不透明、盖满整块显示器、层级更高的窗口
//   每一步都读 visibilityState 并计时截图
//
// 不碰用户的屏幕：全部发生在**舞台**（虚拟显示器）上——先建舞台，把两个窗口搬上去，
// 再在舞台那块显示器上盖。舞台建不起来时退回第二块物理显示器并**在输出里写明**，
// 免得把「在用户看得见的屏幕上量的」当成「在舞台上量的」。
//
// 起的每个进程都记 pid、按 pid 收、收完核实（`kill %1` 在 zsh -c 里不生效，漏掉的
// 空转会烧掉几个核并污染此后的每一次测量）。
import { spawn, execSync, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// 被测应用默认是矩阵的 Electron fixture；`APP_PATH=/Applications/Obsidian.app` 换成
// 实验二里那个真实应用——「被测实例换成真实应用会不会挂住」是这条实验剩下的唯一变量。
const APP = process.env.APP_PATH || join(ROOT, "test/fixture/electron/dist/aom-mx-electron.app");
const COVER = join(ROOT, "bin/aom-cover");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

if (!existsSync(APP)) {
  console.error(`没有 ${APP}；默认那个先跑 test/fixture/electron/build.sh，或者用 APP_PATH= 指一个装好的应用`);
  process.exit(2);
}

const pids = [];       // 自己起的进程，按 pid 收
let helper = null;
let stageMade = false;

// ---- helper（直连，不经 MCP） ----
function startHelper() {
  helper = spawn(join(ROOT, "bin", "axd"), [], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, AGENT_ON_MAC_TEST_CONSENT: "session" },
  });
  let nextId = 1;
  const waiting = new Map();
  helper.stdout.on("data", (b) => {
    for (const line of b.toString().split("\n").filter(Boolean)) {
      try {
        const m = JSON.parse(line);
        const w = waiting.get(m.id);
        if (w) { waiting.delete(m.id); w(m); }
      } catch {}
    }
  });
  return (cmd, params = {}) =>
    new Promise((res) => {
      const id = nextId++;
      waiting.set(id, res);
      helper.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
      setTimeout(() => res({ ok: false, error: "timeout" }), 20000);
    });
}
const call = startHelper();

// ---- CDP ----
async function cdp(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = list.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pend = {};
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend[m.id]) { pend[m.id](m); delete pend[m.id]; }
  };
  const send = (method, params = {}, timeoutMs = 8000) =>
    new Promise((r) => {
      const i = ++id;
      const t = setTimeout(() => { delete pend[i]; r({ __timeout: true }); }, timeoutMs);
      pend[i] = (m) => { clearTimeout(t); r(m); };
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  return {
    ws,
    send,
    ev: async (expr) =>
      (await send("Runtime.evaluate", { expression: expr, returnByValue: true }))?.result?.result?.value,
  };
}

/// 一次取样：可见性 + 三连拍的耗时与字节数。挂住就如实写 timeout。
async function sample(name, c) {
  const vis = await c.ev("document.visibilityState");
  const hidden = await c.ev("document.hidden");
  const shots = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const r = await c.send("Page.captureScreenshot", { format: "png" }, 8000);
    const ms = Date.now() - t0;
    shots.push(r?.__timeout ? `TIMEOUT(>8000ms)` : `${ms}ms/${Math.round(Buffer.from(r.result.data, "base64").length / 1024)}KB`);
  }
  log(`   ${name}: visibilityState=${vis} hidden=${hidden} captureScreenshot=${shots.join(" ")}`);
  return { vis, hidden, shots };
}

function launch(port, withDisableFlags) {
  const args = ["-n", "-a", APP, "--args", `--remote-debugging-port=${port}`];
  if (withDisableFlags) {
    args.push("--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding");
  }
  execFileSync("/usr/bin/open", args);
}

async function waitPort(port, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      if (r.find((t) => t.type === "page")) return true;
    } catch {}
    await sleep(300);
  }
  return false;
}

// 只收**自己起的** pid。原来这里还有两条 `pkill -x aom-cover` / `pkill -f aom-mx-electron`：
// 按名字杀会打死另一个会话正在用的同名进程（仓库里已经为这件事付过一次代价，见
// test/lib/procs.mjs 的注释）。自己起的进程 pid 全在 `pids` 里，按名字那两条是多余的。
function cleanup() {
  for (const p of pids) { try { process.kill(p, "SIGKILL"); } catch {} }
  if (stageMade) call("stage_release").catch(() => {});
}
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(1); });

// ─────────────────────────────────────────────────────────────── 舞台
const st = await call("stage_create", { width: 1920, height: 1080 });
let coverArg = null;
let where = "";
if (st.ok && st.data?.active) {
  stageMade = true;
  const b = st.data.bounds || st.data.displayBounds;
  log(`舞台已建：display=${st.data.displayID} bounds=${JSON.stringify(b)} hostPid=${st.data.hostPid}`);
  coverArg = Array.isArray(b) ? b.join(",") : `${b.x},${b.y},${b.width},${b.height}`;
  where = "舞台（虚拟显示器）";
} else {
  log(`舞台建不起来：${JSON.stringify(st).slice(0, 200)}`);
  log("退回第二块物理显示器 —— 注意：这块屏用户可能看得见。");
  const screens = execFileSync(COVER, ["list"]).toString().trim().split("\n");
  log(screens.map((l) => "  " + l).join("\n"));
  const second = screens[1];
  if (!second) { log("只有一块显示器，且没有舞台。停在这里，不去盖用户正在看的屏。"); process.exit(3); }
  coverArg = second.split("cg=")[1];
  where = "第二块物理显示器";
}
log(`遮挡将发生在：${where}（cover 矩形 ${coverArg}）\n`);

// ─────────────────────────────────────────────────────────── 两个实例
const PORT_A = 9711, PORT_B = 9712;
launch(PORT_A, true);
await sleep(1500);
launch(PORT_B, false);
const okA = await waitPort(PORT_A), okB = await waitPort(PORT_B);
log(`A（带两个 disable-*）端口 ${PORT_A}: ${okA ? "up" : "NO"}；B（对照）端口 ${PORT_B}: ${okB ? "up" : "NO"}`);
if (!okA || !okB) {
  log("两个实例没都起来 —— LaunchServices 对同一个 bundle 的第二个实例可能只是激活了第一个。");
  process.exit(4);
}
// 找**自己拉起的那两个主进程**，判据是它们的 argv 里带着自己刚指定的调试端口——
// 不按可执行名找：同一个 bundle 机器上可能还有用户自己开着的实例，按名字会把它一起
// 搬上舞台、盖住、最后 SIGKILL 掉。渲染/GPU 子进程带 `--type=`，排掉。
function mainPidsWithPorts(ports) {
  return execSync("ps -Ao pid=,command=").toString().split("\n")
    .filter((l) => l.includes(APP) && !l.includes("--type=")
      && ports.some((pt) => l.includes(`--remote-debugging-port=${pt}`)))
    .map((l) => Number(l.trim().split(/\s+/)[0])).filter(Boolean);
}
const pidsOfApp = mainPidsWithPorts([PORT_A, PORT_B]);
pidsOfApp.forEach((p) => pids.push(p));
log(`被测主进程（自己拉起的那两个）：${pidsOfApp.join(", ")}`);

const A = await cdp(PORT_A), B = await cdp(PORT_B);
await sleep(1500);

log("① 基线（两个窗口都在屏幕上）");
const base = { A: await sample("A 带参数", A), B: await sample("B 对照  ", B) };

// 搬上舞台。按 **pid** 搬，不按名字：两个实例同名，按名字只搬得动先解析到的那一个
// （实测第一版就是这样，B 一直留在主屏上，于是"盖住"根本没盖到它）。
if (stageMade) {
  for (const p of pidsOfApp) {
    const r = await call("stage_move", { pid: p });
    if (r.ok) log(`   stage_move pid=${p}: ${JSON.stringify(r.data).slice(0, 150)}`);
  }
  await sleep(2000);
}

log("② 控制组：把应用整个隐藏（不是遮挡，但一定不可见 —— 用来证明这个信号在这台机器上会不会动）");
for (const p of pidsOfApp) {
  execSync(`osascript -e 'tell application "System Events" to set visible of (first process whose unix id is ${p}) to false' 2>/dev/null || true`);
}
await sleep(2500);
const hiddenS = { A: await sample("A 带参数", A), B: await sample("B 对照  ", B) };
for (const p of pidsOfApp) {
  execSync(`osascript -e 'tell application "System Events" to set visible of (first process whose unix id is ${p}) to true' 2>/dev/null || true`);
}
await sleep(2000);

log("③ 盖住：不透明、盖满整块显示器、层级更高的窗口");
const cover = spawn(COVER, [coverArg], { stdio: ["ignore", "pipe", "inherit"] });
pids.push(cover.pid);
cover.stdout.on("data", (b) => log(`   aom-cover: ${b.toString().trim()}`));
await sleep(4000);
const covered = { A: await sample("A 带参数", A), B: await sample("B 对照  ", B) };
// 谁在最前：证明盖住的那扇窗真的在被测窗口之上
try {
  const z = execFileSync(join(ROOT, "bin/aom-zorder")).toString().trim().split("\n").slice(0, 6);
  log("   窗口栈（前→后）：\n" + z.map((l) => "     " + l).join("\n"));
} catch {}

cover.kill();
await sleep(1500);

// ③b 全屏遮挡。同一个 Space 里的覆盖不够（③ 已经证明），实验二那次挂住时的遮挡物是
// **一扇全屏窗口**——全屏自己占一个 Space，下面那个 Space 整个不再合成。
//
// 这一档会**抢一次前台**（全屏必须先成为 key window），所以：机器上有人在动就不做，
// 做之前记下用户此刻的应用、做完还回去，全程 6 秒。窗口开在舞台那块看不见的显示器上。
const idle = Number(execSync(`"${join(ROOT, "bin/aom-hidkey")}" useridle`).toString().trim());
if (idle < 8) {
  log(`③b 全屏遮挡：跳过 —— 人 ${idle}s 前动过，这一档要抢一次前台，不和人抢。`);
} else {
  const userApp = execSync(`osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`).toString().trim();
  log(`③b 全屏遮挡（用户此刻的应用：${userApp}，做完还回去）`);
  const fs = spawn(COVER, [coverArg, "fullscreen"], { stdio: ["ignore", "pipe", "inherit"] });
  pids.push(fs.pid);
  fs.stdout.on("data", (b) => log(`   aom-cover: ${b.toString().trim()}`));
  await sleep(6000);
  const fsS = { A: await sample("A 带参数", A), B: await sample("B 对照  ", B) };
  fs.kill();
  await sleep(1200);
  try { execSync(`osascript -e 'tell application "${userApp}" to activate'`); } catch {}
  log(`   全屏遮挡下：A=${fsS.A.vis} B=${fsS.B.vis}`);
}

log("④ 揭开");
const after = { A: await sample("A 带参数", A), B: await sample("B 对照  ", B) };

log("\n结论要看的三件事：");
log(`  · 控制组（隐藏应用）里 visibilityState 有没有变过 → ${hiddenS.A.vis}/${hiddenS.B.vis}`);
log(`  · 盖住之后有没有变过                              → ${covered.A.vis}/${covered.B.vis}`);
log(`  · 变成 hidden 的那一组，截图有没有变慢或挂住      → 见上面的三连拍`);
A.ws.close(); B.ws.close();
helper.stdin.end();
cleanup();
process.exit(0);
