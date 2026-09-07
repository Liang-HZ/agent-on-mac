// 侧门子树：两条「向下走查看不见、但确实在这扇窗里」的边，各钉一条回归。
//
// 一、AXSections 的值是**字典数组**，不是元素数组。每条形如
//     {SectionDescription, SectionObject = <AXUIElement>, SectionUniqueID}，
//     helper 原来按 `as? [AXUIElement]` 取，整条属性因此等于不存在，而 desktop_ax
//     的 op:get 把字典原样 stringify 成 "<AXUIElement 0x… {pid=612}>" —— 看得见、
//     拿不到，因为没有 ref。实测 2026-09-06，企业微信 pid 612（com.tencent.WeWorkMac）
//     的全局搜索面板是内嵌 CEF 窗口，这条边正是它在读树里变成一块黑箱的一半原因。
//
// 二、只有一条**向上**边的元素：窗口的九个子列表（AXChildren / 导航序 / 可见孩子 /
//     行 / 列 / sections / contents / 分隔条 / 标签页）里一个都不提它，而它的 AXParent
//     一路上溯就是这扇窗。同一次实测里，那个搜索输入框（AXTextArea [65,63,805,28]，
//     AXValue 可写）就是这样：8x6 的命中测试网格也拿不到它——网格点 (180,78) 正落在
//     它上面，返回的却是盖在上面、已经走过的 CEF 组。应用级 AXFocusedUIElement
//     是唯一还剩的入口。
//
// 本机造不出 CEF，就用 AppKit 造出**同样的形状**：一扇自报 AXSections 的窗口，
// 加一个从 accessibilityChildren 里摘掉、但仍持有焦点的输入框。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, check, failures, skips, sleep, ROOT } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

const SRC = join(ROOT, "test/fixture/sections.swift");
const BIN = join(ROOT, "bin", "aom-sections");
if (!(existsSync(BIN) && statSync(BIN).mtimeMs >= statSync(SRC).mtimeMs)) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${BIN}" "${SRC}"`, {
    stdio: "inherit",
  });
}
reapOrphans(["aom-sections"]);

let fixture = null;
let client = null;
function finish(code) {
  try { fixture?.kill(); } catch {}
  try { client?.kill(); } catch {}
  process.exit(code);
}
process.on("uncaughtException", (e) => {
  console.log(`FAIL 套件自身抛了：${e && e.stack ? e.stack : e}`);
  finish(1);
});

// accessory 应用，全程不进 Dock、不抢前台
fixture = spawn(BIN, [], { stdio: ["ignore", "ignore", "inherit"] });
await sleep(1400);
check("precondition: fixture 起来了", fixture.exitCode === null, `exit=${fixture.exitCode}`);
// 按自己 spawn 的 pid 寻址，不按名字——名字在这台机器上有歧义（见 reach.mjs 上的实测）
const APP = { pid: fixture.pid };

client = startClient();
await client.rpc("initialize", { protocolVersion: "2024-11-05" });
const health = await client.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  // 这条不是「跳过一条断言」，是这台机器物理上答不了：没有辅助功能授权时，
  // 无障碍接口对任何应用都只回 kAXErrorAPIDisabled，套件里没有一条能成立。
  console.log("SKIP: 本机未授予辅助功能权限，无障碍接口整个不可用");
  finish(0);
}

const rw = await client.toolErr("desktop_read_window", {
  ...APP, max_nodes: 500, hit_test: true, timeout_ms: 15000,
});
check("read_window 读到了这扇窗", !rw.error, rw.error);
const flat = [];
(function walk(n) { if (!n) return; flat.push(n); (n.children || []).forEach(walk); })(rw.ok?.tree);

// ── 一、AXSections：section 对象是真元素，走进树里，并且**有 path** ─────────
const sectionRoot = flat.find((n) => n.name === "SectionRoot");
check(
  "AXSections 里的 section 对象进了树（不是被 stringify 掉的一串字）",
  !!sectionRoot,
  flat.map((n) => `${n.role}:${n.name ?? ""}`).join(" | ").slice(0, 300)
);
check(
  "…而且它有 path：是走查走到的，不是命中测试捡回来的",
  typeof sectionRoot?.path === "string" && sectionRoot.path.length > 0,
  JSON.stringify(sectionRoot ?? null).slice(0, 200)
);
check(
  "…它下面那棵子树也一起进来了（section 对象不是一个空壳）",
  flat.some((n) => n.name === "Section Only Button"),
  flat.map((n) => n.name).filter(Boolean).join(",").slice(0, 200)
);

// desktop_ax 这条逃生口上，字典值同样要拆开发 ref——原来这里回的是
// "{ SectionObject = \"<AXUIElement 0x… {pid=…}>\"; … }" 这样一串没法寻址的字。
const got = await client.toolErr("desktop_ax", {
  ...APP, root: "focused", op: "get", names: ["AXSections"],
});
const secs = got.ok?.values?.AXSections?.items ?? [];
check(
  "desktop_ax op:get：AXSections 的每一条是对象，不是字符串",
  secs.length > 0 && secs.every((s) => s && typeof s === "object"),
  JSON.stringify(secs).slice(0, 300)
);
check(
  "…SectionObject 拆成了带 ref 的元素，可以直接拿去寻址",
  secs.some((s) => s.SectionObject && typeof s.SectionObject.ref === "string"),
  JSON.stringify(secs).slice(0, 300)
);
const secRef = secs.find((s) => s.SectionObject?.ref)?.SectionObject?.ref;
const viaRef = secRef
  ? await client.toolErr("desktop_ax", { ref: secRef, op: "get", names: ["AXRole", "AXDescription"] })
  : { error: "没有拿到 SectionObject 的 ref" };
check(
  "…那个 ref 真的能读回来（不是一个发出去就失效的号）",
  viaRef.ok?.values?.AXRole === "AXGroup",
  JSON.stringify(viaRef).slice(0, 200)
);

// ── 二、只有向上一条边的元素：从焦点沿 AXParent 上溯捞回来 ─────────────────
const pe = rw.ok?.parentEdgeFound ?? [];
const peFlat = [];
pe.forEach(function walk(n) { peFlat.push(n); (n.children || []).forEach(walk); });
const field = peFlat.find((n) => n.name === "ParentEdgeOnlyField");
check(
  "parentEdgeFound 捞回了只有 AXParent 一条边的那个控件",
  !!field,
  JSON.stringify(pe).slice(0, 300)
);
check(
  "…它没有出现在 tree 里（证明这条边确实是走查够不着的）",
  !flat.some((n) => n.name === "ParentEdgeOnlyField"),
  flat.map((n) => n.name).filter(Boolean).join(",").slice(0, 200)
);
check(
  "…它不带 path：从根走不到，路径就不存在，不假装有",
  !!field && field.path === undefined,
  JSON.stringify(field ?? null).slice(0, 200)
);
const fieldRead = field?.ref
  ? await client.toolErr("desktop_ax", { ref: field.ref, op: "get", names: ["AXDescription", "AXValue"] })
  : { error: "没有 ref" };
check(
  "…它的 ref 能用：读回的还是同一个控件",
  fieldRead.ok?.values?.AXDescription === "ParentEdgeOnlyField",
  JSON.stringify(fieldRead).slice(0, 200)
);

// 正常路径没有被这两条恢复弄脏：窗口原本就走得到的那个按钮还在原处
check(
  "走查本来就够得着的节点一个没少",
  flat.some((n) => n.name === "Walkable Button"),
  flat.map((n) => n.name).filter(Boolean).join(",").slice(0, 200)
);

const f = failures();
const s = skips();
console.log(f ? `\n${f} 条断言失败` : s ? `\n全部通过（${s} 条跳过）` : "\n全部通过");
finish(f > 0 ? 1 : 0);
