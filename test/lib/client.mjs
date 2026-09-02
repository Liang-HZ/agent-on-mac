// Minimal MCP client over stdio, shared by the test suites.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export function startClient(env = {}) {
  const server = spawn("node", [join(ROOT, "mcp", "server.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
    // Every suite predating the per-app consent gate exercises everything BUT
    // that gate, so its prompts are auto-answered 本会话允许 through the env
    // seam — the gate's own suite (appconsent.mjs) overrides this with real
    // answers. A default here, not in each suite, so a new suite cannot forget
    // and hang 60s on a prompt nobody is there to see.
    env: { AGENT_ON_MAC_TEST_CONSENT: "session", ...process.env, ...env },
  });
  const rl = createInterface({ input: server.stdout });
  const waiters = new Map();
  rl.on("line", (l) => {
    let msg;
    try {
      msg = JSON.parse(l);
    } catch {
      return;
    }
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      w(msg);
    }
  });
  let nextId = 1;
  function rpc(method, params) {
    const id = nextId++;
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((res, rej) => {
      waiters.set(id, res);
      setTimeout(() => rej(new Error(`rpc timeout on ${method}`)), 40000);
    });
  }
  async function tool(name, args = {}) {
    const r = await rpc("tools/call", { name, arguments: args });
    const text = r.result.content.find((c) => c.type === "text").text;
    if (r.result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  // like tool(), but returns {error} instead of throwing — for negative tests
  async function toolErr(name, args = {}) {
    const r = await rpc("tools/call", { name, arguments: args });
    const text = r.result.content.find((c) => c.type === "text").text;
    return r.result.isError ? { error: text } : { ok: JSON.parse(text) };
  }
  return { server, rpc, tool, toolErr, kill: () => server.kill() };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Foreground sessions for the suites whose assertions NEED the front (takeover,
// tapstall, e2e's cmd+s micro-activations). Three layers, all sharing the same
// goal: an attended machine is left alone.
//
//   idle gate     - aom-hidkey idle reads seconds since the last human input
//                   from the HID system state. The suite asks before entering a
//                   foreground section and skips (loudly, counted) if the person
//                   is at the keyboard. CGEventPostToPid does not feed that
//                   state, so the agent channel cannot make an attended machine
//                   look idle.
//   expect-front  - aom-hidkey --expect-front refuses (exit 2, posts nothing)
//                   unless the named app is frontmost at the instant of posting.
//                   The caller's own frontmost check runs 1-2s earlier and the
//                   race in between is exactly how an injected Escape once
//                   reached the terminal running the suite, which read it as a
//                   user interrupt and killed the run.
//   focus restore - snapshot the person's frontmost app before taking the front
//                   and activate it back after, so a brief absence comes home to
//                   an unchanged screen.
import { execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";

export const HIDKEY = join(ROOT, "bin", "aom-hidkey");

/// aom-hidkey 属于这个模块：humanIdleSeconds / machineIdle / postUserEvent 全靠它。
/// 建在这里，而不是各套件各建一次 —— 六个用得到它的套件里有两个（intercept、focus）
/// 从来没建过，全量里靠前面的套件顺手建好，所以看不见；新检出里单独跑它们，崩在
/// 一句 `Command failed: … aom-hidkey idle` 上，读不出缺的是一个二进制。放在这里，
/// 以后新套件不可能漏。
let hidkeyReady = false;
function ensureHidkey() {
  if (hidkeyReady) return;
  const src = join(ROOT, "test/fixture/hidkey.swift");
  if (!existsSync(HIDKEY) || statSync(HIDKEY).mtimeMs < statSync(src).mtimeMs) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${HIDKEY}" "${src}"`, {
      stdio: "inherit",
    });
  }
  hidkeyReady = true;
}

export function humanIdleSeconds() {
  ensureHidkey();
  return Number(execSync(`"${HIDKEY}" idle`).toString().trim());
}

/// True when the person is away: no key, click, move or scroll for IDLE_SECS.
/// Exported so a suite can warn once ("fg assertions will wait for idle") and a
/// caller can decide to sleep-and-retry instead of skipping outright.
export const IDLE_SECS = 8;
export const machineIdle = () => humanIdleSeconds() >= IDLE_SECS;

/// How long a foreground section may wait for the machine to go idle before
/// giving up and skipping (default 30s). Idle-wait turns "person is typing" from
/// a hard skip into "run when they leave", which is the whole point.
export const FG_WAIT_MS = Number(process.env.AOM_FG_WAIT_MS || 30_000);

export async function waitMachineIdle(ms = FG_WAIT_MS, everyMs = 500) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (machineIdle()) return true;
    await sleep(everyMs);
  }
  return machineIdle();
}

/// The person's app before a suite takes the foreground. Null = nothing to
/// restore (also the answer while they are away, when frontmost is whatever
/// they left open - still worth restoring, so null only on lookup failure).
export function frontmostName() {
  return execSync(
    `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`
  ).toString().trim();
}

/// Snapshot the frontmost app, then run `body`, then put it back. The restore is
/// best-effort: activate() is asynchronous and the person may have taken the
/// focus back themselves mid-body (in which case restoring would steal THEIR
/// focus - so only restore if we still hold the front via the fixture).
/// `isOurs` is the suite's own "the fixture is frontmost right now" check.
export async function withForegroundRestored(snapshotName, isOurs, body) {
  try {
    await body();
  } finally {
    if (snapshotName && (await isOurs())) {
      try {
        execSync(`osascript -e 'tell application "${snapshotName}" to activate'`);
      } catch {}
    }
  }
}

/// Post a "user" HID event through aom-hidkey with both guards armed. Returns
/// true if the event was posted, false if a guard refused (caller decides to
/// skip the dependent assertion). `front` is the app name the event must land
/// in, e.g. "aom-fixture" for the locked-fixture assertions.
export function postUserEvent(args, front) {
  ensureHidkey();
  const guarded = front ? `--expect-front "${front}" ` : "";
  try {
    execSync(`"${HIDKEY}" ${guarded}${args}`);
    return true;
  } catch (e) {
    const out = String(e.stdout || e.stderr || e.message);
    if (e.status === 2 && /GUARD/.test(out)) return false; // refused, not failed
    throw e; // a real posting failure - the suite must hear about it
  }
}

let failed = 0;
let skipped = 0;
export function check(name, cond, extra = "") {
  console.log(`${cond ? "ok " : "FAIL"} ${name}${extra ? "  — " + extra : ""}`);
  if (!cond) failed++;
}
/**
 * For assertions that ride the HID path (click_at / drag / scroll fallback).
 * That path shares one cursor and one focus with whoever is using the machine,
 * so a human moving the mouse mid-run makes the click land elsewhere. That is a
 * real property of the product, not a defect, and a red test would be a lie —
 * report it as skipped, with the helper's own interference message as evidence.
 */
export function checkHid(name, cond, result, extra = "") {
  // the op either reported interference in its result, or was refused outright
  const interference =
    result?.interference ||
    (/interference_aborted/.test(result?.error || "") ? result.error : null);
  if (!cond && interference) {
    console.log(`SKIP ${name}  — 人在用机器，HID 路径让位：${String(interference).slice(0, 90)}`);
    skipped++;
    return;
  }
  check(name, cond, extra);
}
/// Record an environment-dependent step that did not happen, without pretending
/// it passed and without blaming the product for it.
export function skipHid(name) {
  console.log(`SKIP ${name}`);
  skipped++;
}
export function skips() {
  return skipped;
}
export function failures() {
  return failed;
}
