// 组合键经 CDP 打到菜单项、菜单项后面是一扇 NSAlert：模态立起来的那一刻，AX 还答不答？
//
// 这是「投出去 → 端点不应答 → 按 pid 用 AX 查模态窗」这条产品路径的前提。前提要是
// 不成立（模态期间 AX 也跟着不答），那条路径就得换成 CGWindowList 数窗口。
//
// 全程只对被测应用做只读的事 + 一发按 pid 的 Escape（把它自己弹的框收掉）。
// 被测应用由本脚本按产品路径后台拉起，用完按 pid 收。
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APP = process.argv[2] || "/Applications/Obsidian.app";
const COMBO = process.argv[3] || "p";

const pids = [];
let helper = null;
function startHelper() {
  const dir = mkdtempSync(join(tmpdir(), "aom-modal-"));
  helper = spawn(join(ROOT, "bin", "axd"), [], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, AGENT_ON_MAC_TEST_CONSENT: "session", AGENT_ON_MAC_STATE_DIR: dir },
  });
  let nextId = 1;
  const waiting = new Map();
  helper.stdout.on("data", (b) => {
    for (const line of b.toString().split("\n").filter(Boolean)) {
      try { const m = JSON.parse(line); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } } catch {}
    }
  });
  return (cmd, params = {}) => new Promise((res) => {
    const id = nextId++;
    waiting.set(id, res);
    helper.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
    setTimeout(() => { if (waiting.delete(id)) res({ error: `helper timeout on ${cmd}` }); }, 20000);
  });
}

// ---- 直连 CDP ----
async function targets(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) });
  return await r.json();
}
function conn(url) {
  const ws = new WebSocket(url);
  let n = 1;
  const pend = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const p = pend.get(m.id); if (p) { pend.delete(m.id); p(m); } };
  return {
    ready: new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; }),
    send(method, params = {}, ms = 6000) {
      const id = n++;
      return new Promise((res) => {
        pend.set(id, (m) => res({ ok: m.result, err: m.error }));
        ws.send(JSON.stringify({ id, method, params }));
        setTimeout(() => { if (pend.delete(id)) res({ timeout: true }); }, ms);
      });
    },
    close: () => { try { ws.close(); } catch {} },
  };
}

const H = startHelper();
let pid = null;
try {
  await sleep(600);
  await H("identify", { session: "modal-experiment", label: "modal probe" });
  const o = await H("open", { app: APP });
  if (o.error) throw new Error(JSON.stringify(o.error));
  pid = o.data.app.pid;
  pids.push(pid);
  const port = o.data.cdp?.port;
  console.log(`open: pid=${pid} port=${port} readyMs=${o.data.cdp?.readyMs} cdp=${JSON.stringify(o.data.cdp)}`);
  if (!port) throw new Error("no port");
  await sleep(6000);

  const ts = (await targets(port)).filter((t) => t.type === "page");
  console.log(`targets: ${ts.length} page(s)`);
  const c = conn(ts[0].webSocketDebuggerUrl);
  await c.ready;

  const before = await H("windows", { pid });
  console.log(`AX windows before: ${JSON.stringify(before.data?.windows ?? before.error)}`);
  const cgBefore = Number(execFileSync("/bin/sh", ["-c",
    `/usr/bin/python3 -c 'import Quartz,sys;print(len([w for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly|Quartz.kCGWindowListExcludeDesktopElements,0) if w.get("kCGWindowOwnerPID")==${pid}]))' 2>/dev/null || echo -1`]).toString().trim());
  console.log(`CG windows before: ${cgBefore}`);

  // 投一发 meta+<COMBO>（rawKeyDown）
  const key = COMBO;
  const base = { key, code: `Key${key.toUpperCase()}`, modifiers: 4,
    windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), nativeVirtualKeyCode: key.toUpperCase().charCodeAt(0) };
  const t0 = Date.now();
  const down = await c.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base }, 3000);
  console.log(`keyDown: ${Date.now() - t0}ms ${JSON.stringify(down).slice(0, 120)}`);
  const t1 = Date.now();
  const up = await c.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, 3000);
  console.log(`keyUp:   ${Date.now() - t1}ms ${JSON.stringify(up).slice(0, 120)}`);
  const t2 = Date.now();
  const ev = await c.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, 3000);
  console.log(`evaluate: ${Date.now() - t2}ms ${JSON.stringify(ev).slice(0, 160)}`);
  const wedged = !!(down.timeout || up.timeout || ev.timeout);
  console.log(`WEDGED = ${wedged}`);

  // /json 还答不答
  const t3 = Date.now();
  let jsonOk = false;
  try { await targets(port); jsonOk = true; } catch {}
  console.log(`/json after: ${jsonOk ? "answers" : "no answer"} (${Date.now() - t3}ms)`);

  // ---- 关键的一问：模态期间 AX 答不答 ----
  for (let i = 0; i < 3; i++) {
    const ta = Date.now();
    const w = await H("windows", { pid });
    console.log(`AX windows during #${i}: ${Date.now() - ta}ms -> ${JSON.stringify(w.data?.windows ?? w.error).slice(0, 500)}`);
    const tq = Date.now();
    const q = await H("read_window", { pid, max_nodes: 60, timeout_ms: 6000 });
    console.log(`AX read_window during #${i}: ${Date.now() - tq}ms -> ${JSON.stringify(q.data ?? q.error).slice(0, 900)}`);
    await sleep(400);
  }
  const cgDuring = Number(execFileSync("/bin/sh", ["-c",
    `/usr/bin/python3 -c 'import Quartz;print(len([w for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly|Quartz.kCGWindowListExcludeDesktopElements,0) if w.get("kCGWindowOwnerPID")==${pid}]))' 2>/dev/null || echo -1`]).toString().trim());
  console.log(`CG windows during: ${cgDuring}`);

  // ---- 救回来：按 pid 一发 Escape ----
  if (wedged) {
    const te = Date.now();
    const esc = await H("key", { pid, key: "escape", menu: false });
    console.log(`escape by pid: ${Date.now() - te}ms ${JSON.stringify(esc.data ?? esc.error).slice(0, 200)}`);
    await sleep(500);
    const t4 = Date.now();
    const ev2 = await c.send("Runtime.evaluate", { expression: "2+2", returnByValue: true }, 4000);
    console.log(`evaluate after escape: ${Date.now() - t4}ms ${JSON.stringify(ev2).slice(0, 160)}`);
  }
  c.close();
} catch (e) {
  console.error("ERR", e);
} finally {
  for (const p of pids) { try { process.kill(p, "SIGTERM"); } catch {} }
  await sleep(1500);
  for (const p of pids) { try { process.kill(p, 0); console.log(`pid ${p} still alive -> SIGKILL`); process.kill(p, "SIGKILL"); } catch { console.log(`pid ${p} gone`); } }
  if (helper) helper.kill("SIGTERM");
  await sleep(400);
  process.exit(0);
}
