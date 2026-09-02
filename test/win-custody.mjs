#!/usr/bin/env node
// 托管拦截的**受控对照**——这套里最要紧的一组断言。
//
// 为什么非要自建的 fixture 不可：
//   · aom-hidkey 扮演「用户的硬件」，用 SendInput 发**真实**系统输入，走的正是
//     用户敲键盘那条路。项目自己的通道（PostMessage 直投目标窗口队列）根本
//     产生不了用户路径的事件，用它去测「用户被拦住了吗」等于自问自答。
//   · aom-fixture 自己把收到的每一件事写成一行 JSON。真实应用只答得出
//     「界面变了没有」，答不出「这一下到底有没有到达那个控件」——而
//     「没反应」和「打偏了」在界面上长得一模一样。
//
// 对照的形状：**同一个键、同一次点击**，锁上时不该落、解锁后必须落。
// 只看其中任何一半都证明不了拦截真的发生过：只看「锁上时没反应」的话，
// 一次打偏的按键也能让测试通过。
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HELPER = process.env.AGENT_ON_MAC_HELPER || join(ROOT, "bin", "axd.exe");
const FIXTURE = join(ROOT, "bin", "aom-fixture.exe");
const HIDKEY = join(ROOT, "bin", "aom-hidkey.exe");

let pass = 0, fail = 0, skip = 0;
const ok = (n, c, d) => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`  FAIL ${n}${d ? "  — " + d : ""}`); } };
const skipped = (n, why) => { skip++; console.log(`  skip ${n}  — ${why}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(FIXTURE) || !existsSync(HIDKEY)) {
  console.error(`fixtures not built: run\n  powershell -ExecutionPolicy Bypass -File scripts\\build-fixtures.ps1`);
  process.exit(1);
}

// ---- fixture 应用：起一个，读它的事件日志 ----
const LOG = join(tmpdir(), `aom-fixture-${process.pid}.jsonl`);
try { unlinkSync(LOG); } catch {}
writeFileSync(LOG, "");
const app = spawn(FIXTURE, ["--log", LOG, "--title", `aom-fixture-${process.pid}`, "--canvas"], {
  stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
});
const events = () => readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const countOf = (ev, ctl) => events().filter((e) => e.ev === ev && e.ctl === ctl).length;
// 按**条数**数按键，不按键名：开着输入法时 WinForms 收到的 KeyCode 是 ProcessKey
// 而不是具体那个键。我们要证明的是「到没到」，键名是什么无关紧要。
const keyCount = () => countOf("key", "edit-plain");

// ---- helper ----
const child = spawn(HELPER, [], { stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, AGENT_ON_MAC_TEST_CONSENT: "session", AGENT_ON_MAC_TEST_CONFIRM: "deny" } });
const rl = createInterface({ input: child.stdout });
let nextId = 1; const pending = new Map();
rl.on("line", (l) => { let m; try { m = JSON.parse(l); } catch { return; } const q = pending.get(m.id); if (!q) return; pending.delete(m.id); clearTimeout(q.t); m.ok ? q.res(m.data) : q.rej(new Error(m.error)); });
const call = (cmd, params = {}, ms = 40000) => new Promise((res, rej) => {
  const id = nextId++;
  const t = setTimeout(() => { pending.delete(id); rej(new Error(`timeout on ${cmd}`)); }, ms);
  pending.set(id, { res, rej, t });
  child.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
});

/// 用户的硬件按一次键。--expect-front 是安全闸：前台不是 fixture 就拒绝发，
/// 免得测试跑飞时往你正在用的窗口里乱敲。
const userTypes = (combo, pid) => spawnSync(HIDKEY, ["key", combo, "--expect-front", String(pid)], { encoding: "utf8", windowsHide: true });
const userClicks = (x, y, pid) => spawnSync(HIDKEY, ["click", String(x), String(y), "--expect-front", String(pid)], { encoding: "utf8", windowsHide: true });

let fixturePid = null;
try {
  await sleep(1800);
  const ready = events().find((e) => e.ev === "ready");
  if (!ready) { console.error("fixture app never reported ready; log = " + LOG); process.exit(1); }
  fixturePid = ready.pid;
  console.log(`\nfixture app pid ${fixturePid}`);
  await call("identify", { agent: "win-custody", session: "s-win-custody", conversationTitle: "托管受控对照" });

  // ── fixture 自身可读 ──────────────────────────────────────────────────────
  console.log("\nthe fixture is readable");
  const q = await call("query", { pid: fixturePid, max: 120 });
  const roles = new Set(q.nodes.map((n) => n.role));
  ok("every control type comes back as a node", ["Button", "CheckBox", "TextField", "ComboBox"].every((r) => roles.has(r)),
     [...roles].join(","));
  ok("a disabled control is marked, not hidden", q.nodes.some((n) => n.disabled === true));
  const rows = await call("query", { pid: fixturePid, filter: { roles: ["Row"] }, max: 200 });
  ok("list rows are addressable nodes", rows.nodes.length >= 10, `${rows.nodes.length} rows`);

  // 自绘画布：有面积、无子元素 —— 必须报成 opaque，不能当作「这里是空的」
  const rw = await call("read_window", { pid: fixturePid, max_nodes: 300 });
  ok("a drawn canvas is reported as opaque, not as empty",
     (rw.opaqueRegions || []).length > 0 || JSON.stringify(rw.tree).includes("\"opaque\":true"),
     JSON.stringify(rw.opaqueRegions || []).slice(0, 120));

  // 密码框的内容不该被读出来——读得出来就是把密码交给了 agent
  const pw = await call("query", { pid: fixturePid, selector: "TextField#1" });
  ok("a password field does not hand over its contents", !pw.nodes[0]?.value, JSON.stringify(pw.nodes[0]));

  // 坐标空间的不变量：**我们报出来的矩形，就是点下去能命中的地方**。
  //
  // 这条断言里没有任何本机数字——它比对的是「报的位置」和「那个位置上实际是谁」，
  // 所以在任何缩放比、任何分辨率、任何显示器摆位下都同样成立。
  // DPI 感知哪天漏声明了，或者有人加了一处按 96 DPI 换算的地方，这里第一个红。
  // （实测教训：三个 exe 里少一个声明感知，报的坐标就和点下去的位置差 1.75 倍，
  //   而表面症状是「拦截好像生效了」——那是最坏的一种假绿。）
  // 先把窗口抬上来：这条测的是「报的坐标对不对」，不是「盖住了还能不能点」。
  // 盖住时 click_at 现在会**明确拒绝**（covered），那是另一条断言的事。
  await call("activate", { pid: fixturePid });
  await sleep(700);
  const inv = (await call("query", { pid: fixturePid, selector: "Button[name=btn-plain]", fields: "frames" })).nodes[0];
  const iv = inv.visible;
  const invBefore = countOf("click", "btn-plain");
  await call("click_at", { pid: fixturePid, x: Math.round(iv[0] + iv[2] / 2), y: Math.round(iv[1] + iv[3] / 2) });
  await sleep(350);
  ok("a reported rect is where the control actually is (coordinate-space invariant)",
     countOf("click", "btn-plain") === invBefore + 1,
     `clicking the reported centre of ${JSON.stringify(iv)} must hit that control`);

  // ── agent 的动作真的到达了控件（fixture 自己作证） ────────────────────────
  console.log("\nthe agent's actions actually arrive");
  const before = countOf("click", "btn-plain");
  await call("do", { pid: fixturePid, selector: "Button[name=btn-plain]" });
  await sleep(300);
  ok("desktop_do really presses the button (the app counted it)", countOf("click", "btn-plain") === before + 1,
     `${before} -> ${countOf("click", "btn-plain")}`);

  const chkBefore = countOf("toggle", "chk");
  await call("do", { pid: fixturePid, selector: "CheckBox", action: "Toggle" });
  await sleep(300);
  ok("a checkbox toggle arrives exactly once", countOf("toggle", "chk") === chkBefore + 1);

  const editRef = (await call("query", { pid: fixturePid, selector: "TextField#0" })).nodes[0].ref;
  await call("do", { ref: editRef, focus: true });
  await call("type", { pid: fixturePid, text: "hello 世界" });
  await sleep(300);
  const lastText = events().filter((e) => e.ev === "text" && e.ctl === "edit-plain").pop();
  ok("typed text arrives with the right length (emoji-safe)", lastText?.len === "hello 世界".length,
     JSON.stringify(lastText));

  // ── 危险操作闸：标着「删除」的按钮 ────────────────────────────────────────
  console.log("\nthe destructive gate");
  const delBefore = countOf("click", "btn-delete");
  let refused = null;
  try { await call("do", { pid: fixturePid, selector: "Button[name=删除]" }); }
  catch (e) { refused = e.message; }
  ok("a button labelled 删除 is refused without a human", /^destructive_declined/.test(refused || ""), refused?.slice(0, 70));
  ok("and it really was NOT pressed", countOf("click", "btn-delete") === delBefore);

  // ── 受控对照：用户的输入，锁上 vs 解锁 ────────────────────────────────────
  console.log("\ncontrolled comparison — the user's own input");
  await call("activate", { pid: fixturePid });
  await sleep(900);
  const fgNow = (await call("apps")).apps.find((a) => a.frontmost)?.pid;
  if (fgNow !== fixturePid) {
    skipped("locked: the user's key is swallowed", `could not bring the fixture to the front (front is pid ${fgNow})`);
    skipped("unlocked: the same key lands", "same reason");
    skipped("locked: the user's click is swallowed", "same reason");
  } else {
    // 先聚焦编辑框，这样用户的按键有个明确的去处
    await call("do", { ref: editRef, focus: true });
    await sleep(200);

    // (1) 解锁状态：同一个键**必须**落下 —— 这一半证明键是打得中的
    const base = countOf("key", "edit-plain");
    const r1 = userTypes("a", fixturePid);
    await sleep(400);
    const landedUnlocked = countOf("key", "edit-plain") > base;
    ok("unlocked: the user's key lands (so the key is aimed correctly)", landedUnlocked,
       `exit ${r1.status} ${r1.stderr?.trim() || ""}`);

    // (2) 锁上：同一个键**不该**落下
    const held = await call("lock", { pid: fixturePid });
    ok("hold reports the keyboard block is live", held.keyboard === true, JSON.stringify(held));
    await sleep(900);
    const base2 = countOf("key", "edit-plain");
    const r2 = userTypes("a", fixturePid);
    await sleep(500);
    const landedLocked = countOf("key", "edit-plain") > base2;
    ok("locked: the SAME key is swallowed", !landedLocked,
       landedLocked ? "the key reached the app while it was held" : `hidkey exit ${r2.status}`);

    // (3) 逃生键永远放行：Esc 不受托管影响。
    // 判据是「锁着时它照样到得了」——而上一条刚证明同样锁着时 'a' 到不了，
    // 对照因此成立，不需要再去比对键名。
    const escBase = keyCount();
    userTypes("escape", fixturePid);
    await sleep(400);
    ok("locked: Escape is always let through", keyCount() > escBase);

    // (4) 用户的点击也被挡住（遮罩是实体，不是画上去的）
    const win = (await call("windows", { pid: fixturePid })).windows[0];
    const [wx, wy, ww, wh] = win.frame;
    const btnQ = await call("query", { pid: fixturePid, selector: "Button[name=btn-plain]", fields: "frames" });
    const vis = btnQ.nodes[0]?.visible;
    if (!vis) skipped("locked: the user's click is swallowed", "the button is not on screen");
    else {
      const clickBase = countOf("click", "btn-plain");
      userClicks(Math.round(vis[0] + vis[2] / 2), Math.round(vis[1] + vis[3] / 2), fixturePid);
      await sleep(500);
      ok("locked: the user's click is swallowed too", countOf("click", "btn-plain") === clickBase,
         `${clickBase} -> ${countOf("click", "btn-plain")}`);
    }

    // (5) 而 agent 自己照常操作 —— 两者走的根本不是同一条通道
    const agentBase = countOf("click", "btn-plain");
    await call("do", { pid: fixturePid, selector: "Button[name=btn-plain]" });
    await sleep(400);
    ok("locked: the agent still gets through (a different channel entirely)",
       countOf("click", "btn-plain") === agentBase + 1);

    // (6) 解锁之后，用户的键**必须**重新落下 —— 对照的另一半。
    // 先把焦点放回输入框：上一步 agent 那发点击把焦点带到按钮上了，不放回来的话
    // 这条测的就成了「按钮收不收键盘」，跟拦不拦截没关系。
    await call("unlock", { pid: fixturePid });
    await sleep(900);
    await call("do", { ref: editRef, focus: true });
    await sleep(250);
    const base3 = keyCount();
    userTypes("a", fixturePid);
    await sleep(500);
    ok("released: the user's key lands again", keyCount() > base3);
  }

  // ── 接管不是 agent 能自己解除的 ───────────────────────────────────────────
  console.log("\ntakeover belongs to the user");
  await call("lock", { pid: fixturePid });
  const st = await call("lock_status");
  ok("status shows this agent holding the fixture", st.locks?.some((l) => l.pid === fixturePid));
  await call("unlock", { pid: fixturePid });
  ok("release leaves nothing held", (await call("lock_status")).locks?.length === 0);

  // ── helper 一死，拦截立刻全部失效 ─────────────────────────────────────────
  console.log("\nthe block dies with the helper");
  await call("do", { ref: editRef, focus: true });   // 焦点要在 helper 死之前放好——它一死就问不动了
  await sleep(200);
  await call("lock", { pid: fixturePid });
  await sleep(700);
  const helperPid = (await call("health")).pid;
  spawnSync("taskkill", ["/PID", String(helperPid), "/F"], { stdio: "ignore" });
  await sleep(1200);
  // 用户的键必须马上恢复：拦人输入是「还活着的进程」才有的权力
  const baseDead = keyCount();
  userTypes("a", fixturePid);
  await sleep(500);
  ok("after the helper is killed, the user's input works again", keyCount() > baseDead,
     "a dead helper must not leave the keyboard locked");
} catch (e) {
  fail++;
  console.log(`\n  FAIL (threw) ${e.message}`);
} finally {
  try { app.stdin.write("quit\n"); } catch {}
  await sleep(200);
  if (fixturePid) { try { spawnSync("taskkill", ["/PID", String(fixturePid), "/F"], { stdio: "ignore" }); } catch {} }
  try { app.kill(); } catch {}
  try { child.stdin.end(); } catch {}
  try { unlinkSync(LOG); } catch {}
}

console.log(`\n${pass} ok, ${fail} failed, ${skip} skipped`);
setTimeout(() => process.exit(fail ? 1 : 0), 300);
