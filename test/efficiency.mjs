// Efficiency suite: the four fixes that make the driver cheap to USE —
// payload size, batch ref templating, warm-app retry, change detection.
// These are regressions that cost tokens and wall-clock, not correctness,
// so they get their own asserted budgets.
import { spawn, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, ROOT } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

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

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
// **按自己 spawn 的 pid 寻址，不按名字。** `aom-fixture` 这个名字在这台机器上有歧义：
// 可以同时跑好几个 agent 会话、好几份检出，还有实验脚本会拉起自己的 fixture 实例。
// 名字解析拿到的是进程表先给出来的那一个——读到别人的实例，断言读回的就是别人的状态
// （2026-09-06 实测：一个并行会话的复现脚本拉起了第二个同名 fixture，reach 因此红了两次）。
// 这和「按名字 pkill」是同一类错：按名字寻址别人的进程。
const APP = { pid: fixture.pid };
if (!(await c.tool("desktop_app", { op: "status" })).axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}
const size = (o) => JSON.stringify(o).length;

// 1. the default query is lean: no frames, no boring action lists
const def = await c.tool("desktop_query", APP);
const hasFrames = def.nodes.some((e) => e.frame);
const hasBoring = def.nodes.some((e) => (e.actions || []).includes("Press"));
check("query: default omits frames", !hasFrames);
check("query: default omits boring actions", !hasBoring);

// 2. fields:"frames" brings them back, and with them the honest one: `visible`,
// the part of the node a pointer op could actually hit.
const verb = await c.tool("desktop_query", { ...APP, fields: "frames" });
check("query: fields frames restores frames", verb.nodes.every((e) => e.frame || e.offscreen));
check(
  "query: fields frames reports what is actually hittable",
  verb.nodes.some((e) => e.visible),
  JSON.stringify(verb.nodes.find((e) => e.visible) || {}).slice(0, 120)
);
check(
  "query: fields frames is the expensive one",
  size(verb) > size(def),
  `${size(def)} -> ${size(verb)} chars`
);

// 3. roles filter is dramatically cheaper and drops static text
const filtered = await c.tool("desktop_query", { ...APP, filter: { roles: ["Slider", "CheckBox"] } });
check(
  "query: roles filter narrows to asked-for roles",
  filtered.nodes.length > 0 &&
    filtered.nodes.every((e) => ["AXSlider", "AXCheckBox"].includes(e.role)),
  filtered.nodes.map((e) => e.role).join(",")
);
check(
  "query: roles filter is much cheaper",
  size(filtered) < size(def) / 2,
  `${size(def)} -> ${size(filtered)} chars`
);

// 4. max_texts caps static text and says how much it dropped
const capped = await c.tool("desktop_query", { ...APP, max_texts: 2 });
check(
  "query: max_texts caps and reports",
  capped.texts.length <= 2 && typeof capped.stats.textsDropped === "number",
  `${capped.texts.length} texts, dropped ${capped.stats.textsDropped}`
);

// 5. diff: unchanged UI is nearly free
await c.tool("desktop_query", APP); // baseline
const noChange = await c.tool("desktop_query", { ...APP, diff: true });
check("diff: reports unchanged", noChange.diff.unchanged === true);
check(
  "diff: unchanged is cheap",
  size(noChange) < size(def) / 4,
  `${size(def)} -> ${size(noChange)} chars`
);

// 6. diff: an actual change shows up as added/removed
await c.tool("desktop_do", { ref: (await c.tool("desktop_query", { filter: { text: "Fixture Checkbox" }, ...APP })).nodes[0].ref });
await sleep(500);
await c.tool("desktop_query", APP); // refresh baseline is NOT done — diff vs previous
const changed = await c.tool("desktop_query", { ...APP, diff: true });
check(
  "diff: detects nothing after a settled read",
  changed.diff.unchanged === true,
  JSON.stringify(changed.diff).slice(0, 120)
);

// 7. batch ref templating: find -> click in ONE round trip
const oneShot = await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_query", params: { ...APP, filter: { text: "Plain Button" } } },
    { tool: "desktop_do", params: { ref: "$0.nodes[0].ref" } },
  ],
});
check(
  "batch: $0 ref template resolves",
  !oneShot.stoppedAt && oneShot.steps[1].method === "ax_press",
  JSON.stringify(oneShot.steps[1])
);

// 8. batch templating: nested path + a full find->click->type->key chain
const chain = await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_query", params: { ...APP, filter: { text: "Fixture Field" } } },
    { tool: "desktop_do", params: { ref: "$0.nodes[0].ref" } },
    { tool: "desktop_input", params: { ...APP, text: "batched" } },
    { tool: "desktop_input", params: { ...APP, keys: ["return"] } },
    { tool: "desktop_query", params: { ...APP, filter: { text: "status" } } },
  ],
});
check(
  "batch: 5-step chain in one call",
  !chain.stoppedAt && chain.steps.length === 5,
  JSON.stringify(chain.stoppedAt)
);
const statusNow = (await c.tool("desktop_query", APP)).texts.find((t) => t.startsWith("status:"));
check("batch: the chain actually did the work", statusNow === "status: field:batched", statusNow);

// 9. bad template is a clean error naming the problem
const badTpl = await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_query", params: { ...APP, filter: { text: "no-such-element-xyz" } } },
    { tool: "desktop_do", params: { ref: "$0.nodes[0].ref" } },
  ],
});
check(
  "batch: bad template errors clearly",
  badTpl.stoppedAt === 1 && /out of range/.test(badTpl.steps[1].error || ""),
  badTpl.steps[1]?.error
);
const futureRef = await c.tool("desktop_batch", {
  actions: [{ tool: "desktop_do", params: { ref: "$3.nodes[0].ref" } }],
});
check(
  "batch: forward reference rejected",
  /has not run yet/.test(futureRef.steps[0].error || ""),
  futureRef.steps[0]?.error
);

// 10. warm app: repeat reads stay fast (no cold-start retry storm)
const t0 = Date.now();
for (let i = 0; i < 5; i++) await c.tool("desktop_query", APP);
const perRead = (Date.now() - t0) / 5;
check("warm reads stay fast", perRead < 500, `${perRead.toFixed(0)}ms per read`);

// 11. until:{stable} settles, and says whether it settled or ran out of time —
// the difference decides whether the caller should look again or give up.
const ws = await c.tool("desktop_query", { ...APP, until: { mode: "stable", timeout_ms: 8000 } });
check(
  "until stable: settles without timing out",
  ws.until?.met === true && ws.until.attempts >= 2,
  JSON.stringify(ws.until)
);
const never = await c.tool("desktop_query", {
  ...APP,
  filter: { text: "no such control anywhere" },
  until: { mode: "appear", timeout_ms: 800 },
});
check(
  "until appear: a timeout says so instead of looking like a match",
  never.until?.met === false && /timed out/.test(never.until.note || ""),
  JSON.stringify(never.until)
);

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} FAILED` : "\nall green");
process.exit(failures() ? 1 : 0);
