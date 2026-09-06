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
// The surface is a list, not a count: an accidental re-export of an old tool
// name, or a primitive quietly dropped, is exactly what this should catch.
const EXPECTED_TOOLS = [
  "desktop_query", "desktop_do", "desktop_ax", "desktop_script", "desktop_input",
  "desktop_pointer", "desktop_app", "desktop_session", "desktop_type_shell",
  "desktop_screenshot", "desktop_trace", "desktop_batch",
  "desktop_overview", "desktop_read_window", "desktop_web",
];
check(
  "tools/list is exactly the primitive set",
  names.length === EXPECTED_TOOLS.length && EXPECTED_TOOLS.every((t) => names.includes(t)),
  names.join(",")
);

const health = await rpc("tools/call", { name: "desktop_app", arguments: { op: "status" } });
const h = JSON.parse(health.result.content[0].text);
check("desktop_app{status}", typeof h.axTrusted === "boolean", JSON.stringify(h));

const apps = await rpc("tools/call", { name: "desktop_app", arguments: { op: "list" } });
const a = JSON.parse(apps.result.content[0].text);
check("desktop_apps", Array.isArray(a.apps) && a.apps.length > 0, `${a.apps.length} apps`);

if (h.axTrusted) {
  const read = await rpc("tools/call", {
    name: "desktop_query",
    arguments: { app: "Finder" },
  });
  const r = JSON.parse(read.result.content[0].text);
  check("desktop_query Finder", r.app?.name === "Finder");

  const batch = await rpc("tools/call", {
    name: "desktop_batch",
    arguments: {
      actions: [
        { tool: "desktop_app", params: { op: "status" } },
        { tool: "desktop_query", params: { app: "Finder" } },
      ],
    },
  });
  const b = JSON.parse(batch.result.content[0].text);
  check("desktop_batch", b.steps?.length === 2 && !b.stoppedAt);

  const bad = await rpc("tools/call", {
    name: "desktop_do",
    arguments: { ref: "ref_9999" },
  });
  check("stale ref is a clean error", bad.result.isError === true, bad.result.content[0].text);

  // 带 op 的工具：这个 op 不认识的参数必须**报错**，不能静默当成默认 op 跑掉
  // （`rejectUnknownParams`）。现场是真机试用里的 `desktop_session {label:"…"}`（漏了
  // op:"label"）：它当成默认的 status 成功返回，label 没设上，也没说一个字，于是 agent
  // 以为自己已经给任务起好名字了（docs/FIELD-TEST.md 第 4 条）。这条机制一直没有断言
  // 看着，下面三条把它钉住。
  const strayLabel = await rpc("tools/call", {
    name: "desktop_session",
    arguments: { label: "aom-smoke-should-not-run" },
  });
  check(
    "a param the op does not take is refused, not silently ignored",
    strayLabel.result.isError === true &&
      /does not take "label"/.test(strayLabel.result.content[0].text) &&
      /op:"label"/.test(strayLabel.result.content[0].text),
    strayLabel.result.content[0].text?.slice(0, 220)
  );
  // 拒绝信息要说得出「它属于哪个 op」。舞台那一组子参数原来不在表里，于是漏写
  // op:"stage" 的调用被告知「`stage` 不是 desktop_session 的参数」——而它是。
  const strayStage = await rpc("tools/call", {
    name: "desktop_session",
    arguments: { stage: "status" },
  });
  check(
    "the refusal names the op the param DOES belong to",
    strayStage.result.isError === true &&
      /"stage" belongs to op:"stage"/.test(strayStage.result.content[0].text),
    strayStage.result.content[0].text?.slice(0, 220)
  );
  // 而正确的那些照常工作——检查不能把合法调用也拦下来（零误报是它的全部价值）。
  const okStatus = await rpc("tools/call", {
    name: "desktop_session",
    arguments: { op: "status" },
  });
  check("the same tool without that param still works", okStatus.result.isError !== true);
  const okList = await rpc("tools/call", {
    name: "desktop_app",
    arguments: { op: "stack", path: "/System/Applications/Calculator.app" },
  });
  check("a param used with ITS op is accepted", okList.result.isError !== true,
    okList.result.content[0].text?.slice(0, 120));
} else {
  console.log("skip read/batch tests — Accessibility not granted");
}

server.kill();
console.log(failed ? `\n${failed} FAILED` : "\nall green");
process.exit(failed ? 1 : 0);
