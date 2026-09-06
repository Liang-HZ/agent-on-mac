// L1 primitives: desktop_query / desktop_do / desktop_ax.
//
// The regression that produced them: WeCom's conversation list is 99 AXRows, and
// the old role allow-list emitted the TABLE ("rows: 99") and nothing inside it —
// so the AX select-row path that cmdDo has always had could never be reached, and
// the only way to open a chat was a synthetic click, which needs the window
// visible and the user's pointer idle. Every assertion here is a piece of that:
// rows are addressable, selecting one is an AX write, and none of it takes focus.
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, skips, ROOT } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}
reapOrphans(["aom-fixture"]);
const fixture = spawn(FIXTURE, [], { stdio: "ignore", detached: false });
await sleep(1500);

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
// 按**自己 spawn 的 pid** 寻址，不按名字：`aom-fixture` 在这台机器上有歧义（几个 agent
// 会话、几份检出、实验脚本各有一个实例），名字解析拿到的是进程表先给出来的那一个。
// 和「按名字 pkill」「按名字寻址 axd」是同一类错，见 test/fixture/README.md 的命名规矩。
const APP = { pid: fixture.pid };
/// The client throws on an error result; these assertions are ABOUT the error.
const fails = async (body) => {
  try {
    const r = await body();
    return `no error — got ${JSON.stringify(r).slice(0, 120)}`;
  } catch (e) {
    return String(e.message);
  }
};

const health = await c.tool("desktop_app", { op: "status" });
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}
const frontBefore = (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name;
const status = async () => {
  const q = await c.tool("desktop_query", { ...APP, filter: { actionable: false, text: "status:" } });
  const hit = (q.texts || []).find((t) => t.startsWith("status:"));
  if (hit) return hit;
  const n = (q.nodes || []).map((x) => x.text || x.value || x.name || "").find((t) => t.startsWith("status:"));
  return n || "";
};

// ── the rows exist and carry refs ────────────────────────────────────────────
const q = await c.tool("desktop_query", APP);
const rows = (q.nodes || []).filter((n) => /Row-/.test(n.text || n.value || ""));
check("query emits table rows as nodes", rows.length === 5, `got ${rows.length}`);
check(
  "each row carries its label folded in",
  rows.every((r) => /Row-(Alpha|Beta|Gamma|Delta|Epsilon)/.test(r.text || r.value || "")),
  JSON.stringify(rows[0] || {})
);
check("rows are addressable", rows.every((r) => /^ref_\d+$/.test(r.ref)));

// ── selecting a row is an AX write, not a click ──────────────────────────────
const gamma = rows.find((r) => /Gamma/.test(r.text || r.value || ""));
const sel = await c.tool("desktop_do", { ref: gamma.ref, select: true });
await sleep(300);
check("do{select} reports the AX channel", sel.method === "ax", JSON.stringify(sel));
check("do{select} selected the row", (await status()) === "status: table:row2", await status());
const frontAfter = (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name;
check("do never takes the foreground", frontAfter === frontBefore, `${frontBefore} -> ${frontAfter}`);

// ── refs bind durably ────────────────────────────────────────────────────────
const q2 = await c.tool("desktop_query", APP);
const gamma2 = (q2.nodes || []).find((n) => /Gamma/.test(n.text || n.value || ""));
check("the same element keeps the same ref across queries", gamma2?.ref === gamma.ref,
  `${gamma.ref} vs ${gamma2?.ref}`);
const reuse = await c.tool("desktop_do", { ref: gamma.ref, select: true });
check("a ref from an older query still works", reuse.ok === true, JSON.stringify(reuse));

// ── container scoping ────────────────────────────────────────────────────────
check("containers name the big subtrees", (q.containers || []).some((x) => x.role === "AXTable"),
  JSON.stringify(q.containers));
// Which table? The one holding the row we already have — asked through the escape
// hatch, because "the first AXTable" is exactly the kind of guess that breaks the
// day a second list appears.
const table = { ref: (await c.tool("desktop_ax", { ref: gamma.ref, op: "parent" })).parent?.ref };
check("ax{parent} walks back up to the container", !!table.ref, JSON.stringify(table));
if (table.ref) {
  const scoped = await c.tool("desktop_query", { ...APP, container: table.ref });
  check("container scopes the walk", scoped.scopedTo === table.ref);
  check(
    "scoped query returns that container's rows only",
    (scoped.nodes || []).filter((n) => /Row-/.test(n.text || "")).length === 5 &&
      !(scoped.nodes || []).some((n) => n.role === "AXSlider" || /Long-/.test(n.text || "")),
    `${(scoped.nodes || []).length} nodes`
  );
}
const bogus = await fails(() => c.tool("desktop_query", { ...APP, container: "ref_999999" }));
check(
  "an unknown container errors instead of silently reading everything",
  /stale_ref/.test(bogus),
  bogus
);

// ── budget: one container cannot eat the result ──────────────────────────────
const capped = await c.tool("desktop_query", { ...APP, max_per_container: 2 });
const cappedRows = (capped.nodes || []).filter((n) => /Row-/.test(n.text || "")).length;
check("per-container quota holds", cappedRows <= 2, `${cappedRows} rows`);
check(
  "elided nodes are reported, not silently dropped",
  capped.elided > 0 && /container/.test(capped.hint || ""),
  JSON.stringify({ elided: capped.elided, hint: capped.hint })
);

// ── escape hatch ─────────────────────────────────────────────────────────────
const attrs = await c.tool("desktop_ax", { ref: gamma.ref, op: "attributes" });
check(
  "ax{attributes} reports AXSelected as writable — the fact the node policy runs on",
  (attrs.attributes || []).some((a) => a.name === "AXSelected" && a.settable === true),
  JSON.stringify(attrs.attributes || []).slice(0, 200)
);
if (table.ref) {
  const kids = await c.tool("desktop_ax", { ref: table.ref, op: "children" });
  const rowKids = (kids.children || []).filter((k) => k.role === "AXRow").length;
  check("ax{children} reaches what the policy folded away", rowKids === 5, JSON.stringify(kids).slice(0, 160));
}
const got = await c.tool("desktop_ax", { ref: gamma.ref, op: "get", names: ["AXRole", "AXSelected"] });
check("ax{get} returns raw attribute values", got.values?.AXRole === "AXRow", JSON.stringify(got));

// ── failures name the other channel instead of falling into it ───────────────
const noAction = await fails(() => c.tool("desktop_do", { ref: table.ref, action: "Press" }));
check(
  "a failed AX action says what the element accepts and names desktop_pointer",
  /ax_action_failed/.test(noAction) && /desktop_pointer/.test(noAction),
  noAction.slice(0, 200)
);

// ── text entry through the AX channel ────────────────────────────────────────
const fieldNode = (await c.tool("desktop_query", { ...APP, filter: { roles: ["TextField"] } }))
  .nodes?.find((n) => n.editable);
check("a text field is recognised by its writable value, not its role name", !!fieldNode,
  JSON.stringify((q.nodes || []).filter((n) => n.role === "AXTextField")).slice(0, 200));
if (fieldNode) {
  const focused = await c.tool("desktop_do", { ref: fieldNode.ref, focus: true });
  check("do{focus} focuses without a click", focused.ok === true, JSON.stringify(focused));
  await c.tool("desktop_input", { ...APP, text: "primitive" });
  await sleep(300);
  const after = await c.tool("desktop_query", { ...APP, filter: { roles: ["TextField"] } });
  check(
    "typing lands in the focused field",
    (after.nodes || []).some((n) => n.value === "primitive"),
    JSON.stringify((after.nodes || []).map((n) => n.value))
  );
}

// ── the two channels disagree about visibility, and that is the point ────────
// A list whose content is taller than its box reports the frame of ALL its rows:
// the rows past the fold have a frame, and no pixel. Pointing at them is
// impossible; acting on them through accessibility is not.
const longRows = (
  await c.tool("desktop_query", { ...APP, filter: { text: "Long-" }, fields: "frames", max: 300 })
).nodes || [];
const below = longRows.find((n) => n.offscreen);
check("nodes scrolled past the fold are marked offscreen, not dropped", !!below,
  `${longRows.length} rows, ${longRows.filter((n) => n.offscreen).length} offscreen`);
if (below) {
  const pointed = await fails(() => c.tool("desktop_pointer", { ...APP, ref: below.ref }));
  check(
    "pointer refuses an offscreen node instead of clicking where it would be",
    /offscreen/.test(pointed) && /ScrollToVisible/.test(pointed),
    pointed.slice(0, 160)
  );
  const acted = await c.tool("desktop_do", { ref: below.ref, select: true });
  await sleep(300);
  check("…while the AX channel acts on it regardless of visibility", acted.ok === true,
    JSON.stringify(acted));
  check("…and the app really did select it", /^status: long:row/.test(await status()), await status());
}
const onScreen = longRows.find((n) => n.visible);
check(
  "a node's visible rect is its frame clipped to the window, never the raw frame",
  !!onScreen && onScreen.visible[3] <= onScreen.frame[3],
  JSON.stringify({ frame: onScreen?.frame, visible: onScreen?.visible })
);

// ── a malformed step reference is a typo, not a literal ──────────────────────
const badTemplate = await fails(() =>
  c.tool("desktop_batch", {
    actions: [
      { tool: "desktop_query", params: APP },
      { tool: "desktop_input", params: { ...APP, text: "prefix $0.nodes[0].ref suffix" } },
    ],
  })
);
check(
  "a half-written step reference errors before anything runs",
  /looks like a step reference/.test(badTemplate),
  badTemplate.slice(0, 160)
);

const frontEnd = (await c.tool("desktop_app", { op: "list" })).apps.find((a) => a.frontmost)?.name;
check("the user's frontmost app is untouched by the whole suite", frontEnd === frontBefore,
  `${frontBefore} -> ${frontEnd}`);

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
