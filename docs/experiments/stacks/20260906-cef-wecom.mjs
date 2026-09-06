// CEF 这一格：本机唯一的 CEF 样本是**内嵌**形态——企业微信的全局搜索面板（960×640），
// bundle 里带 `Chromium Embedded Framework.framework`，页面由 `企业微信 Helper (Renderer)`
// 子进程渲染。整壳形态本机没有：`/Applications`、`/System/Applications`、`~/Applications`
// 下 178 个 bundle 逐个过产品自己的离线判据（`desktop_app {op:"stack", path}`），
// 主栈是 cef 的**零个**。
//
// 三个问题，一个也不靠推断：
//   ① AX 能从这扇内嵌页面里读到多少
//   ② 事件记录的打字 / 点按能不能**落进内嵌页**——判据是**面板那块区域的像素变了**
//      （AX 不发布页面内容，所以「AX 读不出变化」不能当成「没落进去」）
//   ③ 截图拿不拿得到
//
// 怎么把面板开出来（试出来的，中间走过两条死路，都记在这里免得重走）：
//   ✗ 顶栏左上角那颗 192×24 的按钮 —— 那是用户自己的头像菜单，打开的是一扇 280×505 的
//     **原生** popover（AX 树里是 Row/Cell/StaticText：Take a Break / Favorites / …）；
//     而且应用不在前台时它不吃 Escape（没有 key window），会一直挂着。
//   ✗ 只点搜索框 —— 什么都不出。
//   ✓ 聚焦搜索框 → 打字 → 搜索框下面掉出一条 320×56 的建议条（这条也是**原生** AX：
//     `AXStaticText "Go to Global Search (⇧⌘F)"`）→ 点它 → 960×640 的 CEF 面板出来。
//
// 另一条实测到的坑：**开跑前不要发 Escape**。一发 Escape 会把主窗口踢出原生全屏
//（实测三次，`window before` 每次都从 [0,0,1920,1080] 变成 [0,25,1920,989]），
// 于是「量完还回去」还的是一个已经被自己改坏的状态。
//
// 规矩：不 quit 企业微信；只往搜索框里打字，绝不按回车、绝不发送任何东西；收尾把多出来
// 的窗口逐个按 AXCloseButton 关掉、搜索框清空、主窗口还回原生全屏、显示器的当前 Space
// 切回用户的桌面、前台还给用户原来那个应用。全程 100ms 前台采样器旁观。
//
// 一处诚实记账：**开面板这一步需要应用在前台**（不激活时点建议条不出面板）。读、查、
// 截图、打字、点按五条都不需要——只有「把面板开出来」需要。收尾把前台还回去。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startClient, sleep, ROOT } from "../../../test/lib/client.mjs";

const PID = Number(process.argv[2] || 612);
const OUT = join(dirname(fileURLToPath(import.meta.url)), "cef-wecom.json");
// Space 那两个小工具：同目录的 `spaces.m`（读）和 `20260906-setspace.m`（写）。
// 缺了就地编译——一个跑不起来的实验脚本比没有更坏。
const SPACES = "/tmp/aom-spaces", SETSPACE = "/tmp/aom-setspace";
for (const [bin, src] of [[SPACES, "no-foreground/spaces.m"], [SETSPACE, "no-foreground/20260906-setspace.m"]]) {
  const full = join(ROOT, "docs/experiments", src);
  if (!existsSync(bin) || statSync(bin).mtimeMs < statSync(full).mtimeMs) {
    execSync(`clang -fobjc-arc -framework Foundation -o "${bin}" "${full}"`, { stdio: "inherit" });
  }
}

const SAMPLER_SRC = join(ROOT, "docs/experiments/no-foreground/front.swift");
const SAMPLER = join(ROOT, "bin", "aom-front");
if (!existsSync(SAMPLER) || statSync(SAMPLER).mtimeMs < statSync(SAMPLER_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${SAMPLER}" "${SAMPLER_SRC}"`, { stdio: "inherit" });
}
const sampler = spawn(SAMPLER, ["300", "100"], { stdio: ["ignore", "pipe", "inherit"] });
let sampleText = "";
sampler.stdout.on("data", (d) => (sampleText += d));

const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "session", AGENT_ON_MAC_TEST_CONSENT: "session" });
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {},
  clientInfo: { name: "cef-matrix", title: "cef matrix", version: "0" } });
const T = { pid: PID };
const rows = [];
async function cell(name, fn) {
  const t0 = Date.now();
  let r, err = null;
  try { r = await fn(); } catch (e) { err = String(e.message || e).slice(0, 300); }
  const ms = Date.now() - t0;
  rows.push({ name, ms, ...(err ? { error: err } : {}), ...(r && typeof r === "object" ? r : { value: r }) });
  console.log(`${name}\t${ms}ms\t${JSON.stringify(err ?? r).slice(0, 300)}`);
  return r;
}
const stats = (tree) => {
  let n = 0, act = 0; const roles = {}; const texts = [];
  const walk = (x) => {
    n++; roles[x.role || "?"] = (roles[x.role || "?"] || 0) + 1;
    if ((x.actions || []).length) act++;
    const t = x.text || x.value || x.name;
    if (t && texts.length < 30) texts.push(String(t).slice(0, 50));
    (x.children || []).forEach(walk);
  };
  if (tree) walk(tree);
  return { nodes: n, actionable: act, roles, texts };
};
/// 截图的**像素**，不是返回体里的字段：图片走 MCP 的 image content，`ok` 里只有宽高。
/// ② 全靠它——AX 不发布页面内容，只有像素会变。
async function shot(region) {
  const r = await c.rpc("tools/call", { name: "desktop_screenshot", arguments: { ...T, region } });
  const img = (r.result?.content || []).find((x) => x.type === "image");
  const txt = (r.result?.content || []).find((x) => x.type === "text")?.text;
  if (!img) return { err: String(txt).slice(0, 160) };
  const bytes = Buffer.from(img.data, "base64");
  let meta = {}; try { meta = JSON.parse(txt); } catch {}
  return { w: meta.width, h: meta.height, bytes: bytes.length,
    sha: createHash("sha256").update(bytes).digest("hex").slice(0, 16) };
}
const wins = async () => (await c.tool("desktop_app", { op: "windows", ...T })).windows || [];
const mainWin = async () => (await wins()).find((x) => x.title === "WeCom");

let frameBefore = null, wasFullScreen = false, restoreFront = null;
try {
  restoreFront = execSync(`osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`).toString().trim();
  frameBefore = (await mainWin())?.frame;
  wasFullScreen = frameBefore?.[1] === 0 && frameBefore?.[3] >= 1080;
  console.log(`front before: ${restoreFront} · window before: ${JSON.stringify(frameBefore)} fullScreen=${wasFullScreen}`);

  // 原生全屏 Space 不是当前 Space 时窗口全部 `offScreen`，`desktop_screenshot` 直接答
  // 「no on-screen window for pid 612」，而 ② 和 ③ 都要像素。所以先退出全屏。
  if (wasFullScreen) {
    // **先把它那个 Space 切成当前的**。窗口停在一个非当前的全屏 Space 上时，
    // `AXFullScreen = false` 直接以 -25205（settable:false）失败——实测。
    await cell("switch the display to the app's own full-screen Space first", async () => {
      const ov = await c.toolErr("desktop_overview", { other_spaces: true });
      const wid = ((ov.ok?.apps || []).find((a) => a.pid === PID)?.windows || [])
        .find((w) => w.title === "WeCom")?.id;
      if (!wid) return { ok: false, why: "拿不到窗口的 CG id" };
      const out = execSync(`${SPACES} ${wid}`).toString();
      const sp = /window \d+ -> spaces \(\s*(\d+)/.exec(out)?.[1];
      if (!sp) return { ok: false, why: out.slice(0, 200) };
      execSync(`${SETSPACE} ${sp}`, { stdio: "ignore" });
      await sleep(1500);
      return { ok: true, windowId: wid, space: Number(sp) };
    });
    await cell("leave the app's own full-screen Space (AXFullScreen=false)", async () => {
      const r = await c.toolErr("desktop_ax", { op: "set", ...T, window: (await mainWin()).index,
        attribute: "AXFullScreen", value: false });
      return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 160) };
    });
    await sleep(3000);
  }
  await cell("activate the app (only opening the panel needs the front; everything else does not)", async () => {
    const r = await c.toolErr("desktop_app", { op: "activate", ...T });
    await sleep(1500);
    return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 160) };
  });

  const main = await mainWin();
  const q = await c.tool("desktop_query", { ...T, window: main.index, filter: { roles: ["TextField"] }, max: 20, fields: "frames" });
  const search = (q.nodes || []).find((n) => n.frame && n.frame[1] < 80 && n.frame[2] > 100);
  if (!search) throw new Error("找不到搜索框");
  await cell("focus the search field + type (per-pid event record, never Enter)", async () => {
    await c.toolErr("desktop_do", { ref: search.ref, focus: true });
    await sleep(400);
    const r = await c.toolErr("desktop_input", { ...T, text: "aom" });
    return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 160) };
  });
  await sleep(2200);
  const hint = (await wins()).find((x) => x.title === "" && x.frame[2] < 500);
  await cell("the suggestion strip under the search field is NATIVE AX, not the CEF surface", async () => {
    if (!hint) return { found: false };
    const r = await c.tool("desktop_read_window", { ...T, window: hint.index, max_nodes: 500, timeout_ms: 30000 });
    const s = stats(r.tree);
    return { frame: hint.frame, nodes: s.nodes, roles: JSON.stringify(s.roles), texts: JSON.stringify(s.texts).slice(0, 300) };
  });
  if (!hint) throw new Error("建议条没出来，开不了面板");
  await cell("click 'Go to Global Search' — this is what opens the CEF panel", async () => {
    const f = hint.frame;
    const r = await c.toolErr("desktop_pointer", { op: "click", ...T,
      x: f[0] + Math.round(f[2] / 2), y: f[1] + Math.round(f[3] / 2) });
    return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
  });
  let panel = null;
  for (let i = 0; i < 10 && !panel; i++) {
    await sleep(700);
    panel = (await wins()).find((x) => x.frame?.[2] === 960 && x.frame?.[3] === 640);
  }
  await cell("the CEF panel window exists", async () => ({ panel: panel?.frame ?? null }));
  if (!panel) throw new Error("面板没开出来");

  // ① AX 读得到多少
  await cell("read_window (the CEF panel window)", async () => {
    const r = await c.tool("desktop_read_window", { ...T, window: panel.index, max_nodes: 2000, timeout_ms: 30000 });
    const s = stats(r.tree);
    return { nodes: s.nodes, actionable: s.actionable, roles: JSON.stringify(s.roles), texts: JSON.stringify(s.texts) };
  });
  await cell("query actionable (the CEF panel window)", async () => {
    const r = await c.tool("desktop_query", { ...T, window: panel.index, filter: { actionable: true }, max: 200, fields: "frames" });
    return { nodes: (r.nodes || []).length, list: JSON.stringify((r.nodes || []).map((n) => [n.role, n.frame])).slice(0, 400) };
  });
  // ③ 截图
  const s0 = await cell("screenshot of the CEF panel", () => shot(panel.frame));
  // ② 打字
  await cell("type INTO the embedded page (per-pid event record)", async () => {
    const r = await c.toolErr("desktop_input", { ...T, text: "wecom" });
    return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
  });
  await sleep(2500);
  const s1 = await cell("screenshot again", () => shot(panel.frame));
  await cell("VERDICT typing lands in the embedded page", async () => ({
    shaBefore: s0.sha, shaAfter: s1.sha, bytesBefore: s0.bytes, bytesAfter: s1.bytes,
    landed: !!(s0.sha && s1.sha && s0.sha !== s1.sha) }));
  // ② 点按
  await cell("click INSIDE the embedded page (background pointer, app not activated by the click)", async () => {
    const f = panel.frame;
    const r = await c.toolErr("desktop_pointer", { op: "click", ...T,
      x: f[0] + Math.round(f[2] / 2), y: f[1] + Math.round(f[3] * 0.35) });
    return { ok: !r.error, detail: (r.error || JSON.stringify(r.ok)).slice(0, 180) };
  });
  await sleep(2500);
  const s2 = await cell("screenshot again", () => shot(panel.frame));
  await cell("VERDICT click lands in the embedded page", async () => ({
    shaBefore: s1.sha, shaAfter: s2.sha, bytesBefore: s1.bytes, bytesAfter: s2.bytes,
    landed: !!(s1.sha && s2.sha && s1.sha !== s2.sha),
    newWindows: JSON.stringify((await wins()).map((x) => [x.title, x.frame])) }));
  await cell("read_window after the interaction — AX still only the shell", async () => {
    const r = await c.tool("desktop_read_window", { ...T, window: panel.index, max_nodes: 2000, timeout_ms: 30000 });
    const s = stats(r.tree);
    return { nodes: s.nodes, actionable: s.actionable, texts: JSON.stringify(s.texts) };
  });
} catch (e) {
  console.log(`!! ${String(e.stack || e).slice(0, 700)}`);
  rows.push({ name: "FATAL", error: String(e.message || e).slice(0, 300) });
} finally {
  let frameAfter = null, spaceRestored = null, leftover = null;
  try {
    // 多出来的窗口逐个按 AXCloseButton 关掉。Escape 关不掉它们（实测六发都在），
    // 关闭按钮是可靠的那条。
    for (let round = 0; round < 3; round++) {
      const extra = (await wins()).filter((x) => x.title !== "WeCom");
      if (!extra.length) break;
      for (const x of extra) {
        const r = await c.toolErr("desktop_ax", { op: "get", ...T, window: x.index, attribute: "AXCloseButton" });
        const ref = r.ok?.values?.AXCloseButton?.ref;
        if (ref) { await c.toolErr("desktop_do", { ref }); await sleep(900); }
      }
    }
    leftover = (await wins()).map((x) => [x.title, x.frame]);
    await c.toolErr("desktop_input", { ...T, keys: ["cmd+a"] });
    await c.toolErr("desktop_input", { ...T, keys: ["delete"] });
    await sleep(700);
    const main = await mainWin();
    if (wasFullScreen && main) {
      const r = await c.toolErr("desktop_ax", { op: "set", ...T, window: main.index, attribute: "AXFullScreen", value: true });
      console.log(`restore native full screen: ${String(JSON.stringify(r.ok ?? r.error)).slice(0, 160)}`);
      await sleep(3500);
      // 进原生全屏会把它那个 Space 切成当前的——用户的桌面 Space 得切回去。
      // 判据用 SkyLight 自己的 `Current Space`，不是窗口的 onscreen 标志。
      try {
        const line = execSync(`${SPACES}`).toString().split("\n")[0];
        const m = /spaces: (\d+)\(type 0\)/.exec(line);
        if (m) { execSync(`${SETSPACE} ${m[1]}`, { stdio: "ignore" }); spaceRestored = Number(m[1]); }
      } catch (e) { console.log(`Space 切不回去（先 clang -fobjc-arc -framework Foundation -o ${SETSPACE} 那两个小工具）：${String(e.message || e).slice(0, 140)}`); }
    }
    frameAfter = (await mainWin())?.frame;
    if (restoreFront) { try { execSync(`osascript -e 'tell application "${restoreFront}" to activate'`); } catch {} }
    await sleep(1200);
  } catch (e) { console.log(`收尾出错：${String(e.message || e).slice(0, 240)}`); }
  const frontAfter = (() => { try { return execSync(`osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`).toString().trim(); } catch { return null; } })();
  console.log(`\nwindow after: ${JSON.stringify(frameAfter)} restored=${JSON.stringify(frameBefore) === JSON.stringify(frameAfter)} spaceRestored=${spaceRestored} leftoverWindows=${JSON.stringify(leftover)} frontAfter=${frontAfter}`);
  sampler.kill();
  await sleep(300);
  const flips = sampleText.split("\n").filter((l) => /->/.test(l));
  console.log(`front flips during the run: ${flips.length}`);
  writeFileSync(OUT, JSON.stringify({ rows, frameBefore, frameAfter,
    restored: JSON.stringify(frameBefore) === JSON.stringify(frameAfter),
    spaceRestored, leftover, frontBefore: restoreFront, frontAfter, flips: flips.length }, null, 1));
  console.log(`\n写到 ${OUT}`);
  c.kill();
}
