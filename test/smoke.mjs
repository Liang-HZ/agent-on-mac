// Protocol smoke test: drives mcp/server.mjs over stdio like an MCP client would.
// Needs Accessibility trust to pass the desktop_read step.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const server = spawn("node", [join(ROOT, "mcp", "server.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
  // This suite exercises the protocol, not the per-app consent gate; without the
  // seam its first desktop_read would hang on a real prompt nobody is watching.
  // The gate's own coverage is test/appconsent.mjs.
  env: { AGENT_ON_MAC_TEST_CONSENT: "session", ...process.env },
});
const rl = createInterface({ input: server.stdout });
const waiters = new Map();
rl.on("line", (l) => {
  const msg = JSON.parse(l);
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
    setTimeout(() => rej(new Error(`timeout on ${method}`)), 15000);
  });
}

let failed = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "ok " : "FAIL"} ${name}${extra ? "  — " + extra : ""}`);
  if (!cond) failed++;
}

const init = await rpc("initialize", { protocolVersion: "2024-11-05" });
check("initialize", init.result?.serverInfo?.name === "agent-on-mac");

const list = await rpc("tools/list", {});
const names = (list.result?.tools || []).map((t) => t.name);
check("tools/list has 26 tools", names.length === 26, names.join(","));

const health = await rpc("tools/call", { name: "desktop_health", arguments: {} });
const h = JSON.parse(health.result.content[0].text);
check("desktop_health", typeof h.axTrusted === "boolean", JSON.stringify(h));

const apps = await rpc("tools/call", { name: "desktop_apps", arguments: {} });
const a = JSON.parse(apps.result.content[0].text);
check("desktop_apps", Array.isArray(a.apps) && a.apps.length > 0, `${a.apps.length} apps`);

if (h.axTrusted) {
  const read = await rpc("tools/call", {
    name: "desktop_read",
    arguments: { app: "Finder" },
  });
  const r = JSON.parse(read.result.content[0].text);
  check("desktop_read Finder", r.app?.name === "Finder");

  const batch = await rpc("tools/call", {
    name: "desktop_batch",
    arguments: {
      actions: [
        { tool: "desktop_health" },
        { tool: "desktop_read", params: { app: "Finder" } },
      ],
    },
  });
  const b = JSON.parse(batch.result.content[0].text);
  check("desktop_batch", b.steps?.length === 2 && !b.stoppedAt);

  const bad = await rpc("tools/call", {
    name: "desktop_click",
    arguments: { ref: "ref_9999" },
  });
  check("stale ref is a clean error", bad.result.isError === true, bad.result.content[0].text);
} else {
  console.log("skip read/batch tests — Accessibility not granted");
}

server.kill();
console.log(failed ? `\n${failed} FAILED` : "\nall green");
process.exit(failed ? 1 : 0);
