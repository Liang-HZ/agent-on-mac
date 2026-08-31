// Resilience & edge-case suite: crash recovery, concurrent sessions, error
// semantics, truncation, timeouts. Uses the fixture app and Calculator.
import { spawn, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, ROOT } from "./lib/client.mjs";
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
try {
  execSync("pkill -f aom-fixture");
} catch {}
const fixture = spawn(FIXTURE, [], { stdio: "ignore" });
await sleep(1500);

const c = startClient(ENV);
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const APP = { app: "aom-fixture" };
const health = await c.tool("desktop_health");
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
const health2 = await c.tool("desktop_health");
check("helper crash: auto-respawn", health2.pid !== pid1, `pid ${pid1} -> ${health2.pid}`);

// 2. refs die with the helper — stale ref after respawn is a clean error, not a misfire
const preCrash = await c.tool("desktop_find", { ...APP, query: "Plain Button" });
execSync(`kill -9 ${(await c.tool("desktop_health")).pid}`);
await sleep(300);
const staleAfterCrash = await c.toolErr("desktop_click", { ref: preCrash.elements[0].ref });
check(
  "helper crash: pre-crash ref is stale_ref error",
  /stale_ref/.test(staleAfterCrash.error || ""),
  staleAfterCrash.error
);

// 3. two concurrent MCP sessions, interleaved operations, no cross-talk
const c2 = startClient(ENV);
await c2.rpc("initialize", { protocolVersion: "2024-11-05" });
const [f1, f2] = await Promise.all([
  c.tool("desktop_find", { ...APP, query: "Fixture Checkbox" }),
  c2.tool("desktop_find", { ...APP, query: "Radio Alpha" }),
]);
const [r1, r2] = await Promise.all([
  c.tool("desktop_click", { ref: f1.elements[0].ref }),
  c2.tool("desktop_click", { ref: f2.elements[0].ref }),
]);
check(
  "concurrency: two sessions, own refs, both act",
  r1.method?.startsWith("ax_") && r2.method?.startsWith("ax_"),
  JSON.stringify([r1, r2])
);
// session A's refs never resolve in session B's helper
const crossRef = await c2.toolErr("desktop_click", { ref: "ref_9999" });
check("concurrency: no cross-session refs", /stale_ref/.test(crossRef.error || ""));
c2.kill();

// 4. truncation is capped and flagged
const trunc = await c.tool("desktop_read", { ...APP, max_elements: 5 });
check(
  "truncation: capped + flagged",
  trunc.elements.length <= 5 && trunc.stats.truncated === true,
  `${trunc.elements.length} elements`
);

// 5. wait_for timeout — clear error naming the query
const wf = await c.toolErr("desktop_wait_for", {
  ...APP,
  query: "definitely-not-present-xyz",
  timeout_ms: 1200,
});
check("wait_for: timeout names the query", /timeout.*definitely-not-present-xyz/.test(wf.error || ""), wf.error);

// 6. batch: stops on first error, reports the step index
const batch = await c.tool("desktop_batch", {
  actions: [
    { tool: "desktop_health" },
    { tool: "desktop_click", params: { ref: "ref_424242" } },
    { tool: "desktop_health" },
  ],
});
check(
  "batch: stop-on-error at step index",
  batch.stoppedAt === 1 && batch.steps.length === 2,
  JSON.stringify(batch.stoppedAt)
);

// 7. batch: hard cap
const bigBatch = await c.toolErr("desktop_batch", {
  actions: Array.from({ length: 51 }, () => ({ tool: "desktop_health" })),
});
check("batch: 50-action cap", /capped at 50/.test(bigBatch.error || ""), bigBatch.error);

// 8. acting on an app that quit mid-session
await c.tool("desktop_open", { app: "Calculator" });
await c.tool("desktop_wait_for", { app: "Calculator", query: "clear", timeout_ms: 8000 });
const calcRef = await c.tool("desktop_find", { app: "Calculator", query: "seven" });
await c.tool("desktop_quit", { app: "Calculator" });
await sleep(1000);
const afterQuit = await c.toolErr("desktop_click", { ref: calcRef.elements[0].ref });
check("app quit mid-session: clean error", !!afterQuit.error, afterQuit.error);

// 9. unknown app / bad params
const noApp = await c.toolErr("desktop_type", { app: "NoSuchAppXYZ", text: "x" });
check("unknown app: clean error", /no running application/.test(noApp.error || ""));
const badKey = await c.toolErr("desktop_key", { ...APP, key: "cmd+notakey" });
check("unknown key: lists known keys", /unknown key/.test(badKey.error || ""));

// 10. set_value on a valueless element — impossible, must say what to do instead
// (NSButton's AXValue is actually writable, so use the custom drag pad view)
const pad2 = await c.tool("desktop_find", { ...APP, query: "DragPad" });
const sv = await c.toolErr("desktop_set_value", { ref: pad2.elements[0].ref, value: "x" });
check(
  "set_value silent-ignore detected: guides fallback",
  /click \+ type/.test(sv.error || ""),
  sv.error || JSON.stringify(sv.ok)
);

// 11. interference: a coordinate op aimed at a spot another app's window covers
// must be REFUSED, not performed on that window. This is the "stray side-by-side
// Claude window" bug: detection existed, but the events were posted anyway and the
// drag tore a tab out of the user's own app.
const others = (await c.tool("desktop_apps")).apps.filter(
  (a) => a.bundleId && a.bundleId !== "com.apple.finder" && !/aom-fixture/.test(a.name || "")
);
let covered = null;
for (const o of others) {
  const w = await c.toolErr("desktop_windows", { pid: o.pid });
  const big = w.ok?.windows?.find((x) => x.frame && x.frame[2] > 400 && x.frame[3] > 300 && !x.minimized);
  if (big) {
    covered = [big.frame[0] + Math.floor(big.frame[2] / 2), big.frame[1] + Math.floor(big.frame[3] / 2)];
    break;
  }
}
if (covered) {
  const refused = await c.toolErr("desktop_drag", {
    ...APP, from_x: covered[0], from_y: covered[1], to_x: covered[0] + 250, to_y: covered[1] + 40,
  });
  check(
    "interference: refuses to act on another app's window",
    /interference_aborted/.test(refused.error || ""),
    refused.error || JSON.stringify(refused.ok)
  );
} else {
  console.log("SKIP interference test — no other window large enough to cover a point");
}

// 12. screenshot without Screen Recording — degrades with guidance, never hangs
if (!health.screenCapture) {
  const shot = await c.toolErr("desktop_screenshot", APP);
  check("screenshot: clean degradation", /screen_recording_not_granted/.test(shot.error || ""));
} else {
  const shot = await c.tool("desktop_screenshot", APP);
  check("screenshot: works with permission", shot.width > 0);
}

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} FAILED` : "\nall green");
process.exit(failures() ? 1 : 0);
