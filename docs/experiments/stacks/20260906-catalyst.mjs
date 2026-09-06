// Catalyst 栈：真实应用上跑一遍 read_window + query，把「打崩 helper」那条不变式在**真的
// Catalyst 应用**上再走一次（fixture 只能守住坏几何这一条，守不住「这个栈的树长什么样」）。
//
// 样本由 `desktop_app {op:"stack", path}` 离线扫出来（判据是 bundle 结构，不看名字），
// 每个都后台拉起（activate:false）、只读、按 pid 收掉。helper 的退出码一并核对——
// 当初那个缺陷的表现就是 helper SIGTRAP 掉，而不是返回一个错误。
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startClient, sleep } from "../../../test/lib/client.mjs";

const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "deny" });
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "catalyst", title: "catalyst", version: "0" } });
const APPS = process.argv.slice(2).length ? process.argv.slice(2) : [
  "/System/Applications/Stocks.app", "/System/Applications/Clock.app",
  "/System/Applications/Weather.app", "/System/Applications/Podcasts.app",
];
const rows = [];
const stats = (t) => { let n = 0, act = 0, noFrame = 0; const roles = {};
  const walk = (x) => { n++; roles[x.role || "?"] = (roles[x.role || "?"] || 0) + 1; if ((x.actions || []).length) act++; if (!x.frame) noFrame++; (x.children || []).forEach(walk); };
  if (t) walk(t); return { n, act, noFrame, roles }; };
for (const path of APPS) {
  const row = { path };
  try {
    const st = await c.toolErr("desktop_app", { op: "stack", path });
    row.stack = st.ok?.stack ?? st.error?.slice(0, 80);
    row.evidence = (st.ok?.evidence || []).join(" | ").slice(0, 200);
    const o = await c.toolErr("desktop_app", { op: "open", app: path });
    if (o.error) { row.error = o.error.slice(0, 200); rows.push(row); console.log(`${path}\tOPEN FAILED\t${row.error}`); continue; }
    row.pid = o.ok.app?.pid;
    row.alreadyRunning = o.ok.alreadyRunning;
    const fg = o.ok.foreground || {};
    row.selfActivationAttempts = fg.selfActivationAttempts;
    row.restoredMs = fg.restoredMs;
    row.spaceSwitches = fg.spaceSwitches;
    await sleep(3500);
    for (let i = 0; i < 2; i++) {
      const t0 = Date.now();
      const r = await c.toolErr("desktop_read_window", { pid: row.pid, max_nodes: 3000, timeout_ms: 30000 });
      const ms = Date.now() - t0;
      if (r.error) { row[`read${i}`] = `ERR ${r.error.slice(0, 160)}`; continue; }
      const s = stats(r.ok.tree);
      row[`read${i}`] = { ms, nodes: s.n, actionable: s.act, noFrame: s.noFrame, truncated: r.ok.stats?.truncated };
      if (i === 0) row.roles = JSON.stringify(s.roles).slice(0, 300);
    }
    const t1 = Date.now();
    const q = await c.toolErr("desktop_query", { pid: row.pid, max: 500 });
    row.query = q.error ? `ERR ${q.error.slice(0, 160)}` : { ms: Date.now() - t1, nodes: (q.ok.nodes || []).length, texts: (q.ok.texts || []).length };
    const t2 = Date.now();
    const qa = await c.toolErr("desktop_query", { pid: row.pid, filter: { actionable: true }, max: 500 });
    row.queryActionable = qa.error ? `ERR ${qa.error.slice(0, 120)}` : { ms: Date.now() - t2, nodes: (qa.ok.nodes || []).length };
    // helper 还活着吗——当初那个缺陷是 SIGTRAP，不是一个错误返回。
    const h = await c.toolErr("desktop_app", { op: "status" });
    row.helperAlive = !h.error && !!h.ok?.pid;
    console.log(`${path}\t${row.stack}\tread=${JSON.stringify(row.read0)}\tquery=${JSON.stringify(row.query)}\tactionable=${JSON.stringify(row.queryActionable)}\thelperAlive=${row.helperAlive}`);
  } catch (e) {
    row.error = String(e.message || e).slice(0, 200);
    console.log(`${path}\tERROR\t${row.error}`);
  } finally {
    if (row.pid && !row.alreadyRunning) {
      try { process.kill(row.pid, "SIGTERM"); } catch {}
      let gone = false;
      for (let i = 0; i < 20; i++) { await sleep(300); try { process.kill(row.pid, 0); } catch { gone = true; break; } }
      if (!gone) { try { process.kill(row.pid, "SIGKILL"); } catch {} }
      row.reaped = gone ? "sigterm" : "sigkill";
    }
    rows.push(row);
    await sleep(600);
  }
}
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "catalyst.json"), JSON.stringify(rows, null, 2));
c.kill(); process.exit(0);
