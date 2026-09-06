// Flutter 栈的完整交互矩阵：样本是本机正在跑的企业微信（Flutter 主栈，内嵌 CEF/Qt）。
//
// 每一行都真做：读、按角色查、点（AX 动作 / 背景指针坐标两条都试）、打字、组合键、
// 滚动、拖拽、菜单、截图、搬上舞台再搬回。每一格记「成不成 + 多少毫秒 + 走的哪条通道」。
//
// 规矩：
//   • 不 quit 它；不 activate（不抢用户前台，全程走产品的后台路径）；
//   • 不发送任何消息——只往输入框里打字，再清掉；绝不按 Enter、绝不点发送；
//   • 窗口搬上舞台之后**搬回原位**，几何前后核对；
//   • 全程用一个 100ms 前台采样器旁观，报出有没有翻转。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startClient, sleep, ROOT } from "../../../test/lib/client.mjs";

const PID = Number(process.argv[2] || 612);
const SAMPLER_SRC = join(ROOT, "docs/experiments/no-foreground/front.swift");
const SAMPLER = join(ROOT, "bin", "aom-front");
if (!existsSync(SAMPLER) || statSync(SAMPLER).mtimeMs < statSync(SAMPLER_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${SAMPLER}" "${SAMPLER_SRC}"`, { stdio: "inherit" });
}
const sampler = spawn(SAMPLER, ["600", "100"], { stdio: ["ignore", "pipe", "inherit"] });
let sampleText = "";
sampler.stdout.on("data", (d) => (sampleText += d));

const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "session" });
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "flutter-matrix", title: "flutter matrix", version: "0" } });
const T = { pid: PID };
const rows = [];
async function cell(name, fn) {
  const t0 = Date.now();
  let r, err = null;
  try { r = await fn(); } catch (e) { err = String(e.message || e).slice(0, 300); }
  const ms = Date.now() - t0;
  rows.push({ name, ms, ...(err ? { error: err } : {}), ...(r && typeof r === "object" ? r : { value: r }) });
  console.log(`${name}\t${ms}ms\t${JSON.stringify(err ?? r).slice(0, 240)}`);
  return r;
}
const stats = (tree) => {
  let n = 0, act = 0; const roles = {};
  const walk = (x) => { n++; roles[x.role || "?"] = (roles[x.role || "?"] || 0) + 1; if ((x.actions || []).length) act++; (x.children || []).forEach(walk); };
  if (tree) walk(tree);
  return { nodes: n, actionable: act, pct: n ? Math.round(act * 100 / n) : 0, roles };
};
let originalFrame = null;
try {
  const w0 = await c.tool("desktop_app", { op: "windows", ...T });
  originalFrame = w0.windows?.[0]?.frame;
  console.log(`window before: ${JSON.stringify(originalFrame)}`);

  for (let i = 0; i < 3; i++) {
    await cell(`read_window (list view) #${i}`, async () => {
      const r = await c.tool("desktop_read_window", { ...T, max_nodes: 3000, timeout_ms: 60000 });
      const s = stats(r.tree);
      return { nodes: s.nodes, actionable: s.actionable, pct: s.pct, truncated: r.stats?.truncated };
    });
  }
  await cell("query all (compact)", async () => {
    const r = await c.tool("desktop_query", { ...T, max: 500 });
    return { nodes: (r.nodes || []).length, truncated: r.stats?.truncated };
  });
  await cell("query role=AXButton,AXCell", async () => {
    const r = await c.tool("desktop_query", { ...T, filter: { roles: ["Button", "Cell"] }, max: 500 });
    return { nodes: (r.nodes || []).length };
  });
  await cell("query actionable only", async () => {
    const r = await c.tool("desktop_query", { ...T, filter: { actionable: true }, max: 500 });
    return { nodes: (r.nodes || []).length };
  });
  await cell("query text=WeCom Team", async () => {
    const r = await c.tool("desktop_query", { ...T, filter: { text: "WeCom Team" }, max: 20 });
    return { nodes: (r.nodes || []).length, first: (r.nodes || [])[0]?.role };
  });

  const list = await c.tool("desktop_query", { ...T, filter: { text: "WeCom Team" }, max: 20, fields: "frames" });
  const target = (list.nodes || [])[0];
  console.log(`click target: ${JSON.stringify(target).slice(0, 220)}`);
  if (target?.ref) {
    await cell("click via AX (desktop_do)", async () => {
      const r = await c.toolErr("desktop_do", { ref: target.ref });
      return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
    });
  }
  await sleep(1500);
  let opened = await c.tool("desktop_read_window", { ...T, max_nodes: 3000, timeout_ms: 60000 });
  let after = stats(opened.tree);
  console.log(`after AX click: ${after.nodes} nodes`);
  if (target?.frame) {
    const f = target.frame;
    console.log(`pointer target frame: ${JSON.stringify(f)}`);
    await cell("click via background pointer (coordinates)", async () => {
      const r = await c.toolErr("desktop_pointer", { op: "click", ...T, x: f[0] + Math.round(f[2] / 2), y: f[1] + Math.round(f[3] / 2) });
      return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
    });
    await sleep(1800);
  }
  await cell("read_window (conversation open) — the heavy case", async () => {
    const r = await c.tool("desktop_read_window", { ...T, max_nodes: 3000, timeout_ms: 60000 });
    const s = stats(r.tree);
    return { nodes: s.nodes, actionable: s.actionable, pct: s.pct, truncated: r.stats?.truncated, roles: JSON.stringify(s.roles).slice(0, 420) };
  });
  await cell("read_window again (warm)", async () => {
    const r = await c.tool("desktop_read_window", { ...T, max_nodes: 3000, timeout_ms: 60000 });
    const s = stats(r.tree); return { nodes: s.nodes, actionable: s.actionable, pct: s.pct };
  });
  await cell("query actionable only (conversation open)", async () => {
    const r = await c.tool("desktop_query", { ...T, filter: { actionable: true }, max: 500 });
    return { nodes: (r.nodes || []).length };
  });
  await cell("query role=AXTextArea/AXTextField", async () => {
    const r = await c.tool("desktop_query", { ...T, filter: { roles: ["TextArea", "TextField"] }, max: 50 });
    return { nodes: (r.nodes || []).length, list: JSON.stringify((r.nodes || []).map((n) => [n.role, n.name, n.frame])).slice(0, 420) };
  });

  // 打字：目标是**搜索框**（左上角那个 AXTextField）。选它有两个理由：一是这一栏在任何
  // 会话状态下都在，二是往搜索框里打字不会把任何东西发给任何人——这条通道要验的是
  // 「文本注入到不到得了 Flutter 应用的输入控件」，不是「能不能发消息」。
  // 打完清空。全程不按回车。
  const fields = await c.tool("desktop_query", { ...T, filter: { roles: ["TextArea", "TextField"] }, max: 50, fields: "frames" });
  console.log(`text controls: ${JSON.stringify((fields.nodes || []).map((n) => [n.role, n.frame, String(n.value || "").slice(0, 20)]))}`);
  const search = (fields.nodes || []).find((n) => n.role === "AXTextField" && (n.frame?.[1] ?? 999) < 60);
  console.log(`search field: ${JSON.stringify(search)}`);
  if (search?.ref) {
    await cell("focus the search field (AX)", async () => {
      const r = await c.toolErr("desktop_do", { ref: search.ref, focus: true });
      return { ok: !r.error, detail: (r.error || "").slice(0, 160) };
    });
    await cell("type into the search field (per-pid event record, never Enter)", async () => {
      const r = await c.toolErr("desktop_input", { ...T, text: "aomprobe" });
      return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
    });
    await sleep(900);
    await cell("read the search field back — did the text LAND?", async () => {
      const r = await c.tool("desktop_query", { ...T, filter: { roles: ["TextField"] }, max: 20, fields: "frames" });
      const f = (r.nodes || []).find((n) => (n.frame?.[1] ?? 999) < 60);
      return { value: String(f?.value ?? ""), landed: String(f?.value ?? "").includes("aomprobe") };
    });
    await cell("set_value on the same field (AX write, the other text route)", async () => {
      const r = await c.toolErr("desktop_ax", { op: "set", ref: search.ref, attribute: "AXValue", value: "aom-set-value" });
      return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
    });
    await sleep(600);
    await cell("read it back after the AX write", async () => {
      const r = await c.tool("desktop_query", { ...T, filter: { roles: ["TextField"] }, max: 20, fields: "frames" });
      const f = (r.nodes || []).find((n) => (n.frame?.[1] ?? 999) < 60);
      return { value: String(f?.value ?? "") };
    });
    await cell("clear the search field (cmd+a then delete, per-pid)", async () => {
      const a = await c.toolErr("desktop_input", { ...T, keys: ["cmd+a"] });
      const d = await c.toolErr("desktop_input", { ...T, keys: ["delete"] });
      return { selectAll: a.error ? a.error.slice(0, 140) : "ok", del: d.error ? d.error.slice(0, 140) : "ok" };
    });
    await sleep(700);
    await cell("verify it is empty again", async () => {
      const r = await c.tool("desktop_query", { ...T, filter: { roles: ["TextField"] }, max: 20, fields: "frames" });
      const f = (r.nodes || []).find((n) => (n.frame?.[1] ?? 999) < 60);
      return { value: String(f?.value ?? ""), empty: !String(f?.value ?? "").trim() };
    });
  }

  // 换一个会话：点第二条聊天行，看右栏的标题变没变——这一条验的是「点击真的落进
  // Flutter 应用并改变了它的状态」，而不是「调用返回了 ok」。
  await cell("switch conversation with a background-pointer click, then check the title changed", async () => {
    const before = (await c.tool("desktop_query", { ...T, filter: { text: "WeCom Team" }, max: 5 })).nodes?.length ?? 0;
    const rows2 = await c.tool("desktop_query", { ...T, filter: { roles: ["Row"] }, max: 40, fields: "frames" });
    const cand = (rows2.nodes || []).filter((n) => (n.frame?.[0] ?? 0) > 190 && (n.frame?.[0] ?? 0) < 450 && (n.frame?.[3] ?? 0) >= 60);
    const pick = cand.find((n) => !String(n.text || "").includes("WeCom Team")) || cand[1];
    if (!pick) return { skipped: "no second chat row" };
    const f2 = pick.frame;
    const r = await c.toolErr("desktop_pointer", { op: "click", ...T, x: f2[0] + 120, y: f2[1] + 30 });
    await sleep(1600);
    const rw = await c.tool("desktop_read_window", { ...T, max_nodes: 3000, timeout_ms: 60000 });
    const s2 = stats(rw.tree);
    return { clicked: !r.error, row: String(pick.text || "").slice(0, 40), beforeMatches: before, nodesAfter: s2.nodes, actionableAfter: s2.actionable };
  });

  await cell("key escape (per-pid)", async () => {
    const r = await c.toolErr("desktop_input", { ...T, keys: ["escape"] });
    return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
  });
  const scrollables = await c.tool("desktop_query", { ...T, filter: { roles: ["ScrollArea"] }, max: 20 });
  const sc = (scrollables.nodes || [])[0];
  if (sc?.frame) {
    await cell("scroll (background pointer)", async () => {
      const r = await c.toolErr("desktop_pointer", { op: "scroll", ...T, x: sc.frame[0] + 100, y: sc.frame[1] + 200, dy: -5 });
      return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
    });
  }
  await cell("drag (background pointer, on the splitter)", async () => {
    const r = await c.toolErr("desktop_pointer", { op: "drag", ...T, from_x: 442, from_y: 500, to_x: 452, to_y: 500 });
    return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 220) };
  });
  await cell("drag back", async () => {
    const r = await c.toolErr("desktop_pointer", { op: "drag", ...T, from_x: 452, from_y: 500, to_x: 442, to_y: 500 });
    return { ok: !r.error };
  });
  await cell("menu bar of a background app (desktop_query scope:menubar)", async () => {
    const r = await c.toolErr("desktop_query", { ...T, scope: "menubar" });
    return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 300) };
  });
  await cell("window screenshot", async () => {
    const r = await c.toolErr("desktop_screenshot", { ...T });
    const p = r.ok?.path;
    const bytes = p && existsSync(p) ? statSync(p).size : null;
    if (p) { try { execSync(`rm -f "${p}"`); } catch {} }
    return { ok: !r.error, bytes, detail: (r.error || "").slice(0, 160) };
  });

  const st = await c.toolErr("desktop_session", { op: "stage", stage: "create" });
  console.log(`stage: ${JSON.stringify(st.ok?.bounds ?? st.error).slice(0, 180)}`);
  if (!st.error) {
    await cell("stage move", async () => {
      const r = await c.toolErr("desktop_session", { op: "stage", stage: "move", ...T });
      return { detail: JSON.stringify(r.ok?.moved ?? r.error).slice(0, 320) };
    });
    await cell("read_window while staged", async () => {
      const r = await c.toolErr("desktop_read_window", { ...T, max_nodes: 800, timeout_ms: 60000 });
      return r.error ? { error: r.error.slice(0, 180) } : { nodes: stats(r.ok.tree).nodes };
    });
    await cell("stage move back", async () => {
      const r = await c.toolErr("desktop_session", { op: "stage", stage: "move", ...T, back: true });
      return { detail: JSON.stringify(r.ok ?? r.error).slice(0, 260) };
    });
    await c.toolErr("desktop_session", { op: "stage", stage: "release" });
  }
} catch (e) {
  console.error("ERR", e);
} finally {
  // Escape 会把一个原生全屏的应用踢出全屏（实测：WeCom 全屏 [0,0,1920,1080] 收到一发
  // Escape 之后变成 [0,25,1920,989]）。这一段把它还回去——被测的是用户自己的应用。
  if (JSON.stringify(originalFrame) === JSON.stringify([0, 0, 1920, 1080])) {
    const wq = await c.toolErr("desktop_query", { ...T, filter: { roles: ["Window"] }, max: 5, fields: "frames" });
    const wref = wq.ok?.nodes?.[0]?.ref;
    if (wref) {
      await c.toolErr("desktop_ax", { op: "set", ref: wref, attribute: "AXFullScreen", value: true });
      await sleep(2500);
    }
  }
  const w1 = await c.toolErr("desktop_app", { op: "windows", ...T });
  const nowFrame = w1.ok?.windows?.[0]?.frame;
  console.log(`window after: ${JSON.stringify(nowFrame)} (was ${JSON.stringify(originalFrame)})`);
  rows.push({ name: "window frame restored", value: JSON.stringify(nowFrame) === JSON.stringify(originalFrame), before: originalFrame, after: nowFrame });
  sampler.kill("SIGTERM");
  await sleep(400);
  console.log(`\nforeground sampler:\n${sampleText.split("\n").filter(Boolean).slice(0, 15).join("\n")}`);
  writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "flutter-wecom.json"), JSON.stringify({ rows, sampler: sampleText.slice(0, 6000) }, null, 2));
  c.kill();
  process.exit(0);
}
