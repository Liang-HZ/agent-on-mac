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
import {
  startClient, check, failures, sleep, ROOT, frontmostName, withForegroundRestored,
} from "./lib/client.mjs";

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
// can neither see nor revoke. The overlay is only drawn while the target app is in
// FRONT — behind, there is nothing to cover and nothing to press.
//
// 这条断言过去偶发跳过（实测 37 轮 2 次），根因是它的前置条件从来没人建立、也没人
// 检查：
//   · fixture 在 regular 模式下启动时调一次 NSApp.activate，不验证不重试。它偶尔
//     不生效，这个应用就一直不在前台。
//   · 唯一能补救的那条路——desktop_app activate——在用户接管期间是**必然被拒**的
//     （activate ∈ MUTATING_COMMANDS，guardNotUserControlled 挡下）。实测 37 轮
//     每一轮都拒，包括全部通过的那些。所以它从来没建立过任何前置条件。
//   · 于是断言在 15 秒后悄悄降级成 skip，现场什么都不剩。
// 现在：前台由应用自己建立（SIGUSR1，模拟"人在用自己的应用"），**等到**它真的到
// 前台再取样；到不了就红，并说出那一刻在前台的是谁。全量跑里不再有跳过这条路。
//
// 复现（这条断言必须红，不能跳过）：
//   AGENT_ON_MAC_TEST_FOREGROUND=1 AOM_FIXTURE_NO_FRONT=1 node test/continuity.mjs
const FOREGROUND = process.env.AGENT_ON_MAC_TEST_FOREGROUND === "1";
const site = () =>
  `前台=${frontmostName()} · fixture 进程 ${
    fixture.exitCode === null ? "还活着" : `已退出 exit=${fixture.exitCode}`
  } · locks=${JSON.stringify(view.locks || [])}`;
if (!FOREGROUND) {
  // --bg 跑里 fixture 是 accessory，永远不会到前台，遮挡也就无从画起。这是这条
  // 断言**唯一**合法的跳过理由，全量跑里不会走到。
  skip(`overlay-redrawn assertion — --bg 跑，fixture 以 accessory 起，不会到前台  [现场：${site()}]`);
} else {
  const fixtureIsFront = async () =>
    !!(await c.tool("desktop_session", { op: "status" })).locks?.[0]?.frontmost;
  await withForegroundRestored(frontmostName(), fixtureIsFront, async () => {
    // agent 想抢前台 —— 接管期间这必须被拒。以前这里调了 activate 却把返回值丢掉：
    // 既没被当成断言，又让人误以为前置条件是它建立的。
    const act = await c.toolErr("desktop_app", { op: "activate", app: "aom-fixture" });
    check(
      "接管期间 agent 抢不回前台（activate 是写操作，走 guardNotUserControlled）",
      /takeover_by_user/.test(act.error || ""),
      act.error ? String(act.error).slice(0, 110) : `没有被拒：${JSON.stringify(act.ok)}`
    );

    // 前置条件只能由应用自己建立。等它真的到前台，而不是睡一觉赌启动那次 activate
    // 还在生效 —— 赌输的那 2/37 轮就是这么变成 skip 的。
    fixture.kill("SIGUSR1");
    for (let i = 0; i < 24; i++) {
      await sleep(250);
      view = await c.tool("desktop_session", { op: "status" });
      if (view.locks?.[0]?.frontmost) break;
    }
    check(
      "the overlay is back on screen, so the user can still see and revoke it",
      view.locks?.[0]?.frontmost === true &&
        Array.isArray(view.locks[0].chip) &&
        Array.isArray(view.locks[0].scrim),
      site()
    );
  });
}

await c.toolErr("desktop_session", { op: "release", app: "aom-fixture" });
c.kill();
fixture.kill();
execSync(`rm -rf "${STATE}"`);
await sleep(400);
console.log(`\n${failures()} failure(s), ${skipped} skipped`);
process.exit(failures() > 0 ? 1 : 0);
