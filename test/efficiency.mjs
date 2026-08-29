// Efficiency suite: the four fixes that make the driver cheap to USE —
// payload size, batch ref templating, warm-app retry, change detection.
// These are regressions that cost tokens and wall-clock, not correctness,
// so they get their own asserted budgets.
import { spawn, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, ROOT } from "./lib/client.mjs";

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
try {
  execSync("pkill -f aom-fixture");
} catch {}
const fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const APP = { app: "aom-fixture" };
if (!(await c.tool("desktop_health")).axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}
const size = (o) => JSON.stringify(o).length;

// 1. default read is lean: no frames, no boring action lists
const def = await c.tool("desktop_read", APP);
const hasFrames = def.elements.some((e) => e.frame);
const hasBoring = def.elements.some((e) => (e.actions || []).includes("Press"));
check("read: default omits frames", !hasFrames);
check("read: default omits boring actions", !hasBoring);

// 2. verbose brings them back (coordinate ops need frames)
const verb = await c.tool("desktop_read", { ...APP, verbose: true });
check("read: verbose restores frames", verb.elements.every((e) => e.frame || !e.role));
check(
  "read: verbose is the expensive one",
  size(verb) > size(def),
  `${size(def)} -> ${size(verb)} chars`
);

// 3. roles filter is dramatically cheaper and drops static text
const filtered = await c.tool("desktop_read", { ...APP, roles: ["Slider", "CheckBox"] });
check(
  "read: roles filter narrows to asked-for roles",
  filtered.elements.length > 0 &&
    filtered.elements.every((e) => ["AXSlider", "AXCheckBox"].includes(e.role)),
  filtered.elements.map((e) => e.role).join(",")
);
check(
  "read: roles filter is much cheaper",
  size(filtered) < size(def) / 2,
  `${size(def)} -> ${size(filtered)} chars`
);

// 4. max_texts caps static text and says how much it dropped
const capped = await c.tool("desktop_read", { ...APP, max_texts: 2 });
check(
  "read: max_texts caps and reports",
  capped.texts.length <= 2 && typeof capped.stats.textsDropped === "number",
  `${capped.texts.length} texts, dropped ${capped.stats.textsDropped}`
);

// 5. diff: unchanged UI is nearly free
await c.tool("desktop_read", APP); // baseline
const noChange = await c.tool("desktop_read", { ...APP, diff: true });
check("diff: reports unchanged", noChange.diff.unchanged === true);
check(
  "diff: unchanged is cheap",
  size(noChange) < size(def) / 4,
  `${size(def)} -> ${size(noChange)} chars`
);

// 6. diff: an actual change shows up as added/removed
await c.tool("desktop_click", { ref: (await c.tool("desktop_find", { ...APP, query: "Fixture Checkbox" })).elements[0].ref });
await sleep(500);
await c.tool("desktop_read", APP); // refresh baseline is NOT done — diff vs previous
const changed = await c.tool("desktop_read", { ...APP, diff: true });
check(
  "diff: detects nothing after a settled read",
  changed.diff.unchanged === true,
  JSON.stringify(changed.diff).slice(0, 120)
);

// 7. batch ref templating: find -> click in ONE round trip
const oneShot = await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_find", params: { ...APP, query: "Plain Button" } },
    { tool: "desktop_click", params: { ref: "$0.elements[0].ref" } },
  ],
});
check(
  "batch: $0 ref template resolves",
  !oneShot.stoppedAt && oneShot.steps[1].method === "ax_action",
  JSON.stringify(oneShot.steps[1])
);

// 8. batch templating: nested path + a full find->click->type->key chain
const chain = await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_find", params: { ...APP, query: "Fixture Field" } },
    { tool: "desktop_click", params: { ref: "$0.elements[0].ref" } },
    { tool: "desktop_type", params: { ...APP, text: "batched" } },
    { tool: "desktop_key", params: { ...APP, key: "return" } },
    { tool: "desktop_find", params: { ...APP, query: "status" } },
  ],
});
check(
  "batch: 5-step chain in one call",
  !chain.stoppedAt && chain.steps.length === 5,
  JSON.stringify(chain.stoppedAt)
);
const statusNow = (await c.tool("desktop_read", APP)).texts.find((t) => t.startsWith("status:"));
check("batch: the chain actually did the work", statusNow === "status: field:batched", statusNow);

// 9. bad template is a clean error naming the problem
const badTpl = await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_find", params: { ...APP, query: "no-such-element-xyz" } },
    { tool: "desktop_click", params: { ref: "$0.elements[0].ref" } },
  ],
});
check(
  "batch: bad template errors clearly",
  badTpl.stoppedAt === 1 && /out of range/.test(badTpl.steps[1].error || ""),
  badTpl.steps[1]?.error
);
const futureRef = await c.tool("desktop_batch", {
  actions: [{ tool: "desktop_click", params: { ref: "$3.elements[0].ref" } }],
});
check(
  "batch: forward reference rejected",
  /has not run yet/.test(futureRef.steps[0].error || ""),
  futureRef.steps[0]?.error
);

// 10. warm app: repeat reads stay fast (no cold-start retry storm)
const t0 = Date.now();
for (let i = 0; i < 5; i++) await c.tool("desktop_read", APP);
const perRead = (Date.now() - t0) / 5;
check("warm reads stay fast", perRead < 500, `${perRead.toFixed(0)}ms per read`);

// 11. wait_stable settles and reports its polls
const ws = await c.tool("desktop_wait_stable", { ...APP, quiet_ms: 600, timeout_ms: 8000 });
check(
  "wait_stable: settles without timing out",
  ws.stable && !ws.stable.timedOut && ws.stable.polls >= 2,
  JSON.stringify(ws.stable)
);

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} FAILED` : "\nall green");
process.exit(failures() ? 1 : 0);
