// 应用对象通道（desktop_web）：Electron / CEF 应用经 DevTools 协议被驱动，全程不抢前台。
//
// 被测应用是运行时探测出来的，不写死任何名字：/Applications 下 bundle 结构是 Electron /
// CEF、且**此刻没在跑**的应用（用户开着的那个绝不碰——接不上 CDP，退出它更不行），
// 按 bundle 大小从小到大试，最多三个；一个都没有就整套 SKIP 并明说。也可用
// AOM_WEB_APP=<名字> 指定。
//
// 对应用本身只做只读的事：验证 click / type / key 用的是我们经 eval 塞进页面的探针
// 元素（一个按钮、一个输入框，挂在 body 末尾、验完就删），点的、打的都落在探针上，
// 应用的内容一个字符不改。这样在任何一个 Electron 应用上都能证明「事件真的送达渲染
// 进程」，而不必知道那个应用的界面长什么样。
//
// 前台：Electron 启动必自激活（NO-FOREGROUND-ROUTES 实验三），由 FrontGuard 在毫秒级
// 还回；这里用 100ms 采样器旁观整段，断言的是「采样器一次翻转都没看见」+ open 结果里
// focusRestored 为真——两条一起才是「用户没被打断」。
import { execSync, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, check, failures, skipHid, skips, sleep, ROOT } from "./lib/client.mjs";

const SAMPLER_SRC = join(ROOT, "docs/experiments/no-foreground/front.swift");
const SAMPLER = join(ROOT, "bin", "aom-front");
if (!existsSync(SAMPLER) || statSync(SAMPLER).mtimeMs < statSync(SAMPLER_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${SAMPLER}" "${SAMPLER_SRC}"`, { stdio: "inherit" });
}

const c = startClient();
await c.rpc("initialize", {
  protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" },
});

// ---- candidates: Chromium-based bundles that are not running right now ----
function chromiumKind(app) {
  const fw = join(app, "Contents/Frameworks");
  if (existsSync(join(fw, "Electron Framework.framework"))) return "electron";
  if (existsSync(join(fw, "Chromium Embedded Framework.framework"))) return "cef";
  return null;
}
function bundleSize(app) {
  try {
    return Number(execSync(`du -sk "${app}"`).toString().split("\t")[0]);
  } catch {
    return Infinity;
  }
}
const running = new Set((await c.tool("desktop_app", { op: "list" })).apps.map((a) => a.bundleId));
const bundleIdOf = (app) => {
  try {
    return execSync(`defaults read "${join(app, "Contents/Info.plist")}" CFBundleIdentifier`).toString().trim();
  } catch {
    return "";
  }
};
let candidates = [];
for (const dir of ["/Applications", join(process.env.HOME || "", "Applications")]) {
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".app")) continue;
    const app = join(dir, f);
    if (!chromiumKind(app)) continue;
    if (running.has(bundleIdOf(app))) continue; // the user's — leave it alone
    // any process running out of this bundle (a helper, an agent) means the app is in use too
    try { execSync(`pgrep -f "${app}/Contents/MacOS/" >/dev/null`); continue; } catch {}
    candidates.push(app);
  }
}
if (process.env.AOM_WEB_APP) {
  candidates = candidates.filter((a) => a.endsWith(`/${process.env.AOM_WEB_APP}.app`));
}
candidates.sort((a, b) => bundleSize(a) - bundleSize(b));
console.log(`candidates (Electron/CEF, not running): ${candidates.map((a) => a.split("/").pop()).join(", ") || "none"}`);
if (!candidates.length) {
  skipHid("desktop_web end-to-end — no Electron/CEF app installed that is not already running");
  c.kill();
  console.log(`\n${failures()} failure(s), ${skips()} skipped`);
  process.exit(0);
}

// ---- negative: a native app has no channel ----
const nat = await c.toolErr("desktop_web", { app: "Finder", op: "targets" });
check("desktop_web on a non-Chromium app is cdp_unavailable", /^cdp_unavailable:/.test(nat.error || ""), nat.error);

// ---- open one with cdp, under a foreground sampler ----
const frontBefore = execSync(
  `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`
).toString().trim();
// 固定跑 20s，最后等它自己收尾：samples= 那行只有跑完才打印，杀掉就没有样本数
const SAMPLER_S = 20;
const sampler = spawn(SAMPLER, [String(SAMPLER_S)], { stdio: ["ignore", "pipe", "inherit"] });
let samplerOut = "";
sampler.stdout.on("data", (d) => (samplerOut += d));
const samplerDone = new Promise((r) => sampler.on("exit", r));
await sleep(300);

const times = {};
async function timed(label, fn) {
  const t0 = Date.now();
  const r = await fn();
  times[label] = Date.now() - t0;
  return r;
}

let opened = null, name = null, pid = null;
for (const app of candidates.slice(0, 3)) {
  name = app.split("/").pop().replace(/\.app$/, "");
  const r = await timed("open", () => c.toolErr("desktop_app", { op: "open", app: name }));
  if (r.error) { console.log(`  ${name}: open failed — ${r.error.slice(0, 160)}`); continue; }
  pid = r.ok.app?.pid;
  if (r.ok.alreadyRunning) {
    // open resolved to something already running (an accessory of the same name, say) —
    // not ours, so it is neither used nor quit
    console.log(`  ${name}: resolved to a running process (${r.ok.app?.name} pid ${pid}) — skipped`);
    check(`${name}: a running Chromium instance still answers about cdp`, /cdp_unavailable/.test(r.ok.cdp?.unavailable || ""), JSON.stringify(r.ok));
    pid = null;
    continue;
  }
  if (r.ok.cdp?.port) { opened = r.ok; break; }
  // launched but no port (fuse / argv filter): the honest answer, and the app still runs — quit it
  // (it is ours: alreadyRunning is false), try the next
  console.log(`  ${name}: ${r.ok.cdp?.unavailable || "no cdp field: " + JSON.stringify(r.ok)}`);
  check(`${name}: an app without a port says cdp_unavailable, not nothing`, /cdp_unavailable/.test(r.ok.cdp?.unavailable || ""));
  if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} await sleep(1500); }
  opened = null;
}
if (!opened) {
  skipHid("desktop_web end-to-end — none of the candidates opened a DevTools port");
  sampler.kill();
  c.kill();
  console.log(`\n${failures()} failure(s), ${skips()} skipped`);
  process.exit(failures() > 0 ? 1 : 0);
}
console.log(`using ${name} (pid ${pid}), cdp port ${opened.cdp.port}, ready in ${opened.cdp.readyMs}ms; open took ${times.open}ms`);
check("open reports cdp:{port}", Number.isInteger(opened.cdp.port));
// FrontGuard's third boundary: a person who just touched the keyboard/mouse is never fought
// for the front — the launch activation is left standing and the note says so. That is the
// product working as designed on an attended machine, not a defect; report it, don't fail it.
const userAtKeyboard = /hardware input .* left it/.test(opened.focusNote || "");
if (opened.tookForeground && userAtKeyboard) {
  skipHid(`open: the guard left ${name} in front because a person was at the keyboard — ${opened.focusNote}`);
} else {
  check("open is not a foreground grab, or the guard gave it back", !opened.tookForeground || opened.focusRestored === true, opened.focusNote);
}
check("desktop_app{list} marks the process with cdpPort",
  (await c.tool("desktop_app", { op: "list" })).apps.some((a) => a.pid === pid && a.cdpPort === opened.cdp.port));

const A = { pid };
try {
  const targets = await timed("targets", () => c.tool("desktop_web", { ...A, op: "targets" }));
  check("targets lists at least one page", targets.targets.some((t) => t.type === "page"), JSON.stringify(targets.targets).slice(0, 200));
  check("targets is marked _fromApp", (targets._fromApp || []).includes("targets"));

  // the page may still be booting its UI; wait for a body
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const r = await c.toolErr("desktop_web", { ...A, op: "eval", expression: "!!document.body" });
    if (r.ok?.value === true) break;
    await sleep(250);
  }
  const ev = await timed("eval", () => c.tool("desktop_web", { ...A, op: "eval", expression: "document.title.length >= 0" }));
  check("eval returns a value by value", ev.value === true && (ev._fromApp || []).includes("value"), JSON.stringify(ev));
  const bad = await c.toolErr("desktop_web", { ...A, op: "eval", expression: "nope.nope" });
  check("a page exception is eval_exception, not a hang", /^eval_exception:/.test(bad.error || ""), bad.error);

  // plant the probe: nothing of the app's is touched, and it is removed at the end
  await c.tool("desktop_web", { ...A, op: "eval", expression: `(() => {
    const h = document.createElement("div"); h.id = "aom-probe";
    h.style.cssText = "position:fixed;left:8px;top:8px;z-index:2147483647;background:#fff;padding:6px;border:1px solid #888";
    h.innerHTML = '<button id="aom-probe-btn" type="button">aom probe button</button><input id="aom-probe-in" placeholder="aom probe input">';
    document.body.appendChild(h);
    window.__aomProbe = { clicks: 0, keys: [], trusted: null };
    h.querySelector("button").addEventListener("click", (e) => { window.__aomProbe.clicks++; window.__aomProbe.trusted = e.isTrusted; });
    // keys are recorded at document level (capture) so the record does not depend on where the
    // app's own focus logic put the caret a moment later — what is asserted is delivery to the page
    document.addEventListener("keydown", (e) => window.__aomProbe.keys.push(e.key + "/" + e.code + "/" + e.keyCode + "@" + (document.activeElement?.id || document.activeElement?.tagName)), true);
    return true; })()` });

  const read = await timed("read", () => c.tool("desktop_web", { ...A, op: "read", container: "#aom-probe", maxText: 0 }));
  const btn = read.elements.find((e) => e.name === "aom probe button");
  const inp = read.elements.find((e) => e.name === "aom probe input");
  check("read lists the probe button and input with refs", !!btn?.ref && !!inp?.ref, JSON.stringify(read.elements));
  check("read rows are role + name + box, nothing else", btn && btn.role === "button" && ["ref", "role", "name", "x", "y", "w", "h"].every((k) => k in btn), JSON.stringify(btn));
  check("read is marked _fromApp (elements)", (read._fromApp || []).includes("elements"));
  const full = await timed("read(full page)", () => c.tool("desktop_web", { ...A, op: "read" }));
  check("a full read has a viewport and a text field", Array.isArray(full.viewport) && typeof full.text === "string", `${full.elements.length} elements, ${full.text?.length} chars`);
  check("refs are stable across reads", full.elements.find((e) => e.name === "aom probe button")?.ref === btn.ref);

  const clk = await timed("click", () => c.tool("desktop_web", { ...A, op: "click", ref: btn.ref }));
  const probe = async () => (await c.tool("desktop_web", { ...A, op: "eval", expression: "window.__aomProbe" })).value;
  let p = await probe();
  check("click by ref lands as a TRUSTED mouse click on the button", p.clicks === 1 && p.trusted === true, JSON.stringify({ clk, p }));
  await c.tool("desktop_web", { ...A, op: "click", selector: "#aom-probe-btn", method: "dom" });
  p = await probe();
  check("click by selector with method:dom also lands (untrusted, as documented)", p.clicks === 2 && p.trusted === false, JSON.stringify(p));

  const typed = await timed("type", () => c.tool("desktop_web", { ...A, op: "type", ref: inp.ref, text: "héllo 世界" }));
  let v = (await c.tool("desktop_web", { ...A, op: "eval", expression: "document.getElementById('aom-probe-in').value" })).value;
  check("type by ref focuses the field and inserts the text (insertText)", v === "héllo 世界", JSON.stringify({ typed, v }));
  await c.tool("desktop_web", { ...A, op: "type", ref: inp.ref, text: "ab", clear: true, perKey: true });
  v = (await c.tool("desktop_web", { ...A, op: "eval", expression: "document.getElementById('aom-probe-in').value" })).value;
  check("clear:true + perKey replaces the value one key at a time", v === "ab", v);
  p = await probe();
  const has = (keys, k) => keys.some((x) => x.startsWith(k + "@"));
  check("perKey typing raises keydown with key/code/keyCode", has(p.keys, "a/KeyA/65") && has(p.keys, "b/KeyB/66"), JSON.stringify(p.keys));

  const key = await timed("key", () => c.tool("desktop_web", { ...A, op: "key", key: "Escape" }));
  p = await probe();
  check("key Escape arrives with key, code AND keyCode 27", has(p.keys, "Escape/Escape/27"), JSON.stringify({ key, keys: p.keys }));
  await c.tool("desktop_web", { ...A, op: "key", key: "a", modifiers: ["shift"] });
  p = await probe();
  check("a shift combo is delivered as a keydown", has([p.keys.at(-1) || ""], "A/KeyA/65"), JSON.stringify(p.keys.slice(-2)));
  // measured: one cmd+a / ctrl+a keyDown over CDP wedged the app's whole DevTools endpoint
  // (every later command hung, even on a fresh connection) — so the tool refuses up front
  const combo = await c.toolErr("desktop_web", { ...A, op: "key", key: "a", modifiers: ["meta"] });
  check("a Cmd/Ctrl combo is refused BEFORE being sent (it wedges the endpoint)", /^key_refused:/.test(combo.error || ""), combo.error);
  check("...and the endpoint is still alive afterwards", (await c.tool("desktop_web", { ...A, op: "eval", expression: "1+1" })).value === 2);
  const unk = await c.toolErr("desktop_web", { ...A, op: "key", key: "Bogus" });
  check("an unknown key name is refused up front", /unknown key/.test(unk.error || ""), unk.error);

  const stale = await c.toolErr("desktop_web", { ...A, op: "click", ref: "ref_99999" });
  check("a ref never issued is stale_ref", /^stale_ref:/.test(stale.error || ""), stale.error);

  const shot = await timed("screenshot", () => c.tool("desktop_web", { ...A, op: "screenshot" }));
  check("screenshot writes a PNG file and reports its size", existsSync(shot.path) && shot.bytes > 1000 && shot.width > 0, JSON.stringify(shot));
  try { execSync(`rm -f "${shot.path}"`); } catch {}

  await c.tool("desktop_web", { ...A, op: "eval", expression: "document.getElementById('aom-probe').remove(); delete window.__aomProbe; true" });
} finally {
  await sleep(500);
  // the app is ours (agent-opened); TERM is the graceful quit. Quit BEFORE the sampler ends,
  // so the exit is inside the watched window too.
  try { process.kill(pid, "SIGTERM"); } catch {}
  await samplerDone;
}

// ---- foreground: what the 100ms sampler saw ----
const lines = samplerOut.split("\n").filter((l) => /front=/.test(l) && !/^samples=/.test(l));
const flips = lines.slice(1); // first line is the baseline
const samples = (samplerOut.match(/samples=(\d+)/) || [])[1] || "?";
console.log(`sampler: ${samples} samples, ${flips.length} transition(s); baseline front=${frontBefore}`);
for (const l of flips) console.log("  " + l);
// 断言的是「被测应用没有出现在前台样本里」——那才是这条通道 + FrontGuard 负责的事。
// 用户自己切应用、或另一个并行的测试在动前台，都会以别的名字出现在这里：报出来，不算红。
if (userAtKeyboard) {
  skipHid(`foreground sampler assertion — a person was using the machine during the run (${flips.length} transitions, theirs and the guard's boundary)`);
} else {
  check(`the 100ms foreground sampler never caught ${name} in front (launch self-activation included)`,
    !flips.some((l) => l.includes(`front=${name}`)), flips.join(" | ") || "no transitions at all");
}
console.log("step timings (ms):", JSON.stringify(times));

c.kill();
console.log(`\n${failures()} failure(s), ${skips()} skipped`);
process.exit(failures() > 0 ? 1 : 0);
