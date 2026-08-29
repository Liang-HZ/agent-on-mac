// Minimal MCP client over stdio, shared by the test suites.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export function startClient() {
  const server = spawn("node", [join(ROOT, "mcp", "server.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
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
export function check(name, cond, extra = "") {
  console.log(`${cond ? "ok " : "FAIL"} ${name}${extra ? "  — " + extra : ""}`);
  if (!cond) failed++;
}
export function failures() {
  return failed;
}
