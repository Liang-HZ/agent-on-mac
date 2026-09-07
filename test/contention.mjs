// Multi-agent contention.
//
// Every agent client runs its own MCP server and its own helper, and a person
// with several conversations open will sooner or later point two of them at the
// same app. Nothing in the single-agent suites can see that: it only appears when
// N helpers race over one machine's worth of shared state. Each risk below was
// found by probing, and three were real defects.
//
// Runs helpers directly over the JSON-lines protocol — the point is contention
// BETWEEN helpers, so the suite has to be the thing that starts them.
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, failures, sleep, ROOT } from "./lib/client.mjs";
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
const ZORDER = ensureBuilt("aom-zorder", "test/fixture/zorder.swift");

// A state directory of our own: this suite must not disturb — or be disturbed by —
// whatever agents the developer actually has running.
const STATE = join(
  process.env.TMPDIR || "/tmp",
  `aom-contention-${process.pid}`
);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);

const helpers = [];
function startHelper(
  session,
  { identify = true, agent = "Claude Code", label = null, seamBlind = false } = {}
) {
  const h = spawn(join(ROOT, "bin", "axd"), [], {
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      ...process.env,
      AGENT_ON_MAC_STATE_DIR: STATE,
      AGENT_ON_MAC_SESSION: session,
      // Contention is about custody and panels, not the consent gate; unanswered
      // real prompts here would also make every helper LOOK like a panel owner
      // (a pending confirmation forces its status item visible by design).
      AGENT_ON_MAC_TEST_CONSENT: "session",
      ...(seamBlind ? { AGENT_ON_MAC_TEST_SEAM_WORKSPACE_BLIND: "1" } : {}),
    },
  });
  let id = 1;
  const waiting = new Map();
  h.stdout.on("data", (b) => {
    for (const l of b.toString().split("\n").filter(Boolean)) {
      try {
        const m = JSON.parse(l);
        const f = waiting.get(m.id);
        if (f) {
          waiting.delete(m.id);
          f(m);
        }
      } catch {}
    }
  });
  const call = (cmd, params = {}) =>
    new Promise((res) => {
      const i = id++;
      waiting.set(i, res);
      h.stdin.write(JSON.stringify({ id: i, cmd, params }) + "\n");
      setTimeout(() => res({ ok: false, error: "timeout" }), 9000);
    });
  const rec = { h, call, session, agent, label };
  helpers.push(rec);
  rec.ready = (async () => {
    if (!identify) return;
    await call("identify", { agent, session, startedAt: new Date().toISOString() });
    if (label) await call("set_label", { label });
  })();
  return rec;
}
const killAll = () => {
  for (const x of helpers) {
    try {
      x.h.kill("SIGKILL");
    } catch {}
  }
  helpers.length = 0;
};
const stateFiles = () =>
  readdirSync(join(STATE, "agents")).filter((f) => f.endsWith(".json"));
const panelOwners = () =>
  helpers
    .filter((x) => {
      const out = execSync(`"${MENUBAR}" badge ${x.h.pid} 2>&1 || true`).toString();
      return !/NO_STATUS_ITEM/.test(out);
    })
    .map((x) => x.h.pid);

reapOrphans(["aom-fixture"]);
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  // Accessory, NOT regular: an accessory app never becomes frontmost, so this suite
  // never takes the machine away from the person using it. Nothing here needs the
  // front — text injection rides AX / CGEventPostToPid, which work on a background
  // app (e2e-controls proves it: it types unicode into this same fixture, running
  // accessory, and measured 0%% foreground occupancy). Only the suites that assert
  // the KEYBOARD BLOCK need the front, because that block is scoped to "the locked
  // app is frontmost" by design.
});
await sleep(1600);

// ------------------------------------------ one panel, however many agents
// Six helpers started in the same instant. Each would happily draw its own menu
// bar icon, and six icons each answering only for itself is precisely the
// scattered picture the panel exists to replace.
for (let i = 0; i < 6; i++) startHelper(`race${i}`, { agent: `Agent${i}` });
await Promise.all(helpers.map((x) => x.ready));
await sleep(3200);
let owners = panelOwners();
check(
  "six helpers starting at once produce exactly one panel",
  owners.length === 1,
  `owners: ${owners.join(",") || "none"}`
);

// The owner is not special — it just got there first. When it dies the panel has
// to come back somewhere else, or the user loses the only place that answers.
const dying = helpers.find((x) => x.h.pid === owners[0]);
dying.h.kill("SIGKILL");
helpers.splice(helpers.indexOf(dying), 1);
await sleep(4200);
owners = panelOwners();
check(
  "the panel comes back elsewhere when its owner is killed",
  owners.length === 1 && owners[0] !== dying.h.pid,
  `owners: ${owners.join(",") || "none"} (was ${dying.h.pid})`
);
check(
  "a dead helper's windows stop being listed",
  !stateFiles().some((f) => {
    try {
      return JSON.parse(readFileSync(join(STATE, "agents", f), "utf8")).pid === dying.h.pid;
    } catch {
      return false;
    }
  }),
  stateFiles().join(" ")
);
killAll();
await sleep(800);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);

// --------------------------------------------- one state file per helper
// The file is named after the session id, which arrives LATE — `identify` lands
// after the helper has already published under a pid-based fallback name. Before
// this was fixed the old file was orphaned, still owned by a live process, so the
// helper appeared TWICE in the panel with its windows counted twice.
const solo = startHelper("late-identify", { identify: false });
await sleep(2400);
const beforeIdentify = stateFiles().length;
await solo.call("identify", {
  agent: "Claude Code",
  session: "late-identify",
  startedAt: new Date().toISOString(),
});
await sleep(2600);
check(
  "renaming a session leaves exactly one state file behind",
  stateFiles().length === 1 && beforeIdentify === 1,
  `before=${beforeIdentify} after=${stateFiles().length}: ${stateFiles().join(" ")}`
);
killAll();
await sleep(600);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);

// ------------------------------------------------ two agents, one app
const A = startHelper("sessA", { agent: "Claude Code", label: "整理报表" });
const B = startHelper("sessB", { agent: "Claude Desktop", label: "改构建" });
await Promise.all([A.ready, B.ready]);
await sleep(600);

// Both lock in the same instant, so the published state (a timer behind) cannot
// arbitrate. Before custody became an exclusive file create, BOTH succeeded and
// stacked four overlay windows on one window — and the 接管 button then paused
// only whichever agent owned the top chip while the other kept typing, which is
// the user believing they had taken control when they had not.
const [la, lb] = await Promise.all([
  A.call("lock", { app: "aom-fixture", keyboard: true }),
  B.call("lock", { app: "aom-fixture", keyboard: true }),
]);
const won = [la, lb].filter((r) => r.ok).length;
check("exactly one agent wins custody of an app", won === 1, `A=${la.ok} B=${lb.ok}`);
const loser = la.ok ? lb : la;
check(
  "the loser is told who holds it, not just that it failed",
  /custody_conflict/.test(loser.error || ""),
  (loser.error || "").slice(0, 120)
);
const winner = la.ok ? A : B;
const other = la.ok ? B : A;
await sleep(1200);
// 只数**这个套件自己起的那两个 helper** 的覆盖层。这台机器上常常同时有别的 agent
// 会话，它们的 helper 也叫 `axd`，托管中同样会在屏上留下遮罩和角标——按名字数会把
// 别人的窗口算进来，于是「至多一套」在一台正常使用的机器上永远为假。zorder 的行尾是 pid。
const ourPids = [A.h.pid, B.h.pid];
const overlays = execSync(`"${ZORDER}"`)
  .toString()
  .split("\n")
  .filter((l) => /^axd /.test(l) && ourPids.some((p) => l.endsWith(` ${p}`)));
// At most ONE set. Duplicate custody put four overlay windows on one window (a
// scrim and a chip from each agent), so that is the number this rules out. Zero is
// not a failure here: the overlay is only drawn once the target's AX window
// resolves, which needs the fixture to be frontmost, and this suite deliberately
// never takes the user's focus. Overlay drawing itself is the takeover suite's job.
check(
  "at most one set of overlays ends up on the window",
  overlays.length <= 2,
  `${overlays.length} overlay windows: ${overlays.join(" | ") || "(target window not resolvable — fixture is not in front)"}`
);

// Custody has to mean something for ordinary actions too, or the other agent
// simply types into the window anyway.
await sleep(1800); // let the winner's custody reach the other helper's view
const typed = await other.call("type", { app: "aom-fixture", text: "X" });
check(
  "another agent cannot type into an app under custody",
  !typed.ok && /custody_conflict/.test(typed.error || ""),
  JSON.stringify(typed).slice(0, 140)
);
// ...but looking is always allowed: refusing reads would make it impossible to
// find out what is going on.
const read = await other.call("query", { app: "aom-fixture", filter: { roles: ["TextField"] } });
check("another agent can still READ an app under custody", read.ok === true,
  JSON.stringify(read).slice(0, 120));

// Releasing must actually release, or the first agent to touch an app owns it
// for the rest of the session.
await winner.call("unlock", { app: "aom-fixture" });
await sleep(1500);
const relock = await other.call("lock", { app: "aom-fixture", keyboard: true });
check("custody can be taken once the holder releases it", relock.ok === true,
  JSON.stringify(relock).slice(0, 140));

// A crashed agent must not lock an app away forever. SIGKILL skips every cleanup
// path on purpose — this is the case the claim file cannot tidy up after itself.
other.h.kill("SIGKILL");
helpers.splice(helpers.indexOf(other), 1);
await sleep(1500);
const C = startHelper("sessC", { agent: "Codex", label: "第三个" });
await C.ready;
const afterCrash = await C.call("lock", { app: "aom-fixture", keyboard: true });
check(
  "a crashed agent's custody is reclaimable",
  afterCrash.ok === true,
  JSON.stringify(afterCrash).slice(0, 140)
);
await C.call("unlock", { app: "aom-fixture" });
killAll();
await sleep(800);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);

// ------------------------------- several windows of the SAME client
// Two conversations in one app look identical from the outside — same brand, same
// repo — so the panel has to separate them by what they are FOR, or the user
// cannot tell which one to stop.
const one = startHelper("inst-1", { agent: "Claude Code", label: "整理报表" });
const two = startHelper("inst-2", { agent: "Claude Code", label: "改构建脚本" });
await Promise.all([one.ready, two.ready]);
await one.call("lock", { app: "aom-fixture", keyboard: false });
await sleep(600);
await two.call("open", { app: "TextEdit", activate: false });
await sleep(3000);
owners = panelOwners();
check("two instances of one client still share a single panel", owners.length === 1,
  `owners: ${owners.join(",") || "none"}`);
if (owners.length === 1) {
  const lines = execSync(`"${MENUBAR}" list ${owners[0]}`).toString();
  check(
    "the panel separates two conversations of the same client",
    /整理报表/.test(lines) && /改构建脚本/.test(lines),
    lines.replace(/\n/g, " | ").slice(0, 220)
  );
  check(
    "each conversation is still attributed to its client",
    (lines.match(/Claude Code/g) || []).length >= 2,
    lines.replace(/\n/g, " | ").slice(0, 220)
  );
}
// ------------------------------------------ the shared state is private
// What lives in this directory is a running account of which apps agents are
// driving, in which conversation, titled with what the user is working on — plus
// a command inbox that can drop a lock or flip a takeover. Under the default home
// it happens to sit inside a 0700 parent, but AGENT_ON_MAC_STATE_DIR can point
// anywhere (this suite points it at a shared temp dir), and inheriting whatever a
// shared parent allows is not a permission model. Measured before the fix: 0755
// directory, 0644 files.
{
  const mode = (p) => (statSync(p).mode & 0o777).toString(8);
  const dir = join(STATE, "agents");
  check("the shared state directory is owner-only", mode(dir) === "700", mode(dir));
  const bad = readdirSync(dir)
    .map((f) => [f, mode(join(dir, f))])
    .filter(([, m]) => m !== "600");
  check(
    "every shared state file is owner-only",
    bad.length === 0,
    bad.map(([f, m]) => `${f}=${m}`).join(" ") || "all 600"
  );
}

// ---------------------------------------------------------------------------
// 进程表失手的时候，托管权还算不算数
// ---------------------------------------------------------------------------
// 判断"另一个 agent 还在不在"曾经用的是 `NSRunningApplication(pid)?.isTerminated ?? true`
// —— 而进程表对**活着的**进程返回 nil 是实测过的（axflake 第 5 节：1436 次里 23 次）。
// 那个 nil 会让 everything() 把对方的注册文件**删掉**，于是 custodian(of:) 返回 nil、
// guardNotOtherAgentsApp 放行。实测抓到过现场：一次 --bg + 启停风暴的跑里，另一个
// agent 往托管着的窗口里打字成功（`{"typed":1,"ok":true}`），同一轮里两个 helper 还
// 各自算出自己是面板宿主。
//
// 真触发器要几十秒风暴才撞一次，进不了套件；缝让那一刻变确定。缝开在**评判方**身上
// ——是它的 everything() 在决定对方算不算数。
{
  // 前提要**验**，不能假设。托管权本来就可能被这个套件前面的段落握在别人手里，
  // 那时 one 拿不到锁；不检查就往下跑，这条断言测的是"没有托管时能不能打字"——
  // 答案当然是能，于是它红在一个和被测性质无关的地方。（今天在 takeover 那边修的
  // 是同一个毛病，这里是我自己又犯了一次。）
  const held = await one.call("lock", { app: "aom-fixture", keyboard: false });
  await sleep(1800);
  const custody = await one.call("lock_status", {});
  const oneHolds = (custody.data?.locks || []).some((l) => /fixture/i.test(l.name || ""));
  const blind = startHelper("s-blind-custody", { seamBlind: true });
  await sleep(1800);
  const blindTyped = await blind.call("type", { app: "aom-fixture", text: "X" });
  if (!oneHolds) {
    skip(
      `进程表失手的托管权用例 — 前提没建立：one 没拿到 aom-fixture 的托管权 ${JSON.stringify(
        held
      ).slice(0, 120)}`
    );
  } else
  check(
    "进程表失手时，别的 agent 照样不能往托管着的窗口里打字",
    !blindTyped.ok && /custody_conflict/.test(blindTyped.error || ""),
    JSON.stringify(blindTyped).slice(0, 160)
  );
  const blindRead = await blind.call("query", { app: "aom-fixture", filter: { roles: ["TextField"] } });
  check(
    "…而且看还是能看（失手不该顺手把读也关掉）",
    blindRead.ok === true,
    JSON.stringify(blindRead).slice(0, 120)
  );
}

await one.call("unlock", { app: "aom-fixture" });
try {
  execSync(`osascript -e 'tell application "TextEdit" to quit'`);
} catch {}

killAll();
fixture.kill();
execSync(`rm -rf "${STATE}"`);
await sleep(400);
console.log(`\n${failures()} failure(s), ${skipped} skipped`);
process.exit(failures() > 0 ? 1 : 0);
