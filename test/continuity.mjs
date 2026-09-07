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
import { reapOrphans } from "./lib/procs.mjs";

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

reapOrphans(["aom-fixture"]);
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
await c.tool("desktop_session", { op: "hold", pid: fixture.pid, keyboard: true });
await sleep(1200);
const sidBefore = (await c.tool("desktop_session", { op: "status" })).me?.session;
execSync(`"${MENUBAR}" press ${await helperPid(c)} "aom-fixture" "接管"`);
await sleep(900);
check(
  "precondition: the user's takeover is in force",
  (await c.tool("desktop_session", { op: "status" })).locks?.[0]?.mode === "user"
);
const blockedBefore = await c.toolErr("desktop_input", { pid: fixture.pid, text: "nope" });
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
// 身份是在握手之后**异步**探的，锁的恢复搭的是同一趟车——所以这里不能睡一个固定的
// 数就取样。原来睡 2800ms 取一次，全量里撞上过一次：那一次锁其实回来了，只是比
// 2800ms 晚，于是这两条红、而紧随其后的「agent 仍然被拒」和覆盖层那两条全绿——
// 一眼看去像自相矛盾。和这个文件下面那条前台断言同一个教训：**等到它真的到位再取样**，
// 到不了就红，并把最后看到的那一份原样打出来。
let view = await c.tool("desktop_session", { op: "status" });
{
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    view = await c.tool("desktop_session", { op: "status" });
    if (view.me?.session === sidBefore && (view.locks || []).some((l) => /fixture/i.test(l.name))) break;
    await sleep(250);
  }
}
check(
  "the session keeps its identity across a server restart",
  !!sidBefore && view.me?.session === sidBefore,
  `before=${sidBefore} after=${view.me?.session}`
);
// 锁没回来时，`locks: []` 本身什么都不说明。产品在 `lockRestore` 里逐条写了它做过
// 的判断（认回来了 / 进程没了 / pid 被别的应用复用了 / 别的 agent 拿走了 / 根本没有
// 那个文件），把它连同现场一起打出来——否则这条红只能靠重跑去猜。
const why = (v) =>
  `${JSON.stringify(v.locks)} · lockRestore=${JSON.stringify(v.lockRestore ?? null)}`;
check(
  "the lock is still there after a server restart",
  (view.locks || []).some((l) => /fixture/i.test(l.name)),
  why(view)
);
check(
  "the user's takeover is still in force after a server restart",
  (view.locks || []).find((l) => /fixture/i.test(l.name))?.mode === "user",
  why(view)
);
const blockedAfter = await c.toolErr("desktop_input", { pid: fixture.pid, text: "LANDED" });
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
  // --bg 跑里 fixture 是 accessory，永远不会到前台，遮罩也就没有可画的时刻。
  //
  // 但整条跳过是**多跳了**：这条断言里真正依赖前台的只有「遮罩此刻在屏幕上」那一半，
  // 而它前面还有两件事在 --bg 里就成立，而且正是重启之后最容易坏的两件——
  //   · 接管这条锁还在，而且遮罩这条路答的是「此刻不在前台」，不是「这条锁没了」
  //     （两者在返回体里长得完全不同：前者 frontmost:false，后者根本没有这一行）
  //   · 遮罩算得出**该画在哪**：scrim 是那扇窗口的矩形、chip 是「接管」按钮的矩形，
  //     两个矩形算不出来的话，等应用真到前台时也画不出东西来
  // 这两条在下面直接断言。剩下那一半仍然跳过，并说清缺的是什么。
  const row = (view.locks || []).find((l) => /fixture/i.test(l.name));
  check(
    "--bg：重启之后接管仍然立着，而且遮罩答的是「不在前台」而不是「这条锁没了」",
    row?.mode === "user" && row?.frontmost === false,
    JSON.stringify(row || null).slice(0, 200)
  );
  check(
    "--bg：遮罩算得出该画在哪（scrim 是窗口矩形、chip 是「接管」按钮矩形）",
    Array.isArray(row?.scrim) && row.scrim[2] > 0 && row.scrim[3] > 0
      && Array.isArray(row?.chip) && row.chip[2] > 0,
    JSON.stringify({ scrim: row?.scrim, chip: row?.chip })
  );
  skip(
    "「遮罩此刻真的画在屏幕上」这一半 — 缺的是：fixture 要以 regular 起并真的到前台，"
      + "只有全量跑（AGENT_ON_MAC_TEST_FOREGROUND=1）才建立这个前提；--bg 里它是 accessory，"
      + `永远不会到前台，遮罩没有可画的时刻  [现场：${site()}]`
  );
} else {
  const fixtureIsFront = async () =>
    !!(await c.tool("desktop_session", { op: "status" })).locks?.[0]?.frontmost;
  await withForegroundRestored(frontmostName(), fixtureIsFront, async () => {
    // agent 想抢前台 —— 接管期间这必须被拒。以前这里调了 activate 却把返回值丢掉：
    // 既没被当成断言，又让人误以为前置条件是它建立的。
    const act = await c.toolErr("desktop_app", { op: "activate", pid: fixture.pid });
    check(
      "接管期间 agent 抢不回前台（activate 是写操作，走 guardNotUserControlled）",
      /takeover_by_user/.test(act.error || ""),
      act.error ? String(act.error).slice(0, 110) : `没有被拒：${JSON.stringify(act.ok)}`
    );

    // 前置条件只能由应用自己建立。等它真的到前台，而不是睡一觉赌启动那次 activate
    // 还在生效 —— 赌输的那 2/37 轮就是这么变成 skip 的。
    fixture.kill("SIGUSR1");
    // 等的是**这条断言要的三样**，不只是 frontmost。覆盖层的两扇窗是在前台翻转之后
    // 才重建并发布的，只等 frontmost 就会读到一份 `chip`/`scrim` 还没出现的状态
    // ——实测（2026-09-05 全量第七遍）红在这里，`locks[0]` 里只有 frontmost=true。
    for (let i = 0; i < 24; i++) {
      await sleep(250);
      view = await c.tool("desktop_session", { op: "status" });
      const l = view.locks?.[0];
      if (l?.frontmost && Array.isArray(l.chip) && Array.isArray(l.scrim)) break;
    }
    const overlayOk = view.locks?.[0]?.frontmost === true &&
      Array.isArray(view.locks[0].chip) && Array.isArray(view.locks[0].scrim);
    // **两条路径各一条确定性断言。** 上面那一条读的是 `lock_status`，它把两件事压成了
    // 一个答案：窗口**没建出来**，和建了但**没被发布**。这两种指向完全不同的代码
    // （`restoreLocks` → `overlays.lock()` vs `overlays.updateTap()` / `SharedState.publish`），
    // 而只看 lock_status 分不开——那正是这条偶发红两次都没能定因的原因。
    // 所以这里按 **pid** 再问一次窗口服务器：helper 自己有没有那两扇窗。
    const hpid = (await c.tool("desktop_app", { op: "status" })).pid;
    const own = await c.toolErr("desktop_app", { op: "windows", pid: hpid });
    const ownWins = (own.ok?.windows || []).length;
    check(
      "重启之后覆盖层的窗口真的建出来了（按 pid 数 helper 自己的窗口，不经 lock_status）",
      ownWins >= 1,
      `helper pid ${hpid} 有 ${ownWins} 扇窗：${JSON.stringify(own.ok?.windows ?? own.error).slice(0, 200)}`
    );
    // 红的时候把「到底是窗口没建出来，还是建了但没报出来」分开——这两种指向完全不同的
    // 代码，而只看 `lock_status` 分不开。实测过两次（全量第七、第九遍）：等满 6 秒
    // （`secondsAgo:6`）chip/scrim 仍然是 undefined；而同一份判据单跑 10 次 + 负载下
    // 4 次都干净，所以下一次红必须自带这份现场，不能再赌复现。
    let forensics = "";
    if (!overlayOk) {
      // 按 pid，不按名字：`app:"axd"` 在这台机器上有歧义（别的 agent 会话也有 helper），
      // 名字解析会拿到进程表先给出来的那一个，读回来的空数组说的是别人的进程。
      const hp = (await c.tool("desktop_app", { op: "status" })).pid;
      const axdWins = await c.toolErr("desktop_query", { pid: hp, scope: "app", max: 20 });
      await sleep(1500);
      const again = await c.tool("desktop_session", { op: "status" });
      forensics = ` · axd 自己的窗口=${JSON.stringify(axdWins.ok ?? axdWins.error).slice(0, 300)}`
        + ` · 1.5s 后再读=${JSON.stringify(again.locks ?? []).slice(0, 300)}`;
    }
    check(
      "the overlay is back on screen, so the user can still see and revoke it",
      overlayOk,
      site() + forensics
    );
  });
}

await c.toolErr("desktop_session", { op: "release", pid: fixture.pid });
c.kill();
fixture.kill();
execSync(`rm -rf "${STATE}"`);
await sleep(400);
console.log(`\n${failures()} failure(s), ${skipped} skipped`);
process.exit(failures() > 0 ? 1 : 0);
