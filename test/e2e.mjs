// End-to-end suite: drives real apps through the full MCP stack.
// Requires Accessibility. Uses TextEdit (text-view input path) and
// Calculator (key-equivalent input path). Cleans up after itself.
import { spawn, execSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// These suites quit apps as cleanup, with nobody at the keyboard. desktop_quit
// is a destructive operation and its default policy is "ask", so on the real
// state dir every run would raise a confirmation panel and sit on it until the
// 60s deadline — a hang, not a test. An isolated state dir carrying the machine
// owner's own setting is the honest answer: {"destructive":{"mode":"allow"}} is
// exactly what an unattended machine is configured with, and it keeps the
// developer's real ~/.agent-on-mac (config AND persisted session grants) from
// deciding what these assertions do — the same isolation tiering.mjs already uses.
const STATE = mkdtempSync(join(tmpdir(), "aom-e2e-state-"));
writeFileSync(join(STATE, "config.json"), JSON.stringify({ destructive: { mode: "allow" } }));
const server = spawn("node", [join(ROOT, "mcp", "server.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
  // Consent seam: this suite drives real TextEdit/Calculator and is not the
  // consent gate's coverage (appconsent.mjs is). Without it, every full run on
  // an attended machine "passed" only because a human kept answering the live
  // panel — and hung to a 30s rpc timeout the first time nobody touched it.
  env: { AGENT_ON_MAC_TEST_CONSENT: "session", ...process.env, AGENT_ON_MAC_STATE_DIR: STATE },
});
/// 进场前你待在哪儿。必须在驱动任何真实应用之前取，之后前台就不是你的了。
const USER_APP = (() => {
  try {
    return execSync(
      `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`
    ).toString().trim();
  } catch {
    return null;
  }
})();

const rl = createInterface({ input: server.stdout });
const waiters = new Map();
rl.on("line", (l) => {
  const msg = JSON.parse(l);
  const w = waiters.get(msg.id);
  if (w) waiters.delete(msg.id), w(msg);
});
let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((res, rej) => {
    waiters.set(id, res);
    setTimeout(() => rej(new Error(`timeout on ${method}`)), 30000);
  });
}
async function tool(name, args = {}) {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = r.result.content.find((c) => c.type === "text").text;
  if (r.result.isError) throw new Error(text);
  return JSON.parse(text);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "ok " : "FAIL"} ${name}${extra ? "  — " + extra : ""}`);
  if (!cond) failed++;
}

await rpc("initialize", { protocolVersion: "2024-11-05" });
const h = await tool("desktop_app", { op: "status" });
if (!h.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  server.kill();
  process.exit(0);
}

// ---- scenario 1: TextEdit (text-view input, file round trip, dialog-free close)
const dir = mkdtempSync(join(tmpdir(), "aom-e2e-"));
const file = join(dir, "e2e.txt");
writeFileSync(file, "base");
execSync(`open -g -a TextEdit "${file}"`);
await tool("desktop_query", { filter: { text: "e2e.txt" }, until: { mode: "appear" }, app: "TextEdit", timeout_ms: 10000 });

const read1 = await tool("desktop_query", { app: "TextEdit", window: "e2e.txt" });
const area = read1.nodes.find((e) => e.role === "AXTextArea");
check("textedit: text area found", !!area, JSON.stringify(read1.stats));

await tool("desktop_batch", {
  actions: [
    { tool: "desktop_input", params: { app: "TextEdit", text: "α1文🙂 " } },
    { tool: "desktop_input", params: { app: "TextEdit", keys: ["cmd+s"], activate: true } },
  ],
});
await sleep(1200);
check("textedit: typed+saved to disk", readFileSync(file, "utf8").includes("α1文🙂 base"));

const read2 = await tool("desktop_query", { app: "TextEdit", filter: { text: "e2e" } });
check(
  "textedit: the query matches window content",
  (read2.nodes || []).length + (read2.texts || []).length > 0,
  JSON.stringify(read2.stats)
);
await tool("desktop_input", { keys: ["cmd+w"], app: "TextEdit", activate: true });

// ---- scenario 2: Calculator (key-equivalent input, open/quit lifecycle)
const opened = await tool("desktop_app", { op: "open", app: "Calculator" });
check("calculator: opened", !!opened.app.pid, `alreadyRunning=${opened.alreadyRunning}`);
await tool("desktop_query", {
  app: "Calculator",
  filter: { text: "clear" },
  until: { mode: "appear", timeout_ms: 10000 },
});

const seven = await tool("desktop_query", { app: "Calculator", filter: { text: "seven" } });
check("calculator: found the 7 key by its accessible description", seven.nodes.length === 1, JSON.stringify(seven.nodes));
await tool("desktop_batch", {
  actions: [
    { tool: "desktop_do", params: { ref: seven.nodes[0].ref } },
    { tool: "desktop_input", params: { app: "Calculator", text: "+35" } },
    { tool: "desktop_input", params: { app: "Calculator", keys: ["return"] } },
  ],
});
await sleep(400);
const result = await tool("desktop_query", { app: "Calculator" });
// The display is a node's folded label, not loose text — a node claims the text
// its subtree carries, which is the whole point of the folding rule.
const shown = JSON.stringify([result.nodes || [], result.texts || []]);
check("calculator: 7+35=42", shown.includes("42"), shown.slice(0, 160));

const menus = await tool("desktop_query", { scope: "menubar", app: "Calculator" });
// 每个 scope 的结果都在 `nodes` 里。menubar 曾经只答 `items`，于是按统一形状读的
// 调用方静默读到空——第一版矩阵因此把每个栈的菜单栏项都记成 0 项、全红。
check("calculator: menu paths", (menus.nodes || []).some((i) => i.path.includes(" > ")));
check(
  "menubar 的结果放在 nodes 里（和其它 scope 一样）",
  Array.isArray(menus.nodes) && menus.nodes.length > 0,
  `nodes=${Array.isArray(menus.nodes) ? menus.nodes.length : typeof menus.nodes}`
);
check(
  "…旧的 items 还在，作为一个版本的别名，内容一致且自己说了会消失",
  JSON.stringify(menus.items) === JSON.stringify(menus.nodes) &&
    /deprecated alias/.test(menus.itemsAlias || ""),
  String(menus.itemsAlias)
);
await tool("desktop_app", { op: "quit", app: "Calculator" });

// ---- error semantics
const stale = await rpc("tools/call", {
  name: "desktop_do",
  arguments: { ref: "ref_424242" },
});
check("stale ref error", stale.result.isError === true);
const noapp = await rpc("tools/call", {
  name: "desktop_query",
  arguments: { app: "NoSuchAppXYZ" },
});
check("unknown app error", noapp.result.isError === true);

// 这套要驱动真实应用（TextEdit / 计算器），所以必然占前台；但占完就把人扔在
// TextEdit 里是另一回事 —— 实测跑完前台停在 TextEdit，得还回去。
// 取值在动任何应用之前，理由和 focus/intercept 一样。
try {
  if (USER_APP) {
    execSync(`osascript -e 'tell application "${USER_APP}" to activate' 2>/dev/null || true`);
  }
} catch {}

rmSync(dir, { recursive: true, force: true });
server.kill();
console.log(failed ? `\n${failed} FAILED` : "\nall green");
process.exit(failed ? 1 : 0);
