// Trace suite — the action trace exists to answer "where did we get to" after a
// crash or a context compaction, and it writes to disk. So the assertions are
// about two things: does it actually record enough to resume from, and does it
// never write something the user would not want on disk.
import { spawn, execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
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
// 按**自己 spawn 的 pid** 寻址，不按名字：`aom-fixture` 在这台机器上有歧义（几个 agent
// 会话、几份检出、实验脚本各有一个实例），名字解析拿到的是进程表先给出来的那一个。
// 和「按名字 pkill」「按名字寻址 axd」是同一类错，见 test/fixture/README.md 的命名规矩。
const APP = { pid: fixture.pid };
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
// 这一条要的是「trace 记住了这一步作用在**谁**身上」。目标是按 pid 给的（见文件开头那段），
// 而 `traceContext` 解析名字用的是 `desktop_app {op:"list"}`——那张表**只列 regular 应用**
// （`cmdApps` 的 `.filter { activationPolicy == .regular }`），fixture 默认是 accessory，
// 不在里面。所以 target 落到「调用方给的那个值」这条兜底上：给名字就记名字，给 pid 就记 pid。
// 两种都算数，写不出名字**不是**这条断言要抓的东西（那是 `op:"list"` 的口径问题，
// 而 accessory 应用本来就不该出现在「用户能切过去的应用」那张表里）。
const tracedTarget = typed?.app;
check("trace: records the driven app",
  tracedTarget === fixture.pid || tracedTarget === String(fixture.pid) || tracedTarget === "aom-fixture",
  JSON.stringify({ traced: tracedTarget, fixture: fixture.pid }));
check("trace: records who was in front", typeof typed?.frontmost === "string", typed?.frontmost);

// ---- 前台那一栏必须**看得见 accessory 应用**（AUDIT-2026-09-05 A-9）
//
// `desktop_app {op:"list"}` 的 `apps` 只列 `.regular` 的应用，这是那张表的契约（它回答的是
// 「用户能切过去的应用有哪些」）。可是**前台可以是一个 accessory 应用**——菜单栏应用，以及
// 跑测时的 fixture 自己。调用方从这张表里 `find(a => a.frontmost)` 时，那种时刻拿到
// `undefined`，而 trace 把它记成 `frontmost: null`：读的人看到的不是「不知道」，是「没人在
// 前台」，而这一栏存在的全部意义正是「点击有没有落到别人窗口上」。
// 实测现场：本套件的这条断言红过一次（`typed.frontmost` 为 undefined），紧接着重跑两次都绿。
//
// 修法是 helper 在 `apps` 回包里**另给**一份不按 activationPolicy 过滤的 `frontmost`。
// 断言就是这一条，并且和 WindowServer 自己的答案对账——`aom-hidkey front` 问的是
// `SLPSGetFrontProcess`，和 `apps` 走的完全是另一条路。
{
  const listed = await c.tool("desktop_app", { op: "list" });
  const wsLine = execSync(`"${join(ROOT, "bin", "aom-hidkey")}" front`).toString().trim();
  const wsPid = Number(/ws=(-?\d+)/.exec(wsLine)?.[1] ?? -1);
  check(
    "list: the frontmost app is reported separately from the (regular-only) app list",
    !!listed.frontmost && typeof listed.frontmost.pid === "number",
    JSON.stringify(listed.frontmost)
  );
  check(
    "list: that frontmost matches what WindowServer says, whatever its activation policy",
    listed.frontmost?.pid === wsPid,
    `helper=${JSON.stringify(listed.frontmost)} windowServer=${wsLine}`
  );
  const inList = (listed.apps || []).some((a) => a.pid === wsPid);
  console.log(
    `     （这一跑前台是 ${listed.frontmost?.name} · policy=${listed.frontmost?.activationPolicy}` +
    ` · 在 regular 列表里=${inList}）`
  );
}

// ---- trace 的 target 要记**命令碰的那个应用**，不是调用方给的原始字符串
//      （AUDIT-2026-09-05 B-3：改是改了，一直没有断言看着）
//
// helper 解析名字是「精确优先，然后按 localizedName 兜底」，`probeContext` 也照做。造一次
// 「精确匹配不中、兜底命中」的调用：`om-fixture-b` 不是任何应用的完整名字，但唯一地
// 包含在 `aom-fixture-b` 里。trace 记的应该是解析之后的名字，不是 `om-fixture-b`。
{
  const FIXTURE_B = join(ROOT, "bin", "aom-fixture-b");
  const SRC = join(ROOT, "test/fixture/FixtureApp.swift");
  if (!existsSync(FIXTURE_B) || statSync(FIXTURE_B).mtimeMs < statSync(SRC).mtimeMs) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE_B}" "${SRC}"`, { stdio: "inherit" });
  }
  reapOrphans(["aom-fixture-b"]);
  // regular：只有 `.regular` 的应用才进 `apps`，而这条断言测的就是从那张表里做的兜底解析。
  // `AOM_FIXTURE_NO_FRONT=1`：这是后台安全套件，不许把前台抢走。
  const b = spawn(FIXTURE_B, [], {
    stdio: "ignore",
    env: { ...process.env, AOM_FIXTURE_REGULAR: "1", AOM_FIXTURE_NO_FRONT: "1" },
  });
  await sleep(1800);
  try {
    await c.toolErr("desktop_query", { app: "om-fixture-b", filter: { text: "Fixture" } });
    const t3 = await c.tool("desktop_trace", { limit: 5 });
    const step = t3.steps.find((s) => s.tool === "desktop_query" && s.args?.app === "om-fixture-b");
    check(
      "trace: a name resolved by the fallback is recorded as the app it resolved to",
      step?.app === "aom-fixture-b",
      JSON.stringify({ traced: step?.app, args: step?.args?.app, pid: b.pid })
    );
  } finally {
    try { process.kill(b.pid, "SIGKILL"); } catch {}
  }
}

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
