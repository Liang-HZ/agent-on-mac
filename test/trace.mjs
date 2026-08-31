// Trace suite — the action trace exists to answer "where did we get to" after a
// crash or a context compaction, and it writes to disk. So the assertions are
// about two things: does it actually record enough to resume from, and does it
// never write something the user would not want on disk.
import { spawn, execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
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
if (!(await c.tool("desktop_app", { op: "status" })).axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}

const SECRET = "correct-horse-battery-staple-9271";

// ---- produce a mixed run: successes, a secret, and a failure
const f = await c.tool("desktop_query", { filter: { text: "Fixture Field" }, ...APP });
await c.tool("desktop_do", { ref: f.nodes[0].ref });
await c.tool("desktop_input", { ...APP, text: SECRET });
await c.tool("desktop_do", { ref: f.nodes[0].ref, value: SECRET });
await c.toolErr("desktop_do", { ref: "ref_777777" }); // fails on purpose

const t = await c.tool("desktop_trace", { limit: 20 });
check("trace: records every call", t.totalSteps >= 5, `${t.totalSteps} steps`);
check("trace: names the failed step", t.failedSteps?.includes(t.lastFailedStep), JSON.stringify(t.failedSteps));
check("trace: writes a session file", !!t.file && existsSync(t.file), t.file);

// context is the desktop equivalent of "which page" — the evidence for the
// number-one failure mode (acting while the user has another window in front)
const typed = t.steps.find((s) => s.tool === "desktop_input");
check("trace: records the driven app", typed?.app === "aom-fixture", typed?.app);
check("trace: records who was in front", typeof typed?.frontmost === "string", typed?.frontmost);

// ---- secrets: masked in the response AND absent from disk
check(
  "trace: input text is masked in the response",
  typeof typed?.args?.text === "string" && /打码/.test(typed.args.text) && !typed.args.text.includes(SECRET),
  JSON.stringify(typed?.args)
);
const setv = t.steps.find((s) => s.tool === "desktop_do" && s.args?.value !== undefined);
check(
  "trace: do{value} content is masked too",
  typeof setv?.args?.value === "string" && !setv.args.value.includes(SECRET),
  JSON.stringify(setv?.args)
);
const diskClean = !readFileSync(t.file, "utf8").includes(SECRET);
check("trace: the secret never reaches disk", diskClean, diskClean ? "clean" : "PLAINTEXT ON DISK");
// a later read echoes the field value back — the result path must be scrubbed too
await c.tool("desktop_query", APP);
const t2 = await c.tool("desktop_trace", { limit: 20 });
check(
  "trace: echoed-back secret is scrubbed from results",
  !JSON.stringify(t2).includes(SECRET) && !readFileSync(t.file, "utf8").includes(SECRET)
);

// ---- detail view and failure filter
const detail = await c.tool("desktop_trace", { step: t.lastFailedStep });
check("trace: step detail carries the error", /stale_ref/.test(JSON.stringify(detail.step?.error)), JSON.stringify(detail.step?.error)?.slice(0, 80));
const onlyFailed = await c.tool("desktop_trace", { onlyFailed: true });
check(
  "trace: onlyFailed narrows to failures",
  onlyFailed.steps.length > 0 && onlyFailed.steps.every((s) => s.ok === false),
  `${onlyFailed.steps.length} failed`
);

// ---- the anti-replay warning must be on every response; the whole point is
// that a model reading step numbers must not "resume from step N" blindly
check("trace: every view carries the no-replay caution", !!t.caution && !!detail.caution && !!onlyFailed.caution);

// ---- cross-session recovery: a NEW server process can read this session's file
const c2 = startClient();
await c2.rpc("initialize", { protocolVersion: "2024-11-05" });
const listed = await c2.tool("desktop_trace", { list: true });
check("trace: earlier sessions are listable", listed.files.length >= 1, `${listed.files.length} files`);
const name = listed.files.find((x) => t.file.endsWith(x.name || ""))?.name || listed.files[0].name;
const reread = await c2.tool("desktop_trace", { session: name });
check("trace: an earlier session reads back from disk", (reread.steps?.length || 0) > 0, `${reread.steps?.length} steps`);
check("trace: reread is also scrubbed", !JSON.stringify(reread).includes(SECRET));

// ---- path traversal: `session` can come from text read off an app's UI
for (const evil of ["../../.claude.json", "/etc/passwd", "../../../.ssh/id_rsa"]) {
  const r = await c2.toolErr("desktop_trace", { session: evil });
  check(`trace: refuses traversal ${evil}`, !!r.error && /没找到会话/.test(r.error), r.error?.slice(0, 50));
}
c2.kill();

// ---- opt out entirely
const c3 = startClient({ AGENT_ON_MAC_TRACE: "off" });
await c3.rpc("initialize", { protocolVersion: "2024-11-05" });
await c3.tool("desktop_app", { op: "list" });
const off = await c3.tool("desktop_trace", {});
check("trace: AGENT_ON_MAC_TRACE=off disables it", off.enabled === false, JSON.stringify(off).slice(0, 80));
c3.kill();

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} FAILED` : "\nall green");
process.exit(failures() ? 1 : 0);
