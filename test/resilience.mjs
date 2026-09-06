// Resilience & edge-case suite: crash recovery, concurrent sessions, error
// semantics, truncation, timeouts. Uses the fixture app and Calculator.
import { spawn, execSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, ROOT } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// These suites quit apps as cleanup, with nobody at the keyboard. desktop_quit
// is a destructive operation and its default policy is "ask", so on the real
// state dir every run would raise a confirmation panel and sit on it until the
// 60s deadline — a hang, not a test. An isolated state dir carrying the machine
// owner's own setting is the honest answer: {"destructive":{"mode":"allow"}} is
// exactly what an unattended machine is configured with, and it keeps the
// developer's real ~/.agent-on-mac (config AND persisted session grants) from
// deciding what these assertions do — the same isolation tiering.mjs already uses.
const STATE = mkdtempSync(join(tmpdir(), "aom-resilience-"));
writeFileSync(join(STATE, "config.json"), JSON.stringify({ destructive: { mode: "allow" } }));
const ENV = { AGENT_ON_MAC_STATE_DIR: STATE };

const FIXTURE = join(ROOT, "bin", "aom-fixture");
if (!existsSync(FIXTURE)) {
  execSync(
    `swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${join(
      ROOT,
      "test/fixture/FixtureApp.swift"
    )}"`,
    { stdio: "inherit" }
  );
}
reapOrphans(["aom-fixture"]);
const fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);

const c = startClient(ENV);
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
// 按**自己 spawn 的 pid** 寻址，不按名字：`aom-fixture` 在这台机器上有歧义（几个 agent
// 会话、几份检出、实验脚本各有一个实例），名字解析拿到的是进程表先给出来的那一个。
// 和「按名字 pkill」「按名字寻址 axd」是同一类错，见 test/fixture/README.md 的命名规矩。
const APP = { pid: fixture.pid };
const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}

// 1. helper crash → next call transparently respawns
const pid1 = health.pid;
execSync(`kill -9 ${pid1}`);
await sleep(300);
const health2 = await c.tool("desktop_app", { op: "status" });
check("helper crash: auto-respawn", health2.pid !== pid1, `pid ${pid1} -> ${health2.pid}`);

// 2. refs die with the helper — stale ref after respawn is a clean error, not a misfire
const preCrash = await c.tool("desktop_query", { filter: { text: "Plain Button" }, ...APP });
execSync(`kill -9 ${(await c.tool("desktop_app", { op: "status" })).pid}`);
await sleep(300);
const staleAfterCrash = await c.toolErr("desktop_do", { ref: preCrash.nodes[0].ref });
check(
  "helper crash: pre-crash ref is stale_ref error",
  /stale_ref/.test(staleAfterCrash.error || ""),
  staleAfterCrash.error
);

// 3. two concurrent MCP sessions, interleaved operations, no cross-talk
const c2 = startClient(ENV);
await c2.rpc("initialize", { protocolVersion: "2024-11-05" });
const [f1, f2] = await Promise.all([
  c.tool("desktop_query", { filter: { text: "Fixture Checkbox" }, ...APP }),
  c2.tool("desktop_query", { filter: { text: "Radio Alpha" }, ...APP }),
]);
const [r1, r2] = await Promise.all([
  c.tool("desktop_do", { ref: f1.nodes[0].ref }),
  c2.tool("desktop_do", { ref: f2.nodes[0].ref }),
]);
check(
  "concurrency: two sessions, own refs, both act",
  r1.method?.startsWith("ax_") && r2.method?.startsWith("ax_"),
  JSON.stringify([r1, r2])
);
// session A's refs never resolve in session B's helper
const crossRef = await c2.toolErr("desktop_do", { ref: "ref_9999" });
check("concurrency: no cross-session refs", /stale_ref/.test(crossRef.error || ""));
c2.kill();

// 4. a budget that bites says so, and says what to do about it — a truncated
// result whose missing nodes look merely absent is how an agent ends up clicking
// coordinates instead of narrowing its scope
const trunc = await c.tool("desktop_query", { ...APP, max: 5 });
check(
  "budget: capped + flagged",
  trunc.nodes.length <= 5 && trunc.stats.truncated === true,
  `${trunc.nodes.length} nodes`
);
check(
  "budget: the hint names the cheap way out",
  /container/.test(trunc.hint || ""),
  trunc.hint
);

// 5. an unmet `until` is NOT an error: the last look is still the truth about the
// app, and the caller needs it to decide what to do next. It must be impossible to
// mistake for a match, though.
const wf = await c.tool("desktop_query", {
  ...APP,
  filter: { text: "definitely-not-present-xyz" },
  until: { mode: "appear", timeout_ms: 1200 },
});
check(
  "until: an unmet wait reports met:false with the last look attached",
  wf.until?.met === false && Array.isArray(wf.nodes),
  JSON.stringify(wf.until)
);

// 6. batch: stops on first error, reports the step index
const batch = await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_app", params: { op: "status" } },
    { tool: "desktop_do", params: { ref: "ref_424242" } },
    { tool: "desktop_app", params: { op: "status" } },
  ],
});
check(
  "batch: stop-on-error at step index",
  batch.stoppedAt === 1 && batch.steps.length === 2,
  JSON.stringify(batch.stoppedAt)
);

// 7. batch: hard cap
const bigBatch = await c.toolErr("desktop_batch", {
  actions: Array.from({ length: 51 }, () => ({ tool: "desktop_app", params: { op: "status" } })),
});
check("batch: 50-action cap", /capped at 50/.test(bigBatch.error || ""), bigBatch.error);

// 8. acting on an app that quit mid-session
await c.tool("desktop_app", { op: "open", app: "Calculator" });
await c.tool("desktop_query", {
  app: "Calculator",
  filter: { text: "clear" },
  until: { mode: "appear", timeout_ms: 8000 },
});
const calcRef = await c.tool("desktop_query", { filter: { text: "seven" }, app: "Calculator" });
await c.tool("desktop_app", { op: "quit", app: "Calculator" });
await sleep(1000);
const afterQuit = await c.toolErr("desktop_do", { ref: calcRef.nodes[0].ref });
check(
  "app quit mid-session: the error names the app, not the element",
  /app_gone/.test(afterQuit.error || ""),
  afterQuit.error
);

// 9. unknown app / bad params
const noApp = await c.toolErr("desktop_input", { app: "NoSuchAppXYZ", text: "x" });
check("unknown app: clean error", /no running application/.test(noApp.error || ""));
const badKey = await c.toolErr("desktop_input", { keys: ["cmd+notakey"], ...APP });
check("unknown key: lists known keys", /unknown key/.test(badKey.error || ""));

// 10. set_value on a valueless element — impossible, must say what to do instead
// (NSButton's AXValue is actually writable, so use the custom drag pad view)
const pad2 = await c.tool("desktop_query", { ...APP, filter: { text: "DragPad", actionable: false } });
const sv = await c.toolErr("desktop_do", { ref: pad2.nodes[0].ref, value: "x" });
check(
  "a value write that does not stick is reported, not called success",
  /ax_set_ignored/.test(sv.error || "") && /click \+ type/.test(sv.error || ""),
  sv.error || JSON.stringify(sv.ok)
);

// 11. interference: a coordinate op aimed at a spot another app's window covers
// must be REFUSED, not performed on that window. This is the "stray side-by-side
// Claude window" bug: detection existed, but the events were posted anyway and the
// drag tore a tab out of the user's own app.
const others = (await c.tool("desktop_app", { op: "list" })).apps.filter(
  (a) => a.bundleId && a.bundleId !== "com.apple.finder" && !/aom-fixture/.test(a.name || "")
);
let covered = null;
for (const o of others) {
  const w = await c.toolErr("desktop_app", { op: "windows", pid: o.pid });
  const big = w.ok?.windows?.find((x) => x.frame && x.frame[2] > 400 && x.frame[3] > 300 && !x.minimized);
  if (big) {
    covered = [big.frame[0] + Math.floor(big.frame[2] / 2), big.frame[1] + Math.floor(big.frame[3] / 2)];
    break;
  }
}
if (covered) {
  const refused = await c.toolErr("desktop_pointer", { op: "drag", ...APP, from_x: covered[0], from_y: covered[1], to_x: covered[0] + 250, to_y: covered[1] + 40 });
  check(
    "interference: refuses to act on another app's window",
    /interference_aborted/.test(refused.error || ""),
    refused.error || JSON.stringify(refused.ok)
  );
} else {
  console.log("SKIP interference test — no other window large enough to cover a point");
}

// 12. screenshot without Screen Recording — degrades with guidance, never hangs
//
// 顺带守住「宿主到底出不出现在设置那张列表里」那条（TODO：没有屏幕录制授权的新 Mac 上
// 用户可能在设置里找不到宿主）。TCC 的「屏幕录制」列表只列**请求过**这项权限的进程，
// 而产品原来只 `CGPreflightScreenCaptureAccess`（只查、从不请求），于是在一台从没授权过的
// Mac 上宿主根本不在那张列表里，用户照着 README 去打开也没得可开。
// 现在没授权时会调一次 `CGRequestScreenCaptureAccess`（`requestScreenRecordingOnce`）。
//
// **本机验不到的那一半，写清楚**：这台机器已经授权，所以「请求之后宿主出现在列表里」
// 没法实测——唯一的验法是一台从未授权过的 Mac，或 `tccutil reset ScreenCapture`，
// 而后者是改本机的安全设置，这个项目不做。能验的是另一半，就在下面：
// **授权状态下这条路径一次都不被走到**（`screenCaptureRequests` 恒为 0）。
if (!health.screenCapture) {
  const shot = await c.toolErr("desktop_screenshot", APP);
  check("screenshot: clean degradation", /screen_recording_not_granted/.test(shot.error || ""));
  check("screenshot: 没授权时把宿主登记进 TCC 列表（否则设置里没得可开）",
    /System Settings/.test(shot.error || "")
      && (await c.tool("desktop_app", { op: "status" })).screenCaptureRequests >= 1,
    shot.error || "");
} else {
  const shot = await c.tool("desktop_screenshot", APP);
  check("screenshot: works with permission", shot.width > 0);
  const h2 = await c.tool("desktop_app", { op: "status" });
  check("已授权时不去请求（不弹任何面板）：screenCaptureRequests 恒为 0",
    h2.screenCapture === true && h2.screenCaptureRequests === 0,
    JSON.stringify({ screenCapture: h2.screenCapture, requests: h2.screenCaptureRequests }));
}

// 13. 一个"应用元素自己说没有窗口"的应用：读不到必须报错，不能报成功
//
// WeCom 和 WeChat 实测（2026-09-01）：应用元素的 AXWindows 返回空数组，
// AXFocusedWindow 却是一个活着的窗口。scope:"app" 从应用元素往下走，一步也走不动，
// 返回 window 缺失 / nodes 空 / texts 空 / complete:true —— 和"这个应用根本没有界面"
// 长得一模一样。同一个应用隔几秒用默认的 scope:"window" 再读，整棵树都在。
//
// 这不是"少读到几个节点"，是**两个不同的事实用同一个形状回答**：agent 没有任何办法
// 把"我没找到窗口"和"窗口是空的/窗口没了"分开，于是会当成后者继续往下做。
// 契约：AXWindows 为空的应用，要么照样把它的焦点窗口读出来，要么大声报错。
const BLIND_BIN = join(ROOT, "bin", "aom-blindwindows");
const BLIND_SRC = join(ROOT, "test/fixture/blindwindows.swift");
if (!existsSync(BLIND_BIN) || statSync(BLIND_BIN).mtimeMs < statSync(BLIND_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${BLIND_BIN}" "${BLIND_SRC}"`, {
    stdio: "inherit",
  });
}
reapOrphans(["aom-blindwindows"]);
let blind = spawn(BLIND_BIN, [], { stdio: "ignore" });
await sleep(1500);
// 按 pid 寻址，不按名字。名字在两个实例同时在跑时是歧义的（另一个会话的套件、
// 或者有人手工起了一个 fixture 在探测），而 spawn() 返回的 pid 一点都不歧义——
// 我们手里本来就有它，之前只是没用。撞上时旧写法不会静默出错，但会红在一个和
// 当次改动毫无关系的地方，查的成本远高于修的成本。
let BLIND = { pid: blind.pid };

/// 换模式：等旧进程**真的退出**再起新的，不靠 sleep 猜。
///
/// 猜错的代价不是慢一点，是一条查不出来的红。两个同名实例的窗口坐标完全一样，
/// 系统级命中测试只会答最上面那个；那扇窗属于**先到的那个 pid**，于是
/// unlistedWindowRoots 认出 pid 不对、拒绝把别人的窗口接进来（这是对的），
/// 接不到东西，断言红在一个和本次改动毫无关系的地方。同名 fixture 加相同坐标是
/// 这套测试的系统性混淆源，不是谁手滑——seamchild / remoterender 用"换可执行名"
/// 绕开了，这里换成等退出，同样是确定的。
async function restartBlind(...args) {
  // 已经退了就别等了：exit 只发一次，对一个死掉的进程挂监听会等到天荒地老，
  // 而套件里的挂起比偶发的红更难查。检查和挂监听之间没有 await，中间插不进事件。
  if (blind.exitCode === null && blind.signalCode === null) {
    const exited = once(blind, "exit");
    blind.kill();
    await exited;
  }
  blind = spawn(BLIND_BIN, args, { stdio: "ignore" });
  // 寻址跟着新进程走。忘了这一步的话，按 pid 寻址会指向一个刚被杀掉的 pid——
  // 报出来是 app_gone，比读到别人的窗口好查，但同样是白红一轮。
  BLIND = { pid: blind.pid };
  await sleep(1500);
}

// 前提：fixture 真的复现了那个形状。复现不了的话，下面几条断言测的是别的东西。
const blindAx = await c.tool("desktop_ax", {
  ...BLIND,
  root: "app",
  op: "get",
  names: ["AXWindows", "AXFocusedWindow"],
});
check(
  "前提：这个应用的 AXWindows 是空的，AXFocusedWindow 是活窗口",
  blindAx.values?.AXWindows?.count === 0 && blindAx.values?.AXFocusedWindow?.role === "AXWindow",
  JSON.stringify(blindAx.values)
);

const blindApp = await c.toolErr("desktop_query", { ...BLIND, scope: "app", max: 40 });
check(
  'scope:"app"：AXWindows 为空时回落到焦点窗口，而不是交一份空树',
  (blindApp.ok?.nodes || []).some((n) => /Blind Button/.test(n.name || "")),
  blindApp.error || JSON.stringify(blindApp.ok?.nodes || []).slice(0, 160)
);
const blindWin = await c.tool("desktop_query", { ...BLIND, max: 40 });
check(
  '两个 scope 不能对"这个应用有没有界面"给出相反的答案',
  ((blindApp.ok?.nodes || []).length > 0) === (blindWin.nodes.length > 0),
  `app=${(blindApp.ok?.nodes || []).length} window=${blindWin.nodes.length}`
);
check(
  'scope:"app" 读到窗口就要报出窗口标题，null 是当时最误导人的那一格',
  blindApp.ok?.window === "Blind Windows",
  JSON.stringify(blindApp.ok?.window)
);

// until 也不能被吞掉：等待要么等到，要么明说没等到
const blindUntil = await c.toolErr("desktop_query", {
  ...BLIND,
  scope: "app",
  filter: { text: "Blind Button" },
  until: { mode: "appear", timeout_ms: 4000 },
});
check(
  'scope:"app" + until：等到了就说等到了，until 段不能消失',
  blindUntil.ok?.until?.met === true && (blindUntil.ok?.nodes || []).length > 0,
  blindUntil.error || JSON.stringify(blindUntil.ok?.until)
);

// 换成"哪个属性都不说"的模式。这里分两种，区别只有一个——**窗口在不在屏幕上**，
// 而这个区别决定了两种完全不同的正确答案：
//
//   none    窗口还显示着 → 命中测试进得去，那就该读，并在 attachedWindows 里
//           说明这部分不是普通遍历的产物（应用自己不发布这扇窗，我们绕过树进去的）
//   hidden  窗口不显示   → 命中测试也够不着 → 这才是 no_windows：屏幕上有它、
//           树里没有、我们也进不去，此时交空树等于把失败说成"这应用没界面"
await restartBlind("none");

const denied = await c.tool("desktop_query", { ...BLIND, scope: "app", max: 40 }).catch((e) => ({
  error: String(e),
}));
check(
  "应用一个属性都不承认、但窗口还在屏幕上：绕过树读到它，而不是报「没窗口」",
  (denied.nodes || []).length > 0 && (denied.attachedWindows || []).length > 0,
  JSON.stringify({ nodes: (denied.nodes || []).length, attached: denied.attachedWindows, err: denied.error })
);
check(
  "…并且说明这部分是命中测试接来的，不伪装成一次普通遍历",
  (denied.attachedWindows || []).every((w) => w.via === "hit_test"),
  JSON.stringify(denied.attachedWindows)
);
// 绕进去了、却什么都没读出来，是这里最危险的一格：手里攥着一扇窗，交回一棵空树
// 加 complete:true，等于主张"走完了、就这些"——正是这整条线要消灭的形状。用 filter
// 制造这一格（匹配不到任何东西），断言空结果一定带着它为什么空。
await restartBlind("blank");
// filter 把窗口本身也滤掉，剩下真正的零节点零文本——这一格在真机上就是 Electron
// 冷启动的头十几秒：绕过树成功了，子树却还没填充。
const emptyPick = await c.tool("desktop_query", {
  ...BLIND,
  scope: "app",
  filter: { roles: ["Button"] },
  max: 40,
}).catch((e) => ({ error: String(e) }));
check(
  "绕进去了但什么都没读出来时：空结果必须带着原因，不能是裸的 complete:true",
  (emptyPick.nodes || []).length === 0 &&
    (emptyPick.attachedWindows || []).length > 0 &&
    /NOTHING CAME BACK OUT OF IT/.test(emptyPick.hint || ""),
  JSON.stringify({ nodes: emptyPick.nodes, hint: emptyPick.hint, err: emptyPick.error }).slice(0, 400)
);
// 同一格的**默认**形态，比上面那条更危险。不加 filter 时接回来的那扇窗自己就占一个
// 节点（AXWindow 有 AXRaise，算可操作），于是 nodes 不空、上面那条提示不触发，交出去
// 的是"一个孤零零的窗口节点 + complete:true"——读起来就是"这个应用的界面就这些"。
// 探针其实已经判过 blocked 了，丢掉它的是「够不够格报」那个分母：它取自 roots.first，
// 而应用不发布窗口时 roots.first 就是应用元素，那个元素的 AXSize 是 kAXErrorNoValue。
const lonely = await c
  .tool("desktop_query", { ...BLIND, scope: "app", max: 40 })
  .catch((e) => ({ error: String(e) }));
check(
  "只读到那扇窗自己时：要说明进不去，不能交一个孤零零的窗口节点了事",
  (lonely.seamsBlocked || []).length > 0 && /NOTHING behind it was read/.test(lonely.hint || ""),
  JSON.stringify({
    nodes: lonely.nodes,
    seamsBlocked: lonely.seamsBlocked,
    hint: (lonely.hint || "").slice(0, 160),
    err: lonely.error,
  }).slice(0, 400)
);

await restartBlind("hidden");

const nothing = await c.toolErr("desktop_query", { ...BLIND, scope: "app", max: 40 });
check(
  "一个窗口都找不到时：报错，而不是 complete:true 的空成功",
  /no_windows/.test(nothing.error || ""),
  nothing.error || JSON.stringify(nothing.ok)
);
check(
  "…而且这条错误要说清是「没找到窗口」，不是「窗口是空的」，并给下一步",
  /window/i.test(nothing.error || "") && /desktop_app|menubar|open/.test(nothing.error || ""),
  nothing.error
);
const nothingWin = await c.toolErr("desktop_query", { ...BLIND, max: 40 });
check(
  "默认 scope 也一样：不能把应用元素的进程名冒充成窗口标题交出去",
  /no_windows/.test(nothingWin.error || "") && nothingWin.ok?.window !== "aom-blindwindows",
  nothingWin.error || JSON.stringify(nothingWin.ok)
);

// 等待没有窗口的应用：第一眼不能就把等待打死（窗口本来就可能是等出来的），
// 但等到超时也不能报成"稳定了"——对着不存在的树，两次读一样毫无意义。
const stableOnNothing = await c.toolErr("desktop_query", {
  ...BLIND,
  scope: "app",
  until: { mode: "stable", timeout_ms: 2000 },
  max: 40,
});
check(
  "until stable 不会在「什么都没有」上宣布稳定",
  /no_windows/.test(stableOnNothing.error || ""),
  stableOnNothing.error || JSON.stringify(stableOnNothing.ok)
);
const looks = Number((stableOnNothing.error || "").match(/across (\d+) look/)?.[1] || 0);
check(
  "…但也不是第一眼就把等待打死：应用还在启动时，窗口本来就是等出来的",
  looks >= 2,
  `looks=${looks}`
);
// disappear 是唯一的例外，而且是故意的：等一个东西消失，窗口整个没了就是消失了。
// 这条断言在这里，是为了让以后"把没窗口一律改成报错"的改动必须先看见它。
const goneOnNothing = await c.toolErr("desktop_query", {
  ...BLIND,
  filter: { text: "Blind Button" },
  until: { mode: "disappear", timeout_ms: 2000 },
});
check(
  "until disappear：窗口整个没了算消失，但结果要说明是没有窗口",
  goneOnNothing.ok?.until?.met === true && /no window|no_windows/i.test(goneOnNothing.ok?.hint || ""),
  goneOnNothing.error || JSON.stringify(goneOnNothing.ok?.until) + " " + (goneOnNothing.ok?.hint || "")
);
// 真的一个窗口都没开的应用：这时候空结果才是实话，报错反而是错的。
// 分辨这两件事不能只问无障碍树 —— 树本身就是可能在撒谎的那一方；窗口服务器是
// 独立证人。（这条不是设计出来的，是 intercept 套件撞出来的：托管解除之后 helper
// 自己的提示窗口没了，"读它还剩什么"是个正当的问题，答案就是"什么都没有"。）
await restartBlind("nowindow");
const reallyNothing = await c.toolErr("desktop_query", { ...BLIND, scope: "app", max: 40 });
check(
  "应用真的一个窗口都没开时：空结果是诚实的答案，不该报错",
  !!reallyNothing.ok && (reallyNothing.ok.nodes || []).length === 0,
  reallyNothing.error || JSON.stringify(reallyNothing.ok)
);
check(
  "…而且说清了是「没开窗口」，不是「读失败了」",
  /no window at all/.test(reallyNothing.ok?.hint || ""),
  reallyNothing.ok?.hint || JSON.stringify(reallyNothing.ok)
);
blind.kill();

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} FAILED` : "\nall green");
process.exit(failures() ? 1 : 0);
