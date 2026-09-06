// AX 几何的两条不变式，各自钉一条回归。
//
// 一、`axCoordUsable`：非有限（±inf / NaN）或 |v| ≥ 10^7 的坐标一律折成「没有 frame」。
//    这是 Weather 打崩 helper 的那条路（`Int(f.minX)` 对 +inf 触发 SIGTRAP，-O 构建里
//    连一行 Fatal error 都没有，托管与拦截一起没）。修法声明的是「三个几何读口全有这道
//    关」，可这台机器上的 Weather 只有 15 个节点、0 个缺 frame 的节点，那十个 AXGroup
//    根本不出现——不崩验得到，**关口有没有被走到**验不到。fixture `aom-badgeom` 把那三种
//    坏几何做成永远在的节点，于是四条读法（read_window / query / windows / 命中测试网格）
//    可以各走一遍。
//
// 二、`primaryHeight`：Cocoa ↔ CG/AX 翻 y 用的是**原点屏**的高度，不是 `screens.first`。
//    差别只在「原点屏不排第一」的摆法上看得见，而本机两块屏恰好是
//    `DELL S2725QS [0,0,1920,1080]`（原点屏，排第一）+ `Built-in [1920,0,1512,982]`，
//    两种写法答案相同。规则已抽成纯函数，钩子 `test_screen_height` 把乱序的一组 frame
//    直接喂给它——不依赖这台机器怎么摆屏。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, check, failures, skips, sleep, ROOT } from "./lib/client.mjs";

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
const BADGEOM = ensureBuilt("aom-badgeom", "test/fixture/badgeom.swift");

const STATE = join(process.env.TMPDIR || "/tmp", `aom-axgeom-${process.pid}`);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);

// 自己起的进程按 pid 收，绝不 pkill 一片。
let fixture = null;
let helper = null;
let client = null;
function finish(code) {
  try { fixture?.kill(); } catch {}
  try { helper?.stdin.end(); } catch {}
  try { helper?.kill(); } catch {}
  try { client?.kill(); } catch {}
  execSync(`rm -rf "${STATE}"`);
  process.exit(code);
}
process.on("uncaughtException", (e) => {
  console.log(`FAIL 套件自身抛了：${e && e.stack ? e.stack : e}`);
  finish(1);
});

// ---------------------------------------------------------------- 一、坏几何

fixture = spawn(BADGEOM, [], { stdio: ["ignore", "ignore", "inherit"] });
await sleep(1400);
check("precondition: fixture 起来了", fixture.exitCode === null, `exit=${fixture.exitCode}`);

client = startClient({ AGENT_ON_MAC_STATE_DIR: STATE });
await client.rpc("initialize", {
  protocolVersion: "2024-11-05", capabilities: {},
  clientInfo: { name: "claude-code", title: "Claude Code", version: "2.1" },
});

const APP = "aom-badgeom";
const helperPid = async () => (await client.tool("desktop_app", { op: "status" })).pid;
const pidBefore = await helperPid();

const nodesOf = (r) => {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (n.role) out.push(n);
    for (const k of ["children", "nodes"]) for (const c of n[k] || []) walk(c);
  };
  if (Array.isArray(r?.nodes)) r.nodes.forEach(walk);
  if (r?.tree) walk(r.tree);
  return out;
};
const badOnes = (ns) => ns.filter((n) => /^BAD (INF|NAN|HUGE)$/.test(n.name || n.title || ""));
const goodOnes = (ns) => ns.filter((n) => /^GOOD /.test(n.name || n.title || ""));

// —— read_window（命中测试网格默认开着，所以这一条同时走了第四条路）——
const rw = await client.toolErr("desktop_read_window", { app: APP, hit_test: true });
check("read_window 在坏几何上返回而不是打崩 helper", !rw.error, rw.error);
const rwNodes = nodesOf(rw.ok || {});
check(
  "read_window 读到了这棵树（三个正常节点各有 frame）",
  goodOnes(rwNodes).length >= 3 && goodOnes(rwNodes).every((n) => Array.isArray(n.frame)),
  `good=${goodOnes(rwNodes).length} 有 frame=${goodOnes(rwNodes).filter((n) => n.frame).length}`
);
const rwBad = badOnes(rwNodes);
check(
  "read_window：三个坏节点都在树里",
  rwBad.length === 3,
  rwBad.map((n) => n.name).join(",") || JSON.stringify(rwNodes.map((n) => n.name)).slice(0, 200)
);
check(
  "read_window：坏节点没有 frame，且 offscreen:true",
  rwBad.length === 3 && rwBad.every((n) => n.frame === undefined && n.offscreen === true),
  JSON.stringify(rwBad.map((n) => ({ n: n.name, frame: n.frame, off: n.offscreen })))
);
// 命中测试网格：hit_test:true 时 read_window 会对窗口区域按网格逐点命中测试，
// 每个点都要读候选元素的 frame——坏节点正在这条路上。它跑完并给出结论就是断言。
check(
  "命中测试网格跑完了（hitTestFound 是一个答案，不是一次崩溃）",
  !rw.error && (rw.ok.hitTestFound === undefined || Array.isArray(rw.ok.hitTestFound)),
  JSON.stringify(rw.ok?.hitTestFound ?? null).slice(0, 160)
);

// —— query ——
const q = await client.toolErr("desktop_query", { app: APP, scope: "app", fields: "frames" });
check("query 在坏几何上返回", !q.error, q.error);
const qNodes = nodesOf(q.ok || {});
const qBad = badOnes(qNodes);
// query 和 read_window 的契约不同（B-4 记着这条）：前者答「能不能点」，没有可点的矩形
// 就不出现在 nodes 里；后者答「结构长什么样」，坏节点照列、只是标成 offscreen。
// 实测：三个坏节点被 visited 到（visited=12 > emitted=7）却一个都没 emit——正是这道关
// 生效的样子。断言写成这个形状，而不是照抄 read_window 那条。
check(
  "query：坏节点不会被当成可点的目标（visited 到了但没 emit）",
  qBad.length === 0 && (q.ok?.stats?.visited || 0) > (q.ok?.stats?.emitted || 0),
  `visited=${q.ok?.stats?.visited} emitted=${q.ok?.stats?.emitted} bad=${qBad.length}`
);
check(
  "query：没有任何节点带着一个从 inf / NaN / 1e9 算出来的 frame",
  qNodes.every((n) => !n.frame || n.frame.every((v) => Number.isFinite(v) && Math.abs(v) < 1e7)),
  JSON.stringify(qNodes.map((n) => n.frame)).slice(0, 240)
);
check(
  "query：正常节点照常读得到",
  goodOnes(qNodes).length >= 3,
  `good=${goodOnes(qNodes).length}`
);

// —— windows ——
const w = await client.toolErr("desktop_app", { op: "windows", app: APP });
check(
  "windows 在坏几何上返回，且窗口自己的 frame 是真的",
  !w.error && (w.ok.windows || []).some((x) => Array.isArray(x.frame) && x.frame[2] > 0),
  w.error || JSON.stringify(w.ok).slice(0, 200)
);

// —— helper 还活着，而且是同一个（崩了会被 server 重拉，pid 就变了）——
check(
  "四条路走完，helper 一次都没崩（还是同一个 pid）",
  (await helperPid()) === pidBefore && fixture.exitCode === null,
  `before=${pidBefore} after=${await helperPid()}`
);

// ─────────────────────────── 二·五、走到一半的读，要给得出「接着从哪读」
//
// 「read_window 会 30 秒超时」这条抱怨的实质不是慢，是**超时之后没有下一步**：答案里
// 只有一句「scope with `path`」，而 path 要从树里翻——树恰恰是不完整的那一棵。现在每个
// 没走完的地方都带着自己的 path 和「下面还剩多少个没打开」，照着一条一条读就能把整棵
// 树读完，不必把 timeout_ms 往上加去赌一次读完。
{
  const small = await client.toolErr("desktop_read_window", { app: APP, max_nodes: 3, hit_test: false });
  check("小预算的读会截断（这一段的前提）", small.ok?.stats?.truncated === true, JSON.stringify(small.ok?.stats ?? small.error));
  const resume = small.ok?.resume || [];
  check("截断时给出 resume：每条是一棵没被打开的子树的 path，外加它是被什么拦下的",
    resume.length > 0 && resume.every((r) => typeof r.path === "string" && r.path !== "" && /^(time|max_nodes|max_depth)$/.test(r.why)),
    JSON.stringify(resume).slice(0, 240));
  // resume 里的 path 必须**直接能用**：原样传回去要读得到东西，不需要调用方自己拼前缀。
  const one = resume[0];
  const again = one ? await client.toolErr("desktop_read_window", { app: APP, path: one.path, max_nodes: 50, hit_test: false }) : { error: "no resume entry" };
  check("resume 里的 path 原样传回 desktop_read_window 就能接着读",
    !again.error && again.ok?.scopedToPath === one?.path && !!again.ok?.tree,
    (again.error || JSON.stringify({ scoped: again.ok?.scopedToPath, root: again.ok?.tree?.path })).slice(0, 200));
  // 一次读完的那棵树里，resume 不该出现——没停下的读没有「接着读」这回事。
  const whole = await client.toolErr("desktop_read_window", { app: APP, max_nodes: 2000, hit_test: false });
  check("一次读完时不给 resume（它只在真的停下时才有意义）",
    whole.ok?.stats?.truncated === false && whole.ok?.resume === undefined,
    JSON.stringify({ truncated: whole.ok?.stats?.truncated, resume: whole.ok?.resume }));
}

// ─────────────────────────── 三、真实的 Catalyst 应用（不只 fixture）
//
// fixture 守的是「坏几何折成没有 frame」这条不变式；它守不住的是「这个栈的树到底长什么
// 形状」。当初打崩 helper 的是 Weather：树里十个 AXGroup 的 AXPosition 答 (+inf, -inf)。
// 那个形状在应用**还没加载内容**时不出现（只有 15 个节点、0 个缺 frame 的），所以这一段
// 先把它后台拉起、等内容进来，再读；缺 frame 的节点数一并报出来——非零就说明那条关口
// 真的被走到了，不是只在 fixture 上走到。
//
// 样本由产品自己的离线栈判据挑（`desktop_app {op:"stack", path}`，只看 bundle 结构），
// 不写死「Weather 是 Catalyst」这个知识。
{
  const CANDIDATES = [
    "/System/Applications/Weather.app", "/System/Applications/Stocks.app",
    "/System/Applications/Clock.app", "/System/Applications/Podcasts.app",
  ];
  let picked = null;
  for (const path of CANDIDATES) {
    const st = await client.toolErr("desktop_app", { op: "stack", path });
    if (st.ok?.stack === "catalyst") { picked = path; break; }
  }
  if (!picked) {
    console.log("SKIP 真实 Catalyst：这台机器上四个候选没有一个被判成 catalyst");
  } else {
    const o = await client.toolErr("desktop_app", { op: "open", app: picked });
    if (o.error || !o.ok?.app?.pid) {
      console.log(`SKIP 真实 Catalyst：${picked} 拉不起来（${(o.error || "").slice(0, 120)}）`);
    } else {
      const cpid = o.ok.app.pid;
      const wasRunning = o.ok.alreadyRunning === true;
      // 内容要等一会儿才进来；等到节点数不再是「空壳」为止，上限 12 秒。
      let rwc = null, nodes = [];
      for (let i = 0; i < 12; i++) {
        await sleep(1000);
        rwc = await client.toolErr("desktop_read_window", { pid: cpid, max_nodes: 3000, timeout_ms: 30000 });
        if (rwc.error) continue;
        nodes = nodesOf(rwc.ok);
        if (nodes.length >= 40) break;
      }
      check(`真实 Catalyst（${picked.split("/").pop()}）read_window 返回而不是打崩 helper`,
        !rwc?.error, (rwc?.error || "").slice(0, 200));
      const noFrame = nodes.filter((n) => n.frame === undefined);
      check("...读到了一棵有内容的树", nodes.length >= 10, `nodes=${nodes.length}`);
      // 这一条是**信息**，不是断言：缺 frame 的节点数取决于应用此刻在显示什么。
      console.log(`  真实 Catalyst：${nodes.length} 个节点，其中 ${noFrame.length} 个没有 frame`);
      check("...没有 frame 的节点一律带 offscreen:true（关口的下游约定）",
        noFrame.every((n) => n.offscreen === true),
        JSON.stringify(noFrame.slice(0, 3).map((n) => ({ n: n.name, off: n.offscreen }))));
      const qc = await client.toolErr("desktop_query", { pid: cpid, max: 500 });
      check("...query 同样通过", !qc.error && Array.isArray(qc.ok?.nodes), (qc.error || "").slice(0, 160));
      check("...而且 helper 还是同一个进程（当初的失败形状是 SIGTRAP，不是一个错误返回）",
        (await helperPid()) === pidBefore, `${await helperPid()} vs ${pidBefore}`);
      if (!wasRunning) {
        try { process.kill(cpid, "SIGTERM"); } catch {}
        await sleep(1200);
        try { process.kill(cpid, 0); process.kill(cpid, "SIGKILL"); } catch {}
      }
    }
  }
}

client.kill();
client = null;
fixture.kill();
fixture = null;

// ------------------------------------------------- 二、原点屏高度（单元级）

// 钩子在 MCP 面之下，所以直连一个自己的 helper（同 keyhold.mjs 的写法）。
helper = spawn(join(ROOT, "bin", "axd"), [], {
  stdio: ["pipe", "pipe", "inherit"],
  env: {
    ...process.env, AGENT_ON_MAC_TEST_HOOKS: "1", AGENT_ON_MAC_TEST_CONSENT: "session",
    AGENT_ON_MAC_STATE_DIR: STATE,
  },
});
let nextId = 1;
const waiting = new Map();
helper.stdout.on("data", (buf) => {
  for (const line of buf.toString().split("\n").filter(Boolean)) {
    try {
      const m = JSON.parse(line);
      const f = waiting.get(m.id);
      if (f) { waiting.delete(m.id); f(m); }
    } catch {}
  }
});
const call = (cmd, params = {}) =>
  new Promise((res) => {
    const id = nextId++;
    waiting.set(id, res);
    helper.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
    setTimeout(() => res({ ok: false, error: "timeout" }), 9000);
  });

// 原点屏排在**第二**位：这正是本机摆不出来的那种摆法。
const shuffled = await call("test_screen_height", {
  frames: [[1920, 0, 1512, 982], [0, 0, 1920, 1080], [-1600, 0, 1600, 900]],
  mainHeight: 982,
});
const d = shuffled.data || {};
check(
  "乱序时规则取的是原点屏的高度（1080），不是数组第一块（982）",
  d.rule === 1080 && d.screensFirst === 982,
  JSON.stringify(d).slice(0, 200)
);
// 原点屏排第一时两种写法必须给出同一个答案——否则「统一」这件事本身就错了。
const ordered = await call("test_screen_height", {
  frames: [[0, 0, 1920, 1080], [1920, 0, 1512, 982]], mainHeight: 982,
});
check(
  "原点屏排第一时两种取法一致（1080）",
  ordered.data?.rule === 1080 && ordered.data?.screensFirst === 1080,
  JSON.stringify(ordered.data).slice(0, 160)
);
// 一块屏都没有零原点（远程会话 / 屏幕全部离线）时退回 NSScreen.main 的高度，不是 0。
const noZero = await call("test_screen_height", {
  frames: [[100, 0, 800, 600], [1000, 0, 640, 480]], mainHeight: 600,
});
check(
  "没有零原点屏时退回 main 的高度，而不是 0",
  noZero.data?.rule === 600,
  JSON.stringify(noZero.data).slice(0, 160)
);
// 这台机器此刻的真实答案，一并记下来——两者相等本身就是「本机验不了」的证据。
console.log(
  `现场：本机 screens=${JSON.stringify(d.live?.frames)} rule=${d.live?.rule} ` +
    `screensFirst=${d.live?.screensFirst}`
);

const f = failures();
const s = skips();
console.log(f ? `\n${f} 条断言失败` : s ? `\n全部通过（${s} 条跳过）` : "\n全部通过");
finish(f > 0 ? 1 : 0);
