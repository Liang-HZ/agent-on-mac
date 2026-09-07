// 三条「工具答了 ok，可是什么都没发生 / 什么都没说」的回归。
//
//   1. `desktop_do` 的 `AXPress` 在自绘控件上返回成功而界面纹丝不动。返回值不能信，
//      所以动作之后回读一份可观测签名比一比，没变就报 `effect:"none"` 并指出替代通道。
//   2. `desktop_query` 把不可操作的节点滤掉之后仍然报 `complete:true`，读起来是
//      「窗口里就这些」。现在 `stats.filteredOut` / `stats.textNodes` 把 `visited`
//      的去向补齐，`filtered.why` 说清它们在哪、怎么拿。
//   3. `max`（节点预算）会连散文本一起吞掉。两个预算必须互不影响。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, check, failures, skips, sleep, ROOT } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

const SRC = join(ROOT, "test/fixture/inert.swift");
const BIN = join(ROOT, "bin", "aom-inert");
if (!(existsSync(BIN) && statSync(BIN).mtimeMs >= statSync(SRC).mtimeMs)) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${BIN}" "${SRC}"`, { stdio: "inherit" });
}
reapOrphans(["aom-inert"]);

let fixture = null;
let c = null;
function finish(code) {
  try { fixture?.kill(); } catch {}
  try { c?.kill(); } catch {}
  process.exit(code);
}
process.on("uncaughtException", (e) => {
  console.log(`FAIL 套件自身抛了：${e && e.stack ? e.stack : e}`);
  finish(1);
});

fixture = spawn(BIN, [], { stdio: ["ignore", "ignore", "inherit"] });
await sleep(1400);
check("precondition: fixture 起来了", fixture.exitCode === null, `exit=${fixture.exitCode}`);
const APP = { pid: fixture.pid };

c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  // 物理上答不了：没有辅助功能授权时无障碍接口对任何应用都只回 kAXErrorAPIDisabled。
  console.log("SKIP: 本机未授予辅助功能权限，无障碍接口整个不可用");
  finish(0);
}

// ── 1. AXPress 答应了却什么也没做 ───────────────────────────────────────────
const q = await c.tool("desktop_query", { ...APP, filter: { actionable: false }, max: 400 });
const nodes = q.nodes || [];
const dead = nodes.find((n) => (n.name || "").startsWith("Dead Press Button"));
const live = nodes.find((n) => (n.name || "").startsWith("Live Button"));
check("precondition: 读得到那个「答应了不做事」的控件", !!dead, JSON.stringify(nodes.slice(0, 6)));
check("precondition: 读得到那个真做事的控件", !!live, JSON.stringify(nodes.slice(0, 6)));

const deadPress = await c.toolErr("desktop_do", { ...APP, ref: dead.ref, action: "AXPress" });
check(
  "AXPress 在这种控件上仍然「成功」——这正是不能只看返回值的原因",
  deadPress.ok?.ok === true,
  JSON.stringify(deadPress).slice(0, 200)
);
check(
  "…但结果里如实写着什么也没变（effect:\"none\"）",
  deadPress.ok?.effect === "none",
  JSON.stringify(deadPress.ok ?? deadPress).slice(0, 300)
);
check(
  "…并且说清了比过什么、下一步走哪（坐标点击那条）",
  /desktop_pointer/.test(deadPress.ok?.effectNote || "")
    && /window list/.test(deadPress.ok?.effectNote || ""),
  JSON.stringify(deadPress.ok?.effectNote || "").slice(0, 200)
);
check(
  "…这次核对的耗时报得出来（它是这条路的成本，不该藏着）",
  typeof deadPress.ok?.effectMs === "number" && deadPress.ok.effectMs > 0,
  `effectMs=${deadPress.ok?.effectMs}`
);

const livePress = await c.toolErr("desktop_do", { ...APP, ref: live.ref, action: "AXPress" });
check(
  "真做事的那一个报 effect:\"changed\"（不是把所有按下都说成没效果）",
  livePress.ok?.effect === "changed",
  JSON.stringify(livePress.ok ?? livePress).slice(0, 300)
);
check(
  "…而且它没有多余的告警（有效果就不该有 effectNote）",
  livePress.ok?.effectNote === undefined,
  JSON.stringify(livePress.ok?.effectNote ?? null).slice(0, 200)
);
// 核对本身可以关掉：调用方明知这一发不会改变任何可观测的东西时不必付这笔钱。
const noVerify = await c.toolErr("desktop_do", { ...APP, ref: dead.ref, action: "AXPress", verify: false });
check(
  "verify:false 时不做核对，也不假装做过",
  noVerify.ok?.ok === true && noVerify.ok?.effect === undefined,
  JSON.stringify(noVerify.ok ?? noVerify).slice(0, 200)
);

// ── 2. 被滤掉的节点要报出来 ─────────────────────────────────────────────────
const plain = await c.tool("desktop_query", { ...APP, max: 400 });
check(
  "被「只要能操作的」滤掉的节点有数（complete:true 不再等于「窗口里就这些」）",
  (plain.stats?.filteredOut ?? 0) >= 6,
  JSON.stringify(plain.stats)
);
check(
  "…说得出它们是什么角色、为什么不在结果里、怎么才能拿到",
  /actionable:false/.test(plain.filtered?.why || "") && (plain.filtered?.count ?? 0) >= 6
    && typeof plain.filtered?.roles === "object",
  JSON.stringify(plain.filtered ?? null).slice(0, 260)
);
check(
  "…`visited` 的去向是闭合的：emitted + filteredOut + textNodes 就是走过的全部",
  plain.stats.visited === plain.stats.emitted + plain.stats.filteredOut + plain.stats.textNodes,
  JSON.stringify(plain.stats)
);
const noFilter = await c.tool("desktop_query", { ...APP, max: 400, filter: { actionable: false } });
check(
  "…关掉镜头之后它们真的都在（说的和拿到的对得上）",
  (noFilter.nodes || []).length >= (plain.nodes || []).length + plain.stats.filteredOut,
  `actionable:false=${(noFilter.nodes || []).length} actionable:true=${(plain.nodes || []).length} filteredOut=${plain.stats.filteredOut}`
);

// ── 3. max 与 max_texts 互不影响 ────────────────────────────────────────────
const wide = await c.tool("desktop_query", { ...APP, max: 400, max_texts: 400 });
const narrow = await c.tool("desktop_query", { ...APP, max: 3, max_texts: 400 });
check(
  "precondition: 这扇窗确实有一批散文本",
  (wide.texts || []).length >= 10,
  `${(wide.texts || []).length} 条`
);
check(
  "小 max 不再把散文本一起吞掉：两次拿到的文本一模一样",
  JSON.stringify(narrow.texts || []) === JSON.stringify(wide.texts || []),
  `max:3 -> ${(narrow.texts || []).length} 条, max:400 -> ${(wide.texts || []).length} 条`
);
check(
  "…而节点预算照常起作用，并且如实说自己没走完",
  (narrow.nodes || []).length === 3 && narrow.stats.truncated === true
    && narrow.stats.complete === false,
  JSON.stringify(narrow.stats)
);
const capped = await c.tool("desktop_query", { ...APP, max: 400, max_texts: 4 });
check(
  "反过来，文本预算也只管文本：卡住文本不影响节点数",
  (capped.texts || []).length === 4 && (capped.nodes || []).length === (wide.nodes || []).length,
  `texts=${(capped.texts || []).length} nodes=${(capped.nodes || []).length} vs ${(wide.nodes || []).length}`
);

const f = failures();
const s = skips();
console.log(f ? `\n${f} 条断言失败` : s ? `\n全部通过（${s} 条跳过）` : "\n全部通过");
finish(f > 0 ? 1 : 0);
