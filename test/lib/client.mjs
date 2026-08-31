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
