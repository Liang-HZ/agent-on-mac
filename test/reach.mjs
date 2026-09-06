// 够得着：不先读就能寻址、等待由事件驱动、以及问应用"你到底怎么了"。
//
// 三条契约，都是照着 agent-in-chrome 在浏览器里成立、而我们缺的那部分写的：
//
//   selector  —— 不依赖上一次读取的寻址表达式。in-chrome 的 selector 能点到
//                read_page 元素上限之外的按钮；我们的 ref 必须先读才有，于是
//                预算之外的东西、以及 helper 重启之后的东西，都够不着。
//   until     —— 等待应该由无障碍通知唤醒，而不是每 250ms 把整棵树重读一遍。
//                轮询既慢又贵，还会漏掉瞬态（右键菜单查第二次就没了）。
//   log       —— "点了没反应"必须能问出原因。浏览器那边是 console，桌面这边是
//                统一日志；没有它就只能靠界面变化猜。
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, skips, ROOT } from "./lib/client.mjs";
import { reapOrphans, helperPidOf } from "./lib/procs.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}
reapOrphans(["aom-fixture"]);
let fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);

let c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
// **按自己 spawn 的 pid 寻址，不按名字。** `aom-fixture` 这个名字在这台机器上有歧义：
// 可以同时跑好几个 agent 会话、好几份检出，还有实验脚本会拉起自己的 fixture 实例。
// 名字解析拿到的是进程表先给出来的那一个——读到别人的实例，断言读回的就是别人的状态
// （2026-09-06 实测：一个并行会话的复现脚本拉起了第二个同名 fixture，reach 因此红了两次）。
// 这和「按名字 pkill」是同一类错：按名字寻址别人的进程。
const APP = { pid: fixture.pid };
const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}
const fails = async (body) => {
  try {
    const r = await body();
    return `no error — got ${JSON.stringify(r).slice(0, 120)}`;
  } catch (e) {
    return String(e.message);
  }
};
const status = async () => {
  const r = await c.tool("desktop_query", { ...APP, filter: { text: "status:", actionable: false } });
  return (r.texts || []).find((t) => t.startsWith("status:")) ?? "";
};

// ─────────────────────────────────────────────── 1. selector: 不先读就能寻址
const bySel = await c.tool("desktop_query", { ...APP, selector: "Row[text~=Gamma]" });
check(
  "selector: 一次调用就寻址到，不需要先读一遍",
  (bySel.nodes || []).length === 1 && /Gamma/.test(bySel.nodes[0].text || ""),
  JSON.stringify(bySel.nodes || []).slice(0, 200)
);

const acted = await c.tool("desktop_do", { ...APP, selector: "Row[text~=Delta]", select: true });
await sleep(300);
check("selector: do 也能直接按表达式动作", acted.ok === true, JSON.stringify(acted));
check("…而且动作真的落在那一行上", (await status()) === "status: table:row3", await status());

// 歧义必须报错。in-chrome 的教训：静默取第一个是"报成功、做错事"。
const ambiguous = await fails(() => c.tool("desktop_do", { ...APP, selector: "Row", select: true }));
check(
  "selector: 命中多个时 do 拒绝执行，并说清有几个、怎么消歧",
  /ambiguous/.test(ambiguous) && /#/.test(ambiguous),
  ambiguous.slice(0, 200)
);
const nth = await c.tool("desktop_do", { ...APP, selector: "Row[text~=Long-]#3", select: true });
await sleep(300);
check("selector: #N 消歧后可以动作", nth.ok === true, JSON.stringify(nth));
check("…#N 是 0 起数：#3 选中的是 Long-3", (await status()) === "status: long:row3", await status());

// 预算之外也够得着 —— selector 不受节点预算约束，这正是它存在的理由
const tiny = await c.tool("desktop_query", { ...APP, max: 3 });
const inBudget = (tiny.nodes || []).some((n) => /Long-30/.test(n.text || ""));
const reached = await c.tool("desktop_query", { ...APP, max: 3, selector: "Row[text~=Long-30]" });
check(
  "selector: 够得着节点预算之外的元素",
  !inBudget && (reached.nodes || []).length === 1,
  JSON.stringify({ inBudget, got: (reached.nodes || []).map((n) => n.text) })
);

// 路径形式
const path = await c.tool("desktop_query", { ...APP, selector: "Table#1/Row#0" });
check(
  "selector: 路径形式（第 1 张表（0 起数）的第 0 行）",
  (path.nodes || []).length === 1 && /Long-0/.test(path.nodes[0].text || ""),
  JSON.stringify(path.nodes || []).slice(0, 160)
);

// 物理通道也得认 selector。desktop_do 认、desktop_pointer 不认的话，「够得着」
// 在两条通道上就是两套规则：碰上只能靠点击驱动、AX 动作不管用的控件时，又得先读
// 一遍才点得着 —— 而"先读一遍"正是 selector 存在的理由。
const bySelClick = await c.tool("desktop_pointer", { ...APP, selector: "Button[name=Plain Button]" });
await sleep(400);
check(
  "selector: desktop_pointer 也能直接按表达式点，不必先读",
  (await status()) === "status: clicked:plain",
  `${await status()} / ${JSON.stringify(bySelClick).slice(0, 140)}`
);
// 走的是同一个漏斗，所以歧义的处理也必须一模一样 —— 两套规则迟早会走形成一套半。
const ambiguousPointer = await fails(() => c.tool("desktop_pointer", { ...APP, selector: "Row" }));
check(
  "selector: 指针通道命中多个时同样拒绝执行",
  /ambiguous/.test(ambiguousPointer) && /#/.test(ambiguousPointer),
  ambiguousPointer.slice(0, 160)
);

// 语法错误在动手之前就报，并且报的是语法
const bad = await fails(() => c.tool("desktop_query", { ...APP, selector: "Row[text~" }));
check(
  "selector: 语法错误报错清楚，且指出正确写法",
  /selector/i.test(bad) && /\[/.test(bad),
  bad.slice(0, 200)
);

// helper 重启之后：ref 全废，selector 照常 —— 这是 cua-driver 的 element_token
// 想解决的问题，也是"长任务跨进程重启还能接着做"的前提
const beforeRef = (await c.tool("desktop_query", { ...APP, selector: "Row[text~=Epsilon]" })).nodes[0].ref;
// **只重启这个客户端底下的那一个 helper**。原来这里是 `pkill -f 'axd'`——它会打死
// 这台机器上每一个 helper，包括别的 agent 会话正在用的 `~/.agent-on-mac/runtime/bin/axd`。
// `mcp/server.mjs` 把 axd 作为直接子进程 spawn，所以 pid 是问得出来的。
const helperPid = helperPidOf(c);
check("能问出本客户端底下那个 helper 的 pid（重启用例的前提）", !!helperPid, String(helperPid));
if (helperPid) { try { process.kill(helperPid, "SIGKILL"); } catch {} }
await sleep(1200);
const deadRef = await fails(() => c.tool("desktop_do", { ref: beforeRef, select: true }));
check("重启后旧 ref 失效（前提）", /stale_ref|dead_ref|app_gone/.test(deadRef), deadRef.slice(0, 120));
const afterRestart = await c.tool("desktop_do", { ...APP, selector: "Row[text~=Epsilon]", select: true });
await sleep(300);
check(
  "selector: helper 重启之后照样够得着",
  afterRestart.ok === true && (await status()) === "status: table:row4",
  JSON.stringify(afterRestart) + " / " + (await status())
);

// ─────────────────────────────────────── 2. until: 由通知唤醒，不是靠轮询
// 一个 2.5 秒后才出现的东西：轮询要读十几次树，事件驱动只要"开头一次 + 通知一次"。
// The change has to come from OUTSIDE this helper: one helper serves one command
// at a time, so a wait and the action that ends it cannot share a client. A second
// session is also the honest shape of the real case — the thing you are waiting
// for is caused by the app, a timer, or a person, never by the waiter.
const c2 = startClient();
await c2.rpc("initialize", { protocolVersion: "2024-11-05" });
setTimeout(() => {
  c2.tool("desktop_do", { ...APP, selector: "Button[name=Open Sheet]" }).catch(() => {});
}, 2500);
const t0 = Date.now();
const appeared = await c.tool("desktop_query", {
  ...APP,
  filter: { text: "Confirm Fixture" },
  until: { mode: "appear", timeout_ms: 8000 },
});
const waited = Date.now() - t0;
check("until: 等到了那个后出现的元素", appeared.until?.met === true, JSON.stringify(appeared.until));
check(
  "until: 靠通知唤醒，不是把整棵树读十几遍",
  (appeared.until?.looks ?? 99) <= 5,
  JSON.stringify(appeared.until)
);
check(
  "until: 说清楚是被什么唤醒的",
  appeared.until?.wokeOn === "notification",
  JSON.stringify(appeared.until)
);
// 收拾干净：把 sheet 关掉
await c.tool("desktop_do", { ...APP, selector: "Button[name=Cancel Fixture]" }).catch(() => {});
await sleep(400);
c2.kill();

// 等不到仍然是如实回报，不是异常
const never = await c.tool("desktop_query", {
  ...APP,
  filter: { text: "没有这个控件" },
  until: { mode: "appear", timeout_ms: 900 },
});
check(
  "until: 等不到时如实说 met:false，并附上最后一眼",
  never.until?.met === false && Array.isArray(never.nodes),
  JSON.stringify(never.until)
);

// ───────────────────────────────────────────── 3. log: 问应用"你怎么了"
await c.tool("desktop_do", { ...APP, selector: "Button[name=Plain Button]" });
await sleep(1200);
const logs = await c.tool("desktop_app", { op: "log", ...APP, seconds: 30 });
check(
  "log: 拿得到这个应用刚写下的日志",
  (logs.lines || []).some((l) => /AOM_LOG_MARKER/.test(l)),
  JSON.stringify((logs.lines || []).slice(-3))
);
check("log: 说清楚取的是哪个进程、多长时间窗口", !!logs.pid && !!logs.seconds, JSON.stringify(logs).slice(0, 160));
const capped = await c.tool("desktop_app", { op: "log", ...APP, seconds: 30, lines: 2 });
check("log: lines 上限生效", (capped.lines || []).length <= 2, JSON.stringify(capped.lines));

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
