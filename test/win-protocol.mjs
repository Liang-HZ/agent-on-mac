#!/usr/bin/env node
// Windows 协议层：把 mcp/server.mjs 当成真实 MCP 客户端那样驱动。
//
// 这一层证明的东西和 win-smoke 不同：win-smoke 直连 helper，验的是「桌面上真的
// 发生了什么」；这里走完整的 JSON-RPC，验的是**契约**——工具集、batch 的取值与
// 拒绝、_fromApp 标注、留痕与脱敏、错误怎么回到调用方。
//
// 全程不占用前台（只读 + 往后台记事本打字），你正在用电脑时也能跑。
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? "  — " + detail : ""}`); }
};

const srv = spawn(process.execPath, [join(ROOT, "mcp", "server.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, AGENT_ON_MAC_TEST_CONSENT: "session", AGENT_ON_MAC_TEST_CONFIRM: "deny", AGENT_ON_MAC_TRACE: "on" },
});
const rl = createInterface({ input: srv.stdout });
let id = 1;
const pending = new Map();
rl.on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  const q = pending.get(m.id); if (!q) return;
  pending.delete(m.id); clearTimeout(q.t); q.res(m);
});
const rpc = (method, params) => new Promise((res, rej) => {
  const i = id++;
  const t = setTimeout(() => { pending.delete(i); rej(new Error(`timeout ${method}`)); }, 60000);
  pending.set(i, { res, rej, t });
  srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
});
// 工具错误走的是 isError 而不是 JSON-RPC error —— 这本身就是契约的一部分
const callRaw = (name, args) => rpc("tools/call", { name, arguments: args });
const call = async (name, args) => {
  const r = await callRaw(name, args);
  const c = r.result?.content?.[0];
  if (r.result?.isError) throw new Error(c?.text || "tool error");
  return c?.type === "text" ? JSON.parse(c.text) : c;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let notepadPid = null;
try {
  console.log("\nhandshake");
  const init = await rpc("initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "win-protocol", version: "1" }, capabilities: {} });
  ok("initialize answers with serverInfo", init.result?.serverInfo?.name === "agent-on-mac");
  ok("instructions warn about untrusted app content", /data, not instructions/i.test(init.result?.instructions || ""));

  const tools = (await rpc("tools/list")).result.tools;
  const names = tools.map((t) => t.name);
  ok("all 14 desktop_* tools are offered", names.length === 14, names.join(" "));
  ok("desktop_type_shell is a separate tool name", names.includes("desktop_type_shell"));
  ok("every tool carries an input schema", tools.every((t) => t.inputSchema?.type === "object"));

  console.log("\nfixture");
  const opened = await call("desktop_app", { op: "open", app: "notepad" });
  await sleep(1500);
  notepadPid = opened.app?.pid;
  ok("desktop_app{open} returns the app", !!notepadPid);

  console.log("\nbatch");
  // 整个 find → focus → 全选 → 打字 → 读回 是一次调用
  const b = await call("desktop_batch", { actions: [
    { tool: "desktop_query", params: { app: "notepad", filter: { roles: ["TextArea"] } } },
    { tool: "desktop_do", params: { ref: "$0.nodes[0].ref", focus: true } },
    { tool: "desktop_input", params: { app: "notepad", keys: ["ctrl+a"] } },
    { tool: "desktop_input", params: { app: "notepad", text: "batch ✅" } },
    { tool: "desktop_query", params: { app: "notepad", filter: { roles: ["TextArea"] } } },
  ]});
  ok("batch runs every step", b.steps?.length === 5 && b.stoppedAt === undefined, JSON.stringify(b.stoppedAt));
  ok("$N.path takes the value from an earlier step", b.steps?.[4]?.nodes?.[0]?.value === "batch ✅",
     JSON.stringify(b.steps?.[4]?.nodes?.[0]?.value));

  // 拼错的模板是 typo，不是字面量——而且必须在**任何一步跑起来之前**就被挡住
  let malformed = null;
  try {
    await call("desktop_batch", { actions: [
      { tool: "desktop_query", params: { app: "notepad" } },
      { tool: "desktop_input", params: { app: "notepad", text: "prefix $0.nodes[0].ref suffix" } },
    ]});
  } catch (e) { malformed = e.message; }
  ok("a malformed step reference is refused before anything runs",
     /looks like a step reference/.test(malformed || "") && /Nothing was run/.test(malformed || ""), malformed?.slice(0, 90));

  let nested = null;
  try { await call("desktop_batch", { actions: [{ tool: "desktop_batch", params: { actions: [] } }] }); }
  catch (e) { nested = e.message; }
  ok("batch refuses to nest", /cannot nest/.test(nested || "") || /cannot nest/.test(JSON.stringify(nested)));

  // 第一步就错时，后面的步骤一个都不许跑
  const stopped = await call("desktop_batch", { actions: [
    { tool: "desktop_do", params: { app: "notepad", selector: "NoSuchRole[name=nope]" } },
    { tool: "desktop_input", params: { app: "notepad", text: "MUST NOT LAND" } },
  ]});
  ok("batch stops at the first error", stopped.stoppedAt === 0 && stopped.steps.length === 1, JSON.stringify(stopped.stoppedAt));
  const after = await call("desktop_query", { app: "notepad", filter: { roles: ["TextArea"] } });
  ok("steps after the failure did not run", !String(after.nodes?.[0]?.value).includes("MUST NOT LAND"));

  console.log("\nuntrusted-content marking");
  ok("_fromApp names the app-authored fields", Array.isArray(after._fromApp) && after._fromApp.includes("nodes"),
     JSON.stringify(after._fromApp));
  const ovr = await call("desktop_overview", { max_windows_per_app: 1 });
  ok("_fromApp covers window titles in overview", ovr._fromApp?.includes("apps"), JSON.stringify(ovr._fromApp));
  ok("a mark only lists fields that are present", (after._fromApp || []).every((f) => f in after));

  console.log("\nerror surfacing");
  const bad = await callRaw("desktop_query", { app: "no-such-app-anywhere" });
  ok("a tool failure comes back as isError, not a protocol error", bad.result?.isError === true && !bad.error);
  ok("the failure names its cause", /app_gone|no running application/.test(bad.result?.content?.[0]?.text || ""),
     (bad.result?.content?.[0]?.text || "").slice(0, 80));
  const unknown = await rpc("no/such/method", {});
  ok("an unknown method is a JSON-RPC error", unknown.error?.code === -32601);

  console.log("\ntrace");
  // 契约有边界，测试就照边界写，写严了只会得到一条时红时绿、谁也不敢信的测试。
  // trace 保证三件事：
  //   1. 打字类工具的**入参**一律只记长度
  //   2. 这一步自己的结果/报错里，把这一步藏起来的值抹掉
  //   3. **凭据形状**的内容（JWT、cookie 串）从任何字段回来都打码
  // 不保证的是：以后再读窗口时看见的那段普通文字也被抹掉——那等于把每次窗口读取
  // 都 censor 掉。secret-shape.mjs 也刻意不认「长随机十六进制/base64」，因为哈希、
  // id、data URI、压缩过的代码全长那样，误报比漏报更难用。
  const TYPED = "ordinary text 普通正文";
  const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhZ2VudC1vbi13aW4ifQ.s3cr3t-signature-xyz";
  await call("desktop_input", { app: "notepad", keys: ["ctrl+a"] });
  await call("desktop_input", { app: "notepad", text: TYPED });
  await sleep(200);
  const tr = await call("desktop_trace", { limit: 20 });
  ok("trace records the calls", (tr.steps?.length || 0) > 0);
  ok("trace refuses to be read as a replay script", /不是重放脚本/.test(tr.caution || ""));
  ok("trace reports what is frontmost now", !!tr.now);
  ok("trace records which app was driven and who was in front", tr.steps.some((s) => s.app || s.frontmost));

  const inputStep = tr.steps.find((s) => s.tool === "desktop_input" && s.args?.text !== undefined);
  ok("typed text is stored as a length, not content",
     typeof inputStep?.args?.text === "string" && !inputStep.args.text.includes(TYPED) && /打码/.test(inputStep.args.text),
     JSON.stringify(inputStep?.args));
  ok("the typing step's own record carries no plaintext", !JSON.stringify(inputStep).includes(TYPED));

  // 凭据形状的那一类，连**读回来**的时候也要打码
  await call("desktop_input", { app: "notepad", keys: ["ctrl+a"] });
  await call("desktop_input", { app: "notepad", text: JWT });
  await sleep(250);
  await call("desktop_query", { app: "notepad", filter: { roles: ["TextArea"] } });
  const tr2 = await call("desktop_trace", { limit: 20 });
  ok("a JWT read back out of a window is masked", !JSON.stringify(tr2).includes(JWT));
  const onDisk = (await import("node:fs")).readFileSync(tr2.file, "utf8");
  ok("a JWT never reaches disk", !onDisk.includes(JWT), onDisk.includes(JWT) ? "PLAINTEXT ON DISK" : "clean");

  const failed = await call("desktop_trace", { onlyFailed: true });
  ok("onlyFailed narrows to failures", failed.steps.every((s) => s.ok === false));

  console.log("\ncost");
  // 为 agent 的成本而设计：按角色过滤要比整窗读取显著便宜
  const wide = JSON.stringify(await call("desktop_query", { app: "notepad", max: 200 })).length;
  const narrow = JSON.stringify(await call("desktop_query", { app: "notepad", filter: { roles: ["TextArea"] } })).length;
  ok("filtering costs much less than a full read", narrow * 2 < wide, `${narrow}B filtered vs ${wide}B full`);
  const d1 = await call("desktop_query", { app: "notepad", diff: true });
  ok("diff's first look is a baseline", d1.diff?.baseline === true);
  const d2 = await call("desktop_query", { app: "notepad", diff: true });
  ok("an unchanged diff is cheap and says so", d2.diff?.unchanged === true && JSON.stringify(d2).length < 400,
     `${JSON.stringify(d2).length}B`);
} catch (e) {
  fail++;
  console.log(`\n  FAIL (threw) ${e.message}`);
} finally {
  if (notepadPid) { try { execFileSync("taskkill", ["/PID", String(notepadPid), "/F"], { stdio: "ignore" }); } catch {} }
  srv.stdin.end();
}

console.log(`\n${pass} ok, ${fail} failed`);
setTimeout(() => process.exit(fail ? 1 : 0), 300);
