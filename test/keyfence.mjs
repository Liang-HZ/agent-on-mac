// 键盘投递前的四条围栏里，两条一直写着「未验」的（docs/TODO.md 第 6 条、审计 A-2）。
//
//   secure_input_mid_string —— 一串长文本投到一半，别的进程打开了安全输入。要验的是：
//       在 32 个字符的边界上停下、如实报「投了多少、剩下没投」，而不是把后半段送进一个
//       正在读密码的世界，然后返回一个漂亮的 {"typed": 400}。
//   user_actively_typing   —— 人正在往**同一个应用**里敲字。要验的是：退避 6×400ms 之后
//       再投；人停了就投得出去；人没停就拒；而**目标不是前台时完全不退避**（这条范围
//       收窄是有意的，把「有人在用电脑」当成「不能干活」不是围栏是关门）。
//
// 为什么各自要一个对照：
//   · 安全输入只能由**另一个进程**打开（`EnableSecureEventInput()` 是整机状态），所以有
//     `bin/aom-secureinput`。它自带看门狗和信号处理器，收工必关——忘了关，用户这台机器
//     的键盘就一直停在安全输入里，这比测试红严重得多。
//   · 「人正在打字」两个条件（HID 上刚有键、目标就是前台）跑测里一个都造不出来：--bg 的
//     fixture 是 accessory 永远不到前台，人连续敲 2.4 秒也只能由人来敲。所以走缝
//     `AGENT_ON_MAC_TEST_SEAM_TYPING` + `<stateDir>/test-typing`——缝只替掉 HID 那一半，
//     `pid` 相等那一半照旧是真的比较，于是「不是前台就不退避」仍然是被真的走了一遍。
//
// 投递目标是 `aom-badgeom`（附属应用，不到前台）：这里验的是围栏拒不拒，不是键落到哪。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { check, failures, skips, sleep, ROOT } from "./lib/client.mjs";

function ensureBuilt(binName, srcRel, frameworks = "-framework AppKit") {
  const bin = join(ROOT, "bin", binName);
  const src = join(ROOT, srcRel);
  if (!(existsSync(bin) && statSync(bin).mtimeMs >= statSync(src).mtimeMs)) {
    execSync(`swiftc -O -swift-version 5 ${frameworks} -o "${bin}" "${src}"`, { stdio: "inherit" });
  }
  return bin;
}
const BADGEOM = ensureBuilt("aom-badgeom", "test/fixture/badgeom.swift");
const SECURE = ensureBuilt(
  "aom-secureinput", "test/fixture/secureinput.swift",
  "-framework Carbon -framework Foundation"
);

const STATE = join(process.env.TMPDIR || "/tmp", `aom-keyfence-${process.pid}`);
execSync(`rm -rf "${STATE}" && mkdir -p "${STATE}"`);

const spawned = new Set();
function track(p) { spawned.add(p); return p; }
function finish(code) {
  // 自己起的进程按 pid 收。安全输入那个尤其重要：先让它自己关（stdin 关掉 = 收工），
  // 再兜底 SIGTERM（它的处理器里也会关），最后才 SIGKILL。
  for (const p of spawned) { try { p.stdin?.end(); } catch {} }
  for (const p of spawned) { try { p.kill("SIGTERM"); } catch {} }
  execSync(`rm -rf "${STATE}"`);
  process.exit(code);
}
process.on("uncaughtException", (e) => {
  console.log(`FAIL 套件自身抛了：${e && e.stack ? e.stack : e}`);
  finish(1);
});

// ---- 一个自己的 helper（围栏在 MCP 面之下的投递路径上）----
function startHelper(env = {}) {
  const h = track(spawn(join(ROOT, "bin", "axd"), [], {
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      ...process.env, AGENT_ON_MAC_STATE_DIR: STATE, AGENT_ON_MAC_TEST_CONSENT: "session", ...env,
    },
  }));
  let id = 1;
  const waiting = new Map();
  h.stdout.on("data", (b) => {
    for (const l of b.toString().split("\n").filter(Boolean)) {
      try {
        const m = JSON.parse(l);
        const f = waiting.get(m.id);
        if (f) { waiting.delete(m.id); f(m); }
      } catch {}
    }
  });
  const call = (cmd, params = {}, timeout = 20_000) =>
    new Promise((res) => {
      const i = id++;
      waiting.set(i, res);
      h.stdin.write(JSON.stringify({ id: i, cmd, params }) + "\n");
      setTimeout(() => res({ ok: false, error: "timeout" }), timeout);
    });
  return { h, call };
}

/// 打开安全输入，等它自己说 SECURE_ON —— 不 sleep 赌它起来了。
function secureOn(seconds) {
  const p = track(spawn(SECURE, ["--seconds", String(seconds)], {
    stdio: ["pipe", "pipe", "inherit"],
  }));
  let off = false;
  p.stdout.on("data", (b) => { if (/SECURE_OFF/.test(b.toString())) off = true; });
  const on = new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("aom-secureinput 没有在 4s 内报 SECURE_ON")), 4000);
    p.stdout.on("data", (b) => { if (/SECURE_ON/.test(b.toString())) { clearTimeout(t); res(); } });
  });
  return {
    ready: on,
    async stop() {
      try { p.stdin.end(); } catch {}
      try { p.kill("SIGTERM"); } catch {}
      for (let i = 0; i < 40 && !off && p.exitCode === null; i++) await sleep(50);
      spawned.delete(p);
    },
  };
}

const fixture = track(spawn(BADGEOM, [], { stdio: ["ignore", "ignore", "inherit"] }));
await sleep(1400);
check("precondition: 投递目标起来了", fixture.exitCode === null, `exit=${fixture.exitCode}`);

// =================================================== 一、安全输入（无缝，真的开关）
{
  const { call } = startHelper();
  const h0 = await call("health");
  check(
    "precondition: 这一跑没有任何测试缝，安全输入此刻是关的",
    (h0.data?.testSeams || []).length === 0 && h0.data?.secureInput === false,
    JSON.stringify({ seams: h0.data?.testSeams, secure: h0.data?.secureInput })
  );
  const t0 = await call("type", { app: "aom-badgeom", text: "abc" });
  check("基线：安全输入关着时 type 投得出去", t0.data?.typed === 3, JSON.stringify(t0).slice(0, 160));

  const s = secureOn(8);
  await s.ready;
  const h1 = await call("health");
  check("另一个进程开了安全输入，helper 读得到", h1.data?.secureInput === true, JSON.stringify(h1.data?.secureInput));
  const t1 = await call("type", { app: "aom-badgeom", text: "abc" });
  check(
    "安全输入开着：type 被拒，理由是 secure_input_active",
    /secure_input_active/.test(t1.error || ""), (t1.error || JSON.stringify(t1.data)).slice(0, 160)
  );
  const k1 = await call("key", { app: "aom-badgeom", key: "a" });
  check(
    "安全输入开着：key 一样被拒",
    /secure_input_active/.test(k1.error || ""), (k1.error || JSON.stringify(k1.data)).slice(0, 160)
  );
  await s.stop();
  await sleep(300);
  const t2 = await call("type", { app: "aom-badgeom", text: "abc" });
  check("对方关掉之后恢复", t2.data?.typed === 3, JSON.stringify(t2).slice(0, 160));

  // ---- 途中翻转：secure_input_mid_string ----
  // 每个字符 12ms、每 32 个复查一次，所以 400 个字符 ≈ 4.8s；在第 ~700ms 打开安全输入，
  // 落点必然在中间某个 32 的边界上。
  const N = 400;
  const mid = secureOn(6);
  const typing = call("type", { app: "aom-badgeom", text: "x".repeat(N) }, 30_000);
  await sleep(700);
  await mid.ready;
  const r = await typing;
  const m = /(\d+) character\(s\) went in/.exec(r.error || "");
  const done = m ? Number(m[1]) : -1;
  check(
    "途中被打开：报 secure_input_mid_string，不是一个漂亮的 typed:400",
    /secure_input_mid_string/.test(r.error || "") && r.data?.typed === undefined,
    (r.error || JSON.stringify(r.data)).slice(0, 200)
  );
  check(
    `停在 32 的边界上，且如实报了已投字符数（报的是 ${done}，全长 ${N}）`,
    done > 0 && done < N && done % 32 === 0,
    (r.error || "").slice(0, 200)
  );
  await mid.stop();
  await sleep(300);
  const t3 = await call("type", { app: "aom-badgeom", text: "abc" });
  check("途中翻转那一跑之后照样恢复", t3.data?.typed === 3, JSON.stringify(t3).slice(0, 160));
}

// ============================================= 二、人正在往同一个应用里打字（走缝）
{
  const { call } = startHelper({ AGENT_ON_MAC_TEST_SEAM_TYPING: "1" });
  const TYPING = join(STATE, "test-typing");
  // 目标 pid 必须问 helper 自己的解析（resolveApp），不能用 `apps`——那张表只列
  // `.regular` 的应用，而这个 fixture 是附属的（审计 A-9 记的正是这条），拿不到就会
  // 悄悄退到我们自己 spawn 的 pid，缝写的是一个和被投递者无关的号码，三条断言一起变成
  // 「没有退避」而看起来像围栏坏了。
  const targetPid = (await call("windows", { app: "aom-badgeom" })).data?.app?.pid;
  check("precondition: 解析得到投递目标的 pid", typeof targetPid === "number", String(targetPid));
  const h = await call("health");
  check(
    "这一跑带着缝，而且 health 说得出来（带缝的一跑不能被当成真的）",
    (h.data?.testSeams || []).includes("seam_typing"), JSON.stringify(h.data?.testSeams)
  );

  // (1) 人一直在敲：退避 6×400ms = 2.4s 之后拒
  writeFileSync(TYPING, String(targetPid));
  let t = Date.now();
  const refused = await call("type", { app: "aom-badgeom", text: "abc" }, 20_000);
  const refusedMs = Date.now() - t;
  check(
    "人一直在往同一个应用里敲：退避满 6×400ms 之后拒，理由是 user_actively_typing",
    /user_actively_typing/.test(refused.error || "") && refusedMs >= 2400,
    `${refusedMs}ms · ${(refused.error || JSON.stringify(refused.data)).slice(0, 150)}`
  );

  // (2) 人在退避途中停手：投得出去，而且**确实等过**
  t = Date.now();
  // 计时必须在 promise 里取：在外面 `await sleep(900)` 之后再读钟，量到的是我自己睡的
  // 那 900ms，投递是不是真的等过完全看不出来。
  let lateMs = -1;
  const later = call("type", { app: "aom-badgeom", text: "abc" }, 20_000)
    .then((r) => { lateMs = Date.now() - t; return r; });
  await sleep(900);
  rmSync(TYPING, { force: true });
  const okLate = await later;
  check(
    "人停手之后再投：投得出去，而且确实退避过（≥800ms、＜2400ms）",
    okLate.data?.typed === 3 && lateMs >= 800 && lateMs < 2400,
    `${lateMs}ms · ${JSON.stringify(okLate).slice(0, 150)}`
  );

  // (3) 目标不是前台：一点都不退避。范围收窄这条规则的正面证据。
  writeFileSync(TYPING, "1");  // 人在往 pid 1 里敲，不是我们要投的那个
  t = Date.now();
  const other = await call("type", { app: "aom-badgeom", text: "abc" }, 20_000);
  const otherMs = Date.now() - t;
  check(
    "人在别的应用里敲：不退避、不拒，直接投（＜400ms）",
    other.data?.typed === 3 && otherMs < 400,
    `${otherMs}ms · ${JSON.stringify(other).slice(0, 150)}`
  );
  rmSync(TYPING, { force: true });

  // (4) key 走的是同一道围栏
  writeFileSync(TYPING, String(targetPid));
  const k = await call("key", { app: "aom-badgeom", key: "a" }, 20_000);
  check(
    "key 走同一道围栏",
    /user_actively_typing/.test(k.error || ""), (k.error || JSON.stringify(k.data)).slice(0, 150)
  );
  rmSync(TYPING, { force: true });
}

// ============================== 三、焦点漂移（focused_pid_drift_mid_string）
//
// 按 pid 投递的模型里，「系统焦点进程变了」与这次投递去哪毫无关系——键是
// CGEventPostToPid 送的。同样的危害在这里的形状是**目标应用的键盘焦点元素变了**：
// 后半段字符落进另一个控件。所以复查的是「这个 pid 的 AXFocusedUIElement 还是不是
// 开始时那个」。
//
// 造现场：一个有两个可聚焦控件的 fixture，A 客户端投一串长文本（每字符 12ms），
// **另一个 helper**（B）在途中把焦点挪到第二个控件上。B 是另一个进程，因为一个 helper
// 同一时刻只服务一条命令——投递和改焦点不可能来自同一个客户端。
{
  const FIXTURE2 = ensureBuilt("aom-fixture-keyfence", "test/fixture/FixtureApp.swift");
  const app2 = track(spawn(FIXTURE2, [], { stdio: ["ignore", "ignore", "inherit"] }));
  await sleep(1600);
  const A = startHelper();
  const B = startHelper();
  const APP = { app: "aom-fixture-keyfence" };
  const q = await B.call("query", { ...APP, role: ["AXTextField", "AXTextArea"], max_nodes: 30 });
  const fields = (q.data?.nodes || []).filter((n) => (n.actions || []).length || n.editable || n.role);
  if (fields.length < 2) {
    check("SKIP-worthy precondition: fixture 有两个可聚焦的文本控件", false,
      JSON.stringify(q.data?.nodes ?? q.error).slice(0, 300));
  } else {
    // 基线：把焦点放在第一个控件上
    await B.call("do", { ref: fields[0].ref, focus: true });
    await sleep(300);
    const before = await B.call("query", { ...APP, filter: { focused: true }, max_nodes: 5 });
    check("precondition: 目标应用此刻有一个焦点元素（没有就没有基线可比）",
      (before.data?.nodes || []).length > 0, JSON.stringify(before.data?.nodes ?? before.error).slice(0, 200));

    // A 投 200 个字符（12ms/字符 ≈ 2.4s）；B 在 ~0.6s 时把焦点挪走。
    const typing = A.call("type", { ...APP, text: "x".repeat(200) }, 30_000);
    await sleep(600);
    await B.call("do", { ref: fields[1].ref, focus: true });
    const r = await typing;
    check(
      "投递途中目标应用的键盘焦点变了：在 32 的边界上停下并报 focused_pid_drift_mid_string",
      /focused_pid_drift_mid_string/.test(r.error || ""),
      (r.error || JSON.stringify(r.data)).slice(0, 300)
    );
    const m = /(\d+) character\(s\) went in/.exec(r.error || "");
    check(
      "…而且如实说投了多少（停在 32 的整数倍上，远少于 200）",
      !!m && Number(m[1]) % 32 === 0 && Number(m[1]) > 0 && Number(m[1]) < 200,
      m ? m[1] : (r.error || "").slice(0, 200)
    );
    check(
      "…而且说清楚这不是「用户点到别处去了」：键是按 pid 投的",
      /per-pid|CGEventPostToPid/.test(r.error || ""), (r.error || "").slice(0, 240)
    );

    // 对照：焦点全程不动时，同样长度的一串照常投完——这条守卫不能把正常输入卡住。
    await B.call("do", { ref: fields[0].ref, focus: true });
    await sleep(300);
    const steady = await A.call("type", { ...APP, text: "y".repeat(200) }, 30_000);
    check(
      "对照：焦点不动时同样长度的一串照常投完（守卫不误伤正常输入）",
      steady.data?.typed === 200, JSON.stringify(steady.data ?? steady.error).slice(0, 200)
    );
  }
  try { app2.kill("SIGTERM"); } catch {}
  spawned.delete(app2);
}

const f = failures();
const s = skips();
console.log(f ? `\n${f} 条断言失败` : s ? `\n全部通过（${s} 条跳过）` : "\n全部通过");
finish(f > 0 ? 1 : 0);
