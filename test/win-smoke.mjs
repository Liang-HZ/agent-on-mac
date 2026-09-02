#!/usr/bin/env node
// Windows 冒烟：协议层 + 观察层 + 输入层 + 三道闸 + 托管，全部对着真实桌面跑。
//
// 每条断言都写成「受控对照」而不是「调用没报错」：
//   · 打字：读回文本框的值，必须**正好**是我们打进去的
//   · ctrl+a：先打字再全选再打字，内容必须被**替换**而不是追加
//     （只看"没报错"的话，一次没生效的全选也能让测试通过）
//   · 不抢焦点：每一步前后各测一次前台应用，必须没变
//   · 托管挡住用户：WindowFromPoint 必须报出遮罩窗口而不是被托管的应用
//     （早先版本用 TransparencyKey 做透明，看着挡住了其实点击穿透——
//      "画出来了"证明不了"挡住了"，只有这条能）
//
// 用记事本当 fixture：Windows 10/11 自带、有真实编辑控件、可安全销毁。
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HELPER = process.env.AGENT_ON_MAC_HELPER || join(ROOT, "bin", "axd.exe");

let pass = 0, fail = 0, skip = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? "  — " + detail : ""}`); }
};
const skipped = (name, why) => { skip++; console.log(`  skip ${name}  — ${why}`); };

const child = spawn(HELPER, [], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, AGENT_ON_MAC_TEST_CONSENT: "session", AGENT_ON_MAC_TEST_CONFIRM: "deny" },
});
const rl = createInterface({ input: child.stdout });
let nextId = 1;
const pending = new Map();
rl.on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const p = pending.get(m.id); if (!p) return;
  pending.delete(m.id); clearTimeout(p.t);
  m.ok ? p.res(m.data) : p.rej(new Error(m.error));
});
const call = (cmd, params = {}, ms = 40000) => new Promise((res, rej) => {
  const id = nextId++;
  const t = setTimeout(() => { pending.delete(id); rej(new Error(`timeout on ${cmd}`)); }, ms);
  pending.set(id, { res, rej, t });
  child.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frontmost = async () => (await call("apps")).apps.find((a) => a.frontmost)?.name ?? null;
const value = async () => (await call("query", { app: "notepad", filter: { roles: ["TextArea"] } })).nodes[0]?.value;

/// 那个像素此刻归谁——「托管真的挡住了点击吗」只有这个问法答得准。
function ownerAt(x, y) {
  const ps = `Add-Type -Namespace W -Name U -MemberDefinition '
[DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(System.Drawing.Point p);
[DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);' -UsingNamespace System.Drawing -ReferencedAssemblies System.Drawing;
$h = [W.U]::WindowFromPoint((New-Object System.Drawing.Point(${x}, ${y})));
$q = 0; [void][W.U]::GetWindowThreadProcessId($h, [ref]$q); Write-Output $q`;
  try { return parseInt(execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" }).trim(), 10); }
  catch { return -1; }
}

let notepadPid = null;
try {
  // ── 协议与环境 ────────────────────────────────────────────────────────────
  console.log("\nprotocol & environment");
  const h = await call("health");
  ok("health answers", h.version === "0.1.0" && h.platform === "windows", JSON.stringify(h).slice(0, 120));
  ok("UIA needs no grant (axTrusted)", h.axTrusted === true);
  ok("background pointer is reported", typeof h.backgroundPointer === "string");
  await call("identify", { agent: "win-smoke", session: "s-win-smoke", conversationTitle: "Windows 冒烟" });

  const apps = await call("apps");
  ok("apps lists running apps", Array.isArray(apps.apps) && apps.apps.length > 0, `${apps.apps?.length} apps`);
  ok("apps carries a frontmost", apps.apps.some((a) => a.frontmost));

  const ov = await call("overview", { max_windows_per_app: 3 });
  ok("overview has displays", ov.displays?.length > 0);
  ok("overview has windows", ov.stats?.windows > 0);
  ok("overview separates overlays", Array.isArray(ov.overlays));

  // ── fixture ───────────────────────────────────────────────────────────────
  console.log("\nfixture");
  await call("open", { app: "notepad" });
  await sleep(1500);
  const wins = await call("windows", { app: "notepad" });
  notepadPid = wins.app.pid;
  ok("notepad resolves by name", !!notepadPid);
  ok("its name is human-readable", wins.app.name !== "Microsoft® Windows® Operating System", wins.app.name);
  ok("phantom windows are filtered", wins.windows.every((w) => w.title || w.minimized), JSON.stringify(wins.windows));

  // ── 观察层 ────────────────────────────────────────────────────────────────
  console.log("\nobservation");
  const q = await call("query", { app: "notepad", max: 40 });
  ok("query returns nodes with refs", q.nodes?.length > 0 && q.nodes.every((n) => n.ref));
  ok("query reports completeness", q.stats && typeof q.stats.complete === "boolean");

  const filtered = await call("query", { app: "notepad", filter: { roles: ["TextArea"] } });
  ok("filter.roles actually filters", filtered.nodes.length > 0 && filtered.nodes.every((n) => n.role === "TextArea"),
     JSON.stringify(filtered.nodes.map((n) => n.role)));

  const framed = await call("query", { app: "notepad", filter: { roles: ["TextArea"] }, fields: "frames" });
  ok("fields:frames gives a visible rect", Array.isArray(framed.nodes[0]?.visible));

  const rw = await call("read_window", { app: "notepad", max_nodes: 60 });
  ok("read_window returns a tree with paths", rw.tree?.ref && rw.tree.path === "");
  ok("read_window keeps inert structure", (rw.stats?.emitted ?? 0) >= q.nodes.length);

  const sel = await call("query", { app: "notepad", selector: "TextArea" });
  ok("selector addresses without reading first", sel.nodes?.length === 1 && sel.stats.matched === 1);
  let selectorRefused = false;
  try { await call("do", { app: "notepad", selector: "Button" }); }
  catch (e) { selectorRefused = /ambiguous_selector|selector_no_match/.test(e.message); }
  ok("an ambiguous selector is refused for actions", selectorRefused);

  // ── 输入层（受控对照） ────────────────────────────────────────────────────
  console.log("\ninput (controlled)");
  const ta = filtered.nodes[0];
  const fgBefore = await frontmost();
  await call("do", { ref: ta.ref, focus: true });
  ok("focusing does not steal the foreground", (await frontmost()) === fgBefore, `${fgBefore} -> ${await frontmost()}`);

  await call("key", { app: "notepad", key: "ctrl+a", menu: false });
  await call("type", { app: "notepad", text: "第一次" });
  await sleep(250);
  ok("typing lands in the focused field", (await value()) === "第一次", JSON.stringify(await value()));

  // 全选必须**替换**而不是追加——这一条才证明 ctrl+a 真的生效了
  await call("key", { app: "notepad", key: "ctrl+a", menu: false });
  await call("type", { app: "notepad", text: "第二次 ✅" });
  await sleep(250);
  const v2 = await value();
  ok("ctrl+a really selects (content replaced, not appended)", v2 === "第二次 ✅", JSON.stringify(v2));
  ok("unicode and emoji survive", v2?.includes("✅"));

  await call("key", { app: "notepad", key: "b", menu: false });
  await sleep(200);
  ok("an unmodified key is not doubled", (await value()) === "第二次 ✅b", JSON.stringify(await value()));
  ok("input never took the foreground", (await frontmost()) === fgBefore);

  // ── 闸门 ──────────────────────────────────────────────────────────────────
  console.log("\ngates");
  let shellRefusal = null;
  try { await call("type_shell", { app: "notepad", text: "x" }); }
  catch (e) { shellRefusal = e.message; }
  ok("type_shell refuses a non-terminal", /^not_shell_target/.test(shellRefusal || ""), shellRefusal?.slice(0, 80));

  let quitRefusal = null;
  try { await call("quit", { app: "notepad" }); }
  catch (e) { quitRefusal = e.message; }
  ok("quit goes through the destructive gate", /^destructive_declined/.test(quitRefusal || ""), quitRefusal?.slice(0, 80));

  let implicitQuit = null;
  try { await call("quit", {}); } catch (e) { implicitQuit = e.message; }
  ok("quit refuses to guess its target", /refusing to quit/.test(implicitQuit || ""), implicitQuit?.slice(0, 80));

  // ── 托管 ──────────────────────────────────────────────────────────────────
  console.log("\ncustody");
  await call("activate", { app: "notepad" });
  await sleep(700);
  const nw = (await call("windows", { app: "notepad" })).windows[0];
  const [wx, wy, ww, wh] = nw.frame;
  const cx = Math.round(wx + ww / 2), cy = Math.round(wy + wh / 2);
  const beforeOwner = ownerAt(cx, cy);
  if (beforeOwner !== notepadPid) {
    skipped("custody blocks the user's clicks", `something else covers the window centre (pid ${beforeOwner})`);
    skipped("release gives the pixels back", "same reason");
  } else {
    const held = await call("lock", { app: "notepad" });
    await sleep(1200);
    ok("hold reports the locked app", held.locked?.pid === notepadPid);
    ok("hold installs the keyboard block", held.keyboard === true, JSON.stringify(held));
    const helperPid = (await call("health")).pid;
    ok("the user's clicks are blocked by a real window", ownerAt(cx, cy) === helperPid,
       `pixel owner ${ownerAt(cx, cy)}, helper ${helperPid}`);

    const st = await call("lock_status");
    ok("status lists the hold", st.locks?.length === 1 && st.locks[0].pid === notepadPid);
    ok("status carries this agent's identity", st.me?.session === "s-win-smoke");

    // agent 走的根本不是同一条通道，所以它照常操作
    const held0 = await value();
    await call("do", { ref: ta.ref, focus: true });
    await call("type", { app: "notepad", text: "H" });
    await sleep(250);
    ok("the agent still acts while the user is blocked", (await value()) !== held0);

    await call("unlock", { app: "notepad" });
    await sleep(700);
    ok("release gives the pixels back", ownerAt(cx, cy) === notepadPid);
  }

  let takeoverRefusal = null;
  const st2 = await call("lock_status");
  ok("release leaves nothing held", st2.locks?.length === 0);

  // ── 截图 ──────────────────────────────────────────────────────────────────
  console.log("\ncapture");
  const shot = await call("screenshot", { app: "notepad" });
  ok("screenshot writes a PNG of one window", shot.width > 0 && shot.height > 0 && shot.path.endsWith(".png"));
  try { (await import("node:fs")).unlinkSync(shot.path); } catch {}

  // ── script 的诚实回答 ─────────────────────────────────────────────────────
  const caps = await call("script", { app: "notepad", op: "capabilities" });
  ok("script says not_scriptable rather than faking success", caps.scriptable === false);
} catch (e) {
  fail++;
  console.log(`\n  FAIL (threw) ${e.message}`);
} finally {
  // fixture 清理：记事本可能有未保存内容，用 taskkill 强制，避免留一个"是否保存"对话框
  if (notepadPid) { try { execFileSync("taskkill", ["/PID", String(notepadPid), "/F"], { stdio: "ignore" }); } catch {} }
  child.stdin.end();
}

console.log(`\n${pass} ok, ${fail} failed, ${skip} skipped`);
setTimeout(() => process.exit(fail ? 1 : 0), 300);
