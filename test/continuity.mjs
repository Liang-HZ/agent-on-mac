// Does anything survive the MCP server being restarted?
//
// Clients spawn and reap MCP servers on demand — the sibling project measured a
// session id changing THREE times inside one multi-step task. Everything this
// project holds lives in the helper, and the helper dies with the server, so the
// question is not academic: it decides whether "the user pressed 接管" is a
// promise or a suggestion.
//
// Two properties, both asserted against a real restart:
//   1. a user's takeover survives it — otherwise the pause the user was shown
//      silently stops being true, and the agent resumes driving with the scrim
//      and the button gone, so nothing on screen says it lapsed
//   2. the session identity survives it — without that the helper cannot tell its
//      own locks from a stranger's, and the panel fills with orphan groups
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, check, failures, sleep, ROOT } from "./lib/client.mjs";

let skipped = 0;
const skip = (why) => {
  skipped++;
  console.log(`SKIP ${why}`);
};
function ensureBuilt(binName, srcRel) {
  const bin = join(ROOT, "bin", binName);
  const src = join(ROOT, srcRel);
  if (!(existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs)) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${src}"`, {
      stdio: "inherit",
    });
  }
  return bin;
}
const FIXTURE = ensureBuilt("aom-fixture", "test/fixture/FixtureApp.swift");
const MENUBAR = ensureBuilt("aom-menubar", "test/fixture/menubar.swift");
const STATE = join(process.env.TMPDIR || "/tmp", `aom-continuity-${process.pid}`);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);
const ENV = { AGENT_ON_MAC_STATE_DIR: STATE };

try {
  execSync("pkill -f aom-fixture");
} catch {}
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  // Accessory by default, so a --bg run never takes the machine from the user.
  // On a FULL run we spawn it REGULAR instead, because the overlay assertion below
  // needs a window that actually reports as frontmost — an accessory app never
  // does, so with accessory that check could only ever skip, and a check that can
  // only skip is a check that has been quietly deleted.
  env: {
    ...process.env,
    ...(process.env.AGENT_ON_MAC_TEST_FOREGROUND === "1"
      ? { AOM_FIXTURE_REGULAR: "1" }
      : {}),
  },
});
await sleep(1600);

const hello = (client) =>
  client.rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" },
  });
// OUR helper's pid from our own client — never pgrep, which grabs whichever
// helper on the machine started first (see takeover.mjs for the incident).
const helperPid = async (client) => (await client.tool("desktop_app", { op: "status" })).pid;

// ---- a task is running, and the user pauses it ----
let c = startClient(ENV);
await hello(c);
await c.tool("desktop_session", { op: "label", label: "长任务" });
await c.tool("desktop_session", { op: "hold", app: "aom-fixture", keyboard: true });
await sleep(1200);
const sidBefore = (await c.tool("desktop_session", { op: "status" })).me?.session;
execSync(`"${MENUBAR}" press ${await helperPid(c)} "aom-fixture" "接管"`);
await sleep(900);
check(
  "precondition: the user's takeover is in force",
  (await c.tool("desktop_session", { op: "status" })).locks?.[0]?.mode === "user"
);
const blockedBefore = await c.toolErr("desktop_input", { app: "aom-fixture", text: "nope" });
check(
  "precondition: the agent is refused while paused",
  /takeover_by_user/.test(blockedBefore.error || "")
);

// ---- the client reaps the idle server and starts a fresh one ----
c.kill();
await sleep(1800);
c = startClient(ENV);
await hello(c);
await sleep(2800); // identity is probed just after the handshake; restore rides on it

let view = await c.tool("desktop_session", { op: "status" });
check(
  "the session keeps its identity across a server restart",
  !!sidBefore && view.me?.session === sidBefore,
  `before=${sidBefore} after=${view.me?.session}`
);
check(
  "the lock is still there after a server restart",
  (view.locks || []).some((l) => /fixture/i.test(l.name)),
  JSON.stringify(view.locks)
);
check(
  "the user's takeover is still in force after a server restart",
  (view.locks || []).find((l) => /fixture/i.test(l.name))?.mode === "user",
  JSON.stringify(view.locks)
);
const blockedAfter = await c.toolErr("desktop_input", { app: "aom-fixture", text: "LANDED" });
check(
  "the agent is STILL refused after a server restart",
  /takeover_by_user/.test(blockedAfter.error || ""),
  JSON.stringify(blockedAfter).slice(0, 140)
);
// The promise is visual too: a pause with no scrim and no button is one the user
// can neither see nor revoke. The overlay is only drawn once the target's window
// resolves through AX, which needs the app to be in front — and this suite runs an
// ACCESSORY fixture precisely so it never takes the machine from the user.
//
// So this one assertion is the exception: on a FULL run (scripts/test.sh sets
// AGENT_ON_MAC_TEST_FOREGROUND) we briefly bring the fixture forward to check it,
// then hand focus straight back. On a --bg run it skips. That keeps the check from
// being silently lost — which is what "0 failures" would have quietly meant if it
// simply always skipped now.
if (process.env.AGENT_ON_MAC_TEST_FOREGROUND === "1") {
  const before = ((await c.tool("desktop_app", { op: "list" })).apps || []).find((a) => a.frontmost)?.name;
  await c.toolErr("desktop_app", { op: "activate", app: "aom-fixture" });
  await sleep(900);
  view = await c.tool("desktop_session", { op: "status" });
  if (before) {
    await c.toolErr("desktop_app", { op: "activate", app: before });
    await sleep(600);
  }
}
if (view.locks?.[0]?.frontmost) {
  check(
    "the overlay is back on screen, so the user can still see and revoke it",
    Array.isArray(view.locks[0].chip) && Array.isArray(view.locks[0].scrim),
    JSON.stringify(view.locks[0])
  );
} else {
  skip(
    "overlay-redrawn assertion — the fixture is not in front, so its window does not " +
      "resolve and the overlay cannot be drawn either way"
  );
}

await c.toolErr("desktop_session", { op: "release", app: "aom-fixture" });
c.kill();
fixture.kill();
execSync(`rm -rf "${STATE}"`);
await sleep(400);
console.log(`\n${failures()} failure(s), ${skipped} skipped`);
process.exit(failures() > 0 ? 1 : 0);
