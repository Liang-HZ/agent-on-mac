// 应用自身的脚本接口（Apple Events / OSA）——桌面侧最接近 in-chrome `eval` 的东西。
//
// 无障碍树描述的是「界面长什么样」；脚本字典描述的是「这个应用有什么对象」。
// Mail 的 message、Numbers 的 cell、Finder 的 item，语义比界面高一层，而且不经过
// 窗口、不抢焦点、也不要求那个东西正显示在屏幕上。
//
// 这条通道的取舍必须在契约里写死：
//   · 只有部分应用有字典（本机实测 70 个第三方应用里 15 个）——所以它是一个档位，
//     不是通解。没有字典的应用必须**明说没有**，而不是给个空结果。
//   · 它跑的是应用自己的代码，权限是按「源应用 → 目标应用」配对的 TCC，
//     和我们已有的应用级同意同构：拒绝要能认出来，且要说清楚是谁拒的。
//   · 脚本正文是 agent 写的，但**返回值是应用给的**——必须带 _fromApp 标注。
import { execSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, check, failures, skips, ROOT } from "./lib/client.mjs";

// 需要一个「正在跑、但没有脚本字典」的应用来验反面，fixture 正好是。
const FIXTURE = join(ROOT, "bin", "aom-fixture");
if (existsSync(FIXTURE)) {
  try {
    execSync("pkill -f aom-fixture");
  } catch {}
  var fixture = spawn(FIXTURE, [], { stdio: "ignore" });
  await sleep(1200);
}

// 删除类确认在这套里用测试闸答"拒绝"：我们要验的是"它确实过了闸"，
// 而不是让一个没人看着的面板等满 60 秒。
const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "deny" });
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
const fails = async (body) => {
  try {
    const r = await body();
    return `no error — got ${JSON.stringify(r).slice(0, 140)}`;
  } catch (e) {
    return String(e.message);
  }
};

// Finder 一定在跑，一定有字典，而且这些查询没有任何副作用。
const APP = { app: "Finder" };

// 1. 能力先于调用：一个应用有没有脚本接口，必须问得出来
const cap = await c.tool("desktop_script", { ...APP, op: "capabilities" });
check(
  "capabilities: 报告这个应用是否可脚本、字典在哪",
  cap.scriptable === true && typeof cap.dictionary === "string",
  JSON.stringify(cap).slice(0, 200)
);
const noCap = await c.tool("desktop_script", { app: "aom-fixture", op: "capabilities" }).catch((e) => ({
  error: String(e.message),
}));
check(
  "capabilities: 没有字典的应用明说没有，而不是假装能跑",
  noCap.scriptable === false || /not scriptable|no scripting/i.test(noCap.error || ""),
  JSON.stringify(noCap).slice(0, 200)
);

// 2. 真的跑得动，而且返回的是结构化结果
const home = await c.tool("desktop_script", { ...APP, script: "get name of home" });
check(
  "run: 拿到应用对象模型里的值",
  typeof home.result === "string" && home.result.length > 0,
  JSON.stringify(home).slice(0, 200)
);
check(
  "run: 返回值带 _fromApp 标注（内容是应用给的，不是我们说的）",
  Array.isArray(home._fromApp) && home._fromApp.includes("result"),
  JSON.stringify(home._fromApp)
);

// 3. JavaScript（JXA）也走同一条通道
const jxa = await c.tool("desktop_script", {
  ...APP,
  language: "javascript",
  script: 'Application("Finder").name()',
});
check("run: JXA 与 AppleScript 同一条通道", typeof jxa.result === "string", JSON.stringify(jxa).slice(0, 160));

// 4. 脚本自己的错误要原样带回来，而不是变成一句「失败了」
// 语法正确、运行时失败：错的是"没有这块磁盘"，不是"这句话不通"
const boom = await fails(() =>
  c.tool("desktop_script", { ...APP, script: 'get name of disk "NoSuchDisk_ZZZ"' })
);
check(
  "run: 应用报的错原样带回，含它自己的错误号",
  /script_error/.test(boom) && /\(-?\d+\)/.test(boom),
  boom.slice(0, 220)
);

// 5. 超时要有上限，且说清是超时不是拒绝
const slow = await fails(() =>
  c.tool("desktop_script", { ...APP, script: "delay 10", timeout_ms: 1200 })
);
check(
  "run: 有超时上限，且分得清超时和拒绝",
  /script_timeout/.test(slow),
  slow.slice(0, 200)
);

// 6. 脚本内容是「用户敲进去的东西」那一类吗？不是——但它能让应用做任何事，
//    所以它必须和别的动作一样过删除类确认这道闸。
const quitish = await fails(() => c.tool("desktop_script", { ...APP, script: "quit" }));
check(
  "run: 明显不可逆的脚本要走确认闸（拒绝/超时都算通过，重点是没被静默执行）",
  /destructive|declined|timeout|confirm/i.test(quitish),
  quitish.slice(0, 200)
);

// 7. 脚本通道不能变成 shell 的后门。
//    `do shell script` 让任何应用替你执行任意命令——它绕开的正是终端档位存在的
//    理由（往终端里打字要单独授权），而且连终端都不需要。这条必须是拒绝，
//    不是"过一下闸"：agent 想跑命令，手上本来就有自己的 shell 工具。
const shellish = await fails(() =>
  c.tool("desktop_script", { ...APP, script: 'do shell script "echo pwned"' })
);
check(
  "run: do shell script 被拒，并指回 agent 自己的 shell 工具",
  /shell/i.test(shellish) && /refus|denied|not/i.test(shellish),
  shellish.slice(0, 220)
);
const jxaShell = await fails(() =>
  c.tool("desktop_script", {
    ...APP,
    language: "javascript",
    script: 'Application.currentApplication().doShellScript("echo pwned")',
  })
);
check(
  "run: JXA 那头的等价物同样被拒",
  /shell/i.test(jxaShell) && /refus|denied|not/i.test(jxaShell),
  jxaShell.slice(0, 220)
);

// 同一类的第二个洞：脚本可以让 System Events 替你敲键盘，而"往哪个应用里打字"
// 正是我们分档管的东西（终端默认拒绝）。这条路绕开档位，必须一样拒绝。
const keystroke = await fails(() =>
  c.tool("desktop_script", {
    ...APP,
    raw: true,
    script: 'tell application "System Events" to keystroke "x"',
  })
);
check(
  "run: 用脚本合成按键被拒，并指回 desktop_input",
  /keystroke|key code/i.test(keystroke) && /desktop_input/.test(keystroke),
  keystroke.slice(0, 220)
);

if (typeof fixture !== "undefined") fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
