// Can the agent touch an app the user never agreed to let it touch?
//
// Until this gate existed, installing the MCP server meant consenting to agent
// control of EVERY app on the machine — ask it to tidy a spreadsheet and nothing
// stops it opening Mail "for reference". The gate hangs on target resolution
// like every other boundary (read included: reading someone's mailbox IS the
// harm, no click required), and asks the person at the keyboard, once per app:
//
//   拒绝 / 允许一次 / 本会话允许 / 永久允许
//
// with the three grant lifetimes the product promises everywhere else: one
// command, one conversation (whole session lifetime, survives helper restarts), or forever
// (written to <stateDir>/config.json where only a human can put it).
//
// Answers come through the same env-gated seam as the destructive suite
// (AGENT_ON_MAC_TEST_CONSENT + <stateDir>/test-consent) — a SEPARATE seam, so a
// suite exercising both gates can give each a different answer, which is also
// the only way to prove they are two gates and not one.
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startClient, check, failures, skips, skipHid, humanIdleSeconds, waitMachineIdle, sleep, ROOT } from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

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
reapOrphans(["aom-fixture"]);
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_DESTRUCTIVE: "1" }, // the two-gates case needs a delete button
});
await sleep(1600);
// **按自己 spawn 的 pid 寻址，不按名字。** `aom-fixture` 这个名字在这台机器上有歧义：
// 可以同时跑好几个 agent 会话、好几份检出，还有实验脚本会拉起自己的 fixture 实例。
// 名字解析拿到的是进程表先给出来的那一个——读到别人的实例，断言读回的就是别人的状态
// （2026-09-06 实测：一个并行会话的复现脚本拉起了第二个同名 fixture，reach 因此红了两次）。
// 这和「按名字 pkill」是同一类错：按名字寻址别人的进程。
const APP = { pid: fixture.pid };
const stateDirs = [];
function stateDir(configText) {
  const dir = mkdtempSync(join(tmpdir(), "aom-consent-"));
  if (configText !== undefined) writeFileSync(join(dir, "config.json"), configText);
  stateDirs.push(dir);
  return dir;
}
const answer = (dir, what) => writeFileSync(join(dir, "test-consent"), what);
async function client(env) {
  const c = startClient(env);
  await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  return c;
}
// Identity lands shortly after the handshake; session grants are keyed by it.
const settle = () => sleep(2800);

// ---- 1. default is ask; a human's 拒绝 refuses even a READ ----
{
  const dir = stateDir();
  const c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "deny" });
  const r = await c.toolErr("desktop_query", APP);
  check(
    "read of an unconsented app is REFUSED (reading is touching)",
    /app_consent_declined/.test(r.error || ""),
    JSON.stringify(r).slice(0, 140)
  );
  check(
    "the refusal names the config path so the user can set policy by hand",
    /config\.json/.test(r.error || "")
  );
  check("no window content leaked through the refusal", !JSON.stringify(r).includes("Plain Button"));
  // health and apps resolve no target — they must not prompt and must not fail
  const h = await c.toolErr("desktop_app", { op: "status" });
  const a = await c.toolErr("desktop_app", { op: "list" });
  check("desktop_health needs no consent (no target)", !!h.ok, JSON.stringify(h).slice(0, 100));
  check("desktop_apps needs no consent (no target)", !!a.ok, JSON.stringify(a).slice(0, 100));
  c.kill();
}

// ---- 2. 允许一次 is exactly once ----
{
  const dir = stateDir();
  const c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "once" });
  const first = await c.toolErr("desktop_query", APP);
  check("允许一次: the command it answered runs", !!first.ok, JSON.stringify(first).slice(0, 120));
  answer(dir, "deny");
  const second = await c.toolErr("desktop_query", APP);
  check(
    "允许一次 is ONE command — the next one asks again (and this time: 拒绝)",
    /app_consent_declined/.test(second.error || ""),
    JSON.stringify(second).slice(0, 120)
  );
  c.kill();
}

// ---- 3. 本会话允许 covers the conversation and survives a helper restart ----
{
  const dir = stateDir();
  let c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "session" });
  await settle();
  check("本会话允许: granted, runs", !!(await c.toolErr("desktop_query", APP)).ok);
  answer(dir, "deny");
  check(
    "…no second question within the session (deny would win if it were asked)",
    !!(await c.toolErr("desktop_query", APP)).ok
  );
  c.kill();
  await sleep(1500);
  c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "deny" });
  await settle();
  const back = await c.toolErr("desktop_query", APP);
  check(
    "…and the grant survives the MCP server being reaped and restarted",
    !!back.ok,
    JSON.stringify(back).slice(0, 140)
  );
  c.kill();
}

// ---- 4. 永久允许 lands in config.json and outlives everything ----
{
  const dir = stateDir();
  let c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "forever" });
  await settle();
  check("永久允许: granted, runs", !!(await c.toolErr("desktop_query", APP)).ok);
  await sleep(600); // the config write happens on main, off the answer
  const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  const allow = cfg?.app_consent?.allow || [];
  check(
    "the grant is WRITTEN to config.json app_consent.allow",
    allow.some((e) => /aom-fixture/i.test(e)),
    JSON.stringify(cfg)
  );
  c.kill();
  await sleep(1200);
  c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "deny" });
  const back = await c.toolErr("desktop_query", APP);
  check("…and a fresh helper honors it with no question", !!back.ok, JSON.stringify(back).slice(0, 120));
  c.kill();
}

// ---- 5. a config deny list refuses silently — no prompt to wear the user down ----
{
  const dir = stateDir(JSON.stringify({ app_consent: { deny: ["aom-fixture"] } }));
  const c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "once" });
  const r = await c.toolErr("desktop_query", APP);
  check(
    "config deny: refused BY POLICY, the seam's would-be 允许 never asked",
    /app_consent_deny_by_policy/.test(r.error || ""),
    JSON.stringify(r).slice(0, 140)
  );
  c.kill();
}

// ---- 6. mode off disables the gate entirely ----
{
  const dir = stateDir(JSON.stringify({ app_consent: { mode: "off" } }));
  const c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "deny" });
  check(
    'mode "off": no question, no refusal — the user turned the gate off',
    !!(await c.toolErr("desktop_query", APP)).ok
  );
  c.kill();
}

// ---- 7. timeout is not a refusal, and says so ----
{
  const dir = stateDir();
  const c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "timeout" });
  const r = await c.toolErr("desktop_query", APP);
  check(
    "nobody answered: refused as app_consent_timeout, distinct from 拒绝",
    /app_consent_timeout/.test(r.error || ""),
    JSON.stringify(r).slice(0, 140)
  );
  c.kill();
}

// ---- 8. two gates, not one: consent granted, destructive still asks ----
{
  const dir = stateDir();
  const c = await client({
    AGENT_ON_MAC_STATE_DIR: dir,
    AGENT_ON_MAC_TEST_CONSENT: "session",
    AGENT_ON_MAC_TEST_CONFIRM: "deny",
  });
  await settle();
  const find = await c.toolErr("desktop_query", { filter: { text: "Delete Fixture Item" }, ...APP });
  check("consent granted: the app is reachable", !!find.ok);
  const del = (find.ok?.nodes || []).find((e) => e.name === "Delete Fixture Item");
  const r = await c.toolErr("desktop_do", { ...APP, ref: del?.ref });
  check(
    "…but a destructive click STILL hits the destructive gate (independent answer)",
    /destructive_declined/.test(r.error || ""),
    JSON.stringify(r).slice(0, 140)
  );
  c.kill();
}

// ---- 9. THE REAL PANEL. Every case above answers through the seam; this one
// makes the actual floating panel appear and answers it the way a person does —
// AXPress on a titled button, the same target/action a mouse click drives. It is
// the only automated coverage the real panel has, so it also asserts the thing a
// screenshot would: the consent prompt really offers all FOUR answers.
{
  const PANELPRESS = ensureBuilt("aom-panelpress", "test/fixture/panelpress.swift");
  const dir = stateDir();
  // Explicitly EMPTY seam: startClient defaults it on for every other suite, and
  // an empty value is how the helper knows no seam is in play.
  // 这个面板是真的浮在屏幕上、等人回答的。机器前有人的时候，人会在我们读完之前
  // 就把它答掉——那是正确行为，但断言就测不成了。先等人离开（最多 FG_WAIT_MS），
  // 等到了就真跑，等不到才跳过：比一见到有人就跳过多测到很多次。
  const idle = await waitMachineIdle();
  const c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "" });
  const helperPid = (await c.tool("desktop_app", { op: "status" })).pid;
  if (!idle) {
    console.log(`  （机器上有人，空闲 ${humanIdleSeconds()}s —— 面板可能被人抢答）`);
  }
  const pending = c.toolErr("desktop_query", APP); // blocks on the real panel
  await sleep(1800);
  const listed = execSync(`"${PANELPRESS}" list ${helperPid} || true`).toString().trim();
  check(
    "the real panel is on screen and offers all four answers",
    listed === "buttons:拒绝|允许一次|本会话允许|永久允许",
    listed
  );
  // The countdown is ALIVE: two reads two seconds apart must show a smaller
  // number of remaining seconds. A static "60 秒" would pass a screenshot review
  // and still leave the user guessing how long they have.
  const secsIn = (t) => {
    const m = (t.match(/(\d+)\s*s/) || t.match(/(\d+)\s*秒/));
    return m ? Number(m[1]) : NaN;
  };
  const t1 = execSync(`"${PANELPRESS}" text ${helperPid} || true`).toString().trim();
  await sleep(2100);
  const t2 = execSync(`"${PANELPRESS}" text ${helperPid} || true`).toString().trim();
  const s1 = secsIn(t1), s2 = secsIn(t2);
  // 这个面板是**真的**浮在屏幕上的，机器前有人的时候，人可以在我们按之前就把它答掉。
  // 那是产品的正确行为，不是失败：面板本来就是给人答的。destructive 套件对同一件事
  // 早就这么处理了——把它记成红色断言，等于让"有人在用自己的电脑"变成产品的错。
  // （实测：人机空闲计数器全程 0–1.8s 跳动时，面板在 4.3s 就被答掉了。）
  const answeredByHuman = /NO_PANEL/.test(t2) || /NO_PANEL/.test(t1);
  if (answeredByHuman) {
    skipHid(
      `倒计时用例 — 面板在我们读第二次之前就被人答掉了（机器上有人，空闲 ` +
        `${humanIdleSeconds()}s）。面板归人管，这不是产品的错`
    );
  } else {
    check(
      "the countdown is live — it decreased between two reads",
      Number.isFinite(s1) && Number.isFinite(s2) && s2 < s1,
      `first=${s1} (${t1.slice(0, 90)}) second=${s2}`
    );
  }
  const pressed = execSync(`"${PANELPRESS}" press ${helperPid} 允许一次 || true`)
    .toString().trim();
  if (/NO_PANEL/.test(pressed)) {
    skipHid(
      `允许一次 用例 — 面板已经被人答掉，没有东西可按了（空闲 ${humanIdleSeconds()}s）`
    );
  } else {
    check("允许一次 is pressable the way a person would press it", /^PRESSED/.test(pressed), pressed);
  }
  const r = await pending;
  // 无论是我们按的还是人按的，被挡住的那条命令都必须拿到一个**人给的答案**并继续
  // ——这一条任何情况下都要成立，所以它不跳过。
  check(
    "…and the blocked command completes with that human answer",
    !!r.ok,
    JSON.stringify(r).slice(0, 120)
  );
  c.kill();
}

// ---- 10. a grant that cannot be saved says so ----
//
// Grants are keyed by session, so a client that never sent `identify` has an
// empty session and nothing can be written down. That rule is right — an
// unidentified caller must not inherit anyone's consent — but it used to be
// SILENT, which is indistinguishable from a bug: the person clicks 本会话允许,
// it works, the next call asks again. With `printf … | axd` every call is a
// fresh process, so it asks every single time. That cost hours to diagnose.
//
// Every case above drives the MCP server, which always identifies — so this one
// has to talk to bin/axd directly. That is also the shape of the client that hit
// the problem.
{
  const rawAxd = (env, lines) =>
    new Promise((resolve) => {
      const p = spawn(join(ROOT, "bin", "axd"), {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...env },
      });
      let out = "", err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("close", () => resolve({ out, err }));
      for (const l of lines) p.stdin.write(JSON.stringify(l) + "\n");
      p.stdin.end();
    });
  const replies = (out) =>
    out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const healthNote = (out) =>
    replies(out).find((r) => r?.id === 9)?.data?.consentNotPersisted || "";

  // no identify: the grant is real for this process but cannot be written down
  {
    const dir = stateDir();
    const { out, err } = await rawAxd(
      { AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "session" },
      [{ id: 8, cmd: "query", params: { ...APP, timeout: 60 } },
       { id: 9, cmd: "health", params: {} }]
    );
    const note = healthNote(out);
    check(
      "no identify: health explains why the grant was not saved",
      /never sent `identify`/.test(note),
      note.slice(0, 120) || "(no consentNotPersisted field)"
    );
    check("…and it says what to do about it", /stable session id/.test(note));
    check("…and it also lands on stderr", /\[consent\]/.test(err));
  }
  // with identify: no warning at all — a permanent "all clear" line is noise
  {
    const dir = stateDir();
    const { out, err } = await rawAxd(
      { AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "session" },
      [{ id: 1, cmd: "identify", params: { agent: "test", session: "sess-ok" } },
       { id: 8, cmd: "query", params: { ...APP, timeout: 60 } },
       { id: 9, cmd: "health", params: {} }]
    );
    check("identified client: no warning, and none on stderr",
      healthNote(out) === "" && !/\[consent\]/.test(err), healthNote(out).slice(0, 90));
    check(
      "…because the grant really did get written down",
      existsSync(join(dir, "agents", "sess-ok.destructive.json"))
    );
  }
}

fixture.kill();
for (const d of stateDirs) { try { execSync(`rm -rf "${d}"`); } catch {} }
await sleep(300);
console.log(`\n${failures()} failure(s)${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() > 0 ? 1 : 0);
