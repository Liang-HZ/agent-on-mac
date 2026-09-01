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

// 开跑先说一声要等多久。这个套件前 ~10 秒零输出（spawn fixture、握手、hold、
// 菜单栏按键全是静默等待），2026-09-01 晚上有人在第 10 秒把它当卡死打断了，
// 留下一个空输出文件，被读成「立马失败」。一行心跳，让人等得起。
console.log("启动：spawn fixture → 握手 → hold → 菜单栏按「接管」，全程约 30 秒，前段安静是正常的");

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
// 杀旧 server、起新的、等身份恢复，这里有 ~6 秒静默，先打个招呼。
console.log("—— 重启 MCP server，验证接管与身份延续（约 6 秒静默）…");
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
//
// 这一段会**偶发地**走到下面的 skip（实测 7 次里 1 次）。根因未知，所以这里不猜着
// 改行为——只把现场记全。一条"只能跳过的检查等于被悄悄删掉的检查"的断言，自己偶发
// 变成了那样，而事后什么线索都不留，是这套件里最不该有的形状。
//
// 记三样，缺一样就定不了案：activate 到底成没成（原来被 toolErr 吞掉了）、那一刻
// 前台真正是谁、以及 fixture 进程还活着吗（它可能被单实例守卫拒掉、或被人 Cmd+Q）。
let activateOutcome = "not attempted";
let frontAtCheck = "unknown";
if (process.env.AGENT_ON_MAC_TEST_FOREGROUND === "1") {
  const before = ((await c.tool("desktop_app", { op: "list" })).apps || []).find((a) => a.frontmost)?.name;
  const act = await c.toolErr("desktop_app", { op: "activate", app: "aom-fixture" });
  activateOutcome = act.error ? `error: ${String(act.error).slice(0, 120)}` : JSON.stringify(act.ok);
  await sleep(900);
  frontAtCheck =
    ((await c.tool("desktop_app", { op: "list" })).apps || []).find((a) => a.frontmost)?.name ??
    "(none)";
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
      "resolve and the overlay cannot be drawn either way" +
      `  [现场：activate ${activateOutcome} · 检查那一刻前台是 ${frontAtCheck}` +
      ` · fixture 进程 ${fixture.exitCode === null ? "还活着" : `已退出 exit=${fixture.exitCode}`}` +
      ` · locks=${JSON.stringify(view.locks || [])}]`
  );
}

await c.toolErr("desktop_session", { op: "release", app: "aom-fixture" });
c.kill();
fixture.kill();
execSync(`rm -rf "${STATE}"`);
await sleep(400);
console.log(`\n${failures()} failure(s), ${skipped} skipped`);
process.exit(failures() > 0 ? 1 : 0);
