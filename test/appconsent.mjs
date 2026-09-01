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
import { startClient, check, failures, sleep, ROOT } from "./lib/client.mjs";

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
try { execSync("pkill -f aom-fixture"); } catch {}
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_DESTRUCTIVE: "1" }, // the two-gates case needs a delete button
});
await sleep(1600);
const APP = { app: "aom-fixture" };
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
  const c = await client({ AGENT_ON_MAC_STATE_DIR: dir, AGENT_ON_MAC_TEST_CONSENT: "" });
  const helperPid = (await c.tool("desktop_app", { op: "status" })).pid;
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
  check(
    "the countdown is live — it decreased between two reads",
    Number.isFinite(s1) && Number.isFinite(s2) && s2 < s1,
    `first=${s1} (${t1.slice(0, 90)}) second=${s2}`
  );
  const pressed = execSync(`"${PANELPRESS}" press ${helperPid} 允许一次 || true`)
    .toString().trim();
  check("允许一次 is pressable the way a person would press it", /^PRESSED/.test(pressed), pressed);
  const r = await pending;
  check(
    "…and the blocked command completes with that human answer",
    !!r.ok,
    JSON.stringify(r).slice(0, 120)
  );
  c.kill();
}

fixture.kill();
for (const d of stateDirs) { try { execSync(`rm -rf "${d}"`); } catch {} }
await sleep(300);
console.log(`\n${failures()} failure(s)`);
process.exit(failures() > 0 ? 1 : 0);
